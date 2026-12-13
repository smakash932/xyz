import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { AUTOMATION_SETTINGS_FILE, DATA_DIR, refreshContentRoot } from './paths.js'
import { DEFAULT_MASTER_PROMPT } from './ai-generator.js'

export const DEFAULT_AUTOMATION_SETTINGS = Object.freeze({
	enabled: true,
	roundsToday: 3,
	postTimes: ['19:30', '23:00', '03:00'],
	autoStart: true,
	enabledPlatforms: { pinterest: true },
	enabledAccounts: {},
	minGap: 15,
	maxGap: 20,
	gapAfterPost: 2,
	hardStop: '09:30',
	clickDelayMin: 4,
	clickDelayMax: 6,
	realPosting: true,
	visibleBrowser: false,
	postsPerAccountPerRound: 1,
	dailyCapPerAccount: 10,
	nextRunAt: null,
	lastRunAt: null,
	lastRoundFinishedAt: null,
	aiProvider: 'gemini',
	geminiModel: 'gemini-2.5-flash',
	geminiApiKeys: '',
	openRouterKey: '',
	primaryModel: 'anthropic/claude-sonnet-4.5',
	secondaryModel: 'openai/gpt-4o-mini',
	aiModel: 'anthropic/claude-sonnet-4.5',
	masterPrompt: DEFAULT_MASTER_PROMPT,
	userBoards: '',
	defaultBoard: '',
	defaultLink: '',
	accountLinks: {},
	accountBoards: {},
	accountFolderMapping: {},
	boardKeywords: {},
	accountKeywords: {},
	keywordPool: '',
	defaultAiLabel: true,
	strictAiDisclosure: false,
	defaultAltTextEnabled: true,
	hashtagPool: '',
	useAi: false,
	accountUseAi: {},

	// ── Anti-Bot & Account Warm-Up Suite ──
	warmupMode: true,
	prePostWarmup: true,
	postPublishCooldown: true,
	postPublishSeconds: 28,
	shuffleAccountOrder: true,
	commentEnabled: false,
	warmupDuration: 300,
	warmupMinutes: 5,
	prePostMinutes: 2,
	prePostDuration: 120,
	humanTyping: true,
	scheduleJitter: true,
	warmupDisplayScreen: 'auto',

	// ── Content location (empty = default ~/Videos/Pinterest Automation Pro) ──
	contentRoot: '',

	// ── Pinterest board behaviour ──
	/** 'rotate' = next board each post, 'ai' = AI picks, 'first' = always the first board */
	boardStrategy: 'rotate',
	/** Create the board on Pinterest when the target board does not exist yet. */
	autoCreateBoards: true,
	/** Board rotation cursor per account key, e.g. { 'pinterest-1': 2 } */
	boardCursor: {},
	/** Timestamp of the last successful board sync per account key. */
	boardsSyncedAt: {},
})

const BOOLEAN_KEYS = [
	'autoStart', 'realPosting', 'visibleBrowser', 'defaultAiLabel', 'strictAiDisclosure',
	'defaultAltTextEnabled', 'useAi', 'autoCreateBoards',
	'warmupMode', 'prePostWarmup', 'postPublishCooldown', 'shuffleAccountOrder', 'commentEnabled', 'humanTyping', 'scheduleJitter',
]
const INTEGER_KEYS = [
	'roundsToday', 'minGap', 'maxGap', 'gapAfterPost',
	'clickDelayMin', 'clickDelayMax', 'postsPerAccountPerRound', 'dailyCapPerAccount',
	'warmupDuration', 'warmupMinutes', 'prePostMinutes', 'prePostDuration', 'postPublishSeconds',
]
const STRING_KEYS = [
	'hardStop', 'aiProvider', 'geminiModel', 'geminiApiKeys', 'openRouterKey', 'primaryModel', 'secondaryModel', 'aiModel', 'masterPrompt',
	'userBoards', 'defaultBoard', 'defaultLink', 'keywordPool', 'hashtagPool', 'contentRoot', 'warmupDisplayScreen',
]
const OBJECT_KEYS = [
	'enabledPlatforms', 'enabledAccounts', 'accountLinks', 'accountBoards',
	'accountFolderMapping', 'boardKeywords', 'accountKeywords', 'accountUseAi', 'boardCursor', 'boardsSyncedAt',
]
const NULLABLE_DATE_KEYS = ['nextRunAt', 'lastRunAt', 'lastRoundFinishedAt']
const VALID_BOARD_STRATEGIES = new Set(['rotate', 'ai', 'first'])

function isPlainObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Merge stored settings over the defaults while validating known keys.
 * Unknown keys are preserved so a newer settings file survives an older build.
 */
function normalize(parsed) {
	const settings = { ...DEFAULT_AUTOMATION_SETTINGS, ...(isPlainObject(parsed) ? parsed : {}) }

	settings.enabled = parsed?.enabled !== false
	for (const key of BOOLEAN_KEYS) {
		const fallback = DEFAULT_AUTOMATION_SETTINGS[key]
		settings[key] = typeof parsed?.[key] === 'boolean' ? parsed[key] : fallback
	}
	for (const key of INTEGER_KEYS) {
		const value = Number(parsed?.[key])
		settings[key] = Number.isInteger(value) && value >= 0 ? value : DEFAULT_AUTOMATION_SETTINGS[key]
	}
	for (const key of STRING_KEYS) {
		settings[key] = typeof parsed?.[key] === 'string' ? parsed[key] : DEFAULT_AUTOMATION_SETTINGS[key]
	}
	for (const key of OBJECT_KEYS) {
		settings[key] = isPlainObject(parsed?.[key]) ? parsed[key] : { ...DEFAULT_AUTOMATION_SETTINGS[key] }
	}
	for (const key of NULLABLE_DATE_KEYS) {
		settings[key] = typeof parsed?.[key] === 'string' && !Number.isNaN(Date.parse(parsed[key]))
			? parsed[key]
			: null
	}

	settings.postTimes = Array.isArray(parsed?.postTimes)
		? parsed.postTimes.filter(t => typeof t === 'string' && /^\d{1,2}:\d{2}$/.test(t.trim())).map(t => t.trim())
		: [...DEFAULT_AUTOMATION_SETTINGS.postTimes]
	if (settings.postTimes.length === 0) settings.postTimes = [...DEFAULT_AUTOMATION_SETTINGS.postTimes]

	if (!/^\d{1,2}:\d{2}$/.test(settings.hardStop)) settings.hardStop = DEFAULT_AUTOMATION_SETTINGS.hardStop
	if (!settings.aiModel.trim()) settings.aiModel = DEFAULT_AUTOMATION_SETTINGS.aiModel
	if (!settings.geminiModel || !settings.geminiModel.trim()) settings.geminiModel = DEFAULT_AUTOMATION_SETTINGS.geminiModel
	const rawProv = String(parsed?.aiProvider || '').trim().toLowerCase()
	if (rawProv === 'gemini' || rawProv === 'openrouter') {
		settings.aiProvider = rawProv
	} else {
		const hasGem = String(settings.geminiApiKeys || '').trim().length > 10 || String(settings.openRouterKey || '').trim().startsWith('AIza')
		const hasOr = String(settings.openRouterKey || '').trim().startsWith('sk-or-')
		settings.aiProvider = hasGem ? 'gemini' : (hasOr ? 'openrouter' : 'gemini')
	}
	if (!settings.masterPrompt.trim()) settings.masterPrompt = DEFAULT_MASTER_PROMPT

	settings.enabledPlatforms = {
		pinterest: settings.enabledPlatforms.pinterest !== false,
	}

	settings.boardStrategy = VALID_BOARD_STRATEGIES.has(parsed?.boardStrategy)
		? parsed.boardStrategy
		: DEFAULT_AUTOMATION_SETTINGS.boardStrategy

	// Keep min/max the right way round so gap maths never goes negative.
	if (settings.minGap < 1) settings.minGap = 1
	if (settings.maxGap < settings.minGap) settings.maxGap = settings.minGap
	if (settings.clickDelayMin < 0) settings.clickDelayMin = 0
	if (settings.clickDelayMax < settings.clickDelayMin) settings.clickDelayMax = settings.clickDelayMin
	if (settings.postsPerAccountPerRound < 1) settings.postsPerAccountPerRound = 1
	if (settings.dailyCapPerAccount < 1) settings.dailyCapPerAccount = 1
	if (settings.warmupMinutes < 1) settings.warmupMinutes = 1
	if (settings.warmupDuration < 10) settings.warmupDuration = settings.warmupMinutes * 60
	if (settings.prePostMinutes < 1) settings.prePostMinutes = DEFAULT_AUTOMATION_SETTINGS.prePostMinutes
	if (!settings.prePostDuration || settings.prePostDuration < 10) settings.prePostDuration = settings.prePostMinutes * 60
	if (!settings.postPublishSeconds || settings.postPublishSeconds < 8) settings.postPublishSeconds = DEFAULT_AUTOMATION_SETTINGS.postPublishSeconds

	return settings
}

export function loadAutomationSettings() {
	if (!fs.existsSync(AUTOMATION_SETTINGS_FILE)) return { ...DEFAULT_AUTOMATION_SETTINGS }
	try {
		return normalize(JSON.parse(fs.readFileSync(AUTOMATION_SETTINGS_FILE, 'utf8')))
	} catch {
		return { ...DEFAULT_AUTOMATION_SETTINGS }
	}
}

export async function saveAutomationSettings(patch) {
	const current = loadAutomationSettings()
	const next = normalize({ ...current, ...patch })
	await fsPromises.mkdir(DATA_DIR, { recursive: true })
	const tempFile = path.join(DATA_DIR, `.automation-settings-${process.pid}-${Date.now()}.tmp`)
	try {
		await fsPromises.writeFile(tempFile, JSON.stringify(next, null, 2), 'utf8')
		await fsPromises.rename(tempFile, AUTOMATION_SETTINGS_FILE)
	} finally {
		await fsPromises.unlink(tempFile).catch(() => {})
	}
	// contentRoot may have changed — drop the cached value in paths.js.
	refreshContentRoot()
	return next
}
