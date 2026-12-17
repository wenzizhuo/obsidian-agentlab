# AgentLab

[English](README.md) · [简体中文](README_zh.md)

**AgentLab** (renamed from **AgentDeck**) is a mono-repository for a multi-client AI agent collaboration, task tracking, and Obsidian workflow suite. It brings together a frozen, feature-complete v1 and the workspace for its lightweight successor.

## Repository layout

### [`agentdeck/`](agentdeck/) — AgentDeck v1 (Final Snapshot · Frozen)

AgentDeck v1 is feature-complete and usable as-is. It provides a StarTree global graph, two-level collapsible directory trees, a 6-state status contract, Markdown as the single source of truth (SSoT), Remote MCP `brain` mode, the Deck Office Obsidian plugin, and a hardened OSS installer/uninstaller.

v1 is now frozen and receives no further feature development. Stacking multiple runtimes (Node.js + Python + SQLite + Obsidian plugin + hooks) made ongoing maintenance and upgrades too costly.

- [AgentDeck v1 documentation (English)](agentdeck/README.md)
- [AgentDeck v1 文档（简体中文）](agentdeck/README_zh.md)

### [`agentdesk/`](agentdesk/) — AgentDesk v2 (Placeholder · Coming Soon)

AgentDesk v2 is a lightweight, pure-TypeScript successor. It features physical separation of the code repository and the data repository, plain JSON cards with no SQLite, deterministic Markdown compilation, and 5 core interfaces: `overview`, `read_card`, `upsert_card`, `append_record`, and `context_io`.

v2 is under active development. Its source code will be migrated to [`agentdesk/`](agentdesk/) in a follow-up release; see [agentdesk/README.md](agentdesk/README.md) for the design direction.

## Verification boundary

Windows isolated installation and regression suites have been tested. macOS, Linux, and production remote deployments are untested.

## License

[MIT](LICENSE)
