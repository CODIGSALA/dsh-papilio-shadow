/**
 * dsh-papilio-shadow — 图关系层（B1 扩展 / C4 图上下文 / F2 星图数据面）。
 *
 * lite 只有「写一条边 + 读一条记忆的邻居」；premium 把它变成**可计算的图**：
 *   - loadEdges()      一次性把 rel 表读成邻接表（不逐条 N+1）
 *   - propagate()      以静态相关度为种子做一轮（可多轮）扩散激活
 *   - components()     连通分量 → 星图聚类
 *   - exportGraph()    F2 星图的节点/边数据面
 *
 * 设计原则：只读 rel 表，不新增写路径；图算错了最多影响排序，不会污染数据。
 */

/** 边类型 → 扩散权重（supersedes 的邻居"已被取代"，不该给它加太多分） */
export const KIND_WEIGHT = {
  related: 0.8,
  contradicts: 0.35,
  supersedes: 0.2,
}

/** 全量读边（双向邻接表）。返回 {adj, edges, count} */
export function loadEdges(store, { limit = 50000 } = {}) {
  const adj = new Map()
  let edges = []
  try {
    edges = store.db
      .prepare('SELECT id, from_id, to_id, kind, note, confidence FROM rel ORDER BY created_at DESC LIMIT ?')
      .all(limit)
  } catch {
    return { adj, edges: [], count: 0 }
  }
  for (const e of edges) {
    if (!e?.from_id || !e?.to_id) continue
    if (!adj.has(e.from_id)) adj.set(e.from_id, [])
    if (!adj.has(e.to_id)) adj.set(e.to_id, [])
    adj.get(e.from_id).push({ id: e.to_id, kind: e.kind, dir: 'out', note: e.note, confidence: e.confidence ?? 1 })
    // supersedes 只单向（新的取代旧的）；related/contradicts 视为无向
    if (e.kind !== 'supersedes') {
      adj.get(e.to_id).push({ id: e.from_id, kind: e.kind, dir: 'in', note: e.note, confidence: e.confidence ?? 1 })
    }
  }
  return { adj, edges, count: edges.length }
}

/** 某条记忆的邻居（depth 支持 2 跳，星图/解释用） */
export function neighbors(store, id, { depth = 1 } = {}) {
  const { adj } = loadEdges(store)
  return walkNeighbors(adj, id, depth)
}

export function walkNeighbors(adj, id, depth = 1) {
  const seen = new Set([id])
  let frontier = [id]
  const out = []
  for (let d = 1; d <= Math.max(1, Math.min(3, depth)); d++) {
    const next = []
    for (const cur of frontier) {
      for (const e of adj.get(cur) ?? []) {
        if (seen.has(e.id)) continue
        seen.add(e.id)
        next.push(e.id)
        out.push({ ...e, depth: d, via: cur })
      }
    }
    frontier = next
    if (!frontier.length) break
  }
  return out
}

/**
 * 一轮扩散激活：seed = 静态相关度（0~1 归一化），沿边把激活按 kind 权重 × decay 传给邻居。
 * 返回 Map<id, spread>（只含被传到的邻居，不含种子自己）。
 */
export function propagate(seedScores, adj, { decay = 0.55, kinds = KIND_WEIGHT, maxNbr = 6 } = {}) {
  const spread = new Map()
  for (const [id, seed] of seedScores) {
    if (!(seed > 0)) continue
    const list = (adj.get(id) ?? []).slice(0, maxNbr)
    for (const e of list) {
      const w = kinds[e.kind] ?? 0.5
      const v = seed * w * decay * (e.confidence ?? 1)
      if (v <= 0) continue
      spread.set(e.id, (spread.get(e.id) ?? 0) + v)
    }
  }
  return spread
}

/**
 * 连通分量（星图聚类）：从给定种子出发做 BFS，返回 Map<seed, component[]>。
 * 只在 rel 图上做，节点数上限可控。
 */
export function components(adj, seeds, { maxSize = 2000 } = {}) {
  const out = new Map()
  for (const seed of seeds) {
    if (out.has(seed)) continue
    const comp = []
    const seen = new Set([seed])
    const queue = [seed]
    while (queue.length && comp.length < maxSize) {
      const cur = queue.shift()
      comp.push(cur)
      for (const e of adj.get(cur) ?? []) {
        if (seen.has(e.id)) continue
        seen.add(e.id)
        queue.push(e.id)
      }
    }
    for (const id of comp) if (!out.has(id)) out.set(id, comp)
  }
  return out
}

/** 图的度分布（体检/星图调参用） */
export function degreeStats(adj) {
  let edges = 0
  let max = 0
  const hist = { 0: 0, 1: 0, 2: 0, '3-5': 0, '6+': 0 }
  for (const [, list] of adj) {
    const d = list.length
    edges += d
    if (d > max) max = d
    if (d === 0) hist[0]++
    else if (d === 1) hist[1]++
    else if (d === 2) hist[2]++
    else if (d <= 5) hist['3-5']++
    else hist['6+']++
  }
  return { nodes: adj.size, degreeSum: edges, maxDegree: max, hist }
}

/**
 * F2 星图数据面：节点（层级/项目/重要度/度）+ 边（kind）。
 * 只导出 active 记忆；孤儿节点默认不导出（星图要的是关系，不是全库）。
 */
export function exportGraph(rows, edges, { maxNodes = 3000, includeIsolated = false } = {}) {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const used = new Set()
  const outEdges = []
  for (const e of edges) {
    if (!byId.has(e.from_id) || !byId.has(e.to_id)) continue
    if (outEdges.length >= maxNodes * 3) break
    used.add(e.from_id)
    used.add(e.to_id)
    outEdges.push({ from: e.from_id, to: e.to_id, kind: e.kind, note: e.note ?? null })
  }
  const degree = new Map()
  for (const e of outEdges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1)
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1)
  }
  const nodes = []
  for (const r of rows) {
    if (!includeIsolated && !used.has(r.id)) continue
    if (nodes.length >= maxNodes) break
    nodes.push({
      id: r.id,
      level: r.level,
      label: (r.title || String(r.content ?? '').slice(0, 28)).replace(/\s+/g, ' ').trim(),
      project: r.project ?? null,
      importance: r.importance ?? 1,
      status: r.status,
      degree: degree.get(r.id) ?? 0,
    })
  }
  return { nodes, edges: outEdges, nodeCount: nodes.length, edgeCount: outEdges.length }
}
