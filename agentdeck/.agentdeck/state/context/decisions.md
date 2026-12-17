---
title: Project Decisions
read-when: Understanding hub-vs-workspace split, card/command routing, short codes, or workspace check approval boundaries.
covers-files: [".mcp.json",".agents/mcp_config.json",".agentdeck/core/.mcp.json",".agentdeck/core/.agents/mcp_config.json",".agentdeck/state/checks.json",".agentdeck/state/checks-by-workspace/*.json",".agentdeck/core/src/core/project-init.ts",".agentdeck/core/src/core/card-code-format.json"]
updated-at: 2026-12-11T06:04:14.677Z
source-hash: a1aaf511925e98375426a9fa85b8ddee1d42bae3b40f3d070edd33d6dca254ec
---

# Project Decisions

- Separate the hub (`AGENTDECK_HUB_ROOT`) from the target checkout (`AGENTDECK_WORKSPACE_ROOT`). Hub MCP, workspace MCP, and edit hooks share the hub lease DB.
- Single-agent Python cards and cross-agent delegations use their respective card/command-staging entry points and reuse original `task_id`s.
- Approved checks use the workspace-specific mapping under `.agentdeck/state/checks-by-workspace/`, with the hub's `checks.json` as fallback.
- One MCP server identity (`agentdeck`) and one CLI (`deck`, alias `agentdeck`) are used across hub and workspace instances.
- Daily context navigation enters via `.agentdeck/state/context/MAP.md`.
- Reserve formal short codes against registered project prefixes. For a hash-numbered card, the existing code is retained as an alias when it is finalized through `handoff --code`.
