# AgentLab

[English](README.md) · [简体中文](README_zh.md)

**AgentLab**（由 **AgentDeck** 更名而来）是一个面向多客户端 AI Agent 协作、任务跟踪与 Obsidian 工作流的单仓库，包含已冻结且可用的 v1，以及轻量级后继版本的工作空间。

## 仓库结构

### [`agentdeck/`](agentdeck/) — AgentDeck v1（最终快照 · 已冻结）

AgentDeck v1 功能完整，可直接使用。它提供 StarTree 全局图谱、两级可折叠目录树、六态状态契约、以 Markdown 为唯一真源（SSoT）、Remote MCP `brain` 模式、Deck Office Obsidian 插件，以及加固后的开源安装/卸载流程。

v1 现已冻结，不再进行功能开发。由于叠加了多种运行时（Node.js + Python + SQLite + Obsidian 插件 + hooks），持续维护与升级成本过高。

- [AgentDeck v1 文档（简体中文）](agentdeck/README_zh.md)
- [AgentDeck v1 Documentation (English)](agentdeck/README.md)

### [`agentdesk/`](agentdesk/) — AgentDesk v2（占位 · 即将推出）

AgentDesk v2 是轻量的纯 TypeScript 后继版本，采用代码仓库与数据仓库物理分离、无 SQLite 的纯 JSON 卡片、确定性 Markdown 编译，并提供 5 个核心接口：`overview`、`read_card`、`upsert_card`、`append_record`、`context_io`。

v2 正在积极开发中，源码将在后续版本迁移至 [`agentdesk/`](agentdesk/)；设计方向见 [agentdesk/README.md](agentdesk/README.md)。

## 验证边界

已在 Windows 上完成隔离安装与回归测试；macOS、Linux 以及生产环境远程部署尚未测试。

## 许可

[MIT](LICENSE)
