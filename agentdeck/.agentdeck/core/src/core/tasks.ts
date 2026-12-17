import { assertExecutionCard, findVaultCard, listVaultCards } from "./card-policy.js";
import { mergeEnvironment } from "./runner.js";
import { cardCodePattern, codeFromCardPath, loadCardPolicy } from "./card-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentAdapter, loadAgentRegistry, validateModelOverride } from "../adapters/adapter.js";
import {
  chooseTier,
  inferEffortForModel,
  normalizeModelToken,
  resolveEffectiveModel,
  type ModelTier,
  type TierRequest,
} from "./tiers.js";
import type { AgentUsage } from "../adapters/result.js";
import { findSimilarActiveTasks, recordScopeViolations } from "./collisions.js";
import {
  assertPathsUnclaimed,
  claimPathsInTransaction,
  releaseClaims,
} from "./claims.js";
import type { DatabaseSync } from "node:sqlite";
import { describeScope, normalizeScope, patternWithinScope } from "./scope.js";
import { checkQuota } from "./quota.js";
import { getAgentDeckPaths, openDatabase, openReadOnlyDatabase } from "./database.js";
import { executionOwnerKey } from "./execution.js";
import { formatPreflightFailure, runSyncPreflightChecks } from "./preflight.js";
import { createNotice } from "./notices.js";
import { ensureCardTaskRow } from "./card-lineage.js";
import { businessFile, candidateProject, classifyProject, loadProjectRoutes, clearDirectTracking, directWorkspaceResult } from "./task-routing.js";
import { syncObsidianTaskNote } from "./task-notes.js";
import { findTaskCard, reserveTaskCode, resolveTaskId, taskVault } from "./task-codes.js";
import {
  captureRollbackAnchor,
  createTaskWorkspace,
  finalizeTaskWorkspace,
  persistRollbackAnchor,
  type FinalizedWorkspace,
} from "./worktrees.js";
import {
  TASK_PAUSABLE_STATUSES,
  TASK_PERSISTED_TERMINAL_STATUSES,
  TASK_STOPPABLE_STATUSES,
  TASK_TERMINAL_STATUSES,
} from "./status-contract.js";

export type TaskStatus =
  | "queued"
  | "running"
  | "async"
  | "deferred"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "needs_reassignment"
  | "paused"
  | "orphaned"
  | "closed";

/** Token totals across every run of a task (first run, replies, reassignments). */
export interface TaskUsageTotals {
  runs: number;
  freshInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Runs whose CLI reported no usage (for example a run that crashed). */
  runsWithoutUsage: number;
}

export interface TaskMessage {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

interface AllowanceOverrideRequest {
  overrideAllowance?: boolean;
  allowanceOverrideReason?: string;
}

interface AllowanceOverride {
  requestedBy: string;
  reason: string;
}

export interface AgentDeckTask {
  id: string;
  code?: string;
  agent: string;
  prompt: string;
  status: TaskStatus;
  parentId?: string;
  depth: number;
  sessionId?: string;
  result?: string;
  error?: string;
  usage?: AgentUsage;
  taskFile: string;
  logPath: string;
  workerPid?: number;
  agentPid?: number;
  callerAgent?: string;
  sourceRoot?: string;
  worktreePath?: string;
  branchName?: string;
  baseCommit?: string;
  resultCommit?: string;
  changedFiles: string[];
  scope?: string[];
  scopeViolations: string[];
  totalUsage: TaskUsageTotals;
  budgetTokens?: number;
  reassignments: number;
  handoffReason?: string;
  /** Human authorization for the latest requested launch only. */
  allowanceOverride?: AllowanceOverride;
  /** You finished with it (review board "Done" or "End chat"); the office stops showing it. */
  dismissedAt?: string;
  /** You ended the conversation; no more follow-ups go to the agent. */
  conversationClosedAt?: string;
  /** Model tier for every run of this task, whichever agent runs it; undefined = the agent's own model. */
  modelTier?: ModelTier;
  modelTierReason?: string;
  modelOverride?: string;
  observedModel?: string;
  effort?: string;
  projectName?: string;
  title?: string;
  permission?: "read-only" | "workspace-write";
  noCard?: boolean;
  reworkOf?: string;
  duplicateWarnings?: string[];
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
}

interface TaskRow {
  id: string;
  agent: string;
  prompt: string;
  status: TaskStatus;
  parent_id: string | null;
  depth: number;
  session_id: string | null;
  result: string | null;
  error: string | null;
  usage_json: string | null;
  task_file: string;
  log_path: string;
  worker_pid: number | null;
  agent_pid: number | null;
  caller_agent: string | null;
  source_root: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  base_commit: string | null;
  result_commit: string | null;
  changed_files_json: string | null;
  scope_json: string | null;
  scope_violations_json: string | null;
  budget_tokens: number | null;
  reassignments: number | null;
  handoff_reason: string | null;
  allowance_override_json: string | null;
  dismissed_at: string | null;
  conversation_closed_at: string | null;
  model_tier: string | null;
  model_tier_reason: string | null;
  model_override: string | null;
  observed_model: string | null;
  effort?: string | null;
  project_name: string | null;
  mirror_path: string | null;
  no_card?: number | null;
  rework_of?: string | null;
  title: string | null;
  permission: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

interface MessageRow {
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export interface DelegateTaskInput extends AllowanceOverrideRequest {
  agent: string;
  prompt: string;
  projectRoot?: string;
  parentId?: string;
  parent?: string;
  depth?: number;
  callerAgent?: string;
  sourceRoot?: string;
  /** Project-relative files, folders, or globs the worker may change. */
  scope?: string[];
  /** Optional limit on fresh tokens (new input plus output) across all runs. */
  budgetTokens?: number;
  /** How hard the task is; maps to a model per agent. Omitted or "default" uses the agent's own model. */
  tier?: TierRequest;
  /** A configured model ID or alias, scoped to the selected agent. */
  model?: string;
  projectName?: string;
  title?: string;
  /** Explicit project card code (e.g. .0 or a numbered code matching a configured prefix). */
  code?: string;
  permission?: "read-only" | "workspace-write";
  /** Skip creating an independent Obsidian task card (default true when delegating under a parent). */
  noCard?: boolean;
  /** Explicitly force creating a standalone .1/.2 child card when parent is provided. */
  standaloneCard?: boolean;
  /** Optional prior task ID / short code that this delegation is reworking (for 1/n leaf telemetry). */
  reworkOf?: string;
  env?: NodeJS.ProcessEnv;
  /** Remote request identity committed with task creation. */
  requestId?: string;
  request?: { key: string; fingerprint: string; callerModel?: string; callerEffort?: string };
  requireScope?: boolean;
}

export interface TaskActionOptions {
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WaitTaskResult {
  task: AgentDeckTask;
  timedOut: boolean;
}

const terminalStatuses = TASK_TERMINAL_STATUSES as ReadonlySet<string> as Set<TaskStatus>;
const persistedTerminalStatuses = TASK_PERSISTED_TERMINAL_STATUSES as ReadonlySet<string> as Set<TaskStatus>;

/** A person stopped this run (cancel or pause), so the worker must not record a failure. */
export function isStoppedByUser(status: TaskStatus): boolean {
  return status === "cancelled" || status === "paused";
}
// Resolve tsx preflight + loader directly instead of the CLI wrapper, because the
// CLI wrapper spawns a child node.exe via cross-spawn without windowsHide: true.
const tsxRequire = createRequire(import.meta.url);
const tsxNodeArgs = [
  "--require",
  tsxRequire.resolve("tsx/preflight"),
  "--import",
  pathToFileURL(tsxRequire.resolve("tsx")).href,
];
const workerPath = fileURLToPath(new URL("../worker.ts", import.meta.url));

function emptyTotals(): TaskUsageTotals {
  return {
    runs: 0,
    freshInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    runsWithoutUsage: 0,
  };
}

function fromRow(row: TaskRow, projectRoot: string, stateDir?: string): AgentDeckTask {
  return {
    id: row.id,
    code: codeFromCardPath(row.mirror_path ?? "", cardCodePattern(loadCardPolicy(taskVault(projectRoot) ?? projectRoot, undefined, stateDir).numbering)),
    agent: row.agent,
    prompt: row.prompt,
    status: row.status,
    parentId: row.parent_id ?? undefined,
    depth: row.depth,
    sessionId: row.session_id ?? undefined,
    result: row.result ?? undefined,
    error: row.error ?? undefined,
    usage: row.usage_json
      ? (JSON.parse(row.usage_json) as AgentUsage)
      : undefined,
    taskFile: row.task_file,
    logPath: row.log_path,
    workerPid: row.worker_pid ?? undefined,
    agentPid: row.agent_pid ?? undefined,
    callerAgent: row.caller_agent ?? undefined,
    sourceRoot: row.source_root ?? undefined,
    worktreePath: row.worktree_path ?? undefined,
    branchName: row.branch_name ?? undefined,
    baseCommit: row.base_commit ?? undefined,
    resultCommit: row.result_commit ?? undefined,
    changedFiles: row.changed_files_json
      ? (JSON.parse(row.changed_files_json) as string[])
      : [],
    scope: row.scope_json ? (JSON.parse(row.scope_json) as string[]) : undefined,
    scopeViolations: row.scope_violations_json
      ? (JSON.parse(row.scope_violations_json) as string[])
      : [],
    totalUsage: emptyTotals(),
    budgetTokens: row.budget_tokens ?? undefined,
    reassignments: row.reassignments ?? 0,
    handoffReason: row.handoff_reason ?? undefined,
    allowanceOverride: row.allowance_override_json
      ? JSON.parse(row.allowance_override_json) as AllowanceOverride
      : undefined,
    dismissedAt: row.dismissed_at ?? undefined,
    conversationClosedAt: row.conversation_closed_at ?? undefined,
    modelTier: (row.model_tier as ModelTier | null) ?? undefined,
    modelTierReason: row.model_tier_reason ?? undefined,
    modelOverride: row.model_override ?? undefined,
    observedModel: row.observed_model ?? undefined,
    effort: row.effort ?? undefined,
    projectName: row.project_name ?? undefined,
    title: row.title ?? undefined,
    permission:
      row.permission === "read-only" || row.permission === "workspace-write"
        ? row.permission
        : undefined,
    noCard: Boolean(row.no_card),
    reworkOf: row.rework_of ?? undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    updatedAt: row.updated_at,
  };
}

export function listTaskMessages(
  taskId: string,
  projectRoot = process.cwd(),
): TaskMessage[] {
  const database = openDatabase(projectRoot);
  try {
    const rows = database
      .prepare(
        "SELECT role, content, created_at FROM task_messages WHERE task_id = ? ORDER BY id",
      )
      .all(taskId) as unknown as MessageRow[];
    return rows.map((row) => ({
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    }));
  } finally {
    database.close();
  }
}

export function getTaskLineage(
  taskId: string,
  projectRoot = process.cwd(),
  stateDir?: string,
): string[] {
  const database = openDatabase(projectRoot, stateDir);
  try {
    const rows = database
      .prepare(
        "SELECT agent FROM task_lineage WHERE task_id = ? ORDER BY position",
      )
      .all(taskId) as unknown as Array<{ agent: string }>;
    return rows.map((row) => row.agent);
  } finally {
    database.close();
  }
}

function taskMarkdown(task: AgentDeckTask, projectRoot: string): string {
  const lines = [
    `# Task ${task.id}`,
    "",
    `- Agent: ${task.agent}`,
    `- Status: ${task.status}`,
    `- Depth: ${task.depth}`,
    `- Created: ${task.createdAt}`,
    `- Updated: ${task.updatedAt}`,
    `- Log: ${relative(projectRoot, task.logPath).replaceAll("\\", "/")}`,
  ];
  if (task.parentId) lines.push(`- Parent: ${task.parentId}`);
  if (task.sessionId) lines.push(`- Session: ${task.sessionId}`);
  if (task.startedAt) lines.push(`- Started: ${task.startedAt}`);
  if (task.finishedAt) lines.push(`- Finished: ${task.finishedAt}`);
  if (task.branchName) lines.push(`- Task branch: ${task.branchName}`);
  if (task.baseCommit) lines.push(`- Started from: ${task.baseCommit}`);
  if (task.resultCommit) lines.push(`- Result commit: ${task.resultCommit}`);
  if (task.worktreePath) lines.push(`- Temporary worktree: ${task.worktreePath}`);
  if (task.changedFiles.length > 0) {
    lines.push(`- Changed files: ${task.changedFiles.join(", ")}`);
  }
  lines.push(`- Scope: ${describeScope(task.scope)}`);
  lines.push(`- Usage: ${describeUsage(task)}`);
  if (task.reassignments > 0) lines.push(`- Reassignments: ${task.reassignments}`);
  if (task.handoffReason) lines.push(`- Handoff reason: ${task.handoffReason}`);
  if (task.scopeViolations.length > 0) {
    lines.push(
      `- Scope violations (kept off the task branch): ${task.scopeViolations.join(", ")}`,
      `- Out-of-scope patch: ${relative(projectRoot, outOfScopePatchPath(task.id, projectRoot)).replaceAll("\\", "/")}`,
    );
  }
  const lineage = getTaskLineage(task.id, projectRoot);
  if (lineage.length > 0) lines.push(`- Agent path: ${lineage.join(" -> ")}`);

  const messages = listTaskMessages(task.id, projectRoot);
  lines.push("", "## Conversation");
  for (const message of messages) {
    lines.push(
      "",
      `### ${message.role === "user" ? "Request" : "Agent reply"}`,
      "",
      message.content,
    );
  }
  if (task.error) lines.push("", "## Error", "", task.error);
  return `${lines.join("\n")}\n`;
}

const transientFileErrors = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Refresh the human-readable task file. SQLite is the source of truth, so if
 * Windows keeps the file busy (another process replacing or reading it at the
 * same moment), retry briefly and then skip this refresh instead of failing.
 */
function writeTaskFile(task: AgentDeckTask, projectRoot: string, vault = taskVault(projectRoot), requireMirror = false,
  options: { stateDir?: string; projectRoutingPath?: string; code?: string; projectName?: string } = {}): void {
  mkdirSync(dirname(task.taskFile), { recursive: true });
  const temporary = `${task.taskFile}.${process.pid}.tmp`;
  writeFileSync(temporary, taskMarkdown(task, projectRoot), "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temporary, task.taskFile);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!transientFileErrors.has(code)) throw error;
      if (attempt >= 20) {
        rmSync(temporary, { force: true });
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (task.noCard) return;
  try {
    syncObsidianTaskNote(task.id, projectRoot, vault, options);
  } catch (error) {
    if (requireMirror) throw error;
    console.error(
      `Deck Core warning: failed to refresh Obsidian task mirror for ${task.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Fresh input for usage recorded before parsers reported it (pre-v5 tasks),
 * using the same per-CLI rules as the parsers.
 */
export function freshInputOf(agent: string, usage: AgentUsage): number {
  if (usage.freshInputTokens !== undefined) return usage.freshInputTokens;
  const input = usage.inputTokens ?? 0;
  if (agent === "claude") return input + (usage.cacheWriteInputTokens ?? 0);
  if (agent === "codex") return Math.max(0, input - (usage.cachedInputTokens ?? 0));
  return input;
}

function usageTotals(
  database: DatabaseSync,
  taskId: string,
  legacy?: { agent: string; usage?: AgentUsage },
): TaskUsageTotals {
  const totals = emptyTotals();
  const rows = database
    .prepare("SELECT usage_json FROM task_runs WHERE task_id = ? ORDER BY id")
    .all(taskId) as unknown as Array<{ usage_json: string | null }>;
  // Tasks from before the run log kept only their last run's usage; count it as one run.
  if (rows.length === 0 && legacy?.usage && Object.keys(legacy.usage).length > 0) {
    totals.runs = 1;
    totals.freshInputTokens = freshInputOf(legacy.agent, legacy.usage);
    totals.cachedInputTokens = legacy.usage.cachedInputTokens ?? 0;
    totals.outputTokens = legacy.usage.outputTokens ?? 0;
    return totals;
  }
  for (const row of rows) {
    totals.runs += 1;
    const usage = row.usage_json ? (JSON.parse(row.usage_json) as AgentUsage) : undefined;
    if (!usage || Object.keys(usage).length === 0) {
      totals.runsWithoutUsage += 1;
      continue;
    }
    totals.freshInputTokens += usage.freshInputTokens ?? 0;
    totals.cachedInputTokens += usage.cachedInputTokens ?? 0;
    totals.outputTokens += usage.outputTokens ?? 0;
  }
  return totals;
}

function adapterForAgent(agent: string) {
  try {
    return getAgentAdapter(agent);
  } catch {
    return undefined;
  }
}

function asModelTier(value?: string | null): ModelTier | undefined {
  return value === "fast" || value === "balanced" || value === "strong" ? value : undefined;
}

function resolveDefaultModelForAgent(agent: string, modelTier?: string | null): string | undefined {
  const adapter = adapterForAgent(agent);
  if (!adapter) return undefined;
  return resolveEffectiveModel(adapter, { tier: asModelTier(modelTier) })?.model;
}

/** Record the start of one agent run; returns the run's id. */
export function startTaskRun(
  taskId: string,
  agent: string,
  resumed: boolean,
  projectRoot: string,
  options: { model?: string; effort?: string; modelTier?: string } = {},
): number {
  const database = openDatabase(projectRoot);
  try {
    const adapter = adapterForAgent(agent);
    const tier = asModelTier(options.modelTier);
    const normalizedModel = normalizeModelToken(options.model) ?? resolveDefaultModelForAgent(agent, options.modelTier);
    const inferredEffort = options.effort ?? inferEffortForModel(adapter, normalizedModel, tier);
    if (inferredEffort) {
      database
        .prepare("UPDATE tasks SET effort = COALESCE(effort, ?) WHERE id = ?")
    }
    database.prepare("UPDATE tasks SET updated_by = ? WHERE id = ?").run(agent, taskId);
    const startedAt = new Date().toISOString();
    const runId = Number(
      database
        .prepare(
          "INSERT INTO task_runs (task_id, agent, model, effort, model_tier, resumed, status, started_at, execution_kind, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 'dispatch', ?)",
        )
        .run(
          taskId,
          agent,
          normalizedModel ?? null,
          inferredEffort ?? null,
          options.modelTier ?? null,
          resumed ? 1 : 0,
          startedAt,
          startedAt,
        ).lastInsertRowid,
    );
    database.prepare(
      "UPDATE claims SET execution_run_id = ? WHERE execution_run_id IS NULL AND owner_key = ? AND task_id = ?",
    ).run(runId, executionOwnerKey("", taskId), taskId);
    return runId;
  } finally {
    database.close();
  }
}

export function finishTaskRun(
  runId: number,
  status: "completed" | "failed" | "cancelled",
  projectRoot: string,
  usage?: AgentUsage,
  error?: string,
  observedModel?: string,
  options?: { effort?: string },
): void {
  const database = openDatabase(projectRoot);
  try {
    const runRow = database
      .prepare("SELECT task_id, agent, model, effort, model_tier FROM task_runs WHERE id = ?")
      .get(runId) as {
        task_id: string;
        agent: string;
        model: string | null;
        effort: string | null;
        model_tier: string | null;
      } | undefined;
    const cleanObserved = normalizeModelToken(observedModel);
    const cleanRowModel = normalizeModelToken(runRow?.model);
    const fallbackModel = !cleanObserved && !cleanRowModel && runRow
      ? resolveDefaultModelForAgent(runRow.agent, runRow.model_tier)
      : undefined;
    const effectiveModel = cleanObserved ?? cleanRowModel ?? fallbackModel;
    const inferredEffort = options?.effort ?? runRow?.effort ?? (
      runRow
        ? inferEffortForModel(adapterForAgent(runRow.agent), effectiveModel, asModelTier(runRow.model_tier))
        : undefined
    );
    const finishedAt = new Date().toISOString();
    const finished = database
      .prepare(
        "UPDATE task_runs SET status = ?, usage_json = ?, error = ?, model = COALESCE(?, model), effort = COALESCE(?, effort), finished_at = ?, last_activity_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(
        status,
        usage ? JSON.stringify(usage) : null,
        error ?? null,
        cleanObserved ?? fallbackModel ?? null,
        inferredEffort ?? null,
        finishedAt,
        finishedAt,
        runId,
      );
    if (finished.changes && runRow && (observedModel || inferredEffort)) {
      database
        .prepare(
          "UPDATE tasks SET observed_model = COALESCE(?, observed_model), effort = COALESCE(?, effort) WHERE id = ?",
        )
        .run(
          cleanObserved ?? fallbackModel ?? null,
          inferredEffort ?? null,
          runRow.task_id,
        );
    }
  } finally {
    database.close();
  }
}

/** Plain-language usage line for status replies and task files. */
export function describeUsage(task: AgentDeckTask): string {
  const total = task.totalUsage;
  if (total.runs === 0) return "no runs recorded yet";
  const parts = [
    `${total.runs} run${total.runs === 1 ? "" : "s"}`,
    `fresh input ${total.freshInputTokens}`,
    `cached input ${total.cachedInputTokens}`,
    `output ${total.outputTokens}`,
  ];
  if (total.runsWithoutUsage > 0) parts.push(`${total.runsWithoutUsage} without usage data`);
  if (task.budgetTokens) {
    parts.push(`budget ${freshTokens(task)}/${task.budgetTokens} fresh tokens`);
  }
  return parts.join(", ");
}

/** Fresh tokens spent so far: new input plus output, across all runs. */
export function freshTokens(task: AgentDeckTask): number {
  return task.totalUsage.freshInputTokens + task.totalUsage.outputTokens;
}

export function getTask(
  taskId: string,
  projectRoot = process.cwd(),
  stateDir?: string,
  vault = taskVault(projectRoot),
): AgentDeckTask {
  taskId = resolveTaskId(taskId, vault, undefined, stateDir);
  const database = openDatabase(projectRoot, stateDir);
  try {
    const row = database.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as
      | TaskRow
      | undefined;
    if (!row) throw new Error(`Unknown task "${taskId}".`);
    const base = fromRow(row, projectRoot, stateDir);
    const task = {
      ...base,
      totalUsage: usageTotals(database, taskId, { agent: base.agent, usage: base.usage }),
    };
    if (
      (task.status === "queued" || task.status === "running") &&
      task.workerPid !== undefined &&
      !isProcessAlive(task.workerPid)
    ) {
      return {
        ...task,
        status: "orphaned",
        error:
          "The detached task supervisor is no longer running. Verify agent PID, workspace and receipts before recovery. Do not replay automatically.",
      };
    }
    return task;
  } finally {
    database.close();
  }
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EINVAL") return false;
    return true;
  }
}

const childIssueStatuses = [
  "failed", "blocked", "needs_reassignment", "timed_out", "interrupted", "orphaned", "launch_failed",
];
const childReworkStatuses = [...childIssueStatuses, "completed", "cancelled"];
const parentCompletionStatuses = new Set(["completed", "closed", "cancelled", "deferred"]);

export function dismissNoCardChildren(
  db: ReturnType<typeof openDatabase>,
  parentId: string,
  now: string,
): void {
  db.prepare(
    "UPDATE tasks SET dismissed_at = ? WHERE parent_id = ? AND COALESCE(no_card, 0) = 1 AND dismissed_at IS NULL",
  ).run(now, parentId);
}

export function isParentCompletionStatus(status: unknown): boolean {
  return typeof status === "string" && parentCompletionStatuses.has(status);
}

function updateTask(
  taskId: string,
  fields: Record<string, string | number | null>,
  projectRoot: string,
  onlyWhen?: TaskStatus[],
  env?: NodeJS.ProcessEnv,
): { task: AgentDeckTask; changed: boolean } {
  const allowed = new Set([
    "project_name",
    "status",
    "session_id",
    "result",
    "error",
    "usage_json",
    "worker_pid",
    "agent_pid",
    "source_root",
    "worktree_path",
    "branch_name",
    "base_commit",
    "result_commit",
    "changed_files_json",
    "scope_violations_json",
    "handoff_reason",
    "dismissed_at",
    "conversation_closed_at",
    "started_at",
    "finished_at",
    "updated_at",
  ]);
  const entries = Object.entries(fields);
  if (entries.some(([name]) => !allowed.has(name))) {
    throw new Error("Attempted to update an unsupported task field.");
  }
  const stateDir = env?.AGENTDECK_STATE_DIR;
  const vault = taskVault(projectRoot, env?.AGENTDECK_OBSIDIAN_DIR);
  const database = openDatabase(projectRoot, stateDir);
  let changed = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    if (fields.status === "running") {
      const row = database.prepare("SELECT parent_id,no_card FROM tasks WHERE id=? AND status='queued'").get(taskId);
      if (row?.parent_id) checkParent(database, String(row.parent_id), Boolean(row.no_card));
    }
    const assignments = entries.map(([name]) => `${name} = ?`).join(", ");
    const statusClause = onlyWhen?.length
      ? ` AND status IN (${onlyWhen.map(() => "?").join(", ")})`
      : "";
    const result = database
      .prepare(`UPDATE tasks SET ${assignments} WHERE id = ?${statusClause}`)
      .run(
        ...entries.map(([, value]) => value),
        taskId,
        ...(onlyWhen ?? []),
      );
    changed = result.changes > 0;
    const now = String(fields.updated_at ?? new Date().toISOString());
    if (changed && fields.status) {
      const status = String(fields.status);
      if (["cancelled", "paused", "failed", "needs_reassignment", "orphaned"].includes(status)) {
        const runStatus = status === "failed" || status === "needs_reassignment" || status === "orphaned"
          ? "failed" : "cancelled";
        database.prepare(
          "UPDATE task_runs SET status = ?, finished_at = COALESCE(finished_at, ?), last_activity_at = COALESCE(last_activity_at, ?) "
          + "WHERE task_id = ? AND status = 'running' AND execution_kind = 'dispatch'",
        ).run(runStatus, now, now, taskId);
      }
    }
    if (changed && (fields.dismissed_at || isParentCompletionStatus(fields.status))) {
      dismissNoCardChildren(database, taskId, now);
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  const task = getTask(taskId, projectRoot, stateDir, vault);
  writeTaskFile(task, projectRoot, vault, false, { stateDir, projectRoutingPath: env?.AGENTDECK_PROJECT_ROUTING });
  return { task, changed };
}

function launchTaskWorker(
  task: AgentDeckTask,
  projectRoot: string,
  env?: NodeJS.ProcessEnv,
): AgentDeckTask {
  const configPath =
    env?.AGENTDECK_AGENTS_CONFIG ?? process.env.AGENTDECK_AGENTS_CONFIG ?? "";
  if (process.platform === "win32" && env === undefined) {
    let workerPid: number | undefined;
    try {
      workerPid = launchWindowsBrokeredWorker(task.id, projectRoot, configPath);
    } catch {
      // The broker (PowerShell + CIM) can be slow or unavailable. Fall back to
      // a direct detached start: it may end with its caller's process tree,
      // but that beats not starting the task at all.
    }
    if (workerPid !== undefined) {
      return updateTask(
        task.id,
        { worker_pid: workerPid, updated_at: new Date().toISOString() },
        projectRoot,
        ["queued"], // the winning worker records its own PID
      ).task;
    }
  }

  const child = spawn(process.execPath, [...tsxNodeArgs, workerPath, task.id], {
    cwd: projectRoot,
    env: mergeEnvironment(mergeEnvironment(process.env, env), {
      AGENTDECK_HUB_ROOT: projectRoot,
      AGENTDECK_WORKSPACE_ROOT: task.worktreePath ?? task.sourceRoot ?? projectRoot,
      AGENTDECK_TASK_ID: task.id,
      AGENTDECK_AGENT: task.agent,
      AGENTDECK_PARENT: task.parentId ?? "",
      AGENTDECK_DEPTH: String(task.depth),
    }),
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: "ignore",
  });
  child.once("error", (error) => {
    failTask(task.id, `Could not start task worker: ${error.message}`, projectRoot, env);
  });
  child.once("exit", (code, signal) => {
    try {
      const current = getTask(task.id, projectRoot, env?.AGENTDECK_STATE_DIR, taskVault(projectRoot, env?.AGENTDECK_OBSIDIAN_DIR));
      if (
        (current.status === "queued" ||
          current.status === "running" ||
          current.status === "orphaned") &&
        current.workerPid === child.pid
      ) {
        failTask(
          task.id,
          `Task supervisor exited before recording a result (code ${code ?? "none"}, signal ${signal ?? "none"}).`,
          projectRoot,
          env,
        );
      }
    } catch {
      // The project or task may have been intentionally removed after completion.
    }
  });
  child.unref();
  return updateTask(
    task.id,
    { worker_pid: child.pid ?? null, updated_at: new Date().toISOString() },
    projectRoot,
    ["queued"], // the winning worker records its own PID
    env,
  ).task;
}

function quoteWindowsArgument(argument: string): string {
  const escaped = argument
    .replace(/(\\*)"/g, "$1$1\\\"")
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function launchWindowsBrokeredWorker(
  taskId: string,
  projectRoot: string,
  configPath: string,
): number {
  const workerArgs = [
    process.execPath,
    ...tsxNodeArgs,
    workerPath,
    taskId,
    projectRoot,
    configPath,
    Buffer.from(JSON.stringify({
      AGENTDECK_STATE_DIR: process.env.AGENTDECK_STATE_DIR && resolve(process.env.AGENTDECK_STATE_DIR),
      AGENTDECK_OBSIDIAN_DIR: process.env.AGENTDECK_OBSIDIAN_DIR && resolve(process.env.AGENTDECK_OBSIDIAN_DIR),
      AGENTDECK_PROJECT_ROUTING: process.env.AGENTDECK_PROJECT_ROUTING && resolve(process.env.AGENTDECK_PROJECT_ROUTING),
    }), "utf8").toString("base64url"),
  ];
  const commandLine = workerArgs.map(quoteWindowsArgument).join(" ");
  const argvB64 = Buffer.from(JSON.stringify(workerArgs), "utf8").toString("base64");
  const brokerScript = [
    "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]0x08000000 }",
    "$pw = Get-Command pythonw.exe -ErrorAction SilentlyContinue",
    "if ($pw) {",
    "  $pidFile = [System.IO.Path]::GetTempFileName()",
    "  $pyCode = 'import base64,json,os,subprocess,sys; argv=json.loads(base64.b64decode(os.environ[\"AGENTDECK_WORKER_ARGV_B64\"]).decode()); p=subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW|subprocess.CREATE_NEW_PROCESS_GROUP,close_fds=True); open(sys.argv[1],\"w\").write(str(p.pid))'",
    "  $pwCmd = '\"' + $pw.Source + '\" -c \"' + $pyCode.Replace('\"', '\\\"') + '\" \"' + $pidFile + '\"'",
    "  $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $pwCmd; ProcessStartupInformation = $startup }",
    "  if ($result.ReturnValue -eq 0) {",
    "    $deadline = (Get-Date).AddSeconds(5)",
    "    $wpid = ''",
    "    while ((Get-Date) -lt $deadline) {",
    "      if (Test-Path $pidFile) { $wpid = (Get-Content $pidFile -Raw -ErrorAction SilentlyContinue); if ($wpid -and $wpid.Trim() -match '^\\d+$') { break } }",
    "      Start-Sleep -Milliseconds 30",
    "    }",
    "    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue",
    "    if ($wpid -and $wpid.Trim() -match '^\\d+$') { @{ ProcessId = [int]$wpid.Trim(); ReturnValue = 0 } | ConvertTo-Json -Compress; exit 0 }",
    "  }",
    "  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue",
    "}",
    "$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AGENTDECK_WORKER_COMMAND; ProcessStartupInformation = $startup }",
    "$result | Select-Object ProcessId,ReturnValue | ConvertTo-Json -Compress",
    "if ($result.ReturnValue -ne 0) { exit $result.ReturnValue }",
  ].join("; ");
  const launched = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", brokerScript],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENTDECK_WORKER_COMMAND: commandLine,
        AGENTDECK_WORKER_ARGV_B64: argvB64,
      },
      shell: false,
      windowsHide: true,
      timeout: 30_000, // a cold PowerShell start can be slow
    },
  );
  if (launched.error) throw launched.error;
  if (launched.status !== 0) {
    throw new Error(
      `Windows could not broker the detached task supervisor: ${launched.stderr.trim() || `exit ${launched.status}`}`,
    );
  }
  let result: unknown;
  try {
    result = JSON.parse(launched.stdout.trim());
  } catch {
    throw new Error("Windows returned an invalid task-supervisor launch result.");
  }
  if (
    typeof result !== "object" ||
    result === null ||
    !("ProcessId" in result) ||
    typeof result.ProcessId !== "number"
  ) {
    throw new Error("Windows did not return the task supervisor's process ID.");
  }
  return result.ProcessId;
}

export function markTaskRunning(
  taskId: string,
  projectRoot: string,
): AgentDeckTask | undefined {
  const now = new Date().toISOString();
  const { task, changed } = updateTask(
    taskId,
    {
      status: "running",
      worker_pid: process.pid,
      started_at: now,
      finished_at: null,
      updated_at: now,
    },
    projectRoot,
    ["queued"],
  );
  return changed && task.status === "running" ? task : undefined;
}

export function setTaskAgentProcess(
  taskId: string,
  processId: number | undefined,
  projectRoot: string,
): void {
  if (processId === undefined) return;
  updateTask(
    taskId,
    { agent_pid: processId, updated_at: new Date().toISOString() },
    projectRoot,
    ["running"],
  );
}

export function completeTask(
  taskId: string,
  result: string,
  sessionId: string,
  usage: AgentUsage,
  projectRoot: string,
  observedModel?: string,
): AgentDeckTask {
  const now = new Date().toISOString();
  const database = openDatabase(projectRoot);
  let changed = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    const taskRow = database.prepare("SELECT agent, model_tier, effort FROM tasks WHERE id = ?").get(taskId) as
      | { agent: string; model_tier: string | null; effort: string | null }
      | undefined;
    const inferredEffort = taskRow?.effort ?? (
      taskRow
        ? inferEffortForModel(adapterForAgent(taskRow.agent), observedModel, asModelTier(taskRow.model_tier))
        : undefined
    );
    const updated = database
      .prepare(
        `UPDATE tasks SET status = 'completed', result = ?, session_id = ?,
          usage_json = ?, observed_model = ?, effort = COALESCE(effort, ?), agent_pid = NULL, worker_pid = NULL,
          finished_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(result, sessionId, JSON.stringify(usage), observedModel ?? null, inferredEffort ?? null, now, now, taskId);
    changed = updated.changes > 0;
    if (changed) {
      dismissNoCardChildren(database, taskId, now);
      database
        .prepare(
          "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)",
        )
        .run(taskId, result, now);
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original database error.
    }
    throw error;
  } finally {
    database.close();
  }
  const task = getTask(taskId, projectRoot);
  if (changed) writeTaskFile(task, projectRoot);
  return task;
}

export function failTask(
  taskId: string,
  error: string,
  projectRoot: string,
  env?: NodeJS.ProcessEnv,
): AgentDeckTask {
  const now = new Date().toISOString();
  return updateTask(
    taskId,
    {
      status: "failed",
      error,
      agent_pid: null,
      worker_pid: null,
      finished_at: now,
      updated_at: now,
    },
    projectRoot,
    ["queued", "running"],
    env,
  ).task;
}

export function recordTaskWorkspaceResult(
  taskId: string,
  result: FinalizedWorkspace,
  projectRoot: string,
  status: TaskStatus = "running",
): AgentDeckTask {
  const previous = getTask(taskId, projectRoot);
  const changedFiles = [...new Set([...previous.changedFiles, ...result.changedFiles])];
  const project = previous.permission !== "read-only" && (result.deliveredFiles ?? result.changedFiles).some(businessFile)
    ? candidateProject(previous.sourceRoot ?? projectRoot, undefined, projectRoot) : null;
  const updated = updateTask(
    taskId,
    {
      ...(project ? { project_name: project } : {}),
      result_commit: result.resultCommit ?? null,
      changed_files_json: JSON.stringify(changedFiles),
      ...(result.blockedFiles.length > 0
        ? {
            scope_violations_json: JSON.stringify(
              mergeViolations(taskId, result.blockedFiles, projectRoot),
            ),
          }
        : {}),
      updated_at: new Date().toISOString(),
    },
    projectRoot,
    [status],
  );
  if (updated.changed && result.unattributedFiles?.length) {
    createNotice({
      projectRoot,
      recipientAgent: previous.callerAgent,
      taskId,
      kind: "unattributed_files",
      message: `Pending attribution for ${taskId}. No task write evidence for: ${JSON.stringify(result.unattributedFiles)}. Confirm ownership before treating these paths as delivered.`,
    });
  }
  return updated.task;
}

export function outOfScopePatchPath(
  taskId: string,
  projectRoot = process.cwd(),
): string {
  return join(getAgentDeckPaths(projectRoot).tasksDir, `${taskId}.out-of-scope.patch`);
}

function mergeViolations(
  taskId: string,
  paths: string[],
  projectRoot: string,
): string[] {
  const existing = getTask(taskId, projectRoot).scopeViolations;
  return [...new Set([...existing, ...paths])].sort();
}

function claimTaskScope(
  database: DatabaseSync,
  task: { id: string; agent: string; prompt: string; scope?: string[]; sourceRoot?: string },
): void {
  if (!task.scope) return;
  claimPathsInTransaction(database, {
    agent: task.agent,
    taskId: task.id,
    sourceRoot: task.sourceRoot,
    paths: task.scope,
    intent: `delegated scope for ${task.id}: ${task.prompt.slice(0, 80)}`,
  });
}

/**
 * Capture + persist the implicit rollback anchor for the round that is about to start
 * (reply / reassign). Binds to the task worktree and records anchor_json plus a per-round file.
 */
function captureRoundAnchor(
  taskId: string,
  workspace: { sourceRoot: string; worktreePath?: string; baseCommit?: string },
  scope: string[] | undefined,
  permission: string | undefined,
  projectRoot: string,
): void {
  let failure: string | undefined;
  const database = openDatabase(projectRoot);
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND role = 'user'")
      .get(taskId) as { n: number } | undefined;
    const round = Math.max(1, row?.n ?? 1);
    const anchor = captureRollbackAnchor({
      taskId,
      round,
      sourceRoot: workspace.sourceRoot,
      worktreePath: workspace.worktreePath,
      hubRoot: projectRoot,
      permission: permission === "workspace-write" ? "workspace-write" : "read-only",
      scope,
      isWorktree: Boolean(workspace.worktreePath),
      baseCommit: workspace.baseCommit,
    });
    if (anchor) {
      persistRollbackAnchor(anchor, taskId, projectRoot);
      database.prepare("UPDATE tasks SET anchor_json = ? WHERE id = ?").run(JSON.stringify(anchor), taskId);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    database.close();
  }
  if (failure) {
    createNotice({
      projectRoot,
      taskId,
      kind: "rollback_anchor_failed",
      message: `Rollback anchor capture failed for ${taskId}: ${failure}`,
    });
  }
}

function workspaceInput(task: AgentDeckTask, projectRoot: string) {
  return {
    projectRoot,
    sourceRoot: task.sourceRoot ?? projectRoot,
    taskId: task.id,
    worktreePath: task.worktreePath,
    baseCommit: task.baseCommit,
    scope: task.scope,
    patchPath: outOfScopePatchPath(task.id, projectRoot),
  };
}

function validateAllowanceOverride(
  input: AllowanceOverrideRequest,
  agent: string | undefined,
  requestedBy: string,
): AllowanceOverride | undefined {
  const reason = input.allowanceOverrideReason?.trim();
  if (input.overrideAllowance !== true) {
    if (input.allowanceOverrideReason !== undefined) {
      throw new Error("allowanceOverrideReason requires overrideAllowance: true.");
    }
    return undefined;
  }
  if (!agent) throw new Error("overrideAllowance requires an explicitly selected agent.");
  if (!reason) throw new Error("overrideAllowance requires a reason recording the human's instruction.");
  return { requestedBy, reason };
}

function checkParent(db: DatabaseSync, parentId?: string, noCard?: boolean) {
  if (!parentId || !noCard) return;
  const parent = db.prepare("SELECT status FROM tasks WHERE id = ?").get(parentId);
  if (!parent || ["closed", "cancelled"].includes(String(parent.status))) {
    throw new Error("Cannot launch a child under a closed, cancelled or missing parent.");
  }
}

export function runtimeIssues(projectRoot: string) {
  const db = openReadOnlyDatabase(projectRoot);
  if (!db) throw new Error("No task database in requested hub");
  try {
    const workers = db.prepare(`SELECT t.id, t.status, t.worker_pid, t.agent_pid, t.parent_id, p.status AS parent_status
      FROM tasks t LEFT JOIN tasks p ON t.parent_id=p.id
      WHERE t.status IN ('running','queued') AND (t.no_card=1 OR t.worker_pid IS NOT NULL)`).all();
    const commands = db.prepare(`SELECT c.id,c.task_id,c.status,c.revision,t.status AS task_status
      FROM staged_commands c JOIN tasks t ON t.id=c.task_id
      WHERE t.status IN ('closed','cancelled','completed') AND c.status IN ('staged','submitted','running')`).all();
    // Migrated coordinators can still have a legacy execution row. Keep both identities explicit.
    const vault = taskVault(projectRoot);
    const cards = new Map(vault && (workers.length || commands.length)
      ? listVaultCards(vault).filter(c => c.taskId).map(c => [c.taskId, c] as const) : []);
    const cardInfo = (id: unknown) => {
      const card = cards.get(String(id));
      return card && { code: card.code, type: card.adType, status: card.status };
    };
    return {
      workers: workers.map(row => ({
        parent_card: cardInfo(row.parent_id),
        ...row, parent_status: row.parent_status, supervisor: !row.worker_pid ? "unknown" : isProcessAlive(Number(row.worker_pid)) ? "pid-present" : "absent",
        agent: !row.agent_pid ? "unknown" : isProcessAlive(Number(row.agent_pid)) ? "pid-present" : "absent",
      })).filter(row => row.supervisor !== "pid-present" || isParentCompletionStatus(row["parent_status"])),
      commands: commands.map(row => ({ ...row, card: cardInfo(row.task_id) })),
    };
  } finally { db.close(); }
}

export function delegateTask(input: DelegateTaskInput): AgentDeckTask {
  const projectRoot = input.projectRoot ?? process.cwd();
  const inheritedEnvironment = mergeEnvironment(process.env, input.env);
  const stateDir = getAgentDeckPaths(projectRoot, inheritedEnvironment.AGENTDECK_STATE_DIR).agentDeckDir;
  const projectRoutingPath = inheritedEnvironment.AGENTDECK_PROJECT_ROUTING;
  if (input.noCard && (input.standaloneCard || input.code)) {
    throw new Error("noCard cannot be combined with standaloneCard or an explicit card code.");
  }
  if (input.code && inheritedEnvironment.AGENTDECK_TASK_ID) {
    throw new Error("An inherited worker cannot assign a card code.");
  }
  const registry = loadAgentRegistry(
    inheritedEnvironment.AGENTDECK_AGENTS_CONFIG, projectRoot, inheritedEnvironment.AGENTDECK_STATE_DIR,
  );
  const callerAgent = input.callerAgent || inheritedEnvironment.AGENTDECK_AGENT || "unknown";
  if (input.requestId !== undefined) {
    const { requestId, env: _env, request: _request, ...payload } = input;
    if (!requestId.trim()) throw new Error("Empty requestId");
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const key = "local:" + hash([callerAgent, requestId]);
    const fingerprint = hash([Object.entries(payload).filter(([,v]) => v !== undefined).sort(([a],[b]) => a.localeCompare(b)),
      inheritedEnvironment.AGENTDECK_TASK_ID, inheritedEnvironment.AGENTDECK_WORKSPACE_ROOT]);
    input = { ...input, request: { key, fingerprint } };
    const db = openDatabase(projectRoot, stateDir);
    try {
      const prev = db.prepare("SELECT task_id,content FROM task_web_notes WHERE request_id=? AND agent_id=?").get(key, callerAgent);
      if (prev) {
        if (JSON.parse(String(prev.content)).fingerprint !== fingerprint) throw new Error("Conflicting delegation requestId");
        return getTask(String(prev.task_id), projectRoot, stateDir, taskVault(projectRoot, inheritedEnvironment.AGENTDECK_OBSIDIAN_DIR));
      }
    } finally { db.close(); }
  }
  const allowanceOverride = validateAllowanceOverride(input, input.agent, callerAgent);
  const adapter = getAgentAdapter(input.agent, registry);
  const modelOverride = validateModelOverride(adapter, input.model);
  if (modelOverride && input.tier && input.tier !== "default") {
    throw new Error("Choose an explicit model or a non-default tier.");
  }

  const vault = taskVault(projectRoot, inheritedEnvironment.AGENTDECK_OBSIDIAN_DIR);
  const parentReference = input.parent || input.parentId || inheritedEnvironment.AGENTDECK_TASK_ID;
  const effectiveNoCard = input.noCard ?? (parentReference ? !input.standaloneCard : false);
  if (input.code && effectiveNoCard) throw new Error("An explicit code requires a standalone child card.");
  const selectedParent = vault && parentReference ? findVaultCard(vault, parentReference, stateDir) : undefined;
  const coordinatorParent = selectedParent?.adType !== "task" ? selectedParent : undefined;
  if (input.code) assertExecutionCard(vault, input.code, "execute a worker directly", stateDir);
  if (coordinatorParent && effectiveNoCard) {
    assertExecutionCard(vault, parentReference!, "execute a worker directly", stateDir);
  }
  let parentId: string | undefined;
  let cardParentId: string | undefined;
  let parentProjectName: string | undefined;
  let depth = input.depth ?? 1;
  let lineage = callerAgent === "unknown" ? [] : [callerAgent];
  if (coordinatorParent) {
    parentProjectName = coordinatorParent.project;
    // Card ancestry is independent of the worker hop limit.
    if (coordinatorParent.adType === "sub_hub") {
      if (!coordinatorParent.taskId) throw new Error("Sub-hub lacks a card identity.");
      cardParentId = coordinatorParent.taskId;
    }
  } else if (parentReference) {
    const card = vault ? findTaskCard(vault, parentReference, projectRoutingPath, stateDir) : null;
    if (card?.project && !["null", "none", "undefined", "~"].includes(card.project.trim().toLowerCase())) {
      parentProjectName = card.project.trim();
    }
    const database = openDatabase(projectRoot, stateDir);
    try {
      const row = database.prepare("SELECT id FROM tasks WHERE id=?").get(card?.task_id ?? parentReference);
      parentId = row?.id as string | undefined;
    } finally {
      database.close();
    }
    if (parentId) {
      const parent = getTask(parentId, projectRoot, stateDir, vault);
      if (parent.projectName && !["null", "none", "undefined", "~"].includes(parent.projectName.trim().toLowerCase())) {
        parentProjectName = parent.projectName.trim();
      }
      depth = parent.depth + 1;
      lineage = getTaskLineage(parentId, projectRoot, stateDir);
      if (!lineage.length) lineage = [parent.agent];
      if (vault && !card?.code) syncObsidianTaskNote(parentId, projectRoot, vault, { stateDir, projectRoutingPath });
      cardParentId = parentId;
    } else if (card?.task_id && card.code) {
      // Card-only parent (e.g. created by upsert_plan_card): give it a minimal tasks row so the
      // child binds parent_id/depth in SQLite instead of becoming an orphan.
      ensureCardTaskRow(
        { taskId: card.task_id, code: card.code, path: card.path, project: card.project, depth: card.depth, vault },
        projectRoot,
        stateDir,
      );
      parentId = card.task_id;
      cardParentId = card.task_id;
      depth = card.depth + 1;
    } else {
      throw new Error(`Unknown parent task "${parentReference}".`);
    }
  }
  if (depth > 3) {
    throw new Error(
      `Delegation depth ${depth} exceeds Deck Core's maximum depth of 3.`,
    );
  }
  if (lineage.includes(input.agent)) {
    throw new Error(
      `Delegation cycle refused: ${[...lineage, input.agent].join(" -> ")}.`,
    );
  }
  lineage = [...lineage, input.agent];

  const sourceRoot = resolve(input.sourceRoot || inheritedEnvironment.AGENTDECK_WORKSPACE_ROOT || projectRoot);
  const preflight = runSyncPreflightChecks({
    agent: input.agent,
    projectRoot,
    sourceRoot,
    permission: input.permission,
    scope: input.scope,
    projectName: input.projectName,
    overrideAllowance: input.overrideAllowance,
    allowanceOverrideReason: input.allowanceOverrideReason,
    allowUnscoped: !input.requireScope,
    parentRef: parentReference,
    createsChildCard: !effectiveNoCard,
    prompt: input.prompt,
    skipBinaryCheck: !input.requireScope,
    env: inheritedEnvironment,
  });
  if (!preflight.ok) {
    throw new Error(formatPreflightFailure(preflight));
  }
  const projectClassification = classifyProject(sourceRoot, loadProjectRoutes(projectRoot, projectRoutingPath, stateDir), projectRoot, { project: input.projectName });
  const scope = normalizeScope(input.scope, sourceRoot);
  const workerId = inheritedEnvironment.AGENTDECK_TASK_ID;
  if (workerId) {
    const owner = getTask(workerId, projectRoot, stateDir, vault);
    if (owner.id !== parentId || owner.status !== "running" ||
        relative(owner.worktreePath ?? owner.sourceRoot ?? projectRoot, sourceRoot) !== "" ||
        (input.permission === "workspace-write" && (owner.permission !== "workspace-write" ||
          !scope?.length || (owner.scope && scope.some(path => !patternWithinScope(owner.scope!, path)))))) {
      throw new Error("Worker cannot change parent, workspace or expand delegated scope.");
    }
  }
  if (
    input.budgetTokens !== undefined &&
    (!Number.isInteger(input.budgetTokens) || input.budgetTokens <= 0)
  ) {
    throw new Error("budgetTokens must be a positive whole number of fresh tokens.");
  }
  if (scope) assertPathsUnclaimed(scope, projectRoot, sourceRoot, stateDir);

  if (input.code && !vault) throw new Error("An explicit card code requires an Obsidian vault.");
  const id = `task-${randomUUID()}`;
  if (coordinatorParent && input.projectName && input.projectName !== parentProjectName) {
    throw new Error("A child of a coordinator card must belong to the same project.");
  }
  const targetProject = coordinatorParent && parentProjectName ? parentProjectName : ((projectClassification.explicit || input.code) && projectClassification.project
    ? projectClassification.project
    : input.projectName?.trim()) ?? "";
  if (input.code && parentProjectName && parentProjectName !== targetProject) {
    throw new Error("A numbered child must belong to its parent project.");
  }
  const code = !effectiveNoCard && vault
    ? reserveTaskCode(vault, id, targetProject, cardParentId, input.code, projectRoutingPath, stateDir,
        coordinatorParent?.adType === "project_hub").code
    : undefined;
  const duplicateWarnings = findSimilarActiveTasks(input.prompt, projectRoot, stateDir).map(
    (similar) =>
      `Possible duplicate of ${similar.id} (${similar.agent}, ${Math.round(similar.similarity * 100)}% prompt overlap).`,
  );
  const workspace = createTaskWorkspace({ projectRoot, sourceRoot, taskId: id });
  const anchor = captureRollbackAnchor({
    taskId: id,
    round: 1,
    sourceRoot: workspace.sourceRoot,
    worktreePath: workspace.worktreePath,
    hubRoot: projectRoot,
    permission: input.permission ?? "read-only",
    scope,
    isWorktree: Boolean(workspace.worktreePath),
    baseCommit: workspace.baseCommit,
  });
  if (anchor) persistRollbackAnchor(anchor, id, projectRoot);
  const now = new Date().toISOString();
  const paths = getAgentDeckPaths(projectRoot, stateDir);
  const taskFile = join(paths.tasksDir, `${id}.md`);
  const logPath = join(paths.tasksDir, `${id}.log`);
  const tierChoice = chooseTier(input.tier, input.prompt, callerAgent === "unknown" ? "the caller" : callerAgent);
  const resolvedModel = resolveEffectiveModel(adapter, {
    explicitModel: modelOverride,
    tier: tierChoice.tier,
  });
  const effectiveModel = modelOverride ?? resolvedModel?.model;
  const effectiveEffort = resolvedModel?.effort;
  const task: AgentDeckTask = {
    id,
    code,
    agent: input.agent,
    prompt: input.prompt,
    status: "queued",
    parentId,
    depth,
    callerAgent,
    sourceRoot: workspace.sourceRoot,
    worktreePath: workspace.worktreePath,
    branchName: workspace.branchName,
    baseCommit: workspace.baseCommit,
    changedFiles: [],
    scope,
    scopeViolations: [],
    totalUsage: emptyTotals(),
    budgetTokens: input.budgetTokens,
    allowanceOverride,
    modelTier: tierChoice.tier,
    modelTierReason: modelOverride ? `explicit model chosen by ${callerAgent}` : tierChoice.reason,
    modelOverride: effectiveModel,
    effort: effectiveEffort,
    projectName: targetProject || parentProjectName,
    title: input.title?.trim() || undefined,
    permission: input.permission ?? "read-only",
    noCard: effectiveNoCard,
    reworkOf: input.reworkOf?.trim() || undefined,
    reassignments: 0,
    duplicateWarnings,
    taskFile,
    logPath,
    createdAt: now,
    updatedAt: now,
  };

  const reworkId = task.reworkOf ? resolveTaskId(task.reworkOf, vault, projectRoutingPath, stateDir) : undefined;
  mkdirSync(paths.tasksDir, { recursive: true });
  const database = openDatabase(projectRoot, stateDir);
  try {
    database.exec("BEGIN IMMEDIATE");
    checkParent(database, parentId, task.noCard);
    if (input.request && database.prepare("SELECT 1 FROM task_web_notes WHERE request_id=? AND agent_id=?")
      .get(input.request.key, callerAgent)) throw new Error("Concurrent duplicate delegation. Retry with the same request ID.");
    if (reworkId) {
      database.prepare(`UPDATE tasks SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL
        AND status IN (${childReworkStatuses.map(() => "?").join(", ")})`).run(now, reworkId, ...childReworkStatuses);
    }
    if (task.noCard && parentId) {
      database.prepare(`UPDATE tasks SET dismissed_at = ? WHERE parent_id = ? AND agent = ?
        AND COALESCE(no_card, 0) = 1 AND dismissed_at IS NULL
        AND status IN (${childIssueStatuses.map(() => "?").join(", ")})`).run(now, parentId, task.agent, ...childIssueStatuses);
    }
    database
      .prepare(
        `INSERT INTO tasks (
          id, agent, prompt, status, parent_id, depth, task_file, log_path,
          caller_agent, source_root, worktree_path, branch_name, base_commit,
          changed_files_json, scope_json, budget_tokens, model_tier, model_tier_reason, model_override, effort,
          created_by, updated_by,
          allowance_override_json, project_name, title, permission, no_card, rework_of, anchor_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.agent,
        task.prompt,
        task.status,
        task.parentId ?? null,
        task.depth,
        task.taskFile,
        task.logPath,
        task.callerAgent ?? null,
        task.sourceRoot ?? null,
        task.worktreePath ?? null,
        task.branchName ?? null,
        task.baseCommit ?? null,
        JSON.stringify(task.changedFiles),
        task.scope ? JSON.stringify(task.scope) : null,
        task.budgetTokens ?? null,
        task.modelTier ?? null,
        task.modelTierReason ?? null,
        task.modelOverride ?? null,
        task.effort ?? null,
        callerAgent !== "unknown" ? callerAgent : null,
        callerAgent !== "unknown" ? callerAgent : null,
        allowanceOverride ? JSON.stringify(allowanceOverride) : null,
        task.projectName ?? null,
        task.title ?? null,
        task.permission ?? null,
        task.noCard ? 1 : 0,
        task.reworkOf ?? null,
        anchor ? JSON.stringify(anchor) : null,
        task.createdAt,
        task.updatedAt,
      );
    database
      .prepare(
        "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'user', ?, ?)",
      )
      .run(task.id, task.prompt, now);
    const insertLineage = database.prepare(
      "INSERT INTO task_lineage (task_id, position, agent) VALUES (?, ?, ?)",
    );
    lineage.forEach((agent, position) => {
      insertLineage.run(task.id, position, agent);
    });
    if (input.request) {
      database.prepare("INSERT INTO task_web_notes (task_id, request_id, agent_id, kind, content, created_at) VALUES (?, ?, ?, 'plan', ?, ?)")
        .run(task.id, input.request.key, callerAgent, JSON.stringify({
          delegation: true, fingerprint: input.request.fingerprint,
          callerModel: input.request.callerModel, callerEffort: input.request.callerEffort,
          note: "Delegated to " + task.agent + " (" + describeScope(task.scope) + ")",
        }), now);
    }
    claimTaskScope(database, task);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original database error.
    }
    try {
      finalizeTaskWorkspace(workspaceInput(task, projectRoot));
    } catch {
      // Preserve the database error; the registered worktree remains recoverable.
    }
    throw error;
  } finally {
    database.close();
  }
  for (const warning of duplicateWarnings) {
    createNotice({
      projectRoot,
      stateDir,
      recipientAgent: callerAgent,
      taskId: task.id,
      kind: "duplicate_task",
      message: warning,
    });
  }
  try {
    writeTaskFile(task, projectRoot, vault, true, {
      stateDir, projectRoutingPath, code: input.code, projectName: coordinatorParent?.project,
    });
    const launched = launchTaskWorker(task, projectRoot, input.env);
    return {
      ...launched,
      code: launched.code ?? code,
      duplicateWarnings,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    releaseClaims({ agent: task.agent, taskId: task.id, projectRoot, stateDir });
    failTask(task.id, `Could not launch task supervisor: ${message}`, projectRoot, input.env);
    try {
      recordTaskWorkspaceResult(
        task.id,
        finalizeTaskWorkspace(workspaceInput(task, projectRoot)),
        projectRoot,
      );
    } catch {
      // The task file retains the worktree path for manual recovery.
    }
    throw error;
  }
}

export function replyToTask(
  taskId: string,
  message: string,
  options: TaskActionOptions = {},
): AgentDeckTask {
  const projectRoot = options.projectRoot ?? process.cwd();
  assertExecutionCard(taskVault(projectRoot), taskId, "execute a worker directly");
  const task = getTask(taskId, projectRoot);
  taskId = task.id;
  if (task.conversationClosedAt) {
    throw new Error(`The conversation for task "${taskId}" was ended, so it takes no more follow-ups. Start a new task instead.`);
  }
  // A paused task may have no session yet (it was stopped mid-run); its next
  // run then starts a fresh conversation on the same branch.
  if (task.status !== "paused" && (task.status !== "completed" || !task.sessionId)) {
    throw new Error(
      `Task "${taskId}" must be completed with a saved session, or paused, before replying. Current status: ${task.status}.`,
    );
  }
  assertBudgetLeft(task);

  const workspace = createTaskWorkspace({
    projectRoot,
    sourceRoot: task.sourceRoot ?? projectRoot,
    taskId,
    existingBranch: task.branchName,
    existingBase: task.baseCommit,
  });

  const now = new Date().toISOString();
  const database = openDatabase(projectRoot);
  try {
    database.exec("BEGIN IMMEDIATE");
    checkParent(database, task.parentId, task.noCard);
    const updated = database
      .prepare(
        `UPDATE tasks SET status = 'queued', result = NULL, error = NULL, dismissed_at = NULL,
          observed_model = NULL, allowance_override_json = NULL,
          worker_pid = NULL, agent_pid = NULL, finished_at = NULL,
          source_root = ?, worktree_path = ?, branch_name = ?, base_commit = ?,
          updated_at = ?
         WHERE id = ? AND status IN ('completed', 'paused')`,
      )
      .run(
        workspace.sourceRoot,
        workspace.worktreePath ?? null,
        workspace.branchName ?? null,
        workspace.baseCommit ?? null,
        now,
        taskId,
      );
    if (updated.changes === 0) {
      throw new Error(`Task "${taskId}" changed before the reply could be queued.`);
    }
    database
      .prepare(
        "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'user', ?, ?)",
      )
      .run(taskId, message, now);
    claimTaskScope(database, task);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original database error.
    }
    try {
      finalizeTaskWorkspace({
        ...workspaceInput(task, projectRoot),
        worktreePath: workspace.worktreePath,
        baseCommit: workspace.baseCommit,
      });
    } catch {
      // Preserve the reply error; the registered worktree remains recoverable.
    }
    throw error;
  } finally {
    database.close();
  }
  captureRoundAnchor(taskId, workspace, task.scope, task.permission, projectRoot);
  const queued = getTask(taskId, projectRoot);
  writeTaskFile(queued, projectRoot);
  try {
    return launchTaskWorker(queued, projectRoot, options.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    releaseClaims({ agent: task.agent, taskId: task.id, projectRoot });
    failTask(task.id, `Could not launch task supervisor: ${message}`, projectRoot);
    try {
      recordTaskWorkspaceResult(
        task.id,
        finalizeTaskWorkspace({
          ...workspaceInput(queued, projectRoot),
          worktreePath: workspace.worktreePath,
          baseCommit: workspace.baseCommit,
        }),
        projectRoot,
      );
    } catch {
      // The task file retains the worktree path for manual recovery.
    }
    throw error;
  }
}

export async function waitForTask(
  taskId: string,
  timeoutMilliseconds = 30_000,
  projectRoot = process.cwd(),
): Promise<WaitTaskResult> {
  const deadline = Date.now() + Math.max(0, timeoutMilliseconds);
  while (true) {
    const task = getTask(taskId, projectRoot);
    if (terminalStatuses.has(task.status)) {
      if (persistedTerminalStatuses.has(task.status)) {
        writeTaskFile(task, projectRoot);
      }
      return { task, timedOut: false };
    }
    if (Date.now() >= deadline) return { task, timedOut: true };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function closeRunningRuns(
  taskId: string,
  status: "failed" | "cancelled",
  projectRoot: string,
): void {
  const database = openDatabase(projectRoot);
  try {
    const now = new Date().toISOString();
    database
      .prepare(
        "UPDATE task_runs SET status = ?, finished_at = ?, last_activity_at = COALESCE(last_activity_at, ?) "
        + "WHERE task_id = ? AND status = 'running' AND execution_kind = 'dispatch'",
      )
      .run(status, now, now, taskId);
  } finally {
    database.close();
  }
}

function stopProcess(processId: number | undefined): void {
  if (processId === undefined || processId === process.pid) return;
  try {
    if (process.platform === "win32") {
      // SIGTERM on Windows hard-kills only the one pid; take the whole tree down.
      const killed = spawnSync("taskkill", ["/PID", String(processId), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      // 128 = process not found; treat as already stopped.
      if (killed.status !== 0 && killed.status !== 128) process.kill(processId, "SIGTERM");
      return;
    }
    process.kill(processId, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EINVAL") throw error;
  }
}

export function cancelTask(
  taskId: string,
  projectRoot = process.cwd(),
): AgentDeckTask {
  const before = getTask(taskId, projectRoot);
  taskId = before.id;
  if (before.status === "paused") {
    // Nothing is running and the work is already saved on the branch.
    const now = new Date().toISOString();
    const cancelled = updateTask(
      taskId,
      { status: "cancelled", finished_at: now, updated_at: now },
      projectRoot,
      ["paused"],
    );
    if (!cancelled.changed) {
      throw new Error(`Task "${taskId}" changed before it could be cancelled.`);
    }
    writeTaskFile(cancelled.task, projectRoot);
    return cancelled.task;
  }
  return stopTask(taskId, "cancelled", projectRoot);
}

/**
 * Mark a finished task as dealt with, so the office sends its employee back to
 * the lounge. With endConversation, the conversation is also closed and takes
 * no more follow-ups. The task branch is untouched either way.
 */
export function dismissTask(
  taskId: string,
  options: { endConversation?: boolean; projectRoot?: string } = {},
): AgentDeckTask {
  const projectRoot = options.projectRoot ?? process.cwd();
  const task = getTask(taskId, projectRoot);
  taskId = task.id;
  if (!persistedTerminalStatuses.has(task.status)) {
    throw new Error(`Only a finished task can be sent back to the lounge; this one is ${task.status}. Stop it first.`);
  }
  const now = new Date().toISOString();
  const fields: Record<string, string> = { dismissed_at: task.dismissedAt ?? now, updated_at: now };
  if (options.endConversation) fields.conversation_closed_at = task.conversationClosedAt ?? now;
  const updated = updateTask(taskId, fields, projectRoot, [...persistedTerminalStatuses]);
  if (!updated.changed) throw new Error(`Task "${taskId}" changed before it could be dismissed.`);
  writeTaskFile(updated.task, projectRoot);
  return updated.task;
}

/**
 * Pause a running task: stop the agent, save its work on the task branch, and
 * keep the task resumable. CLIs cannot freeze mid-turn, so resuming starts a
 * new run on the same branch (see resumeTask).
 */
export function pauseTask(
  taskId: string,
  projectRoot = process.cwd(),
): AgentDeckTask {
  const before = getTask(taskId, projectRoot);
  if (before.status !== "queued" && before.status !== "running") {
    throw new Error(`Only a queued or running task can be paused; this one is ${before.status}.`);
  }
  return stopTask(taskId, "paused", projectRoot);
}

const defaultResumeNote =
  "You were paused partway through this task. Any changes you had made are already in your workspace; check them, then continue.";

/** Continue a paused task on its branch, optionally with an extra instruction. */
export function resumeTask(
  taskId: string,
  note?: string,
  options: TaskActionOptions = {},
): AgentDeckTask {
  const projectRoot = options.projectRoot ?? process.cwd();
  const task = getTask(taskId, projectRoot);
  if (task.status !== "paused") {
    throw new Error(`Only a paused task can be resumed; this one is ${task.status}.`);
  }
  const extra = note?.trim();
  const resumeNote = extra ? `${defaultResumeNote}\n\n${extra}` : defaultResumeNote;
  // Without a saved session the agent starts fresh, so it needs the request again.
  const message = task.sessionId
    ? `${resumeNote}${latestInstruction(task, projectRoot)}`
    : `${resumeNote}\n\nThe task:\n${task.prompt}${latestInstruction(task, projectRoot)}`;
  return replyToTask(taskId, message, options);
}

function latestInstruction(task: AgentDeckTask, projectRoot: string): string {
  const latest = latestTaskPrompt(task.id, projectRoot);
  return latest === task.prompt || latest.startsWith(defaultResumeNote)
    ? ""
    : `\n\nYour latest instruction:\n${latest}`;
}

function stopTask(
  taskId: string,
  as: "cancelled" | "paused",
  projectRoot: string,
): AgentDeckTask {
  const before = getTask(taskId, projectRoot);
  taskId = before.id;
  if (persistedTerminalStatuses.has(before.status)) {
    throw new Error(
      `Task "${taskId}" is already ${before.status} and cannot be ${as}.`,
    );
  }
  if (before.status === "orphaned" && before.agentPid && isProcessAlive(before.agentPid)) {
    throw new Error("Orphaned task still has a live or reused agent PID. Verify identity before recovery.");
  }
  const verb = as === "paused" ? "Paused" : "Cancelled";
  const now = new Date().toISOString();
  const stopped = updateTask(
    taskId,
    {
      status: as,
      agent_pid: null,
      worker_pid: null,
      finished_at: now,
      updated_at: now,
    },
    projectRoot,
    as === "paused"
      ? ([...TASK_PAUSABLE_STATUSES] as TaskStatus[])
      : ([...TASK_STOPPABLE_STATUSES] as TaskStatus[]),
  );
  if (!stopped.changed) {
    throw new Error(`Task "${taskId}" changed before it could be ${as}.`);
  }
  if (before.status !== "orphaned") {
    stopProcess(before.agentPid);
    stopProcess(before.workerPid);
  }
  closeRunningRuns(taskId, "cancelled", projectRoot);
  try {
    const finalized = directWorkspaceResult(before, projectRoot) ?? finalizeTaskWorkspace(workspaceInput(before, projectRoot));
    recordTaskWorkspaceResult(
      taskId,
      finalized,
      projectRoot,
      as,
    );
    clearDirectTracking(before, projectRoot);
    if (finalized.blockedFiles.length > 0) {
      recordScopeViolations(taskId, finalized.blockedFiles, projectRoot);
      createNotice({
        projectRoot,
        recipientAgent: before.callerAgent,
        taskId,
        kind: "scope_violation",
        message: `${verb} task ${taskId} had changed ${finalized.blockedFiles.join(", ")} outside its scope; those changes were kept off ${before.branchName ?? "the task branch"} and saved to ${relative(projectRoot, outOfScopePatchPath(taskId, projectRoot)).replaceAll("\\", "/")}.`,
      });
    }
    if (!finalized.cleanedUp && before.worktreePath) {
      throw new Error(`could not remove ${before.worktreePath}`);
    }
  } catch (error) {
    createNotice({
      projectRoot,
      recipientAgent: before.callerAgent,
      taskId,
      kind: "worktree_cleanup_failed",
      message: `${verb} task ${taskId}, but its workspace receipt needs recovery: ${error instanceof Error ? error.message : String(error)}.`,
    });
  } finally {
    releaseClaims({ agent: before.agent, taskId, projectRoot });
  }
  return getTask(taskId, projectRoot);
}

export function latestTaskPrompt(
  taskId: string,
  projectRoot = process.cwd(),
): string {
  const messages = listTaskMessages(taskId, projectRoot);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return message.content;
  }
  throw new Error(`Task "${taskId}" has no request message.`);
}

// ---------------------------------------------------------------------------
// Phase 5: handoff and reassignment when an agent runs out of allowance.
// ---------------------------------------------------------------------------

/** A task is reassigned at most this many times, so agents cannot ping-pong forever. */
export const MAX_REASSIGNMENTS = 2;

const allowanceErrorPattern =
  /out of credits|credits? (?:are |were )?depleted|usage limit|rate[- ]?limit|quota|exceeded your|limit (?:has been )?reached|resource[_ ]exhausted|\b429\b/i;

/** True when an agent's failure means it ran out of allowance rather than failed the work. */
export function isAllowanceError(message: string): boolean {
  return allowanceErrorPattern.test(message);
}

export function handoffNotePath(taskId: string, projectRoot = process.cwd()): string {
  return join(getAgentDeckPaths(projectRoot).tasksDir, `${taskId}.handoff.md`);
}

function journalFor(
  taskId: string,
  projectRoot: string,
): Array<{ agent: string; note: string; created_at: string }> {
  const database = openDatabase(projectRoot);
  try {
    return database
      .prepare("SELECT agent, note, created_at FROM journal WHERE task = ? ORDER BY created_at, id")
      .all(taskId) as unknown as Array<{ agent: string; note: string; created_at: string }>;
  } finally {
    database.close();
  }
}

/**
 * Write the handoff a fresh agent needs to continue without asking a question:
 * the original request, follow-ups, progress notes, saved work, and why.
 */
export function writeHandoffNote(task: AgentDeckTask, reason: string, projectRoot: string): string {
  const messages = listTaskMessages(task.id, projectRoot);
  const requests = messages.filter((message) => message.role === "user");
  const replies = messages.filter((message) => message.role === "assistant");
  const notes = journalFor(task.id, projectRoot);
  const saved = task.branchName
    ? `branch ${task.branchName}${task.resultCommit ? ` at ${task.resultCommit}` : ""}`
    : "no Git branch (direct workspace)";
  const lines = [
    `# Handoff for ${task.id}`,
    "",
    `- From: ${task.agent}`,
    `- Why: ${reason}`,
    `- Scope: ${describeScope(task.scope)}`,
    `- Saved work: ${saved}`,
    `- Changed so far: ${task.changedFiles.length ? task.changedFiles.join(", ") : "nothing recorded"}`,
    "",
    "## Original request",
    "",
    requests[0]?.content ?? task.prompt,
  ];
  if (requests.length > 1) {
    lines.push("", "## Later requests", "");
    for (const request of requests.slice(1)) {
      if (!request.content.startsWith("Deck Core handed this task to you from ")) lines.push(`- ${request.content}`);
    }
  }
  lines.push("", "## Progress notes", "");
  if (notes.length === 0) lines.push("- None were logged; inspect the saved changes before continuing.");
  if (notes.length > 5) lines.push(`- Earlier notes omitted. Retrieve journal for ${task.id} if needed.`);
  for (const note of notes.slice(-5)) lines.push(`- ${note.created_at} ${note.agent}: ${note.note}`);
  const lastReply = replies.at(-1)?.content;
  if (lastReply) lines.push("", "## Last reply from the previous agent", "", lastReply);
  const text = `${lines.join("\n")}\n`;
  const path = handoffNotePath(task.id, projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
  return text;
}

/**
 * Pick the next agent: configured, not already in the delegation chain above
 * this task, not already tried on it, and not itself out of allowance.
 * "Could not tell" does not disqualify an agent; "hand off" does.
 */
export async function chooseReassignmentAgent(
  task: AgentDeckTask,
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<{ agent?: string; skipped: string[] }> {
  const registry = loadAgentRegistry(
    env.AGENTDECK_AGENTS_CONFIG, projectRoot, env.AGENTDECK_STATE_DIR,
  );
  const callers = getTaskLineage(task.id, projectRoot).slice(0, -1);
  const database = openDatabase(projectRoot);
  let tried: Set<string>;
  try {
    const rows = database
      .prepare("SELECT DISTINCT agent FROM task_runs WHERE task_id = ?")
      .all(task.id) as unknown as Array<{ agent: string }>;
    tried = new Set(rows.map((row) => row.agent));
  } finally {
    database.close();
  }
  tried.add(task.agent);
  const skipped: string[] = [];
  for (const [name, adapter] of Object.entries(registry.agents)) {
    if (callers.includes(name) || tried.has(name)) continue;
    const quota = checkQuota(name, adapter.usage, projectRoot, env.AGENTDECK_STATE_DIR, now.getTime());
    if (quota.state === "handoff") {
      skipped.push(`${name} (${quota.reason})`);
      continue;
    }
    return { agent: name, skipped };
  }
  return { skipped };
}

function noteSkippedReassignmentCandidates(task: AgentDeckTask, projectRoot: string, skipped: string[]): void {
  if (!skipped.length) return;
  createNotice({
    projectRoot,
    recipientAgent: task.callerAgent,
    taskId: task.id,
    kind: "handoff_candidate_skipped",
    message: `Reassignment candidates skipped: ${skipped.join("; ")}.`,
  });
}

/**
 * Give a task to another agent, continuing on the same task branch with the
 * handoff note as its instructions. Used automatically by the worker and by
 * the reassign tool for tasks waiting in needs_reassignment (or failed ones).
 */
export async function reassignTask(
  taskId: string,
  options: AllowanceOverrideRequest & {
    projectRoot?: string;
    env?: NodeJS.ProcessEnv;
    agent?: string;
    model?: string;
    callerAgent?: string;
    now?: Date;
    reason?: string;
    allowedFrom?: TaskStatus[];
  } = {},
): Promise<AgentDeckTask> {
  const projectRoot = options.projectRoot ?? process.cwd();
  assertExecutionCard(taskVault(projectRoot, options.env?.AGENTDECK_OBSIDIAN_DIR), taskId, "execute a worker directly", options.env?.AGENTDECK_STATE_DIR);
  const allowedFrom = options.allowedFrom ?? ["needs_reassignment", "failed"];
  const task = getTask(taskId, projectRoot);
  taskId = task.id;
  if (!allowedFrom.includes(task.status)) {
    throw new Error(
      `Task "${taskId}" is ${task.status}; only ${allowedFrom.join(" or ")} tasks can be reassigned.`,
    );
  }
  assertBudgetLeft(task);
  const env = { ...process.env, ...options.env };
  const callerAgent = options.callerAgent || env.AGENTDECK_AGENT || "unknown";
  const allowanceOverride = validateAllowanceOverride(options, options.agent, callerAgent);
  if (options.model !== undefined && !options.agent) {
    throw new Error("An explicit model requires an explicitly selected agent.");
  }
  const registry = loadAgentRegistry(env.AGENTDECK_AGENTS_CONFIG, projectRoot, env.AGENTDECK_STATE_DIR);
  let agent = options.agent;
  if (agent) {
    if (getTaskLineage(taskId, projectRoot).slice(0, -1).includes(agent)) {
      throw new Error(`Reassignment refused: ${agent} is already in this task's delegation chain.`);
    }
  } else {
    const choice = await chooseReassignmentAgent(task, projectRoot, env, options.now);
    if (!choice.agent) {
      const skipped = choice.skipped.length ? ` Skipped: ${choice.skipped.join("; ")}.` : "";
      throw new Error(`No agent is available to take over ${taskId}.${skipped}`);
    }
    agent = choice.agent;
    noteSkippedReassignmentCandidates(task, projectRoot, choice.skipped);
  }
  const nextAdapter = getAgentAdapter(agent, registry);
  const modelOverride = validateModelOverride(nextAdapter, options.model);
  const inheritedModel = modelOverride ?? (agent === task.agent ? task.modelOverride : undefined);
  const nextTier = modelOverride ? undefined : (agent === task.agent ? task.modelTier : undefined);
  const resolvedModel = resolveEffectiveModel(nextAdapter, {
    explicitModel: inheritedModel,
    tier: nextTier,
  });
  const persistedModel = inheritedModel ?? resolvedModel?.model ?? null;
  const persistedEffort = (!modelOverride && agent === task.agent ? task.effort : undefined) ?? resolvedModel?.effort ?? null;
  const reason = options.reason ?? task.handoffReason ?? "manual reassignment";
  const note = writeHandoffNote(task, reason, projectRoot);
  const prompt = [
    `Deck Core handed this task to you from ${task.agent} because: ${reason}`,
    "Continue from the work already saved on this task branch (it is checked out in your workspace). Do not redo finished parts; check the saved changes first.",
    "",
    note,
  ].join("\n");

  const workspace = createTaskWorkspace({
    projectRoot,
    sourceRoot: task.sourceRoot ?? projectRoot,
    taskId,
    existingBranch: task.branchName,
    existingBase: task.baseCommit,
  });
  const now = new Date().toISOString();
  const database = openDatabase(projectRoot);
  try {
    database.exec("BEGIN IMMEDIATE");
    checkParent(database, task.parentId, task.noCard);
    const statusList = allowedFrom.map(() => "?").join(", ");
    const updated = database
      .prepare(
        `UPDATE tasks SET agent = ?, status = 'queued', session_id = NULL, result = NULL,
          observed_model = NULL, model_override = ?, model_tier = ?, model_tier_reason = ?, effort = ?, allowance_override_json = ?,
          error = NULL, worker_pid = NULL, agent_pid = NULL, finished_at = NULL,
          source_root = ?, worktree_path = ?, branch_name = ?, base_commit = ?,
          reassignments = reassignments + 1, handoff_reason = ?, updated_at = ?
         WHERE id = ? AND status IN (${statusList})`,
      )
      .run(
        agent,
        persistedModel,
        nextTier ?? null,
        modelOverride ? `explicit model chosen by ${callerAgent}`
          : agent !== task.agent ? null : task.modelTierReason ?? null,
        persistedEffort,
        allowanceOverride ? JSON.stringify(allowanceOverride) : null,
        workspace.sourceRoot,
        workspace.worktreePath ?? null,
        workspace.branchName ?? null,
        workspace.baseCommit ?? null,
        reason,
        now,
        taskId,
        ...allowedFrom,
      );
    if (updated.changes === 0) {
      throw new Error(`Task "${taskId}" changed before it could be reassigned.`);
    }
    database.prepare(
      "UPDATE task_runs SET status = 'cancelled', finished_at = COALESCE(finished_at, ?), last_activity_at = COALESCE(last_activity_at, ?) "
      + "WHERE task_id = ? AND status = 'running' AND execution_kind = 'dispatch'",
    ).run(now, now, taskId);
    database
      .prepare(
        "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'user', ?, ?)",
      )
      .run(taskId, prompt, now);
    database
      .prepare(
        "UPDATE task_lineage SET agent = ? WHERE task_id = ? AND position = (SELECT MAX(position) FROM task_lineage WHERE task_id = ?)",
      )
      .run(agent, taskId, taskId);
    claimTaskScope(database, { ...task, agent });
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    try {
      finalizeTaskWorkspace({
        ...workspaceInput(task, projectRoot),
        worktreePath: workspace.worktreePath,
        baseCommit: workspace.baseCommit,
      });
    } catch {
      // The registered worktree remains recoverable.
    }
    throw error;
  } finally {
    database.close();
  }
  createNotice({
    projectRoot,
    recipientAgent: task.callerAgent,
    taskId,
    kind: "handoff",
    message: `Task ${taskId} was handed from ${task.agent} to ${agent}: ${reason}. Handoff note: ${relativeTaskPath(handoffNotePath(taskId, projectRoot), projectRoot)}.`,
  });
  captureRoundAnchor(taskId, workspace, task.scope, task.permission, projectRoot);
  const queued = getTask(taskId, projectRoot);
  writeTaskFile(queued, projectRoot);
  try {
    return launchTaskWorker(queued, projectRoot, options.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    releaseClaims({ agent, taskId, projectRoot });
    failTask(taskId, `Could not launch task supervisor: ${message}`, projectRoot);
    throw error;
  }
}

function relativeTaskPath(path: string, projectRoot: string): string {
  return relative(projectRoot, path).split("\\").join("/");
}

/**
 * Called by a worker whose agent ran out of allowance, after its work was saved:
 * reassign automatically when possible, otherwise park the task as
 * needs_reassignment and tell the caller.
 */
export async function handOffTask(
  taskId: string,
  reason: string,
  projectRoot: string,
  env?: NodeJS.ProcessEnv,
  selectionTime?: Date,
): Promise<AgentDeckTask> {
  const task = getTask(taskId, projectRoot);
  taskId = task.id;
  writeHandoffNote(task, reason, projectRoot);
  let blocker = `it was already reassigned ${task.reassignments} times (limit ${MAX_REASSIGNMENTS})`;
  if (budgetState(task) === "exhausted") {
    blocker = `its token budget is used up (${freshTokens(task)}/${task.budgetTokens} fresh tokens)`;
  } else if (task.reassignments < MAX_REASSIGNMENTS) {
    const choice = await chooseReassignmentAgent(task, projectRoot, { ...process.env, ...env }, selectionTime);
    if (choice.agent) {
      noteSkippedReassignmentCandidates(task, projectRoot, choice.skipped);
      return reassignTask(taskId, {
        projectRoot,
        env,
        agent: choice.agent,
        reason,
        allowedFrom: ["running"],
      });
    }
    const skipped = choice.skipped.length ? ` (skipped: ${choice.skipped.join("; ")})` : "";
    blocker = `no other agent is available${skipped}`;
  }
  // Create the notice before the status change: anyone waiting on the task sees
  // needs_reassignment as final, so the explanation must already exist by then.
  const branch = task.branchName ? ` on ${task.branchName}` : "";
  createNotice({
    projectRoot,
    recipientAgent: task.callerAgent,
    taskId,
    kind: "handoff",
    message: `Task ${taskId} needs reassignment: ${reason}. Deck Core did not reassign it because ${blocker}. Its work is saved${branch}; see ${relativeTaskPath(handoffNotePath(taskId, projectRoot), projectRoot)} and use the reassign tool.`,
  });
  const now = new Date().toISOString();
  return updateTask(
    taskId,
    {
      status: "needs_reassignment",
      handoff_reason: reason,
      agent_pid: null,
      worker_pid: null,
      finished_at: now,
      updated_at: now,
    },
    projectRoot,
    ["running"],
  ).task;
}

/** Store an agent's reply that did not complete the task (for example a HANDOFF). */
export function recordAgentReply(taskId: string, content: string, projectRoot: string): void {
  const database = openDatabase(projectRoot);
  try {
    database
      .prepare(
        "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)",
      )
      .run(taskId, content, new Date().toISOString());
  } finally {
    database.close();
  }
}

// ---------------------------------------------------------------------------
// Phase 5: optional per-task budget of fresh tokens. Usage is reported when a
// run ends, so the budget is enforced between runs, not in the middle of one.
// ---------------------------------------------------------------------------

export const BUDGET_WARNING_RATIO = 0.8;

export function budgetState(task: AgentDeckTask): "none" | "ok" | "warning" | "exhausted" {
  if (!task.budgetTokens) return "none";
  const spent = freshTokens(task);
  if (spent >= task.budgetTokens) return "exhausted";
  return spent >= task.budgetTokens * BUDGET_WARNING_RATIO ? "warning" : "ok";
}

export function assertBudgetLeft(task: AgentDeckTask): void {
  if (budgetState(task) === "exhausted") {
    throw new Error(
      `Task "${task.id}" has used its budget: ${freshTokens(task)} of ${task.budgetTokens} fresh tokens. No further runs will start.`,
    );
  }
}

/** Tell the caller when a finished run crossed the warning line or used the budget up. */
export function noticeBudget(taskId: string, projectRoot: string): void {
  const task = getTask(taskId, projectRoot);
  const state = budgetState(task);
  if (state !== "warning" && state !== "exhausted") return;
  createNotice({
    projectRoot,
    recipientAgent: task.callerAgent,
    taskId,
    kind: state === "exhausted" ? "budget_exhausted" : "budget_warning",
    message:
      state === "exhausted"
        ? `Task ${taskId} used its budget: ${freshTokens(task)} of ${task.budgetTokens} fresh tokens. Deck Core will not start further runs (replies or reassignments) for it.`
        : `Task ${taskId} has used ${freshTokens(task)} of its ${task.budgetTokens} fresh-token budget (over ${Math.round(BUDGET_WARNING_RATIO * 100)}%).`,
  });
}
