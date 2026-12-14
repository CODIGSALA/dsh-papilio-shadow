#!/usr/bin/env node
/**
 * dsh-papilio-shadow — 离线自测（不依赖宿主）。
 *
 * 在库副本上跑：首轮注入 / 关键词命中 / 检索 / 项目全景 / 写入去重 / 主张迁移 / 纠错。
 * 用法：node lib/selftest.js [--workspace <ws>] [--db <path>]
 */

import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, memoryDbPath, LEVELS, extractKeywords } from './store.js'
import { buildInjection, buildHitInjection, buildProjectSection, buildReinjection } from './inject.js'
import { search, toDoc, findSimilar } from './bm25.js'
import { ensureClaim, recordObservation, detectConflicts, buildContextWith, timeline } from './cognition.js'
import { SYSTEM_GUIDE } from './prompts.js'
import { DREAM_DEFAULTS, collectDreamStates, dreamNudge, inQuietHours, markDreamPrompted } from './dream.js'

const args = process.argv.slice(2)
let workspace = process.env.DSH_WORKSPACE || process.cwd()
let dbPath = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--workspace') workspace = args[++i]
  if (args[i] === '--db') dbPath = args[++i]
}

const results = []
const check = (name, fn) => {
  try {
    const r = fn()
    results.push({ name, ok: true, detail: r })
    console.log(`✅ ${name}${r ? ` — ${typeof r === 'string' ? r : JSON.stringify(r).slice(0, 200)}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, error: e.message })
    console.log(`❌ ${name} — ${e.message}`)
  }
}

// 1) 准备隔离副本（真库只读复制，测试写入不污染）
const src = dbPath ?? memoryDbPath(workspace)
if (!existsSync(src)) {
  console.log(`数据库不存在：${src}`)
  process.exit(1)
}
const tmp = mkdtempSync(join(tmpdir(), 'mnemo-selftest-'))
const copy = join(tmp, 'memory.db')
{ // 一致性复制：VACUUM INTO 会带上 WAL 里未 checkpoint 的最新事务
  const sdb = new DatabaseSync(src)
  sdb.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`)
  sdb.close()
}
const store = new Store(copy)

check('库可打开且条数完整', () => {
  const s = store.stats()
  const total = LEVELS.reduce((a, l) => a + s[l], 0)
  return { total, ...Object.fromEntries(LEVELS.map((l) => [l, s[l]])) }
})

check('首轮注入正文可生成', () => {
  const inj = buildInjection(store, tmp, 'selftest-session', {}, '.dsh-meow')
  if (!inj) throw new Error('注入为空')
  const lines = inj.text.split('\n')
  return { chars: inj.text.length, ids: inj.injectedIds.length, head: lines.slice(0, 3).join(' | ') }
})

check('注入含四段框架词', () => {
  const inj = buildInjection(store, tmp, 'selftest-session2', {}, '.dsh-meow')
  const need = ['===== 长期记忆 =====', '【关于你】', '【关于user】', '【设计原则】']
  const missing = need.filter((n) => !inj.text.includes(n))
  if (missing.length) throw new Error(`缺: ${missing.join(',')}`)
  return '四段齐全'
})

check('关键词命中注入', () => {
  const hit = buildHitInjection(store, tmp, 'selftest-session3', 'dsh 插件 重启 崩溃 权限', { hitTopK: 2 }, '.dsh-meow')
  if (!hit) return '（本轮无命中，属正常）'
  return { chars: hit.text.length, ids: hit.injectedIds.length, head: hit.text.split('\n')[0] }
})

check('检索返回相关条目', () => {
  const docs = store.listAll(['fact', 'lesson', 'rules', 'topic'], { status: 'active' }).map(toDoc)
  const hits = search('记忆插件 部署 sqlite', docs, { topK: 5 })
  if (hits.length === 0) throw new Error('无结果')
  return hits.map((h) => `${h.doc.level}:${h.doc.id.slice(0, 8)}:${h.score.toFixed(2)}`)
})

check('项目全景可生成', () => {
  const names = store.listProjectNames()
  if (!names.length) throw new Error('无项目')
  const sec = buildProjectSection(store, names[0])
  if (!sec) throw new Error('空')
  return { project: names[0], chars: sec.text.length, ids: sec.ids.length }
})

check('关键词自动提取', () => {
  const kws = extractKeywords('记忆插件迁移到本地版本，兼容 meow-memory 的 SQLite 数据库结构与工具语义', 12)
  if (kws.length < 8) throw new Error(`只提取到 ${kws.length} 个`)
  return kws.join('/')
})

check('写入 + 去重合并', () => {
  const kw = ['测试', '写入', '去重', '合并', '记忆', '插件', 'selftest', '验证']
  const id1 = store.insert('fact', { content: '自测条目：记忆插件写入验证 A', importance: 1, keywords: kw, project: '全局' })
  store.insert('fact', { content: '自测条目：记忆插件写入验证 A', importance: 1, keywords: kw, project: '全局' })
  const dup = store.findDuplicate('fact', '自测条目：记忆插件写入验证 A', '全局')
  if (!dup || dup.row.id !== id1) throw new Error('去重未命中')
  return { id: id1.slice(0, 8), sim: dup.sim.toFixed(2) }
})

check('认知层：观察 → 主张 → 证据 → 迁移 → 时间线', () => {
  const id = store.insert('lesson', { content: '自测：纠错链路应当先降置信度再迁移主张', importance: 2, keywords: ['自测', '纠错', '主张'], project: '全局' })
  const row = store.get(id)
  const claim = ensureClaim(store, row)
  if (!claim) throw new Error('主张未建立')
  const obs = recordObservation(store, { kind: 'correction', content: '用户说这条记错了', memoryId: id })
  store.addEvidence({ claimId: claim.id, evidenceRef: obs, relation: 'supports' })
  store.addFeedback({ memoryId: id, incorrect: true, kind: 'fact_correction', note: '自测' })
  const afterFb = store.get(id)
  const moved = store.transitionClaim(claim.id, 'superseded', { reason: '自测迁移', evidenceRefs: [obs] })
  const tl = timeline(store, { memoryId: id, limit: 20 })
  if (moved.status !== 'superseded') throw new Error('迁移失败')
  if (afterFb.confidence >= 0.7) throw new Error(`置信度未下调: ${afterFb.confidence}`)
  if (tl.length < 2) throw new Error(`时间线事件不足: ${tl.length}`)
  return { claim: claim.id.slice(0, 8), confidence: afterFb.confidence, status: moved.status, events: tl.length }
})

check('冲突提示（只提示不改状态）', () => {
  const id = store.insert('fact', { content: '自测：记忆插件默认走虚拟屏操作', importance: 2, keywords: ['自测', '虚拟屏'], project: '全局' })
  const other = store.insert('fact', { content: '自测：记忆插件不再走虚拟屏操作，改为物理屏', importance: 2, keywords: ['自测', '物理屏'], project: '全局' })
  const conflicts = detectConflicts(store, store.get(other))
  store.db.prepare('DELETE FROM fact WHERE id = ?').run(id)
  store.db.prepare('DELETE FROM fact WHERE id = ?').run(other)
  if (!conflicts.length) throw new Error('未检出冲突')
  return conflicts.map((c) => `${c.row.id.slice(0, 8)}(sim=${c.sim})`)
})

check('预算化上下文', () => {
  const built = buildContextWith(store, '记忆插件 迁移 sqlite', { searchFn: search, limit: 6, maxChars: 3000 })
  if (!built.fragments.length) throw new Error('无片段')
  return { count: built.fragments.length, chars: built.chars }
})

check('压缩重注入', () => {
  const r = buildReinjection(store, tmp, 'selftest-session', {}, '.dsh-meow')
  if (!r) return '（本会话无记录，属正常）'
  return { chars: r.text.length, ids: r.injectedIds.length }
})

check('dream 峰时抑制', () => {
  // 北京时间固定点：峰时前 15 分钟开始抑制
  const at = (iso) => Date.parse(iso)
  const cases = [
    ['2026-11-11T08:44:00+08:00', false],
    ['2026-11-11T08:45:00+08:00', true],
    ['2026-11-11T11:59:00+08:00', true],
    ['2026-11-11T12:00:00+08:00', false],
    ['2026-11-11T13:45:00+08:00', true],
    ['2026-11-11T17:59:00+08:00', true],
    ['2026-11-11T18:00:00+08:00', false],
    ['2026-11-11T03:00:00+08:00', false],
    ['2026-11-11T23:30:00+08:00', false],
  ]
  const bad = cases.filter(([iso, want]) => inQuietHours(at(iso)) !== want)
  if (bad.length) throw new Error('不符预期：' + JSON.stringify(bad))
  return `${cases.length} 个时间点全对`
})

check('dream 触发条件', () => {
  const now = Date.parse('2026-11-11T23:00:00+08:00')
  const sid = 'selftest-dream-session'
  const reset = () => {
    store.db.prepare('DELETE FROM windows WHERE session_id = ?').run(sid)
    store.db.prepare("DELETE FROM dream_meta WHERE key = ?").run('auto_prompt:' + sid)
  }
  reset()
  store.touchWindow(sid, tmp)
  store.db.prepare('UPDATE windows SET last_event_time = ? WHERE session_id = ?').run(now - 4 * 3600 * 1000, sid)
  const prev = store.getWindow(sid).last_event_time

  // 空闲 4h → 触发
  const n1 = dreamNudge({ store, sid, prevActive: prev, now })
  if (!n1 || !n1.text.includes('[papilio-dream]')) throw new Error('空闲 4h 未触发')

  // 冷却期内（刚提示过）→ 不触发
  markDreamPrompted(store, sid, now)
  if (dreamNudge({ store, sid, prevActive: prev, now: now + 3600 * 1000 }) !== null) throw new Error('冷却期仍在提示')

  // 空闲只有 1h → 不触发
  store.db.prepare("DELETE FROM dream_meta WHERE key = ?").run('auto_prompt:' + sid)
  if (dreamNudge({ store, sid, prevActive: now - 3600 * 1000, now }) !== null) throw new Error('空闲不足仍提示')

  // 空闲 6h 但落在峰时（10:00）→ 不触发
  const peak = Date.parse('2026-11-11T10:00:00+08:00')
  if (dreamNudge({ store, sid, prevActive: peak - 6 * 3600 * 1000, now: peak }) !== null) throw new Error('峰时未抑制')

  reset()
  return { idle4h: 'ok', cooldown: 'ok', tooShort: 'ok', peak: 'ok', quietRanges: DREAM_DEFAULTS.quietRanges.length }
})

check('dream 状态：月牙/呼吸灯数据面', () => {
  const ws = join(tmp, 'ws-dream')
  mkdirSync(join(ws, '.dsh-meow'), { recursive: true })
  const s2 = new Store(join(ws, '.dsh-meow', 'memory.db'))
  const sid = 'selftest-dream-icon'
  s2.touchWindow(sid, ws)

  s2.markDreaming(sid)
  let st = collectDreamStates([{ header: { cwd: ws } }], '.dsh-meow')
  if (!st.dreaming.includes(sid)) throw new Error('整理中没报 dreaming')

  s2.markDreamed(sid)
  st = collectDreamStates([{ header: { cwd: ws } }], '.dsh-meow')
  if (!st.dreamed.includes(sid)) throw new Error('整理完没报 dreamed')
  if (st.dreaming.includes(sid)) throw new Error('整理完仍报 dreaming')

  // 之后又有新活动 → 月牙该消失（+5ms：同毫秒内 last_event_time 会等于 last_dream_time，判不出来）
  const dreamAt = s2.getWindow(sid).last_dream_time ?? Date.now()
  s2.db.prepare('UPDATE windows SET last_event_time = ? WHERE session_id = ?').run(dreamAt + 5, sid)
  st = collectDreamStates([{ header: { cwd: ws } }], '.dsh-meow')
  if (st.dreamed.includes(sid)) throw new Error('有新活动后仍报 dreamed')

  s2.close()
  return { dreaming: 'ok', dreamed: 'ok', staleCleared: 'ok' }
})

check('系统手册完整', () => {
  if (!SYSTEM_GUIDE.includes('memory_claim')) throw new Error('手册缺认知层说明')
  return { chars: SYSTEM_GUIDE.length }
})

const failed = results.filter((r) => !r.ok)
console.log('')
console.log(`—— 自测完成：${results.length - failed.length}/${results.length} 通过 ——`)
store.close()
process.exit(failed.length ? 1 : 0)
