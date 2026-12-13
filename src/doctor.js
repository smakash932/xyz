import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import {
	ensureDirs, FOLDER, PLATFORMS, authFileFor, HISTORY_FILE,
	contentRoot, savedSessionSlots, loadAccounts, todayInDhaka,
} from './shared/paths.js'
import { loadAutomationSettings } from './shared/automation.js'
import { publishedToday, activeRunLock } from './runner/queue.js'
import { boardNamesForSlot, boardsForSlot, loadBoardStore, allowedBoards } from './platforms/pinterest/boards.js'
import { getAccountWarmupStage } from './platforms/pinterest/warmup.js'

const MEDIA_EXTS = new Set([
	'.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif',
	'.mp4', '.mov', '.avi', '.webm', '.mkv',
])

function validSession(platform, file) {
	if (!fs.existsSync(file)) return false
	try {
		const state = JSON.parse(fs.readFileSync(file, 'utf8'))
		const now = Date.now() / 1000
		return state.cookies?.some(cookie => {
			const unexpired = cookie.expires === -1 || cookie.expires === 0 || cookie.expires > now
			if (!unexpired) return false
			return cookie.domain.includes('pinterest.com') && cookie.name === '_auth' && cookie.value === '1'
		}) ?? false
	} catch { return false }
}

/** Count media files anywhere under a queue folder, ignoring Posted/Skipped. */
function countMedia(folder) {
	let total = 0
	const walk = (dir) => {
		let entries = []
		try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (/^(?:posted|archive|skipped|trash)$/i.test(entry.name)) continue
				walk(path.join(dir, entry.name))
			} else if (MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
				total++
			}
		}
	}
	walk(folder)
	return total
}

ensureDirs()

let healthy = true
const warnings = []

console.log('\nSocial Automation Doctor — Pinterest Pro')
console.log('='.repeat(52))

// ── Runtime ──────────────────────────────────
const nodeMajor = Number(process.versions.node.split('.')[0])
const nodeOkay = nodeMajor >= 20
healthy &&= nodeOkay
console.log(`${nodeOkay ? '✓' : '✗'} Node.js ${process.versions.node}${nodeOkay ? '' : ' (20 or newer required)'}`)

let browserOkay = false
try {
	const browserPath = chromium.executablePath()
	browserOkay = fs.existsSync(browserPath)
} catch { browserOkay = false }
healthy &&= browserOkay
console.log(`${browserOkay ? '✓' : '✗'} Chromium${browserOkay ? ' installed' : ' missing — run START.bat, or: npx playwright install chromium'}`)

console.log(`✓ Today (Asia/Dhaka): ${todayInDhaka()}`)

// ── Folders ──────────────────────────────────
console.log('\nFolders')
console.log('-'.repeat(52))
console.log(`  Content root: ${contentRoot()}`)
const pQueue = FOLDER.pinterest.queue
const pCount = countMedia(pQueue)
console.log(`  Pinterest queue: ${pCount} media file(s)`)
console.log(`    ${pQueue}`)
console.log(`  History CSV: ${HISTORY_FILE}`)

// ── Automation settings ──────────────────────
const automation = loadAutomationSettings()
console.log('\nSchedule')
console.log('-'.repeat(52))
console.log(`  ${automation.autoStart ? '✓' : '○'} Auto start: ${automation.autoStart ? `ON at ${automation.postTimes.join(', ')} (Asia/Dhaka)` : 'OFF — posts only when you press a button'}`)
if (automation.autoStart && automation.nextRunAt) {
	const next = new Date(automation.nextRunAt)
	const mins = Math.round((next.getTime() - Date.now()) / 60000)
	console.log(`    Next round: ${next.toLocaleString('en-US', { timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (Dhaka)${mins > 0 ? ` — in ${mins} min` : ''}`)
}
console.log(`  ${automation.realPosting ? '✓' : '○'} Real posting: ${automation.realPosting ? 'ON — publishes live' : 'OFF — dry run only'}`)
console.log(`  Pinterest automation: ${automation.enabledPlatforms.pinterest ? 'ON' : 'OFF'}`)
console.log(`  Human gap: ${automation.minGap}–${automation.maxGap} min per account · hard stop ${automation.hardStop}`)
console.log(`  Daily cap: ${automation.dailyCapPerAccount}/account · ${automation.postsPerAccountPerRound} post(s) per account per round`)
console.log(`  🛡️ Anti-bot & Warm-up: ${automation.warmupMode ? 'ON (Safe Growth Ramp)' : 'OFF'} · Pre-post browsing: ${automation.prePostWarmup ? 'ON' : 'OFF'}`)

const aiKeyCount = String(automation.geminiApiKeys || '').split(/[\n,;]+/).map(k => k.trim()).filter(k => k.length > 10).length
const hasOpenRouter = String(automation.openRouterKey || '').trim().length > 10 && !String(automation.openRouterKey || '').trim().startsWith('AIza')
const preferGemini = String(automation.aiProvider || 'gemini').toLowerCase() === 'gemini'
if (automation.useAi === false) {
	console.log('  ○ AI captions: OFF — file names are used as titles')
} else if (preferGemini) {
	if (aiKeyCount) {
		console.log(`  ✓ AI captions: ON (Free Google Gemini: ${automation.geminiModel || 'gemini-2.5-flash'} · ${aiKeyCount} key(s))`)
	} else {
		console.log(`  ○ AI captions: ON (Free Google Gemini selected — paste your free AIzaSy... key in the AI & Keywords tab)`)
	}
} else if (hasOpenRouter) {
	console.log(`  ✓ AI captions: ON (OpenRouter Primary: ${automation.primaryModel || 'openai/gpt-4o'}, Fallback: ${automation.secondaryModel || 'google/gemini-2.0-flash-001'})`)
} else {
	console.log('  ○ AI captions: ON but no API key saved — falls back to smart offline generator')
}

// ── Accounts ─────────────────────────────────
const accounts = loadAccounts()
const boardStore = loadBoardStore()
let anyLogin = false

for (const platform of PLATFORMS) {
	const slots = savedSessionSlots(platform)
	console.log(`\nPinterest accounts`)
	console.log('-'.repeat(52))

	if (slots.length === 0) {
		console.log('  ○ No accounts connected. Open the dashboard → Accounts → Login.')
		continue
	}

	for (const slot of slots) {
		const key = `${platform}-${slot}`
		const loggedIn = validSession(platform, authFileFor(platform, slot))
		if (loggedIn) anyLogin = true
		const uname = accounts[key]?.username ? `@${accounts[key].username}` : `Account ${slot}`
		const enabled = automation.enabledAccounts?.[key] !== false
		const today = publishedToday(platform, slot)

		const warmup = getAccountWarmupStage(slot)
		const capText = automation.warmupMode ? `${today}/${warmup.safeDailyCap} (Warm-Up Cap)` : `${today}/${automation.dailyCapPerAccount}`
		console.log(`  ${loggedIn ? '✓' : '✗'} #${slot} ${uname}${enabled ? '' : ' [switched off]'}`)
		console.log(`      session: ${loggedIn ? 'verified' : 'expired — log in again'} · posted today: ${capText} · ${warmup.stageLabel}`)

		if (platform === 'pinterest' && loggedIn) {
			const synced = boardNamesForSlot(slot)
			const active = allowedBoards(slot, automation)
			if (synced.length === 0) {
				console.log('      boards: not synced yet — Boards tab → "Sync boards"')
				warnings.push(`Pinterest #${slot} (${uname}) has no synced board list. Pins may fail to find a board.`)
			} else {
				const when = boardStore[key]?.syncedAt
					? new Date(boardStore[key].syncedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
					: 'unknown'
				const detailed = boardsForSlot(slot)
				const totalPins = detailed.reduce((sum, b) => sum + (Number(b.pinCount) || 0), 0)
				console.log(`      boards: ${synced.length} synced (${totalPins} pins) (${when}) · ${active.length} in use`)
				console.log(`      posting into: ${active.slice(0, 5).join(', ')}${active.length > 5 ? `, +${active.length - 5} more` : ''}`)
			}
		}
	}
}

healthy &&= anyLogin
if (!anyLogin) warnings.push('No account has a verified session. Log in from the dashboard before posting.')

// ── Active run ───────────────────────────────
const lock = activeRunLock()
if (lock) {
	console.log(`\n⚠ A run is in progress (${lock.owner}, started ${new Date(lock.startedAt).toLocaleTimeString()}).`)
}

// ── Verdict ──────────────────────────────────
console.log('\n' + '='.repeat(52))
if (warnings.length) {
	console.log('Notes:')
	for (const note of warnings) console.log(`  • ${note}`)
	console.log('')
}
console.log(healthy ? 'Core setup is ready.\n' : 'Setup needs attention. Fix the ✗ item(s) above.\n')
if (!healthy) process.exitCode = 1
