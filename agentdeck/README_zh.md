<div align="center">

# AgentDeck

**以 Obsidian 为控制面、Markdown 原生落盘的本地多 Agent 工程协同工作台。**

[English](./README.md) · [简体中文](./README_zh.md) · [5 分钟快速上手](./docs/zh/01-quick-start.md) · [Tailscale 远端接入](./docs/zh/02-remote-tailscale.md) · [英文 Demo Vault](./docs/demo-vault/en/Dashboard.md) · [中文 Demo Vault](./docs/demo-vault/zh/工作台.md)

</div>

---

AgentDeck 把你的 **Obsidian** 仓库变成人类可读的工程控制面（**Deck Board**），背后由严谨的本地协调内核（**Deck Core**）与零公网 IP 加密中继网关（**Deck Relay**）驱动。你可以在手机或云端网页 AI 上梳理方案并远程下单，由本机的 `codex`、`claude`、`agy`（Antigravity CLI）、`dsh` 或任意自定义 CLI 在文件租约与回滚锚点保护下安全落地，所有过程与回执自动沉淀在本地纯 Markdown 任务卡中。

![AgentDeck 0.2 工作台](docs/assets/v020-hero.png)

Deck Office 提供插件工作台、关系图谱与像素办公室。Deck Core 可独立运行。

---

## 为什么需要 AgentDeck？

| 多终端直连 AI 时的常见痛点 | AgentDeck 的工程化解法 |
|---|---|
| **上下文碎片化，换个终端就失忆** | 围绕单张主任务卡（`断点摘要.md` / `Summary.md`）沉淀目标、进展与 `MAP.md` 共享上下文索引，换端接力不丢状态。 |
| **多个 Agent 并发改同一批文件互相覆盖** | **Deck Core** 强制先申请窄路径文件租约（`claim` / `heartbeat` / `release`），配合派单前门禁与 Git Worktree 隔离。 |
| **高危命令盲跑、改坏代码难回退** | 重型或有副作用命令先**暂存（Stage）**待人工确认；每次写派单自动生成**回滚锚点**（`deck rollback --dry-run` / `--apply`）。 |
| **被特定厂商或模型绑死** | `agents.yaml` / `agents.local.yaml` **完全模型中立**，零内置模型偏好，自由接入任意 CLI、别名、强度档位与额度快照。 |
| **想在云端网页远程控本机，又不敢开公网端口** | **Deck Relay**（`deck remote-mcp`）仅监听 `127.0.0.1`，通过 **Tailscale Serve/Funnel** + 内置 **OAuth 2.1 (PKCE)** 安全穿透。 |
| **协议头与长日志堆满笔记，阅读体验差** | `[DONE \| IMPLEMENTATION]` 等 Contract v1 回执头自动渲染为紧凑语义胶囊条 `.ad-receipt`，长回复与归档文本自动收入可折叠 `[!ad-reply]-` / `[!ad-attachment]-` 块。 |

---

## 系统全景架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-zh-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-zh-light.png">
  <img src="./docs/assets/architecture-zh-dark.png" alt="AgentDeck 系统架构图">
</picture>

1. **Deck Core（`.agentdeck/core/`）** — 本地 SQLite 任务台账、`deck` / `agentdeck` CLI、本地 MCP 服务、派单前门禁、并发文件租约、回滚锚点、隐私审计与 **SSH 只读算力节点探针**。
2. **Deck Relay（`deck remote-mcp`）** — 基于 Streamable HTTP + OAuth 2.1 的远端网关（`Web = Brain, Local = Hand`），通过 **Tailscale Serve/Funnel** 接入。
3. **Deck Board（Obsidian Vault）** — 纯 Markdown 任务卡、`工作台.md` / `Dashboard.md`、Obsidian Bases 表格（`任务索引.base` / `Tasks.base`）与 `agentdeck-visual.css`。
4. **Deck Office *（可选 HUD）*** — 只读 Obsidian 伴随插件，提供工位状态小人、实时输出尾部、额度仪表盘与 7 日遥测趋势图。

---

## v0.2.0 更新

### 插件工作台与推荐布局

工作台按项目组织当前任务，单独收纳静默项目。点击项目或状态数字即可筛选清单。**待开始**按卡片去重统计暂存命令，行内保留命令数量。独立的 `任务索引.base` 继续提供「按项目」和「全部台账」。

首次启用时，Deck Office 将文件列表放在左上，左下同组依次放置 **Agent 办公室、AgentDeck 局部图谱、遥测**。中央固定工作台，右侧栏折叠。已有工作区可从命令面板主动执行**恢复推荐布局**。

### 全局与局部关系图谱

全局图谱将项目主星及分支排在外围「其他任务」小行星带内。可按项目和日期筛选、拖动保存项目中心，单击任务星点就能打开对应卡片。

![六个项目星系与九十个外围其他任务节点](docs/assets/v020-global-graph.png)

局部图谱随当前笔记切换，复用全局坐标。望远镜聚光灯突出当前任务和邻近关系，可查看底部单行读数，也可切换整页清单。**在全局图谱中定位**会打开对应的全局节点。

![聚焦帧图迁移及相邻节点的局部图谱](docs/assets/v020-local-graph.png)

### Deck Office 与任务回执

像素办公室展示 Agent 的工位、会议和休息状态。打开详情可查看实时输出，并跳转当前任务卡。

![Deck Office 活跃工位与 Codex 实时输出](docs/assets/v020-office.png)

任务卡保留 Web 规划、受限范围的本机派单、Contract v1 回执和人工复核记录。示范卡包含待核准的回放命令及对应回滚锚点。截图全部取自虚构演示库。

![示范任务卡概览与关联脉络](docs/assets/v020-task-card.png)

![多 Agent 回执、暂存命令与回滚锚点](docs/assets/v020-task-history.png)

### 项目初始化与稳定性

`deck project init` 可注册工作区并建立项目枢纽。用随机短号创建的卡片可通过 `handoff --code` 定为正式编号，原编号保留为别名。本版还过滤 SQLite 孤儿镜像、原位刷新子 Agent 回执、恢复可读的 Claude 错误信息，并兼容已有演示之外的目录与旧遥测页签。详见 [v0.2.0 变更日志](./CHANGELOG.md)。

---

## 工程安全闭环

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/safety-loop-zh-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/safety-loop-zh-light.png">
  <img src="./docs/assets/safety-loop-zh-dark.png" alt="AgentDeck 工程安全闭环流程图">
</picture>

每一次写权限派单都经过 5 道确定性防线：
1. **Card Gate（任务卡准入）** — 非微小改动必须绑定活跃任务卡（`card-policy.json`）。
2. **File Lease（文件租约）** — 修改前必须声明窄路径 `claim`，重叠租约立即拦截。
3. **Preflight（派单前门禁）** — 9 项阻断校验覆盖工作区合法性、必选 `scope`、非隔离写时的 Git 工作区干净度与额度阈值。
4. **Rollback Anchor（回滚锚点）** — 执行前记录 Git patch/commit 或文件系统快照，随时可通过 `deck rollback` 预览并一键还原。
5. **Independent Verification（独立核验）** — 依赖所有者白名单 `checks.json`（`run_check`）、Contract v1 结构化回执及发布前 `deck audit-privacy` 零告警门禁。

两个控制项在设计上彼此独立：批准一条**暂存命令**不会生成回滚锚点，执行一次**回滚**也不会批准或运行暂存命令。两者是分开的人工决定。

---

## 5 分钟快速上手

### 1. 打开虚构演示库
在仓库根目录运行 `node docs/demo-vault/prepare.mjs zh`，然后在 Obsidian 打开 `docs/demo-vault/zh`。英文版使用 `en`。首次启用插件的步骤见[演示导览](./docs/zh/01-quick-start.md)。

### 2. 初始化你自己的控制面
环境要求：**Node.js >= 24**、**Python >= 3.10**（安装 `PyYAML`）、**Git**、**Obsidian** 以及至少一个已安装的 Agent CLI（`codex`、`claude`、`agy`、`dsh`）。

```bash
git clone <repository-url>
cd <repository-directory>
npm --prefix .agentdeck/core install

# 初始化中文工作台（工作台.md、项目/、其他任务/、任务索引.base）
node .agentdeck/core/bin/agentdeck.mjs init --lang zh

# 或初始化英文工作台（Dashboard.md、Projects/、Inbox/、Tasks.base）
node .agentdeck/core/bin/agentdeck.mjs init --lang en
```

如果想把 Vault 与代码仓分开放，可一次传入两个根目录：

```bash
deck init --lang zh --project-root <vault-path> --workspace <repository-path>
```

---

## 三层阶梯教程

| 层级 | 中文指南 | English | 内容涵盖 |
|---|---|---|---|
| **第一层：本地入门** | [01-quick-start.md](./docs/zh/01-quick-start.md) | [01-quick-start.md](./docs/en/01-quick-start.md) | Obsidian + CLI 接入、Demo Vault 导览、自定义 `agents.yaml`、`numbering` 编号规则与 hash 定号流程 |
| **第二层：云端协同** | [02-remote-tailscale.md](./docs/zh/02-remote-tailscale.md) | [02-remote-tailscale.md](./docs/en/02-remote-tailscale.md) | Tailscale Serve/Funnel 配置、内置 OAuth 2.1 鉴权、后台守护启动与网页端接力 |
| **第三层：进阶运维** | [03-advanced.md](./docs/zh/03-advanced.md) | [03-advanced.md](./docs/en/03-advanced.md) | SSH 远端只读探针、`checks.json` 审批检查、回滚锚点、隐私审计、交互式图谱工作流与可选 Deck Office HUD |
| **参与贡献** | — | [CONTRIBUTING.md](./CONTRIBUTING.md) | 回归测试门禁、脱敏规范与 PR 提交流程 |

---

## 操作系统支持现状

| 平台 | 支持等级 | 说明 |
|---|---|---|
| **Windows** | **Tier-1 一等支持** | 主力真机验证环境（`windowsHide` 无闪窗、任务计划程序静默后台、PowerShell/Git Bash 与桌面端 Obsidian）。 |
| **macOS** | **Experimental（实验支持）** | Deck Core CLI、MCP、OAuth、`launchd`、SSH 探针与 Node/Python 单测原生可跑；桌面端自动化视觉回归尚在补齐。 |
| **Linux** | **Experimental（实验支持）** | Deck Core CLI、`systemd --user`、SSH 探针与全量单测原生可跑；桌面端 Obsidian 视觉截图以 Windows 验证为主。 |

---

## 致谢与开源协议

- **开源协议**：本项目基于 [MIT License](./LICENSE) 发布。
- **上游致谢与来源说明**：Deck Core（`.agentdeck/core/`）及 Deck Office 展示层部分代码衍生自 MIT 协议的上游开源项目，`.obsidian/plugins/deck-office/assets/` 中的 Q 版角色图集为 AgentDeck 原创生成。完整上游项目名称、版权声明与源码追溯请参阅 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
