/**
 * Native Windows Folder Picker & 100% Free GitHub OTA Auto-Updater
 *
 * - pickNativeFolder(): Opens a real topmost Windows Explorer folder-picker dialog
 *   so users/students can select their Upload Queue folder on-screen with 1 click.
 * - checkForAppUpdate() / applyAppUpdate(): Pulls clean code updates directly from
 *   a public GitHub repository over HTTPS (no git CLI required on student PCs!)
 *   while strictly preserving private/ (sessions & accounts), data/ (settings & history),
 *   and the user's Pinterest Upload Queue folders.
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { ROOT } from './paths.js'

export const VERSION_FILE = path.join(ROOT, 'version.json')

export function getLocalVersionInfo() {
	const fallback = {
		version: '5.1.0',
		releasedAt: '2026-12-13',
		updateRepo: '',
		branch: 'main',
		notes: '',
	}
	try {
		if (!fs.existsSync(VERSION_FILE)) return fallback
		const parsed = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'))
		return {
			version: String(parsed?.version || fallback.version).trim(),
			releasedAt: String(parsed?.releasedAt || fallback.releasedAt).trim(),
			updateRepo: normalizeRepoSlug(parsed?.updateRepo || ''),
			branch: String(parsed?.branch || 'main').trim() || 'main',
			notes: String(parsed?.notes || '').trim(),
		}
	} catch {
		return fallback
	}
}

export function normalizeRepoSlug(input) {
	const raw = String(input || '').trim()
	if (!raw) return ''
	const urlMatch = raw.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/|$)/i)
	if (urlMatch) return urlMatch[1]
	const slugMatch = raw.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/)
	return slugMatch ? slugMatch[1] : ''
}

export function saveUpdateRepoConfig(repoInput, branchInput = 'main') {
	const slug = normalizeRepoSlug(repoInput)
	if (repoInput && String(repoInput).trim() && !slug) {
		throw new Error('Use GitHub format "username/repo" or "https://github.com/username/repo".')
	}
	const current = getLocalVersionInfo()
	const next = {
		...current,
		updateRepo: slug,
		branch: String(branchInput || current.branch || 'main').trim() || 'main',
	}
	fs.writeFileSync(VERSION_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8')
	return next
}

export function compareSemver(a, b) {
	const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0)
	const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0)
	for (let i = 0; i < 3; i++) {
		const da = pa[i] || 0
		const db = pb[i] || 0
		if (da > db) return 1
		if (da < db) return -1
	}
	return 0
}

/**
 * Open a native Windows folder selection dialog on top of the browser window.
 * @param {string} [initialDir]
 * @returns {Promise<{ ok: boolean, cancelled: boolean, path?: string, error?: string }>}
 */
export function pickNativeFolder(initialDir = '') {
	return new Promise((resolve) => {
		if (process.platform !== 'win32') {
			resolve({ ok: false, cancelled: false, error: 'Native folder dialog is supported on Windows. Type the folder path directly.' })
			return
		}
		const safeInit = initialDir && fs.existsSync(initialDir) ? path.resolve(initialDir) : ''
		const psScript = [
			'Add-Type -AssemblyName System.Windows.Forms',
			'Add-Type -AssemblyName System.Drawing',
			'[System.Windows.Forms.Application]::EnableVisualStyles()',
			'$owner = New-Object System.Windows.Forms.Form',
			'$owner.TopMost = $true',
			'$owner.ShowInTaskbar = $false',
			'$owner.StartPosition = "CenterScreen"',
			'$owner.Width = 1; $owner.Height = 1; $owner.Opacity = 0',
			'$owner.Show()',
			'$owner.Activate()',
			'$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
			'$dlg.Description = "Select Pinterest Upload Queue Content Root Folder"',
			'$dlg.ShowNewFolderButton = $true',
			safeInit ? `$dlg.SelectedPath = '${safeInit.replace(/'/g, "''")}'` : '',
			'$res = $dlg.ShowDialog($owner)',
			'$owner.Close()',
			'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {',
			'  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
			'  Write-Output $dlg.SelectedPath',
			'}',
		].filter(Boolean).join('; ')

		execFile(
			'powershell.exe',
			['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
			{ timeout: 180_000, windowsHide: true },
			(err, stdout) => {
				if (err) {
					resolve({ ok: false, cancelled: false, error: err.message })
					return
				}
				const picked = String(stdout || '').trim()
				if (!picked) {
					resolve({ ok: true, cancelled: true })
					return
				}
				resolve({ ok: true, cancelled: false, path: path.resolve(picked) })
			},
		)
	})
}

/**
 * Check the configured public GitHub repository for a newer version.json.
 */
export async function checkForAppUpdate() {
	const local = getLocalVersionInfo()
	if (!local.updateRepo) {
		return {
			ok: true,
			repoConfigured: false,
			currentVersion: local.version,
			latestVersion: local.version,
			updateAvailable: false,
			updateRepo: '',
			branch: local.branch,
			notes: '',
		}
	}

	const rawUrl = `https://raw.githubusercontent.com/${local.updateRepo}/${encodeURIComponent(local.branch)}/version.json?t=${Date.now()}`
	const res = await fetch(rawUrl, {
		headers: { 'Accept': 'application/json', 'Cache-Control': 'no-cache' },
	})
	if (!res.ok) {
		throw new Error(`Could not reach GitHub repo (${local.updateRepo}@${local.branch} — HTTP ${res.status}). Make sure the repository is Public and contains version.json.`)
	}
	const remote = await res.json()
	const remoteVer = String(remote?.version || local.version).trim()
	const isNewer = compareSemver(remoteVer, local.version) > 0

	return {
		ok: true,
		repoConfigured: true,
		currentVersion: local.version,
		latestVersion: remoteVer,
		updateAvailable: isNewer,
		updateRepo: local.updateRepo,
		branch: local.branch,
		releasedAt: String(remote?.releasedAt || ''),
		notes: String(remote?.notes || ''),
		checkedAt: new Date().toISOString(),
	}
}

function copyDirClean(src, dest, excludeFiles = new Set()) {
	if (!fs.existsSync(src)) return
	fs.mkdirSync(dest, { recursive: true })
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		if (excludeFiles.has(entry.name)) continue
		const s = path.join(src, entry.name)
		const d = path.join(dest, entry.name)
		if (entry.isDirectory()) {
			copyDirClean(s, d, excludeFiles)
		} else if (entry.isFile()) {
			fs.copyFileSync(s, d)
		}
	}
}

/**
 * Download and apply code-only update from GitHub without touching private/, data/, or content folders.
 */
export async function applyAppUpdate() {
	const local = getLocalVersionInfo()
	if (!local.updateRepo) {
		throw new Error('No GitHub update repository is configured yet.')
	}

	const zipUrl = `https://codeload.github.com/${local.updateRepo}/zip/refs/heads/${encodeURIComponent(local.branch)}`
	const res = await fetch(zipUrl)
	if (!res.ok) {
		throw new Error(`Failed to download update archive from GitHub (HTTP ${res.status}).`)
	}

	const buf = Buffer.from(await res.arrayBuffer())
	const stageRoot = path.join(os.tmpdir(), `pinterest-pro-ota-${Date.now()}`)
	const zipFile = path.join(stageRoot, 'update.zip')
	const extractDir = path.join(stageRoot, 'extracted')
	await fsPromises.mkdir(extractDir, { recursive: true })
	await fsPromises.writeFile(zipFile, buf)

	try {
		await new Promise((resolve, reject) => {
			execFile(
				'powershell.exe',
				[
					'-NoProfile',
					'-Command',
					`Expand-Archive -Path '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
				],
				{ timeout: 60_000, windowsHide: true },
				(err) => (err ? reject(err) : resolve()),
			)
		})

		// GitHub archives extract into <repo>-<branch>/ (or direct root)
		const topEntries = fs.readdirSync(extractDir, { withFileTypes: true })
		let pkgRoot = extractDir
		if (topEntries.length === 1 && topEntries[0].isDirectory()) {
			pkgRoot = path.join(extractDir, topEntries[0].name)
		}

		if (!fs.existsSync(path.join(pkgRoot, 'src', 'server.js'))) {
			throw new Error('Downloaded GitHub archive does not contain src/server.js.')
		}

		// Strictly overwrite ONLY safe code/docs paths — NEVER touch private/ or data/!
		copyDirClean(path.join(pkgRoot, 'src'), path.join(ROOT, 'src'))
		if (fs.existsSync(path.join(pkgRoot, 'prompts'))) {
			copyDirClean(path.join(pkgRoot, 'prompts'), path.join(ROOT, 'prompts'))
		}
		for (const file of ['START.bat', 'package.json', 'package-lock.json', 'AGENTS.md', 'README.md', 'MODEL-GUIDE.md']) {
			const candidate = path.join(pkgRoot, file)
			if (fs.existsSync(candidate)) {
				fs.copyFileSync(candidate, path.join(ROOT, file))
			}
		}

		let remoteMeta = {}
		const remoteVerPath = path.join(pkgRoot, 'version.json')
		if (fs.existsSync(remoteVerPath)) {
			try { remoteMeta = JSON.parse(fs.readFileSync(remoteVerPath, 'utf8')) } catch {}
		}

		const updatedInfo = {
			version: String(remoteMeta.version || local.version).trim(),
			releasedAt: String(remoteMeta.releasedAt || new Date().toISOString().slice(0, 10)).trim(),
			updateRepo: local.updateRepo,
			branch: local.branch,
			notes: String(remoteMeta.notes || '').trim(),
		}
		fs.writeFileSync(VERSION_FILE, JSON.stringify(updatedInfo, null, 2) + '\n', 'utf8')
		return { ok: true, updatedInfo }
	} finally {
		await fsPromises.rm(stageRoot, { recursive: true, force: true }).catch(() => {})
	}
}
