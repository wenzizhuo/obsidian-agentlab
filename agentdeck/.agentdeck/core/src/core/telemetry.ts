import { deckLabels } from "./i18n.js";
import { cardCodePattern, codeFromCardPath, loadCardPolicy } from "./card-policy.js";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentOutputFormat } from "../adapters/adapter.js";
import { parseAgentOutput } from "../adapters/result.js";
import { getAgentDeckPaths, openDatabase } from "./database.js";
import { taskVault } from "./task-codes.js";

import { createRequire } from "node:module";
import { canonicalCardStatus } from "./status-contract.js";
const shared = createRequire(import.meta.url)("../../../telemetry-shared.cjs") as {
  normalizeTelemetryIdentity(a: unknown, m: unknown, e: unknown): { agent: string; model: string; effort: string };
  buildReworkGroups(input: {
    tasks: unknown[];
    parentTaskIds: Set<string>;
    reviews: Map<string, string>;
    codeToTaskId: Map<string, string>;
  }): ReworkGroups;
  resolveAncestorOutcome(
    startId: string,
    accessors: {
      getParentId(id: string): string | undefined;
      getStatus(id: string): string | undefined;
      getReview(id: string): string | undefined;
    },
  ): "passed" | "failed" | "cancelled" | null;
};
interface ReworkGroups {
  has(id: string): boolean;
  find(id: string): string;
  cycles: number;
}

export interface RoutingTelemetryOptions {
  projectRoot: string;
  obsidianDir?: string;
  stateDir?: string;
  days?: number;
  project?: string;
  agent?: string;
  minSamples?: number;
}

export interface TelemetryMetrics {
  runs_total: number;
  exec_success_rate: number;
  first_pass_rate: number | null;
  rework_rate: number | null;
  effective_rated_tasks: number;
  avg_duration_s: number | null;
  avg_fresh_tokens: number | null;
  cache_hit_ratio: number | null;
  low_confidence: boolean;
  samples_needed: number;
}

export interface TelemetryBucket extends TelemetryMetrics {
  agent: string;
  model: string;
  effort: string;
}

export interface TelemetryModelFallbackBucket extends TelemetryMetrics {
  agent: string;
  model: string;
}

export interface TelemetryAgentFallbackBucket extends TelemetryMetrics {
  agent: string;
}

export interface RoutingTelemetryResult {
  window_days: number;
  generated_at: string;
  filters: {
    project?: string;
    agent?: string;
    min_samples?: number;
  };
  total_runs: number;
  buckets: TelemetryBucket[];
  fallback_by_model: TelemetryModelFallbackBucket[];
  fallback_by_agent: TelemetryAgentFallbackBucket[];
}

export interface TelemetryBackfillOptions {
  projectRoot: string;
  obsidianDir?: string;
  stateDir?: string;
}

export interface TelemetryBackfillResult {
  scanned_cards: number;
  scanned_run_json: number;
  scanned_db_runs: number;
  updated_run_json: number;
  updated_db_runs: number;
  fields_filled: {
    code: number;
    model: number;
    effort: number;
    review_status: number;
    duration_s: number;
    first_pass: number;
    project_name: number;
    usage: number;
  };
}

interface NormalizedRunSample {
  dedupeKey: string;
  taskId?: string;
  code?: string;
  project?: string;
  agent: string;
  model: string;
  effort: string;
  success: boolean;
  cancelled?: boolean;
  isOrchestrator?: boolean;
  reassignments?: number;
  durationSec: number | null;
  freshTokens: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
  reviewStatus?: string;
  firstPass?: boolean;
  startedMs: number;
  inWindow: boolean;
}

function parseIsoMs(raw?: string | null): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed.replace(" ", "T")}+08:00`);
    if (Number.isFinite(ms)) return ms;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : 0;
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

const MISSING_MODEL_TOKENS = new Set(["unknown", "agent default", "default", "null", "undefined", "~"]);
const MISSING_EFFORT_TOKENS = new Set(["default", "unknown", "null", "undefined", "~"]);
const MISSING_PROJECT_TOKENS = new Set(["null", "none", "undefined", "~"]);

export function cleanProjectName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || MISSING_PROJECT_TOKENS.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

export function projectFromCardPath(rawPath: unknown): string | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  const normalized = rawPath.replaceAll("\\", "/");
  const parts = normalized.split("/");
  const projectFolders = Object.values(deckLabels).map(labels => labels.projects as string);
  const index = parts.findIndex(part => projectFolders.includes(part));
  return index >= 0 && parts.length > index + 2 ? cleanProjectName(parts[index + 1]) : undefined;
}

export function normalizeTelemetryIdentity(
  agentRaw: unknown,
  modelRaw: unknown,
  effortRaw: unknown,
): { agent: string; model: string; effort: string } {
  return shared.normalizeTelemetryIdentity(agentRaw, modelRaw, effortRaw);
}

function agentToOutputFormat(agent: string): AgentOutputFormat | null {
  switch (agent) {
    case "codex": return "codex-jsonl";
    case "claude": return "claude-json";
    case "antigravity": return "antigravity-json";
    case "dsh": return "dsh-jsonl";
    default: return null;
  }
}

function extractUsageFromRawLog(rawLogPath: unknown, agent: string): Record<string, unknown> | null {
  if (typeof rawLogPath !== "string" || !rawLogPath.trim() || !existsSync(rawLogPath)) {
    return null;
  }
  const format = agentToOutputFormat(agent);
  if (!format) return null;
  let rawText = "";
  try {
    rawText = readFileSync(rawLogPath, "utf8");
  } catch {
    return null;
  }
  if (!rawText.trim()) return null;
  try {
    const parsed = parseAgentOutput(format, rawText);
    const u = parsed.usage;
    if (
      u &&
      (u.inputTokens !== undefined ||
        u.freshInputTokens !== undefined ||
        u.cachedInputTokens !== undefined ||
        u.outputTokens !== undefined)
    ) {
      return { ...u };
    }
  } catch {
    // Fallback to scanning JSON lines for a usage object below.
  }
  const lines = rawText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)) {
        return obj.usage as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed line.
    }
  }
  return null;
}

interface CardMetaEntry {
  reviewStatus?: string;
  project?: string;
  code?: string;
  taskId?: string;
  model?: string;
  status?: string;
  parentRaw?: string;
}

function normalizeParentRef(raw: unknown, pattern: RegExp): string | undefined {
  if (typeof raw !== "string") return undefined;
  let trimmed = raw.trim();
  if (!trimmed || MISSING_PROJECT_TOKENS.has(trimmed.toLowerCase())) return undefined;
  const wikiMatch = /^\[\[([^|\r\n]+?)(?:\|[^\r\n]*?)?\]\]$/.exec(trimmed);
  if (wikiMatch) trimmed = wikiMatch[1]!.trim();
  return codeFromCardPath(trimmed, pattern) ?? trimmed;
}

function scanCardReviewMetadata(obsidianDir?: string): {
  byTaskId: Map<string, CardMetaEntry>;
  byCode: Map<string, CardMetaEntry>;
  cardParentByTaskId: Map<string, string>;
  cardParentByCode: Map<string, string>;
  cardHasChildTaskIds: Set<string>;
  cardHasChildCodes: Set<string>;
  cardPaths: Array<{ fullPath: string; fallbackProject?: string }>;
  cardCount: number;
} {
  const byTaskId = new Map<string, CardMetaEntry>();
  const byCode = new Map<string, CardMetaEntry>();
  const cardParentByTaskId = new Map<string, string>();
  const cardParentByCode = new Map<string, string>();
  const cardHasChildTaskIds = new Set<string>();
  const cardHasChildCodes = new Set<string>();
  const cardPaths: Array<{ fullPath: string; fallbackProject?: string }> = [];
  let cardCount = 0;
  if (!obsidianDir || !existsSync(obsidianDir)) {
    return {
      byTaskId,
      byCode,
      cardParentByTaskId,
      cardParentByCode,
      cardHasChildTaskIds,
      cardHasChildCodes,
      cardPaths,
      cardCount,
    };
  }

  const pattern = cardCodePattern(loadCardPolicy(obsidianDir).numbering);
  const visitFile = (fullPath: string, fallbackProject?: string): void => {
    let raw = "";
    try {
      raw = readFileSync(fullPath, "utf8").slice(0, 8192);
    } catch {
      return;
    }
    const normalized = raw.replaceAll("\r\n", "\n");
    if (!normalized.startsWith("---\n")) return;
    const endIdx = normalized.indexOf("\n---\n", 4);
    if (endIdx < 0) return;
    let fm: Record<string, unknown>;
    try {
      const parsed = parseYaml(normalized.slice(4, endIdx));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      fm = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    cardCount += 1;
    cardPaths.push({ fullPath, fallbackProject });
    const taskId = typeof fm.task_id === "string" ? fm.task_id.trim() : "";
    const code = typeof fm.code === "string" ? fm.code.trim().toLowerCase() : codeFromCardPath(fullPath, pattern) ?? "";
    const reviewStatus = typeof fm.review_status === "string" ? fm.review_status.trim().toLowerCase() : undefined;
    const status = typeof fm.status === "string" ? fm.status.trim().toLowerCase() : undefined;
    const model = typeof fm.model === "string" && fm.model.trim() ? fm.model.trim() : undefined;
    const project = cleanProjectName(fm.project) ?? fallbackProject;
    const parentRaw = normalizeParentRef(fm.parent, pattern);
    const entry: CardMetaEntry = {
      reviewStatus,
      project,
      code: code || undefined,
      taskId: taskId || undefined,
      model,
      status,
      parentRaw,
    };
    if (taskId) byTaskId.set(taskId, entry);
    if (code) byCode.set(code, entry);
    const aliases = Array.isArray(fm.aliases) ? fm.aliases : [fm.aliases];
    for (const alias of aliases) {
      if (typeof alias === "string" && pattern.test(alias)) byCode.set(alias.toLowerCase(), entry);
    }
  };

  const summaryNames = new Set(Object.values(deckLabels).map(labels => labels.summary as string));
  const readEntries = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const walkCards = (dir: string, project?: string, nested = false): void => {
    for (const item of readEntries(dir)) {
      const path = join(dir, item.name);
      if (item.isDirectory()) walkCards(path, project, true);
      else if (item.isFile() && item.name.endsWith(".md") && (!nested || summaryNames.has(item.name))) {
        visitFile(path, project);
      }
    }
  };
  for (const { projects, inbox } of Object.values(deckLabels)) {
    walkCards(join(obsidianDir, inbox));
    for (const project of readEntries(join(obsidianDir, projects))) {
      if (project.isDirectory()) walkCards(join(obsidianDir, projects, project.name), project.name);
    }
  }

  const allEntries = [...new Set([...byTaskId.values(), ...byCode.values()])];
  for (const entry of allEntries) {
    let parentRef = entry.parentRaw;
    if (!parentRef && entry.code && entry.code.includes(".")) {
      parentRef = entry.code.slice(0, entry.code.lastIndexOf("."));
    }
    if (!parentRef) continue;
    const parentEntry = byCode.get(parentRef.toLowerCase()) ?? byTaskId.get(parentRef);
    const parentCode = parentEntry?.code ?? (pattern.test(parentRef) ? parentRef.toLowerCase() : undefined);
    const parentTaskId = parentEntry?.taskId ?? (!pattern.test(parentRef) ? parentRef : undefined);
    if (parentCode) {
      cardHasChildCodes.add(parentCode);
      if (entry.code) cardParentByCode.set(entry.code, parentCode);
    }
    if (parentTaskId) {
      cardHasChildTaskIds.add(parentTaskId);
      if (entry.taskId) cardParentByTaskId.set(entry.taskId, parentTaskId);
    }
  }

  return {
    byTaskId,
    byCode,
    cardParentByTaskId,
    cardParentByCode,
    cardHasChildTaskIds,
    cardHasChildCodes,
    cardPaths,
    cardCount,
  };
}

interface CardAntigravityEntry {
  taskId: string;
  project?: string;
  title?: string;
  mirrorPath: string;
  cardStatus: string;
  model: string;
  effort: string;
  startedAt: string;
  finishedAt: string;
}

function extractCardAntigravityEntries(fullPath: string, fallbackProject: string | undefined, obsidianDir: string): CardAntigravityEntry[] {
  let raw = "";
  try {
    raw = readFileSync(fullPath, "utf8");
  } catch {
    return [];
  }
  const normalized = raw.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return [];
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx < 0) return [];
  let fm: Record<string, unknown>;
  try {
    const parsed = parseYaml(normalized.slice(4, endIdx));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    fm = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const taskId = typeof fm.task_id === "string" ? fm.task_id.trim() : "";
  if (!taskId) return [];
  const project = cleanProjectName(fm.project) ?? fallbackProject ?? projectFromCardPath(fullPath);
  const title = typeof fm.title === "string" ? fm.title.trim() : undefined;
  const cardStatus = typeof fm.status === "string" ? fm.status.trim().toLowerCase() : "open";
  const relRaw = fullPath.startsWith(obsidianDir) ? fullPath.slice(obsidianDir.length).replace(/^[\\/]+/, "") : fullPath;
  const mirrorPath = relRaw.replaceAll("\\", "/");

  const bodyLines = normalized.slice(endIdx + 5).split("\n");
  const allEntries: Array<{ tsMs: number; isAg: boolean; model?: string; effort?: string }> = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i] ?? "";
    const newH2 = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\s*$/.exec(line);
    if (newH2) {
      const tsMs = parseIsoMs(newH2[1]);
      if (!tsMs) continue;
      const block = bodyLines.slice(i + 1, i + 7);
      const modelCapsuleIdx = block.findIndex((l) => l.startsWith("> [!ad-model]"));
      let isAg = false;
      let model: string | undefined;
      let effort: string | undefined;
      if (modelCapsuleIdx >= 0) {
        const detail = (block[modelCapsuleIdx + 1] ?? "").replace(
          /^>\s*-\s+\*\*([^*]+)\*\*[:：]\s*/,
          (prefix, controller: string) => Object.values(deckLabels).some(labels => labels.callouts.controller === controller) ? "> " : prefix,
        );
        const agMatch = /^>\s*`(?:Antigravity|Gemini)`(?:\s*·\s*`([^`]+)`)?(?:\s*·\s*`([^`]+)`)?/i.exec(detail);
        if (agMatch) {
          isAg = true;
          model = agMatch[1]?.trim();
          effort = agMatch[2]?.trim();
        }
      }
      allEntries.push({ tsMs, isAg, model, effort });
      continue;
    }
    const oldH2 = /^## (?:Antigravity|Gemini)(?:\s*\(([^)]+)\))?\s*·\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/i.exec(line);
    if (oldH2) {
      const tsMs = parseIsoMs(oldH2[2]);
      if (tsMs) {
        allEntries.push({ tsMs, isAg: true, model: oldH2[1]?.trim() });
      }
    }
  }

  // Entries are reverse-chronological (newest first) or chronological; sort ascending to compute duration from prior entry.
  allEntries.sort((a, b) => a.tsMs - b.tsMs);
  const out: CardAntigravityEntry[] = [];
  for (let i = 0; i < allEntries.length; i++) {
    const cur = allEntries[i]!;
    if (!cur.isAg) continue;
    const prev = i > 0 ? allEntries[i - 1]! : undefined;
    const durMs = prev && cur.tsMs >= prev.tsMs && cur.tsMs - prev.tsMs <= 4 * 3600 * 1000 ? cur.tsMs - prev.tsMs : 0;
    const identity = normalizeTelemetryIdentity("antigravity", cur.model, cur.effort);
    out.push({
      taskId,
      project,
      title,
      mirrorPath,
      cardStatus,
      model: identity.model,
      effort: identity.effort,
      startedAt: new Date(cur.tsMs - durMs).toISOString(),
      finishedAt: new Date(cur.tsMs).toISOString(),
    });
  }
  return out;
}

function collectRunJsonFiles(rawRoot: string): string[] {
  const results: string[] = [];
  if (!existsSync(rawRoot)) return results;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".run.json")) {
        results.push(full);
      }
    }
  };
  walk(rawRoot);
  return results;
}

function parseUsageMetrics(rawUsage: unknown): {
  freshTokens: number | null;
  inputTokens: number | null;
  cachedTokens: number | null;
} {
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) {
    return { freshTokens: null, inputTokens: null, cachedTokens: null };
  }
  const u = rawUsage as Record<string, unknown>;
  const num = (k: string): number | null =>
    typeof u[k] === "number" && Number.isFinite(u[k]) ? Number(u[k]) : null;
  const input = num("inputTokens") ?? num("input_tokens");
  const cached =
    num("cachedInputTokens") ??
    num("cached_input_tokens") ??
    num("cache_read_input_tokens") ??
    num("cache_read_tokens");
  const freshExplicit = num("freshInputTokens") ?? num("fresh_input_tokens");
  const hasIndependentCacheKey =
    u.cache_read_input_tokens !== undefined || u.cache_read_tokens !== undefined;

  let fresh: number | null;
  let totalInput: number | null;
  if (freshExplicit !== null) {
    // Adapters like dsh/claude set inputTokens === freshInputTokens (excluding cached);
    // codex sets inputTokens = freshInputTokens + cachedInputTokens.
    // Using fresh + cached yields true total input across all adapters.
    fresh = freshExplicit;
    totalInput = freshExplicit + (cached ?? 0);
  } else if (input !== null) {
    if (hasIndependentCacheKey || (cached !== null && cached > input)) {
      fresh = input;
      totalInput = input + (cached ?? 0);
    } else {
      totalInput = input;
      fresh = Math.max(0, input - (cached ?? 0));
    }
  } else {
    fresh = null;
    totalInput = cached !== null ? cached : null;
  }

  const output = num("outputTokens") ?? num("output_tokens") ?? 0;
  const freshPlusOutput = fresh !== null ? fresh + output : (num("outputTokens") !== null || num("output_tokens") !== null ? output : null);
  return {
    freshTokens: freshPlusOutput,
    inputTokens: totalInput,
    cachedTokens: cached,
  };
}

interface DbTaskMeta {
  id: string;
  agent: string;
  status: string;
  parent_id: string | null;
  no_card: number;
  reassignments: number;
  rework_of: string | null;
  prompt: string;
  title: string | null;
  scope_json: string | null;
  project_name: string | null;
  observed_model: string | null;
  effort: string | null;
  mirror_path: string | null;
  created_at: string;
  finished_at: string | null;
}

function tokenizeText(raw: string): Set<string> {
  const tokens = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_./-]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 1);
  return new Set(tokens);
}

function promptSimilarity(a: string, b: string): number {
  const sa = tokenizeText(a);
  const sb = tokenizeText(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}

function hasReworkCue(prompt: string): boolean {
  return /(?:返工|重做|重跑|打回|不满意|未通过|修改意见|rework|retry|redo|reject)/i.test(prompt);
}

function scopesOverlap(aJson: string | null, bJson: string | null): boolean {
  if (!aJson || !bJson) return false;
  try {
    const a = JSON.parse(aJson) as unknown;
    const b = JSON.parse(bJson) as unknown;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return false;
    const setA = new Set(a.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
    for (const x of b) {
      if (setA.has(String(x).trim().toLowerCase())) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function computeRoutingTelemetry(options: RoutingTelemetryOptions): RoutingTelemetryResult {
  const windowDays = Math.max(1, options.days ?? 30);
  const nowMs = Date.now();
  const cutoffMs = nowMs - windowDays * 24 * 3600 * 1000;
  const obsidianDir = options.obsidianDir ?? options.projectRoot;
  const cardMeta = scanCardReviewMetadata(obsidianDir);

  const allSamples = new Map<string, NormalizedRunSample>();
  const latestReviews = new Map<string, string>();
  const dbTasks = new Map<string, DbTaskMeta>();
  const parentTaskIds = new Set<string>(cardMeta.cardHasChildTaskIds);
  const taskHasWorkerRuns = new Set<string>();

  for (const code of cardMeta.cardHasChildCodes) {
    const c = cardMeta.byCode.get(code);
    if (c?.taskId) parentTaskIds.add(c.taskId);
  }

  // 1. SQLite task_runs + tasks + task_reviews
  const dbPath = getAgentDeckPaths(options.projectRoot, options.stateDir).database;
  if (existsSync(dbPath)) {
    const db = openDatabase(options.projectRoot, options.stateDir);
    try {
      try {
        const revRows = db
          .prepare(`
            SELECT r.task_id, r.status
            FROM task_reviews r
            JOIN (
              SELECT task_id, MAX(delivery_round) AS max_round FROM task_reviews GROUP BY task_id
            ) latest ON latest.task_id = r.task_id AND latest.max_round = r.delivery_round
          `)
          .all() as Array<{ task_id: string; status: string }>;
        for (const r of revRows) latestReviews.set(r.task_id, r.status);
      } catch {
        // Ignore if task_reviews unavailable.
      }

      const taskMetaRows = db
        .prepare(`
          SELECT id, agent, status, parent_id, no_card, reassignments, rework_of,
                 prompt, title, scope_json, project_name, observed_model, effort,
                 mirror_path, created_at, finished_at
          FROM tasks
        `)
        .all() as unknown as DbTaskMeta[];
      for (const t of taskMetaRows) {
        dbTasks.set(t.id, t);
        if (t.parent_id) parentTaskIds.add(t.parent_id);
      }

      const rows = db
        .prepare(`
          SELECT tr.id AS run_id, tr.task_id, tr.agent, tr.model, tr.effort, tr.resumed, tr.status,
                 tr.usage_json, tr.started_at, tr.finished_at,
                 t.project_name, t.observed_model, t.effort AS task_effort, t.mirror_path,
                 t.parent_id, t.no_card, t.reassignments
          FROM task_runs tr
          LEFT JOIN tasks t ON t.id = tr.task_id
          ORDER BY tr.id ASC
        `)
        .all() as Array<{
          run_id: number;
          task_id: string;
          agent: string;
          model: string | null;
          effort: string | null;
          resumed: number | null;
          status: string;
          usage_json: string | null;
          started_at: string;
          finished_at: string | null;
          project_name: string | null;
          observed_model: string | null;
          task_effort: string | null;
          mirror_path: string | null;
          parent_id: string | null;
          no_card: number | null;
          reassignments: number | null;
        }>;

      for (const row of rows) {
        if (row.status === "running") continue;
        const startedMs = parseIsoMs(row.started_at);
        const inWindow = !(startedMs > 0 && startedMs < cutoffMs);
        const success = row.status === "completed";
        const cancelled = row.status === "cancelled";
        const finishedMs = parseIsoMs(row.finished_at);
        const durationSec = startedMs > 0 && finishedMs >= startedMs ? (finishedMs - startedMs) / 1000 : null;
        let parsedUsage: unknown = null;
        if (row.usage_json) {
          try {
            parsedUsage = JSON.parse(row.usage_json);
          } catch {
            // Ignore malformed JSON.
          }
        }
        const usage = parseUsageMetrics(parsedUsage);
        const card = cardMeta.byTaskId.get(row.task_id);
        const parentCard = row.parent_id ? cardMeta.byTaskId.get(row.parent_id) : undefined;
        const reviewStatus = card?.reviewStatus ?? latestReviews.get(row.task_id);
        const project =
          card?.project ??
          parentCard?.project ??
          cleanProjectName(row.project_name) ??
          projectFromCardPath(row.mirror_path);
        const identity = normalizeTelemetryIdentity(
          row.agent,
          row.model || row.observed_model || card?.model,
          row.effort || row.task_effort,
        );
        if (identity.agent !== "antigravity") {
          taskHasWorkerRuns.add(row.task_id);
        }
        const dedupeKey = `db:${row.run_id}`;
        allSamples.set(dedupeKey, {
          dedupeKey,
          taskId: row.task_id,
          code: card?.code,
          project,
          agent: identity.agent,
          model: identity.model,
          effort: identity.effort,
          success,
          cancelled,
          reassignments: row.reassignments ?? 0,
          durationSec,
          freshTokens: usage.freshTokens,
          inputTokens: usage.inputTokens,
          cachedTokens: usage.cachedTokens,
          reviewStatus,
          startedMs,
          inWindow,
        });
      }
    } finally {
      db.close();
    }
  }

  // 2. Python dispatch .run.json manifests under .agentdeck/raw
  const rawRoot = join(options.projectRoot, ".agentdeck", "raw");
  for (const manifestPath of collectRunJsonFiles(rawRoot)) {
    let run: Record<string, unknown>;
    try {
      run = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const state = typeof run.state === "string" ? run.state.trim().toLowerCase() : "";
    if (!state || state === "starting" || state === "running") continue;
    const startedAt = typeof run.started_at === "string" ? run.started_at : "";
    const finishedAt = typeof run.finished_at === "string" ? run.finished_at : "";
    const startedMs = parseIsoMs(startedAt);
    const inWindow = !(startedMs > 0 && startedMs < cutoffMs);
    const finishedMs = parseIsoMs(finishedAt);
    const durationSec = startedMs > 0 && finishedMs >= startedMs ? (finishedMs - startedMs) / 1000 : null;
    const runId = typeof run.run_id === "string" ? run.run_id : manifestPath;
    const taskId = typeof run.task_id === "string" ? run.task_id.trim() : undefined;
    const code = typeof run.code === "string" ? run.code.trim().toLowerCase() : undefined;
    const card = (taskId ? cardMeta.byTaskId.get(taskId) : undefined) ?? (code ? cardMeta.byCode.get(code) : undefined);
    const identity = normalizeTelemetryIdentity(
      run.agent,
      typeof run.model === "string" && run.model.trim() ? run.model : card?.model,
      run.effort,
    );
    if (taskId && identity.agent !== "antigravity") {
      taskHasWorkerRuns.add(taskId);
    }
    const rawUsage = run.usage ?? extractUsageFromRawLog(run.raw_log, identity.agent);
    const usage = parseUsageMetrics(rawUsage);
    const project =
      card?.project ??
      cleanProjectName(run.project_name) ??
      cleanProjectName(run.project) ??
      projectFromCardPath(run.transcript);
    const cancelled = state === "cancelled" || state === "interrupted";
    const success = state === "completed" && (run.exit_code === undefined || run.exit_code === 0);
    const dedupeKey = `raw:${runId}`;
    allSamples.set(dedupeKey, {
      dedupeKey,
      taskId,
      code: code ?? card?.code,
      project,
      agent: identity.agent,
      model: identity.model,
      effort: identity.effort,
      success,
      cancelled,
      durationSec,
      freshTokens: usage.freshTokens,
      inputTokens: usage.inputTokens,
      cachedTokens: usage.cachedTokens,
      reviewStatus: card?.reviewStatus ?? (typeof run.review_status === "string" ? run.review_status.trim().toLowerCase() : undefined),
      firstPass: !success ? false : (typeof run.first_pass === "boolean" ? run.first_pass : undefined),
      startedMs,
      inWindow,
    });
  }

  // Mark orchestrator / parent runs (excluded from first_pass_rate, kept in calls/duration)
  for (const s of allSamples.values()) {
    const hasChild =
      (s.taskId && parentTaskIds.has(s.taskId)) ||
      (s.code && cardMeta.cardHasChildCodes.has(s.code));
    const isAgCoordinator =
      s.agent === "antigravity" && Boolean(s.taskId && taskHasWorkerRuns.has(s.taskId));
    if (hasChild || isAgCoordinator) {
      s.isOrchestrator = true;
    }
  }

  // Shared leaf grouping: full rework_of chain (task ids + card short codes, cycle-safe)
  // plus sequential no_card sub-delegation heuristics. Same module as the Office reader.
  const codeToTaskId = new Map<string, string>();
  for (const [code, entry] of cardMeta.byCode) {
    if (entry.taskId) codeToTaskId.set(code.toLowerCase(), entry.taskId);
  }
  const reworkGroups: ReworkGroups = shared.buildReworkGroups({
    tasks: [...dbTasks.values()],
    parentTaskIds,
    reviews: latestReviews,
    codeToTaskId,
  });
  const ufParent = { has: (id: string): boolean => reworkGroups.has(id) };
  const ufFind = (id: string): string => reworkGroups.find(id);

  // Group non-orchestrator runs into Leaf Work Units
  const leafUnits = new Map<string, NormalizedRunSample[]>();
  for (const s of allSamples.values()) {
    if (s.isOrchestrator) continue;
    let leafKey: string;
    if (s.taskId && ufParent.has(s.taskId)) {
      leafKey = `leaf:b:${ufFind(s.taskId)}`;
    } else if (s.taskId) {
      leafKey = `leaf:t:${s.taskId}`;
    } else if (s.code) {
      leafKey = `leaf:c:${s.code}`;
    } else {
      leafKey = `leaf:r:${s.dedupeKey}`;
    }
    const list = leafUnits.get(leafKey) ?? [];
    list.push(s);
    leafUnits.set(leafKey, list);
  }

  const resolveAncestorOutcome = (taskId?: string, code?: string): "passed" | "failed" | "cancelled" | null => {
    const startId = taskId ?? (code ? cardMeta.byCode.get(code.toLowerCase())?.taskId : undefined);
    if (!startId) return null;
    return shared.resolveAncestorOutcome(startId, {
      getParentId: (id: string): string | undefined => {
        const dbParent = dbTasks.get(id)?.parent_id;
        if (dbParent) return dbParent;
        const viaTask = cardMeta.cardParentByTaskId.get(id);
        if (viaTask) return viaTask;
        const ownCode = cardMeta.byTaskId.get(id)?.code?.toLowerCase();
        const parentCode = ownCode ? cardMeta.cardParentByCode.get(ownCode) : undefined;
        return parentCode ? cardMeta.byCode.get(parentCode)?.taskId : undefined;
      },
      getStatus: (id: string): string | undefined => cardMeta.byTaskId.get(id)?.status ?? dbTasks.get(id)?.status,
      getReview: (id: string): string | undefined => cardMeta.byTaskId.get(id)?.reviewStatus ?? latestReviews.get(id),
    });
  };

  interface RatedLeaf {
    agent: string;
    model: string;
    effort: string;
    score: number;
  }
  const ratedLeaves: RatedLeaf[] = [];

  for (const runs of leafUnits.values()) {
    runs.sort((a, b) => a.startedMs - b.startedMs || a.dedupeKey.localeCompare(b.dedupeKey));
    const latest = runs[runs.length - 1]!;
    if (!latest.inWindow) continue;
    if (options.agent && latest.agent !== options.agent.trim().toLowerCase()) continue;
    if (options.project && (latest.project ?? "").toLowerCase() !== options.project.trim().toLowerCase()) continue;

    const maxReassign = runs.reduce((acc, r) => Math.max(acc, r.reassignments ?? 0), 0);
    const n = Math.max(runs.length, 1 + maxReassign);

    const dbTask = latest.taskId ? dbTasks.get(latest.taskId) : undefined;
    const card = (latest.taskId ? cardMeta.byTaskId.get(latest.taskId) : undefined) ?? (latest.code ? cardMeta.byCode.get(latest.code) : undefined);
    const rev = card?.reviewStatus ?? latest.reviewStatus ?? (latest.taskId ? latestReviews.get(latest.taskId) : undefined);
    const status = card?.status ?? dbTask?.status;

    let score: number | null = null;
    if (latest.cancelled || status === "cancelled" || rev === "failed" || !latest.success) {
      score = 0;
    } else if (rev === "passed" || status === "closed") {
      score = 1 / n;
    } else {
      const anc = resolveAncestorOutcome(latest.taskId, latest.code);
      if (anc === "passed") score = 1 / n;
      else if (anc === "failed" || anc === "cancelled") score = 0;
    }

    if (score !== null) {
      ratedLeaves.push({
        agent: latest.agent,
        model: latest.model,
        effort: latest.effort,
        score,
      });
    }
  }

  // Filter in-window samples for calls / exec_ok / duration / tokens
  const filtered = [...allSamples.values()].filter((s) => {
    if (!s.inWindow) return false;
    if (options.agent && s.agent !== options.agent.trim().toLowerCase()) return false;
    if (options.project && (s.project ?? "").toLowerCase() !== options.project.trim().toLowerCase()) return false;
    return true;
  });

  function aggregateSamples(
    list: NormalizedRunSample[],
    scores: number[],
    confidenceThreshold: number,
  ): TelemetryMetrics {
    const runsTotal = list.length;
    const successCount = list.filter((s) => s.success).length;
    const ratedCount = scores.length;
    const scoreSum = scores.reduce((acc, v) => acc + v, 0);
    const firstPassRate = ratedCount > 0 ? round4(scoreSum / ratedCount) : null;
    const reworkRate = firstPassRate !== null ? round4(Math.max(0, 1 - firstPassRate)) : null;

    const durations = list.map((s) => s.durationSec).filter((v): v is number => v !== null);
    const freshList = list.map((s) => s.freshTokens).filter((v): v is number => v !== null);
    const inputSum = list.reduce((acc, s) => acc + (s.inputTokens ?? 0), 0);
    const cachedSum = list.reduce((acc, s) => acc + (s.cachedTokens ?? 0), 0);

    return {
      runs_total: runsTotal,
      exec_success_rate: runsTotal > 0 ? round4(successCount / runsTotal) : 0,
      first_pass_rate: firstPassRate,
      rework_rate: reworkRate,
      effective_rated_tasks: ratedCount,
      avg_duration_s: durations.length > 0 ? round2(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      avg_fresh_tokens: freshList.length > 0 ? Math.round(freshList.reduce((a, b) => a + b, 0) / freshList.length) : null,
      cache_hit_ratio: inputSum > 0 ? round4(Math.min(1, cachedSum / inputSum)) : null,
      low_confidence: runsTotal < confidenceThreshold,
      samples_needed: Math.max(0, confidenceThreshold - runsTotal),
    };
  }

  // Group by (agent, model, effort), (agent, model), and (agent)
  const confidenceThreshold = Math.max(1, options.minSamples ?? 5);
  const groups = new Map<string, NormalizedRunSample[]>();
  const modelGroups = new Map<string, NormalizedRunSample[]>();
  const agentGroups = new Map<string, NormalizedRunSample[]>();
  for (const s of filtered) {
    const key = `${s.agent}\0${s.model}\0${s.effort}`;
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);

    const modelKey = `${s.agent}\0${s.model}`;
    const modelList = modelGroups.get(modelKey) ?? [];
    modelList.push(s);
    modelGroups.set(modelKey, modelList);

    const agentList = agentGroups.get(s.agent) ?? [];
    agentList.push(s);
    agentGroups.set(s.agent, agentList);
  }

  const groupScores = new Map<string, number[]>();
  const modelScores = new Map<string, number[]>();
  const agentScores = new Map<string, number[]>();
  for (const r of ratedLeaves) {
    const key = `${r.agent}\0${r.model}\0${r.effort}`;
    const gs = groupScores.get(key) ?? [];
    gs.push(r.score);
    groupScores.set(key, gs);

    const modelKey = `${r.agent}\0${r.model}`;
    const ms = modelScores.get(modelKey) ?? [];
    ms.push(r.score);
    modelScores.set(modelKey, ms);

    const as = agentScores.get(r.agent) ?? [];
    as.push(r.score);
    agentScores.set(r.agent, as);
  }

  const buckets: TelemetryBucket[] = [];
  for (const [key, list] of groups.entries()) {
    const first = list[0]!;
    buckets.push({
      agent: first.agent,
      model: first.model,
      effort: first.effort,
      ...aggregateSamples(list, groupScores.get(key) ?? [], confidenceThreshold),
    });
  }

  const fallbackByModel: TelemetryModelFallbackBucket[] = [];
  for (const [modelKey, list] of modelGroups.entries()) {
    const first = list[0]!;
    fallbackByModel.push({
      agent: first.agent,
      model: first.model,
      ...aggregateSamples(list, modelScores.get(modelKey) ?? [], confidenceThreshold),
    });
  }

  const fallbackByAgent: TelemetryAgentFallbackBucket[] = [];
  for (const [agentKey, list] of agentGroups.entries()) {
    const first = list[0]!;
    fallbackByAgent.push({
      agent: first.agent,
      ...aggregateSamples(list, agentScores.get(agentKey) ?? [], confidenceThreshold),
    });
  }

  const sortBuckets = <T extends TelemetryMetrics>(arr: T[]): void => {
    arr.sort((a, b) => {
      if (b.runs_total !== a.runs_total) return b.runs_total - a.runs_total;
      return b.exec_success_rate - a.exec_success_rate;
    });
  };
  sortBuckets(buckets);
  sortBuckets(fallbackByModel);
  sortBuckets(fallbackByAgent);

  return {
    window_days: windowDays,
    generated_at: new Date(nowMs).toISOString(),
    filters: {
      ...(options.project ? { project: options.project } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.minSamples !== undefined ? { min_samples: options.minSamples } : {}),
    },
    total_runs: filtered.length,
    buckets,
    fallback_by_model: fallbackByModel,
    fallback_by_agent: fallbackByAgent,
  };
}

export function backfillTelemetryHistory(options: TelemetryBackfillOptions): TelemetryBackfillResult {
  const obsidianDir = options.obsidianDir ?? taskVault(options.projectRoot);
  const cardMeta = scanCardReviewMetadata(obsidianDir);
  const rawRoot = join(options.projectRoot, ".agentdeck", "raw");
  const runFiles = collectRunJsonFiles(rawRoot);

  const fieldsFilled = {
    code: 0,
    model: 0,
    effort: 0,
    review_status: 0,
    duration_s: 0,
    first_pass: 0,
    project_name: 0,
    usage: 0,
  };
  let updatedRunJson = 0;

  const dbPath = getAgentDeckPaths(options.projectRoot, options.stateDir).database;
  const dbTaskInfo = new Map<string, { observedModel?: string; projectName?: string }>();
  let scannedDbRuns = 0;
  let updatedDbRuns = 0;

  if (existsSync(dbPath)) {
    const db = openDatabase(options.projectRoot, options.stateDir);
    try {
      const taskRows = db
        .prepare("SELECT id, status, observed_model, project_name, mirror_path FROM tasks")
        .all() as Array<{ id: string; status: string; observed_model: string | null; project_name: string | null; mirror_path: string | null }>;
      const updateTaskProjectStmt = db.prepare("UPDATE tasks SET project_name = ? WHERE id = ?");
      const updateTaskStatusStmt = db.prepare("UPDATE tasks SET status = ? WHERE id = ?");
      const hasReviewStmt = db.prepare("SELECT 1 FROM task_reviews WHERE task_id = ? LIMIT 1");
      const insertReviewStmt = db.prepare(
        "INSERT INTO task_reviews (task_id, delivery_round, status, reviewer) VALUES (?, 1, ?, 'backfill')",
      );
      for (const t of taskRows) {
        const card = cardMeta.byTaskId.get(t.id);
        const existingProject = cleanProjectName(t.project_name);
        const candidateProject = existingProject ?? card?.project ?? projectFromCardPath(t.mirror_path);
        if (!existingProject && candidateProject) {
          updateTaskProjectStmt.run(candidateProject, t.id);
          fieldsFilled.project_name += 1;
        } else if (!existingProject && t.project_name !== null && t.project_name !== "") {
          // Clean literal "null" / "none" strings in tasks.project_name
          updateTaskProjectStmt.run(null, t.id);
        }
        if (card?.status && ["closed", "completed", "cancelled"].includes(card.status)) {
          if (
            (card.status === "closed" && t.status !== "closed") ||
            (card.status === "cancelled" && t.status !== "cancelled") ||
            (card.status === "completed" && !["completed", "closed", "cancelled"].includes(t.status))
          ) {
            updateTaskStatusStmt.run(card.status, t.id);
          }
        }
        if (card?.reviewStatus && (card.reviewStatus === "passed" || card.reviewStatus === "failed")) {
          if (!hasReviewStmt.get(t.id)) {
            insertReviewStmt.run(t.id, card.reviewStatus);
            fieldsFilled.review_status += 1;
          }
        }
        dbTaskInfo.set(t.id, {
          observedModel: t.observed_model && t.observed_model.trim() ? t.observed_model.trim() : undefined,
          projectName: candidateProject,
        });
      }
      const runRows = db
        .prepare("SELECT id, task_id, agent, model, effort FROM task_runs")
        .all() as Array<{ id: number; task_id: string; agent: string; model: string | null; effort: string | null }>;
      scannedDbRuns = runRows.length;
      const updateRunStmt = db.prepare("UPDATE task_runs SET model = ?, effort = ? WHERE id = ?");
      for (const row of runRows) {
        const card = cardMeta.byTaskId.get(row.task_id);
        const dbTask = dbTaskInfo.get(row.task_id);
        const rawModel = row.model && row.model.trim() && !MISSING_MODEL_TOKENS.has(row.model.trim().toLowerCase())
          ? row.model.trim()
          : (dbTask?.observedModel ?? card?.model);
        const normalized = normalizeTelemetryIdentity(row.agent, rawModel, row.effort);
        const prevModel = (row.model ?? "").trim();
        const prevEffort = (row.effort ?? "").trim();
        const modelChanged = normalized.model !== prevModel;
        const effortChanged = normalized.effort !== prevEffort;
        if (modelChanged || effortChanged) {
          updateRunStmt.run(normalized.model, normalized.effort, row.id);
          updatedDbRuns += 1;
          if (modelChanged) fieldsFilled.model += 1;
          if (effortChanged) fieldsFilled.effort += 1;
        }
      }

      // Backfill interactive Antigravity timeline entries from task cards into task_runs (idempotent).
      const hasTaskStmt = db.prepare("SELECT id, project_name FROM tasks WHERE id = ?");
      const insertTaskStmt = db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, project_name, title, mirror_path, task_file, log_path, created_at, updated_at)
        VALUES (?, 'antigravity', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const existingAgRunsStmt = db.prepare(
        "SELECT started_at, finished_at FROM task_runs WHERE task_id = ? AND agent = 'antigravity'",
      );
      const insertAgRunStmt = db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, resumed, status, started_at, finished_at)
        VALUES (?, 'antigravity', ?, ?, 0, 'completed', ?, ?)
      `);
      for (const { fullPath, fallbackProject } of cardMeta.cardPaths) {
        const entries = extractCardAntigravityEntries(fullPath, fallbackProject, obsidianDir ?? options.projectRoot);
        if (entries.length === 0) continue;
        const first = entries[0]!;
        const existingTask = hasTaskStmt.get(first.taskId) as { id: string; project_name: string | null } | undefined;
        if (!existingTask) {
          // Mirror the real card state (same mapping as agent_dispatch.py): only an
          // in_progress card is "running"; open cards queue, other states keep their meaning.
          const cardState = canonicalCardStatus(first.cardStatus);
          const sqlStatus = cardState === "in_progress"
            ? "running"
            : ["closed", "completed", "cancelled", "async", "deferred", "blocked"].includes(cardState)
              ? cardState
              : "queued";
          const rawDir = join(options.projectRoot, ".agentdeck", "raw", "by-id", first.taskId);
          insertTaskStmt.run(
            first.taskId,
            first.title ?? first.taskId,
            sqlStatus,
            first.project ?? null,
            first.title ?? null,
            first.mirrorPath,
            join(rawDir, "task.json"),
            join(rawDir, "dispatch.log"),
            first.startedAt,
            entries[entries.length - 1]!.finishedAt,
          );
          if (first.project) fieldsFilled.project_name += 1;
        } else if (!cleanProjectName(existingTask.project_name) && first.project) {
          updateTaskProjectStmt.run(first.project, first.taskId);
          fieldsFilled.project_name += 1;
        }
        const existingRuns = existingAgRunsStmt.all(first.taskId) as Array<{ started_at: string; finished_at: string | null }>;
        const existingMs = existingRuns.map((r) => parseIsoMs(r.finished_at ?? r.started_at)).filter((ms) => ms > 0);
        for (const entry of entries) {
          const entryMs = parseIsoMs(entry.finishedAt);
          if (existingMs.some((ms) => Math.abs(ms - entryMs) <= 5000)) continue;
          insertAgRunStmt.run(entry.taskId, entry.model, entry.effort, entry.startedAt, entry.finishedAt);
          existingMs.push(entryMs);
          updatedDbRuns += 1;
        }
      }
    } finally {
      db.close();
    }
  }

  for (const manifestPath of runFiles) {
    let run: Record<string, unknown>;
    try {
      run = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const taskId = typeof run.task_id === "string" ? run.task_id.trim() : "";
    const existingCode = typeof run.code === "string" ? run.code.trim() : "";
    const card = (taskId ? cardMeta.byTaskId.get(taskId) : undefined) ?? (existingCode ? cardMeta.byCode.get(existingCode) : undefined);
    const dbTask = taskId ? dbTaskInfo.get(taskId) : undefined;
    let changed = false;

    if (!existingCode && card && "code" in card && card.code) {
      run.code = card.code;
      fieldsFilled.code += 1;
      changed = true;
    }
    const existingModel = typeof run.model === "string" ? run.model.trim() : "";
    const existingEffort = typeof run.effort === "string" ? run.effort.trim() : "";
    const rawCandidateModel = existingModel && !MISSING_MODEL_TOKENS.has(existingModel.toLowerCase())
      ? existingModel
      : (card?.model ?? dbTask?.observedModel);
    const normalized = normalizeTelemetryIdentity(run.agent, rawCandidateModel, existingEffort);
    if (normalized.model !== existingModel) {
      run.model = normalized.model;
      fieldsFilled.model += 1;
      changed = true;
    }
    if (normalized.effort !== existingEffort) {
      run.effort = normalized.effort;
      fieldsFilled.effort += 1;
      changed = true;
    }
    const existingProject = cleanProjectName(run.project_name) ?? cleanProjectName(run.project);
    const candidateProject = existingProject ?? card?.project ?? dbTask?.projectName ?? projectFromCardPath(run.transcript);
    if (candidateProject && cleanProjectName(run.project_name) !== candidateProject) {
      run.project_name = candidateProject;
      fieldsFilled.project_name += 1;
      changed = true;
    }
    const existingReview = typeof run.review_status === "string" ? run.review_status.trim() : "";
    if (!existingReview && card?.reviewStatus) {
      run.review_status = card.reviewStatus;
      fieldsFilled.review_status += 1;
      changed = true;
    }
    if (!run.usage) {
      const extractedUsage = extractUsageFromRawLog(run.raw_log, normalized.agent);
      if (extractedUsage) {
        run.usage = extractedUsage;
        fieldsFilled.usage += 1;
        changed = true;
      }
    }
    const state = typeof run.state === "string" ? run.state.trim().toLowerCase() : "";
    if (
      (run.first_pass === undefined || run.first_pass === null) &&
      ["completed", "failed", "timeout", "launch_failed", "interrupted"].includes(state)
    ) {
      const exitOk = run.exit_code === undefined || run.exit_code === 0;
      const isFirstRound = typeof run.round === "number" ? run.round <= 1 : true;
      run.first_pass = state === "completed" && exitOk && card?.reviewStatus !== "failed" ? isFirstRound : false;
      fieldsFilled.first_pass += 1;
      changed = true;
    }
    if (run.duration_s === undefined || run.duration_s === null) {
      const startedMs = parseIsoMs(typeof run.started_at === "string" ? run.started_at : "");
      const finishedMs = parseIsoMs(typeof run.finished_at === "string" ? run.finished_at : "");
      if (startedMs > 0 && finishedMs >= startedMs) {
        run.duration_s = round2((finishedMs - startedMs) / 1000);
        fieldsFilled.duration_s += 1;
        changed = true;
      }
    }

    if (changed) {
      writeFileSync(manifestPath, JSON.stringify(run, null, 2) + "\n", "utf8");
      updatedRunJson += 1;
    }
  }

  return {
    scanned_cards: cardMeta.cardCount,
    scanned_run_json: runFiles.length,
    scanned_db_runs: scannedDbRuns,
    updated_run_json: updatedRunJson,
    updated_db_runs: updatedDbRuns,
    fields_filled: fieldsFilled,
  };
}

export function formatTelemetryBackfillReport(result: TelemetryBackfillResult): string {
  return [
    "Deck Core Telemetry Backfill Complete:",
    `  Scanned: cards=${result.scanned_cards}, run_json=${result.scanned_run_json}, db_runs=${result.scanned_db_runs}`,
    `  Updated: run_json=${result.updated_run_json}, db_runs=${result.updated_db_runs}`,
    `  Filled:  code=${result.fields_filled.code}, model=${result.fields_filled.model}, effort=${result.fields_filled.effort}, review_status=${result.fields_filled.review_status}, first_pass=${result.fields_filled.first_pass}, project_name=${result.fields_filled.project_name}, usage=${result.fields_filled.usage}, duration_s=${result.fields_filled.duration_s}`,
  ].join("\n");
}

export function formatTelemetryTable(result: RoutingTelemetryResult): string {
  if (result.buckets.length === 0) {
    return `No telemetry runs found in the last ${result.window_days} days.`;
  }
  const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 1000) / 10}%`);
  const lines = [
    `Deck Core Telemetry (last ${result.window_days}d, ${result.total_runs} runs):`,
    "agent | model | effort | runs | exec_ok | first_pass | rework | avg_dur_s | avg_fresh_tok | cache_hit | conf",
  ];
  for (const b of result.buckets) {
    lines.push(
      [
        b.agent,
        b.model,
        b.effort,
        String(b.runs_total),
        pct(b.exec_success_rate),
        pct(b.first_pass_rate),
        pct(b.rework_rate),
        b.avg_duration_s === null ? "-" : `${b.avg_duration_s}s`,
        b.avg_fresh_tokens === null ? "-" : String(b.avg_fresh_tokens),
        pct(b.cache_hit_ratio),
        b.low_confidence ? `low(need ${b.samples_needed})` : "ok",
      ].join(" | "),
    );
  }
  if (result.fallback_by_agent.length > 0) {
    lines.push("", "Fallback by agent:");
    for (const a of result.fallback_by_agent) {
      lines.push(
        `  ${a.agent}: runs=${a.runs_total}, exec_ok=${pct(a.exec_success_rate)}, first_pass=${pct(a.first_pass_rate)}, conf=${a.low_confidence ? `low(need ${a.samples_needed})` : "ok"}`,
      );
    }
  }
  return lines.join("\n");
}
