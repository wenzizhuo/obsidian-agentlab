# AgentDeck local dispatch and Hop-2

## Agent matrix

Choose by the capability needed for the slice and the installed adapter. Use `deck agents` to inspect effective capabilities and model mappings from `agents.yaml` and `agents.local.yaml`. Agent IDs below name CLI adapters.

| Adapter | Capabilities | Working directory and isolation | Tool limits | Lease MCP |
|---|---|---|---|---|
| `codex` | Scoped edits, investigation, terminal verification | Worktree or project root. Scoped runs may use `--cd` and `--add-dir`. | Adapter sets read-only or workspace-write sandbox. Keep scratch inside the execution root. | `agentdeck` |
| `dsh` | Read-only analysis, scoped edits, terminal verification | May start at the configured `sessionWorkspace`. Resolve project-relative paths from `executionRoot`. | Uses the configured permission mode and worker scope. | `agentdeck` |
| `claude` | Read-only review, scoped edits | Worktree or project root. | Plan mode for read-only work. Scoped writes use `dontAsk` with an edit allowlist. | `agentdeck` |
| `antigravity` | Planning, review, file tasks | Worktree or project root. Native CLI path isolation is unavailable. Use the lease and edit guard. | Headless terminal calls are denied. Use approved `run_check` for checks. Interactive web handoffs use `handoff_to_local`. | `agentdeck` |

## Session lifecycle and allowance

Controllers default to fresh `delegate` sessions per slice to limit long-context token growth and attention drift. Reserve `reply` for an immediate minor fix or narrow follow-up that keeps the same scope and permission. It resumes the same agent session. Use the original task ID for `reassign` after a failed or allowance-stopped dispatch. A new slice carries the master card reference and only the evidence and context it needs.

Inspect `usage` at checkpoints. The adapter's configured `usage` and threshold determine whether its lowest allowance window requests a handoff. Apply `overrideAllowance` only to an explicitly authorized named dispatch or reassignment, with `allowanceOverrideReason` and a positive balance. Quota exhaustion and provider limit errors still trigger the handoff path. An unknown reading is reported as unknown. Task budgets apply to fresh tokens across runs and are checked between runs.

## Hop-2 delta protocol

`worker.ts` injects Contract v1 and the runtime prefix, including task identity, scope, working directories, and permission boundaries. The controller prompt supplies the task delta:

- Goal, relevant context pointers, and acceptance criteria.
- Master card reference and any existing evidence needed for this slice.
- Exact scope, protected files, and the checks the worker should perform.

The worker claims exact edit targets against the original task, uses the execution checkout, and reports facts, changed files, and verified checks using the [receipt contract](./AGENTDECK-WORKFLOW.md#contract-v1). The controller verifies the result and records the outcome on the master card. To attach a delegated run, use `python -B -X utf8 .agentdeck/agent_dispatch.py subagent --task-dir <ref> --child-task-id <id>`.

Example deltas for `Example Project` and master card `ad-ex.1`:

| Mode | Scope and acceptance |
|---|---|
| L0 triage | Locate the entry point and report the path and symbol. |
| L1 research / review | Inspect the command adapter in read-only mode and cite the relevant lines. |
| L2 implementation | Update the named parser files and verify the approved parser checks. |

See the [daily playbook](./SKILL.md) for claims, staging, and lookup.
