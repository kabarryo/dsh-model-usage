/**
 * dsh-model-usage — Client half.
 *
 * One pill in `conversation.composer.dock`, beside the shipped stats pills:
 *
 *     5H 14% · W 18% · M 23% · ¥4.90
 *
 * Clicking it opens the same menu-surface dialog the shipped stat pills use.
 * The numbers arrive from the Host half's loopback route; nothing here knows
 * the API key, and no request leaves the machine.
 *
 * The trailing figure is this Session's cost, priced by the Host from the
 * Session log at the official DeepSeek rate list; the dialog adds the current
 * model's whole-machine total. Cost is a reference figure, not the
 * subscription's actual charge, and the footnote says so.
 *
 * Refresh model: poll every 3 s while the page is visible. The Host refreshes
 * upstream on its own TTL plus a dirty flag raised by `assistant/message`, so a
 * finished turn lands within one poll without any push channel. The queried
 * `provider` follows the session's model selection, so switching to a model on
 * another route switches the meter — and therefore the credential — with it.
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-usage',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const { createPortal } = require('react-dom')

    const ENDPOINT = '/api/dsh-model-usage'
    const UPDATE_ENDPOINT = '/api/dsh-model-usage/update'
    const PLUGIN_NAME = 'dsh-model-usage'
    const POLL_MS = 3000
    const STYLE_ID = 'dsh-model-usage-style'
    const ICON_SIZE = 14

    /** Display order, short label, and the long name used in the dialog. */
    const WINDOWS = [
      { key: 'rolling', short: '5H', name: '5 小时' },
      { key: 'weekly', short: 'W', name: '本周' },
      { key: 'monthly', short: 'M', name: '本月' },
    ]

    const CSS_TEXT = `
.mu-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer}
.mu-pill:hover,.mu-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.mu-pill svg{width:${ICON_SIZE}px;height:${ICON_SIZE}px;flex:none}
.mu-sep{color:var(--dsw-alias-label-tertiary);opacity:.55;margin:0 4px}
.mu-panel{position:fixed;z-index:1100;box-sizing:border-box;padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default}
.mu-title{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}
.mu-title-right{display:inline-flex;align-items:center}
.mu-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mu-rule{margin-bottom:10px;border-top:0.5px solid var(--dsw-alias-border-l2)}
.mu-row{display:grid;grid-template-columns:56px minmax(0,1fr) 40px;align-items:center;gap:8px;margin-top:9px}
.mu-name{color:var(--dsw-alias-label-tertiary)}
.mu-colhead{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:400}
.mu-status{font-weight:500}
.mu-bar{position:relative;display:block;height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.mu-fill{position:absolute;top:0;bottom:0;left:0;border-radius:2px;background:var(--dsw-alias-brand-primary)}
.mu-pct{text-align:right;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.mu-sub{margin:2px 0 0 64px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:15px;cursor:default}
.mu-note{margin-top:12px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.mu-cost{margin-top:10px;padding:6px 8px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover)}
.mu-cost-row{display:grid;grid-template-columns:56px auto;align-items:baseline;justify-content:start;gap:10px;line-height:21px}
.mu-cost-row .mu-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mu-cost-val{display:inline-flex;align-items:baseline}
.mu-cost-val em{font-style:normal;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}

.mu-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;color:var(--dsw-alias-label-tertiary);font-size:11px}
.mu-btn{border:0;padding:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11px;cursor:pointer}
.mu-btn:hover{text-decoration:underline}
.mu-error{margin-top:10px;color:var(--dsw-alias-state-error-primary);line-height:16px}
.mu-update{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.mu-update b{font-weight:500;color:var(--dsw-alias-label-primary)}
.mu-badge{display:inline-flex;align-items:center;height:18px;padding:0 7px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:9px;color:var(--dsw-alias-state-warn-primary);font-size:10.5px;line-height:1;white-space:nowrap}
.mu-section{margin-top:12px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.mu-kv{display:flex;justify-content:space-between;gap:12px;line-height:20px}
.mu-kv em{font-style:normal;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.mu-actions{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:10px}
/* 五档用量色（绿 / 黄 / 橙 / 红 / 红+⚠）。放在最后，靠同权重的后手声明
   盖住 .mu-pct / .mu-name / .mu-reset 的静态色。橙色没有专用 token，用黄红
   混合；不支持 color-mix 的引擎退回上一行声明的黄色，不会出现空条。 */
.mu-t-ok{color:var(--dsw-alias-state-success-primary)}
.mu-t-warm{color:var(--dsw-alias-state-warn-primary)}
.mu-t-hot{color:var(--dsw-alias-state-warn-primary)}
.mu-t-hot{color:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 50%,var(--dsw-alias-state-error-primary))}
.mu-t-danger{color:var(--dsw-alias-state-error-primary)}
.mu-fill.mu-t-ok{background:var(--dsw-alias-state-success-primary)}
.mu-fill.mu-t-warm{background:var(--dsw-alias-state-warn-primary)}
.mu-fill.mu-t-hot{background:var(--dsw-alias-state-warn-primary)}
.mu-fill.mu-t-hot{background:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 50%,var(--dsw-alias-state-error-primary))}
.mu-fill.mu-t-danger{background:var(--dsw-alias-state-error-primary)}
`

    /**
     * Inject the stylesheet once for every mounted pill.
     * @returns {void}
     */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      // The tag outlives a hot-swapped bundle, so a reload must rewrite it;
      // otherwise the new markup runs against the previous CSS.
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null) {
        existing.textContent = CSS_TEXT
        return
      }
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
    }

    /** A hook-shaped stand-in when the host slot face omits `useProjection`. */
    const noProjection = () => undefined

    /**
     * Two-digit zero pad.
     * @param {number} value - number.
     * @returns {string} padded text.
     */
    const pad2 = value => String(value).padStart(2, '0')

    /**
     * Usage band for one window: green below 70, then yellow, orange and red
     * every ten points, so the jump into "about to run out" is gradual.
     * @param {number} percent - used share.
     * @returns {'ok' | 'warm' | 'hot' | 'danger' | ''} band id, empty when unknown.
     */
    function tierOf(percent) {
      if (!Number.isFinite(percent)) return ''
      if (percent >= 90) return 'danger'
      if (percent >= 80) return 'hot'
      if (percent >= 70) return 'warm'
      return 'ok'
    }

    /**
     * Text tone class. Green stays neutral on purpose: only the bands that ask
     * for attention colour the number.
     * @param {string} tier - band id.
     * @returns {string} tone class, empty for `ok` and unknown.
     */
    function toneClass(tier) {
      return tier === '' || tier === 'ok' ? '' : `mu-t-${tier}`
    }

    /**
     * Bar fill classes.
     * @param {string} tier - band id.
     * @returns {string} class list.
     */
    function fillClass(tier) {
      return tier === '' ? 'mu-fill' : `mu-fill mu-t-${tier}`
    }

    /**
     * Whether a window is spent: the percentage reached the cap, or the
     * endpoint reports a status other than `ok`/`unknown`.
     * @param {{ percent: number, status: string } | null} value - window value.
     * @returns {boolean} true when no more usage is allowed in this window.
     */
    function isExhausted(value) {
      if (value === null || value === undefined) return false
      if (value.percent >= 100) return true
      return value.status !== 'ok' && value.status !== 'unknown'
    }

    /**
     * Absolute reset time: a bare clock today, a date for anything later.
     * @param {string | null} iso - reset instant.
     * @returns {string | null} formatted text, or null when unparseable.
     */
    function formatClock(iso) {
      const date = new Date(iso ?? '')
      if (Number.isNaN(date.getTime())) return null
      const now = new Date()
      const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
      if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return clock
      if (date.getFullYear() === now.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    }

    /**
     * Countdown to a reset instant.
     * @param {string | null} iso - reset instant.
     * @param {number} now - reference epoch milliseconds.
     * @returns {string | null} formatted countdown, or null when unparseable.
     */
    function formatRemaining(iso, now) {
      const target = Date.parse(iso ?? '')
      if (!Number.isFinite(target)) return null
      const delta = target - now
      if (delta <= 0) return '即将重置'
      const minutes = Math.floor(delta / 60_000)
      const days = Math.floor(minutes / 1_440)
      const hours = Math.floor((minutes % 1_440) / 60)
      const rest = minutes % 60
      if (days > 0) return `${days} 天 ${hours} 小时`
      if (hours > 0) return `${hours} 小时 ${rest} 分`
      return `${Math.max(1, rest)} 分`
    }

    /**
     * One-line description used as the pill's accessible name.
     * @param {Array<{ short: string, value: { percent: number } | null }>} rows - window rows.
     * @returns {string} readable summary.
     */
    function summaryOf(rows) {
      const parts = rows.map((row) => {
        if (row.value === null) return `${row.short} 无数据`
        const percent = Math.round(row.value.percent)
        return isExhausted(row.value) ? `${row.short} ${percent}%，已用完` : `${row.short} ${percent}%`
      })
      return `模型额度：${parts.join('，')}`
    }

    /**
     * CNY amount at a fixed precision.
     * @param {number} value - amount in yuan.
     * @param {number} [digits] - decimals to keep.
     * @returns {string | null} text, or null when the amount is not a number.
     */
    function formatCny(value, digits = 2) {
      if (!Number.isFinite(value)) return null
      return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
    }

    /**
     * Short CNY amount for the pill: above 100 yuan the cents are noise.
     * @param {number} value - amount in yuan.
     * @returns {string | null} text, or null when the amount is not a number.
     */
    function formatCnyShort(value) {
      if (!Number.isFinite(value)) return null
      if (value >= 100) return `¥${Math.round(value).toLocaleString('zh-CN')}`
      return formatCny(value)
    }

    /**
     * A button inside the portaled panel.
     *
     * The panel lives in a portal outside this plugin's React root, so React's
     * delegated listeners do not reliably see its events; the handler is
     * attached natively instead.
     * @param {{ className?: string, title?: string, onClick?: Function, children: any }} props - button content and behavior.
     * @returns {object} the button.
     */
    function PanelButton(props) {
      const ref = useRef(null)
      useEffect(() => {
        const element = ref.current
        if (element === null) return undefined
        const onClick = (event) => {
          event.stopPropagation()
          if (typeof props.onClick === 'function') props.onClick(event)
        }
        element.addEventListener('click', onClick)
        return () => element.removeEventListener('click', onClick)
      }, [props.onClick])
      return h('button', { type: 'button', ref, className: props.className, title: props.title }, props.children)
    }

    /**
     * One cost row: a label and its figure, side by side.
     * @param {{ label: string, value: string }} props - row content.
     * @returns {object} the row.
     */
    function CostRow(props) {
      return h('div', { className: 'mu-cost-row' },
        h('span', { className: 'mu-name' }, props.label),
        h('span', { className: 'mu-cost-val' }, h('em', null, props.value)))
    }

    /**
     * Cost rows: this Session, the active model on its route, and the model's
     * machine-wide total across every provider.
     * @param {{ cost: object | null }} props - the snapshot's cost block.
     * @returns {object | null} the section, or null when cost is unavailable.
     */
    function CostSection(props) {
      const cost = props?.cost ?? null
      if (cost === null || cost.available !== true) return null
      const session = cost.session ?? null
      const model = cost.model ?? null
      const rows = []
      if (session !== null) {
        rows.push(h(CostRow, { key: 'session', label: '本会话', value: formatCny(session.cny) ?? '—' }))
      }
      // A first visit folds the whole corpus in the background; the totals grow
      // while that runs, so they carry a trailing ellipsis until it settles.
      const pending = model !== null && model.scanning === true ? '…' : ''
      if (model !== null) {
        rows.push(h(CostRow, {
          key: 'model',
          label: '当前模型',
          value: `${model.priced === true ? (formatCny(model.cny) ?? '—') : '—'}${pending}`,
        }))
        const peer = model.peer
        if (model.priced === true && peer !== null && peer !== undefined) {
          rows.push(h(CostRow, {
            key: 'all',
            label: '全局合计',
            value: `${formatCny(model.cny + peer.cny) ?? '—'}${pending}`,
          }))
        }
      }
      if (rows.length === 0) return null
      return h('div', { className: 'mu-cost' }, rows)
    }

    /**
     * Release status for one surface. The Host caches the GitHub answer, so
     * calling this on open costs no network unless the interval elapsed.
     * @param {boolean} enabled - whether this surface is visible.
     * @returns {{ status: object | null, busy: boolean, result: object | null, refresh: Function, apply: Function }} face.
     */
    function useUpdate(enabled) {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)

      const refresh = useCallback(async (force = false) => {
        try {
          const response = await fetch(`${UPDATE_ENDPOINT}${force ? '?force=1' : ''}`, { cache: 'no-store' })
          const data = await response.json()
          if (data !== null && data.ok === true && data.status) setStatus(data.status)
        } catch { /* offline: the notice simply stays absent */ }
      }, [])

      useEffect(() => {
        if (enabled) void refresh(false)
      }, [enabled, refresh])

      const apply = useCallback(async () => {
        setBusy(true)
        setResult(null)
        try {
          const response = await fetch(UPDATE_ENDPOINT, { method: 'POST' })
          const data = await response.json()
          setResult(data)
          if (data !== null && data.status) setStatus(data.status)
        } catch {
          setResult({ ok: false, error: { message: '更新请求失败' } })
        } finally {
          setBusy(false)
        }
      }, [])

      return { status, busy, result, refresh, apply }
    }

    /**
     * One update line: the offer, the running state, or the outcome.
     * @param {object} face - `useUpdate` face.
     * @returns {object | null} the row, or null when there is nothing to say.
     */
    function updateRow(face) {
      const { status, busy, result, refresh, apply } = face
      if (busy) return h('div', { className: 'mu-update' }, h('span', null, '正在更新…'))
      if (result !== null) {
        if (result.ok !== true) {
          return h('div', { className: 'mu-update' },
            h('span', { className: 'mu-t-danger' }, result.error?.message ?? '更新失败'),
            h(PanelButton, { className: 'mu-btn', onClick: () => { refresh(true) } }, '重试'))
        }
        if (result.upToDate === true) {
          return h('div', { className: 'mu-update' }, h('span', null, `已是最新版本 ${result.to}`))
        }
        const done = `已更新到 ${result.to}`
        return h('div', { className: 'mu-update' },
          h('span', null, done),
          result.restartRequired === true
            ? h('span', { className: 'mu-t-warm' }, '重启 DSH 后生效')
            : h(PanelButton, { className: 'mu-btn', onClick: () => { window.location.reload() } }, '刷新页面'))
      }
      if (status === null || status.available !== true) return null
      return h('div', { className: 'mu-update' },
        h('span', null, '新版本 ', h('b', null, status.latest), ' 已发布'),
        h(PanelButton, { className: 'mu-btn', onClick: () => { void apply() } }, '更新'))
    }

    /**
     * Badge beside the plugin page title; renders only for this package.
     * @param {{ subject?: object }} props - detail page subject.
     * @returns {object | null} the badge.
     */
    function UpdateBadge(props) {
      const ours = props?.subject?.pkg?.name === PLUGIN_NAME
      const face = useUpdate(ours)
      if (!ours || face.status === null || face.status.available !== true) return null
      return h('span', { className: 'mu-badge' }, `有新版 ${face.status.latest}`)
    }

    /**
     * Section under the plugin page's own content: version facts and controls.
     * @param {{ subject?: object }} props - detail page subject.
     * @returns {object | null} the section.
     */
    function UpdateSection(props) {
      const ours = props?.subject?.pkg?.name === PLUGIN_NAME
      const face = useUpdate(ours)
      if (!ours) return null
      const status = face.status
      const checked = status?.checkedAt == null
        ? '尚未检查'
        : new Date(status.checkedAt).toLocaleString('zh-CN', { hour12: false })
      return h('div', { className: 'mu-section' },
        h('div', { className: 'mu-kv' }, h('span', null, '当前版本'), h('em', null, status?.current ?? '—')),
        h('div', { className: 'mu-kv' }, h('span', null, '最新版本'), h('em', null, status?.latest ?? '—')),
        h('div', { className: 'mu-kv' }, h('span', null, '上次检查'), h('em', null, checked)),
        status?.error === null || status?.error === undefined
          ? null
          : h('div', { className: 'mu-kv' }, h('span', null, '检查失败'), h('em', { className: 'mu-t-danger' }, status.error)),
        updateRow(face),
        h('div', { className: 'mu-actions' },
          h('button', { type: 'button', className: 'mu-btn', onClick: () => { void face.refresh(true) } }, '检查更新'),
          h('button', { type: 'button', className: 'mu-btn', onClick: () => { void face.apply() } }, '更新')))
    }

    /**
     * Contain any render failure to this pill: a broken widget must not take
     * the composer dock down with it.
     */
    class PillBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.error('[dsh-model-usage] pill failed', error)
      }

      render() {
        return this.state.failed === true ? null : this.props.children
      }
    }

    /**
     * Slot entry: the boundary plus the pill, so the slot's props pass through.
     * @param {object} props - session standard props.
     * @returns {object | null} the pill tree.
     */
    function ModelUsageEntry(props) {
      return h(PillBoundary, null, h(ModelUsagePill, props))
    }

    /** The composer-dock pill. */
    function ModelUsagePill(props) {
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : noProjection
      // Session standard props: the projection carries { lastUsed, next }; the
      // pending selection is what the next request will use.
      const selection = useProjection('modelSelection')
      const provider = selection?.next?.provider ?? selection?.lastUsed?.provider ?? null
      const sessionModel = selection?.next?.model ?? selection?.lastUsed?.model ?? null
      const sessionId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : null

      const [snapshot, setSnapshot] = useState(null)
      const [open, setOpen] = useState(false)
      // Release checks ride the dialog's own open state, not the 3 s poll.
      const update = useUpdate(open)
      const refresh = () => { setNonce(value => value + 1) }
      const [pos, setPos] = useState(null)
      const [nonce, setNonce] = useState(0)
      const anchorRef = useRef(null)
      const panelRef = useRef(null)

      useEffect(() => { ensureStyles() }, [])

      useEffect(() => {
        let alive = true
        let timer = null
        let forceNext = nonce > 0
        const load = async () => {
          if (typeof document !== 'undefined' && document.hidden) {
            timer = setTimeout(load, POLL_MS)
            return
          }
          try {
            const query = new URLSearchParams()
            if (typeof provider === 'string' && provider !== '') query.set('provider', provider)
            // The cost figures ride the same poll: the Host prices this Session
            // from its log and totals the selected model across the machine.
            if (sessionId !== null) query.set('session', sessionId)
            if (typeof sessionModel === 'string' && sessionModel !== '') query.set('model', sessionModel)
            if (forceNext) query.set('force', '1')
            forceNext = false
            const response = await fetch(`${ENDPOINT}?${query.toString()}`, { cache: 'no-store' })
            const data = await response.json()
            if (alive && data !== null && typeof data === 'object') setSnapshot(data)
          } catch { /* keep the last good reading; the next poll retries */ }
          if (alive) timer = setTimeout(load, POLL_MS)
        }
        void load()
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
        }
      }, [provider, sessionModel, sessionId, nonce])

      const place = useCallback(() => {
        const anchor = anchorRef.current
        if (anchor === null) return
        const rect = anchor.getBoundingClientRect()
        const width = Math.min(320, window.innerWidth - 24)
        const left = Math.min(Math.max(12, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 12)
        setPos({ left, width, bottom: Math.max(12, window.innerHeight - rect.top + 8) })
      }, [])

      useEffect(() => {
        if (!open) { setPos(null); return undefined }
        place()
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        const onDown = event => {
          const target = event.target
          if (panelRef.current?.contains(target) === true) return
          if (anchorRef.current?.contains(target) === true) return
          setOpen(false)
        }
        const onResize = () => { place() }
        document.addEventListener('keydown', onKey)
        document.addEventListener('mousedown', onDown)
        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onResize, true)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('mousedown', onDown)
          window.removeEventListener('resize', onResize)
          window.removeEventListener('scroll', onResize, true)
        }
      }, [open, place])

      const active = snapshot?.active ?? null
      const usage = snapshot?.usage ?? null
      const rows = WINDOWS.map(def => ({ ...def, value: usage?.[def.key] ?? null }))
      const exhausted = rows.some(row => isExhausted(row.value))
      const loading = snapshot === null
      const failed = snapshot?.ok === false || (snapshot?.error !== undefined && snapshot?.error !== null)
      const cost = snapshot?.cost ?? null
      const sessionCost = cost?.available === true ? (cost.session ?? null) : null
      const costText = sessionCost === null ? null : formatCnyShort(sessionCost.cny)
      // A route without a metered subscription still has a cost: show the pill
      // with the figure alone rather than hiding the feature behind a meter.
      const meterless = active === null

      if (loading) return null
      if (meterless && costText === null) return null

      const ariaLabel = meterless
        ? `本会话费用 ${costText ?? '未知'}`
        : usage === null
          ? `模型额度不可用：${snapshot?.error?.message ?? '暂无数据'}`
          : `${summaryOf(rows)}${costText === null ? '' : `，本会话 ${costText}`}`

      /** Pill segments: windows first (the shipped reading), cost last. */
      const segments = []
      if (meterless) {
        // no quota reading on this route
      } else if (usage === null) {
        segments.push(h('span', { key: 'usage', className: failed ? 'mu-t-danger' : undefined }, '额度 —'))
      } else {
        for (const [index, row] of rows.entries()) {
          if (index > 0) segments.push(h('span', { key: `${row.key}-sep`, className: 'mu-sep', 'aria-hidden': 'true' }, '·'))
          segments.push(h('span', {
            key: row.key,
            className: toneClass(isExhausted(row.value) ? 'danger' : tierOf(row.value?.percent ?? NaN)) || undefined,
          },
          row.short,
          ' ',
          row.value === null ? '—' : `${Math.round(row.value.percent)}%`))
        }
      }
      if (costText !== null) {
        segments.push(h('span', { key: 'cost-sep', className: 'mu-sep', 'aria-hidden': 'true' }, '·'))
        segments.push(h('span', { key: 'cost', title: '本会话费用（按 DS 官方价目参考）' }, costText))
      }

      const pill = h('button', {
        type: 'button',
        className: 'mu-pill',
        ref: anchorRef,
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        'aria-label': ariaLabel,
        title: meterless ? '本会话费用' : active.label,
        onClick: () => { setOpen(value => !value) },
      },
      exhausted
        ? h('svg', { viewBox: '0 0 16 16', className: 'mu-t-danger', 'aria-hidden': 'true', focusable: 'false' },
          h('path', { d: 'M8 1.4 15 14H1z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linejoin': 'round' }),
          h('path', { d: 'M8 5.6v4.1', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round' }),
          h('circle', { cx: 8, cy: 11.9, r: 0.85, fill: 'currentColor' }))
        : h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
          h('path', {
            d: 'M8 1.6a6.4 6.4 0 1 1-6.02 8.58l1.86-.66A4.4 4.4 0 1 0 8 3.6z',
            fill: 'currentColor',
          }),
          h('path', { d: 'M3 3.4l4.3 4.3-1.3 1.3L1.7 4.7z', fill: 'currentColor' })),
      segments)

      if (!open) return pill

      const now = snapshot?.now ?? Date.now()
      const age = usage === null || snapshot?.fetchedAt === null || snapshot?.fetchedAt === undefined
        ? null
        : Math.max(0, Math.round(((snapshot.now ?? Date.now()) - snapshot.fetchedAt) / 1000))

      // The dock sits inside the conversation scroll container, so the panel has
      // to portal out of it. DSH's own document portal keeps React's delegated
      // listeners working; a raw `document.body` portal does not, which silently
      // disabled every control inside the panel.
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null
      const withPortal = panel => (Portal === null ? createPortal(panel, document.body) : h(Portal, null, panel))

      // The composer shows the catalog name, so the panel shows the same string.
      const modelName = cost?.model?.name ?? cost?.model?.id ?? (meterless ? '模型' : active.label)

      return h(React.Fragment, null,
        pill,
        withPortal(h('div', {
          ref: panelRef,
          className: 'mu-panel',
          role: 'dialog',
          'aria-label': `${modelName} 用量与费用`,
          style: pos === null
            ? { left: 12, bottom: 12, width: 320, visibility: 'hidden', pointerEvents: 'auto' }
            : { left: pos.left, bottom: pos.bottom, width: pos.width, pointerEvents: 'auto' },
        },
        h('div', { className: 'mu-title' },
          h('span', { className: 'mu-model', title: active?.label ?? undefined }, modelName),
          h('span', {
            className: meterless || exhausted ? 'mu-status' : 'mu-colhead',
          }, meterless ? '仅费用' : (exhausted ? '⚠ 已用完' : '已用'))),
        h('div', { className: 'mu-rule', 'aria-hidden': 'true' }),
        meterless
          ? null
          : usage === null
            ? h('div', { className: 'mu-error' }, snapshot?.error?.message ?? '暂时无法获取用量')
            : rows.map((row) => {
              const spent = isExhausted(row.value)
              const rowTone = spent ? 'danger' : tierOf(row.value?.percent ?? NaN)
              const clock = formatClock(row.value?.resetsAt ?? null)
              const left = formatRemaining(row.value?.resetsAt ?? null, now)
              const reset = spent
                ? '已用完'
                : left === null ? '重置时间未知' : `${left}后重置`
              return h(React.Fragment, { key: row.key },
                h('div', { className: 'mu-row' },
                  h('span', { className: spent ? 'mu-name mu-t-danger' : 'mu-name' },
                    spent ? `⚠ ${row.name}` : row.name),
                  h('span', { className: 'mu-bar' },
                    h('i', {
                      className: fillClass(rowTone),
                      style: { width: `${row.value === null ? 0 : Math.max(2, Math.round(row.value.percent))}%` },
                    })),
                  h('span', { className: `mu-pct ${toneClass(rowTone)}`.trim() },
                    row.value === null ? '—' : `${Math.round(row.value.percent)}%`)),
                h('div', {
                  className: `mu-sub ${spent ? 'mu-t-danger' : ''}`.trim(),
                  title: clock === null ? undefined : `重置于 ${clock}`,
                }, reset))
            }),
        h(CostSection, { cost }),
        updateRow(update),
        h('div', { className: 'mu-foot' },
          h('span', null, age === null
            ? '—'
            : `${age < 60 ? `${age} 秒前` : `${Math.round(age / 60)} 分钟前`}`),
          h(PanelButton, { className: 'mu-btn', onClick: refresh }, '刷新')))))

    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'model-usage',
          order: 1,
        }, ModelUsageEntry))
        // Plugin manager: a badge beside the page title and a section with the
        // version facts and the update controls.
        ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
          name: 'plugins.detail.badge',
          id: 'model-usage-update',
          order: 10,
        }, UpdateBadge))
        ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
          name: 'plugins.detail.section',
          id: 'model-usage-update',
          order: 10,
        }, UpdateSection))
      },
    }
  },
})
