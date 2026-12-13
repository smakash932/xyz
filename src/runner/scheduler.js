/**
 * Sprint 3 — Queue Scheduler (main runner)
 *
 * Strictly sequential. One browser context at a time. Never parallel.
 * Daily cap per platform. Retry on failure (up to 2 retries).
 * SESSION_EXPIRED stops the entire run immediately.
 *
 * Flags: --dry-run, --limit=N, --cap=N, --headless
 *
 * Usage:
 *   npm run run:queue:dry
 *   npm run run:queue
 *   node src/runner/scheduler.js --platform=pinterest --cap=3
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'

import { ensureDirs, RUNS_DIR, QUEUE_FILE, DATA_DIR, todayInDhaka, authFileFor } from '../shared/paths.js'
import { createLogger } from '../shared/logger.js'
import {
	loadQueue,
	validateItem,
	dueItems,
	markStatus,
	appendPublished,
	publishedToday,
	publishedRecords,
	assetPublishedToday,
	recoverInterruptedItems,
	acquireRunLock,
	releaseRunLock,
} from './queue.js'
import { createPin } from '../platforms/pinterest/create-pin.js'
import { chooseBoard, advanceBoardCursor } from '../platforms/pinterest/boards.js'

const log = createLogger('runner')

// ──────────────────────────────────────────────
// CLI args
// ──────────────────────────────────────────────

const args = Object.fromEntries(
	process.argv.slice(2).map((a) => {
		const [k, v] = a.replace(/^--/, '').split('=')
		return [k, v ?? true]
	}),
)

const DRY_RUN = args['dry-run'] === true || args['dry-run'] === 'true'
const HEADLESS = args.headless === true || args.headless === 'true'
const DAILY_CAP = parseInt(args.cap ?? '5', 10)
const LIMIT = args.limit ? parseInt(args.limit, 10) : Infinity
const PLATFORM_FILTER = args.platform ?? null

if (!Number.isInteger(DAILY_CAP) || DAILY_CAP < 1) throw new Error('--cap must be a positive integer')
if (LIMIT !== Infinity && (!Number.isInteger(LIMIT) || LIMIT < 0)) throw new Error('--limit must be a non-negative integer')
if (PLATFORM_FILTER && PLATFORM_FILTER !== 'pinterest') {
	throw new Error('--platform must be pinterest')
}

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

/** randomized wait between items: 90–240 seconds */
function randomWait() {
	return 90000 + Math.random() * 150000
}

/** ms → "Xs" or "Xm Ys" */
function fmtMs(ms) {
	const s = Math.round(ms / 1000)
	if (s < 60) return `${s}s`
	return `${Math.floor(s / 60)}m ${s % 60}s`
}

function loadPublishedRecords() {
	return publishedRecords()
}

// ──────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────

async function run() {
	ensureDirs()
	const lock = await acquireRunLock('cli-scheduler')
	if (!lock.ok) {
		throw new Error(`Another run is active (${lock.heldBy}, started ${lock.since}). Double-posting was prevented.`)
	}

	// Copy example queue if real queue doesn't exist
	if (!fs.existsSync(QUEUE_FILE)) {
		const example = path.join(DATA_DIR, 'content-queue.example.json')
		if (fs.existsSync(example)) {
			fs.copyFileSync(example, QUEUE_FILE)
			log.warn('Queue file missing — copied content-queue.example.json. Update scheduledAt dates.')
		}
	}

	log.info(`Starting queue runner. dry-run=${DRY_RUN}, cap=${DAILY_CAP}, headless=${HEADLESS}`)

	const recovered = await recoverInterruptedItems()
	if (recovered) log.warn(`Recovered ${recovered} item(s) left in "publishing" by an interrupted run.`)

	const queue = loadQueue()
	const now = new Date()
	const due = dueItems(queue, now)
		.filter((item) => !PLATFORM_FILTER || item.platform === PLATFORM_FILTER)

	log.info(`Queue size: ${queue.length} total, ${due.length} due now`)

	// run summary
	const summary = {
		date: todayInDhaka(),
		dryRun: DRY_RUN,
		attempted: 0,
		published: 0,
		skipped: 0,
		failed: 0,
		items: [],
	}

	// Snapshot persistent counts once. Re-reading after append and also adding capUsed
	// would count every publication twice.
	const capBaseline = {
		pinterest: publishedToday('pinterest'),
	}
	const capUsed = { pinterest: 0 }

	let processed = 0

	for (const item of due) {
		if (processed >= LIMIT) {
			log.info(`Limit of ${LIMIT} reached — stopping.`)
			break
		}

		// validate
		const problems = validateItem(item)
		if (problems.length) {
			log.warn(`Skipping ${item.id}: ${problems.join(', ')}`)
			summary.skipped++
			summary.items.push({ id: item.id, result: 'skipped', reason: problems.join(', ') })
			continue
		}

		const platform = item.platform

		// check daily cap (persistent + this run)
		const todayCount = capBaseline[platform] + capUsed[platform]
		if (!DRY_RUN && todayCount >= DAILY_CAP) {
			log.info(`Daily cap (${DAILY_CAP}) reached for ${platform} — skipping ${item.id}.`)
			summary.skipped++
			summary.items.push({ id: item.id, result: 'skipped', reason: 'daily cap reached' })
			continue
		}

		// skip if the same source asset already went out today
		if (item.sourceAsset && assetPublishedToday(platform, item.sourceAsset)) {
			log.info(`Skipping ${item.id}: sourceAsset ${item.sourceAsset} already published today on ${platform}.`)
			summary.skipped++
			summary.items.push({ id: item.id, result: 'skipped', reason: 'sourceAsset already published today' })
			await markStatus(item.id, 'skipped', { lastError: 'sourceAsset already published today' })
			continue
		}

		// skip if an identical title+link pair already went out (pinterest)
		if (platform === 'pinterest' && item.title && item.link) {
			const duplicate = loadPublishedRecords().some(
				(r) => r.title === item.title && r.link === item.link,
			)
			if (duplicate) {
				log.info(`Skipping ${item.id}: identical title+link already published.`)
				summary.skipped++
				summary.items.push({ id: item.id, result: 'skipped', reason: 'duplicate title+link' })
				await markStatus(item.id, 'skipped', { lastError: 'duplicate title+link' })
				continue
			}
		}

		// ── publish with retry ──
		log.info(`Processing ${item.id} [${platform}] "${item.title ?? item.text?.substring(0, 50)}"`)
		await markStatus(item.id, 'publishing')
		summary.attempted++

		let result = null
		let lastErr = null
		const MAX_RETRIES = 2
		const RETRY_WAITS = [30000, 120000]

		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			if (attempt > 0) {
				const wait = RETRY_WAITS[attempt - 1]
				log.info(`Retry ${attempt}/${MAX_RETRIES} for ${item.id} — waiting ${fmtMs(wait)}...`)
				await new Promise((r) => setTimeout(r, wait))
			}

			try {
				if (platform === 'pinterest' || !platform) {
					// Board: what the item asks for, otherwise the account's rotation.
					const choice = chooseBoard({
						slot: item.slot ?? 1,
						explicitBoard: item.board,
						aiSuggestion: item.suggestedBoard,
					})
					if (!choice.board) {
						throw new Error('No Pinterest board available — run the dashboard Boards tab and press "Sync boards".')
					}
					const fallbackAlt = `A detailed visual photo showing ${String(item.title || choice.board || 'aesthetic inspiration').trim()} with high quality composition.`
					result = await createPin({
						boardName: choice.board,
						title: item.title,
						description: item.description ?? '',
						link: item.link ?? '',
						altText: item.altText || fallbackAlt,
						aiLabel: item.aiLabel !== false, // Mark AI on Pinterest by default
						mediaPath: item.media,
						authFile: item.slot ? authFileFor('pinterest', item.slot) : null,
						dryRun: DRY_RUN,
						headless: HEADLESS,
					})
					if (!DRY_RUN && result?.published && choice.source === 'rotate') {
						await advanceBoardCursor(item.slot ?? 1)
					}
				} else {
					throw new Error(`Platform "${platform}" not supported. Pinterest is the active platform.`)
				}

				// success
				lastErr = null
				break
			} catch (err) {
				lastErr = err
				log.error(`Attempt ${attempt + 1} failed for ${item.id}:`, err.message)

				// SESSION_EXPIRED — stop entire run
				if (err.message.includes('SESSION_EXPIRED')) {
					log.error('SESSION_EXPIRED detected — stopping run. Re-authenticate and try again.')
					summary.failed++
					summary.items.push({ id: item.id, result: 'failed', reason: err.message })
					await markStatus(item.id, 'failed', {
						attempts: (item.attempts ?? 0) + attempt + 1,
						lastError: err.message,
					})
					await writeRunSummary(summary)
					printTable(summary)
					await releaseRunLock(lock.token)
					process.exit(1)
				}

				// Retrying cannot fix a bad input — fail fast instead of
				// burning 2.5 minutes of back-off on a missing file.
				if (/Media file not found|is required|Unsupported media type|No Pinterest board available/i.test(err.message)) {
					log.error('This is a content problem, not a network one — skipping the retries.')
					break
				}
			}
		}

		if (lastErr) {
			// all retries exhausted
			summary.failed++
			summary.items.push({ id: item.id, result: 'failed', reason: lastErr.message })
			await markStatus(item.id, 'failed', {
				attempts: (item.attempts ?? 0) + MAX_RETRIES + 1,
				lastError: lastErr.message,
			})
		} else {
			// success
			if (result?.published) {
				summary.published++
				capUsed[platform] = (capUsed[platform] ?? 0) + 1
			}
			summary.items.push({ id: item.id, result: result?.published ? 'published' : 'dry-run' })
			await markStatus(item.id, DRY_RUN ? 'queued' : 'done', {
				attempts: (item.attempts ?? 0) + 1,
				lastError: null,
			})
			if (!DRY_RUN && result?.published) {
				await appendPublished({
					id: item.id,
					platform,
					account: item.slot ?? null,
					sourceAsset: item.sourceAsset ?? null,
					title: item.title ?? null,
					link: item.link ?? null,
					board: platform === 'pinterest' ? (result.board ?? item.board ?? null) : null,
					pinUrl: result.pinUrl ?? null,
					postUrl: result.postUrl ?? null,
				})
			}
		}

		processed++

		// wait between items (skip after last)
		const remaining = due.slice(due.indexOf(item) + 1).filter(
			(i) => !PLATFORM_FILTER || i.platform === PLATFORM_FILTER,
		)
		if (remaining.length > 0 && processed < LIMIT) {
			const wait = randomWait()
			log.info(`Waiting ${fmtMs(wait)} before next item...`)
			if (!DRY_RUN) await new Promise((r) => setTimeout(r, wait))
		}
	}

	await writeRunSummary(summary)
	printTable(summary)
	await releaseRunLock(lock.token)
}

async function writeRunSummary(summary) {
	await fsPromises.mkdir(RUNS_DIR, { recursive: true })
	const file = path.join(RUNS_DIR, `${todayInDhaka()}.json`)
	await fsPromises.writeFile(file, JSON.stringify(summary, null, 2), 'utf8')
	log.info(`Run summary saved: ${file}`)
}

function printTable(summary) {
	console.log('\n' + '='.repeat(50))
	console.log('  RUN SUMMARY')
	console.log('='.repeat(50))
	console.log(`  Attempted : ${summary.attempted}`)
	console.log(`  Published : ${summary.published}`)
	console.log(`  Skipped   : ${summary.skipped}`)
	console.log(`  Failed    : ${summary.failed}`)
	console.log('='.repeat(50) + '\n')
}

// ──────────────────────────────────────────────
// Execute
// ──────────────────────────────────────────────

await run()
