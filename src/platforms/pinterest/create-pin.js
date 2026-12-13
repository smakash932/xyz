/**
 * Pinterest Pin Creator
 *
 * Export: createPin({ boardName, title, description, link, mediaPath, ... })
 *
 * CLI:
 *   node src/platforms/pinterest/create-pin.js \
 *     --board="Small Space Ideas" \
 *     --title="Test title" \
 *     --description="Test description" \
 *     --link="https://example.com" \
 *     --media="./media/test.png" \
 *     --dry-run
 *
 * Order of operations matters here. Pinterest only renders the description,
 * link and alt-text fields after the media upload settles, and the Publish
 * button stays disabled until a board is chosen.
 */

import fs from 'node:fs'
import path from 'node:path'
import { launchBrowser, registerManagedBrowser, isClosedByUserError } from '../../shared/browser.js'

import { authFileFor, ensureDirs, resolveProjectPath } from '../../shared/paths.js'
import { selectors, common, cssList } from '../../shared/selectors.js'
import {
	findVisible,
	cssLocators,
	textLocators,
	waitForEnabled,
	waitForPinterestUpload,
	looksLoggedOut,
	fillReliably,
} from '../../shared/ui.js'
import { dumpDebug } from '../../shared/debug.js'
import { createLogger } from '../../shared/logger.js'
import { loadAutomationSettings } from '../../shared/automation.js'
import { selectBoard, verifyBoardSelected, readSelectedBoardOnDraft } from './boards.js'
import {
	applyStealthEvasions,
	getRandomUserAgent,
	getJitteredViewport,
	typeHumanly,
	humanHover,
} from '../../shared/stealth.js'
import { performOrganicBrowsing, recordWarmupCompletion } from './warmup.js'
import { getNicheKeywordsForBoard } from './warmup-ai.js'
import { enforceDescriptionLimit } from '../../shared/ai-generator.js'
import { saveSessionSafely, assertSessionFile } from '../../shared/session.js'

const log = createLogger('pinterest')
const SEL = selectors.pinterest
const DOM = SEL.dom

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.tiff'])
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv'])

/**
 * @param {object} opts
 * @param {string} opts.boardName
 * @param {string} opts.title
 * @param {string} [opts.description]
 * @param {string} [opts.link] optional — Pinterest does not require a link
 * @param {string} opts.mediaPath
 * @param {string} [opts.altText]
 * @param {boolean} [opts.aiLabel=false]
 * @param {boolean} [opts.autoCreateBoard]
 * @param {string|null} [opts.authFile]
 * @param {boolean} [opts.dryRun=false]
 * @param {boolean} [opts.headless=false]
 * @returns {Promise<{ ok: boolean, published: boolean, pinUrl: string|null, board: string, boardCreated: boolean, reason: string, artifacts: string[] }>}
 */
export async function createPin({
	boardName,
	title,
	description = '',
	link = '',
	mediaPath,
	altText = '',
	tagTopics = [],
	aiLabel = null,
	requireAltText = null,
	strictAiDisclosure = null,
	autoCreateBoard = null,
	prePostWarmup = null,
	warmupDuration = null,
	postPublishCooldown = null,
	postPublishSeconds = null,
	humanTyping = null,
	authFile: authFileOverride = null,
	dryRun = false,
	headless = false,
	onStopCheck = () => false,
	onPublishClick = null,
	onPublishConfirmed = null,
}) {
	ensureDirs()

	const settings = loadAutomationSettings()
	const allowCreate = Boolean(autoCreateBoard)
	const shouldMarkAi = aiLabel === null ? (settings.defaultAiLabel !== false) : Boolean(aiLabel)
	const mustRequireAlt = requireAltText === null ? (settings.requireAltText !== false) : Boolean(requireAltText)
	const isStrictAi = strictAiDisclosure === null ? Boolean(settings.strictAiDisclosure) : Boolean(strictAiDisclosure)
	const shouldWarmup = prePostWarmup === null ? (!dryRun && Boolean(settings.prePostWarmup)) : Boolean(prePostWarmup)
	const shouldCooldown = !dryRun && (postPublishCooldown === null ? (settings.postPublishCooldown !== false) : Boolean(postPublishCooldown))
	const cooldownSec = Math.max(12, Number(postPublishSeconds || settings.postPublishSeconds || 28))
	const warmupDur = warmupDuration
		|| (settings.prePostMinutes ? settings.prePostMinutes * 60 : null)
		|| settings.prePostDuration
		|| 60
	const useHumanTyping = humanTyping === null ? (settings.humanTyping !== false) : Boolean(humanTyping)

	// Step 1 — resolve media
	log.step(1, 'Resolving media path...')
	if (!mediaPath) throw new Error('[pinterest] mediaPath is required')
	const absoluteMedia = resolveProjectPath(mediaPath)
	if (!fs.existsSync(absoluteMedia)) {
		throw new Error(`[pinterest] Media file not found: ${absoluteMedia}`)
	}
	const ext = path.extname(absoluteMedia).toLowerCase()
	const isVideo = VIDEO_EXTS.has(ext)
	if (!IMAGE_EXTS.has(ext) && !isVideo) {
		throw new Error(`[pinterest] Unsupported media type "${ext}". Use an image (jpg/png/webp/gif) or video (mp4/mov).`)
	}
	if (!String(title || '').trim()) throw new Error('[pinterest] title is required')
	if (!String(boardName || '').trim()) throw new Error('[pinterest] boardName is required')
	log.info(`Media: ${absoluteMedia}${isVideo ? ' (video pin)' : ''}`)

	// Step 2 — session & stealth launch
	log.step(2, 'Loading Pinterest session with stealth evasions...')
	const authFile = authFileOverride || authFileFor('pinterest')
	const slotMatch = path.basename(authFile).match(/-(\d+)\.storage-state/)
	const slotNum = slotMatch ? Number(slotMatch[1]) : null
	// Fail fast with SESSION_EXPIRED instead of launching a browser on a dead session.
	assertSessionFile(authFile, slotNum || '?')

	const vp = getJitteredViewport(headless ? 1440 : 1280, headless ? 900 : 840, slotNum)
	const browser = await launchBrowser({
		headless,
		args: [
			...(headless ? [] : [`--window-size=${vp.width},${vp.height + 85}`, '--window-position=60,35']),
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
		],
	})
	const viewport = vp
	let context = null
	let page = null
	let managed = null
	const artifacts = []

	try {
		context = await browser.newContext({
			storageState: authFile,
			userAgent: getRandomUserAgent(browser.version?.() || ''),
			locale: 'en-US',
			viewport,
		})
		await applyStealthEvasions(context, { slot: slotNum })
		page = await context.newPage()
		managed = registerManagedBrowser(browser, context, {
			kind: 'create-pin',
			slot: slotNum,
			authFile,
			headless,
		})
		const shouldStopNow = () => Boolean(onStopCheck?.()) || Boolean(browser._closedByUser)

		// Step 3 — Anti-Bot Warm-Up Browsing & Builder Navigation
		if (shouldWarmup && warmupDur > 0) {
			const mins = Math.max(1, Math.round(warmupDur / 60))
			const boardNichePhrases = getNicheKeywordsForBoard(boardName, slotNum).join(', ')
			log.step(3, `Authentic Anti-Bot Pre-Post Warm-Up: Naturally browsing Home News Feed & "${boardName}" niche for ${warmupDur >= 60 ? `${mins}m (${warmupDur}s)` : `${warmupDur}s`} before publishing...`)
			const warmRes = await performOrganicBrowsing(page, {
				durationSeconds: warmupDur,
				log,
				keywords: boardNichePhrases || boardName || '',
				slot: slotNum,
				onStopCheck: shouldStopNow,
			})
			if (!warmRes?.ok) throw new Error('Warm-up did not complete; pin creation stopped.')
			if (slotNum) {
				try {
					recordWarmupCompletion(slotNum, {
						durationSeconds: warmRes.elapsedSec,
						pinsViewed: warmRes.pinsViewed,
					})
				} catch {}
			}
		}

		if (browser._closedByUser) {
			throw new Error('BROWSER_CLOSED_BY_USER — Pin creation stopped.')
		}
		if (onStopCheck?.()) {
			throw new Error('RUN_STOPPED — Pin creation stopped.')
		}

		log.step(3, 'Opening pin builder naturally...')
		let opened = false
		try {
			if (page.url().includes('pinterest.com') && !page.url().includes('pin-creation-tool')) {
				// Strictly target ONLY a real navigation link pointing to /pin-creation-tool (never generic /create/ labels that match pin titles!)
				const createNavLink = await findVisible(page, [
					page.locator('nav a[href*="/pin-creation-tool"], header a[href*="/pin-creation-tool"], [role="navigation"] a[href*="/pin-creation-tool"]'),
				], 1500)
				if (createNavLink) {
					await createNavLink.click({ timeout: 3000 }).catch(() => {})
					await page.waitForTimeout(2200)
					if (page.url().includes('pin-creation-tool')) opened = true
				}
			}
		} catch {}

		if (!opened) {
			for (let attempt = 1; attempt <= 2 && !opened; attempt++) {
				try {
					await page.goto(SEL.urls.pinBuilder, { timeout: 60000, waitUntil: 'domcontentloaded' })
					opened = true
				} catch (err) {
					if (attempt === 2) throw err
					log.warn('Pin builder was slow to open — retrying once...')
				}
			}
		}
		await page.waitForTimeout(3000)

		// Wait for the builder shell to actually render before touching anything.
		await page.locator(cssList(DOM.mediaUploadInput)).first()
			.waitFor({ state: 'attached', timeout: 35000 })
			.catch(() => log.warn('Upload control was slow to appear — continuing.'))

		if (await looksLoggedOut(page, SEL.loggedOut)) {
			await dumpDebug(page, 'pinterest-session-expired')
			throw new Error('[pinterest] SESSION_EXPIRED — log in again from the dashboard (Accounts tab).')
		}

		// Inspect ONLY the active draft canvas (ignoring thumbnails inside [data-test-id="storyboard-drafts-sidebar"]),
		// prune excess saved drafts so Pinterest's 50-draft limit is never reached, and ensure a blank canvas.
		try {
			const draftState = await page.evaluate((prevSels) => {
				const sidebar = document.querySelector('[data-test-id="storyboard-drafts-sidebar"]')
				const inSidebar = (el) => Boolean(sidebar && sidebar.contains(el))
				const isVis = (el) => {
					if (!el || inSidebar(el)) return false
					const r = el.getBoundingClientRect()
					return r.width > 4 && r.height > 4
				}
				const dropzone = document.querySelector('[data-test-id="storyboard-draft-upload-container"]')
				const dropzoneVisible = dropzone ? isVis(dropzone) : false
				let hasCanvasMedia = false
				for (const sel of prevSels) {
					for (const el of document.querySelectorAll(sel)) {
						if (isVis(el)) { hasCanvasMedia = true; break }
					}
					if (hasCanvasMedia) break
				}
				const sidebarDraftItems = sidebar
					? sidebar.querySelectorAll('[data-test-id="drafts-item"], [data-test-id="story-pin-image-block"], [data-test-id="storyboard-thumbnail"]').length
					: 0
				return { dropzoneVisible, hasCanvasMedia, sidebarDraftItems }
			}, DOM.uploadPreview).catch(() => ({ dropzoneVisible: true, hasCanvasMedia: false, sidebarDraftItems: 0 }))

			// Auto-prune 2 oldest drafts if sidebar is approaching Pinterest's 50-draft cap
			if (draftState.sidebarDraftItems >= 32) {
				for (let d = 0; d < 2; d++) {
					const moreBtns = page.locator('[data-test-id="storyboard-drafts-sidebar"] [data-test-id*="more-options"] button, [data-test-id="storyboard-drafts-sidebar"] button[aria-label*="More options" i]')
					const cnt = await moreBtns.count().catch(() => 0)
					if (cnt < 2) break
					await moreBtns.nth(cnt - 1).click({ timeout: 2000 }).catch(() => {})
					await page.waitForTimeout(500)
					const delItem = await findVisible(page, [
						page.getByRole('menuitem', { name: /^delete$/i }),
						page.getByRole('button', { name: /^delete$/i }),
						page.locator('[role="menuitem"]:has-text("Delete")'),
					], 1500)
					if (!delItem) { await page.keyboard.press('Escape').catch(() => {}); break }
					await delItem.click({ timeout: 2000 }).catch(() => {})
					await page.waitForTimeout(500)
					const confirmDel = await findVisible(page, [
						page.locator('[data-test-id="confirm-delete-draft"] button, [role="dialog"] button:has-text("Delete")'),
						page.getByRole('button', { name: /^delete$/i }),
					], 2000)
					if (confirmDel) {
						await confirmDel.click({ timeout: 2000 }).catch(() => {})
						await page.waitForTimeout(900)
						log.info('Pruned 1 old unposted draft to keep Pin Builder well below the 50-draft limit.')
					}
				}
			}

			const existingBoardOnDraft = await readSelectedBoardOnDraft(page)
			const existingTitleVal = await page.locator('#storyboard-selector-title').first().inputValue({ timeout: 800 }).catch(() => '')
			if (!draftState.dropzoneVisible && (draftState.hasCanvasMedia || existingBoardOnDraft || (existingTitleVal && existingTitleVal.trim()))) {
				const createNewDraftBtn = page.locator('[data-test-id="storyboard-create-button"] button').first()
				if (await createNewDraftBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
					const isDisabled = await createNewDraftBtn.isDisabled().catch(() => true)
					if (!isDisabled) {
						log.info('Previous state detected on active draft — opening a fresh new draft canvas...')
						await createNewDraftBtn.click().catch(() => {})
						await page.waitForTimeout(1800)
					}
				}
			}
			// Collapse the "Pin drafts" sidebar if expanded so the Pin Builder canvas looks clean & full-width
			const collapseBtn = page.locator('[data-test-id="collapse-drafts-sidebar-button"] button, [data-test-id="collapse-drafts-sidebar-button"]').first()
			if (await collapseBtn.isVisible({ timeout: 800 }).catch(() => false)) {
				await collapseBtn.click().catch(() => {})
				await page.waitForTimeout(400)
			}
		} catch {}

		// Step 4 — upload media through the hidden file input
		log.step(4, 'Uploading media...')
		const fileInput = page.locator(cssList(DOM.mediaUploadInput)).first()
		await fileInput.waitFor({ state: 'attached', timeout: 30000 })
		await fileInput.setInputFiles(absoluteMedia)

		// Step 5 — wait for Pinterest to finish processing it on the ACTIVE canvas.
		log.step(5, `Waiting for upload to complete (${isVideo ? 'video, up to 3 min' : 'up to 90s'})...`)
		const uploadOk = await waitForPinterestUpload(page, {
			progress: DOM.uploadProgress,
			preview: DOM.uploadPreview,
			isVideo,
			onStopCheck: shouldStopNow,
		})
		log.info(uploadOk ? 'Upload complete.' : 'Upload finished without a preview signal — continuing.')

		// Step 6 — title (required)
		log.step(6, 'Filling title with human typing cadence...')
		const titleEl = await findVisible(page, [
			...cssLocators(page, DOM.titleField),
			page.getByPlaceholder(/tell everyone what your pin is about/i),
			page.getByPlaceholder(/add a title/i),
			page.getByPlaceholder(/add your title/i),
			page.getByLabel(/^title$/i),
			...textLocators(page, SEL.titleField),
		], 30000)
		if (!titleEl) {
			await dumpDebug(page, 'pinterest-title-not-found')
			throw new Error('[pinterest] Could not find the title field. The pin builder layout may have changed.')
		}
		await typeHumanly(page, titleEl, String(title).slice(0, 100), { humanTyping: useHumanTyping, shouldAbort: shouldStopNow })

		// Description — optional in the UI, so a miss is a warning not a failure.
		if (String(description || '').trim()) {
			log.step(6, 'Filling description with natural human cadence...')
			const descEl = await findVisible(page, [
				...cssLocators(page, DOM.descriptionField),
				page.getByPlaceholder(/add a detailed description/i),
				page.getByPlaceholder(/describe your pin/i),
				page.getByLabel(/^description$/i),
				...textLocators(page, SEL.descriptionField),
			], 15000)
			if (descEl) {
				const safeDesc = enforceDescriptionLimit(description, 480)
				await typeHumanly(page, descEl, safeDesc, { humanTyping: useHumanTyping, shouldAbort: shouldStopNow })
				// Dismiss any trailing #hashtag autocomplete flyout so it cannot overlap the Board dropdown
				await page.keyboard.press('Escape').catch(() => {})
				await page.waitForTimeout(200).catch(() => {})
			} else {
				log.warn('Description field not found — publishing without a description.')
			}
		}

		// Destination link — genuinely optional on Pinterest.
		if (String(link || '').trim()) {
			log.step(6, 'Filling destination link...')
			const linkEl = await findVisible(page, [
				...cssLocators(page, DOM.linkField),
				page.getByPlaceholder(/add a link/i),
				page.getByPlaceholder(/add a destination link/i),
				page.getByLabel(/^link$/i),
				...textLocators(page, SEL.linkField),
			], 15000)
			if (linkEl) {
				await fillReliably(page, linkEl, link)
			} else {
				log.warn('Destination link field not found — publishing without a link.')
			}
		}

		// Step 7 — board selection (NO WRONG-BOARD FALLBACK)
		log.step(7, `Selecting target board: "${boardName}"...`)
		let boardResult = await selectBoard(page, boardName, { autoCreate: allowCreate, logger: log })
		if (!boardResult.ok) {
			await dumpDebug(page, 'pinterest-board-not-selected')
			throw new Error(`[pinterest] Board not found: "${boardName}" — ${boardResult.reason}`)
		}

		// Strict verification that the trigger displays the exact selected board
		const firstVerify = await verifyBoardSelected(page, boardResult.board)
		if (!firstVerify.verified) {
			log.warn(`[pinterest] Trigger showed "${firstVerify.actual || 'none'}", re-verifying selection for "${boardResult.board}"...`)
			boardResult = await selectBoard(page, boardName, { autoCreate: allowCreate, logger: log })
			const secondVerify = await verifyBoardSelected(page, boardResult.board)
			if (!boardResult.ok || !secondVerify.verified) {
				await dumpDebug(page, 'pinterest-board-not-selected')
				throw new Error(`[pinterest] Could not verify board selection for "${boardName}" (trigger showed "${secondVerify.actual || 'none'}").`)
			}
		}
		log.info(`✓ Board selected & verified: "${boardResult.board}"${boardResult.created ? ' (newly created)' : ''}`)

		// Expand "More options" accordion (reveals Tag Topics, Alt-Text, and AI disclosure)
		try {
			const more = await findVisible(page, cssLocators(page, DOM.moreOptionsButton), 3000)
			if (more) {
				const expanded = await more.getAttribute('aria-expanded').catch(() => null)
				if (expanded !== 'true') {
					await more.scrollIntoViewIfNeeded().catch(() => {})
					await more.click().catch(() => {})
					await page.waitForTimeout(600)
				}
			}
		} catch {}

		// Alt text (varied natural fallback — never generic cliché string)
		const fallbackAlts = [
			`Clear ${isVideo ? 'video clip' : 'photograph'} showcasing ${String(title || boardName || 'featured idea').trim().toLowerCase()} in natural lighting.`,
			`Visual view of ${String(title || boardName || 'featured idea').trim().toLowerCase()} styled cleanly for ${boardResult.board || 'everyday inspiration'}.`,
			`Crisp ${isVideo ? 'short video' : 'image'} illustrating ${String(title || boardName || 'featured idea').trim().toLowerCase()} with balanced everyday detail.`,
		]
		const effectiveAlt = String(altText || '').trim()
			|| fallbackAlts[Math.floor(Math.random() * fallbackAlts.length)]

		if (effectiveAlt && settings.defaultAltTextEnabled !== false) {
			log.step(7, 'Setting Alt Text with human typing cadence...')
			let altBound = false
			try {
				const altTrigger = await findVisible(page, [
					...cssLocators(page, DOM.altTextTrigger),
					page.getByRole('button', { name: /add alt text/i }),
					page.getByText(/^add alt text$/i),
				], 2500)
				if (altTrigger) {
					await altTrigger.scrollIntoViewIfNeeded().catch(() => {})
					await humanHover(page, altTrigger)
					await altTrigger.click().catch(() => {})
					await page.waitForTimeout(Math.floor(550 + Math.random() * 450))
				}
				const altField = await findVisible(page, [
					...cssLocators(page, DOM.altTextField),
					page.getByPlaceholder(/describe your pin's visual details/i),
					page.getByPlaceholder(/explain what people can see/i),
					page.getByPlaceholder(/add alt text/i),
					page.getByLabel(/alt text/i),
				], 5000)
				if (altField) {
					await altField.scrollIntoViewIfNeeded().catch(() => {})
					await typeHumanly(page, altField, effectiveAlt, { humanTyping: useHumanTyping, shouldAbort: shouldStopNow })
					await page.waitForTimeout(450)
					let boundVal = (await altField.inputValue().catch(() => '')) || (await altField.innerText().catch(() => ''))
					if (!boundVal || !boundVal.trim()) {
						await fillReliably(page, altField, effectiveAlt, { humanize: useHumanTyping })
						await page.waitForTimeout(350)
						boundVal = (await altField.inputValue().catch(() => '')) || (await altField.innerText().catch(() => ''))
					}
					if (boundVal && boundVal.trim().length > 0) {
						altBound = true
						log.info(`✓ [Alt Text] Alt text bound & verified (${effectiveAlt.length} chars).`)
					}
				}
			} catch (err) {
				log.warn(`[Alt Text] Error setting alt text: ${err.message}`)
			}

			if (!altBound) {
				log.warn('Alt text field was not present on this draft layout — continuing safely.')
			}
		}

		// Tag Topics — AUTHENTIC HUMAN PACE & CURATED PERMANENT + ENRICHED TOPICS (up to 5 exact/canonical matches)
		const rawTopicList = (Array.isArray(tagTopics) ? tagTopics : (typeof tagTopics === 'string' ? tagTopics.split(/[,;\n]+/) : []))
			.map(t => String(t).replace(/^#/, '').trim())
			.filter(Boolean)
		const targetTopicCap = Math.min(5, rawTopicList.length || 5)
		const candidateTopics = rawTopicList.slice(0, 6)
		const normTopicStr = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()

		const selectedTopics = []
		const skippedTopics = []

		if (candidateTopics.length > 0) {
			log.step(7, `Adding up to ${targetTopicCap} verified Tag Topics at natural human pace...`)
			try {
				const tagInput = await findVisible(page, cssLocators(page, DOM.tagTopicsInput), 4000)
				if (tagInput) {
					await tagInput.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'smooth' })).catch(() => {})
					await page.waitForTimeout(Math.floor(1100 + Math.random() * 1100))

					for (const topic of candidateTopics) {
						if (selectedTopics.length >= targetTopicCap) break
						if (browser._closedByUser || onStopCheck?.()) break
						try {
							// Human pause thinking of the next topic before touching the field
							await page.waitForTimeout(Math.floor(1100 + Math.random() * 1300))
							await humanHover(page, tagInput)
							await tagInput.click({ timeout: 3500 }).catch(() => {})
							await page.waitForTimeout(Math.floor(240 + Math.random() * 260))

							await page.keyboard.press('Control+A').catch(() => {})
							await page.waitForTimeout(Math.floor(90 + Math.random() * 110))
							await page.keyboard.press('Backspace').catch(() => {})
							await page.waitForTimeout(Math.floor(320 + Math.random() * 340))

							// Type each character with genuine human speed (95ms–210ms + word/thought pauses)
							for (const ch of Array.from(topic)) {
								let charDelay = Math.floor(95 + Math.random() * 115)
								if (ch === ' ') charDelay = Math.floor(185 + Math.random() * 150)
								else if (Math.random() < 0.09) charDelay = Math.floor(280 + Math.random() * 240)
								await page.keyboard.type(ch, { delay: charDelay })
							}

							// Wait for dropdown suggestions to load & visually scan the options like a real person
							await page.waitForTimeout(Math.floor(1750 + Math.random() * 1250))

							const suggestions = page.locator(cssList(DOM.tagTopicSuggestions))
							const count = await suggestions.count().catch(() => 0)
							let matched = false
							const wantedNorm = normTopicStr(topic)

							// Pass 1: exact case-insensitive match; Pass 2: apostrophe/singular-plural canonical match
							let winningIdx = -1
							let winningText = ''
							for (let sIdx = 0; sIdx < Math.min(count, 15); sIdx++) {
								const opt = suggestions.nth(sIdx)
								const rawText = ((await opt.innerText().catch(() => '')) || (await opt.textContent().catch(() => ''))).trim()
								const sugText = rawText.split('\n')[0].trim()
								if (!sugText) continue
								if (sugText.toLowerCase() === topic.toLowerCase()) {
									winningIdx = sIdx
									winningText = sugText
									break
								}
								const sugNorm = normTopicStr(sugText)
								if (winningIdx === -1 && (sugNorm === wantedNorm || sugNorm === `${wantedNorm}s` || `${sugNorm}s` === wantedNorm)) {
									winningIdx = sIdx
									winningText = sugText
								}
							}

							if (winningIdx >= 0) {
								const opt = suggestions.nth(winningIdx)
								await opt.scrollIntoViewIfNeeded().catch(() => {})
								await page.waitForTimeout(Math.floor(260 + Math.random() * 260))
								await humanHover(page, opt)
								await page.waitForTimeout(Math.floor(420 + Math.random() * 520))
								await opt.click({ timeout: 4000 }).catch(async () => {
									await opt.click({ force: true, timeout: 2000 }).catch(() => {})
								})
								matched = true
								selectedTopics.push(winningText)
								log.info(`[Tag Topics] Naturally selected topic (${selectedTopics.length}/${targetTopicCap}): "${winningText}"`)
								await page.waitForTimeout(Math.floor(1850 + Math.random() * 1650))
							}

							if (!matched) {
								await page.waitForTimeout(Math.floor(550 + Math.random() * 450))
								await page.keyboard.press('Control+A').catch(() => {})
								await page.waitForTimeout(100)
								await page.keyboard.press('Backspace').catch(() => {})
								await tagInput.press('Escape').catch(() => {})
								skippedTopics.push(topic)
								log.info(`[Tag Topics] No exact Pinterest suggestion for "${topic}" — skipped cleanly.`)
								await page.waitForTimeout(Math.floor(750 + Math.random() * 550))
							}
						} catch (topicErr) {
							skippedTopics.push(topic)
							log.info(`[Tag Topics] Skipped topic "${topic}" (${topicErr.message}).`)
						}
					}
				} else {
					log.info('[Tag Topics] Tag topics input not found in current view.')
				}
			} catch (err) {
				log.warn(`[Tag Topics] Error evaluating tag topics: ${err.message}`)
			}
			log.info(`[Tag Topics] Run log: ${selectedTopics.length} selected (${selectedTopics.join(', ') || 'none'}), ${skippedTopics.length} skipped.`)
		}

		// "Mark as AI-generated content" toggle (Official Pinterest AI Label) — VERIFIED
		let aiDisclosureVerified = false
		if (shouldMarkAi) {
			log.step(7, 'Verifying Pinterest AI-generated disclosure toggle...')
			try {
				const aiToggle = await findVisible(page, [
					...cssLocators(page, DOM.aiDisclosure),
					page.getByLabel(/ai-generated|created using ai|labeled as ai|show that this pin was made using generative ai/i),
					page.locator('[role="switch"][aria-label*="ai" i]'),
					page.locator('label:has-text("AI-generated") input'),
				], 4000)
				if (aiToggle) {
					let isChecked = await aiToggle.isChecked().catch(async () => {
						const ariaChecked = await aiToggle.getAttribute('aria-checked').catch(() => null)
						return ariaChecked === 'true'
					})
					if (!isChecked) {
						await aiToggle.click({ force: true }).catch(() => {})
						await page.waitForTimeout(500)
						isChecked = await aiToggle.isChecked().catch(async () => {
							const ariaChecked = await aiToggle.getAttribute('aria-checked').catch(() => null)
							return ariaChecked === 'true'
						})
						if (!isChecked) {
							const labelEl = page.locator('[data-test-id="ai-disclosure-switch"] label, [data-test-id="ai-disclosure-switch"]').first()
							if (await labelEl.isVisible().catch(() => false)) {
								await labelEl.click({ force: true }).catch(() => {})
								await page.waitForTimeout(500)
								isChecked = await aiToggle.isChecked().catch(async () => {
									const ariaChecked = await aiToggle.getAttribute('aria-checked').catch(() => null)
									return ariaChecked === 'true'
								})
							}
						}
					}
					if (isChecked) {
						aiDisclosureVerified = true
						log.info('✓ Pinterest AI disclosure verified ACTIVE (Marked as AI-generated).')
					} else {
						log.warn('[AI Disclosure] Toggle could not be verified as active.')
						if (isStrictAi) {
							await dumpDebug(page, 'pinterest-ai-disclosure-unverified')
							throw new Error('[pinterest] AI disclosure switch could not be verified as active (strict mode).')
						}
					}
				} else {
					log.warn('[AI Disclosure] Switch not found in current view.')
					if (isStrictAi) {
						await dumpDebug(page, 'pinterest-ai-disclosure-not-found')
						throw new Error('[pinterest] AI disclosure switch not found on pin builder (strict mode).')
					}
				}
			} catch (err) {
				if (isStrictAi && err.message.startsWith('[pinterest]')) throw err
				log.warn('Could not toggle or verify the AI label: ' + err.message)
				if (isStrictAi) throw err
			}
		}

		// Scroll back to top of Pin Builder so Title, Board, Preview, and Publish button are all in view
		await page.locator('#storyboard-selector-title, [data-test-id="storyboard-title-field-container"]').first().scrollIntoViewIfNeeded().catch(() => {})
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' })).catch(() => {})
		await page.waitForTimeout(400)

		// Pre-Publish Board Lock Check: Guarantee the board is still selected after all field edits
		const prePublishBoardCheck = await verifyBoardSelected(page, boardResult.board)
		if (!prePublishBoardCheck.verified) {
			log.warn(`[pinterest] Board shifted after edits ("${prePublishBoardCheck.actual || 'none'}") — re-locking "${boardResult.board}" before publish...`)
			const relock = await selectBoard(page, boardResult.board, { autoCreate: false, logger: log })
			if (!relock.ok) {
				await dumpDebug(page, 'pinterest-board-not-selected')
				throw new Error(`[pinterest] Board "${boardResult.board}" did not stay locked before publish.`)
			}
			await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' })).catch(() => {})
			await page.waitForTimeout(400)
		}

		// Wait for Pinterest's Storyboard draft auto-save ("Changes stored!" / [data-test-id="saving-status-saved"])
		// so the server has committed the selected board, title, description, link, and alt text before publishing.
		await page.locator('[data-test-id="saving-status-saved"]').first()
			.waitFor({ state: 'visible', timeout: 6000 })
			.catch(() => {})

		// Step 8 — publish button must be enabled
		log.step(8, 'Waiting for publish button to be enabled...')
		const publishBtn = await findVisible(page, [
			page.locator('[data-test-id="storyboard-creation-nav-done"] button'),
			page.locator('[data-test-id="storyboard-creation-nav-done"]'),
			page.getByRole('button', { name: /^publish$/i }),
			page.getByRole('button', { name: /^save$/i }),
			...cssLocators(page, DOM.publishButton),
			...textLocators(page, SEL.publishButton),
		], 25000)
		if (!publishBtn) {
			await dumpDebug(page, 'pinterest-publish-btn-not-found')
			throw new Error('[pinterest] Could not find the Publish button.')
		}
		await waitForEnabled(page, publishBtn, isVideo ? 90000 : 45000, shouldStopNow)
		const btnText = (await publishBtn.innerText().catch(() => '')) || 'Publish'
		log.info(`Publish button verified: "${btnText.trim()}"`)

		// Step 9 — dry run stops here
		if (dryRun) {
			log.info('DRY-RUN mode — skipping publish click.')
			log.info('Payload:', {
				board: boardResult.board,
				title,
				hasDescription: !!description,
				hasLink: !!link,
				altTextSet: !!effectiveAlt,
				aiDisclosureVerified,
				tagTopicsSelected: selectedTopics,
				tagTopicsSkipped: skippedTopics,
				media: path.basename(absoluteMedia),
			})
			const base = await dumpDebug(page, 'pinterest-dryrun')
			artifacts.push(`${base}.png`, `${base}.html`)
			return {
				ok: true, published: false, pinUrl: null,
				board: boardResult.board, boardCreated: boardResult.created,
				aiDisclosureVerified,
				tagTopics: { selected: selectedTopics, skipped: skippedTopics },
				reason: 'dry-run', artifacts,
			}
		}

		// Human review pause before committing.
		const minSec = Number.isInteger(settings.clickDelayMin) ? settings.clickDelayMin : 4
		const maxSec = Number.isInteger(settings.clickDelayMax) ? settings.clickDelayMax : 6
		const low = Math.min(minSec, maxSec)
		const high = Math.max(minSec, maxSec)
		const reviewSec = Math.floor(Math.random() * (high - low + 1)) + low
		log.info(`Human delay: Waiting ${reviewSec}s review delay before clicking Publish...`)
		await page.waitForTimeout(reviewSec * 1000)

		// Step 10 — publish and confirm concurrently (POST response + live toast link + URL redirect + Storyboard reset)
		log.step(10, `Clicking "${btnText.trim()}" button and waiting for Pinterest server confirmation...`)
		let networkPinUrl = null
		let apiRejectionError = null

		const extractPinIdFromPayload = (obj, depth = 0) => {
			if (!obj || typeof obj !== 'object' || depth > 5) return null
			for (const k of ['id', 'pin_id', 'pinId', 'entityId']) {
				const v = obj[k]
				if ((typeof v === 'string' || typeof v === 'number') && /^\d{15,22}$/.test(String(v))) {
					return String(v)
				}
			}
			for (const key of ['resource_response', 'data', 'pin', 'story_pin', 'result', 'v3PublishScheduledPin', 'createStoryPin', 'publishStoryPin']) {
				if (obj[key] && typeof obj[key] === 'object') {
					const found = extractPinIdFromPayload(obj[key], depth + 1)
					if (found) return found
				}
			}
			return null
		}

		const responseHandler = async (resp) => {
			try {
				if (resp.request().method() !== 'POST') return
				const u = resp.url()
				if (!/StoryPinResource\/create|PinResource\/create|PinCreate|Storyboard|BulkPinCreate|resource\/.*Pin|\/_\/graphql\//i.test(u)) return
				// Ignore routine draft autosave calls before publish finishes unless they carry a created pin ID or error
				if (/DraftResource\/update/i.test(u)) return
				const body = await resp.json().catch(() => null)
				if (!body) return
				const apiError = body?.resource_response?.error
				if (apiError && /PinResource\/create|StoryPinResource\/create|PinCreate/i.test(u)) {
					apiRejectionError = new Error(`[pinterest] Pin rejected by Pinterest: ${apiError.message || JSON.stringify(apiError).slice(0, 160)}`)
					return
				}
				const pinId = extractPinIdFromPayload(body)
				if (pinId && !networkPinUrl) {
					networkPinUrl = `https://www.pinterest.com/pin/${pinId}/`
				}
			} catch {}
		}

		page.on('response', responseHandler)
		let pinUrl = null
		let toast = null
		try {
			await publishBtn.scrollIntoViewIfNeeded().catch(() => {})
			await page.waitForTimeout(400)
			try {
				onPublishClick?.()
				await publishBtn.click({ timeout: 12000 })
			} catch (clickErr) {
				log.warn(`Standard click on Publish button failed (${clickErr.message}) — attempting forced click...`)
				onPublishClick?.()
				await publishBtn.click({ force: true, timeout: 8000 }).catch(async () => {
					await publishBtn.evaluate(el => el.click()).catch(() => {})
				})
			}

			const confirmDeadline = Date.now() + (isVideo ? 40000 : 26000)
			let inPlaceConfirmedAt = 0

			while (Date.now() < confirmDeadline && !shouldStopNow()) {
				if (apiRejectionError) throw apiRejectionError

				if (networkPinUrl) {
					pinUrl = networkPinUrl
					log.info(`✓ Pin confirmed by Pinterest server! URL: ${pinUrl}`)
					break
				}

				const curUrlMatch = page.url().match(/\/pin\/(\d{12,24})/)
				if (curUrlMatch) {
					pinUrl = `https://www.pinterest.com/pin/${curUrlMatch[1]}/`
					log.info(`✓ Pin confirmed by page redirect: ${pinUrl}`)
					break
				}

				// Check live toast / banner link ("See your Pin" / "/pin/<id>/") outside the drafts sidebar!
				const domState = await page.evaluate(() => {
					const sidebar = document.querySelector('[data-test-id="storyboard-drafts-sidebar"]')
					const inSidebar = el => Boolean(sidebar && sidebar.contains(el))
					const isVis = el => {
						if (!el || inSidebar(el)) return false
						const r = el.getBoundingClientRect()
						return r.width > 4 && r.height > 4
					}
					for (const a of document.querySelectorAll('a[href*="/pin/"]')) {
						if (!isVis(a)) continue
						const href = a.getAttribute('href') || ''
						const m = href.match(/\/pin\/(\d{12,24})/)
						if (m) return { pinId: m[1], inPlace: true }
					}
					const createdEl = document.querySelector('[data-test-id="saving-status-created"]')
					const doneBtn = document.querySelector('[data-test-id="storyboard-creation-nav-done"]')
					const uploadBox = document.querySelector('[data-test-id="storyboard-draft-upload-container"]')
					const createdVisible = createdEl ? isVis(createdEl) : false
					const publishGone = !doneBtn || !isVis(doneBtn)
					const uploadReturned = uploadBox ? isVis(uploadBox) : false
					let toastMatched = false
					for (const el of document.querySelectorAll('[role="status"], [role="alert"], [data-test-id*="toast" i]')) {
						if (!isVis(el)) continue
						const t = (el.innerText || el.textContent || '').trim()
						if (/published|saved to|pin created|your pin has been/i.test(t)) {
							toastMatched = true
							break
						}
					}
					return {
						pinId: null,
						inPlace: Boolean(createdVisible || toastMatched || (publishGone && uploadReturned)),
					}
				}).catch(() => ({ pinId: null, inPlace: false }))

				if (domState.pinId) {
					pinUrl = `https://www.pinterest.com/pin/${domState.pinId}/`
					log.info(`✓ Pin confirmed by live toast link: ${pinUrl}`)
					break
				}

				if (domState.inPlace) {
					if (!inPlaceConfirmedAt) {
						inPlaceConfirmedAt = Date.now()
					} else if (Date.now() - inPlaceConfirmedAt >= 2400) {
						toast = true
						log.info('✓ Pin confirmed by Pinterest Storyboard created status / canvas reset!')
						break
					}
				}

				await page.waitForTimeout(450)
			}

			if (!pinUrl && inPlaceConfirmedAt) {
				toast = true
				log.info('✓ Pin confirmed by Pinterest Storyboard created status / canvas reset!')
			}
		} finally {
			page.off('response', responseHandler)
		}

		if (!pinUrl && !toast) {
			await dumpDebug(page, 'pinterest-unverified')
			throw new Error('[pinterest] Pin creation could not be verified — no confirmation received from Pinterest.')
		}

		const confirmedPayload = {
			ok: true,
			published: true,
			pinUrl,
			board: boardResult.board,
			boardCreated: boardResult.created,
			reason: 'published',
			artifacts,
		}
		onPublishConfirmed?.(confirmedPayload)
		log.info(`Pin published successfully! (${pinUrl || 'confirmed by toast'})`)

		// Step 11: Post-Publish Dwell & Organic Cool-Down (100% isolated so a published pin is NEVER lost!)
		try {
			if (shouldCooldown && !dryRun && !shouldStopNow()) {
				const totalDwell = Math.max(14, cooldownSec + Math.floor(Math.random() * 11) - 4)
				const admireMs = Math.floor(5000 + Math.random() * 3000)
				log.step(11, `Post-Publish Cool-Down (${totalDwell}s): Letting Pinterest analytics settle & admiring published pin...`)
				await page.waitForTimeout(admireMs).catch(() => {})

				if (pinUrl && !page.url().includes('/pin/') && !shouldStopNow()) {
					await page.goto(pinUrl, { timeout: 20000, waitUntil: 'domcontentloaded' }).catch(() => {})
					await page.waitForTimeout(Math.floor(3500 + Math.random() * 2500)).catch(() => {})
				}
				const feedSec = Math.max(10, totalDwell - Math.round(admireMs / 1000) - 5)
				if (!shouldStopNow()) {
					await performOrganicBrowsing(page, {
						durationSeconds: feedSec,
						log,
						keywords: boardResult.board || boardName || '',
						slot: slotNum,
						onStopCheck: shouldStopNow,
					}).catch(() => {})
				}
			} else if (!shouldStopNow()) {
				await page.waitForTimeout(Math.floor(4500 + Math.random() * 2500)).catch(() => {})
			}
		} catch (coolErr) {
			log.warn(`Post-publish dwell notice (pin already published safely): ${coolErr.message}`)
		}

		return {
			ok: true,
			published: true,
			pinUrl,
			board: boardResult.board,
			boardCreated: boardResult.created,
			reason: 'published',
			artifacts,
		}
	} catch (err) {
		if (onStopCheck?.() || String(err?.message || '').includes('RUN_STOPPED')) {
			throw new Error('RUN_STOPPED — Pin creation stopped.')
		}
		if (isClosedByUserError(err, browser)) {
			throw new Error('BROWSER_CLOSED_BY_USER — Browser window was closed manually.')
		}
		try {
			const base = await dumpDebug(page, 'pinterest-error')
			artifacts.push(`${base}.png`, `${base}.html`)
		} catch {
			// page already closed
		}
		throw err
	} finally {
		managed?.unregister?.()
		// Saves a refreshed good session, or marks the file expired if Pinterest logged us out.
		if (context) await saveSessionSafely(context, authFile).catch(() => {})
		await context?.close().catch(() => {})
		await browser.close().catch(() => {})
	}
}

// ──────────────────────────────────────────────
// CLI block
// ──────────────────────────────────────────────

if (process.argv[1] === (await import('node:url')).fileURLToPath(import.meta.url)) {
	const args = Object.fromEntries(
		process.argv.slice(2).map((a) => {
			const [k, v] = a.replace(/^--/, '').split('=')
			return [k, v ?? true]
		}),
	)

	const required = ['board', 'title', 'media']
	const missing = required.filter((k) => !args[k])
	if (missing.length) {
		console.error(`Missing required flags: ${missing.map((k) => '--' + k).join(', ')}`)
		console.error(
			'\nExample:\n' +
			'  node src/platforms/pinterest/create-pin.js \\\n' +
			'    --board="Small Space Ideas" \\\n' +
			'    --title="My Pin Title" \\\n' +
			'    --description="My pin description" \\\n' +
			'    --link="https://example.com" \\\n' +
			'    --media="./media/image.png" \\\n' +
			'    --dry-run',
		)
		process.exit(1)
	}

	const result = await createPin({
		boardName: args.board,
		title: args.title,
		description: args.description ?? '',
		link: args.link ?? '',
		mediaPath: args.media,
		altText: args.alt ?? args.altText ?? '',
		tagTopics: args.topics ? String(args.topics).split(',') : (args['tag-topics'] ? String(args['tag-topics']).split(',') : []),
		prePostWarmup: (args.warmup === false || args.warmup === 'false' || args['no-warmup']) ? false : null,
		authFile: args.slot ? authFileFor('pinterest', Number(args.slot)) : null,
		dryRun: args['dry-run'] === true || args['dry-run'] === 'true',
		headless: args.headless === true || args.headless === 'true',
	})

	console.log('\nResult:', JSON.stringify(result, null, 2))
}
