import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { openReadOnlyDatabase } from "./database.js";
import { findTaskCard, taskVault } from "./task-codes.js";
import { collectRollbackScopeFiles, rollbackFilePath, rollbackRoot, type RollbackAnchor } from "./worktrees.js";
import { pathInScope } from "./scope.js";

export interface RollbackOptions {
  ref: string;
  projectRoot?: string;
  obsidianDir?: string;
  stateDir?: string;
  round?: number;
  apply?: boolean;
  pruneNew?: boolean;
}

export interface FsAnchorFileEntry {
  path: string;
  sha256: string;
  size: number;
  mtime_ms: number;
  backup_path?: string;
}

export interface FsAnchorManifest {
  anchor_id: string;
  created_at: string;
  source_root: string;
  complete?: boolean;
  truncated?: boolean;
  files: FsAnchorFileEntry[];
  scope?: string[];
}

export interface RollbackDiffItem {
  path: string;
  status: "modified" | "deleted" | "new" | "unchanged";
  restorable: boolean;
}

export interface RollbackResult {
  ok: boolean;
  mode: "dry-run" | "apply";
  ref: string;
  task_id: string;
  code?: string;
  anchor_id: string;
  kind: "git" | "fs";
  round: number;
  source_root: string;
  current_branch?: string;
  current_head?: string;
  base_commit?: string;
  patch_path?: string;
  patch_valid?: boolean;
  safety_backup_path?: string;
  restored_files: string[];
  pruned_files: string[];
  retained_new_files: string[];
  diffs: RollbackDiffItem[];
  warnings: string[];
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function resolveAnchorPath(projectRoot: string, rawPath: string): string {
  return isAbsolute(rawPath) ? rawPath : resolve(projectRoot, rawPath);
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", ["-c", "core.longpaths=true", "-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
    stderr: (res.stderr || res.error?.message || "").trimEnd(),
  };
}

function resolveTaskIdAndCode(
  ref: string,
  projectRoot: string,
  obsidianDir: string,
  stateDir?: string,
): { taskId?: string; code?: string } {
  const card = findTaskCard(obsidianDir, ref, undefined, stateDir);
  if (card?.task_id) {
    return { taskId: card.task_id, code: card.code };
  }
  const db = openReadOnlyDatabase(projectRoot, stateDir);
  if (db) {
    try {
      const row = db
        .prepare("SELECT id, mirror_path FROM tasks WHERE id = ? OR mirror_path = ? LIMIT 1")
        .get(ref, ref) as { id: string; mirror_path: string | null } | undefined;
      if (row) {
        return { taskId: row.id, code: card?.code };
      }
    } finally {
      db.close();
    }
  }
  return { taskId: card?.task_id ?? (ref.trim() || undefined), code: card?.code };
}

export function locateRollbackAnchor(options: {
  ref: string;
  projectRoot: string;
  obsidianDir?: string;
  stateDir?: string;
  round?: number;
}): { taskId: string; code?: string; anchor: RollbackAnchor } {
  const obsidianDir = options.obsidianDir ?? taskVault(options.projectRoot) ?? options.projectRoot;
  const { taskId, code } = resolveTaskIdAndCode(
    options.ref,
    options.projectRoot,
    obsidianDir,
    options.stateDir,
  );
  if (!taskId || !/^[A-Za-z0-9_.-]+$/.test(taskId) || taskId === "." || taskId === "..") {
    throw new Error(`Unable to resolve task for "${options.ref}".`);
  }

  const candidates: RollbackAnchor[] = [];
  const rawTaskDir = join(options.projectRoot, ".agentdeck", "raw", "by-id", taskId);
  if (existsSync(rawTaskDir)) {
    const runFiles = readdirSync(rawTaskDir).filter(
      (name) => name.endsWith(".run.json") || name.endsWith("_rollback-anchor.json"),
    );
    for (const file of runFiles) {
      try {
        const parsed = JSON.parse(readFileSync(join(rawTaskDir, file), "utf8")) as
          & { rollback_anchor?: RollbackAnchor }
          & Partial<RollbackAnchor>;
        if (file.endsWith("_rollback-anchor.json")) {
          if (parsed.anchor_id && parsed.kind) candidates.push(parsed as RollbackAnchor);
        } else if (parsed.rollback_anchor && typeof parsed.rollback_anchor === "object") {
          candidates.push(parsed.rollback_anchor);
        }
      } catch {
        // Ignore malformed anchor files.
      }
    }
  }

  const db = openReadOnlyDatabase(options.projectRoot, options.stateDir);
  if (db) {
    try {
      const row = db
        .prepare("SELECT anchor_json FROM tasks WHERE id = ?")
        .get(taskId) as { anchor_json: string | null } | undefined;
      if (row?.anchor_json) {
        try {
          const parsed = JSON.parse(row.anchor_json) as RollbackAnchor;
          if (parsed && typeof parsed === "object" && parsed.anchor_id) {
            candidates.push(parsed);
          }
        } catch {
          // Ignore malformed anchor_json.
        }
      }
    } finally {
      db.close();
    }
  }

  const filtered = options.round !== undefined
    ? candidates.filter((c) => c.round === options.round)
    : candidates;
  if (filtered.length === 0) {
    throw new Error(
      `No rollback anchor found for "${options.ref}"${options.round !== undefined ? ` (round ${options.round})` : ""}.`,
    );
  }
  filtered.sort((a, b) => (b.round ?? 0) - (a.round ?? 0));
  // Same round may be recorded in several places; they are identical, keep the first.
  return { taskId, code, anchor: filtered[0]! };
}

type ResolvedRollbackOptions = RollbackOptions & { projectRoot: string };

const isRuntimePath = (path: string) => path === ".agentdeck" || path.startsWith(".agentdeck/");

function parseGitStatusPaths(status: string): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const paths = [entry.slice(3)];
    if (/[RC]/.test(code)) paths.push(entries[++i]!);
    (code === "??" ? untracked : tracked).push(...paths.filter(path => path && (code !== "??" || !isRuntimePath(path))));
  }
  return { tracked, untracked };
}

function gitOutput(root: string, args: string[]): string {
  const result = runGit(root, args);
  if (!result.ok) throw new Error("Git " + args[0] + " failed: " + result.stderr);
  return result.stdout;
}

function binaryDiff(root: string, revision: string, cached = false): Buffer {
  const args = ["diff", ...(cached ? ["--cached"] : []), "--binary", "--full-index", "--no-ext-diff", "--no-textconv", revision, "--"];
  const result = spawnSync("git", ["-c", "core.longpaths=true", "-C", root, ...args], { windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("Cannot back up Git changes: " + (result.error?.message ?? result.stderr?.toString()));
  return result.stdout;
}

function verifiedCopy(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  if (sha256File(src) !== sha256File(dst)) throw new Error("Could not verify recovery backup for " + src);
}

function pathOverlaps(a: string, b: string): boolean {
  if (process.platform === "win32") [a, b] = [a.toLowerCase(), b.toLowerCase()];
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function executeGitRollback(
  taskId: string,
  code: string | undefined,
  anchor: RollbackAnchor,
  options: ResolvedRollbackOptions,
): RollbackResult {
  const apply = Boolean(options.apply);
  const pruneNew = Boolean(options.pruneNew);
  const warnings: string[] = [];
  const sourceRoot = anchor.source_root;
  if (!existsSync(sourceRoot)) {
    throw new Error(
      anchor.is_worktree
        ? `Anchor worktree no longer exists: "${sourceRoot}" (task worktrees are removed once the task finishes; recover from the task branch instead).`
        : `Anchor source_root does not exist: "${sourceRoot}".`,
    );
  }
  const inside = runGit(sourceRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    throw new Error(`Anchor source_root is not a Git repository: "${sourceRoot}".`);
  }

  const currentHead = gitOutput(sourceRoot, ["rev-parse", "--verify", "HEAD"]).trim();
  const base = anchor.base_commit
    ? gitOutput(sourceRoot, ["rev-parse", "--verify", "--end-of-options", anchor.base_commit + "^{commit}"]).trim()
    : currentHead;
  const currentBranch = gitOutput(sourceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (anchor.base_commit && currentHead && currentHead !== anchor.base_commit) {
    warnings.push(
      `Current HEAD (${currentHead.slice(0, 8)}) differs from anchor base_commit (${anchor.base_commit.slice(0, 8)}).`,
    );
  }

  let absPatchPath: string | undefined;
  let patchValid: boolean | undefined;
  if (anchor.patch_path) {
    absPatchPath = resolveAnchorPath(options.projectRoot, anchor.patch_path);
    if (!existsSync(absPatchPath)) {
      patchValid = false;
      warnings.push(`Pre-write patch file is missing: "${anchor.patch_path}".`);
    } else {
      const content = readFileSync(absPatchPath, "utf8");
      patchValid = content.trim().length > 0;
      if (!patchValid) {
        warnings.push(`Pre-write patch file is empty: "${anchor.patch_path}".`);
      }
    }
  }

  const status = gitOutput(sourceRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const { tracked, untracked } = parseGitStatusPaths(status);
  const baseDiff = gitOutput(sourceRoot, ["diff", "--name-only", "-z", "--no-renames", base, "--"])
    .split("\0").filter(Boolean);
  const committed = gitOutput(sourceRoot, ["diff", "--name-only", "-z", "--no-renames", base, currentHead, "--"])
    .split("\0").filter(Boolean);
  const changedTracked = [...new Set([...tracked, ...baseDiff, ...committed])].sort();
  const legacy = anchor.git_status_format !== "porcelain-z";
  const legacyUntracked = legacy ? (anchor.git_status ?? "").split(/\r?\n/)
    .filter(line => line.startsWith("?? ")).map(line => line.slice(3)) : [];
  const legacyAmbiguous = legacyUntracked.some(path => path.startsWith('"'));
  const baselineUntracked = new Set(legacy ? legacyUntracked : parseGitStatusPaths(anchor.git_status ?? "").untracked);
  const newUntracked = untracked.filter(path => !baselineUntracked.has(path) &&
    !legacyUntracked.some(dir => dir.endsWith("/") && path.startsWith(dir)));
  const canPrune = pruneNew && !legacyAmbiguous;
  if (pruneNew && !canPrune) {
    const message = "Cannot prune untracked files from an anchor with ambiguously quoted legacy paths.";
    if (apply) throw new Error(message);
    warnings.push(message);
  }

  const diffs: RollbackDiffItem[] = [
    ...changedTracked.map((p) => ({ path: p, status: "modified" as const, restorable: true })),
    ...newUntracked.map((p) => ({ path: p, status: "new" as const, restorable: canPrune })),
  ];

  if (!apply) {
    return {
      ok: true,
      mode: "dry-run",
      ref: options.ref,
      task_id: taskId,
      code,
      anchor_id: anchor.anchor_id,
      kind: "git",
      round: anchor.round,
      source_root: sourceRoot,
      current_branch: currentBranch,
      current_head: currentHead,
      base_commit: anchor.base_commit,
      patch_path: anchor.patch_path,
      patch_valid: patchValid,
      restored_files: [],
      pruned_files: [],
      retained_new_files: newUntracked,
      diffs,
      warnings,
    };
  }

  if (absPatchPath && !patchValid) throw new Error("Rollback requires the original pre-write patch.");
  const canonicalRoot = rollbackRoot(sourceRoot);
  if (gitOutput(sourceRoot, ["ls-files", "--unmerged", "-z"])) {
    throw new Error("Resolve unmerged index entries before applying rollback.");
  }
  // Reset can remove untracked or ignored entries that obstruct files restored from the base commit.
  const restoredAtBase = gitOutput(sourceRoot, ["diff", "--name-only", "-z", "--no-renames",
    "--diff-filter=AMT", currentHead, base, "--"]).split("\0").filter(Boolean);
  const currentDeletes = gitOutput(sourceRoot, ["diff", "--name-only", "-z", "--no-renames",
    "--diff-filter=D", base, "--"]).split("\0").filter(Boolean);
  const resetPaths = [...new Set([...restoredAtBase, ...currentDeletes])];
  if (resetPaths.length > 0) {
    const ignored = gitOutput(sourceRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])
      .split("\0").filter(Boolean);
    const rawUntracked = status.split("\0").filter(entry => entry.startsWith("?? ")).map(entry => entry.slice(3));
    const collision = [...rawUntracked, ...ignored].find(path => resetPaths.some(target => pathOverlaps(path, target)));
    if (collision) throw new Error("Rollback would overwrite an untracked or ignored path: " + collision);
  }
  const rawTaskPath = ".agentdeck/raw/by-id/" + taskId;
  const rawTaskDir = rollbackFilePath(rollbackRoot(options.projectRoot), rawTaskPath);
  mkdirSync(rawTaskDir, { recursive: true });
  const backupId = randomUUID();
  const backupDir = join(rawTaskDir, "pre-rollback-" + backupId);
  mkdirSync(backupDir);
  const backupRef = "refs/agentdeck/rollback/" + backupId;
  const worktreePatch = binaryDiff(sourceRoot, currentHead);
  const indexPatch = binaryDiff(sourceRoot, currentHead, true);
  for (const [name, patch] of [["worktree.patch", worktreePatch], ["index.patch", indexPatch]] as const) {
    const path = join(backupDir, name);
    writeFileSync(path, patch, { flag: "wx" });
    if (!readFileSync(path).equals(patch)) throw new Error("Could not verify Git recovery patch " + path);
  }
  if (canPrune) {
    for (const rel of newUntracked) {
      const src = rollbackFilePath(canonicalRoot, rel);
      if (!statSync(src).isFile()) throw new Error("Cannot back up non-file " + rel);
      verifiedCopy(src, join(backupDir, "untracked", rel));
    }
  }
  gitOutput(sourceRoot, ["update-ref", backupRef, currentHead]);
  if (gitOutput(sourceRoot, ["rev-parse", "--verify", backupRef]).trim() !== currentHead) {
    throw new Error("Could not verify the pre-rollback Git recovery ref.");
  }
  writeFileSync(join(backupDir, "recovery.json"), JSON.stringify({ head: currentHead, ref: backupRef, branch: currentBranch }) + "\n");
  const safetyBackupPath = relative(options.projectRoot, backupDir).replaceAll("\\", "/");

  if (gitOutput(sourceRoot, ["rev-parse", "--verify", "HEAD"]).trim() !== currentHead ||
      !binaryDiff(sourceRoot, currentHead).equals(worktreePatch) ||
      !binaryDiff(sourceRoot, currentHead, true).equals(indexPatch)) {
    throw new Error("Git state changed while the backup was being prepared. Retry after edits stop.");
  }

  let recovered = true;
  if (currentHead !== base || changedTracked.length > 0) {
    const reset = runGit(sourceRoot, ["reset", "--hard", base]);
    if (!reset.ok) {
      warnings.push("Git reset failed after creating the recovery backup: " + reset.stderr);
      recovered = false;
    }
  }
  if (recovered && absPatchPath && patchValid) {
    const applied = runGit(sourceRoot, ["apply", "--whitespace=nowarn", absPatchPath]);
    if (!applied.ok) {
      recovered = false;
      warnings.push("Failed to re-apply the pre-write patch. Rollback is partial: " + applied.stderr);
    }
  }

  const trackedRecovered = recovered;
  const prunedFiles: string[] = [];
  const retainedNewFiles: string[] = [];
  for (const rel of newUntracked) {
    if (canPrune && recovered) {
      const target = rollbackFilePath(canonicalRoot, rel);
      if (existsSync(target)) {
        if (sha256File(target) !== sha256File(join(backupDir, "untracked", rel))) {
          warnings.push("Changed during rollback and kept: " + rel);
          retainedNewFiles.push(rel);
          recovered = false;
        } else {
          rmSync(target, { force: true });
          prunedFiles.push(rel);
        }
      }
    } else {
      retainedNewFiles.push(rel);
    }
  }

  return {
    ok: recovered,
    mode: "apply",
    ref: options.ref,
    task_id: taskId,
    code,
    anchor_id: anchor.anchor_id,
    kind: "git",
    round: anchor.round,
    source_root: sourceRoot,
    current_branch: currentBranch,
    current_head: currentHead,
    base_commit: anchor.base_commit,
    patch_path: anchor.patch_path,
    patch_valid: patchValid,
    safety_backup_path: safetyBackupPath,
    restored_files: trackedRecovered ? changedTracked : [],
    pruned_files: prunedFiles,
    retained_new_files: retainedNewFiles,
    diffs,
    warnings,
  };
}

function executeFsRollback(
  taskId: string,
  code: string | undefined,
  anchor: RollbackAnchor,
  options: ResolvedRollbackOptions,
): RollbackResult {
  const apply = Boolean(options.apply);
  const pruneNew = Boolean(options.pruneNew);
  const warnings: string[] = [];
  if (!anchor.manifest_path) {
    throw new Error(`FS rollback anchor "${anchor.anchor_id}" is missing manifest_path.`);
  }
  const manifestAbs = resolveAnchorPath(options.projectRoot, anchor.manifest_path);
  if (!existsSync(manifestAbs)) {
    throw new Error(`FS anchor manifest not found: "${anchor.manifest_path}".`);
  }
  const manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as FsAnchorManifest;
  const sourceRoot = rollbackRoot(anchor.source_root);
  if (manifest.source_root && relative(sourceRoot, resolve(manifest.source_root))) {
    throw new Error("FS anchor manifest source root does not match the recorded anchor root.");
  }
  if (manifest.scope !== undefined && (!Array.isArray(manifest.scope) || manifest.scope.some(p => typeof p !== "string"))) {
    throw new Error("FS anchor manifest has an invalid scope.");
  }
  const baselineMap = new Map<string, FsAnchorFileEntry>();
  for (const entry of manifest.files ?? []) {
    baselineMap.set(entry.path, entry);
  }
  // Only a manifest that explicitly declares itself complete may drive --prune-new deletions.
  const manifestComplete = manifest.complete === true && manifest.truncated !== true && Boolean(manifest.scope?.length);
  if (pruneNew && !manifestComplete) {
    const message = `Refusing --prune-new: anchor "${anchor.anchor_id}" manifest is incomplete (truncated, empty scope or legacy format), so existing files could be mistaken for new ones.`;
    if (apply) throw new Error(message);
    warnings.push(message);
  }
  const pruneAllowed = pruneNew && manifestComplete;

  const diffs: RollbackDiffItem[] = [];
  const toRestore: FsAnchorFileEntry[] = [];
  for (const entry of manifest.files ?? []) {
    if (manifest.scope?.length && !pathInScope(manifest.scope, entry.path)) throw new Error("FS anchor file is outside its scope: " + entry.path);
    const absTarget = rollbackFilePath(sourceRoot, entry.path);
    const backup = entry.backup_path ? resolveAnchorPath(options.projectRoot, entry.backup_path) : undefined;
    const hasBackup = Boolean(backup && existsSync(backup) && sha256File(backup) === entry.sha256);
    if (!existsSync(absTarget)) {
      diffs.push({ path: entry.path, status: "deleted", restorable: hasBackup });
      if (hasBackup) toRestore.push(entry);
      else warnings.push(`Deleted file "${entry.path}" has no lightweight backup.`);
    } else {
      const currentSha = sha256File(absTarget);
      if (currentSha !== entry.sha256) {
        diffs.push({ path: entry.path, status: "modified", restorable: hasBackup });
        if (hasBackup) toRestore.push(entry);
        else warnings.push(`Modified file "${entry.path}" exceeds inline backup limit and has no backup.`);
      } else {
        diffs.push({ path: entry.path, status: "unchanged", restorable: true });
      }
    }
  }

  const { files: currentFiles } = collectRollbackScopeFiles(sourceRoot, manifest.scope ?? []);
  const newFiles = currentFiles.filter((p) => !baselineMap.has(p));
  for (const nf of newFiles) {
    diffs.push({ path: nf, status: "new", restorable: pruneAllowed });
  }

  if (!apply) {
    return {
      ok: true,
      mode: "dry-run",
      ref: options.ref,
      task_id: taskId,
      code,
      anchor_id: anchor.anchor_id,
      kind: "fs",
      round: anchor.round,
      source_root: sourceRoot,
      restored_files: [],
      pruned_files: [],
      retained_new_files: newFiles,
      diffs,
      warnings,
    };
  }

  const rawTaskDir = rollbackFilePath(rollbackRoot(options.projectRoot), ".agentdeck/raw/by-id/" + taskId);
  const stamp = randomUUID();
  const roundTag = `round-${String(anchor.round).padStart(2, "0")}`;
  const safetyDir = join(rawTaskDir, `${roundTag}_pre-rollback-${stamp}`);
  let backedUpAny = false;

  const backupCurrent = (relPath: string): void => {
    const src = rollbackFilePath(sourceRoot, relPath);
    if (!existsSync(src)) return;
    const dst = join(safetyDir, relPath);
    verifiedCopy(src, dst);
    backedUpAny = true;
  };

  const restoredFiles: string[] = [];
  for (const entry of toRestore) {
    backupCurrent(entry.path);
    const backupAbs = resolveAnchorPath(options.projectRoot, entry.backup_path!);
    const targetAbs = rollbackFilePath(sourceRoot, entry.path);
    mkdirSync(dirname(targetAbs), { recursive: true });
    copyFileSync(backupAbs, targetAbs);
    restoredFiles.push(entry.path);
  }

  const prunedFiles: string[] = [];
  const retainedNewFiles: string[] = [];
  for (const nf of newFiles) {
    if (pruneAllowed) {
      backupCurrent(nf);
      rmSync(rollbackFilePath(sourceRoot, nf), { force: true });
      prunedFiles.push(nf);
    } else {
      retainedNewFiles.push(nf);
    }
  }

  return {
    ok: true,
    mode: "apply",
    ref: options.ref,
    task_id: taskId,
    code,
    anchor_id: anchor.anchor_id,
    kind: "fs",
    round: anchor.round,
    source_root: sourceRoot,
    safety_backup_path: backedUpAny ? relative(options.projectRoot, safetyDir).replaceAll("\\", "/") : undefined,
    restored_files: restoredFiles,
    pruned_files: prunedFiles,
    retained_new_files: retainedNewFiles,
    diffs,
    warnings,
  };
}

export function runRollback(options: RollbackOptions): RollbackResult {
  const resolved = { ...options, projectRoot: resolve(options.projectRoot ?? process.env.AGENTDECK_HUB_ROOT ?? process.cwd()) };
  const { taskId, code, anchor } = locateRollbackAnchor(resolved);
  if (anchor.kind === "git") {
    return executeGitRollback(taskId, code, anchor, resolved);
  }
  return executeFsRollback(taskId, code, anchor, resolved);
}

export function formatRollbackReport(result: RollbackResult): string {
  const lines = [
    `Rollback (${result.mode}) for ${result.code ?? result.task_id}`,
    `  Anchor: ${result.anchor_id} (kind=${result.kind}, round=${result.round})`,
    `  Root:   ${result.source_root}`,
  ];
  if (result.base_commit) lines.push(`  Base:   ${result.base_commit}`);
  if (result.patch_path) lines.push(`  Patch:  ${result.patch_path} (valid=${String(result.patch_valid)})`);
  if (result.safety_backup_path) lines.push(`  Backup: ${result.safety_backup_path}`);

  const changed = result.diffs.filter((d) => d.status !== "unchanged");
  if (changed.length === 0) {
    lines.push("  Diffs:  (none)");
  } else {
    lines.push(`  Diffs (${changed.length}):`);
    for (const d of changed) {
      lines.push(`    - [${d.status}] ${d.path}${d.restorable ? "" : " (not restorable)"}`);
    }
  }
  if (result.restored_files.length > 0) {
    lines.push(`  Restored (${result.restored_files.length}): ${result.restored_files.join(", ")}`);
  }
  if (result.pruned_files.length > 0) {
    lines.push(`  Pruned (${result.pruned_files.length}): ${result.pruned_files.join(", ")}`);
  }
  if (result.retained_new_files.length > 0) {
    lines.push(`  Retained new files (${result.retained_new_files.length}): ${result.retained_new_files.join(", ")}`);
  }
  for (const w of result.warnings) {
    lines.push(`  Warning: ${w}`);
  }
  return lines.join("\n");
}
