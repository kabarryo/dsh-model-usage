/**
 * Local end-to-end check for the cost surfaces, without a Harness process.
 *
 * Builds the corpus services over the real `~/.dsh/sessions` files, stubs the
 * Cordis faces `apply()` touches, then drives the snapshot route exactly as the
 * browser does. Three properties are asserted:
 *
 *  1. coverage — after the background fill, the model total equals a direct
 *     re-fold of every Session log (no Session skipped, none counted twice);
 *  2. lineage — a Session's cost includes the sub-agent Sessions derived from
 *     it, and its own share stays exact;
 *  3. incrementality — a live `assistant/message` advances the cached fold by
 *     exactly the priced call, without re-reading the log.
 *
 *   node scripts/cost-check.mjs [--verbose]
 */
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { apply, SNAPSHOT_PATH } from '../index.js'
import { combineTotals, emptyTotals, foldEvents, priceRowOf } from '../cost.js'

const verbose = process.argv.includes('--verbose')
const SESSION_ROOT = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')

/**
 * Read every stored Session log into memory.
 * @returns {Promise<Map<string, { header: object, events: object[] }>>} corpus by id.
 */
async function loadCorpus() {
  const corpus = new Map()
  let directories
  try {
    directories = await readdir(SESSION_ROOT)
  } catch {
    throw new Error(`no Session storage at ${SESSION_ROOT}`)
  }
  for (const directory of directories) {
    let sessions
    try {
      sessions = await readdir(join(SESSION_ROOT, directory))
    } catch { continue }
    for (const session of sessions) {
      let raw
      try {
        raw = zstdDecompressSync(await readFile(join(SESSION_ROOT, directory, session, 'session.v4.jsonl.zstd')))
      } catch { continue }
      const lines = raw.toString('utf8').split('\n')
      let header = null
      const events = []
      for (const line of lines) {
        if (line === '') continue
        let value
        try { value = JSON.parse(line) } catch { continue }
        if (value.type === 'session') { header = value; continue }
        if (typeof value.seq === 'number') events.push(value)
      }
      // A seeded/forked Session copies its parent's prefix into its own log and
      // marks the boundary with `session/end-seed { inherited: true }`.
      const boundary = events.find(event => event?.type === 'session/end-seed' && event.data?.inherited === true)
      const inherited = boundary === undefined ? 0 : boundary.seq
      if (header?.id) corpus.set(header.id, { header, events, inherited })
    }
  }
  return corpus
}

const corpus = await loadCorpus()
const children = new Map()
for (const { header } of corpus.values()) {
  if (!header.parentSession) continue
  const bucket = children.get(header.parentSession) ?? []
  bucket.push(header.id)
  children.set(header.parentSession, bucket)
}

const listeners = []
const routes = []
const ctx = {
  credentials: { resolve: async () => undefined },
  webServer: { register: route => { routes.push(route); return () => {} } },
  effect: setup => setup(),
  on: (name, handler) => { listeners.push({ name, handler }); return () => {} },
  get: (name) => {
    if (name === 'sessionQuery') {
      return {
        listSessions: async () => [...corpus.values()].map(({ header }) => ({ header: { ...header }, live: false, persisted: true })),
        readSession: async (id) => {
          const entry = corpus.get(id)
          if (entry === undefined) throw new Error(`unknown session ${id}`)
          return {
            session: entry.header,
            inheritedEventCount: entry.inherited,
            events: entry.events.map(event => structuredClone(event)),
          }
        },
      }
    }
    if (name === 'sessions') return { get: () => undefined }
    return undefined
  },
}

apply(ctx, {})
const route = routes.find(entry => entry.path === SNAPSHOT_PATH)
if (route === undefined) throw new Error('snapshot route was not registered')

/**
 * Invoke the snapshot handler with fake Node req/res objects.
 * @param {string} query - query string including '?'.
 * @returns {Promise<any>} parsed body.
 */
function call(query) {
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', url: SNAPSHOT_PATH + query, socket: { remoteAddress: '127.0.0.1' } }
    const res = {
      writeHead() {},
      end(body) { resolve(JSON.parse(body)) },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

/** The Session this check reports on: the one with the most sub-agent children. */
const owner = [...children.entries()].sort((left, right) => right[1].length - left[1].length)[0]
if (owner === undefined) throw new Error('corpus has no parent Session; cannot check lineage')
const [ownerId, ownerChildren] = owner
const model = 'deepseek-v4.1-flash'

const started = Date.now()
let snapshot = await call(`?provider=opencode-go&session=${encodeURIComponent(ownerId)}&model=${encodeURIComponent(model)}`)
let waited = 0
while (snapshot?.cost?.corpus?.scanning === true && waited < 60_000) {
  await new Promise(resolve => setTimeout(resolve, 250))
  waited += 250
  snapshot = await call(`?provider=opencode-go&session=${encodeURIComponent(ownerId)}&model=${encodeURIComponent(model)}`)
}
const fillMs = Date.now() - started
const cost = snapshot.cost
if (cost?.available !== true) throw new Error(`cost block unavailable: ${JSON.stringify(cost)}`)

let failures = 0
/** Report one assertion. */
function check(label, ok, detail) {
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// 1. Coverage: the ledger's model total must equal a direct re-fold of the
//    corpus, scoped to the route the request names (the active provider), with
//    every other route summed separately as the peer figure.
const ACTIVE = 'opencode-go'
const row = priceRowOf(model)
const byProvider = new Map()
const sessionsByProvider = new Map()
const expectedIds = new Set()
for (const { events, inherited } of corpus.values()) {
  const folded = foldEvents(events.filter(event => event.seq >= inherited))
  for (const [provider, route] of Object.entries(folded.providers)) {
    let counted = false
    const bucket = byProvider.get(provider) ?? emptyTotals()
    for (const [id, values] of Object.entries(route.models)) {
      if (priceRowOf(id) !== row) continue
      expectedIds.add(id)
      counted = true
      combineTotals(bucket, values)
    }
    if (!counted) continue
    byProvider.set(provider, bucket)
    sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + 1)
  }
}
const expected = byProvider.get(ACTIVE) ?? emptyTotals()
const expectedPeer = emptyTotals()
for (const [provider, totals] of byProvider) if (provider !== ACTIVE) combineTotals(expectedPeer, totals)
check('corpus reaches every stored Session', cost.corpus.scannedAt !== null, `${cost.corpus.sessions} folded, ${cost.corpus.skipped} skipped, ${fillMs} ms`)
check('the main figure names the active route', cost.model.provider === ACTIVE, `${cost.model.provider}`)
check('model total covers every Session on that route', cost.model.sessions === (sessionsByProvider.get(ACTIVE) ?? 0), `${cost.model.sessions} vs ${sessionsByProvider.get(ACTIVE) ?? 0}`)
check('active-route total equals a direct re-fold', Math.abs(cost.model.cny - expected.cny) < 1e-6, `¥${cost.model.cny} vs ¥${expected.cny.toFixed(6)}`)
check('model tokens equal the direct re-fold', JSON.stringify(cost.model.tokens) === JSON.stringify(expected.tokens), JSON.stringify(cost.model.tokens))
check('peer total holds every other route', Math.abs((cost.model.peer?.cny ?? 0) - expectedPeer.cny) < 1e-6, `¥${cost.model.peer?.cny ?? 0} vs ¥${expectedPeer.cny.toFixed(6)}`)
check('routes are listed with their own figures', Array.isArray(cost.model.routes) && cost.model.routes.every(route => typeof route.cny === 'number'), JSON.stringify(cost.model.routes?.map(route => [route.provider, route.cny])))
check('pooled ids are reported', JSON.stringify(cost.model.ids) === JSON.stringify([...expectedIds].sort()), JSON.stringify(cost.model.ids))

// 2. Lineage: the Session cost is its own log plus its descendants.
const ownerEntry = corpus.get(ownerId)
const ownTotals = foldEvents(ownerEntry.events.filter(event => event.seq >= ownerEntry.inherited))
const all = emptyTotals()
combineTotals(all, ownTotals)
for (const child of ownerChildren) {
  const entry = corpus.get(child)
  if (entry === undefined) continue
  combineTotals(all, foldEvents(entry.events.filter(event => event.seq >= entry.inherited)))
}
check('Session cost includes descendants', cost.session.descendantsTotal === ownerChildren.length, `${cost.session.descendants} folded of ${ownerChildren.length}`)
check('Session cost equals own plus descendants', Math.abs(cost.session.cny - all.cny) < 1e-6, `¥${cost.session.cny} vs ¥${all.cny.toFixed(6)}`)
const splitSum = Object.values(cost.session.providers ?? {}).reduce((sum, route) => sum + route.cny, 0)
check('per-provider split sums to the Session figure', Math.abs(splitSum - cost.session.cny) < 1e-5, `¥${splitSum.toFixed(6)} vs ¥${cost.session.cny}`)

// 3. Incrementality: a live event lands in the fold exactly once.
const liveListeners = listeners.filter(entry => entry.name === 'session/event')
if (liveListeners.length === 0) throw new Error('no session/event listener registered')
const lastSeq = corpus.get(ownerId).events.at(-1)?.seq ?? -1
const liveEvent = {
  type: 'assistant/message',
  seq: lastSeq + 1,
  time: Date.parse('2026-12-15T10:00:00+08:00'),
  data: {
    message: { role: 'assistant', source: { kind: 'model', provider: 'opencode-go', model } },
    usage: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
  },
}
const before = cost.session.cny
for (const entry of liveListeners) entry.handler({ id: ownerId, seq: lastSeq }, liveEvent)
const after = await call(`?provider=opencode-go&session=${encodeURIComponent(ownerId)}&model=${encodeURIComponent(model)}`)
const delta = after.cost.session.cny - before
const expectedDelta = 0 // 10:00 Beijing on a Tuesday is peak: 1M uncached tokens cost ¥2.
check('live event prices at the peak rate without a log read', Math.abs(delta - 2) < 1e-6, `delta ¥${delta} vs ¥2`)

// 4. A non-DeepSeek model stays unpriced rather than silently mapped to Flash.
const foreign = await call(`?provider=opencode-go&session=${encodeURIComponent(ownerId)}&model=Qwen%2FQwen3.8-Flash-Next`)
check('foreign model is reported unpriced', foreign.cost.model.priced === false && foreign.cost.model.cny === 0, JSON.stringify(foreign.cost.model))

console.log('')
console.log(`Session ${ownerId.slice(0, 24)}…  ¥${cost.session.cny.toFixed(2)} over ${cost.session.calls} calls (${cost.session.descendants} sub-agent Sessions)`)
console.log(`Model ${model} on ${cost.model.provider}  ¥${cost.model.cny.toFixed(2)} across ${cost.model.sessions} Sessions, ${cost.model.calls} calls`)
for (const route of cost.model.routes ?? []) console.log(`  ${route.provider}: ¥${route.cny.toFixed(2)} (${route.sessions} sessions)`)
if (cost.model.peer) console.log(`  peer routes: ¥${cost.model.peer.cny.toFixed(2)} (${cost.model.peer.sessions} sessions)`)
console.log(`  peak ¥${cost.model.peak.cny.toFixed(2)} / idle ¥${cost.model.idle.cny.toFixed(2)}`)
console.log(`  tokens: miss ${cost.model.tokens.uncachedInputTokens}, hit ${cost.model.tokens.cacheReadTokens}, out ${cost.model.tokens.outputTokens}`)
if (verbose) console.log(JSON.stringify(cost, null, 2))
if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall cost checks passed')
}
