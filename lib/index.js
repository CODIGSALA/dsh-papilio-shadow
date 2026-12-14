/**
 * dsh-papilio-shadow — 插件入口（host 侧）。
 *
 * 结构：
 *   store.js      SQLite 兼容层（沿用 meow-memory 七层表 + 认知层新表）
 *   bm25.js       检索（BM25 × 近期权重 × 重要度，中文 bigram）
 *   cognition.js  观察 / 主张 / 证据 / 纠错 / 时间线 / 预算化上下文
 *   inject.js     首轮快照 + 关键词命中 + 压缩重注入 + 项目全景
 *   tools.js      12 个工具
 *   prompts.js    中文文案与系统手册
 *
 * 与 meow-memory 的关系：数据 100% 兼容（同一 memory.db、同一 sessions/<id>.json），
 * 行为对齐（首轮只注入长期记忆、命中从第二轮起、压缩后重注入）。两者互斥，不能同挂。
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { closeAllStores, getStore, backupStore, LEVELS } from './store.js'
import { buildHitInjection, buildInjection, buildReinjection, clearReinjectPending, isReinjectPending, markReinjectPending } from './inject.js'
import { openAudit } from './audit.js'
import { createTools } from './tools.js'
import { SYSTEM_GUIDE } from './prompts.js'
import { recordObservation } from './cognition.js'
import { DREAM_DEFAULTS, collectDreamStates, dreamNudge, markDreamPrompted } from './dream.js'
import { ensureSelfSchema } from './self.js'
import { loadEdges, degreeStats, exportGraph } from './graph.js'
import { pickProactive, proactiveHint } from './proactive.js'
import { registerDshGo } from './dshgo.js'

export const name = 'dsh-papilio-shadow'
export const inject = ['tools']

const DEFAULTS = {
  projectDir: '.dsh-meow',
  promptLang: 'zh',
  hitTopK: 3,
  budgetChars: 1200,
  audit: true,
  auditDb: 'papilio.db',
  dynamics: true,          // C4 动力学排序（关掉 = 退回纯静态，用于对拍）
  proactive: true,         // G2 主动开口（空闲够久才给候选，模型决定问不问）
  proactiveIdleHours: 3,
  writeOnly: false,      // E4：只写不读（照记 observation/dream，但不注入记忆）
  gapHint: true,         // G1：本轮 0 命中且 query 够长时给一行极短提示
  cognition: { observe: true, maxInjectChars: 9000 },
  dream: true,
  dreamIdleHours: DREAM_DEFAULTS.idleHours,
  // 首轮「最近更新」：新窗口接上最近的话头（2026-11-15）
  recentSection: true,
  recentLines: 6,
  recentWindowHours: 48,
  recentMaxChars: 900,
}

function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  return {
    projectDir: typeof c.projectDir === 'string' && c.projectDir ? c.projectDir : DEFAULTS.projectDir,
    promptLang: typeof c.promptLang === 'string' ? c.promptLang : DEFAULTS.promptLang,
    hitTopK: Number.isFinite(c.hitTopK) ? Math.max(1, Math.min(5, c.hitTopK)) : DEFAULTS.hitTopK,
    budgetChars: Number.isFinite(c.budgetChars) ? Math.max(300, Math.min(4000, c.budgetChars)) : DEFAULTS.budgetChars,
    audit: c.audit !== false,
    auditDb: typeof c.auditDb === 'string' && c.auditDb ? c.auditDb : DEFAULTS.auditDb,
    writeOnly: c.writeOnly === true,
    gapHint: c.gapHint !== false,
    dynamics: c.dynamics !== false,
    proactive: c.proactive !== false,
    proactiveIdleHours: Number.isFinite(c.proactiveIdleHours) ? c.proactiveIdleHours : DEFAULTS.proactiveIdleHours,
    compressInjection: c.compressInjection !== false,
    normalMinKwHits: Number.isFinite(c.normalMinKwHits) ? c.normalMinKwHits : 2,
    correctedPenalty: Number.isFinite(c.correctedPenalty) ? c.correctedPenalty : 0.4,
    minCoverage: Number.isFinite(c.minCoverage) ? c.minCoverage : 0.15,
    minQueryLen: Number.isFinite(c.minQueryLen) ? c.minQueryLen : 6,
    quietMaxKwHits: Number.isFinite(c.quietMaxKwHits) ? c.quietMaxKwHits : 1,
    cognition: {
      observe: c?.cognition?.observe !== false,
      maxInjectChars: Number.isFinite(c?.cognition?.maxInjectChars) ? c.cognition.maxInjectChars : DEFAULTS.cognition.maxInjectChars,
    },
    // 自动 dream：默认开（空闲 ≥3h、峰时抑制、一天最多提一次）；false 则只在手动 memory_dream 时整理
    dream: c?.dream !== false,
    dreamIdleHours: Number.isFinite(c?.dreamIdleHours) ? Math.max(1, c.dreamIdleHours) : DEFAULTS.dreamIdleHours,
    recentSection: c.recentSection !== false,
    recentLines: Number.isFinite(c.recentLines) ? Math.max(0, Math.min(12, c.recentLines)) : DEFAULTS.recentLines,
    recentWindowHours: Number.isFinite(c.recentWindowHours) ? Math.max(1, Math.min(168, c.recentWindowHours)) : DEFAULTS.recentWindowHours,
    recentMaxChars: Number.isFinite(c.recentMaxChars) ? Math.max(200, Math.min(3000, c.recentMaxChars)) : DEFAULTS.recentMaxChars,
  }
}

const PLUGIN_SOURCE = { kind: `plugin:${name}` }

/** 构造独立快照消息（放在真实 user 消息前，不改写用户 prompt） */
/**
 * 注入文本归一化：绝不能把 null / undefined 写进会话事件。
 * 事故（2026-11-12，PC 端 premium 先炸）：命中为空时 `else if (hit)` 分支会拿到
 * hit.text=null 并原样写进 source.sections[].text；DSH 会话投影读 null.length 直接崩，
 * 那个会话从此「历史加载失败」。lite 有同样的分支，这里一并兜住。
 */
function normalizeSnapText(text) {
  if (typeof text === 'string') return text
  if (text === null || text === undefined) return ''
  return String(text)
}

function snapshotMessage(text, meta) {
  const safe = normalizeSnapText(text)
  if (!safe) return null   // 空注入不发，宁可少一条也不写坏事件
  return createUserMessage({
    content: [{ type: 'text', text: safe }],
    source: {
      ...PLUGIN_SOURCE,
      form: 'snapshot',
      sections: [{ name: '__meta__', text: JSON.stringify(meta ?? {}) }, { name: '长期记忆', text: safe }],
    },
  })
}

function textOfMessage(m) {
  try {
    return (m.content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ')
  } catch {
    return ''
  }
}

function sessionEventsOf(session) {
  try {
    if (Array.isArray(session?.events)) return session.events
    if (typeof session?.ownEvents === 'function') return session.ownEvents()
  } catch { /* ignore */ }
  return []
}

// ── 运行时配置（设置页可改，热生效、不重启）────────────────────────────────
const CONFIG_KEYS = ['hitTopK', 'budgetChars', 'normalMinKwHits', 'correctedPenalty', 'minCoverage', 'minQueryLen', 'quietMaxKwHits', 'writeOnly', 'audit', 'gapHint', 'compressInjection', 'dynamics', 'recentSection', 'recentLines', 'recentWindowHours', 'recentMaxChars']

function configPath() {
  const base = process.env.DSH_HOME || ((process.env.HOME || '') + '/.dsh')
  const next = `${base}/papilio-shadow-config.json`
  const legacy = `${base}/papilio-shadow-lite-config.json`
  // 改名迁移（2026-11-15）：新配置不存在时沿用旧文件，避免丢设置
  try { if (!existsSync(next) && existsSync(legacy)) return legacy } catch { /* ignore */ }
  return next
}

function readOverrides() {
  try {
    return JSON.parse(readFileSync(configPath(), 'utf8'))
  } catch { return null }
}

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  const dir = cfg.projectDir

  // dsh-go 原生面板（设置 + 记忆星图）：放在 tools 能力检查之前，保证有 dsh-go 桥接时总能注册。
  try {
    registerDshGo(ctx, { dir })
  } catch (e) {
    try { ctx?.logger?.warn?.(`[dsh-papilio-shadow] dsh-go 面板注册失败: ${e?.message ?? e}`) } catch { /* ignore */ }
  }

  if (typeof ctx?.tools?.register !== 'function') {
    ctx?.logger?.warn?.('[dsh-papilio-shadow] tools 服务不可用，插件未启动')
    return
  }

  // ── 工具注册 ──────────────────────────────────────────────────────────
  const disposers = []
  for (const tool of createTools({ dir, cfg })) {
    try {
      const d = ctx.tools.register(tool)
      if (typeof d === 'function') disposers.push(d)
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-papilio-shadow] 工具注册失败 ${tool.name}: ${e?.message ?? e}`)
    }
  }

  // ── 系统手册（文本恒定 → 前缀稳定）────────────────────────────────────
  let guideTimer = 0
  let guideRegistered = false
  const tryRegisterGuide = (attempt) => {
    if (guideRegistered) return
    const svc = ctx.get?.('systemPrompt')
    if (!svc || typeof svc.section !== 'function') {
      if (attempt < 20) guideTimer = setTimeout(() => tryRegisterGuide(attempt + 1), 1000)
      return
    }
    try {
      const dispose = svc.section({ name: `${name}:guide`, order: 130, text: SYSTEM_GUIDE })
      guideRegistered = true
      if (typeof dispose === 'function') disposers.push(dispose)
      ctx.logger?.info?.('[dsh-papilio-shadow] 系统手册已挂载')
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-papilio-shadow] 手册挂载失败: ${e?.message ?? e}`)
    }
  }
  tryRegisterGuide(0)

  ctx.logger?.info?.(`[dsh-papilio-shadow] 已启动（projectDir=${dir}, hitTopK=${cfg.hitTopK}, cognition.observe=${cfg.cognition.observe}）`)

  // ── 诊断路由：client 侧埋点上报（仅本机回环可写，落到 tmp 日志）──────────
  // 用途：client 端渲染是否触发、快照里 context 节点的 source 形态——用一次重启定位问题。
  // 落 DSH_HOME/tmp（宿主进程对 /sdcard 未必有写权限，私有目录一定可写）。
  const diagBase = process.env.DSH_HOME || ((process.env.HOME || '') + '/.dsh')
  const DIAG_LOG = `${diagBase}/tmp/mnemo-diag.log`
  const appendDiag = (line) => {
    try {
      appendFileSync(DIAG_LOG, `${new Date().toISOString()} ${line}\n`)
    } catch { /* 落盘失败不影响宿主 */ }
  }
  /** 只允许本机回环 + 同源页面访问（register 不经过官方鉴权层，跨站请求必须自己挡）。 */
  const fromLocalPage = (req) => {
    try {
      const addr = req.socket?.remoteAddress ?? ''
      const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
      if (!local) return false
      const origin = req.headers?.origin
      if (typeof origin === 'string' && origin.length > 0) {
        const host = req.headers?.host ?? ''
        if (!origin.endsWith(host)) return false
      }
      return true
    } catch {
      return false
    }
  }

  /** GET /papilio-local/dreamed-sessions：会话列表月牙图标的数据面（全量快照）。 */
  const handleDreamStates = (req, res) => {
    void (async () => {
      try {
        if (!fromLocalPage(req)) {
          res.writeHead(403)
          res.end('forbidden')
          return
        }
        const sp = ctx.get?.('sessionPersistence')
        const sessions = sp && typeof sp.list === 'function' ? await sp.list() : []
        const states = collectDreamStates(sessions, dir)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ sessionIds: states.dreamed, dreamingIds: states.dreaming }))
      } catch (e) {
        try {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
        } catch { /* 连接已断 */ }
      }
    })()
  }

  const registerConfigRoute = () => {
    try {
      const ws = ctx.get?.('webServer')
      if (!ws || typeof ws.register !== 'function') return false
      const handler = (req, res) => {
        try {
          if (!fromLocalPage(req)) { res.writeHead(403); res.end('forbidden'); return }
          const json = (code, obj) => {
            res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(obj))
          }
          if (req.method === 'GET') {
            json(200, { ok: true, config: { ...cfg }, path: configPath() })
            return
          }
          let body = ''
          req.on('data', (chunk) => { body += chunk; if (body.length > 64 * 1024) req.destroy() })
          req.on('end', () => {
            try {
              const patch = JSON.parse(body || '{}')
              const cur = (() => { try { return JSON.parse(readFileSync(configPath(), 'utf8')) } catch { return {} } })()
              for (const k of CONFIG_KEYS) if (patch[k] !== undefined) cur[k] = patch[k]
              writeFileSync(configPath(), JSON.stringify(cur, null, 2), 'utf8')
              Object.assign(cfg, Object.fromEntries(Object.entries(cur).filter(([k]) => CONFIG_KEYS.includes(k))))
              cfgMtime = 0
              json(200, { ok: true, config: { ...cfg } })
            } catch (e) {
              json(400, { ok: false, error: String(e?.message ?? e) })
            }
          })
        } catch { /* ignore */ }
      }
      ws.register({ kind: 'exact', path: '/papilio-shadow/config', handler })
      return true
    } catch {
      return false
    }
  }

  const registerGraphRoute = () => {
    try {
      const ws = ctx.get?.('webServer')
      if (!ws || typeof ws.register !== 'function') return false
      const handler = (req, res) => {
        try {
          if (!fromLocalPage(req)) { res.writeHead(403); res.end('forbidden'); return }
          const u = new URL(req.url ?? '/', 'http://127.0.0.1')
          const workspace = u.searchParams.get('ws') || process.env.DSH_WORKSPACE || process.cwd()
          const maxNodes = Math.min(1500, Math.max(50, Number(u.searchParams.get('max') || 600)))
          const store = getStore(workspace, dir)
          try { ensureSelfSchema(store.db) } catch { /* ignore */ }
          const { edges } = loadEdges(store)
          const rows = []
          for (const lv of LEVELS) {
            try { rows.push(...store.list(lv, { status: 'active' })) } catch { /* ignore */ }
          }
          const data = exportGraph(rows, edges, { maxNodes })
          const { adj, count } = loadEdges(store)
          const stats = degreeStats(adj)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true, workspace, ...data, edgeRows: count, degree: stats, maxNodes }))
        } catch (e) {
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
          } catch { /* ignore */ }
        }
      }
      ws.register({ kind: 'exact', path: '/papilio-shadow/graph', handler })
      return true
    } catch { return false }
  }

  const registerDiagRoute = () => {
    try {
      const ws = ctx.get?.('webServer')
      if (!ws || typeof ws.register !== 'function') return false
      const route = {
        kind: 'exact',
        path: '/papilio-diag',
        handler: (req, res) => {
          try {
            const addr = req.socket?.remoteAddress ?? ''
            const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
            if (!local) {
              res.writeHead(403)
              res.end('forbidden')
              return
            }
            let body = ''
            req.on('data', (chunk) => {
              body += chunk
              if (body.length > 64 * 1024) req.destroy()
            })
            req.on('end', () => {
              appendDiag(body)
              res.writeHead(204)
              res.end()
            })
          } catch {
            try {
              res.writeHead(204)
              res.end()
            } catch { /* ignore */ }
          }
        },
      }
      disposers.push(ctx.effect(() => ws.register(route)))
      disposers.push(ctx.effect(() => ws.register({ kind: 'exact', path: '/papilio-local/dreamed-sessions', handler: handleDreamStates })))
      ctx.logger?.info?.('[dsh-papilio-shadow] 路由已挂载：/papilio-diag、/papilio-local/dreamed-sessions')
      appendDiag(JSON.stringify({ event: 'host-ready', data: { plugin: name, version: '0.1.0' }, t: Date.now() }))
      return true
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-papilio-shadow] 诊断路由注册失败: ${e?.message ?? e}`)
      return false
    }
  }
  if (!registerGraphRoute()) {
    let gAttempts = 0
    const gTimer = setInterval(() => {
      gAttempts += 1
      if (registerGraphRoute() || gAttempts >= 20) clearInterval(gTimer)
    }, 1000)
    disposers.push(() => clearInterval(gTimer))
  }
  if (!registerConfigRoute()) {
    // 与 diag 路由同样的坑：webServer 可能晚于插件就绪，必须轮询（否则设置页 404）
    let cfgAttempts = 0
    const cfgTimer = setInterval(() => {
      cfgAttempts += 1
      const ok = registerConfigRoute()
      if (ok) {
        ctx.logger?.info?.('[dsh-papilio-shadow] 配置路由已注册（第 %d 次重试）', cfgAttempts)
        clearInterval(cfgTimer)
      } else if (cfgAttempts >= 20) {
        clearInterval(cfgTimer)
        ctx.logger?.warn?.('[dsh-papilio-shadow] 配置路由注册失败（设置页可能不可用）')
      }
    }, 1000)
    disposers.push(() => clearInterval(cfgTimer))
  }
  if (!registerDiagRoute()) {
    // webServer 可能晚于插件就绪：轮询若干次（上限 20s）
    let attempts = 0
    const timer = setInterval(() => {
      attempts += 1
      if (registerDiagRoute() || attempts >= 20) clearInterval(timer)
    }, 1000)
    disposers.push(() => clearInterval(timer))
  }

  // ── 会话事件：活动时间 + 观察落库 ─────────────────────────────────────
  const firstUserHandled = new Set()
  // 本轮用户消息之前的最后一次活动时间：touchWindow 会立刻刷新 windows，所以必须在
  // touch 之前取——自动 dream 的「空闲 ≥3h」全靠这个旧值。
  const idleBefore = new Map()
  ctx.on('session/event', (session, event) => {
    try {
      const header = session?.header ?? {}
      const ws = header.cwd
      const sid = header.id
      if (!ws || !sid) return
      const store = getStore(ws, dir)
      try { ensureSelfSchema(store.db) } catch { /* ignore */ }
      if (event?.type === 'user/message') {
        try {
          const prev = store.getWindow(sid)
          if (prev && Number.isFinite(prev.last_event_time)) idleBefore.set(sid, prev.last_event_time)
        } catch { /* ignore */ }
      }
      store.touchWindow(sid, ws)
      if (event?.type === 'user/message' && cfg.cognition.observe) {
        const text = textOfMessage(event.data?.message ?? event.data)
        if (text && text.length > 8) {
          recordObservation(store, {
            kind: 'user_statement',
            content: text.slice(0, 2000),
            sessionId: sid,
            producer: 'user',
            meta: { via: 'session/event' },
          })
        }
      }
    } catch { /* 事件钩子失败不阻塞会话 */ }
  })

  // 压缩结束 → 下一轮用户消息前重注入
  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'compaction/end' && event?.type !== 'compaction/finished') return
      const header = session?.header ?? {}
      if (!header.cwd || !header.id) return
      markReinjectPending(header.cwd, header.id, dir)
    } catch { /* ignore */ }
  })

  // ── 注入（首轮快照 + 每轮命中 + 压缩重注入）─────────────────────────────
  // 设置页保存后热生效：按 mtime 判断，文件没变就不读
  let cfgMtime = 0
  const refreshOverrides = () => {
    try {
      const mt = statSync(configPath()).mtimeMs
      if (mt === cfgMtime) return
      cfgMtime = mt
      const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
      const applied = {}
      for (const k of CONFIG_KEYS) if (raw[k] !== undefined) applied[k] = raw[k]
      Object.assign(cfg, applied)
      ctx.logger?.info?.(`[dsh-papilio-shadow] 配置已热更新：${Object.keys(applied).join(',') || '(空)'}`)
    } catch { /* 没有配置文件或读失败：保持原配置 */ }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try { refreshOverrides() } catch { /* ignore */ }
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter') return decision
      const msgs = decision.messages
      if (!Array.isArray(msgs) || msgs.length === 0) return decision
      if (payload?.signal?.aborted) return decision
      const agent = payload?.agent
      const header = agent?.session?.header ?? {}
      if (header.origin === 'subagent') return decision
      const ws = header.cwd
      const sid = header.id
      if (!ws || !sid) return decision

      const userMsgs = msgs.filter((m) => m?.source?.kind === 'user')
      if (userMsgs.length === 0) return decision
      const lastUser = userMsgs[userMsgs.length - 1]
      const store = getStore(ws, dir)
      try { ensureSelfSchema(store.db) } catch { /* ignore */ }

      // 本轮要插进上下文的插件快照（按发生顺序），统一在最后 splice，避免多分支各 return
      const inserts = []
      let dreamNudgeUsed = null

      // 1) 压缩重注入
      if (isReinjectPending(ws, sid, dir)) {
        const reinj = buildReinjection(store, ws, sid, { hitTopK: cfg.hitTopK }, dir)
        clearReinjectPending(ws, sid, dir)
        if (reinj) {
          inserts.push({ text: reinj.text, meta: { kind: 'reinjection', ids: reinj.injectedIds } })
          ctx.logger?.info?.(`[dsh-papilio-shadow] 压缩后重注入 ${reinj.text.length} 字符`)
        }
      }

      // 2) 首轮：只注入长期记忆快照
      let initialDone = false
      if (inserts.length === 0 && !firstUserHandled.has(sid) && !cfg.writeOnly) {
        firstUserHandled.add(sid)
        let priorUser = 0
        for (const e of sessionEventsOf(agent?.session)) {
          if (e?.type === 'user/message' && e?.data?.source?.kind === 'user') priorUser++
        }
        if (priorUser === 0) {
          const inj = buildInjection(store, ws, sid, {
            hitTopK: cfg.hitTopK,
            recentSection: cfg.recentSection,
            recentLines: cfg.recentLines,
            recentWindowHours: cfg.recentWindowHours,
            recentMaxChars: cfg.recentMaxChars,
          }, dir)
          if (inj) {
            inserts.push({ text: inj.text, meta: { kind: 'initial', ids: inj.injectedIds } })
            initialDone = true
            ctx.logger?.info?.(`[dsh-papilio-shadow] 首轮快照注入 ${inj.text.length} 字符 / ${inj.injectedIds.length} 条`)
          }
        }
      }

      // 3) 命中注入（第二条用户消息起；首轮不叠加）
      if (inserts.length === 0 && !initialDone && !cfg.writeOnly) {
        const userText = textOfMessage(lastUser)
        if (userText) {
          const hit = buildHitInjection(store, ws, sid, userText, {
            hitTopK: cfg.hitTopK,
            budgetChars: cfg.budgetChars,
            normalMinKwHits: cfg.normalMinKwHits,
            correctedPenalty: cfg.correctedPenalty,
            minCoverage: cfg.minCoverage,
            minQueryLen: cfg.minQueryLen,
            quietMaxKwHits: cfg.quietMaxKwHits,
          }, dir)
          if (hit?.quiet) {
            ctx.logger?.info?.(`[dsh-papilio-shadow] 静默：${hit.quiet}`)
          } else if (hit?.gap && cfg.gapHint && userText.length >= 20) {
            inserts.push({
              text: `[papilio] 本轮没命中记忆（${hit.gap}）；如果这个问题牵涉旧事，先 memory_search 再答。`,
              meta: { kind: 'gap' },
            })
          } else if (hit && typeof hit.text === 'string' && hit.text.length > 0) {
            inserts.push({ text: hit.text, meta: { kind: 'hit', ids: hit.injectedIds } })
            ctx.logger?.info?.(`[dsh-papilio-shadow] 命中注入 ${hit.injectedIds.length} 条 / ${hit.usedChars ?? '?'} 字`)
            // 注入审计：记录本轮选择了什么、为什么（原 dsh-papilio-shadow 能力）
            if (cfg.audit !== false) {
              try {
                const audit = openAudit(ws, dir, cfg.auditDb || 'papilio.db')
                audit.log({
                  sessionId: sid,
                  query: userText,
                  picked: hit.detail ?? [],
                  rejected: hit.rejected ?? [],
                  budgetChars: cfg.budgetChars,
                  usedChars: hit.usedChars,
                  mode: 'hit',
                })
              } catch (e) {
                ctx.logger?.warn?.(`[dsh-papilio-shadow] 审计写入失败: ${e?.message ?? e}`)
              }
            }
          }
        }
      }

      // 3.5) G2 主动开口：空闲够久时，把「记忆里没着落的事」给模型看一眼
      if (inserts.length === 0 && cfg.proactive !== false) {
        try {
          const items = pickProactive(store)
          if (items.length) {
            const idle = Number.isFinite(idleBefore.get(sid)) ? Date.now() - idleBefore.get(sid) : 0
            if (idle >= (cfg.proactiveIdleHours ?? 3) * 3_600_000) {
              const hint = proactiveHint(items, { idleMs: idle, minIdleHours: cfg.proactiveIdleHours ?? 3 })
              if (hint) inserts.push({ text: hint.text, meta: { kind: 'proactive' } })
            }
          }
        } catch { /* 主动开口失败不影响对话 */ }
      }

      // 4) 自动 dream 提示：上一段空闲够久且不在峰时，才追加一条极短提示（不自己跑整理）
      if (cfg.dream !== false) {
        try {
          const nudge = dreamNudge({ store, sid, prevActive: idleBefore.get(sid), idleHours: cfg.dreamIdleHours })
          if (nudge) {
            inserts.push({ text: nudge.text, meta: { kind: 'dream' } })
            dreamNudgeUsed = nudge
            ctx.logger?.info?.(`[dsh-papilio-shadow] 自动 dream 提示（空闲 ${Math.round(nudge.idleMs / 60000)} 分钟）`)
          }
        } catch { /* 提示失败不影响对话 */ }
      }

      if (inserts.length === 0) return decision
      const at = msgs.indexOf(lastUser)
      if (at < 0) return decision
      const rewritten = [...msgs]
      rewritten.splice(at, 0, ...inserts.map((i) => snapshotMessage(i.text, i.meta)).filter(Boolean))
      if (dreamNudgeUsed !== null) markDreamPrompted(store, sid)
      return { ...decision, messages: rewritten }
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-papilio-shadow] 注入失败（fail-open）: ${e?.message ?? e}`)
      return decision
    }
  })

  // ── 收尾：热重载时释放连接与段 ─────────────────────────────────────────
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
      if (guideTimer) { try { clearTimeout(guideTimer) } catch { /* ignore */ } }
      closeAllStores()
    })
  }
}

export { backupStore, LEVELS }
