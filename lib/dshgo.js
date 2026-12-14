// dsh-go 原生面板：梦蝶记忆的「设置」+「记忆星图」，合并进 dsh-papilio-shadow 本体。
// 设置读写同一份 ${DSH_HOME}/papilio-shadow-config.json（与 host 的 /papilio-shadow/config 等价）；
// 星图复用插件的 store/graph 数据面，按 dsh-go 能画的组件重新表达（原生画不了旧家那张 SVG 力导向图）。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { getStore, LEVELS } from './store.js'
import { loadEdges, degreeStats, exportGraph } from './graph.js'
import { ensureSelfSchema } from './self.js'

// 与 index.js 的 CONFIG_KEYS 保持一致（仅这些键会被写入）。
const CONFIG_KEYS = [
  'hitTopK', 'budgetChars', 'normalMinKwHits', 'correctedPenalty', 'minCoverage', 'minQueryLen',
  'quietMaxKwHits', 'writeOnly', 'audit', 'gapHint', 'compressInjection', 'dynamics',
  'recentSection', 'recentLines', 'recentWindowHours', 'recentMaxChars',
]

function configPath() {
  const base = process.env.DSH_HOME || ((process.env.HOME || '') + '/.dsh')
  const next = `${base}/papilio-shadow-config.json`
  const legacy = `${base}/papilio-shadow-lite-config.json`
  try {
    if (!existsSync(next) && existsSync(legacy)) return legacy
  } catch { /* ignore */ }
  return next
}

function readRaw() {
  try {
    const v = JSON.parse(readFileSync(configPath(), 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb)
const clampInt = (v, min, max, fb) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return fb
  return Math.min(max, Math.max(min, Math.round(n)))
}

// 当前「生效值」（默认值 + 文件覆盖），口径与 index.js 的 resolveConfig 一致（仅设置页暴露项）。
function readEffective() {
  const r = readRaw()
  return {
    writeOnly: r.writeOnly === true,
    quiet: num(r.quietMaxKwHits, 1) >= 1,
    hitTopK: num(r.hitTopK, 3),
    budgetChars: num(r.budgetChars, 1200),
    compressInjection: r.compressInjection !== false,
    gapHint: r.gapHint !== false,
    recentSection: r.recentSection !== false,
    recentLines: num(r.recentLines, 6),
    recentWindowHours: num(r.recentWindowHours, 48),
    audit: r.audit !== false,
  }
}

// 保存：只写本插件管理的键，保留文件里其它键；写回后 papilio 的 pre-step 会按 mtime 热重载。
function saveConfig(values) {
  const v = values || {}
  const cur = readEffective()
  const get = (k, fb) => (v[`data.form.${k}`] === undefined ? fb : v[`data.form.${k}`])
  const raw = readRaw()
  const set = (k, val) => { if (CONFIG_KEYS.includes(k)) raw[k] = val }
  set('writeOnly', !!get('writeOnly', cur.writeOnly))
  set('quietMaxKwHits', get('quiet', cur.quiet) ? 1 : 0)
  set('hitTopK', clampInt(get('hitTopK', cur.hitTopK), 1, 5, 3))
  set('budgetChars', clampInt(get('budgetChars', cur.budgetChars), 300, 4000, 1200))
  set('compressInjection', !!get('compressInjection', cur.compressInjection))
  set('gapHint', !!get('gapHint', cur.gapHint))
  set('recentSection', !!get('recentSection', cur.recentSection))
  set('recentLines', clampInt(get('recentLines', cur.recentLines), 0, 12, 6))
  set('recentWindowHours', clampInt(get('recentWindowHours', cur.recentWindowHours), 1, 168, 48))
  set('audit', !!get('audit', cur.audit))
  try {
    writeFileSync(configPath(), JSON.stringify(raw, null, 2), 'utf8')
    return null
  } catch {
    return '没能写入配置文件'
  }
}

// 星图数据：与 host 的 /papilio-shadow/graph 同源（getStore + loadEdges + exportGraph）。
function pickWorkspace(dir) {
  if (isAbsolute(dir)) return '/'
  const cands = [process.env.DSH_WORKSPACE, process.cwd(), process.cwd()].filter(Boolean)
  for (const w of cands) {
    try { if (existsSync(join(w, dir, 'memory.db'))) return w } catch { /* ignore */ }
  }
  return process.cwd()
}

function graphData(dir) {
  try {
    const workspace = pickWorkspace(dir)
    const store = getStore(workspace, dir)
    try { ensureSelfSchema(store.db) } catch { /* ignore */ }
    const rows = []
    for (const lv of LEVELS) {
      try { rows.push(...store.list(lv, { status: 'active' })) } catch { /* ignore */ }
    }
    const { edges } = loadEdges(store)
    const data = exportGraph(rows, edges, { maxNodes: 1500 })
    const { adj } = loadEdges(store)
    const stats = degreeStats(adj)
    const lc = {}
    for (const lv of LEVELS) lc[lv] = 0
    for (const r of rows) if (lc[r.level] !== undefined) lc[r.level]++
    const top = [...(data.nodes || [])]
      .sort((a, b) => (Number(b.degree) || 0) - (Number(a.degree) || 0))
      .slice(0, 8)
      .map((n) => ({ label: n.label || String(n.id).slice(0, 8), level: n.level, degree: Number(n.degree) || 0, importance: Number(n.importance) || 1 }))
    return {
      ok: true,
      nodeCount: data.nodeCount ?? (data.nodes || []).length,
      edgeCount: data.edgeCount ?? (data.edges || []).length,
      maxDegree: stats.maxDegree || 0,
      levels: lc,
      top,
      totalActive: rows.length,
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

const pick = (caps, zh, en) => (String(caps?.locale ?? '').startsWith('en') ? en : zh)

const FIELDS = [
  { key: 'writeOnly', mode: 'toggle', zh: '只写不读', en: 'Write only' },
  { key: 'quiet', mode: 'toggle', zh: '短指令静默', en: 'Quiet on short input' },
  { key: 'hitTopK', mode: 'seg', zh: '每轮注入条数', en: 'Inject per turn', options: [2, 3, 4] },
  { key: 'budgetChars', mode: 'seg', zh: '每轮字数预算', en: 'Char budget', options: [900, 1200, 1600] },
  { key: 'compressInjection', mode: 'toggle', zh: '老化压缩', en: 'Age compression' },
  { key: 'gapHint', mode: 'toggle', zh: '缺口提示', en: 'Gap hint' },
  { key: 'recentSection', mode: 'toggle', zh: '首轮接续', en: 'First-turn recall' },
  { key: 'recentLines', mode: 'seg', zh: '接续条数', en: 'Recall count', options: [3, 6, 9] },
  { key: 'recentWindowHours', mode: 'select', zh: '接续时间窗(小时)', en: 'Recall window (h)', options: [24, 48, 72, 168] },
  { key: 'audit', mode: 'toggle', zh: '注入审计', en: 'Injection audit' },
]

const V2_COMPONENTS = ['tabs', 'form', 'toggle', 'segmented', 'select', 'text', 'metric', 'chart', 'list', 'callout', 'keyValue', 'actions']

function supportsV2(caps) {
  const c = caps?.components
  if (!Array.isArray(c)) return false
  return V2_COMPONENTS.every((n) => c.includes(n))
}

function panelData() {
  const e = readEffective()
  const form = {}
  for (const f of FIELDS) form[f.key] = f.mode === 'toggle' ? !!e[f.key] : String(e[f.key])
  return { form }
}

function settingsChildren(caps) {
  const children = FIELDS.map((f) => {
    if (f.mode === 'toggle') return { type: 'toggle', label: pick(caps, f.zh, f.en), bind: `data.form.${f.key}` }
    if (f.mode === 'segmented') return { type: 'segmented', label: pick(caps, f.zh, f.en), bind: `data.form.${f.key}`, options: f.options.map((v) => ({ label: String(v), value: String(v) })) }
    return { type: 'select', label: pick(caps, f.zh, f.en), bind: `data.form.${f.key}`, options: f.options.map((v) => ({ label: String(v), value: String(v) })) }
  })
  children.push({ type: 'text', text: pick(caps, '改完点保存，下一轮对话生效（不用重启）。', 'Save, then it applies from the next turn (no restart).'), tone: 'muted' })
  return [{ type: 'form', label: pick(caps, '记忆设置', 'Memory settings'), submit: 'save', submitLabel: pick(caps, '保存设置', 'Save'), children }]
}

function starChildren(caps, star) {
  if (!star || !star.ok) {
    return [
      { type: 'callout', tone: 'bad', text: pick(caps, '读取星图失败：', 'Failed to read the graph: ') + (star?.error || '?') },
      { type: 'actions', items: [{ label: pick(caps, '重试', 'Retry'), action: 'refreshStar' }] },
    ]
  }
  const lvOrder = LEVELS.filter((lv) => (star.levels[lv] || 0) > 0)
  const cats = lvOrder
  const vals = lvOrder.map((lv) => star.levels[lv])
  const out = [
    {
      type: 'row',
      children: [
        { type: 'metric', label: pick(caps, '节点', 'Nodes'), value: String(star.nodeCount) },
        { type: 'metric', label: pick(caps, '边', 'Edges'), value: String(star.edgeCount) },
        { type: 'metric', label: pick(caps, '最大度', 'Max degree'), value: String(star.maxDegree) },
      ],
    },
  ]
  if (star.nodeCount === 0) {
    out.push({ type: 'callout', tone: 'info', text: pick(caps, '图还是空的：先在对话里让我跑一次 memory_weave（确认织图），有了关系再回来看。', 'The graph is empty: run memory_weave in chat first to weave relations, then come back.') })
    out.push({ type: 'actions', items: [{ label: pick(caps, '重新算图', 'Reload'), action: 'refreshStar' }] })
    return out
  }
  if (cats.length) {
    out.push({ type: 'chart', kind: 'donut', categories: cats, series: [{ name: pick(caps, '节点', 'Nodes'), values: vals }], caption: pick(caps, '各层节点数', 'Nodes per level') })
  }
  out.push({ type: 'keyValue', items: LEVELS.map((lv) => [lv, String(star.levels[lv] || 0)]) })
  if (star.top && star.top.length) {
    out.push({ type: 'text', text: pick(caps, '连接最多的节点', 'Most connected'), tone: 'muted' })
    out.push({ type: 'list', items: star.top.map((n) => ({ title: String(n.label || '').slice(0, 40), subtitle: `${n.level} · ${pick(caps, '度', 'deg')} ${n.degree}`, icon: 'pin' })) })
  }
  out.push({ type: 'actions', items: [{ label: pick(caps, '重新算图', 'Reload'), action: 'refreshStar' }] })
  return out
}

function buildView(caps, dir) {
  const title = pick(caps, '梦蝶记忆', 'Papilio Memory')
  if (!supportsV2(caps)) {
    const e = readEffective()
    const items = FIELDS.map((f) => [pick(caps, f.zh, f.en), f.mode === 'toggle' ? (e[f.key] ? '开' : '关') : String(e[f.key])])
    return { type: 'stack', title, children: [
      { type: 'text', text: pick(caps, '当前设置（此 App 版本不支持直接修改，请更新 App）', 'Current settings (update the app to edit here)'), tone: 'muted' },
      { type: 'keyValue', items },
    ] }
  }
  const star = graphData(dir)
  return {
    v: 2,
    type: 'stack',
    accent: 'teal',
    title,
    style: { gap: 'M' },
    children: [
      {
        type: 'tabs',
        items: [
          { label: pick(caps, '设置', 'Settings'), children: settingsChildren(caps) },
          { label: pick(caps, '星图', 'Graph'), children: starChildren(caps, star) },
        ],
      },
    ],
  }
}

// 在 host 的 apply() 里调用：注册 dsh-go 面板（设置 + 星图）。
export function registerDshGo(ctx, { dir }) {
  if (!ctx || typeof ctx.inject !== 'function') return
  ctx.inject(['dshGo'], (c) => {
    c.dshGo.panel('papilio', {
      view: (_scope, caps) => buildView(caps, dir),
      data: (_scope, emit) => {
        emit(panelData())
        return () => {}
      },
      actions: {
        save: (_scope, event) => {
          const values = (event && event.value && event.value.values) || {}
          const err = saveConfig(values)
          if (err) return { toast: err }
          return [
            { type: 'patch', data: panelData() },
            { type: 'toast', text: '已保存，下一轮对话生效' },
          ]
        },
        refreshStar: () => [{ type: 'refresh' }],
      },
    })
  })
}
