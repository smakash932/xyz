/**
 * All filesystem paths in one place.
 *
 * The *content root* (where your upload queues live) is user-configurable:
 *   1. env SOCIAL_AUTOMATION_CONTENT_ROOT (or legacy SOCIAL_AUTOMATION_VIDEOS_ROOT)
 *   2. "contentRoot" inside data/automation-settings.json  ← set from the dashboard
 *   3. default: <home>/Videos/X Pin Automation
 *
 * FOLDER.* uses getters, so changing the root at runtime is picked up everywhere
 * without restarting the tool.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Project root */
export const ROOT = path.resolve(HERE, '..', '..')

// ── Private (session files) ───────────────────
export const PRIVATE_DIR   = path.join(ROOT, 'private')
export const AUTH_DIR      = path.join(PRIVATE_DIR, 'auth')
export const PROFILES_DIR  = path.join(PRIVATE_DIR, 'browser-profiles')
export const ACCOUNTS_FILE = path.join(PRIVATE_DIR, 'accounts.json')

// ── Data ──────────────────────────────────────
export const DATA_DIR      = path.join(ROOT, 'data')
export const QUEUE_FILE    = path.join(DATA_DIR, 'content-queue.json')
export const PUBLISHED_FILE = path.join(DATA_DIR, 'published.json')
export const METRICS_FILE  = path.join(DATA_DIR, 'metrics.csv')
export const KEYWORDS_FILE = path.join(DATA_DIR, 'keywords.json')
export const AUTOMATION_SETTINGS_FILE = path.join(DATA_DIR, 'automation-settings.json')
export const HISTORY_FILE   = path.join(DATA_DIR, 'post-history.csv')
export const BOARDS_FILE    = path.join(DATA_DIR, 'pinterest-boards.json')
export const BOARD_FOLDER_MAP_FILE = path.join(DATA_DIR, 'board-folder-map.json')
export const TAG_TOPICS_ALLOWED_FILE = path.join(DATA_DIR, 'tag-topics-allowed.json')
export const WARMUP_FILE    = path.join(DATA_DIR, 'warmup-status.json')

// ── Logs ──────────────────────────────────────
export const LOGS_DIR  = path.join(ROOT, 'logs')
export const ERROR_DIR = path.join(LOGS_DIR, 'errors')
export const RUNS_DIR  = path.join(LOGS_DIR, 'runs')

export const PLATFORMS = /** @type {const} */ (['pinterest'])

// ── Content root (configurable) ───────────────

export const VIDEOS_BASE = path.join(os.homedir(), 'Videos')

/** Folder name used by default. Kept ASCII: emoji folder names break some tools. */
export const DEFAULT_ROOT_NAME = 'Pinterest Automation Pro'
export const DEFAULT_CONTENT_ROOT = path.join(VIDEOS_BASE, DEFAULT_ROOT_NAME)

function driveExistsForPath(candidatePath) {
	if (!candidatePath) return false
	try {
		const root = path.parse(path.resolve(candidatePath)).root
		return !root || fs.existsSync(root)
	} catch {
		return false
	}
}

/** Older releases used X Pin Automation or emoji-prefixed folder. We migrate out of these. */
const LEGACY_ROOTS = [
	path.join(VIDEOS_BASE, 'X Pin Automation'),
	path.join(VIDEOS_BASE, '\u26a1 X Pin Automation'),
	path.join(VIDEOS_BASE, '⚡ X Pin Automation'),
]

function envContentRoot() {
	const raw = process.env.SOCIAL_AUTOMATION_CONTENT_ROOT || process.env.SOCIAL_AUTOMATION_VIDEOS_ROOT
	return raw && raw.trim() ? path.resolve(raw.trim()) : null
}

/**
 * Read only the contentRoot key straight from the settings file.
 * Deliberately not importing automation.js — that module imports this one.
 */
function settingsContentRoot() {
	try {
		const parsed = JSON.parse(fs.readFileSync(AUTOMATION_SETTINGS_FILE, 'utf8'))
		const value = typeof parsed?.contentRoot === 'string' ? parsed.contentRoot.trim() : ''
		if (!value) return null
		const resolved = path.resolve(value)
		// If a student receives a settings file pointing to a drive (e.g. E:\) that doesn't exist on their PC, fall back cleanly!
		return driveExistsForPath(resolved) ? resolved : null
	} catch {
		return null
	}
}

let cachedRoot = null

/** Current content root. Recomputed after setContentRoot() or a settings edit. */
export function contentRoot() {
	if (cachedRoot) return cachedRoot
	cachedRoot = envContentRoot() || settingsContentRoot() || DEFAULT_CONTENT_ROOT
	return cachedRoot
}

/** Drop the cached value so the next call re-reads settings from disk. */
export function refreshContentRoot() {
	cachedRoot = null
	return contentRoot()
}

/**
 * Validate a candidate content root without touching disk.
 * @param {string} candidate
 * @returns {{ ok: boolean, resolved?: string, error?: string }}
 */
export function validateContentRoot(candidate) {
	const raw = typeof candidate === 'string' ? candidate.trim() : ''
	if (!raw) return { ok: false, error: 'Folder path cannot be empty.' }
	if (!path.isAbsolute(raw)) return { ok: false, error: 'Use a full path, for example D:\\Social Content.' }

	const resolved = path.resolve(raw)
	const parsed = path.parse(resolved)
	if (resolved === parsed.root) return { ok: false, error: 'Pick a folder inside the drive, not the drive root itself.' }
	if (resolved.toLowerCase() === ROOT.toLowerCase()) return { ok: false, error: 'Pick a folder outside the tool folder.' }
	if (resolved.toLowerCase() === os.homedir().toLowerCase()) return { ok: false, error: 'Pick a dedicated subfolder, not your whole user folder.' }

	return { ok: true, resolved }
}

export const FOLDER = {
	get root() { return contentRoot() },
	pinterest: {
		get queue()  { return path.join(contentRoot(), 'Pinterest Upload Queue') },
		get posted() { return path.join(contentRoot(), 'Pinterest Posted') },
	},
	get skipped() { return path.join(contentRoot(), 'Skipped') },
}

// ── Auth helpers ──────────────────────────────

/**
 * @param {'pinterest'} platform
 * @param {number} [slot=1]
 */
export function authFileFor(platform = 'pinterest', slot = 1) {
	return path.join(AUTH_DIR, `${platform}-${slot}.storage-state.json`)
}

/** Resolve a user-supplied path relative to the project root, not process.cwd(). */
export function resolveProjectPath(filePath) {
	return path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(ROOT, filePath)
}

/**
 * @param {'pinterest'} platform
 * @param {number} [slot=1]
 */
export function profileDirFor(platform = 'pinterest', slot = 1) {
	return path.join(PROFILES_DIR, `${platform}-${slot}`)
}

/**
 * Slot numbers that actually have a saved session file, read with one directory
 * listing instead of 50 existsSync() calls per platform.
 * @param {'pinterest'} platform
 * @returns {number[]}
 */
export function savedSessionSlots(platform = 'pinterest') {
	try {
		return fs.readdirSync(AUTH_DIR)
			.map(name => name.match(new RegExp(`^${platform}-(\\d+)\\.storage-state\\.json$`, 'i')))
			.filter(Boolean)
			.map(match => Number(match[1]))
			.filter(slot => Number.isInteger(slot) && slot > 0)
			.sort((a, b) => a - b)
	} catch {
		return []
	}
}

// ── Accounts ─────────────────────────────────

/**
 * Load saved accounts metadata (username, profile link, etc.)
 * @returns {object}
 */
export function loadAccounts() {
	if (!fs.existsSync(ACCOUNTS_FILE)) return {}
	try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')) } catch { return {} }
}

/**
 * Save accounts metadata
 * @param {object} data
 */
export function saveAccounts(data) {
	fs.mkdirSync(PRIVATE_DIR, { recursive: true })
	fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(data, null, 2), 'utf8')
}

// ── Tag Topics Allowed-List ───────────────────

/**
 * Load allowed Tag Topics map { [slot: string]: { [boardName: string]: string[] } }
 * @returns {Record<string, Record<string, string[]>>}
 */
export function loadAllowedTagTopics() {
	if (!fs.existsSync(TAG_TOPICS_ALLOWED_FILE)) return {}
	try {
		return JSON.parse(fs.readFileSync(TAG_TOPICS_ALLOWED_FILE, 'utf8'))
	} catch {
		return {}
	}
}

/**
 * Save allowed Tag Topics map
 * @param {Record<string, Record<string, string[]>>} data
 */
export function saveAllowedTagTopics(data) {
	fs.mkdirSync(DATA_DIR, { recursive: true })
	fs.writeFileSync(TAG_TOPICS_ALLOWED_FILE, JSON.stringify(data, null, 2), 'utf8')
}

/**
 * Get allowed Tag Topics for a specific slot and board name.
 * Normalizes slot ('1', 1, 'pinterest-1') and board name (case-insensitive).
 * Returns string[] (empty array if not configured).
 * @param {string|number} slot
 * @param {string} boardName
 * @returns {string[]}
 */
export function getAllowedTagTopicsForBoard(slot, boardName) {
	if (!slot || !boardName) return []
	const allowedMap = loadAllowedTagTopics()
	const cleanSlot = String(slot).replace(/^pinterest-/, '').trim()
	let slotData = allowedMap[cleanSlot] || allowedMap[`pinterest-${cleanSlot}`]
	if (!slotData) {
		for (const [k, v] of Object.entries(allowedMap)) {
			if (k === cleanSlot || k.startsWith(`${cleanSlot}_`) || k.startsWith(`pinterest-${cleanSlot}_`)) {
				slotData = v
				break
			}
		}
	}
	slotData = slotData || {}

	const targetLower = String(boardName).trim().toLowerCase()
	for (const [name, topics] of Object.entries(slotData)) {
		if (name.trim().toLowerCase() === targetLower && Array.isArray(topics)) {
			return topics.map(t => String(t).trim()).filter(Boolean)
		}
	}
	return []
}

/** Folder-safe version of an account handle. */
export function safeAccountName(username, slot) {
	const base = String(username || `Account ${slot}`).replace(/[^a-zA-Z0-9_-]/g, '_')
	return base || `Account_${slot}`
}

const QUICK_MEDIA_RE = /\.(jpg|jpeg|png|gif|webp|avif|mp4|mov|avi|webm|mkv)$/i

function countQueuedMediaQuick(dir, depth = 0) {
	if (depth > 3 || !fs.existsSync(dir)) return 0
	let count = 0
	try {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (/^(?:posted|archive|skipped|trash)$/i.test(entry.name)) continue
				count += countQueuedMediaQuick(path.join(dir, entry.name), depth + 1)
				if (count >= 25) return count
			} else if (entry.isFile() && QUICK_MEDIA_RE.test(entry.name)) {
				count++
			}
		}
	} catch { /**/ }
	return count
}

/**
 * Find the best existing `Account N - @...` directory on disk for `slot`.
 * If multiple exist (e.g. after renaming a Pinterest handle), prefers the one with
 * queued media files so content is never orphaned behind an empty folder shell.
 */
export function findExistingAccountDir(platform, slot) {
	const queueRoot = FOLDER[platform]?.queue
	if (!queueRoot || !fs.existsSync(queueRoot)) return null
	try {
		const accounts = loadAccounts()
		const currentHandle = safeAccountName(accounts[`${platform}-${slot}`]?.username, slot).toLowerCase()
		const matches = fs.readdirSync(queueRoot, { withFileTypes: true })
			.filter(e => {
				if (!e.isDirectory()) return false
				const m = e.name.match(/(?:Account|Slot|#)\s*(\d+)\b/i)
				return m && parseInt(m[1], 10) === Number(slot)
			})
			.map(e => {
				const full = path.join(queueRoot, e.name)
				const mediaCount = countQueuedMediaQuick(full)
				const matchesHandle = currentHandle && e.name.toLowerCase().includes(currentHandle) ? 1 : 0
				return { full, mediaCount, matchesHandle }
			})
		if (matches.length === 0) return null
		matches.sort((a, b) => (b.mediaCount - a.mediaCount) || (b.matchesHandle - a.matchesHandle))
		return matches[0].full
	} catch {
		return null
	}
}

/**
 * Standard per-account queue subfolder, reusing any existing folder for this slot
 * so handle renames never create duplicate empty `Account N` folders.
 * @param {'pinterest'} platform
 * @param {number} slot
 */
export function accountQueueDir(platform, slot) {
	const existing = findExistingAccountDir(platform, slot)
	if (existing) return existing
	const accounts = loadAccounts()
	const username = accounts[`${platform}-${slot}`]?.username
	return path.join(FOLDER[platform].queue, `Account ${slot} - @${safeAccountName(username, slot)}`)
}

// ── Directory setup ───────────────────────────

/** Move every entry of `from` into `to`, without overwriting. */
function mergeDirInto(from, to) {
	let moved = 0
	if (!fs.existsSync(from) || path.resolve(from) === path.resolve(to)) return moved
	fs.mkdirSync(to, { recursive: true })
	for (const entry of fs.readdirSync(from)) {
		const src = path.join(from, entry)
		let dest = path.join(to, entry)
		if (fs.existsSync(dest)) {
			const ext = path.extname(entry)
			dest = path.join(to, `${path.basename(entry, ext)}-moved${ext}`)
			if (fs.existsSync(dest)) continue
		}
		try { fs.renameSync(src, dest); moved++ } catch { /* locked or cross-device */ }
	}
	return moved
}

/**
 * Move content from a previous root into the current one.
 * Safe to call repeatedly; does nothing when there is nothing to move.
 * @param {string} [fromRoot]
 * @returns {number} number of entries moved
 */
export function migrateContentRoot(fromRoot) {
	const target = contentRoot()
	const sources = fromRoot ? [path.resolve(fromRoot)] : LEGACY_ROOTS
	let moved = 0

	for (const source of sources) {
		if (!fs.existsSync(source) || path.resolve(source) === path.resolve(target)) continue
		moved += mergeDirInto(source, target)
		// Remove the old shell if it is now empty.
		try { if (fs.readdirSync(source).length === 0) fs.rmdirSync(source) } catch { /* keep it */ }
	}

	// Very old layout: queues sat loose directly in ~/Videos.
	moved += mergeDirInto(path.join(VIDEOS_BASE, 'Pinterest Upload Queue'), FOLDER.pinterest.queue)

	return moved
}

/**
 * Point the tool at a new content root and move existing content across.
 * The caller persists `contentRoot` in automation-settings.json.
 * @param {string} newRoot
 * @param {{ migrate?: boolean }} [options]
 */
export function setContentRoot(newRoot, { migrate = true } = {}) {
	const check = validateContentRoot(newRoot)
	if (!check.ok) throw new Error(check.error)

	const previous = contentRoot()
	cachedRoot = check.resolved
	fs.mkdirSync(cachedRoot, { recursive: true })

	let moved = 0
	if (migrate && path.resolve(previous) !== path.resolve(cachedRoot)) {
		moved = migrateContentRoot(previous)
	}

	ensureDirs()
	return { root: cachedRoot, previous, moved }
}

/** Create all required folders and per-account subfolders (idempotent). */
export function ensureDirs() {
	const dirs = [
		PRIVATE_DIR, AUTH_DIR, PROFILES_DIR,
		DATA_DIR,
		LOGS_DIR, ERROR_DIR, RUNS_DIR,
		FOLDER.root,
		FOLDER.pinterest.queue, FOLDER.pinterest.posted,
		FOLDER.skipped,
	]
	for (const dir of dirs) {
		fs.mkdirSync(dir, { recursive: true })
	}

	// Per-account subfolders — only for accounts that actually exist, so we do not
	// litter the queue with empty "Account 1/2/3" folders on a fresh install.
	const accounts = loadAccounts()
	for (const platform of PLATFORMS) {
		const slots = new Set(savedSessionSlots(platform))
		for (const key of Object.keys(accounts)) {
			const match = key.match(new RegExp(`^${platform}-(\\d+)$`))
			if (match) slots.add(Number(match[1]))
		}
		for (const slot of slots) {
			const accDir = accountQueueDir(platform, slot)
			fs.mkdirSync(accDir, { recursive: true })
			fs.mkdirSync(path.join(accDir, 'Images'), { recursive: true })
			fs.mkdirSync(path.join(accDir, 'Videos'), { recursive: true })
		}
	}

	try { migrateContentRoot() } catch { /* migration is best-effort */ }
}

// ── Date helper ───────────────────────────────

/** Asia/Dhaka YYYY-MM-DD */
export function todayInDhaka(date = new Date()) {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Asia/Dhaka',
		year: 'numeric', month: '2-digit', day: '2-digit',
	}).format(date)
}
