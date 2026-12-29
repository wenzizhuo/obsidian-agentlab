---
name: agentdesk
description: Track ad-* cards, resume long tasks and coordinate AgentDesk handoffs.
---

Use the CLI for card changes. Card JSON is authoritative. Never edit generated views or log secrets.

Run `node <program-root>/bin/desk.mjs` against the configured data root:
- overview [--hub CODE] [--include-done] finds existing cards.
- read REF before writing. Check target and ancestors. Keep details collapsed by default. Use --record-id ID for one record, --full only as needed.
- upsert --parent HUB --kind task --title TITLE --goal GOAL --workspace DIR creates a task.
  Set `goal` in 1–4 short bullets covering acceptance scope, objective checks and any explicit auto-close authority.
- append REF --summary TEXT --actor-json JSON [--status STATE] [--conclusion TEXT]
  Update `current_conclusion` with results, decisions and pending review items when they change.
  Pair --detail-title and --detail-body for evidence. Use --ai-detail for English handoff updates.
  Give actual actor fields {env,client,provider?,model?,effort?}. Omit unknowns.
  Use --collaborators-json only for other contributors [{actor,role}].
- context list | read NAME | write NAME --file PATH manages durable notes. Read before replacing.

Use brief lists in the user’s language for summary, current_conclusion and details.
Checkpoint each verified stage with `append`. Use `upsert --ref REF --ai-brief TEXT` to overwrite `ai_brief` in English after each step.
Give the exact next action. For jobs, include progress and artifact locations and how to report results. Flag collection-only or pending confirmation.
Read back the target card itself. Verify `append` (record, status, conclusion) and `upsert` (changed fields) separately. Check for an existing record before retrying `append`.

On a card reference alone, read the card and check `ai_brief` against the current user request. Check jobs and artifacts first. For collection-only or pending confirmation, report without changes.
Respect planning-only and approval boundaries. Resume only authorized stages after checking prerequisites.

Tasks: open, doing, running (background), review (awaiting acceptance), paused, done (accepted), dropped. Hubs: active, archived.
- Keep `running` while jobs are queued, executing or have scheduled automatic follow-ups.
- Move `running` to `doing` when jobs finish but analysis, fixes or more evidence remain.
- Enter `review` only when all deliverables and analysis are complete and a pass closes the card directly.
- Pass → `done`. Fail → `doing` with specific rework items.
- Go directly to `done` only if explicitly pre-authorized and all objective checks pass.

## Portable workflow

- Track durable, multi-step work. A hub groups related projects or tasks. Create it with
  `upsert --kind hub --code ad-demo --title "Demo"`. Let Core assign child codes.
  A code can change. Preserve the immutable ID when referencing a card across renumbering.
- For MCP, map overview/read/upsert/append/context/search to overview, read_card, upsert_card,
  append_record, context_io and search_history. Use `search "terms" --project ad-demo` to locate prior evidence.
  Read the original record to distinguish historical statements from current decisions.
- Keep the goal stable. Append dated evidence, checks and unresolved issues. Use current_conclusion
  for what is true now and ai_brief for what the next agent should do, including stop conditions.
- With authorization, assign isolated scopes. Only the controller updates cards. Workers return
  paths, checks and blockers. Never infer authority to publish or to change a running job.
- Record the job ID, safe log location, last verified progress and next check before handing off.
  After interruption, inspect the live job and outputs before resuming. Avoid duplicate launches.
- Adapt command paths, language, model routing and optional integrations locally. Never copy
  credentials, private configuration or personal task histories into shared templates.
