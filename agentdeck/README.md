<div align="center">

# AgentDeck

**A local-first, Markdown-native engineering control plane for orchestrating coding agents inside Obsidian.**

[English](./README.md) · [简体中文](./README_zh.md) · [Quick Start](./docs/en/01-quick-start.md) · [Remote Access (Tailscale)](./docs/en/02-remote-tailscale.md) · [Demo Vault (EN)](./docs/demo-vault/en/Dashboard.md) · [Demo Vault (ZH)](./docs/demo-vault/zh/工作台.md)

</div>

---

AgentDeck turns your **Obsidian** vault into a human-readable engineering control plane (**Deck Board**) backed by a strict local orchestration kernel (**Deck Core**) and a zero-public-IP remote gateway (**Deck Relay**). Plan from a cloud web AI or your phone, execute locally across `codex`, `claude`, `agy` (Antigravity CLI), `dsh`, or any custom CLI behind file leases and rollback anchors, and inspect every structured receipt inside plain Markdown files on disk.

![AgentDeck 0.2 workbench](docs/assets/v020-hero.png)

Deck Office adds the interactive Workbench, project graphs, and live office view. Deck Core can run independently.

---

## Why AgentDeck?

| Pain Point in Ad-Hoc Agent Chats | How AgentDeck Solves It |
|---|---|
| **Lost context across terminals & web tabs** | Every task lives on one master Markdown card (`Summary.md` / `断点摘要.md`) with a shared context map (`MAP.md`) and full interaction history. |
| **Parallel agents overwriting each other's files** | **Deck Core** enforces path-scoped file leases (`claim` / `heartbeat` / `release`), preflight gates, and clean Git worktree isolation. |
| **Blind shell commands & unrecoverable edits** | Heavy/risky commands must be **staged** for human review; every write dispatch records a **rollback anchor** (`deck rollback --dry-run` / `--apply`). |
| **Model lock-in & opaque prompts** | `agents.yaml` / `agents.local.yaml` is **100% model-neutral**—plug in any CLI, alias, tier, or external quota file with zero hardcoded vendor bias. |
| **Unsafe port forwarding for remote control** | **Deck Relay** (`deck remote-mcp`) binds strictly to `127.0.0.1` and pairs **Tailscale Serve/Funnel** with built-in **OAuth 2.1 + PKCE**. |
| **Verbose raw logs cluttering notes** | Contract v1 receipt headers (`[DONE \| IMPLEMENTATION]`, `[BLOCKED \| ...]`) render as compact semantic `.ad-receipt` capsules paired with collapsible `[!ad-reply]-` and `[!ad-attachment]-` callouts. |

---

## Architecture Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-light.png">
  <img src="./docs/assets/architecture-dark.png" alt="AgentDeck system architecture">
</picture>

1. **Deck Core (`.agentdeck/core/`)** — Local SQLite task ledger, `deck` / `agentdeck` CLI, local MCP server, preflight validation, file leases, rollback anchors, privacy auditing, and read-only **SSH host probes** for GPU/Slurm/tmux compute nodes.
2. **Deck Relay (`deck remote-mcp`)** — Streamable HTTP MCP + OAuth 2.1 server (`Web = Brain, Local = Hand`) exposed safely over **Tailscale Serve/Funnel**.
3. **Deck Board (Obsidian Vault)** — Plain Markdown task cards, `Dashboard.md` / `工作台.md`, Obsidian Bases (`Tasks.base` / `任务索引.base`), and `agentdeck-visual.css` styling.
4. **Deck Office *(Optional HUD)*** — Read-only Obsidian plugin showing live agent workstations, run output tails, the Workbench, and the two graph views.

---

## What's New in v0.2.0

### Workbench and recommended layout

The Workbench groups current tasks by project and shows quiet projects separately. Click a project or a status total to filter the task list. **Ready** counts each card with staged commands once and shows the command count on that card's row. The independent **Tasks.base** ledger includes **By Project** and **All Tasks**.

The first Deck Office setup places File Explorer above a tab group containing **Agent Office**, **AgentDeck Local Graph**, and **Telemetry**, with the Workbench pinned in the center and the right sidebar folded. Use **Restore recommended layout** from the Command Palette to apply it to an existing workspace.

### Global and local task graphs

The global graph lays out project hubs and their branches inside an Inbox belt. Filter by project or date, drag project centers to save their positions, and open any task note with a single click.

![Six project galaxies surrounded by 90 Inbox nodes](docs/assets/v020-global-graph.png)

The local graph follows the current note and reuses the global coordinates. Its telescope view lights the current card and nearby relations, with a bottom readout and a full-pane relation list. **Locate in Global Graph** opens the corresponding node in the global view.

![Telescope view with the current task and its relations](docs/assets/v020-local-graph.png)

### Deck Office and task receipts

Deck Office shows which agents are at their desks, in a meeting, or resting. Open an agent's details to follow live output and jump to its task card.

![Active workstations and the Codex output tail in Deck Office](docs/assets/v020-office.png)

Task cards retain the Web plan, scoped local dispatches, Contract v1 receipts, and the owner's review. The demo card shows a staged replay command and its rollback anchor. All screenshot content comes from a fictional vault.

![The demo task header, overview, and related cards](docs/assets/v020-task-card.png)

![Agent receipts and the expanded staged-command and rollback attachment](docs/assets/v020-task-history.png)

### Project setup and stability

Use `deck project init` to register a workspace and create a project hub. A card started with a hash can receive its formal short number through `handoff --code`, with the original code kept as an alias. The release also filters orphaned SQLite mirrors, refreshes child receipts in place, restores readable Claude errors, and preserves older vault and telemetry layouts. See the [v0.2.0 changelog](./CHANGELOG.md).

---

## Engineering Safety Loop

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/safety-loop-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/safety-loop-light.png">
  <img src="./docs/assets/safety-loop-dark.png" alt="AgentDeck engineering safety loop">
</picture>

Every write task passes through a deterministic 5-stage loop:
1. **Card Gate** — Non-trivial edits bind to an active task card (`card-policy.json`).
2. **File Lease** — Workers `claim` exact relative paths before editing; overlapping leases are rejected.
3. **Preflight** — 9 blocking checks verify workspace validity, explicit `scope`, clean Git state (for non-isolated writes), and allowance thresholds.
4. **Rollback Anchor** — Captures Git commit/patch or filesystem state prior to execution so `deck rollback` can preview and revert safely.
5. **Independent Verification** — Owner-approved `checks.json` (`run_check`), structured Contract v1 receipts, and pre-release `deck audit-privacy` (0 findings).

Two controls stay independent by design: approving a **staged command** does not create a rollback anchor, and running a **rollback** neither approves nor executes a staged command. Each is a separate human decision.

---

## Quick Start (5 Minutes)

### 1. Open the synthetic Demo Vault
Run `node docs/demo-vault/prepare.mjs en` from the clone, then open `docs/demo-vault/en` in Obsidian. Use `zh` for the Chinese vault. See the [guided demo](./docs/en/01-quick-start.md) for the first-time plugin prompt.

### 2. Initialize Your Own Vault & Workspace
Prerequisites: **Node.js >= 24**, **Python >= 3.10** with `PyYAML`, **Git**, **Obsidian**, and at least one agent CLI (`codex`, `claude`, `agy`, `dsh`).

```bash
git clone <repository-url>
cd <repository-directory>
npm --prefix .agentdeck/core install

# Initialize English layout (Dashboard.md, Projects/, Inbox/, Tasks.base)
node .agentdeck/core/bin/agentdeck.mjs init --lang en

# Or initialize Chinese layout (工作台.md, 项目/, 其他任务/, 任务索引.base)
node .agentdeck/core/bin/agentdeck.mjs init --lang zh
```

To keep the vault and the code repository in separate folders, pass both roots:

```bash
deck init --lang en --project-root <vault-path> --workspace <repository-path>
```

---

## Documentation

| Tier | English | 中文 | What You Will Learn |
|---|---|---|---|
| **Tier 1 — Local Basics** | [01-quick-start.md](./docs/en/01-quick-start.md) | [01-quick-start.md](./docs/zh/01-quick-start.md) | Obsidian + CLI setup, Demo Vault walkthrough, `agents.yaml` customization, `numbering` rules, and the hash-to-formal-number flow |
| **Tier 2 — Cloud & Mobile** | [02-remote-tailscale.md](./docs/en/02-remote-tailscale.md) | [02-remote-tailscale.md](./docs/zh/02-remote-tailscale.md) | Tailscale Serve/Funnel, built-in OAuth 2.1 setup, background Relay, and web-to-local handoff |
| **Tier 3 — Operations** | [03-advanced.md](./docs/en/03-advanced.md) | [03-advanced.md](./docs/zh/03-advanced.md) | Read-only SSH cluster probes, `checks.json`, rollback anchors, privacy audit, the interactive graph workflow, and optional Deck Office HUD |
| **Contributing** | [CONTRIBUTING.md](./CONTRIBUTING.md) | — | Verification gates, privacy hygiene, and PR workflow |

---

## OS Support Matrix

| Platform | Status | Notes |
|---|---|---|
| **Windows** | **Tier-1 Supported** | Primary tested environment (`windowsHide`, Task Scheduler background Relay, PowerShell/Git Bash, Obsidian desktop). |
| **macOS** | **Experimental** | Deck Core CLI, MCP, OAuth, SSH probes, and Node/Python tests run natively; desktop visual automation is less tested. |
| **Linux** | **Experimental** | Deck Core CLI, `systemd --user` Relay, SSH probes, and Node/Python tests run natively; Obsidian Linux snippet rendering untested in CI. |

---

## Credits & License

- **License**: Released under the [MIT License](./LICENSE).
- **Upstream & Attributions**: Deck Core (`.agentdeck/core/`) and the Deck Office presentation layer derive from MIT-licensed upstream work, and all original Q-style character assets in `.obsidian/plugins/deck-office/assets/` were generated specifically for AgentDeck. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for the complete upstream project name, copyright notices, and asset provenance.
