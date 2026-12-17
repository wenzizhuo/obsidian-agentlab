---
title: Vault language and starter files
read-when: Changing deck init, bilingual card paths, card rendering, or the dashboard.
covers-files: [".agentdeck/core/src/core/i18n.json",".agentdeck/core/src/core/setup.ts",".agentdeck/core/src/core/workbench.ts",".agentdeck/core/src/core/task-notes.ts",".agentdeck/core/src/mcp/remote-write-tools.ts",".agentdeck/agent_dispatch.py",".agentdeck/core/src/core/i18n.ts",".agentdeck/core/src/core/card_codes.py",".obsidian/plugins/deck-office/main.js",".obsidian/plugins/deck-office/reader.cjs"]
updated-at: 2026-12-11T06:04:19.994Z
source-hash: 8db5b3c057597548deba66f29a823ee0788024d45203aa345a8a49fa5a5f520b
---

New setup via `deck init --lang en` or `deck init --lang zh` records `lang` in the state directory's `deck.config.json` and scaffolds missing vault files. Setup falls back to English when language is otherwise unresolved. Runtime resolution uses an explicit language where supported, then `AGENTDECK_LANG`, state config, and recognizable vault layout (English first if both exist). With no signal, runtime rendering falls back to Chinese for existing vault compatibility. Deck Office reads the vault's local config. Existing Chinese vaults with `Other Tasks/` keep it as their write target. New Chinese vaults use `其他任务/`, English vaults use `Inbox/`, and card discovery and Inbox promotion recognize both Chinese folder names. The history heading is `Progress and Execution History` or `进展与执行记录`. Follow the [workflow language split](../../AGENTDECK-WORKFLOW.md#contract-v1) for human-facing and agent-facing text.

Deck Core localizes starter files and card metadata through `i18n.json`; Deck Office entry points and graph controls have their own bilingual UI tables. The standalone Bases views, Code/ID copy actions, and default layout work in both locales.
