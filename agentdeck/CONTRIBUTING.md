# Contributing to AgentDeck

Thank you for your interest in contributing to **AgentDeck**! Whether you are fixing a rendering bug, adding an adapter for a new CLI coding agent, or improving the documentation, this guide walks through our local setup, verification gates, and privacy hygiene rules.

---

## 1. Prerequisites

- **Node.js** `>= 24` (required for built-in `node:sqlite` and `--test` runner)
- **Python** `>= 3.10` with `PyYAML` (`pip install pyyaml`) for `.agentdeck/agent_dispatch.py`
- **Git** (with a clean working tree when testing non-isolated write dispatches)

Install Deck Core dependencies from the repository root:

```bash
npm --prefix .agentdeck/core install
```

---

## 2. Repository Structure

| Path | Purpose |
|---|---|
| `.agentdeck/core/` | **Deck Core** — TypeScript engine (SQLite store, MCP & Remote MCP servers, preflight gates, file leases, rollback anchors, CLI) |
| `.agentdeck/agent_dispatch.py` | Python card lifecycle, checkpoint handoff, and subagent rendering CLI |
| `.obsidian/plugins/deck-office/` | **Deck Office** — Optional read-only Obsidian pixel office & telemetry plugin |
| `.obsidian/snippets/agentdeck-visual.css` | Obsidian CSS snippet for `Dashboard.md`, task cards, status pills, and `.ad-receipt` capsules |
| `.agentdeck/core/src/core/scaffold/` | Canonical scaffold templates (keep `agentdeck-visual.css` identical to `.obsidian/snippets/agentdeck-visual.css`) |
| `docs/` | Bilingual tutorials (`en/`, `zh/`), visual assets (`assets/`), and sanitized `demo-vault/` |

---

## 3. Verification Gates (Required Before Any PR)

Run all checks from the repository root before opening a pull request:

### TypeScript Typecheck & Deck Core Test Suite
```bash
npm --prefix .agentdeck/core run typecheck
npm --prefix .agentdeck/core test
```

### Python Dispatch & Card Tests
```bash
python -B -X utf8 -m unittest discover -s .agentdeck -p "test_*.py"
```

### Deck Office Reader Tests
```bash
node --test .agentdeck/test_office_reader.cjs
```

### Privacy & Sanitization Audit (Must Return 0 Findings)
```bash
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope git
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope release
```

---

## 4. Privacy & Hygiene Rules

AgentDeck is designed to manage real local projects while keeping the repository itself clean and shareable:

1. **Never commit runtime state or personal vaults**: `.gitignore` and `audit-privacy` block `*.local.json`, `*.local.yaml`, `*.db*`, `.obsidian/workspace.json`, and root-level `Projects/`, `Inbox/`, `项目/`, `其他任务/`.
2. **Never commit personal paths, usernames, real Tailscale domains, or tokens**: Use placeholders such as `/home/dev/...`, `C:\Users\dev\...`, `my-host.example.ts.net`, and `192.0.2.10`.
3. **Keep `agents.yaml` model-neutral**: Do not hardcode personal model preferences or API endpoints into shipped adapter defaults.
4. **Keep CSS & scaffold assets synchronized**: If you edit `.obsidian/snippets/agentdeck-visual.css`, apply the exact same change to `.agentdeck/core/src/core/scaffold/agentdeck-visual.css` so fresh `deck init` vaults receive it too.
5. **Preserve upstream attribution**: Deck Core and parts of Deck Office derive from MIT-licensed upstream work documented in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). Keep all copyright notices intact.

---

## 5. Submitting Changes

1. Fork the repository and create a topic branch from `main`.
2. Keep pull requests focused on a single concern (e.g., a parser fix, a UI style improvement, or documentation updates).
3. Update or add unit tests for any behavioral change in `.agentdeck/core/test/` or `.agentdeck/test_agent_dispatch.py`.
4. Confirm all verification gates in Section 3 pass with zero privacy findings.
5. Describe what changed, how you tested it, and include screenshots if your change affects Obsidian card or Deck Board rendering.
