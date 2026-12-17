---
name: agentdeck
description: Daily card, lease, dispatch, and command-staging workflow for AgentDeck.
---

# AgentDeck daily playbook

Run from the hub. Keep outputs in the workspace. See [workflow](./AGENTDECK-WORKFLOW.md) for fields and examples, [dispatch](./SUBAGENT-DISPATCH.md) for Hop-2.

## Numbered card ancestry

For approved cards use `--parent` for known ancestry, including with `--code`. A project hub keeps it at project level. Otherwise a dotted code uses its nearest same-project sub-hub prefix (whole segments, archived included), falling back to project level. Verify ancestry. Never infer a parent from the title, automatically reparent reused cards, or treat card ancestry as worker authorization.

## Deck Core CLI

`deck` and `agentdeck` are aliases for the Node CLI.

| Command | Use |
|---|---|
| `deck init --lang en` or `deck init --lang zh` | Local vault. Add --client to connect. |
| `deck agents --agent <name>` | Models, tiers, capabilities |
| `deck tasks history <ref> --search <text>` | Add --artifacts for outputs. |
| `deck tasks resume <ref>` | Read only. Work adds --start, transfer --takeover, pending review --review. See workflow. |
| `deck tasks status <ref>` | Inspect a delegated task |
| `deck tasks delegate <agent> <prompt> [--scope <paths>]` | Start a delegated task |
| `deck tasks reassign <ref> [agent]` | Change agent |
| `deck tasks rebuild-notes --task <ref>` | Refresh mirror |
| `deck command stage --task <id> --file <json>` | Stage a JSON request |
| `deck audit-untracked` / `deck audit-privacy --scope git` | Coverage and privacy |
| `deck rollback <ref> --dry-run` | Preview rollback |
| `deck telemetry` | Routing evidence |
| `deck project init <name> [--code <code>] [--workspace <dir>] [--goal <text>]` | Create hub and routing |
| `deck workbench refresh` | Rebuild workbench summaries |

Override adapters via agents.local.yaml.

## Python card and dispatch CLI

Prefix each operation below with `python -B -X utf8 .agentdeck/agent_dispatch.py`.

| Operation | Use |
|---|---|
| `init --workspace <dir> --title <title> --status <status>` | Search and reuse or create |
| `handoff --task-dir <ref> --status <status> [--code <num>]` | Use --handoff-file for deltas. |
| `subagent --task-dir <ref> --child-task-id <id>` | Attach worker run |
| `stage --task-dir <ref> --command <cmd> --purpose <reason>` | Stage command |
| `list --status <status>` | Filter cards |
| `status --task-dir <ref>` | Inspect the latest dispatch |


## Operation

Skip Q&A and small one-offs. For resumable work search once, reuse via --ref, ask on ambiguity. Use --intent correction to reopen or new for independent work. Never auto-merge. Only pass --user-approved for hubs, hierarchy or renumbering with explicit approval. Record relationship evidence and cancellation reasons.

Claim narrow paths with taskRef/taskId, sessionId and intent. Leases never start work. Use `execution --event start|activity|finish`. Handoff with --run-id and matching identity/session. Dispatch needs --execution-kind. Idle expiry 15 min, tool heartbeat 5 min. Stage/verify. Remote starts with read_workstate_snapshot.

Send id, summary and deltas. Use `handoff_title`/`handoff_body` (or `--handoff-title`/`--handoff-body-file`) for Markdown context; fence code only. Omit `--user-instruction` and JSON `user_instructions` on local turns unless the user explicitly requests verbatim archival. Keep dispatch, follow-ups, worker exchanges and handoffs. Never invent replies. Deliver completed, review pending.
