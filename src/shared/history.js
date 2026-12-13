import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { HISTORY_FILE, DATA_DIR } from './paths.js'

const COLUMNS = ['timestamp', 'platform', 'account', 'file', 'board', 'mode', 'status', 'url', 'error']

function csvValue(value) {
	const text = String(value ?? '')
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export async function appendHistory(record) {
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const exists = fs.existsSync(HISTORY_FILE)
	const size = exists ? fs.statSync(HISTORY_FILE).size : 0
	const needsHeader = !exists || size === 0
	const row = COLUMNS.map(column => csvValue(record[column])).join(',') + '\n'
	if (needsHeader) {
		// UTF-8 BOM keeps Bengali and other Unicode text readable in Microsoft Excel.
		await fsPromises.appendFile(HISTORY_FILE, '\uFEFF' + COLUMNS.join(',') + '\n' + row, 'utf8')
	} else {
		let prefix = ''
		try {
			const fd = fs.openSync(HISTORY_FILE, 'r')
			try {
				const buf = Buffer.alloc(1)
				fs.readSync(fd, buf, 0, 1, size - 1)
				if (buf[0] !== 10 && buf[0] !== 13) prefix = '\n'
			} finally {
				fs.closeSync(fd)
			}
		} catch {}
		await fsPromises.appendFile(HISTORY_FILE, prefix + row, 'utf8')
	}
}

export function historyCsv() {
	if (!fs.existsSync(HISTORY_FILE)) return '\uFEFF' + COLUMNS.join(',') + '\n'
	return fs.readFileSync(HISTORY_FILE)
}

/**
 * Recent history rows, newest first, for the dashboard log table.
 * @param {number} [limit=200]
 */
export function recentHistory(limit = 200) {
	if (!fs.existsSync(HISTORY_FILE)) return []
	try {
		const text = fs.readFileSync(HISTORY_FILE, 'utf8').replace(/^\uFEFF/, '')
		const lines = text.split(/\r?\n/).filter(Boolean)
		if (lines.length <= 1) return []

		const header = splitCsvLine(lines[0])
		return lines.slice(1).reverse()
			.map(line => {
				const cells = splitCsvLine(line)
				return Object.fromEntries(header.map((key, i) => [key, cells[i] ?? '']))
			})
			.filter(row => row.platform === 'pinterest' && /^\d{4}-\d{2}-\d{2}/.test(row.timestamp || ''))
			.slice(0, limit)
	} catch {
		return []
	}
}

function splitCsvLine(line) {
	const out = []
	let current = ''
	let inQuotes = false

	for (let i = 0; i < line.length; i++) {
		const char = line[i]
		if (inQuotes) {
			if (char === '"' && line[i + 1] === '"') { current += '"'; i++ }
			else if (char === '"') inQuotes = false
			else current += char
		} else if (char === '"') {
			inQuotes = true
		} else if (char === ',') {
			out.push(current)
			current = ''
		} else {
			current += char
		}
	}

	out.push(current)
	return out
}
