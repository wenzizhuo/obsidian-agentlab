import { resumeView } from "../core/resume.js";
import { latestReviews, cardCodePattern, codeFromCardPath, findVaultCard, listVaultCards, loadCardPolicy, matchVaultCard } from "../core/card-policy.js";
import { cardFolders } from "../core/i18n.js";
import { splitCardSummarySections } from "../core/task-notes.js";
import { loadProjectRoutes } from "../core/task-routing.js";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { computeRoutingTelemetry } from "../core/telemetry.js";
import { regenerateMap } from "../core/context.js";
import { getAgentDeckPaths, openReadOnlyDatabase } from "../core/database.js";
import type { RemoteMcpConfig, RemoteMcpMode } from "./remote-config.js";
import { scopeAllowsMode, type OAuthAuthContext } from "./remote-oauth.js";
import {
  AGENTDECK_DOCS_WORKSPACE,
  IGNORED_WORKSPACE_DIRS,
  isLikelyBinaryFile,
  isPathWithinRoot,
  isSensitiveRelativePath,
  isVirtualDocsWorkspace,
  listRegisteredWorkspaces,
  listVirtualDocsEntries,
  MAX_READ_CHARS,
  MAX_READ_LINES,
  MAX_WORKSPACE_FILE_BYTES,
  resolveAllowedWorkspace,
  resolveSafePathInRoot,
  resolveVirtualDocFile,
  sliceTextLines,
} from "./remote-security.js";
import {
  invokeRemoteTargetProbe,
  loadRemoteTargets,
  resolveRemoteAllowedRoot,
} from "./remote-targets.js";
import { registerRemoteWriteTools } from "./remote-write-tools.js";
import {
  lifecycle, isCoordinatorCardKind,
  CARD_ALERT_STATUSES, canonicalCardStatus,
} from "../core/status-contract.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const CARD_FOLDERS = cardFolders;
const ALERT_STATUSES = CARD_ALERT_STATUSES;

interface AuditRecord {
  timestamp: string;
  agent: string;
  clientId?: string;
  mode: string;
  tool: string;
  status: "ok" | "error";
  durationMs: number;
  argsSummary: Record<string, unknown>;
  error?: string;
}

export interface RemoteClientHeartbeat {
  agentId: string;
  mode: RemoteMcpMode;
  lastAt: string;
  lastTool: string;
  lastStatus: "ok" | "error";
  taskRef?: string;
  calls24h: number;
  recentCalls: string[];
}

export interface RemoteHeartbeatFile {
  version: 2;
  updatedAt: string;
  clients: Record<string, RemoteClientHeartbeat>;
}

const HEARTBEAT_WINDOW_MS = 24 * 3600 * 1000;
const heartbeatChains = new Map<string, Promise<void>>();

function sanitizeAuditValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > 160 ? value.slice(0, 160) + "…" : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).map(sanitizeAuditValue);
  }
  return undefined;
}

function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const clean = sanitizeAuditValue(value);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

function recordRemoteAudit(config: RemoteMcpConfig, record: AuditRecord): void {
  try {
    mkdirSync(dirname(config.auditLogPath), { recursive: true });
    appendFileSync(config.auditLogPath, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // Telemetry failure must never break read-only tool execution.
  }
}

function readExistingHeartbeatClients(heartbeatPath: string): Record<string, RemoteClientHeartbeat> {
  if (!existsSync(heartbeatPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(heartbeatPath, "utf8")) as Record<string, unknown>;
    if (parsed && parsed.version === 2 && parsed.clients && typeof parsed.clients === "object" && !Array.isArray(parsed.clients)) {
      const out: Record<string, RemoteClientHeartbeat> = {};
      for (const [id, entry] of Object.entries(parsed.clients as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const recent = Array.isArray(rec.recentCalls)
          ? rec.recentCalls.filter((item): item is string => typeof item === "string")
          : [];
        out[id] = {
          agentId: typeof rec.agentId === "string" ? rec.agentId : id,
          mode: rec.mode === "review" || rec.mode === "brain" || rec.mode === "orchestrate" ? rec.mode : "readonly",
          lastAt: typeof rec.lastAt === "string" ? rec.lastAt : "",
          lastTool: typeof rec.lastTool === "string" ? rec.lastTool : "",
          lastStatus: rec.lastStatus === "error" ? "error" : "ok",
          ...(typeof rec.taskRef === "string" && rec.taskRef ? { taskRef: rec.taskRef } : {}),
          calls24h: typeof rec.calls24h === "number" ? rec.calls24h : recent.length,
          recentCalls: recent,
        };
      }
      return out;
    }
    // Migrate legacy v1 single-client heartbeat cleanly.
    if (typeof parsed.agent === "string" && parsed.agent.trim()) {
      const legacyAt = typeof parsed.lastActivityAt === "string" ? parsed.lastActivityAt : new Date().toISOString();
      return {
        [parsed.agent]: {
          agentId: parsed.agent,
          mode: parsed.mode === "review" || parsed.mode === "brain" || parsed.mode === "orchestrate" ? parsed.mode : "readonly",
          lastAt: legacyAt,
          lastTool: typeof parsed.lastTool === "string" ? parsed.lastTool : "",
          lastStatus: parsed.lastStatus === "error" ? "error" : "ok",
          ...(typeof parsed.taskRef === "string" && parsed.taskRef ? { taskRef: parsed.taskRef } : {}),
          calls24h: 1,
          recentCalls: legacyAt ? [legacyAt] : [],
        },
      };
    }
  } catch {
    // Ignore unreadable or malformed heartbeat file and rebuild cleanly.
  }
  return {};
}

function writeHeartbeatSync(
  config: RemoteMcpConfig,
  entry: { agentId: string; mode: RemoteMcpMode; lastAt: string; lastTool: string; lastStatus: "ok" | "error"; taskRef?: string },
): void {
  const tempPath = `${config.heartbeatPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(config.heartbeatPath), { recursive: true });
    const nowMs = Date.parse(entry.lastAt) || Date.now();
    const cutoffMs = nowMs - HEARTBEAT_WINDOW_MS;
    const clients = readExistingHeartbeatClients(config.heartbeatPath);
    const prev = clients[entry.agentId];
    const recentCalls = [
      ...(prev?.recentCalls ?? []).filter((ts) => {
        const ms = Date.parse(ts);
        return Number.isFinite(ms) && ms >= cutoffMs;
      }),
      entry.lastAt,
    ];
    clients[entry.agentId] = {
      agentId: entry.agentId,
      mode: entry.mode,
      lastAt: entry.lastAt,
      lastTool: entry.lastTool,
      lastStatus: entry.lastStatus,
      ...(entry.taskRef ? { taskRef: entry.taskRef } : prev?.taskRef ? { taskRef: prev.taskRef } : {}),
      calls24h: recentCalls.length,
      recentCalls,
    };
    const payload: RemoteHeartbeatFile = {
      version: 2,
      updatedAt: entry.lastAt,
      clients,
    };
    writeFileSync(tempPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, config.heartbeatPath);
  } catch {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function updateRemoteHeartbeat(
  config: RemoteMcpConfig,
  entry: { agentId: string; mode: RemoteMcpMode; lastAt: string; lastTool: string; lastStatus: "ok" | "error"; taskRef?: string },
): void {
  const prev = heartbeatChains.get(config.heartbeatPath) ?? Promise.resolve();
  const next = prev.then(() => writeHeartbeatSync(config, entry)).catch(() => {});
  heartbeatChains.set(config.heartbeatPath, next);
}

function jsonReply(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function textReply(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  };
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  try {
    const parsed = parseYaml(match[1]!);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractCodeFromFilename(filePath: string, pattern?: RegExp): string | undefined {
  return codeFromCardPath(filePath, pattern);
}

interface ScannedCard {
  coordinator?: boolean;
  filePath: string;
  relativePath: string;
  code?: string;
  aliases: string[];
  taskId?: string;
  title?: string;
  project?: string;
  status?: string;
  reviewStatus?: string;
  agent?: string;
  source?: string;
  rawKey?: string;
  blocked?: boolean;
  async?: boolean;
  orphaned?: boolean;
  needsReassignment?: boolean;
  needsDecision?: boolean;
  handoffPending?: boolean;
  stagedCommandsCount?: number;
  hasAlert?: boolean;
  alertSummary?: string;
  alertMeta?: Record<string, unknown>;
  nextSummary?: string;
  updatedAt?: string;
}

function parseAlertMeta(markdown: string): Record<string, unknown> | undefined {
  const match = /<!--\s*ad:alert-meta\s+(\{[^\r\n]*?\})\s*-->/.exec(markdown);
  if (!match?.[1]) return undefined;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractCalloutSummary(markdown: string, key: "next" | "alert", maxChars = 240): string | undefined {
  const blockMatch = new RegExp(`<!--\\s*ad:${key}\\s*-->([\\s\\S]*?)<!--\\s*/ad:${key}\\s*-->`).exec(markdown);
  const body = blockMatch?.[1]?.trim();
  if (!body) {
    if (key === "alert") {
      const bareAlert = /^>\s*\[!ad-alert\][+-]?[^\n]*(?:\r?\n>[^\n]*)*/m.exec(markdown);
      if (!bareAlert) return undefined;
      const cleaned = bareAlert[0]
        .split(/\r?\n/)
        .map((line) => line.replace(/^>\s?/, "").trim())
        .filter((line) => line && !/^\[!ad-alert\b/i.test(line))
        .join(" ");
      return cleaned ? (cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned) : "运行/状态告警";
    }
    return undefined;
  }
  const lines: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line.startsWith(">")) line = line.replace(/^>\s?/, "").trim();
    if (!line || /^\[!ad-[a-z0-9-]+\b/i.test(line) || /^<!--/.test(line)) continue;
    lines.push(line.replace(/^[-*+]\s+/, ""));
  }
  if (lines.length === 0) return undefined;
  const joined = lines.slice(0, 2).join(" | ");
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

const MAX_CARD_BYTES = 4 * 1024 * 1024;

function readCardText(file: string, maxBytes: number, requireComplete = false): string {
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(maxBytes + (requireComplete ? 1 : 0));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset > maxBytes) throw new Error("Task card exceeds the supported read limit of " + maxBytes + " bytes.");
    return bytes.toString("utf8", 0, offset);
  } finally {
    closeSync(fd);
  }
}

function parseScannedCard(realVault: string, realFile: string, pattern: RegExp): ScannedCard | undefined {
  let headText: string;
  try {
    headText = readCardText(realFile, 16_384);
  } catch {
    return undefined;
  }
  const fm = parseFrontmatter(headText);
  const rel = relative(realVault, realFile).replaceAll("\\", "/");
  const code = typeof fm.code === "string" && fm.code.trim()
    ? fm.code.trim()
    : extractCodeFromFilename(realFile, pattern);
  const aliases = Array.isArray(fm.aliases)
    ? fm.aliases.filter((item): item is string => typeof item === "string")
    : [];
  const stat = statSync(realFile, { throwIfNoEntry: false });
  const alertMeta = parseAlertMeta(headText);
  const alertSummary = extractCalloutSummary(headText, "alert");
  const nextSummary = extractCalloutSummary(headText, "next");
  const stagedCount = typeof fm.staged_commands_count === "number" && Number.isFinite(fm.staged_commands_count)
    ? fm.staged_commands_count
    : undefined;
  const coordinator = isCoordinatorCardKind(fm.ad_type);
  const rawStatus = typeof fm.status === "string" && fm.status.trim() ? fm.status.trim() : undefined;
  const reviewStatus = typeof fm.review_status === "string" && fm.review_status.trim() ? fm.review_status.trim() : undefined;
  const handoffPending = fm.handoff_pending === true;
  const norm = rawStatus && !coordinator
    ? lifecycle({
        status: rawStatus,
        reviewStatus,
        blocked: fm.blocked === true,
        async: fm.async === true,
        orphaned: fm.orphaned === true,
        needsReassignment: fm.needs_reassignment === true,
        needsDecision: fm.needs_decision === true,
        handoffPending,
      })
    : undefined;
  return {
    coordinator,
    filePath: realFile,
    relativePath: rel,
    code,
    aliases,
    taskId: typeof fm.task_id === "string" && fm.task_id.trim() ? fm.task_id.trim() : undefined,
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : basename(realFile, ".md"),
    project: typeof fm.project === "string" && fm.project.trim() ? fm.project.trim() : undefined,
    status: coordinator ? rawStatus : norm?.status,
    reviewStatus,
    agent: typeof fm.agent === "string" && fm.agent.trim() ? fm.agent.trim() : undefined,
    source: typeof fm.source === "string" && fm.source.trim() ? fm.source.trim() : "card",
    rawKey: typeof fm.raw_key === "string" && fm.raw_key.trim() ? fm.raw_key.trim() : undefined,
    ...(norm?.flags.blocked || fm.blocked === true ? { blocked: true } : {}),
    ...(norm?.flags.async || fm.async === true ? { async: true } : {}),
    ...(norm?.flags.orphaned || fm.orphaned === true ? { orphaned: true } : {}),
    ...(norm?.flags.needs_reassignment || fm.needs_reassignment === true ? { needsReassignment: true } : {}),
    ...(norm?.flags.needs_decision || fm.needs_decision === true ? { needsDecision: true } : {}),
    handoffPending,
    ...(stagedCount !== undefined ? { stagedCommandsCount: stagedCount } : {}),
    hasAlert: Boolean(alertSummary) || Boolean(alertMeta),
    ...(alertSummary ? { alertSummary } : {}),
    ...(alertMeta ? { alertMeta } : {}),
    ...(nextSummary ? { nextSummary } : {}),
    updatedAt: typeof fm.updated_at === "string" && fm.updated_at.trim()
      ? fm.updated_at.trim()
      : stat?.mtime.toISOString(),
  };
}

function scanObsidianCards(obsidianDir: string, stateDir?: string): ScannedCard[] {
  const cards: ScannedCard[] = [];
  const realVault = existsSync(obsidianDir) ? realpathSync(obsidianDir) : undefined;
  if (!realVault) return cards;
  const pattern = cardCodePattern(loadCardPolicy(obsidianDir, undefined, stateDir).numbering);

  const visit = (dir: string, depth: number): void => {
    if (!existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) visit(full, depth - 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      let realFile: string;
      try {
        realFile = realpathSync(full);
      } catch {
        continue;
      }
      if (!isPathWithinRoot(realVault, realFile)) continue;
      const card = parseScannedCard(realVault, realFile, pattern);
      if (card) cards.push(card);
    }
  };

  for (const folder of CARD_FOLDERS) {
    const path = join(realVault, folder);
    if (existsSync(path) && isPathWithinRoot(realVault, realpathSync(path))) visit(path, 2);
  }
  return cards;
}

function isAllowedCardPath(obsidianDir: string, candidateFile: string): boolean {
  const realVault = existsSync(obsidianDir) ? realpathSync(obsidianDir) : undefined;
  if (!realVault || !existsSync(candidateFile)) return false;
  const realTarget = realpathSync(candidateFile);
  if (!realTarget.toLowerCase().endsWith(".md") || !isPathWithinRoot(realVault, realTarget) || !statSync(realTarget).isFile()) return false;
  return CARD_FOLDERS.some((folder) => {
    const folderPath = join(realVault, folder);
    if (!existsSync(folderPath)) return false;
    const folderRoot = realpathSync(folderPath);
    return isPathWithinRoot(realVault, folderRoot) && isPathWithinRoot(folderRoot, realTarget);
  });
}

function resolveCardByRef(config: RemoteMcpConfig, ref: string): ScannedCard | undefined {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const pattern = cardCodePattern(loadCardPolicy(config.obsidianDir, undefined, config.stateDir).numbering);
  const lower = trimmed.toLowerCase();
  const normalizedRef = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");

  // 1. Direct relative path inside 项目/ or 其他任务/
  if (normalizedRef.endsWith(".md") && !normalizedRef.includes("..")) {
    const direct = resolve(config.obsidianDir, normalizedRef);
    if (isAllowedCardPath(config.obsidianDir, direct)) {
      const realVault = realpathSync(config.obsidianDir);
      const realFile = realpathSync(direct);
      const parsed = parseScannedCard(realVault, realFile, pattern);
      if (parsed) return parsed;
    }
  }

  // 2. Scan Obsidian cards for code, alias, task_id, or relativePath match
  const cards = scanObsidianCards(config.obsidianDir, config.stateDir);
  const matched = cards.find(
    (card) =>
      card.code?.toLowerCase() === lower ||
      card.taskId?.toLowerCase() === lower ||
      card.aliases.some((alias) => alias.toLowerCase() === lower) ||
      card.relativePath.toLowerCase() === normalizedRef.toLowerCase(),
  );
  if (matched) return matched;

  // 3. Fallback: check SQLite mirror_path by task id
  const db = openReadOnlyDatabase(config.projectRoot, config.stateDir);
  if (db) {
    try {
      const row = db
        .prepare("SELECT id, mirror_path FROM tasks WHERE id = ?")
        .get(trimmed) as { id: string; mirror_path: string | null } | undefined;
      if (row?.mirror_path) {
        const candidate = resolve(config.obsidianDir, row.mirror_path);
        if (isAllowedCardPath(config.obsidianDir, candidate)) {
          const realFile = realpathSync(candidate);
          return cards.find((card) => card.filePath === realFile) ?? {
            filePath: realFile,
            relativePath: row.mirror_path.replaceAll("\\", "/"),
            aliases: [],
            taskId: row.id,
          };
        }
      }
    } finally {
      db.close();
    }
  }
  return undefined;
}

function readTailLines(filePath: string, tailLines: number, maxBytes = MAX_READ_CHARS): {
  lines: string;
  truncated: boolean;
  totalLines: number;
} {
  const stat = statSync(filePath);
  const rawText = stat.size > MAX_WORKSPACE_FILE_BYTES
    ? readFileSync(filePath, "utf8").slice(-maxBytes * 2)
    : readFileSync(filePath, "utf8");
  const all = rawText.replaceAll("\r\n", "\n").split("\n");
  const sliced = all.slice(-tailLines).join("\n");
  const truncatedByBytes = sliced.length > maxBytes;
  const content = truncatedByBytes ? sliced.slice(-maxBytes) : sliced;
  return {
    lines: content,
    truncated: truncatedByBytes || all.length > tailLines,
    totalLines: all.length,
  };
}

const LOG_METADATA_CHUNK_BYTES = 32 * 1024;
const MAX_CARD_EVIDENCE_CHARS = 2000;
const AH_EVIDENCE_BLOCK = /<!--\s*ad:evidence\s*-->([\s\S]*?)<!--\s*\/ad:evidence\s*-->/;
const AH_DONE_BLOCK = /<!--\s*ad:done\s*-->([\s\S]*?)<!--\s*\/ad:done\s*-->/;

interface AgentDeckLogMetadata {
  agent?: string;
  model?: string;
  effort?: string;
  session_id?: string;
  started_at?: string;
  finished_at?: string;
  exit_code?: number;
}

function readTextSlices(filePath: string, chunkBytes = LOG_METADATA_CHUNK_BYTES): { head: string; tail: string } {
  const size = statSync(filePath).size;
  if (size <= chunkBytes * 2) {
    const text = readFileSync(filePath, "utf8");
    return { head: text, tail: text };
  }
  const fd = openSync(filePath, "r");
  try {
    const headBuffer = Buffer.alloc(chunkBytes);
    const tailBuffer = Buffer.alloc(chunkBytes);
    const headRead = readSync(fd, headBuffer, 0, chunkBytes, 0);
    const tailRead = readSync(fd, tailBuffer, 0, chunkBytes, size - chunkBytes);
    return {
      head: headBuffer.subarray(0, headRead).toString("utf8"),
      tail: tailBuffer.subarray(0, tailRead).toString("utf8"),
    };
  } finally {
    closeSync(fd);
  }
}

/** Key run metadata Deck Core writes at the top/bottom of .agentdeck/state/tasks/<task>.log. */
function parseAgentDeckLogMetadata(filePath: string): AgentDeckLogMetadata {
  const { head, tail } = readTextSlices(filePath);
  const metadata: AgentDeckLogMetadata = {};
  const run = /^Deck Core run:\s*(.+)$/m.exec(head);
  if (run?.[1]?.trim()) metadata.agent = run[1].trim();
  const model = /^Model:\s*(.+)$/m.exec(head);
  if (model?.[1]?.trim()) {
    const raw = model[1].trim();
    const effort = /\s+·\s+(.+?)\s+effort\s*$/i.exec(raw);
    if (effort) {
      metadata.model = raw.slice(0, effort.index).trim();
      metadata.effort = effort[1]!.trim();
    } else {
      metadata.model = raw;
    }
  }
  const started = /^Started:\s*(.+)$/m.exec(head);
  if (started?.[1]?.trim()) metadata.started_at = started[1].trim();
  const finished = /^Finished:\s*(.+)$/m.exec(tail);
  if (finished?.[1]?.trim()) metadata.finished_at = finished[1].trim();
  const exit = /^Exit code:\s*(-?\d+)\s*$/m.exec(tail);
  if (exit) metadata.exit_code = Number(exit[1]);
  const session = /"sessionId"\s*:\s*"([^"]+)"/.exec(head);
  if (session?.[1]) metadata.session_id = session[1];
  return metadata;
}

/** Flatten the card's `<!-- ad:evidence -->` (or fallback `<!-- ad:done -->`) callout into a short plain-text summary. */
function extractCardEvidence(markdown: string): string | undefined {
  for (const pattern of [AH_EVIDENCE_BLOCK, AH_DONE_BLOCK]) {
    const body = pattern.exec(markdown)?.[1]?.trim();
    if (!body) continue;
    const lines: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (line.startsWith(">")) line = line.replace(/^>\s?/, "").trim();
      const callout = /^\[!ad-[a-z0-9-]+\][+-]?\s*(.*)$/i.exec(line);
      if (callout) {
        line = callout[1]!.trim();
        if (!line) continue;
      }
      if (line) lines.push(line);
    }
    if (lines.length > 0) {
      const summary = lines.join("\n");
      return summary.length > MAX_CARD_EVIDENCE_CHARS ? summary.slice(0, MAX_CARD_EVIDENCE_CHARS) + "…" : summary;
    }
  }
  return undefined;
}

function collectRunJsonFiles(rawRoot: string, maxDepth = 4): string[] {
  const results: string[] = [];
  if (!existsSync(rawRoot)) return results;
  const realRaw = realpathSync(rawRoot);

  const visit = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) visit(full, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith(".run.json")) {
        const real = realpathSync(full);
        if (isPathWithinRoot(realRaw, real)) results.push(real);
      }
    }
  };
  visit(realRaw, maxDepth);
  return results;
}

export function registerRemoteReadOnlyTools(
  server: McpServer,
  config: RemoteMcpConfig,
  auth: OAuthAuthContext = {
    authType: "secret-path",
    agentId: config.agent,
    scopes: [config.mode],
    effectiveMode: config.mode,
  },
): void {
  const workspaceOpts = {
    allowedRoots: config.allowedRoots,
    projectRoutingPath: config.projectRoutingPath,
    projectRoot: config.projectRoot,
  };

  function wrapToolWithScope<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    requiredMode: RemoteMcpMode,
    extractTaskRef: (args: TArgs) => string | undefined,
    handler: (args: TArgs) => Promise<TResult> | TResult,
  ): (args: TArgs) => Promise<TResult> {
    return async (args: TArgs) => {
      const started = Date.now();
      const taskRef = extractTaskRef(args);
      try {
        if (!scopeAllowsMode([auth.effectiveMode], requiredMode)) {
          throw new Error(
            `Forbidden: tool "${toolName}" requires "${requiredMode}" scope (effective mode: "${auth.effectiveMode}").`,
          );
        }
        const result = await handler(args);
        const now = new Date().toISOString();
        recordRemoteAudit(config, {
          timestamp: now,
          agent: auth.agentId,
          ...(auth.clientId ? { clientId: auth.clientId } : {}),
          mode: auth.effectiveMode,
          tool: toolName,
          status: "ok",
          durationMs: Date.now() - started,
          argsSummary: summarizeArgs(args),
        });
        updateRemoteHeartbeat(config, {
          agentId: auth.agentId,
          mode: auth.effectiveMode,
          lastAt: now,
          lastTool: toolName,
          lastStatus: "ok",
          ...(taskRef ? { taskRef } : {}),
        });
        return result;
      } catch (error: unknown) {
        const now = new Date().toISOString();
        const message = error instanceof Error ? error.message : String(error);
        recordRemoteAudit(config, {
          timestamp: now,
          agent: auth.agentId,
          ...(auth.clientId ? { clientId: auth.clientId } : {}),
          mode: auth.effectiveMode,
          tool: toolName,
          status: "error",
          durationMs: Date.now() - started,
          argsSummary: summarizeArgs(args),
          error: message,
        });
        updateRemoteHeartbeat(config, {
          agentId: auth.agentId,
          mode: auth.effectiveMode,
          lastAt: now,
          lastTool: toolName,
          lastStatus: "error",
          ...(taskRef ? { taskRef } : {}),
        });
        throw error;
      }
    };
  }

  function wrapTool<TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    extractTaskRef: (args: TArgs) => string | undefined,
    handler: (args: TArgs) => Promise<TResult> | TResult,
  ): (args: TArgs) => Promise<TResult> {
    return wrapToolWithScope(toolName, "readonly", extractTaskRef, handler);
  }

  // 1. read_context_map
  server.registerTool(
    "read_context_map",
    {
      description:
        "Read the Deck Core shared context MAP.md (hub-level or for a registered project workspace) without side effects.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspace: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional registered project name/alias (e.g. DQ) or path; omit for central hub MAP.md."),
      },
    },
    wrapTool("read_context_map", () => undefined, ({ workspace }) => {
      if (workspace) {
        const { realRoot } = resolveAllowedWorkspace(workspace, workspaceOpts);
        const mapPath = join(realRoot, ".agentdeck/state", "context", "MAP.md");
        if (existsSync(mapPath)) {
          return textReply(readFileSync(mapPath, "utf8"));
        }
        return textReply(regenerateMap(config.projectRoot, realRoot, false));
      }
      const paths = getAgentDeckPaths(config.projectRoot, config.stateDir);
      if (existsSync(paths.map)) {
        return textReply(readFileSync(paths.map, "utf8"));
      }
      return textReply(regenerateMap(config.projectRoot, config.projectRoot, false));
    }),
  );

  // 2. read_context_chunk
  server.registerTool(
    "read_context_chunk",
    {
      description:
        "Read one shared context chunk by id (hub-level or for a registered project workspace) without side effects.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        id: z
          .string()
          .trim()
          .min(1)
          .describe("Lowercase chunk id, such as architecture or api."),
        workspace: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional registered project name/alias or path; omit for central hub chunks."),
      },
    },
    wrapTool("read_context_chunk", () => undefined, ({ id, workspace }) => {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
        throw new Error(`Invalid context chunk id "${id}": use lowercase letters, digits, and single hyphens.`);
      }
      const contextDir = workspace
        ? join(resolveAllowedWorkspace(workspace, workspaceOpts).realRoot, ".agentdeck/state", "context")
        : getAgentDeckPaths(config.projectRoot, config.stateDir).contextDir;
      const chunkFile = join(contextDir, `${id}.md`);
      if (!existsSync(chunkFile)) {
        throw new Error(`Unknown context chunk: ${id}`);
      }
      const realDir = realpathSync(contextDir);
      const realFile = realpathSync(chunkFile);
      if (!isPathWithinRoot(realDir, realFile)) {
        throw new Error(`Context chunk path escapes context directory: ${id}`);
      }
      return textReply(readFileSync(realFile, "utf8"));
    }),
  );

  // 3. read_workstate_snapshot (merged workstate + filtered task ledger)
  server.registerTool(
    "read_workstate_snapshot",
    {
      description:
        "Aggregate current workstate snapshot (alerts, active/pending-review tasks, filtered task list, pending web handoffs & staged commands, and active claims) in a single read-only call.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        recent_hours: z
          .number()
          .min(1)
          .max(720)
          .optional()
          .describe("Lookback window in hours for recent activity (1..720, default: 48)."),
        include_recent_closed: z
          .boolean()
          .optional()
          .describe("Include recently closed/completed/cancelled tasks within recent_hours (default: false)."),
        status: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional filter for the returned tasks array ("active", "all", or an exact status such as "running", "completed", "in_progress").'),
        project: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional project name filter (case-insensitive substring)."),
        agent: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional agent filter (e.g. antigravity, codex, dsh, claude)."),
        include_python_cards: z
          .boolean()
          .optional()
          .describe("Include standalone Python task cards in tasks (default: true)."),
        max_items: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum items per section (1..100, default: 20)."),
      },
    },
    wrapTool("read_workstate_snapshot", () => undefined, ({ recent_hours, include_recent_closed, status, project, agent, include_python_cards, max_items }) => {
      const lookbackHours = recent_hours ?? 48;
      const includeClosed = include_recent_closed ?? false;
      const maxItems = max_items ?? 20;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const cutoffMs = nowMs - lookbackHours * 3600 * 1000;

      const parseUpdatedMs = (raw?: string): number => {
        if (!raw) return 0;
        const trimmed = raw.trim();
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
          const parsed = Date.parse(`${trimmed.replace(" ", "T")}+08:00`);
          if (Number.isFinite(parsed)) return parsed;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : 0;
      };

      const pattern = cardCodePattern(loadCardPolicy(config.obsidianDir, undefined, config.stateDir).numbering);
      const vaultAvailable = statSync(config.obsidianDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
      let tasksAvailable = false;
      let handoffTotal: number | null = null;
      let commandsTotal: number | null = null;
      let claimsTotal: number | null = null;
      const cards = scanObsidianCards(config.obsidianDir, config.stateDir);
      const mergedTaskIds = new Set<string>();
      const cardByTaskId = new Map<string, ScannedCard>();
      for (const card of cards) {
        if (card.taskId) cardByTaskId.set(card.taskId, card);
      }

      interface SnapshotAlert {
        code?: string;
        task_id?: string;
        title: string;
        project?: string;
        status: string;
        blocked?: boolean;
        async?: boolean;
        orphaned?: boolean;
        needs_reassignment?: boolean;
        needs_decision?: boolean;
        review_status?: string;
        reason: string;
        alert_meta?: Record<string, unknown>;
        card_path?: string;
        updated_at?: string;
      }
      interface SnapshotTask {
        code?: string;
        task_id?: string;
        title: string;
        project?: string;
        status: string;
        blocked?: boolean;
        async?: boolean;
        orphaned?: boolean;
        needs_reassignment?: boolean;
        needs_decision?: boolean;
        review_status?: string;
        agent?: string;
        next_summary?: string;
        handoff_pending?: boolean;
        staged_commands_count?: number;
        card_path?: string;
        updated_at?: string;
      }
      interface MergedTask {
        code?: string;
        task_id?: string;
        title: string;
        project?: string;
        status: string;
        blocked?: boolean;
        async?: boolean;
        orphaned?: boolean;
        needs_reassignment?: boolean;
        needs_decision?: boolean;
        agent?: string;
        caller_agent?: string;
        source: string;
        card_path?: string;
        updated_at?: string;
      }

      const alertMap = new Map<string, SnapshotAlert>();
      const activeTaskMap = new Map<string, SnapshotTask>();
      const ledgerByTaskId = new Map<string, MergedTask>();
      const ledgerStandalone: MergedTask[] = [];
      const ledgerReviews = new Map<string, string>();
      const webHandoffs: Array<Record<string, unknown>> = [];
      const stagedCommands: Array<Record<string, unknown>> = [];
      const activeClaims: Array<Record<string, unknown>> = [];

      let db;
      const suppressedCardlessIds = new Set<string>();
      try {
        db = openReadOnlyDatabase(config.projectRoot, config.stateDir);
      } catch {
        // The snapshot can still report Vault sections when SQLite is unavailable.
      }
      if (db) {
        try {
          const readTasks = () => db
            .prepare(`
              SELECT id, agent, status, title, prompt, project_name, mirror_path, caller_agent, error, updated_at, finished_at, no_card, dismissed_at, parent_id
              FROM tasks
              ORDER BY updated_at DESC
            `)
            .all() as Array<{
              id: string;
              agent: string;
              status: string;
              title: string | null;
              prompt: string;
              project_name: string | null;
              mirror_path: string | null;
              caller_agent: string | null;
              error: string | null;
              updated_at: string;
              finished_at: string | null;
              no_card: number | null;
              dismissed_at: string | null;
              parent_id: string | null;
            }>;

          let taskRows: ReturnType<typeof readTasks> = [];
          try {
            taskRows = readTasks();
            tasksAvailable = true;
          } catch {
            // Read notice, staged command, and claim sections independently.
          }
          const latestReviewByTask = latestReviews(db);
          for (const [id, rev] of latestReviewByTask) ledgerReviews.set(id, rev);

          const tasksById = new Map(taskRows.map(row => [row.id, row]));
          const isTerminalTask = (taskId?: string | null): boolean => {
            if (!taskId) return false;
            const card = cardByTaskId.get(taskId);
            if (card) {
              if (card.coordinator) return true;
              if (card.status) {
                const st = lifecycle(card).status;
                return st === "closed" || st === "cancelled";
              }
            }
            const task = tasksById.get(taskId);
            if (!task) return false;
            const st = canonicalCardStatus(task.status);
            return st === "closed" || st === "cancelled";
          };
          const isParentTerminal = (parentId: string | null): boolean => isTerminalTask(parentId);

          const stagedCountByTask = new Map<string, number>();
          try {
            const stagedRows = db
              .prepare(`
                SELECT sc.id, sc.task_id, sc.command, sc.cwd, sc.purpose, sc.revision, sc.created_at
                FROM staged_commands sc
                WHERE sc.status = 'staged'
                ORDER BY sc.created_at DESC
              `)
              .all() as Array<{
                id: string;
                task_id: string;
                command: string;
                cwd: string;
                purpose: string;
                revision: number;
                created_at: string;
              }>;
            const activeStagedRows = stagedRows.filter((row) => !isTerminalTask(row.task_id));
            for (const row of activeStagedRows) {
              stagedCountByTask.set(row.task_id, (stagedCountByTask.get(row.task_id) ?? 0) + 1);
            }
            for (const row of activeStagedRows.slice(0, maxItems)) {
              const card = cardByTaskId.get(row.task_id);
              const task = tasksById.get(row.task_id);
              stagedCommands.push({
                id: row.id,
                task_id: row.task_id,
                code: card?.code ?? (task?.mirror_path ? extractCodeFromFilename(task.mirror_path, pattern) : undefined),
                title: card?.title ?? task?.title ?? row.task_id,
                command: row.command.length > 200 ? `${row.command.slice(0, 199)}…` : row.command,
                cwd: row.cwd,
                purpose: row.purpose,
                revision: row.revision,
                created_at: row.created_at,
              });
            }
            commandsTotal = activeStagedRows.length;
          } catch {
            // Best-effort staged command lookup.
          }

          for (const row of taskRows) {
            const card = cardByTaskId.get(row.id);
            const title = card?.title ?? (row.title?.trim() || row.prompt.split(/\r?\n/)[0]?.trim() || row.id);
            const code = card?.code ?? (row.mirror_path ? extractCodeFromFilename(row.mirror_path, pattern) : undefined);
            const cardPath = card?.relativePath ?? row.mirror_path?.replaceAll("\\", "/") ?? undefined;
            const updatedAt = card?.updatedAt ?? (row.updated_at || row.finished_at || undefined);
            const reviewStatus = card?.reviewStatus ?? latestReviewByTask.get(row.id);
            mergedTaskIds.add(row.id);
            if (card?.coordinator) continue;
            // Markdown card status is the single source of truth whenever a card exists on disk.
            const effectiveStatus = card?.status ?? row.status;
            const state = lifecycle({
              status: effectiveStatus,
              reviewStatus,
              blocked: card?.blocked,
              async: card?.async,
              orphaned: card?.orphaned,
              needsReassignment: card?.needsReassignment,
              needsDecision: card?.needsDecision,
              handoffPending: card?.handoffPending,
            });
            const normalizedStatus = state.status || effectiveStatus;
            const isCardless = !card && (row.no_card === 1 || !row.mirror_path);
            const rawLower = (row.status || "").trim().toLowerCase();
            const updatedMs = parseUpdatedMs(updatedAt);
            const suppressCardless = isCardless && (
              Boolean(row.dismissed_at) ||
              isParentTerminal(row.parent_id) ||
              rawLower === "completed" ||
              rawLower === "closed" ||
              rawLower === "cancelled" ||
              ((rawLower === "failed" || rawLower === "orphaned") && updatedMs < cutoffMs)
            );
            if (suppressCardless) suppressedCardlessIds.add(row.id);
            ledgerByTaskId.set(row.id, {
              code,
              task_id: row.id,
              title,
              project: card?.project ?? row.project_name ?? undefined,
              status: normalizedStatus,
              ...(state.flags.blocked ? { blocked: true } : {}),
              ...(state.flags.async ? { async: true } : {}),
              ...(state.flags.orphaned ? { orphaned: true } : {}),
              ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
              ...(state.flags.needs_decision ? { needs_decision: true } : {}),
              agent: card?.agent ?? row.agent,
              caller_agent: row.caller_agent ?? undefined,
              source: "agentdeck",
              card_path: cardPath,
              updated_at: updatedAt,
            });
            const statusLower = normalizedStatus.toLowerCase();
            const isAlert = ALERT_STATUSES.has(statusLower) || state.flags.blocked || state.flags.orphaned
              || state.flags.needs_reassignment || state.flags.needs_decision || reviewStatus === "failed"
              || Boolean(row.error?.trim()) || Boolean(card?.hasAlert);
            if (isAlert && state.current && !suppressCardless) {
              alertMap.set(row.id, {
                code,
                task_id: row.id,
                title,
                project: card?.project ?? row.project_name ?? undefined,
                status: normalizedStatus,
                ...(state.flags.blocked ? { blocked: true } : {}),
                ...(state.flags.async ? { async: true } : {}),
                ...(state.flags.orphaned ? { orphaned: true } : {}),
                ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
                ...(state.flags.needs_decision ? { needs_decision: true } : {}),
                ...(reviewStatus ? { review_status: reviewStatus } : {}),
                reason: row.error?.trim() || card?.alertSummary
                  || (state.flags.blocked ? "blocked" : state.flags.orphaned ? "orphaned"
                    : state.flags.needs_reassignment ? "needs_reassignment"
                    : state.flags.needs_decision ? "needs_decision"
                    : reviewStatus === "failed" ? "review_failed" : row.status),
                ...(card?.alertMeta ? { alert_meta: card.alertMeta } : {}),
                card_path: cardPath,
                updated_at: updatedAt,
              });
            }

            const isActive = state.current;
            const isRecentClosed = includeClosed && state.group === "history" && updatedMs >= cutoffMs;
            if ((isActive && !suppressCardless) || (isRecentClosed && !isCardless)) {
              const stagedCount = commandsTotal !== null ? stagedCountByTask.get(row.id) ?? 0 : card?.stagedCommandsCount;
              activeTaskMap.set(row.id, {
                code,
                task_id: row.id,
                title,
                project: card?.project ?? row.project_name ?? undefined,
                status: normalizedStatus,
                ...(state.flags.blocked ? { blocked: true } : {}),
                ...(state.flags.async ? { async: true } : {}),
                ...(state.flags.orphaned ? { orphaned: true } : {}),
                ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
                ...(state.flags.needs_decision ? { needs_decision: true } : {}),
                ...(reviewStatus ? { review_status: reviewStatus } : {}),
                agent: card?.agent ?? row.agent,
                ...(card?.nextSummary ? { next_summary: card.nextSummary } : {}),
                ...(card?.handoffPending ? { handoff_pending: true } : {}),
                ...(stagedCount && stagedCount > 0 ? { staged_commands_count: stagedCount } : {}),
                card_path: cardPath,
                updated_at: updatedAt,
              });
            }
          }

          // Pending web_handoff notices (including broadcast recipient_agent IS NULL).
          try {
            const noticeRows = db
              .prepare(`
                SELECT id, recipient_agent, task_id, message, created_at, COUNT(*) OVER () AS total
                FROM notices
                WHERE delivered_at IS NULL AND kind = 'web_handoff'
                ORDER BY id DESC
                LIMIT ?
              `)
              .all(maxItems) as Array<{
                id: number;
                recipient_agent: string | null;
                task_id: string | null;
                message: string;
                created_at: string;
                total: number;
              }>;
            handoffTotal = noticeRows[0]?.total ?? 0;
            for (const row of noticeRows) {
              let parsed: Record<string, unknown> = {};
              try {
                const obj = JSON.parse(row.message) as unknown;
                if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                  parsed = obj as Record<string, unknown>;
                }
              } catch {
                parsed = { summary: row.message };
              }
              webHandoffs.push({
                notice_id: row.id,
                target_agent: row.recipient_agent ?? (typeof parsed.targetAgent === "string" ? parsed.targetAgent : null),
                broadcast: row.recipient_agent === null,
                task_id: row.task_id ?? (typeof parsed.taskId === "string" ? parsed.taskId : undefined),
                card_code: typeof parsed.cardCode === "string" ? parsed.cardCode : undefined,
                card_path: typeof parsed.cardPath === "string" ? parsed.cardPath : undefined,
                from: typeof parsed.from === "string" ? parsed.from : undefined,
                summary: typeof parsed.summary === "string" ? parsed.summary : row.message,
                suggested_scope: Array.isArray(parsed.suggestedScope) ? parsed.suggestedScope : [],
                created_at: row.created_at,
              });
            }
          } catch {
            // Best-effort notice lookup.
          }

          // Active claims
          try {
            const claimRows = db
              .prepare(`
                SELECT id, agent, task_id, card_ref, path_pattern, intent, expires_at, COUNT(*) OVER () AS total
                FROM claims
                WHERE expires_at > ?
                ORDER BY expires_at ASC
                LIMIT ?
              `)
              .all(nowIso, maxItems) as Array<{
                id: string;
                agent: string;
                task_id: string | null;
                card_ref: string | null;
                path_pattern: string;
                intent: string;
                expires_at: string;
                total: number;
              }>;
            claimsTotal = claimRows[0]?.total ?? 0;
            for (const row of claimRows) {
              activeClaims.push({
                id: row.id,
                agent: row.agent,
                ...(row.task_id ? { task_id: row.task_id } : {}),
                ...(row.card_ref ? { card_ref: row.card_ref } : {}),
                path_pattern: row.path_pattern,
                intent: row.intent,
                expires_at: row.expires_at,
              });
            }
          } catch {
            // Best-effort claims lookup.
          }

        } finally {
          db.close();
        }
      }

      // Merge standalone Python/Vault cards into alerts, active_tasks, and task ledger.
      for (const card of cards) {
        const key = card.taskId ?? card.relativePath;
        if (card.coordinator) {
          if (card.taskId) ledgerByTaskId.delete(card.taskId);
          continue;
        }
        if (card.reviewStatus) ledgerReviews.set(key, card.reviewStatus);
        if (!mergedTaskIds.has(key)) {
          const state = lifecycle(card);
          const statusLower = (card.status ? state.status : "").toLowerCase();
          const isAlert = ALERT_STATUSES.has(statusLower) || state.flags.blocked || state.flags.orphaned
            || state.flags.needs_reassignment || state.flags.needs_decision || card.reviewStatus === "failed" || Boolean(card.hasAlert);
          if (isAlert && state.current && !alertMap.has(key)) {
            alertMap.set(key, {
              code: card.code,
              task_id: card.taskId,
              title: card.title ?? basename(card.relativePath, ".md"),
              project: card.project,
              status: card.status ? state.status : "unknown",
              ...(state.flags.blocked ? { blocked: true } : {}),
              ...(state.flags.async ? { async: true } : {}),
              ...(state.flags.orphaned ? { orphaned: true } : {}),
              ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
              ...(state.flags.needs_decision ? { needs_decision: true } : {}),
              ...(card.reviewStatus ? { review_status: card.reviewStatus } : {}),
              reason: card.alertSummary
                || (state.flags.blocked ? "blocked" : state.flags.orphaned ? "orphaned"
                  : state.flags.needs_reassignment ? "needs_reassignment"
                  : state.flags.needs_decision ? "needs_decision"
                  : card.reviewStatus === "failed" ? "review_failed" : card.status ?? "alert"),
              card_path: card.relativePath,
              updated_at: card.updatedAt,
            });
          }

          const isActive = state.current;
          const isRecentClosed = includeClosed && state.group === "history" && parseUpdatedMs(card.updatedAt) >= cutoffMs;
          if ((isActive || isRecentClosed) && !activeTaskMap.has(key)) {
            activeTaskMap.set(key, {
              code: card.code,
              task_id: card.taskId,
              title: card.title ?? basename(card.relativePath, ".md"),
              project: card.project,
              status: card.status ? state.status : "unknown",
              ...(state.flags.blocked ? { blocked: true } : {}),
              ...(state.flags.async ? { async: true } : {}),
              ...(state.flags.orphaned ? { orphaned: true } : {}),
              ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
              ...(state.flags.needs_decision ? { needs_decision: true } : {}),
              ...(card.reviewStatus ? { review_status: card.reviewStatus } : {}),
              agent: card.agent,
              ...(card.nextSummary ? { next_summary: card.nextSummary } : {}),
              ...(card.handoffPending ? { handoff_pending: true } : {}),
              ...(card.stagedCommandsCount && card.stagedCommandsCount > 0 ? { staged_commands_count: card.stagedCommandsCount } : {}),
              card_path: card.relativePath,
              updated_at: card.updatedAt,
            });
          }
        }
        if (card.taskId && ledgerByTaskId.has(card.taskId)) {
          const existing = ledgerByTaskId.get(card.taskId)!;
          existing.code ||= card.code;
          if (card.status) {
            const s = lifecycle(card);
            existing.status = s.status;
          }
          existing.card_path ||= card.relativePath;
          existing.project ||= card.project;
          continue;
        }
        if (include_python_cards === false && card.source !== "agentdeck") continue;
        ledgerStandalone.push({
          code: card.code,
          task_id: card.taskId,
          title: card.title ?? basename(card.relativePath, ".md"),
          project: card.project,
          status: card.status ? lifecycle(card).status : "unknown",
          ...(card.blocked ? { blocked: true } : {}),
          ...(card.async ? { async: true } : {}),
          ...(card.orphaned ? { orphaned: true } : {}),
          ...(card.needsReassignment ? { needs_reassignment: true } : {}),
          ...(card.needsDecision ? { needs_decision: true } : {}),
          agent: card.agent,
          source: card.source ?? "card",
          card_path: card.relativePath,
          updated_at: card.updatedAt,
        });
      }

      const sortByUpdatedDesc = <T extends { updated_at?: string }>(arr: T[]): T[] =>
        arr.sort((a, b) => parseUpdatedMs(b.updated_at) - parseUpdatedMs(a.updated_at));

      const projectNeedle = project?.trim().toLowerCase();
      const agentNeedle = agent?.trim().toLowerCase();
      const matchesScope = <T extends { project?: string; agent?: string }>(item: T): boolean => {
        if (projectNeedle && !(item.project ?? "").toLowerCase().includes(projectNeedle)) return false;
        if (agentNeedle && (item.agent ?? "").toLowerCase() !== agentNeedle) return false;
        return true;
      };

      const filteredAlerts = [...alertMap.values()].filter((item) => !projectNeedle || (item.project ?? "").toLowerCase().includes(projectNeedle));
      const filteredActiveTasks = [...activeTaskMap.values()].filter(matchesScope);
      const alerts = sortByUpdatedDesc(filteredAlerts).slice(0, maxItems);
      const activeTasks = sortByUpdatedDesc(filteredActiveTasks).slice(0, maxItems);

      let mergedTasks = [...ledgerByTaskId.values(), ...ledgerStandalone];
      if (status && status.toLowerCase() !== "all") {
        const wanted = status.toLowerCase();
        mergedTasks = wanted === "active"
          ? mergedTasks.filter((item) => !(item.task_id && suppressedCardlessIds.has(item.task_id)) && lifecycle({ status: item.status, reviewStatus: ledgerReviews.get(item.task_id ?? item.card_path ?? "") }).current)
          : mergedTasks.filter((item) => item.status.toLowerCase() === wanted || item.status.toLowerCase() === canonicalCardStatus(wanted));
      }
      mergedTasks = mergedTasks.filter(matchesScope);
      mergedTasks.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
      const cappedTasks = mergedTasks.slice(0, maxItems);

      const counts = {
        alerts: vaultAvailable || tasksAvailable ? filteredAlerts.length : null,
        active_tasks: vaultAvailable || tasksAvailable ? filteredActiveTasks.length : null,
        web_handoffs: handoffTotal,
        staged_commands: commandsTotal,
        active_claims: claimsTotal,
        tasks: vaultAvailable || tasksAvailable ? mergedTasks.length : null,
      };
      const returnedCounts = {
        alerts: alerts.length, active_tasks: activeTasks.length, web_handoffs: webHandoffs.length,
        staged_commands: stagedCommands.length, active_claims: activeClaims.length,
        tasks: cappedTasks.length,
      };
      return jsonReply({
        generated_at: nowIso,
        recent_hours: lookbackHours,
        digest: Object.entries(counts).map(([name, total]) => name + "=" + (total ?? "unavailable")).join(" · "),
        counts,
        returned_counts: returnedCounts,
        availability: {
          vault: vaultAvailable,
          tasks: tasksAvailable,
          ...Object.fromEntries(Object.entries(counts).map(([name, total]) => [name, total !== null])),
        },
        alerts,
        active_tasks: activeTasks,
        tasks_total: mergedTasks.length,
        tasks: cappedTasks,
        pending_handoffs: {
          web_handoffs: webHandoffs,
          staged_commands: stagedCommands,
        },
        active_claims: activeClaims,
      });
    }),
  );

  // 3c. read_hub_overview
  server.registerTool(
    "read_hub_overview",
    {
      description:
        "Read a project_hub or sub_hub coordinator card together with its direct children and aggregated status summary in a single call.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        ref: z.string().trim().min(1).describe("Coordinator card code (e.g. ad-dk.16.8), task_id, relative card path, or project name."),
        include_archived: z.boolean().optional().describe("Include closed, cancelled, or archived children (default: false)."),
        max_children: z.number().int().min(1).max(200).optional().describe("Maximum child cards to return (1..200, default: 50)."),
      },
    },
    wrapTool("read_hub_overview", ({ ref }) => ref, ({ ref, include_archived, max_children }) => {
      const vaultCards = listVaultCards(config.obsidianDir, config.stateDir);
      let target = findVaultCard(config.obsidianDir, ref, config.stateDir);
      if (!target) {
        const needle = ref.trim().toLowerCase();
        target = vaultCards.find((c) => c.adType === "project_hub" && c.project?.toLowerCase() === needle)
          ?? matchVaultCard(vaultCards, ref, config.obsidianDir);
      }
      if (!target) {
        throw new Error(`Hub card not found for reference "${ref}".`);
      }
      if (!isCoordinatorCardKind(target.adType)) {
        throw new Error(`Card "${target.code || target.relativePath}" is an execution task (${target.adType}); use read_task_card instead.`);
      }

      const fullPath = resolve(config.obsidianDir, target.relativePath);
      const raw = existsSync(fullPath) ? readFileSync(fullPath, "utf8") : "";
      const extractHubBlock = (name: string): string | undefined => {
        const re = new RegExp(`<!--\\s*ad:${name}\\s*-->([\\s\\S]*?)<!--\\s*/ad:${name}\\s*-->`);
        const m = re.exec(raw);
        if (!m?.[1]) return undefined;
        const text = m[1].trim();
        return text || undefined;
      };

      const directChildren = vaultCards.filter((card) => {
        if (card.relativePath === target!.relativePath || card.adType === "project_hub") return false;
        if (target!.adType === "project_hub") {
          if (card.project !== target!.project) return false;
          if (!card.parent) return true;
          const resolvedParent = matchVaultCard(vaultCards, card.parent, config.obsidianDir);
          return resolvedParent?.relativePath === target!.relativePath;
        }
        if (!card.parent) return false;
        const resolvedParent = matchVaultCard(vaultCards, card.parent, config.obsidianDir);
        return resolvedParent?.relativePath === target!.relativePath;
      });

      const byStatus: Record<string, number> = {};
      let activeCount = 0;
      let subHubs = 0;
      let tasks = 0;
      for (const child of directChildren) {
        const st = (child.status || (child.adType === "sub_hub" ? "active" : "open")).toLowerCase();
        byStatus[st] = (byStatus[st] ?? 0) + 1;
        if (child.adType === "sub_hub") {
          subHubs += 1;
          if (st !== "archived") activeCount += 1;
        } else {
          tasks += 1;
          if (lifecycle(child).current) activeCount += 1;
        }
      }

      const showArchived = include_archived === true;
      const visibleChildren = directChildren
        .filter((child) => {
          if (showArchived) return true;
          const st = (child.status || "").toLowerCase();
          return st !== "closed" && st !== "cancelled" && st !== "archived";
        })
        .sort((a, b) => a.code.localeCompare(b.code, "en", { numeric: true }));

      const capped = visibleChildren.slice(0, max_children ?? 50).map((child) => ({
        ad_type: child.adType,
        code: child.code,
        task_id: child.taskId,
        title: child.title,
        status: child.status,
        ...(child.reviewStatus ? { review_status: child.reviewStatus } : {}),
        ...(child.parent ? { parent: child.parent } : {}),
        card_path: child.relativePath,
        updated_at: child.updatedAt,
      }));

      return jsonReply({
        hub: {
          ad_type: target.adType,
          code: target.code,
          task_id: target.taskId,
          title: target.title,
          project: target.project,
          status: target.status,
          ...(target.parent ? { parent: target.parent } : {}),
          ...(target.workspace ? { workspace: target.workspace } : {}),
          card_path: target.relativePath,
          updated_at: target.updatedAt,
          ...(extractHubBlock("hub-goal") ? { goal: extractHubBlock("hub-goal") } : {}),
          ...(extractHubBlock("hub-notes") ? { notes: extractHubBlock("hub-notes") } : {}),
        },
        summary: {
          total: directChildren.length,
          active: activeCount,
          sub_hubs: subHubs,
          tasks,
          by_status: byStatus,
        },
        children_returned: capped.length,
        children: capped,
      });
    }),
  );

  // 3d. read_workspace_routing_policy
  server.registerTool(
    "read_workspace_routing_policy",
    {
      description:
        "Read effective Remote MCP mode, project routing, registered workspaces, card numbering/governance policy, and configured SSH targets.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        include_workspaces: z.boolean().optional().describe("Include expanded list of registered workspaces (default: true)."),
      },
    },
    wrapTool("read_workspace_routing_policy", () => undefined, ({ include_workspaces }) => {
      const targets = loadRemoteTargets(config.projectRoot, {
        stateDir: config.stateDir,
        targetsPath: config.remoteTargetsPath,
      });
      const routes = loadProjectRoutes(config.projectRoot, config.projectRoutingPath, config.stateDir);
      const policy = loadCardPolicy(config.obsidianDir, config.projectRoutingPath, config.stateDir);
      const workspaces = include_workspaces === false ? undefined : listRegisteredWorkspaces(workspaceOpts);
      return jsonReply({
        mode: auth.effectiveMode,
        agent: auth.agentId,
        project_routing: routes,
        card_policy: policy,
        ...(workspaces ? { registered_workspaces: workspaces } : {}),
        remote_targets: Object.entries(targets.targets).map(([id, target]) => ({
          id,
          ssh_host: target.sshHost,
          allowed_roots: Object.keys(target.allowedRoots),
          queue_type: target.queueAdapter.type,
        })),
      });
    }),
  );

  // 3b. routing_telemetry
  server.registerTool(
    "routing_telemetry",
    {
      description:
        "Read-only execution telemetry aggregated by (agent, model, effort) from task_runs, .run.json manifests, and Vault review_status.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        days: z.number().int().min(1).max(365).optional().describe("Lookback window in days (default 30)"),
        project: z.string().trim().min(1).optional().describe("Optional project name filter"),
        agent: z.string().trim().min(1).optional().describe("Optional agent filter"),
        min_samples: z.number().int().min(1).max(100).optional().describe("Minimum runs per bucket (default 1)"),
      },
    },
    wrapTool("routing_telemetry", () => undefined, ({ days, project, agent, min_samples }) => {
      const telemetry = computeRoutingTelemetry({
        projectRoot: config.projectRoot,
        obsidianDir: config.obsidianDir,
        stateDir: config.stateDir,
        days,
        project,
        agent,
        minSamples: min_samples,
      });
      return jsonReply(telemetry);
    }),
  );

  // 4. read_task_card
  server.registerTool(
    "read_task_card",
    {
      description:
        "Read an Obsidian task card by short code (e.g. ad-ex.1), task_id, or vault-relative card path. Supports line-range mode (default) or structured summary slice mode.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        ref: z
          .string()
          .trim()
          .min(1)
          .describe("Task short code, task_id, or relative path under a project or inbox folder."),
        start_line: z.number().int().min(1).max(1_000_000).optional().describe("1-based starting line (default: 1)."),
        max_lines: z.number().int().min(1).max(400).optional().describe("Maximum lines to return (1..400, default: 250)."),
        view: z
          .enum(["lines", "summary", "resume"])
          .optional()
          .describe('For takeover use "resume". Read mode: "lines" (default, backward-compatible) or "summary" (overview + recent N interaction rounds).'),
        recent_rounds: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .describe('Number of latest interaction rounds in summary mode (0..20, default: 2; passing this auto-selects view="summary").'),
        include_details: z
          .boolean()
          .optional()
          .describe("Include constraints/acceptance/evidence/staged_commands summaries in summary mode (default: true)."),
      },
    },
    wrapTool("read_task_card", ({ ref }) => ref, ({ ref, start_line, max_lines, view, recent_rounds, include_details }) => {
      const lineOptions = start_line !== undefined || max_lines !== undefined;
      const summaryOptions = recent_rounds !== undefined || include_details !== undefined;
      const effectiveView = view ?? (summaryOptions ? "summary" : "lines");
      if ((effectiveView === "summary" && lineOptions) || (effectiveView === "lines" && summaryOptions)) {
        throw new Error("Line-range options and summary options cannot be combined.");
      }
      const card = resolveCardByRef(config, ref);
      if (!card) {
        throw new Error(`Task card not found for reference "${ref}".`);
      }
      if (!isAllowedCardPath(config.obsidianDir, card.filePath)) {
        throw new Error(`Resolved card path is outside allowed Obsidian card directories.`);
      }
      const raw = readCardText(card.filePath, MAX_CARD_BYTES, true).replace(/^\uFEFF/, "");
      const normalized = raw.replaceAll("\r\n", "\n");
      const lines = normalized.length === 0 ? [] : normalized.split("\n");

      if (effectiveView === "resume") return jsonReply({ view: "resume", card_path: card.relativePath, ...resumeView(normalized) });
      if (effectiveView === "summary") {
        const roundsLimit = recent_rounds ?? 2;
        const includeDetails = include_details ?? true;
        let fm: Record<string, unknown> = {};
        let body = normalized;
        if (normalized.startsWith("---\n")) {
          const endIdx = normalized.indexOf("\n---\n", 4);
          if (endIdx >= 0) {
            try {
              const parsed = parseYaml(normalized.slice(4, endIdx));
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                fm = parsed as Record<string, unknown>;
              }
            } catch {
              // Ignore malformed frontmatter.
            }
            body = normalized.slice(endIdx + 5);
          }
        }
        const extractTaggedBlock = (tag: string): string | undefined => {
          const start = `<!-- ad:${tag} -->`;
          const end = `<!-- /ad:${tag} -->`;
          const s = body.indexOf(start);
          const e = body.indexOf(end);
          if (s < 0 || e < 0 || e < s) return undefined;
          const inner = body.slice(s + start.length, e).trim();
          return inner || undefined;
        };
        const { rounds: roundChunks, details: detailSections } = splitCardSummarySections(body);
        const selectedRounds = roundChunks.slice(0, roundsLimit).map((chunk) => {
          const firstNl = chunk.indexOf("\n");
          const heading = firstNl >= 0 ? chunk.slice(3, firstNl).trim() : chunk.slice(3).trim();
          return {
            heading,
            content: chunk.length > 4000 ? `${chunk.slice(0, 3999)}…` : chunk,
          };
        });

        const metaKeys = [
          "title", "status", "review_status", "project", "agent", "model", "models",
          "effort", "parent", "derived_from", "depends_on", "related", "cancel_reason", "updated_at",
          "handoff_pending", "staged_commands_count",
        ];
        const meta: Record<string, unknown> = {};
        for (const k of metaKeys) {
          if (fm[k] !== undefined && fm[k] !== null) meta[k] = fm[k];
        }

        const overview: Record<string, string> = {};
        for (const tag of ["alert", "goal", "status", "next", "done"] as const) {
          const val = extractTaggedBlock(tag);
          if (val) overview[tag] = val.slice(0, 3000);
        }

        const details: Record<string, string> = {};
        if (includeDetails) {
          for (const tag of ["constraints", "acceptance", "evidence", "staged_commands"] as const) {
            const val = extractTaggedBlock(tag);
            if (val) details[tag] = val.length > 3000 ? `${val.slice(0, 2999)}…` : val;
          }
        }

        return jsonReply({
          code: card.code,
          task_id: card.taskId,
          card_path: card.relativePath,
          view: "summary",
          total_lines: lines.length,
          meta,
          overview,
          recent_interactions: {
            total_rounds: roundChunks.length,
            returned_rounds: selectedRounds.length,
            rounds: selectedRounds,
          },
          ...(includeDetails ? { details: { ...details, sections: detailSections.map(section => section.slice(0, 3000)).slice(0, 10) } } : {}),
        });
      }

      const maxCap = Math.min(400, max_lines ?? 250);
      // Allow up to 400 lines specifically for task cards.
      const start = Math.max(1, start_line ?? 1);
      const end = Math.min(lines.length, start - 1 + maxCap);
      const selected = lines.slice(start - 1, end);
      let out = "";
      let count = 0;
      let clippedLine: number | undefined;
      for (const line of selected) {
        const next = (count > 0 ? "\n" : "") + line;
        if (out.length + next.length > MAX_READ_CHARS) {
          if (count === 0) {
            out = line.slice(0, MAX_READ_CHARS - 1) + "…";
            clippedLine = start;
            count = 1;
          }
          break;
        }
        out += next;
        count += 1;
      }
      const endLine = Math.min(lines.length, start - 1 + count);
      return jsonReply({
        code: card.code,
        task_id: card.taskId,
        card_path: card.relativePath,
        start_line: start,
        end_line: endLine,
        total_lines: lines.length,
        returned_lines: count,
        ...(endLine < lines.length ? { next_start_line: endLine + 1 } : {}),
        ...(clippedLine !== undefined ? { clipped_line: clippedLine } : {}),
        truncated: clippedLine !== undefined || endLine < lines.length,
        content: out,
      });
    }),
  );

  // 5. read_evidence
  server.registerTool(
    "read_evidence",
    {
      description:
        "Read structured execution evidence (.run.json metadata and optional log tails) under .agentdeck/raw/ and .agentdeck/state/tasks/.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        task_ref: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Task short code or task_id."),
        run_id: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Specific run_id from a .run.json record."),
        include_log_tail: z
          .boolean()
          .optional()
          .describe("Include tail of associated log file (default: true)."),
        tail_lines: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Number of trailing log lines to include (1..200, default: 80)."),
      },
    },
    wrapTool("read_evidence", ({ task_ref, run_id }) => task_ref ?? run_id, ({ task_ref, run_id, include_log_tail, tail_lines }) => {
      if (!task_ref && !run_id) {
        throw new Error("Provide at least one of task_ref or run_id.");
      }
      const rawDir = join(config.projectRoot, ".agentdeck", "raw");
      const tasksDir = getAgentDeckPaths(config.projectRoot, config.stateDir).tasksDir;
      const resolvedCard = task_ref ? resolveCardByRef(config, task_ref) : undefined;
      const targetTaskId = resolvedCard?.taskId ?? task_ref;
      const wantedRunId = run_id?.toLowerCase();
      const wantTail = include_log_tail !== false;
      const tailCount = tail_lines ?? 80;

      // Source 3: the card's own ad:evidence summary. Best-effort; a card that
      // carries no evidence block simply contributes nothing.
      let cardEvidence: { code?: string; card_path: string; summary: string } | undefined;
      if (resolvedCard && isAllowedCardPath(config.obsidianDir, resolvedCard.filePath)) {
        try {
          const summary = extractCardEvidence(readFileSync(resolvedCard.filePath, "utf8"));
          if (summary) {
            cardEvidence = {
              ...(resolvedCard.code ? { code: resolvedCard.code } : {}),
              card_path: resolvedCard.relativePath,
              summary,
            };
          }
        } catch {
          // Evidence aggregation must never fail the read-only tool.
        }
      }

      const candidateFiles: string[] = [];
      if (existsSync(rawDir)) {
        const realRaw = realpathSync(rawDir);
        const byIdDir = targetTaskId ? join(realRaw, "by-id", targetTaskId) : undefined;
        if (byIdDir && existsSync(byIdDir) && isPathWithinRoot(realRaw, realpathSync(byIdDir))) {
          candidateFiles.push(...collectRunJsonFiles(byIdDir, 1));
        }
        if (resolvedCard?.rawKey) {
          const keyedDir = resolve(realRaw, resolvedCard.rawKey);
          if (existsSync(keyedDir) && isPathWithinRoot(realRaw, realpathSync(keyedDir))) {
            candidateFiles.push(...collectRunJsonFiles(keyedDir, 1));
          }
        }
        if (candidateFiles.length === 0) {
          candidateFiles.push(...collectRunJsonFiles(realRaw, 4));
        }
      }

      const uniqueFiles = [...new Set(candidateFiles)];
      const runs: Array<Record<string, unknown>> = [];
      const realRawRoot = existsSync(rawDir) ? realpathSync(rawDir) : undefined;
      const promptMeta: Array<Record<string, unknown>> = [];

      if (targetTaskId && realRawRoot) {
        const byIdDir = join(realRawRoot, "by-id", targetTaskId);
        if (existsSync(byIdDir) && isPathWithinRoot(realRawRoot, realpathSync(byIdDir))) {
          const promptFiles = readdirSync(byIdDir)
            .filter((name) => /^round-\d+_prompt\.json$/i.test(name))
            .sort((a, b) => b.localeCompare(a))
            .slice(0, 5);
          for (const fileName of promptFiles) {
            const fullPromptFile = join(byIdDir, fileName);
            try {
              const parsed = JSON.parse(readFileSync(fullPromptFile, "utf8")) as Record<string, unknown>;
              promptMeta.push({
                round: parsed.round,
                prompt_hash: parsed.prompt_hash,
                execution_root: parsed.execution_root,
                project_root: parsed.project_root,
                permission: parsed.permission,
                agent: parsed.agent,
                model: parsed.model ?? null,
                created_at: parsed.created_at,
                locator: relative(realRawRoot, fullPromptFile).replaceAll("\\", "/"),
                ...(typeof parsed.effective_prompt === "string"
                  ? { effective_prompt_preview: parsed.effective_prompt.slice(0, 1500) }
                  : {}),
              });
            } catch {
              // Ignore malformed prompt artifacts.
            }
          }
        }
      }

      let effectiveTaskId = targetTaskId;
      for (const file of uniqueFiles) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        } catch {
          continue;
        }
        const fileRunId = typeof parsed.run_id === "string" ? parsed.run_id : undefined;
        const fileTaskId = typeof parsed.task_id === "string" ? parsed.task_id : undefined;
        if (wantedRunId && fileRunId?.toLowerCase() !== wantedRunId) continue;
        if (!wantedRunId && targetTaskId) {
          const matchesTask =
            fileTaskId?.toLowerCase() === targetTaskId.toLowerCase() ||
            (resolvedCard?.code && typeof parsed.transcript === "string" && parsed.transcript.toLowerCase().includes(resolvedCard.code.toLowerCase())) ||
            file.toLowerCase().includes(targetTaskId.toLowerCase());
          if (!matchesTask) continue;
        }

        const summary: Record<string, unknown> = {
          run_id: fileRunId,
          task_id: fileTaskId,
          round: parsed.round,
          agent: parsed.agent,
          sender: parsed.sender,
          model: parsed.model,
          state: parsed.state,
          exit_code: parsed.exit_code,
          session_id: parsed.session_id,
          started_at: parsed.started_at,
          finished_at: parsed.finished_at,
          reply_preview: typeof parsed.reply_preview === "string" ? parsed.reply_preview.slice(0, 2000) : undefined,
          run_file: realRawRoot ? relative(realRawRoot, file).replaceAll("\\", "/") : basename(file),
        };

        if (wantTail && realRawRoot) {
          const logCandidates = [
            typeof parsed.raw_log === "string" ? parsed.raw_log : undefined,
            typeof parsed.stderr_log === "string" ? parsed.stderr_log : undefined,
          ].filter((item): item is string => Boolean(item));

          const logTails: Record<string, unknown> = {};
          for (const candidate of logCandidates) {
            const fullLog = resolve(dirname(file), candidate);
            if (!existsSync(fullLog)) continue;
            const realLog = realpathSync(fullLog);
            if (!isPathWithinRoot(realRawRoot, realLog)) continue;
            const label = basename(realLog).endsWith(".stderr.log") ? "stderr" : "stdout";
            logTails[label] = readTailLines(realLog, tailCount);
          }
          if (Object.keys(logTails).length > 0) summary.log_tails = logTails;
        }

        runs.push(summary);
      }

      const runJsonCount = runs.length;
      let dbRunsAdded = 0;
      let originalTask: string | undefined;
      let changedFiles: unknown[] | undefined;
      if (effectiveTaskId || (wantedRunId && /^\d+$/.test(wantedRunId))) {
        try {
          const db = openReadOnlyDatabase(config.projectRoot, config.stateDir);
          if (db) {
            try {
              const hasTaskRuns = Boolean(
                db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_runs'").get(),
              );
              if (hasTaskRuns) {
                const runCols = new Set(
                  (db.prepare("PRAGMA table_info(task_runs)").all() as Array<{ name: string }>).map((c) => c.name),
                );
                const selectCols = [
                  "id",
                  "task_id",
                  "agent",
                  runCols.has("model") ? "model" : "NULL AS model",
                  runCols.has("effort") ? "effort" : "NULL AS effort",
                  "status",
                  "started_at",
                  "finished_at",
                  runCols.has("execution_kind") ? "execution_kind" : "NULL AS execution_kind",
                  runCols.has("session_id") ? "session_id" : "NULL AS session_id",
                  runCols.has("last_activity_at") ? "last_activity_at" : "NULL AS last_activity_at",
                  runCols.has("error") ? "error" : "NULL AS error",
                  runCols.has("agent_reply") ? "agent_reply" : "NULL AS agent_reply",
                ].join(", ");

                type TaskRunEvidenceRow = {
                  id: number;
                  task_id: string;
                  agent: string;
                  model: string | null;
                  effort: string | null;
                  status: string;
                  started_at: string;
                  finished_at: string | null;
                  execution_kind: string | null;
                  session_id: string | null;
                  last_activity_at: string | null;
                  error: string | null;
                  agent_reply: string | null;
                };

                const dbRunRows = effectiveTaskId
                  ? (db
                      .prepare(`SELECT ${selectCols} FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 20`)
                      .all(effectiveTaskId) as unknown as TaskRunEvidenceRow[])
                  : (db
                      .prepare(`SELECT ${selectCols} FROM task_runs WHERE id = ?`)
                      .all(Number(wantedRunId)) as unknown as TaskRunEvidenceRow[]);

                if (!effectiveTaskId && dbRunRows.length > 0) {
                  effectiveTaskId = dbRunRows[0]!.task_id;
                }

                for (const dbRow of dbRunRows) {
                  const idStr = String(dbRow.id);
                  if (wantedRunId && idStr.toLowerCase() !== wantedRunId) continue;
                  const alreadySeen = runs.some(
                    (r) => String(r.run_id ?? "") === idStr || (r.agent === dbRow.agent && r.started_at === dbRow.started_at),
                  );
                  if (alreadySeen) continue;
                  runs.push({
                    run_id: idStr,
                    task_id: dbRow.task_id,
                    source: "task_runs",
                    ...(dbRow.execution_kind ? { execution_kind: dbRow.execution_kind } : {}),
                    agent: dbRow.agent,
                    ...(dbRow.model ? { model: dbRow.model } : {}),
                    ...(dbRow.effort ? { effort: dbRow.effort } : {}),
                    state: dbRow.status,
                    ...(dbRow.session_id ? { session_id: dbRow.session_id } : {}),
                    started_at: dbRow.started_at,
                    ...(dbRow.finished_at ? { finished_at: dbRow.finished_at } : {}),
                    ...(dbRow.last_activity_at ? { last_activity_at: dbRow.last_activity_at } : {}),
                    ...(dbRow.error ? { error: dbRow.error.slice(0, 1000) } : {}),
                    ...(dbRow.agent_reply ? { reply_preview: dbRow.agent_reply.slice(0, 2000) } : {}),
                  });
                  dbRunsAdded += 1;
                }
              }

              if (effectiveTaskId) {
                const taskRow = db
                  .prepare("SELECT prompt, title, changed_files_json FROM tasks WHERE id = ?")
                  .get(effectiveTaskId) as { prompt?: string | null; title?: string | null; changed_files_json?: string | null } | undefined;
                if (effectiveTaskId.startsWith("plan-") && (resolvedCard?.title || taskRow?.title)) {
                  originalTask = (resolvedCard?.title || taskRow?.title || taskRow?.prompt || "").slice(0, 4000);
                } else if (typeof taskRow?.prompt === "string" && taskRow.prompt.length > 0) {
                  originalTask = taskRow.prompt.slice(0, 4000);
                }
                if (typeof taskRow?.changed_files_json === "string" && taskRow.changed_files_json.trim().length > 0) {
                  const parsedFiles = JSON.parse(taskRow.changed_files_json) as unknown;
                  if (Array.isArray(parsedFiles)) {
                    changedFiles = parsedFiles.slice(0, 100);
                  }
                }
              }
            } finally {
              db.close();
            }
          }
        } catch {
          // DB metadata is best-effort for read_evidence.
        }
      }
      if (!originalTask && effectiveTaskId?.startsWith("plan-") && resolvedCard?.title) {
        originalTask = resolvedCard.title.slice(0, 4000);
      }

      // Source 2: Deck Core task log under .agentdeck/state/tasks/<task_id>.log,
      // including the run metadata header/footer even when the tail is omitted.
      let agentdeckLog: Record<string, unknown> | undefined;
      let logMetadata: AgentDeckLogMetadata | undefined;
      if (effectiveTaskId && existsSync(tasksDir)) {
        const realTasksDir = realpathSync(tasksDir);
        const logCandidate = resolve(realTasksDir, `${effectiveTaskId}.log`);
        if (existsSync(logCandidate) && isPathWithinRoot(realTasksDir, realpathSync(logCandidate))) {
          const realLog = realpathSync(logCandidate);
          const metadata = parseAgentDeckLogMetadata(realLog);
          if (Object.keys(metadata).length > 0) logMetadata = metadata;
          agentdeckLog = {
            file: relative(realTasksDir, realLog).replaceAll("\\", "/"),
            ...(logMetadata ? { metadata: logMetadata } : {}),
            ...(wantTail ? readTailLines(realLog, tailCount) : { size: statSync(realLog).size }),
          };
        }
      }

      // When no .run.json exists, aggregate the remaining two sources into one
      // summary so a remote reader still gets usable evidence.
      const fallbackParts: string[] = [];
      if (runs.length === 0 && logMetadata) {
        fallbackParts.push(
          [
            "agentdeck_log",
            logMetadata.agent ? `agent ${logMetadata.agent}` : undefined,
            logMetadata.model
              ? `model ${logMetadata.model}${logMetadata.effort ? ` (${logMetadata.effort})` : ""}`
              : undefined,
            logMetadata.session_id ? `session ${logMetadata.session_id}` : undefined,
            logMetadata.started_at && logMetadata.finished_at
              ? `${logMetadata.started_at} → ${logMetadata.finished_at}`
              : logMetadata.started_at ?? logMetadata.finished_at,
            logMetadata.exit_code !== undefined ? `exit ${logMetadata.exit_code}` : undefined,
          ]
            .filter((part): part is string => Boolean(part))
            .join(" · "),
        );
      }
      if (runs.length === 0 && cardEvidence) {
        fallbackParts.push(
          `card ${cardEvidence.code ?? cardEvidence.card_path} ad:evidence: ${cardEvidence.summary}`,
        );
      }
      const evidenceSummary = runs.length === 0 && fallbackParts.length > 0
        ? fallbackParts.join("\n")
        : undefined;

      runs.sort((a, b) => {
        const ra = typeof a.round === "number" ? a.round : -1;
        const rb = typeof b.round === "number" ? b.round : -1;
        if (ra >= 0 && rb >= 0 && ra !== rb) return rb - ra;
        const ta = typeof a.started_at === "string" ? Date.parse(a.started_at) || 0 : 0;
        const tb = typeof b.started_at === "string" ? Date.parse(b.started_at) || 0 : 0;
        if (ta !== tb) return tb - ta;
        return Number(b.run_id ?? 0) - Number(a.run_id ?? 0);
      });
      return jsonReply({
        task_ref: task_ref ?? null,
        resolved_task_id: effectiveTaskId ?? null,
        ...(resolvedCard?.title ? { card_title: resolvedCard.title } : {}),
        run_count: runs.length,
        runs: runs.slice(0, 10),
        evidence_sources: {
          run_json: runJsonCount,
          ...(dbRunsAdded > 0 ? { task_runs: dbRunsAdded } : {}),
          agentdeck_log: Boolean(agentdeckLog),
          card_evidence: Boolean(cardEvidence),
        },
        ...(originalTask ? { original_task: originalTask } : {}),
        ...(promptMeta.length > 0 ? { prompt_meta: promptMeta } : {}),
        ...(changedFiles ? { changed_files: changedFiles } : {}),
        ...(agentdeckLog ? { agentdeck_log: agentdeckLog } : {}),
        ...(cardEvidence ? { card_evidence: cardEvidence } : {}),
        ...(evidenceSummary ? { evidence_summary: evidenceSummary } : {}),
      });
    }),
  );

  // 6. list_workspace_files
  server.registerTool(
    "list_workspace_files",
    {
      description:
        "List files and directories inside a registered project workspace (filtered by whitelist, ignored build dirs, and sensitive-file rules).",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspace: z
          .string()
          .trim()
          .min(1)
          .describe("Registered project name/alias or whitelisted root path."),
        subdir: z
          .string()
          .trim()
          .optional()
          .describe("Optional relative subdirectory within the workspace."),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe("Maximum traversal depth (1..4, default: 2)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum number of entries to return (1..200, default: 100)."),
      },
    },
    wrapTool("list_workspace_files", () => undefined, ({ workspace, subdir, max_depth, limit }) => {
      if (isVirtualDocsWorkspace(workspace)) {
        const docs = listVirtualDocsEntries({
          projectRoot: config.projectRoot,
          agentDeckSkillPath: config.agentDeckSkillPath,
          subdir,
          maxDepth: max_depth,
          limit,
        });
        return jsonReply({
          workspace: AGENTDECK_DOCS_WORKSPACE,
          subdir: docs.subdir,
          max_depth: max_depth ?? 2,
          count: docs.entries.length,
          truncated: docs.truncated,
          entries: docs.entries,
        });
      }

      const { workspace: reg, realRoot } = resolveAllowedWorkspace(workspace, workspaceOpts);
      const startDir = subdir && subdir.trim()
        ? resolveSafePathInRoot(realRoot, subdir, { checkSensitive: true, expect: "directory" }).realTarget
        : realRoot;
      const maxDepth = max_depth ?? 2;
      const maxEntries = limit ?? 100;

      const entries: Array<{ path: string; kind: "file" | "dir"; size?: number }> = [];
      let truncated = false;

      const walk = (dir: string, depth: number): void => {
        if (truncated) return;
        let dirEntries;
        try {
          dirEntries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        } catch {
          return;
        }
        for (const entry of dirEntries) {
          if (truncated) return;
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory() && IGNORED_WORKSPACE_DIRS.has(entry.name.toLowerCase())) continue;

          const full = join(dir, entry.name);
          let realItem: string;
          try {
            realItem = realpathSync(full);
          } catch {
            continue;
          }
          if (!isPathWithinRoot(realRoot, realItem)) continue;

          const rel = relative(realRoot, realItem).replaceAll("\\", "/");
          if (isSensitiveRelativePath(rel).sensitive) continue;

          if (entries.length >= maxEntries) {
            truncated = true;
            return;
          }

          if (entry.isDirectory()) {
            entries.push({ path: rel, kind: "dir" });
            if (depth < maxDepth) walk(realItem, depth + 1);
          } else if (entry.isFile()) {
            const stat = statSync(realItem, { throwIfNoEntry: false });
            entries.push({ path: rel, kind: "file", size: stat?.size });
          }
        }
      };

      walk(startDir, 1);

      return jsonReply({
        workspace: reg.name,
        subdir: subdir?.trim() || ".",
        max_depth: maxDepth,
        count: entries.length,
        truncated,
        entries,
      });
    }),
  );

  // 7. read_workspace_file
  server.registerTool(
    "read_workspace_file",
    {
      description:
        "Read a text file inside a registered project workspace with realpath containment, sensitive-file blocking, and line/size caps.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        workspace: z
          .string()
          .trim()
          .min(1)
          .describe("Registered project name/alias or whitelisted root path."),
        path: z
          .string()
          .trim()
          .min(1)
          .describe("Workspace-relative file path."),
        start_line: z
          .number()
          .int()
          .min(1)
          .max(1_000_000)
          .optional()
          .describe("1-based starting line (default: 1)."),
        max_lines: z
          .number()
          .int()
          .min(1)
          .max(MAX_READ_LINES)
          .optional()
          .describe(`Maximum lines to return (1..${MAX_READ_LINES}, default: 200).`),
      },
    },
    wrapTool("read_workspace_file", () => undefined, ({ workspace, path: relPath, start_line, max_lines }) => {
      let workspaceName: string;
      let realTarget: string;
      let relativePath: string;
      if (isVirtualDocsWorkspace(workspace)) {
        const resolvedDoc = resolveVirtualDocFile(relPath, {
          projectRoot: config.projectRoot,
          agentDeckSkillPath: config.agentDeckSkillPath,
        });
        workspaceName = AGENTDECK_DOCS_WORKSPACE;
        realTarget = resolvedDoc.realTarget;
        relativePath = resolvedDoc.virtualPath;
      } else {
        const { workspace: reg, realRoot } = resolveAllowedWorkspace(workspace, workspaceOpts);
        const resolved = resolveSafePathInRoot(realRoot, relPath, {
          checkSensitive: true,
          expect: "file",
        });
        workspaceName = reg.name;
        realTarget = resolved.realTarget;
        relativePath = resolved.relativePath;
      }

      const stat = statSync(realTarget);
      if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
        throw new Error(
          `File "${relativePath}" is ${stat.size} bytes, exceeding the ${MAX_WORKSPACE_FILE_BYTES}-byte limit.`,
        );
      }
      if (isLikelyBinaryFile(realTarget)) {
        throw new Error(`File "${relativePath}" appears to be binary and cannot be read as text.`);
      }

      const content = readFileSync(realTarget, "utf8");
      const sliced = sliceTextLines(content, start_line ?? 1, max_lines ?? 200, MAX_READ_CHARS);
      return jsonReply({
        workspace: workspaceName,
        path: relativePath,
        start_line: sliced.startLine,
        end_line: sliced.endLine,
        total_lines: sliced.totalLines,
        truncated: sliced.truncated,
        content: sliced.content,
      });
    }),
  );

  const initialTargets = loadRemoteTargets(config.projectRoot, {
    stateDir: config.stateDir,
    targetsPath: config.remoteTargetsPath,
  });

  if (initialTargets.configured && Object.keys(initialTargets.targets).length > 0) {
    // 8. remote_host_telemetry (registered on demand when SSH targets are configured)
    server.registerTool(
    "remote_host_telemetry",
    {
      description:
        "Inspect read-only GPU, CPU, memory, disk, and process/tmux telemetry on a configured SSH remote target.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .describe("Configured remote target ID from .agentdeck/state/remote-targets.local.json."),
        include_processes: z
          .boolean()
          .optional()
          .describe("Include active Python/tmux process summaries (default: true)."),
      },
    },
    wrapTool("remote_host_telemetry", () => undefined, async ({ target, include_processes }) => {
      const registry = loadRemoteTargets(config.projectRoot, {
        stateDir: config.stateDir,
        targetsPath: config.remoteTargetsPath,
      });
      if (!registry.configured) {
        return jsonReply({
          configured: false,
          stale: false,
          targets: [],
          message:
            `No remote SSH targets are configured. Copy .agentdeck/state/remote-targets.example.json to "${registry.configPath}" and register at least one target.`,
        });
      }
      const targetCfg = registry.targets[target];
      if (!targetCfg) {
        throw new Error(
          `Unknown remote target "${target}". Available targets: ${Object.keys(registry.targets).join(", ") || "(none)"}.`,
        );
      }
      const payload = await invokeRemoteTargetProbe({
        projectRoot: config.projectRoot,
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
        targetId: target,
        toolName: "remote_host_telemetry",
        request: {
          action: "telemetry",
          allowed_roots: targetCfg.allowedRoots,
          include_processes: include_processes !== false,
        },
        cacheKeyInput: { include_processes: include_processes !== false },
        executor: config.remoteTargetRunner,
      });
      return jsonReply(payload);
    }),
  );

  // 9. remote_queue_status
  server.registerTool(
    "remote_queue_status",
    {
      description:
        "Inspect read-only job queue status (running, pending, dependency-waiting, recent finished) on a configured SSH remote target.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .describe("Configured remote target ID from .agentdeck/state/remote-targets.local.json."),
        include_recent: z
          .boolean()
          .optional()
          .describe("Include recently finished jobs when supported by the queue adapter (default: true)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum items per queue section (1..100, default: 30)."),
      },
    },
    wrapTool("remote_queue_status", () => undefined, async ({ target, include_recent, limit }) => {
      const registry = loadRemoteTargets(config.projectRoot, {
        stateDir: config.stateDir,
        targetsPath: config.remoteTargetsPath,
      });
      if (!registry.configured) {
        return jsonReply({
          configured: false,
          stale: false,
          targets: [],
          message:
            `No remote SSH targets are configured. Copy .agentdeck/state/remote-targets.example.json to "${registry.configPath}" and register at least one target.`,
        });
      }
      const targetCfg = registry.targets[target];
      if (!targetCfg) {
        throw new Error(
          `Unknown remote target "${target}". Available targets: ${Object.keys(registry.targets).join(", ") || "(none)"}.`,
        );
      }
      const cappedLimit = limit ?? 30;
      const wantRecent = include_recent !== false;
      const payload = await invokeRemoteTargetProbe({
        projectRoot: config.projectRoot,
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
        targetId: target,
        toolName: "remote_queue_status",
        request: {
          action: "queue",
          allowed_roots: targetCfg.allowedRoots,
          queue_config: targetCfg.queueAdapter,
          include_recent: wantRecent,
          limit: cappedLimit,
        },
        cacheKeyInput: { include_recent: wantRecent, limit: cappedLimit },
        executor: config.remoteTargetRunner,
      });
      return jsonReply(payload);
    }),
  );

  // 10. remote_list_files
  server.registerTool(
    "remote_list_files",
    {
      description:
        "List files and directories inside an allowedRoot on a configured SSH remote target, returning total_files, sizes, and mtimes.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .describe("Configured remote target ID."),
        root: z
          .string()
          .trim()
          .min(1)
          .describe("Allowed root alias defined under target.allowedRoots."),
        subdir: z
          .string()
          .trim()
          .optional()
          .describe("Optional relative subdirectory within the allowed root."),
        extensions: z
          .array(z.string().trim().min(1))
          .max(20)
          .optional()
          .describe("Optional file extension filter (e.g. ['.py', '.json'])."),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe("Maximum traversal depth (1..4, default: 2)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Maximum number of entries to return (1..200, default: 100)."),
      },
    },
    wrapTool("remote_list_files", () => undefined, async ({ target, root, subdir, extensions, max_depth, limit }) => {
      const resolved = resolveRemoteAllowedRoot(config.projectRoot, target, root, {
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
      });
      if (!resolved.registryConfigured || !resolved.rootPath) {
        return jsonReply({
          configured: false,
          stale: false,
          targets: [],
          message:
            `No remote SSH targets are configured. Copy .agentdeck/state/remote-targets.example.json to "${resolved.registryConfigPath}" and register at least one target.`,
        });
      }
      const cleanSubdir = subdir?.trim() || ".";
      const cappedDepth = max_depth ?? 2;
      const cappedLimit = limit ?? 100;
      const payload = await invokeRemoteTargetProbe({
        projectRoot: config.projectRoot,
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
        targetId: target,
        toolName: "remote_list_files",
        request: {
          action: "list_files",
          root_path: resolved.rootPath,
          subdir: cleanSubdir,
          ...(extensions?.length ? { extensions } : {}),
          max_depth: cappedDepth,
          limit: cappedLimit,
        },
        cacheKeyInput: {
          root,
          subdir: cleanSubdir,
          extensions: extensions ?? [],
          max_depth: cappedDepth,
          limit: cappedLimit,
        },
        executor: config.remoteTargetRunner,
      });
      return jsonReply({ root, ...payload });
    }),
  );

  // 11. remote_read_or_search
  server.registerTool(
    "remote_read_or_search",
    {
      description:
        "Read a slice or tail of a file, or run a plain-text substring grep inside an allowedRoot on a configured SSH remote target.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .describe("Configured remote target ID."),
        root: z
          .string()
          .trim()
          .min(1)
          .describe("Allowed root alias defined under target.allowedRoots."),
        mode: z
          .enum(["slice", "tail", "grep"])
          .describe('Read/search mode: "slice", "tail", or "grep".'),
        path: z
          .string()
          .trim()
          .optional()
          .describe('Relative file or directory path inside allowedRoot. Required for "slice" and "tail"; optional (defaults to ".") for "grep".'),
        start_line: z
          .number()
          .int()
          .min(1)
          .max(1_000_000)
          .optional()
          .describe('1-based starting line for "slice" (default: 1).'),
        max_lines: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .describe('Maximum lines for "slice" (1..300, default: 200).'),
        tail_lines: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .describe('Trailing lines for "tail" (1..300, default: 100).'),
        query: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Plain-text substring query required for "grep".'),
        case_sensitive: z
          .boolean()
          .optional()
          .describe('Case-sensitive matching for "grep" (default: false).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Maximum matches returned for "grep" (1..100, default: 50).'),
      },
    },
    wrapTool("remote_read_or_search", () => undefined, async (args) => {
      const resolved = resolveRemoteAllowedRoot(config.projectRoot, args.target, args.root, {
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
      });
      if (!resolved.registryConfigured || !resolved.rootPath) {
        return jsonReply({
          configured: false,
          stale: false,
          targets: [],
          message:
            `No remote SSH targets are configured. Copy .agentdeck/state/remote-targets.example.json to "${resolved.registryConfigPath}" and register at least one target.`,
        });
      }
      const cleanPath = args.path?.trim() || (args.mode === "grep" ? "." : "");
      if ((args.mode === "slice" || args.mode === "tail") && !cleanPath) {
        throw new Error(`Mode "${args.mode}" requires a non-empty relative "path".`);
      }
      if (args.mode === "grep" && (!args.query || !args.query.length)) {
        throw new Error('Mode "grep" requires a non-empty "query" string.');
      }

      const payload = await invokeRemoteTargetProbe({
        projectRoot: config.projectRoot,
        stateDir: config.stateDir,
        remoteTargetsPath: config.remoteTargetsPath,
        targetId: args.target,
        toolName: "remote_read_or_search",
        request: {
          action: "read_or_search",
          root_path: resolved.rootPath,
          mode: args.mode,
          path: cleanPath,
          ...(args.start_line !== undefined ? { start_line: args.start_line } : {}),
          ...(args.max_lines !== undefined ? { max_lines: args.max_lines } : {}),
          ...(args.tail_lines !== undefined ? { tail_lines: args.tail_lines } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
          ...(args.case_sensitive !== undefined ? { case_sensitive: args.case_sensitive } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
        cacheKeyInput: {
          root: args.root,
          mode: args.mode,
          path: cleanPath,
          start_line: args.start_line ?? null,
          max_lines: args.max_lines ?? null,
          tail_lines: args.tail_lines ?? null,
          query: args.query ?? null,
          case_sensitive: Boolean(args.case_sensitive),
          limit: args.limit ?? null,
        },
        executor: config.remoteTargetRunner,
      });
      return jsonReply({ root: args.root, ...payload });
    }),
  );
  }

  // Phase 2 controlled write tools (only registered when mode & token scopes allow).
  if (auth.effectiveMode !== "readonly") {
    registerRemoteWriteTools(server, config, auth, {
      resolveCard: (ref) => resolveCardByRef(config, ref),
      scanCards: () => scanObsidianCards(config.obsidianDir, config.stateDir),
      jsonReply,
      wrapTool: wrapToolWithScope,
    });
  }
}
