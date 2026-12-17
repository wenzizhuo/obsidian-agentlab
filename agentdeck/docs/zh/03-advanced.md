# 客户端与维护

[首次使用](01-quick-start.md) · [远程选项](02-remote-tailscale.md)

## 按需接入一个助手

先在终端确认客户端命令可用。下面三行任选一行，之后重启客户端。Codex 会修改用户级 MCP 注册，各项目共享。Claude Code 会写入项目 MCP、钩子和本地信任设置。Antigravity 会写入项目 MCP 与钩子，用户级许可另行审核。DSH 可通过适配器运行，当前初始化不会为它自动注册 MCP。

~~~sh
node .agentdeck/core/bin/agentdeck.mjs init --client codex
node .agentdeck/core/bin/agentdeck.mjs init --client claude
node .agentdeck/core/bin/agentdeck.mjs init --client antigravity
~~~

普通初始化只写本地工作台和项目规则。`--no-global` 会为检测到的客户端配置项目集成。`--global` 会尝试配置共享许可，可能允许无人值守调用，使用前先审核。不要覆盖同名的其他服务。项目规则 `AGENTS.md` 和 `CLAUDE.md` 引导助手按需读取 `.agentdeck/SKILL.md`，无需把全文再粘贴进全局规则。

~~~sh
node .agentdeck/core/bin/agentdeck.mjs doctor
node .agentdeck/core/bin/agentdeck.mjs agents
~~~

`PATH` 表示找到命令。`MCP ✓` 表示入口路径匹配。重连后让客户端调用 `ping`，`name` 传 `agentdeck:runtime`，检查 `entry` 和 `reloadRequired`。若只收到问候或需要重载，先重启服务再写卡。用 `status` 传 `taskId=ad-at.1` 和 `view=resume` 确认同一份数据。Codex 可用 `codex mcp get agentdeck` 查注册。查看原始配置时留意隐私。

多人协作时复用主卡，修改前申请具体文件的租约，长任务续租，结束释放。真实派单会执行命令，可能计费。先准备 Git 仓库、可用的客户端账号和权限范围。使用 Python 适配器调度时为相同解释器安装 `python -m pip install PyYAML`。按需复制 `.agentdeck/state/agents.example.yaml` 为 `agents.local.yaml`，整份配置生效。详见[协作说明](../../.agentdeck/SUBAGENT-DISPATCH.md)。

## 维护与恢复

1. 接入已有库前先复制完整库做演练，包括隐藏目录。关闭 Obsidian、MCP 和正在运行的任务。另备份库外客户端设置和独立工作区。保留 `.agentdeck/state`、`.agentdeck/raw`、卡片和历史分卷的同一时点副本。
2. 在副本里合并发行包的 Core、脚本、模板、示例与插件代码。保留原有配置、上下文、规则、任务目录和插件 `data.json`。不要直接覆盖整个 `.obsidian` 或 `.agentdeck`。逐项比较同名文件。新库不要重复复制仓库。已有库使用原语言，已有 `Other Tasks` 会沿用。
3. 重跑首页前两条命令，升级时第二条省略 `--lang`。仅在需要时重复客户端接入。重载插件和客户端，运行诊断与下方历史检查，抽查编号、父子关系和手写内容。失败时先保留新改动，关闭写入，换回完整旧副本和旧客户端设置。避免用旧程序直接打开新版数据库。
4. 卸载前停任务，禁用插件，执行 `node .agentdeck/core/bin/agentdeck.mjs uninstall` 解除本地集成。程序、卡片、配置、原始记录、索引与数据库保留。最后一个项目才考虑附加 `--global`。已改动或无法确认归属的配置需手工核对。若要释放磁盘空间，可在备份后移走 `.agentdeck/core/node_modules` 和插件程序，保留插件数据。

安装中断可在同一目录重跑 `npm --prefix .agentdeck/core ci`，再执行初始化。路径报错时试较短目录并为含空格路径加引号。若缺 Python 请重开终端确认版本。工作台无交互时检查是否打开正确根目录、信任插件并重载，再运行首次使用页的刷新命令。

~~~sh
python -B -X utf8 .agentdeck/core/src/core/deck_health.py . --history
~~~
