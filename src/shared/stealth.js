/**
 * Anti-Bot & Stealth Suite for Pinterest Automation PRO
 *
 * Provides:
 * 1. Playwright browser evasions aligned 1:1 with real Chromium binary version (zero UA/TLS mismatch)
 * 2. Full-length, emoji-safe humanized keystroke dynamics with organic cadence & micro-pauses
 * 3. Smooth human scrolling and viewport-clamped cubic Bezier cursor movement (safe in tiled grids)
 * 4. Deterministic per-account viewport profiles to prevent per-run screen-resolution churn
 */

const SLOT_VIEWPORT_PROFILES = [
	{ width: 1440, height: 900 },
	{ width: 1536, height: 864 },
	{ width: 1366, height: 768 },
	{ width: 1600, height: 900 },
	{ width: 1470, height: 920 },
	{ width: 1512, height: 880 },
	{ width: 1400, height: 875 },
	{ width: 1680, height: 945 },
]

// Deterministic per-account hardware & fingerprint profiles (stable per slot across every session)
const SLOT_HARDWARE_PROFILES = [
	{ cores: 8,  memory: 16, vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',          canvasSeed: 11, audioSeed: 1.3e-7 },
	{ cores: 12, memory: 16, vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)',            canvasSeed: 23, audioSeed: 2.1e-7 },
	{ cores: 6,  memory: 8,  vendor: 'Google Inc. (AMD)',    renderer: 'ANGLE (AMD, AMD Radeon(TM) Vega 8 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',          canvasSeed: 37, audioSeed: 1.7e-7 },
	{ cores: 16, memory: 16, vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',            canvasSeed: 47, audioSeed: 2.9e-7 },
	{ cores: 4,  memory: 8,  vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',            canvasSeed: 59, audioSeed: 1.1e-7 },
	{ cores: 12, memory: 16, vendor: 'Google Inc. (AMD)',    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)',                     canvasSeed: 71, audioSeed: 2.4e-7 },
	{ cores: 8,  memory: 8,  vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 2060 Direct3D11 vs_5_0 ps_5_0, D3D11)',            canvasSeed: 83, audioSeed: 1.9e-7 },
	{ cores: 8,  memory: 16, vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)',         canvasSeed: 97, audioSeed: 2.7e-7 },
	{ cores: 6,  memory: 8,  vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) Iris(R) Plus Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',       canvasSeed: 41, audioSeed: 1.5e-7 },
	{ cores: 16, memory: 32, vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)',            canvasSeed: 67, audioSeed: 3.1e-7 },
]

export function getSlotFingerprintProfile(slot = 1) {
	const s = Number.isInteger(Number(slot)) && Number(slot) >= 1 ? Number(slot) : 1
	const hw = SLOT_HARDWARE_PROFILES[(s - 1) % SLOT_HARDWARE_PROFILES.length]
	const vp = SLOT_VIEWPORT_PROFILES[(s - 1) % SLOT_VIEWPORT_PROFILES.length]
	return { slot: s, ...hw, screenWidth: vp.width, screenHeight: vp.height }
}

export function getRandomUserAgent(browserVersion = '') {
	const parsedMajor = String(browserVersion || '').match(/^(\d{2,3})/)?.[1]
	const ver = parsedMajor || '136'
	return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver}.0.0.0 Safari/537.36`
}

export function getJitteredViewport(baseWidth = 1440, baseHeight = 900, slot = null) {
	if (Number.isInteger(slot) && slot >= 1) {
		const profile = SLOT_VIEWPORT_PROFILES[(slot - 1) % SLOT_VIEWPORT_PROFILES.length]
		return { width: profile.width, height: profile.height }
	}
	const wJitter = Math.floor(Math.random() * 16) - 8
	const hJitter = Math.floor(Math.random() * 12) - 6
	return {
		width: baseWidth + wJitter,
		height: baseHeight + hJitter,
	}
}

/**
 * Apply anti-detection stealth evasions to a Playwright context.
 * Ensures 100% alignment between HTTP User-Agent, Sec-CH-UA Client Hints, and
 * navigator.userAgentData in both Visible and Invisible (headless) modes.
 *
 * @param {import('playwright').BrowserContext} context
 */
export async function applyStealthEvasions(context, opts = {}) {
	if (!context) return

	const fp = getSlotFingerprintProfile(opts?.slot || 1)
	const fullVersion = (typeof context.browser === 'function' && context.browser()?.version?.()) || '136.0.7103.93'
	const majorVersion = String(fullVersion).split('.')[0] || '136'
	const cleanUa = getRandomUserAgent(majorVersion)

	try {
		await context.setExtraHTTPHeaders({
			'Sec-CH-UA': `"Not=A?Brand";v="99", "Google Chrome";v="${majorVersion}", "Chromium";v="${majorVersion}"`,
			'Sec-CH-UA-Mobile': '?0',
			'Sec-CH-UA-Platform': '"Windows"',
		})
	} catch {}

	await context.addInitScript(({ major, fullVer, ua, fp }) => {
		// 1. Mask navigator.webdriver cleanly
		try {
			Object.defineProperty(navigator, 'webdriver', {
				get: () => false,
				configurable: true,
			})
		} catch {}

		// 2. Ensure navigator.userAgent never leaks "HeadlessChrome" and matches Sec-CH-UA
		try {
			if (navigator.userAgent.includes('HeadlessChrome') || !navigator.userAgent.includes(`Chrome/${major}.`)) {
				Object.defineProperty(navigator, 'userAgent', {
					get: () => ua,
					configurable: true,
				})
				Object.defineProperty(navigator, 'appVersion', {
					get: () => ua.replace(/^Mozilla\//, ''),
					configurable: true,
				})
			}
		} catch {}

		// 3. Align navigator.userAgentData with Sec-CH-UA (eliminates "HeadlessChrome" brand in headless mode)
		try {
			const brands = [
				{ brand: 'Not=A?Brand', version: '99' },
				{ brand: 'Google Chrome', version: String(major) },
				{ brand: 'Chromium', version: String(major) },
			]
			const fullVersionList = [
				{ brand: 'Not=A?Brand', version: '99.0.0.0' },
				{ brand: 'Google Chrome', version: String(fullVer) },
				{ brand: 'Chromium', version: String(fullVer) },
			]
			if (navigator.userAgentData) {
				const proto = Object.getPrototypeOf(navigator.userAgentData)
				Object.defineProperty(proto, 'brands', { get: () => brands, configurable: true })
				Object.defineProperty(proto, 'mobile', { get: () => false, configurable: true })
				Object.defineProperty(proto, 'platform', { get: () => 'Windows', configurable: true })
				const origHighEntropy = proto.getHighEntropyValues
				if (typeof origHighEntropy === 'function') {
					const wrappedHighEntropy = async function(hints) {
						const base = await origHighEntropy.call(this, hints).catch(() => ({}))
						return {
							...base,
							brands,
							fullVersionList,
							mobile: false,
							platform: 'Windows',
							uaFullVersion: String(fullVer),
						}
					}
					Object.defineProperty(wrappedHighEntropy, 'toString', {
						value: () => 'function getHighEntropyValues() { [native code] }',
					})
					Object.defineProperty(proto, 'getHighEntropyValues', {
						value: wrappedHighEntropy,
						configurable: true,
						writable: true,
					})
				}
			}
		} catch {}

		// 4. Mock realistic window.chrome object if missing
		try {
			if (!window.chrome) {
				window.chrome = {
					runtime: {},
					loadTimes: function() {},
					csi: function() {},
					app: {},
				}
			}
		} catch {}

		// 5. Mock navigator.languages
		try {
			Object.defineProperty(navigator, 'languages', {
				get: () => ['en-US', 'en'],
				configurable: true,
			})
		} catch {}

		// 6. Safe permissions query binding
		try {
			if (window.navigator?.permissions?.query) {
				const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions)
				const safeQuery = function(parameters) {
					if (parameters && parameters.name === 'notifications') {
						return Promise.resolve({ state: Notification.permission, onchange: null })
					}
					return originalQuery(parameters)
				}
				Object.defineProperty(safeQuery, 'toString', {
					value: () => 'function query() { [native code] }',
				})
				window.navigator.permissions.query = safeQuery
			}
		} catch {}

		// 7. Deterministic Per-Slot Hardware (CPU cores, RAM, WebGL GPU, Canvas 2D, AudioContext)
		try {
			Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => fp.cores, configurable: true })
			Object.defineProperty(navigator, 'deviceMemory', { get: () => fp.memory, configurable: true })
		} catch {}

		try {
			const patchWebGL = (Ctor) => {
				if (typeof Ctor === 'undefined' || !Ctor.prototype?.getParameter) return
				const origGetParameter = Ctor.prototype.getParameter
				const wrappedGetParameter = function(parameter) {
					if (parameter === 0x9245) return fp.vendor
					if (parameter === 0x9246) return fp.renderer
					return origGetParameter.apply(this, arguments)
				}
				Object.defineProperty(wrappedGetParameter, 'toString', {
					value: () => 'function getParameter() { [native code] }',
				})
				Ctor.prototype.getParameter = wrappedGetParameter
			}
			patchWebGL(window.WebGLRenderingContext)
			patchWebGL(window.WebGL2RenderingContext)
		} catch {}

		// 8. Subtle deterministic per-slot Canvas 2D noise (1-bit LSB on fingerprint readouts only)
		try {
			const seed = fp.canvasSeed || 17
			const origGetImageData = CanvasRenderingContext2D.prototype.getImageData
			if (typeof origGetImageData === 'function') {
				const wrappedGetImageData = function(sx, sy, sw, sh) {
					const img = origGetImageData.apply(this, arguments)
					if (img && img.data && img.data.length >= 16 && sw <= 600 && sh <= 200) {
						const idx = ((seed * 13) % Math.max(1, Math.floor(img.data.length / 4))) * 4
						img.data[idx] = img.data[idx] ^ 1
					}
					return img
				}
				Object.defineProperty(wrappedGetImageData, 'toString', {
					value: () => 'function getImageData() { [native code] }',
				})
				CanvasRenderingContext2D.prototype.getImageData = wrappedGetImageData
			}
		} catch {}

		// 9. Subtle deterministic per-slot AudioContext noise
		try {
			const aSeed = fp.audioSeed || 1.3e-7
			if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype?.getChannelData) {
				const origGetChannelData = AudioBuffer.prototype.getChannelData
				const wrappedAudio = function(channel) {
					const arr = origGetChannelData.apply(this, arguments)
					if (arr && arr.length > 0 && !arr.__fpPatched) {
						arr[0] = arr[0] + aSeed
						try { Object.defineProperty(arr, '__fpPatched', { value: true, enumerable: false }) } catch {}
					}
					return arr
				}
				Object.defineProperty(wrappedAudio, 'toString', {
					value: () => 'function getChannelData() { [native code] }',
				})
				AudioBuffer.prototype.getChannelData = wrappedAudio
			}
		} catch {}
	}, { major: majorVersion, fullVer: fullVersion, ua: cleanUa, fp })
}

/**
 * Full-Length Emoji-Safe Humanized Typing with Variable Cadence & Realistic Pauses.
 * Never drops into robotic 15ms bursts and never corrupts UTF-16 surrogate pairs.
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} locator
 * @param {string} text
 * @param {object} [options]
 */
export async function typeHumanly(page, locator, text, options = {}) {
	const str = String(text ?? '')
	if (!str) return true

	const enabled = options.humanTyping !== false
	const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : null
	const minCharMs = Number.isFinite(options.minDelay) ? options.minDelay : 40
	const maxCharMs = Number.isFinite(options.maxDelay) ? options.maxDelay : 98

	if (page.isClosed() || shouldAbort?.()) return false
	await humanHover(page, locator).catch(() => {})
	await locator.click({ timeout: 6000 }).catch(() => {})
	await page.waitForTimeout(Math.floor(140 + Math.random() * 200)).catch(() => {})

	// Clear existing content cleanly
	try {
		await page.keyboard.press('Control+A').catch(() => {})
		await page.waitForTimeout(Math.floor(60 + Math.random() * 80)).catch(() => {})
		await page.keyboard.press('Backspace').catch(() => {})
		await page.waitForTimeout(Math.floor(90 + Math.random() * 120)).catch(() => {})
	} catch {}

	if (!enabled) {
		await locator.fill(str).catch(() => {})
		return true
	}

	// Iterate Unicode code points so emojis & accented chars are never split
	const chars = Array.from(str)
	for (let i = 0; i < chars.length; i++) {
		if (page.isClosed() || shouldAbort?.()) return false
		const ch = chars[i]
		const cp = ch.codePointAt(0) || 0

		if (cp > 127) {
			await page.keyboard.insertText(ch).catch(() => {})
			await page.waitForTimeout(Math.floor(75 + Math.random() * 95)).catch(() => {})
			continue
		}

		let delay = Math.floor(minCharMs + Math.random() * Math.max(15, maxCharMs - minCharMs))
		if (ch === ' ') {
			delay = Math.floor(85 + Math.random() * 100)
		} else if (['.', ',', '!', '?', ';', ':', '—', '-'].includes(ch)) {
			delay = Math.floor(165 + Math.random() * 195)
		} else if (ch === '\n') {
			delay = Math.floor(210 + Math.random() * 220)
		} else if (Math.random() < 0.05) {
			// Natural human micro-thought hesitation (~5% of keystrokes)
			delay = Math.floor(220 + Math.random() * 250)
		}

		await page.keyboard.type(ch, { delay }).catch(() => {})
	}

	await page.waitForTimeout(Math.floor(180 + Math.random() * 260)).catch(() => {})
	return true
}

/**
 * Smooth Human-like Scrolling
 * @param {import('playwright').Page} page
 * @param {number} totalDeltaY
 * @param {number} [steps=12]
 * @param {(() => boolean)|null} [shouldAbort=null]
 */
export async function humanScroll(page, totalDeltaY, steps = 12, shouldAbort = null) {
	const stepDelta = totalDeltaY / steps
	for (let i = 0; i < steps; i++) {
		if (page.isClosed() || shouldAbort?.()) break
		const jitter = (Math.random() - 0.5) * (stepDelta * 0.32)
		await page.mouse.wheel(0, stepDelta + jitter).catch(() => {})
		await page.waitForTimeout(Math.floor(42 + Math.random() * 75)).catch(() => {})
	}
}

/**
 * Human Hover over an element with realistic cubic Bezier cursor curve,
 * strictly clamped to the visible viewport intersection so tall Masonry cards
 * in tiled windows never trigger snap-scrolls or click behind sticky headers.
 * Uses a fast 1500ms boundingBox timeout so detached virtualized cards never stall for 30s.
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Locator} locator
 */
export async function humanHover(page, locator) {
	try {
		if (page.isClosed()) return
		const box = await locator.boundingBox({ timeout: 1500 })
		if (!box || box.width <= 0 || box.height <= 0) return

		const vp = await page.evaluate(() => ({
			width: window.innerWidth || 1280,
			height: window.innerHeight || 720,
		})).catch(() => page.viewportSize() || { width: 1280, height: 720 })

		const safeLeft = Math.max(12, box.x + box.width * 0.18)
		const safeRight = Math.min(vp.width - 12, box.x + box.width * 0.82)
		// Only apply sticky-header top margin (76px) for feed cards below the header;
		// header controls themselves (e.g. Search icon at y=16..64) must hover at their real y!
		const minTopBound = (box.y + box.height <= 84) ? 8 : 76
		const safeTop = Math.max(minTopBound, box.y + Math.min(24, box.height * 0.2))
		const safeBottom = Math.min(vp.height - 18, box.y + box.height - Math.min(20, box.height * 0.15))

		const targetX = safeRight > safeLeft
			? safeLeft + Math.random() * (safeRight - safeLeft)
			: Math.max(12, Math.min(vp.width - 12, box.x + box.width * 0.5))
		const targetY = safeBottom > safeTop
			? safeTop + Math.random() * (safeBottom - safeTop)
			: Math.max(8, Math.min(vp.height - 16, box.y + box.height * 0.5))

		const startX = Math.max(16, Math.min(vp.width - 16, targetX + (Math.random() - 0.5) * 280))
		const startY = Math.max(16, Math.min(vp.height - 16, targetY + (Math.random() - 0.5) * 200))
		const cp1X = startX + (targetX - startX) * 0.35 + (Math.random() - 0.5) * 70
		const cp1Y = startY + (targetY - startY) * 0.18 + (Math.random() - 0.5) * 70
		const cp2X = startX + (targetX - startX) * 0.74 + (Math.random() - 0.5) * 55
		const cp2Y = startY + (targetY - startY) * 0.84 + (Math.random() - 0.5) * 55

		const steps = Math.floor(10 + Math.random() * 7)
		for (let i = 1; i <= steps; i++) {
			if (page.isClosed()) return
			const t = i / steps
			const u = 1 - t
			const bx = u * u * u * startX + 3 * u * u * t * cp1X + 3 * u * t * t * cp2X + t * t * t * targetX
			const by = u * u * u * startY + 3 * u * u * t * cp1Y + 3 * u * t * t * cp2Y + t * t * t * targetY
			await page.mouse.move(bx, by).catch(() => {})
			await page.waitForTimeout(Math.floor(8 + Math.random() * 14)).catch(() => {})
		}
		await page.waitForTimeout(Math.floor(180 + Math.random() * 300)).catch(() => {})
	} catch {}
}
