# Deck Core context map

> Generated from chunk headers. Edit a chunk through Deck Core instead of editing this index by hand.

## Project

**AgentDeck** — Shared project context.

## How to use this map

Read only the chunks relevant to your task. After meaningful work, update the affected chunks so the next agent receives fresh context.

## Context chunks

| Chunk | Read this when… | Covers files | Updated at | Status |
|---|---|---|---|---|
| [CLI & MCP Entry Points](./api.md) | Looking up local or Remote MCP tools, CLI entry points, command staging, or approved workspace checks. | `.agentdeck/SKILL.md`, `.agentdeck/AGENTDECK-WORKFLOW.md`, `.agentdeck/core/src/cli.ts`, `.agentdeck/core/src/mcp/server.ts`, `.agentdeck/core/src/mcp/command-tools.ts`, `.agentdeck/core/src/mcp/remote-config.ts`, `.agentdeck/core/src/mcp/remote-security.ts`, `.agentdeck/core/src/mcp/remote-tools.ts`, `.agentdeck/core/src/mcp/remote-write-tools.ts`, `.agentdeck/core/src/core/checks.ts`, `.agentdeck/core/test/mcp/docs-schema-sync.test.ts`, `.agentdeck/core/src/core/project-init.ts`, `.agentdeck/core/src/core/graph.ts` | 2026-12-11T06:04:08.127Z | current |
| [System Architecture](./architecture.md) | Locating AgentDeck state hub vs target workspace boundaries, single-card control, or Remote MCP read-only virtual docs/SSH probes. | `.agentdeck/AGENTDECK-WORKFLOW.md`, `.agentdeck/SUBAGENT-DISPATCH.md`, `.agentdeck/agent_dispatch.py`, `.agentdeck/core/src/mcp/server.ts`, `.agentdeck/core/src/mcp/remote-tools.ts`, `.obsidian/plugins/deck-office/*` | 2026-12-11T06:04:09.668Z | current |
| [Collaboration & Regression Conventions](./conventions.md) | Before modifying AgentDeck source code, MCP schemas, or running full regression checks. | `AGENTS.md`, `CLAUDE.md`, `.agentdeck/AGENTDECK-WORKFLOW.md`, `.agentdeck/SUBAGENT-DISPATCH.md`, `.agentdeck/test_agent_dispatch.py`, `.agentdeck/test_office_reader.cjs`, `.agentdeck/core/package.json`, `.agentdeck/core/src/core/later.ts`, `.agentdeck/core/src/core/hooks.ts`, `.agentdeck/core/src/core/tasks.ts`, `.agentdeck/core/src/core/privacy-audit.ts`, `.agentdeck/core/src/mcp/remote-targets.ts`, `.agentdeck/agent_dispatch.py`, `.agentdeck/core/test/core/windows-hide.test.ts`, `.agentdeck/test_graph_layout.cjs`, `.agentdeck/test_workbench_reader.cjs`, `.gitignore` | 2026-12-11T06:04:11.304Z | current |
| [Data & Storage](./data.md) | Inspecting task cards, raw artifacts/prompts, SQLite schema, status-contract, rollback anchors, or telemetry backfill. | `.agentdeck/agent_dispatch.py`, `.agentdeck/status-contract.json`, `.agentdeck/telemetry-shared.cjs`, `.agentdeck/core/src/db/schema.sql`, `.agentdeck/core/src/core/database.ts`, `.agentdeck/core/src/core/status-contract.ts`, `.agentdeck/core/src/core/card-lineage.ts`, `.agentdeck/core/src/core/rollback.ts`, `.agentdeck/core/src/core/telemetry.ts`, `.agentdeck/core/src/core/task-notes.ts`, `.agentdeck/state/card-policy.example.json`, `.obsidian/plugins/deck-office/reader.cjs`, `.obsidian/plugins/deck-office/workbench.cjs` | 2026-12-11T06:04:12.972Z | current |
| [Project Decisions](./decisions.md) | Understanding hub-vs-workspace split, card/command routing, short codes, or workspace check approval boundaries. | `.mcp.json`, `.agents/mcp_config.json`, `.agentdeck/core/.mcp.json`, `.agentdeck/core/.agents/mcp_config.json`, `.agentdeck/state/checks.json`, `.agentdeck/state/checks-by-workspace/*.json`, `.agentdeck/core/src/core/project-init.ts`, `.agentdeck/core/src/core/card-code-format.json` | 2026-12-11T06:04:14.677Z | current |
| [Multi-Agent Dispatch & Runtime Engine](./dispatch.md) | Modifying adapter registry, preflight checks, concurrency limits, telemetry routing, or Deck Office seat display. | `.agentdeck/SUBAGENT-DISPATCH.md`, `.agentdeck/agent_dispatch.py`, `.agentdeck/core/src/adapters/agents.yaml`, `.agentdeck/core/src/worker.ts`, `.agentdeck/core/src/mcp/server.ts`, `.agentdeck/core/src/mcp/remote-write-tools.ts`, `.agentdeck/core/src/core/preflight.ts`, `.agentdeck/core/src/core/telemetry.ts`, `.agentdeck/core/src/core/quota.ts`, `.agentdeck/core/src/cli.ts`, `.obsidian/plugins/deck-office/reader.cjs`, `.obsidian/plugins/deck-office/main.js`, `.agentdeck/core/src/core/tasks.ts`, `.agentdeck/core/src/core/task-routing.ts`, `.agentdeck/core/src/core/runner.ts`, `.agentdeck/core/src/core/task-notes.ts` | 2026-12-11T06:04:16.345Z | current |
| [Obsidian Workbench & Task Notes](./ui.md) | Modifying Vault workbench, Deck Office plugin, 任务索引.base, CSS snippets, or task-card layout/rendering. | `工作台.md`, `任务索引.base`, `.obsidian/app.json`, `.obsidian/snippets/agentdeck-visual.css`, `.agentdeck/core/src/core/workbench.ts`, `.agentdeck/core/src/core/task-notes.ts`, `.agentdeck/core/src/core/task-routing.ts`, `.agentdeck/agent_dispatch.py`, `.agentdeck/templates/断点摘要模板.md`, `.obsidian/plugins/deck-office/*`, `.obsidian/plugins/deck-office/assets/*`, `.obsidian/community-plugins.json`, `.agentdeck/test_office_reader.cjs`, `.agentdeck/core/src/core/card_codes.py`, `.agentdeck/core/src/core/task-codes.ts`, `.agentdeck/state/project-routing.example.json`, `.agentdeck/test_agent_dispatch.py`, `.agentdeck/test_graph_layout.cjs`, `.agentdeck/test_workbench_reader.cjs`, `docs/demo-vault/en/.obsidian/workspace.json`, `docs/demo-vault/zh/.obsidian/workspace.json`, `docs/demo-vault/prepare.mjs` | 2026-12-11T06:04:18.122Z | current |
| [Vault language and starter files](./vault-localization.md) | Changing deck init, bilingual card paths, card rendering, or the dashboard. | `.agentdeck/core/src/core/i18n.json`, `.agentdeck/core/src/core/setup.ts`, `.agentdeck/core/src/core/workbench.ts`, `.agentdeck/core/src/core/task-notes.ts`, `.agentdeck/core/src/mcp/remote-write-tools.ts`, `.agentdeck/agent_dispatch.py`, `.agentdeck/core/src/core/i18n.ts`, `.agentdeck/core/src/core/card_codes.py`, `.obsidian/plugins/deck-office/main.js`, `.obsidian/plugins/deck-office/reader.cjs` | 2026-12-11T06:04:19.994Z | current |

## Context map

```mermaid
graph LR
  MAP[MAP.md]
  MAP --> api
  MAP --> architecture
  MAP --> conventions
  MAP --> data
  MAP --> decisions
  MAP --> dispatch
  MAP --> ui
  MAP --> vault-localization
```
