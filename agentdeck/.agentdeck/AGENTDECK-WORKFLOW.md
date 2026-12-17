# AgentDeck workflow and Hop-1

## Hub, workspace, vault, and state

The hub owns shared task state, leases, and run metadata. Keep source code, deliverables, and project context in the target workspace.

| Setting | Role |
|---|---|
| `AGENTDECK_HUB_ROOT` | Hub root for Python, local MCP, and worker/hook wiring. |
| `AGENTDECK_PROJECT_ROOT` | Legacy name in earlier documentation. Current entry points use `AGENTDECK_HUB_ROOT` or an explicit `--project-root` where supported. |
| `AGENTDECK_WORKSPACE_ROOT` | Active checkout passed to workers and local MCP. `sourceRoot` identifies the original project, and `executionRoot` identifies the checkout where the worker edits. |
| `AGENTDECK_OBSIDIAN_DIR` | Vault root for cards, raw evidence, and the workbench. |
| `AGENTDECK_STATE_DIR` | State directory override for SQLite, leases, and runtime configuration. The normal hub location is `.agentdeck/state/`. |

## Cards and state

Use the [daily playbook](./SKILL.md) for leases and CLI entry points. Reuse an eligible active card under the configured continuation policy. Write leases bind to an active `taskRef` or `taskId`. The configured card policy defines the micro-edit exemption. A delegated task with `parent` defaults to `noCard: true`. Keep one master card unless the operator requests a child card. Use `parent`, `derived_from`, and `depends_on` for their respective lineage relationships where applicable.

The `numbering` object in `card-policy.json` controls the issuing `prefix`, legacy `acceptedPrefixes`, `defaultProjectMode`, per-project `projectModes`, `inboxStyle`, and whether `allowInitZero` (default `false`) permits legacy initialization codes ending in `.0`. Prefer `deck project init <name> [--code <code>] [--workspace <dir>] [--goal <text>]` so the project hub `<Project>.md` serves as the project initialization card and real tasks start at `.1`. Use the shipped example and preserve already-issued codes. Cards created with an unnumbered hash suffix (in `inboxStyle: "hash"` or `"hash"` project mode) can be finalized once to an explicit numbered code via `agent_dispatch.py handoff --task-dir <ref> --code <num>` (or `init --code`), keeping the old hash code in `aliases` and rejecting rewrites on already-numbered cards.

The seven workflow categories are ordered below by current-task urgency. The final category has two persisted values. The machine values and aliases are defined in `status-contract.json`.

| Category | Persisted card value | Meaning |
|---|---|---|
| Blocked | `blocked` | A prerequisite or dependency prevents work. |
| In progress | `in_progress` | Work is active. |
| Awaiting review | `completed` | Execution is ready for acceptance. |
| Open | `open` | Ready to start. |
| External run | `async` | Work continues outside the current session. |
| Deferred | `deferred` | Paused or awaiting an operator decision. |
| Terminal | `closed`, `cancelled` | Accepted or cancelled. |

## Coordinator cards

`ad_type` selects the card kind: `task` (the default execution card), `project_hub` (one root card per project), and `sub_hub` (a branch coordinator). A sub-hub also carries `status` `active` or `archived`; a project hub carries no lifecycle status.

A project hub renders three sections: `hub-init` with positioning, project code, workspace, and initialization date, or `hub-goal` on a sub-hub; `hub-children` with its direct children; and optional `hub-notes`. There is no stats strip and no separate archive foldout. `deck workbench refresh` rebuilds the directory blocks from the current card snapshot and leaves the notes section intact.

```text
deck project sub-hub --project "Example" --title "Branch" --goal "Coordinate work"
deck project sub-hub --ref <code> --status archived
deck project sub-hub --ref <code> --status active
python -B -X utf8 .agentdeck/agent_dispatch.py init --ad-type sub_hub --project <name> --workspace <dir> --title <title>
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir <code> --status active
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir <code> --status archived
deck tasks delegate <agent> <prompt> --parent <hub> --standalone-card
deck workbench refresh
```

Remote MCP `upsert_plan_card` creates a sub-hub with `ad_type: "sub_hub"` plus optional `parent`, `goal`, `notes`, and `status`, and takes `ref` when updating an existing coordinator card.

Write leases, direct worker dispatch, execution handoff, and command staging require an execution card. A delegated task with `parent` defaults to `no_card`. Pass `--standalone-card` with `--parent <hub>` to create a linked child execution card.

## Contract v1

Human-facing dialogue, the card overview (`# Task Overview` / `# 任务概览`), and UI use `vault_lang`, the effective vault language (`en` or `zh`). Setup stores the language as `lang` in `deck.config.json`. Agent-to-agent specs, Orders, Prompts, Receipts, `log_progress`, `note`, and card details (`# Details` / `# 补充细节`) use concise English. Preserve literal vault names and badges in backticks. End card-related user replies with the code and title.

Select L0 for triage, L1 for research or review, and L2 for implementation and verification. Start the receipt with `[<STATUS> | <MODE>]`, using the mode name, such as `IMPLEMENTATION`. Label observations `FACT`, inferences `ASSUMPTION`, and gaps `UNKNOWN`. List files and checks, identify who verified the evidence, and state any blocker or follow-up.

| Receipt | Meaning | Card handling |
|---|---|---|
| `DONE` | All acceptance criteria verified. | Controller verifies the receipt and moves the card to `completed` for review. |
| `DONE_WITH_FOLLOWUPS` | Core criteria verified, with explicit non-blocking work remaining. | Keep `in_progress` or use `completed`, according to what remains. |
| `PARTIAL` | Resumable work remains. | Keep `in_progress` or use `async` if work continues externally. |
| `BLOCKED` | Required input, permission, or environment is unavailable. | Use `blocked` or `deferred` for a pending decision. |

A quota handoff starts with `HANDOFF:` and includes the checkpoint. L0 checks references, L1 cites observed file locations or output, and L2 verifies the final edited state. Record exact pass/fail counts when a suite reports them. Reuse matching worker evidence only when its scope and final state are verified. Follow the runtime permission envelope and preflight/edit checks. Record the card update separately from implementation evidence.

## Hop-1: Web and local

**Web = Brain, Local = Hand.** Web plans and reviews through Remote MCP. Local handles edits, execution, and verification.

1. Start or resume a web session with `read_workstate_snapshot`. Start with read_task_card(view="resume"), then request a summary or line range only as needed and bounded evidence with `read_evidence`. The latter can include the original task, prompt metadata, changed files, run/log tails, and card evidence.
2. Use `upsert_plan_card` to capture the plan, then `handoff_to_local` to post a `web_handoff` notice for an interactive session. Both `target_agent` and `suggested_scope` are optional. The local operator selects the execution route within the authorized scope. If Web needs local facts to plan, request L1, keep the card `in_progress`, and review those facts before issuing an L2 order.
3. `delegate_task` requires `orchestrate` and starts a headless `codex`, `claude`, or `dsh` worker. Supply a whitelisted workspace and narrow scope for writes. Interactive handoff uses `handoff_to_local` with `review` access.
4. Review results with `append_review_note`. A passing review can request `target_status: "completed" | "closed"`. For a Python card with runs, supply the matching `review_round`.

`AgentDeck-Docs` is read-only. Use `list_workspace_files` and `read_workspace_file` to discover its five documents. Virtual `SKILL.md` resolves the configured `agentDeckSkillPath`, otherwise the user-home skill at `~/.agents/skills/agentdeck/SKILL.md` if present, otherwise the tracked `.agentdeck/SKILL.md`.

## Preflight, rollback, and evidence

`preflight.ts` defines ten blocking error codes. Synchronous checks cover the first nine. The async quota check runs after synchronous success unless explicitly skipped.

| Code | Gate |
|---|---|
| `ERR_COORDINATOR_CARD` | Direct worker dispatch requires an execution card. Use the coordinator as the parent of a new child card. |
| `ERR_WORKSPACE_INVALID` | Source exists as a directory outside application install roots. |
| `ERR_SCOPE_REQUIRED` | Write dispatch has a scope unless explicitly allowed unscoped. |
| `ERR_AGENT_BINARY_MISSING` | Configured executable resolves when binary checking is enabled. |
| `ERR_AGENT_CONFIG_INVALID` | Agent and adapter registry resolve. |
| `ERR_CLAIM_CONFLICT` | Scoped files have no overlapping active lease. |
| `ERR_SCOPE_INVALID` | Scope normalizes and claims can be checked. |
| `ERR_ACTIVE_RUN_EXISTS` | The task has no starting or running round. |
| `ERR_DIRTY_GIT_NON_ISOLATED` | Non-isolated write dispatch requires a clean Git working tree. |
| `ERR_QUOTA_HANDOFF` | Allowance permits launch under the configured policy. |

Prompt hygiene emits four non-blocking warnings: `WARN_READONLY_WRITE_INTENT`, `WARN_ANTIGRAVITY_TERMINAL`, `WARN_BATCH_NO_BACKUP`, and `WARN_WRITE_NO_VERIFICATION`.

Write dispatches record rollback anchors. Use `deck rollback <ref> [--round <N>] [--dry-run | --apply] [--prune-new]`. Start with a dry run. Apply restores the selected round, and pruning also removes newly created files captured by the anchor. Use `deck audit-untracked` for card and lease coverage, `deck audit-privacy --scope git` and `deck audit-privacy --scope release` for privacy checks, `deck agents` for adapter lookup, and `deck telemetry` for routing evidence. Stage commands through `stage_command` or either CLI documented in the playbook.

Examples accepted by PowerShell and POSIX shells when run from the repository root:

```text
deck init --lang en
python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace "." --title "Example task" --status in_progress
python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir "ad-ex.1" --status in_progress --log "Verified local evidence"
python -B -X utf8 .agentdeck/agent_dispatch.py stage --task-dir "ad-ex.1" --command "npm test" --purpose "Verify Example Project"
deck command stage --task "ad-ex.1" --file "command.json"
deck workbench refresh
```

SSH targets are configured in `remote-targets.local.json` in the state directory. The read-only tools `remote_host_telemetry`, `remote_queue_status`, `remote_list_files`, and `remote_read_or_search` use the bundled probe over non-interactive SSH. A transient disconnect can return cached output marked `stale: true`. Use the probe timestamp when reporting evidence.

For local controller-to-worker dispatch, see [Hop-2](./SUBAGENT-DISPATCH.md).

## Dispatch retries and external observers

Use one stable key for the same request. Use `--request-id` on `deck tasks delegate` or Python `run`, `requestId` on Local MCP delegate, and `request_id` on Remote MCP. Keep the caller and arguments unchanged. After a disconnect check the original ID, session and receipts before retrying. An existing ID or a successful status query does not prove completion. A new attempt after verified failure needs a new key. Use either a configured model or a tier. Python direct Codex accepts `--service-tier` and `--reasoning-effort`. Worker service settings come from its adapter.

Use `deck tasks audit --project-root <hub>` for a read-only list of supervisor anomalies and unfinished commands on finished cards. Check PID identity, task runs, workspace changes and external receipts before action. A closed parent cannot authorize a new no-card run. A staged command is a plan. Record submitted/running with its external ID and revision, then record the verified outcome. Never infer success from submission or closure.

A local scheduler or event handler can call `agent_dispatch.py handoff --task-dir <ref> --external-event <json-file>` on meaningful changes. Start from in_progress, use one active job per card, a unique job ref per attempt and increasing nonnegative sequence numbers. Send a short summary free of credentials. Example snapshot

    {"ref":"batch-42","sequence":3,"state":"running","summary":"Scoring 80 of 100"}

Queued, running, waiting and polling use `async`. Completed, failed or cancelled events record the external result and wait for analysis in `async`. Resume substantive work with `handoff --status in_progress`, or use `--needs-decision` for an actual human blocker. Stop the previous observer before changing jobs. The observer owns event collection and failure detection. This interface never submits, cancels or polls the remote job. No model timer is required.

## Execution ownership, activity, and cleanup

A lease is coordination only. A bare `claim`, renewal, or `release` must leave card status, owner, model, execution records, and SQLite unchanged; a claim supplements activity but never proves it. Scope enforcement and lease conflicts still apply. Inside a real tool session, activity may bind to an existing task-bound lease, but only a real execution event starts a run.

Ownership rules:

- `agent` is the responsible executor; `created_by` is preserved when known and stays unknown for uncertain legacy cards; `updated_by` is the actual writer. Keep `agent`, `model`/`model_override`, and `effort` consistent in Markdown and SQLite. When a new owner has no known model metadata, clear the previous owner's model/effort settings instead of copying them. Never infer agent identity from a model name.
- Transfer ownership only on explicit assignment/takeover, or an unambiguous execution start/reopen when no competing fresh executor exists. Reads, resume inspection, reviews, ordinary progress, assistance, manual status edits, and closure never imply takeover. Preserve contributor identity in history without switching the card owner or its model.

Record execution events with the Python dispatcher's `execution --event start|activity|finish` subcommand (or `handoff --execution-event ...`). `task_runs` stores additive `execution_kind`, `session_id`, and `last_activity_at` fields; old rows default to unknown, and existing Antigravity interactive rows are never treated as dispatched. Deduplicate starts by task, agent, session and continuous run; a reopen creates a distinct run. Activity extends an existing run only, so a late heartbeat never revives an ended run. `claims.execution_run_id` binds a lease to its execution generation; start/claim creation backfill unbound leases, and finish may delete only leases bound to the verified run that actually transitioned to a terminal row. Save the run_id returned by start (also printed by an executing handoff). Pass --run-id with the same task, execution kind, agent and session to every activity, finish and delivery handoff. After reopening, retain the new ID separately from queued events. Never look up the latest ID to complete an older request. For compatibility, unnumbered activity and finish can target only a single generation in the entire matching history. An ambiguous event leaves runs and leases unchanged. An ambiguous delivery is rejected before writing the card. Interactive cleanup never falls back to task-bound worker ownership, task-wide finalizers are not used to clear UI, and unrelated sessions or live dispatch workers are never bulk-finished. Finish is idempotent and releases only the ending task/session's own leases. Completed (including pending review), closed, and cancelled cards stop driving busy state for interactive residuals and residual claims; a still-running dispatch worker remains visible live-worker evidence until it exits or the card is terminal history.

Interactive silence expires after 15 minutes by default (`execution.interactiveInactivityMinutes` in `deck.config.json`, or `AGENTDECK_INTERACTIVE_INACTIVITY_MS`); this is independent of lease TTL. Hooks send automatic heartbeats only on real tool/lifecycle activity and no more than once per 5 minutes. No model calls, unconditional timers, or idle-client keepalives are used. Expiry clears busy display only and keeps task status, history, and resumability; silence never auto-completes a task. A fresh execution event may resume the card.

Claude Code installs tool/start/stop/end hooks locally. Antigravity installs start/tool activity hooks; exit relies on expiry where the client lacks a local exit hook. Codex and DSH have no AgentDeck-installed local hook here: use explicit `execution` events or the 15-minute expiry. The Core workbench, dashboard, and Deck Office readers share fresh execution evidence (including read-only work) for busy state. `in_progress`, ownership, and leases alone are not activity; concurrent agents need an explicit relationship plus live evidence before showing joint or coaching. Schema upgrades are forward-only: an already-running MCP client may reject a newer database; reconnect or restart it with the current Core rather than downgrading the database or bypassing the version check.

## Incremental takeover

Read with deck tasks resume <ref> or local status(view="resume"). For authorized interactive work use `deck tasks resume <ref> --start` before editing. Add `--takeover` for formal transfer or `--review` for completed/pending review. For progress use `execution --event activity --task-dir <ref> --kind <kind> --agent <agent> --run-id <id>`. Finish via `handoff --task-dir <ref> --executor <agent> --run-id <id> --execution-event finish --status completed`. An exact run ID implies interactive or review after identity checks. Dispatch requires explicit --execution-kind dispatch. Include --session-id when present, keep in_progress for parallel work, and use --agent on handoff only to transfer ownership. Refresh only the matching execution on actual progress. Preserve the returned agent, session, kind and run ID through Python handoff. A new generation requires its own receipt. Resume returns `handoff_context` (recent `[!ad-handoff]-`, `[!ad-attachment]-`, and dispatch blocks) and `latest_collab` (recent collaboration action log) when present. Recheck changed files, current authorization and referenced external jobs before acting. Read older evidence only when relevant. At milestones, launch, failure, decision changes or exit, use handoff --handoff-file with id, summary and optional resume object, or pass `--handoff-title` with `--handoff-body` / `--handoff-body-file` (normal Markdown; reserve `attachment_lang` / `--attachment-lang` for code or raw source). Multi-agent rounds group under one `[!ad-collab]-` fold with per-turn expandable prompts and replies, omitting it for single-agent rounds. Supply changed English fields only (phase, result, external, open, permissions, next, failed, unverified, verify). Null clears a resolved field. Keep status and next in standard handoff options for the overview. Example patch with a scoped decision (project, direction or task) replacing a prior key on this card:

    {"id":"phase2","summary":"已切换方案","resume":{"phase":"validation","external":null,"decisions":{"task:new":{"text":"Use B","supersedes":"task:old"}}}}

Omit supersedes for a new decision. Check parent decisions when scope changes. Recorded permissions never grant access.

## History and artifacts

Use deck tasks history <ref> [--search <text>] [--artifacts] or local status(view="history" or "artifacts", search, offset). Omit search for the complete card and referenced SHA-256 verified volumes. Save stdout separately for recovery, never overwrite the active card. Preserve .agentdeck/raw/by-id with the vault. Unreferenced files after interruption are safe to retain. A checksum failure requires restoring that file from backup. The ninth round or over 32768 UTF-8 bytes triggers offloading beyond the latest three. Manually altered and unsigned legacy Python entries stay inline. DB mirrors regenerate from source messages. Supply artifacts in handoff JSON as an array of objects with path, purpose and status. Use absolute workspace paths or remote URIs. New states append to the index, no copying or implicit verification.

## One execution checkpoint

Use `handoff --task-dir <ref> --status in_progress --handoff-file <utf8.json>` for Python execution cards. For delivery use `--status completed` and leave review pending. Existing flags still work. Supply a stable per-card event ID and one short summary in the vault language. Repeat the same payload and flags to retry. A changed event needs a new ID.

```json
{"id":"sample-01","summary":"已核对两轮回复，第二轮缺少原始指令。","next":["核查本地记录。"],"evidence":["test.log"]}
```

Optional strings are `goal`, `log`, `decisions`, `acceptance`, `reply` and `conclusion`. Use arrays of strings for `user_instructions`, `done`, `next`, `evidence` and `deliverables`. For local handoffs omit `--user-instruction` and `user_instructions` by default. Supply only the exact passages the user explicitly requests to archive. Keep formal cross-client commands, dispatches, follow-ups, actual worker prompts and replies, and handoff context intact. Summarize decisions, reasons and results. Put next actions in `next` and new evidence in structured fields. Only incremental details get an execution fold. Leave prior rounds intact. Record only important replies, decisions and outcomes. Use `conclusion` and `deliverables` at completion. Use `--written-file` only for verified project outputs. Never reconstruct missing replies. Worker prompts and final messages are captured by run ID. Do not repeat them in the controller log.

## Extended card operations

- `ad_type` is `task` (default), `project_hub`, or `sub_hub` (`active`/`archived`). Hubs contain a goal, direct children, and optional notes. Execution cards own leases, dispatch, handoff, and staged commands.
- Skip cards for Q&A, discussion and one-off small changes. For resumable tasks run init once. An ambiguous result means ask the user. Select with --ref (code, alias, ID or path), use --intent correction to reopen the original for omissions or corrections, --intent new for an independent deliverable. Never merge duplicates automatically.
- Only after explicit human approval pass --user-approved for --ad-type sub_hub, --parent or --code. Do not infer hierarchy from similar titles. Supply --written-file for verified project output. Inbox promotion retains identity and historical references. Use --derived-from, --depends-on or --related with --relation-evidence. Record cancellation reasons with --log. Remote planning equivalents use user_approved, new_deliverable, related and relation_evidence. Reopen or reparent execution cards locally.
- History stays in place. Expand History in the workbench or hub. The global graph and explorer show closed and accepted tasks by default. Toggle their history independently via persistent Obsidian commands. Local graphs keep historical neighbors. Cancelled tasks have a separate opt-in.
- Reuse an eligible card or create one for non-trivial work. The state directory's `card-policy.json` controls the card gate and `numbering`. Call `claim` with an active `taskRef` or `taskId`, narrow paths, and intent. Keep the lease alive with `heartbeat` and finish with `release`.
- Stage external or heavy commands via MCP `stage_command`, Python `agent_dispatch.py stage`, or Node `deck command stage`. Record the command, purpose, working directory, and prerequisites. Use MCP or the Node JSON request for environment overrides. Record results after verified execution.
- In Remote MCP, start a fresh session with `read_workstate_snapshot`. Use the read-only `AgentDeck-Docs` workspace to open the instructions, workflow, dispatch spec, and `SKILL.md`. Use `handoff_to_local` for interactive handoff and `delegate_task` with `orchestrate` access for headless execution.
