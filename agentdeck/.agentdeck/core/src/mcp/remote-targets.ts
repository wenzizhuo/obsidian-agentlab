import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDeckPaths } from "../core/database.js";

export type RemoteQueueAdapterType = "slurm" | "tmux" | "json-file" | "custom-script" | "none";

export interface RemoteQueueAdapterConfig {
  type: RemoteQueueAdapterType;
  user?: string;
  path?: string;
  command?: string;
}

export interface RemoteTargetConfig {
  id: string;
  sshHost: string;
  probePath: string;
  allowedRoots: Record<string, string>;
  queueAdapter: RemoteQueueAdapterConfig;
  timeoutMs: number;
}

export interface RemoteTargetsRegistry {
  configured: boolean;
  configPath: string;
  targets: Record<string, RemoteTargetConfig>;
}

export interface RemoteProbeRequest {
  action: "telemetry" | "queue" | "list_files" | "read_or_search";
  allowed_roots?: Record<string, string>;
  queue_config?: RemoteQueueAdapterConfig;
  include_processes?: boolean;
  include_recent?: boolean;
  limit?: number;
  root_path?: string;
  subdir?: string;
  extensions?: string[];
  max_depth?: number;
  path?: string;
  mode?: "slice" | "tail" | "grep";
  start_line?: number;
  max_lines?: number;
  tail_lines?: number;
  query?: string;
  case_sensitive?: boolean;
}

export interface RemoteProbeWireResponse {
  ok: boolean;
  action?: string;
  timestamp?: string;
  code?: string;
  error?: string;
  data?: Record<string, unknown>;
}

export type RemoteProbeExecutor = (
  target: RemoteTargetConfig,
  request: RemoteProbeRequest,
) => Promise<RemoteProbeWireResponse>;

const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_PROBE_STDOUT_BYTES = 2 * 1024 * 1024;
const VALID_TARGET_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const UNSAFE_PROBE_PATH = /[;\s|&$`><\\!\0'"]/;

export class RemoteTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteTransportError";
  }
}

export function validateSshHost(sshHost: unknown, targetId: string): string {
  if (typeof sshHost !== "string") {
    throw new Error(`Remote target "${targetId}" is missing sshHost.`);
  }
  const trimmed = sshHost.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new Error(
      `Remote target "${targetId}" has invalid sshHost "${trimmed}": must not start with '-' or contain whitespace.`,
    );
  }
  return trimmed;
}

export function validateProbePath(probePath: unknown, targetId: string): string {
  if (typeof probePath !== "string") {
    throw new Error(`Remote target "${targetId}" is missing probePath.`);
  }
  const trimmed = probePath.trim();
  if (!trimmed || UNSAFE_PROBE_PATH.test(trimmed)) {
    throw new Error(
      `Remote target "${targetId}" has invalid probePath "${trimmed}": whitespace and shell metacharacters are forbidden.`,
    );
  }
  return trimmed;
}

function parseQueueAdapter(raw: unknown, targetId: string): RemoteQueueAdapterConfig {
  if (raw === undefined || raw === null) return { type: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Remote target "${targetId}" has invalid queueAdapter.`);
  }
  const rec = raw as Record<string, unknown>;
  const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "none";
  if (
    rawType !== "slurm" &&
    rawType !== "tmux" &&
    rawType !== "json-file" &&
    rawType !== "custom-script" &&
    rawType !== "none"
  ) {
    throw new Error(
      `Remote target "${targetId}" has unsupported queueAdapter.type "${rawType}".`,
    );
  }
  const out: RemoteQueueAdapterConfig = { type: rawType };
  if (typeof rec.user === "string" && rec.user.trim()) out.user = rec.user.trim();
  if (typeof rec.path === "string" && rec.path.trim()) out.path = rec.path.trim();
  if (typeof rec.command === "string" && rec.command.trim()) out.command = rec.command.trim();
  return out;
}

function parseAllowedRoots(raw: unknown, targetId: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Remote target "${targetId}" has invalid allowedRoots.`);
  }
  const out: Record<string, string> = {};
  for (const [alias, remotePath] of Object.entries(raw as Record<string, unknown>)) {
    const cleanAlias = alias.trim();
    if (!cleanAlias || typeof remotePath !== "string" || !remotePath.trim()) continue;
    out[cleanAlias] = remotePath.trim();
  }
  return out;
}

export function resolveRemoteTargetsPath(
  projectRoot: string,
  stateDir?: string,
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const basePaths = getAgentDeckPaths(projectRoot, stateDir);
  return resolve(
    explicitPath ??
      env.AGENTDECK_REMOTE_TARGETS ??
      join(basePaths.agentDeckDir, "remote-targets.local.json"),
  );
}

export function loadRemoteTargets(
  projectRoot: string,
  options: { stateDir?: string; targetsPath?: string; env?: NodeJS.ProcessEnv } = {},
): RemoteTargetsRegistry {
  const configPath = resolveRemoteTargetsPath(
    projectRoot,
    options.stateDir,
    options.targetsPath,
    options.env,
  );
  if (!existsSync(configPath)) {
    return { configured: false, configPath, targets: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse remote targets config "${configPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid remote targets config "${configPath}": expected a JSON object.`);
  }
  const rawTargets = (parsed as Record<string, unknown>).targets;
  if (!rawTargets || typeof rawTargets !== "object" || Array.isArray(rawTargets)) {
    return { configured: false, configPath, targets: {} };
  }

  const targets: Record<string, RemoteTargetConfig> = {};
  for (const [id, entry] of Object.entries(rawTargets as Record<string, unknown>)) {
    const cleanId = id.trim();
    if (!VALID_TARGET_ID.test(cleanId)) {
      throw new Error(`Invalid remote target id "${id}": use alphanumeric, dot, underscore, or hyphen.`);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid remote target entry "${cleanId}".`);
    }
    const rec = entry as Record<string, unknown>;
    const rawTimeout = typeof rec.timeoutMs === "number" && Number.isFinite(rec.timeoutMs)
      ? Math.round(rec.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, rawTimeout));
    targets[cleanId] = {
      id: cleanId,
      sshHost: validateSshHost(rec.sshHost, cleanId),
      probePath: validateProbePath(rec.probePath, cleanId),
      allowedRoots: parseAllowedRoots(rec.allowedRoots, cleanId),
      queueAdapter: parseQueueAdapter(rec.queueAdapter, cleanId),
      timeoutMs,
    };
  }

  return {
    configured: Object.keys(targets).length > 0,
    configPath,
    targets,
  };
}

export function buildSshProbeArgs(target: RemoteTargetConfig): string[] {
  const connectTimeoutSec = Math.max(2, Math.min(30, Math.ceil(target.timeoutMs / 1000)));
  return [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "LogLevel=ERROR",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    target.sshHost,
    "python3",
    target.probePath,
  ];
}

export function execSshProbe(
  target: RemoteTargetConfig,
  request: RemoteProbeRequest,
): Promise<RemoteProbeWireResponse> {
  const args = buildSshProbeArgs(target);
  const payload = `${JSON.stringify(request)}\n`;

  return new Promise((resolvePromise, rejectPromise) => {
    let finished = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;

    const child = spawn("ssh", args, {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const settle = (err?: Error, res?: RemoteProbeWireResponse) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(res!);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error on already exited child.
      }
      settle(
        new RemoteTransportError(
          `SSH probe to target "${target.id}" timed out after ${target.timeoutMs}ms.`,
        ),
      );
    }, target.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_PROBE_STDOUT_BYTES) {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        settle(
          new RemoteTransportError(
            `SSH probe output for target "${target.id}" exceeded ${MAX_PROBE_STDOUT_BYTES} bytes.`,
          ),
        );
        return;
      }
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
      }
    });

    child.once("error", (err) => {
      settle(
        new RemoteTransportError(
          `Failed to spawn ssh for target "${target.id}": ${err.message}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (finished) return;
      const trimmed = stdout.trim();
      if (!trimmed) {
        settle(
          new RemoteTransportError(
            `SSH probe to target "${target.id}" exited with code ${code ?? "null"} and empty stdout${stderr.trim() ? `: ${stderr.trim()}` : "."}`,
          ),
        );
        return;
      }
      let parsed: RemoteProbeWireResponse;
      try {
        parsed = JSON.parse(trimmed) as RemoteProbeWireResponse;
      } catch {
        // If SSH banner leaked before JSON line, try parsing the last non-empty JSON line.
        const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const lastLine = lines.at(-1);
        try {
          parsed = lastLine ? (JSON.parse(lastLine) as RemoteProbeWireResponse) : { ok: false };
        } catch {
          settle(
            new RemoteTransportError(
              `SSH probe to target "${target.id}" returned invalid JSON (exit ${code ?? "null"})${stderr.trim() ? `: ${stderr.trim()}` : "."}`,
            ),
          );
          return;
        }
      }
      if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean") {
        settle(
          new RemoteTransportError(
            `SSH probe to target "${target.id}" returned malformed response.`,
          ),
        );
        return;
      }
      settle(undefined, parsed);
    });

    try {
      child.stdin?.end(payload, "utf8");
    } catch (err) {
      settle(
        new RemoteTransportError(
          `Failed to write request to ssh stdin for "${target.id}": ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  });
}

function remoteCacheFilePath(
  projectRoot: string,
  targetId: string,
  toolName: string,
  cacheKeyInput: Record<string, unknown>,
): string {
  const safeTarget = VALID_TARGET_ID.test(targetId)
    ? targetId
    : createHash("sha256").update(targetId).digest("hex").slice(0, 16);
  const cacheKey = createHash("sha256")
    .update(JSON.stringify({ tool: toolName, target: targetId, params: cacheKeyInput }))
    .digest("hex")
    .slice(0, 32);
  return join(projectRoot, ".agentdeck", "raw", "remote", safeTarget, `${cacheKey}.json`);
}

interface CachedRemoteSnapshot {
  target: string;
  tool: string;
  cachedAt: string;
  data: Record<string, unknown>;
}

function writeRemoteSnapshotCache(
  cachePath: string,
  snapshot: CachedRemoteSnapshot,
): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const tempPath = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    renameSync(tempPath, cachePath);
  } catch {
    try {
      rmSync(`${cachePath}.${process.pid}.tmp`, { force: true });
    } catch {
      // Cache write failure is non-fatal.
    }
  }
}

function readRemoteSnapshotCache(cachePath: string): CachedRemoteSnapshot | undefined {
  if (!existsSync(cachePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as CachedRemoteSnapshot;
    if (parsed && typeof parsed === "object" && parsed.data && typeof parsed.cachedAt === "string") {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function invokeRemoteTargetProbe(options: {
  projectRoot: string;
  stateDir?: string;
  remoteTargetsPath?: string;
  targetId: string;
  toolName: string;
  request: RemoteProbeRequest;
  cacheKeyInput: Record<string, unknown>;
  executor?: RemoteProbeExecutor;
}): Promise<Record<string, unknown>> {
  const registry = loadRemoteTargets(options.projectRoot, {
    stateDir: options.stateDir,
    targetsPath: options.remoteTargetsPath,
  });

  if (!registry.configured) {
    return {
      configured: false,
      stale: false,
      targets: [],
      message:
        `No remote SSH targets are configured. Copy .agentdeck/state/remote-targets.example.json to "${registry.configPath}" and register at least one target.`,
    };
  }

  const target = registry.targets[options.targetId];
  if (!target) {
    const available = Object.keys(registry.targets);
    throw new Error(
      `Unknown remote target "${options.targetId}". Available targets: ${available.join(", ") || "(none)"}.`,
    );
  }

  const cachePath = remoteCacheFilePath(
    options.projectRoot,
    target.id,
    options.toolName,
    options.cacheKeyInput,
  );
  const runner = options.executor ?? execSshProbe;

  try {
    const wire = await runner(target, options.request);
    if (!wire.ok) {
      throw new Error(wire.error || `Remote probe returned error (${wire.code ?? "probe_error"}).`);
    }
    const data = wire.data ?? {};
    const timestamp = wire.timestamp || new Date().toISOString();
    writeRemoteSnapshotCache(cachePath, {
      target: target.id,
      tool: options.toolName,
      cachedAt: timestamp,
      data,
    });
    return {
      configured: true,
      stale: false,
      target: target.id,
      timestamp,
      ...data,
    };
  } catch (error) {
    if (error instanceof RemoteTransportError) {
      const cached = readRemoteSnapshotCache(cachePath);
      if (cached) {
        return {
          configured: true,
          stale: true,
          target: target.id,
          cached_at: cached.cachedAt,
          ssh_error: error.message,
          ...cached.data,
        };
      }
    }
    throw error;
  }
}

export function resolveRemoteAllowedRoot(
  projectRoot: string,
  targetId: string,
  rootAlias: string,
  options: { stateDir?: string; remoteTargetsPath?: string } = {},
): { registryConfigured: boolean; target?: RemoteTargetConfig; rootPath?: string; registryConfigPath: string } {
  const registry = loadRemoteTargets(projectRoot, {
    stateDir: options.stateDir,
    targetsPath: options.remoteTargetsPath,
  });
  if (!registry.configured) {
    return { registryConfigured: false, registryConfigPath: registry.configPath };
  }
  const target = registry.targets[targetId];
  if (!target) {
    throw new Error(
      `Unknown remote target "${targetId}". Available targets: ${Object.keys(registry.targets).join(", ") || "(none)"}.`,
    );
  }
  const trimmedAlias = rootAlias.trim();
  const rootPath = target.allowedRoots[trimmedAlias];
  if (!rootPath) {
    const availableRoots = Object.keys(target.allowedRoots);
    throw new Error(
      `Unknown root "${rootAlias}" for target "${target.id}". Allowed roots: ${availableRoots.join(", ") || "(none)"}.`,
    );
  }
  return {
    registryConfigured: true,
    target,
    rootPath,
    registryConfigPath: registry.configPath,
  };
}
