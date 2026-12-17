import { assertExecutionCard } from "./card-policy.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { openDatabase } from "./database.js";
import { resolveTaskId, taskVault } from "./task-codes.js";

export const commandStatusSchema = z.enum([
  "staged", "submitted", "running", "completed", "failed", "cancelled",
]);
export type CommandStatus = z.infer<typeof commandStatusSchema>;

const nonblank = z.string().refine((value) => value.trim().length > 0, "Must not be blank.");
export const stageCommandSchema = z.strictObject({
  taskId: nonblank,
  requestId: nonblank.optional(),
  command: nonblank,
  cwd: nonblank.optional(),
  env: z.record(z.string(), z.string()).optional(),
  purpose: nonblank,
  prerequisites: z.array(z.string()).optional(),
});
export const listCommandsSchema = z.strictObject({
  taskId: nonblank,
  status: commandStatusSchema.optional(),
  refId: nonblank.optional(),
});
export const updateCommandSchema = z.strictObject({
  revision: z.number().int().min(0),
  status: commandStatusSchema.optional(),
  refId: nonblank.nullable().optional(),
  resultSummary: nonblank.nullable().optional(),
});

type StageCommandInput = z.infer<typeof stageCommandSchema>;
type ListCommandsInput = z.infer<typeof listCommandsSchema>;
type UpdateCommandInput = z.infer<typeof updateCommandSchema>;

export interface StagedCommandRecord {
  id: string;
  taskId: string;
  requestId?: string;
  command: string;
  cwd: string;
  env: Record<string, string>;
  purpose: string;
  prerequisites: string[];
  status: CommandStatus;
  refId?: string;
  resultSummary?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

interface CommandRow {
  id: string;
  task_id: string;
  request_id: string | null;
  command: string;
  cwd: string;
  env_json: string;
  purpose: string;
  prerequisites_json: string;
  status: CommandStatus;
  ref_id: string | null;
  result_summary: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

function fromRow(row: CommandRow): StagedCommandRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    requestId: row.request_id ?? undefined,
    command: row.command,
    cwd: row.cwd,
    env: JSON.parse(row.env_json) as Record<string, string>,
    purpose: row.purpose,
    prerequisites: JSON.parse(row.prerequisites_json) as string[],
    status: row.status,
    refId: row.ref_id ?? undefined,
    resultSummary: row.result_summary ?? undefined,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function encodeEnv(env: Record<string, string>): string {
  return JSON.stringify(Object.fromEntries(Object.keys(env).sort().map((name) => [name, env[name]])));
}

/** Save a command for an external operator to submit later. */
export function stageCommand(
  input: StageCommandInput,
  projectRoot = process.cwd(),
  stateDir?: string,
  vault = taskVault(projectRoot),
): StagedCommandRecord {
  const { taskId: reference, requestId, command, purpose, env = {}, prerequisites = [] } = stageCommandSchema.parse(input);
  assertExecutionCard(vault, reference, "stage a command", stateDir);
  const taskId = resolveTaskId(reference, vault, undefined, stateDir);
  const database = openDatabase(projectRoot, stateDir);
  try {
    database.exec("BEGIN IMMEDIATE");
    const task = database.prepare("SELECT source_root,status FROM tasks WHERE id = ?").get(taskId);
    if (!task) throw new Error(`Unknown task "${taskId}".`);
    const cwd = input.cwd ?? (task.source_root as string | null) ?? projectRoot;
    const envJson = encodeEnv(env);
    const prerequisitesJson = JSON.stringify(prerequisites);

    let row = requestId === undefined ? undefined : database.prepare(
      "SELECT * FROM staged_commands WHERE task_id = ? AND request_id = ?",
    ).get(taskId, requestId) as unknown as CommandRow | undefined;
    if (row) {
      if (row.command !== command || row.cwd !== cwd || row.purpose !== purpose ||
          row.env_json !== envJson || row.prerequisites_json !== prerequisitesJson) {
        throw new Error(`Staged command request "${requestId}" conflicts with the existing payload for task "${taskId}".`);
      }
    } else {
      if (task.status === "closed" || task.status === "cancelled") throw new Error("Cannot stage on an inactive task.");
      const now = new Date().toISOString();
      row = database.prepare(`
        INSERT INTO staged_commands (
          id, task_id, request_id, command, cwd, env_json, purpose, prerequisites_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `).get(
        randomUUID(), taskId, requestId ?? null, command, cwd, envJson, purpose, prerequisitesJson, now, now,
      ) as unknown as CommandRow;
    }
    database.exec("COMMIT");
    return fromRow(row);
  } finally {
    // Closing an open transaction rolls it back on error.
    database.close();
  }
}

/** Read through an existing connection when the caller already holds a transaction. */
export function readStagedCommands(database: DatabaseSync, filters: ListCommandsInput): StagedCommandRecord[] {
  const { taskId, status, refId } = listCommandsSchema.parse(filters);
  const where = ["task_id = ?"];
  const values = [taskId];
  if (status !== undefined) {
    where.push("status = ?");
    values.push(status);
  }
  if (refId !== undefined) {
    where.push("ref_id = ?");
    values.push(refId);
  }
  const rows = database.prepare(`
    SELECT * FROM staged_commands WHERE ${where.join(" AND ")} ORDER BY created_at, id
  `).all(...values) as unknown as CommandRow[];
  return rows.map(fromRow);
}

export function listCommands(filters: ListCommandsInput, projectRoot = process.cwd()): StagedCommandRecord[] {
  const database = openDatabase(projectRoot);
  try {
    return readStagedCommands(database, { ...filters, taskId: resolveTaskId(filters.taskId, taskVault(projectRoot)) });
  } finally {
    database.close();
  }
}

export function updateCommand(
  id: string,
  input: UpdateCommandInput,
  projectRoot = process.cwd(),
  currentTaskId?: string,
): StagedCommandRecord {
  const patch = updateCommandSchema.parse(input);
  const database = openDatabase(projectRoot);
  try {
    database.exec("BEGIN IMMEDIATE");
    const current = database.prepare("SELECT * FROM staged_commands WHERE id = ?").get(id) as
      unknown as CommandRow | undefined;
    if (!current) throw new Error(`Unknown staged command "${id}".`);
    if (currentTaskId !== undefined && current.task_id !== currentTaskId) {
      throw new Error(`Worker for task "${currentTaskId}" cannot update another task's command.`);
    }

    const conflict = `Staged command "${id}" revision conflict. List commands and retry with the current revision.`;
    if (current.revision !== patch.revision) throw new Error(conflict);

    const status = patch.status ?? current.status;
    if (status !== current.status && (["failed","completed","cancelled"].includes(current.status) ||
        status === "staged" || (current.status === "running" && status === "submitted"))) {
      throw new Error("Invalid command transition. Stage a new request for a verified retry.");
    }
    if (status === "submitted" || status === "running") {
      const task = database.prepare("SELECT status FROM tasks WHERE id=?").get(current.task_id);
      if (current.status === "staged" && (task?.status === "closed" || task?.status === "cancelled"))
        throw new Error("Cannot submit on an inactive task.");
    }
    if (current.ref_id && patch.refId && current.ref_id !== patch.refId)
      throw new Error("Submission refId conflict.");
    const refId = patch.refId === undefined ? current.ref_id : patch.refId;
    const resultSummary = patch.resultSummary === undefined ? current.result_summary : patch.resultSummary;
    if ((status === "submitted" || status === "running") && !refId) {
      throw new Error(`A ${status} command requires refId.`);
    }
    if ((status === "completed" || status === "failed" || status === "cancelled") && !refId && !resultSummary) {
      throw new Error(`A ${status} command requires refId or resultSummary.`);
    }

    const row = database.prepare(`
      UPDATE staged_commands
      SET status = ?, ref_id = ?, result_summary = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ?
      RETURNING *
    `).get(status, refId, resultSummary, new Date().toISOString(), id, patch.revision) as
      unknown as CommandRow | undefined;
    if (!row) throw new Error(conflict);
    database.exec("COMMIT");
    return fromRow(row);
  } finally {
    database.close();
  }
}
