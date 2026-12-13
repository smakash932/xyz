/**
 * Cheap pre-flight check: syntax-only. Run with `npm run check`.
 *
 * - every .js under src/ is passed through `node --check`
 * - the dashboard's inline <script> blocks are compiled with new Function()
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const srcDir = path.dirname(fileURLToPath(import.meta.url))

function javascriptFiles(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const fullPath = path.join(dir, entry.name)
		if (entry.isDirectory()) return javascriptFiles(fullPath)
		return entry.name.endsWith('.js') ? [fullPath] : []
	})
}

let failed = false
let checked = 0

for (const file of javascriptFiles(srcDir)) {
	const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
	checked++
	if (result.status !== 0) {
		failed = true
		console.error(result.stderr || `Syntax check failed: ${file}`)
	}
}

// Dashboard inline scripts
try {
	const htmlPath = path.join(srcDir, 'dashboard.html')
	const html = fs.readFileSync(htmlPath, 'utf8')

	// Match every non-empty, non-src <script> block, not just the first one.
	const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
		.map(match => match[1])
		.filter(code => code.trim().length > 0)

	if (blocks.length === 0) throw new Error('no inline <script> block was found')

	blocks.forEach((code, index) => {
		try {
			new Function(code)
		} catch (err) {
			throw new Error(`script block #${index + 1}: ${err.message}`)
		}
	})

	// Catch unbalanced markup early — a stray tag silently breaks the layout.
	const openDivs = (html.match(/<div\b/gi) || []).length
	const closeDivs = (html.match(/<\/div>/gi) || []).length
	if (openDivs !== closeDivs) {
		throw new Error(`unbalanced <div> tags: ${openDivs} opened, ${closeDivs} closed`)
	}

	checked++
	console.log(`  dashboard.html: ${blocks.length} script block(s) OK, ${openDivs} balanced <div> pairs`)
} catch (err) {
	failed = true
	console.error(`Dashboard error: ${err.message}`)
}

if (failed) {
	process.exitCode = 1
} else {
	console.log(`All ${checked} source file(s) passed syntax checks.`)
}
