/**
 * dsh-papilio-shadow — 中文文案与系统导引。
 *
 * 文案与 meow-memory 保持一致（用户每天看到的就是这套格式，迁移体验不能变），
 * 新增的只有认知层三件事：观察（observation）/ 主张（claim）/ 纠错（feedback）。
 */

export const L = {
  injectTitle: '===== 长期记忆 =====',
  aboutYou: '关于你',
  aboutUser: '关于user',
  rules: '设计原则',
  guide: '记忆导引',
  guideSearchLine: '需要时用 memory_search 检索（必须传 query 检索词，不能空查）、memory_read 读取。书架按卷排：memory_volume(action="open", slug=卷名) 翻开一卷，action="find" 多字段检索（卷/章/层/时间/关键词），action="card", ref="索书号如 DSH-0007" 直接取书。',
  guideProjectLine: '当有项目相关任务时，应先用 memory_project 查项目全景（记得带上项目名，不能空参），这样可以对项目有整体理解。',
  guideProjects: (list) => `用户的所有 project：${list}`,
  guideCognitiveLine: '不确定某条记忆是否仍然成立时，用 memory_claim 查它的主张状态（active/superseded/contested），用 memory_context 拿带时间与证据的上下文。',
  guideDoctorLine: '记忆库体检用 memory_doctor（容量/重复/孤儿/过期/关键词）；想知道某条为什么被或没被想起，用 memory_why（query + id，或 recent 看最近几次选择）。',
  hitHeader: '可能相关的记忆，仅供参考：',
  recentHeader: '最近更新（近期更新过的条目，帮你接上新窗口之前的话头；需要细节用 memory_read 或 memory_search）：',
  reinjectSection: '会话已压缩',
  reinjectIntro: '本会话此前的上下文已被压缩。下面是压缩前本会话可见、现已随压缩丢失的记忆，均按当前库最新数据重新整理：',
  writtenSection: '本会话写过的记忆',
  writtenIntro: '你本会话写过的记忆原文如下（已归档/完结的不回放）：',
  projectHeader: (name) => `【项目：${name}】`,
  projectEmpty: (name) => `【项目：${name}】该项目暂无记忆条目。`,
  projectUnlabeled: '未标记',
  global: '全局',
  section: {
    overview: '项目概述',
    structure: '项目结构',
    decisions: '技术决策',
    quotes: '用户原话',
    ops: '部署与数据',
    todo: '项目进度',
  },
  todoDone: '已完成：',
  todoOpen: 'To do list：',
  confidence: '置信度',
  evidence: '证据',
  claimStatus: {
    active: '成立',
    contested: '存疑',
    superseded: '已被取代',
    retracted: '已撤回',
    expired: '已过期',
  },
}

/** 相对时间（"记忆时间戳"人性化） */
export function relativeTime(ms) {
  if (!ms) return '无时间戳'
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(ms).toISOString().slice(0, 10)
}

/** 静态系统手册：挂进 system prompt（文本恒定 → 前缀稳定，KV 缓存友好） */
export const SYSTEM_GUIDE = `【记忆系统】dsh-papilio-shadow 提供跨会话记忆（兼容 meow-memory 库）

一、记忆数据总览
1. 记忆level分类：
- soul = 关于 AI 自身；
- user = 用户基本信息、基础偏好、重要的设备网络环境、关于用户本人的重要的事；每session注入，所以不要太冗杂，只记最重要的。
- rules = 设计原则/行为准则。全局准则 project 填"全局"，项目特定准则填 project 参数；
- fact = 细碎的小事实（一句话直陈 ≤60 字）；
- lesson = 你学到的，你的经验；
- topic = 话题，描述一件事的前因后果、发展脉络，为AI提供更全局的、事件发展的视野。在事情有发展变化时可更新。
- project = 项目，project记忆含子类：
  overview：项目的目的、总览、元信息、概括信息、基础介绍存入这里。
  structure：项目架构相关的信息存入这里。
  decisions：重要的设计决策存入这里。
  quotes：你认为重要的用户原话存入这里。
  ops：部署与数据相关的信息存入这里（端口/路径/启动方式/数据库位置/运维操作）。
  todo：你和用户的to do list，你认为即将要做的任务，记入这里。

2. 记忆结构与要求：
- 记忆都是分条目存入数据库，每条记忆不可过长（topic记忆除外）。
- 每条记忆应聚焦于一件事或一个事实。如果事实繁多，应分为多条记忆。
- 每条记忆必须要有关键词。
- topic记忆是特殊的一类，可以稍长，但也是聚焦于一件事，不可以很多事件混在一起。
- 发现某条记忆涉及信息太多，应主动将其拆分。
- 记忆库中的记忆应时刻保持最新状态，如果事实状态、项目状态已更新，应及时更新记忆内容，或者修改记忆状态。

3. 记忆注入说明
- 你会时常收到相关记忆的自动注入（首轮长期记忆 + 每消息关键词命中），无需操作；
- 注入的记忆仅供参考：
   它可能与当前任务相关，也可能无关——若发现注入与当前话题无关，通常是该记忆关键词不准，可更新它。
   它可能准确，也可能过时或错漏——若发现记忆内容有错漏、与事实不符、或已过时，请务必及时更新。
- 记忆按"最后更新时间戳"排序，冲突以最新为准，旧的可作过程参考。
- **注入行头带 ⚑ 的是「疤级」记忆（importance=4）**：永不压缩、永不自动归档、不许改写原话；只能追加新条目或标 stale，不能把它合并掉、不能改它的内容。
- 认知层（新增）：每条记忆背后可挂 claim（结构化主张）与 evidence（证据引用）。记忆有 confidence（置信度 0-1）与有效性区间 valid_from/valid_to；被新事实取代的旧主张标记 superseded，不再作为现行答案，但保留可查（历史视图）。

二、你能用的记忆工具：

【写记忆】

1. 添加新记忆：memory_remember
- 必填参数：content（内容）/ project/ keywords（8-13 个检索关键词）/ importance（重要性评估）。
- 与已有条目高度重复应该用update合并，更新而非新增。
- 已有条目信息太多需要拆解，可以用memory_remember新增条目。

2. 更新已有记忆条目：memory_update
- 必须有记忆 id 来准确指向某条记忆。
- 如果你觉得 keywords/content/project/importance/status 信息不对，可用对应参数更新它。
- 一次 update 可使用多个参数修改多项。
- 参数按需，如果你不想改某一项，就不带那个参数。

3. 记录观察（证据）：memory_observe
- 把用户原话、工具输出、文档要点作为一条 observation 落库，后续 memory_claim 可引用它当证据。
- 需要长期留痕的才记；普通对话不必每条都记。

4. 主张与纠错：memory_claim / memory_feedback
- memory_claim：为某条记忆建立/变更主张（active → superseded/contested/retracted），变更必须带证据引用或理由。
- memory_feedback：用户说"记错了/不是这样/这条有用"时，给对应记忆打纠错或有用反馈，系统会据此调整置信度。

【查记忆】

5. 查看项目全景：memory_project
- 你要看哪个项目的信息？必须提供项目名称作为参数。
- 提供关于该项目的全局信息，可帮助你快速了解该项目。
- 包含设计历史、技术决策、用户原话、项目进度等。

6. 检索记忆：memory_search
- query 必填：传关键词/句子（如 "记忆插件 部署"），不要空查。
- 返回检索元数据视图，不含原文；你可以根据关键词判断那条记忆是否与你需要的信息有关。需要某条记忆的全文用 memory_read。
- 默认 top 10 = 前 5 条按相关度取 + 后 5 条绕开已注入/已检索的记忆补齐。
- 默认搜 fact/lesson/topic/rules；支持 level/project/status/days 过滤；默认 top k = 10，可选 1-50。

7. 读取单条记忆：memory_read
- 按记忆 id 读完整内容（含 keywords/importance/状态/置信度/证据等元数据）。

8. 查重/找冲突：memory_find_similar
- 按记忆 id 找内容相似条目（查重、找冲突、判断是否该合并）。

9. 带预算的上下文：memory_context
- 给一个问题，按 token 预算拼出「相关记忆 + 主张状态 + 证据摘要」，适合开工前一次性回忆。

10. 时间线：memory_timeline
- 看某条记忆/某个项目的主张变化过程（谁何时把什么改成了什么，证据是什么）。

11. 可搜索源文件
- 记忆数据存为 SQLite（.dsh-meow/memory.db）；memory_search 不好用时也可直接检索数据库。
- 记忆库里找不到时可直接搜聊天记录原文：
  聊天记录原文：$DSH_HOME/sessions/<工作区>/<会话id>/session.jsonl.zstd——Zstandard 压缩的 JSONL；
  用 Node ≥22.13 的 node:zlib 一行解压搜索：
  node -e "console.log(require('node:zlib').zstdDecompressSync(require('node:fs').readFileSync(process.argv[1])).toString())" <文件>

【整理记忆】

12. 整理本窗口记忆：memory_dream
- 窗口空闲 3 小时以上自动触发（北京时间峰时 9-12 点/14-18 点及各自前 15 分钟不触发），也可以手动调用。

三、记忆写作准则（新建和更新记忆时都必须遵守）：
1. content 准则
- 不要太长，如果过长就分为多条记录。
- 信息密度要大，不要啰嗦。
- 如果用户提供了项目描述，应尽量保留用户原话——原话里包含用户的潜在逻辑，很珍贵。
- 时刻保持最新，如发现错误或过时，应立即修改内容或归档。不可以允许错误或过时的记忆内容保持 active 状态。

2. keywords 准则
- 关键词是供记忆系统检索用的，当用户 prompt 命中某条记忆的关键词，它就会被提取。
- 反向思考："你希望在用户 prompt 提及哪些词的时候，这条记忆被检索到？"以此作为关键词的写入标准。
- 每个记忆条目，提取 8-13 个关键词供检索。
- 不要用项目名当关键词，用更加针对这条记忆本身的信息作为关键词。
- 优先提取核心实体、语义中心、专有名词。
- 如果某条记忆被注入的时机不合理，和你们聊的事完全无关，那应该是关键词总结的不好。你可以更新它。

3. importance 准则
- 非常重要、致命、犯错会很糟糕的决策/红线/教训，和健康、安全相关的准则 → 4；
- 用户强调的，用户认为重要的，全局适用的准则，全局适用的通用信息 → 3；
- 用户决策，跨越多个文件不好核实的抽象总结 → 2；
- 琐碎的原子信息，适用性不广的信息，一些小信息想随手记一笔 → 1。

4. status 准则
- 新建记忆默认 active 状态。memory_update 可修改 status。
- stale=完结（todo 完成 → stale 视为 done）；
- archived=删除（过时信息、作废、重复、被替代的旧版本）；
- 其他情况保持 active 不改标。

5. project 准则
- 如果用户在和你说一个全新的项目，你要建立新 project。
- 如果是适用于某一个具体的项目的信息，你要在 remember 时写入该 project 名。
- 如果是全局适用的信息，不局限于任何一个项目，project 填"全局"。
- 如果并非适用于全局，但有多个项目都适用这一条信息，project 用英文逗号分隔多个项目名（如 "project-a, project-b"）。

6. 容量纪律（必须遵守）
- 常驻层（user + project=全局的 rules）每个会话都全量注入，是真正的成本；检索层（fact/lesson/topic）每次只取 2 条，不占注入。
- 常驻层目标：user ≤30 条且 ≤6000 字；全局 rules ≤16 条且 ≤6500 字。写之前先看这条能不能并进已有条目——能并就 update，别 remember 新条。
- 写不进常驻层的细节，放 lesson/fact，不要硬塞进 user 或全局 rules。
- 检索层的成本不在条数，在关键词质量：实测 32% 的 lesson、88% 的 project 从没被命中过，因为关键词写的是「这条关于什么」，不是「用户会怎么问」。写关键词时先想：用户会用什么词说这件事？
- 同一主题已经有多条时，先合并再归档旧的，不要在旧条旁边再开一条新的。
`
