import { deckLabels, resolveDeckLang } from "./i18n.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  evaluateClaimPolicy,
  findVaultCard,
  listSuggestedCards,
  loadCardPolicy,
} from "./card-policy.js";
import { openDatabase } from "./database.js";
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
    path: row.path_pattern,
    intent: row.intent,
    createdAt: row.created_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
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
    return realpathSync(absolute).replaceAll("\\", "/");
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

const CLAIM_PROMOTE_STATUSES = new Set(["pending", "todo", "open"]);
const REVIEW_BADGE_LABELS: Record<string, string> = {
  pending: "◷ 待审",
  passed: "✓ 已通过",
  failed: "× 未通过",
};

function formatLocalTimestamp(date: Date): { full: string; short: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return {
    full: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
    short: `${mm}-${dd} ${hh}:${mi}`,
  };
}

function promoteCardOnClaim(cardPath: string, agent: string, vaultRoot: string | undefined): void {
  if (!existsSync(cardPath)) return;
  const raw = readFileSync(cardPath, "utf8");
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(raw);
  if (!match) return;
  let frontmatter: Record<string, unknown>;
  try {
    const parsed = parseYaml(match[1]!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    frontmatter = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const currentStatus = String(frontmatter.status ?? "").trim().toLowerCase();
  if (!CLAIM_PROMOTE_STATUSES.has(currentStatus)) return;

  const { full, short } = formatLocalTimestamp(new Date());
  frontmatter.status = "in_progress";
  if (agent && agent !== "unknown") {
    frontmatter.agent = agent;
  }
  frontmatter.updated_at = full;

  let body = match[2] ?? "";
  const labels = Object.values(deckLabels).find(labels => body.split(/\r?\n/).includes("# " + labels.overview)) ??
    deckLabels[resolveDeckLang({ vaultRoot })];
  const statusLabel = labels.statusLabels.in_progress;
  const updatedLabel = new RegExp("(<b>" + labels.updated + "</b>\\s*)[^<]*");
  const statusField = new RegExp("(<b>" + labels.status + "</b>\\s*)[^<]*");
  body = body.replace(
    /^<!-- ad:meta -->\r?\n([\s\S]*?)^<!-- \/ad:meta -->/m,
    (_block, inner: string) => {
      let updated = inner
        .replace(/data-focus="(?!alert")[^"]*"/, 'data-focus="next"')
        .replace(/data-status="[^"]*"/, 'data-status="in_progress"')
        .replace(statusField, "$1" + statusLabel.replace(/^\S+\s+/, ""))
        .replace(updatedLabel, `$1${short}`);
      return `<!-- ad:meta -->\n${updated.trimEnd()}\n<!-- /ad:meta -->`;
    },
  );
  const reviewKey = String(frontmatter.review_status ?? "").trim().toLowerCase();
  const reviewLabels = labels === deckLabels.zh ? REVIEW_BADGE_LABELS : labels.reviewLabels as Record<string, string>;
  const reviewBadge = reviewLabels[reviewKey] ?? (reviewKey || "— " + labels.callouts.unknown);
  body = body.replace(
    /^<!-- ad:status -->\r?\n[\s\S]*?^<!-- \/ad:status -->/m,
    `<!-- ad:status -->\n> [!ad-status] ${labels.current}\n> \`${statusLabel}\` · ${labels.callouts.review} \`${reviewBadge}\`\n<!-- /ad:status -->`,
  );

  const yamlText = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd();
  const updatedText = `---\n${yamlText}\n---\n${body.replace(/^\r?\n/, "")}`;
  const tempPath = join(dirname(cardPath), `.agentdeck-claim-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, updatedText, { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, cardPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

interface ResolvedClaimBinding {
  taskId?: string;
  cardRef?: string;
  scope?: string[];
  sourceRoot?: string;
  cardPath?: string;
  cardStatus?: string;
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

  const directTask = taskScopeAndRoot(database, ref);
  if (directTask.status) {
    if (directTask.status === "cancelled") {
      throw new Error(
        `Claim refused: task "${ref}" is cancelled and cannot accept claims. Create a new task or continue a valid active task.`,
      );
    }
    if (CLAIM_REFUSED_STATUSES.has(directTask.status)) {
      throw new Error(
        `Claim refused: task "${ref}" is ${directTask.status}. Reopen/continue it with reply or delegate a new task before claiming.`,
      );
    }
    const vaultCard = vaultRoot ? findVaultCard(vaultRoot, ref) : undefined;
    return {
      taskId: ref,
      cardRef: explicitTaskRef ?? (vaultCard?.code || undefined),
      scope: directTask.scope,
      sourceRoot: directTask.sourceRoot,
    };
  }

  const card = vaultRoot ? findVaultCard(vaultRoot, ref) : undefined;
  if (card) {
    if (card.taskId) {
      const linkedTask = taskScopeAndRoot(database, card.taskId);
      if (linkedTask.status) {
        if (linkedTask.status === "cancelled") {
          throw new Error(
            `Claim refused: task "${card.code || ref}" (${card.taskId}) is cancelled and cannot accept claims. Create a new task instead.`,
          );
        }
        if (CLAIM_REFUSED_STATUSES.has(linkedTask.status)) {
          throw new Error(
            `Claim refused: task "${card.code || ref}" is ${linkedTask.status}. Reopen/continue it with reply or delegate a new task before claiming.`,
          );
        }
        return {
          taskId: card.taskId,
          cardRef: card.code || ref,
          scope: linkedTask.scope,
          sourceRoot: linkedTask.sourceRoot,
          ...(card.status === "open" && vaultRoot
            ? { cardPath: join(vaultRoot, card.relativePath), cardStatus: card.status }
            : {}),
        };
      }
    }

    if (card.status === "cancelled") {
      throw new Error(
        `Claim refused: card "${card.code || ref}" is cancelled and cannot accept claims. Create a new card before claiming.`,
      );
    }
    if (card.status === "closed") {
      const displayRef = card.code || ref;
      throw new Error(
        `Claim refused: card "${displayRef}" is closed. Reopen/continue it first (\`agent_dispatch.py handoff --task-dir ${displayRef} --status in_progress\`) or create a new card before claiming.`,
      );
    }
    return {
      cardRef: card.code || card.taskId || ref,
      sourceRoot: card.workspace,
      cardPath: vaultRoot ? join(vaultRoot, card.relativePath) : undefined,
      cardStatus: card.status,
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
): AgentDeckClaim[] {
  const paths = [...new Set(input.paths.map(normalizeClaimPath))];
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

  const ownerKey = claimOwnerKey(agent, binding.taskId, input.sessionId);
  const now = new Date().toISOString();
  const expiry = expiresAt(input.ttlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS);

  const scope = binding.scope;
  const sourceRoot = binding.sourceRoot ?? input.sourceRoot;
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

  const removeExisting = database.prepare(
    "DELETE FROM claims WHERE owner_key = ? AND path_pattern = ? AND source_root IS ?",
  );
  const insert = database.prepare(
    `INSERT INTO claims (
      id, owner_key, agent, task_id, card_ref, source_root, path_pattern, intent,
      created_at, heartbeat_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const inserted = paths.map((path) => {
    removeExisting.run(ownerKey, path, sourceRoot ?? null);
    const claim: AgentDeckClaim = {
      id: `claim-${randomUUID()}`,
      ownerKey,
      agent,
      taskId: binding.taskId,
      cardRef: binding.cardRef,
      sourceRoot,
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
      claim.path,
      claim.intent,
      claim.createdAt,
      claim.heartbeatAt,
      claim.expiresAt,
    );
    return claim;
  });
  if (binding.cardPath && binding.cardStatus && CLAIM_PROMOTE_STATUSES.has(binding.cardStatus.toLowerCase())) {
    promoteCardOnClaim(binding.cardPath, agent, vaultRoot);
  }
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
    database.prepare("DELETE FROM claims WHERE expires_at <= ?").run(now);
    const result = database
      .prepare(
        `UPDATE claims SET heartbeat_at = ?, expires_at = ?
         WHERE owner_key = ?`,
      )
      .run(now, expiry, ownerKey);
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
    const keptClause = kept.length
      ? ` AND path_pattern NOT IN (${kept.map(() => "?").join(", ")})`
      : "";
    if (!paths || paths.length === 0) {
      return Number(
        database
          .prepare(`DELETE FROM claims WHERE owner_key = ?${keptClause}`)
          .run(ownerKey, ...kept).changes,
      );
    }
    const placeholders = paths.map(() => "?").join(", ");
    return Number(
      database
        .prepare(
          `DELETE FROM claims WHERE owner_key = ? AND path_pattern IN (${placeholders})${keptClause}
           AND (? IS NULL OR source_root IS NULL OR source_root = ?)`,
        )
        .run(ownerKey, ...paths, ...kept, input.sourceRoot ?? null, input.sourceRoot ?? null).changes,
    );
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
