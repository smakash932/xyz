/**
 * Session persistence helpers — one safe place to write Pinterest storage-state files.
 *
 * Why this exists:
 *   Every browser task (warm-up, posting, audit window, close-all) used to call
 *   `context.storageState({ path })` blindly. If that context had been logged out,
 *   the good session on disk was overwritten, and a window closed by the user
 *   could not be saved at all (the context was already gone). Result: an account
 *   showed "Session Expired" even right after the user logged in again.
 *
 * Rules enforced here:
 *   1. Only an authenticated state (`_auth=1`) replaces the session file.
 *   2. Writes are atomic (temp file + rename) so a crash never leaves a broken file.
 *   3. The last authenticated state is also kept as `*.last-good.json`.
 *   4. When Pinterest explicitly logged the context out (`_auth=0`), the file is
 *      updated so the dashboard honestly shows "Session Expired", but the
 *      last-good backup is left untouched.
 */

import fs from 'node:fs'
import path from 'node:path'

export function isPinterestAuthCookie(cookie) {
	return Boolean(cookie)
		&& String(cookie.domain || '').includes('pinterest.com')
		&& cookie.name === '_auth'
		&& cookie.value === '1'
}

export function cookiesAuthenticated(cookies) {
	if (!Array.isArray(cookies)) return false
	const now = Date.now() / 1000
	return cookies.some(c => isPinterestAuthCookie(c)
		&& (c.expires === -1 || c.expires === 0 || c.expires == null || c.expires > now))
}

/** True when Pinterest itself set `_auth=0` (an explicit logged-out signal). */
export function cookiesExplicitlyLoggedOut(cookies) {
	if (!Array.isArray(cookies)) return false
	const auth = cookies.find(c => String(c.domain || '').includes('pinterest.com') && c.name === '_auth')
	return Boolean(auth) && auth.value !== '1'
}

export function lastGoodFileFor(authFile) {
	return authFile.replace(/\.storage-state\.json$/i, '.storage-state.last-good.json')
}

function writeJsonAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
	try {
		fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
		fs.renameSync(tmp, file)
	} finally {
		try { fs.unlinkSync(tmp) } catch { /* already renamed */ }
	}
}

/** Read and parse a storage-state file. Returns null when missing or broken. */
export function readStorageState(file) {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
		return parsed && Array.isArray(parsed.cookies) ? parsed : null
	} catch {
		return null
	}
}

export function storageFileAuthenticated(file) {
	return cookiesAuthenticated(readStorageState(file)?.cookies)
}

/**
 * Persist a browser context's session only when it is safe to do so.
 *
 * Uses `context.cookies()` directly instead of `context.storageState()` because
 * Playwright's `storageState()` spawns a temporary tab and navigates to every
 * third-party iframe origin (ct.pinterest.com, recaptcha.net, rubiconproject.com, etc.)
 * to dump localStorage — which causes visible tab flashes/reloads every few seconds!
 *
 * @param {import('playwright').BrowserContext} context
 * @param {string} authFile
 * @returns {Promise<{ saved: boolean, status: 'authenticated'|'logged-out'|'unknown'|'context-closed' }>}
 */
export async function saveSessionSafely(context, authFile) {
	if (!context || !authFile) return { saved: false, status: 'unknown' }
	let cookies
	try {
		cookies = await context.cookies()
	} catch {
		return { saved: false, status: 'context-closed' }
	}

	const state = {
		cookies: Array.isArray(cookies) ? cookies : [],
		origins: [],
	}

	if (cookiesAuthenticated(state.cookies)) {
		try {
			writeJsonAtomic(authFile, state)
			writeJsonAtomic(lastGoodFileFor(authFile), state)
			return { saved: true, status: 'authenticated' }
		} catch {
			return { saved: false, status: 'authenticated' }
		}
	}

	if (cookiesExplicitlyLoggedOut(state.cookies)) {
		// Pinterest really ended this session — reflect it on disk so the dashboard
		// shows "Session Expired" instead of pretending the account still works.
		try { writeJsonAtomic(authFile, state) } catch { /**/ }
		return { saved: true, status: 'logged-out' }
	}

	// No auth cookie at all (blank/odd context) — never clobber the file.
	return { saved: false, status: 'unknown' }
}

/** Throw a clear SESSION_EXPIRED error if the saved file is not authenticated. */
export function assertSessionFile(authFile, slot) {
	if (!fs.existsSync(authFile)) {
		throw new Error(`SESSION_EXPIRED — Pinterest Account #${slot} is not logged in. Click Login on the Accounts tab.`)
	}
	if (!storageFileAuthenticated(authFile)) {
		throw new Error(`SESSION_EXPIRED — Pinterest Account #${slot} session has expired. Click Login on the Accounts tab.`)
	}
}
