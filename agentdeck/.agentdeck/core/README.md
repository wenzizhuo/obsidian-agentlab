# Deck Core

[![npm](https://img.shields.io/npm/v/agentdeck)](https://www.npmjs.com/package/agentdeck)
[![license](https://img.shields.io/npm/l/agentdeck)](LICENSE)

```sh
npm install -g agentdeck
```

Deck Core is a local, open-source hub that lets coding-agent CLIs share one project memory and hand work to each other. Claude Code, Codex and Antigravity CLI (`agy`) all connect to it over MCP. From whichever agent you are chatting with, you can delegate a task to another one. It runs in the background on its own Git branch, inside the folders you allowed, and if that agent runs out of allowance another one picks up where it stopped. Everything uses your own subscription logins. There are no API keys and no cloud service.

> For the full AgentDeck vault, see [Quick start](#quick-start).

## Why

If you use more than one coding agent, you probably run into these problems:

- **Lost context.** Each tool keeps its own notes. When you switch from Claude to Codex, you explain the project again.
- **Collisions.** Two agents edit the same file, or redo each other's work.
- **Running out mid-task.** An agent hits its usage limit halfway through, and you have to work out what it finished and brief another agent by hand.

Deck Core gives all of them one shared notebook for the project and one place to hand off work, with guard rails.

## Features

- **Shared context, loaded in small pieces.** A short `MAP.md` plus topic chunks (architecture, API, UI…), full-text search (SQLite FTS5), and "stale" flags when the files a chunk describes have changed since it was written.
- **Delegation in any direction.** Any agent can start another in the background. You get a task ID right away, then `status`, `wait`, `reply` (continues the same session) and `cancel`. Use a fresh delegation per slice and keep replies for narrow same-scope follow-ups.
- **Isolated branches.** Each delegated worker runs in its own Git worktree and returns a `agentdeck/task-*` branch for you to review. Nothing is merged automatically.
- **Collision protection.** Agents claim files before editing. Claims expire, overlapping claims are refused, and similar duplicate tasks get a warning. An edit-guard hook blocks unclaimed edits in Claude Code and Antigravity, and Git detection catches edits from anything else.
- **Scoped tasks.** "Codex may only change `src/ui/**`." Enforced with each CLI's own permission controls where they exist, and otherwise by keeping out-of-scope changes off the branch.
- **Usage, quota and handoff.** Deck Core records token usage and checks each adapter's configured allowance before a run. Explicit human authorization can use a positive balance for one named run below its threshold. Provider limit errors still trigger the handoff path.
- **Token budgets** per task.
- **Approved checks (`run_check`).** Agents can ask Deck Core to run commands you approved, such as `npm test`, without getting a terminal.
- **Model lookup.** Use `deck agents` to inspect adapter capabilities, configured tiers, and model profiles. Maintain mappings in `agents.yaml` or override them in `agents.local.yaml`.
- **Live office dashboard.** A local page that shows your agents as employees in a pixel-art office: at their desk when working, at the review board when finished, in the meeting room when they need you. Click one to read its conversation and live output, and to pause, resume, stop, message, or assign it work. A Details tab has the tables: tasks, claims, allowance meters, token use, and the context map.

## How it fits together

```mermaid
flowchart LR
  you([You]) --> orch["Agent you chat with<br/>(Claude Code, Codex or Antigravity)"]
  orch <-- MCP --> hub[Deck Core]
  hub -- starts in background --> w1[Codex worker]
  hub -- starts in background --> w2[Antigravity worker]
  w1 <-- MCP --> hub
  w2 <-- MCP --> hub
  hub --> state[(".agentdeck/state/<br/>context, tasks, claims, usage")]
  w1 --> b1["task branch<br/>(Git worktree)"]
  w2 --> b2["task branch<br/>(Git worktree)"]
  hub --> dash[Dashboard<br/>localhost only]
```

Each agent starts its own copy of the Deck Core MCP server. The copies share one SQLite database in the project's `.agentdeck/state/` folder, so there is no background service to keep running.

## Quick start

Use the [vault installation guide](../../README.md) and [maintenance guide](../../docs/en/03-advanced.md). The full checkout includes the Python card writer, shared status contract, plugin and CLI. Run commands from the vault root. Bare init keeps client settings untouched. Review explicit permission options before connecting any agent.

### Continue later (when your limit runs out)

When your Claude Code limit runs out, schedule the chat to pick up again by itself. Run this in the project folder:

```sh
agentdeck later "finish the settings page and run the tests" --in 2h
agentdeck later "continue" --at 16:30
agentdeck later --when-reset           # uses Deck Core's reading of your Claude limit
agentdeck later list
agentdeck later cancel <id>
```

- **Same chat:** Deck Core notes this project's most recent Claude chat when you schedule it and resumes exactly that one (`--session <id>` picks another).
- **Window or background:** at the set time it opens a new terminal window with the chat resumed and your prompt already sent, so you can watch and step in. With `--background` it runs without a window instead, allowed to edit files (shell commands need your existing allow rules), and saves Claude's answer to `.agentdeck/state/later/<id>.log`.
- **`--when-reset`:** waits until after the reset time Deck Core reads, and checks again before starting. The reading isn't always available or exact, so `--in` and `--at` are the dependable options.
- **Keep the computer on.** Closing the terminal and sleep are fine (it starts when the computer wakes if the time has passed). A restart or sign-out cancels it, and `list` then shows it as `lost`.

### Troubleshooting

- **"Deck Core needs Node.js 24 or newer":** install the current LTS from [nodejs.org](https://nodejs.org), open a new terminal, and check with `node --version`.
- **`EPERM: operation not permitted, mkdir 'C:\Windows\.agentdeck/state…'`:** `init` sets up the folder you are in. `cd` into your project first.
- **PowerShell says "running scripts is disabled" for `npm`, `npx`, `codex` or `agentdeck`:** run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once, or call the `.cmd` versions (`npm.cmd`, `agentdeck.cmd`).
- **`npm warn allow-scripts … esbuild`:** harmless. esbuild's platform binary is installed anyway; to silence the warning, run `npm config set allow-scripts=esbuild --location=user`.
- **`agentdeck` is not recognized:** the global install is missing or npm's global folder is not on `PATH`. Run `npm install -g agentdeck`, then open a new terminal.
- **An agent doesn't see Deck Core's tools:** restart it from the project folder. For Codex, check the registered launcher and run `agentdeck doctor` there.

## How it works

**Shared context.** Agents read `.agentdeck/state/context/MAP.md` first. It is a short index of chunks, each with a "read this when…" line. They open only the chunks they need, or use `search`. After meaningful work, an agent updates the chunks it affected with `update_chunk`. Chunks are size-capped, and a chunk is marked stale when the files it covers change. The curated Markdown is meant to be committed; the database and raw logs stay local.

**Delegation.** `delegate(agent, task, scope?, budgetTokens?)` starts the other agent's CLI in headless mode (for example `codex exec` or `claude -p`) in a fresh worktree and returns a task ID. The worker connects back to Deck Core over MCP, so it sees the same memory and claims. `reply` resumes the same worker session instead of starting over. Delegation chains are limited to depth 3, and an agent cannot delegate back into its own chain.

Use `model` to select an ID or alias configured for that agent. On `delegate`, omit `tier` or pass `"default"`. The CLI accepts `--model <id>` on `tasks delegate` and `tasks reassign`.

**Scopes.** A scope is a list of project-relative paths or globs. Deck Core claims the scope for the task (refusing if someone else holds an overlapping claim), then translates it into each CLI's strongest control. For Claude Code, edits outside the scope are not pre-approved and so are denied. For Codex, the sandbox is rooted at the scope's folder. For Claude Code and Antigravity, the edit-guard hook also rejects out-of-scope edits. Finally, when the work is saved, any change outside the scope is written to a `.patch` file, restored, and kept off the task branch.

**Handoffs.** Deck Core consults each adapter's configured usage reader before a run. When the lowest window reaches the configured handoff threshold, the provider rejects the run for allowance, or the worker returns `HANDOFF:`, Deck Core:

1. commits the work so far to the task branch,
2. writes `.agentdeck/state/tasks/<task>.handoff.md` (the request, progress notes, files changed, last reply, reason),
3. gives the task to another agent that has not tried it yet and is not itself low, on the same branch. When automatic reassignment is unavailable, the task waits as `needs_reassignment` and you can `reassign` it by hand.

For an explicit human instruction to use a named agent below the reserve, pass `overrideAllowance: true` and `allowanceOverrideReason` with the named `agent`. The equivalent CLI option is `--override-allowance "<human instruction>"`. The supervisor records the caller, reason, and quota decision in an `allowance_override` notice. This applies to one run while the lowest window still has a positive balance. Follow-ups and automatic handoffs use the ordinary threshold.

**Budgets.** `budgetTokens` caps fresh tokens (new input plus output) across all runs of a task, including replies and reassignments. Deck Core warns as the budget approaches and checks it before each new run because counts arrive after a run ends.

**Approved checks (`run_check`).** Delegated Claude workers get no terminal, and Antigravity cannot run commands in headless mode. They can still run tests through `run_check`, which runs only commands listed in your project's `.agentdeck/state/checks.json`, inside the task's worktree (so it sees the worker's uncommitted edits), with a time limit, and returns the last 8 KB of output. The list is always read from your main project checkout, so a worker cannot approve new commands by editing its own copy. **It is not a sandbox:** `npm test` runs the project's test code, which an agent may have written or changed.

## Safety model

- **Local only.** All state is in your project's `.agentdeck/state/` folder. The dashboard listens on `127.0.0.1` and answers only `localhost`. Its controls work only from the page itself: each request needs a random token that other websites cannot read, plus a matching Origin.
- **No API keys.** Agents run through their official CLIs, logged in with your own subscription. Deck Core does not store credentials.
- **Nothing is merged for you.** Workers edit isolated worktrees and leave branches. You decide what reaches your main branch.
- **Layered collision protection.** Expiring claims, the edit-guard hook (Claude Code and Antigravity), and Git detection with notices for edits the hook cannot see (Codex, shell commands).
- **No terminal for constrained workers.** `run_check` runs only command lines you listed, taken from your own checkout. Those commands still execute project code (tests, scripts) that an agent may have edited, so it limits *which commands* run, not *what the code does*.

## Configuration

**Agent adapters** live in the hub state directory. The registry is selected from `AGENTDECK_AGENTS_CONFIG`, agents.local.yaml, agents.yaml, or agents.example.yaml, in that order. The annotated reference describes how to configure CLI arguments, model aliases, abstract tiers and usage windows. When no model selection is configured, the adapter keeps the CLI’s own defaults.

**Approved checks: `.agentdeck/state/checks.json`.** `init` fills this from your `package.json` `test`, `typecheck` and `lint` scripts. Edit it to add, change or remove commands. Only commands listed here can be run through `run_check`.

**Environment variables.**

| Variable | Effect |
|---|---|
| `AGENTDECK_AGENTS_CONFIG=<path>` | Use your own adapters file instead of the bundled `agents.yaml` |

## Known limitations

- **Antigravity headless cannot run terminal commands** unless its sandbox is set up (a one-time administrator approval on Windows) or you allow unsandboxed commands. Out of the box, Antigravity workers use file tools, Deck Core tools and `run_check` only.
- **The Codex sandbox is folder-level.** A file glob inside a folder is enforced by claims and by keeping out-of-scope changes off the branch, not by Codex itself.
- **Budgets are enforced between runs,** not mid-run.
- **Antigravity has no allowance reader;** Deck Core learns it is out when a run fails.
- **Windows-first.** Developed and tested on Windows 11. It is written to be portable, but macOS and Linux have had less testing.
- **No direct agent-to-agent chat.** Agents coordinate through tasks, replies, claims and shared context, not free-form messages.
- **Depends on CLI behaviour.** Scope enforcement relies on flags and hooks in each CLI; re-check after major CLI upgrades.

## How Deck Core differs

Other tools run agents in parallel (claude-squad, Conductor, Vibe Kanban), let agents message each other (MCP Agent Mail, Neohive), or let one agent call another (PAL MCP's `clink`, mcp-agents). See [docs/PRIOR_ART.md](docs/PRIOR_ART.md) for an honest comparison, including where those tools are stronger.

## Contributing

Issues and pull requests are welcome. Before a large change, open an issue to discuss it. The design is in [docs/DESIGN.md](docs/DESIGN.md) and the reasons behind decisions are in [docs/DECISIONS.md](docs/DECISIONS.md).

```sh
git clone https://github.com/obsidian-agentdeck/obsidian-agentdeck.git agentdeck
cd agentdeck/.agentdeck/core
npm install
npm test
npm run typecheck
npm link        # puts your working copy on PATH as `agentdeck`
```

`npm link` replaces the global install; run `npm install -g agentdeck` to go back to the published version.

Adapters for more agent CLIs are especially welcome.

## License

[MIT](LICENSE) © Manthan Kabra
