import { deckLabels, resolveInboxFolder, type DeckLang } from "./i18n.js";
import { ensureGraphConfig } from "./graph.js";
import { refreshWorkbench, renderWorkbenchNote } from "./workbench.js";
import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentRegistry } from "../adapters/adapter.js";
import { installDefaultChecks } from "./checks.js";
import { initializeContext, relativeContextPath } from "./context.js";
import {
  approveClaudeMcpServer,
  installAntigravityIntegration,
  installClaudeClaimHook,
  installClaudeMcpConfig,
  type McpLauncher,
} from "./hooks.js";
import { installAgentInstructions, installRuntimeIgnores } from "./instructions.js";
import { installOnboarding } from "./onboarding.js";
import { findOnPath, resolveAgentExecutable } from "./runner.js";

/** The installed Deck Core package (this repo in development). */
export const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const packageName = (
  JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { name: string }
).name;

export interface AgentDeckLauncher extends McpLauncher {
  /** True when the path is project-relative, so a committed config works on any clone. */
  portable: boolean;
  /** Absolute path of the bin script the launcher runs. */
  binPath: string;
}

/**
 * How project MCP configs start `agentdeck mcp`. MCP clients spawn servers
 * without a shell, and on Windows `npx` is `npx.cmd`, which cannot start that
 * way, so configs run `node <bin script> mcp`. The path is project-relative
 * when Deck Core is installed in the project's node_modules (or is the
 * project), which keeps committed configs portable and also works inside
 * delegated worktrees, where node_modules is linked. A package installed
 * elsewhere falls back to an absolute, machine-specific path.
 */
export function agentDeckLauncher(projectRoot: string): AgentDeckLauncher {
  const installed = join(projectRoot, "node_modules", packageName, "bin", "agentdeck.mjs");
  const binPath = existsSync(installed) ? installed : join(packageRoot, "bin", "agentdeck.mjs");
  const projectPath = relative(projectRoot, binPath);
  const portable = Boolean(projectPath) && !projectPath.startsWith("..") && !isAbsolute(projectPath);
  return {
    command: "node",
    args: [portable ? projectPath.replaceAll("\\", "/") : binPath, "mcp"],
    portable,
    binPath,
  };
}

export type CommandRunner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => { status: number | null; output: string };

const runWithoutShell: CommandRunner = (command, args, env) => {
  const executable = resolveAgentExecutable(command, env);
  const result = spawnSync(executable.command, [...executable.prefixArgs, ...args], {
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim(),
  };
};

function displayCommand(command: string, args: string[]): string {
  return [command, ...args]
    .map((part) => (/[\s"]/.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part))
    .join(" ");
}

const ANTIGRAVITY_RULE = "mcp(agentdeck/*)";
const CODEX_APPROVE = 'default_tools_approval_mode = "approve"';

/**
 * Ensure Antigravity's global Deck Core allow rule. With `write` false it only
 * reports. "present" when it was already there.
 */
function allowAntigravityMcp(homeDir: string, write: boolean): "added" | "present" | "missing" {
  const path = join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  settings.permissions ??= {};
  const allow: string[] = (settings.permissions.allow ??= []);
  if (allow.includes(ANTIGRAVITY_RULE)) return "present";
  if (!write) return "missing";
  allow.push(ANTIGRAVITY_RULE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  return "added";
}

/** The `[mcp_servers.agentdeck]` section of Codex's config, if registered. */
function readCodexEntry(codexHome: string) {
  const path = join(codexHome, "config.toml");
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "[mcp_servers.agentdeck]");
  if (start === -1) return undefined;
  const next = lines.findIndex((line, index) => index > start && line.trim().startsWith("["));
  const section = lines.slice(start + 1, next === -1 ? undefined : next);
  return {
    path,
    lines,
    start,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
    approved: section.some((line) => /^\s*default_tools_approval_mode\s*=/.test(line)),
    /** Whether the entry starts this Deck Core install (paths compared loosely). */
    runs: (binPath: string) => {
      const loose = (value: string) => value.replaceAll("\\\\", "\\").replaceAll("/", "\\").toLowerCase();
      return loose(section.join("\n")).includes(loose(binPath));
    },
  };
}

/**
 * Let headless Codex workers call Deck Core tools without a prompt. `codex mcp
 * add` rewrites the server entry and drops this line, so it is re-added after.
 */
function approveCodexTools(codexHome: string): "added" | "present" | "missing" {
  const entry = readCodexEntry(codexHome);
  if (!entry) return "missing";
  if (entry.approved) return "present";
  entry.lines.splice(entry.start + 1, 0, CODEX_APPROVE);
  writeFileSync(entry.path, entry.lines.join(entry.eol), "utf8");
  return "added";
}

/**
 * Undo the per-computer settings `init` applies: Codex's Deck Core MCP entry
 * and Antigravity's allow rule. Every project on this computer uses them.
 */
export function removeGlobalSettings(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runCommand?: CommandRunner;
} = {}): string[] {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const lines: string[] = [];

  const codexHome = env.CODEX_HOME || join(homeDir, ".codex");
  if (readCodexEntry(codexHome)) {
    const codexCommand = loadAgentRegistry().agents.codex?.command ?? "codex";
    const result = (options.runCommand ?? runWithoutShell)(codexCommand, ["mcp", "remove", "agentdeck"], env);
    lines.push(
      result.status === 0
        ? "Codex: removed the global Deck Core MCP server."
        : `Codex: \`${codexCommand} mcp remove agentdeck\` failed (${result.output || `exit ${result.status}`}); run it yourself.`,
    );
  }

  const settingsPath = join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
      const allow: unknown = settings.permissions?.allow;
      if (Array.isArray(allow) && allow.includes(ANTIGRAVITY_RULE)) {
        settings.permissions.allow = allow.filter((rule) => rule !== ANTIGRAVITY_RULE);
        writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
        lines.push(`Antigravity CLI: removed the global "${ANTIGRAVITY_RULE}" allow rule.`);
      }
    } catch (error) {
      lines.push(`Antigravity CLI: could not edit ${settingsPath} (${(error as Error).message}); remove "${ANTIGRAVITY_RULE}" yourself.`);
    }
  }
  return lines;
}

/** Why delegation cannot work here yet, or undefined when the repo is ready. */
function gitProblem(projectRoot: string): string | undefined {
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: projectRoot, encoding: "utf8", windowsHide: true, shell: false });
  const inside = git("rev-parse", "--is-inside-work-tree");
  if (inside.error) return "Git is not installed or not on PATH. Install Git; delegated tasks run on Git branches.";
  if (inside.status !== 0) {
    return 'This folder is not a Git repository, so agents cannot delegate yet. Run: git init, git add -A, git commit -m "initial commit".';
  }
  if (git("rev-parse", "--verify", "HEAD").status !== 0) {
    return 'This repository has no commits yet, so delegated tasks have nothing to branch from. Run: git add -A, git commit -m "initial commit".';
  }
  return undefined;
}

export interface SetupOptions {
  lang?: DeckLang;
  projectRoot: string;
  targetWorkspace?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Also set up the per-computer agent settings Deck Core needs (Codex's MCP
   * entry, Antigravity's allow rule). On by default; false only reports them.
   */
  global?: boolean;
  runCommand?: CommandRunner;
  /** Where global agent settings live; tests point this at a scratch folder. */
  homeDir?: string;
}

export interface SetupReport {
  detected: string[];
  lines: string[];
}

function scaffoldVault(stateDir: string, vault: string, lang: DeckLang): void {
  const labels = deckLabels[lang];
  const writeMissing = (file: string, content: string) => {
    if (!existsSync(file)) writeFileSync(file, content, { flag: "wx" });
  };
  const copyMissing = (source: string, target: string) => {
    if (existsSync(source) && !existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target, constants.COPYFILE_EXCL);
    }
  };
  mkdirSync(stateDir, { recursive: true });
  const configPath = join(stateDir, "deck.config.json");
  let config: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const value = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
      if (value && typeof value === "object" && !Array.isArray(value)) config = value;
    } catch (error) {
      // Keep the malformed file available for repair, while scaffolding the detected layout.
      if (error instanceof SyntaxError) config = { lang };
      else throw error;
    }
  }
  if (config?.lang !== lang) writeFileSync(configPath, JSON.stringify({ ...config, lang }, null, 2) + "\n");
  for (const folder of [labels.projects, resolveInboxFolder(vault, lang)]) mkdirSync(join(vault, folder), { recursive: true });
  mkdirSync(join(vault, ".obsidian"), { recursive: true });
  writeMissing(join(vault, labels.dashboard), renderWorkbenchNote(labels));
  const starterBase = [
    "filters:", "  and:", '    - file.ext == "md"', '    - file.hasProperty("task_id")',
    "properties:", ...Object.entries({ "file.name": labels.bases.name, status: labels.bases.status,
      project: labels.bases.project, updated_at: labels.bases.updated }).flatMap(([key, value]) => [
      "  " + key + ":", "    displayName: " + JSON.stringify(value),
    ]),
    "views:", "  - type: table", "    name: " + JSON.stringify(labels.workbench.ledger),
    "    order: [file.name, status, project, updated_at]", "",
  ].join("\n");
  const baseWithProjects = starterBase + [
    "  - type: table", "    name: " + JSON.stringify(labels.workbench.byProject),
    "    groupBy:", "      property: project", "      direction: ASC",
    "    order: [file.name, status, project, updated_at]", "",
  ].join("\n");
  const basePath = join(vault, labels.base);
  if (!existsSync(basePath)) {
    writeMissing(basePath, baseWithProjects);
  } else if (readFileSync(basePath, "utf8") === starterBase) {
    writeFileSync(basePath, baseWithProjects);
  }
  const sourceState = fileURLToPath(new URL("./scaffold/", import.meta.url));
  if (existsSync(sourceState)) {
    for (const name of readdirSync(sourceState).filter(name => name.includes(".example."))) {
      copyMissing(join(sourceState, name), join(stateDir, name));
    }
  }
  const snippet = ".obsidian/snippets/agentdeck-visual.css";
  copyMissing(join(sourceState, "agentdeck-visual.css"), join(vault, snippet));
  ensureGraphConfig(vault, { stateDir });
}

/** `agentdeck init`: shared context, approved checks, and every detected agent. */
export function setupProject(options: SetupOptions): SetupReport {
  const { projectRoot } = options;
  const targetWorkspace = options.targetWorkspace ? resolve(options.targetWorkspace) : projectRoot;
  const splitMode = resolve(targetWorkspace) !== resolve(projectRoot);
  const splitEnv: Record<string, string> = splitMode
    ? {
        AGENTDECK_HUB_ROOT: resolve(projectRoot),
        AGENTDECK_WORKSPACE_ROOT: targetWorkspace,
        ...(options.stateDir ? { AGENTDECK_STATE_DIR: resolve(options.stateDir) } : {}),
      }
    : {};
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? runWithoutShell;
  const homeDir = options.homeDir ?? homedir();
  const applyGlobal = options.global ?? true;
  const done: string[] = [];
  const skipped: string[] = [];
  const todo: string[] = [];

  const problem = gitProblem(targetWorkspace);
  if (problem) todo.push(problem);

  const stateDir = options.stateDir ?? env.AGENTDECK_STATE_DIR ?? join(projectRoot, ".agentdeck", "state");
  const vault = env.AGENTDECK_OBSIDIAN_DIR ?? projectRoot;
  const dashboardExists = options.lang && existsSync(join(vault, deckLabels[options.lang].dashboard));
  if (options.lang) scaffoldVault(stateDir, vault, options.lang);
  const context = initializeContext(projectRoot, stateDir);
  if (options.lang && !dashboardExists) refreshWorkbench(projectRoot, vault, stateDir, options.lang);
  const onboarding = installOnboarding(projectRoot, stateDir);
  installAgentInstructions(targetWorkspace, onboarding !== "none");
  installRuntimeIgnores(projectRoot);
  if (splitMode) installRuntimeIgnores(targetWorkspace);
  done.push(`Context map: ${relativeContextPath(context.mapPath, projectRoot)}`);
  done.push(`Database: ${relativeContextPath(context.databasePath, projectRoot)}`);
  if (splitMode) {
    done.push(`Split workspace bound: ${targetWorkspace} -> state in ${resolve(projectRoot)}`);
  }
  done.push(
    context.createdChunks.length > 0
      ? `Created chunks: ${context.createdChunks.join(", ")}`
      : "Starter chunks already existed; none were overwritten.",
  );
  done.push("Agent instructions (AGENTS.md, CLAUDE.md) and local-runtime Git ignores.");
  if (onboarding !== "none") {
    done.push(
      "Onboarding: the first agent you open here will fill in the shared context and suggest checks for this project (.agentdeck/state/ONBOARDING.md, deleted when done).",
    );
  }

  const checksPath = relativeContextPath(join(stateDir, "checks.json"), projectRoot);
  const createdChecks = installDefaultChecks(projectRoot, stateDir);
  if (createdChecks === undefined) {
    done.push(`Approved checks: kept your existing ${checksPath}.`);
  } else {
    done.push(
      createdChecks.length > 0
        ? `Approved checks from package.json: ${createdChecks.join(", ")} (${checksPath})`
        : `Created an empty ${checksPath}; add the commands agents may run.`,
    );
  }

  const launcher = agentDeckLauncher(targetWorkspace);
  const registry = loadAgentRegistry(undefined, projectRoot, stateDir);
  const detected: string[] = [];
  const found = (agent: string): boolean => {
    const command = registry.agents[agent]?.command;
    const present = Boolean(command && findOnPath(command, env));
    if (present) detected.push(agent);
    else skipped.push(`${agent}: \`${command ?? agent}\` is not on PATH; skipped.`);
    return present;
  };

  if (found("claude")) {
    installClaudeMcpConfig(targetWorkspace, launcher, splitEnv);
    approveClaudeMcpServer(targetWorkspace);
    installClaudeClaimHook(targetWorkspace);
    done.push("Claude Code: MCP server in .mcp.json (pre-approved for you) and edit guard in .claude/settings.json.");
  }

  if (found("antigravity")) {
    installAntigravityIntegration(targetWorkspace, launcher, splitEnv);
    done.push("Antigravity CLI: MCP server and edit guard in .agents/mcp_config.json and .agents/hooks.json.");
    const manual = `Antigravity CLI: add "${ANTIGRAVITY_RULE}" to permissions.allow in ~/.gemini/antigravity-cli/settings.json (its permission rules are global-only)`;
    try {
      const rule = allowAntigravityMcp(homeDir, applyGlobal);
      if (rule === "added") done.push(`Antigravity CLI: allowed Deck Core tools globally ("${ANTIGRAVITY_RULE}").`);
      else if (rule === "present") done.push("Antigravity CLI: Deck Core tools already allowed globally.");
      else todo.push(`${manual}, or run init without --no-global.`);
    } catch (error) {
      todo.push(`${manual}; Deck Core could not edit it (${(error as Error).message}).`);
    }
  }

  if (found("codex")) {
    // Codex reads MCP servers only from its global config, so it needs an absolute path.
    const args = [
      "mcp",
      "add",
      "agentdeck",
      "--env",
      "AGENTDECK_AGENT=codex",
      "--",
      process.execPath,
      launcher.binPath,
      "mcp",
    ];
    const codexCommand = registry.agents.codex!.command;
    const shown = displayCommand(codexCommand, args);
    const approveStep = `Codex: so headless workers can call Deck Core, add ${CODEX_APPROVE} under [mcp_servers.agentdeck] in ~/.codex/config.toml`;
    const codexHome = env.CODEX_HOME || join(homeDir, ".codex");
    const entry = readCodexEntry(codexHome);
    let registered = Boolean(entry?.runs(launcher.binPath));
    if (registered) {
      done.push("Codex: global Deck Core MCP server already connected.");
    } else if (applyGlobal) {
      const result = runCommand(codexCommand, args, env);
      registered = result.status === 0;
      if (registered) done.push(`Codex: connected the global Deck Core MCP server (${shown}).`);
      else todo.push(`Codex: \`${shown}\` failed (${result.output || `exit ${result.status}`}); run it yourself.`);
    } else {
      todo.push(`Codex uses a global MCP entry. Run it yourself, or run init without --no-global:\n    ${shown}`);
    }
    // Re-read after `codex mcp add`, which drops the approval line.
    const approval = !registered
      ? "missing"
      : applyGlobal
        ? approveCodexTools(codexHome)
        : readCodexEntry(codexHome)?.approved
          ? "present"
          : "missing";
    if (approval === "added") done.push("Codex: headless workers may call Deck Core tools without a prompt.");
    else if (approval === "missing") todo.push(`${approveStep}.`);
  }

  if (detected.length === 0) {
    todo.push("No agent CLI (claude, codex, agy) was found on PATH. Install one and run init again.");
  }
  const sharing: string[] = [];
  if (!launcher.portable) {
    sharing.push(
      `The agent configs use this computer's Deck Core (absolute path ${launcher.binPath}), which is fine on your own. For teammates, run npm install --save-dev agentdeck and init again.`,
    );
  }
  sharing.push(
    `Commit .agentdeck/state/context/, ${checksPath}, AGENTS.md, CLAUDE.md, and the generated agent configs so every clone and delegated worktree sees them.`,
  );

  // Rebuild once more in case an existing chunk covers a file written above.
  initializeContext(projectRoot, stateDir);

  const lines = [
    "Deck Core is set up.",
    "",
    "Done:",
    ...done.map((line) => `- ${line}`),
  ];
  if (skipped.length > 0) lines.push("", "Skipped:", ...skipped.map((line) => `- ${line}`));
  lines.push("", "Still to do:", ...(todo.length > 0 ? todo.map((line) => `- ${line}`) : ["- Nothing."]));
  lines.push("", "When you share this repo:", ...sharing.map((line) => `- ${line}`));
  return { detected, lines };
}
