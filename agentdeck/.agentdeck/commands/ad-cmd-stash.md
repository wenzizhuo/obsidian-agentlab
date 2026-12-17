# `ad-cmd-stash` — 暂存任务与命令至 AgentDeck（暂不执行）

用途：把用户给出的命令或任务原文暂存为 AgentDeck 卡片并登记待执行命令，暂时不执行。
聊天入口：`ad-cmd-stash` / `ad_cmd_stash`（兼容 `beads-cmd-stash` / `beads_cmd_stash`）；自然语言“暂存任务/先建卡/先保存，暂不执行”按同一规则处理。

## 调用示例

- `ad-cmd-stash <命令或任务原文>`
- `ad-cmd-stash 属于 <项目名>：<任务内容>`

## 处理规则

1. **只登记，不执行**：先读取本命令定义及 AgentDeck 相关卡片。完整保存用户的任务/命令原文，保留参数、引号和换行；先查重，已有同一任务时沿用原卡补充并记录变更，避免重复建卡。不得把“暂存”误当成执行授权；若匹配到正在运行的任务，不擅自暂停或变更其执行状态。
2. **建卡与归类**：
   - 使用 `python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace "<真实工作区>" --title "<任务标题>" --agent "<端名>"` 建卡（按实际交付归入 `项目/<项目名>/` 或 `Other Tasks/`）。
   - 若用户指定项目或有明确上下文，归入对应项目目录；零散或归属待确认任务归入 `Other Tasks/`，不强归业务项目，也不放入 `.agentdeck/commands/`。
3. **暂存命令原文**：
   - 使用 `stage_command`（AgentDeck MCP，跨端派单卡）或 `python -B -X utf8 .agentdeck/agent_dispatch.py stage --task-dir <自建卡短号> --command "<命令原文>" --purpose "<用途>" [--cwd "<工作目录>"] [--prerequisites "<前置条件>"]`（本端卡片，写入 Deck Core SQLite 待执行命令表）登记命令；Deck Core CLI 等价入口为 `deck command stage --task <task id> --file <json>`，JSON 至少包含 `command` 与 `purpose`。命令原文、`cwd`、`env`、`purpose`、`prerequisites` 都要完整保留。
   - 若用户原始命令包含历史路径，完整保留原文并另注“待执行前核实/适配”，不静默改写原文。
4. **卡片状态与边界**：
   - 用 `python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir <自建卡短号> --status deferred --log "仅登记，暂不执行；等待用户明确启动"`（或保持暂缓状态）明确写明：“仅登记，暂不执行；等待用户明确启动”。
   - 暂存期间**不连接远端、不执行所存命令、不启动实验/后台进程、不修改远端、不创建周期自动化**。
5. **返回与后续启动**：
   - 向用户返回卡片短号/路径、项目归属以及“已暂存，未执行”。
   - 后续只有用户明确启动该卡，才读取原卡与项目规范、核实真实环境与执行条件后再执行。日期到达、依赖满足或新会话本身都不构成启动授权。