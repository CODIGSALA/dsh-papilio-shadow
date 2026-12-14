/**
 * dsh-papilio-shadow — 记忆库体检（H2）
 * 与 DSH/papilio/src/doctor.mjs 同口径，但只依赖插件自身（可独立发布）。
 * 只读：不给修改建议之外的任何写操作。
 */

import { tokenize } from './scoring.js'
import { LEVELS } from './store.js'

const DAY = 86_400_000
const DUP_STRICT = 0.86
const DUP_LIKELY = 0.7
const DUP_THEME = 0.6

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

export function runDoctor(store, now = Date.now()) {
  const db = store.db
  const report = { at: now, sections: {}, issues: [], score: 100 }
  const rowsByLevel = {}
  const counts = {}
  let totalChars = 0
  for (const level of LEVELS) {
    const have = new Set(db.prepare(`PRAGMA table_info(${level})`).all().map((c) => c.name))
    const wanted = ['id', 'title', 'content', 'importance', 'keywords', 'status', 'project', 'subcategory', 'created_at', 'updated_at', 'last_accessed_at', 'corrected', 'valid_to', 'precision']
    const sel = wanted.filter((c) => have.has(c)).join(', ')
    rowsByLevel[level] = db.prepare(`SELECT ${sel} FROM ${level}`).all().map((r) => ({ project: null, subcategory: null, corrected: 0, ...r }))
    const c = { total: 0, active: 0, stale: 0, archived: 0, chars: 0 }
    for (const r of rowsByLevel[level]) {
      c.total++
      c[r.status] = (c[r.status] ?? 0) + 1
      if (r.status === 'active') { c.chars += (r.content ?? '').length; totalChars += (r.content ?? '').length }
    }
    counts[level] = c
  }
  report.sections.counts = counts
  report.sections.totalChars = totalChars

  // 容量纪律
  const sum = (list) => list.reduce((s, r) => s + (r.content ?? '').length, 0)
  const userActive = rowsByLevel.user.filter((r) => r.status === 'active')
  const globalRules = rowsByLevel.rules.filter((r) => r.status === 'active' && /^(全局|global)$/.test(r.project ?? ''))
  const soulActive = rowsByLevel.soul.filter((r) => r.status === 'active')
  const cap = {
    user: { n: userActive.length, limitN: 30, chars: sum(userActive), limitChars: 6000 },
    globalRules: { n: globalRules.length, limitN: 16, chars: sum(globalRules), limitChars: 6500 },
    soul: { n: soulActive.length, chars: sum(soulActive) },
  }
  cap.user.ok = cap.user.n <= cap.user.limitN && cap.user.chars <= cap.user.limitChars
  cap.globalRules.ok = cap.globalRules.n <= cap.globalRules.limitN && cap.globalRules.chars <= cap.globalRules.limitChars
  cap.firstTurnInjectChars = cap.user.chars + cap.globalRules.chars + cap.soul.chars
  report.sections.capacity = cap
  if (!cap.user.ok) { report.issues.push(`user 常驻层超预算：${cap.user.n}/${cap.user.limitN} 条 · ${cap.user.chars}/${cap.user.limitChars} 字`); report.score -= 8 }
  if (!cap.globalRules.ok) { report.issues.push(`全局 rules 超预算：${cap.globalRules.n}/${cap.globalRules.limitN} 条 · ${cap.globalRules.chars}/${cap.globalRules.limitChars} 字`); report.score -= 8 }

  // 重复三档
  const dups = []
  for (const level of LEVELS) {
    const list = rowsByLevel[level].filter((r) => r.status === 'active')
    const v = new Map(list.map((r) => [r.id, vecOf(`${r.title ?? ''} ${r.content ?? ''}`)]))
    const inv = new Map()
    for (const r of list) for (const t of new Set(tokenize(`${r.title ?? ''} ${r.content ?? ''}`))) {
      if (!inv.has(t)) inv.set(t, [])
      inv.get(t).push(r.id)
    }
    const cand = new Map()
    for (const ids of inv.values()) {
      if (ids.length > 40) continue
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const k = ids[i] < ids[j] ? `${ids[i]}|${ids[j]}` : `${ids[j]}|${ids[i]}`
        cand.set(k, (cand.get(k) ?? 0) + 1)
      }
    }
    for (const [k, shared] of cand) {
      if (shared < 5) continue
      const [a, b] = k.split('|')
      const sim = cosine(v.get(a), v.get(b))
      if (sim < DUP_THEME) continue
      const ra = list.find((r) => r.id === a), rb = list.find((r) => r.id === b)
      if ((ra.project ?? '') !== (rb.project ?? '')) continue
      dups.push({ level, sim: Math.round(sim * 1000) / 1000, a: a.slice(0, 8), b: b.slice(0, 8), aText: (ra.content ?? '').slice(0, 36), bText: (rb.content ?? '').slice(0, 36) })
    }
  }
  dups.sort((x, y) => y.sim - x.sim)
  const tiers = {
    strict: dups.filter((d) => d.sim >= DUP_STRICT).length,
    likely: dups.filter((d) => d.sim >= DUP_LIKELY && d.sim < DUP_STRICT).length,
    theme: dups.filter((d) => d.sim < DUP_LIKELY).length,
  }
  report.sections.duplicates = dups.slice(0, 12)
  report.sections.dupTiers = tiers
  if (tiers.strict) { report.issues.push(`几乎确定重复 ${tiers.strict} 对（≥${DUP_STRICT}）`); report.score -= Math.min(15, tiers.strict * 2) }
  if (tiers.likely) { report.issues.push(`疑似重复 ${tiers.likely} 对（${DUP_LIKELY}~${DUP_STRICT}）`); report.score -= Math.min(8, tiers.likely) }

  // 孤儿
  const allIds = new Set()
  for (const level of LEVELS) for (const r of rowsByLevel[level]) allIds.add(r.id)
  const orphans = { claim: 0, observation: 0, evidence: 0, rel: 0 }
  try { for (const r of db.prepare('SELECT memory_id FROM claim WHERE memory_id IS NOT NULL').all()) if (!allIds.has(r.memory_id)) orphans.claim++ } catch { /* no table */ }
  try { for (const r of db.prepare('SELECT memory_id FROM observation WHERE memory_id IS NOT NULL').all()) if (!allIds.has(r.memory_id)) orphans.observation++ } catch { /* no table */ }
  try {
    const claimIds = new Set(db.prepare('SELECT id FROM claim').all().map((r) => r.id))
    for (const r of db.prepare('SELECT claim_id FROM claim_evidence').all()) if (!claimIds.has(r.claim_id)) orphans.evidence++
  } catch { /* no table */ }
  try { for (const r of db.prepare('SELECT from_id, to_id FROM rel').all()) if (!allIds.has(r.from_id) || !allIds.has(r.to_id)) orphans.rel++ } catch { /* no table */ }
  const orphanTotal = Object.values(orphans).reduce((s, v) => s + v, 0)
  report.sections.orphans = orphans
  if (orphanTotal) { report.issues.push(`孤儿引用 ${orphanTotal} 条`); report.score -= Math.min(8, orphanTotal) }

  // 过期
  let expired = 0
  for (const level of LEVELS) {
    const have = new Set(db.prepare(`PRAGMA table_info(${level})`).all().map((c) => c.name))
    if (!have.has('valid_to')) continue
    expired += db.prepare(`SELECT COUNT(*) c FROM ${level} WHERE status='active' AND valid_to IS NOT NULL AND valid_to < ?`).get(now).c
  }
  report.sections.expired = expired
  if (expired) { report.issues.push(`有效期已过但仍 active：${expired} 条`); report.score -= Math.min(6, expired) }

  // 关键词
  let noKw = 0, thinKw = 0
  for (const level of LEVELS) for (const r of rowsByLevel[level]) {
    if (r.status !== 'active') continue
    let kws = []
    try { kws = JSON.parse(r.keywords ?? '[]') } catch { kws = [] }
    if (!Array.isArray(kws) || kws.length === 0) noKw++
    else if (kws.length < 3) thinKw++
  }
  report.sections.keywords = { noKeywords: noKw, thinKeywords: thinKw }
  if (noKw) { report.issues.push(`${noKw} 条 active 记忆没有关键词`); report.score -= Math.min(10, noKw / 3) }

  // 长期未被想起
  let old = 0
  for (const level of ['fact', 'lesson', 'topic']) for (const r of rowsByLevel[level]) {
    if (r.status !== 'active') continue
    const last = r.last_accessed_at ?? r.updated_at ?? r.created_at ?? 0
    if (now - last > 180 * DAY) old++
  }
  report.sections.staleCandidates = old
  report.score = Math.max(0, Math.round(report.score))
  return report
}

export function formatDoctor(report) {
  const lines = [`🩺 Papilio memory_doctor · 健康分 ${report.score}/100`, '']
  lines.push('【体量】')
  for (const [level, c] of Object.entries(report.sections.counts)) {
    if (!c.total) continue
    lines.push(`  ${level}  active ${c.active} · stale ${c.stale ?? 0} · archived ${c.archived ?? 0} · ${c.chars} 字`)
  }
  lines.push(`  合计 active ${report.sections.totalChars} 字`)
  const cap = report.sections.capacity
  lines.push('', '【容量纪律】')
  lines.push(`  user       ${cap.user.n}/${cap.user.limitN} 条 · ${cap.user.chars}/${cap.user.limitChars} 字  ${cap.user.ok ? '✅' : '❌'}`)
  lines.push(`  全局 rules ${cap.globalRules.n}/${cap.globalRules.limitN} 条 · ${cap.globalRules.chars}/${cap.globalRules.limitChars} 字  ${cap.globalRules.ok ? '✅' : '❌'}`)
  lines.push(`  首轮注入合计 ${cap.firstTurnInjectChars} 字`)
  const t = report.sections.dupTiers
  lines.push('', `【重复】确定 ${t.strict} · 疑似 ${t.likely} · 同主题 ${t.theme}`)
  for (const d of report.sections.duplicates.slice(0, 5)) lines.push(`  ${d.sim} [${d.level}] ${d.a} ↔ ${d.b}`)
  lines.push(`【孤儿】${JSON.stringify(report.sections.orphans)}`)
  lines.push(`【过期未归档】${report.sections.expired} 条 · 【关键词】无 ${report.sections.keywords.noKeywords} 条 · 少 ${report.sections.keywords.thinKeywords} 条`)
  lines.push(`【长期未被想起】${report.sections.staleCandidates} 条`)
  lines.push('', '【结论】')
  if (!report.issues.length) lines.push('  ✅ 没发现问题')
  else for (const i of report.issues) lines.push(`  ⚠️ ${i}`)
  return lines.join('\n')
}
