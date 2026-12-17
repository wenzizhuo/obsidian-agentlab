import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { isAgentDeckContextPath, normalizeScope, pathInScope, scopeDirectories } from "./scope.js";

export interface TaskWorkspace {
  sourceRoot: string;
  worktreePath?: string;
  branchName?: string;
  baseCommit?: string;
}

export interface FinalizedWorkspace {
  resultCommit?: string;
  changedFiles: string[];
  deliveredFiles?: string[];
  unattributedFiles?: string[];
  /** Out-of-scope paths kept off the task branch (saved to the patch file). */
  blockedFiles: string[];
  cleanedUp: boolean;
}

function git(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean } = {},
): { stdout: string; status: number } {
  const result = spawnSync("git", ["-c", "core.longpaths=true", "-C", cwd, ...args], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  if (status !== 0 && !options.allowFailure) {
    throw new Error(
      `Git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim() || `exit ${status}`}`,
    );
  }
  return { stdout: result.stdout, status };
}

export function isGitWorktree(projectRoot: string): boolean {
  return (
    git(projectRoot, ["rev-parse", "--is-inside-work-tree"], {
      allowFailure: true,
    }).stdout.trim() === "true" &&
    git(projectRoot, ["rev-parse", "--verify", "HEAD"], {
      allowFailure: true,
    }).status === 0
  );
}

function taskWorktreePath(projectRoot: string, taskId: string): string {
  const identity = createHash("sha256")
    .update(resolve(projectRoot))
    .digest("hex")
    .slice(0, 12);
  const path = join(tmpdir(), "agentdeck-worktrees", identity, taskId);
  // Leave room for Git's worktree metadata under a deeply nested Windows checkout.
  if (process.platform === "win32" && !existsSync(path)) {
    const shortId = createHash("sha256").update(identity).update(taskId).digest("hex").slice(0, 16);
    return join(tmpdir(), "ad-wt", shortId);
  }
  return path;
}

/** Keep the checkout root for Git operations and enter the requested project directory for the run. */
export function executionDirectory(sourceRoot: string, checkout?: string): string {
  if (!checkout) return sourceRoot;
  const prefix = git(sourceRoot, ["rev-parse", "--show-prefix"]).stdout.replace(/\r?\n$/, "");
  return join(checkout, prefix);
}

export function workspaceFile(checkout: string, directory: string, file: string): string {
  return relative(directory, join(checkout, file)).replaceAll("\\", "/");
}

function linkDependencies(projectRoot: string, worktreePath: string): void {
  const source = join(projectRoot, "node_modules");
  const destination = join(worktreePath, "node_modules");
  if (!existsSync(source) || existsSync(destination)) return;
  symlinkSync(
    source,
    destination,
    process.platform === "win32" ? "junction" : "dir",
  );
}

function isDependencyLink(worktreePath: string): boolean {
  try {
    return lstatSync(join(worktreePath, "node_modules")).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Unlink an untracked directory link without traversing its target. */
function unlinkDirectoryLink(worktreePath: string, link: string): void {
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  if (git(worktreePath, ["ls-files", "--error-unmatch", "--", relative(worktreePath, link)], { allowFailure: true }).status === 0) return;
  if (process.platform === "win32") rmdirSync(link);
  else unlinkSync(link);
}

function unlinkWindowsJunctions(worktreePath: string, directory = worktreePath): void {
  if (process.platform !== "win32" || !existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) unlinkWindowsJunctions(worktreePath, path);
    else if (entry.isSymbolicLink() && (statSync(path, { throwIfNoEntry: false })?.isDirectory() || entry.name === "node_modules")) {
      unlinkDirectoryLink(worktreePath, path);
    }
  }
}

function unlinkDependencies(directory: string, worktreePath: string): void {
  unlinkDirectoryLink(worktreePath, join(directory, "node_modules"));
}

/** Delete a leftover task folder that holds nothing but Deck Core's dependency link. */
function removeEmptyLeftover(worktreePath: string): void {
  if (!existsSync(worktreePath)) return;
  unlinkWindowsJunctions(worktreePath);
  unlinkDependencies(worktreePath, worktreePath);
  if (readdirSync(worktreePath).length === 0) rmdirSync(worktreePath);
}

export function createTaskWorkspace(input: {
  projectRoot: string;
  sourceRoot?: string;
  taskId: string;
  existingBranch?: string;
  existingBase?: string;
}): TaskWorkspace {
  const sourceRoot = input.sourceRoot ?? input.projectRoot;
  if (!isGitWorktree(sourceRoot)) return { sourceRoot };
  const worktreePath = taskWorktreePath(input.projectRoot, input.taskId);
  const directory = executionDirectory(sourceRoot, worktreePath);
  const repository = resolve(realpathSync(sourceRoot), relative(directory, worktreePath));
  const branchName = input.existingBranch ?? `agentdeck/${input.taskId}`;
  const baseCommit = input.existingBase ?? git(sourceRoot, ["rev-parse", "HEAD"]).stdout.trim();
  mkdirSync(join(worktreePath, ".."), { recursive: true });
  // A follow-up reuses the task's folder path; clear an earlier run's leftover.
  removeEmptyLeftover(worktreePath);
  if (input.existingBranch) {
    git(sourceRoot, ["worktree", "add", worktreePath, branchName]);
  } else {
    git(sourceRoot, ["worktree", "add", "-b", branchName, worktreePath, baseCommit]);
  }
  try {
    mkdirSync(directory, { recursive: true });
    if (directory !== worktreePath) linkDependencies(repository, worktreePath);
    linkDependencies(sourceRoot, directory);
  } catch (error) {
    unlinkWindowsJunctions(worktreePath);
    git(sourceRoot, ["worktree", "remove", "--force", worktreePath], {
      allowFailure: true,
    });
    throw error;
  }
  return { sourceRoot, worktreePath, branchName, baseCommit };
}

function nulSeparated(output: string): string[] {
  return output
    .split("\0")
    .filter(Boolean)
    .map((value) => value.replaceAll("\\", "/"));
}

export function listWorkspaceChanges(
  worktreePath: string,
  baseCommit?: string,
  directory = worktreePath,
): string[] {
  const paths = new Set<string>();
  const commands = [
    // Treat a rename as deletion plus addition so both paths are checked and reported.
    ["diff", "--no-renames", "--name-only", "-z"],
    ["diff", "--cached", "--no-renames", "--name-only", "-z"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ];
  if (baseCommit) commands.push(["diff", "--no-renames", "--name-only", "-z", `${baseCommit}..HEAD`]);
  for (const args of commands) {
    const result = git(worktreePath, args, { allowFailure: true });
    if (result.status === 0) {
      for (const path of nulSeparated(result.stdout)) paths.add(path);
    }
  }
  // Deck Core's own dependency link is never the worker's change.
  for (const folder of new Set([worktreePath, directory])) {
    const dependency = relative(worktreePath, join(folder, "node_modules")).replaceAll("\\", "/");
    const linked = [...paths].filter(file => file === dependency || file.startsWith(dependency + "/"));
    if (linked.length && isDependencyLink(folder) &&
        git(folder, ["ls-files", "--error-unmatch", "--", "node_modules"], { allowFailure: true }).status !== 0) {
      for (const file of linked) paths.delete(file);
    }
  }
  return [...paths].sort();
}

/**
 * Save out-of-scope changes as a patch for review, then restore those paths to
 * the task's starting commit so the task branch holds only in-scope work.
 */
function revertOutOfScope(
  worktreePath: string,
  baseCommit: string | undefined,
  paths: string[],
  patchPath: string | undefined,
): void {
  const base = baseCommit ?? "HEAD";
  if (patchPath) {
    const patch = git(worktreePath, ["diff", "--cached", "--binary", base, "--", ...paths]);
    mkdirSync(dirname(patchPath), { recursive: true });
    writeFileSync(patchPath, patch.stdout, "utf8");
  }
  for (const path of paths) {
    const existedAtBase =
      git(worktreePath, ["cat-file", "-e", `${base}:${path}`], { allowFailure: true })
        .status === 0;
    if (existedAtBase) {
      git(worktreePath, ["checkout", base, "--", path]);
    } else {
      git(worktreePath, ["rm", "-r", "-f", "--cached", "--ignore-unmatch", "--", path]);
      rmSync(join(worktreePath, path), { recursive: true, force: true });
    }
  }
}

export function finalizeTaskWorkspace(input: {
  projectRoot: string;
  sourceRoot?: string;
  taskId: string;
  worktreePath?: string;
  baseCommit?: string;
  scope?: string[];
  patchPath?: string;
}): FinalizedWorkspace {
  if (!input.worktreePath) {
    return { changedFiles: [], blockedFiles: [], cleanedUp: false };
  }
  const worktreePath = input.worktreePath;
  const sourceRoot = input.sourceRoot ?? input.projectRoot;
  const directory = executionDirectory(sourceRoot, worktreePath);
  // The run is over, so drop the dependency link before staging: on macOS and
  // Linux it is a file-type symlink that a "node_modules/" ignore rule misses.
  unlinkDependencies(directory, worktreePath);
  if (directory !== worktreePath) unlinkDependencies(worktreePath, worktreePath);
  unlinkWindowsJunctions(worktreePath);
  const changedBeforeCommit = listWorkspaceChanges(worktreePath, input.baseCommit);
  git(worktreePath, ["add", "-A"]);
  const blockedRepoPaths = changedBeforeCommit.filter(file => {
    const path = workspaceFile(worktreePath, directory, file);
    return path === ".." || path.startsWith("../") ||
      Boolean(input.scope && !isAgentDeckContextPath(path) && !pathInScope(input.scope, path));
  });
  if (blockedRepoPaths.length > 0) {
    revertOutOfScope(worktreePath, input.baseCommit, blockedRepoPaths, input.patchPath);
  }
  const stagedCheck = git(worktreePath, ["diff", "--cached", "--quiet"], {
    allowFailure: true,
  });
  if (stagedCheck.status !== 0 && stagedCheck.status !== 1) {
    throw new Error("Git could not inspect the staged task changes.");
  }
  const hasStagedChanges = stagedCheck.status === 1;
  if (hasStagedChanges) {
    git(worktreePath, [
      "-c",
      "user.name=Deck Core",
      "-c",
      "user.email=agentdeck@local",
      "commit",
      "-m",
      `chore(agentdeck): save ${input.taskId}`,
    ]);
  }
  const resultCommit = git(worktreePath, ["rev-parse", "HEAD"]).stdout.trim();
  const changedFiles = [
    ...new Set([
      ...changedBeforeCommit,
      ...listWorkspaceChanges(worktreePath, input.baseCommit),
    ]),
  ]
    .filter((path) => !blockedRepoPaths.includes(path))
    .map(file => workspaceFile(worktreePath, directory, file))
    .sort();
  const deliveredFiles = changedFiles.filter(file => lstatSync(join(directory, file), { throwIfNoEntry: false })?.isFile());
  // Git does not delete the Windows dependency link, which would leave the folder behind.
  const repoRoot = input.sourceRoot ?? input.projectRoot;
  const removed = git(
    repoRoot,
    ["worktree", "remove", "--force", worktreePath],
    { allowFailure: true },
  );
  if (removed.status === 0) {
    git(repoRoot, ["worktree", "prune"], { allowFailure: true });
    removeEmptyLeftover(worktreePath);
  }
  return {
    resultCommit,
    changedFiles,
    deliveredFiles,
    blockedFiles: blockedRepoPaths.map(file => workspaceFile(worktreePath, directory, file)),
    cleanedUp: removed.status === 0,
  };
}

export interface RollbackAnchor {
  anchor_id: string;
  kind: "git" | "fs";
  round: number;
  created_at: string;
  source_root: string;
  is_worktree: boolean;
  base_commit?: string;
  git_status?: string;
  git_status_format?: "porcelain-z";
  patch_path?: string;
  manifest_path?: string;
  file_count?: number;
  /** Original shared workspace the task was started from (source_root points at the worktree when isolated). */
  workspace_root?: string;
  /** Non-Git manifests only: false when the file list may miss existing files (truncated, empty scope, unreadable). */
  complete?: boolean;
  truncated?: boolean;
}

const MAX_ANCHOR_FILES = 100;
const MAX_ANCHOR_TEXT_BYTES = 256 * 1024;

export function rollbackRoot(root: string): string {
  const absolute = resolve(root);
  if (!lstatSync(absolute).isDirectory()) throw new Error("Invalid rollback directory: " + root);
  for (let path = absolute; ; path = dirname(path)) {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error("Rollback refuses junctions or symlinks: " + path);
    }
    if (path === dirname(path)) break;
  }
  return absolute;
}

export function rollbackFilePath(root: string, rel: string): string {
  const components = rel.split("/");
  if (isAbsolute(rel) || components.some(part =>
    !part || part === "." || part === ".." ||
    (process.platform === "win32" && /[:\\\\]|[. ]$/.test(part))
  )) throw new Error("Unsafe rollback path: " + rel);
  let current = root;
  let canonical = realpathSync.native(root);
  for (const part of components) {
    current = join(current, part);
    canonical = join(canonical, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return join(root, ...components);
      throw error;
    }
    if (info.isSymbolicLink() || relative(canonical, realpathSync.native(current))) {
      throw new Error("Rollback refuses junctions or symlinks: " + current);
    }
  }
  return current;
}

export function collectRollbackScopeFiles(
  sourceRoot: string,
  scope: string[],
  maxFiles = Number.POSITIVE_INFINITY,
): { files: string[]; truncated: boolean } {
  const root = rollbackRoot(sourceRoot);
  const files = new Set<string>();
  let truncated = false;
  const excluded = new Set([".git", "node_modules", ".agentdeck"]);
  const add = (rel: string): void => {
    if (files.has(rel)) return;
    if (files.size === maxFiles) truncated = true;
    else files.add(rel);
  };
  const globScope = scope.filter(pattern => /[*?[]/.test(pattern));
  const excludedPath = (path: string): boolean => path.split("/").some(part => excluded.has(part.toLowerCase()));
  const walk = (dir: string): void => {
    const abs = dir ? rollbackFilePath(root, dir) : root;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    for (const entry of entries) {
      if (truncated) break;
      if (excluded.has(entry.name.toLowerCase())) continue;
      const rel = dir ? dir + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) {
        rollbackFilePath(root, rel);
      } else if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile() && pathInScope(globScope, rel)) {
        add(rel);
      }
    }
  };
  for (const file of scope.filter(pattern => !/[?*[]/.test(pattern) && !excludedPath(pattern))) {
    if (truncated) break;
    if (statSync(rollbackFilePath(root, file), { throwIfNoEntry: false })?.isFile()) add(file);
  }
  for (const dir of scopeDirectories(globScope)) {
    if (truncated) break;
    if (!excludedPath(dir)) walk(dir);
  }
  return { files: [...files].sort(), truncated };
}

/**
 * Directory in which the task actually writes: its isolated worktree when present,
 * otherwise the workspace. Anchors (and later rollbacks) must target this directory,
 * never the shared main repository.
 */
export function anchorTargetRoot(workspace: { sourceRoot: string; worktreePath?: string }): string {
  return workspace.worktreePath ? resolve(workspace.worktreePath) : resolve(workspace.sourceRoot);
}

/** Capture an implicit pre-write rollback anchor (Git patch/commit or non-Git SHA-256 manifest + small backups). */
export function captureRollbackAnchor(input: {
  taskId: string;
  round: number;
  sourceRoot: string;
  hubRoot: string;
  rawDir?: string;
  permission?: "read-only" | "workspace-write";
  scope?: string[];
  isWorktree?: boolean;
  baseCommit?: string;
  /** Isolated task worktree; when given the anchor binds to it instead of `sourceRoot`. */
  worktreePath?: string;
}): RollbackAnchor | undefined {
  if (input.permission !== "workspace-write") return undefined;
  const workspaceRoot = resolve(input.sourceRoot);
  const sourceRoot = anchorTargetRoot({ sourceRoot: input.sourceRoot, worktreePath: input.worktreePath });
  const isWorktree = Boolean(input.isWorktree || input.worktreePath);
  if (!existsSync(sourceRoot)) return undefined;

  const roundTag = `round-${String(input.round).padStart(2, "0")}`;
  const anchorId = `${input.taskId}:${roundTag}`;
  const rawTaskDir = input.rawDir ?? join(input.hubRoot, ".agentdeck", "raw", "by-id", input.taskId);
  const createdAt = new Date().toISOString();

  if (isGitWorktree(sourceRoot)) {
    const repository = resolve(git(sourceRoot, ["rev-parse", "--show-toplevel"]).stdout.trim());
    const baseCommit = git(repository, ["rev-parse", "HEAD"]).stdout.trim();
    const statusOut = git(repository, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).stdout;
    let patchPath: string | undefined;
    if (statusOut) {
      const diffOut = git(repository, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD", "--"]).stdout;
      if (diffOut.trim()) {
        mkdirSync(rawTaskDir, { recursive: true });
        const absPatch = join(rawTaskDir, `${roundTag}_pre.patch`);
        writeFileSync(absPatch, diffOut, "utf8");
        patchPath = relative(input.hubRoot, absPatch).replaceAll("\\", "/");
      }
    }
    return {
      anchor_id: anchorId,
      kind: "git",
      round: input.round,
      created_at: createdAt,
      source_root: repository,
      ...(workspaceRoot !== repository ? { workspace_root: workspaceRoot } : {}),
      is_worktree: isWorktree,
      ...(baseCommit ? { base_commit: baseCommit } : {}),
      git_status: statusOut,
      git_status_format: "porcelain-z",
      ...(patchPath ? { patch_path: patchPath } : {}),
    };
  }

  // Non-Git directory: compute SHA-256 fingerprints & small text backups for scoped files
  const scope = input.scope?.length ? normalizeScope(input.scope, sourceRoot) ?? [] : [];
  const collected = collectRollbackScopeFiles(sourceRoot, scope, MAX_ANCHOR_FILES);
  const files = collected.files;
  let truncated = collected.truncated;
  mkdirSync(rawTaskDir, { recursive: true });
  const backupDir = join(rawTaskDir, `${roundTag}_backups`);
  const entries: Array<{
    path: string;
    sha256: string;
    size: number;
    mtime_ms: number;
    backup_path?: string;
  }> = [];

  for (const rel of files) {
    const abs = rollbackFilePath(sourceRoot, rel);
    try {
      const st = statSync(abs);
      const buf = readFileSync(abs);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      let backupPath: string | undefined;
      if (st.size <= MAX_ANCHOR_TEXT_BYTES && !buf.includes(0)) {
        const dest = join(backupDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, buf);
        backupPath = relative(input.hubRoot, dest).replaceAll("\\", "/");
      }
      entries.push({
        path: rel,
        sha256,
        size: st.size,
        mtime_ms: Math.round(st.mtimeMs),
        ...(backupPath ? { backup_path: backupPath } : {}),
      });
    } catch {
      truncated = true; // unreadable file: baseline cannot be trusted as complete
    }
  }
  // An empty scope enumerates nothing, so every existing file would look "new" to --prune-new.
  const complete = !truncated && scope.length > 0;

  const manifestAbs = join(rawTaskDir, `${roundTag}_anchor.json`);
  writeFileSync(
    manifestAbs,
    JSON.stringify(
      { anchor_id: anchorId, created_at: createdAt, source_root: sourceRoot, complete, truncated, scope, files: entries },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return {
    anchor_id: anchorId,
    kind: "fs",
    round: input.round,
    created_at: createdAt,
    source_root: sourceRoot,
    is_worktree: false,
    manifest_path: relative(input.hubRoot, manifestAbs).replaceAll("\\", "/"),
    file_count: entries.length,
    complete,
    truncated,
  };
}

/** Persist one anchor per round (`round-NN_rollback-anchor.json`) so every reply/reassign round stays restorable. */
export function persistRollbackAnchor(anchor: RollbackAnchor, taskId: string, hubRoot: string): string {
  const rawTaskDir = join(hubRoot, ".agentdeck", "raw", "by-id", taskId);
  mkdirSync(rawTaskDir, { recursive: true });
  const file = join(rawTaskDir, `round-${String(anchor.round).padStart(2, "0")}_rollback-anchor.json`);
  writeFileSync(file, JSON.stringify(anchor, null, 2) + "\n", "utf8");
  return relative(hubRoot, file).replaceAll("\\", "/");
}

export function describeWorkspace(workspace: TaskWorkspace): string {
  if (!workspace.worktreePath) {
    return `Direct workspace (Git isolation unavailable): ${workspace.sourceRoot}`;
  }
  return `${basename(workspace.worktreePath)} on ${workspace.branchName}`;
}
