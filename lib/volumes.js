/**
 * dsh-papilio-shadow — 图书馆分卷（卷 / 章 / 一句话标题）
 *
 * 用户 2026-11-27 的要求：模仿图书馆图书管理系统——按「卷」分，每卷一个年份 + 一句话标题，
 * 翻开先看见那一句，就知道这卷是干什么的。要能扫描覆盖全部会话与全部记忆，
 * 并且也能被外部脚本 / CLI 调用。
 *
 * 设计要点：
 *  - 新增表 `papilio_volume` / `papilio_volume_map`，**零 ALTER 旧表**（老库只加表，风险最低）。
 *  - 一条记忆只挂一卷（primary），多项目条目取第一个项目名，其余项目名进 note 里备查。
 *  - 卷的 `title` 由「人」写（我写、用户写），写入后 `title_locked=1`，扫描永不覆盖；
 *    自动标题只是兜底，带 `（自动）` 尾部标记，一眼能看出还没人认领。
 *  - 扫描默认 dry-run：只出计划，apply=true 才落库；同状态重复扫描应为 0 变更（幂等）。
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { LEVELS, projectList } from './store.js'

// ── 文案 ────────────────────────────────────────────────────────────────────
export const V = {
  catalogHeader: '【藏书目录】一句话认卷，细节用 memory_volume open <slug>',
  catalogMore: (n, orph) => `（其余 ${n} 卷已折叠${orph ? `，无主 ${orph} 条` : ''} → memory_volume list）`,
  openHeader: (slug) => `📖 ${slug}`,
  noVolume: '这个卷不存在。先 memory_volume list 看卷名。',
}

const LEVEL_CN = { soul: '本我', user: '关于用户', project: '项目', fact: '事实', lesson: '教训', topic: '话题', rules: '规矩' }
const LEVEL_FIXED = {
  soul: { slug: '本我', title: '我是谁：人设、身份与自述，每轮都摆在最前面' },
  user: { slug: 'user', title: '用户的底账：身份、设备、处境与红线，每轮必读的那几条' },
  rules: { slug: '规矩', title: '准则与红线：每轮生效的设计原则与操作纪律' },
}
export const VOL_BASELINE_SLUGS = ['本我', 'user', '规矩']

// ── 时间辅助 ────────────────────────────────────────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0')
export function yearOf(ms) { return new Date(Number(ms || 0) || Date.now()).getFullYear() }
export function quarterOf(ms) {
  const d = new Date(Number(ms || 0) || Date.now())
  return `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`
}
export function mdOf(ms) {
  const d = new Date(Number(ms || 0) || 0)
  if (!Number(ms)) return '—'
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

// ── 建表 ────────────────────────────────────────────────────────────────────
export function ensureVolumeSchema(store) {
  const db = store.db
  db.exec(`
    CREATE TABLE IF NOT EXISTS papilio_volume (
      id           TEXT PRIMARY KEY,
      slug         TEXT UNIQUE NOT NULL,
      year         INTEGER NOT NULL DEFAULT 0,
      title        TEXT NOT NULL DEFAULT '',
      note         TEXT,
      scope_kind   TEXT NOT NULL DEFAULT 'project',
      code         TEXT,
      scope_key    TEXT,
      ord          INTEGER NOT NULL DEFAULT 100,
      title_locked INTEGER NOT NULL DEFAULT 0,
      stat_json    TEXT,
      created_at   INTEGER NOT NULL DEFAULT 0,
      updated_at   INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS papilio_volume_map (
      memory_id   TEXT NOT NULL,
      level       TEXT NOT NULL,
      volume_id   TEXT NOT NULL,
      chapter     TEXT,
      call_no     TEXT,
      assigned_by TEXT NOT NULL DEFAULT 'auto',
      assigned_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (memory_id, level)
    )
  `)
  db.exec('CREATE INDEX IF NOT EXISTS idx_vmap_vol ON papilio_volume_map(volume_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_vmap_chapter ON papilio_volume_map(volume_id, chapter)')
  // 增量迁移（只加列，不删不改）：老库补 code / call_no
  const hasCol = (table, col) => {
    try { return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col) } catch { return false }
  }
  if (!hasCol('papilio_volume', 'code')) db.exec('ALTER TABLE papilio_volume ADD COLUMN code TEXT')
  if (!hasCol('papilio_volume_map', 'call_no')) db.exec('ALTER TABLE papilio_volume_map ADD COLUMN call_no TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_vmap_call ON papilio_volume_map(call_no)')
  // 索书号必须唯一：引擎与 CLI/桥可能同时编目，靠唯一索引兜底（有重号时跳过，不阻塞加载）
  try {
    const dup = db.prepare("SELECT call_no, COUNT(*) c FROM papilio_volume_map WHERE call_no IS NOT NULL AND call_no <> '' GROUP BY call_no HAVING c > 1 LIMIT 1").get()
    if (!dup) db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_vmap_call_uniq ON papilio_volume_map(call_no) WHERE call_no IS NOT NULL AND call_no <> ''")
  } catch { /* 建不了唯一索引也不影响功能 */ }
  return true
}

// ── 索书号（图书馆的那串号）：卷代号 + 卷内序号 ─────────────────────────────
export const VOLUME_CODE = {
  user: 'USR', 规矩: 'GL', 本我: 'BR', 全局: 'GLB',
  // 其余卷按 slug 自动生成代号（见 codeOf 的 fallback）
}

export function codeOf(slug) {
  const s = String(slug ?? '')
  if (VOLUME_CODE[s]) return VOLUME_CODE[s]
  const ascii = s.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
  if (ascii.length >= 2) return ascii.slice(0, 4)
  // 中文短卷名：取码点后两位做稳定代号（跨进程稳定）
  let h = 0
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) % 9000
  return `V${1000 + h}`
}

/** 索书号：DSH-0007（卷代号-卷内流水，4 位补零；一经分配不再重排） */
export function callNoOf(code, seq) {
  return `${code}-${String(seq).padStart(4, '0')}`
}

/** 最小行解析（与 store.parseRow 同形，避免每次全表反序列化） */
function parseRowLite(level, r) {
  if (!r) return null
  let keywords = []
  try { keywords = JSON.parse(r.keywords || '[]') } catch { keywords = [] }
  return {
    id: r.id, level, title: r.title ?? null, content: r.content,
    importance: r.importance ?? 1, keywords: Array.isArray(keywords) ? keywords : [],
    status: r.status || 'active', corrected: r.corrected ?? 0,
    project: r.project ?? null, subcategory: r.subcategory ?? null, goal: r.goal ?? null,
    source_session: r.source_session ?? null, hit_count: r.hit_count ?? 0,
    created_at: r.created_at, updated_at: r.updated_at, last_accessed_at: r.last_accessed_at ?? null,
  }
}

// ── slug / 归属推导 ─────────────────────────────────────────────────────────
export function slugOf(name) {
  const s = String(name ?? '').trim().toLowerCase()
    .replace(/[\s/\\|,，、]+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5.·-]/g, '')
    .replace(/^-+|-+$/g, '')
  return s || 'unnamed'
}

/**
 * 一条记忆该进哪一卷。
 * @returns {{kind:'project'|'level'|'year', key:string, slug:string, chapter:string, extras:string[]}}
 */
export function deriveTarget(row) {
  const level = row?.level ?? 'fact'
  const ts = Number(row?.updated_at ?? row?.created_at ?? Date.now())
  // 章用「登记时间」（created_at）：图书馆按入库季度排架，比"最后动过"更有历史感
  const chapter = quarterOf(Number(row?.created_at ?? ts))
  if (LEVEL_FIXED[level]) {
    return { kind: 'level', key: level, slug: LEVEL_FIXED[level].slug, chapter, extras: [] }
  }
  const projs = projectList(row?.project)
  if (level === 'rules' && !projs.length) {
    return { kind: 'level', key: 'rules', slug: LEVEL_FIXED.rules.slug, chapter, extras: [] }
  }
  if (projs.length) {
    return { kind: 'project', key: projs[0], slug: slugOf(projs[0]), chapter, extras: projs.slice(1) }
  }
  const y = yearOf(ts)
  return { kind: 'year', key: String(y), slug: `${y}-散记`, chapter, extras: [] }
}

/** 自动兜底标题：没被人工认领的卷用这个（尾部带「自动」标记） */
export function autoTitle({ kind, key, slug, keywords = [], total = 0 }) {
  if (kind === 'level' && LEVEL_FIXED[key]) return LEVEL_FIXED[key].title
  const kw = keywords.filter(Boolean).slice(0, 2)
  const tail = kw.length ? kw.join('、') : (LEVEL_CN[kind === 'year' ? 'fact' : 'project'] ?? '记录')
  if (kind === 'year') return `${key} 年没归项目的零散记录：${tail}（${total} 条，自动）`
  return `${key}：${tail}（${total} 条，自动）`
}

// ── 卷读写 ──────────────────────────────────────────────────────────────────
export function listVolumeRows(store) {
  ensureVolumeSchema(store)
  const rows = store.db.prepare('SELECT * FROM papilio_volume').all()
  const stat = (r) => { try { return JSON.parse(r.stat_json || '{}') } catch { return {} } }
  // 书架顺序：ord 显式优先 → 条目多的在前 → 最近动过的在前
  return rows.sort((a, b) => {
    if ((a.ord ?? 100) !== (b.ord ?? 100)) return (a.ord ?? 100) - (b.ord ?? 100)
    const sa = stat(a); const sb = stat(b)
    return (sb.total ?? 0) - (sa.total ?? 0) || (sb.lastTs ?? 0) - (sa.lastTs ?? 0)
  })
}

export function getVolume(store, slugOrId) {
  ensureVolumeSchema(store)
  const s = String(slugOrId ?? '')
  return store.db.prepare('SELECT * FROM papilio_volume WHERE slug = ? OR id = ?').get(s, s) ?? null
}

function volumeIdFor(store, t) {
  const row = store.db.prepare('SELECT id FROM papilio_volume WHERE slug = ?').get(t.slug)
  return row?.id ?? null
}

/** 只在 apply 阶段调用：确保卷存在（不覆盖人工标题） */
function ensureVolumeRow(store, t, { title = null, note = null, total = 0, keywords = [], year = null, ord = null } = {}) {
  const now = Date.now()
  const exist = store.db.prepare('SELECT * FROM papilio_volume WHERE slug = ?').get(t.slug)
  if (exist) {
    const patch = []
    const args = []
    if (!exist.title_locked) {
      const want = title ?? autoTitle({ ...t, keywords, total })
      if (want && want !== exist.title) { patch.push('title = ?'); args.push(want) }
    }
    // note 是人工字段（这卷干什么的）：只有本来就空、且标题没被写定时才由自动流程填
    if (note !== null && note !== undefined && !exist.title_locked && !exist.note) { patch.push('note = ?'); args.push(note) }
    if (year && exist.year !== year && (exist.year === 0 || !exist.title_locked)) { patch.push('year = ?'); args.push(year) }
    if (ord !== null && exist.ord !== ord) { patch.push('ord = ?'); args.push(ord) }
    if (patch.length) {
      patch.push('updated_at = ?'); args.push(now)
      store.db.prepare(`UPDATE papilio_volume SET ${patch.join(', ')} WHERE id = ?`).run(...args, exist.id)
      return { id: exist.id, created: false, changed: true }
    }
    return { id: exist.id, created: false, changed: false }
  }
  const id = `vol_${randomUUID().replace(/-/g, '').slice(0, 10)}`
  store.db.prepare(`INSERT INTO papilio_volume
    (id, slug, year, title, note, scope_kind, scope_key, ord, title_locked, stat_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,0,NULL,?,?)`).run(
    id, t.slug, year ?? yearOf(Date.now()), title ?? autoTitle({ ...t, keywords, total }), note ?? null,
    t.kind, t.key ?? null, ord ?? 100, now, now,
  )
  return { id, created: true }
}

// ── 会话覆盖 ────────────────────────────────────────────────────────────────
/** 读 .dsh-meow/sessions/*.json 里被注入/检索过的记忆 id（只读 id，不读内容） */
export function readSessionSeenIds(workspace, dir = '.dsh-meow') {
  const base = join(String(workspace ?? ''), dir, 'sessions')
  if (!workspace || !existsSync(base)) return { ids: [], files: 0 }
  let files = []
  try { files = readdirSync(base).filter((f) => f.endsWith('.json')) } catch { return { ids: [], files: 0 } }
  const ids = new Set()
  let ok = 0
  for (const f of files) {
    try {
      const j = JSON.parse(readFileSync(join(base, f), 'utf8'))
      ok++
      for (const k of ['injected', 'searched', 'accessed']) {
        const arr = j?.[k]
        if (Array.isArray(arr)) for (const id of arr) if (typeof id === 'string') ids.add(id)
      }
    } catch { /* 坏文件跳过 */ }
  }
  return { ids: [...ids], files: ok }
}

// ── 扫描（核心）────────────────────────────────────────────────────────────
/**
 * 全库扫描计划（纯读，不写库）。
 * @returns {{volumes:Array, unmapped:number, total:number, sessions:object, seenFiles:number}}
 */
export function planScan(store, { workspace = null, dir = '.dsh-meow', levels = LEVELS } = {}) {
  ensureVolumeSchema(store)
  const rows = store.listAll(levels)
  const bySlug = new Map()
  for (const r of rows) {
    const t = deriveTarget(r)
    let g = bySlug.get(t.slug)
    if (!g) { g = { t, rows: [], extras: new Set() }; bySlug.set(t.slug, g) }
    g.rows.push(r)
    for (const e of t.extras) g.extras.add(e)
  }

  // 会话覆盖：source_session 聚合（写入侧）+ seen 文件（注入侧）
  const seen = workspace ? readSessionSeenIds(workspace, dir) : { ids: [], files: 0 }
  const seenSet = new Set(seen.ids)
  const idSlug = new Map()
  for (const r of rows) idSlug.set(r.id, deriveTarget(r).slug)

  const volumes = []
  for (const [slug, g] of bySlug) {
    const vrows = g.rows
    let active = 0
    let lastTs = 0
    const chapters = {}
    const levelsCount = {}
    const kwCount = new Map()
    const sessions = new Set()
    for (const r of vrows) {
      if ((r.status ?? 'active') === 'active') active++
      const ts = Number(r.updated_at ?? r.created_at ?? 0)
      if (ts > lastTs) lastTs = ts
      const ch = deriveTarget(r).chapter
      chapters[ch] = (chapters[ch] ?? 0) + 1
      levelsCount[r.level] = (levelsCount[r.level] ?? 0) + 1
      if (r.source_session) sessions.add(String(r.source_session))
      if (seenSet.has(r.id)) sessions.add('seen')
      for (const k of (r.keywords ?? [])) {
        const kk = String(k).trim()
        if (kk) kwCount.set(kk, (kwCount.get(kk) ?? 0) + 1)
      }
    }
    const keywords = [...kwCount.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, 6)
    // 年份：条目 created_at 的多数决
    const yCount = new Map()
    for (const r of vrows) {
      const y = yearOf(r.created_at)
      yCount.set(y, (yCount.get(y) ?? 0) + 1)
    }
    const year = [...yCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? yearOf(Date.now())
    // 已有卷：人工标题（title_locked=1）优先显示，别把 ✍️ 的句子在计划里显示成自动句
    const exist = store.db.prepare('SELECT title, title_locked, year, note, ord FROM papilio_volume WHERE slug = ?').get(slug)
    volumes.push({
      slug, kind: g.t.kind, key: g.t.key, year: exist?.year || year,
      total: vrows.length, active, lastTs, chapters, levels: levelsCount,
      keywords, extras: [...g.extras],
      sessionCount: sessions.size,
      title: exist?.title_locked ? exist.title : autoTitle({ ...g.t, keywords, total: vrows.length }),
      locked: !!exist?.title_locked,
      existingNote: exist?.note ?? null,
      existingOrd: exist?.ord ?? null,
    })
  }
  volumes.sort((a, b) => b.total - a.total)

  // 待挂卷：还没有 map 记录（首次扫描前必然等于全量）
  let pendingMap = 0
  for (const r of rows) {
    try {
      const hit = store.db.prepare('SELECT 1 x FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(r.id, r.level)
      if (!hit) pendingMap++
    } catch { pendingMap++ }
  }
  // 会话去重：source_session ∪ seen 文件
  const allSessions = new Set()
  for (const r of rows) if (r.source_session) allSessions.add(String(r.source_session))
  if (seen.files) allSessions.add(`__seen__${seen.files}`)

  return {
    volumes, pendingMap, unmapped: pendingMap, total: rows.length,
    seenFiles: seen.files, seenIds: seen.ids.length,
    sessionIds: allSessions.size,
  }
}

/** 执行扫描（写库）。幂等：同状态重复跑 → changed=0 */
export function applyScan(store, plan, { ordOf = null } = {}) {
  ensureVolumeSchema(store)
  const now = Date.now()
  const db = store.db
  let created = 0
  let updated = 0
  let renamed = 0
  let mappedNew = 0
  let mappedChg = 0
  let keptManual = 0

  const rows = store.listAll(LEVELS)
  const bySlug = new Map()
  for (const r of rows) {
    const t = deriveTarget(r)
    if (!bySlug.has(t.slug)) bySlug.set(t.slug, { t, rows: [] })
    bySlug.get(t.slug).rows.push(r)
  }

  const statOf = db.prepare('SELECT stat_json FROM papilio_volume WHERE id = ?')
  const setStat = db.prepare('UPDATE papilio_volume SET stat_json = ?, updated_at = ? WHERE id = ?')
  const getMap = db.prepare('SELECT volume_id, chapter, assigned_by, call_no FROM papilio_volume_map WHERE memory_id = ? AND level = ?')
  const insMap = db.prepare('INSERT INTO papilio_volume_map (memory_id, level, volume_id, chapter, call_no, assigned_by, assigned_at) VALUES (?,?,?,?,?,?,?)')
  const updMap = db.prepare('UPDATE papilio_volume_map SET volume_id = ?, chapter = ?, assigned_by = ?, assigned_at = ? WHERE memory_id = ? AND level = ?')
  // 索书号流水：按卷预取已用数，逐条递增（避免每条都 COUNT）
  const callSeq = new Map()
  const usedOf = (vid) => {
    if (!callSeq.has(vid)) {
      callSeq.set(vid, db.prepare("SELECT COUNT(*) c FROM papilio_volume_map WHERE volume_id = ? AND call_no IS NOT NULL AND call_no <> ''").get(vid)?.c ?? 0)
    }
    return callSeq.get(vid)
  }
  const codeOfVol = (vid) => {
    const v = db.prepare('SELECT code, slug FROM papilio_volume WHERE id = ?').get(vid)
    return v?.code || codeOf(v?.slug ?? '')
  }
  const setTitle = db.prepare('UPDATE papilio_volume SET title = ? WHERE id = ? AND title_locked = 0')

  db.exec('BEGIN IMMEDIATE')
  try {
    // 1) 卷与统计
    const volIds = new Map()
    for (const v of plan.volumes) {
      const t = { kind: v.kind, key: v.key, slug: v.slug }
      const res = ensureVolumeRow(store, t, {
        total: v.total, keywords: v.keywords, year: v.year,
        ord: ordOf ? ordOf(v) : null,
      })
      if (res.created) created++; else if (res.changed) updated++
      volIds.set(v.slug, res.id)
      const stat = JSON.stringify({
        total: v.total, active: v.active, lastTs: v.lastTs, sessions: v.sessionCount,
        chapters: v.chapters, levels: v.levels, year: v.year,
        ...(v.keywords?.length ? { keywords: v.keywords.slice(0, 6) } : {}),
        ...(v.extras?.length ? { extras: v.extras } : {}),
      })
      const cur = statOf.get(res.id)
      if (cur?.stat_json !== stat) setStat.run(stat, now, res.id)
      // 自动标题兜底（title_locked=0 时才动；内容同上则等于 0 变更）
      const chk = db.prepare('SELECT title, title_locked FROM papilio_volume WHERE id = ?').get(res.id)
      if (chk && !chk.title_locked && chk.title !== v.title) { setTitle.run(v.title, res.id); renamed++ }
    }

    // 2) 记忆 → 卷 映射（manual 优先，不覆盖人工归属）
    for (const [slug, g] of bySlug) {
      const vid = volIds.get(slug) ?? volumeIdFor(store, g.t)
      if (!vid) continue
      for (const r of g.rows) {
        const ch = deriveTarget(r).chapter
        const cur = getMap.get(r.id, r.level)
        if (!cur) {
          // 新上架就分索书号（与 ensureCatalog 同一口径）
          const seq = usedOf(vid) + 1
          callSeq.set(vid, seq)
          insMap.run(r.id, r.level, vid, ch, callNoOf(codeOfVol(vid), seq), 'auto', now)
          mappedNew++
        } else if (cur.assigned_by === 'manual') {
          keptManual++
        } else if (cur.volume_id !== vid || cur.chapter !== ch) {
          updMap.run(vid, ch, 'auto', now, r.id, r.level)
          mappedChg++
        }
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw e
  }
  return { created, updated, renamed, mappedNew, mappedChg, keptManual }
}

// ── 目录渲染（注入用）──────────────────────────────────────────────────────
export function renderCatalog(store, { max = 8, days = 30, budget = 600, orphan = 0 } = {}) {
  const rows = listVolumeRows(store)
  if (!rows.length) return null
  const now = Date.now()
  const fresh = (r) => (now - Number(r.updated_at ?? 0)) <= days * 86400000
  const stats = rows.map((r) => {
    let st = {}
    try { st = JSON.parse(r.stat_json || '{}') } catch { st = {} }
    return { ...r, st }
  }).filter((r) => (r.st.total ?? 0) > 0)
  if (!stats.length) return null
  stats.sort((a, b) => {
    const fa = fresh(a) ? 0 : 1
    const fb = fresh(b) ? 0 : 1
    if (fa !== fb) return fa - fb
    return (b.st.active ?? 0) - (a.st.active ?? 0) || (b.st.total ?? 0) - (a.st.total ?? 0)
  })
  const lines = [V.catalogHeader]
  let used = lines[0].length
  let shown = 0
  for (const r of stats) {
    if (shown >= max) break
    const line = `- ${r.year} · ${r.slug}｜${r.title}（${r.st.active ?? 0}/${r.st.total ?? 0} 条 · ${mdOf(r.st.lastTs)}）`
    if (used + line.length > budget && shown > 0) break
    lines.push(line)
    used += line.length
    shown++
  }
  const rest = stats.length - shown
  if (rest > 0) {
    const more = V.catalogMore(rest, orphan)
    if (used + more.length <= budget + 120) lines.push(more)
  }
  return { text: lines.join('\n'), slugs: stats.slice(0, shown).map((r) => r.slug) }
}

// ── 打开一卷（走索书索引，不再全表扫）──────────────────────────────────
export function openVolume(store, slug, { limit = 6, chapter = null, status = null } = {}) {
  const v = getVolume(store, slug)
  if (!v) return null
  let st = {}
  try { st = JSON.parse(v.stat_json || '{}') } catch { st = {} }
  const sql = 'SELECT memory_id, level, chapter, call_no FROM papilio_volume_map WHERE volume_id = ?' + (chapter ? ' AND chapter = ?' : '')
  const maps = store.db.prepare(sql).all(...(chapter ? [v.id, chapter] : [v.id]))
  const byLevel = new Map()
  for (const m of maps) {
    if (!LEVELS.includes(m.level)) continue
    if (!byLevel.has(m.level)) byLevel.set(m.level, [])
    byLevel.get(m.level).push(m)
  }
  const items = []
  for (const [level, arr] of byLevel) {
    for (let i = 0; i < arr.length; i += 400) {
      const chunk = arr.slice(i, i + 400)
      const ph = chunk.map(() => '?').join(',')
      let rows = []
      try { rows = store.db.prepare(`SELECT * FROM ${level} WHERE id IN (${ph})`).all(...chunk.map((c) => c.memory_id)) } catch { continue }
      const meta = new Map(chunk.map((c) => [c.memory_id, c]))
      for (const r of rows) {
        if (status && (r.status || 'active') !== status) continue
        const m = meta.get(r.id)
        items.push({ ...parseRowLite(level, r), chapter: m?.chapter ?? null, callNo: m?.call_no ?? null })
      }
    }
  }
  items.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
  const chapters = {}
  for (const it of items) chapters[it.chapter ?? '—'] = (chapters[it.chapter ?? '—'] ?? 0) + 1
  // 流通记录：这一卷被翻开过几次（kv 里记，不进 stat，避免污染幂等）
  try {
    store.setMeta(`vol.open.${v.slug}`, String(Number(store.getMeta(`vol.open.${v.slug}`) || 0) + 1))
  } catch { /* 计数失败不影响打开 */ }
  return { volume: { ...v, st }, items, chapters, matched: items.length }
}

// ── 体检（纯 SQL，不再跑 planScan）────────────────────────────────────
export function statVolumes(store, { workspace = null, dir = '.dsh-meow', withSeen = true } = {}) {
  ensureVolumeSchema(store)
  const db = store.db
  const rows = listVolumeRows(store)
  let memories = 0
  let rare = 0
  let archived = 0
  for (const l of LEVELS) {
    try {
      memories += db.prepare(`SELECT COUNT(*) c FROM ${l}`).get()?.c ?? 0
      rare += db.prepare(`SELECT COUNT(*) c FROM ${l} WHERE importance >= 4 AND status = 'active'`).get()?.c ?? 0
      archived += db.prepare(`SELECT COUNT(*) c FROM ${l} WHERE status = 'archived'`).get()?.c ?? 0
    } catch { /* 层不存在 */ }
  }
  const mapped = db.prepare('SELECT COUNT(*) c FROM papilio_volume_map').get()?.c ?? 0
  const withCall = db.prepare('SELECT COUNT(*) c FROM papilio_volume_map WHERE call_no IS NOT NULL').get()?.c ?? 0
  const manual = db.prepare("SELECT COUNT(*) c FROM papilio_volume_map WHERE assigned_by='manual'").get()?.c ?? 0
  const locked = rows.filter((r) => r.title_locked).length
  const emptyVols = rows.filter((r) => { try { return (JSON.parse(r.stat_json || '{}').total ?? 0) === 0 } catch { return true } })
  let seenFiles = 0
  if (withSeen && workspace) {
    try { seenFiles = readdirSync(join(String(workspace), dir, 'sessions')).filter((f) => f.endsWith('.json')).length } catch { seenFiles = 0 }
  }
  const sessionCovered = rows.reduce((a, r) => { try { return a + (JSON.parse(r.stat_json || '{}').sessions ?? 0) } catch { return a } }, 0)
  return {
    volumes: rows.length, locked, mapped, withCall, manual,
    unmapped: Math.max(0, memories - mapped),
    memories, rare, archived,
    emptyVols: emptyVols.map((r) => r.slug),
    seenFiles, sessionCovered,
    missingCall: Math.max(0, mapped - withCall),
  }
}

export { LEVEL_CN, LEVEL_FIXED }

// ══ 编目（新书上架）════════════════════════════════════════════════════
/**
 * 单条上架：写入记忆后立刻分配索书号，不用等 scan。
 * 幂等：已有 map 记录就只补缺的索书号。
 */
export function ensureCatalog(store, row, { assignedBy = 'auto' } = {}) {
  if (!row?.id || !row?.level) return null
  ensureVolumeSchema(store)
  const db = store.db
  const cur = db.prepare('SELECT * FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(row.id, row.level)
  if (cur) {
    if (cur.call_no) return cur
    const v = db.prepare('SELECT * FROM papilio_volume WHERE id = ?').get(cur.volume_id)
    const used = db.prepare("SELECT COUNT(*) c FROM papilio_volume_map WHERE volume_id = ? AND call_no IS NOT NULL AND call_no <> ''").get(cur.volume_id)?.c ?? 0
    const call = callNoOf(v?.code || codeOf(v?.slug || 'vol'), used + 1)
    db.prepare('UPDATE papilio_volume_map SET call_no = ? WHERE memory_id = ? AND level = ?').run(call, row.id, row.level)
    return { ...cur, call_no: call }
  }
  const t = deriveTarget(row)
  let v = getVolume(store, t.slug)
  if (!v) {
    ensureVolumeRow(store, t, { total: 1, keywords: row.keywords ?? [] })
    v = getVolume(store, t.slug)
  }
  const code = v.code || codeOf(t.slug)
  if (!v.code) db.prepare('UPDATE papilio_volume SET code = ? WHERE id = ?').run(code, v.id)
  let used = db.prepare("SELECT COUNT(*) c FROM papilio_volume_map WHERE volume_id = ? AND call_no IS NOT NULL AND call_no <> ''").get(v.id)?.c ?? 0
  let call = callNoOf(code, used + 1)
  // 撞号重试：唯一索引挡下来时往后挪一位（多进程同时编目的场景）
  let attempt = 0
  for (;;) {
    try {
      db.prepare(`INSERT INTO papilio_volume_map (memory_id, level, volume_id, chapter, call_no, assigned_by, assigned_at)
        VALUES (?,?,?,?,?,?,?)`).run(row.id, row.level, v.id, t.chapter, call, assignedBy, Date.now())
      break
    } catch (e) {
      if (!/UNIQUE|constraint/i.test(String(e?.message ?? '')) || attempt >= 5) throw e
      attempt++
      used++
      call = callNoOf(code, used + 1)
    }
  }
  bumpVolumeStat(store, v.id, (row.status ?? 'active') === 'active' ? 1 : 0)
  return { memory_id: row.id, level: row.level, volume_id: v.id, chapter: t.chapter, call_no: call, slug: t.slug }
}

/** 上架后同步卷的统计（total/active/lastTs），与 applyScan 的重算口径一致 */
export function bumpVolumeStat(store, volumeId, addActive = 1) {
  const db = store.db
  const v = db.prepare('SELECT stat_json FROM papilio_volume WHERE id = ?').get(volumeId)
  if (!v) return
  let st = {}
  try { st = JSON.parse(v.stat_json || '{}') } catch { st = {} }
  st.total = (st.total ?? 0) + 1
  st.active = (st.active ?? 0) + addActive
  st.lastTs = Date.now()
  db.prepare('UPDATE papilio_volume SET stat_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(st), Date.now(), volumeId)
}

/** 批量补索书号（老库迁移 / 修复），先出计划 */
export function backfillCallNumbers(store, { apply = false } = {}) {
  ensureVolumeSchema(store)
  const db = store.db
  const plan = []
  let seqTotal = 0
  for (const v of listVolumeRows(store)) {
    const code = v.code || codeOf(v.slug)
    if (!v.code) plan.push({ kind: 'code', sql: 'UPDATE papilio_volume SET code = ? WHERE id = ?', args: [code, v.id], slug: v.slug, code })
    const missing = db.prepare("SELECT memory_id, level FROM papilio_volume_map WHERE volume_id = ? AND (call_no IS NULL OR call_no = '')").all(v.id)
    if (!missing.length) continue
    let seq = db.prepare("SELECT COUNT(*) c FROM papilio_volume_map WHERE volume_id = ? AND call_no IS NOT NULL AND call_no <> ''").get(v.id)?.c ?? 0
    for (const m of missing) {
      seq++
      plan.push({ kind: 'call', sql: 'UPDATE papilio_volume_map SET call_no = ? WHERE memory_id = ? AND level = ?', args: [callNoOf(code, seq), m.memory_id, m.level], slug: v.slug, call: callNoOf(code, seq) })
      seqTotal++
    }
  }
  if (apply && plan.length) {
    db.exec('BEGIN IMMEDIATE')
    try { for (const p of plan) db.prepare(p.sql).run(...p.args); db.exec('COMMIT') } catch (e) { try { db.exec('ROLLBACK') } catch { /* ignore */ } throw e }
  }
  return { planned: plan.length, calls: seqTotal, plan: plan.slice(0, 20) }
}

// ══ 检索（OPAC）════════════════════════════════════════════════════════
function parseSince(v) {
  const s = String(v ?? '').trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return new Date(s.length === 10 ? `${s}T00:00:00+08:00` : s).getTime()
  if (/^\d{1,2}-\d{1,2}$/.test(s)) return new Date(`${new Date().getFullYear()}-${s}T00:00:00+08:00`).getTime()
  if (/^\d{1,3}$/.test(s)) return Date.now() - Number(s) * 86400000
  return null
}

/**
 * 多字段检索：卷 / 章 / 层 / 状态 / 时间 / 关键词，全部可组合。
 * 这是"快速查找"的主路：知道在哪一卷哪一季，就直接把那一格抽出来。
 */
export function findBooks(store, opts = {}) {
  ensureVolumeSchema(store)
  const { vol = null, chapter = null, level = null, status = null, since = null, kw = null, limit = 30 } = opts
  const db = store.db
  const where = []
  const args = []
  if (vol) {
    const v = getVolume(store, vol)
    if (!v) return { rows: [], hit: 0, note: `没有这个卷：${vol}` }
    where.push('volume_id = ?'); args.push(v.id)
  }
  if (chapter) { where.push('chapter = ?'); args.push(chapter) }
  if (level) { where.push('level = ?'); args.push(level) }
  const maps = db.prepare(`SELECT memory_id, level, chapter, call_no FROM papilio_volume_map ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all(...args)
  if (!maps.length) return { rows: [], hit: 0 }
  const byLevel = new Map()
  for (const m of maps) {
    if (!LEVELS.includes(m.level)) continue
    if (!byLevel.has(m.level)) byLevel.set(m.level, [])
    byLevel.get(m.level).push(m)
  }
  const sinceTs = parseSince(since)
  const kwl = kw ? String(kw).toLowerCase().split(/[\s,，、]+/).filter(Boolean) : []
  const out = []
  for (const [lv, arr] of byLevel) {
    for (let i = 0; i < arr.length; i += 400) {
      const chunk = arr.slice(i, i + 400)
      const ph = chunk.map(() => '?').join(',')
      let rows = []
      try { rows = db.prepare(`SELECT * FROM ${lv} WHERE id IN (${ph})`).all(...chunk.map((c) => c.memory_id)) } catch { continue }
      const meta = new Map(chunk.map((c) => [c.memory_id, c]))
      for (const r of rows) {
        if (status && (r.status || 'active') !== status) continue
        if (sinceTs && Number(r.updated_at ?? r.created_at ?? 0) < sinceTs) continue
        const row = parseRowLite(lv, r)
        row.callNo = meta.get(r.id)?.call_no ?? null
        row.chapter = meta.get(r.id)?.chapter ?? null
        if (kwl.length) {
          const hay = `${row.content ?? ''} ${(row.keywords || []).join(' ')} ${row.title ?? ''} ${row.project ?? ''}`.toLowerCase()
          if (!kwl.every((w) => hay.includes(w))) continue
        }
        out.push(row)
      }
    }
  }
  out.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
  return { rows: out.slice(0, limit), hit: out.length }
}

/** 书目卡：按索书号（DSH-0007）或 id / id 前缀取一条的完整卡片 */
export function cardOf(store, ref) {
  ensureVolumeSchema(store)
  const s = String(ref ?? '').trim()
  if (!s) return null
  let map = null
  if (/^[A-Za-z0-9]+-\d{4,}$/.test(s)) {
    map = store.db.prepare('SELECT * FROM papilio_volume_map WHERE call_no = ?').get(s.toUpperCase())
  }
  let row = map ? store.get(map.memory_id) : store.getLoose(s)
  if (!row) return null
  if (!map) map = store.db.prepare('SELECT * FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(row.id, row.level)
  const vol = map ? getVolume(store, map.volume_id) : null
  let claims = []
  let obs = []
  let feedback = []
  try { claims = store.activeClaimsOf(row.id) ?? [] } catch { claims = [] }
  try { obs = store.listObservations({ memoryId: row.id, limit: 3 }) ?? [] } catch { obs = [] }
  try { feedback = store.feedbackOf(row.id) ?? [] } catch { feedback = [] }
  let related = []
  try { related = store.relationsOf(row.id) ?? [] } catch { related = [] }
  return { row, map, volume: vol, claims, observations: obs, feedback, relations: related }
}

/**
 * 参见卡：跟这一卷最相关的另外几卷。
 * 三个信号加权：① 卷的 extras（跨项目条目里真的一起出现过——最强）② 关键词共现（IDF 降权）
 * ③ 同期活跃（同一季度都在动）。"全局"这种泛词/泛卷不参与。
 */
export function relatedVolumes(store, slug, k = 3) {
  const rows = listVolumeRows(store)
  const statOf = (r) => { try { return JSON.parse(r.stat_json || '{}') } catch { return {} } }
  const items = rows.map((r) => {
    const st = statOf(r)
    return { r, st, kw: new Set(st.keywords ?? []), ex: new Set((st.extras ?? []).filter((x) => x !== '全局')) }
  })
  const base = items.find((x) => x.r.slug === slug)
  if (!base) return []
  const df = new Map()
  for (const it of items) for (const w of it.kw) df.set(w, (df.get(w) ?? 0) + 1)
  const scored = []
  for (const it of items) {
    if (it.r.id === base.r.id) continue
    let score = 0
    const why = []
    if (base.ex.has(it.r.slug) || it.ex.has(base.r.slug)) { score += 3; why.push('同批项目') }
    for (const w of base.kw) if (it.kw.has(w)) { score += 1 / Math.max(1, df.get(w) ?? 1); why.push(w) }
    const ka = Object.keys(base.st.chapters ?? {})
    const kb = Object.keys(it.st.chapters ?? {})
    const sameQ = ka.filter((q) => kb.includes(q))
    if (sameQ.length) { score += 0.4 * sameQ.length; why.push(`${sameQ.length} 个季度同期`) }
    if (score > 0) scored.push({ slug: it.r.slug, title: it.r.title, score: Math.round(score * 100) / 100, why: [...new Set(why)].slice(0, 3) })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, k)
}

/** 同期表：这一卷某一季在动的时候，别的卷也在动什么 */
export function sameQuarter(store, chapter, { exclude = null, limit = 6 } = {}) {
  const out = []
  for (const r of listVolumeRows(store)) {
    if (r.slug === exclude) continue
    let st = {}
    try { st = JSON.parse(r.stat_json || '{}') } catch { st = {} }
    const n = st.chapters?.[chapter] ?? 0
    if (n > 0) out.push({ slug: r.slug, title: r.title, n })
  }
  return out.sort((a, b) => b.n - a.n).slice(0, limit)
}

/** 待编目：还没上架（没有 map 记录）的记忆条数 + 抽样 */
export function pendingBooks(store, { limit = 10 } = {}) {
  ensureVolumeSchema(store)
  const db = store.db
  const out = []
  let total = 0
  for (const l of LEVELS) {
    let rows = []
    try { rows = db.prepare(`SELECT id, title, content, created_at FROM ${l}`).all() } catch { continue }
    for (const r of rows) {
      const hit = db.prepare('SELECT 1 x FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(r.id, l)
      if (hit) continue
      total++
      if (out.length < limit) out.push({ id: r.id, level: l, title: r.title, preview: String(r.content ?? '').slice(0, 60), createdAt: r.created_at })
    }
  }
  return { total, sample: out }
}
// ══ 主题词索引 / 热门架 ═════════════════════════════════════════════════
/**
 * 主题词索引：按关键词反查书（图书馆的"主题词表"）。
 * 与 find 的文本匹配不同，这里只看 keywords 标签——标签是人打的，更准。
 * 同时告诉你这个词落在哪些卷（先看哪一排）。
 */
export function indexByKeyword(store, word, { limit = 20 } = {}) {
  ensureVolumeSchema(store)
  const w = String(word ?? '').trim().toLowerCase()
  if (!w) return { rows: [], volumes: [], total: 0 }
  const db = store.db
  const out = []
  const volCount = new Map()
  for (const level of LEVELS) {
    let rows = []
    try { rows = db.prepare(`SELECT * FROM ${level}`).all() } catch { continue }
    if (!rows.length) continue
    const ph = rows.map(() => '?').join(',')
    let maps = []
    try { maps = db.prepare(`SELECT memory_id, call_no, chapter, volume_id FROM papilio_volume_map WHERE level = ? AND memory_id IN (${ph})`).all(level, ...rows.map((r) => r.id)) } catch { maps = [] }
    const byId = new Map(maps.map((m) => [m.memory_id, m]))
    for (const r of rows) {
      const row = parseRowLite(level, r)
      const hit = (row.keywords || []).some((k) => String(k).toLowerCase().includes(w))
      if (!hit) continue
      const m = byId.get(row.id)
      out.push({ ...row, callNo: m?.call_no ?? null, chapter: m?.chapter ?? null })
      if (m?.volume_id) volCount.set(m.volume_id, (volCount.get(m.volume_id) ?? 0) + 1)
    }
  }
  const vols = []
  for (const [vid, n] of volCount) {
    const v = db.prepare('SELECT slug, title, year FROM papilio_volume WHERE id = ?').get(vid)
    if (v) vols.push({ slug: v.slug, title: v.title, n })
  }
  out.sort((a, b) => Number(b.importance ?? 0) - Number(a.importance ?? 0) || Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
  return { rows: out.slice(0, limit), volumes: vols.sort((a, b) => b.n - a.n), total: out.length }
}

/** 热门架：被反复翻过的书（hit_count 排序）——相当于馆员的推荐架 */
export function hotBooks(store, { limit = 15, minHits = 1 } = {}) {
  ensureVolumeSchema(store)
  const db = store.db
  const out = []
  for (const level of LEVELS) {
    let rows = []
    try { rows = db.prepare(`SELECT * FROM ${level} WHERE hit_count >= ? ORDER BY hit_count DESC LIMIT 200`).all(minHits) } catch { continue }
    if (!rows.length) continue
    const ph = rows.map(() => '?').join(',')
    let maps = []
    try { maps = db.prepare(`SELECT memory_id, call_no, volume_id FROM papilio_volume_map WHERE memory_id IN (${ph})`).all(...rows.map((r) => r.id)) } catch { maps = [] }
    const byId = new Map(maps.map((m) => [m.memory_id, m]))
    for (const r of rows) {
      const row = parseRowLite(level, r)
      const m = byId.get(row.id)
      out.push({ ...row, callNo: m?.call_no ?? null, volId: m?.volume_id ?? null })
    }
  }
  out.sort((a, b) => (b.hit_count ?? 0) - (a.hit_count ?? 0))
  return out.slice(0, limit).map((x) => {
    const v = x.volId ? db.prepare('SELECT slug, title FROM papilio_volume WHERE id = ?').get(x.volId) : null
    return { ...x, slug: v?.slug ?? null, volumeTitle: v?.title ?? null }
  })
}
// ══ 自愈：让图书馆和记忆库"默认同步"═══════════════════════════════════
/** 待编目数量（一次 SQL，不做全表扫描；比 pendingBooks 快得多） */
export function quickPending(store) {
  ensureVolumeSchema(store)
  const db = store.db
  let total = 0
  for (const l of LEVELS) { try { total += db.prepare(`SELECT COUNT(*) c FROM ${l}`).get()?.c ?? 0 } catch { /* 层不存在 */ } }
  const mapped = db.prepare('SELECT COUNT(*) c FROM papilio_volume_map').get()?.c ?? 0
  return Math.max(0, total - mapped)
}

/** 重算某一卷的统计（改状态/换卷后调用，保证 stat 不飘） */
export function recomputeVolumeStat(store, volumeId) {
  ensureVolumeSchema(store)
  const db = store.db
  const v = db.prepare('SELECT slug FROM papilio_volume WHERE id = ?').get(volumeId)
  if (!v) return null
  let total = 0
  let active = 0
  let lastTs = 0
  const chapters = {}
  const levels = {}
  const prev = db.prepare('SELECT stat_json FROM papilio_volume WHERE id = ?').get(volumeId)
  let old = {}
  try { old = JSON.parse(prev?.stat_json || '{}') } catch { old = {} }
  for (const m of db.prepare('SELECT memory_id, level, chapter FROM papilio_volume_map WHERE volume_id = ?').all(volumeId)) {
    if (!LEVELS.includes(m.level)) continue
    const r = db.prepare(`SELECT status, updated_at, created_at FROM ${m.level} WHERE id = ?`).get(m.memory_id)
    if (!r) continue
    total++
    if ((r.status || 'active') === 'active') active++
    const ts = Number(r.updated_at ?? r.created_at ?? 0)
    if (ts > lastTs) lastTs = ts
    chapters[m.chapter ?? quarterOf(Number(r.created_at ?? ts))] = (chapters[m.chapter ?? quarterOf(Number(r.created_at ?? ts))] ?? 0) + 1
    levels[m.level] = (levels[m.level] ?? 0) + 1
  }
  const stat = JSON.stringify({
    ...old, total, active, lastTs, chapters, levels, year: old.year ?? yearOf(Date.now()),
  })
  db.prepare('UPDATE papilio_volume SET stat_json = ? WHERE id = ?').run(stat, volumeId)
  return { slug: v.slug, total, active }
}

/**
 * 记忆被改过之后同步书架：项目变了 → 换卷；状态变了 → 重算统计。
 * 手工归属（assigned_by=manual）不动——人放的架子不许程序搬。
 */
export function syncAfterChange(store, row) {
  if (!row?.id || !row?.level) return null
  ensureVolumeSchema(store)
  const db = store.db
  const cur = db.prepare('SELECT * FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(row.id, row.level)
  if (!cur) return ensureCatalog(store, row)
  const vol = db.prepare('SELECT * FROM papilio_volume WHERE id = ?').get(cur.volume_id)
  const want = deriveTarget(row)
  let moved = null
  if (vol && want.slug !== vol.slug && cur.assigned_by !== 'manual') {
    // 换卷：先摘牌，再按新卷编目
    db.prepare('DELETE FROM papilio_volume_map WHERE memory_id = ? AND level = ?').run(row.id, row.level)
    moved = ensureCatalog(store, row, { assignedBy: 'auto' })
    recomputeVolumeStat(store, cur.volume_id)
  }
  if (moved?.volume_id) recomputeVolumeStat(store, moved.volume_id)
  else recomputeVolumeStat(store, cur.volume_id)
  return { moved: !!moved, slug: moved?.slug ?? vol?.slug ?? null, call: moved?.call_no ?? cur.call_no ?? null }
}

/**
 * 自动对账：默认同步这套系统的关键一环。
 * 节流（默认 6 小时一次），有待编目才真跑；返回 null 表示这次跳过。
 */
export function autoSync(store, { workspace = null, dir = '.dsh-meow', hours = 6, force = false } = {}) {
  ensureVolumeSchema(store)
  const db = store.db
  const last = Number(store.getMeta('vol.autoSyncAt') || 0)
  if (!force && Date.now() - last < hours * 3_600_000) return null
  const pending = quickPending(store)
  store.setMeta('vol.autoSyncAt', String(Date.now()))
  if (pending === 0) return { pending: 0, scanned: false }
  const t0 = Date.now()
  const plan = planScan(store, { workspace, dir })
  const res = applyScan(store, plan)
  return { pending, scanned: true, took: Date.now() - t0, ...res }
}

