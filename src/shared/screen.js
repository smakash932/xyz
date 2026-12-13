import { execSync } from 'node:child_process'

let cachedScreens = null
let cacheExpiresAt = 0

/**
 * Get all connected monitors and their working areas (excluding Windows taskbar).
 * Caches result for 5 minutes for instant response.
 */
export function getConnectedScreens(forceRefresh = false) {
	if (!forceRefresh && cachedScreens && Date.now() < cacheExpiresAt) {
		return cachedScreens
	}

	try {
		const cmd = `powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ Primary=$_.Primary; X=$_.WorkingArea.X; Y=$_.WorkingArea.Y; Width=$_.WorkingArea.Width; Height=$_.WorkingArea.Height; Device=$_.DeviceName } } | ConvertTo-Json -Compress"`
		const raw = execSync(cmd, { encoding: 'utf8', timeout: 3500 })
		let parsed = JSON.parse(raw.trim())
		if (!Array.isArray(parsed)) parsed = [parsed]

		cachedScreens = parsed.map((s, idx) => {
			const isPrimary = Boolean(s.Primary)
			const label = isPrimary
				? `Monitor ${idx + 1} (${s.Width}x${s.Height} - Primary)`
				: `Monitor ${idx + 1} (${s.Width}x${s.Height} - Workspace)`
			return {
				id: `display-${idx + 1}`,
				device: s.Device || `display-${idx + 1}`,
				name: label,
				x: Number(s.X) || 0,
				y: Number(s.Y) || 0,
				width: Number(s.Width) || 1280,
				height: Number(s.Height) || 720,
				primary: isPrimary,
			}
		})
		cacheExpiresAt = Date.now() + 5 * 60 * 1000
		return cachedScreens
	} catch (err) {
		const fallback = [{
			id: 'display-1',
			device: 'primary',
			name: 'Primary Screen (1280x720)',
			x: 0,
			y: 0,
			width: 1280,
			height: 672,
			primary: true,
		}]
		cachedScreens = fallback
		return fallback
	}
}

/**
 * Calculate tiled window bounds strictly contained within the chosen monitor.
 * Automatically adapts grid columns to prevent window clamping & overlapping:
 * Windows Chromium enforces a minimum window width (~516px). If columns exceed
 * screen capacity, it dynamically adjusts (e.g. 2 cols on 1280px, 3 cols on 1920px).
 *
 * @param {number} index - 0-based index of this browser window
 * @param {number} total - total number of simultaneous browser windows
 * @param {string} displayPreference - 'auto' | 'display-1' | 'display-2' | 'primary' | 'secondary' | 'dual' | 'span'
 */
export function calculateWindowBounds(index, total = 6, displayPreference = 'auto') {
	const screens = getConnectedScreens()
	let targetScreen = null
	let effectiveIndex = index
	let effectiveTotal = total

	// Dual-monitor span mode: split windows evenly across screens
	if ((displayPreference === 'dual' || displayPreference === 'span') && screens.length >= 2) {
		const half = Math.ceil(total / 2)
		// Primary or larger screen gets first half
		const screenOrder = [...screens].sort((a, b) => b.width - a.width)
		if (index < half) {
			targetScreen = screenOrder[0]
			effectiveIndex = index
			effectiveTotal = half
		} else {
			targetScreen = screenOrder[1]
			effectiveIndex = index - half
			effectiveTotal = total - half
		}
	} else if (displayPreference === 'primary') {
		targetScreen = screens.find(s => s.primary) || screens[0]
	} else if (displayPreference === 'secondary') {
		targetScreen = screens.find(s => !s.primary) || screens[screens.length - 1]
	} else if (displayPreference && displayPreference !== 'auto') {
		targetScreen = screens.find(s => s.id === displayPreference || s.device === displayPreference)
	}

	if (!targetScreen) {
		// Auto mode: Always default to the user's Primary monitor so windows are guaranteed visible
		// on the active screen unless the user explicitly chooses Monitor 2 / Secondary.
		targetScreen = screens.find(s => s.primary) || screens[0]
	}

	// Windows OS Chromium has a minimum window width of 516px.
	// We calculate maximum columns that physically fit on this monitor without overlap.
	const MIN_CHROME_WIDTH = 516
	const gapX = 4
	const gapY = 4
	const maxCols = Math.max(1, Math.floor(targetScreen.width / (MIN_CHROME_WIDTH + gapX)))

	let cols = Math.min(maxCols, 3)
	if (effectiveTotal <= 1) {
		cols = 1
	} else if (effectiveTotal === 2) {
		cols = Math.min(2, maxCols)
	} else if (effectiveTotal <= 4 && maxCols >= 2) {
		cols = 2
	}

	const rows = Math.max(1, Math.ceil(effectiveTotal / cols))

	const safeIndex = effectiveIndex % (cols * rows)
	const col = safeIndex % cols
	const row = Math.floor(safeIndex / cols)

	// Usable area within the chosen screen
	const usableW = Math.max(360, targetScreen.width - (cols + 1) * gapX)
	const usableH = Math.max(200, targetScreen.height - (rows + 1) * gapY)
	const w = Math.floor(usableW / cols)
	const h = Math.floor(usableH / rows)

	const x = Math.min(
		targetScreen.x + targetScreen.width - w,
		Math.max(targetScreen.x, targetScreen.x + gapX + col * (w + gapX)),
	)
	const y = Math.min(
		targetScreen.y + targetScreen.height - h,
		Math.max(targetScreen.y, targetScreen.y + gapY + row * (h + gapY)),
	)

	// Inner viewport size
	const viewportWidth = Math.max(320, w - 16)
	const viewportHeight = Math.max(160, h - 88)

	return {
		x,
		y,
		width: w,
		height: h,
		viewportWidth,
		viewportHeight,
		screenName: targetScreen.name,
		deviceId: targetScreen.id,
	}
}

