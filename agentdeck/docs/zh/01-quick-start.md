# 快速上手：5 分钟跑通本地控制面

> [English Guide](../en/01-quick-start.md) · [下一篇：通过 Tailscale 与 OAuth 2.1 接入云端 AI](./02-remote-tailscale.md)

本指南带你在 5 分钟内跑通 **AgentDeck** 本地工作流：用 **Obsidian** 作为人类可读的视觉控制面（`Deck Board`），用 **Deck Core** 协调本机已安装的任意编码 Agent CLI（`codex`、`claude`、`agy`、`dsh` 或自定义 CLI）。

---

## 1. 先搞懂每个组件是干什么的

- **Obsidian（Deck Board 看板与卡片）**：以纯 Markdown 文件落地的人类控制面。每张任务卡都是硬盘上可见、可编辑的 `.md` 笔记，没有任何私有格式锁定，也不依赖云端 SaaS。你可以直接用 `工作台.md` 与 `任务索引.base`（Obsidian Bases）查看所有任务进度、复核状态与执行回执。
- **Deck Core（`.agentdeck/core/`）**：本地协调内核。包含 `deck` / `agentdeck` CLI、本地 MCP 服务、SQLite 任务台账、并发文件租约（File Lease）、派单前门禁（Preflight）与回滚锚点（Rollback Anchor）。
- **适配器注册表（`agents.yaml` / `agents.local.yaml`）**：告诉 Deck Core 如何调用你电脑上的各家 CLI 工具。AgentDeck 默认**完全模型中立**，不内置任何模型偏好。

---

## 2. 准备环境

| 依赖项 | 说明 |
|---|---|
| **Node.js `>= 24`** | 必须 >= 24（用于内置 `node:sqlite` 与原生测试框架）。 |
| **Python `>= 3.10` + `PyYAML`** | `.agentdeck/agent_dispatch.py` 需要 `PyYAML`（`pip install pyyaml`）。 |
| **Git** | 用于隔离写派单的 Worktree/分支与回滚锚点。 |
| **Obsidian** | 桌面端（建议 `>= 1.15.1`，支持原生 Bases 表格视图）。 |
| **至少一个 Agent CLI** | 如 `codex`、`claude`、`agy`（Antigravity CLI）、`dsh` 或自定义命令行工具。 |

---

## 3. 方式 A：打开演示库

在克隆后的仓库根目录运行下面的命令。它会将 Deck Office 和共享读取文件安装到演示库。浏览演示内容无需配置 Agent 或创建任务数据库。

```bash
node docs/demo-vault/prepare.mjs zh
```

用 Obsidian 桌面端将 `docs/demo-vault/zh` 打开为仓库。使用英文版时传入 `en`，然后打开 `docs/demo-vault/en`。Obsidian 首次询问能否加载随演示库提供的插件时，选择信任此演示库。如已进入安全模式，在**设置 → 第三方插件**启用 Deck Office，然后在命令面板执行**恢复推荐布局**。

| 位置 | 可以尝试 |
|---|---|
| **工作台** | 点「待开始」或项目名称筛选。从「全部台账」打开独立的任务索引。 |
| **AgentDeck 全局图谱** | 从命令面板打开，按项目或日期筛选。清除筛选后可见六个项目星系和九十个外围其他任务节点。 |
| **AgentDeck 局部图谱** | 打开 `ad-nv.8.7` 后，选择文件列表下方的局部图谱页签。切换关联清单，或「在全局图谱中定位」。 |
| **任务卡进展记录** | 展开 `ad-nv.8.7` 的回执和「暂存命令与回滚锚点」附件，查看虚构的多 Agent 协作。 |

演示卡均为虚构。README 中的活跃办公室使用了专门为截图设置的运行态。要在自己的工作区派发实时任务，请继续方式 B。

---

## 4. 方式 B：5 分钟初始化你自己的项目

### 第 1 步：安装 Deck Core 依赖
在仓库根目录运行：

```bash
npm --prefix .agentdeck/core install
```

### 第 2 步：运行 `deck init`
根据你的工作习惯选择中文（`--lang zh`）或英文（`--lang en`）目录结构：

```bash
# 中文 Vault（生成 工作台.md、项目/、其他任务/、任务索引.base）
node .agentdeck/core/bin/agentdeck.mjs init --lang zh

# 英文 Vault（生成 Dashboard.md、Projects/、Inbox/、Tasks.base）
node .agentdeck/core/bin/agentdeck.mjs init --lang en
```

> **小技巧**：如果你在 `.agentdeck/core` 目录执行过 `npm link`，之后在任意目录都可以直接输入 `deck init --lang zh` 或 `agentdeck init --lang zh`。
>
> **Hub 与代码仓分离模式（Split Mode）**：想把 Obsidian Vault 放在 `<vault-path>`，同时管理位于 `<repository-path>` 的代码仓？加上 `--workspace` 即可：
> ```bash
> deck init --lang zh --project-root <vault-path> --workspace <repository-path>
> ```

`deck init` 会自动帮你准备好：
- `工作台.md` 与 `任务索引.base`（英文模式为 `Dashboard.md` 与 `Tasks.base`）
- `项目/` 与 `其他任务/` 文件夹（英文模式为 `Projects/` 与 `Inbox/`）
- `.obsidian/snippets/agentdeck-visual.css` 视觉样式片段
- `.agentdeck/state/context/MAP.md`（共享上下文索引）与 `checks.json`（所有者核准的校验命令白名单）
- 自动探测本机已安装的 CLI，并写入 `.mcp.json`、`.claude/settings.json`、`.agents/mcp_config.json` 或 Codex 全局 MCP 配置（若不想改动全局配置，可追加 `--no-global`，CLI 会打印手动命令）。

### 第 3 步：在 Obsidian 中启用视觉样式
1. 用 Obsidian 打开该文件夹作为 Vault。
2. 进入 **设置 → 外观 → CSS 代码片段**，开启 **`agentdeck-visual`**。
3. *（可选）* 如果想在侧边栏看到只读像素办公室，进入 **设置 → 第三方插件**，关闭安全模式并启用 **Deck Office**。

### 第 4 步：发起你的第一次派单
使用 CLI 查看已识别的适配器并派发一个带精确范围的任务：

```bash
# 查看当前生效的 Agent 适配器配置
node .agentdeck/core/bin/agentdeck.mjs agents

# 派发一个只读调研或窄范围修改任务
node .agentdeck/core/bin/agentdeck.mjs tasks delegate codex "检查 src/auth.ts 中的 token 刷新边界条件并输出结论" --scope "src/auth.ts"

# 刷新工作台汇总视图
node .agentdeck/core/bin/agentdeck.mjs workbench refresh
```

---

## 5. 自由定制 `agents.yaml`（零内置模型偏好）

AgentDeck 不绑定任何特定厂商或模型。Deck Core 按如下优先级加载唯一一份适配器注册表（命中即止）：

1. 环境变量 `AGENTDECK_AGENTS_CONFIG` 指定的路径
2. `.agentdeck/state/agents.local.yaml` *（已被 `.gitignore` 忽略，推荐把本机模型偏好写在这里）*
3. `.agentdeck/state/agents.yaml` *（项目级共享注册表）*
4. `.agentdeck/core/src/core/scaffold/agents.example.yaml` *（随仓附带的参考模板）*

只需复制 `.agentdeck/state/agents.example.yaml` 为 `.agentdeck/state/agents.local.yaml`，即可自由调整模型别名、强度档位或接入新的 CLI：

```yaml
version: 1
agents:
  codex:
    displayName: Codex
    command: codex
    modelAliases:
      fast: your-fast-model
      deep: your-reasoning-model
    modelDefaults:
      model: deep
    tiers:
      fast: { model: fast, effort: low }
      balanced: { model: deep, effort: medium }
      strong: { model: deep, effort: high }
    usage:
      file: usage/codex.json
      threshold: 10
```

- 如果留空 `modelAliases`、`modelDefaults` 和 `tiers`，Deck Core 会省略模型参数，完全沿用各 CLI 自身的默认设置。
- 随时可用以下命令检查最终生效的注册表：
  ```bash
  node .agentdeck/core/bin/agentdeck.mjs agents --json
  ```

---

## 6. 自定义任务短号规则（`card-policy.json` 中的 `numbering`）

任务卡短号（例如 `ad-ex.1` 或 `ad-ex.1.1`）由 `.agentdeck/state/card-policy.json`（参考模板 `.agentdeck/state/card-policy.example.json`）里的 `numbering` 字段控制：

```json
{
  "version": 1,
  "mode": "enforce",
  "numbering": {
    "prefix": "ad",
    "acceptedPrefixes": ["ah"],
    "defaultProjectMode": "hierarchical",
    "projectModes": {
      "Mobile App": "sequential"
    },
    "inboxStyle": "hash",
    "allowInitZero": true
  }
}
```

| 字段 | 可选值与含义 |
|---|---|
| `prefix` | 新建任务卡使用的短号前缀（默认 `"ad"`，可改成团队或项目习惯的缩写，如 `"ex"`）。 |
| `acceptedPrefixes` | 历史兼容前缀列表（例如 `["ah"]`），确保改前缀后旧卡依然能被检索、继续或关联。 |
| `defaultProjectMode` | 项目内默认编号模式：`"hierarchical"`（层级号如 `ad-ex.1.2`）、`"sequential"`（顺序号如 `ad-ex.1`、`ad-ex.2`）或 `"hash"`（短哈希如 `ad-ex.a1b2`）。 |
| `projectModes` | 按项目名称覆盖默认编号模式。 |
| `inboxStyle` | `其他任务/`（`Inbox/`）中无归属任务的编号风格（`"hash"` 或 `"sequential"`）。 |
| `allowInitZero` | 是否允许以 `.0` 结尾的项目初始化卡（例如 `ad-ex.0`）。 |

> **提示**：修改 `prefix` 只会影响之后新建的卡片；已签发的旧卡保留原编号，并通过 `acceptedPrefixes` 继续保持解析兼容。对采用 `"hash"` 模式新建的四位随机码卡片（如 `ad-ex.a1b2`），后续执行中可通过 `python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir <hash短号> --code <正式编号>` 定号升级为正式编号，原 hash 短号会自动保留在 `aliases` 中；已有正式编号的卡片不可再次改号。

---

## 下一步

- **想用手机或网页端 AI 随时查看进度、下发本地交接单？** 继续阅读 [02 — Tailscale + OAuth 2.1 云端网页接入指南](./02-remote-tailscale.md)。
- **想了解 SSH 只读探针、回滚锚点、隐私审计、交互式图谱工作流与可选 Deck Office？** 阅读 [03 — 进阶运维与安全机制](./03-advanced.md)。
