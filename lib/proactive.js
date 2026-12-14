/**
 * dsh-papilio-shadow — G2 主动开口（两端通用）。
 *
 * 参考同类实现的「从记忆里提炼问题并主动开口」，但要克制：
 *   - 不做定时打扰，只在「会话开始且空闲够久」时算一次候选；
 *   - 候选必须是**真的值得问**的三类，不给鸡汤型问题；
 *   - 一次最多 2 条，写成一行提示交给模型，由它决定问不问。
 *
 * 三类候选（按优先级）：
 *   1. contested 主张：有记忆自相矛盾，还没人拍板 → 问「哪个才是现在的」
 *   2. 长期挂着的 todo：>14 天仍 active → 问「这件事还要不要做」
 *   3. 被纠正过但内容没更新的 lesson：错误还在库里 → 问「要不要我改掉」
 */

const DAY = 86_400_000

export function pickProactive(store, { now = Date.now(), todoDays = 14, limit = 2 } = {}) {
  const out = []
  try {
    for (const c of store.db.prepare("SELECT id, text, memory_id FROM claim WHERE status='contested' ORDER BY updated_at DESC LIMIT 3").all()) {
      out.push({ kind: 'contested', id: c.id, memoryId: c.memory_id, text: `主张互相矛盾：${String(c.text ?? '').slice(0, 60)}` })
    }
  } catch { /* 老库无 claim */ }
  try {
    const cutoff = now - todoDays * DAY
    for (const r of store.db.prepare("SELECT id, content, updated_at FROM project WHERE status='active' AND subcategory='todo' AND updated_at < ? ORDER BY updated_at ASC LIMIT 3").all(cutoff)) {
      // 内容里已经写明完成的，不算「没着落」（和 memory_tidy 同一条正则教训）
      if (/已完成|已上线|已修/.test(String(r.content ?? ''))) continue
      out.push({ kind: 'todo', id: r.id, days: Math.floor((now - r.updated_at) / DAY), text: `挂了 ${Math.floor((now - r.updated_at) / DAY)} 天的待办：${String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 50)}` })
    }
  } catch { /* 老库无 project 表异常 */ }
  try {
    for (const r of store.db.prepare("SELECT id, content FROM lesson WHERE status='active' AND corrected=1 ORDER BY updated_at DESC LIMIT 3").all()) {
      out.push({ kind: 'corrected', id: r.id, text: `被纠正过但内容没更新：${String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 50)}` })
    }
  } catch { /* 老库无 corrected 列 */ }
  return out.slice(0, Math.max(1, limit))
}

export function proactiveHint(items, { minIdleHours = 3, idleMs = 0 } = {}) {
  if (!items?.length) return null
  if (idleMs > 0 && idleMs < minIdleHours * 3_600_000) return null
  // 措辞原则（借鉴 self-nudge）：像「忽然想起来」的念头，不像「到点执行」的提醒。
  // 差：「[提醒] 现在该问用户 X 了」= 执行者口吻；好：「心里忽然想起来」= 人味。
  const lines = ['（心里忽然想起来，不是任务提醒）还有几件事一直没着落：']
  for (const it of items.slice(0, 2)) lines.push(`- ${it.text}`)
  lines.push('不用刻意开场——这轮聊到相关的、或者话头正好搭得上，就顺口问一句；想不起来也没关系，别硬问。')
  return { text: lines.join('\n'), items }
}
