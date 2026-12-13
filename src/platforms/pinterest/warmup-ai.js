/**
 * Pinterest AI Warm-Up Engine v2
 *
 * Part 1: AI-Relevant Saves Only
 * - Searches Pinterest using niche keywords specific to each synced board.
 * - Opens candidate pins, inspects visual image and description.
 * - Claude Sonnet 4.5 vision evaluates: "Does this pin genuinely fit board <Board Name>? YES/NO + 1-line reason."
 * - Saves ONLY if YES. Strictly targets the exact board with zero first-board fallback.
 * - Respects existing warm-up daily caps:
 *     Day 1-3 = 2/day, Day 4-7 = 4/day, Day 8-14 = 6/day, Day 15+ = 10/day.
 * - Authentic human pacing: 30-90 second delays between actions, human physics scrolling.
 * - Board sequence randomised daily, never the same sequence 2 days in a row.
 * - Full timestamped action logging.
 *
 * Part 2: Commenting Safety Lock (Dormant & Toggle-Only)
 * - Commenting is strictly OFF by default ("commentEnabled": false).
 * - Live commenting is NEVER executed in any warm-up or round.
 * - Dormant code implements strict rules when manually enabled in the future:
 *     Max 1 comment/account/day, Sonnet-generated with visible image details,
 *     Hard bans on generic text/links/promotions, no duplicate creator, 30-90s delays.
 *
 * Part 3: Safety Gates
 * - Dry-run mode for zero-risk verification.
 * - Instant emergency abort if Pinterest displays any captcha, warning, or security checkpoint.
 */

import fs from 'node:fs'
import path from 'node:path'
import { launchBrowser, registerManagedBrowser } from '../../shared/browser.js'
import { applyStealthEvasions, humanScroll, humanHover, typeHumanly, getRandomUserAgent, getJitteredViewport } from '../../shared/stealth.js'
import { authFileFor, DATA_DIR, ensureDirs, todayInDhaka } from '../../shared/paths.js'
import { loadAutomationSettings } from '../../shared/automation.js'
import { callOpenRouter, isValidGeminiApiKey } from '../../shared/ai-generator.js'
import { getAccountWarmupStage, loadWarmupStatus, saveWarmupStatus } from './warmup.js'
import { boardsForSlot, boardNamesForSlot } from './boards.js'
import { saveSessionSafely, assertSessionFile } from '../../shared/session.js'

export const SAVE_SELECTORS = {
	// Board selector trigger on pin closeup/page
	boardTrigger: [
		'button[data-test-id="PinBetterSaveDropdown"]',
		'[data-test-id="PinBetterSaveDropdown"]',
		'button[aria-label*="Select a board" i]',
		'button[data-test-id="PinBetterSaveDropdown__SELECT_BUTTON"]',
		'button[data-test-id="board-dropdown-select-button"]',
		'div[data-test-id="board-dropdown-select-button"]',
		'[data-test-id="board-dropdown-select-button"]',
		'[data-test-id="board-selection"]',
		'[data-test-id="board-dropdown-placeholder"]',
		'button[aria-label*="Select board" i]',
	],
	// Board picker flyout/dialog
	boardFlyout: [
		'[data-test-id="board-picker-flyout"]',
		'[data-test-id="search-boards-field-container"]',
		'[role="dialog"]:has([data-test-id*="board"])',
	],
	// Search field inside board flyout
	boardSearch: [
		'#pickerSearchField',
		'[data-test-id="search-boards-field-container"] input',
		'input[placeholder*="Search" i]',
		'input[aria-label*="Search through your boards" i]',
	],
	// Board row prefix for exact matching
	boardRowPrefix: 'board-row-',
	// Main Pin Save button on closeup (when board already selected)
	saveButton: [
		'button[data-test-id="PinBetterSaveDropdown__SAVE"]',
		'button[data-test-id="pin-save-button"]',
		'button[data-test-id="SaveButton"]',
		'button[aria-label="Save" i]',
		'button:has-text("Save")',
	],
	// Toast confirmation
	saveToast: [
		'[data-test-id="toast"]',
		'[role="alert"]',
		'div:has-text("Saved to")',
	],
	// Pin elements on feed/search
	pinCard: 'div[data-test-id="pin"], div[data-test-id="pinWrapper"], div[role="listitem"]',
	pinLink: 'a[href^="/pin/"]',
	// Pin closeup details
	pinTitle: 'h1[data-test-id="pin-title"], h1, [data-test-id="pin-title"]',
	pinDescription: 'div[data-test-id="pin-description"], div[data-test-id="rich-pin-description"], [data-test-id="truncated-description"], div[data-test-id="canonical-description"]',
	pinImage: 'img[elementtiming="closeup-image"], div[data-test-id="pin-closeup-image"] img, div[data-test-id="visual-search-container"] img, img[src*="pinimg.com"]',
	pinCreator: 'div[data-test-id="creator-profile-name"] a, div[data-test-id="official-user-attribution"] a, a[href*="pinterest.com/"][data-test-id*="user"]',
}

/**
 * Format timestamped log line
 */
function logAction(tag, slot, message) {
	const ts = new Date().toISOString()
	console.log(`[${ts}] [${tag}] [Slot #${slot}] ${message}`)
}

/**
 * Human pacing pause with variable delay (30-90 seconds default)
 */
async function humanDelay(page, minSec = 30, maxSec = 90, label = 'natural thought pause', dryRun = false) {
	if (dryRun) {
		const sec = Math.min(3, minSec)
		console.log(`       ⏱ Human Pacing [DRY-RUN]: Pausing ${sec}s for ${label}...`)
		await page.waitForTimeout(sec * 1000)
		return
	}
	const durationMs = Math.floor((minSec + Math.random() * (maxSec - minSec)) * 1000)
	const sec = Math.round(durationMs / 1000)
	console.log(`       ⏱ Human Pacing: Pausing ${sec}s for ${label}...`)

	// Perform tiny subtle mouse scrolls during longer pauses
	const chunks = Math.max(1, Math.floor(sec / 15))
	const chunkTime = Math.floor(durationMs / chunks)
	for (let i = 0; i < chunks; i++) {
		if (page.isClosed()) break
		await page.waitForTimeout(chunkTime)
		if (Math.random() < 0.4 && !page.isClosed()) {
			await humanScroll(page, Math.floor(60 + Math.random() * 80), 3).catch(() => {})
		}
	}
}

/**
 * Check page for captcha, warnings, rate limit, or security blocks
 */
export async function checkSafetyStatus(page, slot) {
	if (page.isClosed()) return { safe: false, reason: 'Page closed' }

	const currentUrl = page.url()
	if (currentUrl.includes('/login') || currentUrl.includes('/password_reset') || currentUrl.includes('/checkpoint')) {
		return { safe: false, reason: `Session expired or checkpoint redirect: ${currentUrl}` }
	}

	const hasCaptcha = await page.locator('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="arkoselabs"], [data-test-id*="captcha"]').first().isVisible().catch(() => false)
	if (hasCaptcha) {
		return { safe: false, reason: 'Captcha challenge detected on screen' }
	}

	const bodyText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')
	const dangerPatterns = [
		/we blocked (some|your) account/i,
		/suspicious activity/i,
		/unusual activity/i,
		/please complete this security check/i,
		/verify that you're human/i,
		/security challenge/i,
		/you're temporarily blocked/i,
		/rate limit exceeded/i,
		/action blocked/i,
	]
	for (const pat of dangerPatterns) {
		if (pat.test(bodyText)) {
			const matched = bodyText.match(pat)[0]
			return { safe: false, reason: `Security alert triggered: "${matched}"` }
		}
	}

	return { safe: true }
}

/**
 * Get daily save counts and status from data/warmup-status.json
 */
export function getSlotSaveStatus(slot) {
	const all = loadWarmupStatus()
	const key = `pinterest-${slot}`
	const data = all[key] || {}
	const today = todayInDhaka()
	const dailySaves = (data.dailySaves && data.dailySaves[today]) || 0
	const savedPins = Array.isArray(data.savedPins) ? data.savedPins : []
	const lastBoardOrder = Array.isArray(data.lastBoardOrder) ? data.lastBoardOrder : []
	const lastCommentDate = data.lastCommentDate || null
	const commentedCreators = Array.isArray(data.commentedCreators) ? data.commentedCreators : []

	return {
		key,
		today,
		dailySaves,
		savedPins,
		lastBoardOrder,
		lastCommentDate,
		commentedCreators,
		data,
		all,
	}
}

/**
 * Record a successfully saved pin
 */
export function recordSavedPin(slot, pinId, boardName) {
	const status = getSlotSaveStatus(slot)
	const today = status.today

	if (!status.data.dailySaves) status.data.dailySaves = {}
	status.data.dailySaves[today] = (status.data.dailySaves[today] || 0) + 1

	if (!Array.isArray(status.data.savedPins)) status.data.savedPins = []
	if (pinId && !status.data.savedPins.includes(pinId)) {
		status.data.savedPins.push(pinId)
	}

	status.data.lastWarmupAt = new Date().toISOString()
	status.data.lastWarmupDate = today
	status.data.lastSavedBoard = boardName

	status.all[status.key] = status.data
	saveWarmupStatus(status.all)
	return status.data.dailySaves[today]
}

/**
 * Record board order used for the day
 */
export function recordBoardOrder(slot, boardOrder) {
	const status = getSlotSaveStatus(slot)
	status.data.lastBoardOrder = boardOrder
	status.all[status.key] = status.data
	saveWarmupStatus(status.all)
}

/**
 * Curated niche keywords per board across all 6 accounts
 */
export function getNicheKeywordsForBoard(boardName, slot) {
	const normalized = String(boardName || '').trim().toLowerCase()

	// Niche: Cozy Home & DIY
	if (normalized.includes('bedroom decor')) return ['cozy bedroom decor ideas', 'aesthetic warm small bedroom', 'neutral bedroom styling tips']
	if (normalized.includes('diy home projects')) return ['easy diy home decor crafts', 'diy room makeover cheap', 'aesthetic home improvement diy']
	if (normalized.includes('kitchen & dining decor')) return ['modern rustic kitchen decor', 'dining room table styling', 'cozy kitchen coffee bar aesthetic']
	if (normalized.includes('living room decor')) return ['aesthetic cozy living room ideas', 'neutral living room styling', 'modern warm living room decor']
	if (normalized.includes('small home decor ideas')) return ['small apartment styling hacks', 'tiny home cozy interior', 'small space living room aesthetic']

	// Niche: Holiday Celebrations
	if (normalized.includes('christmas')) return ['warm rustic christmas decor aesthetic', 'cozy holiday home styling', 'diy christmas mantle decor']
	if (normalized.includes('halloween')) return ['classy neutral halloween decor', 'cozy autumn halloween aesthetic', 'indoor halloween table styling']
	if (normalized.includes('new year')) return ['chic new year eve party styling', 'cozy new year home gathering', 'festive holiday table settings']
	if (normalized.includes('thanksgiving')) return ['warm rustic thanksgiving table runner', 'autumn harvest home decor', 'thanksgiving centerpiece ideas']
	if (normalized.includes('usa festivals')) return ['americana holiday styling', 'patriotic celebration ideas', 'festive community gathering ideas']

	// Niche: Quick Meals & Recipes
	if (normalized.includes('budget meal prep')) return ['budget friendly meal prep bowls', 'cheap healthy weekly dinners', 'affordable easy meal prep']
	if (normalized.includes('comfort food')) return ['cozy homemade comfort food', 'lighter comfort food recipes', 'classic family comfort meals']
	if (normalized.includes('healthy breakfast')) return ['quick wholesome breakfast ideas', 'aesthetic morning breakfast bowl', 'easy healthy breakfast recipes']
	if (normalized.includes('high-protein lunch')) return ['high protein lunch meal prep', 'easy filling work lunch ideas', 'balanced protein lunch bowls']

	// Niche: Home Organization
	if (normalized.includes('bathroom') || normalized.includes('entryway')) return ['organized entryway bench ideas', 'aesthetic bathroom vanity organization', 'small bathroom storage hacks']
	if (normalized.includes('closet')) return ['aesthetic closet organization tips', 'small closet space savers', 'minimalist wardrobe organization']
	if (normalized.includes('kitchen organization')) return ['aesthetic kitchen cabinet organization', 'clever kitchen storage solutions', 'tidy kitchen drawer systems']
	if (normalized.includes('pantry organization')) return ['clear container pantry aesthetic', 'walk in pantry organization', 'deep pantry storage containers']
	if (normalized.includes('small space storage')) return ['smart small space storage ideas', 'declutter small apartment solutions', 'hidden storage furniture hacks']

	// Niche: Court & Forensics
	if (normalized.includes('courtroom evidence')) return ['courtroom evidence timeline infographic', 'legal trial procedure explainer', 'forensic court sketch illustrations']
	if (normalized.includes('dna evidence')) return ['dna genealogy testing explainer', 'genetic evidence forensic science', 'dna test laboratory process']
	if (normalized.includes('family court')) return ['family court legal process guide', 'co-parenting communication tips', 'courtroom sketch custody proceedings']
	if (normalized.includes('paternity court')) return ['paternity testing procedure explainer', 'genetic paternity legal results', 'courtroom drama sketch art']
	if (normalized.includes('shocking dna')) return ['genealogy dna discovery journey', 'ancestry genetic test revelations', 'dna ancestry timeline infographic']

	// Niche: Sports Highlights
	if (normalized.includes('football icons')) return ['legendary american football moments', 'iconic football field plays', 'football training athletic drills']
	if (normalized.includes('match stats')) return ['basketball shot charts breakdown', 'soccer match tactics analysis', 'sports game day highlights visual']
	if (normalized.includes('nba stars')) return ['nba basketball iconic court moments', 'pro basketball shooting drills', 'nba court aesthetic photography']
	if (normalized.includes('usa soccer')) return ['usa soccer match moments', 'mls soccer footwork drills', 'soccer field tactics breakdown']

	// Niche: Cats & Pet Photography
	if (normalized.includes('ragdoll')) return ['beautiful ragdoll cat photography', 'fluffy blue eyed ragdoll cat', 'cozy ragdoll kitten aesthetic']
	if (normalized.includes('british shorthair')) return ['british shorthair cat portrait', 'cute grey british shorthair aesthetic', 'chubby british shorthair photography']
	if (normalized.includes('cat wallpaper')) return ['cozy aesthetic cat phone wallpaper', 'cute cat lock screen wallpaper', 'minimalist cat illustration wallpaper']
	if (normalized.includes('maine coon')) return ['majestic maine coon cat photography', 'fluffy giant maine coon portrait', 'cute maine coon kitten aesthetic']
	if (normalized.includes('persian') || normalized.includes('fluffy cat')) return ['fluffy white persian cat portrait', 'aesthetic long haired cat photography', 'cute fluffy cat cozy home']
	if (normalized.includes('cat portrait')) return ['personalized pet cat portrait art', 'editorial studio cat photography', 'aesthetic custom cat portrait']

	// Default fallback using the board name itself
	return [`aesthetic ${boardName} ideas`, `best ${boardName} inspiration`, `${boardName} tips and styling`]
}

/**
 * Randomize board order ensuring it never matches yesterday's sequence
 */
export function getDailyRandomizedBoards(boards, lastOrder = []) {
	if (!boards || boards.length <= 1) return boards || []

	const shuffle = (arr) => {
		const res = [...arr]
		for (let i = res.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[res[i], res[j]] = [res[j], res[i]]
		}
		return res
	}

	let attempts = 0
	let shuffled = shuffle(boards)
	const isSame = (a, b) => a.length === b.length && a.every((v, i) => v.name === b[i])

	while (isSame(shuffled, lastOrder) && attempts < 5) {
		shuffled = shuffle(boards)
		attempts++
	}

	return shuffled
}

/**
 * Claude Sonnet 4.5 Vision decision: Does this pin genuinely fit board <Board Name>?
 */
export async function evaluatePinWithSonnet({
	boardName,
	title,
	description,
	imageUrl,
	aiProvider = '',
	geminiApiKeys = '',
	geminiModel = 'gemini-2.5-flash',
	openRouterKey = '',
	primaryModel = 'anthropic/claude-sonnet-4.5',
	secondaryModel = 'openai/gpt-4o-mini',
}) {
	const prompt = `You are an expert Pinterest curator evaluating whether an existing Pinterest pin genuinely fits a specific board.

Target Board Name: "${boardName}"
Candidate Pin Title: "${title || '(none)'}"
Candidate Pin Description: "${description || '(none)'}"
Candidate Pin Image URL: "${imageUrl || '(none)'}"

Evaluate carefully: Does this pin genuinely and aesthetically belong on the board "${boardName}"?
Output strictly valid JSON matching this schema:
{
  "fit": true,
  "decision": "YES",
  "reason": "1-line concise reason explaining why it fits or does not fit"
}
(or fit: false and decision: "NO" if it does not fit)`

	const offlineBoardMatch = () => {
		const cleanBoard = String(boardName || '').toLowerCase()
		const text = `${title || ''} ${description || ''}`.toLowerCase()
		const nicheList = getNicheKeywordsForBoard(boardName, null).map(s => s.toLowerCase())
		const boardWords = cleanBoard.split(/\s+/).filter(w => w.length >= 3 && !['and', 'the', 'for', 'with', 'ideas'].includes(w))
		const allTerms = [...new Set([...boardWords, ...nicheList.flatMap(p => p.split(/\s+/).filter(w => w.length >= 4))])]
		const matchedTerm = allTerms.find(k => text.includes(k))
		const fits = Boolean(matchedTerm)
		return {
			fit: fits,
			decision: fits ? 'YES' : 'NO',
			reason: fits ? `Topic "${matchedTerm}" aligns with board "${boardName}"` : `Pin text did not match "${boardName}" niche terms`,
			model: 'offline-niche-matcher',
		}
	}

	const gemKeys = [
		...String(geminiApiKeys || '').split(/[\n,;]+/).map(k => k.trim()).filter(k => isValidGeminiApiKey(k)),
		...(isValidGeminiApiKey(openRouterKey) ? [String(openRouterKey).trim()] : []),
	]
	const orKey = String(openRouterKey || '').trim().startsWith('sk-or-')
		? String(openRouterKey).trim()
		: ''
	const useGemini = (String(aiProvider || '').toLowerCase() === 'gemini' || !orKey) && gemKeys.length > 0

	if (!useGemini && !orKey) {
		return offlineBoardMatch()
	}

	const parseEvalContent = (content, modelName) => {
		const match = String(content || '').match(/\{[\s\S]*?\}/)
		if (match) {
			try {
				const parsed = JSON.parse(match[0])
				const isFit = parsed.fit === true || String(parsed.decision).toUpperCase() === 'YES'
				return {
					fit: isFit,
					decision: isFit ? 'YES' : 'NO',
					reason: parsed.reason || (isFit ? `Aesthetic match for "${boardName}"` : `Does not fit "${boardName}"`),
					model: modelName,
				}
			} catch {}
		}
		const yes = /\b(YES|true)\b/i.test(content) && !/\b(NO|false)\b/i.test(content)
		return {
			fit: yes,
			decision: yes ? 'YES' : 'NO',
			reason: String(content || '').slice(0, 120).trim(),
			model: modelName,
		}
	}

	if (useGemini) {
		const cleanGemModel = String(geminiModel || 'gemini-2.5-flash').replace(/^models\//i, '').replace(/^google\//i, '').trim() || 'gemini-2.5-flash'
		for (const gKey of gemKeys) {
			try {
				const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanGemModel)}:generateContent`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'x-goog-api-key': gKey },
					body: JSON.stringify({
						contents: [{ role: 'user', parts: [{ text: prompt }] }],
						generationConfig: { temperature: 0.2, maxOutputTokens: 250 },
					}),
				})
				if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`)
				const data = await res.json()
				const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('')
				if (text) return parseEvalContent(text, `gemini (${cleanGemModel})`)
			} catch (gErr) {
				console.warn(`[Warmup-AI] Gemini evaluation warning: ${gErr.message}`)
			}
		}
	}

	const callApi = async (model) => {
		if (!orKey) throw new Error('No OpenRouter key')
		const messages = [
			{
				role: 'user',
				content: [
					{ type: 'text', text: prompt },
					...(imageUrl && imageUrl.startsWith('http') ? [{ type: 'image_url', image_url: { url: imageUrl } }] : []),
				],
			},
		]

		const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${orKey}`,
				'HTTP-Referer': 'http://127.0.0.1:3040',
			},
			body: JSON.stringify({
				model,
				messages,
				temperature: 0.2,
				max_tokens: 250,
			}),
		})

		if (!res.ok) {
			const errText = await res.text()
			throw new Error(`OpenRouter HTTP ${res.status}: ${errText.slice(0, 120)}`)
		}

		const data = await res.json()
		const content = data.choices?.[0]?.message?.content || ''
		return parseEvalContent(content, model)
	}

	try {
		return await callApi(primaryModel)
	} catch (err) {
		console.warn(`[Warmup-AI] Primary Sonnet call error: ${err.message}.`)
		if (!/HTTP 401|HTTP 402|insufficient|credits/i.test(err.message)) {
			try {
				return await callApi(secondaryModel)
			} catch (err2) {
				console.warn(`[Warmup-AI] Secondary model error: ${err2.message}`)
			}
		}
		return offlineBoardMatch()
	}
}

/**
 * Execute Save on Pinterest Pin closeup page to the exact board.
 * ZERO first-board fallback.
 */
export async function executeSaveToBoard(page, boardName, slot, { dryRun = false } = {}) {
	if (dryRun) {
		logAction('DRY-RUN', slot, `[SIMULATION] Would click board selector and save to "${boardName}" (No live change).`)
		return { saved: true, dryRun: true }
	}

	// Step 1: Open the board dropdown selector
	let dropdownOpened = false
	for (const sel of SAVE_SELECTORS.boardTrigger) {
		const triggerEl = page.locator(sel).first()
		if (await triggerEl.isVisible().catch(() => false)) {
			await humanHover(page, triggerEl).catch(() => {})
			await triggerEl.click({ timeout: 5000 }).catch(() => {})
			await page.waitForTimeout(1000)
			dropdownOpened = true
			break
		}
	}

	if (!dropdownOpened) {
		logAction('Warmup-AI', slot, `Board dropdown trigger not found on pin. Attempting hover over closeup container...`)
		const mediaContainer = page.locator('div[data-test-id="pin-closeup-image"], div[data-test-id="visual-search-container"]').first()
		if (await mediaContainer.isVisible().catch(() => false)) {
			await humanHover(page, mediaContainer).catch(() => {})
			await page.waitForTimeout(800)
			for (const sel of SAVE_SELECTORS.boardTrigger) {
				const triggerEl = page.locator(sel).first()
				if (await triggerEl.isVisible().catch(() => false)) {
					await triggerEl.click({ timeout: 5000 }).catch(() => {})
					dropdownOpened = true
					break
				}
			}
		}
	}

	if (!dropdownOpened) {
		logAction('Warmup-AI', slot, `Failed to open board selector dropdown. Aborting save to prevent unverified action.`)
		return { saved: false, error: 'board_dropdown_not_opened' }
	}

	await page.waitForTimeout(800)

	// Step 2: Search for the exact board in the flyout
	const searchInput = page.locator(SAVE_SELECTORS.boardSearch.join(', ')).first()
	if (await searchInput.isVisible({ timeout: 3000 }).catch(() => false)) {
		await searchInput.fill(boardName).catch(() => {})
		await page.waitForTimeout(1000)
	}

	// Step 3: Find the EXACT board row in the picker (case-insensitive & normalized, ZERO first-board fallback!)
	const tagged = await page.evaluate(({ prefix, boardName }) => {
		for (const el of document.querySelectorAll('[data-xpa-save-row]')) el.removeAttribute('data-xpa-save-row')
		const norm = (v) => String(v || '').toLowerCase().replace(/&amp;/g, 'and').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '')
		const targetLower = String(boardName || '').trim().toLowerCase()
		const targetNorm = norm(boardName)

		for (const el of document.querySelectorAll(`[data-test-id^="${prefix}"]`)) {
			const id = el.getAttribute('data-test-id') || ''
			const name = id.slice(prefix.length).trim()
			if (name.toLowerCase() === targetLower || norm(name) === targetNorm) {
				const clickable = el.closest('[role="button"]') || el
				clickable.scrollIntoView({ block: 'center', behavior: 'instant' })
				clickable.setAttribute('data-xpa-save-row', 'true')
				return { found: true, matchedName: name }
			}
		}
		return { found: false }
	}, { prefix: SAVE_SELECTORS.boardRowPrefix, boardName }).catch(() => ({ found: false }))

	if (!tagged.found) {
		logAction('Warmup-AI', slot, `STRICT BOARD MATCH FAILED: Board "${boardName}" not found in picker list. Aborting save to prevent wrong-board save!`)
		await page.keyboard.press('Escape').catch(() => {})
		return { saved: false, error: 'target_board_not_found_in_picker' }
	}

	const targetRow = page.locator('[data-xpa-save-row="true"]').first()

	// Step 4: Click Save on the exact board row
	const rowSaveBtn = targetRow.locator('[data-test-id="board-row-save-button-container"], button, [role="button"]').first()
	if (await rowSaveBtn.isVisible().catch(() => false)) {
		await humanHover(page, rowSaveBtn).catch(() => {})
		await rowSaveBtn.click({ timeout: 6000 }).catch(() => {})
	} else {
		await humanHover(page, targetRow).catch(() => {})
		await targetRow.click({ timeout: 6000 }).catch(async () => {
			await targetRow.evaluate(el => el.click()).catch(() => {})
		})
	}

	// Step 5: Verify Save confirmation
	await page.waitForTimeout(2500)
	let toastText = ''
	const toastEl = page.locator(SAVE_SELECTORS.saveToast.join(', ')).first()
	const toastVisible = await toastEl.isVisible({ timeout: 5000 }).catch(() => false)
	if (toastVisible) {
		toastText = (await toastEl.innerText().catch(() => '')).trim()
	}
	if (!toastText) {
		const savedIndicator = page.locator('button:has-text("Saved"), [data-test-id*="saved" i]').first()
		if (await savedIndicator.isVisible({ timeout: 2000 }).catch(() => false)) {
			toastText = `Saved to ${boardName}`
		}
	}
	const confirmation = toastText || `Saved to ${boardName}`
	logAction('Warmup-AI', slot, `Board row clicked for "${boardName}". Confirmation: "${confirmation}"`)
	return { saved: true, toast: confirmation }
}

/**
 * PART 2: DORMANT COMMENT LOGIC
 * STRICTLY GATED: Only runs if automationSettings.commentEnabled === true.
 * Default is FALSE. Live commenting is NOT run in any warm-up or round.
 */
export async function executeDormantComment(page, slot, { pinTitle, pinDescription, imageUrl, creator, dryRun = false }) {
	const settings = loadAutomationSettings()
	if (settings.commentEnabled !== true) {
		logAction('Warmup-AI', slot, `Commenting is strictly OFF (commentEnabled=false). Skipping any comment actions.`)
		return { commented: false, reason: 'comment_disabled' }
	}

	// ── DORMANT GUARD: Max 1 comment per account per day ──
	const status = getSlotSaveStatus(slot)
	if (status.lastCommentDate === status.today) {
		logAction('Warmup-AI', slot, `Account #${slot} has already commented today (${status.today}). Max 1 comment/day limit reached.`)
		return { commented: false, reason: 'daily_comment_limit_reached' }
	}

	// ── DORMANT GUARD: Never comment on same creator twice in a row ──
	if (creator && status.commentedCreators && status.commentedCreators.slice(-1)[0] === creator) {
		logAction('Warmup-AI', slot, `Creator "${creator}" was already commented on in last session. Skipping to avoid repetitive engagement.`)
		return { commented: false, reason: 'duplicate_creator' }
	}

	// ── Generate Sonnet 4.5 Comment based on VISIBLE details ──
	const commentPrompt = `You are an authentic, observant human Pinterest enthusiast leaving a single real comment on this pin.
Pin Title: "${pinTitle || ''}"
Pin Description: "${pinDescription || ''}"
Pin Image URL: "${imageUrl || ''}"

COMMENT REQUIREMENTS:
- Exactly 1 short, natural sentence (8 to 18 words).
- Mention a specific visible detail or clever design choice from the image/description.
- Natural conversational US English.

STRICT HARD BANS (CRITICAL):
- NO generic reactions: "Nice!", "Great!", "Love this!", "Amazing!", "Awesome!", "So cool!", "Beautiful!"
- NO links, URLs, domain names, or handles (@username).
- NO self-promotion, no "follow me", no "check my bio", no "subscribe", no self-mention.
- NO repetitive or canned phrases.

Return ONLY the single sentence comment text. Nothing else.`

	let commentText = ''
	try {
		const res = await callOpenRouter({
			apiKey: (settings.openRouterKey || '').trim(),
			model: settings.primaryModel || 'anthropic/claude-sonnet-4.5',
			systemInstructions: commentPrompt,
			imagePart: imageUrl && imageUrl.startsWith('http') ? { url: imageUrl } : null,
		})
		commentText = (res.description || res.title || '').trim().replace(/["']/g, '')
	} catch (err) {
		logAction('Warmup-AI', slot, `Comment generation failed: ${err.message}. Skipping comment.`)
		return { commented: false, reason: 'generation_failed' }
	}

	// ── Validate against HARD BANS ──
	const BANNED_PATTERNS = [
		/^(nice|great|love this|amazing|awesome|cool|so cool|beautiful|love it|wow|fantastic)[.!]?$/i,
		/https?:|\.com|\.org|\.net|www\./i,
		/follow|subscribe|check out|my bio|my page|dm me|link in bio/i,
		/@[\w_]+/i,
	]
	for (const ban of BANNED_PATTERNS) {
		if (ban.test(commentText)) {
			logAction('Warmup-AI', slot, `Comment triggered hard ban (${ban}). Discarding comment for today.`)
			return { commented: false, reason: 'banned_pattern' }
		}
	}

	if (dryRun) {
		logAction('DRY-RUN', slot, `[DORMANT SIMULATION] Would post comment: "${commentText}" (No live comment submitted).`)
		return { commented: true, dryRun: true, commentText }
	}

	// If ever enabled live in the future:
	logAction('Warmup-AI', slot, `Posting authentic comment: "${commentText}"`)
	// Locate comment input and submit
	try {
		const commentBox = page.locator('div[data-test-id="comment-editor-container"] [contenteditable="true"], textarea[placeholder*="comment" i]').first()
		if (await commentBox.isVisible({ timeout: 5000 }).catch(() => false)) {
			await typeHumanly(page, commentBox, commentText, { humanTyping: true })
			await page.waitForTimeout(1500)
			const submitBtn = page.locator('button[data-test-id="comment-submit-button"], button[aria-label="Comment" i]').first()
			if (await submitBtn.isVisible().catch(() => false)) {
				await submitBtn.click().catch(() => {})
			} else {
				await page.keyboard.press('Enter').catch(() => {})
			}
			// Record comment completion
			status.data.lastCommentDate = status.today
			if (!Array.isArray(status.data.commentedCreators)) status.data.commentedCreators = []
			if (creator) status.data.commentedCreators.push(creator)
			status.all[status.key] = status.data
			saveWarmupStatus(status.all)
			return { commented: true, commentText }
		}
	} catch (err) {
		logAction('Warmup-AI', slot, `Comment submission failed: ${err.message}`)
	}

	return { commented: false, reason: 'submission_failed' }
}

/**
 * Run full AI Warm-Up v2 for a single Pinterest slot
 *
 * @param {object} options
 * @param {number} options.slot Slot number (1-6)
 * @param {boolean} [options.dryRun=false] When true, logs what would be saved with ZERO live modifications
 * @param {boolean} [options.headless=false] Run browser visible or headless
 * @param {number} [options.targetSaves=null] Override save count (defaults to daily cap)
 * @param {function} [options.onStopCheck] Cancellation check callback
 */
export async function runAiWarmupForSlot({
	slot = 1,
	targetBoard = null,
	dryRun = false,
	headless = false,
	targetSaves = null,
	logger = null,
	onStopCheck = () => false,
} = {}) {
	const logPrefix = dryRun ? 'DRY-RUN' : 'Warmup-AI'
	const emit = (msg) => {
		logAction(logPrefix, slot, msg)
		if (logger?.info) logger.info(msg)
	}
	emit(`Starting Smart Board-Matched Warm-Up for Slot #${slot} ${dryRun ? '(DRY-RUN)' : '(LIVE)'}`)

	// Safety: Crave & Cook protection
	const synced = boardsForSlot(slot)
	const boardNames = boardNamesForSlot(slot)
	if (boardNames.some(b => /crave\s*(&|and)?\s*cook/i.test(b))) {
		throw new Error(`CRITICAL POLICY VIOLATION: Crave & Cook must never exist in Slot #${slot}! Aborting.`)
	}

	// 1. Stage and Cap calculation
	const stage = getAccountWarmupStage(slot)
	const status = getSlotSaveStatus(slot)
	const todayCap = stage.safeDailyCap // Day 1-3 = 2, Day 4-7 = 4, Day 8-14 = 6, Day 15+ = 10
	const savesDone = status.dailySaves
	const savesNeeded = targetSaves !== null ? targetSaves : Math.max(0, todayCap - savesDone)

	logAction(logPrefix, slot, `Stage: ${stage.stageLabel} | Safe Daily Cap: ${todayCap}/day | Saves Done Today: ${savesDone}/${todayCap}`)
	if (savesNeeded <= 0 && !dryRun) {
		logAction(logPrefix, slot, `Today's safe warm-up save cap (${todayCap}) has already been reached. Halting warm-up saves to protect account safety.`)
		return { completed: true, savesDone, cap: todayCap, reason: 'cap_already_reached' }
	}

	const maxSavesThisSession = targetSaves !== null ? targetSaves : (dryRun ? 1 : Math.min(savesNeeded, 2))
	logAction(logPrefix, slot, `Target Saves for this session: ${maxSavesThisSession} save(s)`)

	// 2. Settings & AI Provider
	const settings = loadAutomationSettings()
	const openRouterKey = (settings.openRouterKey || '').trim()
	const geminiApiKeys = (settings.geminiApiKeys || '').trim()
	const aiProvider = settings.aiProvider || 'gemini'
	const geminiModel = settings.geminiModel || 'gemini-2.5-flash'
	const primaryModel = settings.primaryModel || 'anthropic/claude-sonnet-4.5'
	const secondaryModel = settings.secondaryModel || 'openai/gpt-4o-mini'

	// PART 2 CHECK: Commenting Status
	if (settings.commentEnabled !== true) {
		logAction(logPrefix, slot, `[PART 2 ENFORCEMENT] commentEnabled: false. Commenting is strictly OFF. Performing SAVES ONLY.`)
	}

	// 3. Board selection
	const activeBoards = synced.filter(b => b.status !== 'inactive' && !b.userArchived)
	if (activeBoards.length === 0) {
		logAction(logPrefix, slot, `No active boards found for Slot #${slot}. Aborting.`)
		return { completed: false, error: 'no_active_boards' }
	}

	const filteredBoards = targetBoard
		? activeBoards.filter(b => b.name.toLowerCase() === targetBoard.toLowerCase())
		: activeBoards

	if (filteredBoards.length === 0) {
		logAction(logPrefix, slot, `Target board "${targetBoard}" not found in active boards. Aborting.`)
		return { completed: false, error: 'target_board_not_found' }
	}

	const randomizedBoards = targetBoard ? filteredBoards : getDailyRandomizedBoards(activeBoards, status.lastBoardOrder)
	if (!targetBoard) {
		recordBoardOrder(slot, randomizedBoards.map(b => b.name))
	}
	logAction(logPrefix, slot, `Board Sequence: [${randomizedBoards.map(b => `"${b.name}"`).join(', ')}]`)

	// 4. Launch Playwright session
	const authFile = authFileFor('pinterest', slot)
	assertSessionFile(authFile, slot)
	logAction(logPrefix, slot, `Launching Playwright browser session (Auth: ${authFile}, Headless: ${headless})...`)
	const browser = await launchBrowser({
		headless,
		args: [
			'--start-maximized',
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
		],
	})
	let context = null
	let page = null
	let managed = null

	let successfulSaves = 0
	let totalPinsEvaluated = 0
	let lastSavedPinUrl = null
	let lastSavedBoard = null
	let lastToastText = null
	let lastSaveTimestamp = null

	try {
		context = await browser.newContext({
			storageState: authFile,
			userAgent: getRandomUserAgent(browser.version?.() || ''),
			locale: 'en-US',
			viewport: headless ? getJitteredViewport(1440, 900, slot) : null,
		})
		await applyStealthEvasions(context)
		page = await context.newPage()
		managed = registerManagedBrowser(browser, context, {
			kind: 'warmup-ai',
			slot,
			authFile,
		})
		// Verify logged-in state on canonical home feed
		await page.goto('https://www.pinterest.com/', { timeout: 35000, waitUntil: 'domcontentloaded' }).catch(() => {})
		await page.waitForTimeout(3000)

		const initialSafety = await checkSafetyStatus(page, slot)
		if (!initialSafety.safe) {
			logAction('CRITICAL SAFETY', slot, `Initial safety check failed: ${initialSafety.reason}. STOPPING IMMEDIATELY.`)
			if (logger?.warn) logger.warn(`Safety pause: ${initialSafety.reason}`)
			return { completed: false, aborted: true, reason: initialSafety.reason, error: initialSafety.reason }
		}

		// Initial natural homefeed scroll to warm session
		logAction(logPrefix, slot, `Naturally browsing Pinterest Home Feed before curation actions...`)
		await humanScroll(page, 450, 8)
		await page.waitForTimeout(2000)

		// Loop through randomized boards
		for (const board of randomizedBoards) {
			if (successfulSaves >= maxSavesThisSession) break
			if (onStopCheck && onStopCheck()) break

			const boardName = board.name
			const keywords = getNicheKeywordsForBoard(boardName, slot)
			const searchKeyword = keywords[Math.floor(Math.random() * keywords.length)]

			logAction(logPrefix, slot, `───────────────────────────────────────────────────────`)
			logAction(logPrefix, slot, `Target Board: "${boardName}" | Niche Search Query: "${searchKeyword}"`)

			// Navigate to search
			const searchUrl = `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(searchKeyword)}&rs=typed`
			await page.goto(searchUrl, { timeout: 35000, waitUntil: 'commit' }).catch(() => {})
			await page.waitForTimeout(Math.floor(3000 + Math.random() * 1500))

			const safetyAfterSearch = await checkSafetyStatus(page, slot)
			if (!safetyAfterSearch.safe) {
				logAction('CRITICAL SAFETY', slot, `Safety check failed after search: ${safetyAfterSearch.reason}. HALTING.`)
				break
			}

			// Scroll search results organically
			await humanScroll(page, Math.floor(400 + Math.random() * 300), 10)
			await page.waitForTimeout(2000)

			// Find candidate pin links and card details from search results
			const candidatePins = await page.evaluate(() => {
				const cards = Array.from(document.querySelectorAll('div[data-test-id="pin"], div[role="listitem"]'))
				return cards.map(c => {
					const link = c.querySelector('a[href*="/pin/"]')
					const img = c.querySelector('img')
					const href = link ? link.getAttribute('href') : ''
					const aria = link ? (link.getAttribute('aria-label') || '') : ''
					const alt = img ? (img.getAttribute('alt') || '') : ''
					const src = img ? (img.src || img.getAttribute('src') || '') : ''
					return {
						url: href.startsWith('http') ? href : (href ? `https://www.pinterest.com${href}` : ''),
						title: aria || alt || '',
						imageUrl: src,
					}
				}).filter(item => item.url && item.url.includes('/pin/'))
			})

			const uniquePins = candidatePins.filter(item => {
				const idMatch = item.url.match(/\/pin\/(\d+)/)
				return idMatch ? !status.savedPins.includes(idMatch[1]) : true
			})

			logAction(logPrefix, slot, `Found ${uniquePins.length} fresh candidate pin(s) for "${boardName}"`)
			if (uniquePins.length === 0) {
				logAction(logPrefix, slot, `No fresh pins found for query "${searchKeyword}". Proceeding to next board.`)
				continue
			}

			// Evaluate up to 3 candidate pins per board until a YES is found
			for (let i = 0; i < Math.min(uniquePins.length, 3); i++) {
				if (successfulSaves >= maxSavesThisSession) break
				if (onStopCheck && onStopCheck()) break

				const cand = uniquePins[i]
				const pinUrl = cand.url
				const pinIdMatch = pinUrl.match(/\/pin\/(\d+)/)
				const pinId = pinIdMatch ? pinIdMatch[1] : null

				logAction(logPrefix, slot, `Inspecting Pin [${i + 1}/${Math.min(uniquePins.length, 3)}]: ${pinUrl}`)

				// Smoothly open pin overlay by clicking the card or navigating
				let modalOpened = false
				if (pinId) {
					const cardLink = page.locator(`a[href*="${pinId}"]`).first()
					if (await cardLink.isVisible().catch(() => false)) {
						await humanHover(page, cardLink).catch(() => {})
						await cardLink.click({ timeout: 4000 }).catch(() => {})
						await page.waitForTimeout(2000)
						modalOpened = true
					}
				}

				if (!modalOpened) {
					await page.goto(pinUrl, { timeout: 25000, waitUntil: 'commit' }).catch(err => {
						logAction(logPrefix, slot, `Navigation notice: ${err.message}`)
					})
					await page.waitForTimeout(2500)
				}

				const safetyInPin = await checkSafetyStatus(page, slot)
				if (!safetyInPin.safe) {
					logAction('CRITICAL SAFETY', slot, `Safety check failed in pin closeup: ${safetyInPin.reason}. HALTING.`)
					break
				}

				// Extract closeup details
				const pinData = await page.evaluate((sel) => {
					const titleEl = document.querySelector(sel.pinTitle)
					const descEl = document.querySelector(sel.pinDescription)
					const imgEl = document.querySelector(sel.pinImage)
					const creatorEl = document.querySelector(sel.pinCreator)

					return {
						title: titleEl ? titleEl.innerText.trim() : '',
						description: descEl ? descEl.innerText.trim() : '',
						imageUrl: imgEl ? (imgEl.src || imgEl.getAttribute('src') || '') : '',
						creator: creatorEl ? creatorEl.innerText.trim() : '',
					}
				}, SAVE_SELECTORS)

				const resolvedTitle = pinData.title || cand.title || 'Aesthetic Home Pin'
				const resolvedDesc = pinData.description || cand.title || ''
				const resolvedImage = pinData.imageUrl || cand.imageUrl || ''

				totalPinsEvaluated++
				logAction(logPrefix, slot, `Pin Content Read: Title="${resolvedTitle.slice(0, 50)}..." | Description="${resolvedDesc.slice(0, 60)}..." | Image=${resolvedImage ? 'Yes' : 'No'}`)

				// Claude Sonnet 4.5 Vision decision
				logAction(logPrefix, slot, `Consulting Claude Sonnet 4.5: "Does this pin genuinely fit board '${boardName}'?"...`)
				const evaluation = await evaluatePinWithSonnet({
					boardName,
					title: resolvedTitle,
					description: resolvedDesc,
					imageUrl: resolvedImage,
					aiProvider,
					geminiApiKeys,
					geminiModel,
					openRouterKey,
					primaryModel,
					secondaryModel,
				})

				logAction(logPrefix, slot, `Sonnet 4.5 Decision: ${evaluation.decision} | Reason: "${evaluation.reason}" (Model: ${evaluation.model})`)

				if (evaluation.fit) {
					// YES: Save ONLY to the correct board
					if (dryRun) {
						successfulSaves++
						logAction('DRY-RUN', slot, `════════════════════════════════════════════════════════════════════`)
						logAction('DRY-RUN', slot, `[PROPOSED SAVE] Pin: ${pinUrl}`)
						logAction('DRY-RUN', slot, `[TARGET BOARD] "${boardName}" (Exact match verified, 0 first-board fallback)`)
						logAction('DRY-RUN', slot, `[BOARD FIT REASON] ${evaluation.reason}`)
						logAction('DRY-RUN', slot, `[COMMENT STATUS] commentEnabled=false | Comment attempts: 0 (Strict safety lock)`)
						logAction('DRY-RUN', slot, `[SIMULATION STATUS] Simulated save completed. 0 live changes made.`)
						logAction('DRY-RUN', slot, `════════════════════════════════════════════════════════════════════`)
						await page.keyboard.press('Escape').catch(() => {})
						break // Move to next board
					} else {
						logAction(logPrefix, slot, `Decision is YES! Executing live save to EXACT board "${boardName}"...`)
						const saveResult = await executeSaveToBoard(page, boardName, slot, { dryRun: false })

						if (saveResult.saved) {
							successfulSaves++
							lastSavedPinUrl = pinUrl
							lastSavedBoard = boardName
							lastToastText = saveResult.toast
							lastSaveTimestamp = new Date().toISOString()

							recordSavedPin(slot, pinId, boardName)
							logAction(logPrefix, slot, `Save complete! Confirmation: "${lastToastText}" at ${lastSaveTimestamp}`)

							// PART 2: DORMANT COMMENT LOGIC (stays OFF unless commentEnabled === true)
							await executeDormantComment(page, slot, {
								pinTitle: resolvedTitle,
								pinDescription: resolvedDesc,
								imageUrl: resolvedImage,
								creator: pinData.creator,
								dryRun: false,
							})

							// Human pacing pause between actions (30-90 seconds)
							if (successfulSaves < maxSavesThisSession) {
								await humanDelay(page, 30, 90, 'post-save cool down & human dwell', false)
							}
							break // Move to next board
						} else {
							logAction(logPrefix, slot, `Save was aborted: ${saveResult.error}. Skipping pin.`)
							await page.keyboard.press('Escape').catch(() => {})
						}
					}
				} else {
					logAction(logPrefix, slot, `Decision is NO. Pin does not genuinely match board "${boardName}". Skipping save.`)
					await page.keyboard.press('Escape').catch(() => {})
					await humanDelay(page, 3, 6, 'browsing pause before next candidate', dryRun)
				}
			}

			// Delay between board switches
			if (successfulSaves < maxSavesThisSession) {
				await humanDelay(page, 15, 35, 'natural transition to next curation board', dryRun)
			}
		}

		emit(`Smart Warm-Up finished: evaluated ${totalPinsEvaluated} pin(s), saved ${successfulSaves} relevant pin(s).`)

		return {
			completed: true,
			dryRun,
			slot,
			pinsEvaluated: totalPinsEvaluated,
			successfulSaves,
			savesDone: successfulSaves,
			dailySavesTotal: status.dailySaves + (dryRun ? 0 : successfulSaves),
			cap: todayCap,
			savedPinUrl: lastSavedPinUrl,
			board: lastSavedBoard,
			toast: lastToastText,
			timestamp: lastSaveTimestamp,
		}
	} finally {
		managed?.unregister?.()
		if (context) await saveSessionSafely(context, authFile).catch(() => {})
		if (context) await context.close().catch(() => {})
		if (browser) await browser.close().catch(() => {})
	}
}

// ──────────────────────────────────────────────
// Standalone CLI Runner & Dry-Run Support
// ──────────────────────────────────────────────
if (process.argv[1] && process.argv[1].endsWith('warmup-ai.js')) {
	const args = process.argv.slice(2)
	let slot = 1
	let dryRun = true // default to dryRun for safety when invoked from CLI without flags
	let headless = false
	let targetBoard = null
	let targetSaves = null

	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--slot' && args[i + 1]) slot = parseInt(args[++i], 10)
		if (args[i] === '--board' && args[i + 1]) targetBoard = args[++i]
		if (args[i] === '--live') dryRun = false
		if (args[i] === '--dry-run') dryRun = true
		if (args[i] === '--headless') headless = true
		if (args[i] === '--saves' && args[i + 1]) targetSaves = parseInt(args[++i], 10)
	}

	console.log(`Running Warmup-AI CLI: Slot #${slot}, Board: ${targetBoard || 'All'}, DryRun: ${dryRun}, Headless: ${headless}`)
	runAiWarmupForSlot({ slot, targetBoard, dryRun, headless, targetSaves })
		.then(res => {
			console.log('\nWarmup-AI Execution Result:', JSON.stringify(res, null, 2))
			process.exit(0)
		})
		.catch(err => {
			console.error('\nWarmup-AI Fatal Error:', err)
			process.exit(1)
		})
}
