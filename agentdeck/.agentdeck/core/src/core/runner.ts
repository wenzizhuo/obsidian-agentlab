import { randomUUID } from "node:crypto";
import { accessSync, constants, createWriteStream, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  buildAgentCommand,
  loadAgentRegistry,
  type AgentCommandOptions,
  type AgentRegistry,
  type CommandScope,
} from "../adapters/adapter.js";
import {
  parseAgentOutput,
  type AgentUsage,
} from "../adapters/result.js";
import { describeModel, type ModelSelection } from "./tiers.js";
import { getAgentDeckPaths } from "./database.js";

export interface RunAgentOptions extends AgentCommandOptions {
  agent: string;
  prompt: string;
  projectRoot?: string;
  /** Optional process working directory override (defaults to projectRoot). */
  cwd?: string;
  sessionId?: string;
  registry?: AgentRegistry;
  logPath?: string;
  env?: NodeJS.ProcessEnv;
  scope?: CommandScope;
  /** Explicit model or tier-mapped model and effort. Omitted uses the agent's own default. */
  model?: ModelSelection;
  onSpawn?: (processId: number | undefined) => void;
  onOutput?: (stdout: string) => void;
}

export interface AgentRunResult {
  agent: string;
  finalMessage: string;
  sessionId: string;
  usage: AgentUsage;
  model?: string;
  exitCode: number;
  signal: NodeJS.Signals | null;
  resumed: boolean;
  logPath: string;
  stdout: string;
  stderr: string;
  startedAt: string;
  finishedAt: string;
}

function defaultLogPath(projectRoot: string, agent: string): string {
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  return join(
    getAgentDeckPaths(projectRoot).agentDeckDir,
    "runs",
    `${timestamp}-${agent}-${randomUUID().slice(0, 8)}.log`,
  );
}

/**
 * Overlay extra variables on a base environment. Windows names are
 * case-insensitive (its PATH is usually stored as "Path"), so an extra
 * variable replaces any base variable whose name differs only in case.
 */
export function mergeEnvironment(
  base: NodeJS.ProcessEnv,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const [name, value] of Object.entries(extra)) {
    if (process.platform === "win32") {
      for (const existing of Object.keys(env)) {
        if (existing !== name && existing.toUpperCase() === name.toUpperCase()) delete env[existing];
      }
    }
    env[name] = value;
  }
  return env;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function* commandCandidates(command: string, env: NodeJS.ProcessEnv, cwd: string): Iterable<string> {
  const windows = process.platform === "win32";
  const key = (name: string) => windows
    ? Object.keys(env).find(key => key.toUpperCase() === name)
    : name;
  const extensionKey = key("PATHEXT");
  const supported = new Set([".com", ".exe", ".cmd", ".bat"]);
  const extensions = windows && !extname(command)
    ? (extensionKey ? env[extensionKey] || ".COM;.EXE;.CMD;.BAT" : ".COM;.EXE;.CMD;.BAT")
      .toLowerCase().split(";").filter(ext => supported.has(ext))
    : [""];
  if (isAbsolute(command) || command.includes("/") || (windows && command.includes("\\"))) {
    for (const extension of extensions) yield resolve(cwd, command + extension);
    return;
  }
  const pathKey = key("PATH");
  const directories = (pathKey ? env[pathKey] ?? "" : "").split(delimiter).filter(Boolean);
  for (const entry of directories) {
    const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    for (const extension of extensions) {
      yield resolve(cwd, directory, command + extension);
    }
  }
}

/** Find an installed CLI or its launcher, including an explicit filename. */
export function findOnPath(command: string, env = process.env): string | undefined {
  for (const candidate of commandCandidates(command, env, process.cwd())) {
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Find the real shell-free invocation, unwrapping npm's Windows launchers.
 * Unrecognized batch files are skipped because spawn cannot run them directly.
 */
export function findAgentExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): { command: string; prefixArgs: string[]; env?: NodeJS.ProcessEnv } | undefined {
  for (const candidate of commandCandidates(command, env, cwd)) {
    if (!isFile(candidate)) continue;
    const extension = extname(candidate).toLowerCase();
    if (process.platform !== "win32") {
      try {
        accessSync(candidate, constants.X_OK);
        return { command: candidate, prefixArgs: [] };
      } catch {
        continue;
      }
    }
    if (extension === ".exe" || extension === ".com") return { command: candidate, prefixArgs: [] };
    if (extension !== ".cmd" && extension !== ".bat") continue;

    const directory = dirname(candidate);
    let source: string;
    try {
      source = readFileSync(candidate, "utf8");
    } catch {
      continue;
    }
    // Electron-as-Node CLI launchers (e.g. DeepSeek Harness dsh.cmd) invoke an
    // .exe with fixed flags and an asar-packed entry script.
    const electronLaunch =
      /"(?:%dp0%|%~dp0)\\*([^"\r\n]+\.exe)"[ \t]+--expose-internals[ \t]+"(?:%dp0%|%~dp0)\\*([^"\r\n]+\.[cm]?js)"[ \t]+%\*/i.exec(
        source,
      );
    if (electronLaunch) {
      const exePath = resolve(directory, electronLaunch[1]!);
      const entryPath = resolve(directory, electronLaunch[2]!);
      if (isFile(exePath)) {
        const launchEnv: NodeJS.ProcessEnv = /ELECTRON_RUN_AS_NODE=1/i.test(source)
          ? { ELECTRON_RUN_AS_NODE: "1" }
          : {};
        return {
          command: exePath,
          prefixArgs: ["--expose-internals", entryPath],
          ...(Object.keys(launchEnv).length ? { env: launchEnv } : {}),
        };
      }
    }
    // Match the invocation, so the shim's check for a local node.exe is skipped.
    const executable = /"(?:%dp0%|%~dp0)\\*([^"\r\n]+\.exe)"[ \t]+%\*/i.exec(source)?.[1];
    if (executable && isFile(join(directory, executable))) {
      return { command: join(directory, executable), prefixArgs: [] };
    }
    // npm.cmd and npx.cmd may instead assign their entry points to *_CLI_JS.
    const script =
      /"(?:%dp0%|%~dp0)\\*([^"\r\n]+\.[cm]?js)"/i.exec(source)?.[1] ??
      /_CLI_JS=%~dp0\\+([^"%\r\n]+\.[cm]?js)/i.exec(source)?.[1];
    if (script && isFile(join(directory, script))) {
      const node = join(directory, "node.exe");
      return { command: isFile(node) ? node : process.execPath, prefixArgs: [join(directory, script)] };
    }
  }
  return undefined;
}

export function resolveAgentExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): { command: string; prefixArgs: string[]; env?: NodeJS.ProcessEnv } {
  const found = findAgentExecutable(command, env, cwd);
  if (!found) throw new Error("Agent executable " + JSON.stringify(command) + " is not available from " + cwd + ".");
  return found;
}

export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const cwd = options.cwd ?? projectRoot;
  const inherited = mergeEnvironment(process.env, options.env);
  const registry = options.registry ?? loadAgentRegistry(inherited.AGENTDECK_AGENTS_CONFIG, projectRoot, inherited.AGENTDECK_STATE_DIR);
  const command = buildAgentCommand(
    options.agent,
    options.prompt,
    options.sessionId,
    registry,
    options.scope,
    options.model,
    options,
  );
  const baseEnv = mergeEnvironment(mergeEnvironment(process.env, command.env), options.env);
  const executable = resolveAgentExecutable(command.command, baseEnv, cwd);
  const env = mergeEnvironment(baseEnv, executable.env);
  const logPath = options.logPath ?? defaultLogPath(projectRoot, options.agent);
  await mkdir(dirname(logPath), { recursive: true });

  const startedAt = new Date().toISOString();
  const log = createWriteStream(logPath, { encoding: "utf8", flags: "a" });
  log.write(`Deck Core run: ${options.agent}\nModel: ${describeModel(options.model)}\nStarted: ${startedAt}\n\n`);

  return await new Promise<AgentRunResult>((resolve, reject) => {
    const child = spawn(executable.command, [...executable.prefixArgs, ...command.args], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    options.onSpawn?.(child.pid);

    let stdout = "";
    let stderr = "";
    // A child that fails to start emits "error" and then "close": finish the
    // log exactly once, and drop output that arrives after it is closed.
    let finished = false;
    log.on("error", () => {});
    const record = (text: string) => {
      if (!log.writableEnded) log.write(text);
    };
    const finish = (text: string, then: () => void) => {
      if (finished) return;
      finished = true;
      log.end(text, then);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      record(`[stdout] ${chunk}`);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      record(`[stderr] ${chunk}`);
    });

    child.once("error", (error) => {
      finish(`\nRunner error: ${error.message}\n`, () => reject(error));
    });
    child.once("close", (exitCode, signal) => {
      const finishedAt = new Date().toISOString();
      const code = exitCode ?? 1;
      finish(`\nFinished: ${finishedAt}\nExit code: ${code}\n`, () => {
        options.onOutput?.(stdout);
        if (code !== 0) {
          const stderrLines = stderr.split(/\r?\n/).map(line => line.trim())
            .filter(line => line && !/^Reading additional input from stdin\.{3}$/i.test(line));
          const errorLines = stderrLines.filter(line => /\bERROR\b/.test(line));
          const structuredErrors: string[] = [];
          for (const line of stdout.split(/\r?\n/)) {
            try {
              const event = JSON.parse(line);
              const claudeError = event?.type === "result" && event?.is_error === true;
              if (!claudeError && event?.type !== "turn.failed" && event?.type !== "error") continue;
              const message = claudeError && typeof event.result === "string" && event.result.trim()
                ? event.result : event.error?.message ?? event.message;
              if (typeof message === "string" && message.trim()) structuredErrors.push(message.trim());
            } catch {
              // Some adapters emit plain text alongside JSONL.
            }
          }
          const details = [...new Set(structuredErrors.length || errorLines.length
            ? [...structuredErrors, ...errorLines]
            : stderrLines.length ? stderrLines : stdout.split(/\r?\n/).filter(line => /error|failed|limit|credit|quota/i.test(line)).slice(-1))]
            .join("\n").slice(0, 1000);
          const log = relative(projectRoot, logPath).replaceAll("\\", "/");
          reject(new Error(`${options.agent} exited with code ${code}. See ${log}.${details ? ` ${details}` : ""}`));
          return;
        }

        try {
          const parsed = parseAgentOutput(command.output, stdout);
          resolve({
            agent: options.agent,
            ...parsed,
            exitCode: code,
            signal,
            resumed: command.resumed,
            logPath,
            stdout,
            stderr,
            startedAt,
            finishedAt,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
  });
}
