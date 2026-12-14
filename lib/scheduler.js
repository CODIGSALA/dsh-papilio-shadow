/**
 * dsh-papilio-shadow-premium — 后台整理（premium 增量）。
 *
 * lite 的整理是手动的（memory_tidy 默认 dry-run）。PC 端 DSH 常年开着、
 * 库也更大，于是把「确定性整理」变成后台定期任务。**默认只建议不落库**：
 *
 *   mode = 'off'     完全不跑
 *   mode = 'suggest' 只算计划，把结论写进 kv（下一次 dream 提示 / memory_doctor 能看到）
 *   mode = 'apply'   真正执行 planTidy 里**低风险**的部分：
 *                      · 过期（valid_to 已过）→ archived
 *                      · 几乎确定重复（≥0.86）→ 合并归档
 *                      · 重复条目合并（保留较新的一条，旧条目标 archived + supersedes 边）
 *                    不自动改 todo 状态（正则会把"待办里提到完成"误判，交人工）、
 *                    不做低重要度静默归档
 *
 * 触发条件（全部满足才跑）：
 *   1. 距上次检查 ≥ checkIntervalHours（默认 6h）
 *   2. 当前不在「刚有用户活动」的 5 分钟内（不抢首 token）
 *   3. 今日尚未执行过（kv: scheduler.lastRunDay）
 *
 * 开销：planTidy 是一次全表扫描 + O(n²) 相似度只在候选集内，1600 条约 40ms。
 */

import { planTidy, applyTidy } from './tidy.js'

export const SCHEDULER_DEFAULTS = {
  mode: 'suggest',       // off | suggest | apply
  checkIntervalHours: 6,
  idleGuardMs: 5 * 60 * 1000,
  takeEffectHours: 24,   // apply 模式下同一天最多真改一次
}

const DAY = 86_400_000

function dayKey(now = Date.now()) {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 判断这次该不该跑；返回 { run: bool, reason } */
export function shouldRun(store, { now = Date.now(), lastActivityAt = 0, params = SCHEDULER_DEFAULTS } = {}) {
  const p = { ...SCHEDULER_DEFAULTS, ...params }
  if (p.mode === 'off') return { run: false, reason: 'mode=off' }
  const lastCheck = Number(store.getMeta?.('scheduler.lastCheckAt') ?? 0)
  if (now - lastCheck < p.checkIntervalHours * 3_600_000) return { run: false, reason: '未到检查间隔' }
  if (lastActivityAt && now - lastActivityAt < p.idleGuardMs) return { run: false, reason: '刚有用户活动' }
  const lastDay = store.getMeta?.('scheduler.lastRunDay') ?? ''
  if (lastDay === dayKey(now)) return { run: false, reason: '今天已跑过' }
  return { run: true, reason: 'ok' }
}

/**
 * 跑一次整理检查。
 * @returns {{mode:string, planned?:object, applied?:object, summary:string}}
 */
export function runScheduler(store, { now = Date.now(), params = SCHEDULER_DEFAULTS, audit = null } = {}) {
  const p = { ...SCHEDULER_DEFAULTS, ...params }
  const plan = planTidy(store, { now })
  const summary = summarize(plan)
  store.setMeta?.('scheduler.lastCheckAt', String(now))
  store.setMeta?.('scheduler.lastSummary', JSON.stringify({ at: now, mode: p.mode, ...summary }))

  if (p.mode !== 'apply') {
    store.setMeta?.('scheduler.lastPlan', JSON.stringify(summary))
    return { mode: p.mode, planned: summary, summary: `[suggest] ${sumText(summary)}` }
  }

  const lastRun = Number(store.getMeta?.('scheduler.lastApplyAt') ?? 0)
  if (now - lastRun < p.takeEffectHours * 3_600_000) {
    return { mode: p.mode, planned: summary, summary: `[apply] 距上次执行不足 ${p.takeEffectHours}h，本次只算不改` }
  }
  const applied = applyTidy(store, plan, { audit, now })
  store.setMeta?.('scheduler.lastApplyAt', String(now))
  store.setMeta?.('scheduler.lastRunDay', dayKey(now))
  try { store.logDream?.(`后台整理：${sumText(summary)}`, { plan: summary, applied }, 'scheduler') } catch { /* ignore */ }
  return { mode: p.mode, planned: summary, applied, summary: `[apply] ${sumText(summary)}` }
}

function summarize(plan) {
  const sm = plan?.summary ?? {}
  return {
    expired: sm.expired ?? plan?.expired?.length ?? 0,
    duplicates: sm.duplicates ?? plan?.duplicates?.length ?? 0,
    reportOnly: sm.reportOnly ?? plan?.reportOnly?.length ?? 0,
    silent: sm.silent ?? plan?.silent?.length ?? 0,
  }
}

function sumText(s) {
  return `过期 ${s.expired} / 确定重复 ${s.duplicates} / 只报告 ${s.reportOnly} / 静默候选 ${s.silent}`
}

/** 启动定时器（返回 dispose）。宿主退出 / 热重载时清掉。 */
export function startScheduler(store, { params = SCHEDULER_DEFAULTS, now = Date.now, logger = null, getLastActivity = null } = {}) {
  const p = { ...SCHEDULER_DEFAULTS, ...params }
  if (p.mode === 'off') return () => {}
  let timer = null
  let disposed = false
  const tick = () => {
    if (disposed) return
    try {
      const lastAct = typeof getLastActivity === 'function' ? getLastActivity() : 0
      const gate = shouldRun(store, { now: now(), lastActivityAt: lastAct, params: p })
      if (!gate.run) return
      const res = runScheduler(store, { now: now(), params: p })
      logger?.info?.(`[papilio-premium] 后台整理：${res.summary}`)
    } catch (e) {
      logger?.warn?.(`[papilio-premium] 后台整理失败（不影响对话）：${e?.message ?? e}`)
    }
  }
  // 启动后 3 分钟第一次（避开启动抖动），之后每 30 分钟 tick 一次（自身有间隔门）
  const first = setTimeout(tick, 3 * 60 * 1000)
  timer = setInterval(tick, 30 * 60 * 1000)
  return () => {
    disposed = true
    try { clearTimeout(first) } catch { /* ignore */ }
    try { clearInterval(timer) } catch { /* ignore */ }
  }
}
