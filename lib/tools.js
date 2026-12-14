/**
 * dsh-papilio-shadow — 工具面。
 *
 * 兼容 meow-memory 的 7 个工具（memory_remember/search/read/update/find_similar/project/dream）
 * + 新增认知层 5 个（memory_observe/claim/feedback/context/timeline）。
 * 所有返回值统一 { text }，渲染层直接透出。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { getStore, extractKeywords, normalizeKeywords, projectCovers, projectLabel, isGlobalScope, LEVELS, PROJECT_SUBCATEGORIES, levelOf } from './store.js'
import { search, findSimilar, toDoc } from './bm25.js'
import { rank, selectLanes, applyBudget, buildIndex, loadSignals, round, DEFAULT_PARAMS, toDoc as papilioToDoc, voiceOf } from './scoring.js'
import { runDoctor, formatDoctor } from './doctor.js'
import { planTidy, applyTidy } from './tidy.js'
import { openAudit } from './audit.js'
import { listSelf, recordSelf, updateSelf, selfStats, SELF_TRAITS } from './self.js'
import { loadEdges, neighbors, components, degreeStats, exportGraph } from './graph.js'
import { planWeave, applyWeave, WEAVE_DEFAULTS } from './weave.js'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { buildProjectSection, buildHitInjection, formatRow, markAccessed, markProjectQueried, markSearched, markWritten, readSeen, setCurrentProject } from './inject.js'
import { buildContextWith, detectConflicts, ensureClaim, recordObservation, timeline as buildTimeline, attachSelfEvidence } from './cognition.js'
import { L, relativeTime } from './prompts.js'
import { ensureVolumeSchema, ensureCatalog, syncAfterChange, autoSync, quickPending, recomputeVolumeStat, backfillCallNumbers, findBooks, cardOf, relatedVolumes, sameQuarter, pendingBooks, planScan, applyScan, listVolumeRows, getVolume, openVolume, statVolumes, renderCatalog, slugOf, deriveTarget, quarterOf, mdOf } from './volumes.js'

const outSchema = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function workspaceOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null
}

function sessionIdOf(exec) {
  const header = exec?.agent?.session?.header ?? {}
  const id = typeof header.id === 'string' && header.id.length > 0 ? header.id : null
  if (header.origin === 'subagent' && header.parentSession !== undefined) {
    const p = header.parentSession
    if (typeof p === 'string' && p.length > 0) return p
    if (p && typeof p === 'object' && typeof p.id === 'string') return p.id
  }
  return id
}

function requireStore(exec, dir, toolName) {
  const ws = workspaceOf(exec)
  if (!ws) throw new Error(`${toolName}: 无法确定工作区（会话无 cwd）`)
  return { store: getStore(ws, dir), ws, sid: sessionIdOf(exec) }
}

function fmtList(rows, { withContent = false, limit = 50 } = {}) {
  return rows.slice(0, limit).map((r) => formatRow(r, { withContent })).join('\n')
}

/**
 * @param {{ dir: string, cfg: object }} ctxOpts
 * @returns {Array} 工具定义数组
 */
export function createTools({ dir, cfg }) {
  const o = { hitTopK: cfg?.hitTopK ?? 2 }
  const tools = []

  // ── 写入 ────────────────────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_remember',
    description:
      '写入一条跨会话记忆。必填 content / project / keywords(8-13) / importance。' +
      '与已有条目高度重复时会自动合并（merged=true）。' +
      'level: soul=AI自身 / user=用户信息与偏好 / rules=设计原则 / project=项目(带 subcategory) / fact=原子事实(≤60字) / lesson=教训 / topic=话题(带 goal)。',
    parameters: {
      content: { type: 'string', required: true, description: '要记住的内容。一句话直陈，信息密度大，保留用户原话措辞。' },
      level: { type: 'string', enum: LEVELS, description: '记忆层级，默认 fact', default: 'fact' },
      project: { type: 'string', required: true, description: '归属：全局信息填"全局"；具体项目填项目名；多项目英文逗号分隔。' },
      subcategory: { type: 'string', enum: PROJECT_SUBCATEGORIES, description: 'level=project 时的子类：overview/structure/decisions/quotes/ops/todo' },
      goal: { type: 'string', description: 'level=topic 时的目标句（这件事要做到什么）' },
      importance: { type: 'integer', required: true, description: '4=致命红线/健康安全，3=用户强调/全局适用，2=用户决策抽象总结，1=琐碎' },
      corrected: { type: 'boolean', description: 'level=lesson 时：是否来自用户纠正' },
      keywords: { type: 'array', items: { type: 'string' }, required: true, description: '8-13 个检索关键词：想用户会怎么问这件事，而不是这条是关于什么。' },
      title: { type: 'string', description: '可选标题（project/topic 建议填）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_remember')
      const content = String(args?.content ?? '').trim()
      if (!content) throw new Error('memory_remember: content 必填')
      const project = String(args?.project ?? '').trim()
      if (!project) throw new Error('memory_remember: project 必填（全局信息填"全局"）')
      const keywords = normalizeKeywords(args?.keywords)
      if (!keywords.length) throw new Error('memory_remember: keywords 必填（8-13 个检索关键词）')
      const importance = Number(args?.importance ?? 1)
      const level = LEVELS.includes(args?.level) ? args.level : 'fact'
      const fields = {
        content, title: args?.title ?? null, importance, keywords, project,
        source_session: sid, status: 'active',
      }
      if (level === 'project') fields.subcategory = PROJECT_SUBCATEGORIES.includes(args?.subcategory) ? args.subcategory : 'overview'
      if (level === 'topic') fields.goal = args?.goal ?? null
      if (level === 'lesson') fields.corrected = args?.corrected ? 1 : 0

      // 去重合并：同层高相似（≥0.86）→ 合并到旧条目
      const dup = store.findDuplicate(level, content, project, 0.86)
      if (dup) {
        const mergedContent = dup.row.content.includes(content) ? dup.row.content : `${dup.row.content}\n${content}`
        const mergedKw = [...new Set([...dup.row.keywords, ...keywords])].slice(0, 16)
        store.update(dup.row.id, {
          content: mergedContent,
          keywords: mergedKw,
          importance: Math.max(dup.row.importance, importance),
          last_confirmed_at: Date.now(),
        })
        const row = store.get(dup.row.id)
        ensureClaim(store, row)
        try { ensureCatalog(store, row) } catch { /* 编目失败不影响写入 */ }
        markWritten(ws, sid, [row.id], dir)
        return {
          text: `✅ 已合并到已有条目（${level}，id=${row.id.slice(0, 8)}，相似度 ${dup.sim.toFixed(2)}）。无需重复调用。`,
          ok: true, id: row.id, level, merged: true,
        }
      }

      const id = store.insert(level, fields)
      // H3 写入侧：常驻层（user/rules）里放机器流水会长期占注入预算，提示改层
      const voiceWarn = (() => {
        try {
          if ((level === 'user' || level === 'rules') && voiceOf({ content }) === 'machine') {
            return '\n⚠ 这条看着像机器流水（命令/报错特征）。常驻层每轮都注入——建议改放 fact/lesson，细节走检索层。'
          }
        } catch { /* ignore */ }
        return ''
      })()
      const row = store.get(id)
      ensureClaim(store, row)
      attachSelfEvidence(store, row)
      // 编目：写入即上架（不等 scan），顺手拿索书号
      let callNo = null
      try { callNo = ensureCatalog(store, row)?.call_no ?? null } catch { callNo = null }
      markWritten(ws, sid, [id], dir)
      // 冲突提示（只提示不改状态）
      const conflicts = detectConflicts(store, row)
      const conflictLine = conflicts.length
        ? `\n⚠ 可能冲突（未改状态，需要时用 memory_claim 处理）：\n${conflicts.map((c) => `- [${c.row.id.slice(0, 10)}] ${c.row.content.slice(0, 60)}…（相似 ${c.sim}）`).join('\n')}`
        : ''
      return {
        text: `✅ 记忆已写入（${level}，id=${id.slice(0, 8)}${callNo ? `，索书号 ${callNo}` : ''}，project=${projectLabel(project)}，importance=${importance}，关键词 ${keywords.length} 个）。${conflictLine}${voiceWarn}`,
        ok: true, id, level, merged: false, keywords, conflicts: conflicts.length, callNo,
      }
    },
  }))

  tools.push(defineTool({
    name: 'memory_update',
    description: '更新已有记忆条目（按 id）。可改 content/keywords/project/importance/status/title/subcategory/goal/confidence。status: active/stale(完结)/archived(作废)。',
    parameters: {
      id: { type: 'string', required: true, description: '记忆 id（可只给前 8 位）' },
      content: { type: 'string', description: '新的完整内容' },
      keywords: { type: 'array', items: { type: 'string' }, description: '新的关键词（8-13 个）' },
      project: { type: 'string', description: '新归属（"全局"或项目名，多项目逗号分隔）' },
      importance: { type: 'integer', description: '新重要性 1-4' },
      status: { type: 'string', enum: ['active', 'stale', 'archived'], description: '新状态' },
      title: { type: 'string', description: '新标题' },
      subcategory: { type: 'string', enum: PROJECT_SUBCATEGORIES, description: 'project 子类' },
      goal: { type: 'string', description: 'topic 目标句' },
      confidence: { type: 'number', description: '置信度 0-1' },
      reason: { type: 'string', description: '本次修改原因（进主张审计）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_update')
      const row = store.getLoose(String(args?.id ?? ''))
      if (!row) throw new Error(`memory_update: 找不到记忆 id=${args?.id}`)
      const patch = {}
      for (const k of ['content', 'keywords', 'project', 'importance', 'status', 'title', 'subcategory', 'goal', 'confidence']) {
        if (args?.[k] !== undefined) patch[k] = args[k]
      }
      if (Object.keys(patch).length === 0) return { text: '没有要改的字段（一次 update 至少带一项）。', ok: false }
      store.update(row.id, patch)
      const next = store.get(row.id)
      // 主张同步：内容变更 → 新版本 claim；状态变更 → 主张状态迁移
      if (patch.content !== undefined || patch.status !== undefined) {
        const claims = store.activeClaimsOf(row.id)
        const reason = String(args?.reason ?? 'memory_update')
        if (claims.length) {
          for (const c of claims) store.transitionClaim(c.id, 'superseded', { reason })
        }
        if ((next.status ?? 'active') === 'active') {
          store.addClaim({
            text: (next.title ? `${next.title}：${next.content}` : next.content).slice(0, 500),
            memoryId: next.id, level: next.level, status: 'active',
            confidence: next.confidence ?? 0.7, validFrom: Date.now(), reason,
          })
        }
      }
      // 默认同步：项目/状态改过就重算书架（换卷、stat 不飘）
      let shelf = null
      try { shelf = syncAfterChange(store, next) } catch { shelf = null }
      markWritten(ws, sid, [next.id], dir)
      const shelfLine = shelf
        ? `\n书架：${shelf.call ? shelf.call + ' · ' + shelf.slug : shelf.slug ?? '-'}${shelf.moved ? '（已换卷）' : ''}`
        : ''
      return { text: `✅ 已更新（${next.level}，id=${next.id.slice(0, 8)}，字段：${Object.keys(patch).join('/')}，状态 ${next.status}）。${shelfLine}`, ok: true, id: next.id, shelf }
    },
  }))

  // ── 查询 ────────────────────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_search',
    description:
      '检索记忆（BM25 × 近期权重 × 重要度）。query 必填。默认搜 fact/lesson/topic/rules。' +
      '返回元数据视图（层/归属/id/时间/置信度/摘要），需要原文用 memory_read。',
    parameters: {
      query: { type: 'string', required: true, description: '检索词/句子（不要空查）' },
      levels: { type: 'string', description: '限定层级，逗号分隔（默认 fact,lesson,topic,rules）' },
      project: { type: 'string', description: '限定项目归属（"全局"=只要全局条目）' },
      status: { type: 'string', description: '限定状态（active/archived/stale，逗号分隔；默认 active）' },
      days: { type: 'integer', description: '只看最近 N 天更新的条目' },
      k: { type: 'integer', description: '返回条数 1-50，默认 10' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_search')
      const query = String(args?.query ?? '').trim()
      if (!query) throw new Error('memory_search: query 必填（不能空查）')
      const levels = args?.levels ? String(args.levels).split(',').map((s) => s.trim()).filter((s) => LEVELS.includes(s)) : ['fact', 'lesson', 'topic', 'rules']
      const statuses = args?.status ? String(args.status).split(',').map((s) => s.trim()) : ['active']
      const k = Math.min(50, Math.max(1, Number(args?.k ?? 10)))
      const days = args?.days ? Number(args.days) : null
      const cutoff = days ? Date.now() - days * 86_400_000 : null
      const pFilter = args?.project ? String(args.project).trim() : null
      const seen = readSeen(ws, sid, dir)
      const rows = []
      for (const level of levels) {
        for (const r of store.list(level)) {
          if (!statuses.includes(r.status) && statuses[0] !== 'all') continue
          if (cutoff && (r.updated_at ?? 0) < cutoff) continue
          if (pFilter === L.global && !isGlobalScope(r.project)) continue
          if (pFilter && pFilter !== L.global && !projectCovers(r.project, pFilter) && !projectCovers(pFilter, r.project)) continue
          rows.push(r)
        }
      }
      const docs = rows.map(toDoc)
      const hits = search(query, docs, { topK: k })
      if (!hits.length) return { text: `未找到与「${query}」相关的记忆（已搜 ${rows.length} 条）。`, ok: true, count: 0 }
      markSearched(ws, sid, hits.map((h) => h.doc.id), dir)
      if (args?.project) setCurrentProject(ws, sid, String(args.project), dir)
      // 索书号：查到书的同时告诉你它在哪一排（图书馆看卡片的习惯）
      const callMap = new Map()
      try {
        const ids = hits.map((h) => h.doc.id)
        const ph = ids.map(() => '?').join(',')
        for (const m of store.db.prepare(`SELECT memory_id, call_no, chapter FROM papilio_volume_map WHERE memory_id IN (${ph})`).all(...ids)) {
          callMap.set(m.memory_id, m)
        }
      } catch { /* 没编目表也不影响检索 */ }
      const lines = [`找到 ${hits.length} 条（查询：${query}）：`]
      for (const h of hits) {
        const r = h.doc.row
        const seenMark = seen.has(r.id) ? '·已见' : '·新'
        const mp = callMap.get(r.id)
        lines.push(`[${mp?.call_no ? mp.call_no + ' ' : ''}${r.level}/${projectLabel(r.project)}] ${r.id}${seenMark} imp=${r.importance} conf=${r.confidence ?? '-'} 证据${r.evidence_count ?? 0} 分${h.score.toFixed(2)} 更${relativeTime(r.updated_at)}`)
        lines.push(`  ${String(r.content).replace(/\s+/g, ' ').slice(0, 100)}${r.content.length > 100 ? '…' : ''}`)
      }
      lines.push('')
      lines.push('需要原文用 memory_read(id)；需要查这条的主张状态用 memory_claim(memoryId=…)。')
      return { text: lines.join('\n'), ok: true, count: hits.length }
    },
  }))

  tools.push(defineTool({
    name: 'memory_read',
    description: '按 id 读取记忆全文（含关键词/重要性/状态/置信度/主张与证据/反馈记录）。',
    parameters: {
      id: { type: 'string', required: true, description: '记忆 id（可只给前 8 位）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_read')
      const r = store.getLoose(String(args?.id ?? ''))
      if (!r) throw new Error(`memory_read: 找不到记忆 id=${args?.id}`)
      markAccessed(ws, sid, [r.id], dir)
      const claims = store.claimsOf(r.id)
      const fb = store.feedbackOf(r.id)
      const evCount = claims.reduce((s, c) => s + store.evidenceOf(c.id).length, 0)
      // 书在哪一排：卷 / 章 / 索书号
      let shelf = null
      try {
        const mp = store.db.prepare('SELECT call_no, chapter, volume_id FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(r.id, r.level)
        if (mp) {
          const vol = store.db.prepare('SELECT slug, title, year FROM papilio_volume WHERE id = ?').get(mp.volume_id)
          shelf = { call: mp.call_no, chapter: mp.chapter, slug: vol?.slug ?? null, year: vol?.year ?? null, vtitle: vol?.title ?? null }
        }
      } catch { shelf = null }
      const lines = [
        `id: ${r.id}`,
        shelf?.call ? `书架: ${shelf.call} · ${shelf.year} · ${shelf.slug} / ${shelf.chapter}` : '',
        shelf?.vtitle ? `卷标题: 「${shelf.vtitle}」` : '',
        `level: ${r.level}  归属: ${projectLabel(r.project)}  状态: ${r.status}  importance: ${r.importance}`,
        `置信度: ${r.confidence ?? '-'}  证据: ${evCount} 条  命中: ${r.hit_count}`,
        `创建: ${new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ')}  更新: ${new Date(r.updated_at).toISOString().slice(0, 16).replace('T', ' ')}（${relativeTime(r.updated_at)}）`,
        `关键词: ${r.keywords.join(' / ') || '（无）'}`,
        r.subcategory ? `子类: ${r.subcategory}` : '',
        r.goal ? `目标句: ${r.goal}` : '',
        '',
        '── 内容 ──',
        r.content,
      ].filter(Boolean)
      if (claims.length) {
        lines.push('', '── 主张 ──')
        for (const c of claims) {
          const evs = store.evidenceOf(c.id)
          lines.push(`[${c.id.slice(0, 10)}] ${c.status} v${c.version} conf=${c.confidence}${c.reason ? ` 原因=${c.reason}` : ''}`)
          lines.push(`  ${c.text.slice(0, 200)}`)
          for (const e of evs.slice(0, 5)) {
            const obs = store.getObservation(e.evidence_ref)
            lines.push(`  · 证据[${e.relation}${e.independent ? '/独立' : ''}] ${e.evidence_ref.slice(0, 10)} ${obs ? obs.content.slice(0, 80) : ''}`)
          }
        }
      }
      if (fb.length) {
        lines.push('', '── 反馈 ──')
        for (const f of fb.slice(0, 5)) {
          lines.push(`· ${new Date(f.created_at).toISOString().slice(0, 16)} ${f.kind}${f.useful ? ' 有用' : ''}${f.incorrect ? ' 有误' : ''}${f.note ? ` 说明=${f.note}` : ''}`)
        }
      }
      return { text: lines.join('\n'), ok: true }
    },
  }))

  tools.push(defineTool({
    name: 'memory_find_similar',
    description: '按 id 找内容相似的条目（查重/找冲突/判断是否该合并）。',
    parameters: {
      id: { type: 'string', required: true, description: '基准记忆 id' },
      k: { type: 'integer', description: '返回条数，默认 5' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_find_similar')
      const target = store.getLoose(String(args?.id ?? ''))
      if (!target) throw new Error(`memory_find_similar: 找不到记忆 id=${args?.id}`)
      const docs = store.listAll().filter((r) => r.status === 'active').map(toDoc)
      const hits = findSimilar(target.id, docs, Math.min(20, Math.max(1, Number(args?.k ?? 5))))
      if (!hits.length) return { text: '没有相似条目。', ok: true }
      markSearched(ws, sid, hits.map((h) => h.doc.id), dir)
      const lines = [`相似于 [${target.level}] ${target.id.slice(0, 10)}：`]
      for (const h of hits) {
        lines.push(`- [${h.doc.level}/${projectLabel(h.doc.project)}] ${h.doc.id} 相似度 ${h.sim.toFixed(3)}`)
        lines.push(`  ${String(h.doc.content).replace(/\s+/g, ' ').slice(0, 100)}`)
      }
      return { text: lines.join('\n'), ok: true }
    },
  }))

  tools.push(defineTool({
    name: 'memory_project',
    description: '取某个项目的完整记忆全景（概述/结构/决策/原话/部署/进度 + 项目准则 + 主张）。project 必填。',
    parameters: {
      project: { type: 'string', required: true, description: '项目名（不传会报错，先想清楚项目名）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_project')
      const name = String(args?.project ?? '').trim()
      if (!name) throw new Error('memory_project: project 必填')
      const sec = buildProjectSection(store, name)
      if (!sec) return { text: L.projectEmpty(name), ok: true }
      markProjectQueried(ws, sid, [name], dir)
      setCurrentProject(ws, sid, name, dir)
      markAccessed(ws, sid, sec.ids, dir)
      return { text: sec.text, ok: true, count: sec.ids.length }
    },
  }))

  tools.push(defineTool({
    name: 'memory_home',
    description: '查看记忆库位置与统计（条数/认知层规模/最近整理）。',
    parameters: {},
    output: outSchema,
    async execute(_args, exec) {
      const ws = workspaceOf(exec)
      if (!ws) throw new Error('memory_home: 无法确定工作区')
      const store = getStore(ws, dir)
      const s = store.stats()
      const lines = [
        `记忆库：${store.path}`,
        `层级条数：soul ${s.soul} / user ${s.user} / rules ${s.rules} / project ${s.project} / fact ${s.fact} / lesson ${s.lesson} / topic ${s.topic}`,
        `认知层：observation ${s.observation} / claim ${s.claim} / feedback ${s.feedback}（schema v${s.schemaVersion}）`,
      ]
      const dreams = store.recentDreams(3)
      if (dreams.length) {
        lines.push('最近整理：')
        for (const d of dreams) lines.push(`- ${new Date(d.run_at).toISOString().slice(0, 16).replace('T', ' ')} ${d.summary ?? ''}`)
      }
      return { text: lines.join('\n'), ok: true, stats: s }
    },
  }))

  tools.push(defineTool({
    name: 'memory_dream',
    description: '整理本窗口记忆：给出待整理清单（本会话写过的/查阅过的条目）+ 整理指引，由你逐条去重合并、更新状态、补关键词。',
    parameters: {
      scope: { type: 'string', description: '整理范围：window(默认，本会话) / level(某个层级全部) / all', default: 'window' },
      level: { type: 'string', enum: LEVELS, description: 'scope=level 时的层级' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_dream')
      // 整理租约：开始写 dreaming（会话列表呼吸灯），结束写 last_dream_time（月牙）。
      // 失败也标记为「整理过」——模型确实看过清单并尝试整理；30 分钟租约到期也会自愈。
      try { store.markDreaming(sid) } catch { /* 图标降级不影响整理 */ }
      try {
      const seen = readSeen(ws, sid, dir)
      const scope = String(args?.scope ?? 'window')
      let rows = []
      if (scope === 'level' && LEVELS.includes(args?.level)) {
        rows = store.list(args.level, { status: 'active' })
      } else if (scope === 'all') {
        rows = store.listAll(LEVELS, { status: 'active' })
      } else {
        for (const id of seen) {
          const r = store.get(id)
          if (r && r.status === 'active') rows.push(r)
        }
      }
      const s = store.stats()
      const lines = [
        `【记忆整理】范围=${scope}  待查 ${rows.length} 条`,
        `库现状：soul ${s.soul} / user ${s.user} / rules ${s.rules} / project ${s.project} / fact ${s.fact} / lesson ${s.lesson} / topic ${s.topic}｜claim ${s.claim}｜observation ${s.observation}`,
        '',
        '整理指引：',
        '1) 同一主题多条 → 合并成一条（memory_remember 会自动合并高相似），旧的 status=archived；',
        '2) 已过时/被替代 → memory_update(status=archived) 或 memory_claim 迁移为 superseded；',
        '3) 关键词不准 → memory_update(keywords=[…])，想用户会怎么问；',
        '4) 项目状态变化 → 更新 project/todo 条目（完成的 todo 置 stale）；',
        '5) 常驻层纪律：user ≤30 条、全局 rules ≤16 条，超了就合并而不是新增。',
      ]
      if (rows.length) {
        lines.push('', '【待查条目】')
        for (const r of rows.slice(0, 60)) {
          lines.push(`- [${r.level}/${projectLabel(r.project)}] ${r.id} imp=${r.importance} 关键词=${(r.keywords || []).length} 更新=${relativeTime(r.updated_at)}`)
          lines.push(`  ${String(r.content).replace(/\s+/g, ' ').slice(0, 80)}`)
        }
        if (rows.length > 60) lines.push(`…（还有 ${rows.length - 60} 条，用 memory_search 分批看）`)
      }
      return { text: lines.join('\n'), ok: true, count: rows.length }
      } finally {
        try { store.markDreamed(sid) } catch { /* ignore */ }
      }
    },
  }))

  // ── 认知层（新增）──────────────────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_observe',
    description:
      '记录一条观察（证据源）：用户原话、工具输出结论、文档要点。后续 memory_claim 可引用它当证据。' +
      '需要留痕的才记，普通对话不必每条都记。',
    parameters: {
      content: { type: 'string', required: true, description: '观察内容（尽量保留原话/原始结论）' },
      kind: { type: 'string', description: '类型：dialog(对话)/user_statement(用户陈述)/tool_result(工具结果)/doc(文档)/correction(纠正)', default: 'dialog' },
      memoryId: { type: 'string', description: '关联的记忆 id（可选，之后可当该条的证据）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_observe')
      const content = String(args?.content ?? '').trim()
      if (!content) throw new Error('memory_observe: content 必填')
      const id = recordObservation(store, {
        kind: String(args?.kind ?? 'dialog'), content,
        sessionId: sid, memoryId: args?.memoryId ? (store.getLoose(String(args.memoryId))?.id ?? null) : null,
        producer: 'dsh',
      })
      if (!id) return { text: '（重复观察，已跳过）', ok: true, skipped: true }
      return { text: `✅ 观察已记录 id=${id.slice(0, 10)}。用 memory_claim(claimId=…, evidenceRefs=[…]) 可挂到主张上。`, ok: true, id }
    },
  }))

  tools.push(defineTool({
    name: 'memory_claim',
    description:
      '认知层主张操作。action=list(默认，查某条记忆的主张) / create(为记忆建主张) / transition(状态迁移：active/contested/superseded/retracted) / evidence(追加证据)。' +
      '状态迁移必须带 reason 或 evidenceRefs（可审计）。',
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'transition', 'evidence'], default: 'list', description: '操作类型' },
      memoryId: { type: 'string', description: '记忆 id（list/create 用）' },
      claimId: { type: 'string', description: '主张 id（transition/evidence 用）' },
      target: { type: 'string', enum: ['active', 'contested', 'superseded', 'retracted', 'expired'], description: '迁移目标状态' },
      reason: { type: 'string', description: '变更原因（必填于 transition）' },
      evidenceRefs: { type: 'array', items: { type: 'string' }, description: '证据引用（observation id 或外部引用）' },
      text: { type: 'string', description: 'create 时的主张文本（缺省取记忆内容）' },
      confidence: { type: 'number', description: '置信度 0-1' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_claim')
      const action = String(args?.action ?? 'list')
      if (action === 'list') {
        const mem = args?.memoryId ? store.getLoose(String(args.memoryId)) : null
        if (!mem) throw new Error('memory_claim: action=list 需要 memoryId')
        const claims = store.claimsOf(mem.id)
        if (!claims.length) return { text: `该记忆暂无主张（可用 action=create 建立）。`, ok: true }
        const lines = [`[${mem.level}] ${mem.id} 的主张：`]
        for (const c of claims) {
          const evs = store.evidenceOf(c.id)
          lines.push(`- ${c.id} ${c.status} v${c.version} conf=${c.confidence} 证据×${evs.length}${c.reason ? ` 原因=${c.reason}` : ''}`)
          lines.push(`  ${c.text.slice(0, 180)}`)
        }
        return { text: lines.join('\n'), ok: true }
      }
      if (action === 'create') {
        const mem = store.getLoose(String(args?.memoryId ?? ''))
        if (!mem) throw new Error('memory_claim: action=create 需要有效 memoryId')
        const id = store.addClaim({
          text: String(args?.text ?? '').trim() || (mem.title ? `${mem.title}：${mem.content}` : mem.content),
          memoryId: mem.id, level: mem.level, status: 'active',
          confidence: Number(args?.confidence ?? (mem.confidence ?? 0.7)),
          validFrom: Date.now(), reason: String(args?.reason ?? 'manual_create'),
        })
        return { text: `✅ 主张已建立 ${id}`, ok: true, id }
      }
      if (action === 'transition') {
        const claimId = String(args?.claimId ?? '').trim()
        const target = String(args?.target ?? '').trim()
        if (!claimId || !target) throw new Error('memory_claim: transition 需要 claimId 与 target')
        if (!args?.reason && !(Array.isArray(args?.evidenceRefs) && args.evidenceRefs.length)) {
          throw new Error('memory_claim: transition 必须带 reason 或 evidenceRefs')
        }
        const next = store.transitionClaim(claimId, target, {
          reason: String(args?.reason ?? ''),
          evidenceRefs: Array.isArray(args?.evidenceRefs) ? args.evidenceRefs.map(String) : [],
          confidence: args?.confidence === undefined ? null : Number(args.confidence),
        })
        if (!next) throw new Error('memory_claim: 找不到该主张')
        return { text: `✅ 主张已迁移 → ${target}（v${next.version}）`, ok: true, claim: next }
      }
      if (action === 'evidence') {
        const claimId = String(args?.claimId ?? '').trim()
        if (!claimId) throw new Error('memory_claim: evidence 需要 claimId')
        const refs = Array.isArray(args?.evidenceRefs) ? args.evidenceRefs.map(String) : []
        if (!refs.length) throw new Error('memory_claim: evidence 需要 evidenceRefs')
        for (const ref of refs) store.addEvidence({ claimId, evidenceRef: ref, relation: 'supports' })
        return { text: `✅ 已追加 ${refs.length} 条证据`, ok: true }
      }
      throw new Error(`memory_claim: 未知 action=${action}`)
    },
  }))

  tools.push(defineTool({
    name: 'memory_feedback',
    description: '给记忆打反馈：用户说"记错了/不是这样"→ incorrect=true（置信度下调）；"这条有用"→ useful=true（置信度上调）。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '记忆 id' },
      incorrect: { type: 'boolean', description: '这条内容是错的/已过时' },
      useful: { type: 'boolean', description: '这条内容有用' },
      kind: { type: 'string', description: '反馈类型：fact_correction/expression_preference/task_outcome/constraint_violation/unclassified', default: 'unclassified' },
      note: { type: 'string', description: '说明（用户原话优先）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_feedback')
      const mem = store.getLoose(String(args?.memoryId ?? ''))
      if (!mem) throw new Error('memory_feedback: 找不到记忆')
      store.addFeedback({
        memoryId: mem.id,
        useful: args?.useful === undefined ? null : Boolean(args.useful),
        incorrect: args?.incorrect === undefined ? null : Boolean(args.incorrect),
        kind: String(args?.kind ?? 'unclassified'),
        note: args?.note ? String(args.note) : null,
        producer: 'dsh',
      })
      const next = store.get(mem.id)
      return { text: `✅ 反馈已记录（${next.content.slice(0, 40)}…）置信度 → ${next.confidence}`, ok: true, confidence: next.confidence }
    },
  }))

  tools.push(defineTool({
    name: 'memory_context',
    description: '按 token 预算拼接「相关记忆 + 主张状态 + 证据摘要」，适合开工前一次性回忆某个主题。',
    parameters: {
      query: { type: 'string', required: true, description: '问题/主题' },
      limit: { type: 'integer', description: '最多条目数，默认 12' },
      maxChars: { type: 'integer', description: '字符预算上限，默认 6000' },
      mode: { type: 'string', description: 'current(默认，只看 active)/history(含归档与历史版本)', default: 'current' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_context')
      const query = String(args?.query ?? '').trim()
      if (!query) throw new Error('memory_context: query 必填')
      const built = buildContextWith(store, query, {
        searchFn: search,
        limit: Math.min(30, Math.max(1, Number(args?.limit ?? 12))),
        maxChars: Math.min(20000, Math.max(500, Number(args?.maxChars ?? 6000))),
        mode: String(args?.mode ?? 'current'),
      })
      return { text: built.text + (built.trimmed ? '\n\n（已按预算截断）' : ''), ok: true, chars: built.chars, count: built.fragments.length }
    },
  }))

  tools.push(defineTool({
    name: 'memory_timeline',
    description: '看记忆/项目的主张变化时间线：何时建立了什么主张、何时被谁改成了什么、用户纠错过什么。',
    parameters: {
      memoryId: { type: 'string', description: '记忆 id（可选）' },
      project: { type: 'string', description: '项目名（可选，看整个项目的演进）' },
      limit: { type: 'integer', description: '最多事件数，默认 50' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_timeline')
      const events = buildTimeline(store, {
        memoryId: args?.memoryId ? (store.getLoose(String(args.memoryId))?.id ?? null) : null,
        project: args?.project ? String(args.project) : null,
        limit: Math.min(200, Math.max(1, Number(args?.limit ?? 50))),
      })
      if (!events.length) return { text: '没有主张/反馈事件。', ok: true }
      const lines = ['【时间线】']
      for (const e of events) {
        const ts = new Date(e.at).toISOString().slice(0, 16).replace('T', ' ')
        if (e.kind === 'feedback') {
          lines.push(`${ts} 反馈 ${e.memoryId?.slice(0, 10)}${e.incorrect ? ' 有误' : ''}${e.useful ? ' 有用' : ''}${e.note ? `：${e.note}` : ''}`)
        } else {
          lines.push(`${ts} ${e.kind} ${String(e.claimId ?? '').slice(0, 10)} [${e.status}]${e.reason ? ` 原因=${e.reason}` : ''}`)
          lines.push(`  ${String(e.text ?? '').slice(0, 120)}`)
        }
      }
      return { text: lines.join('\n'), ok: true, count: events.length }
    },
  }))


  // ── Papilio 新增：体检（H2）──────────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_doctor',
    description: '体检记忆库：容量纪律（常驻层上限）、重复（确定/疑似/同主题三档）、孤儿引用、有效期过期、关键词缺失、长期未被想起。只读，不改任何记忆。',
    parameters: {},
    output: outSchema,
    async execute(_args, exec) {
      const { store } = requireStore(exec, dir, 'memory_doctor')
      const report = runDoctor(store)
      return { text: formatDoctor(report), ok: true, score: report.score }
    },
  }))

  // ── Papilio 新增：解释器（F1/F3）────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_why',
    description:
      '解释一条记忆为什么被想起 / 为什么没被想起。给 query + id 时按 Papilio 公式重算并拆解五项因子；只给 recent 时看最近几次实际选择。',
    parameters: {
      query: { type: 'string', description: '当时那句话' },
      id: { type: 'string', description: '目标记忆 id 前缀（可选）' },
      recent: { type: 'integer', description: '看最近几次选择（默认 0=不看）' },
      topk: { type: 'integer', description: '本轮注入条数上限（默认 3）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws } = requireStore(exec, dir, 'memory_why')
      const recent = Math.max(0, Math.min(20, Number(args?.recent ?? 0)))
      if (recent > 0) {
        const lines = [`最近 ${recent} 次选择：`]
        try {
          const dbPath = join(ws, dir, 'papilio.db')
          const db = new DatabaseSync(dbPath, { readOnly: true })
          const rows = db.prepare('SELECT ts, query, picked, used_chars, mode FROM selection_log ORDER BY id DESC LIMIT ?').all(recent)
          for (const r of rows) {
            const picked = JSON.parse(r.picked ?? '[]')
            lines.push(`${new Date(r.ts).toISOString().slice(5, 16).replace('T', ' ')} [${r.mode}] ${String(r.query).slice(0, 46)}`)
            lines.push(`  → ${picked.map((p) => `${p.id.slice(0, 8)}[${p.level}/${p.lane}]`).join(' ') || '(无)'}  ${r.used_chars}字`)
          }
          db.close()
        } catch (e) {
          lines.push(`（读 selection_log 失败：${e?.message ?? e}）`)
        }
        return { text: lines.join('\n'), ok: true }
      }

      const query = String(args?.query ?? '').trim()
      if (!query) throw new Error('memory_why: 需要 query（或 recent）')
      const rows = []
      for (const level of ['fact', 'lesson', 'rules', 'topic']) rows.push(...store.list(level, { status: 'active' }))
      const signals = loadSignals(store)
      const docs = rows.map((r) => papilioToDoc(r, signals))
      const index = buildIndex(docs)
      const topk = Number.isFinite(args?.topk) ? args.topk : 3
      const ranked = rank(query, index, { signals }, { ...DEFAULT_PARAMS, hitTopK: topk })
      const { picked } = selectLanes(ranked, { ...DEFAULT_PARAMS, hitTopK: topk })
      const { kept, used } = applyBudget(picked, DEFAULT_PARAMS.budgetChars)
      const out = [`查询：${query}`, `候选 ${ranked.length} 条，将注入 ${kept.length} 条 / ${used} 字`]
      for (const r of kept) {
        const d = r.doc
        out.push(`  ✓ ${d.id.slice(0, 8)} [${d.level}] lane=${r.lane} score=${round(r.score, 2)}（bm25 ${r.detail.bm25} × fresh ${r.detail.fresh} × rel ${r.detail.rel} × corr ${r.detail.corr} × voice ${r.detail.voice} × impMul ${r.detail.impMul} × evid ${r.detail.evid}）kw=${r.coverageInfo.kwHits}`)
      }
      const idPrefix = String(args?.id ?? '').trim()
      if (idPrefix) {
        const hit = docs.find((d) => d.id.startsWith(idPrefix))
        if (!hit) out.push(`\n找不到 id 前缀 ${idPrefix}`)
        else {
          const idx = ranked.findIndex((r) => r.doc.id === hit.id)
          out.push(`\n目标 ${hit.id.slice(0, 8)} [${hit.level}] imp=${hit.row.importance} evidence=${hit.evidence ?? 0} corrected=${hit.row.corrected ?? 0} voice=${hit.voice}`)
          if (idx < 0) out.push('  ✗ 落选：BM25=0 或与 query 无任何 token 交集')
          else {
            const r = ranked[idx]
            out.push(`  排名第 ${idx + 1} · score=${round(r.score, 2)}（bm25 ${r.detail.bm25} × fresh ${r.detail.fresh} × rel ${r.detail.rel} × corr ${r.detail.corr} × voice ${r.detail.voice} × impMul ${r.detail.impMul} × evid ${r.detail.evid}）kw=${r.coverageInfo.kwHits}`)
            if (kept.some((k) => k.doc.id === hit.id)) out.push('  ✓ 入选')
            else {
              let reason = `超出 hitTopK=${topk} 名额`
              if ((r.detail.corr ?? 1) < 1) reason += `；被纠正惩罚 ×${r.detail.corr}`
              if ((r.detail.evid ?? 1) < 1) reason += `；无证据降权 ×${r.detail.evid}（证据 ${hit.evidence ?? 0} 条）`
              if (hit.voice === 'machine') reason += '；被判为机器流水 ×0.7'
              out.push(`  ✗ 落选：${reason}`)
            }
          }
        }
      }
      return { text: out.join('\n'), ok: true }
    },
  }))


  // ── Papilio 新增：确定性整理（E1）+ 遗忘台账（A3）──────────────────────
  tools.push(defineTool({
    name: 'memory_tidy',
    description:
      '确定性整理（不调模型，免费）：归档过期条目、合并几乎确定重复的（≥0.86）、把已完成的 todo 标 stale。' +
      '默认只出计划（dry-run 不改库）；apply=true 才真改，每步写 forget_log（含改前快照）可回放。',
    parameters: {
      apply: { type: 'boolean', description: 'true = 真正执行（默认 false 只出计划）' },
      staleAfterDays: { type: 'integer', description: '低重要度记忆多少天未被想起就算静默候选（默认 400）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws } = requireStore(exec, dir, 'memory_tidy')
      const plan = planTidy(store, { staleAfterDays: Number(args?.staleAfterDays ?? 400) })
      const lines = ['🧹 memory_tidy 整理计划（确定性，不调模型）', '']
      lines.push(`过期未归档：${plan.summary.expired}`)
      for (const x of plan.expired.slice(0, 5)) lines.push(`  [${x.level}] ${x.id.slice(0, 8)} ${x.reason} · ${x.preview}`)
      lines.push(`确定重复可合并：${plan.summary.duplicates}`)
      for (const x of plan.duplicates.slice(0, 5)) lines.push(`  ${x.sim} [${x.level}] 保留 ${x.keep.slice(0, 8)} ← 归档 ${x.drop.slice(0, 8)}`)
      lines.push(`疑似重复（只报告）：${plan.summary.reportOnly}`)
      for (const x of plan.reportOnly.slice(0, 5)) lines.push(`  ${x.sim} [${x.level}] ${x.keep.slice(0, 8)} ↔ ${x.drop.slice(0, 8)}`)
      lines.push(`todo 可标完结：${plan.summary.staleTodos}`)
      for (const x of plan.staleTodos.slice(0, 5)) lines.push(`  ${x.id.slice(0, 8)} ${x.preview}`)
      lines.push(`低重要度长期未想起（只报告）：${plan.summary.silent}`)

      if (!args?.apply) {
        lines.push('', '（dry-run：没有改动任何记忆。确认要执行就再调一次 memory_tidy(apply=true)）')
        return { text: lines.join('\n'), ok: true, applied: false, summary: plan.summary }
      }
      if (!plan.summary.expired && !plan.summary.duplicates && !plan.summary.staleTodos) {
        lines.push('', '没有需要执行的确定性动作。')
        return { text: lines.join('\n'), ok: true, applied: false, summary: plan.summary }
      }
      const audit = (() => { try { return openAudit(ws, dir, 'papilio.db') } catch { return null } })()
      const done = applyTidy(store, plan, { audit })
      lines.push('', '已执行：')
      for (const d of done) lines.push(`  ${d.action} [${d.level ?? '-'}] ${String(d.id).slice(0, 8)}${d.into ? ' → ' + String(d.into).slice(0, 8) : ''}${d.why ? ' · ' + d.why : ''}`)
      // 归档/合并改了状态，书架统计要跟着重算（否则卷的 active 数会一直飘）
      try {
        const touched = new Set()
        for (const d of done) {
          for (const mid of [d.id, d.into].filter(Boolean)) {
            const mp = store.db.prepare('SELECT volume_id FROM papilio_volume_map WHERE memory_id = ?').get(mid)
            if (mp?.volume_id) touched.add(mp.volume_id)
          }
        }
        for (const vid of touched) recomputeVolumeStat(store, vid)
        if (touched.size) lines.push(`（已重算 ${touched.size} 卷的书架统计）`)
      } catch { /* 统计失败不影响整理结果 */ }
      lines.push('', `全部动作已写入 forget_log（${audit?.path ?? 'audit 不可用'}），可回放。`)
      return { text: lines.join('\n'), ok: true, applied: true, done, summary: plan.summary }
    },
  }))


  // ── Papilio 新增：记忆图关系（B1）────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_rel',
    description:
      '记忆之间的图关系。link=把两条记忆连起来（supersedes 取代 / contradicts 矛盾 / related 相关）；list=看某条的关系与取代链；unlink=断开。',
    parameters: {
      action: { type: 'string', required: true, description: 'link | list | unlink' },
      fromId: { type: 'string', description: '起点记忆 id（link 必填）' },
      toId: { type: 'string', description: '终点记忆 id（link 必填）' },
      kind: { type: 'string', description: 'supersedes | contradicts | related（默认 related）' },
      note: { type: 'string', description: '备注' },
      id: { type: 'string', description: 'list 用：看哪条记忆的关系' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_rel')
      const action = String(args?.action ?? '').toLowerCase()
      if (action === 'link') {
        const from = store.getLoose?.(String(args?.fromId ?? '')) ?? store.get(String(args?.fromId ?? ''))
        const to = store.getLoose?.(String(args?.toId ?? '')) ?? store.get(String(args?.toId ?? ''))
        if (!from || !to) throw new Error('memory_rel: fromId / toId 必须都能找到（可只给前 8 位）')
        const kind = ['supersedes', 'contradicts', 'related'].includes(String(args?.kind)) ? String(args.kind) : 'related'
        store.addRelation({ fromId: from.id, toId: to.id, kind, note: args?.note ?? null, confidence: 1 })
        return { text: `🔗 已建立关系：${from.id.slice(0, 8)} --${kind}--> ${to.id.slice(0, 8)}`, ok: true }
      }
      if (action === 'unlink') {
        const r = store.db.prepare('DELETE FROM rel WHERE from_id = ? AND to_id = ?').run(String(args?.fromId ?? ''), String(args?.toId ?? ''))
        return { text: `已断开 ${r.changes ?? 0} 条关系`, ok: true }
      }
      const id = String(args?.id ?? args?.fromId ?? '')
      const row = store.getLoose?.(id) ?? store.get(id)
      if (!row) throw new Error('memory_rel: 需要 id')
      const rels = store.relationsOf(row.id)
      if (!rels.length) return { text: `[${row.id.slice(0, 8)}] 没有任何图关系`, ok: true }
      const lines = [`[${row.id.slice(0, 8)}] 的关系（${rels.length} 条）：`]
      for (const r of rels) {
        const other = r.from_id === row.id ? r.to_id : r.from_id
        const dir = r.from_id === row.id ? '→' : '←'
        lines.push(`  ${row.id.slice(0, 8)} ${dir} ${String(other).slice(0, 8)}  ${r.kind}${r.note ? ' · ' + r.note : ''}`)
      }
      return { text: lines.join('\n'), ok: true, count: rels.length }
    },
  }))

  // ── Papilio 新增：旧档案导入（H1）──────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_import',
    description:
      '导入旧档案（纯文本/markdown）：按空行分段成候选，默认只出候选清单（dry-run）；confirm=true 才逐条写入（走查重合并）。',
    parameters: {
      text: { type: 'string', required: true, description: '要导入的原文' },
      project: { type: 'string', description: '归属项目（默认全局）' },
      level: { type: 'string', description: '写入层（默认 lesson）' },
      confirm: { type: 'boolean', description: 'true = 真正写入（默认 false 只出候选）' },
      max: { type: 'integer', description: '最多导入几条（默认 20）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws, sid } = requireStore(exec, dir, 'memory_import')
      const raw = String(args?.text ?? '')
      if (!raw.trim()) throw new Error('memory_import: text 不能为空')
      const level = LEVELS.includes(String(args?.level)) ? String(args.level) : 'lesson'
      const project = String(args?.project ?? L.global)
      const max = Math.min(50, Math.max(1, Number(args?.max ?? 20)))
      const chunks = raw.split(/\n\s*\n/).map((x) => x.replace(/\s+$/g, '').trim()).filter((x) => x.length >= 12).slice(0, max)
      if (!chunks.length) return { text: '没有可导入的段落（按空行分段，每段至少 12 字）', ok: true, count: 0 }
      const candidates = chunks.map((c) => {
        const dup = store.findDuplicate(level, c, project, 0.86)
        return { content: c, dup: dup ? dup.row.id.slice(0, 8) : null, sim: dup ? Math.round(dup.sim * 100) / 100 : null }
      })
      const lines = [`📥 导入候选 ${candidates.length} 条（层=${level}，项目=${projectLabel(project)}）：`]
      for (const c of candidates) {
        lines.push(`  ${c.dup ? `[将合并 ${c.dup} sim=${c.sim}]` : '[新]'} ${c.content.replace(/\s+/g, ' ').slice(0, 70)}`)
      }
      if (!args?.confirm) {
        lines.push('', '（dry-run：没有写入。确认要导入就再调一次 memory_import(confirm=true, text=同一段原文)）')
        return { text: lines.join('\n'), ok: true, imported: 0, candidates: candidates.length }
      }
      let imported = 0, merged = 0
      for (const c of candidates) {
        try {
          if (c.dup) { merged++; continue }
          const kws = extractKeywords(c.content, 10)
          const id = store.insert(level, {
            content: c.content, title: null, importance: 2, keywords: kws,
            project, source_session: sid, confidence: 0.6,
          })
          // 导入也走编目：不然一批搬进来要等下次对账才上架
          try { ensureCatalog(store, store.get(id)) } catch { /* 编目失败不影响导入 */ }
          markWritten(ws, sid, [id], dir)
          imported++
        } catch { /* 单条失败不影响整体 */ }
      }
      lines.push('', `已写入 ${imported} 条，跳过重复 ${merged} 条。`)
      return { text: lines.join('\n'), ok: true, imported, merged }
    },
  }))

  // ── premium：B3 自我认知层 ─────────────────────────────────────────────
  tools.push(defineTool({
    name: 'memory_self',
    description:
      '自我认知层（premium B3）：记录/查看「我变成了什么样」——行为模式的真实变化，不是人设（人设在 soul）。' +
      `同一 trait 再写一次会自动取代旧记录（旧的留历史不删）。trait 建议用：${SELF_TRAITS.join(' / ')}。`,
    parameters: {
      action: { type: 'string', required: true, description: 'list | record | fix | retire' },
      trait: { type: 'string', description: '行为倾向标签（record 必填）' },
      content: { type: 'string', description: 'record/fix：一句话说清变成什么样了' },
      confidence: { type: 'number', description: '置信度 0-1，默认 0.6' },
      evidence: { type: 'string', description: '证据 id（逗号分隔的 observation/记忆 id，可选）' },
      id: { type: 'string', description: 'fix / retire 的目标 id（可只给前 8 位）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_self')
      const action = String(args?.action ?? 'list').toLowerCase()
      const ev = String(args?.evidence ?? '').split(/[,，\s]+/).filter(Boolean)
      if (action === 'record') {
        if (!args?.content) throw new Error('memory_self record: 需要 content')
        const r = recordSelf(store, {
          trait: String(args?.trait ?? '其他'),
          content: String(args.content),
          confidence: Number(args?.confidence ?? 0.6),
          evidenceRefs: ev,
        })
        return {
          text: `🌱 已记下自我认知 [${r.trait}]（${r.id.slice(0, 8)}）${r.superseded ? `，取代了 ${r.superseded} 条旧记录` : ''}\n  ${args.content}`,
          ok: true, id: r.id,
        }
      }
      if (action === 'fix' || action === 'retire') {
        const cur = store.db.prepare('SELECT * FROM self_model WHERE id = ? OR id LIKE ?').get(String(args?.id ?? ''), String(args?.id ?? '') + '%')
        if (!cur) throw new Error(`memory_self ${action}: 找不到 ${args?.id}`)
        const patch = action === 'retire' ? { status: 'retracted' } : {
          ...(args?.content ? { content: String(args.content) } : {}),
          ...(args?.trait ? { trait: String(args.trait) } : {}),
          ...(args?.confidence !== undefined ? { confidence: Number(args.confidence) } : {}),
        }
        const r = updateSelf(store, cur.id, patch)
        return { text: `已${action === 'retire' ? '退役' : '修正'}自我认知（${cur.id.slice(0, 8)}）：${r?.content ?? ''}`, ok: true, id: cur.id }
      }
      const rows = listSelf(store, { status: null, limit: 50 })
      const st = selfStats(store)
      if (!rows.length) return { text: '自我认知层还是空的（用 memory_self(action=record, trait=..., content=...) 记第一条）', ok: true, count: 0 }
      const lines = [`🧠 自我认知（共 ${st.total} 条，active ${st.active}）：`]
      for (const r of rows) {
        const flag = r.status === 'active' ? '●' : r.status === 'superseded' ? '○' : '×'
        lines.push(`${flag} [${r.trait}] ${r.content}  (${r.id.slice(0, 8)}, conf=${r.confidence})`)
      }
      return { text: lines.join('\n'), ok: true, count: rows.length }
    },
  }))

  // ── premium：B1 图关系 / F2 星图数据面 ─────────────────────────────────
  tools.push(defineTool({
    name: 'memory_star',
    description:
      '记忆图（premium B1/F2）：stats 看图规模与度分布；node 看某条的记忆邻居与连通分量；export 导出星图数据（节点/边）。',
    parameters: {
      action: { type: 'string', required: true, description: 'stats | node | export' },
      id: { type: 'string', description: 'node 用：记忆 id（可前 8 位）' },
      depth: { type: 'integer', description: 'node 的跳数 1-3，默认 1' },
      limit: { type: 'integer', description: 'export 最多节点，默认 300' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_star')
      const action = String(args?.action ?? 'stats').toLowerCase()
      if (action === 'node') {
        const row = store.getLoose?.(String(args?.id ?? '')) ?? store.get(String(args?.id ?? ''))
        if (!row) throw new Error('memory_star node: 需要 id')
        const depth = Math.min(3, Math.max(1, Number(args?.depth ?? 1)))
        const nbrs = neighbors(store, row.id, { depth })
        const { adj } = loadEdges(store)
        const comp = components(adj, [row.id])?.get(row.id) ?? [row.id]
        const lines = [`⭐ [${row.level}] ${(row.title || String(row.content ?? '')).slice(0, 60)}`]
        if (!nbrs.length) lines.push('  没有任何图关系（孤立节点）')
        for (const n of nbrs.slice(0, 30)) {
          lines.push(`  ${'→'.repeat(n.depth)} ${String(n.id).slice(0, 8)}  ${n.kind}${n.note ? ' · ' + n.note : ''}`)
        }
        lines.push(`  连通分量 ${comp.length} 个节点`)
        return { text: lines.join('\n'), ok: true, neighbors: nbrs.length, component: comp.length }
      }
      const { adj, edges } = loadEdges(store)
      const deg = degreeStats(adj)
      if (action === 'export') {
        const rows = store.listAll(LEVELS, { status: 'active' })
        const g = exportGraph(rows, edges, { maxNodes: Math.min(3000, Math.max(50, Number(args?.limit ?? 300))) })
        return { text: JSON.stringify(g), ok: true, ...g, note: 'JSON 数据面（client 星图用）' }
      }
      const totalEdges = edges.length
      const realEdges = edges.filter((e) => e.kind !== 'supersedes').length
      return {
        text: [
          `🕸️ 记忆图：${deg.nodes} 个有边的节点 / ${totalEdges} 条边（其中互相关/矛盾 ${realEdges} 条）`,
          `   最大度 ${deg.maxDegree}，度分布：0=${deg.hist[0]} 1=${deg.hist[1]} 2=${deg.hist[2]} 3-5=${deg.hist['3-5']} 6+=${deg.hist['6+']}`,
          '   （边太少的图对动力学帮助有限，先用 memory_rel 连起来）',
        ].join('\n'),
        ok: true, nodes: deg.nodes, edges: totalEdges, maxDegree: deg.maxDegree,
      }
    },
  }))


  // ── premium：自动织图（B1 增量：从数据里长出图）──────────────────────────
  tools.push(defineTool({
    name: 'memory_weave',
    description:
      '自动织图（premium B1）：按「同项目 + 正文相似度」给记忆连边（related / supersedes），' +
      '不删不改内容。默认 dry-run 只出计划；confirm=true 才写库。' +
      '图太稀（memory_star stats 显示边少）时跑一次，之后动力学才能用上"图上下文"。',
    parameters: {
      confirm: { type: 'boolean', description: 'true = 真正写入（默认 false 只出计划）' },
      relatedMin: { type: 'number', description: `related 相似度门槛，默认 ${WEAVE_DEFAULTS.relatedMin}` },
      supersedeMin: { type: 'number', description: `supersedes 相似度门槛，默认 ${WEAVE_DEFAULTS.supersedeMin}` },
      limit: { type: 'integer', description: '最多写入几条（默认全部）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store } = requireStore(exec, dir, 'memory_weave')
      const params = {
        ...WEAVE_DEFAULTS,
        ...(Number.isFinite(args?.relatedMin) ? { relatedMin: Number(args.relatedMin) } : {}),
        ...(Number.isFinite(args?.supersedeMin) ? { supersedeMin: Number(args.supersedeMin) } : {}),
      }
      const t0 = Date.now()
      const plan = planWeave(store, { params })
      const took = Date.now() - t0
      const sm = plan.summary
      const lines = [
        `🕸️ 织图计划（${took}ms）：${sm.memories} 条记忆 / ${sm.groups} 个项目组 / 比较 ${sm.compared} 对`,
        `   拟新增 ${sm.planned} 条边：related ${sm.related} / supersedes ${sm.supersedes}`,
      ]
      for (const e of plan.edges.slice(0, 10)) lines.push(`   · ${e.preview}  ${e.kind}  sim=${e.sim}`)
      if (plan.edges.length > 10) lines.push(`   …还有 ${plan.edges.length - 10} 条`)
      if (!args?.confirm) {
        lines.push('', '（dry-run：没有写库。确认要织就再调一次 memory_weave(confirm=true)）')
        return { text: lines.join('\n'), ok: true, planned: sm }
      }
      const cap = Number.isFinite(args?.limit) ? Math.max(1, Number(args.limit)) : plan.edges.length
      const res = applyWeave(store, { edges: plan.edges.slice(0, cap) })
      lines.push('', `✅ 已写入 ${res.written} 条边（跳过 ${res.skipped}）`)
      return { text: lines.join('\n'), ok: true, written: res.written, skipped: res.skipped }
    },
  }))

  // ── 图书馆分卷（按卷分、一卷一年份一句标题）──────────
  tools.push(defineTool({
    name: 'memory_volume',
    description:
      '图书馆分卷：把记忆按「卷」排架，每卷一个年份 + 一句话标题，翻开先看见那句。' +
      'list=目录 / open=翻开一卷（标题句→章→条目，带索书号）/ find=多字段检索（卷/章/层/状态/时间/关键词）/ ' +
      'card=按索书号或 id 取一条完整书目卡 / related=参见卡（相关卷+同期卷）/ pending=待编目 / ' +
      'scan=全库扫描（默认 dry-run）/ stat=覆盖体检 / backfill=补索书号 / assign/retitle/new=手工维护。',
    parameters: {
      action: { type: 'string', required: true, description: 'list | open | scan | stat | find | card | related | pending | sync | backfill | assign | retitle | new' },
      kw: { type: 'string', description: 'find 时按关键词（空格分隔=都要命中）' },
      since: { type: 'string', description: 'find 时按时间（3=近3天 / 11-20=今年11月20日起 / 2026-11-01）' },
      status: { type: 'string', description: 'find/open 时按状态（active/stale/archived）' },
      ref: { type: 'string', description: 'card 时的索书号（DSH-0007）或记忆 id / id 前缀' },
      slug: { type: 'string', description: '卷名（open/assign/retitle/new 用）' },
      memoryId: { type: 'string', description: 'assign 时要归卷的记忆 id（支持短 id）' },
      title: { type: 'string', description: 'retitle/new 时的一句话标题' },
      note: { type: 'string', description: '可选说明（这卷干什么的）' },
      chapter: { type: 'string', description: 'open 时只看某一章（如 2026-Q3）' },
      limit: { type: 'integer', description: 'open 列多少条（默认 8）' },
      full: { type: 'boolean', description: 'list 时列全部卷（默认折叠）' },
      apply: { type: 'boolean', description: 'scan 时 true = 真写库（默认只出计划）' },
    },
    output: outSchema,
    async execute(args, exec) {
      const { store, ws } = requireStore(exec, dir, 'memory_volume')
      const act = String(args?.action ?? 'list').toLowerCase()
      ensureVolumeSchema(store)

      if (act === 'list') {
        const rows = listVolumeRows(store)
        if (!rows.length) return { text: '书架上还没有卷。先 memory_volume(scan) 建卷，或 scan apply=true 落库。', ok: true }
        const st = statVolumes(store, { workspace: ws, dir })
        const lines = [`📚 书架 ${st.volumes} 卷 · ${st.memories} 条记忆 · 已挂卷 ${st.mapped}${st.unmapped ? ` · 待挂 ${st.unmapped}` : ''}`, '']
        const show = args?.full ? rows : rows.slice(0, 40)
        for (const r of show) {
          let s2 = {}
          try { s2 = JSON.parse(r.stat_json || '{}') } catch { s2 = {} }
          const lock = r.title_locked ? '✍️' : '·'
          lines.push(`${lock} ${r.year} · ${r.slug}｜${r.title}`)
          lines.push(`     ${s2.active ?? 0}/${s2.total ?? 0} 条 · 最近 ${mdOf(s2.lastTs)} · 会话 ${s2.sessions ?? 0}`)
        }
        if (!args?.full && rows.length > show.length) lines.push(`…还有 ${rows.length - show.length} 卷（full=true 看全部）`)
        lines.push('', '✍️ = 人写的标题；· = 自动兜底（可用 retitle 改）')
        return { text: lines.join('\n'), ok: true, volumes: rows.length }
      }

      if (act === 'open') {
        const slug = String(args?.slug ?? '').trim()
        if (!slug) return { text: '要给卷名：memory_volume(action="open", slug="dsh")', ok: false }
        const got = openVolume(store, slug, { limit: Number(args?.limit ?? 8), chapter: args?.chapter ?? null })
        if (!got) return { text: `没有这个卷：${slug}。先 list 看卷名。`, ok: false }
        const v = got.volume
        const lines = [`📖 ${v.year} · ${v.slug}${v.title_locked ? ' ✍️' : ''}`, `「${v.title}」`]
        if (v.note) lines.push(`   ${v.note}`)
        lines.push(`   ${got.items.length} 条 · 章：${Object.entries(got.chapters).sort().map(([k, n]) => `${k} ${n}`).join(' · ')}`, '')
        const byCh = new Map()
        for (const it of got.items) {
          const k = it.chapter ?? '—'
          if (!byCh.has(k)) byCh.set(k, [])
          byCh.get(k).push(it)
        }
        const lim = Math.max(1, Number(args?.limit ?? 8))
        let shown = 0
        for (const ch of [...byCh.keys()].sort().reverse()) {
          if (shown >= lim) break
          const arr = byCh.get(ch)
          lines.push(`── ${ch}（${arr.length}）`)
          for (const it of arr.slice(0, Math.max(1, Math.ceil(lim / byCh.size)))) {
            if (shown >= lim) break
            const clip = String(it.content ?? '').replace(/\s+/g, ' ').trim()
            lines.push(`  ${it.callNo ? it.callNo + ' ' : ''}[${it.level}] ${mdOf(it.updated_at)} ${it.importance >= 3 ? '★' : '·'} ${clip.length > 90 ? clip.slice(0, 90) + '…' : clip}`)
            shown++
          }
        }
        try {
          const rel = relatedVolumes(store, v.slug, 2)
          if (rel.length) lines.push('', `🔗 参见：${rel.map((x) => `${x.slug}（${x.why.slice(0, 2).join('、')}）`).join(' · ')}`)
          const qs = Object.keys(got.chapters).sort().reverse()[0]
          if (qs) {
            const same = sameQuarter(store, qs, { exclude: v.slug, limit: 3 })
            if (same.length) lines.push(`   ${qs} 同期在动：${same.map((x) => `${x.slug}(${x.n})`).join(' · ')}`)
          }
        } catch { /* 参见失败不影响打开 */ }
        lines.push('', `（要更多：find(slug="${v.slug}") 检索 / open(limit=50) 全列 / card(ref="索书号") 取单条）`)
        return { text: lines.join('\n'), ok: true, slug: v.slug, total: got.items.length }
      }

      if (act === 'scan') {
        const plan = planScan(store, { workspace: ws, dir })
        const lines = [`🔍 全库扫描计划`, `记忆 ${plan.total} 条 · 卷 ${plan.volumes.length} 个 · 待挂卷 ${plan.pendingMap} · 会话 ${plan.sessionIds}（seen 文件 ${plan.seenFiles} / 关联记忆 ${plan.seenIds}）`]
        for (const v of plan.volumes.slice(0, 12)) lines.push(`  ${String(v.total).padStart(4)} ${v.slug.padEnd(18)} y${v.year} sess=${v.sessionCount} ${v.title}`)
        if (plan.volumes.length > 12) lines.push(`  …共 ${plan.volumes.length} 卷`)
        if (!args?.apply) {
          lines.push('', '（dry-run：没有写库。确认落库再调一次 memory_volume(action="scan", apply=true)）')
          return { text: lines.join('\n'), ok: true, applied: false, plan: { volumes: plan.volumes.length, pending: plan.pendingMap } }
        }
        const res = applyScan(store, plan)
        lines.push('', `✅ 已落库：新建 ${res.created} 卷 / 更新 ${res.updated} 卷 / 改标题 ${res.renamed} / 新挂 ${res.mappedNew} 条 / 改挂 ${res.mappedChg} 条 / 保留人工归属 ${res.keptManual} 条`)
        return { text: lines.join('\n'), ok: true, applied: true, ...res }
      }

      if (act === 'stat') {
        const st = statVolumes(store, { workspace: ws, dir })
        const lines = [
          `📊 分卷覆盖体检`,
          `卷 ${st.volumes}（人工标题 ${st.locked}） · 记忆 ${st.memories} 条 · 已挂卷 ${st.mapped}（手工 ${st.manual}）`,
          `未挂卷 ${st.unmapped} 条 · 空卷 ${st.emptyVols.length}${st.emptyVols.length ? '：' + st.emptyVols.join(' / ') : ''}`,
          `会话覆盖：seen 文件 ${st.seenFiles} 个 → 注入过 ${st.sessionCovered} 次（跨卷累计）`,
        ]
        if (st.unmapped > 0) lines.push('', '有未挂卷的条目 → 跑 memory_volume(action="scan", apply=true) 补挂。')
        return { text: lines.join('\n'), ok: true, ...st }
      }

      if (act === 'assign') {
        const mid = String(args?.memoryId ?? '').trim()
        const slug = String(args?.slug ?? '').trim()
        if (!mid || !slug) return { text: 'assign 需要 memoryId + slug', ok: false }
        const row = store.getLoose(mid)
        if (!row) return { text: `找不到记忆：${mid}`, ok: false }
        const v = getVolume(store, slug)
        if (!v) return { text: `没有这个卷：${slug}（要新建用 action="new"）`, ok: false }
        const ch = args?.chapter ?? deriveTarget(row).chapter
        const before = store.db.prepare('SELECT volume_id FROM papilio_volume_map WHERE memory_id = ? AND level = ?').get(row.id, row.level)
        store.db.prepare(`INSERT INTO papilio_volume_map (memory_id, level, volume_id, chapter, assigned_by, assigned_at)
          VALUES (?,?,?,?,'manual',?)
          ON CONFLICT(memory_id, level) DO UPDATE SET volume_id=excluded.volume_id, chapter=excluded.chapter, assigned_by='manual', assigned_at=excluded.assigned_at`)
          .run(row.id, row.level, v.id, ch, Date.now())
        // 搬家后两边的统计都要跟着动
        try {
          if (before?.volume_id && before.volume_id !== v.id) recomputeVolumeStat(store, before.volume_id)
          recomputeVolumeStat(store, v.id)
        } catch { /* 统计失败不影响归属 */ }
        return { text: `✅ 已归卷：[${row.level}] ${row.id.slice(0, 8)} → ${v.year} · ${v.slug} / ${ch}（手工归属，扫描不再覆盖）`, ok: true }
      }

      if (act === 'retitle') {
        const slug = String(args?.slug ?? '').trim()
        const title = String(args?.title ?? '').trim()
        if (!slug || !title) return { text: 'retitle 需要 slug + title（一句话）', ok: false }
        const v = getVolume(store, slug)
        if (!v) return { text: `没有这个卷：${slug}`, ok: false }
        store.db.prepare('UPDATE papilio_volume SET title = ?, note = COALESCE(?, note), title_locked = 1, updated_at = ? WHERE id = ?')
          .run(title, args?.note ?? null, Date.now(), v.id)
        return { text: `✍️ ${v.slug} 的标题已写定：\n「${title}」\n（title_locked=1，扫描不会再覆盖）`, ok: true }
      }

      if (act === 'new') {
        const slug = slugOf(args?.slug)
        const title = String(args?.title ?? '').trim()
        if (!slug || !title) return { text: 'new 需要 slug + title', ok: false }
        if (getVolume(store, slug)) return { text: `卷 ${slug} 已存在，用 retitle 改它。`, ok: false }
        const id = `vol_${Math.random().toString(16).slice(2, 12)}`
        const now = Date.now()
        store.db.prepare(`INSERT INTO papilio_volume (id, slug, year, title, note, scope_kind, scope_key, ord, title_locked, stat_json, created_at, updated_at)
          VALUES (?,?,?,?,?,'manual',NULL,90,1,NULL,?,?)`).run(id, slug, new Date().getFullYear(), title, args?.note ?? null, now, now)
        return { text: `📕 新建手工卷 ${slug}：\n「${title}」\n用 assign 把记忆挂进去。`, ok: true, slug }
      }

      if (act === 'find') {
        const r = findBooks(store, {
          vol: args?.slug ?? null, chapter: args?.chapter ?? null, level: args?.level ?? null,
          status: args?.status ?? null, since: args?.since ?? null, kw: args?.kw ?? null,
          limit: Number(args?.limit ?? 20),
        })
        if (!r.rows.length) return { text: `没有查到（条件：卷=${args?.slug ?? '不限'} 章=${args?.chapter ?? '不限'} 层=${args?.level ?? '不限'} 词=${args?.kw ?? '无'}）`, ok: true, hit: 0 }
        const lines = [`🔎 命中 ${r.hit} 条${r.rows.length < r.hit ? `（显示前 ${r.rows.length}）` : ''}`]
        for (const x of r.rows) {
          const clip = String(x.content ?? '').replace(/\s+/g, ' ').trim()
          lines.push(`${x.callNo ?? '—'} [${x.level}] ${mdOf(x.updated_at)} ${x.importance >= 4 ? '◆' : x.importance >= 3 ? '★' : '·'} ${clip.length > 100 ? clip.slice(0, 100) + '…' : clip}`)
        }
        lines.push('', '要看全文：memory_volume(action="card", ref="<索书号>")')
        return { text: lines.join('\n'), ok: true, hit: r.hit }
      }

      if (act === 'card') {
        const c = cardOf(store, args?.ref ?? args?.memoryId ?? '')
        if (!c) return { text: `没找到这张卡：${args?.ref ?? '(空)'}（索书号形如 DSH-0007，或记忆 id）`, ok: false }
        const r = c.row
        const lines = [
          `📇 ${c.map?.call_no ?? '（未编目）'} · [${r.level}] · ${c.volume ? `${c.volume.year} · ${c.volume.slug} / ${c.map?.chapter ?? '—'}` : '无卷'}`,
          `「${(c.volume?.title ?? '').slice(0, 60)}」`,
          '',
          String(r.content ?? ''),
          '',
          `状态 ${r.status} · 重要度 ${r.importance} · 命中 ${r.hit_count ?? 0} 次 · 建 ${mdOf(r.created_at)} / 改 ${mdOf(r.updated_at)}`,
          r.keywords?.length ? `关键词：${r.keywords.join(' / ')}` : '',
          c.claims.length ? `主张 ${c.claims.length} 条：${c.claims.map((x) => String(x.text ?? '').slice(0, 30)).join(' | ')}` : '',
          c.observations.length ? `证据 ${c.observations.length} 条（最近：${String(c.observations[0]?.content ?? '').slice(0, 50)}）` : '',
          c.relations.length ? `关系 ${c.relations.length} 条` : '',
          `id：${r.id}`,
        ].filter(Boolean)
        return { text: lines.join('\n'), ok: true, callNo: c.map?.call_no ?? null }
      }

      if (act === 'related') {
        const slug = String(args?.slug ?? '').trim()
        if (!slug) return { text: 'related 要给卷名', ok: false }
        const v = getVolume(store, slug)
        if (!v) return { text: `没有这个卷：${slug}`, ok: false }
        const rel = relatedVolumes(store, slug, Number(args?.limit ?? 3))
        const lines = [`🔗 参见 · ${v.slug}｜${v.title}`, '']
        if (!rel.length) lines.push('（暂时没有相关卷）')
        for (const x of rel) lines.push(`→ ${x.slug}｜${x.title}（${x.score}：${x.why.join('、')}）`)
        const qs = Object.keys(JSON.parse(v.stat_json || '{}').chapters ?? {})
        if (qs.length) {
          lines.push('', '同期在动的其它卷：')
          for (const q of qs.sort().reverse().slice(0, 2)) {
            const same = sameQuarter(store, q, { exclude: slug, limit: 4 })
            if (same.length) lines.push(`  ${q}：${same.map((x) => `${x.slug}(${x.n})`).join(' · ')}`)
          }
        }
        return { text: lines.join('\n'), ok: true, related: rel }
      }

      if (act === 'pending') {
        const p = pendingBooks(store, { limit: Number(args?.limit ?? 10) })
        const lines = [`📥 待编目 ${p.total} 条`]
        for (const x of p.sample) lines.push(`  [${x.level}] ${x.id.slice(0, 10)} ${x.preview}`)
        if (p.total) lines.push('', '补上架：memory_volume(action="scan", apply=true)')
        else lines.push('（全部已上架）')
        return { text: lines.join('\n'), ok: true, pending: p.total }
      }

      if (act === 'backfill') {
        const dry = !args?.apply
        const r = backfillCallNumbers(store, { apply: !dry })
        const lines = [`🏷️ 索书号补录：待补 ${r.calls} 条`]
        for (const x of r.plan.slice(0, 8)) lines.push(`  ${x.kind === 'code' ? `卷 ${x.slug} → 代号 ${x.code}` : `${x.call}（${x.slug}）`}`)
        if (dry) lines.push('', '（dry-run：确认要写就加 apply=true）')
        else lines.push('', '✅ 已写入')
        return { text: lines.join('\n'), ok: true, ...r, plan: undefined }
      }

      if (act === 'sync') {
        // 手动对账：强制跑一次（不看节流），返回补了什么
        const r = autoSync(store, { workspace: ws, dir, force: true })
        if (!r) return { text: '对账跳过（节流中）', ok: true }
        if (!r.scanned) return { text: `✅ 书架已同步（待编目 0 条，无需动作）`, ok: true, pending: 0 }
        return { text: `✅ 已对账：补编目 ${r.pending} 条（新挂 ${r.mappedNew} / 改挂 ${r.mappedChg}），耗时 ${r.took}ms`, ok: true, ...r }
      }

      return { text: `未知 action：${act}（list/open/find/card/related/pending/sync/scan/stat/backfill/assign/retitle/new）`, ok: false }
    },
  }))


  return tools
}

export { formatRow, buildHitInjection }
