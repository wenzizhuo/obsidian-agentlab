# Clients and maintenance

[First steps](01-quick-start.md) · [Remote options](02-remote-tailscale.md)

## Connect one client

Check the client command in your terminal. Choose one line, then restart the client. Codex registers a user-wide MCP entry shared by projects. Claude Code writes project MCP, hooks and local trust settings. Antigravity writes project MCP and hooks. Review global permissions separately. DSH has an adapter without automatic MCP registration.

~~~sh
node .agentdeck/core/bin/agentdeck.mjs init --client codex
node .agentdeck/core/bin/agentdeck.mjs init --client claude
node .agentdeck/core/bin/agentdeck.mjs init --client antigravity
~~~

Plain init writes local vault files and project instructions. `--no-global` sets up detected project integrations. `--global` also attempts shared approvals that may permit unattended tool use. Review before enabling. Keep unrelated registrations. Project rules in `AGENTS.md` and `CLAUDE.md` point to `.agentdeck/SKILL.md` on demand. Avoid duplicating the whole guide in global instructions.

~~~sh
node .agentdeck/core/bin/agentdeck.mjs doctor
node .agentdeck/core/bin/agentdeck.mjs agents
~~~

`PATH` means the command was found. `MCP ✓` indicates a matching launcher path. After reconnecting ask the client to call `ping` with `name` set to `agentdeck:runtime`. Check `entry` and `reloadRequired`. Restart before writing if you get just a greeting or a reload warning. Call `status` with `taskId=ad-at.1` and `view=resume` to verify shared data. Codex users can inspect `codex mcp get agentdeck`. Keep configuration output private.

Reuse a master card for collaboration. Claim specific files before editing, renew leases and release when done. Real delegation runs commands and may incur charges. Prepare a Git repository, client account and authorized scope. For Python adapter dispatch run `python -m pip install PyYAML` with the same interpreter. Optionally copy `.agentdeck/state/agents.example.yaml` to `agents.local.yaml` as a complete registry. See the [dispatch guide](../../.agentdeck/SUBAGENT-DISPATCH.md).

## Maintenance and recovery

1. Before connecting an existing vault, rehearse on a complete copy including hidden folders. Close Obsidian and MCP and stop jobs. Back up external client settings and separate workspaces. Keep `.agentdeck/state`, `.agentdeck/raw`, cards and archives together from the same point in time.
2. On that copy merge the distributed Core, scripts, templates, examples and plugin code. Preserve settings, context, rules, task folders and plugin `data.json`. Avoid replacing all of `.obsidian` or `.agentdeck`. Compare collisions. Keep the original language. Existing Chinese vaults retain `Other Tasks`.
3. Repeat the first two home page commands, omitting `--lang` on upgrade. Reconnect clients as needed. Reload the plugin and clients, run diagnostics and the history check below, and inspect IDs, parent links and handwritten notes. After a failure preserve recent work, stop writes and restore the complete previous copy and client settings. Avoid opening newer databases with older code.
4. Stop tasks, disable the plugin and run `node .agentdeck/core/bin/agentdeck.mjs uninstall` to disconnect local integrations. Code, cards, settings, raw records, indexes and databases remain. Consider `--global` only for the last project. Review edited or unverified settings manually. After backup you may move out `.agentdeck/core/node_modules` and plugin code to save space. Keep plugin data.

After interruption rerun `npm --prefix .agentdeck/core ci` in the same folder, then initialize. Try a shorter folder for path errors and quote spaces. Reopen your terminal to check Python. For a static dashboard verify the vault root and plugin trust, reload and run the refresh command on the first steps page.

~~~sh
python -B -X utf8 .agentdeck/core/src/core/deck_health.py . --history
~~~
