# Remote Cloud Access via Tailscale & OAuth 2.1

> [中文版教程](../zh/02-remote-tailscale.md) · [Back: Quick Start](./01-quick-start.md) · [Next: Advanced Operations](./03-advanced.md)

AgentDeck supports a clean **Web = Brain, Local = Hand** workflow:

- **Cloud Web AI (Brain)** connects over HTTPS to **Deck Relay** (`deck remote-mcp`), inspects your project status, reads bounded evidence, drafts plan cards, and issues `handoff_to_local` or `delegate_task` requests.
- **Local Workstation (Hand)** executes edits, runs local tests and CLI agents behind file leases and preflight gates, and syncs structured receipts back to your Obsidian vault.

To reach your home/office workstation safely without renting a VPS, opening router ports, or exposing raw IP addresses, AgentDeck pairs **Tailscale** with built-in **OAuth 2.1 + PKCE**.

---

## 1. Why Tailscale?

- **Zero public IP or router port-forwarding**: Your `remote-mcp` server binds strictly to `127.0.0.1:3847`.
- **Automatic TLS certificates**: Tailscale terminates HTTPS cleanly on your `*.ts.net` hostname.
- **Choose your exposure boundary**:
  - **Tailscale Serve**: Private to devices inside your own Tailnet (ideal for mobile SSH/browser dashboards or personal clients).
  - **Tailscale Funnel**: Publicly reachable HTTPS endpoint proxied directly to `127.0.0.1:3847` (required when a cloud-hosted web AI connector needs to reach your local MCP server, protected by OAuth 2.1 + `scrypt` hashed credentials).

---

## 2. Step 1 — Generate OAuth 2.1 Credentials

Deck Relay ships with a built-in OAuth 2.1 Authorization Server (PKCE, refresh tokens, `scrypt` password/secret hashing, CSRF protection, and login rate-limiting).

From your hub root:

### 2.1 Set the Admin Password (Used at the OAuth Consent Screen)
```bash
node .agentdeck/core/bin/agentdeck.mjs remote-oauth init-admin --generate --write
```
This prints a generated strong password once in your terminal and stores its `scrypt` hash in `.agentdeck/state/remote-mcp.local.json` (git-ignored). Save that password in your password manager—you will enter it when authorizing a web connector.

### 2.2 Register an OAuth 2.1 Client
Create a client with the minimum scope you need (`readonly`, `review`, or `orchestrate`):

```bash
node .agentdeck/core/bin/agentdeck.mjs remote-oauth add-client \
  --client-id web-connector-main \
  --agent-id remote-web:main \
  --scopes readonly,review \
  --redirect-uri https://oauth-redirect.example.com/callback
```

| Scope | Allowed Operations |
|---|---|
| `readonly` | Read workstate snapshot, task cards, bounded logs/evidence, virtual `AgentDeck-Docs`, and SSH read-only probes. |
| `review` | Everything in `readonly` + `upsert_plan_card`, `handoff_to_local`, and `append_review_note`. |
| `orchestrate` | Everything in `review` + headless `delegate_task` on whitelisted `allowedRoots`. |

> **Security Tip**: Start with `readonly,review` for day-to-day planning and human-approved local handoffs. Only grant `orchestrate` to a dedicated client when you explicitly want the web agent to launch local headless workers on whitelisted repositories.

---

## 3. Step 2 — Configure `.agentdeck/state/remote-mcp.local.json`

Copy `.agentdeck/core/src/core/scaffold/remote-mcp.example.json` to `.agentdeck/state/remote-mcp.local.json` and update `publicUrl` and `allowedRoots`:

```json
{
  "auth": "oauth2",
  "mode": "review",
  "host": "127.0.0.1",
  "port": 3847,
  "publicUrl": "https://my-host.example.ts.net",
  "adminPasswordHash": "scrypt:<populated-by-init-admin>",
  "oauthClientsPath": ".agentdeck/state/remote-oauth-clients.local.json",
  "agent": "remote-web",
  "allowedRoots": [
    "/path/to/your/workspace"
  ]
}
```

- Always keep `"host": "127.0.0.1"`.
- Replace `https://my-host.example.ts.net` with your machine's Tailscale MagicDNS HTTPS URL (`tailscale status` shows your node's DNS name).

---

## 4. Step 3 — Start Deck Relay (`remote-mcp`)

Run Deck Relay from your hub root:

```bash
node .agentdeck/core/bin/agentdeck.mjs remote-mcp \
  --log-file .agentdeck/state/remote-mcp.log \
  --pid-file .agentdeck/state/remote-mcp.pid
```

### Running Silently in the Background

- **Windows (Task Scheduler, zero console flash)**:
  Create a logon task invoking `node.exe` via a hidden PowerShell/VBS launcher or `pythonw` wrapper with `--project-root <hub>` and `--obsidian-dir <vault>`.
- **Linux (`systemd --user`)**:
  ```ini
  [Unit]
  Description=AgentDeck Remote MCP Relay
  After=network-online.target

  [Service]
  WorkingDirectory=/home/dev/AgentDeck
  ExecStart=/usr/bin/node .agentdeck/core/bin/agentdeck.mjs remote-mcp
  Restart=always
  RestartSec=3

  [Install]
  WantedBy=default.target
  ```
- **macOS (`launchd`)**:
  Load a `~/Library/LaunchAgents/dev.agentdeck.remote-mcp.plist` with `KeepAlive = true` and `WorkingDirectory` set to your hub root.

---

## 5. Step 4 — Expose `127.0.0.1:3847` via Tailscale

### Option A: Tailnet-Only (`tailscale serve`)
If only devices signed into your Tailscale account need access:

```bash
tailscale serve --bg 3847
```

### Option B: Cloud Web AI Connector (`tailscale funnel`)
If your cloud AI provider connects from its hosted servers, enable **Funnel** in your Tailscale ACLs and forward HTTPS port 443 to `127.0.0.1:3847`:

```bash
tailscale funnel --bg 3847
```

Verify the tunnel status:

```bash
tailscale funnel status
```

Your MCP endpoint is now available at:
`https://my-host.example.ts.net/mcp`

---

## 6. Step 5 — Connect Your Cloud Web AI & Run the Handoff Loop

1. In your cloud AI's custom MCP connector settings, add `https://my-host.example.ts.net/mcp` with OAuth 2.1 client ID/secret from Step 1.
2. Complete the OAuth consent screen using the admin password created in Step 1.1.
3. Ask the web agent to start with:
   - `read_workstate_snapshot` — get an immediate summary of active cards, pending reviews, and blocked items.
   - `read_task_card` / `read_evidence` — inspect a specific task card and bounded run logs.
   - `upsert_plan_card` + `handoff_to_local` — draft a plan card and post an actionable local handoff (or `delegate_task` if `orchestrate` scope is enabled).
4. Back on your workstation, review the card in Obsidian (`Deck Board`) and let your local CLI agent execute the verified L2 edits, tests, and receipt backfill.

---

## Security Checklist

- Never bind `remote-mcp` to `0.0.0.0` without TLS and OAuth 2.1.
- Never commit `remote-mcp.local.json`, `remote-oauth-clients.local.json`, or `remote-audit.jsonl` (already ignored by `.gitignore` and verified by `deck audit-privacy`).
- Keep `mode: "review"` as your default; upgrade to `"orchestrate"` only when headless remote delegation is required.
