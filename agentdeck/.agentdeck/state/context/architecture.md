---
title: System Architecture
read-when: Locating AgentDeck state hub vs target workspace boundaries, single-card control, or Remote MCP read-only virtual docs/SSH probes.
covers-files: [".agentdeck/AGENTDECK-WORKFLOW.md",".agentdeck/SUBAGENT-DISPATCH.md",".agentdeck/agent_dispatch.py",".agentdeck/core/src/mcp/server.ts",".agentdeck/core/src/mcp/remote-tools.ts",".obsidian/plugins/deck-office/*"]
updated-at: 2026-12-11T06:04:09.668Z
source-hash: 05ead74cc8be8fab366b404ae22631885f97202481af9af26bd04ea01334a8c9
---

# System Architecture

The AgentDeck hub holds the task and lease DB. The Obsidian vault holds cards, raw evidence, and the workbench. Those roots can coincide. See the [workflow](../../AGENTDECK-WORKFLOW.md#hub-workspace-vault-and-state) for root overrides. Project code, deliverables, and context belong in the target workspace.

Hub and workspace MCP connections share the hub DB and use the target workspace to resolve paths and approved checks. Remote MCP exposes the read-only `AgentDeck-Docs` virtual workspace and configured SSH read-only probes. The workbench and Deck Office read cards, raw runs, and the hub DB.

- **Deck Core** (`.agentdeck/core/`): the engine — CLI (`deck`), `agentdeck` MCP server, adapters, SQLite, telemetry, rollback.
- **Deck Office** (`.obsidian/plugins/deck-office/`): the plugin-rendered Workbench, global and local task graphs, live office seats, and the optional telemetry tab.
- **Runtime state** (`.agentdeck/state/` by default) holds card policy, checks, local routing configuration, and SQLite. Tracked context is kept with the project it describes.

The bilingual demos use shared runtime files copied by `docs/demo-vault/prepare.mjs`. Screenshot activity is seeded into an isolated, fictional vault; project deployment keeps per-vault data and workspace state local.
