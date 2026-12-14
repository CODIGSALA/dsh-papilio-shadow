/**
 * dsh-papilio-shadow — 自动 dream 调度（host 侧，零后台轮询）。
 *
 * 设计取舍（2026-11-11）：
 *   不启后台定时器、不唤醒模型。只在「用户发来新消息、准备进入 step」这一刻判断
 *   上一段空闲是否够久，够久就在本轮上下文里追加一条极短的提示，由模型自己决定
 *   要不要调 memory_dream。没有活动就没有开销，符合本机「不要偷偷跑后台」的偏好。
 *
 *   注意「空闲 ≥3h」必须在 touchWindow 之前取值：本轮消息一到，last_event_time
 *   就被刷新，等到 pre-step 再看永远是 0。所以 index.js 在 session/event 里先记
 *   旧值（prevActive），再 touch。
 *
 * 触发条件（全部满足）：
 *   1. 上一段空闲 ≥ idleHours（默认 3h）
 *   2. 该空闲过后还没有整理过（last_dream_time 为空或早于上一段活动结束点）
 *   3. 不在峰时抑制窗：北京时间 08:45–12:00、13:45–18:00（峰时 9-12 / 14-18 及前 15 分钟）
 *   4. 距上次自动提示 ≥ promptCooldownMs（默认 20h，即一天最多提一次）
 */

import { existsSync } from 'node:fs'
import { getStore, memoryDbPath } from './store.js'

/** dream 租约时长：一次整理是单次工具调用，30 分钟足够覆盖，也避免崩溃后永久"进行中"。 */
export const DREAM_LEASE_MS = 30 * 60 * 1000

export const DREAM_DEFAULTS = {
  idleHours: 3,
  promptCooldownMs: 20 * 60 * 60 * 1000,
  /** 峰时抑制窗（北京时间，本地即 Asia/Shanghai） */
  quietRanges: [
    [8 * 60 + 45, 12 * 60],
    [13 * 60 + 45, 18 * 60],
  ],
  tz: 'Asia/Shanghai',
}

/** 当前时刻是否落在峰时抑制窗内。 */
export function inQuietHours(now = Date.now(), tz = DREAM_DEFAULTS.tz) {
  let hh = 0
  let mm = 0
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(now))
    for (const p of parts) {
      if (p.type === 'hour') hh = Number(p.value)
      if (p.type === 'minute') mm = Number(p.value)
    }
  } catch {
    const d = new Date(now)
    hh = d.getHours()
    mm = d.getMinutes()
  }
  const minutes = hh * 60 + mm
  return DREAM_DEFAULTS.quietRanges.some(([from, to]) => minutes >= from && minutes < to)
}

function idleLabel(ms) {
  const hours = ms / 3600000
  if (hours >= 24) return `${(hours / 24).toFixed(1)} 天`
  if (hours >= 1) return `${hours.toFixed(1)} 小时`
  return `${Math.max(1, Math.round(ms / 60000))} 分钟`
}

/**
 * 判断是否该提示整理。
 * @returns {{ text: string, reason: string, idleMs: number } | null}
 */
export function dreamNudge(options) {
  const {
    store,
    sid,
    prevActive,
    now = Date.now(),
    idleHours = DREAM_DEFAULTS.idleHours,
    cooldownMs = DREAM_DEFAULTS.promptCooldownMs,
    quietRanges = null,
    skip = false,
  } = options ?? {}

  if (skip || !store || typeof sid !== 'string' || sid === '') return null
  if (!Number.isFinite(prevActive) || prevActive <= 0) return null

  const idleMs = now - prevActive
  if (idleMs < idleHours * 3600000) return null

  // 峰时抑制：宁可晚一点提示，也不在贵的时候把模型叫起来做整理。
  if (quietRanges === null && inQuietHours(now)) return null

  // 这次空闲之后已经整理过 → 不重复提示。
  try {
    const win = store.getWindow(sid)
    const lastDream = win && Number.isFinite(win.last_dream_time) ? win.last_dream_time : null
    if (lastDream !== null && lastDream >= prevActive) return null
    const lastPrompt = store.getDreamMeta(`auto_prompt:${sid}`)
    if (lastPrompt !== null && now - lastPrompt < cooldownMs) return null
  } catch {
    return null
  }

  const seen = Math.max(0, Number(options?.seenCount) || 0)
  const text = [
    '[papilio-dream] 记忆整理窗口已到',
    `本会话空闲 ${idleLabel(idleMs)}，之后有新活动未整理${seen > 0 ? `，本窗口写过/查阅过 ${seen} 条` : ''}。`,
    '想做就调用 memory_dream 整理（去重合并、补关键词、标记过时）；不想做就直接忽略本条，照当前任务继续。',
  ].join('\n')

  return { text, reason: 'idle', idleMs }
}

/** 标记已提示（判定与写入分开，避免"判断通过但注入失败"也吃掉一天额度）。 */
export function markDreamPrompted(store, sid, now = Date.now()) {
  try {
    store.setDreamMeta(`auto_prompt:${sid}`, now)
  } catch {
    /* ignore */
  }
}



function headerCwd(session) {
  const h = session && session.header
  const raw = h && typeof h === 'object' ? h.cwd : session && session.cwd
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

/**
 * 会话列表的 dream 状态（月牙图标的数据面）。
 *
 * dreamed  = 整理过（last_dream_time 非空）且之后没有新活动（last_event_time <= last_dream_time）
 * dreaming = 存在未过期的整理租约（dream_progress_at 在 DREAM_LEASE_MS 内）
 *
 * 按 cwd 去重打开记忆库；没有记忆库的工作区直接跳过（绝不新建空库）；单库损坏只跳过该库。
 */
export function collectDreamStates(sessions, dir = '.dsh-meow', now = Date.now()) {
  const dreamed = []
  const dreaming = []
  const opened = new Set()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const cwd = headerCwd(session)
    if (cwd === undefined || opened.has(cwd)) continue
    opened.add(cwd)
    if (!existsSync(memoryDbPath(cwd, dir))) continue
    try {
      const store = getStore(cwd, dir)
      for (const win of store.listWindows()) {
        const progress = Number.isFinite(win.dream_progress_at) ? win.dream_progress_at : 0
        const leased = progress > 0 && now - progress <= DREAM_LEASE_MS
        if (leased) {
          dreaming.push(win.session_id)
        } else if (Number.isFinite(win.last_dream_time) && (win.last_event_time ?? 0) <= win.last_dream_time) {
          dreamed.push(win.session_id)
        }
      }
    } catch {
      /* 单工作区库损坏：跳过该工作区，图标降级 */
    }
  }
  return { dreamed, dreaming }
}
