/**
 * dsh-papilio-shadow — 注入层。
 *
 * 会话状态文件与 meow-memory **同一路径同一字段**（.dsh-meow/sessions/<sid>.json），
 * 迁移后旧会话状态可直接复用，不会重复注入同一批记忆。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { extractKeywords, isGlobalScope, projectCovers, projectLabel, projectList, PROJECT_SUBCATEGORIES } from './store.js'
import { keywordHitScore, search, toDoc } from './bm25.js'
import { pickForInjection, formatHitLines } from './scoring.js'
import { L, relativeTime } from './prompts.js'
import { renderCatalog, autoSync } from './volumes.js'

export const DEFAULT_OPTS = { hitTopK: 3, budgetChars: 1200, titleMax: 40 }

export function sessionsFile(workspace, sessionId, dir = '.dsh-meow') {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
  return join(workspace, dir, 'sessions', `${safe}.json`)
}

const EMPTY_SEEN = () => ({
  injected: [], searched: [], accessed: [], written: [],
  projectsQueried: [], reinjectPending: false, currentProject: null,
})

export function readSeenFile(workspace, sessionId, dir) {
  try {
    const parsed = JSON.parse(readFileSync(sessionsFile(workspace, sessionId, dir), 'utf8'))
    const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
    return {
      injected: arr(parsed.injected),
      searched: arr(parsed.searched),
      accessed: arr(parsed.accessed),
      written: arr(parsed.written),
      projectsQueried: arr(parsed.projectsQueried),
      reinjectPending: parsed.reinjectPending === true,
      currentProject: typeof parsed.currentProject === 'string' && parsed.currentProject.length > 0 ? parsed.currentProject : null,
    }
  } catch {
    return EMPTY_SEEN()
  }
}

function writeSeenFile(workspace, sessionId, seen, dir) {
  const file = sessionsFile(workspace, sessionId, dir)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({
    injected: seen.injected,
    searched: seen.searched,
    accessed: seen.accessed,
    written: seen.written,
    projectsQueried: seen.projectsQueried,
    reinjectPending: seen.reinjectPending,
    currentProject: seen.currentProject,
  }), 'utf8')
}

function mutate(workspace, sessionId, dir, fn) {
  const seen = readSeenFile(workspace, sessionId, dir)
  fn(seen)
  writeSeenFile(workspace, sessionId, seen, dir)
  return seen
}

export const readInjected = (ws, sid, dir) => readSeenFile(ws, sid, dir).injected
export const readSeen = (ws, sid, dir) => {
  const s = readSeenFile(ws, sid, dir)
  return new Set([...s.injected, ...s.searched, ...s.accessed])
}

export function markInjected(ws, sid, ids, dir) {
  if (!ids?.length) return
  mutate(ws, sid, dir, (s) => { s.injected = [...new Set([...s.injected, ...ids])] })
}
export function markSearched(ws, sid, ids, dir) {
  if (!ids?.length) return
  mutate(ws, sid, dir, (s) => { s.searched = [...new Set([...s.searched, ...ids])] })
}
export function markAccessed(ws, sid, ids, dir) {
  if (!ids?.length) return
  mutate(ws, sid, dir, (s) => { s.accessed = [...new Set([...s.accessed, ...ids])] })
}
export function markWritten(ws, sid, ids, dir) {
  if (!ids?.length) return
  mutate(ws, sid, dir, (s) => { s.written = [...new Set([...s.written, ...ids])].slice(-20) })
}
export function markProjectQueried(ws, sid, projects, dir) {
  if (!projects?.length) return
  mutate(ws, sid, dir, (s) => {
    const next = [...s.projectsQueried]
    for (const p of projects) {
      if (!p || p === L.global) continue
      const idx = next.indexOf(p)
      if (idx >= 0) next.splice(idx, 1)
      next.push(p)
    }
    s.projectsQueried = next.slice(-8)
  })
}
export function setCurrentProject(ws, sid, project, dir) {
  mutate(ws, sid, dir, (s) => { s.currentProject = project || null })
}
export function markReinjectPending(ws, sid, dir) {
  mutate(ws, sid, dir, (s) => { s.reinjectPending = true })
}
export function clearReinjectPending(ws, sid, dir) {
  mutate(ws, sid, dir, (s) => { s.reinjectPending = false })
}
export function isReinjectPending(ws, sid, dir) {
  return readSeenFile(ws, sid, dir).reinjectPending
}

// ── 首轮注入正文（格式与 meow-memory 逐字一致，只多一行认知层提示）─────────
export function buildInjectionBody(store) {
  const soul = store.list('soul', { status: 'active' })
  const user = store.list('user', { status: 'active' })
  const lines = [L.injectTitle, '']
  const injected = []
  const push = (label, rows) => {
    if (!rows.length) return
    lines.push(`【${label}】`)
    for (const r of rows) {
      lines.push(`- ${r.content}`)
      injected.push(r.id)
    }
    lines.push('')
  }
  push(L.aboutYou, soul)
  // B3 自我认知层：行为模式的真实变化（与 soul 的人设分开）
  try {
    const selfRows = store.db.prepare("SELECT content, trait FROM self_model WHERE status='active' ORDER BY updated_at DESC LIMIT 6").all()
    if (selfRows.length) {
      lines.push('【我最近的样子】')
      for (const r of selfRows) lines.push(`- （${r.trait}）${r.content}`)
      lines.push('')
    }
  } catch { /* 老库没有 self_model */ }
  push(L.aboutUser, user)
  const globalRules = store.list('rules', { status: 'active' })
    .filter((r) => isGlobalScope(r.project) && r.importance >= 2)
  push(L.rules, globalRules)
  // 藏书目录：一句话认卷（2026-11-27 图书馆改造）——放在导引前，翻开先看见这一句
  try {
    const cat = renderCatalog(store, { max: 8, days: 30, budget: 620 })
    if (cat) { lines.push(cat.text); lines.push('') }
  } catch { /* 分卷不可用不影响注入 */ }
  const projects = store.listProjectNames()
  if (projects.length) {
    lines.push(`【${L.guide}】`)
    lines.push(L.guideSearchLine)
    lines.push(L.guideProjectLine)
    lines.push(L.guideCognitiveLine)
    if (L.guideDoctorLine) lines.push(L.guideDoctorLine)
    lines.push(L.guideProjects(projects.map((n) => (n.length > 40 ? n.slice(0, 40) + '…' : n)).join(' / ')))
    lines.push('')
  }
  if (lines.length <= 2) return null
  return { text: lines.join('\n').trimEnd(), injectedIds: injected }
}

/**
 * 首轮「最近更新」：把最近 N 小时内更新过的 topic/lesson/fact 挑几条，
 * 让新窗口第一句话就能接上前一晚/今早的话题（加强跨会话接续）。
 * topic 优先（它记的是事情来龙去脉），其余按更新时间补足。
 */
export function buildRecentSection(store, opts = {}) {
  const hours = Number.isFinite(opts.hours) ? Math.max(1, opts.hours) : 48
  const maxLines = Number.isFinite(opts.maxLines) ? Math.max(0, opts.maxLines) : 6
  const maxChars = Number.isFinite(opts.maxChars) ? Math.max(200, opts.maxChars) : 900
  if (maxLines === 0) return null
  const since = Date.now() - hours * 3600 * 1000
  const fresh = []
  for (const level of ['topic', 'lesson', 'fact']) {
    let rows = []
    try { rows = store.list(level, { status: 'active' }) } catch { rows = [] }
    for (const r of rows) {
      const t = Number(r.updated_at ?? r.created_at ?? 0)
      if (t >= since) fresh.push(r)
    }
  }
  if (!fresh.length) return null
  const ts = (r) => Number(r.updated_at ?? r.created_at ?? 0)
  fresh.sort((a, b) => ts(b) - ts(a))
  const picked = []
  for (const r of fresh.filter((x) => x.level === 'topic')) {
    if (picked.length >= 3) break
    picked.push(r)
  }
  for (const r of fresh) {
    if (picked.length >= maxLines) break
    if (!picked.includes(r)) picked.push(r)
  }
  const lines = [L.recentHeader]
  const ids = []
  let used = 0
  for (const r of picked) {
    const clip = String(r.content ?? '').replace(/\s+/g, ' ').trim()
    const body = clip.length > 100 ? `${clip.slice(0, 100)}…` : clip
    const line = `- [${r.level}] [${relativeTime(ts(r))}] ${body}`
    if (used + line.length > maxChars) break
    used += line.length
    lines.push(line)
    ids.push(r.id)
  }
  if (!ids.length) return null
  return { text: lines.join('\n'), ids }
}

/** 首轮长期记忆注入（仅一次/会话；末尾追加「最近更新」） */
export function buildInjection(store, workspace, sessionId, opts = {}, dir = '.dsh-meow') {
  const o = { ...DEFAULT_OPTS, ...opts }
  // 默认同步：首轮注入时顺手对一次账，6 小时节流、待编目 0 就跳过，
  // 保证"写在 DSH 上的记忆自动进图书馆"这件事不需要人盯着。
  try {
    // 放到下一拍再跑：首轮注入不能被 500ms 的盘点拖慢（对账晚一秒没损失）
    const t = setTimeout(() => { try { autoSync(store, { workspace, dir }) } catch { /* ignore */ } }, 1500)
    if (typeof t?.unref === 'function') t.unref()
  } catch { /* ignore */ }
  const built = buildInjectionBody(store)
  if (!built) return null
  const injectedIds = [...built.injectedIds]
  let text = built.text
  if (o.recentSection !== false) {
    try {
      const recent = buildRecentSection(store, {
        hours: o.recentWindowHours,
        maxLines: o.recentLines,
        maxChars: o.recentMaxChars,
      })
      if (recent) {
        text = `${text}\n\n${recent.text}`
        const seen = readSeen(workspace, sessionId, dir)
        for (const id of recent.ids) if (!seen.has(id)) injectedIds.push(id)
      }
    } catch { /* 最近更新失败不影响首轮快照 */ }
  }
  markInjected(workspace, sessionId, injectedIds, dir)
  return { text, injectedIds }
}

// ── 命中注入（第二条用户消息起）：Papilio 三车道 + 硬预算 + 短指令静默 ─────
export function buildHitInjection(store, workspace, sessionId, userText, opts = {}, dir = '.dsh-meow') {
  const o = { ...DEFAULT_OPTS, ...opts }
  const seen = readSeen(workspace, sessionId, dir)
  const seenFile = readSeenFile(workspace, sessionId, dir)
  const anchor = seenFile.currentProject
  const levels = ['fact', 'lesson', 'rules', 'topic']
  const rows = []
  for (const level of levels) {
    for (const r of store.list(level, { status: 'active' })) {
      // 全局 + 当前项目锚定（未锚定只搜全局，闲聊不误伤）
      if (anchor && !projectCovers(r.project, anchor)) continue
      if (!anchor && !isGlobalScope(r.project)) continue
      if (seen.has(r.id)) continue
      rows.push(r)
    }
  }
  if (!rows.length) return { text: null, injectedIds: [], gap: '项目锚定/已见过滤后没有候选' }

  const params = {
    hitTopK: o.hitTopK,
    budgetChars: o.budgetChars,
    normalMinKwHits: o.normalMinKwHits,
    correctedPenalty: o.correctedPenalty,
    minCoverage: o.minCoverage,
    minQueryLen: o.minQueryLen,
    quietMaxKwHits: o.quietMaxKwHits,
  }
  const res = pickForInjection(userText, rows, store, params)
  if (res.quiet && res.quiet.ok === false) {
    return { text: null, injectedIds: [], quiet: res.quiet.reason }
  }
  if (!res.picked.length) {
    // G1 缺口自查：候选有分但一条都没过门槛，且 query 够长 → 告诉模型"这次没想起来"
    return {
      text: null,
      injectedIds: [],
      gap: res.ranked.length > 0
        ? `有 ${res.ranked.length} 条候选但都未过门槛`
        : '整库无相关候选',
    }
  }

  const { text: body, ids } = formatHitLines(res.picked, {
    now: Date.now(),
    projectLabel,
    relativeTime,
    params,
  })
  const text = `${L.hitHeader}\n${body}`
  markInjected(workspace, sessionId, ids, dir)
  for (const id of ids) {
    const row = store.get(id)
    if (row) store.bumpHit(id, row.level)
  }
  return {
    text,
    injectedIds: ids,
    usedChars: res.used,
    detail: res.picked.map((r) => ({
      id: r.doc.id, level: r.doc.level, lane: r.lane,
      score: Math.round(r.score * 10000) / 10000, detail: r.detail,
      kwHits: r.coverageInfo.kwHits, coverage: Math.round(r.coverageInfo.coverage * 100) / 100,
    })),
    rejected: (res.suppressed ?? []).slice(0, 12).map((r) => ({
      id: r.doc.id, level: r.doc.level,
      score: Math.round(r.score * 10000) / 10000,
      reason: r.score <= 0 ? 'bm25=0' : `kwHits=${r.coverageInfo.kwHits} 未进车道`,
    })),
  }
}

// ── 压缩后重注入 ─────────────────────────────────────────────────────────
export function buildReinjection(store, workspace, sessionId, opts = {}, dir = '.dsh-meow') {
  const seenFile = readSeenFile(workspace, sessionId, dir)
  const ids = new Set([...seenFile.written, ...seenFile.injected])
  const rows = []
  for (const id of ids) {
    const r = store.get(id)
    if (!r) continue
    if (r.status === 'archived' || r.status === 'stale') continue
    rows.push(r)
  }
  const projects = seenFile.projectsQueried.filter((p) => p !== L.global)
  const sections = []
  const snap = buildInjectionBody(store)
  if (snap) sections.push(snap.text)
  for (const p of projects.slice(0, 6)) {
    const sec = buildProjectSection(store, p)
    if (sec) sections.push(sec.text)
  }
  // 本会话写过的条目若不在快照层（fact/lesson/topic），补进重注入；已在快照里的不重复
  const snapIds = new Set(snap ? snap.injectedIds : [])
  for (const r of rows.slice(0, 20)) {
    if (snapIds.has(r.id)) continue
    sections.push(`[${projectLabel(r.project)} : ${r.level}] [${r.id}]\n${r.content}`)
  }
  if (!sections.length) return null
  return {
    text: `${L.reinjectSection}\n${L.reinjectIntro}\n\n${sections.join('\n\n')}`,
    injectedIds: rows.map((r) => r.id),
  }
}

// ── 项目全景 ─────────────────────────────────────────────────────────────
export function buildProjectSection(store, project) {
  const target = String(project || '').trim()
  if (!target) return null
  const ids = []
  const rows = store.list('project').filter((r) => projectList(r.project).includes(target))
  const fmt = (r) => {
    ids.push(r.id)
    const abs = r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 16).replace('T', ' ') : ''
    return `[${projectLabel(r.project)} : ${r.level}] [${r.id}] ${abs} [${relativeTime(r.updated_at)}]\n${r.content}`
  }
  const sortByUpdated = (list) => [...list].sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0) || a.created_at - b.created_at)
  const active = rows.filter((r) => r.status === 'active')
  const done = sortByUpdated(
    rows.filter((r) => r.subcategory === 'todo' && r.status === 'stale')
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0)).slice(0, 5),
  )
  const out = [L.projectHeader(target)]
  const projectRules = sortByUpdated(store.list('rules').filter((r) => projectList(r.project).includes(target) && r.status === 'active'))
  if (projectRules.length) out.push(`【${L.rules}】\n${projectRules.map(fmt).join('\n')}`)
  let any = projectRules.length > 0
  for (const sub of PROJECT_SUBCATEGORIES) {
    const list = active.filter((r) => (r.subcategory ?? 'overview') === sub)
    if (sub === 'todo') {
      if (!list.length && !done.length) continue
      any = true
      out.push(`【${L.section.todo}】`)
      if (list.length) out.push(`${L.todoOpen}\n${sortByUpdated(list).map(fmt).join('\n')}`)
      if (done.length) out.push(`${L.todoDone}\n${done.map(fmt).join('\n')}`)
      continue
    }
    if (!list.length) continue
    any = true
    out.push(`【${L.section[sub]}】\n${sortByUpdated(list).map(fmt).join('\n')}`)
  }
  if (!any) return { text: L.projectEmpty(target), ids, empty: true }
  // 认知层状态尾注
  const claims = []
  for (const id of ids) {
    const cs = store.activeClaimsOf(id)
    for (const c of cs) claims.push(`[${id.slice(0, 10)}] ${c.text}`)
  }
  if (claims.length) out.push(`【主张】\n${claims.slice(0, 10).join('\n')}`)
  out.push('')
  out.push(`（记忆库：${store.path}）`)
  return { text: out.join('\n'), ids }
}

/** 记忆条目原文视图（search 结果行） */
export function formatRow(r, { withContent = false } = {}) {
  const abs = r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 16).replace('T', ' ') : ''
  const head = `[${projectLabel(r.project)} : ${r.level}] [${r.id}] ${abs} [${relativeTime(r.updated_at)}] imp=${r.importance}${r.confidence != null ? ` conf=${r.confidence}` : ''}`
  return withContent ? `${head}\n${r.content}` : `${head}\n${String(r.content).slice(0, 120)}${r.content.length > 120 ? '…' : ''}`
}

export { search, toDoc }
