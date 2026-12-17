---
title: Multi-Agent Dispatch & Runtime Engine
read-when: Modifying adapter registry, preflight checks, concurrency limits, telemetry routing, or Deck Office seat display.
covers-files: [".agentdeck/SUBAGENT-DISPATCH.md",".agentdeck/agent_dispatch.py",".agentdeck/core/src/adapters/agents.yaml",".agentdeck/core/src/worker.ts",".agentdeck/core/src/mcp/server.ts",".agentdeck/core/src/mcp/remote-write-tools.ts",".agentdeck/core/src/core/preflight.ts",".agentdeck/core/src/core/telemetry.ts",".agentdeck/core/src/core/quota.ts",".agentdeck/core/src/cli.ts",".obsidian/plugins/deck-office/reader.cjs",".obsidian/plugins/deck-office/main.js",".agentdeck/core/src/core/tasks.ts",".agentdeck/core/src/core/task-routing.ts",".agentdeck/core/src/core/runner.ts",".agentdeck/core/src/core/task-notes.ts"]
updated-at: 2026-12-11T06:04:16.345Z
source-hash: 7f10935a9b591a0a0c6ee3c3b14e68bcfe868d14b241d703c74d89ee6817b4b8
---

# Multi-Agent Dispatch & Runtime Engine

See the [dispatch spec](../../SUBAGENT-DISPATCH.md) for adapter selection, session lifecycle, and Hop-2. Inspect effective configuration with `deck agents`.

- **Adapters and runtime.** `agents.yaml` defines the shipped registry and `agents.local.yaml` can override it. `worker.ts` injects Contract v1 and the runtime envelope, including `executionRoot`, `projectRoot`, permissions, and scope. It persists `round-NN_prompt.json` in the vault's raw evidence. Result parsers record fresh and cached token counts separately.
- **Preflight and telemetry.** The [workflow](../../AGENTDECK-WORKFLOW.md#preflight-rollback-and-evidence) lists preflight gates. `telemetry.ts` and `routing_telemetry` group evidence by agent, model, and effort. `low_confidence` indicates a count below `min_samples`. Separate model and agent fallback counts are available.
- **Routing and allowance.** A registered workspace or project hint can route a read-only card to its project folder. Same-agent resumes preserve model selection. Cross-agent reassignment clears the prior override unless a new one is supplied. Allowance checks use adapter configuration and record the human reason for an explicit override.
- **Deck Office Aggregation (`.obsidian/plugins/deck-office/reader.cjs`)**: Compact local seat bar showing per-agent state and live allowance; active runs and self-managed active checkpoints feed workstations, while direct collaboration and reviews can appear in the meeting area.
- **Receipts and errors.** Repeated backfill refreshes a child block in its original round. The worker and note writers keep Contract v1 capsules readable when an adapter returned an incomplete response. Claude JSON failures preserve the readable API error.
