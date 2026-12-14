/**
 * dsh-papilio-shadow-premium — P3 向量检索（可选，默认关闭）。
 *
 * 红线（README-PC.md §4 P3）：
 *   - 用户对 API 花费敏感 → 只允许**本地**端点（Ollama / LM Studio / 任意本机
 *     OpenAI 兼容服务），非回环地址一律拒绝，绝不静默调用外部付费 API。
 *   - 默认关闭；开启后只做「BM25 与向量的 RRF 融合重排」，不改 Papilio 评分公式，
 *     也不新增车道，最坏情况只是排序抖动。
 *   - embedding 落 vector_cache 表（按模型区分），检索时同步读，网络调用只在
 *     预热（fire-and-forget）与 query 编码时发生，且都有超时。
 */

export const VECTOR_DEFAULTS = {
  enabled: false,
  endpoint: '',
  model: '',
  timeoutMs: 4000,
  /** 每次查询最多给多少候选做向量预热/打分 */
  maxCandidates: 200,
  /** RRF 常数 */
  rrfK: 60,
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0'])

/** 端点是否为本机回环（成本红线：非本地不启用）。 */
export function isLocalEndpoint(endpoint) {
  try {
    const url = new URL(String(endpoint))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return LOCAL_HOSTS.has(url.hostname)
  } catch {
    return false
  }
}

/** 建缓存表（幂等）。 */
export function ensureVectorSchema(db) {
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS vector_cache (
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vec BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    )`)
    return true
  } catch {
    return false
  }
}

export function vecToBuffer(vec) {
  const f = new Float32Array(vec)
  return Buffer.from(f.buffer.slice(0))
}

export function bufferToVec(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  return new Float32Array(copy)
}

export function cosine(a, b) {
  if (!a || !b) return 0
  const n = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

/**
 * 调本地端点取一条文本的 embedding。
 * 支持两种常见形态：
 *   - OpenAI 兼容：POST <endpoint>  { model, input }            → data[0].embedding
 *   - Ollama：      POST <endpoint>  { model, prompt }           → embedding
 * 失败/超时返回 null（调用方静默降级，绝不影响注入）。
 */
export async function embedText(text, options = {}) {
  const endpoint = String(options.endpoint ?? '')
  if (!endpoint || !text) return null
  if (!isLocalEndpoint(endpoint)) return null
  const model = String(options.model ?? '')
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : VECTOR_DEFAULTS.timeoutMs
  const isOllama = /\/api\/embeddings$/i.test(endpoint)
  const body = isOllama ? { model, prompt: String(text) } : { model, input: String(text) }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs))
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) return null
    const data = await response.json()
    const embedding = isOllama ? data?.embedding : (data?.data?.[0]?.embedding ?? data?.embedding)
    if (!Array.isArray(embedding) || embedding.length === 0) return null
    return embedding.map(Number)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 读整表缓存（同步，检索热路径用）。 */
export function loadVectorCache(store, model) {
  const map = new Map()
  try {
    const rows = store.db.prepare('SELECT id, vec FROM vector_cache WHERE model = ?').all(String(model ?? ''))
    for (const row of rows) {
      try { map.set(row.id, bufferToVec(row.vec)) } catch { /* 单条坏向量跳过 */ }
    }
  } catch { /* 老库无表 / 未开启 */ }
  return map
}

export function saveVector(store, id, vec, model, now = Date.now()) {
  try {
    store.db.prepare(
      'INSERT INTO vector_cache (id, model, dim, vec, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vec = excluded.vec, updated_at = excluded.updated_at',
    ).run(String(id), String(model), vec.length, vecToBuffer(vec), now)
    return true
  } catch {
    return false
  }
}

export function vectorCount(store, model) {
  try {
    return store.db.prepare('SELECT COUNT(*) AS n FROM vector_cache WHERE model = ?').get(String(model ?? ''))?.n ?? 0
  } catch {
    return 0
  }
}

/**
 * RRF 融合：只对「已被 BM25 召回」的条目重排（不新增车道、不改评分公式）。
 * score = 1/(k+bm25Rank) + 1/(k+vecRank)，然后按该分降序。
 */
export function applyVectorRrf(ranked, vecScores, { k = VECTOR_DEFAULTS.rrfK } = {}) {
  if (!Array.isArray(ranked) || ranked.length < 2 || !vecScores || vecScores.size === 0) return ranked
  const vecSorted = [...vecScores.entries()].sort((a, b) => b[1] - a[1])
  const vecRank = new Map(vecSorted.map(([id], i) => [id, i]))
  const scored = ranked.map((item, i) => {
    const id = item.doc.id
    const vr = vecRank.get(id)
    const rrf = 1 / (k + i + 1) + (vr === undefined ? 0 : 1 / (k + vr + 1))
    return { item, rrf, hasVec: vr !== undefined }
  })
  scored.sort((a, b) => {
    if (b.rrf !== a.rrf) return b.rrf - a.rrf
    return (b.item.score ?? 0) - (a.item.score ?? 0)
  })
  return scored.map((s) => s.item)
}

/**
 * 后台预热：给候选记忆补齐缺失的 embedding（fire-and-forget，串行限流）。
 * 不阻塞注入；写库失败静默。
 */
export async function preheatVectors(store, docs, options = {}) {
  const endpoint = String(options.endpoint ?? '')
  const model = String(options.model ?? '')
  if (!endpoint || !model || !isLocalEndpoint(endpoint)) return { added: 0, skipped: 0 }
  const limit = Number.isFinite(options.maxCandidates) ? options.maxCandidates : VECTOR_DEFAULTS.maxCandidates
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : VECTOR_DEFAULTS.timeoutMs
  const cache = loadVectorCache(store, model)
  let added = 0
  let skipped = 0
  let budget = limit
  for (const doc of docs) {
    if (budget <= 0) break
    if (cache.has(doc.doc.id)) continue
    const text = `${doc.doc.row.title ?? ''}\n${doc.doc.row.content ?? ''}`.trim()
    if (!text) { skipped += 1; continue }
    const vec = await embedText(text, { endpoint, model, timeoutMs })
    if (!vec) { skipped += 1; continue }
    if (saveVector(store, doc.doc.id, vec, model)) {
      cache.set(doc.doc.id, vec)
      added += 1
      budget -= 1
    } else {
      skipped += 1
    }
  }
  return { added, skipped }
}
