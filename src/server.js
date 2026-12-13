/**
 * Pinterest Automation PRO Dashboard Server v5.0
 * http://127.0.0.1:3040
 *
 * Features:
 *   - Folder-based upload queue (drop files → auto-detected)
 *   - Multi-account Pinterest manager (Pinterest 1, 2, 3...)
 *   - Username & profile link stored after login
 *   - Dual-Model AI generator (OpenRouter Primary + Fallback)
 *   - Smart Keyword Clustering & Board Intelligence
 *   - Official Pinterest "Mark as AI-generated" auto disclosure
 *   - 1-Click "Pin Now" direct publishing
 *   - SSE live activity stream to dashboard
 */

import http from 'node:http'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	launchBrowser,
	registerManagedBrowser,
	closeAllManagedBrowsers,
	closeSlotManagedBrowsers,
	getManagedBrowsersCount,
	isSlotBrowserOpen,
	onBrowserRegistryChange,
	isClosedByUserError,
} from './shared/browser.js'

import {
	authFileFor, ensureDirs,
	FOLDER, PLATFORMS, RUNS_DIR,
	loadAccounts, saveAccounts, todayInDhaka,
	PUBLISHED_FILE, HISTORY_FILE,
	savedSessionSlots, accountQueueDir,
	contentRoot, setContentRoot, validateContentRoot, DEFAULT_CONTENT_ROOT,
	getAllowedTagTopicsForBoard, loadAllowedTagTopics, saveAllowedTagTopics,
} from './shared/paths.js'
import {
	appendPublished, publishedToday, publishedRecords, acquireRunLock, releaseRunLock,
	lastPublishedAt, assetPublishedToday, invalidatePublishedCache,
} from './runner/queue.js'
import { selectors } from './shared/selectors.js'
import { looksLoggedOut } from './shared/ui.js'
import { loadAutomationSettings, saveAutomationSettings } from './shared/automation.js'
import { appendHistory, historyCsv, recentHistory } from './shared/history.js'
import { generateWithGemini, generateOfflineSmart, pickRotatingLink, sanitizeTagTopics, enforceDescriptionLimit, cleanWordsFromFileName } from './shared/ai-generator.js'
import { LocalCaptionResolver } from './shared/local-caption.js'
import { getAnalyticsData } from './shared/analytics.js'
import { onLog } from './shared/logger.js'
import {
	syncAccountBoards, loadBoardStore, boardsForSlot, inactiveBoardsForSlot, boardNamesForSlot,
	allowedBoards, chooseBoard, advanceBoardCursor, restoreInactiveBoard,
	ensureBoardFoldersForSlot, ensureAllBoardFolders, getFolderNameForBoard,
	getBoardNameFromFolder, checkMissingBoardFoldersForSlot, getAccountFolderTree,
	deleteLocalBoardFolder,
} from './platforms/pinterest/boards.js'
import { applyStealthEvasions } from './shared/stealth.js'
import { saveSessionSafely, cookiesAuthenticated, lastGoodFileFor } from './shared/session.js'
import {
	getAccountWarmupStage,
	runAccountWarmup,
	loadWarmupStatus,
	calculateWindowBounds,
	getConnectedScreens,
	closeAllWarmupBrowsers,
	activeWarmupBrowsers,
} from './platforms/pinterest/warmup.js'
import { runAiWarmupForSlot } from './platforms/pinterest/warmup-ai.js'
import {
	getLocalVersionInfo,
	saveUpdateRepoConfig,
	pickNativeFolder,
	checkForAppUpdate,
	applyAppUpdate,
} from './shared/updater.js'

let cachedUpdateInfo = null

const HERE   = path.dirname(fileURLToPath(import.meta.url))
const PORT   = Number(process.env.PORT || 3040)
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('PORT must be a valid TCP port')
const MAX_SLOTS = 50 // accounts per platform (supports up to 50 slots)
function getDailyCap(slot = null) {
	const userCap = Number.isInteger(automationSettings.dailyCapPerAccount) ? automationSettings.dailyCapPerAccount : 10
	if (slot != null && automationSettings.warmupMode !== false) {
		const stage = getAccountWarmupStage(slot)
		if (stage && stage.safeDailyCap) {
			return Math.min(userCap, stage.safeDailyCap)
		}
	}
	return userCap
}

// ── Human timing helpers (min/max gap + hard stop) ──
function dhakaDateParts(date = new Date()) {
	const raw = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
		timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
		hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
	}).formatToParts(date).map(p => [p.type, p.value]))
	if (raw.hour === '24') raw.hour = '00'
	return raw
}

/**
 * Next occurrence of the hard-stop wall-clock time (Asia/Dhaka) STRICTLY after `fromDate`.
 * A round started at 21:30 with hardStop 09:30 gets a deadline of 09:30 the next morning;
 * a round started at 06:00 stops the same morning at 09:30. Runs are never blocked from starting.
 */
export function hardStopDeadline(fromDate = new Date()) {
	const m = String(automationSettings.hardStop || '').match(/^(\d{1,2}):(\d{2})$/)
	if (!m) return null
	const hh = String(Number(m[1])).padStart(2, '0')
	const mm = m[2]
	const p = dhakaDateParts(fromDate)
	let deadline = Date.parse(`${p.year}-${p.month}-${p.day}T${hh}:${mm}:00+06:00`)
	if (Number.isNaN(deadline)) return null
	if (deadline <= fromDate.getTime()) deadline += 24 * 60 * 60 * 1000
	return deadline
}

/** Seconds an account must still wait to satisfy the randomized minGap–maxGap human window.
 *  Uses a deterministic seed from the last-publish timestamp so repeated calls
 *  return the same gap (previously Math.random() re-rolled every check). */
function accountGapWaitSeconds(platform, account) {
	const minG = Math.max(1, Number.isInteger(automationSettings.minGap) ? automationSettings.minGap : 15)
	const maxG = Math.max(minG, Number.isInteger(automationSettings.maxGap) ? automationSettings.maxGap : minG + 5)
	const last = lastPublishedAt(platform, account)
	if (!last) return 0
	// Deterministic: derive a 0–1 fraction from the millisecond portion of the
	// last-publish timestamp so that the same gap is enforced on repeated checks.
	const seed = (last % 1000) / 1000
	const requiredMs = (minG + seed * (maxG - minG)) * 60_000
	const remainingMs = requiredMs - (Date.now() - last)
	return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0
}

function fmtWait(seconds) {
	const m = Math.floor(seconds / 60)
	return m > 0 ? `${m}m ${seconds % 60}s` : `${seconds}s`
}

/** Interruptible countdown: aborts on stop button or hard stop. Emits periodic SSE heartbeats when label is set. */
async function waitWithHardStop(totalSeconds, deadline, label = '') {
	for (let s = 0; s < totalSeconds; s++) {
		if (stopRequested) return false
		if (deadline && Date.now() >= deadline) return false
		const remaining = totalSeconds - s
		if (label && s > 0 && (s % 15 === 0 || remaining === 5)) {
			pushLog('info', `⏳ ${label}: ${fmtWait(remaining)} remaining...`)
		}
		await new Promise(r => setTimeout(r, 1000))
	}
	return !stopRequested && !(deadline && Date.now() >= deadline)
}

/** Per-account AI switch: account override wins over the global "useAi" flag */
function aiEnabledFor(platform, slot) {
	const override = automationSettings.accountUseAi?.[`${platform}-${slot}`]
	if (override === true || override === false) return override
	return automationSettings.useAi !== false
}

// ── State ──────────────────────────────────────
let currentOp    = null   // e.g. 'login-pinterest-1', 'run', 'dry-run'
let stopRequested = false
const sseClients  = new Set()
const logBuffer   = []    // last 300 entries
const loginBrowsers = {}  // key → browser
const auditBrowsers = {}  // key → { browser, context, page }
let automationSettings = loadAutomationSettings()

// ── Logging / broadcast ───────────────────────
function pushLog(level, msg) {
	const entry = { ts: Date.now(), level, msg }
	logBuffer.push(entry)
	if (logBuffer.length > 300) logBuffer.shift()
	const text = JSON.stringify(entry)
	for (const r of sseClients) try { r.write(`data: ${text}\n\n`) } catch { /**/ }
	console.log(`[${level}] ${msg}`)
}

// Hook all sub-module loggers directly to SSE stream
onLog((level, msg) => {
	pushLog(level, msg)
})

let pushStateTimer = null
function pushStateNow() {
	if (pushStateTimer) {
		clearTimeout(pushStateTimer)
		pushStateTimer = null
	}
	if (sseClients.size === 0) return
	const state = getState()
	const text = `event: state\ndata: ${JSON.stringify(state)}\n\n`
	for (const r of sseClients) try { r.write(text) } catch { /**/ }
}

function pushState() {
	if (sseClients.size === 0) return
	if (pushStateTimer) return
	pushStateTimer = setTimeout(() => {
		pushStateTimer = null
		pushStateNow()
	}, 60)
	pushStateTimer.unref?.()
}

// Broadcast updated state to all connected dashboard clients whenever any browser opens or closes
onBrowserRegistryChange(() => {
	pushState()
})

// ── State builder ─────────────────────────────

/** Cache parsed storage-state validity, keyed by file mtime, to avoid re-parsing on every tick. */
const sessionCache = new Map()

function hasValidSavedSession(platform, authFile) {
	let stat
	try {
		stat = fs.statSync(authFile)
	} catch {
		sessionCache.delete(authFile)
		return false
	}

	const cached = sessionCache.get(authFile)
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.checkedAt > Date.now() - 60_000) {
		return cached.valid
	}

	let valid = false
	try {
		const state = JSON.parse(fs.readFileSync(authFile, 'utf8'))
		if (Array.isArray(state.cookies)) {
			const now = Date.now() / 1000
			valid = state.cookies.some(cookie => {
				const unexpired = cookie.expires === -1 || cookie.expires === 0 || cookie.expires > now
				if (!unexpired) return false
				return cookie.domain.includes('pinterest.com') && cookie.name === '_auth' && cookie.value === '1'
			})
		}
	} catch { valid = false }

	sessionCache.set(authFile, { mtimeMs: stat.mtimeMs, valid, checkedAt: Date.now() })
	return valid
}

/** Slot numbers with a verified session, checked from one directory listing. */
function activeSlotsFor(platform) {
	return savedSessionSlots(platform).filter(slot => hasValidSavedSession(platform, authFileFor(platform, slot)))
}

function boardListFor(key, savedBoards) {
	if (Array.isArray(savedBoards)) return savedBoards.map(b => String(b).trim()).filter(Boolean)
	if (savedBoards) return String(savedBoards).split(/[\n,;]+/).map(b => b.trim()).filter(Boolean)
	return []
}

function getState() {
	const accounts = loadAccounts()
	const boardStore = loadBoardStore()
	const folderQueue = scanFolders()
	const slots = {}

	for (const platform of PLATFORMS) {
		slots[platform] = []
		// Only report slots that exist (have a session file or saved metadata),
		// instead of emitting 50 placeholder objects per platform on every tick.
		const known = new Set(savedSessionSlots(platform))
		for (const key of Object.keys(accounts)) {
			const match = key.match(new RegExp(`^${platform}-(\\d+)$`))
			if (match) known.add(Number(match[1]))
		}

		for (const s of [...known].sort((a, b) => a - b)) {
			const key = `${platform}-${s}`
			const loggedIn = hasValidSavedSession(platform, authFileFor(platform, s))
			const meta = accounts[key] || {}
			const detailedBoards = platform === 'pinterest'
				? boardsForSlot(s).map(b => ({
					...b,
					folderName: getFolderNameForBoard(s, b.name),
					allowedTagTopics: getAllowedTagTopicsForBoard(s, b.name),
				}))
				: []
			const inactiveBoards = platform === 'pinterest'
				? inactiveBoardsForSlot(s).map(b => ({
					...b,
					folderName: getFolderNameForBoard(s, b.name),
				}))
				: []
			const syncedBoards = platform === 'pinterest' ? boardNamesForSlot(s) : []
			const totalPins = detailedBoards.reduce((sum, b) => sum + (Number(b.pinCount) || 0), 0)
			const boardsWithoutAllowedTopics = platform === 'pinterest'
				? detailedBoards.filter(b => !b.allowedTagTopics || b.allowedTagTopics.length === 0).map(b => b.name)
				: []
			const missingBoardFolders = platform === 'pinterest'
				? checkMissingBoardFoldersForSlot(s)
				: { missingImages: [], missingVideos: [], allExist: true }
			const folderTree = platform === 'pinterest'
				? getAccountFolderTree(s)
				: null
			const rootWarnings = folderQueue.filter(i => i.isRootFile && i.assignedSlot === s).map(i => i.skippedReason)

			slots[platform].push({
				slot: s, loggedIn,
				username: meta.username || null,
				displayName: meta.displayName || null,
				email: meta.email || null,
				avatarUrl: meta.avatarUrl || null,
				profileLink: meta.profileLink || null,
				loginAt: meta.loginAt || null,
				postedToday: publishedToday(platform, s),
				boards: boardListFor(key, automationSettings.accountBoards?.[key]),
				syncedBoards,
				boardDetails: detailedBoards,
				inactiveBoards,
				missingBoardFolders,
				folderTree,
				rootWarnings,
				totalPins,
				boardsWithoutAllowedTopics,
				boardsSyncedAt: boardStore[key]?.syncedAt || null,
				activeBoards: platform === 'pinterest' ? allowedBoards(s, automationSettings) : [],
				links: boardListFor(key, automationSettings.accountLinks?.[key]),
				aiEnabled: aiEnabledFor(platform, s),
				browserOpen: Boolean(auditBrowsers[key]) || isSlotBrowserOpen(s),
				warmup: platform === 'pinterest' ? getAccountWarmupStage(s) : null,
			})
		}
	}

	const knownSlots = Object.fromEntries(
		PLATFORMS.map(platform => [platform, slots[platform].filter(s => s.loggedIn).map(s => s.slot)]),
	)

	const verInfo = getLocalVersionInfo()
	return {
		version: verInfo.version,
		versionInfo: verInfo,
		updateInfo: cachedUpdateInfo,
		slots,
		warmupStatus: loadWarmupStatus(),
		postedToday: {
			pinterest: publishedToday('pinterest'),
		},
		dailyCap: getDailyCap(),
		maxSlots: MAX_SLOTS,
		running: !!currentOp,
		operation: currentOp,
		openBrowsersCount: Math.max(
			getManagedBrowsersCount(),
			Object.keys(auditBrowsers).length + Object.keys(loginBrowsers).length + activeWarmupBrowsers.size,
		),
		screens: getConnectedScreens(),
		automation: automationSettings,
		analytics: getAnalyticsData({ knownSlots, dailyTarget: getDailyCap() }),
		folderQueue,
		today: todayInDhaka(),
		contentRoot: contentRoot(),
		defaultContentRoot: DEFAULT_CONTENT_ROOT,
		folders: {
			root: FOLDER.root,
			pinterest: {
				queue:  FOLDER.pinterest.queue,
				posted: FOLDER.pinterest.posted,
			},
			skipped: FOLDER.skipped,
		},
	}
}

// ── Folder scanner ────────────────────────────
const IMG_EXTS  = new Set(['.jpg','.jpeg','.png','.gif','.webp','.avif'])
const VID_EXTS  = new Set(['.mp4','.mov','.avi','.webm','.mkv'])
const MEDIA_EXTS = new Set([...IMG_EXTS, ...VID_EXTS])

let folderScanCache = { ts: 0, items: null, byPath: new Map() }
const FOLDER_SCAN_TTL_MS = 2500

function invalidateFolderCache() {
	folderScanCache = { ts: 0, items: null, byPath: new Map() }
	if (LocalCaptionResolver._dirCache) LocalCaptionResolver._dirCache.clear()
	if (LocalCaptionResolver._siblingCache) LocalCaptionResolver._siblingCache.clear()
}

function scanFolders(force = false) {
	const now = Date.now()
	if (!force && folderScanCache.items && (now - folderScanCache.ts) < FOLDER_SCAN_TTL_MS) {
		return folderScanCache.items
	}

	const result = []

	for (const platform of PLATFORMS) {
		const queueDir = FOLDER[platform].queue
		if (!fs.existsSync(queueDir)) continue

		result.push(...scanDirRecursive(queueDir, platform, null, ''))
	}

	const byPath = new Map()
	for (const item of result) {
		byPath.set(path.resolve(item.fullPath).toLowerCase(), item)
	}
	folderScanCache = { ts: Date.now(), items: result, byPath }
	return result
}

function scanDirRecursive(dir, platform, inheritedSlot = null, inheritedAccount = '', inheritedBoard = '', inMediaContainer = false) {
	const items = []
	if (!fs.existsSync(dir)) return items

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true })
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				// Ignore Posted and archive subfolders from queue scanning
				if (/^(?:posted|archive|skipped|trash)$/i.test(entry.name)) continue

				let subSlot = inheritedSlot
				let subAccName = inheritedAccount
				let subBoard = inheritedBoard
				let subInMediaContainer = inMediaContainer

				const match = entry.name.match(/(?:Account|Slot|#)\s*(\d+)/i)
				if (match) {
					subSlot = parseInt(match[1], 10)
					subAccName = entry.name
					subBoard = ''
					subInMediaContainer = false
				} else if (inheritedSlot != null) {
					if (/^(?:images|videos|photos|clips)$/i.test(entry.name)) {
						// Media container directory (Images / Videos)
						subBoard = ''
						subInMediaContainer = true
					} else {
						// Subfolder under Images/Videos or Account is a board subfolder
						const resolvedBoard = getBoardNameFromFolder(subSlot, entry.name)
						const inactiveList = inactiveBoardsForSlot(subSlot)
						const isInactive = inactiveList.some(b => b.name.toLowerCase() === resolvedBoard.toLowerCase())
						subBoard = isInactive ? `__INACTIVE__${resolvedBoard}` : resolvedBoard
						subInMediaContainer = false
					}
				}
				items.push(...scanDirRecursive(fullPath, platform, subSlot, subAccName || entry.name, subBoard, subInMediaContainer))
			} else if (entry.isFile() && MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
				const stat = fs.statSync(fullPath)
				const meta = readSidecar(fullPath)
				const ext = path.extname(entry.name).toLowerCase()
				const containerName = path.basename(dir)

				// Safety Rule: Files in Images/Videos or Account root without a board subfolder
				if (!inheritedBoard) {
					const skippedReason = `File "${entry.name}" is in ${containerName} root without a board subfolder — skipped. Move it to ${containerName}\\<Board Name>\\ to post.`
					items.push({
						platform,
						file: entry.name,
						fullPath,
						sizeKB: Math.round(stat.size / 1024),
						ext,
						kind: VID_EXTS.has(ext) ? 'video' : 'image',
						hasMeta: false,
						meta,
						folderBoard: null,
						assignedSlot: inheritedSlot,
						assignedAccount: inheritedAccount,
						folderName: containerName,
						modifiedAt: stat.mtime.toISOString(),
						isRootFile: true,
						invalid: true,
						skippedReason,
						error: skippedReason,
					})
					continue
				}

				// If board is inactive/archived, do not scan for posting
				if (inheritedBoard.startsWith('__INACTIVE__')) {
					const actualName = inheritedBoard.replace('__INACTIVE__', '')
					items.push({
						platform,
						file: entry.name,
						fullPath,
						sizeKB: Math.round(stat.size / 1024),
						ext,
						kind: VID_EXTS.has(ext) ? 'video' : 'image',
						hasMeta: false,
						meta,
						folderBoard: actualName,
						assignedSlot: inheritedSlot,
						assignedAccount: inheritedAccount,
						folderName: containerName,
						modifiedAt: stat.mtime.toISOString(),
						isRootFile: false,
						isInactiveBoard: true,
						invalid: true,
						error: `Board "${actualName}" is inactive/archived`,
					})
					continue
				}

				// Hard mapping: subfolder name IS the board
				const folderBoard = inheritedBoard
				let sidecarMismatch = false
				let sidecarError = null
				if (meta.board && meta.board.trim().toLowerCase() !== folderBoard.toLowerCase()) {
					sidecarMismatch = true
					sidecarError = `Sidecar board "${meta.board}" does not match folder board "${folderBoard}"`
				} else {
					meta.board = folderBoard
				}

				const hasMeta = platform === 'pinterest'
					? !!String(meta.title ?? '').trim()
					: !!String(meta.text ?? '').trim()

				items.push({
					platform,
					file: entry.name,
					fullPath,
					sizeKB: Math.round(stat.size / 1024),
					ext,
					kind: VID_EXTS.has(ext) ? 'video' : 'image',
					hasMeta,
					meta,
					folderBoard,
					assignedSlot: inheritedSlot,
					assignedAccount: inheritedAccount,
					folderName: containerName,
					modifiedAt: stat.mtime.toISOString(),
					isRootFile: false,
					invalid: sidecarMismatch,
					error: sidecarError,
				})
			}
		}
	} catch { /**/ }

	return items
}

// ── Move file helper ──────────────────────────
async function moveFile(src, destDir) {
	await fsPromises.mkdir(destDir, { recursive: true })
	const destBase = path.join(destDir, path.basename(src))
	let dest = destBase
	let i = 1
	while (fs.existsSync(dest)) {
		const ext = path.extname(src)
		dest = path.join(destDir, path.basename(src, ext) + `-${i}` + ext)
		i++
	}
	await fsPromises.rename(src, dest).catch(async () => {
		// cross-drive: copy then delete
		await fsPromises.copyFile(src, dest)
		await fsPromises.unlink(src).catch(() => { /**/ })
	})
	invalidateFolderCache()
	return dest
}

// ── Reserved Pinterest URLs and system paths — NEVER treat as an account handle ──
const RESERVED_PINTEREST_HANDLES = new Set([
	'me', 'login', 'ideas', 'today', 'settings', 'edit-profile',
	'pin-creation-tool', 'pin-builder', 'homefeed', 'business',
	'news_hub', 'notifications', 'messages', 'search', 'explore',
	'following', 'saved', 'null', 'undefined',
])

// ── Login ─────────────────────────────────────
async function doLogin(platform, slot) {
	ensureDirs()
	const key = `${platform}-${slot}`
	const authFile = authFileFor(platform, slot)

	const homeUrl = 'https://www.pinterest.com/login/'

	pushLog('info', `Opening browser for Pinterest account #${slot}...`)

	// Force a visible window — use launch() not launchPersistentContext
	// so the window always comes to front regardless of server window state
	const browser = await launchBrowser({
		headless: false,
		args: [
			'--start-maximized',
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
		],
	})
	loginBrowsers[key] = browser

	// Load existing session if any
	const contextOpts = { viewport: null, acceptDownloads: false }
	if (hasValidSavedSession(platform, authFile)) contextOpts.storageState = authFile

	let context = null
	let page = null
	let managed = null
	try {
		context = await browser.newContext(contextOpts)
		page = await context.newPage()
		let browserGone = false
		managed = registerManagedBrowser(browser, context, {
			id: `login-${key}`,
			kind: 'login',
			slot,
			authFile,
			onClosed: () => {
				browserGone = true
				delete loginBrowsers[key]
			},
		})
		await page.goto(homeUrl, { timeout: 60000, waitUntil: 'domcontentloaded' })
		await page.bringToFront()

		pushLog('info', `✅ Browser is open for Pinterest #${slot}. Log in fully, then wait for your real home feed — window closes automatically once we verify it.`)

		// Poll for a genuine authenticated session — no Enter needed.
		// Pinterest's "_auth" cookie is 1 only when actually authenticated.
		const SEL = selectors.pinterest
		const deadline = Date.now() + 12 * 60 * 1000
		let verified = false
		let savedOnce = false
		let authTicks = 0
		browser.on('disconnected', () => { browserGone = true })

		while (Date.now() < deadline && !stopRequested && !browserGone) {
			for (let t = 0; t < 6 && !stopRequested && !browserGone; t++) {
				await new Promise(r => setTimeout(r, 500))
				if (page.isClosed()) { browserGone = true; break }
			}
			if (browserGone || page.isClosed()) { browserGone = true; break }

			let cookies = []
			try { cookies = await context.cookies() } catch { break /* window closed by user */ }
			if (!cookiesAuthenticated(cookies)) { authTicks = 0; continue }

			// Persist the moment Pinterest says we are authenticated, so closing the
			// window early (or a flaky UI check) can never lose a successful login.
			const saveRes = await saveSessionSafely(context, authFile)
			if (saveRes.saved && saveRes.status === 'authenticated') {
				if (!savedOnce) pushLog('info', `🔐 Pinterest #${slot}: login detected — session saved. Verifying home feed...`)
				savedOnce = true
				sessionCache.delete(authFile)
			}

			// Confirm the page itself is not still a login/signup screen.
			try {
				const stillOnLoginUrl = /\/login|\/signup/i.test(page.url())
				if (stillOnLoginUrl) { authTicks = 0; continue }
				authTicks++
				const loggedOutUi = await looksLoggedOut(page, SEL.loggedOut)
				// Either the UI looks logged in, or the auth cookie has held steady
				// off the login page for several ticks (UI text checks can be flaky).
				if (!loggedOutUi || authTicks >= 3) { verified = true; break }
			} catch { /* page mid-navigation — retry next tick */ }
		}

		if (!verified && !savedOnce) {
			throw new Error(
				browserGone
					? `${platform} #${slot}: the login window was closed before Pinterest confirmed the login. Click Login and try again.`
					: `${platform} login timed out or could not be verified. Please try again, and wait ` +
					  `until your real home feed is fully visible before the browser closes.`,
			)
		}
		if (!verified) pushLog('warn', `Pinterest #${slot}: home feed check was inconclusive, but an authenticated session was saved.`)

		// Final save while the context is still alive (cookies may have rotated)
		if (!browserGone) await saveSessionSafely(context, authFile)
		sessionCache.delete(authFile)
		if (browserGone) {
			// Window already closed — skip profile detection; keep existing metadata.
			const accounts = loadAccounts()
			accounts[key] = { ...(accounts[key] || { username: `Account ${slot}` }), loginAt: new Date().toISOString() }
			saveAccounts(accounts)
			pushLog('success', `✓ ${platform} #${slot} session saved!`)
			return
		}

		// Try to detect username from page
		let username = null
		let profileLink = null
		try {
			// Pinterest profile link & handle detection
			try {
				await page.goto('https://www.pinterest.com/me/', { timeout: 35000, waitUntil: 'domcontentloaded' })
				await page.waitForTimeout(3000)
				const finalUrl = page.url()
				const match = finalUrl.match(/pinterest\.com\/([a-zA-Z0-9_\-\.]+)\/?/)
				if (match && !RESERVED_PINTEREST_HANDLES.has(match[1].toLowerCase())) {
					username = match[1]
					profileLink = `https://www.pinterest.com/${username}/`
				}
			} catch {}
			if (!profileLink) {
				try {
					const meLink = await page.$('a[href*="/"][data-test-id*="profile"], [data-test-id="header-avatar"] a, [data-test-id="rootNavProfile"] a, [data-test-id="header-profile"] a')
					const href = await meLink?.getAttribute('href')
					if (href) {
						const clean = href.replace(/^\/|\/$/g, '')
						if (clean && !clean.includes('/') && !RESERVED_PINTEREST_HANDLES.has(clean.toLowerCase())) {
							username = clean
							profileLink = `https://www.pinterest.com/${clean}/`
						}
					}
				} catch {}
			}
			if (!profileLink) {
				username = `Account ${slot}`
				profileLink = `https://www.pinterest.com/`
			}
		} catch { /**/ }

		// Also detect the logged-in account's email / Gmail from account settings
		let detectedEmail = null
		try {
			detectedEmail = await readPinterestEmailFromPage(page)
		} catch {}

		// Save account metadata — protect against overwriting valid existing handle
		const accounts = loadAccounts()
		const existingAcc = accounts[key] || {}
		const isBadHandle = (u) => !u || RESERVED_PINTEREST_HANDLES.has(String(u).toLowerCase()) || String(u).startsWith('Account ')

		const resolvedUsername = (!isBadHandle(username) ? username : null)
			|| (!isBadHandle(existingAcc.username) ? existingAcc.username : null)
			|| `Account ${slot}`

		const meta = await fetchPinterestProfileMeta(resolvedUsername).catch(() => null)
		accounts[key] = {
			username: (!isBadHandle(meta?.username) ? meta.username : null) || resolvedUsername,
			displayName: meta?.displayName || existingAcc.displayName || resolvedUsername,
			email: detectedEmail || existingAcc.email || null,
			avatarUrl: meta?.avatarUrl || existingAcc.avatarUrl || null,
			profileLink: meta?.profileLink || (resolvedUsername.startsWith('Account ') ? 'https://www.pinterest.com/' : `https://www.pinterest.com/${resolvedUsername}/`),
			loginAt: new Date().toISOString(),
		}
		saveAccounts(accounts)

		pushLog('success', `✓ ${platform} #${slot} saved!${resolvedUsername ? ` @${resolvedUsername}` : ''}${accounts[key].email ? ` (${accounts[key].email})` : ''} Browser closing...`)
		await page.waitForTimeout(1500)

	} finally {
		managed?.unregister?.()
		await context?.close().catch(() => { /**/ })
		await browser.close().catch(() => { /**/ })
		delete loginBrowsers[key]
	}
}

async function fetchPinterestProfileMeta(rawUsername) {
	if (!rawUsername) return null
	const username = String(rawUsername).replace(/^@/, '').trim()
	if (!username || username.startsWith('Account ') || RESERVED_PINTEREST_HANDLES.has(username.toLowerCase())) return null
	try {
		const res = await fetch(`https://www.pinterest.com/${username}/`, {
			headers: {
				'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
				'Accept': 'text/html',
			},
		})
		if (!res.ok) return null
		const html = await res.text()

		let displayName = null
		let avatarUrl = null
		let canonicalUsername = username

		// 1. Direct authoritative extraction from Pinterest embedded profile script
		const fnMatch = html.match(/"full_name":\s*"([^"]+)"/)
		if (fnMatch) {
			try {
				displayName = JSON.parse(`"${fnMatch[1]}"`)
			} catch {
				displayName = fnMatch[1]
			}
		}

		const unMatch = html.match(/"username":\s*"([^"]+)"/)
		if (unMatch && !RESERVED_PINTEREST_HANDLES.has(unMatch[1].toLowerCase())) {
			canonicalUsername = unMatch[1]
		}

		const imgMatch = html.match(/"image_xlarge_url":\s*"([^"]+)"/) || html.match(/"image_large_url":\s*"([^"]+)"/)
		if (imgMatch) {
			avatarUrl = imgMatch[1].replace(/\\u002F/g, '/').replace(/\\/g, '')
		}

		// 2. High-fidelity HTML fallback if JSON script is obfuscated
		if (!displayName) {
			const titleTag = html.match(/<title>([^<]+)<\/title>/i)?.[1] || ''
			const cleaned = titleTag
				.replace(/\s*\([^\)]+\)\s*-\s*Profile\s*\|\s*Pinterest$/i, '')
				.replace(/\s*\|\s*Pinterest$/i, '')
				.trim()
			displayName = cleaned || null
		}

		if (!avatarUrl) {
			const avatarMatch = html.match(/https:\/\/i\.pinimg\.com\/(?:280x280_RS|150x150|75x75_RS)[^\s"'<>]+\.(?:jpg|png|webp)/i)
			if (avatarMatch) avatarUrl = avatarMatch[0]
		}

		return {
			username: canonicalUsername,
			displayName: displayName || canonicalUsername,
			avatarUrl: avatarUrl || null,
			profileLink: `https://www.pinterest.com/${canonicalUsername}/`,
		}
	} catch {
		return null
	}
}

async function readPinterestEmailFromPage(page) {
	try {
		await page.goto('https://www.pinterest.com/settings/account-settings/', { timeout: 25000, waitUntil: 'domcontentloaded' })
		await page.waitForTimeout(2500)
		const email = await page.evaluate(() => {
			const inp = document.querySelector('input[type="email"], input[name="email"], input[id*="email" i]')
			const fromInp = inp?.value?.trim() || ''
			if (fromInp && fromInp.includes('@')) return fromInp
			const html = document.documentElement?.innerHTML || ''
			const fromJson = html.match(/"email"\s*:\s*"([^"]+@[^"]+)"/)?.[1] || ''
			if (fromJson && !fromJson.includes('pinterest.com')) return fromJson
			const text = document.body?.innerText || ''
			const fromText = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0] || ''
			return fromText && !fromText.includes('pinterest.com') ? fromText : null
		})
		return email ? String(email).trim() : null
	} catch {
		return null
	}
}

async function fetchPinterestEmailForSlot(slot) {
	const authFile = authFileFor('pinterest', slot)
	if (!hasValidSavedSession('pinterest', authFile)) return null
	let browser = null
	let context = null
	try {
		browser = await launchBrowser({ headless: true })
		context = await browser.newContext({ storageState: authFile, locale: 'en-US' })
		await applyStealthEvasions(context, { slot }).catch(() => {})
		const page = await context.newPage()
		const email = await readPinterestEmailFromPage(page)
		await saveSessionSafely(context, authFile).catch(() => {})
		return email
	} catch {
		return null
	} finally {
		await context?.close().catch(() => {})
		await browser?.close().catch(() => {})
	}
}

async function refreshAccountProfile(platform, slot) {
	const key = `${platform}-${slot}`
	const accounts = loadAccounts()
	const acc = accounts[key]
	if (!acc || !acc.username) return { ok: false, error: 'Account not found' }

	if (platform === 'pinterest') {
		let changed = false
		const meta = await fetchPinterestProfileMeta(acc.username)
		if (meta) {
			if (meta.avatarUrl && meta.avatarUrl !== acc.avatarUrl) {
				acc.avatarUrl = meta.avatarUrl
				changed = true
			}
			if (meta.displayName && meta.displayName !== acc.displayName) {
				acc.displayName = meta.displayName
				changed = true
			}
			if (meta.username && meta.username !== acc.username && !RESERVED_PINTEREST_HANDLES.has(meta.username.toLowerCase())) {
				acc.username = meta.username
				acc.profileLink = meta.profileLink
				changed = true
			}
		}
		if (!acc.email && hasValidSavedSession('pinterest', authFileFor('pinterest', slot))) {
			const email = await fetchPinterestEmailForSlot(slot).catch(() => null)
			if (email && email !== acc.email) {
				acc.email = email
				changed = true
			}
		}
		if (changed) {
			accounts[key] = acc
			saveAccounts(accounts)
			pushLog('success', `✓ Refreshed profile for Pinterest #${slot} (@${acc.username}${acc.email ? ` · ${acc.email}` : ''}): "${acc.displayName || acc.username}"`)
			pushState()
		}
		return { ok: true, slot, account: acc, changed }
	}
	return { ok: true, slot, account: acc, changed: false }
}

async function refreshAllProfiles(platform = 'pinterest') {
	const accounts = loadAccounts()
	let anyChanged = false
	const results = []
	for (const key of Object.keys(accounts)) {
		if (!key.startsWith(`${platform}-`)) continue
		const match = key.match(new RegExp(`^${platform}-(\\d+)$`))
		if (!match) continue
		const slot = Number(match[1])
		const acc = accounts[key]
		if (!acc?.username) continue
		try {
			let changed = false
			const meta = await fetchPinterestProfileMeta(acc.username)
			if (meta) {
				if (meta.avatarUrl && meta.avatarUrl !== acc.avatarUrl) {
					acc.avatarUrl = meta.avatarUrl
					changed = true
				}
				if (meta.displayName && meta.displayName !== acc.displayName) {
					acc.displayName = meta.displayName
					changed = true
				}
				if (meta.username && meta.username !== acc.username && !RESERVED_PINTEREST_HANDLES.has(meta.username.toLowerCase())) {
					acc.username = meta.username
					acc.profileLink = meta.profileLink
					changed = true
				}
			}
			if (!acc.email && hasValidSavedSession('pinterest', authFileFor('pinterest', slot))) {
				const email = await fetchPinterestEmailForSlot(slot).catch(() => null)
				if (email && email !== acc.email) {
					acc.email = email
					changed = true
				}
			}
			if (changed) {
				anyChanged = true
				results.push({ slot, username: acc.username, displayName: acc.displayName, email: acc.email || null })
			}
		} catch (err) {
			console.warn(`[Profile Refresh] Failed for #${slot} (@${acc.username}): ${err.message}`)
		}
	}
	if (anyChanged) {
		saveAccounts(accounts)
		pushLog('success', `✓ Refreshed profile info for ${results.length} Pinterest account(s)!`)
		pushState()
	}
	return { ok: true, count: results.length, updated: results }
}

// ── Auto-recovery ─────────────────────────────
// When an account becomes logged-in again (dashboard login, login inside the audit
// window, or a session file written by `npm run auth:pinterest`) the profile and
// boards are refreshed automatically so every tool for that account comes back
// without restarting the server.
const recoveringSlots = new Set()
const recoveredAt = new Map()
const boardSyncInFlight = new Map()

async function syncAccountBoardsSafe(opts) {
	const slot = Number(opts?.slot)
	if (boardSyncInFlight.has(slot)) {
		return boardSyncInFlight.get(slot)
	}
	const p = syncAccountBoards(opts).finally(() => {
		boardSyncInFlight.delete(slot)
		invalidateFolderCache()
	})
	boardSyncInFlight.set(slot, p)
	return p
}

function scheduleAccountRecovery(slot, reason = '') {
	slot = Number(slot)
	if (!Number.isInteger(slot) || recoveringSlots.has(slot)) return
	if (Date.now() - (recoveredAt.get(slot) || 0) < 90_000) return
	recoveringSlots.add(slot)
	setTimeout(async () => {
		try {
			const authFile = authFileFor('pinterest', slot)
			sessionCache.delete(authFile)
			if (!hasValidSavedSession('pinterest', authFile)) return
			await refreshAccountProfile('pinterest', slot).catch(() => {})
			const result = await syncAccountBoardsSafe({
				slot,
				headless: true,
				logger: { info: m => pushLog('info', m), warn: m => pushLog('warn', m), error: m => pushLog('error', m) },
			}).catch(err => ({ ok: false, error: err.message }))
			automationSettings = loadAutomationSettings()
			if (result.ok) {
				pushLog('success', `✓ Pinterest #${slot} recovered${reason ? ` (${reason})` : ''}: ${result.boards.length} board(s) ready — all tools are available again.`)
			} else {
				pushLog('warn', `Pinterest #${slot} is logged in, but board sync needs attention: ${result.error}`)
			}
		} catch (err) {
			pushLog('warn', `Auto-recovery for Pinterest #${slot} failed: ${err.message}`)
		} finally {
			recoveredAt.set(slot, Date.now())
			recoveringSlots.delete(slot)
			pushState()
		}
	}, 1500)
}

/** Detect sessions that appear/disappear on disk and react without a restart. */
let lastLoggedInSlots = null
function watchSessions() {
	const now = new Set(activeSlotsFor('pinterest'))
	if (lastLoggedInSlots) {
		let changed = false
		for (const s of now) {
			if (lastLoggedInSlots.has(s)) continue
			changed = true
			pushLog('success', `🔐 Pinterest #${s}: valid session detected — restoring account tools...`)
			scheduleAccountRecovery(s, 'session restored')
		}
		for (const s of lastLoggedInSlots) {
			if (now.has(s)) continue
			changed = true
			pushLog('warn', `⚠ Pinterest #${s}: session expired. Click "🔄 Login" on the Accounts tab (or log in inside "Audit / Open") — it will be restored automatically.`)
		}
		if (changed) pushState()
	}
	lastLoggedInSlots = now
}

// ── Logout ────────────────────────────────────
async function doLogout(platform, slot) {
	const key = `${platform}-${slot}`
	const authFile = authFileFor(platform, slot)

	if (fs.existsSync(authFile)) fs.unlinkSync(authFile)
	try { fs.unlinkSync(lastGoodFileFor(authFile)) } catch { /* none */ }
	sessionCache.delete(authFile)

	const accounts = loadAccounts()
	delete accounts[key]
	saveAccounts(accounts)

	pushLog('info', `${platform} #${slot} logged out.`)
	pushState()
}

// ── Interactive Audit / Manual Browsing ────────────────
function resolvePinterestAuditUrl(accountInfo, target = 'profile') {
	const rawUser = String(accountInfo?.username || '').replace(/^@+/, '').trim()
	const validUser = rawUser && !rawUser.startsWith('Account ') && !RESERVED_PINTEREST_HANDLES.has(rawUser.toLowerCase()) ? rawUser : ''
	const t = String(target || 'profile').toLowerCase()
	if (t === 'analytics' || t === 'hub' || t === 'dashboard') {
		return 'https://www.pinterest.com/business/hub/'
	}
	if (t === 'pins' || t === 'created') {
		return validUser ? `https://www.pinterest.com/${validUser}/_created/` : 'https://www.pinterest.com/homefeed/'
	}
	if (t === 'feed' || t === 'home') {
		return 'https://www.pinterest.com/homefeed/'
	}
	return validUser ? `https://www.pinterest.com/${validUser}/` : 'https://www.pinterest.com/homefeed/'
}

async function openAccountBrowser(platform, slot, target = 'profile') {
	ensureDirs()
	const key = `${platform}-${slot}`
	const authFile = authFileFor(platform, slot)
	const accounts = loadAccounts()
	const accountInfo = accounts[key] || {}
	const reqTarget = String(target || 'profile').toLowerCase()
	const targetUrl = resolvePinterestAuditUrl(accountInfo, reqTarget)

	if (auditBrowsers[key]) {
		try {
			if (auditBrowsers[key].page && !auditBrowsers[key].page.isClosed()) {
				await auditBrowsers[key].page.goto(targetUrl, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch(() => {})
				await auditBrowsers[key].page.bringToFront().catch(() => {})
				pushLog('info', `🔍 Account #${slot} browser navigated to ${reqTarget} (${targetUrl}) and brought to front.`)
				return { ok: true, alreadyOpen: true, target: reqTarget, url: targetUrl }
			}
		} catch {
			delete auditBrowsers[key]
		}
	}

	const hasSession = hasValidSavedSession(platform, authFile)

	pushLog('info', `Launching interactive audit browser for Account #${slot}${accountInfo.username ? ` (@${accountInfo.username})` : ''} → ${reqTarget} (${targetUrl})...`)

	const browser = await launchBrowser({
		headless: false,
		args: [
			'--start-maximized',
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
		],
	})

	const contextOpts = {
		viewport: null,
		acceptDownloads: true,
	}
	if (hasSession) {
		contextOpts.storageState = authFile
	}

	const context = await browser.newContext(contextOpts)
	await applyStealthEvasions(context, { slot }).catch(() => {})
	const page = await context.newPage()

	auditBrowsers[key] = { browser, context, page }
	pushState()

	// Autosave: the user may log in (or re-login) inside this window and then just
	// close it. Once a window is closed its cookies can no longer be read, so the
	// session is persisted continuously while the window is open.
	let wasAuthenticated = hasSession
	let lastAutosave = 0
	const autosave = async (why) => {
		const now = Date.now()
		if (why === 'tick' && now - lastAutosave < 12000) return
		lastAutosave = now
		const r = await saveSessionSafely(context, authFile).catch(() => ({ saved: false }))
		if (r.saved) sessionCache.delete(authFile)
		if (r.status === 'authenticated' && !wasAuthenticated) {
			wasAuthenticated = true
			const currAccounts = loadAccounts()
			currAccounts[key] = { ...(currAccounts[key] || { username: `Account ${slot}` }), loginAt: new Date().toISOString() }
			saveAccounts(currAccounts)
			pushLog('success', `🔐 Pinterest #${slot}: login detected in the open browser — session saved. Account restored.`)
			pushState()
			recoveredAt.delete(slot)
			scheduleAccountRecovery(slot, 'login in audit browser')
		} else if (r.status === 'logged-out' && wasAuthenticated) {
			wasAuthenticated = false
			pushLog('warn', `Pinterest #${slot}: this browser is logged out. Log in inside the window — it will be saved automatically.`)
			pushState()
		}
	}
	const autosaveTimer = setInterval(() => { autosave('tick').catch(() => {}) }, 15000)
	autosaveTimer.unref?.()

	let cleanedUp = false
	const cleanup = (closedByUser = false) => {
		if (cleanedUp) return
		cleanedUp = true
		clearInterval(autosaveTimer)
		if (auditBrowsers[key] && auditBrowsers[key].browser === browser) {
			delete auditBrowsers[key]
			pushLog('info', `✓ Closed browser for Account #${slot}${closedByUser ? ' (closed from browser window)' : ''}. Session state saved.`)
			pushState()
		}
	}

	const managed = registerManagedBrowser(browser, context, {
		id: `audit-${key}`,
		kind: 'audit',
		slot,
		authFile,
		onClosed: ({ closedByUser }) => {
			sessionCache.delete(authFile)
			cleanup(closedByUser)
		},
	})
	auditBrowsers[key].managed = managed

	page.on('close', () => {
		autosave('page-close').catch(() => {})
	})
	context.on('close', () => cleanup(false))
	browser.on('disconnected', () => cleanup(false))

	// Detect the username only when we don't know it yet. Previously ANY profile the
	// user clicked on (or /pin/…, /homefeed/) overwrote this account's username.
	page.on('framenavigated', async frame => {
		if (frame !== page.mainFrame()) return
		try {
			const currAccounts = loadAccounts()
			const known = currAccounts[key]?.username
			if (known && !String(known).startsWith('Account ') && !RESERVED_PINTEREST_HANDLES.has(String(known).toLowerCase())) return
			const currentUrl = page.url()
			const match = currentUrl.match(/pinterest\.com\/([a-zA-Z0-9_\-\.]+)\/?$/)
			if (match && !RESERVED_PINTEREST_HANDLES.has(match[1].toLowerCase()) && !['pin', 'board', 'business-hub', 'signup'].includes(match[1].toLowerCase())) {
				const detected = match[1]
				currAccounts[key] = {
					...(currAccounts[key] || {}),
					username: detected,
					profileLink: `https://www.pinterest.com/${detected}/`,
				}
				saveAccounts(currAccounts)
				pushState()
			}
		} catch {}
	})

	try {
		await page.goto(targetUrl, { timeout: 60000, waitUntil: 'domcontentloaded' })
		// Only bypass /business/hub/ redirect when user explicitly asked for the Home Feed
		if ((reqTarget === 'feed' || reqTarget === 'home') && (page.url().includes('/business/') || page.url().includes('business-hub') || page.url().includes('/me/'))) {
			pushLog('info', 'Detected business hub redirect — navigating to live Pinterest news feed...')
			await page.goto('https://www.pinterest.com/homefeed/', { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {})
		}
		await page.bringToFront()
		pushLog('success', `🌐 Audit browser opened for Account #${slot} (${reqTarget})! Logged-in live browsing active — window stays open until you close it.`)
	} catch (err) {
		pushLog('warn', `Could not navigate automatically: ${err.message}. Retrying target URL...`)
		await page.goto(targetUrl, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch(() => {})
	}

	return { ok: true, target: reqTarget, url: targetUrl }
}

async function closeAccountBrowser(platform, slot) {
	const key = `${platform}-${slot}`
	if (auditBrowsers[key]) {
		const { browser, context, managed } = auditBrowsers[key]
		if (browser) browser._closingFromTool = true
		managed?.unregister?.()
		delete auditBrowsers[key]
		const authFile = authFileFor(platform, slot)
		try {
			await saveSessionSafely(context, authFile).catch(() => {})
			sessionCache.delete(authFile)
			await context?.close().catch(() => {})
			await browser?.close().catch(() => {})
		} catch {}
		pushLog('info', `Closed audit browser for Account #${slot}.`)
		pushState()
	}
	return { ok: true }
}

async function closeAllBrowsers() {
	stopRequested = true
	let closed = 0

	// 0. Close all managed browsers across the entire application (create-pin, sync, warmup, audit, login)
	const managedClosed = await closeAllManagedBrowsers().catch(() => 0)
	closed += managedClosed

	// 1. Close all active parallel warmup browsers
	const warmupClosed = await closeAllWarmupBrowsers().catch(() => 0)
	closed = Math.max(closed, warmupClosed)

	// 2. Close all audit browsers
	const auditKeys = Object.keys(auditBrowsers)
	for (const key of auditKeys) {
		const item = auditBrowsers[key]
		delete auditBrowsers[key]
		if (item) {
			if (!managedClosed) closed++
			try {
				if (item.browser) item.browser._closingFromTool = true
				item.managed?.unregister?.()
				const parts = key.split('-')
				const platform = parts[0]
				const slot = Number(parts[1])
				const authFile = authFileFor(platform, slot)
				await saveSessionSafely(item.context, authFile).catch(() => {})
				sessionCache.delete(authFile)
				await item.context?.close().catch(() => {})
				await item.browser?.close().catch(() => {})
			} catch {}
		}
	}

	// 3. Close all login browsers (saving any verified session first)
	const loginKeys = Object.keys(loginBrowsers)
	for (const key of loginKeys) {
		const entry = loginBrowsers[key]
		delete loginBrowsers[key]
		if (entry) {
			if (!managedClosed) closed++
			try {
				const browser = entry.browser || entry
				if (browser) browser._closingFromTool = true
				const context = entry.context || browser.contexts?.()[0]
				if (context) {
					const parts = key.split('-')
					const authFile = authFileFor(parts[0], Number(parts[1]))
					await saveSessionSafely(context, authFile).catch(() => {})
					sessionCache.delete(authFile)
					await context.close().catch(() => {})
				}
				await browser.close().catch(() => {})
			} catch {}
		}
	}

	sessionCache.clear()
	currentOp = null
	pushLog('info', `🛑 Closed all ${closed} open browser window(s). Session states saved cleanly.`)
	pushState()
	return { ok: true, closed }
}

async function recordHistory({ platform, account = '', file, board = '', mode, status, url = '', error = '' }) {
	await appendHistory({
		timestamp: new Date().toISOString(),
		platform,
		account,
		file,
		board,
		mode,
		status,
		url,
		error,
	}).catch(err => pushLog('error', `Could not update CSV history: ${err.message}`))
}

// ── Run (folder-based) ────────────────────────
async function doRun({ dryRun, platform: filterPlatform, slot: filterSlot, customSlot = null, onlyPath = null, onlyPaths = null, mediaFilter = null, source = 'manual', headless = false, roundInfo = null, prePostWarmupOverride = null, skipHumanGap = false }) {
	const lock = await acquireRunLock('dashboard')
	if (!lock.ok) {
		pushLog('error', `Another run is active (${lock.heldBy}, started ${lock.since}). Double-posting was prevented.`)
		return { published: 0, tested: 0, skipped: 0, failed: 0, locked: true }
	}

	let published = 0, tested = 0, skipped = 0, failed = 0
	try {
		const { createPin } = await import('./platforms/pinterest/create-pin.js')
		ensureDirs()

		const enabledPlatforms = automationSettings.enabledPlatforms || { pinterest: true }
		const allFiles = scanFolders(true)
		const mf = mediaFilter || automationSettings.mediaFilter || 'all'
		const selectedSet = Array.isArray(onlyPaths) && onlyPaths.length > 0 ? new Set(onlyPaths) : null
		const items = allFiles.filter(item => {
			if (filterPlatform && item.platform !== filterPlatform) return false
			if (!filterPlatform && enabledPlatforms[item.platform] === false) return false
			if (onlyPath && item.fullPath !== onlyPath) return false
			if (selectedSet && !selectedSet.has(item.fullPath)) return false
			if (mf !== 'all' && item.kind !== mf) return false
			return true
		})

		// Round-robin interleave across accounts & boards during batch runs ("Post Entire Queue")
		// so one account never monopolizes the entire night before other accounts post.
		if (!onlyPath && !roundInfo && items.length > 1) {
			const buckets = new Map()
			for (const it of items) {
				const bKey = `${it.platform}:${it.assignedSlot ?? 'shared'}`
				if (!buckets.has(bKey)) buckets.set(bKey, [])
				buckets.get(bKey).push(it)
			}
			if (buckets.size > 1) {
				const interleaved = []
				const queues = [...buckets.values()]
				let added = true
				while (added) {
					added = false
					for (const q of queues) {
						if (q.length > 0) {
							interleaved.push(q.shift())
							added = true
						}
					}
				}
				items.length = 0
				items.push(...interleaved)
			}
		}

		if (!filterPlatform && !onlyPath) {
			for (const platform of PLATFORMS) {
				if (enabledPlatforms[platform] === false) {
					const held = allFiles.filter(i => i.platform === platform).length
					if (held > 0) {
						pushLog('warn', `⏸ Pinterest is switched OFF in Schedule, so its ${held} queued file(s) are being skipped. Turn it on in the Schedule tab to post them.`)
					}
				}
			}
		}

		if (roundInfo) {
			pushLog('info', `▶ Round step (${roundInfo.index}/${roundInfo.total}) started for Account #${roundInfo.slot} (dry-run=${dryRun}).`)
		} else {
			pushLog('info', `▶ Run started. dry-run=${dryRun}. ${items.length} file(s) ready to process.`)
		}

		if (items.length === 0) {
			pushLog('warn', allFiles.length > 0
				? 'Pinterest posting is switched off. Enable it in the Schedule tab.'
				: 'No files found. Drop images or videos into your Pinterest upload queue folders.')
			return { published, tested, skipped, failed, stopped: stopRequested }
		}

		for (const platform of [...new Set(items.map(item => item.platform))]) {
			if (!filterSlot && customSlot == null && !findActiveSlot(platform)) {
				pushLog('warn', `No verified ${platform} login. Its queued files will be skipped.`)
			}
		}

		const capBaseline = {
			pinterest: publishedToday('pinterest'),
		}
		const capUsed = { pinterest: 0 }
		const boardChoiceBySlot = new Map()
		// Expired accounts are skipped individually — one logged-out account must
		// not stop the whole round for every other account.
		const expiredSlots = new Set()
		const warnedInvalidBoards = new Set()

		for (let index = 0; index < items.length; index++) {
			if (stopRequested) { pushLog('warn', 'Run stopped safely.'); break }
			let sessionExpired = false

			const item = items[index]
			const { platform, file, fullPath, meta } = item

			// Root file safety check
			if (item.isRootFile) {
				pushLog('warn', `⚠️ ${item.skippedReason}`)
				await recordHistory({ platform, account: item.assignedSlot, file, mode: source, status: 'skipped', error: item.skippedReason })
				skipped++
				continue
			}

			// Sidecar mismatch or invalid queue item check
			if (item.invalid) {
				if (!onlyPath && /inactive/i.test(item.error || '')) {
					const bKey = `${item.assignedSlot || '?'}:${item.folderBoard || 'unknown'}`
					if (!warnedInvalidBoards.has(bKey)) {
						warnedInvalidBoards.add(bKey)
						pushLog('warn', `⏸ Skipping files in inactive board folder "${item.folderBoard}" (Account #${item.assignedSlot || '?'}) — restore the board in the Boards tab if you want to post them.`)
					}
					skipped++
					continue
				}
				pushLog('error', `✗ ${file}: ${item.error || 'Invalid queue item'}`)
				await recordHistory({ platform, account: item.assignedSlot, file, mode: source, status: 'failed', error: item.error || 'Invalid item' })
				failed++
				continue
			}

			const scheduledFor = Date.parse(meta.scheduledAt ?? '')
			// Always honour future scheduledAt dates on batch & round runs; only bypass when user explicitly clicked 1-pin "Pin Now" / "Account Post Now"
			const bypassFutureSchedule = Boolean(onlyPath) && (source === 'manual' || source === 'account-post-now')
			if (!bypassFutureSchedule && !dryRun && Number.isFinite(scheduledFor) && scheduledFor > Date.now()) {
				pushLog('info', `⏳ Scheduled for future date: ${file} (${new Date(scheduledFor).toLocaleString('en-US', { timeZone: 'Asia/Dhaka' })} Dhaka) — keeping in queue until due.`)
				skipped++
				continue
			}

			const targetSlot = customSlot != null ? customSlot : filterSlot
			const slot = getAvailableSlotForFolder(platform, item.assignedSlot, targetSlot)
			if (!slot || expiredSlots.has(slot)) {
				const active = getActiveSlots(platform)
				const wanted = targetSlot ?? item.assignedSlot
				let reason
				if (active.length === 0) {
					reason = 'No verified login'
					pushLog('error', `No verified login for ${platform}. Click Login first.`)
				} else if ((slot && expiredSlots.has(slot)) || (wanted != null && !active.includes(Number(wanted)))) {
					reason = 'Session expired'
					pushLog('warn', `🔐 Account #${slot || wanted} is not logged in (session expired). Skipping ${file} — log in again and it will be picked up next round.`)
				} else if (wanted != null && automationSettings.enabledAccounts?.[`${platform}-${wanted}`] === false) {
					reason = 'Account disabled'
					pushLog('warn', `Account #${wanted} is switched off in Schedule settings. Skipping ${file}.`)
				} else {
					reason = 'Daily cap reached'
					pushLog('warn', `Daily cap (${getDailyCap()}/account) reached for account #${wanted || 'all'}. Skipping ${file}.`)
				}
				await recordHistory({ platform, account: slot || wanted || '', file, mode: source, status: 'skipped', error: reason })
				skipped++
				continue
			}

			// Never publish the same asset twice on the same platform in one day.
			if (!dryRun && assetPublishedToday(platform, file)) {
				pushLog('warn', `⏭ ${file} already went out on ${platform} today — skipping to avoid a duplicate post.`)
				await recordHistory({ platform, account: slot, file, mode: source, status: 'skipped', error: 'Already published today' })
				skipped++
				continue
			}

			if (platform === 'pinterest') {
				const linkPool = meta.link || automationSettings.accountLinks?.[`${platform}-${slot}`] || automationSettings.defaultLink
				const assignedLink = pickRotatingLink(linkPool)

				// Hard board mapping: folderBoard defines the board strictly.
				// Sidecar .json board was validated in scanDirRecursive and must match folder board.
				const targetBoardName = item.folderBoard || meta.board
				if (!targetBoardName) {
					pushLog('error', `✗ ${file}: No board subfolder specified for ${file}. Move to an active board subfolder.`)
					await recordHistory({ platform, account: slot, file, mode: source, status: 'failed', error: 'No board subfolder specified' })
					failed++
					continue
				}

				const activeBoards = boardsForSlot(slot, { includeInactive: false })
				const matchedBoard = activeBoards.find(b => b.name.toLowerCase() === targetBoardName.toLowerCase())
				if (!matchedBoard) {
					pushLog('error', `✗ ${file}: Board not found or inactive: "${targetBoardName}" for account #${slot}. Pins must be placed in an active board folder.`)
					await recordHistory({ platform, account: slot, file, mode: source, status: 'failed', error: `Board not found: ${targetBoardName}` })
					failed++
					continue
				}

				meta.board = matchedBoard.name
				boardChoiceBySlot.set(slot, { board: matchedBoard.name, source: 'folder-mapping', options: activeBoards.map(b => b.name) })
				pushLog('info', `📌 ${file}: target board "${matchedBoard.name}" (folder hard-mapped).`)

				const allowedTopics = getAllowedTagTopicsForBoard(slot, matchedBoard.name)
				const slotKey = `${platform}-${slot}`
				const slotBoardNames = activeBoards.map(b => b.name).join(', ')
				const slotBoardKw = automationSettings.boardKeywords?.[matchedBoard.name] || ''
				const slotAccKw = automationSettings.accountKeywords?.[slotKey] || ''

				// Ensure metadata is complete (Title, Description, Alt Text, Tag Topics)
				const hadTxtOrSidecarTitleDesc = Boolean(meta.title && meta.description)
				if (hadTxtOrSidecarTitleDesc && meta._txtSource) {
					pushLog('info', `📝 ${file}: loaded Pin Title & Description from "${meta._txtSource}" (title: "${meta.title}").`)
				}
				if (!meta.title || !meta.description || !meta.altText) {
					if (aiEnabledFor(platform, slot)) {
						try {
							const gen = await generateForItem(item)
							if (!meta.title) meta.title = gen.title
							if (!meta.description) meta.description = enforceDescriptionLimit(gen.description, 480)
							if (!meta.altText) meta.altText = gen.altText
							if (!meta.tagTopics || meta.tagTopics.length === 0) meta.tagTopics = gen.tagTopics
						} catch (jitErr) {
							pushLog('warn', `JIT AI generation warning for ${file}: ${jitErr.message}`)
						}
					}
					if (!meta.title || !meta.description || !meta.altText) {
						const offline = generateOfflineSmart({
							platform,
							fileName: file,
							filePath: fullPath,
							hashtagPool: automationSettings.hashtagPool,
							userBoards: slotBoardNames,
							defaultBoard: matchedBoard.name,
							defaultLink: assignedLink || '',
							boardKeywords: slotBoardKw,
							accountKeywords: slotAccKw,
							keywordPool: automationSettings.keywordPool || '',
							allowedTagTopics: allowedTopics,
						})
						if (!meta.title) meta.title = offline.title
						if (!meta.description) meta.description = enforceDescriptionLimit(offline.description, 480)
						if (!meta.altText) meta.altText = offline.altText
						if (!meta.tagTopics || meta.tagTopics.length === 0) meta.tagTopics = offline.tagTopics
						if (!hadTxtOrSidecarTitleDesc) {
							pushLog('info', `ℹ ${file}: generated fresh niche-aware SEO metadata (title: "${meta.title}").`)
						}
					}
				}

				// Hard safety: never publish half/empty metadata or crash the round
				if (!meta.title || !meta.description) {
					pushLog('warn', `⚠ ${file}: incomplete title or description after JIT generation — skipping cleanly for next round.`)
					await recordHistory({ platform, account: slot, file, mode: source, status: 'skipped', error: 'Incomplete metadata' })
					failed++
					continue
				}

				// Always enforce <= 480 chars on description in code
				meta.description = enforceDescriptionLimit(meta.description, 480)

				// A destination link is optional on Pinterest — only validate what was given.
				meta.link = ''
				if (assignedLink) {
					try {
						const url = new URL(assignedLink)
						if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
						if (/yoursite\.com$/i.test(url.hostname)) throw new Error('placeholder')
						meta.link = url.href
					} catch {
						pushLog('warn', `⚠ ${file}: "${assignedLink}" is not a usable http/https link — publishing this pin without a link.`)
					}
				}
			} else {
				if (!meta.text?.trim()) {
					// No AI / no sidecar: build the post text from the file name
					const offline = generateOfflineSmart({ platform, fileName: file, hashtagPool: automationSettings.hashtagPool })
					meta.text = offline.text
					pushLog('info', `ℹ ${file}: no caption set — using file-name text for [${platform} #${slot}].`)
				}
				const xLinkPool = automationSettings.accountLinks?.[`${platform}-${slot}`]
				const rotatingXLink = pickRotatingLink(xLinkPool)
				if (rotatingXLink && !meta.text.includes('http')) {
					meta.text = `${meta.text.trim()}\n🔗 ${rotatingXLink}`.slice(0, 280)
				}
			}

			const authFile = authFileFor(platform, slot)
			// Only enforce overnight hardStop on automated scheduled runs (never cut off a user's manual button click mid-round)
			const runDeadline = (!dryRun && source === 'auto') ? hardStopDeadline() : null
			if (runDeadline && Date.now() >= runDeadline) {
				pushLog('warn', `⏹ Hard stop ${automationSettings.hardStop} reached — not posting ${file}. ${items.length - index} item(s) left in queue.`)
				await recordHistory({ platform, file, mode: source, status: 'skipped', error: `Hard stop ${automationSettings.hardStop} reached` })
				skipped++
				break
			}

			// Enforce the min–max human gap PER ACCOUNT (uses published.json memory)
			if (!dryRun && !skipHumanGap) {
				const gapWait = accountGapWaitSeconds(platform, slot)
				if (gapWait > 0) {
					pushLog('info', `⏳ Human gap [${platform} #${slot}]: last post was too recent — waiting ${fmtWait(gapWait)} (your ${automationSettings.minGap}–${automationSettings.maxGap} min setting)...`)
					const ok = await waitWithHardStop(gapWait, runDeadline, `Human gap [${platform} #${slot}]`)
					if (!ok) {
						pushLog('warn', stopRequested ? 'Run stopped safely during human gap.' : `⏹ Hard stop ${automationSettings.hardStop} reached during gap wait — stopping.`)
						break
					}
				}
			}

			pushLog('info', `Processing [${platform} #${slot}]: ${file}`)
			let result = null
			let lastError = null

			for (let attempt = 0; attempt < 3 && !stopRequested; attempt++) {
				if (attempt > 0) {
					const waitSec = attempt === 1 ? 20 : 60
					pushLog('warn', `Retry ${attempt}/2 for ${file} in ${waitSec}s...`)
					const ok = await waitWithHardStop(waitSec, runDeadline, `Retry ${attempt}/2 [${platform} #${slot}]`)
					if (!ok) break
				}
				let attemptWatchdog = null
				let confirmedDuringAttempt = null
				let publishClickedDuringAttempt = false
				try {
					const allowedTopics = getAllowedTagTopicsForBoard(slot, meta.board)
					const fileWords = cleanWordsFromFileName(file)
					const hasSidecarTopics = Array.isArray(meta.tagTopics) && meta.tagTopics.length > 0
					const effectiveTopics = hasSidecarTopics
						? sanitizeTagTopics(meta.tagTopics, allowedTopics, { preserveOrder: true, maxCount: 5 })
						: sanitizeTagTopics(allowedTopics, allowedTopics, { preserveOrder: false, contextWords: fileWords, maxCount: 4 })
					// Run authentic human pre-post warm-up whenever enabled (or explicitly overridden by Account Post Now buttons)
					const shouldPreWarmup = !dryRun && (
						prePostWarmupOverride !== null && prePostWarmupOverride !== undefined
							? Boolean(prePostWarmupOverride)
							: (automationSettings.prePostWarmup !== false)
					)
					const warmupDurSec = automationSettings.prePostDuration || ((automationSettings.prePostMinutes || 2) * 60)
					const cooldownSec = (!dryRun && automationSettings.postPublishCooldown !== false) ? (automationSettings.postPublishSeconds || 28) : 0
					const resolvedAiLabel = meta.aiLabel !== undefined ? Boolean(meta.aiLabel) : (automationSettings.defaultAiLabel !== false)
					// Generous ceiling covering Pre-Post Warm-Up + human typing + up to 5 Tag Topics + Publish + Cooldown
					const attemptBudgetSec = (shouldPreWarmup ? warmupDurSec : 0) + cooldownSec + (item.kind === 'video' ? 540 : 420)

					const watchdogPromise = new Promise((_, reject) => {
						attemptWatchdog = setTimeout(() => {
							closeSlotManagedBrowsers(slot, 'create-pin').catch(() => {})
							reject(new Error(`Attempt timed out after ${attemptBudgetSec}s — unresponsive browser reset for clean retry`))
						}, attemptBudgetSec * 1000)
						if (attemptWatchdog.unref) attemptWatchdog.unref()
					})

					result = await Promise.race([
						createPin({
							boardName: meta.board,
							title: meta.title,
							description: meta.description || '',
							link: meta.link || '',
							altText: meta.altText || '',
							tagTopics: effectiveTopics,
							aiLabel: resolvedAiLabel,
							requireAltText: automationSettings.requireAltText !== false,
							strictAiDisclosure: Boolean(automationSettings.strictAiDisclosure),
							autoCreateBoard: automationSettings.autoCreateBoards !== false,
							prePostWarmup: shouldPreWarmup,
							warmupDuration: warmupDurSec,
							postPublishCooldown: automationSettings.postPublishCooldown !== false,
							postPublishSeconds: automationSettings.postPublishSeconds || 28,
							humanTyping: automationSettings.humanTyping !== false,
							mediaPath: fullPath,
							authFile,
							dryRun,
							headless: Boolean(headless),
							onStopCheck: () => stopRequested,
							onPublishClick: () => { publishClickedDuringAttempt = true },
							onPublishConfirmed: payload => { confirmedDuringAttempt = payload },
						}),
						watchdogPromise,
					])
					lastError = null
					break
				} catch (err) {
					const errMsg = String(err?.message || err || '')
					// Anti-duplicate guarantee: if Pinterest already confirmed the pin before cooldown/teardown threw, keep it!
					if (confirmedDuringAttempt?.published) {
						pushLog('warn', `ℹ Pin for ${file} was already confirmed published before browser cleanup (${errMsg.split('\n')[0]}) — recording success without re-posting.`)
						result = confirmedDuringAttempt
						lastError = null
						break
					}
					lastError = err
					if (stopRequested || errMsg.includes('RUN_STOPPED')) {
						break
					}
					if (isClosedByUserError(err)) {
						if (roundInfo && roundInfo.total > 1) {
							pushLog('warn', `🛑 Browser window for Account #${slot} was closed manually — skipping Account #${slot} without retrying and continuing round (click ⏹ Stop to cancel the whole round).`)
						} else {
							pushLog('warn', `🛑 Browser window for Account #${slot} was closed manually — stopping run cleanly without retrying.`)
							stopRequested = true
						}
						break
					}
					// Never re-upload 3 duplicate copies if Publish was already clicked right before a timeout
					if (publishClickedDuringAttempt && /Attempt timed out/i.test(errMsg)) {
						pushLog('warn', `⚠ ${file}: Watchdog fired after Publish click — skipping automatic retry to prevent duplicate pins on Pinterest.`)
						break
					}
					pushLog('warn', `Attempt ${attempt + 1}/3 failed for ${file}: ${errMsg.split('\n')[0]}`)
					if (errMsg.includes('SESSION_EXPIRED')) {
						sessionExpired = true
						break
					}
					// Retrying cannot fix bad content — fail fast instead of burning back-off.
					if (/Media file not found|is required|Unsupported media type|No Pinterest board available|has no boards/i.test(errMsg)) {
						pushLog('error', 'This is a content problem, not a connection one — skipping the retries.')
						break
					}
				} finally {
					if (attemptWatchdog) clearTimeout(attemptWatchdog)
				}
			}

			if (lastError) {
				const errMsg = String(lastError?.message || lastError || '')
				if (stopRequested || errMsg.includes('RUN_STOPPED')) {
					break
				}
				if (isClosedByUserError(lastError)) {
					if (roundInfo && roundInfo.total > 1) {
						await recordHistory({
							platform, account: slot, file, board: meta.board ?? '',
							mode: source, status: 'skipped', error: 'Browser window closed manually',
						})
						skipped++
						continue
					}
					break
				}
				pushLog('error', `✗ ${file}: ${errMsg}`)
				if (sessionExpired) {
					expiredSlots.add(slot)
					sessionCache.delete(authFile)
					pushLog('error', `🔐 Account #${slot}: session expired — its remaining items are skipped this round; other accounts continue. Log in again to restore it.`)
				}
				await recordHistory({
					platform, account: slot, file, board: meta.board ?? '',
					mode: source, status: 'failed', error: errMsg,
				})
				failed++
				continue
			}

			if (dryRun) {
				tested++
				await recordHistory({ platform, account: slot, file, board: meta.board ?? '', mode: 'test', status: 'tested' })
				pushLog('success', `✓ Test passed: ${file} (nothing published or moved)`)
			} else if (result?.published) {
				const accMeta = loadAccounts()[`${platform}-${slot}`] || {}
				const finalUrl = result.pinUrl || result.postUrl || (platform === 'pinterest' ? (accMeta.username ? `https://www.pinterest.com/${accMeta.username}/` : 'https://www.pinterest.com/') : '')
				const itemDir = path.dirname(fullPath)
				const postedDir = path.join(itemDir, 'Posted')
				const movedMediaPath = await moveFile(fullPath, postedDir)
				const txtSidecar = fullPath.replace(/\.[^.]+$/, '.txt')
				const mdSidecar = fullPath.replace(/\.[^.]+$/, '.md')
				if (fs.existsSync(txtSidecar)) await moveFile(txtSidecar, postedDir).catch(() => {})
				if (fs.existsSync(mdSidecar)) await moveFile(mdSidecar, postedDir).catch(() => {})
				const sidecar = fullPath.replace(/\.[^.]+$/, '.json')
				if (fs.existsSync(sidecar)) {
					await moveFile(sidecar, postedDir).catch(() => {})
				} else if (movedMediaPath) {
					const postedSidecar = movedMediaPath.replace(/\.[^.]+$/, '.json')
					await fsPromises.writeFile(postedSidecar, JSON.stringify({
						board: result.board ?? meta.board ?? null,
						title: meta.title ?? null,
						description: meta.description ?? null,
						altText: meta.altText ?? null,
						tagTopics: meta.tagTopics ?? [],
						aiLabel: meta.aiLabel !== undefined ? Boolean(meta.aiLabel) : Boolean(automationSettings.defaultAiLabel),
						link: meta.link || null,
						pinUrl: result.pinUrl ?? null,
						publishedAt: new Date().toISOString(),
					}, null, 2), 'utf8').catch(() => {})
				}
				await appendPublished({
					platform, account: slot, sourceAsset: file,
					title: meta.title ?? null,
					description: meta.description ?? null,
					altText: meta.altText ?? null,
					tagTopics: meta.tagTopics ?? [],
					link: meta.link || null,
					board: platform === 'pinterest' ? (result.board ?? meta.board ?? null) : null,
					pinUrl: result.pinUrl ?? null, postUrl: result.postUrl ?? null,
				})
				// Move the rotation cursor on so the next pin uses the next board.
				if (platform === 'pinterest' && (automationSettings.boardStrategy || 'rotate') === 'rotate') {
					automationSettings = await advanceBoardCursor(slot)
				}
				capUsed[platform]++
				published++
				await recordHistory({
					platform, account: slot, file,
					board: platform === 'pinterest' ? (result.board ?? meta.board ?? '') : '',
					mode: source, status: 'published',
					url: finalUrl,
				})
				pushLog('success', `✓ Posted: ${file} → ${path.basename(itemDir)}/Posted/ (${finalUrl || 'confirmed'})`)
			}
			pushState()

			if (!dryRun && index < items.length - 1 && !stopRequested) {
				const gapMin = Number.isInteger(automationSettings.gapAfterPost) ? automationSettings.gapAfterPost : 2
				const baseSec = gapMin * 60
				const organicFactor = 0.78 + Math.random() * 0.68 // 0.78x to 1.46x organic variance
				const wait = gapMin === 0 ? 0 : Math.max(40, Math.round(baseSec * organicFactor) + Math.floor(Math.random() * 45))
				if (wait > 0) {
					pushLog('info', `⏳ Anti-ban gap: Waiting ${wait}s before next post (${index + 1}/${items.length} completed)...`)
					for (let second = 0; second < wait && !stopRequested; second++) {
						if (runDeadline && Date.now() >= runDeadline) {
							pushLog('warn', `⏹ Hard stop ${automationSettings.hardStop} reached — stopping run.`)
							break
						}
						if (second % 10 === 0 || second === wait - 1 || second <= 5) {
							pushLog('info', `⏳ Human gap: ${wait - second}s remaining before next account...`)
						}
						await new Promise(resolve => setTimeout(resolve, 1000))
					}
				}
			}
		}
	} finally {
		await fsPromises.mkdir(RUNS_DIR, { recursive: true })
		const todayKey = todayInDhaka()
		const summaryFile = path.join(RUNS_DIR, `${todayKey}-dashboard.json`)
		let prevSummary = null
		try {
			if (fs.existsSync(summaryFile)) {
				prevSummary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'))
			}
		} catch { /**/ }
		const shouldPreservePrev = prevSummary && prevSummary.date === todayKey
		const mergedSummary = {
			date: todayKey,
			dryRun: shouldPreservePrev && prevSummary.dryRun === false ? false : Boolean(dryRun),
			published: (shouldPreservePrev ? Number(prevSummary.published || 0) : 0) + published,
			tested: (shouldPreservePrev ? Number(prevSummary.tested || 0) : 0) + tested,
			skipped: (shouldPreservePrev ? Number(prevSummary.skipped || 0) : 0) + skipped,
			failed: (shouldPreservePrev ? Number(prevSummary.failed || 0) : 0) + failed,
			finishedAt: new Date().toISOString(),
		}
		await fsPromises.writeFile(
			summaryFile,
			JSON.stringify(mergedSummary, null, 2),
			'utf8',
		).catch(err => pushLog('error', `Could not save run summary: ${err.message}`))
		await releaseRunLock(lock.token)
		if (roundInfo) {
			pushLog('info', `✓ Round item (${roundInfo.index}/${roundInfo.total}) finished [Account #${roundInfo.slot}] — published: ${published}, tested: ${tested}, skipped: ${skipped}, failed: ${failed}`)
		} else {
			pushLog('info', `■ Done — published: ${published}, tested: ${tested}, skipped: ${skipped}, failed: ${failed}`)
		}
	}
	return { published, tested, skipped, failed, stopped: stopRequested }
}

/**
 * Next scheduled run as an ISO timestamp.
 *
 * All arithmetic happens on the Asia/Dhaka wall clock. The previous version
 * mixed the *server's local* calendar date with a hardcoded "+06:00" offset,
 * so on any machine not set to Dhaka time the round fired on the wrong day.
 */
export function calculateNextScheduledRun(postTimes, fromDate = new Date()) {
	const times = (Array.isArray(postTimes) ? postTimes : [])
		.map(raw => {
			const match = String(raw).trim().match(/^(\d{1,2}):(\d{2})$/)
			if (!match) return null
			const hh = Number(match[1])
			const mm = Number(match[2])
			if (hh > 23 || mm > 59) return null
			return { hh, mm, minutes: hh * 60 + mm }
		})
		.filter(Boolean)
		.sort((a, b) => a.minutes - b.minutes)

	if (times.length === 0) return null

	const parts = dhakaDateParts(fromDate)
	const nowHour = Number(parts.hour) % 24
	const nowMinutes = nowHour * 60 + Number(parts.minute)

	const next = times.find(t => t.minutes > nowMinutes) ?? times[0]
	const rollsOverToTomorrow = next.minutes <= nowMinutes

	// Build the target instant from the Dhaka calendar date, then add a day if needed.
	const hh = String(next.hh).padStart(2, '0')
	const mm = String(next.mm).padStart(2, '0')
	let target = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${hh}:${mm}:00+06:00`)
	if (Number.isNaN(target)) return null
	if (rollsOverToTomorrow) target += 24 * 60 * 60 * 1000
	if (automationSettings.scheduleJitter !== false) {
		const leadMs = target - fromDate.getTime()
		if (leadMs > 8 * 60 * 1000) {
			// ±1 to 4 minutes organic human schedule jitter when well ahead
			target += Math.floor((Math.random() * 5 - 1) * 60 * 1000)
		} else {
			// Positive-only jitter (+30s to +150s) when enabling close to a slot so it NEVER triggers in the past!
			target += Math.floor((30 + Math.random() * 120) * 1000)
		}
	}
	// Never return a timestamp in the past or <45s away when arming
	target = Math.max(target, fromDate.getTime() + 45_000)

	return new Date(target).toISOString()
}

export async function updateNextAutomationRun(explicitTimestamp = null) {
	if (explicitTimestamp) {
		const parsed = Date.parse(explicitTimestamp)
		automationSettings = await saveAutomationSettings({
			nextRunAt: Number.isNaN(parsed) ? null : new Date(parsed).toISOString(),
		})
		return
	}

	if (!automationSettings.autoStart || !Array.isArray(automationSettings.postTimes) || automationSettings.postTimes.length === 0) {
		automationSettings = await saveAutomationSettings({ nextRunAt: null })
		return
	}

	automationSettings = await saveAutomationSettings({
		nextRunAt: calculateNextScheduledRun(automationSettings.postTimes),
	})
}

export async function checkAndRunScheduledAutomation() {
	if (currentOp || !automationSettings.autoStart) return

	// A missing nextRunAt with auto-start ON means the schedule was never armed
	// (fresh install, or a settings file written by an older build). Arm it and wait.
	if (!automationSettings.nextRunAt) {
		await updateNextAutomationRun()
		if (automationSettings.nextRunAt) {
			pushLog('info', `⏰ Auto-schedule armed. Next round: ${formatDhaka(automationSettings.nextRunAt)}`)
		}
		return
	}

	const nextRun = Date.parse(automationSettings.nextRunAt)
	if (Number.isNaN(nextRun)) {
		await updateNextAutomationRun()
		return
	}
	if (Date.now() < nextRun) return

	// Guard against a very stale timestamp (PC asleep for days) firing a burst.
	const lateByMs = Date.now() - nextRun
	if (lateByMs > 12 * 60 * 60 * 1000) {
		pushLog('warn', `⏰ Missed scheduled round by ${Math.round(lateByMs / 3600000)}h (PC was off or asleep) — skipping it and re-arming for the next slot.`)
		await updateNextAutomationRun()
		return
	}

	pushLog('info', '⏰ Scheduled post time reached! Initiating automated posting round...')
	currentOp = 'auto-run'
	stopRequested = false
	pushState()

	try {
		await executeScheduledRound()
	} catch (err) {
		pushLog('error', `Scheduled round failed: ${err.message}`)
	} finally {
		automationSettings = await saveAutomationSettings({
			lastRunAt: new Date().toISOString(),
			lastRoundFinishedAt: new Date().toISOString(),
		})
		await updateNextAutomationRun()
		currentOp = null
		pushState()
		if (automationSettings.nextRunAt) {
			pushLog('info', `😴 Sleeping until the next round: ${formatDhaka(automationSettings.nextRunAt)}`)
		}
	}
}

/** Human-readable Dhaka and US EST time for log lines (Dhaka = ET + 11h for Nov+ EST). */
function formatDhaka(iso) {
	const ts = Date.parse(iso)
	if (Number.isNaN(ts)) return 'unknown'
	const d = new Date(ts)
	const dhakaStr = d.toLocaleString('en-US', {
		timeZone: 'Asia/Dhaka',
		month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
	})
	const estStr = d.toLocaleString('en-US', {
		timeZone: 'America/New_York',
		hour: 'numeric', minute: '2-digit', hour12: true,
	})
	return `${dhakaStr} (Dhaka / ${estStr} EST)`
}

function getAccountFolderTarget(platform, slot, ignoreMapping = false) {
	const key = `${platform}-${slot}`
	const mapping = !ignoreMapping ? automationSettings.accountFolderMapping?.[key] : null

	let targetSlot = slot
	if (mapping === 'shared') return FOLDER[platform].queue
	if (mapping) {
		const match = String(mapping).match(/^(?:slot-)?(\d+)$/i)
		if (match) {
			targetSlot = parseInt(match[1], 10)
		}
	}

	return accountQueueDir(platform, targetSlot)
}

async function executeScheduledRound({ dryRunOverride = null, source = 'auto', maxAccounts = null, onlySlot = null, prePostWarmupOverride = null, skipHumanGap = false } = {}) {
	const enabledPlatforms = automationSettings.enabledPlatforms || { pinterest: true }
	const enabledAccounts = automationSettings.enabledAccounts || {}
	const dryRun = dryRunOverride !== null ? dryRunOverride : !automationSettings.realPosting
	const headless = !automationSettings.visibleBrowser
	const maxPerAccount = onlySlot != null ? 1 : Math.max(1, automationSettings.postsPerAccountPerRound || 1)
	let roundPosted = 0
	const roundStats = { published: 0, tested: 0, skipped: 0, failed: 0 }

	// 0. PRE-ROUND BOARD SYNC (Smart Cache Guard: only sync if missing or older than 12h so we don't fire 6 headless logins before every round!)
	try {
		ensureAllBoardFolders()
		const syncTargets = (onlySlot != null ? [onlySlot] : activeSlotsFor('pinterest')).filter(s => onlySlot != null || enabledAccounts[`pinterest-${s}`] !== false)
		const staleThresholdMs = 12 * 60 * 60 * 1000
		for (const slot of syncTargets) {
			const lastSyncedIso = automationSettings.boardsSyncedAt?.[`pinterest-${slot}`]
			const lastSyncedMs = lastSyncedIso ? Date.parse(lastSyncedIso) : 0
			const hasCachedBoards = boardNamesForSlot(slot).length > 0
			if (hasCachedBoards && lastSyncedMs && (Date.now() - lastSyncedMs) < staleThresholdMs) {
				continue
			}
			await syncAccountBoardsSafe({
				slot,
				headless: true,
				logger: { info: m => pushLog('info', m), warn: m => pushLog('warn', m), error: m => pushLog('error', m) },
			}).catch(err => pushLog('warn', `Pre-round board sync warning for #${slot}: ${err.message}`))
		}
		automationSettings = loadAutomationSettings()
	} catch (syncErr) {
		pushLog('warn', `Pre-round sync step skipped: ${syncErr.message}`)
	}

	// 1. SMART QUEUE PRE-CHECK: Build the exact list of accounts that have ready content for this round!
	// Ignore root files and invalid sidecars from scheduled posting
	const plannedTasks = []
	const planTime = Date.now()
	const rawValidQueue = scanFolders(true).filter(item => !item.isRootFile && !item.invalid)
	const allQueue = rawValidQueue.filter(item => {
		if (dryRun) return true
		const schedMs = Date.parse(item.meta?.scheduledAt ?? '')
		if (!Number.isFinite(schedMs)) return true
		return schedMs <= planTime
	})
	// For single-account "Post Now", if 100% of that account's queued items have future scheduledAt dates, allow the earliest due item
	if (onlySlot != null && !allQueue.some(i => i.assignedSlot === onlySlot)) {
		const fallbackSlotItems = rawValidQueue
			.filter(i => i.assignedSlot === onlySlot)
			.sort((a, b) => (Date.parse(a.meta?.scheduledAt ?? '') || 0) - (Date.parse(b.meta?.scheduledAt ?? '') || 0))
		if (fallbackSlotItems.length > 0) {
			allQueue.push(fallbackSlotItems[0])
		}
	}
	// Track how many tasks each account already has in this round
	const accountTaskCount = {}

	for (const platform of PLATFORMS) {
		if (onlySlot == null && !enabledPlatforms[platform]) continue
		const activeSlots = onlySlot != null ? [onlySlot] : getActiveSlots(platform)

		for (const slot of activeSlots) {
			const key = `${platform}-${slot}`
			if (enabledAccounts[key] === false) continue
			let postedTodayOrPlanned = publishedToday(platform, slot)
			const slotCap = getDailyCap(slot)
			if (postedTodayOrPlanned >= slotCap) continue

			const targetFolder = getAccountFolderTarget(platform, slot)
			const ownFolder = getAccountFolderTarget(platform, slot, true)

			while ((accountTaskCount[key] || 0) < maxPerAccount && postedTodayOrPlanned < slotCap) {
				const platformQueue = allQueue.filter(i => {
					if (i.platform !== platform) return false
					if (plannedTasks.some(t => t.item.fullPath === i.fullPath)) return false
					const mf = automationSettings.mediaFilter || 'all'
					if (mf !== 'all' && i.kind !== mf) return false
					return true
				})
				let slotItems = []
				if (targetFolder && targetFolder !== FOLDER[platform].queue) {
					slotItems = platformQueue.filter(i => {
						const d = path.dirname(i.fullPath).toLowerCase()
						const t = targetFolder.toLowerCase()
						return d === t || d.startsWith(t + path.sep)
					})
				}
				if (slotItems.length === 0 && targetFolder && targetFolder !== FOLDER[platform].queue) {
					const mapping = automationSettings.accountFolderMapping?.[key]
					let mappedSlot = slot
					if (mapping && mapping !== 'shared') {
						const m = String(mapping).match(/^(?:slot-)?(\d+)$/i)
						if (m) mappedSlot = parseInt(m[1], 10)
					}
					slotItems = platformQueue.filter(i => i.assignedSlot === mappedSlot)
				}
				if (slotItems.length === 0 && ownFolder && ownFolder.toLowerCase() !== targetFolder?.toLowerCase()) {
					slotItems = platformQueue.filter(i => {
						const d = path.dirname(i.fullPath).toLowerCase()
						const o = ownFolder.toLowerCase()
						return d === o || d.startsWith(o + path.sep)
					})
				}
				if (slotItems.length === 0) {
					slotItems = platformQueue.filter(i => i.assignedSlot === slot)
				}
				if (slotItems.length === 0) {
					slotItems = platformQueue.filter(i => i.assignedSlot == null)
				}
				if (slotItems.length === 0 && platformQueue.length > 0 && targetFolder === FOLDER[platform].queue) {
					slotItems = platformQueue
				}

				let item = null
				if (slotItems.length > 0) {
					if (platform === 'pinterest' && (automationSettings.boardStrategy || 'rotate') === 'rotate') {
						// Smart Board Rotation across subfolders: pick the board after the last published/planned board for this slot
						const boardOrder = allowedBoards(slot, automationSettings)
						if (boardOrder.length > 1) {
							const plannedForSlot = plannedTasks.filter(t => t.platform === platform && t.slot === slot)
							let lastBoard = plannedForSlot.length > 0
								? (plannedForSlot[plannedForSlot.length - 1].item?.folderBoard || plannedForSlot[plannedForSlot.length - 1].item?.meta?.board)
								: null
							if (!lastBoard) {
								const pubRecs = publishedRecords()
								for (let rIdx = pubRecs.length - 1; rIdx >= 0; rIdx--) {
									const r = pubRecs[rIdx]
									if (r.platform === 'pinterest' && Number(r.account) === Number(slot) && r.board) {
										lastBoard = r.board
										break
									}
								}
							}
							const lastIdx = lastBoard
								? boardOrder.findIndex(b => b.toLowerCase() === String(lastBoard).toLowerCase())
								: -1
							const startIdx = lastIdx >= 0 ? (lastIdx + 1) % boardOrder.length : (Number(automationSettings.boardCursor?.[key] ?? 0) % boardOrder.length)
							for (let offset = 0; offset < boardOrder.length; offset++) {
								const candBoard = boardOrder[(startIdx + offset) % boardOrder.length]
								const match = slotItems.find(i => (i.folderBoard || i.meta?.board || '').toLowerCase() === candBoard.toLowerCase())
								if (match) {
									item = match
									break
								}
							}
						}
					}
					if (!item) item = slotItems[0]
				}

				if (!item) break

				plannedTasks.push({ platform, slot, item })
				accountTaskCount[key] = (accountTaskCount[key] || 0) + 1
				postedTodayOrPlanned++
			}
		}
	}

	if (plannedTasks.length === 0) {
		pushLog('info', 'Scheduled round check: No ready content found in any active account folders. Round finished immediately.')
		return
	}

	// Randomize account order per round to break robotic 1->2->3->4->5->6 lockstep patterns across same IP
	if (automationSettings.shuffleAccountOrder !== false && plannedTasks.length > 1) {
		for (let i = plannedTasks.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1))
			const tmp = plannedTasks[i]
			plannedTasks[i] = plannedTasks[j]
			plannedTasks[j] = tmp
		}
	}
	if (Number.isInteger(maxAccounts) && maxAccounts > 0 && plannedTasks.length > maxAccounts) {
		plannedTasks.splice(maxAccounts)
	}

	pushLog('info', `📋 Scheduled Round Plan: Found ${plannedTasks.length} ready post(s) across accounts (order: ${plannedTasks.map(t => `#${t.slot}`).join(' → ')}).`)

	for (let tIndex = 0; tIndex < plannedTasks.length; tIndex++) {
		if (stopRequested) break
		const { platform, slot, item } = plannedTasks[tIndex]

		// Enforce per-account minGap–maxGap human timing BEFORE posting
		if (!dryRun && !skipHumanGap) {
			const gapWait = accountGapWaitSeconds(platform, slot)
			if (gapWait > 0) {
				const deadline = source === 'auto' ? hardStopDeadline() : null
				pushLog('info', `⏳ Human gap [${platform} #${slot}]: last post was too recent — waiting ${fmtWait(gapWait)} (your ${automationSettings.minGap}–${automationSettings.maxGap} min setting)...`)
				const ok = await waitWithHardStop(gapWait, deadline, `Human gap [${platform} #${slot}]`)
				if (!ok) {
					pushLog('warn', stopRequested ? 'Run stopped safely during human gap.' : `⏹ Hard stop ${automationSettings.hardStop} reached during gap wait — skipping remaining items.`)
					break
				}
			}
		}

		pushLog('info', `Posting item (${tIndex + 1}/${plannedTasks.length}) for [${platform} #${slot}]: ${item.file}${item.assignedSlot ? ` (from ${item.folderName})` : ''}`)
		const runRes = await doRun({
			dryRun,
			onlyPath: item.fullPath,
			source,
			customSlot: slot,
			headless,
			roundInfo: plannedTasks.length > 1 ? { index: tIndex + 1, total: plannedTasks.length, slot } : null,
			prePostWarmupOverride,
			skipHumanGap,
		})
		if (runRes) {
			roundStats.published += Number(runRes.published || 0)
			roundStats.tested += Number(runRes.tested || 0)
			roundStats.skipped += Number(runRes.skipped || 0)
			roundStats.failed += Number(runRes.failed || 0)
		}
		roundPosted++

		// Wait organic jittered gapAfterPost between different accounts in this round
		if (!dryRun && tIndex < plannedTasks.length - 1 && !stopRequested) {
			const nextTask = plannedTasks[tIndex + 1]
			const gapMin = Number.isInteger(automationSettings.gapAfterPost) ? automationSettings.gapAfterPost : 2
			const baseSec = gapMin * 60
			const organicFactor = 0.78 + Math.random() * 0.68
			const gapSeconds = gapMin === 0 ? 0 : Math.max(40, Math.round(baseSec * organicFactor) + Math.floor(Math.random() * 45))
			if (gapSeconds > 0) {
				pushLog('info', `⏳ Anti-ban gap: Waiting ~${Math.round(gapSeconds / 60 * 10) / 10}m (${gapSeconds}s organic variance) before Account #${nextTask.slot} (${tIndex + 2}/${plannedTasks.length})...`)
				const deadline = source === 'auto' ? hardStopDeadline() : null
				const ok = await waitWithHardStop(gapSeconds, deadline, `Anti-ban gap before Account #${nextTask.slot} (${tIndex + 2}/${plannedTasks.length})`)
				if (!ok) {
					pushLog('warn', stopRequested ? 'Run stopped during anti-ban gap.' : `⏹ Hard stop ${automationSettings.hardStop} reached — stopping run.`)
					break
				}
			}
		}
	}

	if (stopRequested) {
		pushLog('warn', `⏹ Done — Scheduled Round stopped after ${roundPosted}/${plannedTasks.length} item(s). Published: ${roundStats.published}, Tested: ${roundStats.tested}, Skipped: ${roundStats.skipped}, Failed: ${roundStats.failed}.`)
	} else {
		pushLog('success', `■ Done — Scheduled Round completed! Published: ${roundStats.published}, Tested: ${roundStats.tested}, Skipped: ${roundStats.skipped}, Failed: ${roundStats.failed} (${roundPosted}/${plannedTasks.length} accounts processed). Tool is now sleeping quietly until next scheduled round.`)
	}
}

const nextSlotRotation = { pinterest: 0 }

function getActiveSlots(platform) {
	return activeSlotsFor(platform)
}

function findActiveSlot(platform) {
	const active = getActiveSlots(platform)
	return active.length > 0 ? active[0] : null
}

function getAvailableSlot(platform, requestedSlot = null) {
	if (requestedSlot != null) {
		if (automationSettings.enabledAccounts?.[`${platform}-${requestedSlot}`] === false) return null
		const f = authFileFor(platform, requestedSlot)
		if (hasValidSavedSession(platform, f)) {
			const count = publishedToday(platform, requestedSlot)
			return count < getDailyCap(requestedSlot) ? requestedSlot : null
		}
		return null
	}
	const active = getActiveSlots(platform)
	if (active.length === 0) return null

	// Filter active accounts that haven't hit the daily cap
	const available = active.filter(s => publishedToday(platform, s) < getDailyCap(s))
	if (available.length === 0) return null

	// Rotate across available accounts
	const idx = (nextSlotRotation[platform] || 0) % available.length
	nextSlotRotation[platform] = idx + 1
	return available[idx]
}

function getAvailableSlotForFolder(platform, folderSlot = null, requestedSlot = null) {
	if (requestedSlot != null) {
		return getAvailableSlot(platform, requestedSlot)
	}

	const active = getActiveSlots(platform)
	if (active.length === 0) return null

	const enabledAccounts = automationSettings.enabledAccounts || {}

	// If the file belongs to an account subfolder (e.g. Account 2 folder)
	if (folderSlot != null) {
		// Strictly find active accounts mapped to this exact folder (e.g. slot 2 or accounts merged to slot 2)
		const candidates = active.filter(s => {
			const key = `${platform}-${s}`
			if (enabledAccounts[key] === false) return false
			if (publishedToday(platform, s) >= getDailyCap(s)) return false
			const mapping = automationSettings.accountFolderMapping?.[key]
			if (mapping) {
				const m = String(mapping).match(/^(?:slot-)?(\d+)$/i)
				if (m && parseInt(m[1], 10) === folderSlot) return true
			}
			return s === folderSlot && (!mapping || mapping === String(s))
		})

		if (candidates.length > 0) {
			const rotKey = `${platform}-folder-${folderSlot}`
			const idx = (nextSlotRotation[rotKey] || 0) % candidates.length
			nextSlotRotation[rotKey] = idx + 1
			return candidates[idx]
		}

		// If folderSlot is itself an active account under its daily cap, return folderSlot
		if (
			active.includes(folderSlot) &&
			enabledAccounts[`${platform}-${folderSlot}`] !== false &&
			publishedToday(platform, folderSlot) < getDailyCap(folderSlot)
		) {
			return folderSlot
		}

		return null
	}

	// For unassigned shared queue files
	const available = active.filter(s => {
		const key = `${platform}-${s}`
		return enabledAccounts[key] !== false && publishedToday(platform, s) < getDailyCap(s)
	})
	if (available.length === 0) return null

	const idx = (nextSlotRotation[platform] || 0) % available.length
	nextSlotRotation[platform] = idx + 1
	return available[idx]
}

/**
 * Read sidecar metadata next to a media file (.json, .txt, .md, or folder posts.txt).
 * Supports $0 zero-API custom post details just like Fb Pro Tools / X Studio!
 */
function parseTextSidecarBlock(rawText) {
	const lines = String(rawText || '').replace(/\r\n/g, '\n').trim()
	if (!lines) return {}
	const out = {}
	const titleMatch = lines.match(/^title\s*:\s*(.+)$/im)
	const descMatch = lines.match(/^description\s*:\s*([\s\S]+?)(?=\n(?:alt(?:[\s_-]*text)?|link|url|board|tags?|topics?)\s*:|$)/im)
	const altMatch = lines.match(/^alt(?:[\s_-]*text)?\s*:\s*(.+)$/im)
	const linkMatch = lines.match(/^(?:link|url)\s*:\s*(https?:\/\/\S+)/im)
	const boardMatch = lines.match(/^board\s*:\s*(.+)$/im)
	const topicsMatch = lines.match(/^(?:tag[\s_-]*topics?|topics?)\s*:\s*(.+)$/im)

	if (titleMatch || descMatch) {
		if (titleMatch) out.title = titleMatch[1].trim().slice(0, 100)
		if (descMatch) out.description = descMatch[1].trim().slice(0, 480)
		if (altMatch) out.altText = altMatch[1].trim()
		if (linkMatch) out.link = linkMatch[1].trim()
		if (boardMatch) out.board = boardMatch[1].trim()
		if (topicsMatch) out.tagTopics = topicsMatch[1].split(/[,;]+/).map(s => s.trim()).filter(Boolean)
		return out
	}

	const nonEmpty = lines.split('\n').map(l => l.trim()).filter(Boolean)
	if (nonEmpty.length === 1) {
		out.title = nonEmpty[0].slice(0, 100)
		out.description = nonEmpty[0].slice(0, 480)
	} else if (nonEmpty.length >= 2) {
		out.title = nonEmpty[0].replace(/^#+\s*/, '').slice(0, 100)
		out.description = nonEmpty.slice(1).join(' ').slice(0, 480)
	}
	return out
}

function trimPinTitle(str, maxLen = 100) {
	const s = String(str || '').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim()
	if (s.length <= maxLen) return s
	const cut = s.slice(0, maxLen)
	const lastSpace = cut.lastIndexOf(' ')
	return (lastSpace >= 50 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-–—]+$/, '').trim()
}

function formatPinDescriptionFromTxt(rawDesc, pinTitle) {
	let desc = String(rawDesc || '').replace(/\r\n/g, '\n').trim()
	if (!desc) return ''
	const lines = desc.split('\n').map(l => l.trim()).filter(Boolean)
	if (lines.length >= 2 && pinTitle) {
		const firstNorm = LocalCaptionResolver.normalizeKey ? LocalCaptionResolver.normalizeKey(lines[0]) : lines[0].toLowerCase()
		const titleNorm = LocalCaptionResolver.normalizeKey ? LocalCaptionResolver.normalizeKey(pinTitle) : pinTitle.toLowerCase()
		if (firstNorm && titleNorm && firstNorm === titleNorm) {
			desc = lines.slice(1).join('\n').trim()
		}
	}
	return enforceDescriptionLimit(desc.replace(/\n{2,}/g, ' ').replace(/\s+/g, ' ').trim(), 480)
}

function readSidecar(mediaPath) {
	let jsonMeta = null
	const sidecarPath = mediaPath.replace(/\.[^.]+$/, '.json')
	if (fs.existsSync(sidecarPath)) {
		try { jsonMeta = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) } catch { /**/ }
	}

	// If a dedicated .json sidecar already provides complete title + description,
	// trust it directly so summary text files like Pin-Details.txt never overwrite or leak metadata lines into Description.
	if (jsonMeta && String(jsonMeta.title || '').trim() && String(jsonMeta.description || '').trim()) {
		return jsonMeta
	}

	// Check direct .md sidecar if present
	const mdSidecar = mediaPath.replace(/\.[^.]+$/, '.md')
	if (fs.existsSync(mdSidecar)) {
		try {
			const mdParsed = parseTextSidecarBlock(fs.readFileSync(mdSidecar, 'utf8'))
			if (mdParsed && (mdParsed.title || mdParsed.description)) {
				return { ...(jsonMeta || {}), ...mdParsed, _txtSource: path.basename(mdSidecar) }
			}
		} catch { /**/ }
	}

	// Unified smart .txt resolver: checks <Board Folder>, <Images/Videos>, <Account Folder>, and <Pinterest Upload Queue>
	try {
		const mediaDir = path.dirname(mediaPath)
		const mediaTypeDir = path.dirname(mediaDir)
		const accountDir = path.dirname(mediaTypeDir)
		const extraDirs = [accountDir, FOLDER.pinterest?.queue, FOLDER.root].filter(Boolean)
		const txtRes = LocalCaptionResolver.resolve(mediaPath, extraDirs)
		if (txtRes && txtRes.found && (txtRes.title || txtRes.description)) {
			const pinTitle = trimPinTitle(txtRes.title || LocalCaptionResolver.originalFileTitle(path.basename(mediaPath)))
			const pinDesc = formatPinDescriptionFromTxt(txtRes.description || pinTitle, pinTitle) || pinTitle
			const merged = { ...(jsonMeta || {}) }
			if (pinTitle) merged.title = pinTitle
			if (pinDesc) merged.description = pinDesc
			if (txtRes.altText) merged.altText = txtRes.altText
			if (txtRes.link) merged.link = txtRes.link
			if (Array.isArray(txtRes.tagTopics) && txtRes.tagTopics.length > 0) merged.tagTopics = txtRes.tagTopics
			merged._txtSource = path.basename(txtRes.source || 'posts.txt')
			return merged
		}
	} catch { /**/ }

	if (jsonMeta) return jsonMeta
	return {}
}

/** Locate a queue item by platform + file name. */
function findQueuedItem(platform, fileName) {
	if (!PLATFORMS.includes(platform) || typeof fileName !== 'string') return null
	return scanFolders().find(item => item.platform === platform && item.file === fileName) ?? null
}

/**
 * Board list and link pool that apply to one queue item, honouring the
 * account folder it sits in.
 */
function contextForItem(item) {
	const slot = item.assignedSlot
	const accKey = slot != null ? `${item.platform}-${slot}` : null

	// Prefer this account's real (synced) boards, then its allow-list, then the master list.
	const boardOptions = slot != null && item.platform === 'pinterest'
		? allowedBoards(slot, automationSettings)
		: []
	const boardsToUse = boardOptions.length
		? boardOptions.join(', ')
		: automationSettings.userBoards

	const accLinks = accKey ? automationSettings.accountLinks?.[accKey] : null
	const linkToUse = (accLinks && String(accLinks).trim()) ? accLinks : automationSettings.defaultLink
	const defaultBoardToUse = boardOptions[0] || automationSettings.defaultBoard

	return { slot, accKey, boardsToUse, linkToUse, defaultBoardToUse, boardOptions }
}

/**
 * Generate metadata for one queue item.
 * Falls back to the offline generator when AI is off, or when the API errors —
 * a failed API call must never stop a posting round.
 */
async function generateForItem(item, { forceFilename = false } = {}) {
	const { slot, accKey, boardsToUse, linkToUse, defaultBoardToUse, boardOptions } = contextForItem(item)
	const wantsAi = !forceFilename && (
		slot != null ? aiEnabledFor(item.platform, slot) : automationSettings.useAi !== false
	)

	const targetBoardKey = item.meta?.board || item.folderBoard || defaultBoardToUse || ''
	const allowedTagTopics = (item.platform === 'pinterest' && slot != null && targetBoardKey)
		? getAllowedTagTopicsForBoard(slot, targetBoardKey)
		: []
	const boardKeywords = (automationSettings.boardKeywords && targetBoardKey ? automationSettings.boardKeywords[targetBoardKey] : '') || ''
	const accountKeywords = (accKey && automationSettings.accountKeywords?.[accKey]) ? automationSettings.accountKeywords[accKey] : ''
	const accountInfo = accKey ? (loadAccounts()[accKey] || {}) : {}
	const accountName = accountInfo.username ? `@${accountInfo.username}` : (slot ? `Account #${slot}` : '')

	const offlineArgs = {
		platform: item.platform,
		fileName: item.file,
		hashtagPool: automationSettings.hashtagPool,
		userBoards: boardsToUse,
		defaultBoard: defaultBoardToUse,
		defaultLink: linkToUse,
		boardKeywords,
		accountKeywords,
		keywordPool: automationSettings.keywordPool || '',
		allowedTagTopics,
	}

	if (!wantsAi) {
		return { ...generateOfflineSmart(offlineArgs), usedAi: false }
	}

	try {
		// Also assemble all board-specific keywords for this account
		const accountBoardPool = (boardOptions || [])
			.map(b => automationSettings.boardKeywords?.[b] ? `[Board "${b}"]: ${automationSettings.boardKeywords[b]}` : '')
			.filter(Boolean)
			.join('; ')

		const combinedBoardKeywords = [boardKeywords, accountBoardPool].filter(Boolean).join(' | ')

		const generated = await generateWithGemini({
			aiProvider: automationSettings.aiProvider || 'gemini',
			geminiModel: automationSettings.geminiModel || 'gemini-2.5-flash',
			apiKeys: automationSettings.geminiApiKeys,
			openRouterKey: automationSettings.openRouterKey,
			primaryModel: automationSettings.primaryModel || automationSettings.aiModel || 'anthropic/claude-sonnet-4.5',
			secondaryModel: automationSettings.secondaryModel || 'openai/gpt-4o-mini',
			masterPrompt: automationSettings.masterPrompt,
			platform: item.platform,
			fileName: item.file,
			mediaPath: item.fullPath,
			userBoards: boardsToUse,
			hashtagPool: automationSettings.hashtagPool,
			keywordPool: automationSettings.keywordPool || '',
			accountKeywords,
			boardKeywords: combinedBoardKeywords,
			accountName,
			defaultBoard: defaultBoardToUse,
			defaultLink: linkToUse,
			allowedTagTopics,
		})
		return { ...generated, usedAi: generated.source !== 'offline-smart' }
	} catch (err) {
		pushLog('warn', `AI generation failed for ${item.file} (${err.message}) — using intelligent offline text instead.`)
		return { ...generateOfflineSmart(offlineArgs), usedAi: false }
	}
}

/**
 * Merge generated or edited fields with existing item metadata.
 * When `preferIncoming` is true (default for AI regeneration & Edit Modal save),
 * newly generated/edited fields cleanly overwrite stale sidecar text while preserving
 * existing tagTopics / scheduledAt when not explicitly supplied.
 */
function mergeGeneratedMeta(item, gen, { preferIncoming = true } = {}) {
	const existing = item.meta || {}
	const { boardOptions, linkToUse } = contextForItem(item)

	const suggested = String(gen.board || gen.suggestedBoard || '').trim()
	const matched = boardOptions.find(b => b.toLowerCase() === suggested.toLowerCase())

	const incomingTitle = String(gen.title ?? '').trim()
	const existingTitle = String(existing.title ?? '').trim()
	const title = preferIncoming
		? (incomingTitle || existingTitle || item.file)
		: (existingTitle || incomingTitle || item.file)

	const fallbackAlt = `Clear visual view showcasing ${title.toLowerCase()} in natural everyday detail.`
	const incomingBoard = String(gen.board ?? '').trim()
	const targetBoard = (preferIncoming && incomingBoard)
		? (matched || incomingBoard)
		: (existing.board || item.folderBoard || matched || '')

	const allowedTagTopics = (item.platform === 'pinterest' && item.assignedSlot != null && targetBoard)
		? getAllowedTagTopicsForBoard(item.assignedSlot, targetBoard)
		: []

	const rawTopics = (preferIncoming && Array.isArray(gen.tagTopics) && gen.tagTopics.length)
		? gen.tagTopics
		: ((Array.isArray(existing.tagTopics) && existing.tagTopics.length)
			? existing.tagTopics
			: (Array.isArray(gen.tagTopics) ? gen.tagTopics : allowedTagTopics))

	const sanitizedTopics = sanitizeTagTopics(rawTopics, allowedTagTopics, {
		contextWords: cleanWordsFromFileName(item.file),
	})

	const incomingDesc = gen.description !== undefined ? String(gen.description).trim() : ''
	const existingDesc = String(existing.description ?? '').trim()
	const incomingAlt = gen.altText !== undefined ? String(gen.altText).trim() : ''
	const existingAlt = String(existing.altText ?? '').trim()

	const resolvedAiLabel = gen.aiLabel !== undefined
		? Boolean(gen.aiLabel)
		: (existing.aiLabel !== undefined ? Boolean(existing.aiLabel) : Boolean(automationSettings.defaultAiLabel))

	const resolvedLink = gen.link !== undefined
		? String(gen.link || '').trim()
		: (existing.link || pickRotatingLink(linkToUse) || '')

	return {
		board: targetBoard,
		title,
		description: preferIncoming ? (incomingDesc || existingDesc) : (existingDesc || incomingDesc),
		altText: preferIncoming ? (incomingAlt || existingAlt || fallbackAlt) : (existingAlt || incomingAlt || fallbackAlt),
		tagTopics: sanitizedTopics,
		aiLabel: resolvedAiLabel,
		link: resolvedLink,
		scheduledAt: gen.scheduledAt !== undefined ? gen.scheduledAt : (existing.scheduledAt || null),
	}
}

let lastMissRescanAt = 0
/** Find a queued item by its full path. Guards every path coming from the browser. */
function queuedItemByPath(candidate) {
	if (typeof candidate !== 'string' || !candidate.trim()) return null
	const normalized = path.resolve(candidate).toLowerCase()
	scanFolders()
	const cachedHit = folderScanCache.byPath.get(normalized)
	if (cachedHit) return cachedHit
	if (Date.now() - lastMissRescanAt > 1000) {
		lastMissRescanAt = Date.now()
		scanFolders(true)
		return folderScanCache.byPath.get(normalized) ?? null
	}
	return null
}

function queuedMediaPath(candidate) {
	return queuedItemByPath(candidate)?.fullPath ?? null
}

// ── Sidecar save (from dashboard form) ────────
async function saveSidecar(mediaPath, data) {
	const p = mediaPath.replace(/\.[^.]+$/, '.json')
	await fsPromises.writeFile(p, JSON.stringify(data, null, 2))
	invalidateFolderCache()
}

// ── Body parser ───────────────────────────────
async function readBody(req) {
	return new Promise((resolve, reject) => {
		let d = ''
		req.on('data', c => {
			d += c
			if (d.length > 1024 * 1024) reject(new Error('Request body is too large'))
		})
		req.on('end', () => {
			try { resolve(d ? JSON.parse(d) : {}) } catch { reject(new Error('Invalid JSON request body')) }
		})
		req.on('error', reject)
	})
}

// ── Router ────────────────────────────────────
async function handleRequest(req, res) {
	const origin = req.headers.origin
	const allowedOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`])
	if (origin && !allowedOrigins.has(origin)) {
		res.writeHead(403, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Origin not allowed' }))
		return
	}

	const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
	const p = u.pathname.replace(/\/+$/, '') || '/'

	// ── Dashboard
	if (req.method === 'GET' && p === '/') {
		const html = fs.readFileSync(path.join(HERE, 'dashboard.html'), 'utf8')
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
		res.end(html)
		return
	}

	// ── SSE
	if (req.method === 'GET' && p === '/api/events') {
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			'Connection': 'keep-alive',
			'X-Accel-Buffering': 'no',
		})
		res.write(': connected\n\n')
		sseClients.add(res)
		res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`)
		for (const e of logBuffer.slice(-80)) {
			res.write(`data: ${JSON.stringify(e)}\n\n`)
		}
		const keepalive = setInterval(() => {
			try { res.write(': ping\n\n') } catch { clearInterval(keepalive); sseClients.delete(res) }
		}, 25000)
		keepalive.unref?.()
		req.on('close', () => { clearInterval(keepalive); sseClients.delete(res) })
		return
	}

	// ── Status
	if (req.method === 'GET' && p === '/api/status') {
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(getState()))
		return
	}

	// ── Analytics Data (Live Memory & Report)
	if (req.method === 'GET' && p === '/api/analytics') {
		const knownSlots = Object.fromEntries(PLATFORMS.map(pl => [pl, activeSlotsFor(pl)]))
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(getAnalyticsData({ knownSlots, dailyTarget: getDailyCap() })))
		return
	}

	// ── Clear / Reset History
	if (req.method === 'POST' && p === '/api/clear-history') {
		if (currentOp) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Stop the running operation before clearing history.' }))
			return
		}
		if (fs.existsSync(PUBLISHED_FILE)) await fsPromises.unlink(PUBLISHED_FILE).catch(() => {})
		if (fs.existsSync(HISTORY_FILE)) await fsPromises.unlink(HISTORY_FILE).catch(() => {})
		invalidatePublishedCache()
		pushLog('info', 'Posting memory and history reset.')
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))
		return
	}

	// ── Export post history (Excel-compatible UTF-8 CSV)
	if (req.method === 'GET' && p === '/api/history.csv') {
		res.writeHead(200, {
			'Content-Type': 'text/csv; charset=utf-8',
			'Content-Disposition': `attachment; filename="social-post-history-${todayInDhaka()}.csv"`,
			'Cache-Control': 'no-store',
		})
		res.end(historyCsv())
		return
	}

	// ── AI-Powered / Smart Caption & Metadata Generator
	if (req.method === 'POST' && p === '/api/generate-caption') {
		const body = await readBody(req)
		const queuedItem = (body.fullPath || body.path)
			? queuedItemByPath(body.fullPath || body.path)
			: findQueuedItem(body.platform || 'pinterest', body.fileName || body.file)
		if (!queuedItem) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Select a file that is currently in the queue.' }))
			return
		}

		try {
			const generated = await generateForItem(queuedItem)
			const mergedMeta = mergeGeneratedMeta(queuedItem, generated)
			if (body.saveSidecar === true) {
				await saveSidecar(queuedItem.fullPath, mergedMeta)
				pushState()
			}
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, ...generated, meta: mergedMeta }))
		} catch (err) {
			pushLog('error', `Caption generation failed for ${queuedItem.file}: ${err.message}`)
			res.writeHead(502, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: `Caption generation failed: ${err.message}` }))
		}
		return
	}

	// ── Batch Auto-Fill All Queued Items with AI / Smart Rules
	if (req.method === 'POST' && p === '/api/auto-fill-all') {
		const body = await readBody(req)
		const forceFilename = body?.forceFilename === true || body?.mode === 'filename'
		const onlyMissing = body?.onlyMissing === true
		const platformFilter = PLATFORMS.includes(body?.platform) ? body.platform : null

		const items = scanFolders().filter(item =>
			(!platformFilter || item.platform === platformFilter) &&
			(!onlyMissing || !item.hasMeta),
		)

		if (items.length === 0) {
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, count: 0, aiCount: 0, fileNameCount: 0, failed: 0 }))
			return
		}

		let count = 0, aiCount = 0, fileNameCount = 0, failed = 0

		for (const item of items) {
			if (stopRequested) {
				pushLog('warn', 'Auto-fill stopped on request.')
				break
			}
			try {
				const gen = await generateForItem(item, { forceFilename })
				await saveSidecar(item.fullPath, mergeGeneratedMeta(item, gen))
				count++
				if (gen.usedAi) aiCount++
				else fileNameCount++
			} catch (err) {
				failed++
				pushLog('warn', `Could not auto-fill ${item.file}: ${err.message}`)
			}
		}

		pushLog(
			failed ? 'warn' : 'success',
			`${forceFilename ? '📝' : '✨'} Auto-filled ${count} of ${items.length} queue item(s)` +
			`${forceFilename ? ' using file names.' : ` (${aiCount} AI + ${fileNameCount} file-name).`}` +
			`${failed ? ` ${failed} failed.` : ''}`,
		)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, count, aiCount, fileNameCount, failed }))
		return
	}

	// ── Save sidecar metadata for a single queued file (used by per-item Edit modal or AI button)
	if (req.method === 'POST' && p === '/api/save-sidecar') {
		const body = await readBody(req)
		const targetPath = body?.path || body?.fullPath || body?.mediaPath
		const meta = body?.meta || body?.data
		const platform = body?.platform || 'pinterest'
		const fileName = body?.fileName || body?.file

		const queuedItem = targetPath
			? queuedItemByPath(targetPath)
			: findQueuedItem(platform, fileName)
		if (!queuedItem || !meta || typeof meta !== 'object') {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'File not found in queue or metadata missing.' }))
			return
		}
		const updatedMeta = mergeGeneratedMeta(queuedItem, meta)
		await saveSidecar(queuedItem.fullPath, updatedMeta)
		pushLog('info', `Sidecar saved for ${queuedItem.file}`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, meta: updatedMeta }))
		return
	}

	// ── AI & Automation Settings (Multi-Key, Master Prompt, Presets)
	if (req.method === 'POST' && p === '/api/ai-settings') {
		const body = await readBody(req)
		automationSettings = await saveAutomationSettings({
			aiProvider: typeof body.aiProvider === 'string' ? body.aiProvider : automationSettings.aiProvider,
			geminiModel: typeof body.geminiModel === 'string' ? body.geminiModel : automationSettings.geminiModel,
			geminiApiKeys: typeof body.geminiApiKeys === 'string' ? body.geminiApiKeys : automationSettings.geminiApiKeys,
			openRouterKey: typeof body.openRouterKey === 'string' ? body.openRouterKey : automationSettings.openRouterKey,
			primaryModel: typeof body.primaryModel === 'string' ? body.primaryModel : (typeof body.aiModel === 'string' ? body.aiModel : automationSettings.primaryModel),
			secondaryModel: typeof body.secondaryModel === 'string' ? body.secondaryModel : automationSettings.secondaryModel,
			aiModel: typeof body.primaryModel === 'string' ? body.primaryModel : (typeof body.aiModel === 'string' ? body.aiModel : automationSettings.aiModel),
			masterPrompt: typeof body.masterPrompt === 'string' ? body.masterPrompt : automationSettings.masterPrompt,
			userBoards: typeof body.userBoards === 'string' ? body.userBoards : automationSettings.userBoards,
			defaultBoard: typeof body.defaultBoard === 'string' ? body.defaultBoard : automationSettings.defaultBoard,
			defaultLink: typeof body.defaultLink === 'string' ? body.defaultLink : automationSettings.defaultLink,
			accountLinks: (body.accountLinks && typeof body.accountLinks === 'object') ? body.accountLinks : automationSettings.accountLinks,
			accountBoards: (body.accountBoards && typeof body.accountBoards === 'object') ? body.accountBoards : automationSettings.accountBoards,
			boardKeywords: (body.boardKeywords && typeof body.boardKeywords === 'object') ? body.boardKeywords : automationSettings.boardKeywords,
			keywordPool: typeof body.keywordPool === 'string' ? body.keywordPool : automationSettings.keywordPool,
			useAi: typeof body.useAi === 'boolean' ? body.useAi : automationSettings.useAi,
			accountUseAi: (body.accountUseAi && typeof body.accountUseAi === 'object') ? body.accountUseAi : automationSettings.accountUseAi,
			accountFolderMapping: (body.accountFolderMapping && typeof body.accountFolderMapping === 'object') ? body.accountFolderMapping : automationSettings.accountFolderMapping,
			channelNames: (body.channelNames && typeof body.channelNames === 'object') ? body.channelNames : automationSettings.channelNames,
			defaultAiLabel: body.defaultAiLabel !== undefined ? Boolean(body.defaultAiLabel) : automationSettings.defaultAiLabel,
			defaultAltTextEnabled: body.defaultAltTextEnabled !== undefined ? Boolean(body.defaultAltTextEnabled) : automationSettings.defaultAltTextEnabled,
			warmupMode: body.warmupMode !== undefined ? Boolean(body.warmupMode) : automationSettings.warmupMode,
			prePostWarmup: body.prePostWarmup !== undefined ? Boolean(body.prePostWarmup) : automationSettings.prePostWarmup,
			postPublishCooldown: body.postPublishCooldown !== undefined ? Boolean(body.postPublishCooldown) : (automationSettings.postPublishCooldown !== false),
			postPublishSeconds: Number.isInteger(body.postPublishSeconds) ? body.postPublishSeconds : (automationSettings.postPublishSeconds || 28),
			shuffleAccountOrder: body.shuffleAccountOrder !== undefined ? Boolean(body.shuffleAccountOrder) : (automationSettings.shuffleAccountOrder !== false),
			commentEnabled: body.commentEnabled !== undefined ? Boolean(body.commentEnabled) : (automationSettings.commentEnabled || false),
			warmupDuration: Number.isInteger(body.warmupDuration) ? Number(body.warmupDuration) : automationSettings.warmupDuration,
			humanTyping: body.humanTyping !== undefined ? Boolean(body.humanTyping) : automationSettings.humanTyping,
			scheduleJitter: body.scheduleJitter !== undefined ? Boolean(body.scheduleJitter) : automationSettings.scheduleJitter,
			hashtagPool: typeof body.hashtagPool === 'string' ? body.hashtagPool : automationSettings.hashtagPool,
			boardStrategy: typeof body.boardStrategy === 'string' ? body.boardStrategy : automationSettings.boardStrategy,
			autoCreateBoards: body.autoCreateBoards !== undefined ? Boolean(body.autoCreateBoards) : automationSettings.autoCreateBoards,
		})
		pushLog('info', 'AI & Pinterest content settings saved.')
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}


	// ── Test AI Generation POST /api/test-ai
	if (req.method === 'POST' && p === '/api/test-ai') {
		const body = await readBody(req)
		try {
			const { generatePinterestContent } = await import('./shared/ai-generator.js')
			const testResult = await generatePinterestContent({
				aiProvider: body.aiProvider || automationSettings.aiProvider || 'gemini',
				geminiModel: body.geminiModel || automationSettings.geminiModel || 'gemini-2.5-flash',
				openRouterKey: body.openRouterKey !== undefined ? body.openRouterKey : automationSettings.openRouterKey,
				primaryModel: body.primaryModel || automationSettings.primaryModel || 'openai/gpt-4o',
				secondaryModel: body.secondaryModel || automationSettings.secondaryModel || 'google/gemini-2.0-flash-001',
				apiKeys: body.geminiApiKeys !== undefined ? body.geminiApiKeys : automationSettings.geminiApiKeys,
				masterPrompt: body.masterPrompt || automationSettings.masterPrompt,
				platform: 'pinterest',
				fileName: body.sampleName || 'Cozy Bohemian Living Room Decor Ideas 2026.jpg',
				userBoards: body.userBoards || automationSettings.userBoards || 'Home Decor, Aesthetic Spaces, DIY Design',
				keywordPool: body.keywordPool || automationSettings.keywordPool || 'warm minimalism, aesthetic living room, boho styling',
				boardKeywords: body.boardKeywords || '',
				defaultLink: body.defaultLink || automationSettings.defaultLink || 'https://pinterest.com',
				strictApiTest: true,
			})
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, result: testResult }))
		} catch (err) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: false, error: err.message }))
		}
		return
	}

	// ── Update Folder Channel Mapping POST /api/folder-mapping
	if (req.method === 'POST' && p === '/api/folder-mapping') {
		const body = await readBody(req)
		automationSettings = await saveAutomationSettings({
			accountFolderMapping: (body.accountFolderMapping && typeof body.accountFolderMapping === 'object') ? body.accountFolderMapping : automationSettings.accountFolderMapping,
			channelNames: (body.channelNames && typeof body.channelNames === 'object') ? body.channelNames : automationSettings.channelNames,
		})
		pushLog('info', 'Account content folders & channel mapping updated.')
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}


	// ── Pinterest boards: read the cached list, per account (include expired slots too so they never vanish)
	if (req.method === 'GET' && p === '/api/boards') {
		const store = loadBoardStore()
		const accounts = loadAccounts()
		const allowedTopicsMap = loadAllowedTagTopics()
		const folderQueue = scanFolders()
		const known = new Set(savedSessionSlots('pinterest'))
		for (const key of Object.keys(accounts)) {
			const match = key.match(/^pinterest-(\d+)$/)
			if (match) known.add(Number(match[1]))
		}
		const payload = [...known].sort((a, b) => a - b).map(slot => {
			const key = `pinterest-${slot}`
			const meta = accounts[key] || {}
			const loggedIn = hasValidSavedSession('pinterest', authFileFor('pinterest', slot))
			const detailedBoards = boardsForSlot(slot).map(b => ({
				...b,
				folderName: getFolderNameForBoard(slot, b.name),
				allowedTagTopics: getAllowedTagTopicsForBoard(slot, b.name),
			}))
			const inactiveBoards = inactiveBoardsForSlot(slot).map(b => ({
				...b,
				folderName: getFolderNameForBoard(slot, b.name),
			}))
			const totalPins = detailedBoards.reduce((sum, b) => sum + (Number(b.pinCount) || 0), 0)
			return {
				slot,
				loggedIn,
				username: meta.username || null,
				displayName: meta.displayName || null,
				email: meta.email || null,
				avatarUrl: meta.avatarUrl || null,
				syncedBoards: boardNamesForSlot(slot),
				boardDetails: detailedBoards,
				inactiveBoards,
				missingBoardFolders: checkMissingBoardFoldersForSlot(slot),
				folderTree: getAccountFolderTree(slot),
				rootWarnings: folderQueue.filter(i => i.isRootFile && i.assignedSlot === slot).map(i => i.skippedReason),
				totalPins,
				syncedAt: store[key]?.syncedAt || null,
				allowed: boardListFor(key, automationSettings.accountBoards?.[key]),
				active: allowedBoards(slot, automationSettings),
				cursor: Number(automationSettings.boardCursor?.[key] ?? 0),
				nextBoard: chooseBoard({ slot, settings: automationSettings }).board || null,
			}
		})
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({
			ok: true,
			accounts: payload,
			allowedTagTopics: allowedTopicsMap,
			boardStrategy: automationSettings.boardStrategy,
			autoCreateBoards: automationSettings.autoCreateBoards,
		}))
		return
	}

	// ── Tag Topics Allowed-List GET/POST
	if (req.method === 'GET' && p === '/api/tag-topics-allowed') {
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, allowed: loadAllowedTagTopics() }))
		return
	}

	if (req.method === 'POST' && p === '/api/tag-topics-allowed') {
		const body = await readBody(req)
		if (body && typeof body.allowed === 'object') {
			saveAllowedTagTopics(body.allowed)
			pushState()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, allowed: loadAllowedTagTopics() }))
			return
		}
		res.writeHead(400, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: false, error: 'Invalid payload. Expects { allowed: { ... } }' }))
		return
	}

	// ── Pinterest boards: sync the REAL list from Pinterest
	if (req.method === 'POST' && p === '/api/boards/sync') {
		const body = await readBody(req)
		if (currentOp) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Another operation is running. Stop it first.' }))
			return
		}

		const requested = body.slot == null ? null : Number(body.slot)
		if (requested != null && (!Number.isInteger(requested) || requested < 1 || requested > MAX_SLOTS)) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid account slot.' }))
			return
		}

		const targets = requested != null ? [requested] : activeSlotsFor('pinterest')
		if (requested != null && !hasValidSavedSession('pinterest', authFileFor('pinterest', requested))) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: `Pinterest #${requested} session is expired. Click "🔄 Login" on the Accounts tab first.` }))
			return
		}
		if (targets.length === 0) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'No logged-in Pinterest account found. Log in first.' }))
			return
		}

		currentOp = 'sync-boards'
		stopRequested = false
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, slots: targets }))

		;(async () => {
			for (const slot of targets) {
				if (stopRequested) break
				refreshAccountProfile('pinterest', slot).catch(() => {})
				const result = await syncAccountBoardsSafe({
					slot,
					headless: !automationSettings.visibleBrowser,
					logger: { info: m => pushLog('info', m), warn: m => pushLog('warn', m), error: m => pushLog('error', m) },
				})
				if (result.ok) {
					pushLog('success', `✓ Pinterest #${slot}: ${result.boards.length} board(s) synced.`)
				} else {
					pushLog('error', `✗ Pinterest #${slot}: ${result.error}`)
				}
				automationSettings = loadAutomationSettings()
				pushState()
			}
		})()
			.catch(err => pushLog('error', `Board sync failed: ${err.message}`))
			.finally(() => { currentOp = null; pushState() })
		return
	}

	// ── Pinterest boards: choose which boards an account may post into
	if (req.method === 'POST' && p === '/api/boards/select') {
		const body = await readBody(req)
		const slot = Number(body.slot)
		if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid account slot.' }))
			return
		}
		if (!Array.isArray(body.boards)) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'boards must be an array.' }))
			return
		}

		const key = `pinterest-${slot}`
		const cleaned = body.boards.map(b => String(b).trim()).filter(Boolean)

		automationSettings = await saveAutomationSettings({
			accountBoards: { ...(automationSettings.accountBoards || {}), [key]: cleaned },
			// Reset the rotation so it starts from the first selected board.
			boardCursor: { ...(automationSettings.boardCursor || {}), [key]: 0 },
		})

		pushLog('info', `📌 Pinterest #${slot}: ${cleaned.length ? `${cleaned.length} board(s) selected — ${cleaned.join(', ')}` : 'using all synced boards'}.`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, boards: cleaned, active: allowedBoards(slot, automationSettings) }))
		return
	}

	// ── Board rotation strategy
	if (req.method === 'POST' && p === '/api/boards/strategy') {
		const body = await readBody(req)
		automationSettings = await saveAutomationSettings({
			boardStrategy: typeof body.boardStrategy === 'string' ? body.boardStrategy : automationSettings.boardStrategy,
			autoCreateBoards: body.autoCreateBoards !== undefined ? Boolean(body.autoCreateBoards) : automationSettings.autoCreateBoards,
		})
		pushLog('info', `Board mode: ${automationSettings.boardStrategy}, auto-create ${automationSettings.autoCreateBoards ? 'ON' : 'OFF'}.`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}

	// ── Create missing board subfolders manually
	if (req.method === 'POST' && p === '/api/boards/create-folders') {
		const { createdFolders } = ensureAllBoardFolders()
		invalidateFolderCache()
		if (createdFolders.length > 0) {
			pushLog('success', `✓ Created ${createdFolders.length} missing board subfolder(s).`)
		} else {
			pushLog('info', '✓ All board subfolders already exist on disk.')
		}
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, createdFolders }))
		return
	}

	// ── Restore an inactive / archived board
	if (req.method === 'POST' && p === '/api/boards/restore') {
		const body = await readBody(req)
		const slot = Number(body.slot)
		const boardName = String(body.boardName || '').trim()
		const result = await restoreInactiveBoard(slot, boardName)
		invalidateFolderCache()
		if (result.ok) {
			pushLog('success', `✓ Board restored: "${boardName}" (Account #${slot})`)
			pushState()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, board: result.board }))
		} else {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: result.error || 'Could not restore board' }))
		}
		return
	}

	// ── Delete local folder for inactive board (manual with user confirmation)
	if (req.method === 'POST' && p === '/api/boards/delete-folder') {
		const body = await readBody(req)
		const slot = Number(body.slot)
		const boardName = String(body.boardName || '').trim()
		const result = await deleteLocalBoardFolder(slot, boardName)
		invalidateFolderCache()
		pushLog('info', `🗑 Local folder(s) for "${boardName}" (Account #${slot}) deleted.`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(result))
		return
	}


	// ── Native On-Screen Windows Folder Picker
	if (req.method === 'POST' && p === '/api/pick-folder') {
		const body = await readBody(req).catch(() => ({}))
		const initialDir = typeof body?.initialDir === 'string' && body.initialDir.trim()
			? body.initialDir.trim()
			: FOLDER.root
		const picked = await pickNativeFolder(initialDir)
		if (!picked.ok) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: picked.error || 'Could not open folder picker.' }))
			return
		}
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(picked))
		return
	}

	// ── Free GitHub OTA Auto-Update Endpoints
	if (req.method === 'GET' && p === '/api/update/check') {
		try {
			const info = await checkForAppUpdate()
			cachedUpdateInfo = info
			pushState()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(info))
		} catch (err) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	if (req.method === 'POST' && p === '/api/update/config') {
		try {
			const body = await readBody(req).catch(() => ({}))
			const saved = saveUpdateRepoConfig(body?.updateRepo ?? '', body?.branch || 'main')
			cachedUpdateInfo = null
			if (saved.updateRepo) {
				cachedUpdateInfo = await checkForAppUpdate().catch(() => null)
			}
			pushLog('info', saved.updateRepo
				? `🔄 Auto-update linked to GitHub repo: ${saved.updateRepo} (${saved.branch})`
				: 'Auto-update GitHub repository cleared.')
			pushState()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, versionInfo: saved, updateInfo: cachedUpdateInfo }))
		} catch (err) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	if (req.method === 'POST' && p === '/api/update/apply') {
		if (currentOp) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Stop the running operation before installing an update.' }))
			return
		}
		try {
			currentOp = 'updating'
			pushState()
			pushLog('info', '⬆️ Downloading latest tool update from GitHub (keeping accounts, settings & queues untouched)...')
			const applied = await applyAppUpdate()
			cachedUpdateInfo = null
			pushLog('success', `✓ Updated to v${applied.updatedInfo.version}! Restarting server automatically in 2 seconds...`)
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, ...applied, restarting: true }))
			setTimeout(() => {
				process.exit(1) // START.bat auto-restarts server.js cleanly in 2 seconds
			}, 1000)
		} catch (err) {
			currentOp = null
			pushState()
			pushLog('error', `Update failed: ${err.message}`)
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	// ── Content root folder (where the upload queues live)
	if (req.method === 'POST' && p === '/api/content-root') {
		const body = await readBody(req)
		if (currentOp) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Stop the running operation before moving the content folder.' }))
			return
		}

		const requested = body.reset === true ? DEFAULT_CONTENT_ROOT : String(body.folder ?? body.root ?? '')
		const check = validateContentRoot(requested)
		if (!check.ok) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: check.error }))
			return
		}

		try {
			const moveFiles = body.migrate !== false
			const result = setContentRoot(check.resolved, { migrate: moveFiles })
			automationSettings = await saveAutomationSettings({ contentRoot: result.root })
			invalidateFolderCache()
			pushLog('success', `📁 Content folder is now: ${result.root}${result.moved ? ` (${result.moved} item(s) moved from the old folder)` : ''}`)
			pushState()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true, ...result, folders: getState().folders }))
		} catch (err) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	// ── Recent post history rows (for the History tab)
	if (req.method === 'GET' && p === '/api/history') {
		const limit = Math.min(1000, Math.max(1, Number(u.searchParams.get('limit')) || 200))
		const rows = recentHistory(limit).map(r => ({
			...r,
			ts: r.timestamp || r.ts || '',
		}))
		const analytics = getAnalyticsData()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({
			ok: true,
			rows,
			history: rows,
			today: analytics.metrics.today,
			last7: analytics.metrics.last7d,
			last30: analytics.metrics.last30d,
			allTime: analytics.metrics.allTime,
			streak: analytics.metrics.streak,
			bestDay: analytics.metrics.bestDay,
		}))
		return
	}

	// ── Environment self-check (Diagnostics panel)
	if (req.method === 'GET' && p === '/api/diagnostics') {
		const { runEnvironmentDiagnostic } = await import('./shared/diagnostics.js')
		const reportData = await runEnvironmentDiagnostic()
		const formattedLines = [
			`Pinterest Automation PRO — System Diagnostic (${reportData.dhakaTime} Dhaka)`,
			'='.repeat(64),
			...reportData.checks.map(c => `${c.passed ? '✓ PASS' : '✗ FAIL'} | ${c.name.padEnd(20)} | ${c.detail}`),
			'='.repeat(64),
			`Overall Verdict: ${reportData.allPassed ? 'ALL CHECKS PASSED ✓' : 'ATTENTION REQUIRED ✗'}`,
		]
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, ...reportData, report: formattedLines.join('\n') }))
		return
	}

	// ── Unified Account Config Update (Metadata + Folder Merge Mapping + Links + Boards)
	if (req.method === 'POST' && p === '/api/account-config') {
		const body = await readBody(req)
		const { platform, slot, username, profileLink, folderChoice, links, boards } = body
		const slotNum = Number(slot)
		if (!PLATFORMS.includes(platform) || !Number.isInteger(slotNum)) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid platform or account slot.' }))
			return
		}
		const key = `${platform}-${slotNum}`

		// 1. Update account metadata
		const accounts = loadAccounts()
		accounts[key] = {
			...(accounts[key] || {}),
			username: typeof username === 'string' ? username.trim().replace(/^@/, '') : accounts[key]?.username,
			profileLink: typeof profileLink === 'string' ? profileLink.trim() : accounts[key]?.profileLink,
		}
		saveAccounts(accounts)

		// 2. Update folder mapping, links & boards
		const nextMapping = { ...(automationSettings.accountFolderMapping || {}) }
		if (folderChoice !== undefined) {
			nextMapping[key] = String(folderChoice)
		}
		const nextLinks = { ...(automationSettings.accountLinks || {}) }
		if (typeof links === 'string') {
			nextLinks[key] = links.trim()
		}
		const nextBoards = { ...(automationSettings.accountBoards || {}) }
		if (Array.isArray(boards)) {
			nextBoards[key] = boards
		}
		const nextUseAi = { ...(automationSettings.accountUseAi || {}) }
		if (typeof body.useAi === 'boolean') {
			nextUseAi[key] = body.useAi
		}

		automationSettings = await saveAutomationSettings({
			accountFolderMapping: nextMapping,
			accountLinks: nextLinks,
			accountBoards: nextBoards,
			accountUseAi: nextUseAi,
			// Selecting a different board set restarts the rotation.
			boardCursor: Array.isArray(boards)
				? { ...(automationSettings.boardCursor || {}), [key]: 0 }
				: automationSettings.boardCursor,
		})

		ensureDirs()
		pushLog('info', `Saved settings for [${platform} #${slotNum}] (Folder target: ${folderChoice || 'default'})`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings, state: getState() }))
		return
	}

	// ── Persistent interval / multi-round scheduler settings
	if (req.method === 'POST' && (p === '/api/schedule' || p === '/api/run-settings')) {
		const body = await readBody(req)
		automationSettings = await saveAutomationSettings({
			enabled: body.autoStart !== undefined ? Boolean(body.autoStart) : (body.enabled !== undefined ? Boolean(body.enabled) : automationSettings.enabled),
			autoStart: body.autoStart !== undefined ? Boolean(body.autoStart) : automationSettings.autoStart,
			roundsToday: Number.isInteger(body.roundsToday) ? body.roundsToday : automationSettings.roundsToday,
			postTimes: Array.isArray(body.postTimes) && body.postTimes.length > 0 ? body.postTimes : automationSettings.postTimes,
			enabledPlatforms: (body.enabledPlatforms && typeof body.enabledPlatforms === 'object') ? body.enabledPlatforms : automationSettings.enabledPlatforms,
			enabledAccounts: (body.enabledAccounts && typeof body.enabledAccounts === 'object') ? body.enabledAccounts : automationSettings.enabledAccounts,
			minGap: Number.isInteger(body.minGap) ? body.minGap : automationSettings.minGap,
			maxGap: Number.isInteger(body.maxGap) ? body.maxGap : automationSettings.maxGap,
			gapAfterPost: Number.isInteger(body.gapAfterPost) ? body.gapAfterPost : automationSettings.gapAfterPost,
			hardStop: typeof body.hardStop === 'string' ? body.hardStop : automationSettings.hardStop,
			clickDelayMin: Number.isInteger(body.clickDelayMin) ? body.clickDelayMin : automationSettings.clickDelayMin,
			clickDelayMax: Number.isInteger(body.clickDelayMax) ? body.clickDelayMax : automationSettings.clickDelayMax,
			realPosting: body.realPosting !== undefined ? Boolean(body.realPosting) : automationSettings.realPosting,
			visibleBrowser: body.visibleBrowser !== undefined ? Boolean(body.visibleBrowser) : automationSettings.visibleBrowser,
			postsPerAccountPerRound: Number.isInteger(body.postsPerAccountPerRound) ? body.postsPerAccountPerRound : automationSettings.postsPerAccountPerRound,
			dailyCapPerAccount: Number.isInteger(body.dailyCapPerAccount) ? body.dailyCapPerAccount : automationSettings.dailyCapPerAccount,
			warmupMode: body.warmupMode !== undefined ? Boolean(body.warmupMode) : automationSettings.warmupMode,
			prePostWarmup: body.prePostWarmup !== undefined ? Boolean(body.prePostWarmup) : automationSettings.prePostWarmup,
			postPublishCooldown: body.postPublishCooldown !== undefined ? Boolean(body.postPublishCooldown) : (automationSettings.postPublishCooldown !== false),
			postPublishSeconds: Number.isInteger(body.postPublishSeconds) ? body.postPublishSeconds : (automationSettings.postPublishSeconds || 28),
			shuffleAccountOrder: body.shuffleAccountOrder !== undefined ? Boolean(body.shuffleAccountOrder) : (automationSettings.shuffleAccountOrder !== false),
			commentEnabled: body.commentEnabled !== undefined ? Boolean(body.commentEnabled) : (automationSettings.commentEnabled || false),
			warmupMinutes: Number.isInteger(body.warmupMinutes) ? body.warmupMinutes : automationSettings.warmupMinutes,
			warmupDuration: Number.isInteger(body.warmupDuration) ? body.warmupDuration : (Number.isInteger(body.warmupMinutes) ? body.warmupMinutes * 60 : automationSettings.warmupDuration),
			prePostMinutes: Number.isInteger(body.prePostMinutes) ? body.prePostMinutes : automationSettings.prePostMinutes,
			prePostDuration: Number.isInteger(body.prePostDuration) ? body.prePostDuration : (Number.isInteger(body.prePostMinutes) ? body.prePostMinutes * 60 : automationSettings.prePostDuration),
			humanTyping: body.humanTyping !== undefined ? Boolean(body.humanTyping) : automationSettings.humanTyping,
			scheduleJitter: body.scheduleJitter !== undefined ? Boolean(body.scheduleJitter) : automationSettings.scheduleJitter,
			warmupDisplayScreen: typeof body.warmupDisplayScreen === 'string' ? body.warmupDisplayScreen : automationSettings.warmupDisplayScreen,
		})
		const scheduleFieldsTouched = (
			body.autoStart !== undefined
			|| body.enabled !== undefined
			|| body.postTimes !== undefined
			|| body.scheduleJitter !== undefined
			|| (automationSettings.autoStart && !automationSettings.nextRunAt)
			|| (!automationSettings.autoStart && automationSettings.nextRunAt)
		)
		if (scheduleFieldsTouched) {
			await updateNextAutomationRun()
		}
		pushLog('info',
			`Run settings updated: ${automationSettings.postTimes.length} round(s) at ${automationSettings.postTimes.join(', ')}. ` +
			`Auto-start ${automationSettings.autoStart ? 'ON' : 'OFF'}` +
			`${automationSettings.nextRunAt ? ` — next run ${formatDhaka(automationSettings.nextRunAt)}` : ''}.`,
		)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}


	// ── Update account metadata (username, email, profileLink, links, keywords, boards, aiEnabled)
	if (req.method === 'POST' && p === '/api/account-update') {
		const body = await readBody(req)
		const { platform, slot, username, profileLink, email } = body
		const slotNum = Number(slot)
		if (!PLATFORMS.includes(platform) || !Number.isInteger(slotNum)) {
			res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'bad platform/slot' })); return
		}
		const key = `${platform}-${slotNum}`
		const accounts = loadAccounts()
		accounts[key] = {
			...(accounts[key] || {}),
			username: typeof username === 'string' ? username.trim().replace(/^@/, '') : accounts[key]?.username,
			email: typeof email === 'string' ? (email.trim() || null) : (accounts[key]?.email || null),
			profileLink: typeof profileLink === 'string' ? profileLink.trim() : accounts[key]?.profileLink,
		}
		saveAccounts(accounts)

		const patch = {}
		if (typeof body.keywords === 'string') {
			patch.accountKeywords = { ...(automationSettings.accountKeywords || {}), [key]: body.keywords.trim() }
		}
		if (Array.isArray(body.links)) {
			patch.accountLinks = { ...(automationSettings.accountLinks || {}), [key]: body.links.map(l => String(l).trim()).filter(Boolean).join('\n') }
		} else if (typeof body.links === 'string') {
			patch.accountLinks = { ...(automationSettings.accountLinks || {}), [key]: body.links.trim() }
		}
		if (typeof body.aiEnabled === 'boolean' || typeof body.useAi === 'boolean') {
			const flag = typeof body.aiEnabled === 'boolean' ? body.aiEnabled : body.useAi
			patch.accountUseAi = { ...(automationSettings.accountUseAi || {}), [key]: flag }
		}
		if (Array.isArray(body.boards)) {
			const cleanedBoards = body.boards.map(b => String(b).trim()).filter(Boolean)
			patch.accountBoards = { ...(automationSettings.accountBoards || {}), [key]: cleanedBoards }
			patch.boardCursor = { ...(automationSettings.boardCursor || {}), [key]: 0 }
		}
		if (Object.keys(patch).length > 0) {
			automationSettings = await saveAutomationSettings(patch)
		}

		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}


// ── Refresh Profile (Avatar & Display Name) POST /api/accounts/refresh-profile
	if (req.method === 'POST' && p === '/api/accounts/refresh-profile') {
		const body = await readBody(req).catch(() => ({}))
		const platform = body.platform || 'pinterest'
		const slot = body.slot != null ? Number(body.slot) : null
		if (slot && Number.isInteger(slot)) {
			const resData = await refreshAccountProfile(platform, slot)
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(resData))
			return
		}
		const resData = await refreshAllProfiles(platform)
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(resData))
		return
	}

	// ── Save Board & Account Target Keywords POST /api/board-keywords
	if (req.method === 'POST' && p === '/api/board-keywords') {
		const body = await readBody(req)
		const { boardKeywords = {}, accountKeywords = {}, accountKey = null, accountKeywordPool = null } = body || {}

		const mergedBoardKeywords = { ...(automationSettings.boardKeywords || {}), ...(boardKeywords || {}) }
		const mergedAccountKeywords = { ...(automationSettings.accountKeywords || {}) }

		if (accountKeywords && typeof accountKeywords === 'object') {
			Object.assign(mergedAccountKeywords, accountKeywords)
		}
		if (accountKey && typeof accountKeywordPool === 'string') {
			mergedAccountKeywords[accountKey] = accountKeywordPool.trim()
		}

		automationSettings = await saveAutomationSettings({
			boardKeywords: mergedBoardKeywords,
			accountKeywords: mergedAccountKeywords,
		})

		pushLog('info', 'Target SEO search keywords updated for Pinterest boards.')
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, automation: automationSettings }))
		return
	}


	// ── Check & Auto-Recover Sessions POST /api/accounts/recover
	if (req.method === 'POST' && p === '/api/accounts/recover') {
		sessionCache.clear()
		const allSlots = savedSessionSlots('pinterest')
		const verified = []
		const expired = []
		for (const slot of allSlots) {
			if (hasValidSavedSession('pinterest', authFileFor('pinterest', slot))) {
				verified.push(slot)
				if (boardNamesForSlot(slot).length === 0) {
					recoveredAt.delete(slot)
					scheduleAccountRecovery(slot, 'manual recovery check')
				}
			} else {
				expired.push(slot)
			}
		}
		watchSessions()
		pushState()
		pushLog(
			expired.length ? 'warn' : 'success',
			`🔍 Session check: ${verified.length} verified (#${verified.join(', #') || 'none'})` +
			(expired.length ? ` · ${expired.length} expired (#${expired.join(', #')}) — click Login to restore.` : ' — all accounts healthy!'),
		)
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, verified, expired, state: getState() }))
		return
	}

	// ── Login  POST /api/login/pinterest/1
	if (req.method === 'POST' && p.startsWith('/api/login/')) {
		const parts    = p.split('/')          // ['','api','login','pinterest','1']
		const platform = parts[3]
		const slot     = parseInt(parts[4] || '1', 10)

		if (!PLATFORMS.includes(platform) || !Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400); res.end('bad platform/slot'); return
		}
		if (currentOp) {
			res.writeHead(409)
			res.end(JSON.stringify({ error: 'Another operation is running. Stop it first.' }))
			return
		}

		// Close any open audit browser for this slot first so sessions don't fight.
		if (auditBrowsers[`${platform}-${slot}`]) {
			await closeAccountBrowser(platform, slot).catch(() => {})
		}

		currentOp = `login-${platform}-${slot}`
		stopRequested = false
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))

		doLogin(platform, slot)
			.then(() => { recoveredAt.delete(slot); scheduleAccountRecovery(slot, 'login') })
			.catch(err => pushLog('error', err.message))
			.finally(() => { currentOp = null; pushState() })
		return
	}

	// ── Logout  DELETE /api/login/pinterest/1
	if (req.method === 'DELETE' && p.startsWith('/api/login/')) {
		const parts    = p.split('/')
		const platform = parts[3]
		const slot     = parseInt(parts[4] || '1', 10)
		if (!PLATFORMS.includes(platform) || !Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400); res.end('bad platform'); return
		}
		await doLogout(platform, slot)
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))
		return
	}

	// ── Open Account Browser (Manual Audit & Management)
	if (req.method === 'POST' && p.startsWith('/api/browser/open/')) {
		const parts    = p.split('/')          // ['','api','browser','open','pinterest','1']
		const platform = parts[4]
		const slot     = parseInt(parts[5] || '1', 10)

		if (!PLATFORMS.includes(platform) || !Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400); res.end(JSON.stringify({ error: 'bad platform or slot' })); return
		}

		try {
			const body = await readBody(req).catch(() => ({}))
			const target = String(body?.target || u.searchParams.get('target') || 'profile')
			const result = await openAccountBrowser(platform, slot, target)
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(result))
		} catch (err) {
			pushLog('error', `Failed to open account browser: ${err.message}`)
			res.writeHead(500, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	// ── Close Account Browser
	if (req.method === 'POST' && p.startsWith('/api/browser/close/')) {
		const parts    = p.split('/')
		const platform = parts[4]
		const slot     = parseInt(parts[5] || '1', 10)

		if (!PLATFORMS.includes(platform) || !Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400); res.end(JSON.stringify({ error: 'bad platform or slot' })); return
		}

		try {
			const result = await closeAccountBrowser(platform, slot)
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(result))
		} catch (err) {
			res.writeHead(500, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	// ── Close All Browsers POST /api/browser/close-all
	if (req.method === 'POST' && (p === '/api/browser/close-all' || p === '/api/close-all-browsers')) {
		try {
			await readBody(req).catch(() => ({}))
			const result = await closeAllBrowsers()
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify(result))
		} catch (err) {
			res.writeHead(500, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message }))
		}
		return
	}

	// ── Warm-Up Single Account POST /api/warmup/pinterest/1
	if (req.method === 'POST' && p.startsWith('/api/warmup/pinterest/')) {
		const parts = p.split('/')
		const slot = parseInt(parts[4] || '1', 10)
		if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400); res.end(JSON.stringify({ error: 'invalid slot' })); return
		}
		if (currentOp) {
			res.writeHead(409); res.end(JSON.stringify({ error: 'Another operation is running. Stop it first.' })); return
		}
		if (!hasValidSavedSession('pinterest', authFileFor('pinterest', slot))) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: `Pinterest #${slot} session is expired. Click "🔄 Login" on the Accounts tab first.` }))
			return
		}

		const body = await readBody(req).catch(() => ({}))
		const dur = Number.isInteger(body?.durationSeconds) ? body.durationSeconds : (automationSettings.warmupDuration || ((automationSettings.warmupMinutes || 5) * 60))
		const useAiSaveWarmup = body?.mode === 'ai-save'

		currentOp = `warmup-pinterest-${slot}`
		stopRequested = false
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, started: true, mode: useAiSaveWarmup ? 'ai-save' : 'organic' }))

		if (useAiSaveWarmup) {
			pushLog('info', `🧠 Smart Board-Matched Pin-Save Warm-Up started for Pinterest Account #${slot}...`)
			runAiWarmupForSlot({
				slot,
				headless: !automationSettings.visibleBrowser,
				commentEnabled: Boolean(automationSettings.commentEnabled),
				logger: {
					info: m => pushLog('info', `[#${slot}] ${m}`),
					warn: m => pushLog('warn', `[#${slot}] ${m}`),
					error: m => pushLog('error', `[#${slot}] ${m}`),
				},
			})
			.then(resAi => {
				if (resAi?.aborted) {
					pushLog('warn', `⚠ Smart Warm-Up paused safely for Account #${slot}: ${resAi.reason}`)
				} else {
					pushLog('success', `✓ Smart Pin-Save Warm-Up complete for Account #${slot}! (${resAi?.savesDone || 0} relevant pin(s) saved to boards)`)
				}
			})
			.catch(err => pushLog('error', `Smart Warm-Up error for Account #${slot}: ${err.message}`))
			.finally(() => { currentOp = null; pushState() })
			return
		}

		pushLog('info', `🔥 Account Warm-Up started for Pinterest Account #${slot} (${dur}s organic browsing on Home Feed)...`)
		const slotAccKey = `pinterest-${slot}`
		const accKeyWords = automationSettings.accountKeywords?.[slotAccKey] || automationSettings.keywordPool || ''
		runAccountWarmup({
			slot,
			durationSeconds: dur,
			keywords: accKeyWords,
			headless: !automationSettings.visibleBrowser,
			onStopCheck: () => stopRequested,
			logger: {
				info: m => pushLog('info', m),
				warn: m => pushLog('warn', m),
				error: m => pushLog('error', m),
			},
		})
		.then(warmupRes => {
			pushLog('success', `✓ Warm-Up complete for Account #${slot}! Stage: ${warmupRes.status?.stageLabel || 'Active'}`)
		})
		.catch(err => {
			pushLog('error', `Warm-Up error for Account #${slot}: ${err.message}`)
		})
		.finally(() => {
			currentOp = null
			pushState()
		})
		return
	}

	// ── Warm-Up All Accounts POST /api/warmup-all
	if (req.method === 'POST' && p === '/api/warmup-all') {
		if (currentOp) {
			res.writeHead(409); res.end(JSON.stringify({ error: 'Another operation is running. Stop it first.' })); return
		}
		const active = getActiveSlots('pinterest')
		if (active.length === 0) {
			res.writeHead(400); res.end(JSON.stringify({ error: 'No verified Pinterest accounts available to warm up.' })); return
		}

		const body = await readBody(req).catch(() => ({}))
		const durMinutes = Number.isInteger(body?.durationMinutes) ? body.durationMinutes : null
		const dur = Number.isInteger(body?.durationSeconds)
			? body.durationSeconds
			: (durMinutes ? durMinutes * 60 : (automationSettings.warmupDuration || ((automationSettings.warmupMinutes || 5) * 60)))
		const targetScreen = typeof body?.displayScreen === 'string'
			? body.displayScreen
			: (automationSettings.warmupDisplayScreen || 'auto')

		currentOp = 'warmup-all'
		stopRequested = false
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, count: active.length, durationSeconds: dur }))

		pushLog('info', `🔥 Multi-Account Parallel Warm-Up started: launching all ${active.length} verified accounts simultaneously for ${Math.round(dur / 60)} minutes...`)
		;(async () => {
			try {
				const parallelTasks = active.map(async (slot, index) => {
					// Stagger each browser start by 1.8s for smooth CPU/RAM ramp
					if (index > 0) {
						await new Promise(r => setTimeout(r, index * 1800))
					}
					if (stopRequested) return { slot, ok: false, stopped: true }

					const bounds = calculateWindowBounds(index, active.length, targetScreen)
					const slotKey = `pinterest-${slot}`
					const accKeyWords = automationSettings.accountKeywords?.[slotKey] || automationSettings.keywordPool || ''

					pushLog('info', `[#${slot}] Launching browser window ${index + 1}/${active.length} (${bounds.width}x${bounds.height} on ${bounds.screenName}) on Pinterest Home Feed...`)
					const warmupPromise = runAccountWarmup({
						slot,
						durationSeconds: dur,
						keywords: accKeyWords,
						headless: body?.headless === true ? true : false,
						windowBounds: bounds,
						onStopCheck: () => stopRequested,
						logger: {
							info: m => pushLog('info', `[#${slot}] ${m}`),
							warn: m => pushLog('warn', `[#${slot}] ${m}`),
							error: m => pushLog('error', `[#${slot}] ${m}`),
						},
					})
					setTimeout(() => pushState(), 1500)
					return warmupPromise
				})

				const results = await Promise.allSettled(parallelTasks)
				const successes = results.filter(r => r.status === 'fulfilled' && r.value?.ok).length
				pushLog('success', `✓ Parallel Warm-Up complete! ${successes}/${active.length} account(s) warmed up concurrently on live Home News Feeds.`)
			} catch (err) {
				pushLog('error', `Parallel warm-up exception: ${err.message}`)
			} finally {
				currentOp = null
				pushState()
			}
		})()
		return
	}

	// ── Warm-Up Status GET /api/warmup-status
	if (req.method === 'GET' && p === '/api/warmup-status') {
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, status: loadWarmupStatus() }))
		return
	}

	// ── Single-Account Instant Post Now (Direct Post OR Warm-Up + Post)
	if (req.method === 'POST' && p === '/api/account-post-now') {
		const body = await readBody(req).catch(() => ({}))
		if (currentOp) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Another operation is currently running. Wait or click Stop first.' }))
			return
		}
		const slot = Number(body.slot)
		if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid account slot.' }))
			return
		}
		if (!hasValidSavedSession('pinterest', authFileFor('pinterest', slot))) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: `Pinterest #${slot} session is expired. Click Login / Recover first.` }))
			return
		}
		if (automationSettings.enabledAccounts?.['pinterest-' + slot] === false) {
			res.writeHead(409, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Posting is OFF for this account.' }))
			return
		}
		const posted = publishedToday('pinterest', slot)
		const cap = getDailyCap(slot)
		const dryRun = body.dryRun !== undefined ? Boolean(body.dryRun) : !automationSettings.realPosting
		if (!dryRun && posted >= cap) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: `Account #${slot} already reached its safe daily cap (${posted}/${cap} today).` }))
			return
		}

		const withWarmup = Boolean(body.withWarmup)
		currentOp = withWarmup ? `post-warmup-pinterest-${slot}` : `post-direct-pinterest-${slot}`
		stopRequested = false
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, slot, withWarmup, dryRun }))

		const modeLabel = withWarmup ? '🔥 Warm-Up + Post' : '⚡ Direct Post'
		pushLog('info', `${modeLabel} started for Pinterest Account #${slot} (real=${!dryRun})...`)
		executeScheduledRound({
			dryRunOverride: dryRun,
			source: 'account-post-now',
			onlySlot: slot,
			prePostWarmupOverride: withWarmup,
			skipHumanGap: true,
		})
			.catch(err => pushLog('error', `${modeLabel} error for Account #${slot}: ${err.message}`))
			.finally(() => { currentOp = null; pushState() })
		return
	}

	// ── Run
	if (req.method === 'POST' && p === '/api/run') {
		const body = await readBody(req)
		if (currentOp) {
			res.writeHead(409)
			res.end(JSON.stringify({ error: 'Already running.' }))
			return
		}
		const slot = body.slot == null ? null : Number(body.slot)
		if (body.platform && !PLATFORMS.includes(body.platform) || slot != null && (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS)) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid platform or account slot.' }))
			return
		}
		currentOp = body.dryRun ? 'dry-run' : 'run'
		stopRequested = false
		pushState()
		const isOneRound = body.mode === 'round' || body.oneRound === true
		const onlyPath = typeof body.onlyPath === 'string' && body.onlyPath.trim() ? queuedMediaPath(body.onlyPath) : null
		const onlyPaths = Array.isArray(body.onlyPaths)
			? body.onlyPaths.map(p => queuedMediaPath(p)).filter(Boolean)
			: null
		const mediaFilter = typeof body.mediaFilter === 'string' ? body.mediaFilter : null

		if (body.onlyPath && !onlyPath) {
			currentOp = null
			pushState()
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Selected file is no longer in the queue.' }))
			return
		}
		if (Array.isArray(body.onlyPaths) && body.onlyPaths.length > 0 && (!onlyPaths || onlyPaths.length === 0)) {
			currentOp = null
			pushState()
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'None of the selected files are currently in the queue.' }))
			return
		}
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))

		const useHeadless = !automationSettings.visibleBrowser
		const maxAccounts = Number.isInteger(body.maxAccounts) && body.maxAccounts > 0 ? body.maxAccounts : null
		if (isOneRound && !onlyPath && !onlyPaths) {
			const limit = Math.max(1, automationSettings.postsPerAccountPerRound || 1)
			pushLog('info', `🚀 Instant 1-Round Run started (limit: ${limit} post(s) per account, real=${!body.dryRun}).`)
			executeScheduledRound({ dryRunOverride: !!body.dryRun, source: 'manual-round', maxAccounts })
				.catch(err => pushLog('error', err.message))
				.finally(() => { currentOp = null; pushState() })
		} else {
			let runDesc = `⚡ Full Batch Run started (real=${!body.dryRun}).`
			if (onlyPath) runDesc = `📌 1-Click Pin Now started for ${path.basename(onlyPath)} (real=${!body.dryRun}).`
			else if (onlyPaths && onlyPaths.length > 0) runDesc = `🚀 Bulk Pin Run started for ${onlyPaths.length} selected item(s) (real=${!body.dryRun}).`
			else if (mediaFilter && mediaFilter !== 'all') runDesc = `🎬 Batch Pin Run started for all ${mediaFilter}s (real=${!body.dryRun}).`

			pushLog('info', runDesc)
			doRun({ dryRun: !!body.dryRun, platform: body.platform || null, slot, onlyPath, onlyPaths, mediaFilter, headless: useHeadless })
				.catch(err => pushLog('error', err.message))
				.finally(() => { currentOp = null; pushState() })
		}
		return
	}

	// ── Set Media Type Filter (videos vs images)
	if (req.method === 'POST' && p === '/api/media-filter') {
		const body = await readBody(req)
		const filter = ['all', 'video', 'image'].includes(body.mediaFilter) ? body.mediaFilter : 'all'
		automationSettings = await saveAutomationSettings({ mediaFilter: filter })
		pushLog('info', `Media posting filter updated to: ${filter === 'all' ? 'All (Videos & Images)' : filter === 'video' ? 'Videos / Shorts Only' : 'Images Only'}.`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, mediaFilter: filter }))
		return
	}

	// ── Stop
	if (req.method === 'POST' && p === '/api/stop') {
		await closeAllBrowsers()
		pushLog('warn', 'Stop requested. All browsers closed and background operation stopped.')
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))
		return
	}

	// ── Folder queue (scan)
	if (req.method === 'GET' && p === '/api/folder-queue') {
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify(scanFolders(true)))
		return
	}

	// ── Save sidecar (metadata for a queued file)
	if (req.method === 'POST' && p === '/api/sidecar') {
		const body = await readBody(req)
		const item = queuedItemByPath(body.mediaPath)
		if (!item || !body.data || typeof body.data !== 'object') {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'That file is not in a queue folder any more. Refresh the queue and try again.' }))
			return
		}

		const mediaPath = item.fullPath
		const existing = item.meta || {}
		let metadata

		// Platform comes from the queue item itself. The old code compared the
		// parent folder against the shared queue root and then read an undeclared
		// `platform` variable, which threw a ReferenceError for every file that
		const board = String(body.data.board ?? '').trim()
		const title = String(body.data.title ?? '').trim()
		const description = String(body.data.description ?? '').trim()
		const altText = String(body.data.altText ?? '').trim()
		const link = String(body.data.link ?? '').trim()

		if (!title) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Pin title is required.' }))
			return
		}
		if (title.length > 100) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Pin title must be 100 characters or fewer.' }))
			return
		}

		// A destination link is optional on Pinterest — validate only if given.
		let destination = ''
		if (link) {
			let parsed = null
			try { parsed = new URL(link) } catch { parsed = null }
			if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || /yoursite\.com$/i.test(parsed.hostname)) {
				res.writeHead(400, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'Destination link must be a real http/https URL, or leave it blank.' }))
				return
			}
			destination = parsed.href
		}

		// Blank board = let the rotation pick one at post time.
		metadata = {
			board,
			title,
			description,
			altText,
			tagTopics: Array.isArray(body.data.tagTopics) ? body.data.tagTopics : (existing.tagTopics || []),
			aiLabel: body.data.aiLabel !== undefined
				? Boolean(body.data.aiLabel)
				: (existing.aiLabel ?? Boolean(automationSettings.defaultAiLabel)),
			link: destination,
		}

		if (body.data.scheduledAt) {
			const scheduledAt = new Date(body.data.scheduledAt)
			if (Number.isNaN(scheduledAt.getTime())) {
				res.writeHead(400, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'Schedule time is invalid.' }))
				return
			}
			metadata.scheduledAt = scheduledAt.toISOString()
		} else if (existing.scheduledAt) {
			metadata.scheduledAt = null
		}

		await saveSidecar(mediaPath, metadata)
		pushLog('info', `Metadata saved for ${path.basename(mediaPath)}`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, meta: metadata }))
		return
	}

	// ── Open content folders or account subfolders in the file manager
	if (req.method === 'POST' && p === '/api/open-folder') {
		const body = await readBody(req)
		let defaultTarget = FOLDER.pinterest.queue
		if (body?.which === 'skipped') defaultTarget = FOLDER.skipped
		else if (body?.which === 'root') defaultTarget = FOLDER.root
		else if (body?.which === 'posted') defaultTarget = FOLDER.pinterest.posted

		const requested = typeof body.folder === 'string' && body.folder.trim()
			? path.resolve(body.folder.trim())
			: path.resolve(defaultTarget)
		const root = path.resolve(FOLDER.root)
		const inside = requested === root || requested.toLowerCase().startsWith(root.toLowerCase() + path.sep)
		const targetFolder = inside ? requested : root

		if (!inside) pushLog('warn', 'Ignored a folder outside the content root; opened the content root instead.')

		await fsPromises.mkdir(targetFolder, { recursive: true })
		openInFileManager(targetFolder)
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, opened: targetFolder }))
		return
	}

	// ── Open Account-Specific Folder POST /api/open-account-folder
	if (req.method === 'POST' && p === '/api/open-account-folder') {
		const body = await readBody(req)
		const platform = PLATFORMS.includes(body.platform) ? body.platform : 'pinterest'
		const slot = Number(body.slot)
		if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Invalid account slot.' }))
			return
		}
		const key = `${platform}-${slot}`
		const mapping = automationSettings.accountFolderMapping?.[key]
		const isMerged = mapping && mapping !== String(slot) && mapping !== 'shared'
		const targetDir = getAccountFolderTarget(platform, slot)
		await fsPromises.mkdir(targetDir, { recursive: true })
		openInFileManager(targetDir)
		pushLog('info', `📂 Opened folder for [${platform} #${slot}]: ${path.basename(targetDir)}${isMerged ? ` (🔗 merged with Account #${mapping})` : ''}`)
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true, opened: targetDir, isMerged }))
		return
	}

	// ── Thumbnail / preview for a queued media file
	if (req.method === 'GET' && p === '/api/preview') {
		const item = queuedItemByPath(u.searchParams.get('path') || '')
		if (!item) {
			res.writeHead(404, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Not a queued file.' }))
			return
		}
		const types = {
			'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
			'.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
			'.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
		}
		const type = types[item.ext]
		if (!type) {
			res.writeHead(415, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'No preview for this file type.' }))
			return
		}
		try {
			res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
			fs.createReadStream(item.fullPath).pipe(res)
		} catch {
			res.writeHead(500, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Could not read the file.' }))
		}
		return
	}

	// ── Skip (move file to Skipped folder)
	if (req.method === 'POST' && p === '/api/skip') {
		const body = await readBody(req)
		const mediaPath = queuedMediaPath(body.fullPath || body.path)
		if (!mediaPath) {
			res.writeHead(400, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'That file is not in a queue folder any more.' }))
			return
		}
		await moveFile(mediaPath, FOLDER.skipped)
		const sidecar = mediaPath.replace(/\.[^.]+$/, '.json')
		if (fs.existsSync(sidecar)) await moveFile(sidecar, FOLDER.skipped).catch(() => {})
		pushLog('info', `Skipped: ${path.basename(mediaPath)}`)
		pushState()
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))
		return
	}

	res.writeHead(404, { 'Content-Type': 'application/json' })
	res.end(JSON.stringify({ error: 'Not found' }))
}

/** Reveal a folder in the OS file manager. No-op on unsupported platforms. */
function openInFileManager(target) {
	const commands = {
		win32: ['explorer.exe', [target]],
		darwin: ['open', [target]],
		linux: ['xdg-open', [target]],
	}
	const entry = commands[process.platform]
	if (!entry) {
		pushLog('info', `Folder: ${target}`)
		return
	}
	import('node:child_process').then(({ spawn }) => {
		spawn(entry[0], entry[1], { detached: true, stdio: 'ignore' })
			.on('error', err => pushLog('error', `Could not open folder: ${err.message}`))
			.unref()
	}).catch(err => pushLog('error', `Could not open folder: ${err.message}`))
}

// ── Start ─────────────────────────────────────
const server = http.createServer(async (req, res) => {
	try {
		await handleRequest(req, res)
	} catch (err) {
		console.error('Server error:', err)
		if (!res.headersSent) {
			res.writeHead(500, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: err.message || 'Internal error' }))
		} else {
			res.end()
		}
	}
})

server.on('error', err => {
	if (err.code === 'EADDRINUSE') {
		console.error(`\nThe dashboard is already running at http://127.0.0.1:${PORT}`)
		console.error('Use the existing browser tab, or stop the old window before starting again.\n')
		process.exitCode = 1
		return
	}
	throw err
})

// Keep a crashed browser task or transient socket error from taking the whole dashboard down.
process.on('unhandledRejection', reason => {
	pushLog('error', `Unhandled error: ${reason?.message || reason}`)
})
process.on('uncaughtException', err => {
	if (err?.code === 'EADDRINUSE') throw err
	pushLog('error', `Recovered from unexpected error: ${err?.message || err}`)
})

ensureDirs()
try {
	const { createdFolders } = ensureAllBoardFolders()
	if (createdFolders.length > 0) {
		console.log(`📁 Auto-created ${createdFolders.length} missing board subfolders.`)
	}
} catch (e) { /**/ }

lastLoggedInSlots = new Set(activeSlotsFor('pinterest'))

setInterval(() => {
	checkAndRunScheduledAutomation().catch(err => pushLog('error', `Auto Schedule timer error: ${err.message}`))
}, 15000).unref()

setInterval(() => {
	try { watchSessions() } catch (err) { pushLog('warn', `Session watcher: ${err.message}`) }
}, 5000).unref()

server.listen(PORT, '127.0.0.1', async () => {
	console.log(`\n✓ Dashboard: http://127.0.0.1:${PORT}\n`)
	console.log(`📁 Content root:    ${FOLDER.root}`)
	console.log(`📁 Pinterest queue: ${FOLDER.pinterest.queue}`)

	const pinterestSlots = activeSlotsFor('pinterest')
	console.log(`👤 Active Accounts: Pinterest (${pinterestSlots.length})`)

	// Arm the schedule at startup so auto-start works after a restart even when
	// nextRunAt was never written (the old build only armed it on a settings save).
	if (automationSettings.autoStart && !automationSettings.nextRunAt) {
		await updateNextAutomationRun().catch(() => {})
	}
	console.log(`⏱ Auto Schedule:   ${automationSettings.autoStart
		? `${automationSettings.postTimes.join(', ')} — next ${automationSettings.nextRunAt ? formatDhaka(automationSettings.nextRunAt) : 'pending'}`
		: 'disabled'}\n`)

	// Pre-warm screen layout & queue cache right after binding port 3040 so first UI load is instant
	setTimeout(() => {
		try { getConnectedScreens() } catch {}
		try { scanFolders(true) } catch {}
	}, 50).unref()

	setTimeout(() => checkAndRunScheduledAutomation().catch(err => pushLog('error', err.message)), 2000).unref()
	setTimeout(() => refreshAllProfiles('pinterest').catch(() => {}), 1500).unref()
	setTimeout(async () => {
		const staleThresholdMs = 12 * 60 * 60 * 1000
		for (const slot of activeSlotsFor('pinterest')) {
			if (currentOp || stopRequested) break
			const lastSyncedIso = automationSettings.boardsSyncedAt?.[`pinterest-${slot}`]
			const lastSyncedMs = lastSyncedIso ? Date.parse(lastSyncedIso) : 0
			const hasCachedBoards = boardNamesForSlot(slot).length > 0
			if (hasCachedBoards && lastSyncedMs && (Date.now() - lastSyncedMs) < staleThresholdMs) {
				continue
			}
			await syncAccountBoardsSafe({
				slot,
				headless: true,
				logger: { info: m => pushLog('info', m), warn: m => pushLog('warn', m), error: m => pushLog('error', m) },
			}).catch(err => pushLog('warn', `Startup board sync warning for #${slot}: ${err.message}`))
			automationSettings = loadAutomationSettings()
		}
	}, 4000).unref()

	// Quiet background update check 8s after boot when a GitHub updateRepo is configured
	setTimeout(async () => {
		try {
			const v = getLocalVersionInfo()
			if (v.updateRepo) {
				const info = await checkForAppUpdate()
				cachedUpdateInfo = info
				if (info.updateAvailable) {
					pushLog('info', `🆕 New update available: v${info.latestVersion} (current v${info.currentVersion}). Click "Update Now" in the top bar or Settings tab to install!`)
				}
				pushState()
			}
		} catch {}
	}, 8000).unref()
})
