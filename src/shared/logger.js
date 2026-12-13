/**
 * সাধারণ timestamped logger।
 * কখনো cookie, token বা storageState-এর ভেতরের মান log করবেন না।
 */

const listeners = new Set()

/**
 * Register a global listener for all logger events (used by server SSE)
 * @param {(level: string, msg: string) => void} callback
 */
export function onLog(callback) {
	listeners.add(callback)
	return () => listeners.delete(callback)
}

function broadcast(level, tag, msg) {
	const fullMsg = `${tag} ${msg}`.trim()
	for (const cb of listeners) {
		try { cb(level, fullMsg) } catch {}
	}
}

function stamp() {
	return new Date().toISOString()
}

/**
 * @param {string} prefix - যেমন 'pinterest', 'runner', 'auth'
 */
export function createLogger(prefix) {
	const tag = `[${prefix}]`

	return {
		/** @param {...unknown} args */
		info(...args) {
			const str = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : a)).join(' ')
			console.log(stamp(), tag, str)
			broadcast('info', tag, str)
		},

		/** @param {...unknown} args */
		warn(...args) {
			const str = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : a)).join(' ')
			console.warn(stamp(), tag, 'WARN', str)
			broadcast('warn', tag, str)
		},

		/** @param {...unknown} args */
		error(...args) {
			const str = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : a)).join(' ')
			console.error(stamp(), tag, 'ERROR', str)
			broadcast('error', tag, str)
		},

		/**
		 * @param {number} n - ধাপ নম্বর
		 * @param {string} message
		 */
		step(n, message) {
			console.log(stamp(), tag, `step ${n}:`, message)
			broadcast('info', tag, `step ${n}: ${message}`)
		},
	}
}
