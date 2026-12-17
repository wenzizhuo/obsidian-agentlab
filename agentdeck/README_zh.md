# AgentDeck

[English](README.md) · [简体中文](README_zh.md)

> **v1 最终冻结快照。** AgentDeck v1 功能完整且可正常使用，但不再进行功能开发。后续版本见 [AgentLab 仓库总览](../README_zh.md) 与 [AgentDesk v2](../agentdesk/README.md)。
>
> 克隆 AgentLab 仓库后，请先进入 `agentdeck/` 目录（`cd agentdeck`），再运行本页命令。
>
> **验证边界：** 已在 Windows 上完成隔离安装与回归测试；macOS、Linux 以及生产环境远程部署尚未测试。

换个会话继续工作时，把任务编号交给助手，它就能读到目标、进展和下一步。AgentDeck 将这些信息保存在本地 Markdown 任务卡里。你可以自己查看记录，也可以让多个编程助手共用同一个任务库。

适合跨天开发、交接和复核。一次性提问可以直接在聊天里完成。

## 试用第一张卡

下载并完整解压仓库，保留隐藏目录。在 `agentdeck/` 目录中打开终端。准备 Node.js 24 或更新版本（含 npm）、Python 3.10 或更新版本。首次安装需要访问 npm。Windows PowerShell 若拦截 npm 脚本，使用 `npm.cmd`。

以下示例明确把新卡放入 Atlas，确认这项分组才用 --user-approved。系统自动编号。

~~~sh
npm --prefix .agentdeck/core ci
node .agentdeck/core/bin/agentdeck.mjs init --lang zh
node .agentdeck/core/bin/agentdeck.mjs project init Atlas --code at --workspace .
python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace . --parent "项目/Atlas/Atlas.md" --user-approved --title "检查帮助页" --status open --goal "确认帮助页每个链接可打开"
node .agentdeck/core/bin/agentdeck.mjs tasks resume ad-at.1
~~~

在全新的库中运行一次。看到 `ad-at.1` 和标题后，就可以关掉终端，下次只运行最后一行。`Atlas` 是示例项目。没有名为 `python` 的命令时可试 `python3`。这几步不会调用模型，也无需编辑客户端配置。

## 下一步

- [接手、更新和验收](docs/zh/01-quick-start.md) · 用命令行或在 Obsidian 中查看工作台。Deck Office 是附带的可选桌面插件，需要 Obsidian 1.15.1 或更新版本。
- [接入助手、升级与排错](docs/zh/03-advanced.md) · MCP 让助手直接查卡和协调文件修改。Git、助手账号和 PyYAML 按需准备。
- [远程访问](docs/zh/02-remote-tailscale.md) · 可选，涉及网络和授权。日常本地使用无需运行服务。
- [贡献与测试](CONTRIBUTING.md) · [许可](LICENSE) · [第三方资源](THIRD_PARTY_NOTICES.md)

**隐私**　任务、原始对话和数据库可能包含敏感信息。使用独立的私人工作副本，分享前逐项审核。

[可选 · 浏览虚构示例库](docs/.demo-vault/zh/工作台.md) · 请与私人库分开打开。

在独立试用副本运行 `node docs/.demo-vault/prepare.mjs zh`，再单独打开示例目录。升级时将旧 docs/demo-vault 移出日常库，避免示例进入图谱。
