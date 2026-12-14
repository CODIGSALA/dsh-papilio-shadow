/**
 * dsh-papilio-shadow — client 侧（web）。
 *
 * 职责：把「记忆注入消息」在聊天流里折叠成一条可展开的横条。
 *   - 首轮快照（initial）/ 关键词命中（hit）/ 压缩后重注入（reinjection）
 *   - 注入消息在 v4 会话里是 kind=context 的节点，source.kind = plugin:dsh-papilio-shadow，
 *     元数据放在 source.sections 的 __meta__ 段（{ kind, ids }）。
 *
 * 实现方式与 meow-memory 0.32.5 一致：不动官方渲染（slot 覆盖是"整格替换"、
 * key=context 会吞掉压缩检查点等其它 context 节点），而是在 composer dock 挂一个
 * 隐藏哨兵，用 useChat 拿快照、MutationObserver 驱动 DOM 折叠。
 * 锚点只用稳定数据属性：data-chat-node-key / data-chat-flow-key / data-conversation-scroll。
 */
window.__ModuleLoader__.load({
  id: 'dsh-papilio-shadow',
  factory: (require) => {
    const React = require('react')
    const module = { exports: {} }

    const SOURCE_KIND = 'plugin:dsh-papilio-shadow'
    const META_SECTION = '__meta__'
    const STYLE_ID = 'dsh-papilio-shadow/style'
    const FOLDED_ATTR = 'data-dsh-papilio-folded'
    const ANCHOR_ATTR = 'data-dsh-papilio-anchor'
    const BAR_ATTR = 'data-dsh-papilio-bar'
    const BODY_ATTR = 'data-dsh-papilio-body'
    const DOCK_ATTR = 'data-dsh-papilio-dock'
    const DREAMED_ATTR = 'data-dsh-papilio-dreamed'
    const DREAMING_ATTR = 'data-dsh-papilio-dreaming'
    const SESSION_ROWS_SEL = 'div[role="treeitem"][class*="_sessionRow"]'
    const MOON_SVG =
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'

    const FIRST_MARKER = '===== 长期记忆 ====='
    const HIT_MARKER = '可能相关的记忆'
    const REINJECT_MARKER = '[papilio-reinject]'
    const DREAM_MARKER = '[papilio-dream]'

    const CSS_TEXT = [
      '[' + FOLDED_ATTR + '="true"] { display: none !important; }',
      '[' + ANCHOR_ATTR + '] { display: block; }',
      '[' + BAR_ATTR + '] {',
      '  display: block;',
      '  margin: 4px 0 4px auto;',
      '  max-width: 82%;',
      '  padding: 5px 12px;',
      '  font-size: 12px;',
      '  line-height: 1.6;',
      '  text-align: left;',
      '  cursor: pointer;',
      '  color: var(--dsw-alias-label-secondary, rgba(127,127,127,.9));',
      '  background: rgba(127,127,127,.07);',
      '  border: 1px solid rgba(127,127,127,.14);',
      '  border-radius: 999px;',
      '  font-family: inherit;',
      '  -webkit-tap-highlight-color: transparent;',
      '}',
      '[' + BAR_ATTR + ']:active { background: rgba(127,127,127,.14); }',
      '[' + BODY_ATTR + '] {',
      '  display: none;',
      '  margin: 2px 0 8px;',
      '  padding: 8px 10px;',
      '  font-size: 12px;',
      '  line-height: 1.7;',
      '  white-space: pre-wrap;',
      '  word-break: break-word;',
      '  color: var(--dsw-alias-label-secondary, rgba(190,190,190,.9));',
      '  background: rgba(127,127,127,.05);',
      '  border: 1px solid rgba(127,127,127,.12);',
      '  border-radius: 8px;',
      "  font-family: ui-monospace, 'Cascadia Code', Consolas, 'Courier New', monospace;",
      '}',
      '[' + DREAMED_ATTR + '], [' + DREAMING_ATTR + '] {',
      '  display: inline-flex;',
      '  flex: none;',
      '  align-items: center;',
      '  justify-content: center;',
      '  width: 10px;',
      '  height: 10px;',
      '  margin-right: 4px;',
      '}',
      '[' + DREAMED_ATTR + '] { color: #e9c46a; opacity: .9; }',
      '[' + DREAMING_ATTR + '] { color: #f2c14e; animation: dsh-mnemo-breathe 2.4s ease-in-out infinite; }',
      '@keyframes dsh-mnemo-breathe {',
      '  0%, 100% { color: #fff8e6; opacity: .55; }',
      '  50% { color: #f2c14e; opacity: 1; }',
      '}',
    ].join('\n')

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.dataset.plugin = 'dsh-papilio-shadow'
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
    }

    function blocksText(blocks) {
      if (!Array.isArray(blocks)) return ''
      return blocks
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
    }

    /** 注入消息的元数据：source.sections 里的 __meta__ 段。 */
    function metaOf(source) {
      const sections = source && source.sections
      if (!Array.isArray(sections)) return undefined
      const raw = sections.find((section) => section && section.name === META_SECTION)
      if (!raw || typeof raw.text !== 'string') return undefined
      try {
        return JSON.parse(raw.text)
      } catch {
        return undefined
      }
    }

    /** 文本兜底判据（老数据没有 __meta__ 时）。 */
    function kindFromText(text) {
      if (text.includes(DREAM_MARKER)) return 'dream'
      if (text.includes(FIRST_MARKER)) return 'first'
      if (text.includes(REINJECT_MARKER)) return 'reinj'
      if (text.startsWith(HIT_MARKER)) return 'hit'
      return undefined
    }

    // ── 诊断上报（client → POST /papilio-diag → host 落 tmp/mnemo-diag.log）──
    const reported = new Set()
    /** 每类事件的实际上报次数（去重之外再加一道闸，防止 MutationObserver 把日志刷爆）。 */
    const reportBudget = new Map()
    const REPORT_MAX_PER_EVENT = 40
    function report(event, data) {
      let key = event
      try {
        key = event + '|' + JSON.stringify(data === undefined ? null : data)
      } catch {
        /* 无法序列化时只按事件名去重 */
      }
      if (reported.has(key)) return
      const used = reportBudget.get(event) || 0
      if (used >= REPORT_MAX_PER_EVENT) return
      reportBudget.set(event, used + 1)
      reported.add(key)
      try {
        fetch('/papilio-diag', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event, data: data === undefined ? null : data, t: Date.now() }),
        }).catch(() => {})
      } catch {
        /* ignore */
      }
    }

    /** 诊断：汇总快照里 context 节点的 source 形态（找出为什么没匹配上）。 */
    function summarizeContexts(nodes) {
      const items = []
      let total = 0
      if (!nodes || typeof nodes.values !== 'function') return { total, items }
      for (const node of nodes.values()) {
        if (!node || node.kind !== 'context') continue
        total += 1
        if (items.length >= 8) continue
        const source = node.data && node.data.source
        items.push({
          key: node.key,
          sourceKind: source ? source.kind : null,
          form: source ? source.form : null,
          meta: !!(source && Array.isArray(source.sections) && source.sections.some((s) => s && s.name === META_SECTION)),
        })
      }
      return { total, items }
    }

    /**
     * 快照的遍历顺序：先 order，再用 nodes.values() 补齐 order 未覆盖的节点。
     * 注入消息不一定进 order（meow 的 chatKeyOrder 也是这么补的），只遍历 order 会漏。
     */
    function keyOrder(chat) {
      const keys = []
      const seen = new Set()
      const order = Array.isArray(chat.order) ? chat.order : []
      for (const key of order) {
        if (key === undefined || key === null) continue
        const text = String(key)
        if (seen.has(text)) continue
        seen.add(text)
        keys.push(text)
      }
      const store = chat.nodes
      if (!store || typeof store.values !== 'function') return keys
      const extra = []
      for (const node of store.values()) {
        if (!node) continue
        const raw = node.key !== undefined ? node.key : node.data && node.data.key
        if (raw === undefined || raw === null) continue
        const key = String(raw)
        if (seen.has(key)) continue
        seen.add(key)
        const seq = node.anchorSeq ?? (node.data && node.data.seq) ?? 0
        extra.push({ key, seq: typeof seq === 'number' ? seq : 0 })
      }
      extra.sort((a, b) => a.seq - b.seq)
      for (const item of extra) keys.push(item.key)
      return keys
    }

    /**
     * 从 chat 快照里找出全部注入消息。
     * @returns {Array<{id: string, kind: 'first'|'hit'|'reinj', text: string, size: number}>}
     */
    function computeGroups(chat) {
      if (!chat || !chat.nodes || typeof chat.nodes.get !== 'function') return []
      const groups = []
      for (const key of keyOrder(chat)) {
        let node
        try {
          node = chat.nodes.get(key)
        } catch {
          continue
        }
        if (!node || node.kind !== 'context') continue
        const data = node.data || {}
        const source = data.source
        if (!source || source.kind !== SOURCE_KIND) continue
        const text = blocksText(data.content)
        if (text === '') continue
        const meta = metaOf(source)
        const metaKind = meta && typeof meta.kind === 'string' ? meta.kind : undefined
        const kind =
          metaKind === 'dream'
            ? 'dream'
            : metaKind === 'hit'
              ? 'hit'
              : metaKind === 'reinjection'
                ? 'reinj'
                : metaKind === 'initial'
                  ? 'first'
                  : kindFromText(text) || 'first'
        groups.push({ id: String(key), kind, text, size: text.length })
      }
      return groups
    }

    function barLabel(group) {
      if (group.kind === 'dream') return '记忆整理窗口已到 · 点开看提示'
      const name = group.kind === 'hit' ? '关键词命中' : group.kind === 'reinj' ? '压缩后重注入' : '长期记忆'
      return '记忆已注入 · ' + name + '（' + group.size + ' 字符）'
    }

    function rowKeyOf(row) {
      return (
        row.getAttribute('data-chat-node-key') ||
        row.getAttribute('data-chat-flow-key') ||
        ''
      )
    }

    function findRow(root, id) {
      const inRoot = (scope) => {
        try {
          const direct = scope.querySelector('[data-chat-node-key="' + CSS.escape(id) + '"]')
          if (direct !== null) return direct
        } catch {
          /* 选择器异常时退回全量遍历 */
        }
        for (const row of Array.from(scope.querySelectorAll('[data-chat-node-key]'))) {
          if (row.getAttribute('data-chat-node-key') === id) return row
        }
        for (const row of Array.from(scope.querySelectorAll('[data-chat-flow-key]'))) {
          const key = row.getAttribute('data-chat-flow-key') || ''
          if (key === id || key.indexOf('"' + id + '"') >= 0) return row
        }
        return null
      }
      const hit = inRoot(root)
      if (hit !== null) return hit
      // 兜底：多列/多会话时 closest 可能落在不含该行的滚动容器里，退到整页找一次。
      if (typeof document !== 'undefined' && document !== root) return inRoot(document)
      return null
    }

    /** 建立 DOM 折叠视图（幂等 apply，MutationObserver 驱动）。 */
    function mountView(root, read, onToggle) {
      let disposed = false
      const apply = () => {
        if (disposed) return
        const state = read()
        const groups = state.groups
        const expanded = state.expanded
        const live = new Set(groups.map((group) => group.id))

        for (const anchor of Array.from(root.querySelectorAll('[' + ANCHOR_ATTR + ']'))) {
          if (!live.has(anchor.getAttribute(ANCHOR_ATTR) || '')) anchor.remove()
        }
        for (const row of Array.from(root.querySelectorAll('[' + FOLDED_ATTR + ']'))) {
          if (!live.has(rowKeyOf(row))) row.removeAttribute(FOLDED_ATTR)
        }

        let folded = 0
        const missing = []
        for (const group of groups) {
          const row = findRow(root, group.id)
          if (row === null || row.parentElement === null) {
            missing.push(group.id)
            continue
          }
          folded += 1
          row.setAttribute(FOLDED_ATTR, 'true')

          let anchor = root.querySelector('[' + ANCHOR_ATTR + '="' + CSS.escape(group.id) + '"]')
          if (anchor === null) {
            anchor = document.createElement('div')
            anchor.setAttribute(ANCHOR_ATTR, group.id)
            row.parentElement.insertBefore(anchor, row)
            const bar = document.createElement('button')
            bar.type = 'button'
            bar.setAttribute(BAR_ATTR, 'true')
            bar.addEventListener('click', () => {
              const target = anchor.getAttribute(ANCHOR_ATTR) || ''
              if (target !== '') onToggle(target)
            })
            anchor.appendChild(bar)
            const body = document.createElement('div')
            body.setAttribute(BODY_ATTR, 'true')
            anchor.appendChild(body)
          }

          const bar = anchor.querySelector(':scope > [' + BAR_ATTR + ']')
          const body = anchor.querySelector(':scope > [' + BODY_ATTR + ']')
          const open = expanded.has(group.id)
          const label = (open ? '▾ ' : '▸ ') + barLabel(group)
          if (bar !== null && bar.textContent !== label) bar.textContent = label
          if (body !== null) {
            if (open) {
              if (body.textContent !== group.text) body.textContent = group.text
              if (body.style.display !== 'block') body.style.display = 'block'
            } else if (body.style.display !== 'none') {
              body.style.display = 'none'
            }
          }
        }
        report('fold', { groups: groups.length, folded, missing: missing.slice(0, 4) })
      }

      let timer = 0
      const observer = new MutationObserver(() => {
        window.clearTimeout(timer)
        timer = window.setTimeout(apply, 80)
      })
      observer.observe(root, { childList: true, subtree: true, characterData: true })
      apply()

      return {
        apply,
        dispose: () => {
          disposed = true
          window.clearTimeout(timer)
          observer.disconnect()
          for (const anchor of Array.from(root.querySelectorAll('[' + ANCHOR_ATTR + ']'))) anchor.remove()
          for (const row of Array.from(root.querySelectorAll('[' + FOLDED_ATTR + ']'))) row.removeAttribute(FOLDED_ATTR)
        },
      }
    }

    // ── 会话列表 dream 状态图标（月牙 = 整理过且之后没新活动；呼吸灯 = 正在整理）──
    // 独立于 slots：即使折叠横条那条链路出问题，图标也能自己跑。
    const FIBER_KEY_RE = /^__reactFiber\$/

    /** 会话行的 session id 藏在 React fiber key 里（DOM 上没暴露），往上 8 层找第一个非空 key。 */
    function readSessionId(row) {
      let fiber = null
      for (const key of Object.keys(row)) {
        if (FIBER_KEY_RE.test(key)) {
          fiber = row[key]
          break
        }
      }
      let cur = fiber
      for (let depth = 0; depth < 8 && cur !== null && cur !== undefined; depth++) {
        if (typeof cur.key === 'string' && cur.key.length > 0) return cur.key
        cur = cur.return
      }
      return null
    }

    function attrForState(state) {
      if (state === 'dreaming') return DREAMING_ATTR
      if (state === 'dreamed') return DREAMED_ATTR
      return null
    }

    function makeMoonIcon(state) {
      const icon = document.createElement('span')
      const attr = attrForState(state)
      if (attr !== null) icon.setAttribute(attr, 'true')
      icon.setAttribute('aria-hidden', 'true')
      icon.innerHTML = MOON_SVG
      return icon
    }

    const ANY_MOON_SEL = '[' + DREAMED_ATTR + '], [' + DREAMING_ATTR + ']'

    /** 幂等重放：把每个会话行的图标对齐到期望状态；不该有的清掉。 */
    function applyDreamIcons(states, rows) {
      const list = rows || (typeof document !== 'undefined' ? document.querySelectorAll(SESSION_ROWS_SEL) : [])
      let painted = 0
      for (const row of Array.from(list)) {
        const id = readSessionId(row)
        const state = id === null ? undefined : states.get(id)
        const wantAttr = attrForState(state)
        const slot = row.querySelector('[class$="_slot"]')
        if (slot !== null) {
          const cur = slot.querySelector(ANY_MOON_SEL)
          const consistent = cur !== null && wantAttr !== null && cur.getAttribute(wantAttr) === 'true'
          if (state !== undefined && !consistent) {
            if (cur !== null) cur.remove()
            slot.insertBefore(makeMoonIcon(state), slot.firstChild)
            painted += 1
          } else if (state === undefined && cur !== null) {
            cur.remove()
          }
        } else {
          const cur = row.querySelector(ANY_MOON_SEL)
          const consistent = cur !== null && wantAttr !== null && cur.getAttribute(wantAttr) === 'true'
          if (state !== undefined && !consistent) {
            if (cur !== null) cur.remove()
            const icon = makeMoonIcon(state)
            icon.setAttribute('data-dsh-papilio-inline-icon', 'true')
            row.insertBefore(icon, row.firstChild)
            painted += 1
          } else if (state === undefined && cur !== null) {
            cur.remove()
          }
        }
      }
      return painted
    }

    /** 启动图标管理器（幂等）：拉一次快照 + 60s 轮询 + 会话列表变化时重放。 */
    function startDreamIcons() {
      if (typeof window === 'undefined' || typeof document === 'undefined') return null
      if (window.__dshPapilioDreamIcons) return window.__dshPapilioDreamIcons
      const states = new Map()
      let timer = 0
      let observer = null
      let replayTimer = 0
      let disposed = false

      const replay = () => {
        if (disposed) return
        try {
          applyDreamIcons(states)
        } catch { /* 图标失败不影响其它功能 */ }
      }

      const refresh = async () => {
        if (disposed) return
        try {
          const response = await fetch('/papilio-local/dreamed-sessions', { cache: 'no-store' })
          if (response && response.ok) {
            const data = await response.json()
            states.clear()
            if (Array.isArray(data?.sessionIds)) for (const id of data.sessionIds) if (typeof id === 'string') states.set(id, 'dreamed')
            if (Array.isArray(data?.dreamingIds)) for (const id of data.dreamingIds) if (typeof id === 'string') states.set(id, 'dreaming')
            report('dream-icons', { dreamed: data?.sessionIds?.length ?? 0, dreaming: data?.dreamingIds?.length ?? 0 })
          }
        } catch { /* 拿不到就保持现状 */ }
        replay()
      }

      const scheduleReplay = () => {
        if (disposed) return
        window.clearTimeout(replayTimer)
        replayTimer = window.setTimeout(() => {
          replay()
        }, 250)
      }

      const onVisible = () => {
        if (document.visibilityState === 'visible') void refresh()
      }

      try {
        observer = new MutationObserver(scheduleReplay)
        if (document.body) observer.observe(document.body, { childList: true, subtree: true })
      } catch { /* 无 body 时只靠轮询 */ }

      timer = window.setInterval(() => {
        if (document.visibilityState === 'hidden') return
        void refresh()
      }, 60000)

      try { if (typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVisible) } catch { /* ignore */ }
      void refresh()

      const api = {
        refresh,
        replay,
        states,
        dispose: () => {
          disposed = true
          window.clearInterval(timer)
          window.clearTimeout(replayTimer)
          if (observer !== null) observer.disconnect()
          try { document.removeEventListener('visibilitychange', onVisible) } catch { /* ignore */ }
          window.__dshPapilioDreamIcons = null
        },
      }
      window.__dshPapilioDreamIcons = api
      return api
    }

    /** composer dock 里的隐藏哨兵：取 chat 快照的 order/nodes（selector 保证引用稳定）、挂 DOM 视图。 */
    function Dock(props) {
      const sentinelRef = React.useRef(null)
      const viewRef = React.useRef(null)
      const [expanded, setExpanded] = React.useState(() => new Set())

      // composer.dock 是 session scope；useChat 由 ui-chat 在该 scope 注册（hooks: ["chat"]）。
      // 用 selector 取 order / nodes 两个稳定切片，不要把整个 snapshot 读出来——否则每次渲染
      // 都是新对象，useSyncExternalStore 会报快照不稳定并可能死循环。
      const useChat = props && typeof props.useChat === 'function' ? props.useChat : null
      const order = useChat === null ? undefined : useChat((state) => (state ? state.order : undefined))
      const nodes = useChat === null ? undefined : useChat((state) => (state ? state.nodes : undefined))
      const groups = React.useMemo(() => computeGroups({ order, nodes }), [order, nodes])
      const latest = React.useRef({ groups, expanded })
      latest.current = { groups, expanded }

      React.useLayoutEffect(() => {
        const host = sentinelRef.current
        let root = host && typeof host.closest === 'function' ? host.closest('[data-conversation-scroll]') : null
        if (!root && typeof document !== 'undefined') {
          root = document.querySelector('[data-conversation-scroll]')
        }
        if (!root) return undefined
        const view = mountView(root, () => latest.current, (id) => {
          setExpanded((prev) => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
          })
        })
        viewRef.current = view
        return () => {
          viewRef.current = null
          view.dispose()
        }
      }, [])

      React.useLayoutEffect(() => {
        if (viewRef.current !== null) viewRef.current.apply()
      })

      React.useEffect(() => {
        report('dock', {
          hasUseChat: useChat !== null,
          groups: groups.length,
          order: Array.isArray(order) ? order.length : null,
          contexts: summarizeContexts(nodes),
        })
      }, [groups, useChat, order, nodes])

      return React.createElement('span', {
        ref: sentinelRef,
        [DOCK_ATTR]: '1',
        style: { display: 'none' },
      })
    }


    // ── 设置页：梦蝶记忆开关（2026-11-11）────────────────────────────────
    const SETTINGS_ID = 'papilio-shadow'
    const CONFIG_URL = '/papilio-shadow/config'

    function PapilioSettings() {
      const [state, setState] = React.useState({ loading: true, config: null, error: null, busy: null })
      const load = React.useCallback(async () => {
        try {
          const r = await fetch(CONFIG_URL, { cache: 'no-store' })
          if (!r.ok) throw new Error(`配置接口不可用（HTTP ${r.status}）`)
          const p = await r.json()
          if (!p || p.ok !== true) throw new Error((p && p.error) || '读取配置失败')
          setState({ loading: false, config: p.config, error: null, busy: null })
        } catch (e) {
          setState({ loading: false, config: null, error: String((e && e.message) || e), busy: null })
        }
      }, [])
      React.useEffect(() => { void load() }, [load])
      const save = React.useCallback(async (patch) => {
        setState((cur) => ({ ...cur, busy: Object.keys(patch)[0] }))
        try {
          const r = await fetch(CONFIG_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!r.ok) throw new Error(`配置接口不可用（HTTP ${r.status}）`)
          const p = await r.json()
          if (!p || p.ok !== true) throw new Error((p && p.error) || '保存失败')
          setState({ loading: false, config: p.config, error: null, busy: null })
        } catch (e) {
          setState((cur) => ({ ...cur, busy: null, error: String((e && e.message) || e) }))
        }
      }, [])

      if (state.loading) return React.createElement('div', { style: { padding: '12px 4px', opacity: 0.7 } }, '读取配置中…')
      if (!state.config) {
        return React.createElement('div', { style: { padding: '12px 4px' } }, [
          React.createElement('div', { key: 'e', style: { color: '#d33' } }, state.error || '配置不可用'),
          React.createElement('button', { key: 'r', onClick: load, style: { marginTop: 8 } }, '重试'),
        ])
      }
      const cfg = state.config
      const rowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '9px 0', borderBottom: '1px solid rgba(127,127,127,.18)' }
      const labelStyle = { display: 'flex', flexDirection: 'column', gap: 2 }
      const titleStyle = { fontSize: 13 }
      const descStyle = { fontSize: 11, opacity: 0.6 }
      const item = (key, title, desc, control) => React.createElement('div', { key, style: rowStyle }, [
        React.createElement('div', { key: 'l', style: labelStyle }, [
          React.createElement('span', { key: 't', style: titleStyle }, title),
          desc ? React.createElement('span', { key: 'd', style: descStyle }, desc) : null,
        ]),
        React.createElement('div', { key: 'c' }, control),
      ])
      const toggle = (key, title, desc) => item(key, title, desc,
        React.createElement('input', {
          type: 'checkbox',
          checked: !!cfg[key],
          disabled: state.busy === key,
          onChange: (e) => void save({ [key]: e.target.checked }),
        }))
      const pick = (key, title, desc, options) => item(key, title, desc,
        React.createElement('select', {
          value: String(cfg[key]),
          disabled: state.busy === key,
          onChange: (e) => void save({ [key]: Number(e.target.value) }),
          style: { padding: '3px 6px', borderRadius: 6 },
        }, options.map((v) => React.createElement('option', { key: v, value: String(v) }, String(v)))))

      return React.createElement('div', { style: { padding: '4px 0 16px' } }, [
        React.createElement('div', { key: 'h', style: { fontSize: 12, opacity: 0.6, marginBottom: 6 } },
          `梦蝶 · Papilio Shadow Lite${state.busy ? ' · 保存中…' : ''}`),
        toggle('writeOnly', '只写不读', '照常记录与整理，但不往对话里注入记忆'),
        toggle('quiet', '短指令静默', '很短且没关键词命中的消息不注入'),
        pick('hitTopK', '每轮注入条数', '三车道共享这个名额', [2, 3, 4]),
        pick('budgetChars', '每轮字数预算', '超预算的整条丢弃，不截断半句', [900, 1200, 1600]),
        toggle('compressInjection', '老化压缩', '久没被想起的低重要度记忆注入时先压短'),
        toggle('gapHint', '缺口提示', '本轮没命中时给模型一行提示'),
        toggle('recentSection', '首轮接续', '新窗口第一轮带上最近更新过的条目，接上前一晚的话头'),
        pick('recentLines', '接续条数', '「最近更新」最多放几条（topic 优先）', [3, 6, 9]),
        pick('recentWindowHours', '接续时间窗(小时)', '只看这么久之内更新过的条目', [24, 48, 72, 168]),
        toggle('audit', '注入审计', '记录每次选了什么、为什么（存在 papilio.db）'),
        state.error ? React.createElement('div', { key: 'err', style: { color: '#d33', marginTop: 8, fontSize: 12 } }, state.error) : null,
        React.createElement('div', { key: 'f', style: { marginTop: 12, fontSize: 11, opacity: 0.55 } },
          '改完立即生效，不用重启。数据库位置见 memory_home。'),
        React.createElement('div', { key: 'divider', style: { margin: '16px 0 8px', borderTop: '1px solid rgba(127,127,127,.18)' } }),
        React.createElement('div', { key: 'st', style: { fontSize: 13, marginBottom: 4 } }, '记忆星图'),
        React.createElement('div', { key: 'sd', style: { fontSize: 11, opacity: 0.6, marginBottom: 6 } },
          '点节点看它连了谁；空白处取消。'),
        React.createElement(PapilioStar, { key: 'star', compact: true }),
      ])
    }


    // ── F2 记忆星图（数据面来自 host 的 /papilio-shadow/graph）─────
    const GRAPH_URL = '/papilio-shadow/graph'
    const LEVEL_COLOR = { soul: '#f0b', user: '#4da3ff', rules: '#ffb020', project: '#39d98a', fact: '#9aa0a6', lesson: '#c084fc', topic: '#5ad1c8' }

    function PapilioStar({ compact = false } = {}) {
      const [state, setState] = React.useState({ loading: true, data: null, error: null, selected: null, dragging: false, view: { k: 1, x: 0, y: 0 } })
      const svgRef = React.useRef(null)
      const drag = React.useRef({ active: false, moved: 0, sx: 0, sy: 0, vx: 0, vy: 0, suppress: false })
      const gesture = React.useRef({ mode: null, dist: 0, k: 1, x: 0, y: 0, sx: 0, sy: 0, vx: 0, vy: 0, moved: 0 })
      const suppressClick = React.useRef(false)
      const wheelGuard = React.useRef(0)
      const W = 820
      const H = compact ? 360 : 520
      const cx = W / 2
      const cy = H / 2

      const load = React.useCallback(async () => {
        setState((cur) => ({ ...cur, loading: true, error: null }))
        try {
          const r = await fetch(GRAPH_URL + '?max=600', { cache: 'no-store' })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          const p = await r.json()
          if (!p || p.ok !== true) throw new Error((p && p.error) || '读取失败')
          setState((cur) => ({ ...cur, loading: false, data: p, error: null, selected: null }))
        } catch (e) {
          setState((cur) => ({ ...cur, loading: false, data: null, error: String((e && e.message) || e), selected: null }))
        }
      }, [])
      React.useEffect(() => { void load() }, [load])

      const applyZoom = (deltaY) => {
        setState((cur) => {
          const oldK = (cur.view && cur.view.k) || 1
          const nextK = Math.min(6, Math.max(0.5, oldK * (deltaY < 0 ? 1.12 : 0.89)))
          const ratio = nextK / oldK
          return { ...cur, view: { k: nextK, x: cx - (cx - cur.view.x) * ratio, y: cy - (cy - cur.view.y) * ratio } }
        })
      }
      React.useEffect(() => {
        const el = svgRef.current
        if (!el) return undefined
        const onWheelNative = (ev) => { ev.preventDefault(); wheelGuard.current = Date.now(); applyZoom(ev.deltaY) }
        el.addEventListener('wheel', onWheelNative, { passive: false })
        return () => el.removeEventListener('wheel', onWheelNative)
      }, [state.data])

      if (state.loading && !state.data) return React.createElement('div', { style: { padding: '10px 4px', opacity: 0.7, fontSize: 12 } }, '算图中…')
      if (!state.data) {
        return React.createElement('div', { style: { padding: '10px 4px' } }, [
          React.createElement('div', { key: 'e', style: { color: '#d33', fontSize: 12 } }, state.error || '星图不可用'),
          React.createElement('button', { key: 'r', onClick: load, style: { marginTop: 8 } }, '重试'),
        ])
      }

      const d = state.data
      const view = state.view || { k: 1, x: 0, y: 0 }
      const sel = state.selected
      const nodes = d.nodes || []
      const edges = d.edges || []

      // 螺旋星云布点（PC 版布局）
      const hashOf = (value) => {
        let h = 2166136261
        const s = String(value)
        for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
        return (h >>> 0) / 4294967296
      }
      const pos = new Map()
      const total = nodes.length
      const arms = 3
      const turns = 2.4
      const R = Math.min(W * 0.92, H) * 0.46
      nodes.forEach((n, idx) => {
        const t = total > 1 ? idx / (total - 1) : 0
        const arm = idx % arms
        const theta = t * turns * Math.PI * 2 + (arm * Math.PI * 2) / arms
        const radius = 26 + t * (R - 26)
        const jx = (hashOf(n.id) - 0.5) * 18
        const jy = (hashOf('y:' + n.id) - 0.5) * 18
        pos.set(n.id, [cx + Math.cos(theta) * radius * 1.28 + jx, cy + Math.sin(theta) * radius * 0.82 + jy])
      })

      const nb = new Map()
      for (const e of edges) {
        if (!nb.has(e.from)) nb.set(e.from, new Set())
        if (!nb.has(e.to)) nb.set(e.to, new Set())
        nb.get(e.from).add(e.to)
        nb.get(e.to).add(e.from)
      }
      const selNb = sel && nb.has(sel) ? nb.get(sel) : new Set()
      const edgeEls = edges.slice(0, 1500).map((e, i) => {
        const a = pos.get(e.from)
        const b = pos.get(e.to)
        if (!a || !b) return null
        const hot = sel && (e.from === sel || e.to === sel)
        return React.createElement('line', {
          key: 'l' + i, x1: a[0], y1: a[1], x2: b[0], y2: b[1],
          stroke: hot ? 'rgba(255,255,255,.85)' : e.kind === 'supersedes' ? 'rgba(255,120,120,.42)' : e.kind === 'contradicts' ? 'rgba(255,200,60,.5)' : 'rgba(140,180,255,.3)',
          strokeWidth: hot ? 1.6 : 0.8, pointerEvents: 'none',
        })
      })
      const nodeEls = nodes.map((n) => {
        const p2 = pos.get(n.id)
        if (!p2) return null
        const isSel = n.id === sel
        const isNb = selNb.has(n.id)
        const deg = Number(n.degree) || 0
        const rr = Math.min(7, 1.8 + deg * 0.7) + (isSel ? 3 : 0)
        return React.createElement('circle', {
          key: n.id, cx: p2[0], cy: p2[1], r: rr,
          fill: LEVEL_COLOR[n.level] || '#888',
          opacity: sel ? (isSel || isNb ? 1 : 0.28) : ((Number(n.importance) || 1) >= 3 ? 0.95 : 0.62),
          stroke: isSel ? '#fff' : (isNb ? 'rgba(255,255,255,.7)' : 'none'),
          strokeWidth: isSel ? 2 : (isNb ? 1 : 0),
          style: { cursor: 'pointer' },
          onClick: () => {
            if (suppressClick.current) { suppressClick.current = false; return }
            setState((cur) => ({ ...cur, selected: cur.selected === n.id ? null : n.id }))
          },
        })
      })
      const selNode = sel ? nodes.find((n) => n.id === sel) || null : null
      const info = selNode
        ? React.createElement('div', { key: 'info', style: { marginTop: 8, padding: '8px 10px', background: 'rgba(127,127,127,.12)', borderRadius: 8, fontSize: 12 } }, [
          React.createElement('div', { key: 'a', style: { fontWeight: 600 } }, `${selNode.level} · ${selNode.project || '全局'} · 度 ${selNode.degree || 0}`),
          React.createElement('div', { key: 'b', style: { opacity: 0.8, marginTop: 3 } }, selNode.label || String(selNode.id).slice(0, 12)),
          React.createElement('div', { key: 'c', style: { opacity: 0.55, marginTop: 4, fontSize: 11 } }, `id ${String(selNode.id).slice(0, 8)} · 邻居 ${selNb.size} · 点空白取消`),
        ])
        : null

      return React.createElement('div', { style: { padding: compact ? '2px 0 8px' : '4px 0 16px' } }, [
        React.createElement('div', { key: 'h', style: { fontSize: 12, opacity: 0.65, marginBottom: 6 } },
          `节点 ${d.nodeCount ?? nodes.length} · 边 ${d.edgeCount ?? edges.length} · 最大度 ${(d.degree && (d.degree.maxDegree ?? d.degree.max)) ?? '?'}`),
        nodes.length === 0
          ? React.createElement('div', { key: 'empty', style: { fontSize: 12, color: '#d99a4f', marginBottom: 6 } }, '图是空的：先跑 memory_weave(confirm=true) 织图')
          : null,
        React.createElement('svg', {
          key: 's', ref: svgRef, width: '100%', height: H, viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet',
          style: { background: 'rgba(127,127,127,.06)', borderRadius: 10, touchAction: 'none', display: 'block', cursor: 'grab' },
          onMouseDown: (ev) => {
            if (ev.button !== 0) return
            drag.current = { active: true, moved: 0, sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y, suppress: false }
          },
          onMouseMove: (ev) => {
            const g = drag.current
            if (!g.active) return
            const dx = ev.clientX - g.sx
            const dy = ev.clientY - g.sy
            g.moved = Math.abs(dx) + Math.abs(dy)
            if (g.moved > 4) g.suppress = true
            setState((cur) => ({ ...cur, view: { k: cur.view.k, x: g.vx + dx, y: g.vy + dy } }))
          },
          onMouseUp: () => {
            const g = drag.current
            if (g.moved > 4) suppressClick.current = true
            g.active = false
          },
          onMouseLeave: () => { drag.current.active = false },
          onWheel: (ev) => {
            if (Date.now() - wheelGuard.current < 80) return
            applyZoom(ev.deltaY)
          },
          onClick: (e) => {
            if (suppressClick.current) { suppressClick.current = false; return }
            if (e.target === e.currentTarget) setState((cur) => ({ ...cur, selected: null }))
          },
          onTouchStart: (e) => {
            const g = gesture.current
            if (e.touches.length === 2) {
              const [a, b] = e.touches
              g.mode = 'pinch'
              g.dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
              g.k = view.k; g.x = view.x; g.y = view.y; g.moved = 0
            } else if (e.touches.length === 1) {
              const t = e.touches[0]
              g.mode = 'pan'; g.sx = t.clientX; g.sy = t.clientY
              g.vx = view.x; g.vy = view.y; g.moved = 0
            }
          },
          onTouchMove: (e) => {
            const g = gesture.current
            if (e.touches.length === 2 && g.mode === 'pinch' && g.dist) {
              const [a, b] = e.touches
              const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1
              const k = Math.min(6, Math.max(0.5, g.k * (dist / g.dist)))
              const ratio = k / g.k
              setState((cur) => ({ ...cur, view: { k, x: cx - (cx - g.x) * ratio, y: cy - (cy - g.y) * ratio } }))
              if (typeof e.preventDefault === 'function') e.preventDefault()
            } else if (e.touches.length === 1 && g.mode === 'pan') {
              const t = e.touches[0]
              const dx = t.clientX - g.sx
              const dy = t.clientY - g.sy
              g.moved = Math.abs(dx) + Math.abs(dy)
              if (g.moved > 4) suppressClick.current = true
              setState((cur) => ({ ...cur, view: { k: cur.view.k, x: g.vx + dx, y: g.vy + dy } }))
              if (typeof e.preventDefault === 'function') e.preventDefault()
            }
          },
          onTouchEnd: () => {
            if (gesture.current.moved > 8) suppressClick.current = true
            gesture.current.mode = null
            gesture.current.dist = 0
          },
        }, React.createElement('g', { key: 'g', transform: `translate(${view.x} ${view.y}) scale(${view.k})` },
          edgeEls.filter(Boolean).concat(nodeEls.filter(Boolean)))),
        info,
        React.createElement('div', { key: 'lg', style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8, fontSize: 11, opacity: 0.7 } },
          Object.entries(LEVEL_COLOR).map(([k, c]) =>
            React.createElement('span', { key: k, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, [
              React.createElement('i', { key: 'i', style: { width: 8, height: 8, borderRadius: 4, background: c, display: 'inline-block' } }),
              k,
            ]))),
        React.createElement('div', { key: 'ctl', style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' } }, [
          React.createElement('button', { key: 'r', onClick: load, style: { padding: '3px 9px', borderRadius: 999, border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 } }, '重新算图'),
          React.createElement('button', { key: 'z', style: { padding: '3px 9px', borderRadius: 999, border: '1px solid rgba(127,127,127,.3)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 11 }, onClick: () => setState((cur) => ({ ...cur, view: { k: 1, x: 0, y: 0 } })) }, '重置视图'),
          React.createElement('span', { key: 't', style: { fontSize: 11, opacity: 0.55 } }, '缩放 ' + (view.k || 1).toFixed(1) + '× · 滚轮/双指缩放'),
        ]),
      ])
    }

    function apply(ctx) {
      report('apply-start', { hasCtx: !!ctx })
      try {
        ensureStyle()
      } catch (error) {
        window.__dshPapilioLastError = 'ensureStyle: ' + String(error)
      }

      // dream 图标不依赖 slots，先自己起（折叠横条那条链路出问题也不影响它）
      let dreamIcons = null
      try {
        dreamIcons = startDreamIcons()
      } catch (error) {
        window.__dshPapilioLastError = 'dreamIcons: ' + String(error)
      }

      try {
        if (!ctx) return undefined
        let slots = ctx.slots
        if ((slots === undefined || slots === null) && typeof ctx.get === 'function') {
          try {
            slots = ctx.get('slots')
          } catch {
            slots = undefined
          }
        }
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
          window.__dshPapilioLastError = 'slots 不可用'
          report('slots-missing', { hasSlots: !!slots })
          return undefined
        }
        try {
          slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: SETTINGS_ID,
            order: 55,
            label: '梦蝶记忆',
          }, PapilioSettings))
        } catch (e) {
          window.__dshPapilioSettingsError = String((e && e.message) || e)
        }
        const dispose = slots.inject('conversation.composer.dock', () =>
          slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-papilio-shadow',
              order: 90,
            },
            Dock,
          ),
        )
        window.__dshPapilioRegistered = true
        report('registered')
        return () => {
          try {
            dispose()
          } catch {
            /* ignore */
          }
          try {
            if (dreamIcons !== null) dreamIcons.dispose()
          } catch {
            /* ignore */
          }
        }
      } catch (error) {
        window.__dshPapilioLastError = 'apply: ' + String(error)
        report('apply-error', { message: String((error && error.message) || error) })
        try {
          console.warn('[dsh-papilio-shadow] client 装配失败：', error)
        } catch {
          /* ignore */
        }
        return undefined
      }
    }

    module.exports.name = 'dsh-papilio-shadow'
    module.exports.inject = ['slots']
    module.exports.apply = apply
    module.exports.PapilioSettings = PapilioSettings
    module.exports.PapilioStar = PapilioStar
    module.exports.__test = { computeGroups, metaOf, blocksText, kindFromText, barLabel, keyOrder, summarizeContexts, applyDreamIcons, readSessionId, startDreamIcons }

    return module.exports
  },
})
