import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isPidAlive } from "./later.js";
import { openDatabase } from "./database.js";
import { canonicalCardStatus } from "./status-contract.js";

export const DEFAULT_INTERACTIVE_INACTIVITY_MS = 15 * 60 * 1000;
export const DEFAULT_ACTIVE_HEARTBEAT_MS = 5 * 60 * 1000;
export const UNKNOWN_METADATA = new Set(["", "unknown", "default", "agent default", "null", "none", "~"]);

export type ExecutionKind = "interactive" | "review" | "dispatch" | "unknown";

export interface ExecutionConfig {
  /** Interactive runs stop driving busy state after this much silence. */
  interactiveInactivityMs: number;
  /** Local hooks should sample real activity no more often than this. */
  heartbeatMs: number;
}

export interface ExecutionRunRow {
  id: number;
  task_id: string;
  agent: string;
  model: string | null;
  effort: string | null;
  model_tier: string | null;
  status: string;
  started_at: string;
  finished_at: string | null;
  execution_kind: string | null;
  session_id: string | null;
  last_activity_at: string | null;
  task_status: string;
  task_agent: string;
  worker_pid: number | null;
  agent_pid?: number | null;
  title?: string | null;
  mirror_path?: string | null;
}

function boundedMinutes(value: unknown, fallbackMinutes: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallbackMinutes;
  return Math.max(0.05, Math.min(numeric, 24 * 60));
}

export function readExecutionConfig(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  stateDir?: string,
): ExecutionConfig {
  const fallback = {
    interactiveInactivityMs: DEFAULT_INTERACTIVE_INACTIVITY_MS,
    heartbeatMs: DEFAULT_ACTIVE_HEARTBEAT_MS,
  };
  let interactiveMinutes = 15;
  let heartbeatMinutes = 5;
  try {
    const dir = stateDir
      ? stateDir
      : join(projectRoot, ".agentdeck", "state");
    const path = join(dir, "deck.config.json");
    if (existsSync(path)) {
      const data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
      const execution = data.execution && typeof data.execution === "object"
        ? data.execution as Record<string, unknown>
        : data;
      interactiveMinutes = boundedMinutes(execution.interactiveInactivityMinutes, interactiveMinutes);
      heartbeatMinutes = boundedMinutes(execution.heartbeatMinutes, heartbeatMinutes);
    }
  } catch {
    // Invalid optional config falls back to the documented 15/5 minute defaults.
  }
  const envMs = Number(env.AGENTDECK_INTERACTIVE_INACTIVITY_MS);
  const inactivityMs = Number.isFinite(envMs) && envMs > 0
    ? Math.max(3000, Math.min(envMs, 24 * 60 * 60 * 1000))
    : Math.round(interactiveMinutes * 60 * 1000);
  const envHeartbeatMs = Number(env.AGENTDECK_ACTIVE_HEARTBEAT_MS);
  const heartbeatMs = Number.isFinite(envHeartbeatMs) && envHeartbeatMs > 0
    ? Math.max(60 * 1000, Math.min(envHeartbeatMs, 24 * 60 * 60 * 1000))
    : Math.round(heartbeatMinutes * 60 * 1000);
  return {
    interactiveInactivityMs: inactivityMs || fallback.interactiveInactivityMs,
    heartbeatMs: heartbeatMs || fallback.heartbeatMs,
  };
}

export function parseExecutionTimeMs(value: unknown): number {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return 0;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(raw)) {
    const parsed = Date.parse(raw.replace(" ", "T") + "+08:00");
    if (Number.isFinite(parsed)) return parsed;
  }
  const parsed = Date.parse(raw.endsWith("Z") || /[+-]\d\d:\d\d$/.test(raw) ? raw : raw.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeExecutionMetadata(value?: string | null): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || UNKNOWN_METADATA.has(text.toLowerCase())) return undefined;
  return text;
}

/** A task/card must be actively in progress; completed/pending review/closed/cancelled and waits are not busy. */
export function taskCanBeBusy(taskStatus: unknown): boolean {
  return canonicalCardStatus(typeof taskStatus === "string" ? taskStatus : "") === "in_progress";
}

export function isExecutionRunFresh(
  run: Pick<ExecutionRunRow, "status" | "execution_kind" | "started_at" | "last_activity_at">,
  taskStatus: unknown,
  nowMs: number,
  config: ExecutionConfig = {
    interactiveInactivityMs: DEFAULT_INTERACTIVE_INACTIVITY_MS,
    heartbeatMs: DEFAULT_ACTIVE_HEARTBEAT_MS,
  },
): boolean {
  if (String(run.status || "").toLowerCase() !== "running") return false;
  const kind = String(run.execution_kind || "unknown").toLowerCase();
  if (kind === "dispatch") {
    // A live dispatch worker is real evidence even when the card was marked
    // completed/pending review; terminal closed/cancelled cards stay quiescent.
    const canonical = canonicalCardStatus(typeof taskStatus === "string" ? taskStatus : "");
    return canonical !== "closed" && canonical !== "cancelled";
  }
  if (kind === "review") {
    if (taskStatus !== "completed") return false;
  } else if ((kind !== "interactive" && kind !== "unknown") || !taskCanBeBusy(taskStatus)) return false;
  const activity = parseExecutionTimeMs(run.last_activity_at ?? run.started_at);
  if (!activity) return false;
  const age = nowMs - activity;
  return age >= -5 * 60 * 1000 && age <= config.interactiveInactivityMs;
}

function runColumns(database: DatabaseSync): Set<string> {
  try {
    return new Set(
      (database.prepare("PRAGMA table_info(task_runs)").all() as Array<{ name: string }>).map((column) => column.name),
    );
  } catch {
    return new Set();
  }
}

export function freshTaskRuns(
  database: DatabaseSync,
  options: { nowMs?: number; config?: ExecutionConfig } = {},
): ExecutionRunRow[] {
  const columns = runColumns(database);
  if (!columns.has("task_id")) return [];
  const hasKind = columns.has("execution_kind");
  const hasSession = columns.has("session_id");
  const hasActivity = columns.has("last_activity_at");
  const rows = database.prepare(`
    SELECT r.id, r.task_id, r.agent, r.model, r.effort, r.model_tier, r.status,
           r.started_at, r.finished_at,
           ${hasKind ? "r.execution_kind" : "NULL AS execution_kind"},
           ${hasSession ? "r.session_id" : "NULL AS session_id"},
           ${hasActivity ? "r.last_activity_at" : "NULL AS last_activity_at"},
           t.status AS task_status, t.agent AS task_agent, t.worker_pid, t.agent_pid,
           t.title, t.mirror_path
    FROM task_runs r
    JOIN tasks t ON t.id = r.task_id
    WHERE r.status = 'running'
    ORDER BY r.id
  `).all() as unknown as ExecutionRunRow[];
  const nowMs = options.nowMs ?? Date.now();
  const config = options.config ?? {
    interactiveInactivityMs: DEFAULT_INTERACTIVE_INACTIVITY_MS,
    heartbeatMs: DEFAULT_ACTIVE_HEARTBEAT_MS,
  };
  return rows.filter((row) => {
    if (row.execution_kind === "dispatch" &&
        (!row.worker_pid || row.worker_pid <= 0 || !isPidAlive(row.worker_pid))) return false;
    return isExecutionRunFresh(row, row.task_status, nowMs, config);
  });
}

export function freshExecutionTaskIds(
  database: DatabaseSync,
  options: { nowMs?: number; config?: ExecutionConfig } = {},
): Set<string> {
  return new Set(freshTaskRuns(database, options).map((run) => run.task_id));
}

export function executionOwnerKey(agent: string, taskId?: string, sessionId?: string): string {
  const owner = "agent:" + (agent.trim() || "unknown");
  return taskId ? "task:" + taskId : sessionId ? owner + "/" + encodeURIComponent(sessionId) : owner;
}

function claimScopeFilter(cardRef?: string): { sql: string; params: string[] } {
  if (cardRef) {
    return {
      sql: "(task_id = ? OR (task_id IS NULL AND card_ref = ?))",
      params: [],
    };
  }
  return { sql: "task_id = ?", params: [] };
}

function bindExecutionClaims(
  database: DatabaseSync,
  input: { taskId: string; agent: string; sessionId?: string; executionKind: ExecutionKind; cardRef?: string },
  runId: number,
): void {
  let owner: string;
  if (input.executionKind === "dispatch") owner = executionOwnerKey("", input.taskId);
  else if (input.sessionId) owner = executionOwnerKey(input.agent, undefined, input.sessionId);
  else owner = executionOwnerKey(input.agent);
  const filter = claimScopeFilter(input.cardRef);
  const params = input.cardRef ? [input.taskId, input.cardRef] : [input.taskId];
  database.prepare(
    `UPDATE claims SET execution_run_id = ? WHERE execution_run_id IS NULL AND owner_key = ? AND ${filter.sql}`,
  ).run(runId, owner, ...params);
}

function releaseFinishedExecutionClaims(
  database: DatabaseSync,
  input: { taskId: string; agent: string; sessionId?: string; executionKind: ExecutionKind; cardRef?: string },
  runIds: number[],
): number {
  if (!runIds.length) return 0;
  const placeholders = runIds.map(() => "?").join(", ");
  let released = Number(database.prepare(
    `DELETE FROM claims WHERE execution_run_id IN (${placeholders})`,
  ).run(...runIds).changes);
  const hasOtherRun = (condition: string, params: Array<string | number>) =>
    database.prepare(
      `SELECT 1 FROM task_runs WHERE task_id = ? AND ${condition} AND status = 'running' `
      + `AND id NOT IN (${placeholders}) LIMIT 1`,
    ).get(...params, ...runIds);
  const cardFilter = input.cardRef
    ? { sql: "(task_id = ? OR (task_id IS NULL AND card_ref = ?))", params: [input.taskId, input.cardRef] }
    : { sql: "task_id = ?", params: [input.taskId] };
  if (input.executionKind === "dispatch") {
    if (!hasOtherRun("COALESCE(execution_kind, 'unknown') = 'dispatch'", [input.taskId])) {
      released += Number(database.prepare(
        `DELETE FROM claims WHERE execution_run_id IS NULL AND owner_key = ? AND ${cardFilter.sql}`,
      ).run(executionOwnerKey("", input.taskId), ...cardFilter.params).changes);
    }
  } else if (input.sessionId) {
    if (!hasOtherRun(
      "agent = ? AND session_id = ? AND COALESCE(execution_kind, 'unknown') IN ('interactive', 'review', 'unknown')",
      [input.taskId, input.agent, input.sessionId],
    )) {
      released += Number(database.prepare(
        `DELETE FROM claims WHERE execution_run_id IS NULL AND owner_key = ? AND ${cardFilter.sql}`,
      ).run(executionOwnerKey(input.agent, undefined, input.sessionId), ...cardFilter.params).changes);
    }
  } else {
    const remaining = hasOtherRun(
      "agent = ? AND COALESCE(execution_kind, 'unknown') IN ('interactive', 'review', 'unknown') "
      + "AND (session_id IS NULL OR session_id = '')",
      [input.taskId, input.agent],
    );
    if (!remaining) {
      released += Number(database.prepare(
        `DELETE FROM claims WHERE execution_run_id IS NULL AND owner_key = ? AND ${cardFilter.sql}`,
      ).run(executionOwnerKey(input.agent), ...cardFilter.params).changes);
    }
  }
  return released;
}

export interface StartExecutionInput {
  projectRoot: string;
  stateDir?: string;
  taskId: string;
  agent: string;
  sessionId?: string;
  executionKind?: ExecutionKind;
  model?: string;
  effort?: string;
  nowMs?: number;
  /** Explicit human/agent takeover wins even over a competing live executor. */
  takeover?: boolean;
  /** Explicit assignment is a caller-supplied owner change, not inferred from activity. */
  assignment?: boolean;
  cardRef?: string;
  releaseOwnClaimsOnFinish?: boolean;
}

export interface StartExecutionResult {
  runId?: number;
  created: boolean;
  ownershipChanged: boolean;
  previousAgent?: string;
  competing: boolean;
}

function ensureExecutionColumns(database: DatabaseSync): void {
  const columns = runColumns(database);
  if (!columns.has("task_id")) return;
  for (const [name, definition] of [
    ["execution_kind", "TEXT"],
    ["session_id", "TEXT"],
    ["last_activity_at", "TEXT"],
  ] as const) {
    if (!columns.has(name)) database.exec(`ALTER TABLE task_runs ADD COLUMN ${name} ${definition}`);
  }
}

/**
 * Start or continue one continuous interactive run. Mere reads, claims and heartbeats
 * never call this; activity events only extend an existing run.
 */
export function startExecution(input: StartExecutionInput): StartExecutionResult {
  const database = openDatabase(input.projectRoot, input.stateDir);
  try {
    database.exec("BEGIN IMMEDIATE");
    ensureExecutionColumns(database);
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const agent = normalizeExecutionMetadata(input.agent) ?? "unknown";
    const sessionId = input.sessionId?.trim() || undefined;
    const kind: ExecutionKind = input.executionKind ?? "interactive";
    const task = database.prepare("SELECT id, agent, status, title, mirror_path FROM tasks WHERE id = ?")
      .get(input.taskId) as { id: string; agent: string; status: string; title?: string; mirror_path?: string } | undefined;
    if (!task) {
      database.exec("COMMIT");
      return { created: false, ownershipChanged: false, competing: false };
    }
    const config = readExecutionConfig(input.projectRoot, process.env, input.stateDir);
    const fresh = freshTaskRuns(database, { nowMs, config }).filter((run) => run.task_id === input.taskId);
    const sameRun = fresh.find((run) =>
      run.agent === agent && (run.execution_kind || "unknown") === kind &&
      (sessionId ? run.session_id === sessionId : !run.session_id),
    );
    const competing = fresh.some((run) =>
      !sameRun || run.id !== sameRun.id
        ? (run.agent !== agent || (sessionId && run.session_id && run.session_id !== sessionId))
        : false,
    );
    const currentAgent = String(task.agent || "").trim();
    const missingOrWeb = !currentAgent || UNKNOWN_METADATA.has(currentAgent.toLowerCase()) ||
      /^[a-z0-9]+-web(?:[:@_-].*)?$/i.test(currentAgent);
    if (kind === "review" && task.status !== "completed") throw new Error("Review requires a completed card");
    const shouldTransfer = input.takeover || input.assignment ||
      (kind !== "review" && (missingOrWeb || (currentAgent !== agent && !competing)));
    const ownershipChanged = currentAgent !== agent && shouldTransfer;

    // A new valid start retires same-agent interactive runs whose activity
    // expired. Their history stays intact but a late heartbeat cannot revive them.
    const staleCutoff = new Date(nowMs - config.interactiveInactivityMs).toISOString();
    database.prepare(
      `UPDATE task_runs SET status = 'failed', finished_at = ?, error = COALESCE(error, 'interactive inactivity expiry')
       WHERE task_id = ? AND agent = ? AND status = 'running'
         AND COALESCE(execution_kind, 'unknown') <> 'dispatch'
         AND julianday(COALESCE(last_activity_at, started_at)) < julianday(?)`,
    ).run(now, input.taskId, agent, staleCutoff);

    if (sameRun) {
      database.prepare(
        "UPDATE task_runs SET last_activity_at = ?, model = COALESCE(?, model), effort = COALESCE(?, effort), session_id = COALESCE(session_id, ?) WHERE id = ? AND status = 'running'",
      ).run(now, normalizeExecutionMetadata(input.model) ?? null, normalizeExecutionMetadata(input.effort) ?? null, sessionId ?? null, sameRun.id);
      if (ownershipChanged) {
        database.prepare(
          "UPDATE tasks SET agent = ?, model_override = ?, effort = ?, observed_model = NULL, model_tier = NULL, model_tier_reason = NULL, updated_at = ? WHERE id = ?",
        ).run(agent, normalizeExecutionMetadata(input.model) ?? null, normalizeExecutionMetadata(input.effort) ?? null, now, input.taskId);
      }
      bindExecutionClaims(database, {
        taskId: input.taskId, agent, sessionId, executionKind: kind, cardRef: input.cardRef,
      }, sameRun.id);
      database.exec("COMMIT");
      return {
        runId: sameRun.id, created: false, ownershipChanged,
        previousAgent: currentAgent || undefined, competing,
      };
    }

    const hadRuns = database.prepare("SELECT 1 FROM task_runs WHERE task_id = ? LIMIT 1").get(input.taskId);
    const inserted = database.prepare(`
      INSERT INTO task_runs (
        task_id, agent, model, effort, model_tier, resumed, status, started_at,
        execution_kind, session_id, last_activity_at
      ) VALUES (?, ?, ?, ?, NULL, ?, 'running', ?, ?, ?, ?)
    `).run(
      input.taskId,
      agent,
      normalizeExecutionMetadata(input.model) ?? null,
      normalizeExecutionMetadata(input.effort) ?? null,
      hadRuns ? 1 : 0,
      now,
      kind,
      sessionId ?? null,
      now,
    );
    if (ownershipChanged) {
      database.prepare(
        "UPDATE tasks SET agent = ?, model_override = ?, effort = ?, observed_model = NULL, model_tier = NULL, model_tier_reason = NULL, updated_at = ? WHERE id = ?",
      ).run(agent, normalizeExecutionMetadata(input.model) ?? null, normalizeExecutionMetadata(input.effort) ?? null, now, input.taskId);
    } else if (currentAgent === agent && (input.model || input.effort)) {
      database.prepare(
        "UPDATE tasks SET model_override = COALESCE(?, model_override), effort = COALESCE(?, effort), updated_at = ? WHERE id = ?",
      ).run(normalizeExecutionMetadata(input.model) ?? null, normalizeExecutionMetadata(input.effort) ?? null, now, input.taskId);
    }
    if (kind !== "review" && canonicalCardStatus(task.status) !== "in_progress" && (input.takeover || input.assignment || !competing)) {
      database.prepare(
        "UPDATE tasks SET status = 'running', started_at = COALESCE(started_at, ?), finished_at = NULL, updated_at = ? WHERE id = ?",
      ).run(now, now, input.taskId);
    }
    const runId = Number(inserted.lastInsertRowid);
    bindExecutionClaims(database, {
      taskId: input.taskId, agent, sessionId, executionKind: kind, cardRef: input.cardRef,
    }, runId);
    database.exec("COMMIT");
    return {
      runId,
      created: true,
      ownershipChanged,
      previousAgent: currentAgent || undefined,
      competing,
    };
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  } finally {
    database.close();
  }
}

/** Extend only an already-running interactive run; a late heartbeat never creates/revives a run. */
export function recordExecutionActivity(input: {
  projectRoot: string;
  stateDir?: string;
  taskId: string;
  agent: string;
  sessionId?: string;
  runId?: number;
  nowMs?: number;
}): number {
  const database = openDatabase(input.projectRoot, input.stateDir);
  try {
    ensureExecutionColumns(database);
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const agent = normalizeExecutionMetadata(input.agent) ?? "unknown";
    const sessionId = input.sessionId?.trim() || undefined;
    const task = database.prepare("SELECT status FROM tasks WHERE id = ?").get(input.taskId) as { status: string } | undefined;
    if (!task || (!taskCanBeBusy(task.status) && task.status !== "completed")) return 0;
    const config = readExecutionConfig(input.projectRoot, process.env, input.stateDir);
    if (agent === "unknown") return 0;
    // Without an ID, even a completed predecessor makes this event ambiguous.
    const rows = database.prepare(`
      SELECT id, status, execution_kind, started_at, last_activity_at FROM task_runs
      WHERE task_id = ? AND lower(agent) = ? AND COALESCE(session_id, '') = ?
        AND execution_kind IN ('interactive','review') AND (? IS NULL OR id = ?) LIMIT 2
    `).all(input.taskId, agent.toLowerCase(), sessionId ?? "", input.runId ?? null, input.runId ?? null) as unknown as ExecutionRunRow[];
    if (rows.length !== 1 || !isExecutionRunFresh(rows[0]!, task.status, nowMs, config)) return 0;
    return Number(database.prepare(
      "UPDATE task_runs SET last_activity_at = ? WHERE id = ? AND status = 'running'",
    ).run(now, rows[0]!.id).changes);
  } finally {
    database.close();
  }
}

export function finishExecution(input: {
  projectRoot: string;
  stateDir?: string;
  taskId: string;
  agent?: string;
  sessionId?: string;
  runId?: number;
  executionKind?: ExecutionKind;
  status?: "completed" | "failed" | "cancelled";
  nowMs?: number;
  releaseClaims?: boolean;
  cardRef?: string;
  error?: string;
}): number {
  const database = openDatabase(input.projectRoot, input.stateDir);
  let finished = 0;
  try {
    database.exec("BEGIN IMMEDIATE");
    ensureExecutionColumns(database);
    const now = new Date(input.nowMs ?? Date.now()).toISOString();
    const status = input.status ?? "completed";
    const kind: ExecutionKind = input.executionKind ?? "interactive";
    const agent = normalizeExecutionMetadata(input.agent);
    const sessionId = input.sessionId?.trim() || undefined;
    if (!agent || (kind !== "interactive" && kind !== "review" && kind !== "dispatch")) {
      database.exec("COMMIT");
      return 0;
    }
    interface FinishRow {
      id: number;
      task_id: string;
      agent: string;
      status: string;
      execution_kind: string | null;
      session_id: string | null;
    }
    const matchesIdentity = (row: FinishRow): boolean =>
      row.task_id === input.taskId &&
      String(row.agent || "").trim().toLowerCase() === agent.toLowerCase() &&
      String(row.session_id || "").trim() === (sessionId || "") &&
      row.execution_kind === kind;

    let targets: FinishRow[] = [];
    if (input.runId !== undefined) {
      const row = database.prepare(
        "SELECT id, task_id, agent, status, execution_kind, session_id FROM task_runs WHERE id = ?",
      ).get(input.runId) as FinishRow | undefined;
      if (!row || !matchesIdentity(row) || String(row.status || "").toLowerCase() !== "running") {
        database.exec("COMMIT");
        return 0;
      }
      targets = [row];
    } else {
      const allowedKind = kind;
      const sessionClause = sessionId ? "session_id = ?" : "(session_id IS NULL OR session_id = '')";
      const params: Array<string | number> = [input.taskId, agent.toLowerCase(), allowedKind];
      if (sessionId) params.push(sessionId);
      targets = database.prepare(
        `SELECT id, task_id, agent, status, execution_kind, session_id FROM task_runs
         WHERE task_id = ? AND lower(agent) = ? AND COALESCE(execution_kind, 'unknown') = ?
           AND ${sessionClause} ORDER BY id LIMIT 2`,
      ).all(...params) as unknown as FinishRow[];
      if (targets.length !== 1 || targets[0]!.status !== "running") {
        database.exec("COMMIT");
        return 0;
      }
    }
    const finishedIds: number[] = [];
    for (const row of targets) {
      const result = database.prepare(
        "UPDATE task_runs SET status = ?, finished_at = ?, last_activity_at = ?, error = COALESCE(?, error) "
        + "WHERE id = ? AND status = 'running'",
      ).run(status, now, now, input.error ?? null, row.id);
      if (Number(result.changes) > 0) finishedIds.push(row.id);
    }
    if (finishedIds.length > 0 && input.releaseClaims !== false) {
      releaseFinishedExecutionClaims(database, {
        taskId: input.taskId,
        agent,
        sessionId,
        executionKind: kind,
        cardRef: input.cardRef,
      }, finishedIds);
    }
    finished = finishedIds.length;
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  } finally {
    database.close();
  }
  return finished;
}
