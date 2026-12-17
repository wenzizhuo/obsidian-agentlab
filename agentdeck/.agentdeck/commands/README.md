# AgentDeck 预制命令集（`ad-cmd`）

独立预制命令集合 `ad-cmd`，不属于某个单一业务项目。聊天入口为 `ad-cmd` / `ad_cmd`；这些是聊天中的任务指令别名，不是安装到终端的程序。

输入 `ad-cmd`：读取本索引，简短列出可用命令、用途与参数示例；只列目录，不自动执行子命令。

命令定义只描述聊天指令语义；实际建卡、登记与状态更新统一走 `deck` CLI（别名 `agentdeck`）或 `agentdeck` MCP 工具，状态写入 `.agentdeck/`。

## 命令清单

1. **`ad-cmd-gpu`**（`ad_cmd_gpu`）：一次只读查询远端指定物理 GPU、当前计算进程与调度队列。详见 [ad-cmd-gpu.md](ad-cmd-gpu.md)。
2. **`ad-cmd-tree`**（`ad_cmd_tree`）：连接远端主机，仅展示实验根下各分类及其直接实验名称，不展开实验内部。详见 [ad-cmd-tree.md](ad-cmd-tree.md)。
3. **`ad-cmd-arc`**（`ad_cmd_arc`）：对明确指定的实验执行精简归档，同步云端 `归档/` 与本地实验仓库 `归档/`，并更新 AgentDeck 原实验卡。详见 [ad-cmd-arc.md](ad-cmd-arc.md)。
4. **`ad-cmd-stash`**（`ad_cmd_stash`）：把用户给出的任务或命令原文暂存为 AgentDeck 卡片并登记待执行命令，暂不执行。详见 [ad-cmd-stash.md](ad-cmd-stash.md)。

## 示例

- `ad-cmd-gpu`
- `ad-cmd-tree`
- `ad-cmd-arc 进行/110115_ExperimentName`
- `ad-cmd-stash 先保存这项任务：<任务内容>`

## 兼容旧入口

以下更早的入口先规范化为现行 `ad-cmd-*`，再读取对应定义文件；兼容不增加执行授权：

- `beads-cmd` / `beads_cmd` → `ad-cmd`
- `beads-cmd-gpu` / `beads_cmd_gpu` / `beads-dq-gpu` / `beads-dq-cmd-gpu1` / `beads-gpu1` → `ad-cmd-gpu`
- `beads-cmd-tree` / `beads_cmd_tree` → `ad-cmd-tree`
- `beads-cmd-arc` / `beads_cmd_arc` / `beads-dq-arc` / `beads-dq-cmd-arc` / `beads-arc` → `ad-cmd-arc`
- `beads-cmd-stash` / `beads_cmd_stash` → `ad-cmd-stash`

## 配置与脱敏

- 远端主机、账号、实验根与本地仓库路径一律从 `.agentdeck/state/remote-targets.local.json` 和项目规范读取，命令定义中不硬编码主机名、账号、GPU UUID 或私有工作区路径。
- 模板可直接用于新环境；首次使用前按实际主机与目录填写本地配置。

## 生命周期原则

- 本目录仅保存预制命令定义，**长期静态维护**。
- 只读查询类命令（`ad-cmd-gpu`、`ad-cmd-tree`）每次调用**不新建、不认领、不更新 AgentDeck 任务卡**，直接向用户输出实时结果。
- 业务变更类命令（`ad-cmd-arc`、`ad-cmd-stash`）按各自定义关联或登记到对应业务卡片，不把业务任务放进命令定义目录。