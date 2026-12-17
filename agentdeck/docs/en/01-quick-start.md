# Quick Start: Local Workbench in 5 Minutes

> [中文版教程](../zh/01-quick-start.md) · [Next: Remote Cloud Access via Tailscale](./02-remote-tailscale.md)

This guide gets **AgentDeck** running locally with **Obsidian** as your visual control plane (`Deck Board`) and **Deck Core** coordinating any CLI coding agent (`codex`, `claude`, `agy`, `dsh`, or your own).

---

## 1. Understand What Each Piece Does

- **Obsidian (Deck Board)**: Your Markdown-first human control plane. Every task is a plain `.md` file on disk—no proprietary database lock-in, no SaaS dashboard required. You inspect progress, review receipts, and track multiple projects in Obsidian Bases (`Tasks.base`) and `Dashboard.md`.
- **Deck Core (`.agentdeck/core/`)**: The local coordination engine (CLI `deck` / `agentdeck`, local MCP server, SQLite task ledger, file-claim leases, preflight checks, and rollback anchors).
- **Adapter Registry (`agents.yaml` / `agents.local.yaml`)**: Tells Deck Core how to invoke your installed CLI agents. AgentDeck ships **model-neutral**—it has zero built-in model preferences.

---

## 2. Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js `>= 24`** | Required for built-in `node:sqlite` and native test runner. |
| **Python `>= 3.10` + `PyYAML`** | Used by `.agentdeck/agent_dispatch.py` (`pip install pyyaml`). |
| **Git** | Delegated tasks create clean Git worktrees/branches and rollback anchors. |
| **Obsidian** | Desktop app (`>= 1.15.1` recommended for Obsidian Bases support). |
| **At least one Agent CLI** | Any of `codex`, `claude`, `agy` (Antigravity CLI), `dsh`, or custom CLI. |

---

## 3. Option A — Open the Demo Vault

From a clone, run the following command to install Deck Office and its shared reader files into the demo. You can explore the demo without configuring an agent or creating a task database.

```bash
node docs/demo-vault/prepare.mjs en
```

Open `docs/demo-vault/en` as a vault in Obsidian Desktop. To try Chinese, pass `zh` and open `docs/demo-vault/zh`. Trust the demo vault when Obsidian asks whether it may load the bundled plugin. If it opens in Restricted Mode, enable Deck Office under **Settings → Community plugins**, then run **Restore recommended layout** from the Command Palette.

| Where | Try this |
|---|---|
| **Dashboard** | Click **Ready** or a project. Open **All Tasks** for the standalone ledger. |
| **AgentDeck Graph** | Open it from the Command Palette, then filter by project or date. Clear filters to see six galaxies and the 90-node Inbox belt. |
| **AgentDeck Local Graph** | Open `ad-nv.8.7` and select the tab below File Explorer. Toggle the relation list or use **Locate in Global Graph**. |
| **Task history** | On `ad-nv.8.7`, open **Reply** and the **Staged command and rollback anchor** attachment to inspect the fictional handoffs. |

The bundled cards are synthetic. The activity in the README screenshots was seeded for capture. To try a live dispatch in your own workspace, follow Option B.

---

## 4. Option B — Initialize Your Own Project in 5 Minutes

### Step 1: Install Deck Core dependencies
From the repository root (or inside your target project where `.agentdeck/core` is installed):

```bash
npm --prefix .agentdeck/core install
```

### Step 2: Run `deck init`
Choose English (`--lang en`) or Chinese (`--lang zh`):

```bash
# English vault layout (Dashboard.md, Projects/, Inbox/, Tasks.base)
node .agentdeck/core/bin/agentdeck.mjs init --lang en

# Or Chinese vault layout (工作台.md, 项目/, 其他任务/, 任务索引.base)
node .agentdeck/core/bin/agentdeck.mjs init --lang zh
```

> **Tip**: If `.agentdeck/core` is linked globally (`npm link` inside `.agentdeck/core`), you can simply run `deck init --lang en` or `agentdeck init --lang en`.
>
> **Split Hub + Workspace mode**: Want your Obsidian vault in `<vault-path>` while keeping your code repo in `<repository-path>`? Pass `--workspace`:
> ```bash
> deck init --lang en --project-root <vault-path> --workspace <repository-path>
> ```

What `deck init` creates automatically:
- `Dashboard.md` & `Tasks.base` (or `工作台.md` & `任务索引.base` for `--lang zh`)
- `Projects/` & `Inbox/` folders (or `项目/` & `其他任务/`)
- `.obsidian/snippets/agentdeck-visual.css`
- `.agentdeck/state/context/MAP.md` (shared project context map) and `checks.json` (owner-approved test/lint commands)
- `.mcp.json` / `.claude/settings.json` / `.agents/mcp_config.json` / global Codex MCP wiring for detected CLIs (pass `--no-global` to skip global edits and print manual instructions instead).

### Step 3: Enable the Obsidian Visual Snippet
1. Open the vault folder in Obsidian.
2. Go to **Settings → Appearance → CSS snippets** and toggle **`agentdeck-visual`** on.
3. *(Optional)* To add the read-only pixel office sidebar, go to **Settings → Community plugins**, turn off Restricted Mode, and enable **Deck Office**.

### Step 4: Delegate Your First Task
Use the CLI or ask your connected primary agent to delegate a scoped task:

```bash
# Inspect detected agent adapters
node .agentdeck/core/bin/agentdeck.mjs agents

# Delegate a read-only investigation or scoped edit
node .agentdeck/core/bin/agentdeck.mjs tasks delegate codex "Inspect src/auth.ts and summarize token refresh edge cases" --scope "src/auth.ts"

# Refresh the Obsidian workbench summary
node .agentdeck/core/bin/agentdeck.mjs workbench refresh
```

---

## 5. Customizing `agents.yaml` (Zero Built-In Model Preferences)

AgentDeck never forces a specific vendor or model. By default, Deck Core loads registries in this order (first match wins):

1. Explicit `AGENTDECK_AGENTS_CONFIG` environment variable
2. `.agentdeck/state/agents.local.yaml` *(git-ignored — recommended for your local overrides)*
3. `.agentdeck/state/agents.yaml` *(project-shared registry)*
4. `.agentdeck/core/src/core/scaffold/agents.example.yaml` *(shipped reference)*

To customize models, tiers, or add your own CLI wrapper, copy `.agentdeck/state/agents.example.yaml` to `.agentdeck/state/agents.local.yaml` and edit only what you need:

```yaml
version: 1
agents:
  codex:
    displayName: Codex
    command: codex
    modelAliases:
      fast: your-fast-model
      deep: your-reasoning-model
    modelDefaults:
      model: deep
    tiers:
      fast: { model: fast, effort: low }
      balanced: { model: deep, effort: medium }
      strong: { model: deep, effort: high }
    usage:
      file: usage/codex.json
      threshold: 10
```

- Leave `modelAliases`, `modelDefaults`, and `tiers` empty if you want each CLI to use its own native default configuration.
- Verify your effective registry anytime with:
  ```bash
  node .agentdeck/core/bin/agentdeck.mjs agents --json
  ```

---

## 6. Configuring Task Card Numbering (`card-policy.json`)

Task short codes (such as `ad-ex.1` or `ad-ex.1.1`) are controlled by the `numbering` block in `.agentdeck/state/card-policy.json` (copy from `.agentdeck/state/card-policy.example.json`):

```json
{
  "version": 1,
  "mode": "enforce",
  "numbering": {
    "prefix": "ad",
    "acceptedPrefixes": ["ah"],
    "defaultProjectMode": "hierarchical",
    "projectModes": {
      "Mobile App": "sequential"
    },
    "inboxStyle": "hash",
    "allowInitZero": true
  }
}
```

| Field | Options & Meaning |
|---|---|
| `prefix` | Prefix for newly issued task codes (default `"ad"`, customizable to your team/repo prefix such as `"ex"`). |
| `acceptedPrefixes` | Legacy prefixes still recognized when looking up or continuing older cards (e.g., `["ah"]`). |
| `defaultProjectMode` | `"hierarchical"` (`ad-ex.1.2`), `"sequential"` (`ad-ex.1`, `ad-ex.2`), or `"hash"` (`ad-ex.a1b2`). |
| `projectModes` | Per-project override map for `hierarchical` / `sequential` / `hash`. |
| `inboxStyle` | Numbering style for unassigned tasks in `Inbox/` (`"hash"` or `"sequential"`). |
| `allowInitZero` | Whether initialization cards ending in `.0` (e.g., `ad-ex.0`) are permitted. |

> **Rule of thumb**: Changing `prefix` only affects newly created cards—existing cards keep their issued codes and remain resolvable through `acceptedPrefixes`. Cards issued under `"hash"` mode (such as `ad-ex.a1b2`) can be finalized once to an explicit numbered code during execution via `python -B -X utf8 .agentdeck/agent_dispatch.py handoff --task-dir <hash-code> --code <number>` while retaining the prior hash in `aliases`; already-numbered cards cannot be recoded.

---

## Next Steps

- **Want to plan from your phone or cloud web AI?** Continue to [02 — Remote Access via Tailscale & OAuth 2.1](./02-remote-tailscale.md).
- **Want SSH cluster probes, rollback anchors, the interactive graph workflow, and the optional Deck Office HUD?** See [03 — Advanced Operations](./03-advanced.md).
