import test from 'node:test'
import assert from 'node:assert/strict'

import {
  compareVersion,
  describeReleaseFeed,
  meterForProvider,
  normalizeMeters,
  parseVersion,
  parseUsagePayload,
  usageUrl,
  UsageFailure,
} from '../usage.js'

const LIVE_BODY = {
  usage: {
    rolling: { status: 'ok', percent: 14, resetsAt: '2026-10-27T04:37:33.000Z' },
    weekly: { status: 'ok', percent: 18, resetsAt: '2026-11-02T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 23, resetsAt: '2026-11-22T03:26:20.000Z' },
  },
}

test('parses the live payload into three normalized windows', () => {
  const windows = parseUsagePayload(LIVE_BODY)
  assert.equal(windows.rolling.percent, 14)
  assert.equal(windows.weekly.percent, 18)
  assert.equal(windows.monthly.percent, 23)
  assert.equal(windows.rolling.resetsAt, '2026-10-27T04:37:33.000Z')
  assert.equal(windows.rolling.status, 'ok')
})

test('keeps a partial payload and nulls the missing window', () => {
  const windows = parseUsagePayload({ usage: { rolling: { status: 'ok', percent: 7 } } })
  assert.equal(windows.rolling.percent, 7)
  assert.equal(windows.rolling.resetsAt, null)
  assert.equal(windows.weekly, null)
  assert.equal(windows.monthly, null)
})

test('clamps out-of-range percentages and drops unparseable resets', () => {
  const windows = parseUsagePayload({
    usage: { rolling: { status: 'ok', percent: 140, resetsAt: 'not-a-date' } },
  })
  assert.equal(windows.rolling.percent, 100)
  assert.equal(windows.rolling.resetsAt, null)
})

test('rejects a body that carries no window at all', () => {
  for (const body of [null, {}, { usage: {} }, { usage: { rolling: {} } }, { objects: [] }]) {
    assert.throws(() => parseUsagePayload(body), UsageFailure, JSON.stringify(body))
  }
})

test('a payload shape change surfaces as a code, not a number', () => {
  try {
    parseUsagePayload({ usage: { rolling: { used: 3 } } })
    assert.fail('expected a throw')
  } catch (error) {
    assert.equal(error.code, 'payload')
    assert.equal(typeof error.toJSON().message, 'string')
  }
})

test('normalizes meters and drops rows that cannot be polled', () => {
  const meters = normalizeMeters([
    { id: 'opencode-go', providers: ['opencode-go'], baseURL: 'https://opencode.ai/zen/go/v1/', keyRef: 'A' },
    { id: 'no-key', baseURL: 'https://x' },
    { id: 'no-base', keyRef: 'B' },
    null,
    { id: 'defaults', baseURL: 'https://y', keyRef: 'C' },
  ])
  assert.equal(meters.length, 2)
  assert.deepEqual(meters[0].providers, ['opencode-go'])
  assert.equal(meters[0].label, 'opencode-go')
  // A row without providers answers to its own id.
  assert.deepEqual(meters[1].providers, ['defaults'])
})

test('non-array meters config yields nothing rather than throwing', () => {
  assert.deepEqual(normalizeMeters(undefined), [])
  assert.deepEqual(normalizeMeters({ id: 'x' }), [])
})

test('routes a provider to its meter, and an unknown route to no meter', () => {
  const meters = normalizeMeters([
    { id: 'go', providers: ['opencode-go'], baseURL: 'https://a', keyRef: 'A' },
    { id: 'go2', providers: ['opencode-go-2'], baseURL: 'https://b', keyRef: 'B' },
  ])
  assert.equal(meterForProvider(meters, 'opencode-go-2').id, 'go2')
  assert.equal(meterForProvider(meters, 'opencode-go').id, 'go')
  assert.equal(meterForProvider(meters, 'deepseek'), undefined)
  // No session selection yet: fall back to the first configured meter.
  assert.equal(meterForProvider(meters, undefined).id, 'go')
})

test('builds the usage URL without doubling the slash', () => {
  assert.equal(usageUrl({ baseURL: 'https://opencode.ai/zen/go/v1/' }), 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(usageUrl({ baseURL: 'https://opencode.ai/zen/go/v1' }), 'https://opencode.ai/zen/go/v1/usage')
})

test('parses tags with and without the v prefix, rejects loose text', () => {
  assert.deepEqual(parseVersion('v0.1.3'), [0, 1, 3])
  assert.deepEqual(parseVersion('0.1.3'), [0, 1, 3])
  assert.deepEqual(parseVersion('v1.10.2-rc.1'), [1, 10, 2])
  assert.equal(parseVersion('latest'), null)
  assert.equal(parseVersion('v0.1'), null)
  assert.equal(parseVersion(undefined), null)
})

test('compares versions numerically, not as text', () => {
  assert.equal(compareVersion('v0.1.10', 'v0.1.9'), 1)
  assert.equal(compareVersion('v0.2.0', 'v0.1.9'), 1)
  assert.equal(compareVersion('v0.1.3', 'v0.1.3'), 0)
  assert.equal(compareVersion('v0.1.2', 'v0.1.3'), -1)
  // An unparseable side is not evidence of a newer release.
  assert.equal(compareVersion('nightly', 'v0.1.3'), 0)
})

/**
 * Build a GitHub Releases Atom entry shaped like the live feed: the content is
 * HTML, XML-escaped once inside `<content type="html">`.
 */
function entry(tag, updated, html) {
  const escaped = html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<entry>
    <id>tag:github.com,2008:Repository/1435197502/${tag}</id>
    <updated>${updated}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/kabarryo/dsh-model-usage/releases/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">${escaped}</content>
  </entry>`
}

function feed(...entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/kabarryo/dsh-model-usage/releases</id>
  <title>Release notes from dsh-model-usage</title>
  ${entries.join('\n')}
</feed>`
}

test('projects the latest release from the Atom feed onto the updater view', () => {
  const view = describeReleaseFeed('0.1.2', feed(
    entry('v0.2.0', '2026-12-15T14:27:44Z', '<ul>\n<li>一条 &amp; 变更</li>\n<li>另一条 <code>用法</code></li>\n</ul>'),
    entry('v0.1.3', '2026-10-30T02:36:04Z', '<ul>\n<li>旧版</li>\n</ul>'),
  ))
  assert.equal(view.latest, 'v0.2.0')
  assert.equal(view.available, true)
  assert.equal(view.notes, '- 一条 & 变更\n- 另一条 用法')
  assert.equal(view.url, 'https://github.com/kabarryo/dsh-model-usage/releases/tag/v0.2.0')
  assert.equal(view.publishedAt, '2026-12-15T14:27:44Z')
})

test('the running version is never offered as an update', () => {
  assert.equal(describeReleaseFeed('0.2.0', feed(entry('v0.2.0', '2026-12-15T14:27:44Z', ''))).available, false)
  assert.equal(describeReleaseFeed('0.2.0', feed(entry('v0.1.3', '2026-10-30T02:36:04Z', ''))).available, false)
})

test('a feed without releases has no release', () => {
  assert.equal(describeReleaseFeed('0.1.2', feed()), null)
  assert.equal(describeReleaseFeed('0.1.2', '<feed><title>empty</title></feed>'), null)
  assert.equal(describeReleaseFeed('0.1.2', null), null)
  assert.equal(describeReleaseFeed('0.1.2', 42), null)
})

test('the newest stable tag wins over a release candidate and entry order', () => {
  const view = describeReleaseFeed('0.2.0', feed(
    entry('v0.1.3', '2026-10-30T02:36:04Z', ''),
    entry('v0.3.0-rc.1', '2027-01-01T00:00:00Z', ''),
    entry('v0.2.0', '2026-12-15T14:27:44Z', ''),
  ))
  assert.equal(view.latest, 'v0.2.0')
  assert.equal(view.available, false)
})
