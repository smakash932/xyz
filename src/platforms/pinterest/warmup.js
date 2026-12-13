import fs from 'node:fs'
import path from 'node:path'
import { authFileFor, DATA_DIR, ensureDirs, todayInDhaka } from '../../shared/paths.js'
import { launchBrowser, registerManagedBrowser } from '../../shared/browser.js'
import { applyStealthEvasions, getRandomUserAgent, getJitteredViewport, humanScroll, humanHover, typeHumanly } from '../../shared/stealth.js'
import { findVisible } from '../../shared/ui.js'
import { calculateWindowBounds, getConnectedScreens } from '../../shared/screen.js'
import { saveSessionSafely, assertSessionFile } from '../../shared/session.js'
import { boardNamesForSlot } from './boards.js'
import { getNicheKeywordsForBoard } from './warmup-ai.js'

export { calculateWindowBounds, getConnectedScreens }

export const WARMUP_FILE = path.join(DATA_DIR, 'warmup-status.json')
export const activeWarmupBrowsers = new Map()

export async function closeAllWarmupBrowsers() {
	const entries = [...activeWarmupBrowsers.entries()]
	activeWarmupBrowsers.clear()
	let closed = 0
	await Promise.allSettled(entries.map(async ([slot, item]) => {
		try {
			closed++
			const authFile = authFileFor('pinterest', slot)
			await saveSessionSafely(item.context, authFile).catch(() => {})
			await item.context?.close().catch(() => {})
			await item.browser?.close().catch(() => {})
		} catch {}
	}))
	return closed
}

export function loadWarmupStatus() {
	try {
		if (fs.existsSync(WARMUP_FILE)) {
			return JSON.parse(fs.readFileSync(WARMUP_FILE, 'utf8'))
		}
	} catch {}
	return {}
}

export function saveWarmupStatus(data) {
	try {
		ensureDirs()
		fs.writeFileSync(WARMUP_FILE, JSON.stringify(data, null, 2), 'utf8')
	} catch {}
}

/**
 * Get the current warm-up stage and safe daily cap for an account slot.
 *
 * Stage progression:
 * - Stage 1 (Days 1–3):  Cap 2 pins/day · Heavy feed consumption (40s+)
 * - Stage 2 (Days 4–7):  Cap 4 pins/day · Moderate feed consumption (30s+)
 * - Stage 3 (Days 8–14): Cap 6 pins/day · Routine warm-up (20s+)
 * - Mature  (Day 15+):   Cap 10 pins/day · Standard human activity
 */
export function getAccountWarmupStage(slot) {
	const all = loadWarmupStatus()
	const key = `pinterest-${slot}`
	const acc = all[key] || {}

	const now = Date.now()
	const firstSeen = acc.firstSeenAt ? new Date(acc.firstSeenAt).getTime() : now
	const diffDays = Math.max(1, Math.ceil((now - firstSeen) / (24 * 60 * 60 * 1000)))

	let stage = 'warmup-stage-1'
	let safeDailyCap = 2
	let stageLabel = `Warm-Up Day ${diffDays} (Cap: 2)`

	if (diffDays >= 15) {
		stage = 'mature'
		safeDailyCap = 10
		stageLabel = 'Mature Account (Cap: 10)'
	} else if (diffDays >= 8) {
		stage = 'warmup-stage-3'
		safeDailyCap = 6
		stageLabel = `Warm-Up Day ${diffDays} (Cap: 6)`
	} else if (diffDays >= 4) {
		stage = 'warmup-stage-2'
		safeDailyCap = 4
		stageLabel = `Warm-Up Day ${diffDays} (Cap: 4)`
	}

	const todayStr = todayInDhaka()
	const isWarmedUpToday = acc.lastWarmupDate === todayStr

	return {
		key,
		slot,
		stage,
		stageLabel,
		daysActive: diffDays,
		safeDailyCap,
		isWarmedUpToday,
		totalWarmupSessions: acc.totalWarmupSessions || 0,
		lastWarmupAt: acc.lastWarmupAt || null,
	}
}

export function recordWarmupCompletion(slot, { durationSeconds = 30, pinsViewed = 0 } = {}) {
	const all = loadWarmupStatus()
	const key = `pinterest-${slot}`
	const now = new Date()
	const todayStr = todayInDhaka(now)

	const current = all[key] || {
		firstSeenAt: now.toISOString(),
		totalWarmupSessions: 0,
	}

	current.lastWarmupAt = now.toISOString()
	current.lastWarmupDate = todayStr
	current.totalWarmupSessions = (current.totalWarmupSessions || 0) + 1
	current.totalDurationSeconds = (current.totalDurationSeconds || 0) + durationSeconds
	current.lastPinsViewed = pinsViewed

	all[key] = current
	saveWarmupStatus(all)
	return getAccountWarmupStage(slot)
}


/**
 * Build natural, multi-word human search phrases for an account/board.
 * Never splits multi-word phrases into disconnected single words.
 */
function buildHumanSearchPhrases(rawKeywords = '', slot = null) {
	const phrases = []
	if (rawKeywords && typeof rawKeywords === 'string') {
		for (const part of rawKeywords.split(/[\n,;]+/)) {
			const cleaned = part.replace(/#/g, '').replace(/\s+/g, ' ').trim()
			if (cleaned.length >= 4 && cleaned.length <= 55) {
				phrases.push(cleaned)
			}
		}
	}

	if (slot != null) {
		try {
			const boards = boardNamesForSlot(slot)
			for (const bName of boards) {
				const nicheList = getNicheKeywordsForBoard(bName, slot)
				for (const nk of nicheList) {
					if (nk && !phrases.includes(nk)) phrases.push(nk)
				}
			}
		} catch {}
	}

	if (phrases.length === 0 && rawKeywords) {
		const fallback = String(rawKeywords).replace(/#/g, '').trim().split(/\s+/).slice(0, 4).join(' ')
		if (fallback.length >= 4) phrases.push(`${fallback} ideas`)
	}

	return phrases
}

/**
 * Find a pin link (`a[href*="/pin/"]`) that has a clear, clickable visible region
 * inside the active viewport (works on both full-screen desktops AND small tiled multi-windows
 * where vertical 2:3 Masonry cards are taller than the tiled window height).
 */
export async function findPinInViewport(page, visitedUrls = new Set()) {
	const chosenHref = await page.evaluate((visitedArr) => {
		const visited = new Set(visitedArr || [])
		for (const old of document.querySelectorAll('[data-xpa-vp-pin]')) {
			old.removeAttribute('data-xpa-vp-pin')
		}

		const links = Array.from(document.querySelectorAll('a[href*="/pin/"]'))
		const vh = window.innerHeight || 720
		const vw = window.innerWidth || 1280
		const safeHeaderTop = Math.min(82, Math.floor(vh * 0.18))
		const safeFooterBottom = vh - 16
		const minVisibleHeight = Math.min(110, Math.max(60, Math.floor(vh * 0.22)))
		const candidates = []

		for (const a of links) {
			const href = a.getAttribute('href') || ''
			if (!/\/pin\/\d+/.test(href) || visited.has(href)) continue
			const rect = a.getBoundingClientRect()
			if (rect.width < 85 || rect.height < 90) continue

			const visTop = Math.max(rect.top, safeHeaderTop)
			const visBottom = Math.min(rect.bottom, safeFooterBottom)
			const visLeft = Math.max(rect.left, 8)
			const visRight = Math.min(rect.right, vw - 8)
			const visH = visBottom - visTop
			const visW = visRight - visLeft

			if (visW >= 75 && visH >= minVisibleHeight) {
				const visMidY = (visTop + visBottom) / 2
				const distFromCenter = Math.abs(visMidY - vh * 0.52)
				candidates.push({ el: a, href, distFromCenter })
			}
		}

		if (candidates.length === 0) return null
		candidates.sort((a, b) => a.distFromCenter - b.distFromCenter)
		const topPool = candidates.slice(0, Math.min(5, candidates.length))
		const winner = topPool[Math.floor(Math.random() * topPool.length)]
		winner.el.setAttribute('data-xpa-vp-pin', 'true')
		return winner.href
	}, [...visitedUrls]).catch(() => null)

	if (!chosenHref) return null
	return {
		href: chosenHref,
		locator: page.locator('[data-xpa-vp-pin="true"]').first(),
	}
}

/**
 * Perform Pro-Level Authentic Human Creator Feed Warm-Up on Pinterest.
 *
 * Designed to mimic a real human Pinterest creator before publishing:
 * - Zero snap-jump scrolling: only hovers and clicks pins currently inside the active viewport.
 * - Complete multi-word niche search phrases (never single broken words).
 * - Natural 4-phase progression:
 *     1. Home Feed Arrival & Eye-Level Visual Scanning
 *     2. Intentional Niche Search Exploration (matching the account's boards/niche)
 *     3. Genuine Pin Closeup Reading & "More Like This" Related Pins Inspection
 *     4. Calm Return to Home Feed ready for Pin Creation
 *
 * @param {import('playwright').Page} page
 * @param {object} options
 */
export async function performOrganicBrowsing(page, {
	durationSeconds = 60,
	log = console,
	keywords = '',
	slot = null,
	onStopCheck = () => false,
} = {}) {
	const startTime = Date.now()
	const deadline = startTime + durationSeconds * 1000
	let pinsViewed = 0
	let pinsClicked = 0
	let topicsExplored = 0
	const visitedPinUrls = new Set()

	const shouldAbort = () => page.isClosed() || Boolean(onStopCheck && onStopCheck())
	const interruptibleWait = async (ms) => {
		const end = Math.min(deadline, Date.now() + ms)
		while (Date.now() < end) {
			if (shouldAbort()) return false
			await page.waitForTimeout(Math.min(400, Math.max(50, end - Date.now()))).catch(() => {})
		}
		return !shouldAbort()
	}

	const searchPhrases = buildHumanSearchPhrases(keywords, slot)
	let hasSearchedThisSession = false
	let pinsSaved = 0
	let lastHeartbeatAt = startTime
	// Schedule niche search after ~25-35% of the session so user browses home feed first
	const searchTriggerAt = startTime + Math.min(20000, Math.max(7000, Math.floor(durationSeconds * 260)))
	let nextPinCloseupAt = startTime + Math.min(12000, Math.max(5000, Math.floor(durationSeconds * 160)))

	const runCoreLoop = async () => {
		// Phase 1: Navigate smoothly to the canonical Pinterest Home Feed
		try {
			const cur = page.url()
			if (!cur.includes('pinterest.com') || cur.includes('pin-creation-tool') || cur.includes('/pin/')) {
				await page.goto('https://www.pinterest.com/homefeed/', { timeout: 35000, waitUntil: 'domcontentloaded' }).catch(async () => {
					await page.goto('https://www.pinterest.com/', { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {})
				})
			}
			if (!(await interruptibleWait(Math.floor(1800 + Math.random() * 1200)))) {
				return
			}

			if (page.url().includes('/business/') || page.url().includes('business-hub') || page.url().includes('/me/')) {
				log.info ? log.info('[Warm-Up] Navigating from business hub to live Pinterest Home Feed...') : null
				await page.goto('https://www.pinterest.com/homefeed/', { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {})
				await interruptibleWait(1600)
			}

			// Wait up to 6s for feed pins to hydrate so viewport scanning immediately finds cards
			await page.locator('a[href*="/pin/"]').first().waitFor({ state: 'visible', timeout: 6000 }).catch(() => {})
		} catch (err) {
			log.warn ? log.warn(`[Warm-Up] Initial feed load notice: ${err.message}`) : null
		}

		// Main Structured Human Browsing Loop
		while (Date.now() < deadline && !shouldAbort()) {
			const remainingSec = Math.max(0, Math.round((deadline - Date.now()) / 1000))
			if (remainingSec <= 2) break

			if (Date.now() - lastHeartbeatAt >= 20000) {
				lastHeartbeatAt = Date.now()
				log.info ? log.info(`[Warm-Up] Browsing naturally (${pinsViewed} pins scanned, ${remainingSec}s remaining)...`) : null
			}

			// Keep browser on Pinterest
			try {
				const currentUrl = page.url()
				if (currentUrl === 'about:blank' || currentUrl === 'data:,' || !currentUrl.includes('pinterest.com')) {
					await page.goto('https://www.pinterest.com/homefeed/', { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {})
					if (!(await interruptibleWait(1500))) break
				}
			} catch {
				if (shouldAbort()) break
			}

			// PHASE 2: Intentional Niche Search Exploration (handles wide desktop, Business header Search icon, & direct fallback)
			if (!hasSearchedThisSession && searchPhrases.length > 0 && Date.now() >= searchTriggerAt && remainingSec >= 16) {
				hasSearchedThisSession = true
				const query = searchPhrases[Math.floor(Math.random() * searchPhrases.length)]
				try {
					await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' })).catch(() => {})
					if (!(await interruptibleWait(700))) break

					const searchCandidates = [
						page.locator('input[name="searchBoxInput"]'),
						page.locator('input[data-test-id="search-box-input"]'),
						page.locator('[data-test-id="search-box-container"] input'),
						page.locator('input[aria-label*="Search" i]'),
						page.locator('input[placeholder*="Search" i]'),
						page.locator('input[type="search"]'),
					]
					let searchInput = await findVisible(page, searchCandidates, 1200)

					if (!searchInput) {
						// Pinterest Business & compact layouts collapse search behind "Search icon" button
						const searchIconBtn = await findVisible(page, [
							page.locator('button[aria-label="Search icon"]'),
							page.locator('[data-test-id="search-icon"]'),
							page.locator('button[aria-label*="Search" i]'),
							page.locator('a[aria-label*="Search" i]'),
						], 1500)
						if (searchIconBtn) {
							await humanHover(page, searchIconBtn)
							await searchIconBtn.click({ timeout: 2500 }).catch(() => {})
							await interruptibleWait(800)
							searchInput = await findVisible(page, searchCandidates, 2200)
						}
					}

					log.info ? log.info(`[Warm-Up] Exploring niche search: "${query}"...`) : null
					if (searchInput) {
						await typeHumanly(page, searchInput, query, { humanTyping: true, minDelay: 45, maxDelay: 105, shouldAbort }).catch(() => {})
						await page.waitForTimeout(Math.floor(350 + Math.random() * 350)).catch(() => {})
						await page.keyboard.press('Enter').catch(() => {})
						topicsExplored++
					} else {
						await page.goto(`https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`, {
							timeout: 20000,
							waitUntil: 'domcontentloaded',
						}).catch(() => {})
						topicsExplored++
					}

					if (!(await interruptibleWait(Math.floor(2400 + Math.random() * 1200)))) break

					const searchSteps = Math.min(3, Math.max(1, Math.floor((deadline - Date.now()) / 12000)))
					for (let s = 0; s < searchSteps && Date.now() < deadline && !shouldAbort(); s++) {
						await humanScroll(page, Math.floor(220 + Math.random() * 180), 10, shouldAbort)
						const vpPin = await findPinInViewport(page, visitedPinUrls)
						if (vpPin) {
							await humanHover(page, vpPin.locator)
							pinsViewed++
						}
						if (!(await interruptibleWait(Math.floor(1900 + Math.random() * 1400)))) break
					}
					continue
				} catch {}
			}

			// PHASE 3: Genuine Pin Closeup Inspection (+ optional organic save on longer warm-up sessions)
			if (Date.now() >= nextPinCloseupAt && remainingSec >= 15) {
				nextPinCloseupAt = Date.now() + Math.floor(22000 + Math.random() * 16000)
				try {
					const vpPin = await findPinInViewport(page, visitedPinUrls)
					if (vpPin) {
						visitedPinUrls.add(vpPin.href)
						await humanHover(page, vpPin.locator)
						pinsViewed++
						if (!(await interruptibleWait(Math.floor(650 + Math.random() * 550)))) break

						log.info ? log.info(`[Warm-Up] Opening visible Pin #${pinsClicked + 1} (${vpPin.href}) to read details...`) : null
						await vpPin.locator.click({ timeout: 3000 }).catch(() => {})
						pinsClicked++

						if (!(await interruptibleWait(Math.floor(3200 + Math.random() * 2200)))) break

						// On dedicated warm-ups (>= 150s), organically save 1 inspiring pin ~55% of sessions to build authentic consumer-to-creator ratio
						if (durationSeconds >= 150 && pinsSaved === 0 && Math.random() < 0.55 && (deadline - Date.now()) >= 18000) {
							try {
								const saveBtn = await findVisible(page, [
									page.locator('[data-test-id="PinBetterSaveButton"] button'),
									page.locator('button[data-test-id="PinBetterSaveButton"]'),
									page.locator('[data-test-id="closeup-save-button"] button'),
									page.locator('button:has-text("Save")'),
								], 1500)
								if (saveBtn) {
									const btnTxt = ((await saveBtn.innerText().catch(() => '')) || '').trim()
									if (!/saved/i.test(btnTxt)) {
										await humanHover(page, saveBtn)
										await page.waitForTimeout(Math.floor(350 + Math.random() * 400)).catch(() => {})
										await saveBtn.click({ timeout: 2500 }).catch(() => {})
										pinsSaved++
										log.info ? log.info('[Warm-Up] Naturally saved 1 inspiring niche pin during warm-up browsing.') : null
										await interruptibleWait(Math.floor(1500 + Math.random() * 1000))
									}
								}
							} catch {}
						}

						// Gently scroll down inside closeup to inspect "More like this" related pins
						await humanScroll(page, Math.floor(200 + Math.random() * 170), 8, shouldAbort)
						if (!(await interruptibleWait(Math.floor(1800 + Math.random() * 1500)))) break

						log.info ? log.info('[Warm-Up] Returning to feed from pin closeup...') : null
						const closeBtn = await findVisible(page, [
							page.locator('[data-test-id="closeup-back-button"] button'),
							page.locator('[data-test-id="closeup-back-button"]'),
							page.locator('[data-test-id="closeup-close-button"] button'),
							page.locator('button[data-test-id="close-button"]'),
							page.locator('button[aria-label="Back" i]'),
							page.locator('button[aria-label="Close" i]'),
						], 1200)
						if (closeBtn) {
							await closeBtn.click({ timeout: 2000 }).catch(() => {})
						} else {
							await page.keyboard.press('Escape').catch(() => {})
							await page.waitForTimeout(400).catch(() => {})
							if (page.url().includes('/pin/')) {
								await page.goBack({ timeout: 6000, waitUntil: 'commit' }).catch(async () => {
									await page.goto('https://www.pinterest.com/homefeed/', { timeout: 15000, waitUntil: 'domcontentloaded' }).catch(() => {})
								})
							}
						}
						if (!(await interruptibleWait(Math.floor(1400 + Math.random() * 1000)))) break
						continue
					}
				} catch {}
			}

			// PHASE 1 & 4: Calm, Smooth Eye-Level Feed Scrolling & Visual Hovering
			const scrollStep = Math.floor(210 + Math.random() * 200)
			await humanScroll(page, scrollStep, 10, shouldAbort)

			const vpPin = await findPinInViewport(page, visitedPinUrls)
			if (vpPin) {
				await humanHover(page, vpPin.locator)
				pinsViewed++
			}

			// Natural human reading dwell
			if (!(await interruptibleWait(Math.floor(2000 + Math.random() * 1800)))) break

			// Occasional gentle scroll back up slightly (15% chance) as if re-looking at a pin above
			if (Math.random() < 0.15 && (deadline - Date.now()) > 10000) {
				await humanScroll(page, -Math.floor(110 + Math.random() * 90), 6, shouldAbort)
				if (!(await interruptibleWait(Math.floor(1200 + Math.random() * 900)))) break
			}
		}
	}

	// Hard outer ceiling so warm-up NEVER hangs beyond durationSeconds + 15s
	let hardTimer = null
	await Promise.race([
		runCoreLoop(),
		new Promise(resolve => {
			hardTimer = setTimeout(resolve, (durationSeconds + 15) * 1000)
			hardTimer.unref?.()
		}),
	]).finally(() => {
		if (hardTimer) clearTimeout(hardTimer)
	})

	const elapsedSec = Math.max(1, Math.round((Date.now() - startTime) / 1000))
	if (log.info) {
		log.info(`[Warm-Up Engine] Authentic human warm-up complete: ${elapsedSec}s session, ${pinsViewed} pins scanned, ${pinsClicked} pin closeups read${pinsSaved ? `, ${pinsSaved} pin saved` : ''}, ${topicsExplored} niche searches explored.`)
	}
	return { ok: true, elapsedSec, pinsViewed, pinsClicked, pinsSaved, topicsExplored }
}

/**
 * Run a full standalone warm-up session for a given account slot
 */
export async function runAccountWarmup({
	slot = 1,
	durationSeconds = 60,
	headless = false,
	logger = null,
	keywords = '',
	windowBounds = null,
	onStopCheck = () => false,
} = {}) {
	const log = logger || {
		info: (m) => console.log(`[Warm-Up #${slot}] ${m}`),
		warn: (m) => console.warn(`[Warm-Up #${slot}] ${m}`),
		error: (m) => console.error(`[Warm-Up #${slot}] ${m}`),
	}

	const authFile = authFileFor('pinterest', slot)
	// Never "warm up" a logged-out session — it only browses as a guest and
	// records a fake successful warm-up.
	assertSessionFile(authFile, slot)

	log.info(`Starting dedicated warm-up session (${durationSeconds}s, headless=${headless})...`)

	const launchArgs = [
		'--disable-blink-features=AutomationControlled',
		'--no-first-run',
	]
	if (windowBounds) {
		launchArgs.push(`--window-position=${windowBounds.x},${windowBounds.y}`)
		launchArgs.push(`--window-size=${windowBounds.width},${windowBounds.height}`)
	} else if (!headless) {
		launchArgs.push('--window-position=70,40')
		launchArgs.push('--window-size=1280,880')
	}

	const browser = await launchBrowser({
		headless,
		args: launchArgs,
	})

	// In tiled multi-window mode, setting viewport: null ensures the browser viewport
	// exactly matches the physical tiled window bounds 1:1 without device emulation or scrollbar clipping
	const viewport = windowBounds ? null : getJitteredViewport(1440, 900, slot)

	const context = await browser.newContext({
		storageState: authFile,
		userAgent: getRandomUserAgent(browser.version?.() || ''),
		locale: 'en-US',
		viewport,
	})

	await applyStealthEvasions(context, { slot })
	const page = await context.newPage()
	activeWarmupBrowsers.set(slot, { browser, context, page })
	const managed = registerManagedBrowser(browser, context, {
		kind: 'warmup',
		slot,
		authFile,
		headless,
		onClosed: ({ closedByUser }) => {
			activeWarmupBrowsers.delete(slot)
			if (closedByUser) {
				log.info(`Browser window for Account #${slot} closed by user — session saved cleanly.`)
			}
		},
	})

	let result = null
	try {
		result = await performOrganicBrowsing(page, {
			durationSeconds,
			log,
			keywords,
			slot,
			onStopCheck: () => Boolean(onStopCheck?.()) || Boolean(browser._closedByUser),
		})
		// Save any updated session cookies (or mark expired if Pinterest logged us out)
		if (!browser._closedByUser) {
			const saved = await saveSessionSafely(context, authFile).catch(() => ({ status: 'unknown' }))
			if (saved.status === 'logged-out') {
				throw new Error(`SESSION_EXPIRED — Pinterest logged Account #${slot} out during warm-up. Click Login on the Accounts tab.`)
			}
		}
		recordWarmupCompletion(slot, {
			durationSeconds: result.elapsedSec,
			pinsViewed: result.pinsViewed,
		})
		if (!browser._closedByUser) {
			log.info(`✓ Warm-up session for Account #${slot} successfully completed and recorded!`)
		}
	} finally {
		managed.unregister()
		activeWarmupBrowsers.delete(slot)
		await context.close().catch(() => {})
		await browser.close().catch(() => {})
	}

	return {
		ok: true,
		slot,
		...result,
		status: getAccountWarmupStage(slot),
	}
}

