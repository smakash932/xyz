/**
 * Queue Data Layer (pure, no browser)
 *
 * Functions:
 *   loadQueue() / validateItem() / dueItems() / markStatus()
 *   appendPublished() / publishedToday() / publishedRecords()
 *   acquireRunLock() / releaseRunLock()
 *
 * published.json is cached in memory and invalidated by mtime, because the
 * dashboard used to re-read and re-parse the whole file on every status tick.
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import {
	QUEUE_FILE,
	PUBLISHED_FILE,
	DATA_DIR,
	todayInDhaka,
} from '../shared/paths.js'
import { createLogger } from '../shared/logger.js'

const log = createLogger('queue')
const LOCK_FILE = path.join(DATA_DIR, '.run.lock')
const LOCK_STALE_MS = 2 * 60 * 60 * 1000

// ──────────────────────────────────────────────
// loadQueue
// ──────────────────────────────────────────────

/**
 * @returns {object[]}
 */
export function loadQueue() {
	if (!fs.existsSync(QUEUE_FILE)) {
		log.warn(`Queue file not found: ${QUEUE_FILE}`)
		return []
	}
	try {
		const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'))
		if (!Array.isArray(queue)) throw new Error('queue root must be a JSON array')
		return queue
	} catch (err) {
		log.error('Failed to parse queue file:', err.message)
		return []
	}
}

// ──────────────────────────────────────────────
// validateItem
// ──────────────────────────────────────────────

/**
 * @param {object} item
 * @returns {string[]} array of problem descriptions
 */
export function validateItem(item) {
	const problems = []
	if (!item || typeof item !== 'object' || Array.isArray(item)) return ['item must be an object']

	for (const f of ['id', 'platform', 'status', 'scheduledAt']) {
		if (!item[f]) problems.push(`missing field: ${f}`)
	}
	if (item.platform !== 'pinterest') problems.push(`unsupported platform: ${item.platform} (expected: pinterest)`)

	if (item.platform === 'pinterest') {
		// board, title and media are the only genuinely required fields —
		// Pinterest itself treats description and destination link as optional.
		for (const f of ['board', 'title', 'media']) {
			if (!item[f]) problems.push(`pinterest requires: ${f}`)
		}
		if (item.link) {
			try {
				const url = new URL(item.link)
				if (!['http:', 'https:'].includes(url.protocol)) problems.push(`link must be http/https: ${item.link}`)
			} catch {
				problems.push(`invalid link: ${item.link}`)
			}
		}
		if (item.title && String(item.title).length > 100) {
			problems.push('pinterest title must be 100 characters or fewer')
		}
	}

	if (item.scheduledAt && Number.isNaN(Date.parse(item.scheduledAt))) {
		problems.push(`scheduledAt is not a valid ISO date: ${item.scheduledAt}`)
	}

	return problems
}

// ──────────────────────────────────────────────
// dueItems
// ──────────────────────────────────────────────

/**
 * @param {object[]} items
 * @param {Date} [now=new Date()]
 * @returns {object[]}
 */
export function dueItems(items, now = new Date()) {
	return items.filter((item) => {
		const scheduledAt = Date.parse(item?.scheduledAt)
		return item?.status === 'queued' && Number.isFinite(scheduledAt) && scheduledAt <= now.getTime()
	})
}

// ──────────────────────────────────────────────
// Atomic JSON write helper
// ──────────────────────────────────────────────

async function writeJsonAtomic(targetFile, value, label) {
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const tmp = path.join(DATA_DIR, `.${label}-${process.pid}-${Date.now()}.tmp`)
	try {
		await fsPromises.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
		await fsPromises.rename(tmp, targetFile)
	} finally {
		await fsPromises.unlink(tmp).catch(() => {})
	}
}

// ──────────────────────────────────────────────
// markStatus (atomic write)
// ──────────────────────────────────────────────

/**
 * @param {string} id
 * @param {string} status
 * @param {object} [patch={}]
 */
export async function markStatus(id, status, patch = {}) {
	const queue = loadQueue()
	const idx = queue.findIndex((item) => item.id === id)
	if (idx === -1) {
		log.warn(`markStatus: item ${id} not found in queue`)
		return
	}

	queue[idx] = { ...queue[idx], status, ...patch }
	await writeJsonAtomic(QUEUE_FILE, queue, 'content-queue')
}

// ──────────────────────────────────────────────
// recoverInterruptedItems
// ──────────────────────────────────────────────

/** Reset items left in "publishing" after an interrupted previous process. */
export async function recoverInterruptedItems() {
	const queue = loadQueue()
	let recovered = 0
	for (const item of queue) {
		if (item.status === 'publishing') {
			item.status = 'queued'
			item.lastError = 'Previous run was interrupted before completion'
			recovered++
		}
	}
	if (!recovered) return 0

	await writeJsonAtomic(QUEUE_FILE, queue, 'content-queue')
	return recovered
}

// ──────────────────────────────────────────────
// Cross-process run lock
// ──────────────────────────────────────────────

function processIsAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try { process.kill(pid, 0); return true } catch { return false }
}

export async function acquireRunLock(owner) {
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const token = randomUUID()
	const record = { token, owner, pid: process.pid, startedAt: new Date().toISOString() }

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await fsPromises.open(LOCK_FILE, 'wx')
			try { await handle.writeFile(JSON.stringify(record), 'utf8') } finally { await handle.close() }
			return { ok: true, token }
		} catch (err) {
			if (err.code !== 'EEXIST') throw err
			const existing = await fsPromises.readFile(LOCK_FILE, 'utf8').then(JSON.parse).catch(() => null)
			const age = existing ? Date.now() - Date.parse(existing.startedAt) : Infinity
			const stale = !existing || !Number.isFinite(age) || age > LOCK_STALE_MS || !processIsAlive(existing.pid)
			if (!stale) return { ok: false, heldBy: existing.owner ?? 'unknown', since: existing.startedAt }
			await fsPromises.unlink(LOCK_FILE).catch(() => {})
		}
	}

	return { ok: false, heldBy: 'unknown', since: 'unknown' }
}

export async function releaseRunLock(token) {
	const existing = await fsPromises.readFile(LOCK_FILE, 'utf8').then(JSON.parse).catch(() => null)
	if (existing?.token === token) await fsPromises.unlink(LOCK_FILE).catch(() => {})
}

/** Details of the active run lock, or null when no run is in progress. */
export function activeRunLock() {
	try {
		const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'))
		if (!processIsAlive(existing.pid)) return null
		const age = Date.now() - Date.parse(existing.startedAt)
		if (!Number.isFinite(age) || age > LOCK_STALE_MS) return null
		return existing
	} catch {
		return null
	}
}

// ──────────────────────────────────────────────
// published.json — cached reads
// ──────────────────────────────────────────────

let publishedCache = { mtimeMs: -1, size: -1, records: [] }

/**
 * All published records. Re-parsed only when the file actually changed.
 * @returns {object[]}
 */
export function publishedRecords() {
	let stat
	try {
		stat = fs.statSync(PUBLISHED_FILE)
	} catch {
		publishedCache = { mtimeMs: -1, size: -1, records: [] }
		return publishedCache.records
	}

	if (stat.mtimeMs === publishedCache.mtimeMs && stat.size === publishedCache.size) {
		return publishedCache.records
	}

	let records = []
	try {
		const parsed = JSON.parse(fs.readFileSync(PUBLISHED_FILE, 'utf8'))
		records = Array.isArray(parsed) ? parsed : []
	} catch (err) {
		log.warn(`Ignoring unreadable published.json: ${err.message}`)
		records = []
	}

	publishedCache = { mtimeMs: stat.mtimeMs, size: stat.size, records }
	return records
}

/** Force the next publishedRecords() call to re-read from disk. */
export function invalidatePublishedCache() {
	publishedCache = { mtimeMs: -1, size: -1, records: [] }
}

/**
 * @param {object} record
 */
export async function appendPublished(record) {
	const list = [...publishedRecords()]
	list.push({ ...record, publishedAt: new Date().toISOString() })
	await writeJsonAtomic(PUBLISHED_FILE, list, 'published')
	invalidatePublishedCache()
}

/**
 * How many posts went out today for a platform (optionally one account).
 * @param {string} platform
 * @param {number|string|null} [account=null]
 * @returns {number}
 */
export function publishedToday(platform, account = null) {
	const today = todayInDhaka()
	let count = 0

	for (const r of publishedRecords()) {
		if (r.platform !== platform || !r.publishedAt) continue
		if (account != null && r.account != null && Number(r.account) !== Number(account)) continue
		const ts = Date.parse(r.publishedAt)
		if (Number.isNaN(ts)) continue
		if (todayInDhaka(new Date(ts)) === today) count++
	}

	return count
}

/**
 * Timestamp (ms) of the most recent post for a platform+account, or null.
 * @param {string} platform
 * @param {number|string|null} [account=null]
 * @returns {number|null}
 */
export function lastPublishedAt(platform, account = null) {
	let latest = null

	for (const r of publishedRecords()) {
		if (r.platform !== platform) continue
		if (account != null && r.account != null && Number(r.account) !== Number(account)) continue
		const ts = Date.parse(r.publishedAt ?? '')
		if (!Number.isNaN(ts) && (latest === null || ts > latest)) latest = ts
	}

	return latest
}

/**
 * True when this exact asset already went out today on this platform.
 * @param {string} platform
 * @param {string} sourceAsset
 */
export function assetPublishedToday(platform, sourceAsset) {
	if (!sourceAsset) return false
	const today = todayInDhaka()
	return publishedRecords().some(r =>
		r.platform === platform &&
		r.sourceAsset === sourceAsset &&
		typeof r.publishedAt === 'string' &&
		todayInDhaka(new Date(r.publishedAt)) === today,
	)
}
