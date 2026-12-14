/**
 * dsh-papilio-shadow — 检索层（BM25 + 关键词命中 + 记忆衰减）。
 *
 * 与 meow-memory 同源分词口径（CJK 相邻 bigram / 拉丁整词），保证同一 query
 * 在旧插件与新插件下命中同一批记忆——迁移前后检索结果可比。
 */

import { extractKeywords } from './store.js'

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

/** 近期权重（艾宾浩斯式衰减）：高 importance 豁免衰减。 */
export function recencyWeight(ageMs, importance = 1) {
  if (importance >= 4) return 1
  const days = ageMs / 86_400_000
  const halfLife = importance >= 3 ? 90 : importance >= 2 ? 45 : 21
  return Math.pow(0.5, days / halfLife)
}

/**
 * 把一行记忆转成检索文档。
 * 文档文本 = title + content + keywords（关键词参与检索但不主导）。
 */
export function toDoc(row) {
  const kw = Array.isArray(row.keywords) ? row.keywords.join(' ') : ''
  return {
    id: row.id,
    level: row.level,
    project: row.project ?? null,
    status: row.status,
    importance: row.importance ?? 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    title: row.title ?? '',
    content: row.content,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    tokens: tokenize(`${row.title ?? ''} ${row.content} ${kw}`),
    row,
  }
}

function idfOf(df, n) {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5))
}

/** BM25 + 近期权重 + importance 微调 */
export function search(query, docs, { topK = 10, k1 = 1.2, b = 0.75, now = Date.now() } = {}) {
  const qTokens = [...new Set(tokenize(query))]
  if (qTokens.length === 0 || docs.length === 0) return []
  const n = docs.length
  const avgLen = docs.reduce((s, d) => s + d.tokens.length, 0) / n || 1
  const df = new Map()
  for (const t of qTokens) {
    let c = 0
    for (const d of docs) if (d.tokens.includes(t)) c++
    df.set(t, c)
  }
  const hits = []
  for (const d of docs) {
    const tf = new Map()
    for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1)
    let score = 0
    for (const t of qTokens) {
      const f = tf.get(t)
      if (!f) continue
      const dl = d.tokens.length || 1
      score += idfOf(df.get(t) || 0, n) * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / avgLen)))
    }
    if (score <= 0) continue
    const age = Math.max(0, now - (d.updated_at || d.created_at || now))
    const w = recencyWeight(age, d.importance)
    hits.push({ doc: d, raw: score, score: score * (0.75 + 0.25 * w) * (1 + 0.04 * (d.importance || 1)) })
  }
  hits.sort((a, b2) => b2.score - a.score)
  return hits.slice(0, topK)
}

/**
 * 关键词命中打分（注入链路专用）：
 * 用 query 的 token 覆盖 doc.keywords 的比例 + BM25 词面命中，要求至少 2 个 token 命中。
 */
export function keywordHitScore(query, docs, { topK = 2, minCoverage = 0.15, minHits = 2, now = Date.now() } = {}) {
  const qTokens = [...new Set(tokenize(query))]
  if (qTokens.length === 0) return []
  const hits = []
  for (const d of docs) {
    if (!d.keywords || d.keywords.length === 0) {
      // 无关键词条目退化到内容命中（不应发生，但别让它们永远不命中）
      const kws = extractKeywords(d.content, 12)
      d.keywords = kws
    }
    const kwSet = new Set()
    for (const k of d.keywords) for (const t of tokenize(k)) kwSet.add(t)
    let kwHits = 0
    for (const t of qTokens) if (kwSet.has(t)) kwHits++
    const bodySet = new Set(d.tokens)
    let bodyHits = 0
    for (const t of qTokens) if (bodySet.has(t)) bodyHits++
    const coverage = kwHits / Math.max(1, Math.min(qTokens.length, 12))
    const total = kwHits + bodyHits * 0.5
    if (total < minHits || coverage < minCoverage) continue
    const age = Math.max(0, now - (d.updated_at || d.created_at || now))
    const w = recencyWeight(age, d.importance)
    hits.push({
      doc: d,
      coverage,
      hits: kwHits,
      score: total * (0.6 + 0.4 * coverage) * (0.7 + 0.3 * w) * (1 + 0.05 * (d.importance || 1)),
    })
  }
  hits.sort((a, b2) => b2.score - a.score)
  return hits.slice(0, topK)
}

/** 按 id 找相似条目（bigram 词频余弦），用于查重/找冲突 */
export function findSimilar(targetId, docs, k = 5) {
  const target = docs.find((d) => d.id === targetId)
  if (!target) return []
  const tv = vecOf(target.content)
  const out = []
  for (const d of docs) {
    if (d.id === targetId) continue
    const sim = cosineVec(tv, vecOf(d.content))
    if (sim > 0.05) out.push({ doc: d, sim })
  }
  out.sort((a, b) => b.sim - a.sim)
  return out.slice(0, k)
}

function vecOf(text) {
  const v = new Map()
  for (const t of tokenize(text)) v.set(t, (v.get(t) || 0) + 1)
  return v
}

function cosineVec(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let dot = 0, na = 0, nb = 0
  for (const x of a.values()) na += x * x
  for (const x of b.values()) nb += x * x
  for (const [k, x] of a) { const y = b.get(k); if (y) dot += x * y }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb))
}
