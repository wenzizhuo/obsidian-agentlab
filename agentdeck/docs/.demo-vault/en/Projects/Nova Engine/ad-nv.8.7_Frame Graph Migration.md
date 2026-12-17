---
cssclasses:
- ad-card
source: python
task_id: demo-nv-8-7
code: ad-nv.8.7
title: Frame Graph Migration
project: Nova Engine
status: in_progress
agent: codex
created_at: '2026-09-19T08:15:00Z'
updated_at: '2026-12-11T00:32:00Z'
parent: '[[Projects/Nova Engine/ad-nv.8_Platform Backends|ad-nv.8 Platform Backends]]'
depends_on:
- '[[Projects/Nova Engine/ad-nv.2.3_Pass Culling|ad-nv.2.3 Pass Culling]]'
has_pending_commands: true
staged_commands_count: 1
---

<div class="ad-header"><span class="ad-code">ad-nv.8.7</span><span class="ad-title">Frame Graph Migration</span></div>

<!-- ad:meta -->
<div class="ad-meta" data-status="in_progress" data-focus="next"><span><b>Project</b> Nova Engine</span><span><b>Status</b> In progress</span><span><b>Updated</b> 12-11 08:32</span></div>
<!-- /ad:meta -->

<!-- ad:relations -->
**Parent** · [[Projects/Nova Engine/ad-nv.8_Platform Backends|ad-nv.8 Platform Backends]]
**Children** · [[Projects/Nova Engine/ad-nv.8.7.1_Migration Checklist|ad-nv.8.7.1 Migration Checklist]] · [[Projects/Nova Engine/ad-nv.8.7.2_Pass Parity Audit|ad-nv.8.7.2 Pass Parity Audit]]
**Depends on** · [[Projects/Nova Engine/ad-nv.2.3_Pass Culling|ad-nv.2.3 Pass Culling]]
<!-- /ad:relations -->

# Task Overview

<!-- ad:goal -->
> [!ad-goal] Goal
> Move the frame graph to an explicit pass schedule and preserve the render output for the three fixture scenes.
<!-- /ad:goal -->

<!-- ad:status -->
> [!ad-status] In progress
> The first backend passed the replay suite. The owner will review the guarded switch after the second backend finishes.
<!-- /ad:status -->

<!-- ad:next -->
> [!ad-next] Next steps
> - Review the backend report and approve the staged replay command.
> - Compare the result with the saved baseline before changing the default.
<!-- /ad:next -->

<!-- ad:done -->
> [!ad-evidence] Completed
> - Versioned the pass schedule, replayed the three scenes and recorded a rollback anchor for the accepted preview.
<!-- /ad:done -->

---

# Progress and Execution History
<!-- ad:interactions -->

## 2026-12-11 08:32:00

> [!ad-model] model
> `Codex` · `gpt-6.2-sol`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">IMPLEMENTATION</span></div>

Kept the flag off by default and staged the replay command for owner review. The rollback anchor precedes the feature-flag edit.

> [!ad-reply]- Reply
> **DONE** · `IMPLEMENTATION`
>
> Kept the flag off by default and staged the replay command for owner review. The rollback anchor precedes the feature-flag edit.

> [!ad-attachment]- Staged command and rollback anchor
> Pending owner approval: `node --test test/frame-graph/replay.test.mjs`
>
> Rollback anchor: `demo-anchor-atlas-r4` · preview with `deck rollback ad-nv.8.7 --dry-run`.

## 2026-12-11 08:05:00

> [!ad-model] model
> `Claude` · `claude-sonnet`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">AUDIT</span></div>

Compared the pass order and image hashes with the baseline. The three fixture outputs match.

> [!ad-reply]- Reply
> **DONE** · `AUDIT`
>
> Compared the pass order and image hashes with the baseline. The three fixture outputs match.

> [!ad-attachment]- Audit scope
> Pass order, image hashes and the rollback dry-run.

## 2026-12-11 07:28:00

> [!ad-model] model
> `Antigravity` · `gemini`

<div class="ad-receipt" data-status="blocked"><span class="ad-receipt-status">BLOCKED</span><span class="ad-receipt-mode">VALIDATION</span><span class="ad-receipt-cause">cause: fixture unavailable</span></div>

The mobile replay needs a compatible fixture. Keep the mobile switch off until the fixture is available.

> [!ad-reply]- Reply
> **BLOCKED** · `VALIDATION` · `cause: fixture unavailable`
>
> The mobile replay needs a compatible fixture. Keep the mobile switch off until the fixture is available.

> [!ad-attachment]- Reproduction notes
> Desktop output remains available in the replay fixture index.

## 2026-12-10 17:36:00

> [!ad-model] model
> `DSH` · `deepseek-v4.1-flash`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">INVENTORY</span></div>

Indexed the passes that write to transient targets and linked them to the parity audit.

> [!ad-reply]- Reply
> **DONE** · `INVENTORY`
>
> Indexed the passes that write to transient targets and linked them to the parity audit.

> [!ad-attachment]- Worker scope
> Read-only inspection of `fixtures/frame-graph/`.

## 2026-12-10 15:20:00

> [!ad-model] model
> `Web` · `Gemini`

<div class="ad-receipt" data-status="done"><span class="ad-receipt-status">DONE</span><span class="ad-receipt-mode">PLAN</span></div>

Approved side-by-side replay before promotion and split the implementation from the parity check.

> [!ad-reply]- Reply
> **DONE** · `PLAN`
>
> Approved side-by-side replay before promotion and split the implementation from the parity check.

> [!ad-attachment]- Accepted plan
> The owner retains final approval of the staged command.

---

# Details (Constraints · Acceptance · Evidence)

<!-- ad:constraints -->
> [!ad-constraint] Constraints
> Apply only to the selected fixtures. Leave the feature flag off until the owner confirms both backends.
<!-- /ad:constraints -->

<!-- ad:acceptance -->
> [!ad-acceptance] Acceptance
> - [x] Desktop fixtures match the baseline.
> - [ ] Mobile replay verified.
> - [ ] Owner approves the staged command.
<!-- /ad:acceptance -->
