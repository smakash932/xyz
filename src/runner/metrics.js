/**
 * Pinterest Pro — Metrics Logger (Read-Only)
 *
 * Scrapes Pinterest analytics page and appends to metrics.csv.
 * Navigation only — no clicks beyond date range selection.
 *
 * Usage:
 *   npm run metrics
 *   node src/runner/metrics.js
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { launchBrowser } from '../shared/browser.js'

import {
	authFileFor,
	ensureDirs,
	METRICS_FILE,
	DATA_DIR,
	todayInDhaka,
} from '../shared/paths.js'
import { selectors } from '../shared/selectors.js'
import { looksLoggedOut } from '../shared/ui.js'
import { dumpDebug } from '../shared/debug.js'
import { createLogger } from '../shared/logger.js'

const log = createLogger('metrics')
const SEL = selectors

/** Parse "1.2K" → 1200, "3.4M" → 3400000, remove commas */
function parseNum(raw) {
	if (!raw) return null
	const s = raw.toString().trim().replace(/,/g, '').replace(/\s/g, '')
	if (!s) return null
	const m = s.match(/^([\d.]+)([KkMm]?)$/)
	if (!m) return null
	let n = parseFloat(m[1])
	if (m[2].toLowerCase() === 'k') n *= 1000
	if (m[2].toLowerCase() === 'm') n *= 1000000
	return Math.round(n)
}

/** Get text content of first matching locator; null if not found */
async function safeText(page, locators) {
	for (const loc of locators) {
		try {
			const el = page.locator(loc).first()
			if (await el.isVisible({ timeout: 3000 })) {
				return (await el.textContent()).trim()
			}
		} catch { /**/ }
	}
	return null
}

/**
 * @returns {Promise<object>}
 */
async function scrapePinterest() {
	const authFile = authFileFor('pinterest')
	if (!fs.existsSync(authFile)) {
		log.warn('Pinterest auth file missing — skipping. Fix: log in from dashboard.')
		return {}
	}

	const browser = await launchBrowser({ headless: false })
	const context = await browser.newContext({
		storageState: authFile,
		locale: 'en-US',
		viewport: { width: 1366, height: 900 },
	})
	const page = await context.newPage()

	try {
		// analytics overview
		await page.goto(SEL.pinterest.urls.analytics, { timeout: 60000, waitUntil: 'domcontentloaded' })
		await page.waitForTimeout(3000)

		if (await looksLoggedOut(page, SEL.pinterest.loggedOut)) {
			log.warn('Pinterest session expired — skipping metrics.')
			return {}
		}

		// try to set date range to last 30 days if control exists
		try {
			const dateBtn = page.locator('[data-test-id="date-range-picker-button"]').first()
			if (await dateBtn.isVisible({ timeout: 5000 })) {
				await dateBtn.click()
				await page.waitForTimeout(500)
				const last30 = page.getByText(/last 30 days/i).first()
				if (await last30.isVisible({ timeout: 3000 })) {
					await last30.click()
					await page.waitForTimeout(2000)
				}
			}
		} catch { /**/ }

		// read metrics
		const impressions = parseNum(await safeText(page, [
			'[data-test-id="impressions-metric-value"]',
			'[data-test-id="metric-card-impressions"] [data-test-id="metric-value"]',
			'div:has-text("Impressions") + div',
		]))

		const saves = parseNum(await safeText(page, [
			'[data-test-id="saves-metric-value"]',
			'[data-test-id="metric-card-saves"] [data-test-id="metric-value"]',
			'div:has-text("Saves") + div',
		]))

		const outboundClicks = parseNum(await safeText(page, [
			'[data-test-id="outbound-clicks-metric-value"]',
			'[data-test-id="metric-card-outbound-clicks"] [data-test-id="metric-value"]',
			'div:has-text("Outbound clicks") + div',
		]))

		if (!impressions) log.warn('Pinterest: could not parse impressions')
		if (!saves) log.warn('Pinterest: could not parse saves')
		if (!outboundClicks) log.warn('Pinterest: could not parse outbound_clicks')

		// follower count from profile
		await page.goto(SEL.pinterest.urls.profile, { timeout: 60000, waitUntil: 'domcontentloaded' })
		await page.waitForTimeout(2000)

		const followers = parseNum(await safeText(page, [
			'[data-test-id="profile-followers-link"]',
			'a[href*="/followers/"]',
			'div:has-text("followers")',
		]))

		if (!followers) log.warn('Pinterest: could not parse followers')

		log.info(`Pinterest: impressions=${impressions}, saves=${saves}, clicks=${outboundClicks}, followers=${followers}`)

		return {
			pinterest_impressions: impressions ?? '',
			pinterest_saves: saves ?? '',
			pinterest_outbound_clicks: outboundClicks ?? '',
			pinterest_followers: followers ?? '',
		}
	} catch (err) {
		try { await dumpDebug(page, 'metrics-pinterest-error') } catch { /**/ }
		log.error('Pinterest metrics error:', err.message)
		return {}
	} finally {
		await context.close()
		await browser.close()
	}
}

async function run() {
	ensureDirs()

	log.info('Collecting Pinterest metrics...')
	const pinterest = await scrapePinterest()

	const today = todayInDhaka()
	const row = {
		date: today,
		pinterest_impressions: pinterest.pinterest_impressions ?? '',
		pinterest_saves: pinterest.pinterest_saves ?? '',
		pinterest_outbound_clicks: pinterest.pinterest_outbound_clicks ?? '',
		pinterest_followers: pinterest.pinterest_followers ?? '',
	}

	const columns = Object.keys(row)
	const values = columns.map((k) => row[k])

	// write CSV
	const headerNeeded = !fs.existsSync(METRICS_FILE)
	const line = values.join(',') + '\n'

	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	if (headerNeeded) {
		await fsPromises.writeFile(METRICS_FILE, columns.join(',') + '\n' + line, 'utf8')
	} else {
		await fsPromises.appendFile(METRICS_FILE, line, 'utf8')
	}

	log.info(`Metrics appended to: ${METRICS_FILE}`)

	// print delta vs previous row
	try {
		const all = fs.readFileSync(METRICS_FILE, 'utf8').trim().split('\n')
		if (all.length >= 3) {
			const prevRow = all[all.length - 2].split(',')
			const curRow = all[all.length - 1].split(',')
			console.log('\n--- Metrics Delta (vs previous) ---')
			columns.slice(1).forEach((col, i) => {
				const prev = parseFloat(prevRow[i + 1])
				const cur = parseFloat(curRow[i + 1])
				if (!isNaN(prev) && !isNaN(cur)) {
					const delta = cur - prev
					const sign = delta >= 0 ? '+' : ''
					console.log(`  ${col}: ${cur} (${sign}${delta})`)
				} else {
					console.log(`  ${col}: ${curRow[i + 1]} (no prev)`)
				}
			})
		}
	} catch { /**/ }

	console.log('\nToday row:', JSON.stringify(row, null, 2))
}

if (process.argv[1] === (await import('node:url')).fileURLToPath(import.meta.url)) {
	await run()
}
