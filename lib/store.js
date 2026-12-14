/**
 * dsh-papilio-shadow — SQLite 存储层。
 *
 * 设计原则（与上游 meow-memory 数据 100% 兼容）：
 * - 七层记忆表（soul/user/project/fact/lesson/topic/rules）列结构**原样沿用** meow-memory，
 *   只做 ALTER TABLE ADD COLUMN 增量扩展（全部 nullable → 旧数据零改动可读）；
 * - 认知层用**新表**承载（observation/claim/claim_evidence/rel/feedback），不动旧表语义；
 * - id 沿用 meow 的「base36 毫秒前缀 + 随机」格式，新旧 id 混排时仍按创建顺序；
 * - 驱动 node:sqlite（Node ≥22.5 内置），与宿主同款，无原生模块。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, existsSync, copyFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

import { ensureSelfSchema } from './self.js'

export const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']
export const PROJECT_SUBCATEGORIES = ['overview', 'structure', 'decisions', 'quotes', 'ops', 'todo']
export const SCHEMA_VERSION = 2

/** meow-memory 原生公共列（逐字一致，勿改） */
const COMMON_COLS = `
  id TEXT PRIMARY KEY,
  title TEXT,
  content TEXT NOT NULL,
  importance INTEGER NOT NULL DEFAULT 1,
  keywords TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  source_session TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_accessed_at INTEGER
`

const SCHEMAS = {
  soul: `CREATE TABLE IF NOT EXISTS soul (${COMMON_COLS})`,
  user: `CREATE TABLE IF NOT EXISTS user (${COMMON_COLS})`,
  project: `CREATE TABLE IF NOT EXISTS project (${COMMON_COLS}, project TEXT NOT NULL, subcategory TEXT)`,
  fact: `CREATE TABLE IF NOT EXISTS fact (${COMMON_COLS}, project TEXT)`,
  lesson: `CREATE TABLE IF NOT EXISTS lesson (${COMMON_COLS}, corrected INTEGER NOT NULL DEFAULT 0, project TEXT)`,
  topic: `CREATE TABLE IF NOT EXISTS topic (${COMMON_COLS}, goal TEXT, project TEXT)`,
  rules: `CREATE TABLE IF NOT EXISTS rules (${COMMON_COLS}, project TEXT)`,
}

/** 增量列（认知层字段）：全部 nullable，旧库 ADD COLUMN 后旧行取 NULL。 */
const EXTRA_COLS = {
  confidence: 'REAL',
  valid_from: 'INTEGER',
  valid_to: 'INTEGER',
  last_confirmed_at: 'INTEGER',
  evidence_count: 'INTEGER NOT NULL DEFAULT 0',
  claim_count: 'INTEGER NOT NULL DEFAULT 0',
}

const COGNITIVE_DDL = [
  `CREATE TABLE IF NOT EXISTS observation (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'dialog',
    content TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    producer TEXT,
    session_id TEXT,
    memory_id TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS claim (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    subject TEXT,
    predicate TEXT,
    object TEXT,
    memory_id TEXT,
    level TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    confidence REAL NOT NULL DEFAULT 0.7,
    version INTEGER NOT NULL DEFAULT 1,
    valid_from INTEGER,
    valid_to INTEGER,
    superseded_by TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS claim_evidence (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    relation TEXT NOT NULL DEFAULT 'supports',
    independent INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rel (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    note TEXT,
    confidence REAL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL,
    useful INTEGER,
    incorrect INTEGER,
    kind TEXT NOT NULL DEFAULT 'unclassified',
    note TEXT,
    producer TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_claim_memory ON claim(memory_id)`,
  `CREATE INDEX IF NOT EXISTS idx_claim_status ON claim(status)`,
  `CREATE INDEX IF NOT EXISTS idx_obs_memory ON observation(memory_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ev_claim ON claim_evidence(claim_id)`,
  `CREATE INDEX IF NOT EXISTS idx_fb_memory ON feedback(memory_id)`,
]

// ── 全局标记与项目字段语义（与 meow-memory 完全同口径，历史数据才认得出来）───
export const GLOBAL_PROJECT_CANON = '全局'
export const GLOBAL_PROJECT_CANON_EN = 'global'

export function isGlobalProject(field) {
  if (field === null || field === undefined) return false
  const t = String(field).trim()
  if (t === GLOBAL_PROJECT_CANON) return true
  return t.toLowerCase() === GLOBAL_PROJECT_CANON_EN
}

/** 全局适用：null/空串/全局标记 都算 */
export function isGlobalScope(field) {
  if (field === null || field === undefined) return true
  const t = String(field).trim()
  return t === '' || isGlobalProject(t)
}

export function projectList(field) {
  if (!field || isGlobalProject(field)) return []
  return String(field).split(',').map((s) => s.trim()).filter((s) => s.length > 0)
}

export function projectCovers(field, name) {
  if (field === null || field === undefined || isGlobalProject(field)) return true
  return projectList(field).includes(name)
}

export function projectLabel(field) {
  if (isGlobalProject(field)) return GLOBAL_PROJECT_CANON
  if (field === null || field === undefined || field === '') return '未标记'
  return projectList(field).join('/')
}

/** 时间前缀 id：base36(ms,9) + '-' + 26 hex = 36 字符，排序≈创建顺序 */
export function newId(now = Date.now()) {
  const t = now.toString(36).padStart(9, '0')
  return t + '-' + randomUUID().replace(/-/g, '').slice(0, 26)
}

// ── 关键词自动提取（中文 bigram + 拉丁整词，停用词过滤，词频排序）───────────
const ZH_STOP = new Set([
  '这个', '那个', '一个', '我们', '你们', '他们', '自己', '什么', '怎么', '就是', '不是', '可以',
  '已经', '现在', '因为', '所以', '但是', '如果', '然后', '还是', '这样', '那样', '一下', '需要',
  '可能', '应该', '没有', '时候', '东西', '地方', '问题', '情况', '进行', '通过', '关于', '对于',
  '以及', '或者', '而且', '并且', '不过', '其实', '真的', '非常', '比较', '有点', '一些', '这些',
  '那些', '这里', '那里', '知道', '觉得', '认为', '看到', '听到', '说说', '来说', '起来', '出来',
])

function classifyCp(cp) {
  const c = cp.codePointAt(0)
  if (c >= 0x4e00 && c <= 0x9fff) return 'cjk'
  if (c >= 0x3040 && c <= 0x30ff) return 'cjk'
  if (c >= 0x3400 && c <= 0x4dbf) return 'cjk'
  if (/[0-9a-zA-Z]/.test(cp)) return 'latin'
  return 'skip'
}

/** 提取 8-13 个关键词：CJK 相邻 bigram + 拉丁整词，按词频×长度降权排序。 */
export function extractKeywords(text, maxN = 12) {
  const cps = Array.from(String(text || '').normalize('NFKC'))
  const freq = new Map()
  let i = 0
  while (i < cps.length) {
    const cls = classifyCp(cps[i])
    if (cls === 'skip') { i++; continue }
    let j = i + 1
    while (j < cps.length && classifyCp(cps[j]) === cls) j++
    const run = cps.slice(i, j)
    if (cls === 'cjk') {
      for (let k = 0; k + 1 < run.length; k++) {
        const bg = run[k] + run[k + 1]
        if (ZH_STOP.has(bg)) continue
        freq.set(bg, (freq.get(bg) || 0) + 1)
      }
    } else {
      const w = run.join('').toLowerCase()
      if (w.length >= 2 && w.length <= 24) freq.set(w, (freq.get(w) || 0) + 1)
    }
    i = j
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxN)
    .map(([k]) => k)
}

export function normalizeKeywords(raw) {
  const out = []
  const walk = (v) => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return }
    if (typeof v !== 'string') return
    const t = v.trim()
    if (!t) return
    if (t.startsWith('[')) {
      try {
        const p = JSON.parse(t)
        if (Array.isArray(p)) { walk(p); return }
      } catch { /* fallthrough */ }
    }
    for (const part of t.split(/[,，;；\s]+/)) {
      const p = part.trim()
      if (p) out.push(p)
    }
  }
  walk(raw)
  return [...new Set(out)]
}

// ── 行解析 ────────────────────────────────────────────────────────────────
function parseRow(level, r) {
  if (!r) return null
  let keywords = []
  try { keywords = JSON.parse(r.keywords || '[]') } catch { keywords = [] }
  return {
    id: r.id,
    level,
    title: r.title ?? null,
    content: r.content,
    importance: r.importance ?? 1,
    keywords: Array.isArray(keywords) ? keywords : [],
    status: r.status || 'active',
    corrected: r.corrected ?? 0,
    project: r.project ?? null,
    subcategory: r.subcategory ?? null,
    goal: r.goal ?? null,
    source_session: r.source_session ?? null,
    hit_count: r.hit_count ?? 0,
    created_at: r.created_at,
    updated_at: r.updated_at,
    last_accessed_at: r.last_accessed_at ?? null,
    confidence: r.confidence ?? null,
    valid_from: r.valid_from ?? null,
    valid_to: r.valid_to ?? null,
    last_confirmed_at: r.last_confirmed_at ?? null,
    evidence_count: r.evidence_count ?? 0,
    claim_count: r.claim_count ?? 0,
  }
}

export class Store {
  constructor(dbPath, opts = {}) {
    this.path = dbPath
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    try { this.db.exec('PRAGMA journal_mode = WAL') } catch { /* 只读介质降级 */ }
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA foreign_keys = OFF')
    this.ensureSchema()
  }

  close() { try { this.db.close() } catch { /* ignore */ } }
  /** 建表 + 增量列 + 认知层表；幂等，每次打开都跑（成本微秒级）。 */
  ensureSchema() {
    for (const level of LEVELS) this.db.exec(SCHEMAS[level])
    // meow 的辅助表（dream 状态机用；本插件复用 windows 记录活动时间）
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, run_at INTEGER NOT NULL, summary TEXT, changes TEXT, note TEXT)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS windows (
      session_id TEXT PRIMARY KEY, workspace TEXT, last_event_time INTEGER, last_dream_time INTEGER,
      dream_owner TEXT, dream_started_at INTEGER, dream_progress_at INTEGER, dream_group_idx INTEGER, dream_T INTEGER)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_meta (key TEXT PRIMARY KEY, value INTEGER)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS dream_skip (
      session_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
      skip_dream INTEGER NOT NULL DEFAULT 1, skip_inject INTEGER NOT NULL DEFAULT 0, skip_write INTEGER NOT NULL DEFAULT 0)`)

    // 增量列（逐表检查，缺则加）
    for (const level of LEVELS) {
      const cols = new Set(this.db.prepare(`PRAGMA table_info(${level})`).all().map((c) => c.name))
      for (const [name, ddl] of Object.entries(EXTRA_COLS)) {
        if (!cols.has(name)) this.db.exec(`ALTER TABLE ${level} ADD COLUMN ${name} ${ddl}`)
      }
    }
    for (const sql of COGNITIVE_DDL) this.db.exec(sql)
    // B3 自我认知层（premium 增量；lite 库上也会建这张空表，两端同 schema）
    ensureSelfSchema(this.db)
    this.setSchemaVersion(SCHEMA_VERSION)
  }

  getMeta(key) {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key)
    return r ? r.value : null
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value))
  }

  getSchemaVersion() {
    const v = this.getMeta('schema_version')
    return v === null ? 1 : Number(v)
  }

  setSchemaVersion(v) { this.setMeta('schema_version', v) }

  /** 库是否"刚建"（一条记忆都没有） */
  isFresh() {
    for (const level of LEVELS) {
      const r = this.db.prepare(`SELECT COUNT(*) AS n FROM ${level}`).get()
      if ((r?.n ?? 0) > 0) return false
    }
    return true
  }

  stats() {
    const out = {}
    for (const level of LEVELS) {
      const r = this.db.prepare(`SELECT COUNT(*) AS n FROM ${level}`).get()
      out[level] = r?.n ?? 0
    }
    out.observation = this.db.prepare('SELECT COUNT(*) AS n FROM observation').get()?.n ?? 0
    out.claim = this.db.prepare('SELECT COUNT(*) AS n FROM claim').get()?.n ?? 0
    out.feedback = this.db.prepare('SELECT COUNT(*) AS n FROM feedback').get()?.n ?? 0
    try {
      const sm = this.db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS a FROM self_model").get()
      out.self = sm?.n ?? 0
      out.selfActive = sm?.a ?? 0
    } catch { out.self = 0; out.selfActive = 0 }
    out.schemaVersion = this.getSchemaVersion()
    return out
  }

  // ── 记忆读写 ───────────────────────────────────────────────────────────
  list(level, { status = null } = {}) {
    const sql = status
      ? `SELECT * FROM ${level} WHERE status = ? ORDER BY created_at ASC`
      : `SELECT * FROM ${level} ORDER BY created_at ASC`
    const rows = status ? this.db.prepare(sql).all(status) : this.db.prepare(sql).all()
    return rows.map((r) => parseRow(level, r))
  }

  listAll(levels = LEVELS, { status = null } = {}) {
    const out = []
    for (const level of levels) out.push(...this.list(level, { status }))
    return out
  }

  get(id) {
    for (const level of LEVELS) {
      const r = this.db.prepare(`SELECT * FROM ${level} WHERE id = ?`).get(id)
      if (r) return parseRow(level, r)
    }
    return null
  }

  /** 按 id 前缀/精确查找（memory_read 支持短 id） */
  getLoose(id) {
    const exact = this.get(id)
    if (exact) return exact
    for (const level of LEVELS) {
      const r = this.db.prepare(`SELECT * FROM ${level} WHERE id LIKE ? LIMIT 1`).get(`${id}%`)
      if (r) return parseRow(level, r)
    }
    return null
  }

  insert(level, fields) {
    const now = Date.now()
    const row = {
      id: fields.id || newId(now),
      title: fields.title ?? null,
      content: fields.content,
      importance: fields.importance ?? 1,
      keywords: JSON.stringify(fields.keywords ?? []),
      status: fields.status ?? 'active',
      source_session: fields.source_session ?? null,
      hit_count: 0,
      created_at: fields.created_at ?? now,
      updated_at: now,
    }
    const cols = [...Object.keys(row)]
    const vals = cols.map((c) => row[c])
    if (level === 'project') { cols.push('project', 'subcategory'); vals.push(fields.project ?? '', fields.subcategory ?? null) }
    if (level === 'fact' || level === 'rules') { cols.push('project'); vals.push(fields.project ?? null) }
    if (level === 'lesson') { cols.push('corrected', 'project'); vals.push(fields.corrected ?? 0, fields.project ?? null) }
    if (level === 'topic') { cols.push('goal', 'project'); vals.push(fields.goal ?? null, fields.project ?? null) }
    const sql = `INSERT INTO ${level} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    this.db.prepare(sql).run(...vals)
    return row.id
  }

  update(id, patch) {
    const cur = this.get(id)
    if (!cur) return null
    const level = cur.level
    const sets = []
    const vals = []
    const allow = ['title', 'content', 'importance', 'status', 'project', 'subcategory', 'goal', 'corrected',
      'confidence', 'valid_from', 'valid_to', 'last_confirmed_at']
    for (const k of allow) {
      if (!(k in patch) || patch[k] === undefined) continue
      sets.push(`${k} = ?`)
      vals.push(k === 'keywords' ? JSON.stringify(patch[k]) : patch[k])
    }
    if ('keywords' in patch && patch.keywords !== undefined) {
      sets.push('keywords = ?')
      vals.push(JSON.stringify(normalizeKeywords(patch.keywords)))
    }
    if (sets.length === 0) return cur
    sets.push('updated_at = ?')
    vals.push(Date.now())
    vals.push(id)
    this.db.prepare(`UPDATE ${level} SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
    return this.get(id)
  }

  bumpHit(id, level) {
    const now = Date.now()
    this.db.prepare(`UPDATE ${level} SET hit_count = hit_count + 1, last_accessed_at = ? WHERE id = ?`).run(now, id)
  }

  /** 项目名清单（按出现次数降序） */
  listProjectNames() {
    const names = new Map()
    for (const level of ['project', 'fact', 'lesson', 'topic', 'rules']) {
      for (const r of this.list(level)) {
        for (const n of projectList(r.project)) names.set(n, (names.get(n) || 0) + 1)
      }
    }
    return [...names.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n)
  }

  /** 同层近重复检测（bigram 词频余弦），用于写入去重合并 */
  findDuplicate(level, content, project, threshold = 0.86) {
    const target = bigramVector(content)
    let best = null
    for (const r of this.list(level, { status: 'active' })) {
      if (level !== 'soul' && level !== 'user' && !projectCovers(r.project, project || '') && !projectCovers(project, r.project || '')) {
        // project 不相交则跳过相似合并（全局与项目条目各自独立）
        if (!isGlobalScope(r.project) && !isGlobalScope(project)) continue
      }
      const sim = cosine(target, bigramVector(r.content))
      if (sim >= threshold && (best === null || sim > best.sim)) best = { row: r, sim }
    }
    return best
  }

  // ── 认知层：观察 ───────────────────────────────────────────────────────
  addObservation({ kind = 'dialog', content, occurredAt = null, producer = null, sessionId = null, memoryId = null, meta = {} }) {
    const now = Date.now()
    const id = newId(now)
    this.db.prepare(`INSERT INTO observation (id, kind, content, occurred_at, producer, session_id, memory_id, meta, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, kind, content, occurredAt ?? now, producer, sessionId, memoryId, JSON.stringify(meta), now)
    return id
  }

  listObservations({ memoryId = null, limit = 50, kind = null } = {}) {
    let sql = 'SELECT * FROM observation'
    const cond = []
    const vals = []
    if (memoryId) { cond.push('memory_id = ?'); vals.push(memoryId) }
    if (kind) { cond.push('kind = ?'); vals.push(kind) }
    if (cond.length) sql += ' WHERE ' + cond.join(' AND ')
    sql += ' ORDER BY occurred_at DESC LIMIT ?'
    vals.push(limit)
    return this.db.prepare(sql).all(...vals).map((r) => ({ ...r, meta: safeJson(r.meta) }))
  }

  getObservation(id) {
    const r = this.db.prepare('SELECT * FROM observation WHERE id = ?').get(id)
    return r ? { ...r, meta: safeJson(r.meta) } : null
  }

  // ── 认知层：主张 ───────────────────────────────────────────────────────
  addClaim({ text, subject = null, predicate = null, object = null, memoryId = null, level = null,
    status = 'active', confidence = 0.7, validFrom = null, validTo = null, reason = null }) {
    const now = Date.now()
    const id = newId(now)
    this.db.prepare(`INSERT INTO claim (id, text, subject, predicate, object, memory_id, level, status, confidence,
      version, valid_from, valid_to, reason, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
      .run(id, text, subject, predicate, object, memoryId, level, status, confidence, validFrom, validTo, reason, now, now)
    if (memoryId) {
      const lv = levelOf(memoryId, this)
      if (lv) this.db.prepare(`UPDATE ${lv} SET claim_count = claim_count + 1 WHERE id = ?`).run(memoryId)
    }
    return id
  }

  getClaim(id) { return this.db.prepare('SELECT * FROM claim WHERE id = ?').get(id) ?? null }

  claimsOf(memoryId) {
    return this.db.prepare('SELECT * FROM claim WHERE memory_id = ? ORDER BY created_at ASC').all(memoryId)
  }

  activeClaimsOf(memoryId) {
    return this.db.prepare(`SELECT * FROM claim WHERE memory_id = ? AND status = 'active' ORDER BY created_at ASC`).all(memoryId)
  }

  /** 主张状态迁移：旧 claim → superseded，新 claim → active（可选） */
  transitionClaim(id, target, { reason = '', evidenceRefs = [], supersededBy = null, confidence = null } = {}) {
    const cur = this.getClaim(id)
    if (!cur) return null
    const now = Date.now()
    const sets = ['status = ?', 'version = version + 1', 'updated_at = ?', 'reason = ?']
    const vals = [target, now, reason || cur.reason || '']
    if (supersededBy) { sets.push('superseded_by = ?'); vals.push(supersededBy) }
    if (confidence !== null) { sets.push('confidence = ?'); vals.push(confidence) }
    if (target !== 'active') { sets.push('valid_to = ?'); vals.push(now) }
    vals.push(id)
    this.db.prepare(`UPDATE claim SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
    for (const ref of evidenceRefs) this.addEvidence({ claimId: id, evidenceRef: ref, relation: 'supports' })
    return this.getClaim(id)
  }

  addEvidence({ claimId, evidenceRef, relation = 'supports', independent = false, note = null }) {
    const now = Date.now()
    const id = newId(now)
    this.db.prepare(`INSERT INTO claim_evidence (id, claim_id, evidence_ref, relation, independent, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, claimId, evidenceRef, relation, independent ? 1 : 0, note, now)
    const claim = this.getClaim(claimId)
    if (claim?.memory_id) {
      const level = levelOf(claim.memory_id, this)
      if (level) this.db.prepare(`UPDATE ${level} SET evidence_count = evidence_count + 1 WHERE id = ?`).run(claim.memory_id)
    }
    return id
  }

  evidenceOf(claimId) {
    return this.db.prepare('SELECT * FROM claim_evidence WHERE claim_id = ? ORDER BY created_at ASC').all(claimId)
  }

  // ── 认知层：关系与反馈 ─────────────────────────────────────────────────
  addRelation({ fromId, toId, kind, note = null, confidence = null }) {
    const now = Date.now()
    const id = newId(now)
    this.db.prepare('INSERT INTO rel (id, from_id, to_id, kind, note, confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, fromId, toId, kind, note, confidence, now)
    return id
  }

  relationsOf(id) {
    return this.db.prepare('SELECT * FROM rel WHERE from_id = ? OR to_id = ? ORDER BY created_at ASC').all(id, id)
  }

  addFeedback({ memoryId, useful = null, incorrect = null, kind = 'unclassified', note = null, producer = null }) {
    const now = Date.now()
    const id = newId(now)
    this.db.prepare('INSERT INTO feedback (id, memory_id, useful, incorrect, kind, note, producer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, memoryId, useful === null ? null : (useful ? 1 : 0), incorrect === null ? null : (incorrect ? 1 : 0), kind, note, producer, now)
    // 反馈即时作用于置信度：错误 -0.25（下限 0.1），有用 +0.05（上限 1）
    const mem = this.get(memoryId)
    if (mem) {
      const cur = mem.confidence === null ? 0.7 : mem.confidence
      let next = cur
      if (incorrect) next = Math.max(0.1, cur - 0.25)
      else if (useful) next = Math.min(1, cur + 0.05)
      const patch = { confidence: Number(next.toFixed(3)) }
      if (incorrect) patch.last_confirmed_at = null
      else patch.last_confirmed_at = now
      this.update(memoryId, patch)
    }
    return id
  }

  feedbackOf(memoryId) {
    return this.db.prepare('SELECT * FROM feedback WHERE memory_id = ? ORDER BY created_at DESC').all(memoryId)
  }

  // ── 窗口活动（dream 调度用）────────────────────────────────────────────
  touchWindow(sessionId, workspace) {
    const now = Date.now()
    this.db.prepare(`INSERT INTO windows (session_id, workspace, last_event_time) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_event_time = excluded.last_event_time, workspace = excluded.workspace`)
      .run(sessionId, workspace, now)
  }

  getWindow(sessionId) {
    return this.db.prepare('SELECT * FROM windows WHERE session_id = ?').get(sessionId) ?? null
  }

  /** 全部窗口行（dream 状态图标的数据面：一次读全，按 cwd 去重后聚合）。 */
  listWindows() {
    return this.db.prepare('SELECT session_id, workspace, last_event_time, last_dream_time, dream_progress_at FROM windows').all()
  }

  /** 整理开始：写租约（dreaming 呼吸灯的判据）。 */
  markDreaming(sessionId, now = Date.now()) {
    this.db.prepare(`INSERT INTO windows (session_id, last_event_time, dream_started_at, dream_progress_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET dream_started_at = excluded.dream_started_at, dream_progress_at = excluded.dream_progress_at`)
      .run(sessionId, now, now, now)
  }

  /** 整理结束：清租约、记 last_dream_time（月牙的判据）。 */
  markDreamed(sessionId, now = Date.now()) {
    this.db.prepare(`UPDATE windows SET dream_started_at = NULL, dream_progress_at = NULL, last_dream_time = ? WHERE session_id = ?`)
      .run(now, sessionId)
  }

  /** dream_meta 小键值表（自动 dream 调度用：上次自动提示时间、上次整理时间）。 */
  getDreamMeta(key) {
    const row = this.db.prepare('SELECT value FROM dream_meta WHERE key = ?').get(String(key))
    return row && Number.isFinite(row.value) ? row.value : null
  }

  setDreamMeta(key, value) {
    this.db.prepare(`INSERT INTO dream_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(key), Math.trunc(Number(value) || 0))
  }

  logDream(summary, changes, note = '') {
    this.db.prepare('INSERT INTO dream_log (run_at, summary, changes, note) VALUES (?, ?, ?, ?)')
      .run(Date.now(), summary, JSON.stringify(changes ?? []), note)
  }

  recentDreams(limit = 10) {
    return this.db.prepare('SELECT * FROM dream_log ORDER BY run_at DESC LIMIT ?').all(limit)
  }
}

function safeJson(text) {
  try { return JSON.parse(text || '{}') } catch { return {} }
}

/** 根据 memory_id 反查所在 level（id 在库内唯一） */
export function levelOf(id, store) {
  for (const level of LEVELS) {
    const r = store.db.prepare(`SELECT 1 FROM ${level} WHERE id = ?`).get(id)
    if (r) return level
  }
  return null
}

// ── bigram 向量（与 bm25.js 同源，实现去重合并的相似度判断）──────────────
export function bigramVector(text) {
  const cps = Array.from(String(text || '').normalize('NFKC'))
  const vec = new Map()
  let i = 0
  while (i < cps.length) {
    const cls = classifyCp(cps[i])
    if (cls === 'skip') { i++; continue }
    let j = i + 1
    while (j < cps.length && classifyCp(cps[j]) === cls) j++
    const run = cps.slice(i, j)
    if (cls === 'cjk') {
      for (let k = 0; k + 1 < run.length; k++) {
        const bg = run[k] + run[k + 1]
        vec.set(bg, (vec.get(bg) || 0) + 1)
      }
    } else {
      const w = run.join('').toLowerCase()
      if (w.length >= 2) vec.set(w, (vec.get(w) || 0) + 1)
    }
    i = j
  }
  return vec
}

export function cosine(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let dot = 0, na = 0, nb = 0
  for (const v of a.values()) na += v * v
  for (const v of b.values()) nb += v * v
  for (const [k, v] of a) { const w = b.get(k); if (w) dot += v * w }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

// ── 库连接缓存（同进程同一 workspace 单例；热重载由 dispose 关闭）─────────────
const openDbs = new Map()

export function memoryDbPath(workspace, dir = '.dsh-meow') {
  return join(workspace, dir, 'memory.db')
}

export function getStore(workspace, dir = '.dsh-meow') {
  const path = memoryDbPath(workspace, dir)
  const hit = openDbs.get(path)
  if (hit) return hit
  const store = new Store(path)
  openDbs.set(path, store)
  return store
}

export function closeAllStores() {
  for (const [path, store] of openDbs) {
    try { store.close() } catch { /* ignore */ }
    openDbs.delete(path)
  }
}

/** 一致性备份（sqlite 在线备份 → memory.db.bak-<ts>） */
export function backupStore(workspace, dir = '.dsh-meow') {
  const src = memoryDbPath(workspace, dir)
  if (!existsSync(src)) return null
  const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14)
  const dst = `${src}.bak-${ts}`
  const db = new DatabaseSync(src)
  try {
    db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`)
  } catch {
    try { copyFileSync(src, dst) } catch { db.close(); return null }
  }
  db.close()
  return dst
}
