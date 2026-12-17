# AgentDesk v2 (Placeholder)

[English](#english) · [简体中文](#简体中文)

This directory is a placeholder for **AgentDesk v2**, the lightweight successor to AgentDeck v1. No v2 source code is published yet; the source code will be migrated here after the current v2 milestone wrap-up.

## English

### Positioning

AgentDesk v2 keeps the task-card and Obsidian workflow of v1 while removing the multi-runtime stack that made v1 expensive to maintain.

### Key architectural trade-offs vs. v1

- **Pure TypeScript**: one runtime instead of combining Node.js, Python, SQLite, plugin code, and hooks.
- **Physical separation of code repo and data repo**: task data lives outside the code repository.
- **Immutable 8-character card IDs with JSON as SSoT**: cards are plain JSON; Markdown is deterministically compiled from JSON rather than edited as the source of truth.
- **Five core interfaces**: `overview`, `read_card`, `upsert_card`, `append_record`, and `context_io`.
- **Stateless OAuth2 Remote MCP**: remote access without SQLite-backed local state.
- **Thin in-process Obsidian plugin**: the plugin stays a small renderer over the core data contracts.

### Migration plan

AgentDesk v2 is under active development. Its source code will be migrated into this directory after the current v2 milestone wrap-up. Until then, use the frozen [AgentDeck v1](../agentdeck/README.md).

## 简体中文

### 定位

本目录是 **AgentDesk v2** 的占位说明。AgentDesk v2 是 AgentDeck v1 的轻量级后继版本，目前尚未在此发布源码；待当前 v2 里程碑收尾后，源码将迁移至此目录。

### 相对 v1 的关键架构取舍

- **纯 TypeScript**：仅保留一种运行时，不再混用 Node.js、Python、SQLite、插件代码与 hooks。
- **代码仓库与数据仓库物理分离**：任务数据与代码仓库分开存放。
- **不可变 8 位卡片 ID + JSON 唯一真源**：卡片以纯 JSON 存储，Markdown 由 JSON 确定性编译生成，而非作为唯一真源直接编辑。
- **5 个核心接口**：`overview`、`read_card`、`upsert_card`、`append_record`、`context_io`。
- **无状态 OAuth2 Remote MCP**：远程访问不依赖本地 SQLite 状态。
- **薄层进程内 Obsidian 插件**：插件仅作为核心数据契约之上的轻量呈现层。

### 迁移计划

AgentDesk v2 正在积极开发中，源码将在当前 v2 里程碑收尾后迁移至本目录。在此之前，请使用已冻结的 [AgentDeck v1](../agentdeck/README_zh.md)。
