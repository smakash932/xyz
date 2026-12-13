/**
 * Sprint 1 — Session Capture
 *
 * Manual login করার পর browser session ধরে রাখে।
 * কখনো username বা password type করে না।
 *
 * Usage:
 *   node src/auth/capture-session.js --platform=pinterest
 */

import readline from 'node:readline'
import { launchPersistentBrowserContext } from '../shared/browser.js'

import {
	PLATFORMS,
	authFileFor,
	profileDirFor,
	ensureDirs,
} from '../shared/paths.js'
import { selectors } from '../shared/selectors.js'
import { createLogger } from '../shared/logger.js'
import { saveSessionSafely, cookiesAuthenticated } from '../shared/session.js'

const log = createLogger('auth')

// ──────────────────────────────────────────────
// CLI args
// ──────────────────────────────────────────────

const args = Object.fromEntries(
	process.argv.slice(2).map((a) => {
		const [k, v] = a.replace(/^--/, '').split('=')
		return [k, v ?? true]
	}),
)

const platform = args.platform || 'pinterest'
const slot = args.slot ? parseInt(args.slot, 10) : 1

if (!PLATFORMS.includes(platform)) {
	console.error(
		`[auth] Invalid platform: ${platform}. Active platform: ${PLATFORMS.join(', ')}\n` +
		`  npm run auth:pinterest`,
	)
	process.exit(1)
}
if (!Number.isInteger(slot) || slot < 1) {
	console.error('[auth] --slot must be a positive integer (e.g. --slot=2)')
	process.exit(1)
}

// ──────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────

ensureDirs()

const profileDir = profileDirFor(platform, slot)
const authFile = authFileFor(platform, slot)
const homeUrl = selectors[platform].urls.home

log.info(`Starting session capture for: ${platform} #${slot}`)
log.info(`Profile directory: ${profileDir}`)

const context = await launchPersistentBrowserContext(profileDir, {
	headless: false,
	viewport: null,
	acceptDownloads: false,
})

// SIGINT handler — save session only if authenticated before exiting
let saved = false
async function saveAndExit() {
	if (!saved) {
		saved = true
		log.info('SIGINT received — checking session before exit...')
		try {
			const res = await saveSessionSafely(context, authFile)
			if (res.saved && res.status === 'authenticated') {
				log.info(`Authenticated session saved to: ${authFile}`)
			} else {
				log.warn('Not logged in — existing session file was not overwritten with an empty state.')
			}
		} catch (err) {
			log.error('Could not save session:', err.message)
		}
		await context.close().catch(() => {})
	}
	process.exit(0)
}

process.on('SIGINT', saveAndExit)

try {
	const page = context.pages()[0] ?? await context.newPage()
	await page.goto(homeUrl, { timeout: 60000 })

	// ──────────────────────────────────────────
	// Instructions to the human
	// ──────────────────────────────────────────
	console.log('\n' + '='.repeat(60))
	console.log(`  MANUAL LOGIN REQUIRED — ${platform.toUpperCase()}`)
	console.log('='.repeat(60))
	console.log(`
  A browser window just opened showing Pinterest.

  Please do the following:

  1. Log in with your account credentials
  2. Complete any 2FA or CAPTCHA that appears
  3. Wait until the normal home feed is fully visible
     (you should see posts/pins, not a login form)

  When you are fully logged in and see the home feed,
  come back to this terminal and press ENTER.
`)
	console.log('='.repeat(60) + '\n')

	// ──────────────────────────────────────────
	// Wait for Enter
	// ──────────────────────────────────────────
	await waitForEnter()

	// ──────────────────────────────────────────
	// Verify the session
	// ──────────────────────────────────────────
	log.step(7, 'Verifying session cookies...')

	const cookies = await context.cookies()
	const cookieNames = cookies.map((c) => c.name)

	// Pinterest's "_auth" cookie is the reliable signal: "1" means authenticated.
	const sessionFound = cookiesAuthenticated(cookies)

	if (!sessionFound) {
		log.warn('A verified authenticated session was not found. Cookie names present (no values):')
		log.warn(cookieNames.join(', '))
		throw new Error('Login was not verified, so no session was saved. Log in fully and try again.')
	} else {
		log.info('Session cookie verified successfully.')
	}

	// ──────────────────────────────────────────
	// Save
	// ──────────────────────────────────────────
	log.step(8, `Saving session to: ${authFile}`)
	await saveSessionSafely(context, authFile)
	saved = true

	// chmod 600 on Unix-like systems
	try {
		const { chmod } = await import('node:fs/promises')
		await chmod(authFile, 0o600)
	} catch {
		// Windows does not support chmod — that is fine
	}

	console.log('\n' + '='.repeat(60))
	console.log('  SESSION SAVED')
	console.log('='.repeat(60))
	console.log(`
  File: ${authFile}

  IMPORTANT: This file stores your Pinterest session cookies.
  - Do NOT commit it to git (already in .gitignore)
  - Do NOT upload it or share it

  Next steps:
    npm run boards:sync    (sync your Pinterest boards)
    npm run run:queue:dry  (test the pin scheduler)
`)
	console.log('='.repeat(60) + '\n')
} finally {
	await context.close()
}

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function waitForEnter() {
	return new Promise((resolve) => {
		const rl = readline.createInterface({ input: process.stdin })
		rl.once('line', () => {
			rl.close()
			resolve()
		})
	})
}


