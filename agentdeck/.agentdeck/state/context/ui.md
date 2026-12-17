---
title: Obsidian Workbench & Task Notes
read-when: Modifying Vault workbench, Deck Office plugin, 任务索引.base, CSS snippets, or task-card layout/rendering.
covers-files: ["工作台.md","任务索引.base",".obsidian/app.json",".obsidian/snippets/agentdeck-visual.css",".agentdeck/core/src/core/workbench.ts",".agentdeck/core/src/core/task-notes.ts",".agentdeck/core/src/core/task-routing.ts",".agentdeck/agent_dispatch.py",".agentdeck/templates/断点摘要模板.md",".obsidian/plugins/deck-office/*",".obsidian/plugins/deck-office/assets/*",".obsidian/community-plugins.json",".agentdeck/test_office_reader.cjs",".agentdeck/core/src/core/card_codes.py",".agentdeck/core/src/core/task-codes.ts",".agentdeck/state/project-routing.example.json",".agentdeck/test_agent_dispatch.py",".agentdeck/test_graph_layout.cjs",".agentdeck/test_workbench_reader.cjs","docs/demo-vault/en/.obsidian/workspace.json","docs/demo-vault/zh/.obsidian/workspace.json","docs/demo-vault/prepare.mjs"]
updated-at: 2026-12-11T06:04:18.122Z
source-hash: e71adc84cdcdf7fc63495382715e0db99df71b1acf13988a66439a4c4aa93fc9
---

# Obsidian Workbench & Task Notes

- **Workbench and ledger.** `ad-workbench` in the bilingual dashboard renders dynamic projects, current tasks, and recent activity. `workbench.cjs` derives the card-scoped metrics; `workbench.js` renders filters, groups, and per-card badges. The standalone Bases ledger supplies all-task and by-project views independently. Stock old dashboards migrate to the fence; custom legacy sections keep their content and links.
- **Global and local graph.** `graph-layout.js` creates the project topology. `graph-view.js` renders global project galaxies and the Inbox belt. `local-graph-view.js` uses the same atlas, then highlights the current note's lineage and direct related cards. The local readout copies the short code, and its toolbar switches to a relationship list or locates the same card globally.
- **Recommended layout.** On first setup or explicit restore, `main.js` selects File Explorer above the Office, Local Graph, and Telemetry tab group. It pins the dashboard and collapses the right sidebar. Established custom layouts remain available on normal startup. `LEGACY_TYPES` migrates old telemetry panels.
- **Cards and handoffs.** `task-notes.ts` and `agent_dispatch.py` write localized checkpoints and dated history. Contract v1 capsules and collapsible reply/attachment callouts stay on the master card. One click copies the code, Shift-click copies the task ID, and a title opens its note.
- **Source and demos.** The shipped CSS snippet and scaffold are kept identical. Demo startup state is in the two demo workspace presets. Load the plugin into each demo with `node docs/demo-vault/prepare.mjs en` or `zh`. Real workspace and plugin data are machine-local.
