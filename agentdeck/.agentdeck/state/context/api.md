---
title: CLI & MCP Entry Points
read-when: Looking up local or Remote MCP tools, CLI entry points, command staging, or approved workspace checks.
covers-files: [".agentdeck/SKILL.md",".agentdeck/AGENTDECK-WORKFLOW.md",".agentdeck/core/src/cli.ts",".agentdeck/core/src/mcp/server.ts",".agentdeck/core/src/mcp/command-tools.ts",".agentdeck/core/src/mcp/remote-config.ts",".agentdeck/core/src/mcp/remote-security.ts",".agentdeck/core/src/mcp/remote-tools.ts",".agentdeck/core/src/mcp/remote-write-tools.ts",".agentdeck/core/src/core/checks.ts",".agentdeck/core/test/mcp/docs-schema-sync.test.ts",".agentdeck/core/src/core/project-init.ts",".agentdeck/core/src/core/graph.ts"]
updated-at: 2026-12-11T06:04:08.127Z
source-hash: 5db5ec3c86c192feb789367535690225764a2fba399534ad7c58acbf30d079d6
---

# CLI & MCP Entry Points

Use the [daily playbook](../../SKILL.md) for the Node and Python CLI split, the [workflow](../../AGENTDECK-WORKFLOW.md) for Hop-1 and preflight, and the [dispatch spec](../../SUBAGENT-DISPATCH.md) for Hop-2. Tool names in the first column form the documented MCP inventory. Clients can discover argument schemas through MCP `tools/list`.

## Local MCP tools

| Tool | Purpose |
|---|---|
| `ping` | Check server connectivity. |
| `whoami` | Identify the caller and workspace. |
| `note` | Append to the shared notebook. |
| `notes` | Read the notebook. |
| `context_map` | Read the workspace context index. |
| `read_chunk` | Read one context chunk. |
| `update_chunk` | Write a chunk and refresh the map and search index. |
| `search` | Search shared context and progress. |
| `claim` | Claim task-bound edit paths with intent. |
| `heartbeat` | Renew active leases. |
| `release` | Release leases. |
| `delegate` | Launch a fresh scoped task, optionally attached to a master card. |
| `status` | Read task state, scope, and results. |
| `wait` | Wait briefly for a task or retrieve its state. |
| `reply` | Resume the session for a narrow follow-up. |
| `cancel` | Cancel queued or active work. |
| `usage` | Check the agent's configured allowance. |
| `reassign` | Continue an interrupted or failed task. |
| `log_progress` | Append a dated progress note. |
| `run_check` | List or run owner-approved workspace checks. |
| `routing_telemetry` | Read per-agent/model/effort history and confidence. |
| `stage_command` | Save a command and its purpose without running it. |
| `list_commands` | Inspect staged commands. |
| `update_command` | Record a command transition using its revision. |

The hub fallback is `.agentdeck/state/checks.json`. Workspace-specific checks live under `.agentdeck/state/checks-by-workspace/`. Call `run_check` without a name to list the effective checks.

## Remote MCP tools

| Tool | Scope | Purpose |
|---|---|---|
| `read_context_map` | readonly | Read a project's context index. |
| `read_context_chunk` | readonly | Read one context chunk. |
| `list_tasks` | readonly | Find cards and their current state. |
| `read_workstate_snapshot` | readonly | Resume from alerts, active cards, pending handoffs and staged commands, leases, and SQLite state. |
| `routing_telemetry` | readonly | Read per-agent/model/effort evidence, with `low_confidence` below `min_samples`. |
| `read_task_card` | readonly | Read a summary or paginated lines and optional details. |
| `read_evidence` | readonly | Read task provenance, changed files, and bounded run/log evidence. |
| `list_workspace_files` | readonly | List files within an allowed workspace or the virtual docs workspace. |
| `read_workspace_file` | readonly | Read bounded lines from an allowed file. |
| `remote_host_telemetry` | readonly | Read configured SSH host telemetry. |
| `remote_queue_status` | readonly | Read configured SSH queue status. |
| `remote_list_files` | readonly | List files within an allowed SSH target root. |
| `remote_read_or_search` | readonly | Read or search bounded output on an allowed SSH target. |
| `upsert_plan_card` | review | Create or update a planning card, including lineage and optional attachment. |
| `append_review_note` | review | Record review and optional attachment. A passing review can request a status transition to `completed` or `closed`. |
| `handoff_to_local` | review | Notify a local session. Accepts optional `target_agent` and `suggested_scope`. |
| `delegate_task` | orchestrate | Start a headless local worker in an allowed workspace. |
| `stage_command` | orchestrate | Stage a command for a card within the allowed workspace. |

The read-only `AgentDeck-Docs` virtual workspace exposes `AGENTS.md`, `CLAUDE.md`, `.agentdeck/AGENTDECK-WORKFLOW.md`, `.agentdeck/SUBAGENT-DISPATCH.md`, and `SKILL.md`. The tracked skill at `.agentdeck/SKILL.md` is the fallback for the virtual skill.

**Project and graph CLI.** Use `deck project init` to register a workspace, create its project hub and reserve project numbering. `deck graph sync` refreshes the native graph preset. `deck workbench refresh` updates project hubs and the workbench fallback while the interactive Workbench reads the local card set.
