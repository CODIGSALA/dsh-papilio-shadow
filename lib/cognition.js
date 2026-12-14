/**
 * dsh-papilio-shadow — 认知层。
 *
 * 借自 Papilio 2.0 的四件事，按手机端规模重写：
 * 1. observation（观察）：用户原话/工具结果/文档要点作为证据源落库；
 * 2. claim（主张）：记忆的结构化表达，带 status / confidence / 版本 / 有效区间；
 * 3. evidence（证据）：claim ↔ observation 的引用，独立性强弱参与置信度；
 * 4. feedback（反馈）：用户纠错 → 置信度下调 + 主张 superseded，而不是直接删记忆。
 *
 * 与上游的差异（刻意的）：
 * - 不引入 Python 服务/REST/治理层，全部进程内；
 * - 不做自动语义推理，冲突只做"提示"，状态迁移必须由模型显式调用（可审计）；
 * - 旧记忆在下次写入/更新时惰性补 claim，不做一次性批量重写（迁移零风险）。
 */

import { cosine, bigramVector, extractKeywords } from './store.js'

const NEG_WORDS = ['不', '别', '禁止', '取消', '停止', '不要', '不准', '废除', '改成', '改为', '替代', '不再']

/** 记录一条观察（证据源）。 */
export function recordObservation(store, { kind = 'dialog', content, sessionId = null, memoryId = null, producer = 'dsh', meta = {} }) {
  const text = String(content || '').trim()
  if (!text) return null
  // 同一会话里完全重复的观察不重复落库（降低膨胀）
  const recent = store.listObservations({ memoryId, limit: 5 })
  if (recent.some((o) => o.content === text)) return null
  return store.addObservation({ kind, content: text, sessionId, memoryId, producer, meta })
}

/** 为记忆惰性建立 claim（已有 active claim 则跳过）。 */
export function ensureClaim(store, memory, { actor = 'dsh' } = {}) {
  if (!memory || !memory.id) return null
  const existing = store.activeClaimsOf(memory.id)
  if (existing.length > 0) return existing[0]
  const text = memory.title ? `${memory.title}：${memory.content}` : memory.content
  const confidence = defaultConfidence(memory)
  const id = store.addClaim({
    text: text.slice(0, 500),
    memoryId: memory.id,
    level: memory.level,
    status: 'active',
    confidence,
    validFrom: memory.valid_from ?? memory.created_at ?? null,
    reason: `ensure:${actor}`,
  })
  store.update(memory.id, { last_confirmed_at: memory.last_confirmed_at ?? Date.now(), confidence: memory.confidence ?? confidence })
  return store.getClaim(id)
}

export function defaultConfidence(memory) {
  // importance 映射到先验置信度；id 来自用户原话的层（user/lesson）更高
  const base = memory.level === 'user' || memory.level === 'lesson' ? 0.8 : 0.7
  const bump = Math.min(0.15, (memory.importance ?? 1) * 0.04)
  return Number(Math.min(0.95, base + bump).toFixed(3))
}

/**
 * 冲突候选检测（只提示，不改状态）。
 * 判据：同层/同项目、内容相似（0.35~0.9）、其中一方带否定或"改成/替代"类动词。
 */
export function detectConflicts(store, memory, { limit = 5 } = {}) {
  if (!memory) return []
  const target = bigramVector(memory.content)
  const out = []
  for (const level of ['fact', 'lesson', 'rules', 'user', 'project', 'topic']) {
    for (const r of store.list(level, { status: 'active' })) {
      if (r.id === memory.id) continue
      if (memory.project && r.project && !projectOverlap(memory.project, r.project)) continue
      const sim = cosine(target, bigramVector(r.content))
      if (sim < 0.45 || sim > 0.95) continue
      const negA = NEG_WORDS.some((w) => memory.content.includes(w))
      const negB = NEG_WORDS.some((w) => r.content.includes(w))
      if (!negA && !negB) continue
      out.push({ row: r, sim: Number(sim.toFixed(3)), negA, negB })
    }
  }
  out.sort((a, b) => b.sim - a.sim)
  return out.slice(0, limit)
}

function projectOverlap(a, b) {
  const pa = String(a).split(',').map((s) => s.trim()).filter(Boolean)
  const pb = String(b).split(',').map((s) => s.trim()).filter(Boolean)
  if (!pa.length || !pb.length) return true
  return pa.some((x) => pb.includes(x))
}

/** 推荐入口：显式注入检索函数，避免循环依赖 */
export function buildContextWith(store, query, { searchFn, limit = 12, maxChars = 6000, mode = 'current' } = {}) {
  const rows = []
  for (const level of ['fact', 'lesson', 'topic', 'rules', 'project']) {
    for (const r of store.list(level, { status: mode === 'history' ? null : 'active' })) rows.push(r)
  }
  const docs = rows.map(toDocFromRow)
  const hits = searchFn(query, docs, { topK: Math.max(1, Math.min(20, limit)) })
  const fragments = []
  let used = 0
  let trimmed = false
  for (const h of hits) {
    const r = h.doc.row
    const claims = store.activeClaimsOf(r.id)
    const evCount = r.evidence_count ?? 0
    const conf = r.confidence !== null && r.confidence !== undefined ? ` conf=${r.confidence}` : ''
    const segment = [
      `【${r.level}${r.project ? ` / ${r.project}` : ''}】 ${r.id}${conf}${evCount ? ` 证据×${evCount}` : ''}`,
      r.content,
      ...claims.slice(0, 3).map((c) => `  · 主张(${c.status}, v${c.version}): ${c.text.slice(0, 160)}`),
    ].join('\n')
    if (used + segment.length > maxChars) { trimmed = true; break }
    fragments.push({ id: r.id, level: r.level, project: r.project, text: segment, score: h.score })
    used += segment.length
  }
  const text = fragments.length
    ? `【相关记忆（按相关度）】\n\n${fragments.map((f) => f.text).join('\n\n')}`
    : '（未检索到相关记忆）'
  return { text, fragments, chars: used, trimmed }
}

function toDocFromRow(row) {
  const kw = Array.isArray(row.keywords) ? row.keywords.join(' ') : ''
  return {
    id: row.id, level: row.level, project: row.project ?? null, status: row.status,
    importance: row.importance ?? 1, created_at: row.created_at, updated_at: row.updated_at,
    title: row.title ?? '', content: row.content,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    tokens: tokenizeLite(`${row.title ?? ''} ${row.content} ${kw}`),
    row,
  }
}

function tokenizeLite(text) {
  const cps = Array.from(String(text || '').normalize('NFKC'))
  const out = []
  let i = 0
  while (i < cps.length) {
    const c = cps[i].codePointAt(0)
    const isCjk = (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf)
    const isLat = /[0-9a-zA-Z]/.test(cps[i])
    if (!isCjk && !isLat) { i++; continue }
    let j = i + 1
    while (j < cps.length) {
      const d = cps[j].codePointAt(0)
      const cjk2 = (d >= 0x4e00 && d <= 0x9fff) || (d >= 0x3040 && d <= 0x30ff) || (d >= 0x3400 && d <= 0x4dbf)
      const lat2 = /[0-9a-zA-Z]/.test(cps[j])
      if ((isCjk && !cjk2) || (isLat && !lat2)) break
      j++
    }
    const run = cps.slice(i, j)
    if (isCjk) { for (let k = 0; k + 1 < run.length; k++) out.push(run[k] + run[k + 1]) }
    else if (run.join('').length >= 2) out.push(run.join('').toLowerCase())
    i = j
  }
  return out
}

/** 记忆时间线：主张版本变化（谁在何时把什么改成了什么） */
export function timeline(store, { memoryId = null, project = null, limit = 50 } = {}) {
  const events = []
  let claims = []
  if (memoryId) claims = store.claimsOf(memoryId)
  else if (project) {
    const ids = []
    for (const level of ['project', 'fact', 'lesson', 'rules', 'topic']) {
      for (const r of store.list(level)) if (String(r.project || '').includes(project)) ids.push(r.id)
    }
    claims = ids.flatMap((id) => store.claimsOf(id))
  } else {
    claims = store.db.prepare('SELECT * FROM claim ORDER BY created_at DESC LIMIT ?').all(limit)
  }
  for (const c of claims) {
    events.push({ at: c.created_at, kind: 'claim_created', claimId: c.id, memoryId: c.memory_id, status: c.status, text: c.text })
    if (c.updated_at && c.updated_at !== c.created_at) {
      events.push({ at: c.updated_at, kind: `claim_${c.status}`, claimId: c.id, memoryId: c.memory_id, status: c.status, reason: c.reason, text: c.text })
    }
  }
  for (const id of new Set(claims.map((c) => c.memory_id).filter(Boolean))) {
    for (const f of store.feedbackOf(id)) {
      events.push({ at: f.created_at, kind: 'feedback', memoryId: id, useful: f.useful, incorrect: f.incorrect, note: f.note })
    }
  }
  events.sort((a, b) => a.at - b.at)
  return events.slice(-limit)
}

/** 为一条记忆补齐观察证据（把记忆正文自身作为 observation 引用） */
export function attachSelfEvidence(store, memory) {
  if (!memory) return null
  const claim = ensureClaim(store, memory)
  if (!claim) return null
  const existing = store.evidenceOf(claim.id)
  if (existing.length > 0) return claim
  const obsId = recordObservation(store, {
    kind: 'memory', content: memory.content, memoryId: memory.id,
    producer: 'dsh', meta: { level: memory.level, source_session: memory.source_session ?? null },
  })
  if (obsId) store.addEvidence({ claimId: claim.id, evidenceRef: obsId, relation: 'supports', note: 'self' })
  return claim
}

export { extractKeywords }
