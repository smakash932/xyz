import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const LocalCaptionResolver = require('./localCaption.cjs')

export { LocalCaptionResolver }
export default LocalCaptionResolver
