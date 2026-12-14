# 梦蝶 · Papilio Shadow　<sub>`dsh-papilio-shadow`</sub>

> 本地优先的 AI 记忆插件（DeepSeek Harness / dsh-go）：七层记忆 + 认知层，检索与注入用 **Papilio 公式**（鲜活度 / 事件时间 / 三车道 / 纠正惩罚 / 硬预算 / 短指令静默 / 证据闸门 / 疤级保护）。同一份 `.dsh-meow/memory.db`，兼容 meow-memory。

![license](https://img.shields.io/badge/license-MIT-blue) ![type](https://img.shields.io/badge/type-ESM-brightgreen) ![deps](https://img.shields.io/badge/dependencies-0-success) ![tools](https://img.shields.io/badge/memory__tools-22-9cf)

## ✨ 特性速览

- **七层记忆 + 认知层**：soul / user / rules / project / fact / lesson / topic，外加主张(claim)、证据(evidence)、置信度、有效性区间。
- **Papilio 检索**：不是纯 BM25——鲜活度、事件时间、三车道（保底/常规/公平）、纠正惩罚、真人话加权、1200 字硬预算整条丢不截断、短指令静默、证据闸门、疤级记忆（importance=4）永不压缩不改原话。
- **图书馆**：卷（书架分区）/ 章（季度）/ 索书号 `CODE-0000` / 写入即编目 / OPAC 多字段检索 / 书目卡 / 主题词索引 / 参见卡 / 待编目 / 推荐架 / 馆藏统计。
- **22 个 `memory_*` 工具**：读写、图书馆、认知层、维护、图与织网、自我认知。
- **本地优先**：同一份 `.dsh-meow/memory.db`，零 ALTER 旧表；兼容 meow-memory 库。
- **零依赖**：`dependencies` 为空，纯 ESM，无构建步骤，clone 即用。

## 🚀 安装

见 [INSTALL.md](./INSTALL.md)。简述：clone 到本机 → 让 profile 用 `link:` 引用（或 `dsh plugin --profile <p> add <路径>`）→ 重载 profile / 重启 App，`cordis.patch.yml` 会自动挂载；`package.json` 的 `dsh` / `dshGo` 字段让 dsh-go 原生界面显示「梦蝶记忆」面板。

## ⚡ 快速开始

装好并重载后，在对话里直接用工具：

```
memory_remember(content, project, importance, keywords)   # 写一条记忆（写入即编目、分索书号、挂卷）
memory_search(query)                                       # 检索（带书架位置：索书号 + 卷 + 章）
memory_volume(action="list")                               # 书目架目录
memory_volume(action="card", ref="DSH-0007")               # 按索书号取书目卡
memory_doctor()                                            # 体检：容量/重复/孤儿/过期/关键词
memory_timeline(project="my-project")                      # 主张变化时间线
```

## 装在哪 / 库在哪

> 下表是作者本机示例路径，按你自己的 `DSH_HOME` 调整；记忆库统一落在 `$DSH_HOME/.dsh-meow/memory.db`（或工作区里的同名目录）。

| 项 | 路径 |
|---|---|
| 插件 | `~/.dsh/profiles/<profile>/node_modules/dsh-papilio-shadow/` |
| 记忆库（唯一真源） | `$DSH_HOME/.dsh-meow/memory.db` |
| 备份 | 建议自行定期导出（`memory-homes` 等） |

---

## 一、图书馆（卷 / 章 / 索书号）

| 图书馆里 | 这边叫什么 | 怎么用 |
|---|---|---|
| 书架分区 | **卷**（按主题域：project 为主，另有 本我 / user / 规矩 / 年度散记） | `memory_volume list` |
| 登记年 | 卷的 `year` | 目录行首 |
| 书脊那一行 | 卷的 `title`（**人写**，写定后 `title_locked=1`，扫描永不覆盖） | 目录行 |
| 分类法 / 索书号 | **`CODE-0000`**（如 `DSH-0007`），每条记忆一个，唯一、不重排、删书不回收号 | `card DSH-0007` |
| 排架时序 | **章** = 登记季度 `YYYY-Qn`（按 `created_at`） | `open` 里的章分组 |
| 编目（新书上架） | `ensureCatalog()`：**写入即编目**，不等扫描 | `memory_remember` 自动 |
| 卡片目录 / OPAC | `findBooks()`：卷 / 章 / 层 / 状态 / 时间 / 关键词 六字段可组合 | `find --kw 重启 --since 7` |
| 书目卡 | `cardOf()`：按索书号或 id 取一条的完整卡片（含主张/证据/关系） | `card DSH-0007` |
| 主题词表 | `indexByKeyword()`：按 keywords 反查书 + 落在哪些卷 | `kw 热重载` |
| 参见卡 | `relatedVolumes()`：同批项目 + 关键词 IDF + 同期季度三信号加权 | `related papilio` |
| 同期表 | `sameQuarter()`：这一季别的卷也在动什么 | `open` 末尾自动带 |
| 馆藏统计 | `statVolumes()`：卷数 / 珍本(imp≥4) / 注销(archived) / 待编目 / 空卷 | `stat` |
| 待编目区 | `pendingBooks()`：还没上架的单独列出来 | `pending` |
| 推荐架 | `hotBooks()`：按被翻次数排 | `hot` |
| 剔旧（注销） | `status=archived`，仍可 `find --status archived` 查到 | — |

**数据表**（都加在 memory.db，零 ALTER 旧表）：
- `papilio_volume`：卷（slug / year / title / note / code / scope_kind / title_locked / stat_json）
- `papilio_volume_map`：记忆↔卷（memory_id / level / volume_id / chapter / **call_no** / assigned_by）

一条记忆**只挂一卷**；跨项目条目取第一个项目名，其余进 `stat_json.extras`。手工归属（`assigned_by='manual'`）扫描永不覆盖。

---

## 二、默认同步（四道闸）

不需要人盯着，记忆写入即自动归架。

| 闸 | 触发 | 做什么 |
|---|---|---|
| 写入即编目 | `memory_remember` | 当场分索书号、挂卷 |
| 更新即同步 | `memory_update` | 改 project 自动换卷；改 status 重算该卷统计；manual 归属不动 |
| 首轮对账 | 每次会话首轮注入（6 小时节流，异步不挡注入） | `quickPending()` 一条 SQL → 有待编目才 `planScan+applyScan` |
| 手动 | `memory_volume(action="sync")` | 强制对一次账 |

另：`memory_tidy` 归档/合并后、`memory_volume(assign)` 归卷后，都会重算受影响卷的统计。

---

## 三、工具（22 个 `memory_*`）

| 组 | 工具 |
|---|---|
| 读写 | `memory_remember` `memory_update` `memory_read` `memory_search` `memory_find_similar` |
| 图书馆 | **`memory_volume`**（list/open/find/card/related/pending/sync/scan/stat/backfill/assign/retitle/new） |
| 项目与总览 | `memory_project` `memory_home` `memory_context` |
| 认知层 | `memory_observe` `memory_claim` `memory_feedback` `memory_timeline` `memory_why` |
| 维护 | `memory_doctor` `memory_tidy` `memory_import` `memory_dream` |
| 图与织网 | `memory_rel` `memory_star` `memory_weave` |
| 自我认知 | `memory_self` |

`memory_search` / `memory_read` 的输出**带书架位置**（索书号 + 卷 + 章）——查到书就知道在哪一排。

---

## 四、注入与预算

- **常驻**：`soul` + `self_model` + `user` + 全局 `rules`（importance≥2）
- **藏书目录**：活跃 Top 8 卷，一句话认卷，≤620 字（不是全量目录，全量走 `memory_volume list`）
- **最近更新**：首轮附最近 48 小时更新的 topic/lesson/fact（≤6 行 / ≤900 字）
- **命中注入**：三车道（保底/常规/公平），硬预算 1200 字，整条丢不截断
- **短指令静默**：`query<6 字 且 maxKwHits≤1` 不注入

---

## 五、版本区分

| 端 | 插件 | 差异 |
|---|---|---|
| **shadow / lite（本仓库）** | 纯工具集 | 无后台整理调度、无向量检索，轻量自包含 |
| shadow-premium | 扩展版 | 多 `scheduler` / `vectors` / premium 评分 |

两者可共用同一份库（需自行做同步策略）。本仓库为 lite 版，零依赖、即装即用。

---

## 六、与 mnemosyne-local 的差异

| 项 | mnemosyne-local | papilio |
|---|---|---|
| 命中排序 | BM25 × 近期 × importance | bm25 × 鲜活度 × 覆盖 × 纠正惩罚 × 真人话 × 证据闸门 |
| 注入条数 | 固定 top2 | 三车道 + `hitTopK=3` |
| 预算 | 无 | 1200 字硬预算，整条丢不截断 |
| 事件时间 | 只写更新时间 | `（发生在 3 天前）`，observation.occurred_at 优先 |
| 纠正惩罚 | 无 | corrected / feedback / claim 三级 |
| 数据 | 同库同表 | **同库同表，零迁移** |

---

## 七、检索与评分 / 证据闸门 / 疤级保护

- 评分公式、三车道、参数默认值见源码 `lib/scoring.js` / `lib/dynamics.js`；
- **证据闸门（evid）**：无证据的高置信主张降权；疤级记忆（importance=4）永不压缩、不改原话；
- **短指令静默**：闲聊靠会话上下文，不靠记忆库。

---

## 八、已知坑

- **Android 上 `process.execPath` 是 linker64**：spawn 它跑 `.mjs` 报 `bad ELF magic`。用 `process.argv0`。
- **索书号 4 位限制**：单卷超 9999 条会变 5 位，取值正则已放宽到 `\d{4,}`；唯一索引防撞号，撞了自动后挪重试。
- **CLI 位置参数**：只列布尔开关（`--json --brief --full --apply --help`），其余一律视为带值。
- **扫描不许写 `note`**、不许覆盖 `title_locked=1`；`ensureVolumeRow` 每条 UPDATE 必须先比差异（否则幂等判据永远非 0）。

---

## 九、验证记录（开发期）

- 自检项全绿；真库 31 卷 / 2400+ 条 100% 挂卷、0 无主、0 空卷；幂等连跑 0 变更。
- `open` ~18ms / `stat` ~7ms / `catalog` ~2ms / `find` 数百命中 ~30ms 量级。
- 端到端：写入→分索书号→改项目→自动换卷→归档→位置保留；对账 0 待编目。

---

MIT License · by CODIGSALA
