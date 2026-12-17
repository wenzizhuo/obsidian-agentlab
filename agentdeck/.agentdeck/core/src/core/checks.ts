import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { getAgentDeckPaths } from "./database.js";
import { resolveAgentExecutable } from "./runner.js";

/**
 * Owner-approved checks: a committed allow-list of exact commands (tests,
 * typecheck, lint) that agents may run through Deck Core's run_check tool,
 * including agents whose CLI cannot run terminal commands headlessly.
 */
export const CHECKS_PATH = join(".agentdeck/state", "checks.json");
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 600;
const OUTPUT_LIMIT_BYTES = 8 * 1024;
const COORDINATION_ENV = [
  "AGENTDECK_HUB_ROOT",
  "AGENTDECK_WORKSPACE_ROOT",
  "AGENTDECK_STATE_DIR",
  "AGENTDECK_OBSIDIAN_DIR",
  "AGENTDECK_TASK_ID",
  "AGENTDECK_SESSION_ID",
  "AGENTDECK_AGENT",
];

const checkSchema = z
  .object({
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    timeoutSeconds: z.number().int().min(1).max(7_200).default(DEFAULT_CHECK_TIMEOUT_SECONDS),
    description: z.string().optional(),
  })
  .strict();

const checksSchema = z
  .object({
    version: z.literal(1),
    checks: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/), checkSchema),
  })
  .strict();

export type CheckConfig = z.infer<typeof checkSchema>;

export interface CheckResult {
  name: string;
  commandLine: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  truncated: boolean;
}

/**
 * Read and validate .agentdeck/state/checks.json; a missing file means no approved checks.
 * Callers pass the owner's project root (not a delegated worker's worktree), so a
 * worker cannot approve its own commands by editing its copy of the file. Note that
 * a check such as `npm test` still runs project code the agent may have written:
 * run_check limits which command lines run, it is not a sandbox.
 */
export function loadChecks(root = process.cwd(), stateDir?: string): Record<string, CheckConfig> {
  return parseChecksFile(stateDir ? join(stateDir, "checks.json") : join(root, CHECKS_PATH), CHECKS_PATH);
}

function parseChecksFile(path: string, label: string): Record<string, CheckConfig> {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = checksSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${label} is invalid at ${issue?.path.join(".") || "(root)"}: ${issue?.message}`);
  }
  return parsed.data.checks;
}

/**
 * Load owner-approved checks for an external workspace from central state
 * (`checks-by-workspace/<hash>.json`), falling back to `<projectRoot>/.agentdeck/state/checks.json`.
 */
export function loadChecksForWorkspace(
  projectRoot: string,
  sourceRoot: string,
): Record<string, CheckConfig> {
  const identity = createHash("sha256")
    .update(resolve(sourceRoot))
    .digest("hex")
    .slice(0, 12);
  const scopedPath = join(getAgentDeckPaths(projectRoot).agentDeckDir, "checks-by-workspace", `${identity}.json`);
  if (existsSync(scopedPath)) {
    return parseChecksFile(scopedPath, scopedPath);
  }
  return loadChecks(projectRoot, process.env.AGENTDECK_STATE_DIR);
}

function commandLineOf(check: CheckConfig): string {
  return [check.command, ...check.args].join(" ");
}

export function describeChecks(checks: Record<string, CheckConfig>): string {
  const names = Object.keys(checks);
  if (names.length === 0) {
    return `No approved checks. The project owner can add them to ${CHECKS_PATH.replaceAll("\\", "/")}.`;
  }
  return [
    "Approved checks (call run_check with a name):",
    ...names.map((name) => {
      const check = checks[name]!;
      return `- ${name}: ${commandLineOf(check)}${check.description ? ` (${check.description})` : ""}`;
    }),
  ].join("\n");
}

/** Stop a check and everything it started (npm runs scripts in child processes). */
function killTree(processId: number | undefined): void {
  if (processId === undefined) return;
  if (process.platform === "win32") {
    const stopped = spawnSync("taskkill", ["/pid", String(processId), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
      timeout: 10_000,
    });
    if (stopped.status !== 0) {
      const helper = fileURLToPath(new URL("./windows_process.py", import.meta.url));
      spawnSync(process.env.AGENTDECK_PYTHON ?? "python", ["-B", helper, String(processId)], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
        timeout: 5_000,
      });
      try {
        process.kill(processId, "SIGKILL");
      } catch {
        // The child may have already exited.
      }
    }
    return;
  }
  try {
    process.kill(-processId, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export async function runCheck(input: {
  name: string;
  workspaceRoot: string;
  checks?: Record<string, CheckConfig>;
  env?: NodeJS.ProcessEnv;
  outputLimitBytes?: number;
}): Promise<CheckResult> {
  const checks = input.checks ?? loadChecks(input.workspaceRoot);
  const check = checks[input.name];
  if (!check) {
    throw new Error(`"${input.name}" is not an approved check. ${describeChecks(checks)}`);
  }
  const limit = input.outputLimitBytes ?? OUTPUT_LIMIT_BYTES;
  // A project's tests can launch Deck Core themselves. Keep MCP's live
  // workspace, vault and task bindings out of those subprocesses.
  const env = { ...process.env };
  for (const key of COORDINATION_ENV) delete env[key];
  Object.assign(env, input.env);
  const executable = resolveAgentExecutable(check.command, env);
  const started = Date.now();

  return await new Promise<CheckResult>((resolve, reject) => {
    const child = spawn(executable.command, [...executable.prefixArgs, ...check.args], {
      cwd: input.workspaceRoot,
      env,
      shell: false,
      windowsHide: true,
      // A separate process group lets a timeout stop the whole tree on POSIX.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = Buffer.alloc(0);
    let truncated = false;
    const collect = (chunk: Buffer): void => {
      output = Buffer.concat([output, chunk]);
      if (output.length > limit * 2) {
        output = output.subarray(output.length - limit);
        truncated = true;
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, check.timeoutSeconds * 1_000);

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start check "${input.name}" (${commandLineOf(check)}): ${error.message}`));
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (output.length > limit) {
        output = output.subarray(output.length - limit);
        truncated = true;
      }
      resolve({
        name: input.name,
        commandLine: commandLineOf(check),
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs: Date.now() - started,
        output: output.toString("utf8"),
        truncated,
      });
    });
  });
}

export function describeCheckResult(result: CheckResult): string {
  const seconds = (result.durationMs / 1_000).toFixed(1);
  const status = result.timedOut
    ? `TIMED OUT after ${seconds}s (process tree stopped)`
    : `${result.exitCode === 0 ? "PASSED" : "FAILED"} with exit code ${result.exitCode ?? "none"} in ${seconds}s`;
  return [
    `Check ${result.name} (${result.commandLine}): ${status}`,
    result.truncated ? "Output (last 8 KB):" : "Output:",
    result.output.trimEnd() || "(no output)",
  ].join("\n");
}

const DEFAULT_SCRIPTS = ["test", "typecheck", "lint"];

/**
 * Create .agentdeck/state/checks.json from the project's package.json scripts named
 * test, typecheck, and lint. Never overwrites an existing file. Returns the
 * created check names, or undefined when the file already existed.
 */
export function installDefaultChecks(projectRoot = process.cwd(), stateDir?: string): string[] | undefined {
  const path = join(getAgentDeckPaths(projectRoot, stateDir).agentDeckDir, "checks.json");
  if (existsSync(path)) return undefined;
  let scripts: Record<string, unknown> = {};
  try {
    const manifest = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    scripts = manifest.scripts ?? {};
  } catch {
    // No package.json: start with an empty allow-list the owner can fill.
  }
  const checks: Record<string, CheckConfig> = {};
  for (const name of DEFAULT_SCRIPTS) {
    const script = scripts[name];
    // npm init's placeholder test script always fails; it is not a real check.
    if (typeof script !== "string" || /no test specified/i.test(script)) continue;
    checks[name] = {
      command: "npm",
      args: name === "test" ? ["test"] : ["run", name],
      timeoutSeconds: DEFAULT_CHECK_TIMEOUT_SECONDS,
    };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, checks }, null, 2)}\n`, "utf8");
  return Object.keys(checks);
}
