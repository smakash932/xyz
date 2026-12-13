import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'

export const DEFAULT_MASTER_PROMPT = `You are an authentic, passionate human Pinterest content creator and visual curator with millions of monthly viewers.
You share genuinely useful, inspiring, high-save pins across niches (Home Decor, Holiday Celebrations, Recipes & Meal Prep, Home Organization, Courtroom & Legal Stories, Sports Culture, DIY, Lifestyle, etc.).

CRITICAL HUMAN VOICE & ANTI-SPAM RULES:
1. Write like a real person sharing a specific pin they love — NEVER use repetitive bot templates or AI clichés.
   STRICTLY FORBIDDEN PHRASES: "Obsessed with this vibe", "Check out this incredible", "The ultimate aesthetic inspiration", "Looking for top ideas on", "Look no further", "In today's fast-paced world", "Unlock the secrets", "Dive deep", "Delve into", "A game changer", "Transform your...", "A testament to", "A detailed visual photo showing".
2. VARY YOUR STRUCTURE: Mix declarative titles, subtle curiosity hooks, practical takeaways, and mood-driven angles so two pins never read like the same template.
3. LINK HONESTY: ONLY mention tapping/visiting a link if a real destination URL is explicitly provided in the prompt context. When there is NO destination link, NEVER say "Tap the link", "Click below", or "Link in bio" — either end naturally or invite the reader to save the pin to a board.
4. MODERN PINTEREST SEO (NO HASHTAG SPAM): Weave 2-3 natural long-tail search phrases organically into conversational sentences. Do NOT append walls of single-word hashtags unless custom hashtags are explicitly requested.
5. VISUAL ATTENTION: When an image/frame is provided, describe actual visible details (materials, lighting, colors, subjects, mood) accurately in Title, Description, and Alt-Text.

PINTEREST OUTPUT REQUIREMENTS (Strict JSON):
- "title": Natural, high-CTR human title (42-80 characters, max 100) using proper headline capitalization.
- "description": 2-3 fresh, natural sentences (220-440 characters, strictly under 480) weaving relevant search phrases organically without keyword stuffing.
- "altText": 1-2 natural, specific accessibility sentences describing what is visually shown in the image/video (never generic filler, never empty).
- "suggestedBoard": Single best-matching board from the user's available boards list.
- "hashtags": "" (leave empty unless custom hashtags are explicitly requested)
- "tagTopics": ["Topic 1", "Topic 2"] (2 to 4 exact matches strictly from the allowed topics list, NO '#' symbol)`

const STOP_WORDS = new Set([
	'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'for', 'yet', 'so',
	'in', 'on', 'at', 'to', 'from', 'by', 'of', 'with', 'into', 'onto',
	'over', 'under', 'above', 'below', 'between', 'through', 'without', 'within',
	'about', 'around', 'after', 'before', 'during', 'until', 'against', 'among',
	'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
	'do', 'does', 'did', 'will', 'would', 'can', 'could', 'should', 'may', 'might',
	'this', 'that', 'these', 'those', 'your', 'our', 'their', 'his', 'her', 'its',
	'my', 'you', 'we', 'they', 'who', 'what', 'when', 'where', 'why', 'how',
	'one', 'two', 'three', 'new', 'all', 'any', 'more', 'most', 'some', 'such',
	'no', 'not', 'only', 'own', 'same', 'than', 'too', 'very', 'just',
	'video', 'videos', 'image', 'images', 'photo', 'photos', 'pic', 'final',
	'copy', 'clip', 'draft', 'edit', 'edited', 'version', 'ver',
	'mov', 'mp4', 'png', 'jpg', 'jpeg', 'webp', 'gif',
])

const LOWERCASE_TITLE_WORDS = new Set([
	'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'yet', 'so',
	'as', 'at', 'by', 'in', 'of', 'on', 'per', 'to', 'up', 'via', 'vs',
	'into', 'onto', 'from', 'with', 'over', 'into',
])

const UPPERCASE_ACRONYMS = new Map([
	['diy', 'DIY'],
	['dna', 'DNA'],
	['nba', 'NBA'],
	['nfl', 'NFL'],
	['mls', 'MLS'],
	['usmnt', 'USMNT'],
	['uswnt', 'USWNT'],
	['ufc', 'UFC'],
	['usa', 'USA'],
	['us', 'US'],
	['uk', 'UK'],
	['nyc', 'NYC'],
	['tv', 'TV'],
	['led', 'LED'],
	['bbq', 'BBQ'],
	['ai', 'AI'],
	['hd', 'HD'],
	['pvc', 'PVC'],
])

// Ring buffer to guarantee consecutive pins never reuse the same title/opening/closing/alt pattern
const recentPatternMemory = {
	titleIdx: [],
	openIdx: [],
	midIdx: [],
	ctaIdx: [],
	altIdx: [],
}

function pickNonRepeatingIndex(poolLength, bucketName, seed = 0) {
	if (poolLength <= 1) return 0
	const history = recentPatternMemory[bucketName] || []
	const maxHistory = Math.max(1, Math.min(12, Math.floor(poolLength * 0.6)))
	const candidates = []
	for (let i = 0; i < poolLength; i++) {
		if (!history.includes(i)) candidates.push(i)
	}
	const usable = candidates.length > 0 ? candidates : Array.from({ length: poolLength }, (_, i) => i)
	const offset = Math.floor(Math.random() * usable.length)
	const chosen = usable[(offset + Math.abs(seed)) % usable.length]
	history.push(chosen)
	while (history.length > maxHistory) history.shift()
	recentPatternMemory[bucketName] = history
	return chosen
}

function hashString(str) {
	let h = 2166136261
	const s = String(str || '')
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i)
		h = Math.imul(h, 16777619)
	}
	return Math.abs(h >>> 0)
}

export function isValidGeminiApiKey(key) {
	const k = String(key || '').trim()
	return /^AIza[0-9A-Za-z_-]{25,}$/.test(k)
}

export function cleanWordsFromFileName(fileName) {
	if (!fileName || typeof fileName !== 'string') return []
	const base = path.basename(fileName, path.extname(fileName))
	return base
		.replace(/[_-]+/g, ' ')
		.replace(/\b(?:img|dsc|vid|pxl|pin|post|tiktok|reel|shot|frame|v\d+)\s*\d*\b/gi, ' ')
		.replace(/\b\d{5,}\b/g, ' ')
		.replace(/\(\d+\)$/g, ' ')
		.replace(/[^\p{L}\p{N}\s']/gu, ' ')
		.split(/\s+/)
		.map(word => word.trim())
		.filter(Boolean)
}

export function titleCase(words) {
	const list = Array.isArray(words) ? words : String(words || '').split(/\s+/).filter(Boolean)
	return list.map((word, idx) => {
		const lower = word.toLowerCase()
		if (UPPERCASE_ACRONYMS.has(lower)) return UPPERCASE_ACRONYMS.get(lower)
		if (idx > 0 && idx < list.length - 1 && LOWERCASE_TITLE_WORDS.has(lower)) {
			return lower
		}
		return word.charAt(0).toLocaleUpperCase() + word.slice(1).toLocaleLowerCase()
	}).join(' ')
}

export function pickRotatingLink(linkInput) {
	if (!linkInput) return ''
	const links = (typeof linkInput === 'string' ? linkInput.split(/[\n,;]+/) : (Array.isArray(linkInput) ? linkInput : []))
		.map(l => l.trim())
		.filter(l => (l.startsWith('http://') || l.startsWith('https://')) && !/yoursite\.com|example\.com/i.test(l))
	if (links.length === 0) return ''
	return links[Math.floor(Math.random() * links.length)]
}

export function pickRotatingBoard(boardInput) {
	if (!boardInput) return ''
	const boards = (typeof boardInput === 'string' ? boardInput.split(/[\n,;]+/) : (Array.isArray(boardInput) ? boardInput : []))
		.map(b => b.trim())
		.filter(Boolean)
	if (boards.length === 0) return ''
	return boards[Math.floor(Math.random() * boards.length)]
}

/**
 * Sanitize tag topics strictly against an allowed-list, varying order and count naturally
 * (2 to 4 relevant topics instead of stamping the exact same 5-tag block on every pin).
 * @param {string[]|string} rawTopics
 * @param {string[]} allowedList
 * @param {{ maxCount?: number, shuffleRemainder?: boolean, contextWords?: string[] }} [opts]
 * @returns {string[]}
 */
export function sanitizeTagTopics(rawTopics, allowedList, opts = {}) {
	let candidates = []
	if (Array.isArray(rawTopics)) {
		candidates = rawTopics.map(t => String(t).replace(/^#/, '').trim()).filter(Boolean)
	} else if (typeof rawTopics === 'string') {
		candidates = rawTopics.split(/[,;\n]+/).map(t => t.replace(/^#/, '').trim()).filter(Boolean)
	}

	// When no board allow-list is configured (e.g. a student's custom Pinterest board),
	// pass through clean candidate topics so create-pin.js can match them live against Pinterest's suggestions.
	if (!Array.isArray(allowedList) || allowedList.length === 0) {
		const seenRaw = new Set()
		const cleanOpen = []
		for (const cand of candidates) {
			const cleaned = cand.replace(/\s+/g, ' ').trim()
			if (cleaned.length < 2 || cleaned.length > 42 || /https?:\/\//i.test(cleaned)) continue
			const key = cleaned.toLowerCase()
			if (!seenRaw.has(key)) {
				seenRaw.add(key)
				cleanOpen.push(cleaned)
			}
		}
		const cap = opts.maxCount || 4
		return cleanOpen.slice(0, Math.min(cap, 5))
	}

	const allowedLookup = new Map(allowedList.map(t => [String(t).trim().toLowerCase(), String(t).trim()]))
	const filtered = []
	const seen = new Set()

	for (const cand of candidates) {
		const matchedCanonical = allowedLookup.get(cand.toLowerCase())
		if (matchedCanonical && !seen.has(matchedCanonical.toLowerCase())) {
			seen.add(matchedCanonical.toLowerCase())
			filtered.push(matchedCanonical)
		}
	}

	// By default, preserve the exact curated sidecar / permanent tag order & count (up to 5)
	if (opts.preserveOrder !== false || filtered.length <= 1) {
		const cap = opts.maxCount || 5
		return filtered.slice(0, Math.min(cap, 6))
	}

	const contextLower = (opts.contextWords || []).map(w => String(w).toLowerCase())
	const scored = filtered.map((topic, idx) => {
		const tl = topic.toLowerCase()
		let score = Math.max(0, 1.5 - idx * 0.2) // keep permanent-first bias
		for (const cw of contextLower) {
			if (cw.length >= 3 && (tl.includes(cw) || cw.includes(tl))) score += 2
		}
		return { topic, score }
	})
	scored.sort((a, b) => b.score - a.score)

	const defaultMax = opts.maxCount || 4
	return scored.slice(0, Math.min(defaultMax, 5)).map(s => s.topic)
}

/**
 * Match best board from user's board list
 */
export function matchBestBoard(words, userBoards = '', defaultBoard = '') {
	const boards = (typeof userBoards === 'string' ? userBoards.split(/[\n,;]+/) : (Array.isArray(userBoards) ? userBoards : []))
		.map(b => b.trim())
		.filter(Boolean)

	if (boards.length === 0) return defaultBoard || (titleCase(words.slice(0, 2)) + ' Ideas')

	const normalizedWords = words.map(w => w.toLowerCase())
	let bestBoard = boards[0]
	let maxScore = -1

	for (const board of boards) {
		const boardWords = board.toLowerCase().split(/\s+/)
		let score = 0
		for (const bw of boardWords) {
			if (STOP_WORDS.has(bw)) continue
			if (normalizedWords.includes(bw)) score += 2
			else if (bw.length >= 4 && normalizedWords.some(nw => nw.length >= 4 && (nw.includes(bw) || bw.includes(nw)))) score += 1
		}
		if (score > maxScore) {
			maxScore = score
			bestBoard = board
		}
	}

	return (maxScore > 0 || !defaultBoard) ? bestBoard : defaultBoard
}

function detectNicheCategory(text) {
	const s = String(text || '').toLowerCase()
	if (/court|dna|paternity|father|shocking|evidence|verdict|allegation|trial|judge|witness|custody/i.test(s)) return 'court'
	if (/recipe|lunch|dinner|breakfast|meal|food|protein|cook|bake|comfort food|snack|oats|pasta|keto|soup|skillet|bowl|chicken|salad/i.test(s)) return 'food'
	if (/organization|organize|storage|pantry|closet|small space|bathroom|entryway|declutter|shelf|shelving|cabinet|drawer|bin|laundry/i.test(s)) return 'organization'
	if (/holiday|halloween|christmas|thanksgiving|new year|festival|celebration|winter|festive|autumn|harvest|party|garland|wreath|ornament/i.test(s)) return 'holiday'
	if (/nba|basketball|soccer|football|athlete|match|stats|highlights|league|mls|usmnt|uswnt|stadium|playoff|jersey|pitch|hoops/i.test(s)) return 'sports'
	if (/decor|bedroom|living room|cozy|wood|lamp|sofa|kitchen|interior|wall|lighting|nightstand|cottage|rustic|minimalist|rug|curtain|diy/i.test(s)) return 'decor'
	return 'general'
}

function extractMatchedPhrases(words, poolsText, boardName = '') {
	const rawPhrases = String(poolsText || '')
		.split(/[\n,;|]+/)
		.map(p => p.replace(/#/g, '').replace(/\[Board[^\]]*\]:?/gi, '').replace(/\s+/g, ' ').trim())
		.filter(p => p.length >= 4 && p.length <= 48)

	const normWords = words.map(w => w.toLowerCase()).filter(w => !STOP_WORDS.has(w) && w.length >= 3)
	const scored = []
	const seen = new Set()

	for (const phrase of rawPhrases) {
		const lower = phrase.toLowerCase()
		if (seen.has(lower)) continue
		seen.add(lower)
		const pWords = lower.split(/\s+/).filter(w => !STOP_WORDS.has(w) && w.length >= 3)
		let score = 0
		for (const pw of pWords) {
			if (normWords.includes(pw)) score += 3
			else if (normWords.some(nw => nw.includes(pw) || pw.includes(nw))) score += 1
		}
		if (boardName && lower.includes(boardName.toLowerCase())) score += 2
		scored.push({ phrase, score: score + Math.random() * 0.4 })
	}

	scored.sort((a, b) => b.score - a.score)
	const matched = scored.filter(s => s.score >= 1).map(s => s.phrase)
	if (matched.length > 0) return matched.slice(0, 3)
	if (scored.length > 0) return [scored[0].phrase]
	return boardName ? [boardName.toLowerCase()] : []
}

function buildCleanCustomHashtags(hashtagPool, words) {
	if (!hashtagPool || !String(hashtagPool).trim()) return ''
	const rawTags = String(hashtagPool)
		.split(/[\s,;\n]+/)
		.map(t => t.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}]/gu, ''))
		.filter(t => t.length >= 4 && !STOP_WORDS.has(t.toLowerCase()))

	if (rawTags.length === 0) return ''
	const normWords = words.map(w => w.toLowerCase())
	const matched = rawTags.filter(t => normWords.some(nw => nw.length >= 3 && (t.toLowerCase().includes(nw) || nw.includes(t.toLowerCase()))))
	const pool = matched.length > 0 ? matched : rawTags
	const unique = [...new Set(pool.map(t => `#${t}`))]
	return unique.slice(0, 3).join(' ')
}

function craftHumanTitle(words, niche, boardName, seed) {
	const cleanWords = words.length > 0 ? words : cleanWordsFromFileName(boardName || 'Creative Ideas')
	const baseHeadline = titleCase(cleanWords)
	const meaningful = cleanWords.filter(w => !STOP_WORDS.has(w.toLowerCase()))
	const shortTopic = titleCase(meaningful.length >= 2 ? meaningful.slice(0, 4) : cleanWords.slice(0, 4))

	const framesByNiche = {
		decor: [
			() => `${baseHeadline} Ideas for a Calm, Lived-In Space`,
			() => `Warm & Effortless ${baseHeadline} Styling`,
			() => `How to Style ${baseHeadline} Without Clutter`,
			() => `Cozy ${baseHeadline} Details Worth Trying at Home`,
			() => `${baseHeadline}: Simple Touches That Warm Up Any Room`,
			() => `Thoughtful ${shortTopic} Inspiration for Everyday Living`,
			() => `Soft Textures & Natural Light: ${baseHeadline}`,
			() => `Practical ${baseHeadline} Ideas That Feel Inviting`,
		],
		organization: [
			() => `Smart ${baseHeadline} Ideas That Stay Tidy`,
			() => `Practical ${baseHeadline} Setup for Busy Homes`,
			() => `Simple Ways to Make ${baseHeadline} Work Harder`,
			() => `Clutter-Free ${baseHeadline} Solutions You Can Actually Keep Up`,
			() => `Everyday ${shortTopic} Ideas for Calm, Functional Spaces`,
			() => `${baseHeadline}: Realistic Storage That Saves Space`,
			() => `Tidy & Accessible ${baseHeadline} Inspiration`,
			() => `Clever ${shortTopic} Layout for Small or Shared Spaces`,
		],
		food: [
			() => `Easy ${baseHeadline} Worth Adding to Your Weekly Menu`,
			() => `Flavor-Packed ${baseHeadline} for Busy Weeknights`,
			() => `Simple Homemade ${baseHeadline} Everyone Comes Back For`,
			() => `Wholesome ${baseHeadline} Made with Everyday Ingredients`,
			() => `Make-Ahead Friendly ${baseHeadline} for Lunch or Dinner`,
			() => `${baseHeadline}: A Satisfying Kitchen Staple to Keep on Hand`,
			() => `Cozy, No-Fuss ${baseHeadline} Recipe Inspiration`,
			() => `Fresh & Hearty ${shortTopic} Ideas for Effortless Prep`,
		],
		holiday: [
			() => `Festive ${baseHeadline} Ideas for Warm Seasonal Gatherings`,
			() => `Cozy Seasonal Touch: ${baseHeadline} Inspiration`,
			() => `Memorable ${baseHeadline} Details for Hosting & Celebrating`,
			() => `Simple Holiday Styling with ${baseHeadline}`,
			() => `Timeless ${shortTopic} Ideas to Welcome the Season`,
			() => `${baseHeadline}: Cheerful Touches for Family Traditions`,
			() => `Easy Seasonal Prep: ${baseHeadline}`,
			() => `Warm & Welcoming ${baseHeadline} Look for the Holidays`,
		],
		court: [
			() => `${baseHeadline}: When Family Court Tension Reaches a Turning Point`,
			() => `Inside the Moment ${baseHeadline} Changed the Room`,
			() => `Unspoken Questions & Courtroom Drama: ${baseHeadline}`,
			() => `What Happens When ${baseHeadline} Comes to Light`,
			() => `High-Stakes Family Court Story: ${baseHeadline}`,
			() => `The Quiet Courtroom Moment Behind ${shortTopic}`,
			() => `${baseHeadline} — A Dramatic Turning Point in Family Court`,
			() => `Years of Doubt Meet Answers: ${baseHeadline}`,
		],
		sports: [
			() => `${baseHeadline}: Breaking Down What Makes Greatness Stand Out`,
			() => `Game-Night Intensity & Craft: ${baseHeadline}`,
			() => `Beyond the Box Score: ${baseHeadline}`,
			() => `Why Fans Still Talk About ${baseHeadline}`,
			() => `Competitive Mindset & Footwork: ${baseHeadline}`,
			() => `${baseHeadline} — A Closer Look at Elite Instincts`,
			() => `Pure Matchday Energy: ${baseHeadline}`,
			() => `What Sets ${shortTopic} Apart Under Pressure`,
		],
		general: [
			() => `${baseHeadline}: Practical Ideas & Everyday Inspiration`,
			() => `A Closer Look at ${baseHeadline}`,
			() => `Thoughtful ${baseHeadline} Ideas Worth Saving`,
			() => `Fresh Perspective on ${baseHeadline}`,
			() => `Simple & Effective ${shortTopic} Inspiration`,
			() => `${baseHeadline} — Clean Details That Make a Difference`,
		],
	}

	const frames = framesByNiche[niche] || framesByNiche.general
	// If filename is already a rich 7+ word natural headline (48–92 chars), keep natural headline ~35% of the time for authenticity
	if (cleanWords.length >= 7 && baseHeadline.length >= 46 && baseHeadline.length <= 92 && (seed % 3 === 0)) {
		return baseHeadline.slice(0, 100)
	}

	const idx = pickNonRepeatingIndex(frames.length, 'titleIdx', seed)
	let candidate = frames[idx]()
	if (candidate.length > 98) {
		// Fall back to shorter topic version if framing exceeded 98 chars
		candidate = `${baseHeadline}`.length <= 95 ? baseHeadline : shortTopic.slice(0, 95)
	}
	return candidate.slice(0, 100).trim()
}

function craftHumanDescription({ words, niche, boardName, matchedPhrases, hasLink, isVideo, seed }) {
	const naturalSubject = words.join(' ').toLowerCase() || (boardName || 'this idea').toLowerCase()
	const kw1 = matchedPhrases[0] || (boardName ? boardName.toLowerCase() : naturalSubject)
	const kw2 = matchedPhrases[1] || ''

	const openingsByNiche = {
		decor: [
			`Small lighting choices and honest textures make ${naturalSubject} feel calm rather than staged.`,
			`There is something grounding about ${naturalSubject} when warm tones and uncluttered surfaces work together.`,
			`Bringing ${naturalSubject} into a room doesn't take a full remodel—just balanced layers and comfortable lighting.`,
			`Natural materials and lived-in proportions give ${naturalSubject} a quiet warmth you notice right away.`,
			`If your room feels a little flat lately, ${naturalSubject} shows how subtle texture shifts the whole mood.`,
			`Soft contrast and practical placement turn ${naturalSubject} into a corner you actually look forward to using.`,
		],
		organization: [
			`Keeping ${naturalSubject} neat gets so much easier when every everyday item has an obvious, reachable spot.`,
			`A smart setup for ${naturalSubject} cuts visual noise first thing in the morning without needing fancy hardware.`,
			`The best part about ${naturalSubject} is how much breathing room opens up once categories are grouped clearly.`,
			`Functional layouts like ${naturalSubject} prove you don't need extra square footage to make tight spaces work smoothly.`,
			`When shelves and bins match how you actually reach for things, ${naturalSubject} stays organized week after week.`,
			`Turning a cramped zone into ${naturalSubject} comes down to vertical spacing and keeping daily essentials visible.`,
		],
		food: [
			`Simple pantry staples and balanced seasoning make ${naturalSubject} the kind of meal you want on repeat.`,
			`Busy evenings call for ${naturalSubject}—hearty texture, comforting flavor, and straightforward prep from start to finish.`,
			`Whether you're packing lunches ahead or cooking fresh tonight, ${naturalSubject} holds up beautifully and tastes Homemade.`,
			`Good texture and bold, honest ingredients carry ${naturalSubject} without turning dinner into an all-evening project.`,
			`Having a reliable take on ${naturalSubject} makes weekly meal planning feel lighter and far more satisfying.`,
			`Warm from the kitchen or prepped in batches, ${naturalSubject} hits that sweet spot between nourishing and comforting.`,
		],
		holiday: [
			`Thoughtful seasonal touches around ${naturalSubject} set a welcoming mood long before guests step through the door.`,
			`Celebrating feels more relaxed when ${naturalSubject} focuses on warm glow, texture, and easy-to-gather details.`,
			`You don't need over-the-top props for ${naturalSubject}—classic colors and cozy lighting carry the whole celebration.`,
			`Seasonal traditions come alive in little details, and ${naturalSubject} brings effortless festive charm to the room.`,
			`Planning ahead with ideas like ${naturalSubject} leaves more time to actually enjoy the holiday with everyone at the table.`,
			`From crisp evenings to family get-togethers, ${naturalSubject} captures the cozy side of the season naturally.`,
		],
		court: [
			`In this illustrative family court scenario around ${naturalSubject}, years of quiet uncertainty collide with a single decisive moment.`,
			`Few moments carry heavier silence than ${naturalSubject}, where body language says as much as the words on the record.`,
			`Built as a dramatic courtroom story study, ${naturalSubject} explores what unfolds when long-held assumptions face hard answers.`,
			`Every glance across the aisle matters in ${naturalSubject}, capturing the emotional weight of a family seeking clarity.`,
			`When hidden doubts finally surface in family court, ${naturalSubject} shows how quickly the entire atmosphere shifts.`,
			`From tense testimony to the pause before answers are read aloud, ${naturalSubject} highlights raw human stakes.`,
		],
		sports: [
			`Looking closely at ${naturalSubject} reminds you how much preparation, footwork, and composure separate elite competitors.`,
			`Beyond the highlight reel, ${naturalSubject} comes down to split-second awareness and relentless competitive rhythm.`,
			`Matchday moments like ${naturalSubject} capture why supporters debate game intelligence and clutch instincts for years.`,
			`From spacing and timing to pure poise under pressure, ${naturalSubject} showcases the craft behind top-level play.`,
			`Every era leaves a distinct stamp on the game, and ${naturalSubject} breaks down the traits that define real impact.`,
			`Watching ${naturalSubject} frame by frame reveals the subtle reads and discipline that casual glances usually miss.`,
		],
		general: [
			`Taking a closer look at ${naturalSubject} highlights the small, practical details that make an idea genuinely useful.`,
			`Clean execution and thoughtful balance give ${naturalSubject} lasting appeal beyond quick trends.`,
			`Ideas centered on ${naturalSubject} work best when simplicity and everyday function lead the way.`,
			`Here is a grounded take on ${naturalSubject} that balances visual clarity with real-world practicality.`,
		],
	}

	const middles = [
		kw2
			? `It pairs naturally with ${kw1} and ${kw2} when you want ideas that hold up in real life.`
			: `It fits right into ${kw1} plans when you want something grounded and easy to adapt.`,
		kw2
			? `Great inspiration if you have been exploring ${kw1} alongside ${kw2} this season.`
			: `A solid reference point whenever you're gathering ${kw1} ideas that feel natural and unforced.`,
		`Notice how the proportions and details keep the focus on ${kw1} without overcomplicating things.`,
		kw2
			? `Works especially well for anyone building out ${kw1} or refining ${kw2} step by step.`
			: `Ideal if you appreciate ${kw1} approaches that prioritize comfort and everyday usefulness.`,
		`Even picking up one or two details from this ${isVideo ? 'clip' : 'look'} can refresh how you approach ${kw1}.`,
	]

	const closingsNoLink = [
		boardName ? `Save this to your ${boardName} board so it's easy to find later.` : `Save this pin to your board for later reference.`,
		`Pin it to revisit whenever you're ready to plan your next update.`,
		`Keep this saved in your collection for quick weekend inspiration.`,
		`Worth bookmarking if this matches the direction you're planning next.`,
		``, // Intentionally omit CTA ~20% of the time so descriptions never follow a rigid 3-part bot formula
	]

	const closingsWithLink = [
		`Visit the link for the complete breakdown and extra details.`,
		`Open the full guide via the link and save this pin for later.`,
		`Check the linked page for step-by-step notes, or pin it to revisit anytime.`,
		`Full details are waiting at the link whenever you're ready to dive in.`,
	]

	const openings = openingsByNiche[niche] || openingsByNiche.general
	const oIdx = pickNonRepeatingIndex(openings.length, 'openIdx', seed)
	const mIdx = pickNonRepeatingIndex(middles.length, 'midIdx', seed + 7)
	const cPool = hasLink ? closingsWithLink : closingsNoLink
	const cIdx = pickNonRepeatingIndex(cPool.length, 'ctaIdx', seed + 19)

	return [openings[oIdx], middles[mIdx], cPool[cIdx]].filter(Boolean).join(' ')
}

function craftHumanAltText({ words, niche, boardName, isVideo, seed }) {
	const subject = words.join(' ').toLowerCase() || (boardName || 'featured scene').toLowerCase()
	const mediaWord = isVideo ? 'short video clip' : 'photograph'
	const boardContext = boardName ? ` for ${boardName}` : ''

	const templatesByNiche = {
		decor: [
			`Interior ${mediaWord} featuring ${subject} in soft natural light with warm, inviting textures.`,
			`Cozy room styling showing ${subject} arranged with balanced proportions and calm neutral tones.`,
			`Close-up home decor view of ${subject} highlighting natural materials and relaxed everyday ambiance.`,
			`Well-lit indoor scene of ${subject}${boardContext}, styled cleanly without visual clutter.`,
		],
		organization: [
			`Tidy home storage ${mediaWord} illustrating ${subject} with clear, accessible arrangement.`,
			`Neatly organized space featuring ${subject} designed for practical daily reach and clean shelves.`,
			`Functional room view of ${subject}${boardContext}, showing smart spacing and clutter-free order.`,
			`Clean, structured layout of ${subject} demonstrating space-saving home organization.`,
		],
		food: [
			`Appetizing kitchen ${mediaWord} of ${subject} plated freshly with rich homemade texture.`,
			`Close-up food view showing ${subject} prepared with wholesome ingredients in natural lighting.`,
			`Freshly served ${subject}${boardContext}, highlighting appetizing color and comforting presentation.`,
			`Overhead culinary shot of ${subject} ready to serve for an easy lunch or dinner.`,
		],
		holiday: [
			`Festive seasonal ${mediaWord} capturing ${subject} with warm celebratory lighting and cozy details.`,
			`Holiday styling view of ${subject}${boardContext}, featuring cheerful textures and welcoming atmosphere.`,
			`Seasonal gathering scene showing ${subject} arranged with classic festive touches.`,
			`Warmly lit celebration ${mediaWord} showcasing ${subject} for holiday hosting inspiration.`,
		],
		court: [
			`Editorial courtroom-style ${mediaWord} depicting ${subject} during a tense, focused family court moment.`,
			`Dramatic indoor scene illustrating ${subject} with serious expressions and formal courtroom framing.`,
			`Story-focused visual of ${subject}${boardContext}, capturing quiet tension and emotional weight.`,
			`Composed courtroom drama ${mediaWord} representing ${subject} as key details come into focus.`,
		],
		sports: [
			`Action-focused sports ${mediaWord} highlighting ${subject} with sharp stadium energy and athletic poise.`,
			`Dynamic matchday visual of ${subject}${boardContext}, capturing competitive intensity and focus.`,
			`Crisp athletic ${mediaWord} showcasing ${subject} during a high-focus moment of play.`,
			`Sports culture visual featuring ${subject} with authentic game-day atmosphere.`,
		],
		general: [
			`Clear ${mediaWord} showcasing ${subject}${boardContext} in balanced natural lighting.`,
			`Visual overview of ${subject} highlighting clean composition and everyday detail.`,
			`Crisp ${mediaWord} presenting ${subject} with clear subject focus and natural color.`,
			`Everyday visual reference of ${subject}${boardContext} captured cleanly.`,
		],
	}

	const pool = templatesByNiche[niche] || templatesByNiche.general
	const idx = pickNonRepeatingIndex(pool.length, 'altIdx', seed + 31)
	return pool[idx]
}

/**
 * Universal Smart Offline Generator ($0 Free Local Pinterest SEO Engine — Zero Clichés, High Diversity)
 */
export function generateOfflineSmart({
	platform = 'pinterest',
	fileName,
	filePath,
	hashtagPool = '',
	userBoards = '',
	defaultBoard = '',
	defaultLink = '',
	boardKeywords = '',
	accountKeywords = '',
	keywordPool = '',
	allowedTagTopics = [],
}) {
	const effectiveName = fileName || (filePath ? path.basename(filePath) : 'featured-idea.jpg')
	const ext = path.extname(effectiveName).toLowerCase()
	const isVideo = ['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv'].includes(ext)
	const words = cleanWordsFromFileName(effectiveName)
	const matchingBoard = matchBestBoard(words, userBoards, defaultBoard)
	const rotatingLink = pickRotatingLink(defaultLink)

	const combinedPools = [boardKeywords, accountKeywords, keywordPool].filter(Boolean).join(', ')
	const niche = detectNicheCategory(`${effectiveName} ${matchingBoard} ${combinedPools}`)
	const seed = hashString(`${effectiveName}:${matchingBoard}:${Date.now() % 997}`)

	const title = craftHumanTitle(words, niche, matchingBoard, seed)
	const matchedPhrases = extractMatchedPhrases(words, combinedPools, matchingBoard)
	const customTags = buildCleanCustomHashtags(hashtagPool, words)

	const proseDesc = craftHumanDescription({
		words,
		niche,
		boardName: matchingBoard,
		matchedPhrases,
		hasLink: Boolean(rotatingLink),
		isVideo,
		seed,
	})
	const desc = enforceDescriptionLimit(customTags ? `${proseDesc}\n\n${customTags}` : proseDesc, 480)
	const altText = craftHumanAltText({
		words,
		niche,
		boardName: matchingBoard,
		isVideo,
		seed,
	})

	let tagTopics = []
	if (Array.isArray(allowedTagTopics) && allowedTagTopics.length > 0) {
		const normWords = words.map(w => w.toLowerCase())
		const matchedAllowed = allowedTagTopics.filter(topic => {
			const tl = topic.toLowerCase()
			return normWords.some(nw => nw.length >= 3 && (nw.includes(tl) || tl.includes(nw))) ||
				matchedPhrases.some(k => k.toLowerCase().includes(tl) || tl.includes(k.toLowerCase()))
		})
		tagTopics = sanitizeTagTopics(
			matchedAllowed.length > 0 ? matchedAllowed : allowedTagTopics,
			allowedTagTopics,
			{ contextWords: words },
		)
	}

	return {
		source: 'offline-smart',
		title,
		description: desc,
		altText,
		tagTopics,
		suggestedBoard: matchingBoard,
		link: rotatingLink,
		hashtags: customTags,
	}
}

/**
 * Strip robotic filler or false "tap the link" claims when no link exists
 */
function sanitizeGeneratedCopy(description, hasLink) {
	let text = String(description || '').trim()
	if (!text) return ''
	if (!hasLink) {
		// Remove misleading link-bait sentences if AI hallucinated a link CTA when link is empty
		text = text
			.replace(/[^.!?]*\b(?:tap|click|visit|check out|open)\s+(?:the\s+)?link(?:\s+below|\s+in\s+bio)?[^.!?]*[.!?]?/gi, '')
			.replace(/\s{2,}/g, ' ')
			.trim()
	}
	// Strip broken single-word preposition hashtags if an AI ever emitted them
	text = text.replace(/#(?:For|In|On|To|Of|With|The|And|At|By|From)\b/gi, '').replace(/\s{2,}/g, ' ').trim()
	return text
}

function parsePinJsonResponse(rawText, defaultLink = '', sourceLabel = 'ai', fileName = '') {
	let cleaned = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
	cleaned = cleaned.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim()
	let parsed = null
	try {
		const jsonMatch = cleaned.match(/\{[\s\S]*\}/)
		parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned)
	} catch {
		parsed = {
			title: cleaned.match(/"title"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1]?.replace(/\\"/g, '"') || '',
			description: cleaned.match(/"description"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1]?.replace(/\\"/g, '"') || '',
			altText: cleaned.match(/"altText"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1]?.replace(/\\"/g, '"') || '',
			suggestedBoard: cleaned.match(/"suggestedBoard"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1]?.replace(/\\"/g, '"') || '',
			hashtags: cleaned.match(/"hashtags"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1]?.replace(/\\"/g, '"') || '',
			tagTopics: cleaned.match(/"tagTopics"\s*:\s*\[([^\]]*)\]/)?.[1]
				? cleaned.match(/"tagTopics"\s*:\s*\[([^\]]*)\]/)[1].split(',').map(s => s.replace(/["'\\]/g, '').trim()).filter(Boolean)
				: [],
		}
	}
	const resolvedLink = pickRotatingLink(defaultLink)
	const hasLink = Boolean(resolvedLink)

	let parsedTopics = []
	if (Array.isArray(parsed.tagTopics)) {
		parsedTopics = parsed.tagTopics.map(t => String(t).replace(/^#/, '').trim()).filter(Boolean).slice(0, 5)
	} else if (typeof parsed.tagTopics === 'string') {
		parsedTopics = parsed.tagTopics.split(/[,;\n]+/).map(t => t.replace(/^#/, '').trim()).filter(Boolean).slice(0, 5)
	}

	const words = cleanWordsFromFileName(fileName || parsed.title || 'featured idea')
	const fallbackTitle = parsed.title ? String(parsed.title).trim().slice(0, 100) : titleCase(words).slice(0, 100)
	const guaranteedAlt = parsed.altText && String(parsed.altText).trim()
		? String(parsed.altText).trim()
		: craftHumanAltText({
			words,
			niche: detectNicheCategory(`${fileName} ${fallbackTitle}`),
			boardName: parsed.suggestedBoard || '',
			isVideo: false,
			seed: hashString(fallbackTitle),
		})

	const cleanedDesc = sanitizeGeneratedCopy(parsed.description, hasLink)
	const finalDesc = enforceDescriptionLimit(cleanedDesc, 480)

	return {
		source: sourceLabel,
		ok: true,
		title: fallbackTitle,
		description: finalDesc,
		altText: guaranteedAlt,
		tagTopics: parsedTopics,
		suggestedBoard: parsed.suggestedBoard ? String(parsed.suggestedBoard).trim() : '',
		link: resolvedLink,
		hashtags: parsed.hashtags ? String(parsed.hashtags).trim() : '',
	}
}

/**
 * Universal Google AI Studio Gemini Generator (Free Tier & Multimodal Vision Support)
 */
export async function callGemini({
	apiKey,
	model = 'gemini-2.5-flash',
	systemInstructions,
	imagePart = null,
	defaultLink = '',
	fileName = '',
	keyIndex = 1,
}) {
	const cleanKey = String(apiKey || '').trim()
	if (!isValidGeminiApiKey(cleanKey)) {
		throw new Error('Invalid Google AI Studio key format (must start with AIzaSy...). Get a free key at https://aistudio.google.com/apikey')
	}
	const cleanModel = String(model || 'gemini-2.5-flash')
		.replace(/^models\//i, '')
		.replace(/^google\//i, '')
		.trim() || 'gemini-2.5-flash'

	const parts = []
	if (imagePart?.inline_data) {
		parts.push({
			inline_data: {
				mime_type: imagePart.inline_data.mime_type,
				data: imagePart.inline_data.data,
			},
		})
	}
	parts.push({ text: systemInstructions })

	const payload = {
		system_instruction: {
			parts: [{ text: 'You are an authentic human Pinterest creator and visual SEO specialist. Return ONLY a valid JSON object matching the requested schema without markdown code blocks.' }],
		},
		contents: [{ role: 'user', parts }],
		generationConfig: {
			temperature: 0.78,
			maxOutputTokens: 1000,
		},
	}

	const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': cleanKey,
		},
		body: JSON.stringify(payload),
	})

	if (!response.ok) {
		const errText = await response.text()
		throw new Error(`Gemini Error (${cleanModel}, Key #${keyIndex}): HTTP ${response.status} - ${errText.slice(0, 180)}`)
	}

	const data = await response.json()
	const rawText = (data.candidates?.[0]?.content?.parts || [])
		.map(p => p.text || '')
		.join('')
		.trim()
	if (!rawText) {
		const reason = data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason || 'empty output'
		throw new Error(`Empty response from Gemini (${cleanModel}): ${reason}`)
	}

	return parsePinJsonResponse(
		rawText,
		defaultLink,
		`gemini (${cleanModel}${imagePart ? ' + Vision' : ''})`,
		fileName,
	)
}

async function extractMediaImagePart(mediaPath) {
	if (!mediaPath || !fs.existsSync(mediaPath)) return null
	const ext = path.extname(mediaPath).toLowerCase()
	const mimeMap = {
		'.jpg': 'image/jpeg',
		'.jpeg': 'image/jpeg',
		'.png': 'image/png',
		'.webp': 'image/webp',
		'.gif': 'image/gif',
	}
	if (mimeMap[ext]) {
		try {
			const stat = fs.statSync(mediaPath)
			if (stat.size > 0 && stat.size <= 7 * 1024 * 1024) {
				const buf = fs.readFileSync(mediaPath)
				return {
					inline_data: {
						mime_type: mimeMap[ext],
						data: buf.toString('base64'),
					},
				}
			}
		} catch {}
		return null
	}

	if (['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv'].includes(ext)) {
		const tmpFrame = path.join(os.tmpdir(), `pin_frame_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`)
		try {
			await new Promise((resolve) => {
				execFile('ffmpeg', [
					'-y', '-ss', '00:00:01.200', '-i', mediaPath,
					'-frames:v', '1', '-vf', 'scale=540:-2', '-q:v', '6', tmpFrame,
				], { timeout: 10000, windowsHide: true }, () => resolve())
			})
			if (fs.existsSync(tmpFrame)) {
				const buf = fs.readFileSync(tmpFrame)
				try { fs.unlinkSync(tmpFrame) } catch {}
				if (buf.length > 500) {
					return {
						inline_data: {
							mime_type: 'image/jpeg',
							data: buf.toString('base64'),
						},
					}
				}
			}
		} catch {
			try { if (fs.existsSync(tmpFrame)) fs.unlinkSync(tmpFrame) } catch {}
		}
	}
	return null
}

/**
 * Universal OpenRouter API Generator with Multimodal Vision Support
 */
export async function callOpenRouter({
	apiKey,
	model = 'openai/gpt-4o',
	systemInstructions,
	imagePart = null,
	defaultLink = '',
	fileName = '',
	options = {},
}) {
	const messages = [
		{
			role: 'system',
			content: 'You are an authentic human Pinterest creator and visual SEO specialist. Return ONLY a valid JSON object matching the requested schema without markdown code blocks.',
		},
	]

	if (imagePart?.inline_data) {
		messages.push({
			role: 'user',
			content: [
				{ type: 'text', text: systemInstructions },
				{
					type: 'image_url',
					image_url: {
						url: `data:${imagePart.inline_data.mime_type};base64,${imagePart.inline_data.data}`,
					},
				},
			],
		})
	} else {
		messages.push({ role: 'user', content: systemInstructions })
	}

	const payload = {
		model: model || 'openai/gpt-4o',
		messages,
		temperature: 0.78,
		max_tokens: 1500,
	}
	if (!options?.noResponseFormat && !/claude/i.test(model || '')) {
		payload.response_format = { type: 'json_object' }
	}

	const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${apiKey}`,
			'HTTP-Referer': 'http://127.0.0.1:3040',
			'X-Title': 'Pinterest Automation Pro',
		},
		body: JSON.stringify(payload),
	})

	if (!response.ok) {
		const errText = await response.text()
		if (imagePart && /image|vision|modality|multimodal|unsupported/i.test(errText)) {
			console.warn(`[AI Engine] Model ${model} does not support vision input. Retrying text-only...`)
			return callOpenRouter({
				apiKey,
				model,
				systemInstructions,
				imagePart: null,
				defaultLink,
				fileName,
			})
		}
		if (!options?.noResponseFormat && /response_format|json_object|structured/i.test(errText)) {
			return callOpenRouter({
				apiKey,
				model,
				systemInstructions,
				imagePart,
				defaultLink,
				fileName,
				options: { ...options, noResponseFormat: true },
			})
		}
		throw new Error(`OpenRouter Error (${model}): HTTP ${response.status} - ${errText.slice(0, 160)}`)
	}

	const data = await response.json()
	const rawText = data.choices?.[0]?.message?.content
	if (!rawText) throw new Error(`Empty response from OpenRouter model ${model}`)

	return parsePinJsonResponse(rawText, defaultLink, `openrouter (${model})`, fileName)
}

/**
 * Enforce strict character limit on descriptions (including hashtags).
 * Guarantees description never exceeds maxLen (default 480, safely below Pinterest's 500-char limit).
 */
export function enforceDescriptionLimit(desc, maxLen = 480) {
	if (!desc || typeof desc !== 'string') return ''
	let str = desc.trim()
	if (str.length <= maxLen) return str

	const truncated = str.slice(0, maxLen - 3)
	const lastSpace = truncated.lastIndexOf(' ')
	const clean = (lastSpace > maxLen * 0.7 ? truncated.slice(0, lastSpace) : truncated).trim()
	return clean + '...'
}

/**
 * Detect niche and generate specialized storytelling & copywriting directives
 */
export function getNicheDirectives({ fileName = '', boardName = '', accountName = '', keywords = '' }) {
	const niche = detectNicheCategory(`${fileName} ${boardName} ${accountName} ${keywords}`)

	if (niche === 'court') {
		return `NICHE DIRECTIVE — COURTROOM, PATERNITY & DNA DRAMA (GENERIC STORY PATTERN ONLY):
- HARD SAFETY RULES (MANDATORY):
  * "This is a generic illustrative story pattern, not a real case. Do not name any real person."
  * NEVER invent a real person's name, case number, docket ID, or specific courtroom/city location. Use generic illustrative terms only: "the father", "the mother", "the family", "in family court", "the courtroom".
  * NEVER present the story as a real verified case unless a sidecar explicitly provides verified recap details.
- Description Requirements:
  * Tell an intense, captivating generic mini-story recap from the photo and file context (260 to 440 characters, strictly under 480).
  * Vary your opening style — never start two pins the same way.`
	}

	if (niche === 'food') {
		return `NICHE DIRECTIVE — FOOD, RECIPES & MEAL PREP:
- HARD NUMBER SAFETY RULE (MANDATORY):
  * NEVER invent specific macro or nutrition numbers (e.g. do NOT invent "45g protein" or "320 calories") unless verified numbers are explicitly provided. Focus on qualitative flavor, wholesome ingredients, and prep ease.
- Description Requirements:
  * Write a natural, mouthwatering food description (220 to 420 characters, strictly under 480) weaving search terms naturally.`
	}

	if (niche === 'organization') {
		return `NICHE DIRECTIVE — HOME ORGANIZATION & STORAGE HACKS:
- Highlight practical decluttering flow, reachable storage zones, and calm space-saving functionality (220 to 420 characters, strictly under 480).`
	}

	if (niche === 'holiday') {
		return `NICHE DIRECTIVE — USA FESTIVALS & SEASONAL CELEBRATIONS:
- Capture warm seasonal atmosphere, welcoming hosting details, or family celebration traditions (220 to 420 characters, strictly under 480).`
	}

	if (niche === 'sports') {
		return `NICHE DIRECTIVE — SPORTS & ATHLETE CULTURE:
- HARD NUMBER SAFETY RULE (MANDATORY):
  * NEVER invent player stats, records, scores, or achievements. Discuss play style, composure, footwork, or competitive mindset qualitatively (220 to 420 characters, strictly under 480).`
	}

	return `NICHE DIRECTIVE — COZY HOME DECOR & EVERYDAY STYLING:
- Describe honest interior textures, natural lighting, balanced proportions, and lived-in comfort (220 to 420 characters, strictly under 480).`
}

/**
 * Pinterest AI Generator with Dual-Model Architecture & Smart Keyword Clustering
 */
export async function generatePinterestContent({
	aiProvider = '',
	geminiModel = 'gemini-2.5-flash',
	openRouterKey = '',
	primaryModel = 'anthropic/claude-sonnet-4.5',
	secondaryModel = 'openai/gpt-4o-mini',
	apiKeys = [],
	masterPrompt = '',
	platform = 'pinterest',
	fileName,
	mediaPath = null,
	hashtagPool = '',
	userBoards = '',
	defaultBoard = '',
	defaultLink = '',
	keywordPool = '',
	accountKeywords = '',
	boardKeywords = '',
	accountName = '',
	allowedTagTopics = [],
	strictApiTest = false,
}) {
	const rawKeyList = [
		...(Array.isArray(apiKeys) ? apiKeys : (typeof apiKeys === 'string' ? apiKeys.split(/[\n,;]+/) : [])),
	].map(k => String(k || '').trim()).filter(k => k.length > 10)

	const trimmedOr = String(openRouterKey || '').trim()
	// Strict AIza validation so invalid OAuth tokens (AQ.Ab8...) fail fast instead of burning retries
	const geminiKeyPool = [
		...rawKeyList.filter(k => isValidGeminiApiKey(k)),
		...(isValidGeminiApiKey(trimmedOr) ? [trimmedOr] : []),
	]
	const invalidGeminiCandidates = rawKeyList.filter(k => !k.startsWith('sk-or-') && !isValidGeminiApiKey(k))
	const openRouterKeyPool = [
		...(trimmedOr.startsWith('sk-or-') ? [trimmedOr] : []),
		...rawKeyList.filter(k => k.startsWith('sk-or-')),
	]

	const explicitProvider = String(aiProvider || '').trim().toLowerCase()
	const effectiveProvider = (explicitProvider === 'gemini' || explicitProvider === 'openrouter')
		? explicitProvider
		: (geminiKeyPool.length > 0 ? 'gemini' : 'openrouter')

	const promptToUse = (masterPrompt && masterPrompt.trim()) ? masterPrompt.trim() : DEFAULT_MASTER_PROMPT
	const wordList = cleanWordsFromFileName(fileName)
	const words = wordList.join(' ')
	const hasAllowedTopics = Array.isArray(allowedTagTopics) && allowedTagTopics.length > 0
	const resolvedLinkPreview = pickRotatingLink(defaultLink)
	const hasUserBoardList = typeof userBoards === 'string' && userBoards.trim().length > 0
	const hasCustomHashtags = typeof hashtagPool === 'string' && hashtagPool.trim().length > 0

	// Only extract image bytes if we actually have a valid API key to send them to!
	const hasAnyValidKey = geminiKeyPool.length > 0 || openRouterKeyPool.length > 0
	const imagePart = hasAnyValidKey ? await extractMediaImagePart(mediaPath) : null

	const nicheDirectives = getNicheDirectives({
		fileName,
		boardName: defaultBoard || userBoards || '',
		accountName,
		keywords: [boardKeywords, accountKeywords, keywordPool].filter(Boolean).join(' '),
	})

	const systemInstructions = `${promptToUse}

${nicheDirectives}

CONTEXT & TARGET SEARCH INPUTS:
- Target Platform: Pinterest
${accountName ? `- Target Account: "${accountName}"` : ''}
- File Name: "${fileName}" (Detected subject words: "${words}")
- Destination URL Present: ${resolvedLinkPreview ? `YES (${resolvedLinkPreview}) — you may naturally invite readers to visit the link.` : 'NO — there is NO link on this pin. NEVER say "Tap the link", "Click below", or "Link in bio"!'}
${hasUserBoardList ? `- USER'S EXACT PINTEREST BOARDS: [${userBoards.trim()}]\n  * Choose the single BEST matching board from this list for "suggestedBoard".` : (defaultBoard ? `- Default Board: "${defaultBoard}"` : '')}
${boardKeywords ? `- BOARD TARGET KEYWORDS:\n  "${boardKeywords.trim()}"` : ''}
${accountKeywords ? `- ACCOUNT NICHE KEYWORDS:\n  "${accountKeywords.trim()}"` : ''}
${keywordPool ? `- GENERAL KEYWORD POOL:\n  "${keywordPool.trim()}"` : ''}
${hasCustomHashtags ? `- OPTIONAL CUSTOM HASHTAG POOL: "${hashtagPool.trim()}" (use at most 2-3 relevant multi-word tags)` : `- HASHTAG POLICY: Do NOT append hashtags to the description; weave search keywords naturally into sentences instead.`}
${hasAllowedTopics
	? `- ALLOWED PIN INTEREST TAG TOPICS (STRICT): Choose 2 to 4 genuinely matching topics ONLY from: [${allowedTagTopics.map(t => `"${t}"`).join(', ')}]`
	: `- TAG TOPICS: Return an empty array: "tagTopics": []`
}

Return ONLY a valid JSON object without backticks or markdown:
{
  "title": "Natural, high-CTR search-intent title (max 100 chars)",
  "description": "2-3 authentic human sentences weaving matched search phrases naturally (strictly under 480 chars)",
  "altText": "Specific visual description of what is shown in the image/video for accessibility and Pinterest visual search",
  "suggestedBoard": "Best matching board name",
  "hashtags": "",
  "tagTopics": ${hasAllowedTopics ? '["Allowed Topic 1", "Allowed Topic 2"]' : '[]'}
}`

	const runGeminiPool = async () => {
		if (geminiKeyPool.length === 0) {
			if (invalidGeminiCandidates.length > 0) {
				return { ok: false, error: 'Saved Gemini key is not a valid Google AI Studio key (must start with AIzaSy..., not AQ...). Get a free key at https://aistudio.google.com/apikey' }
			}
			return { ok: false, error: 'No Google AI Studio Gemini API key (AIzaSy...) configured.' }
		}
		const preferredModel = String(geminiModel || 'gemini-2.5-flash')
			.replace(/^models\//i, '')
			.replace(/^google\//i, '')
			.trim() || 'gemini-2.5-flash'
		const modelCandidates = [...new Set([preferredModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite'])]
		let lastErr = null

		for (let i = 0; i < geminiKeyPool.length; i++) {
			const key = geminiKeyPool[i]
			for (const candModel of modelCandidates) {
				try {
					const result = await callGemini({
						apiKey: key,
						model: candModel,
						systemInstructions,
						imagePart,
						defaultLink,
						fileName,
						keyIndex: i + 1,
					})
					result.modelTier = candModel === preferredModel ? 'primary' : 'fallback'
					result.tagTopics = sanitizeTagTopics(result.tagTopics, allowedTagTopics, { contextWords: wordList })
					return { ok: true, result }
				} catch (err) {
					lastErr = err
					if (/API_KEY_INVALID|invalid api key|PERMISSION_DENIED|Invalid Google AI Studio key/i.test(err.message)) break
				}
			}
		}
		return { ok: false, error: lastErr ? lastErr.message : 'All Gemini API keys failed' }
	}

	const runOpenRouterPool = async () => {
		if (openRouterKeyPool.length === 0) return { ok: false, error: 'No OpenRouter API key (sk-or-v1-...) configured.' }
		const orKey = openRouterKeyPool[0]
		const pModel = (primaryModel && primaryModel.trim()) || 'anthropic/claude-sonnet-4.5'
		const sModel = (secondaryModel && secondaryModel.trim()) || 'openai/gpt-4o-mini'
		let lastErr = null

		try {
			const result = await callOpenRouter({
				apiKey: orKey,
				model: pModel,
				systemInstructions,
				imagePart,
				defaultLink,
				fileName,
			})
			result.modelTier = 'primary'
			result.tagTopics = sanitizeTagTopics(result.tagTopics, allowedTagTopics, { contextWords: wordList })
			return { ok: true, result }
		} catch (primaryErr) {
			lastErr = primaryErr
			// Skip secondary model immediately on account-level 401/402 insufficient credits
			if (!/HTTP 401|HTTP 402|insufficient|credits/i.test(primaryErr.message) && sModel && sModel !== pModel) {
				try {
					const result = await callOpenRouter({
						apiKey: orKey,
						model: sModel,
						systemInstructions,
						imagePart,
						defaultLink,
						fileName,
					})
					result.modelTier = 'fallback'
					result.tagTopics = sanitizeTagTopics(result.tagTopics, allowedTagTopics, { contextWords: wordList })
					return { ok: true, result }
				} catch (secErr) {
					lastErr = secErr
				}
			}
		}
		return { ok: false, error: lastErr ? lastErr.message : 'OpenRouter API failed' }
	}

	if (effectiveProvider === 'gemini') {
		const gemOutcome = await runGeminiPool()
		if (gemOutcome.ok) return gemOutcome.result
		if (strictApiTest) throw new Error(gemOutcome.error)
		if (openRouterKeyPool.length > 0) {
			const backupOr = await runOpenRouterPool()
			if (backupOr.ok) return backupOr.result
		}
	} else {
		const orOutcome = await runOpenRouterPool()
		if (orOutcome.ok) return orOutcome.result
		if (strictApiTest) throw new Error(orOutcome.error)
		if (geminiKeyPool.length > 0) {
			const backupGem = await runGeminiPool()
			if (backupGem.ok) return backupGem.result
		}
	}

	return generateOfflineSmart({
		platform: 'pinterest',
		fileName,
		mediaPath,
		hashtagPool,
		userBoards,
		defaultBoard,
		defaultLink,
		boardKeywords,
		accountKeywords,
		keywordPool,
		allowedTagTopics,
	})
}

// Backward-compatible alias for existing callers
export const generateWithGemini = generatePinterestContent
