# Deck Core

[![npm](https://img.shields.io/npm/v/agentdeck)](https://www.npmjs.com/package/agentdeck)
[![license](https://img.shields.io/npm/l/agentdeck)](LICENSE)

```sh
npm install -g agentdeck
```

Deck Core is a local, open-source hub that lets coding-agent CLIs share one project memory and hand work to each other. Claude Code, Codex and Antigravity CLI (`agy`) all connect to it over MCP. From whichever agent you are chatting with, you can delegate a task to another one. It runs in the background on its own Git branch, inside the folders you allowed, and if that agent runs out of allowance another one picks up where it stopped. Everything uses your own subscription logins. There are no API keys and no cloud service.

> **Status:** early (v0.1). Install with `npm install -g agentdeck`; see [Quick start](#quick-start).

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

### Requirements

- Node.js 24 or newer
- Git
- At least one of these, installed and logged in with your subscription: [Claude Code](https://code.claude.com/), [Codex CLI](https://github.com/openai/codex), Antigravity CLI (`agy`)

### 1. Install

Install Deck Core once per computer:

```sh
npm install -g agentdeck
agentdeck --help
```

A global install gives Codex, whose Deck Core entry is shared by all your projects, one stable path to start it from.

**Teams:** if teammates will use the same repo, also add Deck Core to the project with `npm install --save-dev agentdeck`. The generated agent configs then point into the project's `node_modules`, so they work on every clone. Run commands with `npx agentdeck …` in that case.

### 2. Set up your project

Go to your project folder (not your home folder or `C:\Windows`). It must be a Git repository with at least one commit, because delegated workers branch from it:

```sh
cd path/to/your/project
git status                       # "not a git repository"? run the next three lines
git init
git add -A
git commit -m "initial commit"

agentdeck init
```

`init` looks for Claude Code, Codex and Antigravity and connects each one it finds. It checks what is already set up first, so re-running it only fills in what is missing:

- **Claude Code:** writes the project `.mcp.json`, the edit-guard hook and a usage status line (which keeps showing your own status line), and approves the project's Deck Core server for you in `.claude/settings.local.json`, so Claude doesn't ask. **Commit `.mcp.json`**: delegated Claude workers read it from their task branch.
- **Codex:** keeps its MCP servers in your global config (`~/.codex/config.toml`), so `init` registers Deck Core there (once per computer) and lets headless Codex workers call Deck Core's tools without a prompt (`default_tools_approval_mode = "approve"`).
- **Antigravity:** writes `.agents/mcp_config.json` and its hook. Its permission rules are global only, so `init` adds the allow rule `mcp(agentdeck/*)` to `~/.gemini/antigravity-cli/settings.json`.

To keep `init` from touching your global agent settings, run `agentdeck init --no-global`; it prints those steps for you to do instead. If the folder isn't a Git repository or has no commits yet, `init` says so.

It also creates `.agentdeck/state/` with a starter context map and `.agentdeck/state/checks.json` (see [Configuration](#configuration)), adds Deck Core's instructions to `AGENTS.md` and `CLAUDE.md`, and adds its runtime files to `.gitignore`.

At the end, `init` lists what it did, anything still to do, and what to commit when you share the repo. **Restart** any agent already open in the project so it loads Deck Core.

**First run:** `init` leaves a one-time playbook, `.agentdeck/state/ONBOARDING.md`, and tells every agent to follow it if it exists. The first agent you open in the project (Claude, Codex or Antigravity) then reads the project, writes the shared context chunks with the files each one covers, proposes test and lint commands for `.agentdeck/state/checks.json` (asking you before adding any), and deletes the playbook. It stays out of Git, and a claim makes sure only one agent does it. If some starter chunks are still unwritten, running `init` again brings the playbook back.

### 3. Delegate your first task

Open the agent you normally use and ask in plain words. For example, in Claude Code:

> Use Deck Core to delegate to Codex: "add a dark-mode toggle to the settings page". Scope it to `src/ui/**` and give it a budget of 200k tokens.

Claude calls Deck Core's `delegate` tool and gets a task ID back right away. You can keep chatting. Ask "what's the status of that task?" or "wait for it", or send a follow-up with "reply to the task: also add a test". The same works from Codex or Antigravity: any of them can delegate to any other.

To check that an agent is set up, you can also run it once from the terminal. This runs it directly in the current folder and waits for its answer; it is not a delegated task (no task branch, claims or handoff):

```sh
agentdeck run codex "say hello and list the Deck Core tools you can see"
```

### 4. Watch it

```sh
agentdeck dashboard --open
```

This opens `http://localhost:4317/`: the office view, where each running agent is an employee you can click to read its conversation, check its output, pause, stop or reply. A details view shows claims, allowance meters, tokens per agent, and which context chunks are stale.

### 5. Review the result

When the task finishes, its work is on a branch such as `agentdeck/task-1a2b…`. Review and merge it like any other branch:

```sh
git log --oneline main..agentdeck/state/task-1a2b...
git diff main...agentdeck/state/task-1a2b...
git merge agentdeck/task-1a2b...   # only if you're happy with it
```

### More projects

Run `agentdeck init` once in each project. Each project gets its own `.agentdeck/state/` folder, so context, tasks, claims and branches never mix between projects. What is shared across projects is the agent CLIs, your logins and subscription allowance, Codex's global Deck Core entry and Antigravity's allow rule.

Start your agents from the project folder: Deck Core finds the project from the folder each agent runs in. To watch two projects at once, give the second dashboard another port: `agentdeck dashboard --port 4318 --open`.

### Updating

```sh
npm install -g agentdeck@latest
agentdeck --version
```

Every project uses the global install, so one update covers them all. If a release changes setup, run `agentdeck init` again in each project; it is safe to re-run and keeps your context and settings.

### Resetting or removing Deck Core from a project

Close any agents running in the project first.

**Start fresh** (forget tasks, conversations, claims and notes, keep the written context):

```powershell
# PowerShell
Remove-Item -Recurse -Force .agentdeck/state\agentdeck.db*, .agentdeck/state\runs, .agentdeck/state\tasks, .agentdeck/state\journal, .agentdeck/state\notes.txt -ErrorAction SilentlyContinue
agentdeck init
```

```sh
# macOS / Linux
rm -rf .agentdeck/state/agentdeck.db* .agentdeck/state/runs .agentdeck/state/tasks .agentdeck/state/journal .agentdeck/state/notes.txt
agentdeck init
```

To reset the context too, delete the whole `.agentdeck/state/` folder before running `init`.

**Remove it completely:**

```sh
agentdeck uninstall
```

This removes everything `init` added to the project and keeps your own settings: the `agentdeck` entries in `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json` and `.agents/`, Deck Core's hook scripts, its block in `AGENTS.md` and `CLAUDE.md`, its `.gitignore` lines, and the `.agentdeck/state/` folder. It refuses while delegated tasks are still running. Task branches (`agentdeck/task-…`) are kept because they may hold work you haven't merged; merge what you want, then delete the rest with `git branch -D <name>`.

The Codex and Antigravity settings are shared by every project, so `uninstall` keeps them. To remove Deck Core from your computer entirely, run `agentdeck uninstall --global` in your last project, then `npm uninstall -g agentdeck`.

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
- **An agent doesn't see Deck Core's tools:** restart it from the project folder. For Codex, re-run `agentdeck init` there.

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
git clone https://github.com/wenzizhuo/obsidian-agentdeck.git agentdeck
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
