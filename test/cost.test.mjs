/**
 * Pricing, calendar, and fold arithmetic for the cost surfaces.
 *
 * Everything here is a pure function of the official price list, the State
 * Council holiday ranges, and the Session events, so the tests can pin exact
 * numbers rather than "looks expensive".
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  HOLIDAYS,
  PRICING,
  accumulate,
  combineTotals,
  costOfUsage,
  emptyTotals,
  foldEvents,
  isCalendarKnown,
  isPeak,
  priceRowOf,
  projectTotals,
} from '../cost.js'

/** One instant at a Beijing wall-clock time, built from an explicit offset. */
const at = (text) => Date.parse(`${text}+08:00`)

test('official rows: Flash and Pro, CNY per million', () => {
  assert.deepEqual(PRICING.models.flash.cacheHit, [0.02, 0.04])
  assert.deepEqual(PRICING.models.flash.cacheMiss, [1, 2])
  assert.deepEqual(PRICING.models.flash.output, [4, 8])
  assert.deepEqual(PRICING.models.pro.cacheHit, [0.15, 0.3])
  assert.deepEqual(PRICING.models.pro.cacheMiss, [4.5, 9])
  assert.deepEqual(PRICING.models.pro.output, [13.5, 27])
  assert.equal(PRICING.currency, 'CNY')
})

test('model ids map onto one price row, and non-DeepSeek ids stay unpriced', () => {
  const cases = [
    ['deepseek-flash', 'flash'],
    ['deepseek-v4.1-flash', 'flash'],
    ['deepseek-v4-flash', 'flash'],
    ['deepseek-ai/DeepSeek-V4-Flash-0731', 'flash'],
    ['deepseek-ai/DeepSeek-V4.1-Flash', 'flash'],
    ['DeepSeek-V4-Pro-0813', 'pro'],
    ['deepseek-v4-pro', 'pro'],
    ['Qwen/Qwen3.8-Flash-Next', null],
    ['bonsai-2-27b', null],
    ['', null],
    [undefined, null],
  ]
  for (const [model, row] of cases) assert.equal(priceRowOf(model), row, `${model} → ${row}`)
})

test('peak is the two weekday windows in Beijing time', () => {
  const cases = [
    ['2026-12-15T08:59:00', false],
    ['2026-12-15T09:00:00', true],
    ['2026-12-15T11:59:00', true],
    ['2026-12-15T12:00:00', false],
    ['2026-12-15T13:59:00', false],
    ['2026-12-15T14:00:00', true],
    ['2026-12-15T17:59:00', true],
    ['2026-12-15T18:00:00', false],
    ['2026-12-15T23:30:00', false],
    ['2026-12-19T10:00:00', false], // Saturday
    ['2026-12-20T10:00:00', false], // Sunday
  ]
  for (const [text, expected] of cases) assert.equal(isPeak(at(text)), expected, text)
})

test('statutory holidays are idle even on a weekday morning', () => {
  const cases = [
    ['2026-10-01T10:00:00', false], // 国庆 Thursday
    ['2026-10-05T15:00:00', false], // 国庆 Monday
    ['2026-10-08T10:00:00', true], // 假期结束后的第一个工作日
    ['2026-09-25T10:30:00', false], // 中秋 Friday
    ['2026-09-28T10:30:00', true], // 节后 Monday
    ['2026-02-17T10:00:00', false], // 春节 Tuesday
    ['2026-02-24T10:00:00', true], // 春节后 Tuesday
    ['2027-06-09T10:00:00', false], // 端午 single Wednesday
    ['2027-09-15T10:00:00', false], // 中秋 single Wednesday
    ['2025-05-01T10:00:00', false], // 劳动节
  ]
  for (const [text, expected] of cases) assert.equal(isPeak(at(text)), expected, text)
})

test('a made-up work weekend stays idle: the price list says Monday to Friday', () => {
  // 2026-09-20 is a Sunday the notice turns into a work day; the price list
  // still calls a weekend idle, and the plugin follows the literal wording.
  assert.equal(new Date(at('2026-09-20T10:00:00')).getDay(), 0)
  assert.equal(isPeak(at('2026-09-20T10:00:00')), false)
})

test('every holiday range parses and lands inside a known year', () => {
  for (const [year, ranges] of Object.entries(HOLIDAYS)) {
    for (const [from, to] of ranges) {
      assert.match(from, new RegExp(`^${year}-\\d{2}-\\d{2}$`))
      assert.match(to, new RegExp(`^${year}-\\d{2}-\\d{2}$`))
      assert.ok(Date.parse(`${from}T00:00:00Z`) <= Date.parse(`${to}T00:00:00Z`))
      assert.equal(isPeak(at(`${from}T10:00:00`)) === false || new Date(at(`${from}T10:00:00`)).getDay() % 6 === 0, true)
    }
  }
  assert.equal(isCalendarKnown(at('2026-12-15T10:00:00')), true)
  assert.equal(isCalendarKnown(at('2030-12-15T10:00:00')), false)
})

test('one call is priced by its own buckets and window', () => {
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }
  assert.equal(costOfUsage(usage, 'flash', false), 0.02 + 1 + 4)
  assert.equal(costOfUsage(usage, 'flash', true), 0.04 + 2 + 8)
  assert.equal(costOfUsage(usage, 'pro', false), 0.15 + 4.5 + 13.5)
  assert.equal(costOfUsage(usage, 'pro', true), 0.3 + 9 + 27)
  // Cache writes carry no separate DeepSeek fee.
  assert.equal(costOfUsage({ inputTokens: 0, cacheWriteTokens: 5_000_000, outputTokens: 0 }, 'flash', true), 0)
  assert.equal(costOfUsage({ inputTokens: 1_000_000, outputTokens: 0 }, 'flash', false), 1)
  assert.equal(costOfUsage({}, 'flash', false), 0)
})

test('folding events keeps peak and idle apart and prices each at its own rate', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: at('2026-12-15T10:00:00'), data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 1,
      time: at('2026-12-15T10:00:00'),
      data: {
        message: { source: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
        usage: { inputTokens: 1_000_000, cacheReadTokens: 2_000_000, outputTokens: 500_000 },
      },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: at('2026-12-15T20:00:00'),
      data: {
        message: { source: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
        usage: { inputTokens: 1_000_000, cacheReadTokens: 2_000_000, outputTokens: 500_000 },
      },
    },
  ]
  const totals = foldEvents(events)
  const peakCall = 1_000_000 * 2 / 1e6 + 2_000_000 * 0.04 / 1e6 + 500_000 * 8 / 1e6
  const idleCall = 1_000_000 * 1 / 1e6 + 2_000_000 * 0.02 / 1e6 + 500_000 * 4 / 1e6
  assert.equal(totals.calls, 2)
  assert.deepEqual(totals.tokens, {
    uncachedInputTokens: 2_000_000,
    cacheReadTokens: 4_000_000,
    cacheWriteTokens: 0,
    outputTokens: 1_000_000,
  })
  assert.equal(totals.peak.calls, 1)
  assert.equal(totals.idle.calls, 1)
  assert.ok(Math.abs(totals.peak.cny - peakCall) < 1e-9)
  assert.ok(Math.abs(totals.idle.cny - idleCall) < 1e-9)
  assert.ok(Math.abs(totals.cny - (peakCall + idleCall)) < 1e-9)
  assert.equal(totals.models['deepseek-v4.1-flash'].calls, 2)
  assert.equal(totals.models['deepseek-v4.1-flash'].peak.calls, 1)
  assert.equal(totals.models['deepseek-v4.1-flash'].idle.calls, 1)
  assert.ok(Math.abs(totals.models['deepseek-v4.1-flash'].peak.cny - peakCall) < 1e-9)
  assert.ok(Math.abs(totals.models['deepseek-v4.1-flash'].idle.cny - idleCall) < 1e-9)
})

test('a non-DeepSeek model is counted but never priced', () => {
  const events = [{
    type: 'assistant/message',
    seq: 0,
    time: at('2026-12-15T10:00:00'),
    data: {
      message: { source: { model: 'Qwen/Qwen3.8-Flash-Next' } },
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    },
  }]
  const totals = foldEvents(events)
  assert.equal(totals.calls, 1)
  assert.equal(totals.cny, 0)
  assert.deepEqual(totals.unpriced, { 'Qwen/Qwen3.8-Flash-Next': 1 })
  assert.deepEqual(projectTotals(totals).unpriced, { 'Qwen/Qwen3.8-Flash-Next': 1 })
})

test('one model on two providers is two bills, not one pooled number', () => {
  const message = (seq, provider, inputTokens) => ({
    type: 'assistant/message',
    seq,
    time: at('2026-12-15T10:00:00'),
    data: {
      message: { source: { provider, model: 'deepseek-v4.1-flash' } },
      usage: { inputTokens, outputTokens: 0 },
    },
  })
  const totals = foldEvents([message(0, 'opencode-go', 1_000_000), message(1, 'swufe', 2_000_000)])
  // Both calls sit in a peak window: 2 CNY/M for uncached Flash input.
  assert.deepEqual(Object.keys(totals.providers), ['opencode-go', 'swufe'])
  assert.equal(totals.providers['opencode-go'].cny, 2)
  assert.equal(totals.providers.swufe.cny, 4)
  assert.equal(totals.providers.swufe.models['deepseek-v4.1-flash'].cny, 4)
  // The pooled per-model view still exists, and equals the two routes.
  assert.equal(totals.models['deepseek-v4.1-flash'].cny, 6)
  const wire = projectTotals(totals)
  assert.deepEqual(Object.keys(wire.providers), ['swufe', 'opencode-go'])
  assert.equal(wire.providers.swufe.cny, 4)
  assert.deepEqual(Object.keys(wire.providers.swufe.models), ['deepseek-v4.1-flash'])
})

test('an attempt inherits the provider named by the last request/context', () => {
  const events = [
    { type: 'request/context', seq: 0, time: at('2026-12-15T10:00:00'), data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    {
      type: 'assistant/attempt',
      seq: 1,
      time: at('2026-12-15T10:00:00'),
      data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 1_000_000 } } }] },
    },
  ]
  const totals = foldEvents(events)
  assert.equal(totals.providers['deepseek-official'].cny, 2)
  assert.equal(totals.models['deepseek-flash'].cny, 2)
})

test('a retried attempt is billed even with no committed message', () => {
  // The failed attempt reports its tokens on its own record: it spent them, so
  // it must be priced, using the route named by the latest request/context.
  const events = [
    { type: 'request/context', seq: 0, time: at('2026-12-15T10:00:00'), data: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
    {
      type: 'assistant/attempt',
      seq: 1,
      time: at('2026-12-15T10:00:00'),
      data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 0 } } }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: at('2026-12-15T10:01:00'),
      data: {
        message: { source: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
        // No top-level usage: the stream chunk is the only record.
        stream: [{ type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 2_000_000, outputTokens: 0 } } }],
      },
    },
  ]
  const totals = foldEvents(events)
  assert.equal(totals.calls, 2, 'both the attempt and the message bill')
  // 1M + 2M uncached tokens at the 2 CNY/M peak rate.
  assert.ok(Math.abs(totals.cny - 6) < 1e-9, `expected 6, got ${totals.cny}`)
  assert.equal(totals.tokens.uncachedInputTokens, 3_000_000)
  assert.deepEqual(Object.keys(totals.models), ['deepseek-v4.1-flash'])
})

test('the stream usage wins over a stale top-level record', () => {
  const event = {
    type: 'assistant/message',
    seq: 0,
    time: at('2026-12-15T22:00:00'),
    data: {
      message: { source: { model: 'deepseek-flash' } },
      usage: { inputTokens: 1, outputTokens: 1 },
      stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 1_000_000, outputTokens: 0 } } }],
    },
  }
  const totals = foldEvents([event])
  assert.equal(totals.tokens.uncachedInputTokens, 1_000_000)
  assert.ok(Math.abs(totals.cny - 1) < 1e-9)
})

test('accumulate and combineTotals agree with a straight fold', () => {
  const first = { type: 'assistant/message', seq: 0, time: at('2026-12-15T10:00:00'), data: { message: { source: { model: 'deepseek-flash' } }, usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 30 } } }
  const second = { type: 'assistant/message', seq: 1, time: at('2026-12-15T22:00:00'), data: { message: { source: { model: 'deepseek-v4-pro' } }, usage: { inputTokens: 40, cacheReadTokens: 50, outputTokens: 60 } } }
  const split = emptyTotals()
  accumulate(split, { model: first.data.message.source.model, usage: first.data.usage, time: first.time })
  accumulate(split, { model: second.data.message.source.model, usage: second.data.usage, time: second.time })
  const straight = foldEvents([first, second])
  assert.deepEqual(projectTotals(split), projectTotals(straight))

  const merged = emptyTotals()
  combineTotals(merged, foldEvents([first]))
  combineTotals(merged, foldEvents([second]))
  assert.deepEqual(projectTotals(merged), projectTotals(straight))
  assert.equal(merged.models['deepseek-flash'].calls, 1)
  assert.equal(merged.models['deepseek-v4-pro'].calls, 1)
})

test('wire projection drops internals and orders models by cost', () => {
  const totals = emptyTotals()
  accumulate(totals, { model: 'deepseek-flash', usage: { inputTokens: 10, outputTokens: 10 }, time: at('2026-12-15T10:00:00') })
  accumulate(totals, { model: 'deepseek-v4-pro', usage: { inputTokens: 1_000, outputTokens: 1_000 }, time: at('2026-12-15T10:00:00') })
  const wire = projectTotals(totals)
  assert.deepEqual(Object.keys(wire), ['cny', 'calls', 'peak', 'idle', 'tokens', 'models', 'providers', 'unpriced'])
  assert.deepEqual(Object.keys(wire.models), ['deepseek-v4-pro', 'deepseek-flash'])
  assert.equal(typeof wire.cny, 'number')
  assert.equal(Number.isFinite(wire.cny), true)
})
