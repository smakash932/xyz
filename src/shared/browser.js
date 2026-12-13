import { chromium } from 'playwright'
import { saveSessionSafely } from './session.js'

function browserLaunchError(err) {
	if (/executable doesn't exist|download new browsers|browserType\.launch/i.test(err?.message)) {
		return new Error(
			'Chromium is not installed. Close the tool and run START.bat again, or run: npx playwright install chromium',
			{ cause: err },
		)
	}
	return err
}

/**
 * Global Registry of all live Playwright browser sessions across the tool
 * (Audit, Login, Warm-Up, Create-Pin, Sync-Boards, AI-Warmup).
 *
 * Ensures:
 * 1. If the user clicks the [X] button on ANY browser window, we detect that
 *    all pages in the context closed, save the session safely, kill the
 *    underlying Chromium context & browser process immediately (no zombie background
 *    processes), and push the updated state to the dashboard UI in real time.
 * 2. If the user clicks "Close All Browsers" or "Stop" in the dashboard,
 *    every open browser window across all modules is closed cleanly.
 */
export const activeManagedBrowsers = new Map()
const registryListeners = new Set()

export function onBrowserRegistryChange(listener) {
	registryListeners.add(listener)
	return () => registryListeners.delete(listener)
}

function notifyRegistryChange() {
	for (const cb of registryListeners) {
		try { cb() } catch { /**/ }
	}
}

export function getManagedBrowsersCount() {
	return activeManagedBrowsers.size
}

export function isSlotBrowserOpen(slot, kind = null) {
	for (const entry of activeManagedBrowsers.values()) {
		if (Number(entry.slot) === Number(slot)) {
			if (!kind || entry.kind === kind) return true
		}
	}
	return false
}

export function isClosedByUserError(err, browser = null) {
	if (browser?._isHeadless || browser?._crashed || browser?._closingFromTool) return false
	if (browser?._closedByUser) return true
	const msg = String(err?.message || err || '')
	return /BROWSER_CLOSED_BY_USER/i.test(msg)
}

export async function closeSlotManagedBrowsers(slot, kind = null) {
	let closed = 0
	for (const [id, entry] of [...activeManagedBrowsers.entries()]) {
		if (Number(entry.slot) === Number(slot) && (!kind || entry.kind === kind)) {
			closed++
			entry.closed = true
			if (entry.browser) entry.browser._closingFromTool = true
			activeManagedBrowsers.delete(id)
			try { await entry.context?.close().catch(() => {}) } catch { /**/ }
			try { await entry.browser?.close().catch(() => {}) } catch { /**/ }
		}
	}
	if (closed > 0) notifyRegistryChange()
	return closed
}

let autoIdCounter = 0

/**
 * Watch a browser + context so that when the user closes a VISIBLE window via the OS [X] button,
 * the context and browser process are immediately shut down, session cookies are saved,
 * and the dashboard UI updates automatically without needing to click Close in the tool.
 *
 * Headless browsers and crashed renderer/browser processes NEVER set `_closedByUser = true`,
 * so transient Chromium crashes retry cleanly instead of aborting multi-account rounds.
 *
 * @param {import('playwright').Browser} browser
 * @param {import('playwright').BrowserContext} context
 * @param {object} [opts]
 * @param {string} [opts.id]
 * @param {string} [opts.kind] - 'audit' | 'login' | 'warmup' | 'create-pin' | 'sync'
 * @param {number|null} [opts.slot]
 * @param {string|null} [opts.authFile]
 * @param {boolean} [opts.headless]
 * @param {(info: { closedByUser: boolean }) => void} [opts.onClosed]
 */
export function registerManagedBrowser(browser, context, opts = {}) {
	if (!browser || !context) return { id: null, unregister: () => {} }

	const isHeadless = Boolean(opts.headless ?? browser._isHeadless)
	const isAutomatedTask = ['create-pin', 'warmup', 'sync'].includes(opts.kind || '')
	const id = opts.id || `${opts.kind || 'browser'}-${opts.slot ?? 'x'}-${++autoIdCounter}`
	const entry = {
		id,
		kind: opts.kind || 'browser',
		slot: opts.slot ?? null,
		authFile: opts.authFile || null,
		headless: isHeadless,
		browser,
		context,
		closed: false,
	}

	activeManagedBrowsers.set(id, entry)
	notifyRegistryChange()

	let primaryPage = context.pages()[0] || null
	let cleaningUp = false

	const handleShutdown = async (closedByUser) => {
		if (cleaningUp || entry.closed) return
		cleaningUp = true
		entry.closed = true

		const genuineUserClose = Boolean(
			closedByUser
			&& !isHeadless
			&& !browser._closingFromTool
			&& !browser._crashed
			&& (typeof browser.isConnected !== 'function' || browser.isConnected())
		)
		if (genuineUserClose) {
			browser._closedByUser = true
			context._closedByUser = true
		}

		activeManagedBrowsers.delete(id)
		notifyRegistryChange()

		try {
			if (entry.authFile && !browser._crashed) {
				await saveSessionSafely(context, entry.authFile).catch(() => {})
			}
		} catch { /**/ }

		try {
			opts.onClosed?.({ closedByUser: Boolean(browser._closedByUser) })
		} catch { /**/ }

		try { await context.close().catch(() => {}) } catch { /**/ }
		try { await browser.close().catch(() => {}) } catch { /**/ }
		notifyRegistryChange()
	}

	const checkAllPagesClosed = () => {
		if (cleaningUp || entry.closed) return
		setTimeout(() => {
			if (cleaningUp || entry.closed) return
			let openPages = 0
			try {
				openPages = context.pages().filter(p => !p.isClosed()).length
			} catch {
				openPages = 0
			}
			if (openPages === 0) {
				const canBeUser = !isHeadless && !browser._closingFromTool && !browser._crashed
				handleShutdown(canBeUser).catch(() => {})
			}
		}, 180)
	}

	const attachToPage = (page) => {
		if (!page) return
		if (!primaryPage) primaryPage = page
		page.on('crash', () => {
			browser._crashed = true
		})
		// Auto-close accidental outbound popup tabs during automated tasks so memory stays clean
		if (isAutomatedTask && primaryPage && page !== primaryPage) {
			setTimeout(() => {
				if (!page.isClosed()) page.close().catch(() => {})
			}, 400).unref?.()
			return
		}
		page.on('close', checkAllPagesClosed)
	}

	try {
		for (const p of context.pages()) attachToPage(p)
		context.on('page', attachToPage)
	} catch { /**/ }

	context.on('close', () => { handleShutdown(false).catch(() => {}) })
	browser.on('disconnected', () => { handleShutdown(false).catch(() => {}) })

	return {
		id,
		closeFromTool: async () => {
			browser._closingFromTool = true
			await handleShutdown(false)
		},
		unregister: () => {
			entry.closed = true
			if (browser) browser._closingFromTool = true
			if (activeManagedBrowsers.has(id)) {
				activeManagedBrowsers.delete(id)
				notifyRegistryChange()
			}
		},
	}
}

export async function closeManagedBrowserById(id) {
	const entry = activeManagedBrowsers.get(id)
	if (!entry) return false
	entry.browser._closingFromTool = true
	activeManagedBrowsers.delete(id)
	notifyRegistryChange()
	try {
		if (entry.authFile) {
			await saveSessionSafely(entry.context, entry.authFile).catch(() => {})
		}
	} catch { /**/ }
	try { await entry.context?.close().catch(() => {}) } catch { /**/ }
	try { await entry.browser?.close().catch(() => {}) } catch { /**/ }
	notifyRegistryChange()
	return true
}

export async function closeAllManagedBrowsers() {
	const entries = [...activeManagedBrowsers.values()]
	activeManagedBrowsers.clear()
	notifyRegistryChange()

	let closed = 0
	await Promise.allSettled(entries.map(async (entry) => {
		closed++
		entry.closed = true
		if (entry.browser) entry.browser._closingFromTool = true
		try {
			if (entry.authFile && entry.context) {
				await saveSessionSafely(entry.context, entry.authFile).catch(() => {})
			}
		} catch { /**/ }
		try { await entry.context?.close().catch(() => {}) } catch { /**/ }
		try { await entry.browser?.close().catch(() => {}) } catch { /**/ }
	}))

	notifyRegistryChange()
	return closed
}

export async function launchBrowser(options = {}) {
	try {
		const isHeadless = Boolean(options.headless)
		const baseArgs = [
			'--disable-blink-features=AutomationControlled',
			'--disable-dev-shm-usage',
			'--no-first-run',
			'--no-default-browser-check',
			...(isHeadless ? ['--disable-gpu'] : []),
		]
		const mergedArgs = [...new Set([...(Array.isArray(options.args) ? options.args : []), ...baseArgs])]
		const ignoreDefaultArgs = [...new Set([...(Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : []), '--enable-automation'])]
		const launchOpts = { ...options, args: mergedArgs, ignoreDefaultArgs }

		let browser
		// Prefer real system Google Chrome (authentic TLS/JA3 & codecs), falling back to Playwright Chromium
		if (!launchOpts.channel && !launchOpts.executablePath) {
			try {
				browser = await chromium.launch({ ...launchOpts, channel: 'chrome' })
			} catch {
				browser = await chromium.launch(launchOpts)
			}
		} else {
			browser = await chromium.launch(launchOpts)
		}
		browser._isHeadless = isHeadless
		return browser
	} catch (err) {
		throw browserLaunchError(err)
	}
}

export async function launchPersistentBrowserContext(profileDir, options = {}) {
	try {
		return await chromium.launchPersistentContext(profileDir, options)
	} catch (err) {
		throw browserLaunchError(err)
	}
}
