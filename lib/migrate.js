#!/usr/bin/env node
/**
 * dsh-papilio-shadow — 迁移与校验 CLI。
 *
 * 用法：
 *   node lib/migrate.js --workspace <workspace> check      # 只读体检（不写）
 *   node lib/migrate.js --workspace <ws> backup                        # 一致性备份
 *   node lib/migrate.js --workspace <ws> upgrade [--claims]            # 建表/加列（可选回填主张）
 *   node lib/migrate.js --workspace <ws> verify                        # 迁移后校验
 *
 * 迁移是**幂等**的：重复执行只补缺的列/表，不动已有数据。
 */

import { existsSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Store, LEVELS, memoryDbPath, backupStore } from './store.js'
import { search, toDoc } from './bm25.js'
import { attachSelfEvidence } from './cognition.js'

function parseArgs(argv) {
  const out = { cmd: 'check', workspace: process.cwd(), claims: false, dir: '.dsh-meow', sample: 5 }
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--workspace' || a === '-w') out.workspace = argv[++i]
    else if (a === '--dir') out.dir = argv[++i]
    else if (a === '--claims') out.claims = true
    else if (a === '--sample') out.sample = Number(argv[++i])
    else if (a.startsWith('--')) throw new Error(`未知参数 ${a}`)
    else rest.push(a)
  }
  if (rest.length) out.cmd = rest[0]
  return out
}

function counts(store) {
  const out = {}
  for (const level of LEVELS) out[level] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${level}`).get().n
  return out
}

function check(args) {
  const dbPath = memoryDbPath(args.workspace, args.dir)
  if (!existsSync(dbPath)) {
    console.log(JSON.stringify({ ok: false, code: 'db_missing', path: dbPath }, null, 2))
    return 1
  }
  // 只读体检：不经 Store（其构造会 ensureSchema 写库）
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const quick = db.prepare('PRAGMA quick_check').get()['quick_check']
  const before = {}
  for (const level of LEVELS) before[level] = db.prepare(`SELECT COUNT(*) AS n FROM ${level}`).get().n
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
  const cognitiveTables = ['observation', 'claim', 'claim_evidence', 'rel', 'feedback'].every((t) => tables.has(t))
  const cog = {}
  for (const t of ['observation', 'claim', 'feedback']) {
    try { cog[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n } catch { cog[t] = 0 }
  }
  let schemaVersion = 1
  try { const r = db.prepare("SELECT value FROM kv WHERE key='schema_version'").get(); if (r) schemaVersion = Number(r.value) } catch { /* 旧库无 kv */ }
  const extraCols = (() => {
    try { return db.prepare('PRAGMA table_info(fact)').all().map((c) => c.name) } catch { return [] }
  })()
  const out = {
    ok: quick === 'ok',
    db: dbPath,
    sizeBytes: statSync(dbPath).size,
    quickCheck: quick,
    schemaVersion,
    cognitiveTables,
    extraColsInFact: extraCols.filter((c) => ['confidence', 'valid_from', 'valid_to', 'last_confirmed_at', 'evidence_count', 'claim_count'].includes(c)),
    counts: before,
    total: Object.values(before).reduce((a, b) => a + b, 0),
    cognitive: cog,
  }
  console.log(JSON.stringify(out, null, 2))
  db.close()
  return out.ok ? 0 : 2
}

function backup(args) {
  const dst = backupStore(args.workspace, args.dir)
  console.log(JSON.stringify({ ok: Boolean(dst), backup: dst }, null, 2))
  return dst ? 0 : 1
}

function upgrade(args) {
  const dbPath = memoryDbPath(args.workspace, args.dir)
  const store = new Store(dbPath) // 构造即 ensureSchema（建表 + 加列）
  const before = counts(store)
  let claimsCreated = 0
  if (args.claims) {
    for (const level of LEVELS) {
      for (const r of store.list(level, { status: 'active' })) {
        if (store.activeClaimsOf(r.id).length > 0) continue
        const c = attachSelfEvidence(store, r)
        if (c) claimsCreated++
      }
    }
  }
  const after = counts(store)
  const s = store.stats()
  console.log(JSON.stringify({
    ok: true,
    db: dbPath,
    schemaVersion: store.getSchemaVersion(),
    countsBefore: before,
    countsAfter: after,
    rowsUnchanged: JSON.stringify(before) === JSON.stringify(after),
    claimsCreated,
    cognitive: { observation: s.observation, claim: s.claim, feedback: s.feedback },
  }, null, 2))
  store.close()
  return 0
}

function verify(args) {
  const dbPath = memoryDbPath(args.workspace, args.dir)
  const store = new Store(dbPath)
  const quick = store.db.prepare('PRAGMA quick_check').get()['quick_check']
  const problems = []
  if (quick !== 'ok') problems.push(`quick_check=${quick}`)
  // 必填字段完整性
  for (const level of LEVELS) {
    const bad = store.db.prepare(`SELECT COUNT(*) AS n FROM ${level} WHERE content IS NULL OR content = ''`).get().n
    if (bad > 0) problems.push(`${level} 有 ${bad} 条空 content`)
    const badKw = store.db.prepare(`SELECT COUNT(*) AS n FROM ${level} WHERE keywords IS NULL OR keywords = ''`).get().n
    if (badKw > 0) problems.push(`${level} 有 ${badKw} 条空 keywords`)
  }
  // 抽样检索自检
  const samples = []
  for (const level of ['fact', 'lesson', 'user']) {
    const rows = store.list(level, { status: 'active' }).slice(0, args.sample)
    for (const r of rows) {
      const docs = store.listAll(['fact', 'lesson', 'rules', 'topic'], { status: 'active' }).map(toDoc)
      const q = (r.keywords || []).slice(0, 3).join(' ') || r.content.slice(0, 20)
      const hits = search(q, docs, { topK: 5 })
      samples.push({ level, id: r.id, query: q, hitSelf: hits.some((h) => h.doc.id === r.id), top1: hits[0]?.doc.id ?? null })
    }
  }
  const selfRate = samples.length ? samples.filter((s) => s.hitSelf).length / samples.length : 1
  if (selfRate < 0.5) problems.push(`抽样自命中率偏低 ${(selfRate * 100).toFixed(0)}%`)
  const out = {
    ok: problems.length === 0,
    db: dbPath,
    quickCheck: quick,
    counts: counts(store),
    schemaVersion: store.getSchemaVersion(),
    stats: store.stats(),
    selfHitRate: Number(selfRate.toFixed(3)),
    samples: samples.slice(0, 6),
    problems,
  }
  console.log(JSON.stringify(out, null, 2))
  store.close()
  return out.ok ? 0 : 3
}

const args = parseArgs(process.argv.slice(2))
const cmds = { check, backup, upgrade, verify }
const fn = cmds[args.cmd]
if (!fn) {
  console.error(`未知命令：${args.cmd}（可用：${Object.keys(cmds).join(' / ')}）`)
  process.exit(1)
}
process.exit(fn(args))
