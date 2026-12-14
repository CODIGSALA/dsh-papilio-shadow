/**
 * dsh-papilio-shadow — 确定性整理（E1）+ 遗忘台账（A3）
 *
 * 与 memory_dream 的分工：
 *   - memory_dream：**调模型**的整理（提炼、重写、补关键词），贵、需要判断；
 *   - memory_tidy：**纯规则**的整理（归档过期、合并高相似重复、todo 完结），免费、可回放。
 *
 * 安全默认：不传 `apply` 就是 dry-run，只出计划不动库。
 * 任何真实改动都写 forget_log（含改前快照），可人工回放恢复。
 */

import { tokenize } from './scoring.js'
import { LEVELS } from './store.js'

const DAY = 86_400_000
const DUP_MERGE = 0.86        // 自动合并阈值（只并几乎确定的）
const DUP_REPORT = 0.7        // 只报告不合并的阈值

function vecOf(text) {
  const v = new Map()
  for (const t of tokenize(text)) v.set(t, (v.get(t) || 0) + 1)
  return v
}
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0
  for (const x of a.values()) na += x * x
  for (const x of b.values()) nb += x * x
  for (const [k, x] of a) { const y = b.get(k); if (y) dot += x * y }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0
}

/** 生成整理计划（只读） */
export function planTidy(store, { now = Date.now(), staleAfterDays = 400 } = {}) {
  const db = store.db
  const plan = { expired: [], duplicates: [], reportOnly: [], staleTodos: [], silent: [] }

  // 1) 过期：valid_to 到了还 active → 归档
  for (const level of LEVELS) {
    const have = new Set(db.prepare(`PRAGMA table_info(${level})`).all().map((c) => c.name))
    if (!have.has('valid_to')) continue
    for (const r of db.prepare(`SELECT id, content, valid_to FROM ${level} WHERE status='active' AND valid_to IS NOT NULL AND valid_to < ?`).all(now)) {
      plan.expired.push({ level, id: r.id, reason: `有效期到 ${new Date(r.valid_to).toISOString().slice(0, 10)}`, preview: String(r.content ?? '').slice(0, 50) })
    }
  }

  // 2) 重复：同层同项目、相似度 ≥0.86 → 保留较新的一条，另一条归档
  for (const level of LEVELS) {
    const have = new Set(db.prepare(`PRAGMA table_info(${level})`).all().map((c) => c.name))
    const sel = ['id', 'content', 'title', 'project', 'updated_at', 'created_at'].filter((c) => have.has(c)).join(', ')
    const rows = db.prepare(`SELECT ${sel} FROM ${level} WHERE status='active'`).all().map((r) => ({ project: null, ...r }))
    const v = new Map(rows.map((r) => [r.id, vecOf(`${r.title ?? ''} ${r.content ?? ''}`)]))
    const inv = new Map()
    for (const r of rows) for (const t of new Set(tokenize(`${r.title ?? ''} ${r.content ?? ''}`))) {
      if (!inv.has(t)) inv.set(t, [])
      inv.get(t).push(r.id)
    }
    const seenPair = new Set()
    for (const ids of inv.values()) {
      if (ids.length > 40) continue
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const [a, b] = ids[i] < ids[j] ? [ids[i], ids[j]] : [ids[j], ids[i]]
        const key = `${a}|${b}`
        if (seenPair.has(key)) continue
        seenPair.add(key)
        const ra = rows.find((r) => r.id === a), rb = rows.find((r) => r.id === b)
        if ((ra.project ?? '') !== (rb.project ?? '')) continue
        const sim = cosine(v.get(a), v.get(b))
        if (sim < DUP_REPORT) continue
        const keep = (ra.updated_at ?? 0) >= (rb.updated_at ?? 0) ? ra : rb
        const drop = keep === ra ? rb : ra
        const item = { level, sim: Math.round(sim * 1000) / 1000, keep: keep.id, drop: drop.id, keepPreview: String(keep.content ?? '').slice(0, 40), dropPreview: String(drop.content ?? '').slice(0, 40) }
        if (sim >= DUP_MERGE) plan.duplicates.push(item)
        else plan.reportOnly.push(item)
      }
    }
  }

  // 3) todo 完结：**只报告不自动改**（正则会误判"待办里提到完成"，交给人工确认）
  try {
    for (const r of db.prepare("SELECT id, content FROM project WHERE status='active' AND subcategory='todo'").all()) {
      const text = String(r.content ?? '')
      if (/已完成|已上线|已修/.test(text) && !/待办|未定论|还没|尚未|待确认/.test(text)) {
        plan.reportOnly.push({ level: 'project', sim: 0, keep: r.id, drop: '', keepPreview: text.slice(0, 46), kind: 'todo-maybe-done' })
      }
    }
  } catch { /* ignore */ }

  // 4) 静默候选：低重要度 + 长期未被想起（只报告，不动）
  const cutoff = now - staleAfterDays * DAY
  for (const level of ['fact', 'lesson', 'topic']) {
    for (const r of db.prepare(`SELECT id, content, importance, last_accessed_at, updated_at FROM ${level} WHERE status='active'`).all()) {
      if ((r.importance ?? 1) > 1) continue
      const last = r.last_accessed_at ?? r.updated_at ?? 0
      if (last && last < cutoff) plan.silent.push({ level, id: r.id, days: Math.floor((now - last) / DAY), preview: String(r.content ?? '').slice(0, 40) })
    }
  }

  plan.summary = {
    expired: plan.expired.length,
    duplicates: plan.duplicates.length,
    reportOnly: plan.reportOnly.length,
    staleTodos: 0,
    silent: plan.silent.length,
  }
  return plan
}

/** 执行计划（写库前必须用户点头）。audit 用于写 forget_log。 */
export function applyTidy(store, plan, { audit = null, now = Date.now() } = {}) {
  const done = []
  const snapshotOf = (level, id) => {
    try {
      const r = store.get(id)
      return r ? { id, level, content: r.content, title: r.title, keywords: r.keywords, status: r.status } : null
    } catch { return null }
  }
  for (const item of plan.expired) {
    const snap = snapshotOf(item.level, item.id)
    try {
      store.update(item.id, { status: 'archived' })
      audit?.logForget?.({ memoryId: item.id, level: item.level, action: 'archived', reason: item.reason, snapshot: snap })
      done.push({ action: 'archived', level: item.level, id: item.id, why: item.reason })
    } catch (e) { done.push({ action: 'failed', id: item.id, why: String(e?.message ?? e) }) }
  }
  for (const item of plan.duplicates) {
    const snap = snapshotOf(item.level, item.drop)
    try {
      store.update(item.drop, { status: 'archived' })
      store.addRelation?.({ fromId: item.keep, toId: item.drop, kind: 'supersedes', note: `tidy 合并 sim=${item.sim}`, confidence: item.sim })
      audit?.logForget?.({ memoryId: item.drop, level: item.level, action: 'merge', reason: `与 ${item.keep} 重复 sim=${item.sim}`, snapshot: snap })
      done.push({ action: 'merged', level: item.level, id: item.drop, into: item.keep, sim: item.sim })
    } catch (e) { done.push({ action: 'failed', id: item.drop, why: String(e?.message ?? e) }) }
  }
  return done
}
