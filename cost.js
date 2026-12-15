/**
 * Official DeepSeek price list, the peak/idle calendar, and per-call costing.
 *
 * Pure and dependency-free: the Host half, the Client-facing projection and the
 * unit tests all read the same numbers and the same schedule, so a price or
 * calendar edit happens in exactly one place.
 *
 * The reference price list is the one the API docs publish, in CNY per million
 * tokens, with an idle half-price window:
 *
 *   https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * Peak is Beijing time, Monday to Friday, 09:00–12:00 and 14:00–18:00, minus
 * China's statutory holidays; every other instant is idle. The holiday ranges
 * below are copied from the State Council notices and cover the years the
 * Session corpus can contain. A weekend that a notice turns into a work day
 * stays idle: the price list defines peak as "Monday to Friday", and says the
 * remaining time "including weekends" is idle, so the literal reading wins.
 *
 * @module dsh-model-usage/cost
 */

/** Official price list this plugin prices with. */
export const PRICING = {
  /** The model revision the published table belongs to (`V4.1-Flash-1214`). */
  version: '2026-12',
  source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
  currency: 'CNY',
  unit: 'CNY per 1M tokens',
  /**
   * One row per official model. `cacheHit` / `cacheMiss` / `output` are
   * `[idle, peak]` CNY-per-million rates.
   */
  models: {
    flash: {
      id: 'deepseek-flash',
      label: 'DeepSeek V4.1 Flash',
      cacheHit: [0.02, 0.04],
      cacheMiss: [1, 2],
      output: [4, 8],
    },
    pro: {
      id: 'deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      cacheHit: [0.15, 0.3],
      cacheMiss: [4.5, 9],
      output: [13.5, 27],
    },
  },
}

/** Peak windows as `[startMinute, endMinute)` of the Beijing wall clock. */
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]

/**
 * China's statutory holidays, inclusive date ranges, from the State Council
 * notices. Only the dates themselves matter here, not the make-up work days.
 */
export const HOLIDAYS = {
  2025: [
    ['2025-01-01', '2025-01-01'],
    ['2025-01-28', '2025-02-04'],
    ['2025-04-04', '2025-04-06'],
    ['2025-05-01', '2025-05-05'],
    ['2025-05-31', '2025-06-02'],
    ['2025-10-01', '2025-10-08'],
  ],
  2026: [
    ['2026-01-01', '2026-01-03'],
    ['2026-02-15', '2026-02-23'],
    ['2026-04-04', '2026-04-06'],
    ['2026-05-01', '2026-05-05'],
    ['2026-06-19', '2026-06-21'],
    ['2026-09-25', '2026-09-27'],
    ['2026-10-01', '2026-10-07'],
  ],
  2027: [
    ['2027-01-01', '2027-01-03'],
    ['2027-02-05', '2027-02-13'],
    ['2027-04-03', '2027-04-05'],
    ['2027-05-01', '2027-05-05'],
    ['2027-06-09', '2027-06-09'],
    ['2027-09-15', '2027-09-15'],
    ['2027-10-01', '2027-10-07'],
  ],
}

/** Where each calendar came from, so the panel's footnote can be honest. */
export const HOLIDAY_SOURCES = [
  { year: 2025, notice: '国办发明电〔2024〕7号', published: '2024-11-12' },
  { year: 2026, notice: '国办发明电〔2025〕7号', published: '2025-11-04' },
  { year: 2027, notice: '国办发明电〔2026〕10号', published: '2026-11-05' },
]

/** Set of every holiday date, built once from the ranges above. */
const HOLIDAY_DAYS = (() => {
  const days = new Set()
  for (const ranges of Object.values(HOLIDAYS)) {
    for (const [from, to] of ranges) {
      for (const day of expandRange(from, to)) days.add(day)
    }
  }
  return days
})()

/** Year strings whose holidays are known, for the "calendar coverage" note. */
const HOLIDAY_YEARS = new Set(Object.keys(HOLIDAYS))

/**
 * Inclusive day-by-day expansion of one `YYYY-MM-DD` range, in UTC steps so the
 * expansion never depends on the host time zone.
 * @param {string} from - first day.
 * @param {string} to - last day.
 * @returns {string[]} every day in the range.
 */
function expandRange(from, to) {
  const days = []
  let cursor = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(cursor) || !Number.isFinite(end)) return days
  while (cursor <= end) {
    days.push(new Date(cursor).toISOString().slice(0, 10))
    cursor += 86_400_000
  }
  return days
}

/** Beijing wall clock, one formatter reused for the whole process. */
const BEIJING = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
})

/** Per-day cache: pricing only needs the day's classification, not its parts. */
const DAY_CLASS = new Map()

/**
 * Classify one instant in Beijing time.
 * @param {number} epochMs - instant, epoch milliseconds.
 * @returns {{ dateKey: string, minutes: number, weekend: boolean }} wall-clock facts.
 */
export function beijingClock(epochMs) {
  const parts = {}
  for (const part of BEIJING.formatToParts(new Date(epochMs))) parts[part.type] = part.value
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekend: parts.weekday === 'Sat' || parts.weekday === 'Sun',
  }
}

/**
 * Day classification, memoized: `{ weekend, holiday, known }`.
 * @param {string} dateKey - `YYYY-MM-DD` in Beijing time.
 * @param {boolean} weekend - whether that day is a Saturday or Sunday.
 * @returns {{ weekend: boolean, holiday: boolean, known: boolean }} class.
 */
function dayClass(dateKey, weekend) {
  const cached = DAY_CLASS.get(dateKey)
  if (cached !== undefined) return cached
  const value = {
    weekend,
    holiday: HOLIDAY_DAYS.has(dateKey),
    known: HOLIDAY_YEARS.has(dateKey.slice(0, 4)),
  }
  DAY_CLASS.set(dateKey, value)
  return value
}

/**
 * Whether one instant falls in a billed peak window.
 * @param {number} epochMs - instant of the model call.
 * @returns {boolean} true for peak, false for idle.
 */
export function isPeak(epochMs) {
  if (!Number.isFinite(epochMs)) return false
  const clock = beijingClock(epochMs)
  const day = dayClass(clock.dateKey, clock.weekend)
  if (day.weekend || day.holiday) return false
  return PEAK_WINDOWS.some(([start, end]) => clock.minutes >= start && clock.minutes < end)
}

/**
 * Whether the holiday calendar covers an instant's year. Years outside the
 * table are priced by the weekday rule alone, which is why the surface says so.
 * @param {number} epochMs - instant.
 * @returns {boolean} true when the year is in the calendar.
 */
export function isCalendarKnown(epochMs) {
  if (!Number.isFinite(epochMs)) return false
  return HOLIDAY_YEARS.has(beijingClock(epochMs).dateKey.slice(0, 4))
}

/**
 * Map one route's model id onto an official price row.
 *
 * Routes rename the same model (`deepseek-v4.1-flash`, `deepseek-flash`,
 * `deepseek-ai/DeepSeek-V4-Flash-0731`, …), so identity is decided by name, not
 * by equality. A model that is not a DeepSeek model has no official price and
 * is reported as unpriced rather than silently mapped onto Flash.
 * @param {unknown} modelId - model id as the Session log recorded it.
 * @returns {'flash' | 'pro' | null} price row key, or null when unpriced.
 */
export function priceRowOf(modelId) {
  if (typeof modelId !== 'string') return null
  const name = modelId.toLowerCase()
  if (!name.includes('deepseek')) return null
  if (name.includes('pro')) return 'pro'
  return 'flash'
}

/**
 * Cost of one reported call, in CNY.
 *
 * DeepSeek bills cached prompt tokens at the hit rate, uncached prompt tokens
 * at the miss rate, and output at the output rate; it charges nothing extra for
 * writing the cache, so `cacheWriteTokens` contributes nothing even when a
 * route reports it (the crashes of the OpenAI-style wire report it as zero).
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} usage - reported tokens.
 * @param {'flash' | 'pro'} rowKey - official price row.
 * @param {boolean} peak - whether the call fell in a peak window.
 * @returns {number} CNY for this call.
 */
export function costOfUsage(usage, rowKey, peak) {
  const row = PRICING.models[rowKey]
  if (row === undefined) return 0
  const index = peak ? 1 : 0
  const count = value => (Number.isFinite(value) && value > 0 ? value : 0)
  const miss = count(usage?.inputTokens)
  const hit = count(usage?.cacheReadTokens)
  const out = count(usage?.outputTokens)
  return (miss * row.cacheMiss[index] + hit * row.cacheHit[index] + out * row.output[index]) / 1_000_000
}

/**
 * A zeroed cost window: money, call count, the peak/idle split, token buckets.
 * Models and routes reuse this shape, so every level of the tree sums the same
 * way without a second implementation.
 * @returns {object} zeroed window.
 */
function emptyWindow() {
  return {
    cny: 0,
    calls: 0,
    peak: { cny: 0, calls: 0 },
    idle: { cny: 0, calls: 0 },
    tokens: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  }
}

/**
 * An empty accumulator. Every surface sums these, never raw events.
 * @returns {object} zeroed totals.
 */
export function emptyTotals() {
  return {
    ...emptyWindow(),
    /** Per model id, every route pooled. */
    models: {},
    /** Per provider route: the same window plus its own per-model rows. */
    providers: {},
    /** Model id → call count for models no official row prices. */
    unpriced: {},
  }
}

/**
 * Add one priced call into a window, in place.
 * @param {object} target - window accumulator.
 * @param {{ uncachedInputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number }} tokens - token buckets.
 * @param {number} cny - this call's cost.
 * @param {boolean} peak - whether the call fell in a peak window.
 * @returns {void}
 */
function addCall(target, tokens, cny, peak) {
  target.cny += cny
  target.calls += 1
  for (const key of Object.keys(target.tokens)) target.tokens[key] += tokens[key]
  const window = peak ? target.peak : target.idle
  window.cny += cny
  window.calls += 1
}

/**
 * Fold one model call into a totals record, in place.
 * @param {object} totals - accumulator.
 * @param {{ provider?: unknown, model?: unknown, usage?: object, time?: number }} call - one billed call.
 * @returns {object} the same accumulator.
 */
export function accumulate(totals, call) {
  const usage = call?.usage
  if (usage === null || typeof usage !== 'object') return totals
  const model = typeof call.model === 'string' && call.model !== '' ? call.model : 'unknown'
  const provider = typeof call.provider === 'string' && call.provider !== '' ? call.provider : 'unknown'
  const rowKey = priceRowOf(model)
  const peek = value => (Number.isFinite(value) && value > 0 ? value : 0)
  const tokens = {
    uncachedInputTokens: peek(usage.inputTokens),
    cacheReadTokens: peek(usage.cacheReadTokens),
    cacheWriteTokens: peek(usage.cacheWriteTokens),
    outputTokens: peek(usage.outputTokens),
  }
  const peak = isPeak(call.time)
  const cny = rowKey === null ? 0 : costOfUsage(usage, rowKey, peak)
  addCall(totals, tokens, cny, peak)
  addCall(totals.models[model] ?? (totals.models[model] = emptyWindow()), tokens, cny, peak)
  const route = totals.providers[provider]
    ?? (totals.providers[provider] = { ...emptyWindow(), models: {} })
  addCall(route, tokens, cny, peak)
  addCall(route.models[model] ?? (route.models[model] = emptyWindow()), tokens, cny, peak)
  if (rowKey === null) totals.unpriced[model] = (totals.unpriced[model] ?? 0) + 1
  return totals
}

/**
 * Add one cost window into another, in place.
 * @param {object} target - window that receives the values.
 * @param {object} source - window to add.
 * @returns {void}
 */
function mergeWindow(target, source) {
  target.cny += source.cny ?? 0
  target.calls += source.calls ?? 0
  target.peak.cny += source.peak?.cny ?? 0
  target.peak.calls += source.peak?.calls ?? 0
  target.idle.cny += source.idle?.cny ?? 0
  target.idle.calls += source.idle?.calls ?? 0
  for (const key of Object.keys(target.tokens)) target.tokens[key] += source.tokens?.[key] ?? 0
}

/**
 * Add one totals record into another, in place.
 * @param {object} target - accumulator that receives the values.
 * @param {object} source - totals to add.
 * @returns {object} the target.
 */
export function combineTotals(target, source) {
  if (source === null || typeof source !== 'object') return target
  mergeWindow(target, source)
  for (const [model, row] of Object.entries(source.models ?? {})) {
    mergeWindow(target.models[model] ?? (target.models[model] = emptyWindow()), row)
  }
  for (const [provider, route] of Object.entries(source.providers ?? {})) {
    const own = target.providers[provider]
      ?? (target.providers[provider] = { ...emptyWindow(), models: {} })
    mergeWindow(own, route)
    for (const [model, row] of Object.entries(route.models ?? {})) {
      mergeWindow(own.models[model] ?? (own.models[model] = emptyWindow()), row)
    }
  }
  for (const [model, count] of Object.entries(source.unpriced ?? {})) {
    target.unpriced[model] = (target.unpriced[model] ?? 0) + count
  }
  return target
}

/**
 * Provider-reported usage of one accounting event.
 *
 * Two event types bill tokens: a committed `assistant/message`, and an
 * `assistant/attempt` for a call that settled without a model-visible message
 * (a failure, a retry, a cancellation mid-stream). The attempt's tokens were
 * still spent, so both are priced. The authoritative number sits in the last
 * `usage` chunk of the recorded stream; `assistant/message.usage` is the same
 * figure, kept as the fallback for records that carry no stream.
 * @param {object} event - one Session event.
 * @returns {object | null} the usage record, or null when the event bills nothing.
 */
export function usageOfEvent(event) {
  const type = event?.type
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return null
  let last = null
  const stream = event.data?.stream
  if (Array.isArray(stream)) {
    for (const record of stream) {
      if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) last = record.chunk.usage
    }
  }
  return last ?? event.data?.usage ?? null
}

/**
 * Fold a whole event list into totals.
 *
 * Model identity is not repeated on every billing event: an attempt carries
 * only its stream, so the owning route comes from the last `request/context`
 * (or the message's own source) seen before it.
 * @param {readonly object[]} events - Session events, in seq order.
 * @returns {object} totals for the sequence.
 */
export function foldEvents(events) {
  const totals = emptyTotals()
  if (!Array.isArray(events)) return totals
  let provider = null
  let model = null
  for (const event of events) {
    if (event?.type === 'request/context') {
      if (typeof event.data?.provider === 'string' && event.data.provider !== '') provider = event.data.provider
      if (typeof event.data?.model === 'string' && event.data.model !== '') model = event.data.model
      continue
    }
    if (event?.type === 'assistant/message') {
      const source = event.data?.message?.source
      if (typeof source?.provider === 'string' && source.provider !== '') provider = source.provider
      if (typeof source?.model === 'string' && source.model !== '') model = source.model
    }
    const usage = usageOfEvent(event)
    if (usage === null) continue
    accumulate(totals, {
      provider,
      model,
      usage,
      time: event.time,
    })
  }
  return totals
}

/**
 * Trim a totals record to the wire shape the Client reads: no internal
 * per-model accumulators, rounded costs, and integer token counts.
 * @param {object} totals - accumulator.
 * @returns {object} the wire projection.
 */
export function projectTotals(totals) {
  return {
    ...projectWindow(totals),
    models: projectModels(totals.models),
    providers: Object.fromEntries(
      Object.entries(totals.providers ?? {})
        .sort((left, right) => (right[1].cny ?? 0) - (left[1].cny ?? 0))
        .map(([provider, route]) => [provider, {
          ...projectWindow(route),
          models: projectModels(route.models),
        }]),
    ),
    unpriced: { ...totals.unpriced },
  }
}

/**
 * One window at wire precision.
 * @param {object} window - cost window.
 * @returns {object} projected window.
 */
function projectWindow(window) {
  return {
    cny: round(window.cny),
    calls: window.calls,
    peak: { cny: round(window.peak.cny), calls: window.peak.calls },
    idle: { cny: round(window.idle.cny), calls: window.idle.calls },
    tokens: { ...window.tokens },
  }
}

/**
 * Per-model rows at wire precision, most expensive first.
 * @param {object} models - model id → window.
 * @returns {object} projected rows.
 */
function projectModels(models) {
  return Object.fromEntries(Object.entries(models ?? {})
    .sort((left, right) => (right[1].cny ?? 0) - (left[1].cny ?? 0))
    .map(([model, row]) => [model, {
      cny: round(row.cny),
      calls: row.calls,
      tokens: { ...row.tokens },
    }]))
}

/**
 * Round a CNY amount to the precision the surfaces print.
 * @param {number} value - amount.
 * @returns {number} amount rounded to one hundredth of a fen.
 */
function round(value) {
  const safe = Number.isFinite(value) ? value : 0
  return Math.round(safe * 1e6) / 1e6
}
