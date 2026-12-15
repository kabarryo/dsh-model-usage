/**
 * Pure, dependency-free helpers for dsh-model-usage.
 *
 * The Host half and the unit tests both import this module, so it must not
 * touch Cordis, the filesystem, or the network.
 *
 * @module dsh-model-usage/usage
 */

/** One metered subscription: the route names it answers and where to ask. */
export const METER_FIELDS = ['id', 'label', 'providers', 'baseURL', 'keyRef']

/** Windows the subscription endpoint reports, in display order. */
export const WINDOW_KEYS = ['rolling', 'weekly', 'monthly']

/** A failure with a stable code the Client can translate into one sentence. */
export class UsageFailure extends Error {
  /**
   * @param {string} code - stable machine code (`missing-credential`, `unauthorized`, …).
   * @param {string} message - operator-facing sentence.
   */
  constructor(code, message) {
    super(message)
    this.name = 'UsageFailure'
    this.code = code
  }

  /** @returns {{ code: string, message: string }} wire form. */
  toJSON() {
    return { code: this.code, message: this.message }
  }
}

/**
 * Keep the meters a config actually describes: a row without an id, a base URL,
 * or a credential reference cannot be polled, so it is dropped rather than
 * failing the whole plugin at activation.
 * @param {unknown} raw - the `meters` config value.
 * @returns {Array<{ id: string, label: string, providers: string[], baseURL: string, keyRef: string }>}
 */
export function normalizeMeters(raw) {
  if (!Array.isArray(raw)) return []
  const meters = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const id = text(item.id)
    const baseURL = text(item.baseURL)
    const keyRef = text(item.keyRef)
    if (id === null || baseURL === null || keyRef === null) continue
    const providers = Array.isArray(item.providers)
      ? item.providers.filter(provider => typeof provider === 'string' && provider.trim() !== '').map(provider => provider.trim())
      : []
    meters.push({
      id,
      label: text(item.label) ?? id,
      providers: providers.length > 0 ? providers : [id],
      baseURL,
      keyRef,
    })
  }
  return meters
}

/**
 * Resolve the meter that owns a provider route.
 * @param {readonly { id: string, providers: string[] }[]} meters - normalized meters.
 * @param {string | undefined} provider - the session's current provider route.
 * @returns {{ id: string, providers: string[] } | undefined} the matching meter, or
 * the first meter when the caller names no provider.
 */
export function meterForProvider(meters, provider) {
  if (!Array.isArray(meters) || meters.length === 0) return undefined
  if (typeof provider !== 'string' || provider === '') return meters[0]
  return meters.find(meter => meter.providers.includes(provider))
}

/**
 * Read one reported window, tolerating a missing or malformed entry.
 * @param {unknown} value - the raw window object.
 * @returns {{ percent: number, status: string, resetsAt: string | null } | null}
 * a normalized window, or null when the payload carries no usable percentage.
 */
function readWindow(value) {
  if (value === null || typeof value !== 'object') return null
  const percent = Number(value.percent)
  if (!Number.isFinite(percent)) return null
  const resets = Date.parse(typeof value.resetsAt === 'string' ? value.resetsAt : '')
  return {
    percent: Math.min(100, Math.max(0, percent)),
    status: typeof value.status === 'string' && value.status !== '' ? value.status : 'unknown',
    resetsAt: Number.isFinite(resets) ? new Date(resets).toISOString() : null,
  }
}

/**
 * Validate and normalize the subscription endpoint's body.
 *
 * The endpoint is undocumented, so this is a strict gate: a shape change
 * surfaces as a `payload` failure the Client can show, instead of an
 * undefined percentage in the pill.
 * @param {unknown} payload - parsed JSON body.
 * @returns {Record<'rolling' | 'weekly' | 'monthly', { percent: number, status: string, resetsAt: string | null } | null>}
 * one entry per window, any of which may be null.
 * @throws {UsageFailure} when the body is not a usage document at all.
 */
export function parseUsagePayload(payload) {
  if (payload === null || typeof payload !== 'object') {
    throw new UsageFailure('payload', '用量端点返回了无法识别的结构')
  }
  const usage = payload.usage
  if (usage === null || typeof usage !== 'object') {
    throw new UsageFailure('payload', '用量端点返回了无法识别的结构')
  }
  const windows = {}
  let usable = false
  for (const key of WINDOW_KEYS) {
    windows[key] = readWindow(usage[key])
    if (windows[key] !== null) usable = true
  }
  if (!usable) throw new UsageFailure('payload', '用量端点没有返回任何窗口数据')
  return windows
}

/**
 * Trim a config string field.
 * @param {unknown} value - candidate.
 * @returns {string | null} the trimmed non-empty string, else null.
 */
function text(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Build the usage URL for one meter.
 * @param {{ baseURL: string }} meter - normalized meter.
 * @returns {string} `{baseURL}/usage`.
 */
export function usageUrl(meter) {
  return `${meter.baseURL.replace(/\/+$/, '')}/usage`
}

/**
 * Parse a release tag or a package version into three numbers.
 * @param {unknown} raw - text such as `v0.1.3` or `0.1.3`.
 * @returns {[number, number, number] | null} the numbers, or null when unparseable.
 */
export function parseVersion(raw) {
  if (typeof raw !== 'string') return null
  const match = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/**
 * Compare two versions numerically.
 * @param {unknown} a - left version.
 * @param {unknown} b - right version.
 * @returns {-1 | 0 | 1} negative when `a` precedes `b`; 0 when either is unparseable.
 */
export function compareVersion(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) return 0
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

/**
 * Decode the XML/HTML entities GitHub uses in its Atom feed.
 * @param {string} raw - escaped text.
 * @returns {string} the decoded text; unknown entities stay verbatim.
 */
function decodeEntities(raw) {
  return String(raw).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name) => {
    if (name[0] === '#') {
      const hex = name[1] === 'x' || name[1] === 'X'
      const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole
      return String.fromCodePoint(code)
    }
    const value = XML_ENTITIES[name.toLowerCase()]
    return value === undefined ? whole : value
  })
}

/**
 * Turn an Atom `<content type="html">` body into plain release notes, one
 * list item per line, so the stored notes match the Markdown the release API
 * used to hand out.
 * @param {string} raw - the XML-escaped content element body.
 * @returns {string} trimmed plain text.
 */
function notesFromContent(raw) {
  let html = String(raw).trim()
  if (html.startsWith('<![CDATA[')) html = html.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '')
  else html = decodeEntities(html)
  const text = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li(?:\s[^>]*)?>/gi, '- ')
    .replace(/<\/(?:p|div|li|ul|ol|pre|blockquote|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
  return decodeEntities(text)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join('\n')
}

/**
 * Read one feed entry: its link, tag, update time, and notes.
 * @param {string} body - the inner XML of one `<entry>`.
 * @returns {{ latest: string, url: string | null, notes: string | null, publishedAt: string | null } | null}
 */
function readEntry(body) {
  let href = null
  for (const tag of body.match(/<link\b[^>]*>/gi) ?? []) {
    if (/\brel=["']alternate["']/i.test(tag) === false) continue
    const value = tag.match(/\bhref=["']([^"']+)["']/i)?.[1]
    if (value !== undefined) { href = decodeEntities(value); break }
  }
  let tag = ''
  if (href !== null) tag = href.match(/\/releases\/tag\/([^/?#]+)/)?.[1] ?? ''
  if (tag === '') {
    const id = decodeEntities(body.match(/<id[^>]*>([\s\S]*?)<\/id>/i)?.[1] ?? '').trim()
    tag = id.slice(id.lastIndexOf('/') + 1)
  }
  try { tag = decodeURIComponent(tag).trim() } catch { tag = tag.trim() }
  if (tag === '') return null
  const updated = decodeEntities(body.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i)?.[1] ?? '').trim()
  const content = body.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1] ?? ''
  const notes = notesFromContent(content)
  return {
    latest: tag,
    url: href,
    notes: notes === '' ? null : notes.slice(0, 1500),
    publishedAt: updated === '' ? null : updated,
  }
}

/**
 * Project a GitHub Releases Atom feed onto the updater's view.
 *
 * The public feed (`https://github.com/<repo>/releases.atom`) carries the same
 * tag, link, timestamp, and notes as `releases/latest`, but is not served by
 * the GitHub API and so does not share its 60-requests-per-hour limit.
 * @param {string} current - the installed version.
 * @param {unknown} xml - the Atom document.
 * @returns {{ latest: string, url: string | null, notes: string | null, publishedAt: string | null, available: boolean } | null}
 * the highest stable release in the feed, or null when the feed has no release.
 */
export function describeReleaseFeed(current, xml) {
  if (typeof xml !== 'string') return null
  const releases = []
  for (const match of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)) {
    const entry = readEntry(match[1])
    if (entry !== null) releases.push(entry)
  }
  if (releases.length === 0) return null
  // `releases/latest` skips prereleases; prefer stable tags the same way when
  // the feed happens to list a release candidate above the newest stable tag.
  const stable = releases.filter(release => /^v?\d+\.\d+\.\d+$/.test(release.latest))
  const pool = stable.length > 0 ? stable : releases
  const latest = pool.reduce((best, entry) => (compareVersion(entry.latest, best.latest) > 0 ? entry : best))
  return { ...latest, available: compareVersion(latest.latest, current) > 0 }
}
