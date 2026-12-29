# AgentDesk v2

[简体中文](README_zh.md) · [Agent skill](templates/SKILL.md) · [AgentLab](../README.md)

AgentDesk keeps an agent’s work in local task cards. Each card has a goal, a current conclusion, a progress log and a short handoff for the next session. The CLI and MCP tools share the same TypeScript core as the desktop Obsidian plugin. The interface is in Chinese.

![Two fictional projects in the Obsidian workbench](assets/workbench.jpg)

## Quick start

Use Node.js 24+ and a fresh data directory outside the repository. The CLI works without Obsidian or a server.

```sh
git clone https://github.com/wenzizhuo/obsidian-agentlab.git
cd obsidian-agentlab/agentdesk
npm ci
npm run build
node bin/desk.mjs init --home ../../agentdesk-data
node bin/desk.mjs overview --home ../../agentdesk-data
```

Try a handoff. Use the code returned by the first command if the workspace already has tasks.

```sh
node bin/desk.mjs upsert --home ../../agentdesk-data --parent ad-misc --kind task --title "Check riverside route"
node bin/desk.mjs append ad-misc.1 --home ../../agentdesk-data --status review --summary "Checked three routes" --conclusion "Confirm weekend hours"
node bin/desk.mjs read ad-misc.1 --home ../../agentdesk-data
```

`init` creates a default hub (`ad-misc`). Store the absolute data path in `AGENTDESK_HOME` or merge [this example](templates/machine.example.json) into `~/.agentdesk.json` to omit `--home`. The CLI flag takes priority. For `init`, pass a path explicitly to avoid initializing the working directory.

## Obsidian desktop

1. Open the generated `agentdesk-data/vault` folder as a vault. Keep it next to `.desk`.
2. Copy `main.js`, `manifest.json` and `styles.css` from `dist/plugin/` or the matching plugin ZIP into `vault/.obsidian/plugins/agentdesk/`. The ZIP contains the plugin only. Initialize the data directory first.
3. Enable AgentDesk under Community plugins and open `工作台.md` in reading view. No CSS snippets are required.

![Reviewing a route and reading earlier records](assets/card.jpg)

The files in `.desk/cards/<id>.json` are authoritative. Markdown views are regenerated. Make changes through the plugin, CLI or MCP. Back up the data directory separately.

## Bring your own agent

> Read this README and templates/SKILL.md. Check my OS, client and local paths. Set up a separate data directory, verify a sample card, and adapt the instructions to my agent. Preserve existing settings and ask before enabling external providers or remote access.

Hubs organize tasks. Task states are `open`, `doing`, `running`, `review`, `paused`, `done` and `dropped`. See [workflow](templates/AGENTS.md) and [delegation](templates/dispatch-policy.md).

### Optional integrations

- **MCP** — With a data directory configured, set a private `AGENTDESK_MCP_TOKEN` in the service environment and run `node bin/desk.mjs mcp`. Use the bearer token with `http://127.0.0.1:3848/mcp`. The six tools are `overview`, `read_card`, `upsert_card`, `append_record`, `context_io`, `search_history`. Keep the local control file private.
- **Search** — BM25 works locally. A compatible ToolHub provider can be enabled with `pythonPath` and `toolHubScript` in the machine config. The [adapter](src/core/librarian-provider.ts) requests 512-dimensional embeddings and reranking. The plugin uses local MCP for hybrid search. Only enable trusted providers because they receive search text and task excerpts.
- **Quota** — Hidden by default. `quotaCommand` is an array of executable and arguments, run without a shell by MCP. Its stdout must contain JSON with `checked_at`, `pools` and `summary`. See [types](src/mcp/quota.ts). `quotaHiddenPools` lists pool IDs to hide. Restart MCP and reload the plugin after changes. Provider programs are separate.

## Checks

Run `npm run typecheck`, `npm run build` and `npm test`. Tested on Windows with Node 24 and Obsidian desktop using fictional data.

[MIT](../LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
