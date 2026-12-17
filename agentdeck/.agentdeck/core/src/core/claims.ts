import { coordinatorExecutionError } from "./card-policy.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  evaluateClaimPolicy,
  listVaultCards,
  matchVaultCard,
  listSuggestedCards,
  loadCardPolicy,
} from "./card-policy.js";
import { openDatabase } from "./database.js";
import { freshTaskRuns, readExecutionConfig } from "./execution.js";
import { patternWithinScope } from "./scope.js";
import { CLAIM_REFUSED_STATUSES } from "./status-contract.js";
import { taskVault } from "./task-codes.js";

export const DEFAULT_CLAIM_TTL_SECONDS = 15 * 60;

export interface AgentDeckClaim {
  id: string;
  ownerKey: string;
  agent: string;
  taskId?: string;
  cardRef?: string;
  sourceRoot?: string;
  executionRunId?: number;
  path: string;
  intent: string;
  createdAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

interface ClaimRow {
  id: string;
  owner_key: string;
  agent: string;
  task_id: string | null;
  card_ref?: string | null;
  task_source_root?: string | null;
  execution_run_id?: number | null;
  path_pattern: string;
  intent: string;
  created_at: string;
  heartbeat_at: string;
  expires_at: string;
}

function fromRow(row: ClaimRow): AgentDeckClaim {
  return {
    id: row.id,
    ownerKey: row.owner_key,
    agent: row.agent,
    taskId: row.task_id ?? undefined,
    cardRef: row.card_ref ?? undefined,
    sourceRoot: row.task_source_root ?? undefined,
    executionRunId: row.execution_run_id ?? undefined,
    path: row.path_pattern,
    intent: row.intent,
    createdAt: row.created_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

function activeExecutionRunIdForClaim(
  database: DatabaseSync,
  input: ClaimInput,
  taskId: string | undefined,
  agent: string,
): number | undefined {
  if (!taskId) return undefined;
  const fresh = freshTaskRuns(database, { config: readExecutionConfig(input.projectRoot ?? process.cwd()) }).filter((run) =>
    run.task_id === taskId && run.agent.trim().toLowerCase() === agent.trim().toLowerCase());
  if (input.interactive) {
    const sessionId = input.sessionId?.trim() || "";
    const kind = (run: typeof fresh[number]) => String(run.execution_kind || "unknown").toLowerCase();
    const candidates = fresh.filter((run) =>
      ["interactive", "review", "unknown"].includes(kind(run)) &&
      (sessionId ? run.session_id === sessionId : !run.session_id));
    candidates.sort((left, right) => right.id - left.id);
    return candidates[0]?.id;
  }
  const dispatch = fresh.filter((run) => String(run.execution_kind || "unknown").toLowerCase() === "dispatch");
  dispatch.sort((left, right) => right.id - left.id);
  return dispatch[0]?.id;
}

export function claimOwnerKey(agent: string, taskId?: string, sessionId?: string): string {
  const owner = "agent:" + (agent.trim() || "unknown");
  return taskId ? "task:" + taskId : sessionId ? owner + "/" + encodeURIComponent(sessionId) : owner;
}

export function normalizeClaimPath(input: string): string {
  const value = input.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (!value || value.startsWith("/") || /^[A-Za-z]:\//.test(value)) {
    throw new Error(`Claim paths must be project-relative: "${input}".`);
  }
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) {
    throw new Error(`Claim paths cannot leave the project: "${input}".`);
  }
  const normalized = parts.join("/").replace(/\/{2,}/g, "/");
  if (!normalized) throw new Error(`Claim path "${input}" is empty.`);
  return normalized;
}

function hasGlob(pattern: string): boolean {
  return /[*?[]/.test(pattern);
}

function comparable(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function globExpression(pattern: string): RegExp {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        expression += ".*";
        index += 1;
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else if (character === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end !== -1) {
        expression += pattern.slice(index, end + 1);
        index = end;
      } else {
        expression += "\\[";
      }
    } else {
      expression += character.replace(/[\\^$+?.()|{}]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`, process.platform === "win32" ? "i" : "");
}

export function claimMatchesPath(pattern: string, path: string): boolean {
  const normalizedPattern = normalizeClaimPath(pattern);
  const normalizedPath = normalizeClaimPath(path);
  return hasGlob(normalizedPattern)
    ? globExpression(normalizedPattern).test(normalizedPath)
    : comparable(normalizedPattern) === comparable(normalizedPath);
}

function staticPrefix(pattern: string): string {
  const firstGlob = pattern.search(/[*?[]/);
  const prefix = firstGlob === -1 ? pattern : pattern.slice(0, firstGlob);
  return prefix.replace(/\/$/, "");
}

export function claimPatternsOverlap(left: string, right: string): boolean {
  const first = normalizeClaimPath(left);
  const second = normalizeClaimPath(right);
  if (comparable(first) === comparable(second)) return true;
  if (!hasGlob(first) && !hasGlob(second)) return false;
  if (!hasGlob(first)) return claimMatchesPath(second, first);
  if (!hasGlob(second)) return claimMatchesPath(first, second);
  const firstPrefix = staticPrefix(first);
  const secondPrefix = staticPrefix(second);
  if (!firstPrefix || !secondPrefix) return true;
  const comparableFirst = comparable(firstPrefix);
  const comparableSecond = comparable(secondPrefix);
  return (
    comparableFirst === comparableSecond ||
    comparableFirst.startsWith(`${comparableSecond}/`) ||
    comparableSecond.startsWith(`${comparableFirst}/`)
  );
}

function canonicalRoot(dir: string): string {
  const absolute = resolve(dir);
  try {
    return realpathSync.native(absolute).replaceAll("\\", "/");
  } catch {
    return absolute.replaceAll("\\", "/");
  }
}

function rootContains(parent: string, child: string): string | undefined {
  const rel = relative(parent, child).replaceAll("\\", "/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || /^[A-Za-z]:\//.test(rel) || rel.startsWith("/")) {
    return undefined;
  }
  return rel;
}

export function scopedClaimsOverlap(
  left: { path: string; sourceRoot?: string },
  right: { path: string; sourceRoot?: string },
): boolean {
  if (!left.sourceRoot || !right.sourceRoot) {
    return claimPatternsOverlap(left.path, right.path);
  }
  const a = canonicalRoot(left.sourceRoot);
  const b = canonicalRoot(right.sourceRoot);
  if (comparable(a) === comparable(b)) {
    return claimPatternsOverlap(left.path, right.path);
  }
  const bInA = rootContains(a, b);
  if (bInA) {
    return claimPatternsOverlap(left.path, `${bInA}/${normalizeClaimPath(right.path)}`);
  }
  const aInB = rootContains(b, a);
  if (aInB) {
    return claimPatternsOverlap(`${aInB}/${normalizeClaimPath(left.path)}`, right.path);
  }
  return false;
}

function expiresAt(ttlSeconds: number): string {
  const bounded = Math.max(30, Math.min(ttlSeconds, 24 * 60 * 60));
  return new Date(Date.now() + bounded * 1_000).toISOString();
}

export interface ClaimInput {
  /** Interactive MCP sessions keep ownership even when the card has a DB row. */
  interactive?: boolean;
  agent: string;
  sessionId?: string;
  paths: string[];
  intent: string;
  projectRoot?: string;
  sourceRoot?: string;
  obsidianDir?: string;
  taskId?: string;
  taskRef?: string;
  trivial?: boolean;
  ttlSeconds?: number;
}

function taskScopeAndRoot(
  database: DatabaseSync,
  taskId: string,
): { status?: string; scope?: string[]; sourceRoot?: string } {
  const row = database
    .prepare("SELECT status, scope_json, source_root FROM tasks WHERE id = ?")
    .get(taskId) as { status: string; scope_json: string | null; source_root: string | null } | undefined;
  if (!row) return {};
  return {
    status: row.status,
    scope: row.scope_json ? (JSON.parse(row.scope_json) as string[]) : undefined,
    sourceRoot: row.source_root ?? undefined,
  };
}

interface ResolvedClaimBinding {
  taskId?: string;
  cardRef?: string;
  scope?: string[];
  sourceRoot?: string;
}

function resolveClaimBinding(
  database: DatabaseSync,
  input: ClaimInput,
  vaultRoot: string | undefined,
): ResolvedClaimBinding {
  const explicitTaskId = input.taskId?.trim() || undefined;
  const explicitTaskRef = input.taskRef?.trim() || undefined;
  const ref = explicitTaskId ?? explicitTaskRef;
  if (!ref) return {};

  const cards = vaultRoot ? listVaultCards(vaultRoot) : [];
  const card = matchVaultCard(cards, ref, vaultRoot);
  if (explicitTaskId && explicitTaskRef && explicitTaskId !== explicitTaskRef &&
      matchVaultCard(cards, explicitTaskRef, vaultRoot)?.taskId !== explicitTaskId) {
    throw new Error("Claim refused: taskId and taskRef do not identify the same task.");
  }
  if (card && card.adType !== "task") {
    throw new Error(coordinatorExecutionError(card.code || card.relativePath, "hold a write lease"));
  }
  const direct = taskScopeAndRoot(database, ref);
  if (direct.status && card?.taskId && card.taskId !== ref) {
    throw new Error("Claim refused: ambiguous database and card identities.");
  }
  const id = direct.status ? ref : card?.taskId;
  const task = direct.status ? direct : id ? taskScopeAndRoot(database, id) : undefined;
  const status = task?.status;
  // Only the exact live review session may hold a lease during pending acceptance.
  const reviewing = status === "completed" && input.interactive && !!input.sessionId?.trim() &&
    (!card || (card.status === "completed" && card.reviewStatus === "pending")) &&
    activeExecutionRunIdForClaim(database, input, id, input.agent) !== undefined;
  if (status && CLAIM_REFUSED_STATUSES.has(status) && !reviewing) {
    throw new Error(
      `Claim refused: task "${card?.code || ref}" is ${status}. Reopen/continue it with reply or delegate a new task before claiming.`,
    );
  }
  // A worker can be ahead of its Markdown mirror during a new execution.
  const worker = !input.interactive && !!explicitTaskId && !!direct.status;
  if (!worker && !reviewing && card && CLAIM_REFUSED_STATUSES.has(card.status)) {
    throw new Error(
      `Claim refused: card "${card.code || ref}" is ${card.status}. Reopen/continue it first or create a new task.`,
    );
  }
  if (status || card) {
    return {
      taskId: status ? id : undefined,
      cardRef: card?.code || explicitTaskRef || card?.taskId || (card ? ref : undefined),
      scope: task?.scope,
      sourceRoot: task?.sourceRoot ?? card?.workspace,
    };
  }

  throw new Error(
    `Claim refused: unknown task or card "${ref}". Create a task card first (\`agent_dispatch.py init\` or Deck Core \`delegate\`) or pass an active taskId/taskRef.`,
  );
}

function formatCardGateError(
  database: DatabaseSync,
  projectRoot: string,
  sourceRoot: string | undefined,
  vaultRoot: string | undefined,
  reasonDetails: string,
  recentWindowHours: number,
  sameWorkspaceOnly: boolean,
): string {
  const suggestions = listSuggestedCards(
    database,
    projectRoot,
    sourceRoot,
    recentWindowHours,
    sameWorkspaceOnly,
    vaultRoot,
  );
  const active = suggestions.filter((item) => item.active);
  const recentClosed = suggestions.filter((item) => !item.active);
  const lines = [
    `Claim refused: ${reasonDetails}`,
  ];
  if (active.length > 0) {
    lines.push(
      `Active cards you can bind (pass taskRef/taskId): ${active.map((item) => `${item.ref} [${item.status}] "${item.title}"`).join("; ")}.`,
    );
  }
  if (recentClosed.length > 0) {
    lines.push(
      `Recent cards you can reopen/continue (prefer continuation over a new card): ${recentClosed.map((item) => `${item.ref} [${item.status}] "${item.title}"`).join("; ")}.`,
    );
  }
  lines.push(
    'To create a new card: run `agent_dispatch.py init --workspace "<dir>" --title "<title>" --agent <agent>` (single-agent) or Deck Core `delegate` (cross-agent), then pass its code as `taskRef` in `claim`.',
  );
  return lines.join(" ");
}

function resolveVaultRoot(
  projectRoot: string,
  sourceRoot?: string,
  explicitObsidianDir?: string,
): string | undefined {
  if (explicitObsidianDir) return explicitObsidianDir;
  return taskVault(projectRoot) ?? (sourceRoot ? taskVault(sourceRoot) : undefined);
}

/**
 * Insert claims using an already-open database inside the caller's transaction.
 * Refuses unbound substantial claims, overlapping owners, or paths outside a task's delegated scope.
 */
export function claimPathsInTransaction(
  database: DatabaseSync,
  input: ClaimInput,
  _afterCommit?: Array<() => void>,
): AgentDeckClaim[] {
  const paths = [...new Map(input.paths.map(value => {
    const path = normalizeClaimPath(value);
    return [comparable(path), path];
  })).values()];
  if (paths.length === 0) throw new Error("claim needs at least one path.");
  const agent = input.agent.trim() || "unknown";
  const intent = input.intent.trim();
  if (!intent) throw new Error("claim needs a short intent.");
  const projectRoot = input.projectRoot ?? process.cwd();
  const vaultRoot = resolveVaultRoot(projectRoot, input.sourceRoot, input.obsidianDir);

  const binding = resolveClaimBinding(database, input, vaultRoot);
  const taskBound = Boolean(binding.taskId || binding.cardRef);
  if (!taskBound) {
    const policy = loadCardPolicy(projectRoot, input.sourceRoot);
    const decision = evaluateClaimPolicy(policy, paths, { trivial: input.trivial, taskBound: false });
    if (!decision.allowed) {
      throw new Error(
        formatCardGateError(
          database,
          projectRoot,
          input.sourceRoot,
          vaultRoot,
          decision.details,
          policy.preferContinuation.recentWindowHours,
          policy.preferContinuation.sameWorkspaceOnly,
        ),
      );
    }
  }

  const ownerKey = claimOwnerKey(agent, input.interactive && input.sessionId ? undefined : binding.taskId, input.sessionId);
  const now = new Date().toISOString();
  const expiry = expiresAt(input.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS);

  const scope = binding.scope;
  const root = binding.sourceRoot ?? input.sourceRoot;
  const sourceRoot = root ? canonicalRoot(root) : undefined;
  if (scope) {
    const outside = paths.find((path) => !patternWithinScope(scope, path));
    if (outside) {
      throw new Error(
        `Claim refused: "${outside}" is outside this task's delegated scope (${scope.join(", ")}).`,
      );
    }
  }

  database.prepare("DELETE FROM claims WHERE expires_at <= ?").run(now);
  const active = database
    .prepare(
      `SELECT c.id, c.owner_key, c.agent, c.task_id, c.card_ref,
        COALESCE(c.source_root, t.source_root) AS task_source_root,
        c.execution_run_id,
        c.path_pattern, c.intent, c.created_at, c.heartbeat_at, c.expires_at
       FROM claims c
       LEFT JOIN tasks t ON t.id = c.task_id
       WHERE c.owner_key <> ? AND c.expires_at > ?`,
    )
    .all(ownerKey, now) as unknown as ClaimRow[];
  for (const path of paths) {
    const conflict = active.find((claim) =>
      scopedClaimsOverlap(
        { path, sourceRoot },
        { path: claim.path_pattern, sourceRoot: claim.task_source_root ?? undefined },
      ),
    );
    if (conflict) {
      const holder = conflict.task_id
        ? `${conflict.agent} on ${conflict.task_id}`
        : conflict.card_ref
          ? `${conflict.agent} on ${conflict.card_ref}`
          : conflict.agent;
      throw new Error(
        `Claim refused: "${path}" overlaps "${conflict.path_pattern}", held by ${holder} for ${conflict.intent} until ${conflict.expires_at}.`,
      );
    }
  }

  const replacing = new Set(paths.map(comparable));
  const existing = database.prepare(
    "SELECT id,path_pattern,source_root FROM claims WHERE owner_key = ?",
  ).all(ownerKey);
  const removeExisting = database.prepare("DELETE FROM claims WHERE id = ?");
  for (const row of existing) {
    if (!replacing.has(comparable(String(row.path_pattern)))) continue;
    const prior = row.source_root ? canonicalRoot(String(row.source_root)) : "";
    if (comparable(prior) === comparable(sourceRoot ?? "")) removeExisting.run(row.id!);
  }
  const executionRunId = activeExecutionRunIdForClaim(database, input, binding.taskId, agent);
  const insert = database.prepare(
    `INSERT INTO claims (
      id, owner_key, agent, task_id, card_ref, source_root, execution_run_id, path_pattern, intent,
      created_at, heartbeat_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const inserted = paths.map((path) => {
    const claim: AgentDeckClaim = {
      id: `claim-${randomUUID()}`,
      ownerKey,
      agent,
      taskId: binding.taskId,
      cardRef: binding.cardRef,
      sourceRoot,
      executionRunId,
      path,
      intent,
      createdAt: now,
      heartbeatAt: now,
      expiresAt: expiry,
    };
    insert.run(
      claim.id,
      claim.ownerKey,
      claim.agent,
      claim.taskId ?? null,
      claim.cardRef ?? null,
      claim.sourceRoot ?? null,
      claim.executionRunId ?? null,
      claim.path,
      claim.intent,
      claim.createdAt,
      claim.heartbeatAt,
      claim.expiresAt,
    );
    return claim;
  });
  // A lease is coordination evidence, never an execution event: it must not change
  // card status, owner, model or recorded execution in Markdown or SQLite.
  return inserted;
}

export function claimPaths(input: ClaimInput): AgentDeckClaim[] {
  const database = openDatabase(input.projectRoot ?? process.cwd());
  try {
    database.exec("BEGIN IMMEDIATE");
    const claims = claimPathsInTransaction(database, input);
    database.exec("COMMIT");
    return claims;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    throw error;
  } finally {
    database.close();
  }
}

/** Read-only pre-check: throw if another owner already holds an overlapping claim. */
export function assertPathsUnclaimed(
  paths: string[],
  projectRoot = process.cwd(),
  sourceRoot?: string,
  stateDir?: string,
): void {
  const active = listActiveClaims(projectRoot, stateDir);
  for (const path of paths) {
    const conflict = active.find((claim) =>
      scopedClaimsOverlap({ path, sourceRoot }, { path: claim.path, sourceRoot: claim.sourceRoot }),
    );
    if (conflict) {
      const holder = conflict.taskId
        ? `${conflict.agent} on ${conflict.taskId}`
        : conflict.agent;
      throw new Error(
        `Scope refused: "${path}" overlaps "${conflict.path}", held by ${holder} for ${conflict.intent} until ${conflict.expiresAt}. Release or narrow that claim first.`,
      );
    }
  }
}

export function heartbeatClaims(input: {
  agent: string;
  sessionId?: string;
  projectRoot?: string;
  taskId?: string;
  ttlSeconds?: number;
}): number {
  const projectRoot = input.projectRoot ?? process.cwd();
  const ownerKey = claimOwnerKey(input.agent, input.taskId, input.sessionId);
  const now = new Date().toISOString();
  const expiry = expiresAt(input.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS);
  const database = openDatabase(projectRoot);
  try {
    const result = database
      .prepare(
        `UPDATE claims SET heartbeat_at = ?, expires_at = ?
         WHERE owner_key = ? AND expires_at > ?`,
      )
      .run(now, expiry, ownerKey, now);
    return Number(result.changes);
  } finally {
    database.close();
  }
}

export function releaseClaims(input: {
  agent: string;
  sessionId?: string;
  sourceRoot?: string;
  projectRoot?: string;
  stateDir?: string;
  taskId?: string;
  paths?: string[];
  /** Keep a task's delegated-scope claims (used when a worker releases its own claims). */
  keepScope?: boolean;
}): number {
  const projectRoot = input.projectRoot ?? process.cwd();
  const ownerKey = claimOwnerKey(input.agent, input.taskId, input.sessionId);
  const paths = input.paths?.map(normalizeClaimPath);
  const database = openDatabase(projectRoot, input.stateDir);
  try {
    const kept =
      input.keepScope && input.taskId ? (taskScopeAndRoot(database, input.taskId).scope ?? []) : [];
    const root = input.sourceRoot ? comparable(canonicalRoot(input.sourceRoot)) : undefined;
    const wanted = new Set(paths?.map(comparable));
    const protectedPaths = new Set(kept.map(comparable));
    // Match the same root semantics as conflict detection, including legacy rows
    // stored with a different slash convention.
    database.function("matches_lease", (pattern, source) => {
      const path = comparable(String(pattern));
      if (protectedPaths.has(path) || (wanted.size && !wanted.has(path))) return 0;
      return !root || !source || comparable(canonicalRoot(String(source))) === root ? 1 : 0;
    });
    return Number(database.prepare(
      "DELETE FROM claims WHERE owner_key = ? AND matches_lease(path_pattern, source_root)",
    ).run(ownerKey).changes);
  } finally {
    database.close();
  }
}

export function listActiveClaims(
  projectRoot = process.cwd(),
  stateDir?: string,
): AgentDeckClaim[] {
  const now = new Date().toISOString();
  const database = openDatabase(projectRoot, stateDir);
  try {
    database.prepare("DELETE FROM claims WHERE expires_at <= ?").run(now);
    const rows = database
      .prepare(
        `SELECT c.id, c.owner_key, c.agent, c.task_id, c.card_ref,
          COALESCE(c.source_root, t.source_root) AS task_source_root,
          c.execution_run_id,
          c.path_pattern, c.intent, c.created_at, c.heartbeat_at, c.expires_at
         FROM claims c
         LEFT JOIN tasks t ON t.id = c.task_id
         WHERE c.expires_at > ? ORDER BY c.created_at`,
      )
      .all(now) as unknown as ClaimRow[];
    return rows.map(fromRow);
  } finally {
    database.close();
  }
}

export function isPathClaimedBy(input: {
  agent: string;
  sessionId?: string;
  sourceRoot?: string;
  path: string;
  projectRoot?: string;
  taskId?: string;
}): boolean {
  const ownerKey = claimOwnerKey(input.agent, input.taskId, input.sessionId);
  return listActiveClaims(input.projectRoot).some(
    (claim) =>
      claim.ownerKey === ownerKey && scopedClaimsOverlap(claim, input),
  );
}
