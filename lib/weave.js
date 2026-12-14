/**
 * dsh-papilio-shadow — 自动织图（B1 的真正增量）。
 *
 * 现状：lite 有 memory_rel（手写边），但真实库里 rel 表 **0 条边**——
 * 没人会手工给 1600 条记忆连边，于是图永远是空的，C4 的"图上下文"因子等于没用。
 *
 * premium 做的是**从数据里长出图**：
 *   1. related：同项目、正文 bigram 余弦 ≥ relatedMin（默认 0.42）→ 连边
 *      只和"最近的 K 条同项目记忆"比（避免全库 O(n²)），且 per-节点限量（防星团）
 *   2. supersedes：同项目、相似度高（≥ supersedeMin 0.78）且时间差 ≥ 7 天
 *      → 新的取代旧的（只写边，不删数据；图权重 0.2 影响很轻）
 *   3. contradicts：**不自动**（需要语义判断，误判代价高，交 memory_rel 手动连）
 *
 * 安全：
 *   - 默认 dry-run，必须显式 apply 才写
 *   - 幂等：已存在的边跳过
 *   - 只写 rel 表（lite 已有该表与写路径），不动内容、不改状态
 */

import { bigramVector, cosine, LEVELS, isGlobalScope } from './store.js'

export const WEAVE_DEFAULTS = {
  relatedMin: 0.32,
  supersedeMin: 0.78,
  supersedeDays: 7,
  neighborWindow: 40,   // 每个节点只和其后的 N 条同项目记忆比较（滑动窗口）
  maxPerNode: 4,        // 每个节点最多新增几条 related
  levels: ['fact', 'lesson', 'rules', 'topic'],
  includeGlobal: true,
}

/** 已有边集合（`from|to|kind`，双向都算已存在） */
function existingEdgeKeys(store) {
  const set = new Set()
  try {
    for (const e of store.db.prepare('SELECT from_id, to_id, kind FROM rel').all()) {
      set.add(`${e.from_id}|${e.to_id}|${e.kind}`)
      set.add(`${e.to_id}|${e.from_id}|${e.kind}`)
    }
  } catch { /* 无 rel 表（老库未迁移）：当作空 */ }
  return set
}

/**
 * 生成织图计划（dry-run 安全）。
 * @returns {{edges: Array, summary: object, nodes: number}}
 */
export function planWeave(store, { now = Date.now(), params = WEAVE_DEFAULTS } = {}) {
  const p = { ...WEAVE_DEFAULTS, ...params }
  const existing = existingEdgeKeys(store)
  const rows = []
  for (const level of p.levels) {
    for (const r of store.list(level, { status: 'active' })) {
      const text = `${r.title ?? ''} ${r.content ?? ''}`
      if (text.length < 20) continue
      if (!p.includeGlobal && isGlobalScope(r.project)) continue
      rows.push({
        id: r.id,
        level,
        project: r.project ?? null,
        importance: r.importance ?? 1,
        updated_at: r.updated_at ?? r.created_at ?? now,
        vec: bigramVector(text),
      })
    }
  }
  // 按项目分组（全局项目单独成组），组内按更新时间降序
  const groups = new Map()
  for (const r of rows) {
    const key = r.project ?? '(none)'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const planned = []
  let compared = 0
  for (const [, list] of groups) {
    list.sort((a, b) => b.updated_at - a.updated_at)
    // 滑动窗口：每个节点都参与，只与"其后 window 条"比较（覆盖早期记忆，规模可控）
    const seenPair = new Set()
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      let addedForA = 0
      const end = Math.min(list.length, i + 1 + p.neighborWindow)
      for (let j = i + 1; j < end; j++) {
        if (addedForA >= p.maxPerNode) break
        const b = list[j]
        const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
        if (seenPair.has(pairKey)) continue
        seenPair.add(pairKey)
        compared++
        const sim = cosine(a.vec, b.vec)
        if (sim < p.relatedMin) continue
        const newer = a.updated_at >= b.updated_at ? a : b
        const older = newer === a ? b : a
        const dayGap = (newer.updated_at - older.updated_at) / 86_400_000
        const canSupersede = sim >= p.supersedeMin && dayGap >= p.supersedeDays
        const kind = canSupersede ? 'supersedes' : 'related'
        const key = `${newer.id}|${older.id}|${kind}`
        if (existing.has(key)) continue
        // supersedes 只写新→旧；related 无向，去重时用一个方向
        const from = kind === 'supersedes' ? newer.id : (a.id < b.id ? a.id : b.id)
        const to = kind === 'supersedes' ? older.id : (a.id < b.id ? b.id : a.id)
        if (existing.has(`${from}|${to}|${kind}`)) continue
        planned.push({
          from_id: from,
          to_id: to,
          kind,
          note: kind === 'supersedes'
            ? `自动织图：相似 ${(sim * 100).toFixed(0)}%，相隔 ${dayGap.toFixed(0)} 天`
            : `自动织图：相似 ${(sim * 100).toFixed(0)}%`,
          confidence: Math.round(sim * 1000) / 1000,
          sim: Math.round(sim * 1000) / 1000,
          levelA: a.level,
          levelB: b.level,
          preview: `${String(a.id).slice(0, 6)} ↔ ${String(b.id).slice(0, 6)}`,
        })
        existing.add(`${from}|${to}|${kind}`)
        existing.add(`${to}|${from}|${kind}`)
        addedForA++
      }
    }
  }
  return {
    edges: planned,
    nodes: groups.size,
    summary: {
      planned: planned.length,
      related: planned.filter((e) => e.kind === 'related').length,
      supersedes: planned.filter((e) => e.kind === 'supersedes').length,
      compared,
      groups: groups.size,
      memories: rows.length,
    },
  }
}

/** 执行计划（写 rel 表；幂等）。 */
export function applyWeave(store, plan, { now = Date.now() } = {}) {
  let written = 0
  let skipped = 0
  const existing = existingEdgeKeys(store)
  for (const e of plan?.edges ?? []) {
    try {
      if (existing.has(`${e.from_id}|${e.to_id}|${e.kind}`)) { skipped++; continue }
      store.addRelation({
        fromId: e.from_id,
        toId: e.to_id,
        kind: e.kind,
        note: e.note ?? null,
        confidence: e.confidence ?? null,
      })
      existing.add(`${e.from_id}|${e.to_id}|${e.kind}`)
      written++
    } catch { skipped++ }
  }
  return { written, skipped, at: now }
}
