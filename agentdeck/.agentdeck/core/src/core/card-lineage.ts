import { isCoordinatorCardKind } from "./status-contract.js";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { openDatabase } from "./database.js";

export interface CardRowInput {
  taskId: string;
  code?: string | null;
  /** Card path (absolute, or relative to `vault`). */
  path?: string | null;
  project?: string | null;
  depth?: number | null;
  /** Task id of the parent card, linked only when that parent already has a tasks row. */
  parentTaskId?: string | null;
  vault?: string;
}

function frontmatterOf(markdown: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  const result: Record<string, string> = {};
  if (!match) return result;
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    result[pair[1]!] = pair[2]!.trim().replace(/^["']|["']$/g, "");
  }
  return result;
}

/** Map a card (7-state) status onto the tasks.status CHECK vocabulary. */
export function cardStatusToSql(status: string | undefined): string {
  switch ((status ?? "").trim().toLowerCase()) {
    case "in_progress":
    case "running":
      return "running";
    case "async":
      return "async";
    case "completed":
      return "completed";
    case "closed":
      return "closed";
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "blocked";
    case "deferred":
    case "paused":
      return "deferred";
    case "failed":
      return "failed";
    case "needs_reassignment":
      return "needs_reassignment";
    default:
      return "queued";
  }
}

/**
 * Make sure a card-only task (a Markdown card with no SQLite row, e.g. created through
 * upsert_plan_card) has a minimal placeholder `tasks` row, so children can bind `parent_id`
 * instead of becoming `depth>1, parent_id=NULL` orphans. Idempotent; returns true when a row was created.
 */
export function ensureCardTaskRow(
  input: CardRowInput,
  projectRoot: string,
  stateDir?: string,
): boolean {
  const database = openDatabase(projectRoot, stateDir);
  try {
    if (database.prepare("SELECT 1 FROM tasks WHERE id = ?").get(input.taskId)) return false;
    let absolutePath: string | undefined;
    if (input.path) {
      absolutePath = isAbsolute(input.path) ? input.path : join(input.vault ?? projectRoot, input.path);
    }
    let meta: Record<string, string> = {};
    if (absolutePath && existsSync(absolutePath)) {
      try {
        meta = frontmatterOf(readFileSync(absolutePath, "utf8"));
      } catch {
        meta = {};
      }
    }
    if (isCoordinatorCardKind(meta.ad_type)) return false;
    const now = new Date().toISOString();
    const title = meta.title || input.code || input.taskId;
    const project = input.project ?? meta.project;
    const projectName = project && !["null", "none", "undefined", "~", ""].includes(project.trim().toLowerCase())
      ? project.trim()
      : null;
    const parentExists = input.parentTaskId
      ? Boolean(database.prepare("SELECT 1 FROM tasks WHERE id = ?").get(input.parentTaskId))
      : false;
    const mirror = absolutePath
      ? relative(input.vault ?? projectRoot, absolutePath).replaceAll("\\", "/")
      : null;
    database
      .prepare(
        `INSERT OR IGNORE INTO tasks (
          id, agent, prompt, status, parent_id, depth, task_file, log_path,
          source_root, project_name, title, mirror_path, no_card, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        input.taskId,
        meta.agent || "antigravity",
        title,
        cardStatusToSql(meta.status),
        parentExists ? input.parentTaskId! : null,
        Math.max(1, input.depth ?? 1),
        `.agentdeck/raw/by-id/${input.taskId}/task.json`,
        `.agentdeck/raw/by-id/${input.taskId}/dispatch.log`,
        (meta.workspace || projectRoot).replaceAll("\\", "/"),
        projectName,
        title,
        mirror,
        meta.created_at || now,
        meta.updated_at || now,
      );
    return true;
  } finally {
    database.close();
  }
}
