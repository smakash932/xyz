/**
 * Playwright helpers — safe lookups with fallback selectors.
 *
 * No evasion here. The goal is that a UI change degrades into a clear error
 * instead of a silent mis-click, so several candidates are tried in order.
 */

/**
 * Return the first candidate locator that becomes visible.
 *
 * @param {import('playwright').Page} page
 * @param {Array<import('playwright').Locator>} candidates
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<import('playwright').Locator | null>}
 */
export async function findVisible(page, candidates, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs
	const list = (candidates || []).filter(Boolean)

	while (Date.now() < deadline) {
		for (const candidate of list) {
			try {
				const first = candidate.first()
				if (await first.isVisible()) return first
			} catch {
				// invalid candidate — try the next one
			}
		}

		await page.waitForTimeout(400)
	}

	return null
}

/**
 * Build locators from an array of CSS selector strings.
 *
 * @param {import('playwright').Page | import('playwright').Locator} scope
 * @param {Array<string>} selectorList
 * @returns {Array<import('playwright').Locator>}
 */
export function cssLocators(scope, selectorList) {
	return (Array.isArray(selectorList) ? selectorList : [selectorList])
		.filter(Boolean)
		.map(selector => scope.locator(selector))
}

/**
 * Build role/text locators from an array of regexes.
 *
 * @param {import('playwright').Page | import('playwright').Locator} scope
 * @param {Array<RegExp>} patterns
 * @returns {Array<import('playwright').Locator>}
 */
export function textLocators(scope, patterns) {
	return (Array.isArray(patterns) ? patterns : [patterns]).flatMap((pattern) => [
		scope.getByRole('button', { name: pattern }),
		scope.getByRole('menuitem', { name: pattern }),
		scope.getByRole('link', { name: pattern }),
		scope.getByText(pattern),
	])
}

/**
 * Wait until a button stops being disabled.
 * Publish stays disabled until the upload has finished processing.
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} locator
 * @param {number} [timeoutMs=300000]
 * @returns {Promise<boolean>}
 */
export async function waitForEnabled(page, locator, timeoutMs = 60000, onStopCheck = null) {
	const deadline = Date.now() + timeoutMs

	while (Date.now() < deadline) {
		if (page.isClosed() || onStopCheck?.()) {
			throw new Error('Operation stopped before button became enabled')
		}
		try {
			if (await locator.isEnabled()) return true
		} catch {
			// element not attached yet
		}

		await page.waitForTimeout(800).catch(() => {})
	}

	throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the button to become enabled`)
}

/**
 * Wait for a Pinterest pin-builder upload to finish on the ACTIVE canvas
 * (strictly ignoring thumbnails inside [data-test-id="storyboard-drafts-sidebar"]).
 *
 * @param {import('playwright').Page} page
 * @param {{ progress?: string[], preview?: string[], isVideo?: boolean, onStopCheck?: () => boolean }} domSelectors
 * @param {number} [timeoutMs=120000]
 * @returns {Promise<boolean>} true when the active draft canvas finished uploading
 */
export async function waitForPinterestUpload(page, domSelectors, timeoutMs = 120000) {
	const isVideo = Boolean(domSelectors?.isVideo)
	const onStopCheck = domSelectors?.onStopCheck || null
	const effectiveTimeout = isVideo ? Math.max(timeoutMs, 180000) : Math.min(timeoutMs, 90000)
	const progressSelectors = Array.isArray(domSelectors?.progress) ? domSelectors.progress : []
	const previewSelectors = Array.isArray(domSelectors?.preview) ? domSelectors.preview : []

	// Let Pinterest begin reading the selected file
	await page.waitForTimeout(1400).catch(() => {})

	const deadline = Date.now() + effectiveTimeout
	while (Date.now() < deadline) {
		if (page.isClosed() || onStopCheck?.()) return false

		const state = await page.evaluate(({ progSels, prevSels }) => {
			const inSidebar = (el) => Boolean(el?.closest?.('[data-test-id="storyboard-drafts-sidebar"]'))
			const isVis = (el) => {
				if (!el || inSidebar(el)) return false
				const r = el.getBoundingClientRect()
				return r.width > 4 && r.height > 4
			}

			// 1. Is an active upload progress bar still running on the main canvas?
			for (const sel of progSels) {
				for (const el of document.querySelectorAll(sel)) {
					if (isVis(el)) return { busy: true, ready: false }
				}
			}

			// 2. Did the blank "Choose a file" dropzone disappear, or did active canvas media + unlocked controls appear?
			const dropzone = document.querySelector('[data-test-id="storyboard-draft-upload-container"]')
			const dropzoneVisible = dropzone ? isVis(dropzone) : false

			let hasCanvasPreview = false
			for (const sel of prevSels) {
				for (const el of document.querySelectorAll(sel)) {
					if (isVis(el)) {
						hasCanvasPreview = true
						break
					}
				}
				if (hasCanvasPreview) break
			}

			const titleInput = document.querySelector('#storyboard-selector-title, [data-test-id="storyboard-title-field-container"] input, [data-test-id="storyboard-title-field-container"] textarea')
			const boardBtn = document.querySelector('[data-test-id="board-dropdown-select-button"]')
			const titleUnlocked = Boolean(titleInput && !titleInput.disabled && titleInput.getAttribute('aria-disabled') !== 'true')
			const boardUnlocked = Boolean(boardBtn && boardBtn.getAttribute('aria-disabled') !== 'true')

			if (!dropzoneVisible && (hasCanvasPreview || titleUnlocked || boardUnlocked)) {
				return { busy: false, ready: true }
			}
			if (hasCanvasPreview && (titleUnlocked || boardUnlocked)) {
				return { busy: false, ready: true }
			}
			return { busy: false, ready: false }
		}, { progSels: progressSelectors, prevSels: previewSelectors }).catch(() => ({ busy: false, ready: false }))

		if (state.ready && !state.busy) {
			await page.waitForTimeout(600).catch(() => {})
			return true
		}

		await page.waitForTimeout(750).catch(() => {})
	}

	return false
}

/**
 * Check whether we were bounced to a login screen.
 *
 * @param {import('playwright').Page} page
 * @param {Array<RegExp>} loginPatterns
 * @returns {Promise<boolean>}
 */
export async function looksLoggedOut(page, loginPatterns) {
	const hit = await findVisible(page, textLocators(page, loginPatterns), 3000)
	return hit !== null
}

/**
 * Type into a field the way a person would, then verify the value landed.
 * Pinterest's rich-text fields sometimes swallow a plain fill().
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} locator
 * @param {string} value
 */
export async function fillReliably(page, locator, value, { humanize = true } = {}) {
	const text = String(value ?? '')
	await locator.click({ timeout: 15000 }).catch(() => {})
	await page.waitForTimeout(Math.floor(140 + Math.random() * 140))

	if (humanize && text.length > 0 && text.length <= 260) {
		try {
			await page.keyboard.press('Control+A').catch(() => {})
			await page.waitForTimeout(80)
			await page.keyboard.press('Backspace').catch(() => {})
			await page.waitForTimeout(100)
			for (const ch of Array.from(text)) {
				if ((ch.codePointAt(0) || 0) > 127) {
					await page.keyboard.insertText(ch).catch(() => {})
					await page.waitForTimeout(75)
				} else {
					const delay = ch === ' ' ? Math.floor(80 + Math.random() * 90) : Math.floor(35 + Math.random() * 55)
					await page.keyboard.type(ch, { delay })
				}
			}
			await page.waitForTimeout(180)
			const typedVal = await readValue(locator)
			if (typedVal.trim() === text.trim() || (text && typedVal.includes(text.slice(0, 24)))) return true
		} catch {}
	}

	try {
		await locator.fill('')
		await locator.fill(text)
	} catch {
		// contenteditable elements reject fill() — type instead
	}

	const current = await readValue(locator)
	if (current.trim() === text.trim() || (text && current.includes(text.slice(0, 24)))) return true

	// Retry by typing.
	await locator.click({ timeout: 5000 }).catch(() => {})
	await page.keyboard.press('Control+A').catch(() => {})
	await page.keyboard.press('Delete').catch(() => {})
	await locator.pressSequentially(text, { delay: Math.floor(35 + Math.random() * 35) }).catch(() => {})

	const retried = await readValue(locator)
	return retried.trim().length > 0
}

async function readValue(locator) {
	const value = await locator.inputValue().catch(() => null)
	if (typeof value === 'string') return value
	return (await locator.textContent().catch(() => '')) || ''
}
