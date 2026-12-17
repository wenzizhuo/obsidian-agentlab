import { cardFolders } from "./i18n.js";
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDeckPaths, openDatabase } from "./database.js";
import { scopedClaimsOverlap } from "./claims.js";
import { taskVault } from "./task-codes.js";
import type { FinalizedWorkspace } from "./worktrees.js";
import { pathInScope } from "./scope.js";

export interface ProjectRoutes {
  projectParent?: string;
  roots?: Record<string, string>;
  aliases?: Record<string, string>;
  codes?: Record<string, string>;
}

type Routes = ProjectRoutes;

const FALLBACK_ROUTING_URL = new URL("./project-routing.json", import.meta.url);
const HUB_LOCAL_ROUTING_URL = new URL("../../../../.agentdeck/state/project-routing.local.json", import.meta.url);

function readRoutesFile(file: string | URL): Routes | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Routes;
  } catch {
    return undefined;
  }
}

function fallbackHubRoot(): string {
  return resolve(process.env.AGENTDECK_HUB_ROOT?.trim() || process.cwd());
}

export function resolveProjectRoutingPath(projectRoot?: string, explicitPath?: string, stateDir?: string): string | undefined {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const fromEnv = process.env.AGENTDECK_PROJECT_ROUTING?.trim();
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  if (projectRoot) {
    const localInRoot = join(getAgentDeckPaths(projectRoot, stateDir).agentDeckDir, "project-routing.local.json");
    if (existsSync(localInRoot)) return localInRoot;
  }
  const hubLocal = join(getAgentDeckPaths(fallbackHubRoot(), stateDir).agentDeckDir, "project-routing.local.json");
  if (existsSync(hubLocal)) return hubLocal;
  try {
    if (existsSync(HUB_LOCAL_ROUTING_URL)) return fileURLToPath(HUB_LOCAL_ROUTING_URL);
  } catch {
    // Ignore invalid URL conversion on non-file URLs.
  }
  return undefined;
}

export function loadProjectRoutes(projectRoot?: string, explicitPath?: string, stateDir?: string): Routes {
  const candidates: Array<string | URL> = [];
  if (explicitPath) candidates.push(explicitPath);
  const fromEnv = process.env.AGENTDECK_PROJECT_ROUTING?.trim();
  if (fromEnv) candidates.push(resolve(fromEnv));
  if (projectRoot) {
    candidates.push(join(getAgentDeckPaths(projectRoot, stateDir).agentDeckDir, "project-routing.local.json"));
  }
  candidates.push(join(getAgentDeckPaths(fallbackHubRoot(), stateDir).agentDeckDir, "project-routing.local.json"));
  candidates.push(HUB_LOCAL_ROUTING_URL);
  candidates.push(FALLBACK_ROUTING_URL);

  for (const candidate of candidates) {
    const loaded = readRoutesFile(candidate);
    if (loaded) return loaded;
  }
  return { projectParent: "", roots: {}, aliases: {}, codes: {} };
}

function canonical(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}
function below(root: string, file: string): boolean {
  const child = relative(root, file);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}
export interface ProjectClassificationOptions {
  /**
   * Explicit project name, alias, or short code supplied by the caller (for
   * example a delegation's `project` hint). An explicit hint decides the
   * project even when the task is read-only and writes nothing.
   */
  project?: string;
}

export interface ProjectClassification {
  project: string | null;
  /**
   * `explicit-project` and `registered-workspace` are authoritative for
   * read-only tasks; `project-parent` stays a candidate until a delivery
   * proves it.
   */
  source: "explicit-project" | "registered-workspace" | "project-parent" | "none";
  /** True when an explicit project hint or a registered workspace decided the result. */
  explicit: boolean;
}

/** Normalize a project name, alias, or short code to its canonical project name. */
function registeredProjectName(name: string, config: Routes): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  for (const root of Object.keys(config.roots ?? {})) {
    if (root.toLowerCase() === lower) return config.aliases?.[root] ?? root;
  }
  for (const [alias, target] of Object.entries(config.aliases ?? {})) {
    if (alias.toLowerCase() === lower || target.toLowerCase() === lower) return target;
  }
  for (const [project, code] of Object.entries(config.codes ?? {})) {
    if (project.toLowerCase() === lower || code.toLowerCase() === lower) return project;
  }
  return undefined;
}

/**
 * Decide which registered project a task belongs to. Explicitly registered
 * workspaces and explicit project hints classify regardless of permission or
 * writes, so a read-only review still lands in 项目/<project>/.
 */
export function classifyProject(
  workspace: string | undefined,
  config?: Routes,
  projectRoot?: string,
  options: ProjectClassificationOptions = {},
): ProjectClassification {
  const activeConfig = config ?? loadProjectRoutes(projectRoot);

  if (options.project?.trim()) {
    const explicit = registeredProjectName(options.project, activeConfig);
    if (explicit) return { project: explicit, source: "explicit-project", explicit: true };
  }

  const raw = workspace?.trim();
  if (!raw) return { project: null, source: "none", explicit: false };

  // A bare registered workspace name/alias (not a path) is explicit too.
  const named = isAbsolute(raw) || /[\\/]/.test(raw) ? undefined : registeredProjectName(raw, activeConfig);
  if (named) return { project: named, source: "registered-workspace", explicit: true };

  const source = canonical(raw);
  for (const [project, root] of Object.entries(activeConfig.roots ?? {})) {
    if (!root?.trim()) continue;
    if (below(canonical(root), source)) {
      // Normalize alias-named roots (roots: { EX: ... }) to the canonical project folder name.
      return { project: activeConfig.aliases?.[project] ?? project, source: "registered-workspace", explicit: true };
    }
  }
  if (!activeConfig.projectParent?.trim()) return { project: null, source: "none", explicit: false };
  const parent = canonical(activeConfig.projectParent);
  if (source === parent || !below(parent, source)) return { project: null, source: "none", explicit: false };
  const name = relative(parent, source).split(sep)[0]!;
  return { project: activeConfig.aliases?.[name] ?? name, source: "project-parent", explicit: false };
}

export function candidateProject(
  workspace: string,
  config?: Routes,
  projectRoot?: string,
  options: ProjectClassificationOptions = {},
): string | null {
  return classifyProject(workspace, config, projectRoot, options).project;
}
const internal = new Set([".", "..", ".git", ".agentdeck", ".obsidian", "node_modules", "__pycache__", ".venv", ".pytest_cache"]);
export function businessFile(file: string): boolean {
  return !isAbsolute(file) && !file.split(/[\\/]/).some(p => !p || internal.has(p.toLowerCase()));
}

export function scopedFiles(root: string, scope?: string[]): Map<string,string> {
  const files = new Map<string,string>();
  const base = canonical(root);
  const vault = taskVault(base);
  const ignored = [process.env.AGENTDECK_STATE_DIR, ...(vault ? cardFolders.map(folder => join(vault, folder)) : [])]
    .filter((path): path is string => Boolean(path)).map(canonical);
  const skip = (path: string) => ignored.some(dir => below(dir, path));
  function stamp(path: string) {
    const rel = relative(base, path).split(sep).join("/");
    if (!businessFile(rel) || skip(path)) return;
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat?.isFile()) files.set(rel, [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/"));
  }
  function visit(dir: string) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (internal.has(entry.name.toLowerCase()) || skip(file)) continue;
      if (entry.isDirectory()) visit(file);
      if (entry.isFile()) stamp(file);
    }
  }
  if (!scope) visit(base);
  else for (const pattern of scope) {
    for (const entry of globSync(pattern, { cwd: base, withFileTypes: true,
      exclude: item => internal.has(item.name.toLowerCase()) || item.isSymbolicLink() || skip(resolve(item.parentPath, item.name)) })) {
      const file = resolve(entry.parentPath, entry.name);
      if (entry.isFile() && below(base, canonical(file))) stamp(file);
    }
  }
  return files;
}
export function observedWrites(root: string, output: string, scope?: string[]): string[] {
  const writes = new Set<string>();
  const pending = new Map<string,string>();
  function add(file: unknown) {
    if (typeof file !== "string") return;
    const actual = resolve(root, file);
    let ancestor = actual;
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
    if (!below(canonical(root), canonical(ancestor))) return;
    const rel = relative(root, actual).split(sep).join("/");
    if (businessFile(rel) && (!scope || pathInScope(scope, rel))) writes.add(rel);
  }
  for (const line of output.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === "item.completed" && event.item?.type === "file_change" &&
        (event.item.status === undefined || event.item.status === "completed") && Array.isArray(event.item.changes)) {
      for (const change of event.item.changes) add(change?.path);
    }
    const content = event?.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (event.type === "assistant" && block.type === "tool_use" && ["Write","Edit"].includes(block.name)) pending.set(block.id, block.input?.file_path);
      if (event.type === "user" && block.type === "tool_result" && !block.is_error) add(pending.get(block.tool_use_id));
    }
  }
  return [...writes];
}

interface DirectTask { id: string; sourceRoot?: string; worktreePath?: string; permission?: string; scope?: string[]; startedAt?: string }
function baselinePath(task: DirectTask, hub: string): string {
  return join(getAgentDeckPaths(hub).tasksDir, task.id + ".files-before.json");
}

export function beginDirectTracking(task: DirectTask, hub: string): void {
  if (task.worktreePath || task.permission !== "workspace-write") return;
  const path = baselinePath(task, hub);
  const entries = [...scopedFiles(task.sourceRoot ?? hub, task.scope)];
  const db = openDatabase(hub);
  try {
    // Retain recent leases for receipts, including the entire run of any
    // long-running direct writer that still needs its lease history.
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    db.prepare(`DELETE FROM claim_history WHERE ended_at < ?
      AND NOT EXISTS (
        SELECT 1 FROM tasks WHERE status = 'running' AND worktree_path IS NULL
          AND COALESCE(permission,'workspace-write') = 'workspace-write'
          AND started_at <= claim_history.ended_at
      )`).run(cutoff);
  } finally {
    db.close();
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify({ started: task.startedAt, entries }));
  renameSync(temp, path);
}

export function directWorkspaceResult(task: DirectTask, hub: string, output = ""): FinalizedWorkspace | undefined {
  const path = baselinePath(task, hub);
  if (task.worktreePath || task.permission !== "workspace-write" || !existsSync(path)) return;
  const baseline = JSON.parse(readFileSync(path, "utf8"));
  if (baseline.started !== task.startedAt) return;
  const before = new Map<string,string>(baseline.entries);
  const root = task.sourceRoot ?? hub;
  const after = scopedFiles(root, task.scope);
  const confirmed = new Set(observedWrites(root, output, task.scope));
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter(file => !confirmed.has(file) && before.get(file) !== after.get(file)).sort();
  const unattributedFiles: string[] = [];
  if (changed.length) {
    const db = openDatabase(hub);
    try {
      const started = task.startedAt ?? "";
      const finished = new Date().toISOString();
      const claims = db.prepare(`
        SELECT c.task_id AS taskId, COALESCE(c.source_root, t.source_root) AS sourceRoot,
          c.path_pattern AS path, c.created_at AS createdAt
        FROM claims c LEFT JOIN tasks t ON t.id = c.task_id
        WHERE c.expires_at >= ? AND c.created_at <= ?
        UNION ALL
        SELECT h.task_id, COALESCE(h.source_root, t.source_root), h.path_pattern, h.created_at
        FROM claim_history h LEFT JOIN tasks t ON t.id = h.task_id
        WHERE h.ended_at >= ? AND h.created_at <= ?
      `).all(started, finished, started, finished) as {
        taskId: string | null; sourceRoot: string | null; path: string; createdAt: string;
      }[];
      for (const file of changed) {
        const here = { path: file, sourceRoot: root };
        const owners = claims.filter(claim => scopedClaimsOverlap(here, {
          path: claim.path, sourceRoot: claim.sourceRoot ?? undefined,
        }));
        if (owners.some(owner => owner.taskId !== task.id)) continue;
        // The scope reservation predates the worker. A separate, file-specific
        // claim acquired during this run can corroborate a snapshot difference.
        if (started && owners.some(owner => owner.createdAt > started && !/[*?\[]/.test(owner.path))) {
          confirmed.add(file);
        } else {
          unattributedFiles.push(file);
        }
      }
    } finally { db.close(); }
  }
  const changedFiles = [...confirmed].sort();
  return { changedFiles, deliveredFiles: changedFiles.filter(file => after.has(file)), unattributedFiles,
    blockedFiles: [], cleanedUp: false };
}

export function clearDirectTracking(task: DirectTask, hub: string): void {
  if (!task.worktreePath && task.permission === "workspace-write") rmSync(baselinePath(task, hub), { force: true });
}
