---
name: agentdeck
description: Daily card, lease, dispatch, and command-staging workflow for AgentDeck.
---

# AgentDeck daily playbook

Run these commands from the AgentDeck project root. Use the workspace path for source code and deliverables. See [workflow](./AGENTDECK-WORKFLOW.md) for hub and vault overrides, status, and Hop-1. See [dispatch](./SUBAGENT-DISPATCH.md) for Hop-2.

## Deck Core CLI

`deck` and `agentdeck` are aliases for the Node CLI.

| Command | Use |
|---|---|
| `deck init --lang en` or `deck init --lang zh` | Set up the vault and agent integrations. |
| `deck agents --agent <name>` | Look up configured models, tiers, and capabilities. |
| `deck tasks status <ref>` | Inspect a delegated task. |
| `deck tasks delegate <agent> <prompt> [--scope <paths>]` | Start a delegated task. |
| `deck tasks reassign <ref> [agent]` | Continue the task with an available agent. |
| `deck tasks rebuild-notes --task <ref>` | Refresh a task's vault mirror. |
| `deck command stage --task <id> --file <json>` | Stage a command from a JSON request. |
| `deck audit-untracked` / `deck audit-privacy --scope git` | Inspect work coverage and scan for private material. |
| `deck rollback <ref> --dry-run` | Preview restoration from a rollback anchor. |
| `deck telemetry` | Inspect routing evidence. |
| `deck project init <name> [--code <code>] [--workspace <dir>] [--goal <text>]` | Initialize a project hub card and routing (no separate `.0`/`.1` init task). |
| `deck workbench refresh` | Rebuild workbench summaries. |

The adapter registry is `agents.yaml`. Put local overrides in `agents.local.yaml` and use `deck agents` to inspect the effective registry.

## Python card and dispatch CLI

Prefix each operation below with `python -B -X utf8 .agentdeck/agent_dispatch.py`.

| Operation | Use |
|---|---|
| `init --workspace <dir> --title <title> --status <status>` | Create a card. |
| `handoff --task-dir <ref> --status <status> [--code <num>]` | Update the card, record a checkpoint, and optionally finalize a hash code to a numbered code. |
| `subagent --task-dir <ref> --child-task-id <id>` | Attach a delegated run to its master card. |
| `stage --task-dir <ref> --command <cmd> --purpose <reason>` | Stage a command for a card. |
| `list --status <status>` | List cards filtered by state. |
| `status --task-dir <ref>` | Inspect the latest dispatch. |

## Day-to-day operation

- Reuse an eligible card or create one for non-trivial work. The state directory's `card-policy.json` controls the card gate and `numbering`. Call `claim` with an active `taskRef` or `taskId`, narrow paths, and intent. Keep the lease alive with `heartbeat` and finish with `release`.
- Stage external or heavy commands via MCP `stage_command`, Python `agent_dispatch.py stage`, or Node `deck command stage`. Record the command, purpose, working directory, and prerequisites. Use MCP or the Node JSON request for environment overrides. Record results after verified execution.
- In Remote MCP, start a fresh session with `read_workstate_snapshot`. Use the read-only `AgentDeck-Docs` workspace to open the instructions, workflow, dispatch spec, and `SKILL.md`. Use `handoff_to_local` for interactive handoff and `delegate_task` with `orchestrate` access for headless execution.
