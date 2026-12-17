# Changelog

## v0.2.0 · Unreleased

### Added

- A global task graph with project galaxies, a separate Inbox belt, filters by project and date, and saved project positions.
- An AgentDeck Local Graph that follows the open note. The telescope spotlight shares the global graph coordinates and includes a compact readout, a full-pane relation list, and Locate in Global Graph.
- `deck project init` for workspace registration and project hubs. `handoff --code` finalizes a hash card's formal number while preserving the old code as an alias.
- Two synthetic demo vaults with 84 project tasks and 90 Inbox tasks each, including one bilingual card showing Web and local Agent handoffs and receipts.

### Changed

- The plugin-rendered Workbench shows projects, current tasks, and recent activity. Project and status filters share one view, and quiet projects have their own row.
- Ready counts cards with staged commands once. The command badge still shows the command count, and code-copy controls are independent of note navigation.
- First setup and Restore recommended layout place Office, Local Graph, and Telemetry beneath File Explorer, pin the Workbench, and collapse the right sidebar. Existing workspace layouts remain available.
- Single-click on a global graph note opens its card. The standalone Bases ledger remains available in both languages and includes a By Project view.
- The optional telemetry sidebar combines the previous trend and model views in one tab. Existing legacy tabs migrate in place.

### Fixed

- Hide orphan Python-card SQLite mirrors when there is no Markdown card, task manifest, or live worker. Renamed, migrated, live, and no-card runs are preserved.
- Read vault-relative card and raw log paths, and read consistent SQLite/WAL snapshots while the writer is active.
- Refresh delegated child records in their original round without duplicate entries. Fallback receipt capsules show queued, running, paused, and terminal states.
- Surface readable Claude Code API errors from adapter JSON results.
- Keep graph labels within canvas bounds and retain a focus card when moving between graph views. Use the same staged-command and review counts in Workbench summaries and task rows.
- Existing Chinese vaults with `Other Tasks/` keep it for new cards, including Web planning and Deck Core notes. Task promotion recognizes both Chinese Inbox folder names.

### 中文摘要

新增全局项目星图、望远镜聚光灯局部图谱、项目初始化与正式编号闭环。插件工作台按项目和状态筛选，按卡片去重统计暂存命令。首次启用与恢复命令使用推荐布局，独立台账继续可用。修复孤儿镜像、原始日志定位、子 Agent 回执重复、Claude 错误可读性、工作台统计和图谱标签问题，并兼容旧目录与遥测页签。
