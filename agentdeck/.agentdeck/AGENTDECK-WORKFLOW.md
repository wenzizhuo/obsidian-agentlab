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

1. Start or resume a web session with `read_workstate_snapshot`. Read the relevant `read_task_card` summary or line range and bounded evidence with `read_evidence`. The latter can include the original task, prompt metadata, changed files, run/log tails, and card evidence.
2. Use `upsert_plan_card` to capture the plan, then `handoff_to_local` to post a `web_handoff` notice for an interactive session. Both `target_agent` and `suggested_scope` are optional. The local operator selects the execution route within the authorized scope. If Web needs local facts to plan, request L1, keep the card `in_progress`, and review those facts before issuing an L2 order.
3. `delegate_task` requires `orchestrate` and starts a headless `codex`, `claude`, or `dsh` worker. Supply a whitelisted workspace and narrow scope for writes. Interactive handoff uses `handoff_to_local` with `review` access.
4. Review results with `append_review_note`. A passing review can request `target_status: "completed" | "closed"`. For a Python card with runs, supply the matching `review_round`.

`AgentDeck-Docs` is read-only. Use `list_workspace_files` and `read_workspace_file` to discover its five documents. Virtual `SKILL.md` resolves the configured `agentDeckSkillPath`, otherwise the user-home skill at `~/.agents/skills/agentdeck/SKILL.md` if present, otherwise the tracked `.agentdeck/SKILL.md`.

## Preflight, rollback, and evidence

`preflight.ts` defines nine blocking error codes. Synchronous checks cover the first eight. The async quota check runs after synchronous success unless explicitly skipped.

| Code | Gate |
|---|---|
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
