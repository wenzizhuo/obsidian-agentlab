# 进阶运维：SSH 只读探针、安全审批检查与可选 Deck Office

> [English Guide](../en/03-advanced.md) · [上一篇：Tailscale 远端接入](./02-remote-tailscale.md)

当本地工作台和远端中继都已就绪后，本文介绍 AgentDeck 的高阶工程保障能力：面向算力集群的 **SSH 只读探针**、所有者核准的 **本地检查白名单与命令暂存**、**回滚锚点与隐私门禁**、**交互式图谱工作流**，以及可选的 **Deck Office** 只读伴随视图。

---

## 1. 面向算力节点的 SSH 只读探针

当你的模型训练、编译或测试跑在远端 Linux/GPU 服务器上时，通常希望本地或网页端 Agent 能查看显存负载、Slurm/tmux 队列、目录结构与日志尾部，同时**绝对禁止**任意写操作或自由执行远程 Shell 命令。

### 1.1 部署零依赖探针脚本到远端主机
将随仓附带的 `.agentdeck/core/scripts/agentdeck_remote_probe.py`（仅使用 Python 标准库，无需安装第三方包）复制到目标主机，并验证免密 SSH 可用：

```bash
scp .agentdeck/core/scripts/agentdeck_remote_probe.py ops@gpu-node-1:/srv/agentdeck/agentdeck_remote_probe.py
echo '{"action":"telemetry"}' | ssh -T -o BatchMode=yes ops@gpu-node-1 python3 /srv/agentdeck/agentdeck_remote_probe.py
```

### 1.2 在本地注册远端目标
复制 `.agentdeck/core/src/core/scaffold/remote-targets.example.json` 为 `.agentdeck/state/remote-targets.local.json`：

```json
{
  "version": 1,
  "targets": {
    "gpu-node-1": {
      "sshHost": "gpu-node-1",
      "probePath": "/srv/agentdeck/agentdeck_remote_probe.py",
      "allowedRoots": {
        "workspace": "/srv/example-app",
        "logs": "/var/log/example-app"
      },
      "queueAdapter": {
        "type": "slurm",
        "user": "ops"
      },
      "timeoutMs": 8000
    }
  }
}
```

支持的 `queueAdapter.type` 类型：
- `slurm`：查询 `squeue` / `sacct`
- `tmux`：列出活跃的 tmux 会话与窗格
- `json-file`：读取 `allowedRoots` 内的 JSON 状态文件
- `custom-script`：运行管理员预先配置的固定只读脚本路径（通过 stdin 传 JSON）
- `none`：不采集队列信息

### 1.3 四项只读探针工具与安全边界
具备 `readonly` 及以上权限的 MCP 客户端可调用：
- `remote_host_telemetry`：远端 CPU / 内存 / 磁盘 / GPU 遥测
- `remote_queue_status`：任务队列或 tmux 会话状态
- `remote_list_files`：受目录白名单约束的文件列表
- `remote_read_or_search`：受白名单约束的日志切片（`slice`）、尾部查看（`tail`）与检索（`grep`）

安全边界保证：
- **禁止 Shell 拼接**：本地统一以 `shell: false` + `BatchMode=yes` 启动 `ssh`，严格校验 `sshHost`（禁止 `-` 开头或含空白）与 `probePath`（禁止空白及 Shell 元字符）。
- **严格路径围栏**：远端使用 `os.path.realpath` 限制在 `allowedRoots` 内，自动拦截 `.env*`、`.ssh/`、私钥、凭据及 `.db*` 数据库文件。
- **断线降级缓存**：成功返回的探针数据会缓存于 `.agentdeck/raw/remote/<target>/`；若远端临时断连，会返回最近一次缓存结果并标注 `"stale": true` 与原始时间戳。

---

## 2. 所有者核准的检查白名单（`checks.json`）与命令暂存

对于在受限环境（如禁止直接开终端的无头模式）下工作的 Agent，AgentDeck 提供两层安全执行机制：

- **所有者核准检查（`.agentdeck/state/checks.json`）**：由仓库所有者明确允许的精确命令行白名单（如 `npm test`、`npm run typecheck`、`pytest`）。Agent 可通过 `run_check` 工具触发这些检查并获取结构化退出码与日志，而无法在 Worktree 中私自修改所有者白名单。
- **命令暂存（`deck command stage` / `stage_command` / `agent_dispatch.py stage`）**：遇到数据库迁移、长耗时训练、构建打包或需要人工确认的外部命令时，Agent 不得擅自盲跑，而是将命令、用途与工作目录**暂存**到任务卡上，交由人类审阅后执行：

```bash
# 将一条重型构建命令暂存到任务卡 ad-ex.1
python -B -X utf8 .agentdeck/agent_dispatch.py stage \
  --task-dir "ad-ex.1" \
  --command "npm run build:release" \
  --purpose "最终审阅后构建生产发布包"
```

---

## 3. 前置门禁、回滚锚点与隐私审计

每次写权限派单启动前，`preflight.ts` 会校验 9 项阻断门禁（包括工作区有效性、必须声明窄范围 `scope`、可执行文件存在性、活跃文件租约冲突检查、非隔离写派单的 Git 干净度检查以及额度切换门禁）。

同时，每次写派单都会自动记录**回滚锚点**（Git patch/commit 锚点或文件系统快照）：

```bash
# 1. 先演练（dry-run）查看回滚第 1 轮会还原哪些文件
node .agentdeck/core/bin/agentdeck.mjs rollback ad-ex.1 --round 1 --dry-run

# 2. 确认无误后执行回滚（加 --prune-new 可同时清理该轮新建的多余文件）
node .agentdeck/core/bin/agentdeck.mjs rollback ad-ex.1 --round 1 --apply --prune-new
```

日常工作覆盖度检查与开源前脱敏门禁：

```bash
# 检查是否存在未挂卡改动或遗漏的文件租约
node .agentdeck/core/bin/agentdeck.mjs audit-untracked

# 扫描 Git 追踪文件或开源发布面，确保零私密路径、私网域名或 Token 残留
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope git
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope release
```

批准暂存命令与执行回滚是两项独立决定：前者不会生成回滚锚点，后者也不会批准或执行暂存命令。

---

## 4. 工作台、图谱与布局

### 工作台与独立台账

`ad-workbench` 从本地卡片生成「项目阵地」「当前任务」「近期动态」。点击状态数字或项目卡片即可筛选。「待开始」合并待开始任务与有暂存命令的任务，每张卡只计一次。点击短号复制短号，按住 Shift 点击复制任务 ID，点标题打开任务卡。「全部台账」打开独立的 `任务索引.base`，其中「按项目」视图可对台账分组。

### 用图谱查看关联脉络

打开 **AgentDeck 全局图谱** 可浏览当前库。按项目或日期筛选星点，拖动项目主星可保存位置，执行「重置布局」可返回自动布局。单击任务星点即可打开对应笔记。

局部图谱随当前笔记切换。浏览任务卡时，当前卡、祖先、临近分支与直接横向关联保持清晰，同项目远景压暗。底部读数条支持复制短号，右上按钮支持切换整页清单、适应画布和在全局图谱中定位。打开工作台时，局部图谱显示项目名。

### 恢复推荐布局

首次启用与命令面板的**恢复推荐布局**均可应用左上文件列表、左下同组办公室、局部图谱和遥测的布局。中央固定工作台，右侧栏折叠。恢复时保留其他已打开的笔记。已有用户正常启动时，Obsidian 继续加载各自保存的布局。

---

## 5. 可选视图：Deck Office（Optional HUD）

**Deck Office**（`.obsidian/plugins/deck-office/`）是一个**严格只读、完全可选**的 Obsidian 伴随插件。即使不启用它，你依然可以使用 `Deck Core`、`Deck Relay` 与 `Deck Board` 跑通全套工程协作；需要更直观的实时状态反馈时，再按需开启即可：

- **像素办公室工位图**：根据本地活动和 SQLite 任务状态，实时展示 `Codex`、`Claude`、`Antigravity`、`DSH`、`Web` 等角色是在工位编码、开会还是休息。
- **实时输出尾部与卡片直达**：直接查看正在运行任务的最新输出行，并一键跳转对应的任务卡（`打开任务卡` / `进展记录`）。
- **7 日遥测与模型分布图表**：查看近 7 天各项目的调用次数、首通率与缓存命中率（命令面板执行 `打开遥测`）。
- **额度仪表盘**：读取外部工具写入的本地额度快照 JSON（若在 `agents.local.yaml` 中配置了 `usage.file`），全程不接触账号凭据。

启用步骤：
1. 打开 Obsidian **设置 → 第三方插件**。
2. 关闭安全模式，启用 **Deck Office**。
3. 通过命令面板（`Ctrl/Cmd + P`）执行 **打开 Agent 办公室** 或 **恢复推荐布局**。
