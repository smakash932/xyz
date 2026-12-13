import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import {
	FOLDER,
	AUTH_DIR,
	DATA_DIR,
	PRIVATE_DIR,
	ACCOUNTS_FILE,
	AUTOMATION_SETTINGS_FILE,
	authFileFor,
	savedSessionSlots,
	loadAccounts,
	contentRoot,
	todayInDhaka,
	PLATFORMS,
} from './paths.js'
import { boardNamesForSlot } from '../platforms/pinterest/boards.js'
import { storageFileAuthenticated } from './session.js'

/**
 * Environment self-check used by the dashboard's Diagnostics panel.
 * Read-only apart from creating any missing folders.
 */
export async function runEnvironmentDiagnostic() {
	const report = {
		timestamp: new Date().toISOString(),
		dhakaTime: new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka' }),
		dhakaDate: todayInDhaka(),
		contentRoot: contentRoot(),
		checks: [],
		allPassed: true,
	}

	function addCheck(name, passed, detail) {
		report.checks.push({ name, passed, detail })
		if (!passed) report.allPassed = false
	}

	// 1. Node runtime
	const nodeMajor = Number(process.versions.node.split('.')[0])
	addCheck('Node.js', nodeMajor >= 20, `v${process.versions.node}${nodeMajor >= 20 ? '' : ' — version 20 or newer is required'}`)

	// 2. Content folders
	try {
		for (const platform of PLATFORMS) {
			fs.mkdirSync(FOLDER[platform].queue, { recursive: true })
			fs.mkdirSync(FOLDER[platform].posted, { recursive: true })
		}
		fs.mkdirSync(FOLDER.skipped, { recursive: true })
		addCheck('Content folders', true, `Ready under ${contentRoot()}`)
	} catch (err) {
		addCheck('Content folders', false, err.message)
	}

	// 3. Writable data + private directories
	try {
		for (const dir of [DATA_DIR, PRIVATE_DIR, AUTH_DIR]) {
			fs.mkdirSync(dir, { recursive: true })
			const probe = path.join(dir, `.write-test-${process.pid}`)
			fs.writeFileSync(probe, 'ok')
			fs.unlinkSync(probe)
		}
		addCheck('Settings storage', true, 'data/ and private/ are writable')
	} catch (err) {
		addCheck('Settings storage', false, `Cannot write settings: ${err.message}`)
	}

	// 4. Playwright Chromium
	try {
		const execPath = chromium.executablePath()
		const exists = fs.existsSync(execPath)
		addCheck('Chromium browser', exists, exists ? execPath : 'Chromium is missing — run START.bat or: npx playwright install chromium')
	} catch (err) {
		addCheck('Chromium browser', false, err.message)
	}

	// 5. Pinterest Sessions
	const accounts = loadAccounts()
	for (const platform of PLATFORMS) {
		const label = 'Pinterest accounts'
		try {
			const allSlots = savedSessionSlots(platform).filter(slot => fs.existsSync(authFileFor(platform, slot)))
			const validSlots = allSlots.filter(slot => storageFileAuthenticated(authFileFor(platform, slot)))
			const expiredSlots = allSlots.filter(slot => !validSlots.includes(slot))
			const fmt = slot => accounts[`${platform}-${slot}`]?.username
				? `@${accounts[`${platform}-${slot}`].username}`
				: `#${slot}`
			const detail = allSlots.length === 0
				? 'No saved session. Open the Accounts tab and log in.'
				: `${validSlots.length}/${allSlots.length} verified (${validSlots.map(fmt).join(', ') || 'none'})` +
				  (expiredSlots.length ? ` · EXPIRED: ${expiredSlots.map(fmt).join(', ')} (click Login on Accounts tab)` : '')
			addCheck(label, validSlots.length > 0 && expiredSlots.length === 0, detail)
		} catch (err) {
			addCheck(label, false, err.message)
		}
	}

	// 6. Pinterest board lists — the usual cause of "board not found"
	try {
		const slots = savedSessionSlots('pinterest')
		if (slots.length === 0) {
			addCheck('Pinterest boards', true, 'No Pinterest account connected yet.')
		} else {
			const missing = slots.filter(slot => boardNamesForSlot(slot).length === 0)
			addCheck(
				'Pinterest boards',
				missing.length === 0,
				missing.length === 0
					? `Board lists synced for all ${slots.length} account(s).`
					: `Not synced for account(s) ${missing.map(s => `#${s}`).join(', ')}. Open the Boards tab and press "Sync boards".`,
			)
		}
	} catch (err) {
		addCheck('Pinterest boards', false, err.message)
	}

	// 7. Settings file readable
	try {
		if (fs.existsSync(AUTOMATION_SETTINGS_FILE)) {
			JSON.parse(fs.readFileSync(AUTOMATION_SETTINGS_FILE, 'utf8'))
			addCheck('Settings file', true, 'automation-settings.json is valid JSON')
		} else {
			addCheck('Settings file', true, 'Using defaults — nothing saved yet')
		}
	} catch (err) {
		addCheck('Settings file', false, `automation-settings.json is corrupt: ${err.message}`)
	}

	// 8. Accounts file readable
	try {
		if (fs.existsSync(ACCOUNTS_FILE)) {
			JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))
			addCheck('Accounts file', true, 'accounts.json is valid JSON')
		} else {
			addCheck('Accounts file', true, 'No accounts saved yet')
		}
	} catch (err) {
		addCheck('Accounts file', false, `accounts.json is corrupt: ${err.message}`)
	}

	// 9. Timezone support
	try {
		addCheck('Asia/Dhaka timezone', true, `Current Dhaka time: ${report.dhakaTime}`)
	} catch (err) {
		addCheck('Asia/Dhaka timezone', false, err.message)
	}

	return report
}
