/**
 * dsh-model-usage — Host half.
 *
 * Shows a subscription's remaining allowance in the composer dock. The numbers
 * come from the provider's own usage endpoint (opencode Go:
 * `GET {baseURL}/usage`), authenticated with the same API key the model route
 * uses. The key never leaves this process: the Client half only ever sees the
 * snapshot this plugin serves on a loopback-only route.
 *
 *   GET /api/dsh-model-usage?provider=<route>[&force=1]
 *
 * Design notes:
 *  - Stale-while-revalidate: a cached snapshot is served immediately while a
 *    background refresh runs, so the pill never blocks on the network. Only the
 *    very first read (no cache at all) waits for the request.
 *  - Refresh is driven by three signals: the TTL, a `force` query (manual
 *    refresh), and `assistant/message` (a finished turn usually moved the
 *    number), which marks the meter dirty.
 *  - A route maps to exactly one meter, and one meter owns exactly one key, so
 *    switching to a model served by another route switches credentials too.
 *  - Cost rides the Session log, not the provider: every `assistant/message`
 *    carries the step's token buckets and the model that produced it, so the
 *    same snapshot prices the running Session and the current model's whole
 *    history at the official DeepSeek rate list (`cost.js`).
 *
 * @module dsh-model-usage
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import z from '@deepseek-ai/schemastery'
import { compareVersion, describeReleaseFeed, meterForProvider, normalizeMeters, parseUsagePayload, usageUrl, UsageFailure } from './usage.js'
import { HOLIDAYS, PRICING, accumulate, combineTotals, emptyTotals, foldEvents, isCalendarKnown, priceRowOf, projectTotals, usageOfEvent } from './cost.js'

export const name = 'dsh-model-usage'

/** `credentials` resolves the row's `keyRef`; `webServer` carries the snapshot route. */
export const inject = ['webServer', 'credentials']

/** Loopback-only snapshot route the Client half polls. */
export const SNAPSHOT_PATH = '/api/dsh-model-usage'

/** Loopback-only release/update route: GET status, POST to pull. */
export const UPDATE_PATH = '/api/dsh-model-usage/update'

const DEFAULT_REPO = 'kabarryo/dsh-model-usage'
const DEFAULT_CHECK_HOURS = 6
const UPDATE_TIMEOUT_MS = 10_000
/** A failed check is retried after a minute instead of waiting out the interval. */
const FAILURE_RETRY_MS = 60_000

/** Directory this module was loaded from: the git checkout the updater pulls. */
const ROOT_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Read the installed version without an async hop; a missing or malformed
 * manifest yields 0.0.0 so the updater still reports the remote tag.
 * @param {string} dir - package directory.
 * @returns {string} the version string.
 */
function readVersionSync(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch { return '0.0.0' }
}

const PLUGIN_VERSION = readVersionSync(ROOT_DIR)

const DEFAULT_REFRESH_SECONDS = 60
const DEFAULT_TIMEOUT_MS = 8000
const MIN_REFRESH_SECONDS = 15

/** The subscription this plugin is built around; overridable per profile. */
const DEFAULT_METERS = [
  {
    id: 'opencode-go',
    label: 'opencode-go',
    providers: ['opencode-go'],
    baseURL: 'https://opencode.ai/zen/go/v1',
    keyRef: 'OPENCODE_GO_API_KEY',
  },
  {
    id: 'opencode-go-2',
    label: 'opencode-go 备用',
    providers: ['opencode-go-2'],
    baseURL: 'https://opencode.ai/zen/go/v1',
    keyRef: 'OPENCODE_GO_2_API_KEY',
  },
]

const MeterConfig = z.object({
  id: z.string().required(),
  label: z.string(),
  providers: z.array(z.string()),
  baseURL: z.string().required(),
  keyRef: z.string().required(),
})

export const Config = z.object({
  meters: z.array(MeterConfig),
  refreshSeconds: z.number().default(DEFAULT_REFRESH_SECONDS),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  repo: z.string().default(DEFAULT_REPO),
  checkIntervalHours: z.number().default(DEFAULT_CHECK_HOURS),
})

/**
 * Serve one JSON body.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - status code.
 * @param {unknown} body - JSON payload.
 * @returns {void}
 */
function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(JSON.stringify(body))
}

/**
 * Whether a request reached us over the loopback interface.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {boolean} true for 127.0.0.1 / ::1 peers.
 */
function isLoopback(req) {
  const address = req?.socket?.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * Build the per-meter cache and its refresh logic.
 * @param {object} options - hub options.
 * @param {readonly object[]} options.meters - normalized meters.
 * @param {{ resolve: (ref: string) => Promise<{ value: string } | undefined> }} options.credentials - credential seam.
 * @param {number} options.refreshMs - cache TTL.
 * @param {number} options.timeoutMs - per-request timeout.
 * @param {(message: string, error?: unknown) => void} options.log - diagnostics sink.
 * @returns {{ read: Function, markDirty: Function, entry: Function }} the hub face.
 */
function createHub({ meters, credentials, refreshMs, timeoutMs, log }) {
  /** @type {Map<string, { usage: object | null, fetchedAt: number | null, error: object | null, failedAt: number | null }>} */
  const entries = new Map()
  /** @type {Map<string, Promise<void>>} */
  const inflight = new Map()
  /** @type {Set<string>} */
  const dirty = new Set()

  /**
   * Enter one record; a failed request keeps the last good numbers.
   * @param {string} id - meter id.
   * @param {object} next - next entry.
   * @returns {void}
   */
  const put = (id, next) => { entries.set(id, next) }

  /**
   * Ask the endpoint for one meter, mapping transport and auth failures onto
   * stable codes the Client can explain.
   * @param {object} meter - normalized meter.
   * @returns {Promise<object>} normalized windows.
   */
  async function load(meter) {
    // Credentials resolve to the environment value the model route uses, so the
    // secret stays inside this process — the browser receives only percentages.
    const credential = await credentials.resolve(meter.keyRef)
    if (credential === undefined || typeof credential.value !== 'string' || credential.value === '') {
      throw new UsageFailure('missing-credential', `未配置 ${meter.keyRef}`)
    }
    let response
    try {
      response = await fetch(usageUrl(meter), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${credential.value}`,
          accept: 'application/json',
          'user-agent': 'dsh-model-usage/0.1',
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new UsageFailure('network', error?.name === 'TimeoutError' ? '用量端点请求超时' : '用量端点无法连接')
    }
    if (response.status === 401 || response.status === 403) {
      throw new UsageFailure('unauthorized', `${meter.keyRef} 无效或无权查询用量`)
    }
    if (response.status === 404) throw new UsageFailure('endpoint-missing', '用量端点不存在（可能已下线）')
    if (!response.ok) throw new UsageFailure('http', `用量端点返回 ${response.status}`)
    let payload
    try {
      payload = await response.json()
    } catch {
      throw new UsageFailure('payload', '用量端点返回的不是 JSON')
    }
    return parseUsagePayload(payload)
  }

  /**
   * Start (or join) one refresh.
   * @param {object} meter - normalized meter.
   * @returns {Promise<void>} settles when this refresh finished.
   */
  function refresh(meter) {
    const running = inflight.get(meter.id)
    if (running !== undefined) return running
    const task = load(meter)
      .then((usage) => {
        put(meter.id, { usage, fetchedAt: Date.now(), error: null, failedAt: null })
        dirty.delete(meter.id)
      })
      .catch((error) => {
        const failure = error instanceof UsageFailure ? error : new UsageFailure('unknown', '用量刷新失败')
        const previous = entries.get(meter.id)
        put(meter.id, {
          usage: previous?.usage ?? null,
          fetchedAt: previous?.fetchedAt ?? null,
          error: failure.toJSON(),
          failedAt: Date.now(),
        })
        dirty.delete(meter.id)
        log(`[dsh-model-usage] ${meter.id}: ${failure.code} ${failure.message}`, error)
      })
      .finally(() => { inflight.delete(meter.id) })
    inflight.set(meter.id, task)
    return task
  }

  /**
   * Read one meter, refreshing according to the cache state.
   * @param {object} meter - normalized meter.
   * @param {{ force?: boolean }} [options] - `force` waits for a fresh fetch.
   * @returns {Promise<object>} the current entry.
   */
  async function read(meter, options = {}) {
    const entry = entries.get(meter.id)
    const age = typeof entry?.fetchedAt === 'number' ? Date.now() - entry.fetchedAt : Infinity
    const stale = options.force === true || dirty.has(meter.id) || age >= refreshMs
    if (entry === undefined || entry.usage === null) {
      // Nothing worth showing yet: the first paint has to wait.
      await refresh(meter)
    } else if (stale) {
      if (options.force === true) await refresh(meter)
      else void refresh(meter)
    }
    return entries.get(meter.id) ?? { usage: null, fetchedAt: null, error: null, failedAt: null }
  }

  /**
   * Mark meters whose numbers a finished turn probably changed.
   * @param {string | undefined} provider - the route that just ran.
   * @returns {void}
   */
  function markDirty(provider) {
    for (const meter of meters) {
      if (typeof provider === 'string' && !meter.providers.includes(provider)) continue
      dirty.add(meter.id)
    }
  }

  return {
    read,
    markDirty,
    entry: id => entries.get(id),
  }
}

/**
 * Release checker plus fast-forward updater for one git checkout.
 *
 * The check reads the public Releases Atom feed, not `api.github.com`: the
 * unauthenticated REST API shares a 60-requests-per-hour limit per egress IP
 * and answers 403 once that is spent. The interval and the state file still
 * keep a restart storm from hammering GitHub; the update itself is a plain
 * `git pull --ff-only`, never a shell string, so nothing user-supplied reaches
 * the command line.
 * @param {object} options - updater options.
 * @param {string} options.rootDir - the checkout that serves this plugin.
 * @param {string} options.version - installed version at load time.
 * @param {string} options.repo - `owner/name` queried for the latest release.
 * @param {number} options.intervalMs - minimum gap between network checks.
 * @param {string} options.stateFile - JSON file holding the last check.
 * @param {(message: string, error?: unknown) => void} options.log - diagnostics sink.
 * @returns {{ status: () => object, check: (force?: boolean) => Promise<object>, applyUpdate: () => Promise<object> }} the updater face.
 */
function createUpdater({ rootDir, version, repo, intervalMs, stateFile, log }) {
  let state = { checkedAt: 0, latest: null, url: null, notes: null, publishedAt: null, error: null }
  let hydrated = null
  let running = null
  let checking = null

  /** Load the persisted check once. */
  const hydrate = async () => {
    if (hydrated !== null) return hydrated
    hydrated = (async () => {
      try {
        const raw = JSON.parse(await readFile(stateFile, 'utf8'))
        if (raw !== null && typeof raw === 'object') state = { ...state, ...raw, error: null }
      } catch { /* first run, or an unreadable state file: start clean */ }
    })()
    return hydrated
  }

  /** Persist the current check; a failure only costs one extra request later. */
  const persist = async () => {
    try {
      await mkdir(dirname(stateFile), { recursive: true })
      await writeFile(stateFile, JSON.stringify(state))
    } catch (error) { log('[dsh-model-usage] update state not saved', error) }
  }

  /** @returns {object} the Client-facing view of the last check. */
  const status = () => ({
    current: version,
    latest: state.latest,
    available: typeof state.latest === 'string' && compareVersion(state.latest, version) > 0,
    url: state.url,
    notes: state.notes,
    publishedAt: state.publishedAt,
    checkedAt: state.checkedAt === 0 ? null : state.checkedAt,
    error: state.error,
    busy: running !== null,
    repo,
  })

  /**
   * Ask GitHub for the latest release when the cache went stale.
   * @param {boolean} [force] - ignore the interval.
   * @returns {Promise<object>} the resulting status.
   */
  async function check(force = false) {
    await hydrate()
    const age = Date.now() - (state.checkedAt === 0 ? 0 : state.checkedAt)
    const wait = state.error === null ? intervalMs : Math.min(intervalMs, FAILURE_RETRY_MS)
    if (!force && age < wait) return status()
    // Two pollers can reach the stale window together; one request answers both.
    if (checking !== null) return checking
    checking = (async () => {
    try {
      const response = await fetch(`https://github.com/${repo}/releases.atom`, {
        headers: { accept: 'application/atom+xml', 'user-agent': `dsh-model-usage/${version}` },
        signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
      })
      if (response.status === 404) {
        state = { ...state, checkedAt: Date.now(), latest: null, url: null, notes: null, publishedAt: null, error: null }
      } else if (!response.ok) {
        throw new UsageFailure('github', `GitHub 返回 ${response.status}`)
      } else {
        const feed = await response.text()
        if (/<feed[\s>]/i.test(feed) === false) throw new UsageFailure('github', 'GitHub 返回了无法识别的内容')
        const release = describeReleaseFeed(version, feed)
        state = {
          ...state,
          checkedAt: Date.now(),
          error: null,
          latest: release?.latest ?? null,
          url: release?.url ?? null,
          notes: release?.notes ?? null,
          publishedAt: release?.publishedAt ?? null,
        }
      }
    } catch (error) {
      const failure = error instanceof UsageFailure ? error : new UsageFailure('github', '无法访问 GitHub')
      state = { ...state, checkedAt: Date.now(), error: failure.message }
      log('[dsh-model-usage] release check failed', error)
    }
    await persist()
    return status()
    })()
    try { return await checking } finally { checking = null }
  }

  /**
   * Fast-forward the checkout and report what changed.
   * @returns {Promise<{ from: string, to: string, upToDate: boolean, changed: string[], restartRequired: boolean }>} the outcome.
   */
  async function applyUpdate() {
    if (running !== null) throw new UsageFailure('busy', '已有一次更新在进行')
    running = (async () => {
      const git = args => new Promise((resolve, reject) => {
        execFile('git', ['-C', rootDir, ...args], { timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => {
          if (error !== null) {
            const detail = String(stderr ?? '').trim() || error.message || 'git 执行失败'
            reject(new UsageFailure('git', detail.slice(0, 400)))
            return
          }
          resolve(String(stdout))
        })
      })
      let inside = 'false'
      try { inside = (await git(['rev-parse', '--is-inside-work-tree'])).trim() } catch { inside = 'false' }
      if (inside !== 'true') throw new UsageFailure('not-git', '插件目录不是 git 仓库，无法自动更新；请手动 git pull')

      const before = (await git(['rev-parse', 'HEAD'])).trim()
      const from = readVersionSync(rootDir)
      try {
        await git(['pull', '--ff-only', '--quiet'])
      } catch (error) {
        throw error instanceof UsageFailure ? error : new UsageFailure('pull', 'git pull 失败')
      }
      const after = (await git(['rev-parse', 'HEAD'])).trim()
      if (before === after) return { from, to: from, upToDate: true, changed: [], restartRequired: false }

      const changed = (await git(['diff', '--name-only', before, after]))
        .split('\n').map(line => line.trim()).filter(line => line !== '')
      // Client-only files take effect on a page refresh; anything else is loaded
      // by the Host process and needs a restart.
      const restartRequired = changed.some(file => !(
        file === 'client.js' || file === 'icon.svg' || file === 'README.md' || file.startsWith('locale/')
      ))
      return { from, to: readVersionSync(rootDir), upToDate: false, changed, restartRequired }
    })()
    try { return await running } finally { running = null }
  }

  return { status, check, applyUpdate }
}

/** How long one corpus listing stays fresh before it is rebuilt. */
const LISTING_TTL_MS = 30_000

/** Upper bound on the Sessions one descendant walk will fold. */
const MAX_DESCENDANTS = 64

/**
 * Session-log cost ledger.
 *
 * Cost is not a provider number: it is derived from the durable log, so the
 * fold walks `assistant/message` events (each carries its own `usage` and the
 * model that produced it) and prices them with the official rate list.
 *
 * Three layers, cheapest first:
 *  1. `folds` — one totals record per Session, keyed by the seq it has folded
 *     through. Live events advance it in place, so a running turn costs one
 *     accumulator update per step instead of a log read.
 *  2. `listing` — the corpus index (`listSessions`): Session ids and parent
 *     links, rebuilt at most every {@link LISTING_TTL_MS}. It answers both
 *     "which Sessions exist" and "which descend from this one".
 *  3. Background fill — Sessions the fold has never seen are read once, in the
 *     background, so the first paint shows the running Session immediately and
 *     the machine-wide model total converges within a few seconds.
 * @param {object} options - ledger options.
 * @param {(name: string) => any} options.service - optional-service resolver.
 * @param {(message: string, error?: unknown) => void} options.log - diagnostics sink.
 * @returns {{ noteEvent: Function, read: Function }} the ledger face.
 */
function createCostLedger({ service, log }) {
  /** @type {Map<string, { seq: number, totals: object }>} */
  const folds = new Map()
  /** @type {Map<string, string | null>} */
  const parents = new Map()
  /** @type {Set<string>} */
  const stale = new Set()
  let listingAt = 0
  let listing = null
  let filling = null
  let coverage = { sessions: 0, skipped: 0, scannedAt: null, scanning: false }
  /** provider␀model → display name, resolved once from the model catalog. */
  const labels = new Map()

  /**
   * Display name of one model route, the same string the composer's model picker
   * shows. Unknown routes and unreadable catalogs fall back to the id.
   * @param {string | null} provider - route name.
   * @param {string} modelId - model id.
   * @returns {Promise<string>} the display name.
   */
  async function modelLabel(provider, modelId) {
    if (typeof provider !== 'string' || provider === '') return modelId
    const key = `${provider}\u0000${modelId}`
    const cached = labels.get(key)
    if (cached !== undefined) return cached
    let name = modelId
    const llm = service('llm')
    try {
      const info = await llm?.resolveModelInfo?.(provider, modelId)
      if (typeof info?.name === 'string' && info.name !== '') name = info.name
    } catch { /* route not mounted, catalog offline: keep the id */ }
    labels.set(key, name)
    return name
  }

  /**
   * Fold one persisted or live Session log through its last event.
   * @param {string} id - Session id.
   * @param {object} sessionQuery - the corpus service.
   * @returns {Promise<{ seq: number, totals: object, model: string | null, inherited: number } | null>} the fold, or null.
   */
  async function foldSession(id, sessionQuery) {
    let snapshot
    try {
      snapshot = await sessionQuery.readSession(id)
    } catch (error) {
      log(`[dsh-model-usage] cost: cannot read session ${id}`, error)
      return null
    }
    // A forked Session carries a copied prefix of its parent's log; those calls
    // were already paid for by the parent, so only own events are priced here.
    const inherited = typeof snapshot?.inheritedEventCount === 'number' ? snapshot.inheritedEventCount : 0
    const all = Array.isArray(snapshot?.events) ? snapshot.events : []
    const events = all
      .filter(event => typeof event?.seq !== 'number' || event.seq >= inherited)
    let seq = -1
    let model = null
    let provider = null
    for (const event of all) {
      if (typeof event?.seq === 'number' && event.seq > seq) seq = event.seq
      if (event?.type === 'request/context') {
        if (typeof event.data?.provider === 'string' && event.data.provider !== '') provider = event.data.provider
        if (typeof event.data?.model === 'string' && event.data.model !== '') model = event.data.model
      }
      if (event?.type === 'assistant/message') {
        const source = event.data?.message?.source
        if (typeof source?.provider === 'string' && source.provider !== '') provider = source.provider
        if (typeof source?.model === 'string' && source.model !== '') model = source.model
      }
    }
    return { seq, totals: foldEvents(events), model, provider, inherited }
  }

  /**
   * Rebuild the corpus index when it went stale.
   * @returns {Promise<Array<{ header: { id?: string, parentSession?: string } }>>} the Session records.
   */
  async function refreshListing() {
    if (listing !== null && Date.now() - listingAt < LISTING_TTL_MS) return listing
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined) return listing ?? []
    try {
      const records = await sessionQuery.listSessions()
      listing = Array.isArray(records) ? records : []
      listingAt = Date.now()
      parents.clear()
      for (const record of listing) {
        const id = record?.header?.id
        if (typeof id !== 'string') continue
        const parent = record?.header?.parentSession
        parents.set(id, typeof parent === 'string' ? parent : null)
      }
    } catch (error) {
      log('[dsh-model-usage] cost: cannot list sessions', error)
      listing = listing ?? []
    }
    return listing
  }

  /**
   * Read every Session the fold has not covered yet, one at a time so a large
   * corpus cannot starve the request loop, and record coverage either way.
   * @returns {Promise<void>} settles when this fill finished.
   */
  function fill() {
    if (filling !== null) return filling
    filling = (async () => {
      const sessionQuery = service('sessionQuery')
      if (sessionQuery === undefined) return
      coverage = { ...coverage, scanning: true }
      const records = await refreshListing()
      let skipped = 0
      for (const record of records) {
        const id = record?.header?.id
        if (typeof id !== 'string') continue
        const known = folds.get(id)
        if (known !== undefined && !stale.has(id)) continue
        const folded = await foldSession(id, sessionQuery)
        if (folded === null) {
          skipped += 1
          continue
        }
        folds.set(id, folded)
        stale.delete(id)
      }
      coverage = { sessions: folds.size, skipped, scannedAt: Date.now(), scanning: false }
    })().catch((error) => {
      coverage = { ...coverage, scanning: false }
      log('[dsh-model-usage] cost: corpus scan failed', error)
    }).finally(() => { filling = null })
    return filling
  }

  /**
   * The fold for one Session, refreshing it when the live log moved past the
   * seq it covers (a missed event, or a Session opened after the last scan).
   * @param {string} id - Session id.
   * @returns {Promise<{ seq: number, totals: object, model: string | null, inherited: number } | null>} that Session's fold.
   */
  async function sessionTotals(id) {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined) return null
    const sessions = service('sessions')
    const live = sessions?.get?.(id)
    const entry = folds.get(id)
    // `Session.seq` is the next seq (the log length), so a fold that reached the
    // last committed event satisfies `live.seq === entry.seq + 1`.
    const covered = entry !== undefined && !stale.has(id)
      && (live === undefined || live.seq === entry.seq + 1)
    if (covered) return entry
    const folded = await foldSession(id, sessionQuery)
    if (folded === null) return entry ?? null
    folds.set(id, folded)
    stale.delete(id)
    return folded
  }

  /**
   * Every Session derived from one Session, breadth first.
   * @param {string} rootId - the owning Session id.
   * @returns {string[]} descendant ids, capped at {@link MAX_DESCENDANTS}.
   */
  function descendantsOf(rootId) {
    const children = new Map()
    for (const [id, parent] of parents) {
      if (parent === null) continue
      const bucket = children.get(parent) ?? []
      bucket.push(id)
      children.set(parent, bucket)
    }
    const found = []
    const queue = [rootId]
    while (queue.length > 0 && found.length < MAX_DESCENDANTS) {
      const current = queue.shift()
      for (const child of children.get(current) ?? []) {
        found.push(child)
        queue.push(child)
        if (found.length >= MAX_DESCENDANTS) break
      }
    }
    return found
  }

  /**
   * Sum one model across the corpus, split by provider route.
   *
   * The price row still decides which ids count as the same model
   * (`deepseek-v4.1-flash`, `deepseek-flash`, …), but money stays per provider:
   * the same model on two routes is two different bills, and pooling them hides
   * which route a figure came from. The active route is the main number; every
   * other route is summed separately as the peer figure.
   * @param {string} modelId - model id as the route names it.
   * @param {string | null} activeProvider - route owning the current Session.
   * @returns {{ provider: string | null, totals: object, sessions: number, routes: object[], peer: object, peerSessions: number, ids: string[], complete: boolean }} the aggregate.
   */
  function modelTotals(modelId, activeProvider) {
    const row = priceRowOf(modelId)
    const family = id => {
      const own = priceRowOf(id)
      return row === null ? id === modelId : own === row
    }
    /** @type {Map<string, { totals: object, sessions: number }>} */
    const routes = new Map()
    const ids = new Set()
    for (const entry of folds.values()) {
      for (const [provider, route] of Object.entries(entry.totals.providers ?? {})) {
        let hit = false
        const bucket = routes.get(provider) ?? { totals: emptyTotals(), sessions: 0 }
        for (const [id, values] of Object.entries(route.models ?? {})) {
          if (!family(id)) continue
          ids.add(id)
          hit = true
          combineTotals(bucket.totals, values)
        }
        if (!hit) continue
        bucket.sessions += 1
        routes.set(provider, bucket)
      }
    }
    const rank = [...routes.entries()].sort((left, right) => right[1].totals.cny - left[1].totals.cny)
    const provider = activeProvider !== null && routes.has(activeProvider)
      ? activeProvider
      : (rank[0]?.[0] ?? activeProvider)
    const primary = routes.get(provider) ?? { totals: emptyTotals(), sessions: 0 }
    const peer = emptyTotals()
    let peerSessions = 0
    for (const [name, route] of routes) {
      if (name === provider) continue
      combineTotals(peer, route.totals)
      peerSessions += route.sessions
    }
    const covered = coverage.scannedAt !== null && coverage.scanning === false
    return {
      provider: provider ?? null,
      totals: primary.totals,
      sessions: primary.sessions,
      routes: rank.map(([name, route]) => ({ provider: name, totals: route.totals, sessions: route.sessions })),
      peer,
      peerSessions,
      ids: [...ids].sort(),
      complete: covered,
    }
  }

  /**
   * Advance one Session's fold with a live event.
   *
   * The seq continuity check is the whole safety story: a fold that covers the
   * event before this one can take it; anything else marks the Session stale so
   * the next read refolds from the log instead of double counting.
   * @param {object} session - the emitting Session.
   * @param {object} event - the committed event.
   * @returns {void}
   */
  function noteEvent(session, event) {
    const id = session?.id
    if (typeof id !== 'string' || typeof event?.seq !== 'number') return
    let entry = folds.get(id)
    if (entry === undefined && event.seq === 0) {
      entry = { seq: -1, totals: emptyTotals(), model: null, provider: null, inherited: 0 }
      folds.set(id, entry)
    }
    if (entry === undefined) return
    if (entry.seq + 1 !== event.seq) {
      stale.add(id)
      return
    }
    if (event.type === 'request/context') {
      if (typeof event.data?.provider === 'string' && event.data.provider !== '') entry.provider = event.data.provider
      if (typeof event.data?.model === 'string' && event.data.model !== '') entry.model = event.data.model
    }
    if (event.type === 'assistant/message') {
      const source = event.data?.message?.source
      if (typeof source?.provider === 'string' && source.provider !== '') entry.provider = source.provider
      if (typeof source?.model === 'string' && source.model !== '') entry.model = source.model
    }
    // A call that settled without a visible message (retry, failure, cancel)
    // still burned tokens, and it reports them on its own attempt record.
    const usage = usageOfEvent(event)
    if (usage !== null) {
      accumulate(entry.totals, { provider: entry.provider, model: entry.model, usage, time: event.time })
    }
    entry.seq = event.seq
  }

  /**
   * Cost block for one snapshot request.
   * @param {{ sessionId?: string, model?: string, provider?: string }} request - the Session to price, the model to total, and the route it runs on.
   * @returns {Promise<object>} the Client-facing cost block.
   */
  async function read({ sessionId, model, provider }) {
    if (service('sessionQuery') === undefined) {
      return { available: false, reason: 'session-service-missing' }
    }
    await refreshListing()
    void fill()
    const session = typeof sessionId === 'string' && sessionId !== ''
      ? await sessionCost(sessionId)
      : null
    const modelId = typeof model === 'string' && model !== '' ? model : null
    const activeProvider = typeof provider === 'string' && provider !== ''
      ? provider
      : (session?.provider ?? null)
    const aggregate = modelId === null ? null : modelTotals(modelId, activeProvider)
    return {
      available: true,
      currency: PRICING.currency,
      price: { version: PRICING.version, source: PRICING.source },
      calendar: { known: isCalendarKnown(Date.now()), years: Object.keys(HOLIDAYS) },
      session,
      model: aggregate === null ? null : projectModelCost(modelId, aggregate, await modelLabel(activeProvider, modelId)),
      corpus: { ...coverage },
    }
  }

  /**
   * The wire shape of one model's cost: the active route's figure, every route
   * it ran on, and the peer figure for the same model elsewhere.
   * @param {string} modelId - model id as the route names it.
   * @param {object} aggregate - result of {@link modelTotals}.
   * @param {string} name - display name from the model catalog.
   * @returns {object} the Client-facing model cost block.
   */
  function projectModelCost(modelId, aggregate, name) {
    const main = projectTotals(aggregate.totals)
    const peer = projectTotals(aggregate.peer)
    return {
      id: modelId,
      name,
      provider: aggregate.provider,
      row: priceRowOf(modelId),
      priced: priceRowOf(modelId) !== null,
      ids: aggregate.ids,
      sessions: aggregate.sessions,
      scanning: !aggregate.complete || coverage.scanning,
      cny: main.cny,
      calls: main.calls,
      tokens: main.tokens,
      peak: main.peak,
      idle: main.idle,
      routes: aggregate.routes.map(route => ({
        provider: route.provider,
        cny: projectTotals(route.totals).cny,
        calls: route.totals.calls,
        sessions: route.sessions,
      })),
      peer: aggregate.peerSessions === 0
        ? null
        : { cny: peer.cny, calls: peer.calls, sessions: aggregate.peerSessions },
    }
  }

  /**
   * One Session's own cost plus everything derived from it.
   * @param {string} sessionId - Session id.
   * @returns {Promise<object>} cost block for that Session.
   */
  async function sessionCost(sessionId) {
    const own = await sessionTotals(sessionId)
    if (own === null) return null
    const totals = emptyTotals()
    combineTotals(totals, own.totals)
    const children = descendantsOf(sessionId)
    let foldedChildren = 0
    for (const child of children) {
      const childFold = await sessionTotals(child)
      if (childFold === null) continue
      combineTotals(totals, childFold.totals)
      foldedChildren += 1
    }
    const projection = projectTotals(totals)
    return {
      id: sessionId,
      provider: own.provider ?? null,
      descendants: foldedChildren,
      descendantsTotal: children.length,
      // Calls inherited from the parent of a seeded/forked Session were already
      // paid by that parent; they are excluded here, and the surface says so.
      inherited: own.inherited,
      ...projection,
    }
  }

  return { noteEvent, read }
}

/**
 * Activate the Host half: two routes, one event listener.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ meters?: unknown, refreshSeconds?: number, timeoutMs?: number }} [rawConfig] - validated config.
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  const meters = normalizeMeters(Array.isArray(rawConfig.meters) && rawConfig.meters.length > 0 ? rawConfig.meters : DEFAULT_METERS)
  if (meters.length === 0) return

  const refreshSeconds = Math.max(MIN_REFRESH_SECONDS, Number.isFinite(rawConfig.refreshSeconds) ? rawConfig.refreshSeconds : DEFAULT_REFRESH_SECONDS)
  const timeoutMs = Math.max(1000, Number.isFinite(rawConfig.timeoutMs) ? rawConfig.timeoutMs : DEFAULT_TIMEOUT_MS)
  const log = (message, error) => {
    try {
      // eslint-disable-next-line no-console
      console.warn(message, error instanceof Error ? error.message : '')
    } catch { /* diagnostics must never break the plugin */ }
  }

  const hub = createHub({ meters, credentials: ctx.credentials, refreshMs: refreshSeconds * 1000, timeoutMs, log })
  const updater = createUpdater({
    rootDir: ROOT_DIR,
    version: PLUGIN_VERSION,
    repo: typeof rawConfig.repo === 'string' && rawConfig.repo.trim() !== '' ? rawConfig.repo.trim() : DEFAULT_REPO,
    intervalMs: Math.max(1, Number.isFinite(rawConfig.checkIntervalHours) ? rawConfig.checkIntervalHours : DEFAULT_CHECK_HOURS) * 3_600_000,
    stateFile: join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'model-usage', 'update-check.json'),
    log,
  })
  const service = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const ledger = createCostLedger({ service, log })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SNAPSHOT_PATH,
    handler: async (req, res) => {
      if (!isLoopback(req)) {
        sendJson(res, 403, { ok: false, code: 'loopback-only', message: '只接受本机请求' })
        return
      }
      if ((req.method ?? 'GET') !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '只支持 GET' })
        return
      }
      try {
        const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        const provider = query.get('provider') ?? undefined
        const meter = meterForProvider(meters, provider)
        if (meter === undefined) {
          // No subscription backs this route: the Client hides its pill.
          sendJson(res, 200, { ok: true, now: Date.now(), active: null })
          return
        }
        const entry = await hub.read(meter, { force: query.get('force') === '1' })
        // Interval-guarded: the first poll of a stale window starts one check
        // in the background, every later poll returns before the network.
        void updater.check(false)
        // Cost is local arithmetic over the Session log; a missing service
        // degrades to `available: false` rather than failing the snapshot.
        const cost = await ledger.read({
          sessionId: query.get('session') ?? undefined,
          model: query.get('model') ?? undefined,
          provider,
        })
        sendJson(res, 200, {
          ok: true,
          now: Date.now(),
          active: { id: meter.id, label: meter.label, providers: meter.providers },
          usage: entry.usage,
          fetchedAt: entry.fetchedAt,
          error: entry.error,
          update: updater.status(),
          cost,
        })
      } catch (error) {
        log('[dsh-model-usage] snapshot failed', error)
        sendJson(res, 500, { ok: false, code: 'internal', message: '用量快照生成失败' })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: UPDATE_PATH,
    handler: async (req, res) => {
      if (!isLoopback(req)) {
        sendJson(res, 403, { ok: false, code: 'loopback-only', message: '只接受本机请求' })
        return
      }
      const method = req.method ?? 'GET'
      if (method !== 'GET' && method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '只支持 GET / POST' })
        return
      }
      try {
        if (method === 'POST') {
          const result = await updater.applyUpdate()
          await updater.check(true)
          sendJson(res, 200, { ok: true, ...result, status: updater.status() })
          return
        }
        const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
        sendJson(res, 200, { ok: true, status: await updater.check(query.get('force') === '1') })
      } catch (error) {
        const failure = error instanceof UsageFailure ? error.toJSON() : { code: 'internal', message: '更新失败' }
        log('[dsh-model-usage] update failed', error)
        sendJson(res, 200, { ok: false, error: failure, status: updater.status() })
      }
    },
  }))

  // A finished turn almost always moved the counter; refresh lazily on the next
  // poll instead of pushing a request for every step.
  ctx.on('session/event', (session, event) => {
    // Cost folds every event: the seq continuity check needs the whole stream,
    // and only `assistant/message` actually contributes tokens.
    ledger.noteEvent(session, event)
    if (event?.type !== 'assistant/message') return
    hub.markDirty(event.data?.message?.source?.provider)
  })
}
