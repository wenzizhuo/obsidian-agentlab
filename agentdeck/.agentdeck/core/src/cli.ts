#!/usr/bin/env node
import { diagnostics } from "./core/installation.js";
import { isDeckLang, resolveDeckLang } from "./core/i18n.js";

import { auditUntrackedChanges, formatAuditUntrackedReport } from "./core/audit.js";
import { captureRollbackAnchor, rollbackFilePath, rollbackRoot } from "./core/worktrees.js";
import { formatRollbackReport, runRollback } from "./core/rollback.js";
import {
  backfillTelemetryHistory,
  computeRoutingTelemetry,
  formatTelemetryBackfillReport,
  formatTelemetryTable,
} from "./core/telemetry.js";
import { ensureGraphConfig } from "./core/graph.js";
import { initProject, upsertSubHub } from "./core/project-init.js";
import { SUB_HUB_STATUSES, type SubHubStatus } from "./core/status-contract.js";
import { refreshWorkbench } from "./core/workbench.js";
import { formatPrivacyAuditReport, runPrivacyAudit } from "./core/privacy-audit.js";
import { runtimeIssues } from "./core/tasks.js";
import { runCommandCli } from "./cli/command-cli.js";
import { relativeContextPath } from "./core/context.js";
import { rebuildObsidianTaskNotes, rebuildTaskIndexFromCards, syncObsidianTaskNote } from "./core/task-notes.js";
import { getAgentAdapter } from "./adapters/adapter.js";
import { delegateTask, getTask, reassignTask } from "./core/tasks.js";
import { taskHistory } from "./core/history.js";
import { resumeTask } from "./core/resume.js";
import { taskVault } from "./core/task-codes.js";
import {
  cancelLaterEntry,
  formatLaterList,
  listLaterEntries,
  runLaterEntry,
  scheduleLater,
  waitLaterEntry,
} from "./core/later.js";
import { loadAgentRegistry } from "./adapters/adapter.js";
import { checkQuota } from "./core/quota.js";
import { runAgent } from "./core/runner.js";
import { packageRoot, setupProject } from "./core/setup.js";
import { uninstallProject } from "./core/uninstall.js";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DEFAULT_DASHBOARD_PORT, startDashboard } from "./dashboard/server.js";
import { getAgentDeckPaths } from "./core/database.js";
import { DEFAULT_REMOTE_HOST, DEFAULT_REMOTE_PORT, type RemoteMcpMode } from "./mcp/remote-config.js";
import { hashSecretScrypt } from "./mcp/remote-oauth.js";
import { startRemoteMcpServer } from "./mcp/remote-server.js";

function usage(): string {
  return [
    "Deck Core",
    "",
    "Usage:",
    "  agentdeck init [--lang <en|zh>] [--client codex|claude|antigravity] [--global|--no-global] [--project-root <dir>] [--workspace <dir>] [--state-dir <dir>]",
    "  agentdeck mcp [--project-root <dir>] [--workspace <dir>] [--state-dir <dir>]",
    "  agentdeck remote-mcp [--host <ip>] [--port <n>] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--log-file <file>] [--pid-file <file>] [--config <file>]",
    "  agentdeck remote-oauth init-admin [--password <pw> | --password-env <VAR> | --generate] [--write] [--config <file>] [--project-root <dir>] [--state-dir <dir>]",
    "  agentdeck remote-oauth add-client --client-id <id> --agent-id <agent> [--scopes readonly,review,brain,orchestrate] [--redirect-uri <uri> ...] [--clients-file <file>] [--project-root <dir>] [--state-dir <dir>]",
    "  agentdeck dashboard [--port <n>] [--project-root <dir>] [--open]",
    "  agentdeck run <agent> <prompt> [--workspace <dir>] [--project-root <dir>]",
    "  agentdeck command <stage|list|update> ...",
    "  agentdeck tasks history <ref> [--search <text>] [--artifacts]",
    "  agentdeck tasks resume <id|code|card> [--start [--review] [--takeover] [--agent <agent>] [--session-id <id>] [--model <model>] [--effort <effort>]] [--project-root <dir>] [--obsidian-dir <dir>]",
    "  agentdeck tasks status <id|code|card> [--project-root <dir>] [--obsidian-dir <dir>]",
    "  agentdeck tasks audit [--project-root <dir>]",
    "  agentdeck tasks delegate <agent> <prompt> [--tier <fast|balanced|strong|auto|default>] [--request-id <key>] [--scope <path,glob,...>] [--model <id>] [--override-allowance <reason>] [--parent <id|code|card>] [--no-card|--standalone-card] [--code .0|ad-ex.1] [--project <name>] [--workspace <dir>] [--project-root <dir>] [--obsidian-dir <dir>]",
    "  agentdeck tasks reassign <id|code|card> [<agent>] [--model <id>] [--override-allowance <reason>] [--project-root <dir>] [--obsidian-dir <dir>]",
    "  agentdeck tasks rebuild-notes [--task <id|code|card>] [--project-root <dir>] [--obsidian-dir <dir>]",
    "  agentdeck tasks reindex [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck audit-untracked [--project-root <dir>] [--workspace <dir>] [--obsidian-dir <dir>] [--json] [--warn-only]",
    "  agentdeck agents [--agent <name>] [--project-root <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck audit-privacy [--root <dir>] [--scope auto|git|release] [--config <file>] [--state-dir <dir>] [--json]",
    "  agentdeck rollback <ref> [--round <N>] [--dry-run | --apply] [--prune-new] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck telemetry [--backfill] [--days 30] [--project <name>] [--agent <name>] [--min-samples <n>] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck workbench refresh [--hub-project <name> ...] [--sync-graph] [--force-graph] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck project init <name> [--code <code>] [--workspace <dir>] [--alias <alias> ...] [--goal <text>] [--notes <text>] [--lang <en|zh>] [--routing-file <file>] [--sync-graph] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    "  agentdeck project sub-hub [--ref <card>|--title <title>] [--project <name>] [--parent <card>] [--status active|archived] [--goal <text>] [--notes <text>] [--code <code>] [--workspace <dir>] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>]",
    "  agentdeck graph sync [--force] [--project-root <dir>] [--obsidian-dir <dir>] [--state-dir <dir>] [--json]",
    '  agentdeck later ["prompt"] (--in 2h | --at 16:30 | --when-reset) [--background] [--session <id>]',
    "  agentdeck later list | cancel <id>",
    "  agentdeck doctor",
    "  agentdeck uninstall [--global]",
    "  agentdeck --version",
    "",
    "Commands:",
    "  init       Initialize local files. --client selects one CLI. --global also grants shared permissions.",
    "             Also connects Codex and Antigravity in your global agent settings;",
    "             --no-global configures detected project integrations without global changes.",
    "  mcp        Start the Deck Core MCP server on stdio (agent CLIs launch this).",
    `  remote-mcp Start the stateless read-only Streamable HTTP MCP server (default ${DEFAULT_REMOTE_HOST}:${DEFAULT_REMOTE_PORT}).`,
    `  dashboard  Serve the live office dashboard on this computer (default port ${DEFAULT_DASHBOARD_PORT}).`,
    "  run        Ask one configured agent to do a task and wait for its answer.",
    "  later      Continue this project's latest Claude chat at a set time, e.g. after your limit",
    "             resets. Opens a terminal window; --background runs it without one.",
    "  uninstall  Remove Deck Core from this project. --global also removes the Codex and",
    "             Antigravity settings that all your projects share.",
  ].join("\n");
}

function consumeBooleanFlag(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function consumeFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0) {
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value.`);
    args.splice(index, 2);
    return value;
  }
  const prefix = `${flag}=`;
  const eqIndex = args.findIndex((arg) => arg.startsWith(prefix));
  if (eqIndex >= 0) {
    const value = args[eqIndex]!.slice(prefix.length);
    if (!value) throw new Error(`${flag} needs a value.`);
    args.splice(eqIndex, 1);
    return value;
  }
  return undefined;
}

function consumeAllFlags(args: string[], flag: string): string[] {
  const values: string[] = [];
  let val: string | undefined;
  while ((val = consumeFlag(args, flag)) !== undefined) {
    values.push(val);
  }
  return values;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

const DEFAULT_GOOGLE_OAUTH_REDIRECT_URIS = [
  "https://oauth-redirect.googleusercontent.com/r/*",
  "https://oauth-redirect.googleusercontent.com/a/*",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/*",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/*",
  "https://oauth-redirect-test.googleusercontent.com/r/*",
  "https://oauth-redirect-test.googleusercontent.com/a/*",
];

/** Open a URL in the default browser without involving a shell. */
function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "win32"
      ? ["explorer.exe", [url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false, windowsHide: true });
  child.on("error", () => console.log(`Open ${url} in your browser.`));
  child.unref();
}

/** `agentdeck later …`: schedule, list or cancel a timed continuation. */
async function runLater(extra: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const [sub, id] = extra;
  // Internal: the hidden waiting process, and the command a new terminal window runs.
  if (sub === "wait" && id && extra.length === 2) return waitLaterEntry(id, { projectRoot });
  if (sub === "run" && id && extra.length === 2) return runLaterEntry(projectRoot, id);
  if (sub === "list" && extra.length === 1) {
    console.log(formatLaterList(listLaterEntries(projectRoot)).join("\n"));
    return;
  }
  if (sub === "cancel" && extra.length === 2) {
    const { cancelled } = cancelLaterEntry(projectRoot, id!);
    console.log(`Cancelled ${cancelled.id}.`);
    return;
  }

  const valueFlags = ["--in", "--at", "--session"];
  const options: { in?: string; at?: string; session?: string } = {};
  const promptParts: string[] = [];
  let whenReset = false;
  let background = false;
  for (let index = 0; index < extra.length; index += 1) {
    const part = extra[index]!;
    if (valueFlags.includes(part)) {
      const value = extra[index + 1];
      if (value === undefined) throw new Error(`${part} needs a value.`);
      options[part.slice(2) as "in" | "at" | "session"] = value;
      index += 1;
    } else if (part === "--when-reset") whenReset = true;
    else if (part === "--background") background = true;
    else if (part.startsWith("--")) throw new Error(`Unknown option ${part}.\n\n${usage()}`);
    else promptParts.push(part);
  }
  const { confirmationLines } = scheduleLater({
    projectRoot,
    prompt: promptParts.join(" "),
    ...options,
    whenReset,
    background,
    quotaReport: whenReset ? checkQuota("claude", loadAgentRegistry(undefined, projectRoot).agents.claude?.usage, projectRoot) : undefined,
  });
  console.log(confirmationLines.join("\n"));
}

async function run(): Promise<void> {
  const [command, ...rawExtra] = process.argv.slice(2);
  const extra = [...rawExtra];
  if (command === "mcp") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const workspaceFlag = consumeFlag(extra, "--workspace");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    if (projectRootFlag) process.env.AGENTDECK_HUB_ROOT = resolve(projectRootFlag);
    if (workspaceFlag) process.env.AGENTDECK_WORKSPACE_ROOT = resolve(workspaceFlag);
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    if (obsidianFlag) process.env.AGENTDECK_OBSIDIAN_DIR = resolve(obsidianFlag);
    if (extra.length > 0) throw new Error(`Unknown options for mcp: ${extra.join(" ")}`);
    // The server module connects to stdio when loaded; stdout belongs to MCP.
    await import("./mcp/server.js");
    return;
  }

  if (command === "remote-mcp") {
    const hostFlag = consumeFlag(extra, "--host");
    const portFlag = consumeFlag(extra, "--port");
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const logFileFlag = consumeFlag(extra, "--log-file");
    const pidFileFlag = consumeFlag(extra, "--pid-file");
    const configFlag = consumeFlag(extra, "--config");
    if (extra.length > 0) throw new Error(`Unknown options for remote-mcp: ${extra.join(" ")}`);
    const port = portFlag !== undefined ? Number(portFlag) : undefined;
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : resolve(process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const resolvedStateDir = stateDirFlag ? resolve(stateDirFlag) : process.env.AGENTDECK_STATE_DIR;
    const defaultPidFile = join(getAgentDeckPaths(resolvedProjectRoot, resolvedStateDir).agentDeckDir, "remote-mcp.pid");
    const remote = await startRemoteMcpServer({
      host: hostFlag,
      port,
      projectRoot: resolvedProjectRoot,
      obsidianDir: obsidianFlag ? resolve(obsidianFlag) : undefined,
      stateDir: resolvedStateDir,
      logFile: logFileFlag ? resolve(logFileFlag) : undefined,
      pidFile: pidFileFlag ? resolve(pidFileFlag) : (process.env.AGENTDECK_REMOTE_PID_FILE ? resolve(process.env.AGENTDECK_REMOTE_PID_FILE) : defaultPidFile),
      configPath: configFlag ? resolve(configFlag) : undefined,
    });
    if (!remote.logFile) {
      const endpointHint = remote.auth === "oauth2"
        ? `${remote.publicUrl ?? remote.baseUrl}/mcp`
        : `${remote.baseUrl}/mcp/<AGENTDECK_REMOTE_SECRET>`;
      console.log(
        `Deck Core Remote MCP listening on ${endpointHint} ` +
          `(auth=${remote.auth}, mode=${remote.mode}, agent=${remote.agent}). Press Ctrl+C to stop.`,
      );
    }
    await new Promise<void>((resolvePromise) => {
      process.once("SIGINT", () => resolvePromise());
      process.once("SIGTERM", () => resolvePromise());
    });
    await remote.close();
    return;
  }

  if (command === "remote-oauth") {
    const sub = extra[0];
    const rest = extra.slice(1);
    const projectRootFlag = consumeFlag(rest, "--project-root");
    const stateDirFlag = consumeFlag(rest, "--state-dir");
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : resolve(process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const resolvedStateDir = stateDirFlag ? resolve(stateDirFlag) : process.env.AGENTDECK_STATE_DIR;
    const agentDeckDir = getAgentDeckPaths(resolvedProjectRoot, resolvedStateDir).agentDeckDir;

    if (sub === "init-admin") {
      const passwordFlag = consumeFlag(rest, "--password");
      const passwordEnvFlag = consumeFlag(rest, "--password-env");
      const configFlag = consumeFlag(rest, "--config");
      const generate = rest.includes("--generate");
      const write = rest.includes("--write");
      const unknown = rest.filter((flag) => flag !== "--generate" && flag !== "--write");
      if (unknown.length > 0) throw new Error(`Unknown options for remote-oauth init-admin: ${unknown.join(" ")}`);

      let password = passwordFlag ?? (passwordEnvFlag ? process.env[passwordEnvFlag] : undefined);
      let generated = false;
      if (!password && generate) {
        password = randomBytes(18).toString("base64url");
        generated = true;
      }
      if (!password && !process.stdin.isTTY) {
        password = readFileSync(0, "utf8").trim();
      }
      if (!password || password.length < 12) {
        throw new Error("Admin password must be at least 12 characters. Pass --password, --password-env <VAR>, or --generate.");
      }

      const hash = hashSecretScrypt(password);
      const configPath = resolve(configFlag ?? join(agentDeckDir, "remote-mcp.local.json"));
      if (write) {
        const current = existsSync(configPath)
          ? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>)
          : {};
        current.adminPasswordHash = hash;
        if (!current.auth) current.auth = "oauth2";
        atomicWriteJson(configPath, current);
      }
      console.log(JSON.stringify({
        adminPasswordHash: hash,
        ...(generated ? { generatedPassword: password } : {}),
        ...(write ? { writtenTo: configPath } : {}),
      }, null, 2));
      return;
    }

    if (sub === "add-client") {
      const clientId = consumeFlag(rest, "--client-id")?.trim();
      const agentId = consumeFlag(rest, "--agent-id")?.trim();
      const scopesRaw = consumeFlag(rest, "--scopes") ?? "readonly,review";
      const clientSecretFlag = consumeFlag(rest, "--client-secret");
      const clientsFileFlag = consumeFlag(rest, "--clients-file");
      const redirectUris = consumeAllFlags(rest, "--redirect-uri");
      if (rest.length > 0) throw new Error(`Unknown options for remote-oauth add-client: ${rest.join(" ")}`);
      if (!clientId || !agentId) {
        throw new Error("remote-oauth add-client requires --client-id <id> and --agent-id <agentId>.");
      }
      const scopes = scopesRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) as RemoteMcpMode[];
      if (scopes.length === 0 || scopes.some((s) => s !== "readonly" && s !== "review" && s !== "brain" && s !== "orchestrate")) {
        throw new Error(`Invalid scopes "${scopesRaw}". Expected comma-separated readonly,review,brain,orchestrate.`);
      }

      const clientSecret = clientSecretFlag?.trim() || `sh_cs_${randomBytes(24).toString("base64url")}`;
      const clientSecretHash = hashSecretScrypt(clientSecret);
      const clientsPath = resolve(clientsFileFlag ?? join(agentDeckDir, "remote-oauth-clients.local.json"));
      const existingDoc = existsSync(clientsPath)
        ? (JSON.parse(readFileSync(clientsPath, "utf8")) as { clients?: Array<Record<string, unknown>> })
        : { clients: [] };
      const clients = Array.isArray(existingDoc.clients) ? [...existingDoc.clients] : [];
      const entry = {
        clientId,
        clientSecretHash,
        agentId,
        scopes: [...new Set(scopes)],
        redirectUris: redirectUris.length > 0 ? [...new Set(redirectUris)] : DEFAULT_GOOGLE_OAUTH_REDIRECT_URIS,
      };
      const existingIdx = clients.findIndex((c) => c && c.clientId === clientId);
      if (existingIdx >= 0) clients[existingIdx] = entry;
      else clients.push(entry);
      atomicWriteJson(clientsPath, { clients });

      console.log(JSON.stringify({
        clientId: entry.clientId,
        clientSecret,
        agentId: entry.agentId,
        scopes: entry.scopes,
        redirectUris: entry.redirectUris,
        writtenTo: clientsPath,
      }, null, 2));
      return;
    }

    throw new Error("Choose remote-oauth init-admin or remote-oauth add-client.");
  }

  if (command === "dashboard") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    const portIndex = extra.indexOf("--port");
    const port = portIndex >= 0 ? Number(extra[portIndex + 1]) : DEFAULT_DASHBOARD_PORT;
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error("--port needs a number between 0 and 65535.");
    }
    const dashboard = await startDashboard({
      projectRoot: projectRootFlag ? resolve(projectRootFlag) : process.cwd(),
      port,
    });
    console.log(`Deck Core dashboard: ${dashboard.url}`);
    console.log("Only reachable from this computer. Press Ctrl+C to stop.");
    if (extra.includes("--open")) openInBrowser(dashboard.url);
    await new Promise<void>((resolvePromise) => {
      process.once("SIGINT", () => resolvePromise());
      process.once("SIGTERM", () => resolvePromise());
    });
    await dashboard.close();
    return;
  }

  if (command === "run") {
    const workspaceFlag = consumeFlag(extra, "--workspace");
    const projectRootFlag = consumeFlag(extra, "--project-root");
    if (projectRootFlag) process.env.AGENTDECK_HUB_ROOT = resolve(projectRootFlag);
    const [agent, ...promptParts] = extra;
    const prompt = promptParts.join(" ").trim();
    if (!agent || !prompt) {
      throw new Error("run needs an agent name and a prompt.");
    }
    const targetCwd = workspaceFlag ? resolve(workspaceFlag) : process.cwd();
    const result = await runAgent({ agent, prompt, projectRoot: targetCwd });
    console.log(result.finalMessage);
    console.log(`Session: ${result.sessionId}`);
    console.log(`Log: ${relativeContextPath(result.logPath, targetCwd)}`);
    return;
  }

  if (command === "--version" || command === "-v" || command === "version") {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };
    console.log(manifest.version);
    return;
  }

  if (command === "command" || command === "commands") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    if (obsidianFlag) process.env.AGENTDECK_OBSIDIAN_DIR = resolve(obsidianFlag);
    const projectRoot = projectRootFlag
      ? resolve(projectRootFlag)
      : process.env.AGENTDECK_HUB_ROOT
        ? resolve(process.env.AGENTDECK_HUB_ROOT)
        : process.cwd();
    await runCommandCli(extra, {
      projectRoot,
      onChanged: (taskId) => {
        try {
          syncObsidianTaskNote(taskId, projectRoot, taskVault(projectRoot));
        } catch (error) {
          console.error(
            `Deck Core warning: failed to refresh Obsidian task mirror for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    });
    return;
  }

  if (command === "tasks") {
    const action = extra[0];
    const rest = extra.slice(1);
    const projectRootFlag = consumeFlag(rest, "--project-root");
    const stateDirFlag = consumeFlag(rest, "--state-dir");
    const obsidianFlag = consumeFlag(rest, "--obsidian-dir");
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    const projectRoot = projectRootFlag
      ? resolve(projectRootFlag)
      : process.env.AGENTDECK_HUB_ROOT
        ? resolve(process.env.AGENTDECK_HUB_ROOT)
        : process.cwd();
    const vault = obsidianFlag ? resolve(obsidianFlag) : taskVault(projectRoot);
    if (vault) process.env.AGENTDECK_OBSIDIAN_DIR = vault;
    const model = action === "delegate" || action === "reassign" ? consumeFlag(rest, "--model") : undefined;
    const allowanceOverrideReason = action === "delegate" || action === "reassign"
      ? consumeFlag(rest, "--override-allowance")
      : undefined;
    const overrideAllowance = allowanceOverrideReason !== undefined ? true : undefined;
    const callerAgent = process.env.AGENTDECK_AGENT || "cli";
    if (action === "audit" && !rest.length) {
      console.log(JSON.stringify(runtimeIssues(projectRoot)));
    } else if (action === "rebuild-notes") {
      const written = rebuildObsidianTaskNotes(projectRoot, { taskId: consumeFlag(rest, "--task") });
      console.log(written.length > 0 ? written.join("\n") : "No Obsidian mirror notes written (set --obsidian-dir or AGENTDECK_OBSIDIAN_DIR).");
    } else if (action === "reindex") {
      const asJson = consumeBooleanFlag(rest, "--json");
      if (rest.length > 0) throw new Error(`Unknown tasks reindex argument: ${rest[0]}`);
      const summary = rebuildTaskIndexFromCards(projectRoot, vault, stateDirFlag ? resolve(stateDirFlag) : undefined);
      if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`Tasks reindex: scanned=${summary.scanned} inserted=${summary.inserted} updated=${summary.updated} skipped=${summary.skipped}`);
      }
    } else if (action === "history") {
      const query = consumeFlag(rest, "--search");
      const artifacts = consumeBooleanFlag(rest,"--artifacts");
      if (rest.length !== 1) throw new Error("Expected a task reference");
      console.log(taskHistory(rest[0]!,projectRoot,query,artifacts));
    } else if (action === "resume") {
      const start = consumeBooleanFlag(rest, "--start");
      const flags: string[] = [];
      if (start) {
        if (stateDirFlag || obsidianFlag) throw new Error("Start requires the local hub state and vault");
        for (const flag of ["--agent", "--session-id", "--model", "--effort"]) {
          const value = consumeFlag(rest, flag);
          if (value) flags.push(flag, value);
        }
        if (consumeBooleanFlag(rest, "--takeover")) flags.push("--takeover");
        if (consumeBooleanFlag(rest, "--review")) flags.push("--kind", "review");
      }
      if (rest.length !== 1) throw new Error("Expected one task reference. Execution flags require --start.");
      const view = resumeTask(rest[0]!, projectRoot);
      if (!start) {
        console.log(JSON.stringify(view));
      } else {
        // Delegate to the same locked writer as handoff, including identity and alias resolution.
        const script = fileURLToPath(new URL("../../agent_dispatch.py", import.meta.url));
        const result = spawnSync(process.env.AGENTDECK_PYTHON || (process.platform === "win32" ? "python" : "python3"),
          ["-B", "-X", "utf8", script, "execution", "--event", "start", "--resume-start",
           "--task-dir", view.card, ...flags], {
            cwd: projectRoot, windowsHide: true, shell: false, encoding: "utf8",
            env: { ...process.env, AGENTDECK_HUB_ROOT: projectRoot },
          });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(result.stderr.trim() || "Execution start failed");
        const execution = JSON.parse(result.stdout.trim());
        console.log(JSON.stringify({ ...resumeTask(view.card, projectRoot), execution }));
      }
    } else if (action === "status" && rest.length === 1) {
      console.log(JSON.stringify(getTask(rest[0]!, projectRoot), null, 2));
    } else if (action === "delegate") {
      const parent = consumeFlag(rest, "--parent");
      const requestId = consumeFlag(rest, "--request-id");
      const tier = consumeFlag(rest, "--tier");
      if (tier !== undefined && tier !== "fast" && tier !== "balanced" && tier !== "strong" &&
          tier !== "default" && tier !== "auto") throw new Error("Invalid tier");
      if (rest.includes("--service-tier") || rest.includes("--reasoning-effort"))
        throw new Error("Use a configured worker tier. Direct Codex flags require Python run.");
      const noCard = consumeBooleanFlag(rest, "--no-card") || undefined;
      const standaloneCard = consumeBooleanFlag(rest, "--standalone-card") || undefined;
      const code = consumeFlag(rest, "--code");
      const title = consumeFlag(rest, "--title");
      const projectName = consumeFlag(rest, "--project");
      const permission = consumeFlag(rest, "--permission");
      const workspace = consumeFlag(rest, "--workspace");
      const scope = consumeFlag(rest, "--scope")?.split(",").map(path => path.trim());
      if (scope?.some(path => !path)) throw new Error("--scope requires non-empty comma-separated paths or globs.");
      const [agent, ...promptParts] = rest;
      const prompt = promptParts.join(" ").trim();
      if (!agent || !prompt) throw new Error("tasks delegate needs an agent name and a prompt.");
      if (permission !== undefined && permission !== "read-only" && permission !== "workspace-write") {
        throw new Error("Choose --permission read-only or workspace-write.");
      }
      const adapter = getAgentAdapter(agent, loadAgentRegistry(undefined, projectRoot, stateDirFlag));
      const fallbackWorkspace =
        adapter.sessionWorkspace && existsSync(adapter.sessionWorkspace)
          ? resolve(adapter.sessionWorkspace)
          : projectRoot;
      const sourceRoot = workspace ? resolve(workspace) : fallbackWorkspace;
      if (!existsSync(sourceRoot)) throw new Error(`Target workspace does not exist: "${sourceRoot}".`);
      console.log(JSON.stringify(delegateTask({
        agent, prompt, projectRoot, sourceRoot, parent, requestId, tier, code, title, permission, scope, projectName, noCard, standaloneCard,
        model, overrideAllowance, allowanceOverrideReason, callerAgent,
      }), null, 2));
    } else if (action === "reassign" && rest.length >= 1 && rest.length <= 2) {
      const [taskId, agent] = rest;
      console.log(JSON.stringify(await reassignTask(taskId!, {
        projectRoot, agent, model, overrideAllowance, allowanceOverrideReason, callerAgent,
      }), null, 2));
    } else {
      throw new Error("Choose tasks status, tasks delegate, tasks reassign, or tasks rebuild-notes.");
    }
    return;
  }

  if (command === "agents") {
    const agent = consumeFlag(extra, "--agent");
    const projectRoot = resolve(consumeFlag(extra, "--project-root") ?? process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const stateDir = consumeFlag(extra, "--state-dir");
    const asJson = extra.includes("--json");
    if (extra.some(flag => flag !== "--json")) throw new Error("Invalid arguments for agents.");
    const registry = loadAgentRegistry(undefined, projectRoot, stateDir);
    const names = agent ? [agent] : Object.keys(registry.agents).sort();
    const agents = names.map(name => {
      const adapter = getAgentAdapter(name, registry);
      return { name, command: adapter.command, output: adapter.output, modelDefaults: adapter.modelDefaults,
        tiers: adapter.tiers, modelAliases: adapter.modelAliases,
        capabilities: { scopeArgs: !!adapter.scope, permissionEnv: !!adapter.permissionEnv,
          modelEnv: !!adapter.modelEnv, modelFlags: !!adapter.modelFlags, sessionWorkspace: !!adapter.sessionWorkspace } };
    });
    if (asJson) console.log(JSON.stringify(agents, null, 2));
    else for (const { name, command, modelDefaults, tiers } of agents) {
      console.log([name, command, modelDefaults?.model, ...Object.entries(tiers ?? {})
        .flatMap(([tier, settings]) => settings.model ? [tier + "=" + settings.model] : [])].filter(Boolean).join("\t"));
    }
    return;
  }

  if (command === "audit-privacy") {
    const rootFlag = consumeFlag(extra, "--root");
    const scopeFlag = consumeFlag(extra, "--scope");
    const configFlag = consumeFlag(extra, "--config");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    const asJson = extra.includes("--json");
    const unknown = extra.filter((flag) => flag !== "--json");
    if (unknown.length > 0) throw new Error(`Unknown options for audit-privacy: ${unknown.join(" ")}`);
    if (scopeFlag && scopeFlag !== "auto" && scopeFlag !== "git" && scopeFlag !== "release") {
      throw new Error(`Invalid --scope "${scopeFlag}": expected auto, git, or release.`);
    }
    const result = runPrivacyAudit({
      root: resolve(process.env.INIT_CWD || process.cwd(), rootFlag ?? "."),
      scope: (scopeFlag as "auto" | "git" | "release" | undefined) ?? "auto",
      configPath: configFlag,
      stateDir: stateDirFlag ? resolve(stateDirFlag) : undefined,
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else console.log(formatPrivacyAuditReport(result));
    if (!result.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "audit-untracked") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const workspaceFlag = consumeFlag(extra, "--workspace");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
    const asJson = extra.includes("--json");
    const warnOnly = extra.includes("--warn-only");
    const unknown = extra.filter((flag) => flag !== "--json" && flag !== "--warn-only");
    if (unknown.length > 0) throw new Error(`Unknown options for audit-untracked: ${unknown.join(" ")}`);
    const resolvedProjectRoot = projectRootFlag
      ? resolve(projectRootFlag)
      : process.env.AGENTDECK_HUB_ROOT
        ? resolve(process.env.AGENTDECK_HUB_ROOT)
        : process.cwd();
    const resolvedWorkspace = workspaceFlag
      ? resolve(workspaceFlag)
      : process.env.AGENTDECK_WORKSPACE_ROOT
        ? resolve(process.env.AGENTDECK_WORKSPACE_ROOT)
        : resolvedProjectRoot;
    const result = auditUntrackedChanges({
      projectRoot: resolvedProjectRoot,
      workspaceRoot: resolvedWorkspace,
      obsidianDir: obsidianFlag ? resolve(obsidianFlag) : taskVault(resolvedProjectRoot),
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else console.log(formatAuditUntrackedReport(result));
    if (result.requiresCard && result.policyMode === "enforce" && !warnOnly) {
      process.exitCode = 1;
    }
    return;
  }

  // The Python dispatcher uses the same capture implementation as delegated Core tasks.
  if (command === "_capture-rollback-anchor") {
    const input = JSON.parse(readFileSync(0, "utf8")) as Parameters<typeof captureRollbackAnchor>[0];
    if (extra.length || !input.rawDir || !Number.isSafeInteger(input.round) || input.round < 1 ||
        typeof input.taskId !== "string" || !input.taskId.trim()) {
      throw new Error("Invalid rollback anchor input.");
    }
    const root = rollbackRoot(input.hubRoot);
    const rawDir = rollbackFilePath(root, relative(root, resolve(input.rawDir)).replaceAll("\\", "/"));
    console.log(JSON.stringify(captureRollbackAnchor({ ...input, hubRoot: root, rawDir }) ?? null));
    return;
  }

  if (command === "rollback") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const roundFlag = consumeFlag(extra, "--round");
    const round = roundFlag === undefined ? undefined : Number(roundFlag);
    if (roundFlag !== undefined && (!/^[1-9][0-9]*$/.test(roundFlag) || !Number.isSafeInteger(round))) {
      throw new Error("--round must be a positive whole number.");
    }
    const apply = extra.includes("--apply");
    const dryRun = extra.includes("--dry-run");
    const pruneNew = extra.includes("--prune-new");
    const asJson = extra.includes("--json");
    if (apply && dryRun) {
      throw new Error("Cannot combine --apply and --dry-run.");
    }
    const positional = extra.filter((arg) => !arg.startsWith("--"));
    const unknown = extra.filter(
      (arg) => arg.startsWith("--") && !["--apply", "--dry-run", "--prune-new", "--json"].includes(arg),
    );
    if (positional.length !== 1 || unknown.length > 0) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const resolvedProjectRoot = resolve(projectRootFlag ?? process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const result = runRollback({
      ref: positional[0]!,
      projectRoot: resolvedProjectRoot,
      obsidianDir: obsidianFlag ? resolve(obsidianFlag) : taskVault(resolvedProjectRoot),
      stateDir: stateDirFlag ? resolve(stateDirFlag) : undefined,
      round,
      apply,
      pruneNew,
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else console.log(formatRollbackReport(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === "workbench") {
    const sub = extra.shift();
    if (sub !== "refresh") {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const onlyHubProjects = new Set<string>();
    while (extra.includes("--hub-project")) {
      const name = consumeFlag(extra, "--hub-project");
      if (!name?.trim()) throw new Error("--hub-project requires a project name.");
      onlyHubProjects.add(name.trim());
    }
    const asJson = extra.includes("--json");
    const syncGraph = extra.includes("--sync-graph") || extra.includes("--force-graph");
    const forceGraph = extra.includes("--force-graph");
    const unknown = extra.filter((flag) => flag !== "--json" && flag !== "--sync-graph" && flag !== "--force-graph");
    if (unknown.length > 0) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : process.cwd();
    const resolvedObsidian = obsidianFlag ? resolve(obsidianFlag) : (taskVault(resolvedProjectRoot) ?? resolvedProjectRoot);
    const resolvedStateDir = stateDirFlag ? resolve(stateDirFlag) : undefined;
    const result = refreshWorkbench(resolvedProjectRoot, resolvedObsidian, resolvedStateDir,
      undefined, onlyHubProjects.size ? onlyHubProjects : undefined, true);
    const graphResult = syncGraph ? ensureGraphConfig(resolvedObsidian, { force: forceGraph, stateDir: resolvedStateDir }) : undefined;
    if (asJson) {
      console.log(JSON.stringify(graphResult ? { ...result, graph: graphResult } : result, null, 2));
    } else {
      const suffix = graphResult ? ` graph=${graphResult.reason}(updated=${String(graphResult.updated)})` : "";
      console.log(`Workbench refresh: updated=${String(result.updated)} hubsUpdated=${String(result.hubsUpdated ?? 0)}${suffix}`);
    }
    return;
  }

  if (command === "project") {
    const sub = extra.shift();
    if (sub === "sub-hub") {
      const projectRoot = resolve(consumeFlag(extra, "--project-root") ?? process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
      const obsidianDir = resolve(consumeFlag(extra, "--obsidian-dir") ?? taskVault(projectRoot) ?? projectRoot);
      const stateDir = consumeFlag(extra, "--state-dir");
      const ref = consumeFlag(extra, "--ref");
      const project = consumeFlag(extra, "--project");
      const parent = consumeFlag(extra, "--parent");
      const workspace = consumeFlag(extra, "--workspace");
      const code = consumeFlag(extra, "--code");
      const title = consumeFlag(extra, "--title");
      const status = consumeFlag(extra, "--status") as SubHubStatus | undefined;
      const goal = consumeFlag(extra, "--goal");
      const notes = consumeFlag(extra, "--notes");
      if (extra.length) throw new Error("Unknown project sub-hub arguments: " + extra.join(" "));
      if (status && !SUB_HUB_STATUSES.has(status)) throw new Error("sub_hub status must be active or archived.");
      console.log(JSON.stringify(upsertSubHub({
        projectRoot, obsidianDir, stateDir, ref, project, workspace, parent, code, title, status, goal, notes,
      }), null, 2));
      return;
    }
    if (sub !== "init") {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const codeFlag = consumeFlag(extra, "--code");
    const workspaceFlag = consumeFlag(extra, "--workspace");
    const aliasFlags = consumeAllFlags(extra, "--alias");
    const goalFlag = consumeFlag(extra, "--goal");
    const notesFlag = consumeFlag(extra, "--notes");
    const langFlag = consumeFlag(extra, "--lang");
    if (langFlag !== undefined && !isDeckLang(langFlag)) throw new Error("--lang must be en or zh.");
    const routingFileFlag = consumeFlag(extra, "--routing-file");
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const syncGraph = extra.includes("--sync-graph");
    const asJson = extra.includes("--json");
    const positional = extra.filter((arg) => !arg.startsWith("--"));
    const unknown = extra.filter((arg) => arg.startsWith("--") && arg !== "--sync-graph" && arg !== "--json");
    if (positional.length !== 1 || unknown.length > 0) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : resolve(process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const resolvedObsidian = obsidianFlag ? resolve(obsidianFlag) : undefined;
    const resolvedStateDir = stateDirFlag ? resolve(stateDirFlag) : undefined;
    const result = initProject({
      name: positional[0]!,
      code: codeFlag,
      workspace: workspaceFlag,
      aliases: aliasFlags,
      goal: goalFlag,
      notes: notesFlag,
      lang: langFlag,
      routingFile: routingFileFlag,
      projectRoot: resolvedProjectRoot,
      obsidianDir: resolvedObsidian,
      stateDir: resolvedStateDir,
      syncGraph,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const action = result.hubCreated ? "created" : result.hubUpdated ? "updated" : "unchanged";
      const codeInfo = result.code ? ` code=${result.code}` : "";
      const routingInfo = result.routingUpdated ? ` routing=updated` : "";
      console.log(`Project init (${action}): ${result.relativeHubPath}${codeInfo}${routingInfo}`);
    }
    return;
  }

  if (command === "graph") {
    const sub = extra.shift();
    if (sub !== "sync") {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const force = extra.includes("--force");
    const asJson = extra.includes("--json");
    const unknown = extra.filter((flag) => flag !== "--force" && flag !== "--json");
    if (unknown.length > 0) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : process.cwd();
    const resolvedObsidian = obsidianFlag ? resolve(obsidianFlag) : (taskVault(resolvedProjectRoot) ?? resolvedProjectRoot);
    const resolvedStateDir = stateDirFlag ? resolve(stateDirFlag) : undefined;
    const graphResult = ensureGraphConfig(resolvedObsidian, { force, stateDir: resolvedStateDir });
    const workbenchResult = refreshWorkbench(resolvedProjectRoot, resolvedObsidian, resolvedStateDir);
    const payload = { graph: graphResult, workbench: workbenchResult };
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `Graph sync: config=${graphResult.reason}(updated=${String(graphResult.updated)}) hubsUpdated=${String(workbenchResult.hubsUpdated ?? 0)} workbenchUpdated=${String(workbenchResult.updated)}`,
      );
    }
    return;
  }

  if (command === "telemetry") {
    const projectRootFlag = consumeFlag(extra, "--project-root");
    const obsidianFlag = consumeFlag(extra, "--obsidian-dir");
    const stateDirFlag = consumeFlag(extra, "--state-dir");
    const daysFlag = consumeFlag(extra, "--days");
    const projectFlag = consumeFlag(extra, "--project");
    const agentFlag = consumeFlag(extra, "--agent");
    const minSamplesFlag = consumeFlag(extra, "--min-samples");
    const doBackfill = extra.includes("--backfill");
    const asJson = extra.includes("--json");
    const unknown = extra.filter((flag) => flag !== "--json" && flag !== "--backfill");
    if (unknown.length > 0) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    const resolvedProjectRoot = projectRootFlag ? resolve(projectRootFlag) : process.cwd();
    const resolvedObsidian = obsidianFlag ? resolve(obsidianFlag) : taskVault(resolvedProjectRoot);
    if (doBackfill) {
      const backfillRes = backfillTelemetryHistory({
        projectRoot: resolvedProjectRoot,
        obsidianDir: resolvedObsidian,
        stateDir: stateDirFlag ? resolve(stateDirFlag) : undefined,
      });
      if (asJson) console.log(JSON.stringify(backfillRes, null, 2));
      else console.log(formatTelemetryBackfillReport(backfillRes));
      return;
    }
    const result = computeRoutingTelemetry({
      projectRoot: resolvedProjectRoot,
      obsidianDir: resolvedObsidian,
      stateDir: stateDirFlag ? resolve(stateDirFlag) : undefined,
      days: daysFlag ? Number.parseInt(daysFlag, 10) : undefined,
      project: projectFlag,
      agent: agentFlag,
      minSamples: minSamplesFlag ? Number.parseInt(minSamplesFlag, 10) : undefined,
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else console.log(formatTelemetryTable(result));
    return;
  }

  if (command === "later") {
    await runLater(extra);
    return;
  }

  if (command === "doctor") {
    if (extra.length) throw Error("Run doctor from the vault root without arguments.");
    const root = resolve(process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
    const report = diagnostics(root, process.env.AGENTDECK_STATE_DIR ?? join(root, ".agentdeck/state"),
      process.env.AGENTDECK_OBSIDIAN_DIR ?? root, join(packageRoot, "bin/agentdeck.mjs"));
    console.log(report.lines.join("\n"));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === "uninstall") {
    if (extra.some((flag) => flag !== "--global")) {
      console.log(usage());
      process.exitCode = 1;
      return;
    }
    console.log(uninstallProject({ projectRoot: process.cwd(), global: extra.includes("--global") }).join("\n"));
    return;
  }

  // Keep the explicit legacy opt-in flags. Bare init never changes client permissions.
  const projectRootFlag = consumeFlag(extra, "--project-root");
  const workspaceFlag = consumeFlag(extra, "--workspace");
  const stateDirFlag = consumeFlag(extra, "--state-dir");
  if (stateDirFlag) process.env.AGENTDECK_STATE_DIR = resolve(stateDirFlag);
  const langFlag = command === "init" ? consumeFlag(extra, "--lang") : undefined;
  if (langFlag !== undefined && !isDeckLang(langFlag)) throw new Error("--lang must be en or zh.");
  const selected = consumeFlag(extra, "--client");
  if (selected !== undefined && selected !== "codex" && selected !== "claude" && selected !== "antigravity")
    throw Error("Choose --client codex, claude or antigravity.");
  const global = extra.some(flag => ["--global", "--yes", "-y"].includes(flag));
  const localOnly = extra.includes("--no-global");
  if (localOnly && (global || selected === "codex")) throw Error("Conflicting global settings.");
  const initFlags = ["--global", "--no-global", "--yes", "-y"];
  if (command !== "init" || extra.some((flag) => !initFlags.includes(flag))) {
    console.log(usage());
    process.exitCode = command && command !== "help" && command !== "--help" ? 1 : 0;
    return;
  }

  const projectRoot = resolve(projectRootFlag ?? process.env.AGENTDECK_HUB_ROOT ?? process.cwd());
  const lang = resolveDeckLang({ lang: isDeckLang(langFlag) ? langFlag : undefined, projectRoot, stateDir: stateDirFlag, fallback: "en" });
  const report = setupProject({
    lang,
    projectRoot,
    targetWorkspace: workspaceFlag ? resolve(workspaceFlag) : undefined,
    stateDir: stateDirFlag ? resolve(stateDirFlag) : undefined,
    global,
    client: selected ?? (global || localOnly ? undefined : "local"),
  });
  console.log(report.lines.join("\n"));
  if (global || localOnly || selected) return;
  if (!existsSync(join(projectRoot, ".agentdeck/agent_dispatch.py")) && !existsSync(join(projectRoot, ".agentdeck/core"))) return;
  const result = diagnostics(projectRoot, stateDirFlag ?? process.env.AGENTDECK_STATE_DIR ?? join(projectRoot, ".agentdeck/state"),
    process.env.AGENTDECK_OBSIDIAN_DIR ?? projectRoot, join(packageRoot, "bin/agentdeck.mjs"), false);
  console.log(result.lines.join("\n"));
  if (!result.ok) process.exitCode = 1;
  else console.log((lang === "zh" ? "试建一张卡 " : "Try your first card ") +
    result.python + ' -B -X utf8 .agentdeck/agent_dispatch.py init --workspace . --title "' +
    (lang === "zh" ? "检查帮助页" : "Check help page") + '" --agent codex --status in_progress');
}

try {
  await run();
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  console.error(`Deck Core failed: ${message}`);
  if (code === "EPERM" || code === "EACCES") {
    console.error(`Deck Core cannot write in ${process.cwd()}. cd into your project folder and run it again.`);
  }
  process.exitCode = 1;
}
