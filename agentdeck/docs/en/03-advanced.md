# Advanced Operations: SSH Probes, Safety Gates & Optional Deck Office

> [中文版教程](../zh/03-advanced.md) · [Back: Remote Cloud Access](./02-remote-tailscale.md)

Once your local workbench and optional remote relay are running, this guide covers AgentDeck's deeper engineering controls: read-only SSH probes for compute nodes, owner-approved workspace checks, rollback anchors, privacy auditing, the interactive graph workflow, and the optional **Deck Office** HUD.

---

## 1. Read-Only SSH Probes for Compute Clusters & Servers

When your training jobs, test clusters, or build servers live on remote Linux machines, you often want local or cloud agents to inspect GPU status, Slurm/tmux queues, directory trees, and log tails **without** granting arbitrary remote shell execution or write permissions.

### 1.1 Deploy the Bundled Probe Script
Copy `.agentdeck/core/scripts/agentdeck_remote_probe.py` (Python standard library only, zero third-party dependencies) to your remote host:

```bash
scp .agentdeck/core/scripts/agentdeck_remote_probe.py ops@gpu-node-1:/srv/agentdeck/agentdeck_remote_probe.py
echo '{"action":"telemetry"}' | ssh -T -o BatchMode=yes ops@gpu-node-1 python3 /srv/agentdeck/agentdeck_remote_probe.py
```

### 1.2 Register Remote Targets Locally
Copy `.agentdeck/core/src/core/scaffold/remote-targets.example.json` to `.agentdeck/state/remote-targets.local.json`:

```json
{
  "version": 1,
  "targets": {
    "gpu-node-1": {
      "sshHost": "gpu-node-1",
      "probePath": "/srv/agentdeck/agentdeck_remote_probe.py",
      "allowedRoots": {
        "workspace": "/srv/example-app",
        "logs": "/var/log/example-app"
      },
      "queueAdapter": {
        "type": "slurm",
        "user": "ops"
      },
      "timeoutMs": 8000
    }
  }
}
```

Supported `queueAdapter.type` modes:
- `slurm`: queries `squeue` / `sacct`
- `tmux`: lists active tmux sessions and panes
- `json-file`: reads a JSON status file inside `allowedRoots`
- `custom-script`: invokes an administrator-configured read-only executable path with JSON on stdin
- `none`: skips queue inspection

### 1.3 Available Probe Tools & Security Guarantees
Agents with `readonly` (or higher) MCP access can invoke:
- `remote_host_telemetry` — host CPU/RAM/disk/GPU metrics
- `remote_queue_status` — scheduler or tmux queue state
- `remote_list_files` — bounded directory listing inside `allowedRoots`
- `remote_read_or_search` — bounded `slice`, `tail`, or `grep` inside `allowedRoots`

Built-in protections:
- **Zero shell interpolation**: `ssh` runs with `shell: false`, `BatchMode=yes`, strict `sshHost` validation (cannot start with `-` or contain whitespace), and strict `probePath` validation.
- **Path containment**: Remote `os.path.realpath` checks confine reads to `allowedRoots` and block `.env*`, `.ssh/`, private keys, credentials, and SQLite databases.
- **Stale cache resilience**: Successful probe payloads are cached under `.agentdeck/raw/remote/<target>/`; transient SSH disconnects return the last cached snapshot tagged `"stale": true` with its original timestamp.

---

## 2. Owner-Approved Checks (`checks.json`) & Command Staging

Agents running in headless or restricted modes (such as Antigravity CLI without shell execution) still need reliable build/test verification:

- **Owner-approved checks (`.agentdeck/state/checks.json`)**: A strict allowlist of exact command lines (`npm test`, `npm run typecheck`, `pytest`, etc.) that agents may trigger through Deck Core's `run_check` MCP tool. Workers cannot modify the owner's `checks.json` inside a worktree to approve new commands.
- **Command staging (`deck command stage` / `stage_command` / `agent_dispatch.py stage`)**: For heavy, destructive, or credentialed operations (database migrations, cluster submissions, production builds), agents **stage** the command with its exact working directory and purpose on the task card so the human operator can review and run it safely.

```bash
# Stage a heavy command on card ad-ex.1
python -B -X utf8 .agentdeck/agent_dispatch.py stage \
  --task-dir "ad-ex.1" \
  --command "npm run build:release" \
  --purpose "Build production bundle after final review"
```

---

## 3. Preflight Gates & Rollback Anchors

Before any write delegation runs, `preflight.ts` validates 9 blocking conditions (`ERR_WORKSPACE_INVALID`, `ERR_SCOPE_REQUIRED`, `ERR_AGENT_BINARY_MISSING`, `ERR_AGENT_CONFIG_INVALID`, `ERR_CLAIM_CONFLICT`, `ERR_SCOPE_INVALID`, `ERR_ACTIVE_RUN_EXISTS`, `ERR_DIRTY_GIT_NON_ISOLATED`, and `ERR_QUOTA_HANDOFF`).

Every write dispatch records a **rollback anchor** (Git commit/patch anchor or filesystem snapshot):

```bash
# 1. Preview what restoring round 1 would revert
node .agentdeck/core/bin/agentdeck.mjs rollback ad-ex.1 --round 1 --dry-run

# 2. Apply restoration (add --prune-new to also delete files newly created in that round)
node .agentdeck/core/bin/agentdeck.mjs rollback ad-ex.1 --round 1 --apply --prune-new
```

To audit workspace coverage and pre-release privacy compliance:

```bash
# Check for uncarded edits or active lease gaps
node .agentdeck/core/bin/agentdeck.mjs audit-untracked

# Scan tracked files or release surface for private paths, domains, or tokens
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope git
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --scope release
```

Approving a staged command and running a rollback are independent decisions: the first does not create an anchor, and the second neither approves nor executes a staged command.

---

## 4. Workbench, graphs, and layout

### Workbench and independent ledger

The `ad-workbench` block renders **Projects**, **Current Tasks**, and **Recent Activity** from local cards. Click a status total or a project card to filter the list. **Ready** combines ready cards and cards with staged commands, counted once per card. Click a short code to copy it. Shift-click copies the task ID, and the title opens the note. **All Tasks** opens the standalone `Tasks.base`, whose **By Project** view groups the ledger.

### Navigate the graphs

Open **AgentDeck Graph** for the whole vault. The project and time filters narrow visible stars. Drag a project hub to save its position, or use **Reset layout** to restore automatic positions. Click a task to open its note.

The local view follows the active note. On a task it keeps the current card, ancestors, nearby branches, and direct cross-links bright while the surrounding project fades. Use the bottom readout to copy the code. The toolbar switches between the telescope and a whole-pane relation list, fits the current scene, or locates the card in the global graph. On the Workbench the local view shows project names.

### Restore the recommended layout

The first setup and **Restore recommended layout** place File Explorer above Office, Local Graph, and Telemetry in the left sidebar. The Workbench is pinned and the right sidebar folds. The restore command preserves other open notes. Existing customized layouts are restored by Obsidian on normal startup.

---

## 5. Optional HUD: Deck Office Plugin

**Deck Office** (`.obsidian/plugins/deck-office/`) is a strictly **read-only, optional** Obsidian companion plugin. You can run the entire AgentDeck engineering workflow using only `Deck Core`, `Deck Relay`, and `Deck Board` Markdown files—enable **Deck Office** whenever you want live visual telemetry beside your cards:

- **Pixel Office Workstations**: Shows each configured agent (`Codex`, `Claude`, `Antigravity`, `DSH`, `Web`) at its desk, in meeting, or resting based on live local & SQLite run states.
- **Live Run Output Tail**: Inspect active task output streams and jump directly to the associated task card (`Open task card` / `Progress log`).
- **7-Day Telemetry & Model Charts**: Inspect call volume, first-pass acceptance rate, and cache hit rates across projects (`Open run telemetry`, `Open telemetry trend`, `Open model breakdown`).
- **Quota Meters**: Reads external local usage JSON snapshots (if configured via `usage.file` in `agents.local.yaml`) without touching provider credentials.

To enable it:
1. Open Obsidian **Settings → Community plugins**.
2. Turn off Restricted Mode and toggle **Deck Office** on.
3. Run **Open Agent Office** or **Restore recommended layout** from the Command Palette (`Ctrl/Cmd + P`).
