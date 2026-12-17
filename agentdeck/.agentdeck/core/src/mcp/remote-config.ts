import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDeckPaths } from "../core/database.js";

import type { RemoteProbeExecutor } from "./remote-targets.js";

export type RemoteMcpMode = "readonly" | "review" | "brain" | "orchestrate";
export type RemoteMcpAuthMode = "oauth2" | "secret-path";

export const DEFAULT_REMOTE_HOST = "127.0.0.1";
export const DEFAULT_REMOTE_PORT = 3847;
export const DEFAULT_REMOTE_AGENT = "gemini-web";
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const MIN_REMOTE_SECRET_LENGTH = 24;

export interface RemoteOAuthClientConfig {
  clientId: string;
  clientSecretHash: string;
  agentId: string;
  scopes: RemoteMcpMode[];
  redirectUris: string[];
}

export interface RemoteMcpConfig {
  auth: RemoteMcpAuthMode;
  secret?: string;
  mode: RemoteMcpMode;
  host: string;
  port: number;
  publicUrl?: string;
  adminPasswordHash?: string;
  oauthClientsPath: string;
  oauthClients: RemoteOAuthClientConfig[];
  agent: string;
  projectRoot: string;
  obsidianDir: string;
  stateDir?: string;
  auditLogPath: string;
  heartbeatPath: string;
  logFile?: string;
  pidFile?: string;
  allowedRoots: string[];
  agentDeckSkillPath?: string;
  projectRoutingPath?: string;
  remoteTargetsPath?: string;
  remoteTargetRunner?: RemoteProbeExecutor;
  maxBodyBytes: number;
}

export interface RemoteMcpConfigOverrides {
  auth?: string;
  secret?: string;
  mode?: string;
  host?: string;
  port?: number;
  publicUrl?: string;
  adminPasswordHash?: string;
  oauthClientsPath?: string;
  oauthClients?: RemoteOAuthClientConfig[];
  agent?: string;
  projectRoot?: string;
  obsidianDir?: string;
  stateDir?: string;
  auditLogPath?: string;
  heartbeatPath?: string;
  logFile?: string;
  pidFile?: string;
  configPath?: string;
  allowedRoots?: string[];
  agentDeckSkillPath?: string;
  projectRoutingPath?: string;
  remoteTargetsPath?: string;
  remoteTargetRunner?: RemoteProbeExecutor;
  maxBodyBytes?: number;
  logger?: (line: string) => void;
}

interface RemoteLocalFileConfig {
  auth?: string;
  mode?: string;
  host?: string;
  port?: number;
  publicUrl?: string;
  adminPasswordHash?: string;
  oauthClientsPath?: string;
  agent?: string;
  obsidianDir?: string;
  stateDir?: string;
  auditLogPath?: string;
  heartbeatPath?: string;
  logFile?: string;
  pidFile?: string;
  allowedRoots?: string[];
  agentDeckSkillPath?: string;
  remoteTargetsPath?: string;
  maxBodyBytes?: number;
}

function loadLocalConfigFile(configPath: string): RemoteLocalFileConfig {
  if (!existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as RemoteLocalFileConfig;
  } catch {
    return {};
  }
}

function parseAllowedRoots(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;\r\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(entry));
}

function normalizePublicUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid AGENTDECK_REMOTE_PUBLIC_URL "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("AGENTDECK_REMOTE_PUBLIC_URL must use http:// or https://.");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function isValidMode(value: string): value is RemoteMcpMode {
  return value === "readonly" || value === "review" || value === "brain" || value === "orchestrate";
}

function parseOAuthClientEntry(raw: unknown, index: number): RemoteOAuthClientConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid OAuth client entry at index ${index}.`);
  }
  const rec = raw as Record<string, unknown>;
  const clientId = typeof rec.clientId === "string" ? rec.clientId.trim() : "";
  const clientSecretHash = typeof rec.clientSecretHash === "string" ? rec.clientSecretHash.trim() : "";
  const agentId = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
  const scopesRaw = Array.isArray(rec.scopes) ? rec.scopes : [];
  const redirectUrisRaw = Array.isArray(rec.redirectUris) ? rec.redirectUris : [];
  if (!clientId) throw new Error(`OAuth client[${index}] is missing clientId.`);
  if (!clientSecretHash.startsWith("scrypt:")) {
    throw new Error(`OAuth client "${clientId}" must use a scrypt clientSecretHash.`);
  }
  if (!agentId) throw new Error(`OAuth client "${clientId}" is missing agentId.`);
  const scopes = scopesRaw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter(isValidMode);
  if (scopes.length === 0) {
    throw new Error(`OAuth client "${clientId}" must allow at least one valid scope (readonly|review|brain|orchestrate).`);
  }
  const redirectUris = redirectUrisRaw
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
  if (redirectUris.length === 0) {
    throw new Error(`OAuth client "${clientId}" must define at least one redirectUri.`);
  }
  return {
    clientId,
    clientSecretHash,
    agentId,
    scopes: [...new Set(scopes)],
    redirectUris: [...new Set(redirectUris)],
  };
}

export function loadOAuthClientsFile(clientsPath: string): RemoteOAuthClientConfig[] {
  if (!existsSync(clientsPath)) {
    throw new Error(
      `OAuth clients file not found at "${clientsPath}". Copy .agentdeck/state/remote-oauth-clients.example.json or run "agentdeck remote-oauth add-client".`,
    );
  }
  const parsed = JSON.parse(readFileSync(clientsPath, "utf8")) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).clients)
      ? ((parsed as Record<string, unknown>).clients as unknown[])
      : undefined;
  if (!list) {
    throw new Error(`Invalid OAuth clients format in "${clientsPath}": expected { "clients": [...] }.`);
  }
  const clients = list.map((item, idx) => parseOAuthClientEntry(item, idx));
  const seen = new Set<string>();
  for (const client of clients) {
    if (seen.has(client.clientId)) {
      throw new Error(`Duplicate OAuth clientId "${client.clientId}" in "${clientsPath}".`);
    }
    seen.add(client.clientId);
  }
  return clients;
}

export function loadRemoteMcpConfig(
  overrides: RemoteMcpConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): RemoteMcpConfig {
  const projectRoot = resolve(overrides.projectRoot ?? env.AGENTDECK_HUB_ROOT ?? process.cwd());
  const stateDir = overrides.stateDir ?? env.AGENTDECK_STATE_DIR;
  const basePaths = getAgentDeckPaths(projectRoot, stateDir);
  const localConfigPath = resolve(
    overrides.configPath ?? env.AGENTDECK_REMOTE_CONFIG ?? join(basePaths.agentDeckDir, "remote-mcp.local.json"),
  );
  const localConfig = loadLocalConfigFile(localConfigPath);

  const rawMode = (overrides.mode ?? env.AGENTDECK_REMOTE_MODE ?? localConfig.mode ?? "readonly").trim().toLowerCase();
  if (!isValidMode(rawMode)) {
    throw new Error(
      `Unsupported AGENTDECK_REMOTE_MODE="${rawMode}". Expected "readonly", "review", "brain", or "orchestrate".`,
    );
  }

  const rawAuth = (overrides.auth ?? env.AGENTDECK_REMOTE_AUTH ?? localConfig.auth ?? "secret-path")
    .trim()
    .toLowerCase();
  if (rawAuth !== "oauth2" && rawAuth !== "secret-path") {
    throw new Error(
      `Unsupported AGENTDECK_REMOTE_AUTH="${rawAuth}". Expected "oauth2" or "secret-path".`,
    );
  }
  if ((rawMode === "review" || rawMode === "brain" || rawMode === "orchestrate") && rawAuth !== "oauth2") {
    throw new Error(
      `AGENTDECK_REMOTE_AUTH=oauth2 is required when AGENTDECK_REMOTE_MODE is "${rawMode}".`,
    );
  }

  let secret: string | undefined;
  if (rawAuth === "secret-path") {
    const candidate = (overrides.secret ?? env.AGENTDECK_REMOTE_SECRET ?? "").trim();
    if (!candidate) {
      throw new Error(
        "AGENTDECK_REMOTE_SECRET is required in secret-path mode. Generate a fresh secret (>= 24 chars) or switch to AGENTDECK_REMOTE_AUTH=oauth2.",
      );
    }
    if (candidate.length < MIN_REMOTE_SECRET_LENGTH) {
      throw new Error(
        `AGENTDECK_REMOTE_SECRET must be at least ${MIN_REMOTE_SECRET_LENGTH} characters long.`,
      );
    }
    if (/[\\/\s]/.test(candidate)) {
      throw new Error(
        "AGENTDECK_REMOTE_SECRET must be a single URL path segment without slashes or whitespace.",
      );
    }
    secret = candidate;
  }

  const host = (overrides.host ?? env.AGENTDECK_REMOTE_HOST ?? localConfig.host ?? DEFAULT_REMOTE_HOST).trim() || DEFAULT_REMOTE_HOST;
  const rawPort = overrides.port !== undefined
    ? overrides.port
    : env.AGENTDECK_REMOTE_PORT !== undefined
      ? Number(env.AGENTDECK_REMOTE_PORT)
      : localConfig.port !== undefined
        ? Number(localConfig.port)
        : DEFAULT_REMOTE_PORT;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65_535) {
    throw new Error(`Invalid AGENTDECK_REMOTE_PORT: expected integer 0..65535.`);
  }

  const agent = (overrides.agent ?? env.AGENTDECK_REMOTE_AGENT ?? localConfig.agent ?? DEFAULT_REMOTE_AGENT).trim() || DEFAULT_REMOTE_AGENT;
  const obsidianDir = resolve(overrides.obsidianDir ?? env.AGENTDECK_OBSIDIAN_DIR ?? localConfig.obsidianDir ?? projectRoot);
  const resolvedStateDir = stateDir ?? localConfig.stateDir;
  const paths = getAgentDeckPaths(projectRoot, resolvedStateDir);

  const publicUrl = normalizePublicUrl(
    overrides.publicUrl ?? env.AGENTDECK_REMOTE_PUBLIC_URL ?? localConfig.publicUrl,
  );
  const adminPasswordHash = (
    overrides.adminPasswordHash ?? env.AGENTDECK_REMOTE_ADMIN_PASSWORD_HASH ?? localConfig.adminPasswordHash ?? ""
  ).trim() || undefined;
  const oauthClientsPath = resolve(
    projectRoot,
    overrides.oauthClientsPath ??
      env.AGENTDECK_REMOTE_OAUTH_CLIENTS ??
      localConfig.oauthClientsPath ??
      join(paths.agentDeckDir, "remote-oauth-clients.local.json"),
  );

  let oauthClients: RemoteOAuthClientConfig[] = [];
  if (rawAuth === "oauth2") {
    if (!adminPasswordHash || !adminPasswordHash.startsWith("scrypt:")) {
      throw new Error(
        "AGENTDECK_REMOTE_ADMIN_PASSWORD_HASH (scrypt:<salt>:<hash>) is required in oauth2 mode. Run \"agentdeck remote-oauth init-admin\".",
      );
    }
    oauthClients = overrides.oauthClients
      ? overrides.oauthClients.map((client, idx) => parseOAuthClientEntry(client, idx))
      : loadOAuthClientsFile(oauthClientsPath);
    if (oauthClients.length === 0) {
      throw new Error(`At least one OAuth client must be configured in "${oauthClientsPath}".`);
    }
  }

  const auditLogPath = resolve(
    overrides.auditLogPath ?? env.AGENTDECK_REMOTE_AUDIT_LOG ?? localConfig.auditLogPath ?? join(paths.agentDeckDir, "remote-audit.jsonl"),
  );
  const heartbeatPath = resolve(
    overrides.heartbeatPath ?? env.AGENTDECK_REMOTE_HEARTBEAT_PATH ?? localConfig.heartbeatPath ?? join(paths.agentDeckDir, "remote-heartbeat.json"),
  );

  const rawLogFile = overrides.logFile ?? env.AGENTDECK_REMOTE_LOG_FILE ?? localConfig.logFile;
  const logFile = rawLogFile ? resolve(rawLogFile) : undefined;
  const rawPidFile = overrides.pidFile ?? env.AGENTDECK_REMOTE_PID_FILE ?? localConfig.pidFile;
  const pidFile = rawPidFile ? resolve(rawPidFile) : undefined;

  const allowedRoots = overrides.allowedRoots
    ? overrides.allowedRoots.map((entry) => resolve(entry))
    : env.AGENTDECK_REMOTE_ALLOWED_ROOTS
      ? parseAllowedRoots(env.AGENTDECK_REMOTE_ALLOWED_ROOTS)
      : Array.isArray(localConfig.allowedRoots)
        ? localConfig.allowedRoots.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => resolve(entry))
        : [];

  const maxBodyBytes = overrides.maxBodyBytes ?? (typeof localConfig.maxBodyBytes === "number" ? localConfig.maxBodyBytes : DEFAULT_MAX_BODY_BYTES);

  const rawAgentDeckSkillPath = (
    overrides.agentDeckSkillPath ??
    env.AGENTDECK_SKILL_PATH ??
    localConfig.agentDeckSkillPath ??
    ""
  ).trim();
  const agentDeckSkillPath = rawAgentDeckSkillPath ? resolve(projectRoot, rawAgentDeckSkillPath) : undefined;

  const remoteTargetsPath = overrides.remoteTargetsPath
    ? resolve(projectRoot, overrides.remoteTargetsPath)
    : env.AGENTDECK_REMOTE_TARGETS
      ? resolve(projectRoot, env.AGENTDECK_REMOTE_TARGETS)
      : localConfig.remoteTargetsPath
        ? resolve(projectRoot, localConfig.remoteTargetsPath)
        : undefined;

  return {
    auth: rawAuth,
    ...(secret ? { secret } : {}),
    mode: rawMode,
    host,
    port: rawPort,
    ...(publicUrl ? { publicUrl } : {}),
    ...(adminPasswordHash ? { adminPasswordHash } : {}),
    oauthClientsPath,
    oauthClients,
    agent,
    projectRoot,
    obsidianDir,
    stateDir: resolvedStateDir,
    auditLogPath,
    heartbeatPath,
    logFile,
    pidFile,
    allowedRoots,
    ...(agentDeckSkillPath ? { agentDeckSkillPath } : {}),
    projectRoutingPath: overrides.projectRoutingPath,
    remoteTargetsPath,
    remoteTargetRunner: overrides.remoteTargetRunner,
    maxBodyBytes,
  };
}
