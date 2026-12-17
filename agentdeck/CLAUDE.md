# Claude Code instructions

<!-- agentdeck-context:start -->
## AgentDeck rules

- Explicit human instructions take precedence within the runtime permission boundary.
- Use the configured vault language (`vault_lang`, `en` or `zh`) for user dialogue, card overview (`# Task Overview` / `# 任务概览`), and UI. Use concise English for agent-to-agent specs, Orders, Prompts, Receipts, `log_progress`, `note`, and card details (`# Details` / `# 补充细节`). Keep literal vault names and badges in backticks, such as `Projects/`, `项目/`, `Inbox/`, `其他任务/`, `Dashboard.md`, `工作台.md`, and `✔ 已结案`.
- Bind claims for non-trivial edits to an active `taskRef` or `taskId`. Claim precise paths before editing, renew with `heartbeat`, and finish with `release`. Follow the configured card policy for micro-edits and continuation.
- Omit `--user-instruction` and `user_instructions` unless the user explicitly requests verbatim local archival. Preserve formal dispatch and actual worker exchanges.
- Use one master card for coordinated work. Stage external or heavy commands and report verified evidence. End card-related user replies with the card code and title.

### Read only the route you need

| Task | Reference |
|---|---|
| Card operations, CLI, leases, staging | `.agentdeck/SKILL.md` |
| Agent selection and Hop-2 dispatch | `.agentdeck/SUBAGENT-DISPATCH.md` |
| Web handoff, status, rollback, SSH | `.agentdeck/AGENTDECK-WORKFLOW.md` |
| Source changes and relevant context | `.agentdeck/state/context/MAP.md` |
<!-- agentdeck-context:end -->
