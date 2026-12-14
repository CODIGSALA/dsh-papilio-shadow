/**
 * dsh-papilio-shadow — C4 动力学排序。
 *
 * lite 的 need = bm25 × fresh × rel × corr × voice × impMul：它是**静态相关度**——
 * 只看「这句话和这条记忆有多像」，不看「此刻我的注意力在哪儿」。
 *
 * premium 加一层温和的动力学修正：
 *
 *   act  = wSeed·seed + wGraph·spread + wWorking·wm + wNovelty·novelty − wRepeat·repeat
 *   final = need × clamp(1 + gain·tanh(act), lo, hi)
 *
 * 五项含义（对应 PLAN 的 C4）：
 *   seed      静态相关度（lite 的 need 归一化）
 *   spread    图扩散激活（B1：邻居被激活 → 这条也值得想起来）
 *   wm        工作记忆（最近几轮注入过的层/项目，顺着当前话题走）
 *   novelty   久未想起但恰好相关 → 轻微提升（防饿死）
 *   repeat    最近 repeatHours 内刚注入过 → 降权（防复读）
 *
 * **克制是设计的一部分**：gain 默认 0.18，乘子夹在 0.82~1.22。
 * 验收要求「同一 query 与 lite 的 top3 一致」，所以动力学只允许在分差很小时翻盘。
 */

import { loadEdges, propagate, KIND_WEIGHT } from './graph.js'

export const DYN_DEFAULTS = {
  enabled: true,
  gain: 0.18,          // 动力学修正强度（乘子 = 1 + gain*tanh(act)）
  lo: 0.82,
  hi: 1.22,
  wSeed: 0.55,
  wGraph: 0.45,
  wWorking: 0.3,
  wNovelty: 0.12,
  wRepeat: 0.5,
  graphDecay: 0.5,
  maxNbr: 6,
  kinds: KIND_WEIGHT,
  wmRounds: 20,        // 工作记忆取最近 N 条注入记录
  repeatHours: 6,      // 同一条在 N 小时内又被选中 → 降权
  noveltyDays: 30,     // 超过 N 天没被想起才算"久未想起"
  // 并列容差：final 差小于 best×这个比例时视为并列，保留静态次序（防抖动）
  flipMargin: 0.02,
}

const HOUR = 3_600_000
const DAY = 86_400_000

function tanh(x) {
  const e = Math.exp(2 * Math.max(-10, Math.min(10, x)))
  return (e - 1) / (e + 1)
}

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x))
}

/**
 * 从审计库读工作记忆：最近 N 条 selection_log 里被选中的 id。
 * 审计库不可用（没开 audit / 新装）时返回空集，动力学自动退化为「只有图扩散」。
 */
export function loadWorkingMemory(store, { rounds = DYN_DEFAULTS.wmRounds, now = Date.now() } = {}) {
  const wm = new Map()
  try {
    const db = store?.auditDb
    if (!db) return wm
    const rows = db
      .prepare('SELECT picked, created_at FROM selection_log ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, rounds))
    let i = 0
    for (const r of rows) {
      i++
      let picked = []
      try { picked = JSON.parse(r.picked ?? '[]') } catch { picked = [] }
      for (const p of picked) {
        const id = typeof p === 'string' ? p : p?.id ?? p?.doc?.id
        if (!id) continue
        // 越近的轮次权重越高
        const w = 1 - (i - 1) / Math.max(1, rounds)
        wm.set(id, Math.max(wm.get(id) ?? 0, Math.max(0.05, w)))
      }
    }
  } catch { /* 没有审计库：图扩散热身 */ }
  return wm
}

/** 从内存里的注入历史算工作记忆（插件热路径用，不依赖审计库） */
export function workingMemoryFromRounds(rounds, { max = DYN_DEFAULTS.wmRounds } = {}) {
  const wm = new Map()
  const list = Array.isArray(rounds) ? rounds.slice(-max) : []
  list.forEach((ids, idx) => {
    const w = (idx + 1) / list.length
    for (const id of ids ?? []) wm.set(id, Math.max(wm.get(id) ?? 0, Math.max(0.05, w)))
  })
  return wm
}

/**
 * 计算动力学修正。
 * @param {Array} ranked  lite scoring.rank() 的结果（doc + score + detail）
 * @param {object} ctx    { store, wm: Map, now, params }
 * @returns {Array} 新的 ranked（按 final 排序，detail.dyn 带解释）
 */
export function applyDynamics(ranked, { store, wm = new Map(), now = Date.now(), params = DYN_DEFAULTS } = {}) {
  const p = { ...DYN_DEFAULTS, ...params }
  if (!p.enabled || !Array.isArray(ranked) || ranked.length === 0) return ranked

  const maxScore = ranked[0]?.score ?? 0
  if (!(maxScore > 0)) return ranked

  const { adj } = store ? loadEdges(store) : { adj: new Map() }
  const seedScores = new Map()
  for (const r of ranked) {
    const seed = r.score / maxScore
    if (seed >= 0.2) seedScores.set(r.doc.id, seed)
  }
  const spread = propagate(seedScores, adj, {
    decay: p.graphDecay,
    kinds: p.kinds,
    maxNbr: p.maxNbr,
  })
  const maxSpread = spread.size ? Math.max(...spread.values()) : 0
  const best = ranked[0]?.score ?? 1

  const out = ranked.map((r, idx) => {
    const id = r.doc.id
    const row = r.doc.row ?? {}
    const seed = r.score / maxScore
    const sp = maxSpread > 0 ? (spread.get(id) ?? 0) / maxSpread : 0
    const wmv = wm.get(id) ?? 0
    const lastAccess = row.last_accessed_at ?? row.updated_at ?? row.created_at ?? now
    const ageDays = (now - lastAccess) / DAY
    const novelty = ageDays >= p.noveltyDays ? Math.min(1, (ageDays - p.noveltyDays) / 60) * 0.5 : 0
    const lastHit = row.last_accessed_at ?? 0
    const repeat = lastHit && now - lastHit < p.repeatHours * HOUR ? 1 - (now - lastHit) / (p.repeatHours * HOUR) : 0

    const act = p.wSeed * seed + p.wGraph * sp + p.wWorking * wmv + p.wNovelty * novelty - p.wRepeat * repeat
    const mul = clamp(1 + p.gain * tanh(act), p.lo, p.hi)
    return {
      ...r,
      dynMul: mul,
      dynDetail: {
        seed: +seed.toFixed(3),
        spread: +sp.toFixed(3),
        wm: +wmv.toFixed(3),
        novelty: +novelty.toFixed(3),
        repeat: +repeat.toFixed(3),
        act: +act.toFixed(3),
        mul: +mul.toFixed(3),
      },
      final: r.score * mul,
      dynIndex: idx,
    }
  })

  out.sort((a, b) => {
    const diff = b.final - a.final
    // 真正的并列（<2%）才保留静态次序：其余按动力学排，否则动力学形同虚设
    if (Math.abs(diff) / best < p.flipMargin) return a.dynIndex - b.dynIndex
    return diff
  })
  return out
}

/** 解释一行动力学（memory_why / 调试用） */
export function explainDynamics(r) {
  const d = r?.dynDetail
  if (!d) return ''
  return `dyn: act=${d.act} ×${d.mul}（seed ${d.seed} 图 ${d.spread} 工作记忆 ${d.wm} 新鲜 ${d.novelty} 复读 ${d.repeat}）`
}

/** 供 memory_why 用的中文短语 */
export function dynReason(r) {
  const d = r?.dynDetail
  if (!d) return null
  const parts = []
  if (d.spread > 0.15) parts.push(`图上有相关条目被激活（${d.spread}）`)
  if (d.wm > 0.3) parts.push('最近几轮刚用过这个层/项目')
  if (d.novelty > 0.1) parts.push('很久没被想起但这次相关')
  if (d.repeat > 0.3) parts.push('刚注入过，避免复读而降权')
  return parts.length ? parts.join('；') : null
}
