/**
 * dsh-papilio-shadow — B3 自我认知层（self）。
 *
 * lite 的 soul 层是「我是谁」的静态设定（名字、人设、铁律），由人写、很少变。
 * premium 的 self 层记的是**行为模式的变化**——「我后来变成了什么样」：
 *
 *   soul：名字 / 人设 / 铁律            ← 人给的设定
 *   self：最近我学会在动手前先报价再开工        ← 我从经历里长出来的
 *
 * 数据独立表（不动七层表），每条挂证据（observation/claim id），
 * 同一 trait 出现新描述时旧的自动 supersede（保留可查的历史），不覆盖删。
 */

export const SELF_TRAITS = [
  '说话方式',
  '工作方式',
  '判断倾向',
  '与人相处',
  '我的边界',
  '其他',
]

export const SELF_SCHEMA = `
CREATE TABLE IF NOT EXISTS self_model (
  id TEXT PRIMARY KEY,
  trait TEXT NOT NULL,
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.6,
  status TEXT NOT NULL DEFAULT 'active',
  evidence_refs TEXT NOT NULL DEFAULT '[]',
  valid_from INTEGER,
  valid_to INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_self_status ON self_model(status);
CREATE INDEX IF NOT EXISTS idx_self_trait ON self_model(trait);
`

/** 幂等建表（插件启动时调一次；老库无此表也能安全跑） */
export function ensureSelfSchema(db) {
  try {
    for (const stmt of SELF_SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) db.exec(stmt)
    return true
  } catch {
    return false
  }
}

function newSelfId(now = Date.now()) {
  return `s${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** 写一条自我认知；同 trait 的旧记录自动 supersede（不删除） */
export function recordSelf(store, { trait, content, confidence = 0.6, evidenceRefs = [], now = Date.now() }) {
  ensureSelfSchema(store.db)
  const t = String(trait ?? '').trim() || '其他'
  const text = String(content ?? '').trim()
  if (!text) throw new Error('recordSelf: content 不能为空')
  const conf = Math.max(0, Math.min(1, Number(confidence) || 0.6))

  // 同一 trait 已有 active 记录 → 旧的标 superseded（valid_to=now），保留历史
  const olds = store.db
    .prepare("SELECT id FROM self_model WHERE trait = ? AND status = 'active'")
    .all(t)
  const id = newSelfId(now)
  for (const o of olds) {
    store.db
      .prepare("UPDATE self_model SET status = 'superseded', valid_to = ?, updated_at = ? WHERE id = ?")
      .run(now, now, o.id)
  }
  store.db
    .prepare(
      `INSERT INTO self_model (id, trait, content, confidence, status, evidence_refs, valid_from, valid_to, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, NULL, ?, ?)`,
    )
    .run(id, t, text, conf, JSON.stringify(evidenceRefs ?? []), now, now, now)
  return { id, trait: t, superseded: olds.length }
}

export function listSelf(store, { status = 'active', limit = 50 } = {}) {
  ensureSelfSchema(store.db)
  const sql = status
    ? 'SELECT * FROM self_model WHERE status = ? ORDER BY updated_at DESC LIMIT ?'
    : 'SELECT * FROM self_model ORDER BY updated_at DESC LIMIT ?'
  const rows = status ? store.db.prepare(sql).all(status, limit) : store.db.prepare(sql).all(limit)
  return rows.map((r) => ({
    ...r,
    evidence_refs: (() => {
      try { return JSON.parse(r.evidence_refs ?? '[]') } catch { return [] }
    })(),
  }))
}

export function getSelf(store, id) {
  ensureSelfSchema(store.db)
  return store.db.prepare('SELECT * FROM self_model WHERE id = ?').get(id) ?? null
}

/** 修正/退役一条自我认知（不删，留历史） */
export function updateSelf(store, id, patch = {}) {
  ensureSelfSchema(store.db)
  const cur = getSelf(store, id)
  if (!cur) return null
  const sets = []
  const vals = []
  for (const k of ['trait', 'content', 'confidence', 'status']) {
    if (patch[k] === undefined) continue
    sets.push(`${k} = ?`)
    vals.push(k === 'confidence' ? Math.max(0, Math.min(1, Number(patch[k]) || 0)) : patch[k])
  }
  if (patch.status === 'superseded' || patch.status === 'retracted') {
    sets.push('valid_to = ?')
    vals.push(patch.valid_to ?? Date.now())
  }
  if (!sets.length) return cur
  sets.push('updated_at = ?')
  vals.push(Date.now(), id)
  store.db.prepare(`UPDATE self_model SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
  return getSelf(store, id)
}

export function selfStats(store) {
  ensureSelfSchema(store.db)
  try {
    const r = store.db
      .prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active FROM self_model")
      .get()
    return { total: r?.n ?? 0, active: r?.active ?? 0 }
  } catch {
    return { total: 0, active: 0 }
  }
}

/**
 * 注入小节：只放 active 且置信度 ≥0.5 的，按置信度降序，硬字数上限。
 * 文本保持稳定（不加时间戳），否则每轮前缀变化 → 缓存失效。
 */
export function selfSection(store, { maxChars = 600, minConfidence = 0.5 } = {}) {
  const rows = listSelf(store, { status: 'active', limit: 20 }).filter((r) => r.confidence >= minConfidence)
  if (!rows.length) return ''
  const lines = ['【自我认知 · 我的行为模式】']
  let used = 0
  for (const r of rows) {
    const line = `· [${r.trait}] ${r.content}`
    if (used + line.length > maxChars && used > 0) break
    lines.push(line)
    used += line.length
  }
  return lines.length > 1 ? lines.join('\n') : ''
}
