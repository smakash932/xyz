/**
 * Sync the real Pinterest board list for one or every logged-in account.
 *
 * Usage:
 *   npm run boards:sync              all logged-in Pinterest accounts
 *   npm run boards:sync -- --slot=4  just account #4
 *   npm run boards:sync -- --show    print what is already cached, no browser
 *
 * Pinterest keeps the board dropdown locked until a draft has media, so this
 * uploads a small throwaway image per account. Nothing is ever published.
 */

import { savedSessionSlots, loadAccounts, ensureDirs } from '../../shared/paths.js'
import { createLogger } from '../../shared/logger.js'
import { syncAccountBoards, loadBoardStore, boardNamesForSlot } from './boards.js'

const log = createLogger('boards')

const args = Object.fromEntries(
	process.argv.slice(2).map((a) => {
		const [k, v] = a.replace(/^--/, '').split('=')
		return [k, v ?? true]
	}),
)

ensureDirs()

const accounts = loadAccounts()
const nameFor = slot => accounts[`pinterest-${slot}`]?.username
	? `@${accounts[`pinterest-${slot}`].username}`
	: `Account ${slot}`

// ── --show: report the cache and exit ─────────
if (args.show) {
	const store = loadBoardStore()
	const slots = savedSessionSlots('pinterest')
	console.log('\nCached Pinterest boards')
	console.log('='.repeat(52))
	if (slots.length === 0) {
		console.log('No Pinterest account is logged in yet.\n')
	} else {
		for (const slot of slots) {
			const names = boardNamesForSlot(slot)
			const when = store[`pinterest-${slot}`]?.syncedAt
			console.log(`\n#${slot} ${nameFor(slot)}`)
			if (names.length) {
				console.log(`  ${names.length} board(s), synced ${when ? new Date(when).toLocaleString() : 'unknown'}`)
				names.forEach(n => console.log(`    - ${n}`))
			} else {
				console.log('  no boards cached — run: npm run boards:sync')
			}
		}
		console.log('')
	}
	process.exit(0)
}

// ── Which accounts to read ────────────────────
const requested = args.slot ? Number(args.slot) : null
if (requested !== null && (!Number.isInteger(requested) || requested < 1)) {
	console.error('--slot must be a positive whole number')
	process.exit(1)
}

const slots = requested !== null ? [requested] : savedSessionSlots('pinterest')

if (slots.length === 0) {
	console.error('\nNo logged-in Pinterest account found.')
	console.error('Start the dashboard (START.bat) and log in from the Accounts tab first.\n')
	process.exit(1)
}

const headless = !(args.visible === true || args.visible === 'true')

console.log(`\nReading boards for ${slots.length} Pinterest account(s)...\n`)

let ok = 0
let failed = 0

for (const slot of slots) {
	const result = await syncAccountBoards({ slot, headless, logger: log })
	if (result.ok) {
		ok++
		console.log(`✓ #${slot} ${nameFor(slot)} — ${result.boards.length} board(s): ${result.boards.map(b => b.name).join(', ')}\n`)
	} else {
		failed++
		console.log(`✗ #${slot} ${nameFor(slot)} — ${result.error}\n`)
	}
}

console.log('='.repeat(52))
console.log(`Done. ${ok} synced, ${failed} failed.`)
if (failed) {
	console.log('An account with no boards will get one created automatically on its first pin')
	console.log('while "create the board if missing" stays on in the Boards tab.')
}
console.log('')

if (ok === 0) process.exitCode = 1
