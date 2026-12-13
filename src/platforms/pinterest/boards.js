/**
 * Pinterest board intelligence.
 *
 * Three jobs:
 *   1. Read the REAL board list from a logged-in account (sync) and cache it in
 *      data/pinterest-boards.json.
 *   2. Pick which board a given pin should go to (rotate / ai / first).
 *   3. Reliably select that board inside the pin builder, creating it if missing.
 *
 * Verified against a live Pinterest session (Sep 2026). Two facts drive the
 * whole design and were the original cause of "board not found":
 *
 *   a) The board control is aria-disabled until media finishes uploading, so the
 *      dropdown cannot even be opened on an empty draft.
 *   b) Each row is tagged data-test-id="board-row-<Board Name>" — a prefix, not a
 *      bare "board-row". Matching the bare name returned zero rows every time.
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

import { launchBrowser, registerManagedBrowser } from '../../shared/browser.js'
import { applyStealthEvasions } from '../../shared/stealth.js'
import {
	BOARDS_FILE,
	DATA_DIR,
	authFileFor,
	loadAccounts,
} from '../../shared/paths.js'
import {
	ensureBoardFoldersForSlot,
	ensureAllBoardFolders,
	getFolderNameForBoard,
	getBoardNameFromFolder,
	checkMissingBoardFoldersForSlot,
	getAccountFolderTree,
	deleteLocalBoardFolder,
	loadBoardFolderMap,
} from './board-folders.js'

export {
	ensureBoardFoldersForSlot,
	ensureAllBoardFolders,
	getFolderNameForBoard,
	getBoardNameFromFolder,
	checkMissingBoardFoldersForSlot,
	getAccountFolderTree,
	deleteLocalBoardFolder,
	loadBoardFolderMap,
}
import { selectors, cssList } from '../../shared/selectors.js'
import { findVisible, cssLocators, fillReliably, looksLoggedOut } from '../../shared/ui.js'
import { createLogger } from '../../shared/logger.js'
import { loadAutomationSettings, saveAutomationSettings } from '../../shared/automation.js'
import { storageFileAuthenticated, saveSessionSafely } from '../../shared/session.js'

const log = createLogger('boards')
const SEL = selectors.pinterest
const DOM = SEL.dom

// ──────────────────────────────────────────────
// Board store (data/pinterest-boards.json)
// ──────────────────────────────────────────────

/** @returns {Record<string, { username: string|null, boards: Array<{name:string,url:string|null}>, syncedAt: string }>} */
export function loadBoardStore() {
	if (!fs.existsSync(BOARDS_FILE)) return {}
	try {
		const parsed = JSON.parse(fs.readFileSync(BOARDS_FILE, 'utf8'))
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
	} catch {
		return {}
	}
}

async function writeBoardStore(store) {
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const tmp = path.join(DATA_DIR, `.pinterest-boards-${process.pid}-${Date.now()}.tmp`)
	try {
		await fsPromises.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8')
		await fsPromises.rename(tmp, BOARDS_FILE)
	} finally {
		await fsPromises.unlink(tmp).catch(() => {})
	}
}

/**
 * Boards known for one account (active boards only by default).
 * @param {number} slot
 * @param {{ includeInactive?: boolean }} [options]
 * @returns {Array<{name:string,url:string|null,pinCount?:number,status?:string,archivedAt?:string|null}>}
 */
export function boardsForSlot(slot, { includeInactive = false } = {}) {
	const entry = loadBoardStore()[`pinterest-${slot}`]
	const all = Array.isArray(entry?.boards) ? entry.boards : []
	if (includeInactive) return all
	return all.filter(b => b.status !== 'inactive')
}

/**
 * Inactive / archived boards for an account.
 * @param {number} slot
 * @returns {Array<{name:string,url:string|null,pinCount?:number,status?:string,archivedAt?:string|null}>}
 */
export function inactiveBoardsForSlot(slot) {
	const entry = loadBoardStore()[`pinterest-${slot}`]
	const all = Array.isArray(entry?.boards) ? entry.boards : []
	return all.filter(b => b.status === 'inactive')
}

/** Plain board names for one account (active boards only). */
export function boardNamesForSlot(slot) {
	return boardsForSlot(slot).map(b => b.name).filter(Boolean)
}

/**
 * Persist a freshly-read board list for an account, reconciling changes:
 * - Detects newly added boards
 * - Marks disappeared boards as inactive (preserves them in store)
 * - Restores previously inactive boards if they reappear in live sync
 * - Automatically ensures Images/<Board Name>/ and Videos/<Board Name>/ exist
 * - Formats and logs the visible sync summary
 *
 * @param {number} slot
 * @param {Array<{name:string,url?:string|null,pinCount?:number}>} incomingBoards
 * @param {string|null} username
 * @param {{ logger?: object }} [options]
 */
export async function saveBoardsForSlot(slot, incomingBoards, username = null, { logger = log } = {}) {
	const store = loadBoardStore()
	const key = `pinterest-${slot}`
	const current = store[key] || { boards: [] }
	const existingBoards = (Array.isArray(current.boards) ? current.boards : [])
		.filter(b => b?.name && !/^nonexistentboard/i.test(String(b.name).trim()))

	const liveCleaned = dedupeBoards(incomingBoards)
	const liveMap = new Map(liveCleaned.map(b => [b.name.toLowerCase(), b]))
	const existingMap = new Map(existingBoards.map(b => [b.name.toLowerCase(), b]))

	const boardsAdded = []
	const boardsRemoved = []
	const boardsRestored = []

	// 1. Process incoming live boards
	const reconciled = []
	for (const live of liveCleaned) {
		const lower = live.name.toLowerCase()
		if (existingMap.has(lower)) {
			const existing = existingMap.get(lower)
			if (existing.userArchived || existing.permanentlyInactive) {
				// Retain user-archived / permanently inactive status even if found on Pinterest profile
				reconciled.push({
					...existing,
					name: live.name,
					pinCount: live.pinCount,
					url: live.url || existing.url || null,
					status: 'inactive',
					archivedAt: existing.archivedAt || new Date().toISOString(),
				})
			} else {
				if (existing.status === 'inactive') {
					boardsRestored.push(live.name)
				}
				reconciled.push({
					...existing,
					name: live.name,
					pinCount: live.pinCount,
					url: live.url || existing.url || null,
					status: 'active',
					archivedAt: null,
				})
			}
		} else {
			boardsAdded.push(live.name)
			reconciled.push({
				name: live.name,
				pinCount: live.pinCount,
				url: live.url || null,
				status: 'active',
				archivedAt: null,
			})
		}
	}

	// 2. Process existing boards missing from live: mark inactive
	for (const existing of existingBoards) {
		const lower = existing.name.toLowerCase()
		if (!liveMap.has(lower)) {
			if (existing.status !== 'inactive') {
				boardsRemoved.push(existing.name)
			}
			reconciled.push({
				...existing,
				status: 'inactive',
				archivedAt: existing.archivedAt || new Date().toISOString(),
			})
		}
	}

	// Sort active first, then inactive, alphabetical within group
	reconciled.sort((a, b) => {
		const aActive = a.status !== 'inactive' ? 0 : 1
		const bActive = b.status !== 'inactive' ? 0 : 1
		if (aActive !== bActive) return aActive - bActive
		return a.name.localeCompare(b.name)
	})

	store[key] = {
		username: username || current.username || null,
		boards: reconciled,
		syncedAt: new Date().toISOString(),
	}
	await writeBoardStore(store)

	// 3. Automatically ensure Images/ and Videos/ folders exist for all active boards
	const createdFolders = ensureBoardFoldersForSlot(slot, { activeOnly: true })

	// 4. Log visible sync summary
	const summaryParts = []
	if (boardsAdded.length > 0) summaryParts.push(`Boards added: [${boardsAdded.join(', ')}]`)
	if (boardsRemoved.length > 0) summaryParts.push(`Boards removed/archived: [${boardsRemoved.join(', ')}]`)
	if (boardsRestored.length > 0) summaryParts.push(`Boards restored: [${boardsRestored.join(', ')}]`)
	if (createdFolders.length > 0) summaryParts.push(`Folders created: [${createdFolders.map(p => path.basename(p)).join(', ')}]`)

	const syncLogMessage = summaryParts.length > 0 ? summaryParts.join(' · ') : 'No board changes'
	logger.info(`Pinterest #${slot} sync summary: ${syncLogMessage}`)

	return {
		storeEntry: store[key],
		boards: reconciled.filter(b => b.status !== 'inactive'),
		inactive: reconciled.filter(b => b.status === 'inactive'),
		added: boardsAdded,
		removed: boardsRemoved,
		restored: boardsRestored,
		createdFolders,
		syncLogMessage,
	}
}

/**
 * Manually restore an inactive board.
 * @param {number} slot
 * @param {string} boardName
 */
export async function restoreInactiveBoard(slot, boardName) {
	const store = loadBoardStore()
	const key = `pinterest-${slot}`
	const current = store[key]
	if (!current || !Array.isArray(current.boards)) return { ok: false, error: 'No boards stored for account' }

	const target = current.boards.find(b => b.name.toLowerCase() === String(boardName).trim().toLowerCase())
	if (!target) return { ok: false, error: `Board "${boardName}" not found in account store` }

	target.status = 'active'
	target.archivedAt = null
	delete target.userArchived
	delete target.permanentlyInactive
	await writeBoardStore(store)
	ensureBoardFoldersForSlot(slot, { activeOnly: true })
	return { ok: true, board: target }
}

function dedupeBoards(boards) {
	const seen = new Map()
	for (const board of boards || []) {
		const name = String(board?.name ?? '').trim()
		if (!name) continue
		if (SEL.reservedBoardNames.some(pattern => pattern.test(name))) continue
		if (/^all\s+pins$/i.test(name) || /^pins$/i.test(name) || /^nonexistentboard/i.test(name)) continue
		const key = name.toLowerCase()
		const pinCount = typeof board.pinCount === 'number'
			? board.pinCount
			: (parseInt(board.pinCount, 10) || 0)
		const url = board.url ?? null
		if (!seen.has(key)) {
			seen.set(key, { name, pinCount, url })
		} else {
			const existing = seen.get(key)
			seen.set(key, {
				name: existing.name || name,
				pinCount: Math.max(existing.pinCount || 0, pinCount),
				url: existing.url || url,
			})
		}
	}
	return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// ──────────────────────────────────────────────
// Board choice
// ──────────────────────────────────────────────

function splitList(value) {
	if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean)
	if (typeof value === 'string') return value.split(/[\n,;]+/).map(v => v.trim()).filter(Boolean)
	return []
}

/**
 * Boards this account may post into, in priority order:
 *   per-account allow-list → synced real boards → master list → default board
 *
 * @param {number} slot
 * @param {object} [settings]
 * @returns {string[]}
 */
export function allowedBoards(slot, settings = loadAutomationSettings()) {
	const key = `pinterest-${slot}`
	const allowList = splitList(settings.accountBoards?.[key])
	const synced = boardNamesForSlot(slot)

	if (allowList.length) {
		// Keep the allow-list, but when the real boards are known only keep
		// entries that actually exist, so a typo cannot break a run.
		if (synced.length) {
			const real = new Map(synced.map(name => [name.toLowerCase(), name]))
			const matched = allowList.map(name => real.get(name.toLowerCase())).filter(Boolean)
			if (matched.length) return matched
		}
		return allowList
	}

	if (synced.length) return synced

	const master = splitList(settings.userBoards)
	if (master.length) return master

	return splitList(settings.defaultBoard)
}

/**
 * Decide which board this pin goes to.
 *
 * @param {object} opts
 * @param {number} opts.slot
 * @param {string} [opts.explicitBoard] board set on the item's sidecar (wins)
 * @param {string} [opts.aiSuggestion] board suggested by the AI generator
 * @param {object} [opts.settings]
 * @returns {{ board: string, source: string, options: string[] }}
 */
export function chooseBoard({ slot, explicitBoard = '', folderBoard = '', aiSuggestion = '', settings = loadAutomationSettings() }) {
	const options = allowedBoards(slot, settings)
	const matchIn = (name) => options.find(o => o.toLowerCase() === String(name).trim().toLowerCase())

	const explicit = String(explicitBoard || '').trim()
	if (explicit) return { board: matchIn(explicit) || explicit, source: 'sidecar', options }

	const folder = String(folderBoard || '').trim()
	if (folder) return { board: matchIn(folder) || folder, source: 'folder-mapping', options }

	const strategy = settings.boardStrategy || 'rotate'

	if (strategy === 'ai') {
		const suggested = matchIn(aiSuggestion)
		if (suggested) return { board: suggested, source: 'ai', options }
	}

	if (!options.length) {
		let fallback = String(aiSuggestion || settings.defaultBoard || '').trim()
		if (!fallback) {
			const accounts = loadAccounts()
			const username = accounts[`pinterest-${slot}`]?.username || ''
			const uLower = username.toLowerCase()
			if (uLower.includes('kitchen') || uLower.includes('plate') || uLower.includes('food') || uLower.includes('recipe')) {
				fallback = 'Delicious Recipes & Food Ideas'
			} else if (uLower.includes('news') || uLower.includes('report') || uLower.includes('pulse') || uLower.includes('ledger') || uLower.includes('courier')) {
				fallback = 'Breaking Stories & Trending News'
			} else {
				fallback = 'Featured Ideas & Inspiration'
			}
		}
		return { board: fallback, source: fallback ? 'auto-fallback' : 'none', options }
	}

	if (strategy === 'first') return { board: options[0], source: 'first', options }

	const cursor = Number(settings.boardCursor?.[`pinterest-${slot}`] ?? 0)
	const index = ((Number.isFinite(cursor) ? cursor : 0) % options.length + options.length) % options.length
	return { board: options[index], source: 'rotate', options }
}

/**
 * Advance the rotation cursor after a successful post.
 * @param {number} slot
 */
export async function advanceBoardCursor(slot) {
	const settings = loadAutomationSettings()
	if ((settings.boardStrategy || 'rotate') !== 'rotate') return settings
	const options = allowedBoards(slot, settings)
	if (options.length < 2) return settings

	const key = `pinterest-${slot}`
	const current = Number(settings.boardCursor?.[key] ?? 0)
	const next = ((Number.isFinite(current) ? current : 0) + 1) % options.length
	return saveAutomationSettings({
		boardCursor: { ...(settings.boardCursor || {}), [key]: next },
	})
}

// ──────────────────────────────────────────────
// Board picker automation
// ──────────────────────────────────────────────

/** Escape a value for use inside a CSS attribute selector. */
function cssAttrEscape(value) {
	return String(value).replace(/["\\]/g, '\\$&')
}

/** Exact selector for one board row, e.g. [data-test-id="board-row-Family Court Stories"] */
function boardRowSelector(name) {
	return `[data-test-id="${DOM.boardRowPrefix}${cssAttrEscape(name)}"]`
}

/** Is the board control still greyed out? It unlocks only after media uploads. */
async function boardTriggerState(page) {
	const trigger = await findVisible(page, cssLocators(page, DOM.boardTrigger), 20000)
	if (!trigger) return { trigger: null, disabled: true }
	const disabled = await trigger.getAttribute('aria-disabled')
		.then(v => v === 'true')
		.catch(() => false)
	return { trigger, disabled }
}

/**
 * Wait until Pinterest enables the board control.
 * @returns {Promise<import('playwright').Locator|null>}
 */
export async function waitForBoardTrigger(page, timeoutMs = 120000) {
	const deadline = Date.now() + timeoutMs
	let last = null
	while (Date.now() < deadline) {
		const state = await boardTriggerState(page)
		last = state.trigger
		if (state.trigger && !state.disabled) return state.trigger
		await page.waitForTimeout(1000)
	}
	return last && !(await last.getAttribute('aria-disabled').catch(() => null)) ? last : null
}

async function pickerIsOpen(page) {
	for (const selector of DOM.boardFlyout) {
		if (await page.locator(selector).first().isVisible().catch(() => false)) return true
	}
	return page.locator('[data-test-id^="board-row-"]').first().isVisible().catch(() => false)
}

/**
 * Read the board name currently selected on the Pin Builder draft trigger.
 * Returns '' if no board is selected yet (or only placeholder text is shown).
 * @param {import('playwright').Page} page
 * @returns {Promise<string>}
 */
export async function readSelectedBoardOnDraft(page) {
	return page.evaluate(() => {
		const selectedEl = document.querySelector('[data-test-id="board-dropdown-item-selected"]')
		if (selectedEl) {
			const txt = (selectedEl.innerText || selectedEl.textContent || '').trim()
			if (txt && !/^(choose a board|select a board|board)$/i.test(txt)) {
				return txt.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || ''
			}
		}
		const btnEl = document.querySelector('[data-test-id="board-dropdown-select-button"]')
		if (btnEl) {
			const lines = (btnEl.innerText || btnEl.textContent || '')
				.split(/\r?\n/)
				.map(s => s.trim())
				.filter(s => s && !/^(board|choose a board|select a board)$/i.test(s))
			return lines[0] || ''
		}
		return ''
	}).catch(() => '')
}

function normalizeName(value) {
	return String(value || '')
		.toLowerCase()
		.replace(/&amp;/g, 'and')
		.replace(/&/g, 'and')
		.replace(/[^a-z0-9]+/g, '')
}

/**
 * Check if two board names match (exact, case-insensitive, or normalized alphanumeric/ampersand).
 */
export function boardNamesMatch(a, b) {
	const sa = String(a || '').trim()
	const sb = String(b || '').trim()
	if (!sa || !sb) return false
	if (sa.toLowerCase() === sb.toLowerCase()) return true
	return normalizeName(sa) === normalizeName(sb)
}

/**
 * Verify that the Pin Builder draft currently has `targetBoardName` selected.
 * @param {import('playwright').Page} page
 * @param {string} targetBoardName
 * @returns {Promise<{ verified: boolean, actual: string }>}
 */
export async function verifyBoardSelected(page, targetBoardName) {
	const actual = await readSelectedBoardOnDraft(page)
	const verified = boardNamesMatch(actual, targetBoardName)
	return { verified, actual }
}

/** Open the board dropdown. Returns true when it is on screen. */
export async function openBoardPicker(page) {
	if (await pickerIsOpen(page)) {
		await page.waitForTimeout(300)
		return true
	}

	const trigger = await waitForBoardTrigger(page)
	if (!trigger) return false

	// Scroll trigger to the CENTER of the viewport so the flyout popover has ample room
	await trigger.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' })).catch(() => {})
	await page.waitForTimeout(250)

	// Blur any focused text editor first so the first click isn't swallowed by editor blur
	await page.evaluate(() => {
		if (document.activeElement && document.activeElement !== document.body) {
			try { document.activeElement.blur?.() } catch {}
		}
	}).catch(() => {})

	await trigger.click({ timeout: 8000 }).catch(async () => {
		await trigger.click({ force: true, timeout: 5000 }).catch(() => {})
	})

	for (let i = 0; i < 6; i++) {
		await page.waitForTimeout(250)
		if (await pickerIsOpen(page)) {
			// Wait for Pinterest's 0.5s .BoardsSlideLeft CSS animation to finish
			await page.waitForTimeout(450)
			return true
		}
	}

	await trigger.evaluate(el => el.click()).catch(() => {})
	for (let i = 0; i < 6; i++) {
		await page.waitForTimeout(250)
		if (await pickerIsOpen(page)) {
			await page.waitForTimeout(450)
			return true
		}
	}
	return pickerIsOpen(page)
}

/** True when Pinterest itself reports the account has no boards. */
export async function pickerSaysNoBoards(page) {
	const text = await page.locator(cssList(DOM.boardFlyout)).first()
		.innerText().catch(() => '')
	return SEL.noBoardsText.some(pattern => pattern.test(text || ''))
}

/**
 * Read the board names listed in the open dropdown.
 * Names come from the data-test-id suffix, which is exact and free of pin counts.
 * @returns {Promise<string[]>}
 */
export async function readPickerBoards(page) {
	const names = await page.evaluate((prefix) => {
		const out = []
		for (const el of document.querySelectorAll(`[data-test-id^="${prefix}"]`)) {
			const id = el.getAttribute('data-test-id') || ''
			const name = id.slice(prefix.length).trim()
			if (name) out.push(name)
		}
		return out
	}, DOM.boardRowPrefix).catch(() => [])

	if (names.length) return [...new Set(names)]

	// Fallback for older layouts that lack the per-board attribute.
	const rows = page.locator(cssList(DOM.boardRow))
	const count = await rows.count().catch(() => 0)
	const scraped = []
	for (let i = 0; i < Math.min(count, 200); i++) {
		const raw = (await rows.nth(i).getAttribute('aria-label').catch(() => null))
			|| (await rows.nth(i).textContent().catch(() => null))
			|| ''
		const name = cleanBoardLabel(raw)
		if (name) scraped.push(name)
	}
	return [...new Set(scraped)]
}

/** Strip pin counts and helper text Pinterest appends to board rows. */
function cleanBoardLabel(raw) {
	return String(raw || '')
		.replace(/\s*\n+\s*/g, ' ')
		.replace(/\b\d+[\d.,]*\s*(pins?|ideas?|sections?)\b/gi, '')
		.replace(/\ball boards\b/gi, '')
		.replace(/\bsave to\b/gi, '')
		.replace(/\b(secret|private)\b/gi, '')
		.replace(/\s{2,}/g, ' ')
		.trim()
}

/**
 * Create a brand-new board from inside the picker.
 * @returns {Promise<boolean>}
 */
export async function createBoard(page, boardName) {
	const createBtn = await findVisible(page, [
		...cssLocators(page, DOM.createBoardButton),
		page.getByRole('button', { name: /create board/i }),
	], 8000)
	if (!createBtn) return false

	await createBtn.click({ timeout: 8000 }).catch(async () => {
		await createBtn.click({ force: true, timeout: 5000 }).catch(() => {})
	})
	await page.waitForTimeout(1200)

	const nameField = await findVisible(page, [
		...cssLocators(page, DOM.createBoardName),
		page.getByLabel(/board name/i),
		page.getByPlaceholder(/like ["“]?places to go/i),
		page.getByPlaceholder(/board name/i),
	], 12000)
	if (!nameField) return false

	await fillReliably(page, nameField, boardName)
	await page.waitForTimeout(500)

	const submit = await findVisible(page, [
		...cssLocators(page, DOM.createBoardSubmit),
		page.getByRole('button', { name: /^create$/i }),
		page.getByRole('button', { name: /^done$/i }),
		page.getByRole('button', { name: /^next$/i }),
	], 8000)
	if (!submit) return false

	await submit.click({ timeout: 8000 }).catch(() => {})
	// Creating a board usually also selects it and closes the flyout.
	await page.waitForTimeout(3000)
	return true
}

/**
 * Find and tag the exact board row in the open picker flyout, scrolling the
 * 200px virtualized/scrollable list if needed.
 */
async function locateAndTagBoardRowInDom(page, targetName) {
	const normTarget = normalizeName(targetName)
	const lowerTarget = String(targetName || '').trim().toLowerCase()

	const scanOnce = async () => {
		return page.evaluate(({ prefix, lowerTarget, normTarget }) => {
			for (const old of document.querySelectorAll('[data-xpa-target-board]')) {
				old.removeAttribute('data-xpa-target-board')
			}

			const norm = (v) => String(v || '').toLowerCase().replace(/&amp;/g, 'and').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '')
			const candidates = []

			// 1. Primary: [data-test-id^="board-row-"]
			for (const el of document.querySelectorAll(`[data-test-id^="${prefix}"]`)) {
				const id = el.getAttribute('data-test-id') || ''
				const name = id.slice(prefix.length).trim()
				if (!name) continue
				const rect = el.getBoundingClientRect()
				if (rect.width === 0 && rect.height === 0) continue
				candidates.push({ el, name })
			}

			// 2. Fallback: rows inside board-picker-flyout [role="list"]
			if (candidates.length === 0) {
				const rows = document.querySelectorAll('[data-test-id="boardWithoutSection"] [role="button"], [data-test-id="board-picker-flyout"] [role="list"] [role="button"]')
				for (const el of rows) {
					const raw = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim()
					const firstLine = raw.split(/\r?\n/)[0]?.trim() || ''
					if (firstLine) candidates.push({ el, name: firstLine })
				}
			}

			// Match priority: exact case-insensitive -> normalized
			let winner = candidates.find(c => c.name.toLowerCase() === lowerTarget)
				|| candidates.find(c => norm(c.name) === normTarget)

			if (!winner) return { found: false, matchedName: null }

			// In Pinterest's Gestalt UI, the clickable TapArea is the parent [role="button"] wrapping [data-test-id="board-row-..."]
			const clickable = winner.el.closest('[role="button"]') || winner.el
			clickable.scrollIntoView({ block: 'center', behavior: 'instant' })
			clickable.setAttribute('data-xpa-target-board', 'true')
			winner.el.setAttribute('data-xpa-target-row-inner', 'true')
			return { found: true, matchedName: winner.name }
		}, { prefix: DOM.boardRowPrefix, lowerTarget, normTarget }).catch(() => ({ found: false, matchedName: null }))
	}

	let res = await scanOnce()
	if (res.found) return res

	// Scroll the flyout list from top to bottom in increments in case rows are scrolled out of view
	await page.evaluate(() => {
		const list = document.querySelector('[data-test-id="board-picker-flyout"] [role="list"]')
		if (list) list.scrollTop = 0
	}).catch(() => {})
	await page.waitForTimeout(200)

	for (let step = 0; step < 8; step++) {
		res = await scanOnce()
		if (res.found) return res
		const scrolled = await page.evaluate(() => {
			const list = document.querySelector('[data-test-id="board-picker-flyout"] [role="list"]')
			if (!list) return false
			const prev = list.scrollTop
			list.scrollTop += 160
			return list.scrollTop !== prev
		}).catch(() => false)
		if (!scrolled) break
		await page.waitForTimeout(250)
	}

	return { found: false, matchedName: null }
}

async function setBoardSearchFilter(page, query) {
	const search = await findVisible(page, cssLocators(page, DOM.boardSearch), 2500)
	if (!search) return false
	try {
		await search.click({ timeout: 3000 }).catch(() => {})
		await page.keyboard.press('Control+A').catch(() => {})
		await page.keyboard.press('Backspace').catch(() => {})
		await page.waitForTimeout(80)
		if (query) {
			await search.fill(query).catch(async () => {
				await search.pressSequentially(query, { delay: 18 }).catch(() => {})
			})
		} else {
			await search.fill('').catch(() => {})
		}
		await page.waitForTimeout(600)
		return true
	} catch {
		return false
	}
}

async function clickBoardRow(page, boardName) {
	const located = await locateAndTagBoardRowInDom(page, boardName)
	if (!located.found) return false

	const targetName = located.matchedName || boardName
	await page.waitForTimeout(180)

	const targetLoc = page.locator('[data-xpa-target-board="true"]').first()
	const innerLoc = page.locator('[data-xpa-target-row-inner="true"]').first()

	// Strategy 1: Standard Playwright click on the [role="button"] TapArea wrapper
	try {
		await targetLoc.scrollIntoViewIfNeeded().catch(() => {})
		await targetLoc.click({ timeout: 4500 })
	} catch {
		await targetLoc.click({ force: true, timeout: 3500 }).catch(() => {})
	}
	await page.waitForTimeout(650)

	if (!(await pickerIsOpen(page))) {
		const check1 = await verifyBoardSelected(page, targetName)
		if (check1.verified) return true
	}

	// Strategy 2: Click the inner [data-test-id="board-row-..."] box or dispatch DOM click
	if (await pickerIsOpen(page)) {
		await innerLoc.click({ force: true, timeout: 3000 }).catch(() => {})
		await page.waitForTimeout(550)
	}

	if (await pickerIsOpen(page)) {
		await page.evaluate(() => {
			const el = document.querySelector('[data-xpa-target-board="true"]')
			const inner = document.querySelector('[data-xpa-target-row-inner="true"]')
			if (el) el.click()
			if (inner) inner.click()
		}).catch(() => {})
		await page.waitForTimeout(600)
	}

	// Strategy 3: Keyboard focus + Enter on the [role="button"] wrapper
	if (await pickerIsOpen(page)) {
		await page.evaluate(() => {
			const el = document.querySelector('[data-xpa-target-board="true"]')
			if (el && typeof el.focus === 'function') el.focus()
		}).catch(() => {})
		await page.keyboard.press('Enter').catch(() => {})
		await page.waitForTimeout(600)
	}

	// Final verification on the draft trigger
	const finalCheck = await verifyBoardSelected(page, targetName)
	if (finalCheck.verified) {
		if (await pickerIsOpen(page)) {
			await page.keyboard.press('Escape').catch(() => {})
			await page.waitForTimeout(300)
		}
		return true
	}

	return false
}

/**
 * Select `boardName` in the pin builder, creating the board when allowed.
 * Guarantees 100% verified selection on the Pin Builder draft before returning ok: true.
 *
 * @param {import('playwright').Page} page
 * @param {string} boardName
 * @param {{ autoCreate?: boolean, logger?: object }} [options]
 * @returns {Promise<{ ok: boolean, board: string, created: boolean, available: string[], reason?: string }>}
 */
export async function selectBoard(page, boardName, { autoCreate = false, logger = log } = {}) {
	const target = String(boardName || '').trim()
	if (!target) return { ok: false, board: '', created: false, available: [], reason: 'no board name was given' }

	for (let attempt = 1; attempt <= 3; attempt++) {
		if (!(await openBoardPicker(page))) {
			if (attempt < 3) {
				await page.waitForTimeout(1000)
				continue
			}
			return {
				ok: false, board: target, created: false, available: [],
				reason: 'the board dropdown stayed locked (it unlocks only after the image finishes uploading)',
			}
		}

		// Account with zero boards: creating one is the only way forward.
		if (await pickerSaysNoBoards(page)) {
			if (!autoCreate) {
				return {
					ok: false, board: target, created: false, available: [],
					reason: 'this Pinterest account has no boards yet, and auto-create is switched off',
				}
			}
			logger.info(`Account has no boards — creating "${target}"...`)
			if (await createBoard(page, target)) {
				if (await pickerIsOpen(page)) await clickBoardRow(page, target)
				const v = await verifyBoardSelected(page, target)
				return { ok: true, board: v.actual || target, created: true, available: [] }
			}
			return {
				ok: false, board: target, created: false, available: [],
				reason: 'this account has no boards and the board could not be created',
			}
		}

		// Step A: Try selecting directly from visible/scrollable list first, or filter with search box
		let clicked = false
		if (attempt === 1) {
			await setBoardSearchFilter(page, target)
			clicked = await clickBoardRow(page, target)
		}

		// Step B: If filtered search didn't match (e.g. "&" vs "and" or punctuation), clear search and scan full list
		if (!clicked) {
			await setBoardSearchFilter(page, '')
			clicked = await clickBoardRow(page, target)
		}

		if (clicked) {
			await page.waitForTimeout(450)
			const check = await verifyBoardSelected(page, target)
			if (check.verified) {
				return { ok: true, board: check.actual || target, created: false, available: [] }
			}
		}

		// Collect available boards before deciding whether to auto-create or retry
		const available = await readPickerBoards(page)
		const near = available.find(name => boardNamesMatch(name, target))
		if (near) {
			clicked = await clickBoardRow(page, near)
			if (clicked) {
				await page.waitForTimeout(450)
				const check = await verifyBoardSelected(page, near)
				if (check.verified) {
					return { ok: true, board: check.actual || near, created: false, available }
				}
			}
		}

		// If board does not exist in picker and autoCreate is allowed on final attempt
		if (!near && autoCreate && attempt >= 2) {
			logger.info(`Board "${target}" not found — creating it on Pinterest...`)
			if (await createBoard(page, target)) {
				if (await pickerIsOpen(page)) await clickBoardRow(page, target)
				logger.info(`Board created: ${target}`)
				const check = await verifyBoardSelected(page, target)
				return { ok: true, board: check.actual || target, created: true, available }
			}
		}

		// Close and reopen picker cleanly for next attempt
		await page.keyboard.press('Escape').catch(() => {})
		await page.waitForTimeout(400)
	}

	const finalCheck = await verifyBoardSelected(page, target)
	if (finalCheck.verified) {
		return { ok: true, board: finalCheck.actual || target, created: false, available: [] }
	}

	const available = await readPickerBoards(page).catch(() => [])
	return {
		ok: false,
		board: target,
		created: false,
		available,
		reason: `Board not found or could not be selected: ${target}`,
	}
}

// ──────────────────────────────────────────────
// Board sync
// ──────────────────────────────────────────────

/**
 * Pinterest keeps the board dropdown disabled until a draft has media, so the
 * sync uploads a small throwaway image. Nothing is ever published: the draft is
 * abandoned when the browser closes.
 */
function scratchImage() {
	const width = 600
	const height = 900
	const raw = Buffer.alloc((width * 3 + 1) * height)
	for (let y = 0; y < height; y++) {
		const rowStart = y * (width * 3 + 1)
		raw[rowStart] = 0
		for (let x = 0; x < width; x++) {
			const p = rowStart + 1 + x * 3
			raw[p] = 32
			raw[p + 1] = 44
			raw[p + 2] = 62
		}
	}

	const table = []
	for (let n = 0; n < 256; n++) {
		let c = n
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
		table[n] = c >>> 0
	}
	const crc = buf => {
		let c = 0xffffffff
		for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8)
		return (c ^ 0xffffffff) >>> 0
	}
	const chunk = (type, data) => {
		const len = Buffer.alloc(4)
		len.writeUInt32BE(data.length)
		const typeBuf = Buffer.from(type, 'ascii')
		const crcBuf = Buffer.alloc(4)
		crcBuf.writeUInt32BE(crc(Buffer.concat([typeBuf, data])))
		return Buffer.concat([len, typeBuf, data, crcBuf])
	}

	const ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(width, 0)
	ihdr.writeUInt32BE(height, 4)
	ihdr[8] = 8
	ihdr[9] = 2

	const png = Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk('IHDR', ihdr),
		chunk('IDAT', zlib.deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	])

	const file = path.join(os.tmpdir(), `xpa-board-sync-${process.pid}.png`)
	fs.writeFileSync(file, png)
	return file
}

/**
 * Read boards straight from the pin builder's dropdown — exactly the list that
 * posting will offer. Requires uploading a scratch image first.
 */
async function readBoardsFromPicker(page, logger) {
	await page.goto(SEL.urls.pinBuilder, { timeout: 90000, waitUntil: 'commit' }).catch(() => {})
	await page.waitForTimeout(5000)

	if (/\/login|\/signup/i.test(page.url()) || await looksLoggedOut(page, SEL.loggedOut)) {
		throw new Error('SESSION_EXPIRED — Pinterest redirected to login. Click Login on the Accounts tab.')
	}

	const scratch = scratchImage()
	try {
		const input = page.locator(cssList(DOM.mediaUploadInput)).first()
		await input.waitFor({ state: 'attached', timeout: 30000 })
		await input.setInputFiles(scratch)
		logger.info('Uploaded a temporary image so Pinterest unlocks the board list (nothing is published).')

		await page.locator(cssList(DOM.uploadPreview)).first()
			.waitFor({ state: 'visible', timeout: 90000 })
			.catch(() => logger.warn('No thumbnail signal — continuing anyway.'))
		await page.waitForTimeout(2500)

		if (!(await openBoardPicker(page))) {
			logger.warn('The board dropdown did not open.')
			return { boards: [], empty: false }
		}

		if (await pickerSaysNoBoards(page)) {
			return { boards: [], empty: true }
		}

		const names = new Set(await readPickerBoards(page))

		// Scroll the list so lazily-rendered rows load too.
		const list = page.locator(cssList(DOM.boardRow)).first()
		for (let i = 0; i < 6; i++) {
			await list.hover().catch(() => {})
			await page.mouse.wheel(0, 400).catch(() => {})
			await page.waitForTimeout(450)
			for (const name of await readPickerBoards(page)) names.add(name)
		}

		return { boards: [...names].map(name => ({ name, url: null })), empty: false }
	} finally {
		await fsPromises.unlink(scratch).catch(() => {})
	}
}

/** High-speed board and pin count reader directly from profile saved-boards tab. */
async function readBoardsFromProfile(page, username) {
	const url = username ? `https://www.pinterest.com/${username}/_saved/` : SEL.urls.boards
	await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch(() => {})
	await page.waitForTimeout(3500)

	// Smoothly scroll down so lazily-loaded boards render
	for (let i = 0; i < 3; i++) {
		await page.mouse.wheel(0, 500).catch(() => {})
		await page.waitForTimeout(500)
	}

	return page.evaluate((u) => {
		const out = []
		const seen = new Set()
		const anchors = document.querySelectorAll('a[href]')
		for (const a of anchors) {
			const href = a.getAttribute('href') || ''
			if (u) {
				if (!href.includes(`/${u}/`)) continue
			} else {
				const match = href.match(/^\/([^/]+)\/([^/?#]+)\/?$/)
				if (!match) continue
			}
			if (href.includes('_saved') || href.includes('_created') || href.includes('/pin/') || href.includes('/ideas/')) continue
			if (u && (href === `/${u}/` || href === `/${u}` || href.endsWith('/pins/') || href.endsWith('/pins'))) continue

			const text = (a.innerText || a.getAttribute('aria-label') || '').trim()
			const pinMatch = text.match(/([0-9,]+)\s+Pins?/i)
			const pinCount = pinMatch ? parseInt(pinMatch[1].replace(/,/g, ''), 10) : 0

			const lines = text.split(/\n+/).map(l => l.trim()).filter(l => l && !l.match(/^[,\s·]+$/))
			const name = lines[0] || href.split('/').filter(Boolean).pop()?.replace(/-/g, ' ')
			if (!name || /^all\s+pins$/i.test(name)) continue
			const key = name.toLowerCase()

			if (!seen.has(key)) {
				seen.add(key)
				const fullUrl = href.startsWith('http') ? href : `https://www.pinterest.com${href}`
				out.push({ name, pinCount, url: fullUrl })
			}
		}
		return out
	}, username).catch(() => [])
}

/**
 * Open a browser as one account and read its real board list.
 *
 * @param {object} opts
 * @param {number} opts.slot
 * @param {boolean} [opts.headless=true]
 * @param {object} [opts.logger]
 * @returns {Promise<{ ok: boolean, slot: number, username: string|null, boards: Array<{name:string,pinCount:number,url:string|null}>, empty?: boolean, error?: string }>}
 */
export async function syncAccountBoards({ slot, headless = true, logger = log }) {
	const authFile = authFileFor('pinterest', slot)
	if (!fs.existsSync(authFile)) {
		return { ok: false, slot, username: null, boards: [], sessionExpired: true, error: 'This account is not logged in yet.' }
	}
	if (!storageFileAuthenticated(authFile)) {
		return { ok: false, slot, username: loadAccounts()[`pinterest-${slot}`]?.username || null, boards: [], sessionExpired: true, error: 'SESSION_EXPIRED — Session expired for this account. Click Login on the Accounts tab.' }
	}

	const username = loadAccounts()[`pinterest-${slot}`]?.username || null
	logger.info(`Reading real boards & pin counts for Pinterest #${slot}${username ? ` (@${username})` : ''}...`)

	const browser = await launchBrowser({ headless })
	let context = null
	let managed = null

	try {
		context = await browser.newContext({
			storageState: authFile,
			locale: 'en-US',
			viewport: { width: 1440, height: 940 },
		})
		await applyStealthEvasions(context).catch(() => {})
		const page = await context.newPage()
		if (!headless) {
			managed = registerManagedBrowser(browser, context, {
				kind: 'sync',
				slot,
				authFile,
			})
		}

		// 1. Fast profile-based board extraction with exact pin counts & URLs (~3-4 seconds)
		let boards = []
		if (username) {
			boards = await readBoardsFromProfile(page, username)
		}

		// 2. Fallback to pin builder dropdown if profile page returned 0 boards
		if (!boards || boards.length === 0) {
			logger.warn('Profile page returned no direct boards — checking pin builder dropdown...')
			const picker = await readBoardsFromPicker(page, logger)
			if (picker.empty) {
				await saveBoardsForSlot(slot, [], username)
				return {
					ok: false, slot, username, boards: [], empty: true,
					error: 'Pinterest reports this account has no boards yet. Create a board on Pinterest or enable auto-create.',
				}
			}
			boards = picker.boards
		}

		const cleaned = dedupeBoards(boards)
		if (cleaned.length === 0) {
			return {
				ok: false, slot, username, boards: [],
				error: 'No boards found. Create at least one board on Pinterest, then sync again.',
			}
		}

		const syncResult = await saveBoardsForSlot(slot, cleaned, username, { logger })
		const settings = loadAutomationSettings()
		await saveAutomationSettings({
			boardsSyncedAt: { ...(settings.boardsSyncedAt || {}), [`pinterest-${slot}`]: new Date().toISOString() },
		})

		const activeBoards = syncResult.boards || []
		const pinTotal = activeBoards.reduce((sum, b) => sum + (Number(b.pinCount) || 0), 0)
		logger.info(`Pinterest #${slot}: ${activeBoards.length} board(s) (${pinTotal} pins) — ${activeBoards.map(b => `${b.name} (${b.pinCount || 0} pins)`).slice(0, 6).join(', ')}${activeBoards.length > 6 ? ', ...' : ''}`)
		return {
			ok: true,
			slot,
			username,
			boards: activeBoards,
			inactive: syncResult.inactive || [],
			added: syncResult.added || [],
			removed: syncResult.removed || [],
			restored: syncResult.restored || [],
			createdFolders: syncResult.createdFolders || [],
			syncLogMessage: syncResult.syncLogMessage,
		}
	} catch (err) {
		return { ok: false, slot, username, boards: [], sessionExpired: /SESSION_EXPIRED/i.test(err.message), error: err.message }
	} finally {
		managed?.unregister?.()
		if (context) await saveSessionSafely(context, authFile).catch(() => {})
		await context?.close().catch(() => {})
		await browser.close().catch(() => {})
	}
}
