import fs from 'node:fs'
import { PUBLISHED_FILE, todayInDhaka, PLATFORMS } from './paths.js'

const ONE_DAY = 24 * 60 * 60 * 1000

/** Read published.json defensively — a corrupt file must never break the dashboard. */
function readPublished() {
	if (!fs.existsSync(PUBLISHED_FILE)) return []
	try {
		const parsed = JSON.parse(fs.readFileSync(PUBLISHED_FILE, 'utf8'))
		return Array.isArray(parsed) ? parsed : []
	} catch {
		return []
	}
}

/**
 * Build the live report shown in the dashboard.
 *
 * Accounts are discovered from the data itself plus any slots passed in, so
 * accounts beyond #3 are included (the old version hardcoded slots 1–3, which
 * hid every account from #4 upward).
 *
 * @param {object} [options]
 * @param {Record<string, number[]>} [options.knownSlots] e.g. { pinterest: [1,2] }
 * @param {number} [options.dailyTarget=2] per-account target used for progress bars
 */
export function getAnalyticsData({ knownSlots = null, dailyTarget = 2 } = {}) {
	const published = readPublished()
	const now = Date.now()
	const todayStr = todayInDhaka()

	let todayCount = 0
	let last24hCount = 0
	let last7dCount = 0
	let last30dCount = 0

	const dailyMap = new Map()
	const accountProgress = {}
	const platformStats = {}
	const boardUsage = new Map()

	for (const platform of PLATFORMS) {
		platformStats[platform] = { today: 0, d24h: 0, d7: 0, d30: 0, total: 0 }
	}

	// Seed every known account so a connected-but-idle account still shows up.
	if (knownSlots) {
		for (const [platform, slots] of Object.entries(knownSlots)) {
			for (const slot of slots || []) {
				accountProgress[`${platform}-${slot}`] = { count: 0, total: 0, lastPost: null }
			}
		}
	}

	const byDate = new Map()

	for (const item of published) {
		const ts = Date.parse(item?.publishedAt)
		if (Number.isNaN(ts)) continue

		const dStr = todayInDhaka(new Date(ts))
		const age = now - ts
		const isToday = dStr === todayStr

		if (isToday) todayCount++
		if (age <= ONE_DAY) last24hCount++
		if (age <= 7 * ONE_DAY) last7dCount++
		if (age <= 30 * ONE_DAY) last30dCount++

		dailyMap.set(dStr, (dailyMap.get(dStr) || 0) + 1)
		if (!byDate.has(dStr)) byDate.set(dStr, [])
		byDate.get(dStr).push(item)

		const platform = item.platform
		if (!platformStats[platform]) {
			platformStats[platform] = { today: 0, d24h: 0, d7: 0, d30: 0, total: 0 }
		}
		platformStats[platform].total++
		if (isToday) platformStats[platform].today++
		if (age <= ONE_DAY) platformStats[platform].d24h++
		if (age <= 7 * ONE_DAY) platformStats[platform].d7++
		if (age <= 30 * ONE_DAY) platformStats[platform].d30++

		const accKey = `${platform}-${item.account ?? 1}`
		if (!accountProgress[accKey]) accountProgress[accKey] = { count: 0, total: 0, lastPost: null }
		accountProgress[accKey].total++
		if (isToday) accountProgress[accKey].count++
		if (!accountProgress[accKey].lastPost || ts > Date.parse(accountProgress[accKey].lastPost)) {
			accountProgress[accKey].lastPost = item.publishedAt
		}

		// Which Pinterest boards actually receive posts — useful for spotting a stuck rotation.
		if (platform === 'pinterest' && item.board) {
			const key = String(item.board)
			const entry = boardUsage.get(key) || { board: key, count: 0, lastPost: null }
			entry.count++
			if (!entry.lastPost || ts > Date.parse(entry.lastPost)) entry.lastPost = item.publishedAt
			boardUsage.set(key, entry)
		}
	}

	// 30-day histogram
	const last30Days = []
	let bestDay = { date: '—', count: 0 }
	for (let i = 29; i >= 0; i--) {
		const d = new Date(now - i * ONE_DAY)
		const dStr = todayInDhaka(d)
		const count = dailyMap.get(dStr) || 0
		if (count > bestDay.count) {
			bestDay = { date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), count }
		}
		last30Days.push({
			date: dStr,
			dayNum: d.toLocaleDateString('en-US', { day: '2-digit' }),
			count,
		})
	}

	// Consecutive days with at least one post, counting back from today.
	let streak = 0
	let cursor = new Date(now)
	while ((dailyMap.get(todayInDhaka(cursor)) || 0) > 0) {
		streak++
		cursor = new Date(cursor.getTime() - ONE_DAY)
	}

	// Per-day breakdown, newest first.
	const historyByDate = [...byDate.keys()]
		.sort((a, b) => b.localeCompare(a))
		.map(date => {
			const dayItems = byDate.get(date)
			const perPlatform = {}
			const perAccount = {}

			for (const item of dayItems) {
				perPlatform[item.platform] = (perPlatform[item.platform] || 0) + 1
				const accKey = `${item.platform}-${item.account ?? 1}`
				perAccount[accKey] = (perAccount[accKey] || 0) + 1
			}

			return {
				date,
				totalPosts: dayItems.length,
				pinterestCount: perPlatform.pinterest || 0,
				perPlatform,
				perAccount,
				platformsSummary: `Pinterest ${perPlatform.pinterest || 0}`,
				items: dayItems.map(item => ({
					platform: item.platform,
					account: item.account ?? null,
					title: item.title ?? null,
					board: item.board ?? null,
					sourceAsset: item.sourceAsset ?? null,
					url: item.pinUrl ?? item.postUrl ?? null,
					publishedAt: item.publishedAt,
				})),
			}
		})

	return {
		metrics: {
			today: todayCount,
			last24h: last24hCount,
			last7d: last7dCount,
			last30d: last30dCount,
			allTime: published.length,
			streak,
			bestDay,
			dailyTarget,
		},
		last30Days,
		accountProgress,
		platformStats,
		boardUsage: [...boardUsage.values()].sort((a, b) => b.count - a.count),
		historyByDate,
	}
}
