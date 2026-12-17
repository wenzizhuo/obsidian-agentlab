import { cardCodePattern, codeFromCardPath } from "./card-policy.js";
import { cardFolders } from "./i18n.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  listSuggestedCards,
  loadCardPolicy,
  matchesPolicyGlob,
  type CardPolicy,
  type SuggestedCard,
} from "./card-policy.js";
import { scopedClaimsOverlap } from "./claims.js";
import { getAgentDeckPaths, openReadOnlyDatabase } from "./database.js";
import { taskVault } from "./task-codes.js";

export interface ChangedWorkspaceFile {
  path: string;
  status: string;
  untracked: boolean;
  linesChanged: number;
  coveredBy?: string;
  requiresCard: boolean;
  reasons: string[];
}

export interface AuditUntrackedResult {
  isGitRepo: boolean;
  workspaceRoot: string;
  projectRoot: string;
  policyMode: CardPolicy["mode"];
  totalChangedFiles: number;
  exemptFiles: string[];
  coveredFiles: ChangedWorkspaceFile[];
  uncoveredFiles: ChangedWorkspaceFile[];
  totalUncoveredLines: number;
  requiresCard: boolean;
  reasons: string[];
  suggestedCards: SuggestedCard[];
}

function isLikelyBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  return sample.includes(0);
}

function countUntrackedLines(filePath: string): number {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size === 0) return 0;
    const raw = readFileSync(filePath);
    if (isLikelyBinary(raw)) return 1;
    const text = raw.toString("utf8");
    const lines = text.split(/\r?\n/);
    return text.endsWith("\n") ? Math.max(1, lines.length - 1) : lines.length;
  } catch {
    return 0;
  }
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? "",
  };
}

function parseDiffNumstat(output: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 1 : Number(parts[0]) || 0;
    const deleted = parts[1] === "-" ? 1 : Number(parts[1]) || 0;
    const rawPath = parts.slice(2).join("\t").trim().replaceAll("\\", "/");
    const targetPath = rawPath.includes(" => ") ? rawPath.split(" => ").at(-1)!.replace(/[{}]/g, "") : rawPath;
    counts.set(targetPath, (counts.get(targetPath) ?? 0) + added + deleted);
  }
  return counts;
}

interface ClaimEvidence {
  ref: string;
  path: string;
  sourceRoot?: string;
}

function loadClaimAndTaskEvidence(
  projectRoot: string,
  recentWindowHours: number,
  vaultRoot?: string,
): { evidence: ClaimEvidence[]; suggestedCards: SuggestedCard[] } {
  const paths = getAgentDeckPaths(projectRoot);
  if (!existsSync(paths.database)) {
    return { evidence: [], suggestedCards: [] };
  }
  const db = openReadOnlyDatabase(projectRoot);
  if (!db) return { evidence: [], suggestedCards: [] };
  try {
    const nowIso = new Date().toISOString();
    const cutoffIso = new Date(Date.now() - recentWindowHours * 3600 * 1000).toISOString();
    const evidence: ClaimEvidence[] = [];

    try {
      const activeRows = db
        .prepare(
          `SELECT c.path_pattern, c.task_id, c.card_ref, COALESCE(c.source_root, t.source_root) AS source_root
           FROM claims c
           LEFT JOIN tasks t ON t.id = c.task_id
           WHERE c.expires_at > ? AND (c.task_id IS NOT NULL OR c.card_ref IS NOT NULL)`,
        )
        .all(nowIso) as Array<{
          path_pattern: string;
          task_id: string | null;
          card_ref: string | null;
          source_root: string | null;
        }>;
      for (const row of activeRows) {
        const ref = row.card_ref ?? row.task_id;
        if (ref) evidence.push({ ref, path: row.path_pattern, sourceRoot: row.source_root ?? undefined });
      }
    } catch {
      // Fallback for pre-v15 databases lacking card_ref.
      const activeRows = db
        .prepare(
          `SELECT c.path_pattern, c.task_id, COALESCE(c.source_root, t.source_root) AS source_root
           FROM claims c
           LEFT JOIN tasks t ON t.id = c.task_id
           WHERE c.expires_at > ? AND c.task_id IS NOT NULL`,
        )
        .all(nowIso) as Array<{ path_pattern: string; task_id: string; source_root: string | null }>;
      for (const row of activeRows) {
        evidence.push({ ref: row.task_id, path: row.path_pattern, sourceRoot: row.source_root ?? undefined });
      }
    }

    try {
      const historyRows = db
        .prepare(
          `SELECT h.path_pattern, h.task_id, h.card_ref, COALESCE(h.source_root, t.source_root) AS source_root
           FROM claim_history h
           LEFT JOIN tasks t ON t.id = h.task_id
           WHERE h.ended_at >= ? AND (h.task_id IS NOT NULL OR h.card_ref IS NOT NULL)`,
        )
        .all(cutoffIso) as Array<{
          path_pattern: string;
          task_id: string | null;
          card_ref: string | null;
          source_root: string | null;
        }>;
      for (const row of historyRows) {
        const ref = row.card_ref ?? row.task_id;
        if (ref) evidence.push({ ref, path: row.path_pattern, sourceRoot: row.source_root ?? undefined });
      }
    } catch {
      // Ignore if claim_history lacks card_ref or doesn't exist.
    }

    const suggestedCards = listSuggestedCards(
      db,
      projectRoot,
      undefined,
      recentWindowHours,
      true,
      vaultRoot,
    );
    return { evidence, suggestedCards };
  } finally {
    db.close();
  }
}

export function auditUntrackedChanges(options: {
  projectRoot?: string;
  workspaceRoot?: string;
  obsidianDir?: string;
} = {}): AuditUntrackedResult {
  const workspaceRoot = resolve(options.workspaceRoot ?? options.projectRoot ?? process.cwd());
  const projectRoot = resolve(options.projectRoot ?? workspaceRoot);
  const vaultRoot = options.obsidianDir
    ? resolve(options.obsidianDir)
    : taskVault(projectRoot) ??
      (cardFolders.some(folder => existsSync(join(projectRoot, folder)))
        ? projectRoot
        : undefined);
  const policy = loadCardPolicy(projectRoot, workspaceRoot);

  const inside = runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      workspaceRoot,
      projectRoot,
      policyMode: policy.mode,
      totalChangedFiles: 0,
      exemptFiles: [],
      coveredFiles: [],
      uncoveredFiles: [],
      totalUncoveredLines: 0,
      requiresCard: false,
      reasons: ["Workspace is not a Git repository; skipping Git diff audit."],
      suggestedCards: [],
    };
  }

  const statusResult = runGit(workspaceRoot, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"]);
  const hasHead = runGit(workspaceRoot, ["rev-parse", "--verify", "HEAD"]).ok;
  const numstatUnstaged = runGit(workspaceRoot, ["-c", "core.quotepath=false", "diff", "--numstat"]);
  const numstatStaged = hasHead
    ? runGit(workspaceRoot, ["-c", "core.quotepath=false", "diff", "--cached", "--numstat"])
    : { ok: false, stdout: "" };
  const diffCounts = new Map<string, number>();
  for (const map of [parseDiffNumstat(numstatUnstaged.stdout), parseDiffNumstat(numstatStaged.stdout)]) {
    for (const [file, lines] of map) {
      diffCounts.set(file, (diffCounts.get(file) ?? 0) + lines);
    }
  }

  const { evidence, suggestedCards } = loadClaimAndTaskEvidence(
    projectRoot,
    policy.preferContinuation.recentWindowHours,
    vaultRoot,
  );

  const exemptFiles: string[] = [];
  const coveredFiles: ChangedWorkspaceFile[] = [];
  const uncoveredFiles: ChangedWorkspaceFile[] = [];

  const entries = statusResult.stdout.split("\0").filter(Boolean);
  for (let index = 0; index < entries.length; index += 1) {
    const rawLine = entries[index]!;
    if (rawLine.length < 4) continue;
    const statusCode = rawLine.slice(0, 2);
    let relPath = rawLine.slice(3).trim();
    if (statusCode.includes("R") || statusCode.includes("C")) {
      // With -z, rename/copy entries emit destination first and original path next.
      index += 1;
    }
    relPath = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!relPath) continue;

    if (
      matchesPolicyGlob(policy.exemptGlobs, relPath) ||
      cardFolders.includes(relPath.split("/")[0] ?? "") && /_.*\.md$/i.test(relPath) &&
      codeFromCardPath(relPath, cardCodePattern(loadCardPolicy(projectRoot).numbering))
    ) {
      exemptFiles.push(relPath);
      continue;
    }

    const untracked = statusCode === "??";
    const linesChanged = untracked
      ? countUntrackedLines(join(workspaceRoot, relPath))
      : (diffCounts.get(relPath) ?? 0);

    const match = evidence.find((entry) =>
      scopedClaimsOverlap(
        { path: relPath, sourceRoot: workspaceRoot },
        { path: entry.path, sourceRoot: entry.sourceRoot },
      ),
    );

    const fileReasons: string[] = [];
    if (matchesPolicyGlob(policy.requireCard.pathGlobs, relPath)) {
      fileReasons.push("matches requireCard.pathGlobs");
    }
    if (matchesPolicyGlob(policy.trivial.disallowPatterns, relPath)) {
      fileReasons.push("matches trivial.disallowPatterns");
    }

    const item: ChangedWorkspaceFile = {
      path: relPath,
      status: statusCode.trim() || "M",
      untracked,
      linesChanged,
      coveredBy: match?.ref,
      requiresCard: fileReasons.length > 0,
      reasons: fileReasons,
    };

    if (match) coveredFiles.push(item);
    else uncoveredFiles.push(item);
  }

  const totalUncoveredLines = uncoveredFiles.reduce((sum, item) => sum + item.linesChanged, 0);
  const reasons: string[] = [];
  if (uncoveredFiles.length > 0) {
    if (uncoveredFiles.some((item) => item.requiresCard)) {
      reasons.push("One or more uncovered files match core source/test paths.");
    }
    if (uncoveredFiles.length >= policy.requireCard.minFiles) {
      reasons.push(`Uncovered file count (${uncoveredFiles.length}) >= requireCard.minFiles (${policy.requireCard.minFiles}).`);
    }
    if (policy.trivial.enabled && totalUncoveredLines > policy.trivial.maxLines) {
      reasons.push(`Uncovered changed lines (${totalUncoveredLines}) > trivial.maxLines (${policy.trivial.maxLines}).`);
    }
    if (!policy.trivial.enabled) {
      reasons.push("Trivial exemption is disabled by policy.");
    }
  }

  return {
    isGitRepo: true,
    workspaceRoot,
    projectRoot,
    policyMode: policy.mode,
    totalChangedFiles: exemptFiles.length + coveredFiles.length + uncoveredFiles.length,
    exemptFiles,
    coveredFiles,
    uncoveredFiles,
    totalUncoveredLines,
    requiresCard: reasons.length > 0 && policy.mode !== "off",
    reasons,
    suggestedCards,
  };
}

export function formatAuditUntrackedReport(result: AuditUntrackedResult): string {
  if (!result.isGitRepo) {
    return `[agentdeck audit-untracked] ${result.reasons[0]}`;
  }
  if (result.uncoveredFiles.length === 0) {
    return `[agentdeck audit-untracked] OK: ${result.coveredFiles.length} covered change(s), ${result.exemptFiles.length} exempt file(s), 0 uncovered files.`;
  }
  if (!result.requiresCard) {
    return `[agentdeck audit-untracked] OK (trivial): ${result.uncoveredFiles.length} uncovered file(s), ${result.totalUncoveredLines} line(s) within trivial threshold.`;
  }

  const lines: string[] = [
    `[agentdeck audit-untracked] ALERT: ${result.uncoveredFiles.length} uncovered file(s) (${result.totalUncoveredLines} changed line(s)) without an active/recent card lease:`,
  ];
  for (const item of result.uncoveredFiles) {
    const tag = item.untracked ? "untracked ??" : item.status;
    const ruleNote = item.reasons.length > 0 ? ` [${item.reasons.join(", ")}]` : "";
    lines.push(`  - ${item.path} (${tag}, ${item.linesChanged} lines)${ruleNote}`);
  }
  lines.push(`Reasons: ${result.reasons.join(" ")}`);
  const active = result.suggestedCards.filter((card) => card.active);
  const recent = result.suggestedCards.filter((card) => !card.active);
  if (active.length > 0) {
    lines.push(
      `Bind an active card via claim(taskRef): ${active.map((c) => `${c.ref} "${c.title}"`).join("; ")}`,
    );
  }
  if (recent.length > 0) {
    lines.push(
      `Prefer continuing a recent card: ${recent.map((c) => `${c.ref} [${c.status}] "${c.title}"`).join("; ")}`,
    );
  }
  lines.push(
    `Or create a new card: python -B -X utf8 .agentdeck/agent_dispatch.py init --workspace "${result.workspaceRoot.replaceAll("\\", "/")}" --title "<title>" --agent <agent>`,
  );
  return lines.join("\n");
}
