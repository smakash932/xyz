/**
 * Error হলে screenshot + HTML সেভ করে।
 * এগুলোই selector ঠিক করার একমাত্র নির্ভরযোগ্য উৎস।
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { ERROR_DIR } from './paths.js'

async function pruneOldDumps(maxFiles = 200) {
	try {
		const files = await fs.readdir(ERROR_DIR)
		if (files.length <= maxFiles) return
		const entries = await Promise.all(files.map(async file => {
			const fullPath = path.join(ERROR_DIR, file)
			const stat = await fs.stat(fullPath)
			return { fullPath, modifiedAt: stat.mtimeMs }
		}))
		entries.sort((a, b) => a.modifiedAt - b.modifiedAt)
		for (const entry of entries.slice(0, entries.length - maxFiles)) {
			await fs.unlink(entry.fullPath).catch(() => {})
		}
	} catch { /** best-effort cleanup only */ }
}

/**
 * @param {import('playwright').Page} page
 * @param {string} label - যেমন 'pinterest-publish-failed'
 * @returns {Promise<string>} artifact-এর base path (extension ছাড়া)
 */
export async function dumpDebug(page, label) {
	await fs.mkdir(ERROR_DIR, { recursive: true })

	const iso = new Date().toISOString().replace(/[:.]/g, '-')
	const safeLabel = label.replace(/[^a-z0-9-]/gi, '-')
	const base = path.join(ERROR_DIR, `${safeLabel}-${iso}`)

	try {
		await page.screenshot({ path: `${base}.png`, fullPage: true })
	} catch {
		// page বন্ধ হয়ে গেলে screenshot নেওয়া যাবে না
	}

	try {
		const html = await page.content()
		await fs.writeFile(`${base}.html`, html, 'utf8')
	} catch {
		// একই কারণ
	}

	console.error(`[debug] artifacts saved: ${base}.{png,html}`)
	await pruneOldDumps()

	return base
}
