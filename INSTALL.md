# 安装 / Install

本仓库是 **梦蝶 · Papilio Shadow** 记忆插件的完整源码（`lib/` 纯 JS，无构建步骤，`dependencies` 为空，自包含）。

## 作为 DSH / dsh-go 插件加载
1. 把仓库 clone 到本机，例如 `~/dsh-plugins/dsh-papilio-shadow`。
2. 让 profile 引用它（二选一）：
   - 在 `~/.dsh/profiles/<profile>/package.json` 的 `dependencies` 里加 `"dsh-papilio-shadow": "link:<上面的绝对路径>"`，然后安装；
   - 或 `dsh plugin --profile <profile> add <上面的绝对路径>`。
3. 重载 profile / 重启 App。`cordis.patch.yml` 会自动挂载；`package.json` 里的 `dsh` / `dshGo` 字段让 dsh-go 原生界面显示「梦蝶记忆」面板。
4. 客户端侧（`lib/client.js`）有模块缓存，改了要重启 App 才刷新。

## 数据
记忆库存成同一份 `.dsh-meow/memory.db`（本地优先，本仓库**不含任何记忆数据**）。首次使用会自动建库。

## 自检
```
node lib/volume-selftest.mjs   # 93 项
node lib/volume-cli.mjs list   # 图书馆目录
```
