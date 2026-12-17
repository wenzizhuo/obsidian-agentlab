---
title: CLI & MCP Entry Points
read-when: Looking up local or Remote MCP tools, CLI entry points, command staging, or approved workspace checks.
covers-files: [".agentdeck/SKILL.md",".agentdeck/AGENTDECK-WORKFLOW.md",".agentdeck/core/src/cli.ts",".agentdeck/core/src/mcp/server.ts",".agentdeck/core/src/mcp/command-tools.ts",".agentdeck/core/src/mcp/remote-config.ts",".agentdeck/core/src/mcp/remote-security.ts",".agentdeck/core/src/mcp/remote-tools.ts",".agentdeck/core/src/mcp/remote-write-tools.ts",".agentdeck/core/src/core/checks.ts",".agentdeck/core/test/mcp/docs-schema-sync.test.ts",".agentdeck/core/src/core/project-init.ts",".agentdeck/core/src/core/preflight.ts"]
updated-at: 2026-12-16T10:59:12.485Z
source-hash: f9561f83380fdc971bc20470279b58a6f0dc687c28b1fa68fae7debdd1e04aba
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
| `status` | Use view=resume for compact takeover or history/artifacts with search and offset. Omit for delegated state and results. |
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
| `read_workstate_snapshot` | readonly | Aggregate alerts, active cards, filtered task ledger, pending handoffs/commands, and leases (Markdown status wins). |
| `read_hub_overview` | readonly | Read a coordinator hub together with its direct children and aggregated status summary. |
| `read_workspace_routing_policy` | readonly | Read effective Remote MCP mode, project routing, registered workspaces, and card policy. |
| `routing_telemetry` | readonly | Read per-agent/model/effort evidence, with `low_confidence` below `min_samples`. |
| `read_task_card` | readonly | Read view=resume, a summary or paginated lines and optional details. |
| `read_evidence` | readonly | Read task provenance, changed files, and bounded run/log evidence. |
| `list_workspace_files` | readonly | List files within an allowed workspace or the virtual docs workspace. |
| `read_workspace_file` | readonly | Read bounded lines from an allowed file. |
| `remote_host_telemetry` | readonly | Read configured SSH host telemetry (registered on demand when `remote-targets.local.json` defines targets). |
| `remote_queue_status` | readonly | Read configured SSH queue status (registered on demand when `remote-targets.local.json` defines targets). |
| `remote_list_files` | readonly | List files within an allowed SSH target root (registered on demand). |
| `remote_read_or_search` | readonly | Read or search bounded output on an allowed SSH target (registered on demand). |
| `upsert_plan_card` | review | Create or update a planning card (plus re-parenting and `task`→`sub_hub` upgrade in `brain` mode). |
| `append_review_note` | review | Record review and optional attachment. A passing review can request a status transition to `completed` or `closed`. |
| `handoff_to_local` | review | Notify a local session (`create`), or `overwrite`/`withdraw` unconsumed handoffs in `brain` mode. |
| `transition_card_status` | brain | Transition execution cards across the 6 primary states (plus `blocked`/`async`/`needs_decision` flags) or update `sub_hub` `active`/`archived`. |
| `update_context_chunk` | brain | Write a shared context chunk under `.agentdeck/state/context/` and refresh `MAP.md`. |
| `manage_shared_notes` | brain | Read or append persistent shared architectural/project notes (`notes.txt`). |
| `delegate_task` | orchestrate | Start a headless local worker in an allowed workspace. |
| `stage_command` | orchestrate | Stage a command for a card within the allowed workspace. |

The read-only `AgentDeck-Docs` virtual workspace exposes `AGENTS.md`, `CLAUDE.md`, `.agentdeck/AGENTDECK-WORKFLOW.md`, `.agentdeck/SUBAGENT-DISPATCH.md`, and `SKILL.md`. The tracked skill at `.agentdeck/SKILL.md` is the fallback for the virtual skill.

Coordinator creation and updates use `deck project sub-hub`, Python `init --ad-type sub_hub` / `handoff --status active|archived`, or Remote MCP `upsert_plan_card` with `ad_type: sub_hub`. Dispatch preflight refuses direct coordinator use. A standalone child uses `--parent <hub> --standalone-card`. `workbench refresh --hub-project <name>` limits directory writes to the indicated projects, and `agentdeck tasks reindex` rebuilds the SQLite `tasks` query index from Markdown cards.
