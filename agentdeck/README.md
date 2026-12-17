# AgentDeck

[English](README.md) · [简体中文](README_zh.md)

> **Final frozen snapshot (v1).** AgentDeck v1 is feature-complete and usable, but receives no further feature development. See the [AgentLab repository overview](../README.md) and [AgentDesk v2](../agentdesk/README.md) for the successor.
>
> Run the commands below from the `agentdeck/` directory (`cd agentdeck` after cloning the AgentLab repository).
>
> **Verification boundary:** Windows isolated installation and regression suites have been tested. macOS, Linux, and production remote deployments are untested.

Give your next coding assistant a task code and it can pick up the goal, progress and next step. AgentDeck keeps that record in local Markdown cards you can read yourself or share across coding sessions.

Use it for work that spans days, handoffs and reviews. For a one-off question, stay in your chat.

## Try one card

Download and unpack the complete repository including hidden folders. Open a terminal in the `agentdeck/` directory. Use Node.js 24+ with npm and Python 3.10+. The first install needs npm registry access. In Windows PowerShell use `npm.cmd` if script execution is restricted.

Use --user-approved only when you agree to file the new card under Atlas. The number is assigned automatically.

~~~sh
npm --prefix .agentdeck/core ci
node .agentdeck/core/bin/agentdeck.mjs init --lang en
node .agentdeck/core/bin/agentdeck.mjs project init Atlas --code at --workspace .
python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace . --parent "Projects/Atlas/Atlas.md" --user-approved --title "Check help page" --status open --goal "Verify each help link opens"
node .agentdeck/core/bin/agentdeck.mjs tasks resume ad-at.1
~~~

Run once in a fresh copy. When you see `ad-at.1` and its title, close the terminal and run just the last line to resume later. Atlas is a fictional project. Use `python3` if needed. No model call or client configuration is required.

## Next steps

- [Take over, update and review](docs/en/01-quick-start.md) · Use the command line or browse your dashboard in Obsidian with the optional bundled Deck Office plugin (Obsidian 1.15.1+).
- [Connect clients, upgrade and troubleshoot](docs/en/03-advanced.md) · MCP lets assistants read cards and coordinate file edits. Git, assistant accounts and PyYAML depend on the workflow.
- [Remote access](docs/en/02-remote-tailscale.md) · Optional network and authorization setup. Local use needs no persistent service.
- [Contributing and tests](CONTRIBUTING.md) · [License](LICENSE) · [Third-party resources](THIRD_PARTY_NOTICES.md)

**Privacy**　Cards, raw conversations and databases can contain sensitive information. Keep a private working copy and review individual files before sharing.

[Optional synthetic demo vault](docs/.demo-vault/en/Dashboard.md) · Open separately from your private vault.

In a disposable copy run `node docs/.demo-vault/prepare.mjs en`, then open the demo folder separately. On upgrade move the old docs/demo-vault out of your daily vault to keep sample tasks out of the graph.
