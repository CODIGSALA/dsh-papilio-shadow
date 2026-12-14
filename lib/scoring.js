/**
 * dsh-papilio-shadow — 检索与排序层（Papilio 公式）
 *
 * 与 dsh-papilio-shadow/lib/bm25.js 的关系：
 * - 分词口径**完全一致**（CJK 相邻 bigram / 拉丁整词小写），保证同一 query 命中同一批候选；
 * - 排序换成 Papilio 的 need = bm25 × 鲜活度 × 覆盖 × 纠正惩罚 × 真人话 × 小重要度加成；
 * - 注入改为三车道 + 硬预算 + 短指令静默（见 DSH/papilio/design/scoring.md）。
 *
 * 这里不直接 import DSH/papilio/src/core.mjs：插件要能被单独发布/复制，
 * 不能依赖 sdcard 上的开发目录。两边口径改动时需同步（有 test/parity 比对）。
 */

import { extractKeywords } from './store.js'
import { applyDynamics, loadWorkingMemory, DYN_DEFAULTS } from './dynamics.js'

export const DAY = 86_400_000

export const DEFAULT_PARAMS = {
  hitTopK: 3,
  budgetChars: 1200,
  k1: 1.2,
  b: 0.75,
  recallHalfLifeMul: 1.0,
  correctedPenalty: 0.4,
  supersededPenalty: 0.25,
  contestedPenalty: 0.8,
  feedbackPenaltyStep: 0.5,
  minHits: 2,
  normalMinKwHits: 2,
  minCoverage: 0.15,
  machineVoicePenalty: 0.7,
  freshWeight: 1.0,
  staleFreshnessCap: 0.3,
  suppressSameProject: 2,
  minQueryLen: 6,
  quietMaxKwHits: 1,
  // evidence gate (2026-11-13): no-evidence memories get a soft penalty
  evidencePenalty: 0.3,
  evidenceFull: 3,
  evidenceExemptLevels: ['rules', 'soul', 'user'],
  // A2 逐级模糊化：注入时按「多久没被想起」压短，不落库、不删数据
  compressInjection: true,
  compressAfterDays: 120,
  compressMild: 200,
  compressStrong: 80,
  useQueryStopwords: false,
}

// ── 分词：与 bm25.js 逐字同口径 ──────────────────────────────────────────
export function tokenize(text) {
  const cps = Array.from(String(text || '').normalize('NFKC'))
  const out = []
  let i = 0
  while (i < cps.length) {
    const c = cps[i].codePointAt(0)
    let cls = 'skip'
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf)) cls = 'cjk'
    else if (/[0-9a-zA-Z]/.test(cps[i])) cls = 'latin'
    if (cls === 'skip') { i++; continue }
    let j = i + 1
    while (j < cps.length) {
      const d = cps[j].codePointAt(0)
      const c2 = ((d >= 0x4e00 && d <= 0x9fff) || (d >= 0x3040 && d <= 0x30ff) || (d >= 0x3400 && d <= 0x4dbf)) ? 'cjk'
        : /[0-9a-zA-Z]/.test(cps[j]) ? 'latin' : 'skip'
      if (c2 !== cls) break
      j++
    }
    const run = cps.slice(i, j)
    if (cls === 'cjk') {
      for (let k = 0; k + 1 < run.length; k++) out.push(run[k] + run[k + 1])
    } else {
      const w = run.join('').toLowerCase()
      if (w.length >= 2) out.push(w)
    }
    i = j
  }
  return out
}

export const STOP_BIGRAMS = new Set([
  '什么', '可以', '我们', '自己', '这个', '不是', '还是', '怎么', '没有', '现在',
  '知道', '但是', '因为', '所以', '如果', '就是', '这样', '那样', '一个', '那个',
  '的话', '时候', '应该', '可能', '需要', '觉得', '感觉', '真的', '其实', '然后',
  '而且', '起来', '出来', '下来', '过来', '一点', '有点', '一直', '已经', '是我',
  '我不', '你还', '你啊', '你们', '他们', '她们', '咱们', '这种', '那种', '只是',
])

export function tokenizeQuery(text, { stopwords = false } = {}) {
  const all = tokenize(text)
  if (!all.length) return [...String(text ?? '').normalize('NFKC')].filter((c) => /[\u4e00-\u9fff]/.test(c))
  if (!stopwords) return all
  const kept = all.filter((t) => !STOP_BIGRAMS.has(t))
  return kept.length ? kept : all
}

// ── 派生字段 ──────────────────────────────────────────────────────────────
export function freshness(row, params = DEFAULT_PARAMS, now = Date.now()) {
  const p = { ...DEFAULT_PARAMS, ...params }
  const imp = row.importance ?? 1
  if (imp >= 4) return 1
  const halfLifeDays = imp >= 3 ? 180 : imp >= 2 ? 90 : 45
  const halfLife = halfLifeDays * p.recallHalfLifeMul * DAY
  const ageCreated = Math.max(0, now - (row.updated_at ?? row.created_at ?? now))
  const ageAccess = Math.max(0, now - (row.last_accessed_at ?? row.created_at ?? now))
  const base = Math.pow(0.5, ageCreated / halfLife)
  const recall = Math.pow(0.5, ageAccess / halfLife)
  const boost = Math.min(1.25, 1 + 0.15 * Math.log2(1 + (row.hit_count ?? 0)))
  let f = 0.5 + 0.5 * (0.6 * base + 0.4 * recall) * boost
  f = Math.max(0.05, Math.min(1, f))
  if (row.status === 'stale') f = Math.min(f, p.staleFreshnessCap)
  return f
}

export function correctionPenalty(row, { feedback = null, claims = [] } = {}, params = DEFAULT_PARAMS) {
  const p = { ...DEFAULT_PARAMS, ...params }
  let pen = 1
  if (row.level === 'lesson' && row.corrected === 1) pen *= p.correctedPenalty
  if (feedback && feedback.incorrect > 0) pen *= 1 / (1 + p.feedbackPenaltyStep * feedback.incorrect)
  for (const c of claims) {
    if (c.status === 'superseded' || c.status === 'retracted') { pen *= p.supersededPenalty; break }
    if (c.status === 'contested') pen *= p.contestedPenalty
  }
  return Math.max(0, Math.min(1, pen))
}

const SHELL_RE = /(\$\s|\/data\/|\/storage\/|\.sh\b|npm\s|git\s|pnpm\s|adb\s|su\s-|chmod|chown|--[a-z]+\s)/g
const ERR_RE = /(Error:|error:|exit code|ECONNREFUSED|ENOENT|Traceback|Exception|失败|报错)/
const QUOTE_RE = /[「“"]([^」”"]{12,})[」”"]/

export function voiceOf(row) {
  const text = `${row.title ?? ''} ${row.content ?? ''}`
  const len = text.trim().length
  const cjk = /[\u4e00-\u9fff]/.test(text)
  if (QUOTE_RE.test(text)) return 'user'
  const shellHits = (text.match(SHELL_RE) || []).length
  const errHits = (text.match(ERR_RE) || []).length
  if (errHits >= 1 && !cjk) return 'machine'
  if (shellHits >= 2) return 'machine'
  if (/^\s*(\$ |adb |su |npm |git |pnpm )/.test(text)) return 'machine'
  if (len < 8 && !cjk) return 'machine'
  return 'user'
}

// ── 语料与 BM25 ──────────────────────────────────────────────────────────
export function toDoc(row, signals = {}) {
  const kw = Array.isArray(row.keywords) ? row.keywords : []
  const tokens = tokenize(`${row.title ?? ''} ${row.content ?? ''} ${kw.join(' ')}`)
  const ev = signals[`ev:${row.id}`] ?? {}
  return {
    id: row.id,
    level: row.level,
    project: row.project ?? null,
    status: row.status,
    voice: voiceOf(row),
    tokens,
    tokenSet: new Set(tokens),
    kwSet: new Set(kw.flatMap((k) => tokenize(k))),
    eventTime: ev.obsMin ?? ev.claimValidFrom ?? row.created_at ?? row.updated_at ?? Date.now(),
    evidence: Number(ev.obsCount) || 0,
    row,
  }
}

export function buildIndex(docs) {
  let totalLen = 0
  for (const d of docs) totalLen += d.tokens.length
  return { docs, n: docs.length, avgLen: docs.length ? totalLen / docs.length : 1 }
}

function idfOf(df, n) {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5))
}

export function computeDf(qTokens, index) {
  const df = new Map()
  for (const t of [...new Set(qTokens)]) {
    let c = 0
    for (const d of index.docs) if (d.tokenSet.has(t)) c++
    df.set(t, c)
  }
  return df
}

export function coverageOf(qTokens, doc) {
  const q = [...new Set(qTokens)]
  let kwHits = 0, bodyHits = 0
  for (const t of q) { if (doc.kwSet.has(t)) kwHits++; if (doc.tokenSet.has(t)) bodyHits++ }
  return { kwHits, bodyHits, coverage: kwHits / Math.max(1, Math.min(q.length, 12)) }
}

export function needOf(qTokens, doc, index, ctx, params = DEFAULT_PARAMS, df = null) {
  const p = { ...DEFAULT_PARAMS, ...params }
  const dl = doc.tokens.length || 1
  const tf = new Map()
  for (const t of doc.tokens) tf.set(t, (tf.get(t) || 0) + 1)
  let bm = 0
  for (const t of qTokens) {
    const f = tf.get(t)
    if (!f) continue
    const dfv = df ? (df.get(t) || 0) : index.docs.filter((d) => d.tokenSet.has(t)).length
    bm += idfOf(dfv, index.n) * ((f * (p.k1 + 1)) / (f + p.k1 * (1 - p.b + (p.b * dl) / index.avgLen)))
  }
  if (bm <= 0) return { score: 0, coverageInfo: coverageOf(qTokens, doc), detail: { bm25: 0 } }
  const { kwHits, bodyHits, coverage } = coverageOf(qTokens, doc)
  const freshRaw = freshness(doc.row, p, ctx.now)
  const fresh = (1 - p.freshWeight) + p.freshWeight * freshRaw
  const rel = 0.85 + 0.15 * Math.min(1, coverage)
  const corr = correctionPenalty(doc.row, ctx.signals?.[doc.id] ?? {}, p)
  const voice = doc.voice === 'machine' ? p.machineVoicePenalty : 1
  const impMul = 1 + 0.04 * ((doc.row.importance ?? 1) - 1)
  // evidence gate (2026-11-13)：没证据软降权，不硬过滤
  let evid = 1
  const exempt = Array.isArray(p.evidenceExemptLevels) && p.evidenceExemptLevels.includes(doc.level)
  if (!exempt && Number(p.evidencePenalty) > 0) {
    const full = Math.max(1, Number(p.evidenceFull) || 3)
    const ratio = Math.min(1, (Number(doc.evidence) || 0) / full)
    evid = 1 - p.evidencePenalty * (1 - ratio)
  }
  return {
    score: bm * fresh * rel * corr * voice * impMul * evid,
    coverageInfo: { kwHits, bodyHits, coverage },
    detail: { bm25: round(bm), fresh: round(fresh), rel: round(rel), corr: round(corr), voice, impMul: round(impMul), evid: round(evid) },
  }
}

export function rank(query, index, ctx = {}, params = DEFAULT_PARAMS) {
  const qTokens = [...new Set(tokenizeQuery(query, { stopwords: params.useQueryStopwords }))]
  if (!qTokens.length || !index.docs.length) return []
  const df = computeDf(qTokens, index)
  const now = ctx.now ?? Date.now()
  const out = []
  for (const doc of index.docs) {
    if (doc.status && doc.status !== 'active' && doc.status !== 'stale') continue
    if (doc.row.valid_to && doc.row.valid_to < now) continue
    const r = needOf(qTokens, doc, index, { ...ctx, now }, params, df)
    if (r.score > 0) out.push({ doc, ...r })
  }
  out.sort((a, b) => b.score - a.score)
  return out
}

export function shouldInject(query, ranked, params = DEFAULT_PARAMS) {
  const p = { ...DEFAULT_PARAMS, ...params }
  const q = String(query ?? '').trim()
  if (q.length >= p.minQueryLen) return { ok: true }
  const maxKw = ranked.slice(0, 10).reduce((m, r) => Math.max(m, r.coverageInfo.kwHits), 0)
  if (maxKw <= p.quietMaxKwHits) return { ok: false, reason: `短指令（${q.length}字）关键词命中 ${maxKw} 不足` }
  return { ok: true }
}

export function selectLanes(ranked, params = DEFAULT_PARAMS) {
  const p = { ...DEFAULT_PARAMS, ...params }
  const picked = []
  const taken = new Set()
  const lanes = { guard: [], normal: [], fair: [], fill: [] }
  const projectCount = new Map()
  const canTake = (r) => {
    if (picked.length >= p.hitTopK) return false
    if (taken.has(r.doc.id)) return false
    const key = r.doc.project ?? '(none)'
    return (projectCount.get(key) ?? 0) < p.suppressSameProject
  }
  const take = (r, lane) => {
    taken.add(r.doc.id)
    const key = r.doc.project ?? '(none)'
    projectCount.set(key, (projectCount.get(key) ?? 0) + 1)
    picked.push({ ...r, lane })
    lanes[lane].push(r)
  }
  const guard = ranked.find((r) => canTake(r) && r.coverageInfo.kwHits >= p.minHits && r.coverageInfo.coverage >= p.minCoverage)
  if (guard) take(guard, 'guard')
  const normal = ranked.find((r) => canTake(r) && r.coverageInfo.kwHits >= p.normalMinKwHits)
  if (normal) take(normal, 'normal')
  const takenLevels = new Set(picked.map((r) => r.doc.level))
  const fair = ranked.find((r) => canTake(r) && !takenLevels.has(r.doc.level) && r.coverageInfo.kwHits >= 1)
  if (fair) take(fair, 'fair')
  const topScore = ranked[0]?.score ?? 0
  while (picked.length < Math.min(p.hitTopK, ranked.length)) {
    const next = ranked.find((r) => canTake(r) && r.coverageInfo.kwHits >= 1 && r.score >= 0.25 * topScore)
    if (!next) break
    take(next, 'fill')
  }
  const suppressed = ranked.filter((r) => !taken.has(r.doc.id)).slice(0, 20)
  return { picked, lanes, suppressed }
}

export function applyBudget(picked, budgetChars, lenOf = (r) => (r.doc.row.content ?? '').length) {
  let used = 0
  const kept = []
  for (const r of picked) {
    const n = lenOf(r)
    if (used + n > budgetChars && kept.length > 0) continue
    kept.push(r)
    used += n
  }
  return { kept, used }
}

export function round(x, digits = 3) {
  const m = Math.pow(10, digits)
  return Math.round(x * m) / m
}

/** 事件时间 → 注入表述（D1/D3） */
export function formatEventTime(ts, { now = Date.now(), precision = null } = {}) {
  if (!ts || !Number.isFinite(ts)) return null
  if (precision === 'unknown') return '时间不确定'
  const diff = Math.max(0, now - ts)
  const min = 60_000, hour = 3_600_000, day = DAY
  if (diff < min) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / min)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`
  const d = new Date(ts), n = new Date(now)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  if (d.getFullYear() === n.getFullYear()) return `${mm}-${dd}`
  return `${d.getFullYear()}-${mm}-${dd}`
}

/**
 * 从 store 批量加载信号（feedback / claim 状态 / 事件时间）。
 * 必须批量：1600 条记忆逐条查会 N+1，实测会拖慢首 token。
 */
export function loadSignals(store, { ttlMs = 60_000 } = {}) {
  const now = Date.now()
  if (store.__papilioSignals && now - store.__papilioSignalsAt < ttlMs) return store.__papilioSignals
  const signals = {}
  const ensure = (id) => {
    if (!signals[id]) signals[id] = { feedback: null, claims: [] }
    return signals[id]
  }
  try {
    for (const r of store.db.prepare('SELECT memory_id, SUM(COALESCE(incorrect,0)) AS inc, SUM(COALESCE(useful,0)) AS use FROM feedback GROUP BY memory_id').all()) {
      ensure(r.memory_id).feedback = { incorrect: r.inc ?? 0, useful: r.use ?? 0 }
    }
  } catch { /* 老库无 feedback */ }
  try {
    for (const r of store.db.prepare('SELECT memory_id, status FROM claim WHERE memory_id IS NOT NULL').all()) {
      ensure(r.memory_id).claims.push({ status: r.status })
    }
  } catch { /* 老库无 claim */ }
  try {
    for (const r of store.db.prepare('SELECT memory_id, MIN(occurred_at) AS m, COUNT(*) AS n FROM observation WHERE memory_id IS NOT NULL GROUP BY memory_id').all()) {
      signals[`ev:${r.memory_id}`] = { obsMin: r.m, obsCount: r.n, claimValidFrom: null }
    }
  } catch { /* 老库无 observation */ }
  store.__papilioSignals = signals
  store.__papilioSignalsAt = now
  return signals
}

/**
 * 命中注入的选择主入口。
 * premium：在 rank 之后叠一层 C4 动力学（opts.dynamics=false 可退回 lite 行为，
 * 用于对拍 / 回归；opts.wm 可传入外部工作记忆，opts.dynamicsParams 覆盖 DYN_DEFAULTS）。
 */
export function pickForInjection(query, rows, store, params = DEFAULT_PARAMS, dir = null, opts = {}) {
  // 过滤 undefined：调用方只传部分参数时，undefined 会把默认值覆盖掉（曾导致静默规则失效）
  const p = { ...DEFAULT_PARAMS }
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) p[k] = v
  const signals = loadSignals(store)
  const docs = rows.map((r) => {
    if (!Array.isArray(r.keywords) || r.keywords.length === 0) r.keywords = extractKeywords(r.content, 12)
    return toDoc(r, signals)
  })
  const index = buildIndex(docs)
  const rankedStatic = rank(query, index, { signals }, p)
  let ranked = rankedStatic
  if (opts.dynamics !== false) {
    try {
      const wm = opts.wm ?? loadWorkingMemory(store, { rounds: opts.wmRounds ?? DYN_DEFAULTS.wmRounds })
      ranked = applyDynamics(rankedStatic, { store, wm, params: opts.dynamicsParams ?? {} })
    } catch { ranked = rankedStatic }
  }
  const quiet = shouldInject(query, ranked, p)
  if (!quiet.ok) return { picked: [], ranked, signals, quiet }
  const { picked, suppressed } = selectLanes(ranked, p)
  const { kept, used } = applyBudget(picked, p.budgetChars)
  return { picked: kept, ranked, rankedStatic, signals, quiet, suppressed, used }
}

export function formatHitLines(picked, { now = Date.now(), projectLabel, relativeTime, params = DEFAULT_PARAMS } = {}) {
  const lines = []
  const ids = []
  for (const r of picked) {
    const d = r.doc
    const when = formatEventTime(d.eventTime, { now, precision: d.row.precision ?? null })
    const label = typeof projectLabel === 'function' ? projectLabel(d.project) : (d.project ?? '全局')
    const rel = typeof relativeTime === 'function' && d.row.updated_at ? ` [${relativeTime(d.row.updated_at)}]` : ''
    // 疤级（w3）：importance=4 的记忆注入时打标记，提醒「这条不许删改」（借鉴 memory-pipeline 的 w3）
    const scar = (d.row.importance ?? 1) >= 4 ? '⚑' : ''
    lines.push(`[${label} : ${d.level}] [${d.id}]${scar}${when ? `（发生在 ${when}）` : ''}${rel}`)
    lines.push(compressForInjection(d.row.content, d.row, params, now))
    lines.push('')
    ids.push(d.id)
  }
  return { text: lines.join('\n').trimEnd(), ids }
}


/**
 * A2 逐级模糊化：久没被想起的条目，注入时先压短，再压更短。
 * 只影响注入文本，不改库；完整内容永远可以用 memory_read 取回。
 * 重要度 >=3 的不压缩（红线/原则不能被截断成半句话）。
 */
export function compressForInjection(content, row, params = DEFAULT_PARAMS, now = Date.now()) {
  const p = { ...DEFAULT_PARAMS, ...params }
  if (!p.compressInjection) return content
  const text = String(content ?? '')
  // 原话层不压缩（借鉴 memory-pipeline 的「自我陈述逐字」）：user=用户的原话/偏好、soul=人格、rules=原则
  // 这些被截成半句就失真了，宁可多占预算也不动
  if (['user', 'soul', 'rules'].includes(String(row.level ?? ''))) return text
  if ((row.importance ?? 1) >= 3) return text
  const last = row.last_accessed_at ?? row.updated_at ?? row.created_at ?? now
  const days = (now - last) / DAY
  const limit = days > p.compressAfterDays * 2 ? p.compressStrong
    : days > p.compressAfterDays ? p.compressMild
      : Infinity
  if (!Number.isFinite(limit) || text.length <= limit) return text
  return `${text.slice(0, limit)}…（老化压缩，完整内容用 memory_read ${String(row.id).slice(0, 8)}）`
}
