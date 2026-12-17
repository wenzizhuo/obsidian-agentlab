import { lifecycle, cardKind, isCoordinatorCardKind, type CardKind } from "./status-contract.js";
import format from "./card-code-format.json" with { type: "json" };
import { cardFolders, deckLabels } from "./i18n.js";
import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const CARD_POLICY_PATH = join(".agentdeck/state", "card-policy.json");
export const CARD_POLICY_EXAMPLE_PATH = join(".agentdeck/state", "card-policy.example.json");

export interface CardNumbering {
  prefix: string;
  acceptedPrefixes: string[];
  allowInitZero: boolean;
}

const prefixPattern = new RegExp("^" + format.prefixPattern + "$", "i");
const validPrefix = (value: unknown): value is string => typeof value === "string" && prefixPattern.test(value);

function mergeNumbering(input: unknown): CardNumbering {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  // Legacy defaultProjectMode / projectModes / inboxStyle fields are ignored.
  return {
    prefix: validPrefix(raw.prefix) ? raw.prefix.toLowerCase() : format.defaults.prefix,
    acceptedPrefixes: Array.isArray(raw.acceptedPrefixes)
      ? raw.acceptedPrefixes.filter(validPrefix).map(prefix => prefix.toLowerCase())
      : [...format.defaults.acceptedPrefixes],
    allowInitZero: typeof raw.allowInitZero === "boolean" ? raw.allowInitZero : format.defaults.allowInitZero,
  };
}

export function cardCodePattern(numbering: CardNumbering = DEFAULT_CARD_POLICY.numbering): RegExp {
  return new RegExp("^(?:" + [numbering.prefix, ...numbering.acceptedPrefixes].join("|") + ")-" + format.bodyPattern + "$", "i");
}

export function codeFromCardPath(path: string, pattern = cardCodePattern()): string | undefined {
  const filename = path.split(/[\\/]/).at(-1) ?? "";
  const code = filename.replace(/\.md$/i, "").split("_", 1)[0] ?? "";
  return pattern.test(code) ? code.toLowerCase() : undefined;
}

export interface CardPolicy {
  numbering: CardNumbering;
  version: number;
  mode: "enforce" | "warn" | "off";
  trivial: {
    enabled: boolean;
    maxFiles: number;
    maxLines: number;
    disallowPatterns: string[];
  };
  preferContinuation: {
    enabled: boolean;
    recentWindowHours: number;
    sameWorkspaceOnly: boolean;
  };
  requireCard: {
    pathGlobs: string[];
    minFiles: number;
    requireOnTestOrCrossAgent: boolean;
  };
  exemptGlobs: string[];
}

export const DEFAULT_CARD_POLICY: CardPolicy = {
  version: 1,
  numbering: mergeNumbering(format.defaults),
  mode: "enforce",
  trivial: {
    enabled: true,
    maxFiles: 1,
    maxLines: 15,
    disallowPatterns: ["src/**", "test/**", ".agentdeck/**", "package.json", "tsconfig.json"],
  },
  preferContinuation: {
    enabled: true,
    recentWindowHours: 48,
    sameWorkspaceOnly: true,
  },
  requireCard: {
    pathGlobs: ["src/**", "test/**", ".agentdeck/**"],
    minFiles: 2,
    requireOnTestOrCrossAgent: true,
  },
  exemptGlobs: [".agentdeck/state/**", "**/*.local.json"],
};

export interface VaultCardSummary {
  code: string;
  taskId?: string;
  adType: CardKind;
  parent?: string;
  project?: string;
  title: string;
  status: string;
  reviewStatus?: string;
  workspace?: string;
  updatedAt?: string;
  aliases: string[];
  legacyPaths: string[];
  relativePath: string;
  source: "python" | "agentdeck";
}

export interface ClaimPolicyDecision {
  allowed: boolean;
  reason: "task_bound" | "policy_off" | "exempt" | "trivial" | "trivial_disallowed" | "card_required";
  details: string;
}

function normalizeRel(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

/** Compile a project-relative glob into a RegExp, supporting recursive globstars at root or nested depth. */
export function policyGlobToRegExp(pattern: string): RegExp {
  const clean = normalizeRel(pattern);
  let expression = "^";
  for (let index = 0; index < clean.length; index += 1) {
    const ch = clean[index] ?? "";
    if (ch === "*") {
      if (clean[index + 1] === "*") {
        if (clean[index + 2] === "/") {
          expression += "(?:.*/)?";
          index += 2;
        } else {
          expression += ".*";
          index += 1;
        }
      } else {
        expression += "[^/]*";
      }
    } else if (ch === "?") {
      expression += "[^/]";
    } else if (ch === "[") {
      const end = clean.indexOf("]", index + 1);
      if (end !== -1) {
        expression += clean.slice(index, end + 1);
        index = end;
      } else {
        expression += "\\[";
      }
    } else {
      expression += ch.replace(/[\\^$+?.()|{}]/g, "\\$&");
    }
  }
  return new RegExp(`${expression}$`, process.platform === "win32" ? "i" : "");
}

export function matchesPolicyGlob(patterns: string[], projectRelativePath: string): boolean {
  const clean = normalizeRel(projectRelativePath);
  if (!clean) return false;
  return patterns.some((pattern) => policyGlobToRegExp(pattern).test(clean));
}

function asStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function mergePolicy(raw: Record<string, unknown>): CardPolicy {
  const trivialRaw = (raw.trivial && typeof raw.trivial === "object" ? raw.trivial : {}) as Record<string, unknown>;
  const contRaw = (raw.preferContinuation && typeof raw.preferContinuation === "object" ? raw.preferContinuation : {}) as Record<string, unknown>;
  const reqRaw = (raw.requireCard && typeof raw.requireCard === "object" ? raw.requireCard : {}) as Record<string, unknown>;
  const mode = raw.mode === "enforce" || raw.mode === "warn" || raw.mode === "off"
    ? raw.mode
    : DEFAULT_CARD_POLICY.mode;

  return {
    version: typeof raw.version === "number" ? raw.version : DEFAULT_CARD_POLICY.version,
    mode,
    numbering: mergeNumbering(raw.numbering),
    trivial: {
      enabled: typeof trivialRaw.enabled === "boolean" ? trivialRaw.enabled : DEFAULT_CARD_POLICY.trivial.enabled,
      maxFiles: typeof trivialRaw.maxFiles === "number" && trivialRaw.maxFiles >= 0 ? trivialRaw.maxFiles : DEFAULT_CARD_POLICY.trivial.maxFiles,
      maxLines: typeof trivialRaw.maxLines === "number" && trivialRaw.maxLines >= 0 ? trivialRaw.maxLines : DEFAULT_CARD_POLICY.trivial.maxLines,
      disallowPatterns: asStringArray(trivialRaw.disallowPatterns, DEFAULT_CARD_POLICY.trivial.disallowPatterns),
    },
    preferContinuation: {
      enabled: typeof contRaw.enabled === "boolean" ? contRaw.enabled : DEFAULT_CARD_POLICY.preferContinuation.enabled,
      recentWindowHours:
        typeof contRaw.recentWindowHours === "number" && contRaw.recentWindowHours >= 0
          ? contRaw.recentWindowHours
          : DEFAULT_CARD_POLICY.preferContinuation.recentWindowHours,
      sameWorkspaceOnly:
        typeof contRaw.sameWorkspaceOnly === "boolean"
          ? contRaw.sameWorkspaceOnly
          : DEFAULT_CARD_POLICY.preferContinuation.sameWorkspaceOnly,
    },
    requireCard: {
      pathGlobs: asStringArray(reqRaw.pathGlobs, DEFAULT_CARD_POLICY.requireCard.pathGlobs),
      minFiles: typeof reqRaw.minFiles === "number" && reqRaw.minFiles >= 1 ? reqRaw.minFiles : DEFAULT_CARD_POLICY.requireCard.minFiles,
      requireOnTestOrCrossAgent:
        typeof reqRaw.requireOnTestOrCrossAgent === "boolean"
          ? reqRaw.requireOnTestOrCrossAgent
          : DEFAULT_CARD_POLICY.requireCard.requireOnTestOrCrossAgent,
    },
    exemptGlobs: asStringArray(raw.exemptGlobs, DEFAULT_CARD_POLICY.exemptGlobs),
  };
}

export function loadCardPolicy(projectRoot: string, sourceRoot?: string, stateDir = process.env.AGENTDECK_STATE_DIR): CardPolicy {
  const candidates = [
    ...(stateDir ? [join(resolve(stateDir), "card-policy.json")] : []),
    ...(sourceRoot && resolve(sourceRoot) !== resolve(projectRoot)
      ? [join(resolve(sourceRoot), CARD_POLICY_PATH)]
      : []),
    join(resolve(projectRoot), CARD_POLICY_PATH),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8").replace(/^\uFEFF/, "")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return mergePolicy(parsed as Record<string, unknown>);
      }
    } catch {
      // Fall back to default policy if the JSON is malformed.
    }
  }
  return {
    ...DEFAULT_CARD_POLICY,
    numbering: mergeNumbering(format.defaults),
    trivial: { ...DEFAULT_CARD_POLICY.trivial, disallowPatterns: [...DEFAULT_CARD_POLICY.trivial.disallowPatterns] },
    preferContinuation: { ...DEFAULT_CARD_POLICY.preferContinuation },
    requireCard: { ...DEFAULT_CARD_POLICY.requireCard, pathGlobs: [...DEFAULT_CARD_POLICY.requireCard.pathGlobs] },
    exemptGlobs: [...DEFAULT_CARD_POLICY.exemptGlobs],
  };
}

function parseCardFrontmatter(content: string): Record<string, unknown> {
  const match = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(content);
  if (!match) return {};
  const result: Record<string, unknown> = {};
  let currentKey: string | null = null;
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([\w-]+):[ \t]*(.*)$/.exec(line);
    if (kv) {
      currentKey = kv[1]!;
      const rawVal = kv[2]!.trim();
      if (rawVal.startsWith('"') || rawVal.startsWith("[")) {
        try {
          result[currentKey] = JSON.parse(rawVal);
        } catch {
          const unquote = (value: string) => value.trim().replace(/^["']|["']$/g, "");
          result[currentKey] = rawVal.startsWith("[") && rawVal.endsWith("]")
            ? rawVal.slice(1,-1).split(",").map(unquote).filter(Boolean) : unquote(rawVal);
        }
      } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
        result[currentKey] = rawVal.slice(1, -1).replaceAll("''", "'");
      } else {
        result[currentKey] = rawVal;
      }
    } else if (currentKey && /^\s*-\s+/.test(line)) {
      const item = line.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, "");
      const prev = result[currentKey];
      if (Array.isArray(prev)) prev.push(item);
      else result[currentKey] = [item];
    } else {
      currentKey = null;
    }
  }
  return result;
}

function walkMarkdownCards(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdownCards(full, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
  }
}

export function listVaultCards(vaultRoot: string, stateDir?: string): VaultCardSummary[] {
  const codePattern = cardCodePattern(loadCardPolicy(vaultRoot, undefined, stateDir).numbering);
  const files: string[] = [];
  for (const folder of cardFolders) {
    walkMarkdownCards(join(vaultRoot, folder), files);
  }
  const cards: VaultCardSummary[] = [];
  const buffer = Buffer.allocUnsafe(4096);
  for (const file of files) {
    let head = "";
    try {
      const fd = openSync(file, "r");
      try {
        const n = readSync(fd, buffer, 0, buffer.length, null);
        head = buffer.toString("utf8", 0, n);
        if (!/\r?\n---\r?\n/.test(head)) {
          head = Buffer.concat([buffer.subarray(0,n), readFileSync(fd)]).toString("utf8");
        }
      } finally { closeSync(fd); }
    } catch {
      continue;
    }
    const fm = parseCardFrontmatter(head);
    const rawCode = typeof fm.code === "string" && fm.code.trim()
      ? fm.code.trim()
      : codeFromCardPath(file, codePattern) ?? "";
    const adType = cardKind(fm.ad_type);
    if (adType === "task" && !rawCode && typeof fm.task_id !== "string") continue;
    const relativePath = normalizeRel(relative(vaultRoot, file));
    const project = typeof fm.project === "string" && fm.project.trim()
      ? fm.project.trim()
      : Object.values(deckLabels).some(labels => relativePath.startsWith(labels.projects + "/"))
        ? relativePath.split("/")[1]
        : undefined;
    const aliases = Array.isArray(fm.aliases)
      ? fm.aliases.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : typeof fm.aliases === "string" && fm.aliases.trim()
        ? [fm.aliases.trim()]
        : [];
    cards.push({
      code: rawCode.toLowerCase(),
      parent: typeof fm.parent === 'string' ? fm.parent : undefined,
      adType,
      project,
      taskId: typeof fm.task_id === "string" && fm.task_id.trim() ? fm.task_id.trim() : undefined,
      title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : basename(file, ".md"),
      status: typeof fm.status === "string" && fm.status.trim() ? fm.status.trim().toLowerCase() : "open",
      reviewStatus: typeof fm.review_status === "string" ? fm.review_status : undefined,
      workspace: typeof fm.workspace === "string" && fm.workspace.trim() ? fm.workspace.trim() : undefined,
      updatedAt: typeof fm.updated_at === "string" && fm.updated_at.trim() ? fm.updated_at.trim() : undefined,
      aliases: aliases.map((a) => a.toLowerCase()),
      legacyPaths: [fm.legacy_path, fm.legacy_paths, fm.initial_card]
        .flat()
        .filter((value): value is string => typeof value === "string" && Boolean(value.trim())),
      relativePath,
      source: fm.source === "agentdeck" ? "agentdeck" : "python",
    });
  }
  return cards;
}

export function findVaultCard(vaultRoot: string, reference: string, stateDir?: string): VaultCardSummary | undefined {
  return matchVaultCard(listVaultCards(vaultRoot, stateDir), reference, vaultRoot);
}

export function matchVaultCard(cards: VaultCardSummary[], reference: string, vaultRoot?: string): VaultCardSummary | undefined {
  const needle = reference.trim().replace(/^\[\[|\]\]$/g, "").split("|", 1)[0]!;
  if (!needle) return undefined;
  const lower = needle.toLowerCase();
  const normalizedPath = normalizeRel(vaultRoot && isAbsolute(needle) ? relative(vaultRoot, needle) : needle)
    .replace(/\.md$/i, "").toLowerCase();
  const matches = cards.filter(card =>
    card.code === lower || card.taskId?.toLowerCase() === lower || card.aliases.includes(lower) ||
    [card.relativePath, ...card.legacyPaths].some(value => {
      const path = normalizeRel(value).replace(/\.md$/i, "").toLowerCase();
      return path === normalizedPath || (!normalizedPath.includes("/") && basename(path) === normalizedPath);
    }),
  );
  if (matches.length > 1) throw new Error("Ambiguous task reference: " + reference);
  return matches[0];
}

export function coordinatorExecutionError(reference: string, operation: string): string {
  return "Coordinator card \"" + reference + "\" cannot " + operation + ". Use an execution task card.";
}

export function assertExecutionCard(vault: string | undefined, reference: string, operation: string, stateDir?: string): void {
  const card = vault ? findVaultCard(vault, reference, stateDir) : undefined;
  if (card && isCoordinatorCardKind(card.adType)) {
    throw new Error(coordinatorExecutionError(card.code || card.relativePath, operation));
  }
}

export function sameWorkspace(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return true;
  const a = resolve(left).replaceAll("\\", "/").replace(/\/+$/, "");
  const b = resolve(right).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return 0;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export interface SuggestedCard {
  ref: string;
  title: string;
  status: string;
  active: boolean;
  source: "agentdeck" | "python";
  updatedAt: string;
}

export function latestReviews(db: DatabaseSync) {
  const latestReviewByTask = new Map<string, string>();
  try {
    const reviewRows = db
      .prepare(`
        SELECT r.task_id, r.status
        FROM task_reviews r
        JOIN (
          SELECT task_id, MAX(delivery_round) AS max_round
          FROM task_reviews
          GROUP BY task_id
        ) latest ON latest.task_id = r.task_id AND latest.max_round = r.delivery_round
      `)
      .all() as Array<{ task_id: string; status: string }>;
    for (const row of reviewRows) latestReviewByTask.set(row.task_id, row.status);
  } catch {
    // Best-effort review lookup.
  }

  return latestReviewByTask;
}

export function listSuggestedCards(
  database: DatabaseSync,
  projectRoot: string,
  sourceRoot: string | undefined,
  recentWindowHours: number,
  sameWorkspaceOnly = true,
  vaultRoot?: string,
): SuggestedCard[] {
  const cutoffMs = Date.now() - recentWindowHours * 3600 * 1000;
  const targetWorkspace = sourceRoot ?? projectRoot;
  const suggestions = new Map<string, SuggestedCard>();
  const reviews = latestReviews(database);

  try {
    const rows = database
      .prepare(
        `SELECT id, title, prompt, status, source_root, updated_at
         FROM tasks
         WHERE status <> 'cancelled'
         ORDER BY updated_at DESC
         LIMIT 25`,
      )
      .all() as Array<{
        id: string;
        title: string | null;
        prompt: string;
        status: string;
        source_root: string | null;
        updated_at: string;
      }>;
    for (const row of rows) {
      if (sameWorkspaceOnly && row.source_root && !sameWorkspace(row.source_root, targetWorkspace)) continue;
      const state = lifecycle({ status: row.status, reviewStatus: reviews.get(row.id) });
      if (state.group === "deferred") continue;
      const active = state.current;
      const updatedMs = parseTimestampMs(row.updated_at);
      if (!active && updatedMs < cutoffMs) continue;
      suggestions.set(row.id, {
        ref: row.id,
        title: (row.title ?? row.prompt).split(/\r?\n/)[0]!.slice(0, 60),
        status: row.status,
        active,
        source: "agentdeck",
        updatedAt: row.updated_at,
      });
    }
  } catch {
    // Database might lack tasks table in synthetic fixtures.
  }

  if (vaultRoot && existsSync(vaultRoot)) {
    for (const card of listVaultCards(vaultRoot)) {
      const state = lifecycle({ ...card, reviewStatus: card.reviewStatus ?? reviews.get(card.taskId ?? "") });
      if (card.adType !== "task" || card.status === "cancelled" || state.group === "deferred") {
        if (card.taskId) suggestions.delete(card.taskId);
        continue;
      }
      if (sameWorkspaceOnly && card.workspace && !sameWorkspace(card.workspace, targetWorkspace)) continue;
      const active = state.current;
      const updatedMs = parseTimestampMs(card.updatedAt);
      if (!active && updatedMs < cutoffMs) {
        if (card.taskId) suggestions.delete(card.taskId);
        continue;
      }
      const ref = card.code || card.taskId || card.relativePath;
      if (card.taskId && suggestions.has(card.taskId)) {
        const existing = suggestions.get(card.taskId)!;
        if (card.code) existing.ref = card.code;
        existing.active = active;
        existing.status = card.status;
        continue;
      }
      suggestions.set(ref, {
        ref,
        title: card.title.slice(0, 60),
        status: card.status,
        active,
        source: card.source,
        updatedAt: card.updatedAt ?? "",
      });
    }
  }

  return [...suggestions.values()]
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    })
    .slice(0, 5);
}

export function evaluateClaimPolicy(
  policy: CardPolicy,
  paths: string[],
  options: { trivial?: boolean; taskBound: boolean },
): ClaimPolicyDecision {
  const normalized = paths.map(normalizeRel).filter(Boolean);
  if (options.taskBound) {
    return { allowed: true, reason: "task_bound", details: "Bound to an active task/card." };
  }
  if (policy.mode === "off") {
    return { allowed: true, reason: "policy_off", details: "Card policy enforcement is disabled." };
  }
  const nonExempt = normalized.filter((item) => !matchesPolicyGlob(policy.exemptGlobs, item));
  if (nonExempt.length === 0) {
    return { allowed: true, reason: "exempt", details: "All claimed paths match exemptGlobs." };
  }
  if (options.trivial) {
    if (!policy.trivial.enabled) {
      return {
        allowed: false,
        reason: "trivial_disallowed",
        details: "Trivial exemption is disabled by .agentdeck/state/card-policy.json.",
      };
    }
    if (nonExempt.length > policy.trivial.maxFiles) {
      return {
        allowed: false,
        reason: "trivial_disallowed",
        details: `trivial: true allows at most ${policy.trivial.maxFiles} non-exempt file(s), got ${nonExempt.length}.`,
      };
    }
    const disallowed = nonExempt.find(
      (item) =>
        matchesPolicyGlob(policy.trivial.disallowPatterns, item) ||
        matchesPolicyGlob(policy.requireCard.pathGlobs, item),
    );
    if (disallowed) {
      return {
        allowed: false,
        reason: "trivial_disallowed",
        details: `Path "${disallowed}" requires a task card and cannot use trivial: true.`,
      };
    }
    return { allowed: true, reason: "trivial", details: "Allowed as a trivial single-file non-core edit." };
  }
  return {
    allowed: false,
    reason: "card_required",
    details: `Claiming ${nonExempt.join(", ")} requires an active taskId/taskRef (or trivial: true for minor non-core edits).`,
  };
}
