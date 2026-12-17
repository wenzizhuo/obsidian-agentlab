# Deck Core & AgentDeck Open-Source Setup Guide

This guide covers setting up Deck Core, Remote MCP (OAuth 2.1 + Streamable HTTP), SSH Read-Only Remote Probes, adapter configuration and usage snapshots, and pre-release privacy auditing from scratch.

---

## 1. Prerequisites & Installation

- **Node.js**: `>= 24` (uses built-in `node:sqlite`)
- **Python** with PyYAML for the Python dispatch CLI. The SSH probe uses the standard library.
- **CLIs** (install whichever agents you use): `codex`, `claude`, `agy` (Antigravity CLI), `dsh`

```bash
# Install dependencies inside .agentdeck/core
npm --prefix .agentdeck/core install

# Initialize Deck Core in your hub / workspace
node .agentdeck/core/bin/agentdeck.mjs init --lang en --project-root /path/to/AgentDeck
```

Verify installation:

```bash
npm --prefix .agentdeck/core run typecheck
npm --prefix .agentdeck/core test
```

---

## 2. Project Routing Configuration (`.agentdeck/state/project-routing.local.json`)

Never commit personal workspace paths to `src/core/project-routing.json`. Keep `src/core/project-routing.json` as an empty template and create `.agentdeck/state/project-routing.local.json` (ignored by `*.local.json` in `.gitignore`) from `.agentdeck/state/project-routing.example.json`:

```json
{
  "projectParent": "/path/to/projects",
  "roots": {
    "Example Project": "/path/to/projects/Example Project"
  },
  "aliases": {
    "EX": "Example Project"
  },
  "codes": {
    "Example Project": "ex"
  }
}
```

---

## 3. Remote MCP & OAuth 2.1 Setup

Remote MCP exposes read-only hub tools, optional review/orchestrate write tools, and SSH remote host probes over Streamable HTTP.

### 3.1 Generate Admin Password & OAuth Client

```bash
# 1. Initialize admin password hash into .agentdeck/state/remote-mcp.local.json
node .agentdeck/core/bin/agentdeck.mjs remote-oauth init-admin --generate --write --project-root /path/to/AgentDeck

# 2. Register an OAuth 2.1 client (example web client)
node .agentdeck/core/bin/agentdeck.mjs remote-oauth add-client \
  --client-id example-web-client \
  --agent-id example-web:main \
  --scopes readonly,review \
  --redirect-uri https://example.com/oauth/callback \
  --project-root /path/to/AgentDeck
```

### 3.2 Configure `.agentdeck/state/remote-mcp.local.json`

Copy `.agentdeck/state/remote-mcp.example.json` to `.agentdeck/state/remote-mcp.local.json`:

```json
{
  "auth": "oauth2",
  "mode": "review",
  "host": "127.0.0.1",
  "port": 3847,
  "publicUrl": "https://your-public-tunnel.example.com"
}
```

> **Security defaults**: Keep `"host": "127.0.0.1"` behind a TLS reverse proxy (such as Tailscale Funnel, Caddy, or Nginx), and prefer `"mode": "review"` unless you explicitly need remote `orchestrate` delegation.

### 3.3 Start as a Background Service

```bash
node .agentdeck/core/bin/agentdeck.mjs remote-mcp \
  --project-root /path/to/AgentDeck \
  --obsidian-dir /path/to/AgentDeck \
  --log-file /path/to/AgentDeck/.agentdeck/state/remote-mcp.log \
  --pid-file /path/to/AgentDeck/.agentdeck/state/remote-mcp.pid
```

- **Windows**: Register a Task Scheduler task (`Deck Core-Remote-MCP`) running `node.exe` hidden at logon/startup (`-WindowStyle Hidden` / `pythonw` wrapper) so no console window flashes.
- **Linux/macOS**: Run under `systemd --user` or `launchd` with `Restart=always`.

---

## 4. SSH Remote Read-Only Probes (`.agentdeck/state/remote-targets.local.json`)

Allow web/remote or local agents to inspect GPU telemetry, job queues, file listings, and log slices on compute nodes **without** arbitrary SSH execution or write access.

### 4.1 Deploy the Probe Script to the Remote Host

Copy `.agentdeck/core/scripts/agentdeck_remote_probe.py` (zero external Python dependencies) to the remote host (e.g. `/opt/agentdeck/agentdeck_remote_probe.py` or `~/.local/bin/agentdeck_remote_probe.py`) and verify key-based non-interactive SSH (`ssh -T -o BatchMode=yes <sshHost> python3 <probePath>`).

### 4.2 Register Targets Locally

Copy `.agentdeck/state/remote-targets.example.json` to `.agentdeck/state/remote-targets.local.json`:

```json
{
  "version": 1,
  "targets": {
    "gpu-node-1": {
      "sshHost": "gpu-node-1",
      "probePath": "/opt/agentdeck/agentdeck_remote_probe.py",
      "allowedRoots": {
        "workspace": "/home/user/projects/example-repo",
        "logs": "/home/user/logs"
      },
      "queueAdapter": {
        "type": "slurm",
        "user": "user"
      },
      "timeoutMs": 8000
    }
  }
}
```

Supported `queueAdapter.type` values:
- `slurm`: queries `squeue` and `sacct`
- `tmux`: lists active tmux panes/sessions
- `json-file`: reads a JSON status file inside `allowedRoots`
- `custom-script`: runs a fixed administrator-configured executable path with JSON stdin
- `none`: returns empty queue state

### 4.3 Security Boundaries

- `sshHost` cannot start with `-` or contain whitespace; `probePath` forbids whitespace and shell metacharacters.
- All local `ssh` calls run asynchronously via `spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", ...], { windowsHide: true, shell: false })`.
- Remote file operations enforce `os.path.realpath` containment within `allowedRoots` and block `.env*`, `.ssh/`, private keys, credential files, and `*.db*`.
- Successful responses are cached under `.agentdeck/raw/remote/<target>/<sha256>.json`; if SSH transiently fails, cached data is returned with `"stale": true`.

---

## 5. Adapter Configuration and Usage Windows

Copy the annotated reference from `.agentdeck/state/agents.example.yaml` to
`.agentdeck/state/agents.local.yaml` to configure the whole registry for the hub.
Set `AGENTDECK_AGENTS_CONFIG` to load an explicit file. The project registry is
`.agentdeck/state/agents.yaml`.

Set each agent’s CLI command and arguments in the registry. The optional
`modelAliases`, `modelDefaults`, and `tiers` settings determine which
model and effort to pass. If no selection is configured, omit the model and
effort flags to use the CLI’s own configuration.

An external reporter can supply a JSON reading through the agent’s
`usage.file` setting. Deck Core reads this file without accessing account
credentials or contacting the provider. Use the reference template for the
JSON fields and threshold settings.

---

## 6. Pre-Release Privacy Audit (`agentdeck audit-privacy`)

Before pushing or packaging for open-source release, run:

```bash
# Audit a Git repository's tracked files
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --root .agentdeck/core --scope git

# Audit open-source release surfaces in a hub directory
node .agentdeck/core/bin/agentdeck.mjs audit-privacy --root . --scope release
```

Customize personal terms (host aliases, owner names, local project folders) in `.agentdeck/state/privacy-audit.local.json` (template: `.agentdeck/state/privacy-audit.example.json`). Any match returns non-zero exit code `1` with exact `file:line [rule]` locations.
