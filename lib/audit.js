/**
 * dsh-papilio-shadow — 注入审计（原 dsh-papilio-shadow 的能力，已并入主插件）
 *
 * 每次命中注入都记一条：选了什么、为什么选、落选者为什么落选。
 * 存在记忆库同目录的 `papilio.db`（与 memory.db 分开，互不影响）。
 * 目的：让 `memory_why --recent` 能回答「上一轮为什么想起那条」。
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DDL = [
  `CREATE TABLE IF NOT EXISTS selection_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    session_id TEXT,
    turn INTEGER,
    query TEXT,
    picked TEXT,
    rejected TEXT,
    budget_chars INTEGER,
    used_chars INTEGER,
    mode TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS param_log (
    ts INTEGER NOT NULL, key TEXT NOT NULL, value TEXT, note TEXT, PRIMARY KEY (ts, key)
  )`,
  `CREATE TABLE IF NOT EXISTS forget_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL, memory_id TEXT NOT NULL, level TEXT,
    action TEXT NOT NULL, reason TEXT, snapshot TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sel_ts ON selection_log(ts)`,
]

const cache = new Map()

export function openAudit(workspace, dir = '.dsh-meow', fileName = 'papilio.db') {
  const key = `${workspace}|${dir}|${fileName}`
  if (cache.has(key)) return cache.get(key)
  const dbPath = join(workspace, dir, fileName)
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 3000')
  for (const sql of DDL) db.exec(sql)
  const api = {
    path: dbPath,
    db,
    log(entry) {
      const stmt = db.prepare(`INSERT INTO selection_log
        (ts, session_id, turn, query, picked, rejected, budget_chars, used_chars, mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      stmt.run(
        entry.ts ?? Date.now(),
        entry.sessionId ?? null,
        entry.turn ?? null,
        String(entry.query ?? '').slice(0, 200),
        JSON.stringify(entry.picked ?? []),
        JSON.stringify(entry.rejected ?? []),
        entry.budgetChars ?? null,
        entry.usedChars ?? null,
        entry.mode ?? 'hit',
      )
    },
    logForget({ memoryId, level, action, reason = '', snapshot = null }) {
      db.prepare('INSERT INTO forget_log (ts, memory_id, level, action, reason, snapshot) VALUES (?, ?, ?, ?, ?, ?)')
        .run(Date.now(), memoryId, level ?? null, action, reason, snapshot ? JSON.stringify(snapshot) : null)
    },
    close() { try { db.close() } catch { /* ignore */ } },
  }
  cache.set(key, api)
  return api
}

export function closeAll() {
  for (const api of cache.values()) api.close()
  cache.clear()
}
