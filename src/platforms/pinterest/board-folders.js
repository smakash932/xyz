/**
 * Pinterest Board Subfolder Automation & Mapping Suite.
 *
 * Enforces:
 *   - Account N - @handle/Images/<Board Name>/
 *   - Account N - @handle/Videos/<Board Name>/
 *
 * Handles:
 *   - Windows-safe folder name sanitation & bidirectional mapping (data/board-folder-map.json)
 *   - Automated folder creation on startup, post-sync, and pre-round
 *   - Missing folder detection and account folder tree status
 *   - Safe manual deletion of inactive board folders with user confirmation
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'

import {
	BOARD_FOLDER_MAP_FILE,
	DATA_DIR,
	FOLDER,
	accountQueueDir,
	ensureDirs,
	loadAccounts,
	savedSessionSlots,
} from '../../shared/paths.js'
import { boardsForSlot, loadBoardStore } from './boards.js'

export const WINDOWS_ILLEGAL_CHAR_REGEX = /[\\/:*?"<>|]/

const IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'])
const VID_EXTS = new Set(['.mp4', '.mov', '.avi', '.webm', '.mkv'])
const MEDIA_EXTS = new Set([...IMG_EXTS, ...VID_EXTS])

/**
 * Sanitize a board name for safe usage as a Windows directory.
 * If illegal characters exist, replaces them with a clean dash and collapses spaces.
 * Trims trailing spaces and periods which are illegal on Windows NTFS.
 *
 * @param {string} boardName
 * @returns {{ safeName: string, isSanitized: boolean }}
 */
export function sanitizeBoardFolderName(boardName) {
	const raw = String(boardName ?? '').trim()
	if (!raw) return { safeName: 'Uncategorized', isSanitized: true }

	const hasIllegal = WINDOWS_ILLEGAL_CHAR_REGEX.test(raw)
	if (!hasIllegal) {
		// Even without illegal chars, Windows forbids trailing dots or spaces
		const trimmed = raw.replace(/[.\s]+$/, '')
		return { safeName: trimmed || 'Board', isSanitized: trimmed !== raw }
	}

	const safeName = raw
		.replace(/[\\/:*?"<>|]/g, '-')
		.replace(/\s*-\s*/g, ' - ')
		.replace(/\s+/g, ' ')
		.replace(/[.\s]+$/, '')
		.trim()

	return {
		safeName: safeName || 'Board',
		isSanitized: true,
	}
}

/**
 * Load the persistent board-folder map.
 * Format: { [slot: string]: { [boardName: string]: string } }
 * @returns {Record<string, Record<string, string>>}
 */
export function loadBoardFolderMap() {
	if (!fs.existsSync(BOARD_FOLDER_MAP_FILE)) return {}
	try {
		const parsed = JSON.parse(fs.readFileSync(BOARD_FOLDER_MAP_FILE, 'utf8'))
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
	} catch {
		return {}
	}
}

/**
 * Persist the board-folder map.
 * @param {Record<string, Record<string, string>>} map
 */
export async function saveBoardFolderMap(map) {
	ensureDirs()
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const tmp = path.join(DATA_DIR, `.board-folder-map-${process.pid}-${Date.now()}.tmp`)
	try {
		await fsPromises.writeFile(tmp, JSON.stringify(map, null, 2), 'utf8')
		await fsPromises.rename(tmp, BOARD_FOLDER_MAP_FILE)
	} finally {
		await fsPromises.unlink(tmp).catch(() => {})
	}
}

/**
 * Get the mapped or safe folder name for a given board on an account slot.
 * Automatically records Windows-safe mappings when illegal characters are sanitized.
 *
 * @param {number|string} slot
 * @param {string} boardName
 * @returns {string}
 */
export function getFolderNameForBoard(slot, boardName) {
	const rawName = String(boardName ?? '').trim()
	if (!rawName) return 'Uncategorized'

	const sKey = String(slot)
	const map = loadBoardFolderMap()
	if (map[sKey]?.[rawName]) {
		return map[sKey][rawName]
	}

	const { safeName, isSanitized } = sanitizeBoardFolderName(rawName)
	if (isSanitized && safeName !== rawName) {
		map[sKey] = map[sKey] || {}
		map[sKey][rawName] = safeName
		try {
			fs.writeFileSync(BOARD_FOLDER_MAP_FILE, JSON.stringify(map, null, 2), 'utf8')
		} catch {}
	}

	return safeName
}

/**
 * Reverse lookup: maps a folder name back to the official Pinterest board name.
 *
 * @param {number|string} slot
 * @param {string} folderName
 * @returns {string}
 */
export function getBoardNameFromFolder(slot, folderName) {
	const rawFolder = String(folderName ?? '').trim()
	if (!rawFolder) return ''

	const sNum = parseInt(slot, 10)
	const activeBoards = boardsForSlot(sNum, { includeInactive: true })

	// 1. Exact or case-insensitive match against known board names
	const direct = activeBoards.find(b => b.name.toLowerCase() === rawFolder.toLowerCase())
	if (direct) return direct.name

	// 2. Lookup in data/board-folder-map.json
	const sKey = String(slot)
	const map = loadBoardFolderMap()
	const slotMap = map[sKey] || {}
	for (const [boardName, mappedFolder] of Object.entries(slotMap)) {
		if (mappedFolder.toLowerCase() === rawFolder.toLowerCase()) {
			return boardName
		}
	}

	// 3. Fallback: return folder name as-is
	return rawFolder
}

/**
 * Locate existing account directory on disk (e.g. "Account 1 - @creator_handle"),
 * or default to standard accountQueueDir.
 *
 * @param {number} slot
 * @returns {string}
 */
export function resolveAccountDir(slot) {
	return accountQueueDir('pinterest', Number(slot))
}

/**
 * Ensure both Images/<Board Name>/ and Videos/<Board Name>/ exist for every board of a slot.
 * Does NOT delete any existing file.
 *
 * @param {number} slot
 * @param {{ activeOnly?: boolean }} [options]
 * @returns {string[]} array of newly created folder paths
 */
export function ensureBoardFoldersForSlot(slot, { activeOnly = true } = {}) {
	const accountDir = resolveAccountDir(slot)
	const createdFolders = []

	const imagesDir = path.join(accountDir, 'Images')
	const videosDir = path.join(accountDir, 'Videos')

	if (!fs.existsSync(imagesDir)) {
		fs.mkdirSync(imagesDir, { recursive: true })
		createdFolders.push(imagesDir)
	}
	if (!fs.existsSync(videosDir)) {
		fs.mkdirSync(videosDir, { recursive: true })
		createdFolders.push(videosDir)
	}

	const boards = boardsForSlot(slot, { includeInactive: !activeOnly })
	for (const b of boards) {
		const folderName = getFolderNameForBoard(slot, b.name)
		const bImgDir = path.join(imagesDir, folderName)
		const bVidDir = path.join(videosDir, folderName)

		if (!fs.existsSync(bImgDir)) {
			fs.mkdirSync(bImgDir, { recursive: true })
			createdFolders.push(bImgDir)
		}
		if (!fs.existsSync(bVidDir)) {
			fs.mkdirSync(bVidDir, { recursive: true })
			createdFolders.push(bVidDir)
		}
	}

	return createdFolders
}

/**
 * Ensure board folders exist for all actually connected/configured slots (1..N dynamically).
 * Never litters a fresh student install with 6 empty folders, and supports Slot 7+ automatically.
 * @returns {{ createdFolders: string[], totalSlots: number }}
 */
export function ensureAllBoardFolders() {
	const knownSlots = new Set(savedSessionSlots('pinterest'))
	for (const key of Object.keys(loadAccounts())) {
		const m = key.match(/^pinterest-(\d+)$/)
		if (m) knownSlots.add(Number(m[1]))
	}
	for (const key of Object.keys(loadBoardStore())) {
		const m = key.match(/^pinterest-(\d+)$/)
		if (m) knownSlots.add(Number(m[1]))
	}

	const createdFolders = []
	const sorted = [...knownSlots].filter(s => Number.isInteger(s) && s > 0).sort((a, b) => a - b)
	for (const slot of sorted) {
		const created = ensureBoardFoldersForSlot(slot)
		createdFolders.push(...created)
	}
	return { createdFolders, totalSlots: sorted.length }
}

/**
 * Check if any active board for a slot is missing its Images or Videos folder.
 *
 * @param {number} slot
 * @returns {{ missingImages: string[], missingVideos: string[], allExist: boolean }}
 */
export function checkMissingBoardFoldersForSlot(slot) {
	const accountDir = resolveAccountDir(slot)
	const imagesDir = path.join(accountDir, 'Images')
	const videosDir = path.join(accountDir, 'Videos')

	const missingImages = []
	const missingVideos = []

	const boards = boardsForSlot(slot, { includeInactive: false })
	for (const b of boards) {
		const folderName = getFolderNameForBoard(slot, b.name)
		const bImgDir = path.join(imagesDir, folderName)
		const bVidDir = path.join(videosDir, folderName)

		if (!fs.existsSync(bImgDir)) missingImages.push(b.name)
		if (!fs.existsSync(bVidDir)) missingVideos.push(b.name)
	}

	return {
		missingImages,
		missingVideos,
		allExist: missingImages.length === 0 && missingVideos.length === 0,
	}
}

/**
 * Read the full folder tree for an account:
 * - root media files in Images/ and Videos/ (which trigger warnings)
 * - file counts inside each Images/<Board>/ and Videos/<Board>/
 *
 * @param {number} slot
 * @returns {{
 *   accountDir: string,
 *   rootFiles: { images: Array<{ file: string, fullPath: string }>, videos: Array<{ file: string, fullPath: string }> },
 *   boards: Array<{ name: string, folderName: string, imagesCount: number, videosCount: number, totalCount: number, missingImages: boolean, missingVideos: boolean }>,
 * }}
 */
export function getAccountFolderTree(slot) {
	const accountDir = resolveAccountDir(slot)
	const imagesDir = path.join(accountDir, 'Images')
	const videosDir = path.join(accountDir, 'Videos')

	const rootFiles = { images: [], videos: [] }

	// Inspect Images root
	try {
		if (fs.existsSync(imagesDir)) {
			for (const entry of fs.readdirSync(imagesDir, { withFileTypes: true })) {
				if (entry.isFile() && MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
					rootFiles.images.push({ file: entry.name, fullPath: path.join(imagesDir, entry.name) })
				}
			}
		}
	} catch {}

	// Inspect Videos root
	try {
		if (fs.existsSync(videosDir)) {
			for (const entry of fs.readdirSync(videosDir, { withFileTypes: true })) {
				if (entry.isFile() && MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
					rootFiles.videos.push({ file: entry.name, fullPath: path.join(videosDir, entry.name) })
				}
			}
		}
	} catch {}

	const boards = boardsForSlot(slot, { includeInactive: true })
	const boardTree = boards.map(b => {
		const folderName = getFolderNameForBoard(slot, b.name)
		const bImgDir = path.join(imagesDir, folderName)
		const bVidDir = path.join(videosDir, folderName)

		let imagesCount = 0
		let videosCount = 0
		const missingImages = !fs.existsSync(bImgDir)
		const missingVideos = !fs.existsSync(bVidDir)

		if (!missingImages) {
			try {
				imagesCount = fs.readdirSync(bImgDir, { withFileTypes: true })
					.filter(e => e.isFile() && MEDIA_EXTS.has(path.extname(e.name).toLowerCase())).length
			} catch {}
		}
		if (!missingVideos) {
			try {
				videosCount = fs.readdirSync(bVidDir, { withFileTypes: true })
					.filter(e => e.isFile() && MEDIA_EXTS.has(path.extname(e.name).toLowerCase())).length
			} catch {}
		}

		return {
			name: b.name,
			folderName,
			status: b.status || 'active',
			archivedAt: b.archivedAt || null,
			imagesCount,
			videosCount,
			totalCount: imagesCount + videosCount,
			missingImages,
			missingVideos,
		}
	})

	return {
		accountDir,
		rootFiles,
		boards: boardTree,
	}
}

/**
 * Manually delete local folders for a board (used with user confirmation for inactive/archived boards).
 *
 * @param {number} slot
 * @param {string} boardName
 * @returns {Promise<{ ok: boolean, deleted: string[] }>}
 */
export async function deleteLocalBoardFolder(slot, boardName) {
	const accountDir = resolveAccountDir(slot)
	const folderName = getFolderNameForBoard(slot, boardName)
	const imgDir = path.join(accountDir, 'Images', folderName)
	const vidDir = path.join(accountDir, 'Videos', folderName)

	const deleted = []
	if (fs.existsSync(imgDir)) {
		await fsPromises.rm(imgDir, { recursive: true, force: true })
		deleted.push(imgDir)
	}
	if (fs.existsSync(vidDir)) {
		await fsPromises.rm(vidDir, { recursive: true, force: true })
		deleted.push(vidDir)
	}

	return { ok: true, deleted }
}

