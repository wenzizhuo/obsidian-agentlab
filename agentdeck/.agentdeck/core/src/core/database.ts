import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const schemaPath = fileURLToPath(
  new URL("../db/schema.sql", import.meta.url),
);
const schema = readFileSync(schemaPath, "utf8");
const schemaVersion = 29;

export interface AgentDeckPaths {
  root: string;
  agentDeckDir: string;
  database: string;
  contextDir: string;
  map: string;
  journalDir: string;
  tasksDir: string;
}

const taskColumns: Record<string, string> = {
  caller_agent: "TEXT",
  source_root: "TEXT",
  worktree_path: "TEXT",
  branch_name: "TEXT",
  base_commit: "TEXT",
  result_commit: "TEXT",
  changed_files_json: "TEXT CHECK (changed_files_json IS NULL OR json_valid(changed_files_json))",
  scope_json: "TEXT CHECK (scope_json IS NULL OR json_valid(scope_json))",
  scope_violations_json:
    "TEXT CHECK (scope_violations_json IS NULL OR json_valid(scope_violations_json))",
  budget_tokens: "INTEGER",
  reassignments: "INTEGER NOT NULL DEFAULT 0",
  handoff_reason: "TEXT",
  allowance_override_json: "TEXT CHECK (allowance_override_json IS NULL OR json_valid(allowance_override_json))",
  dismissed_at: "TEXT",
  conversation_closed_at: "TEXT",
  model_tier: "TEXT CHECK (model_tier IS NULL OR model_tier IN ('fast', 'balanced', 'strong'))",
  model_tier_reason: "TEXT",
  model_override: "TEXT",
  observed_model: "TEXT",
  effort: "TEXT",
  created_by: "TEXT",
  updated_by: "TEXT",
  project_name: "TEXT",
  title: "TEXT",
  permission: "TEXT",
  launch_token: "TEXT",
  mirror_path: "TEXT",
  no_card: "INTEGER NOT NULL DEFAULT 0",
  rework_of: "TEXT",
  anchor_json: "TEXT CHECK (anchor_json IS NULL OR json_valid(anchor_json))",
};

const statusCheckPattern = /status TEXT NOT NULL CHECK \(status IN \([^)]*\)\)/;
const newStatusCheck = statusCheckPattern.exec(schema)?.[0] ?? "";

/** Rebuild the legacy tasks CHECK inside the migration with foreign keys off. */
function allowCurrentStatuses(database: DatabaseSync): void {
  const { sql } = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get() as { sql: string };
  if (!newStatusCheck || sql.includes(newStatusCheck)) return;

  const rebuilt = sql
    .replace(statusCheckPattern, newStatusCheck)
    .replace(/^CREATE TABLE "?tasks"?/, "CREATE TABLE tasks_rebuild");
  database.exec(rebuilt);
  database.exec("INSERT INTO tasks_rebuild SELECT * FROM tasks");
  database.exec("DROP TABLE tasks");
  database.exec("ALTER TABLE tasks_rebuild RENAME TO tasks");
  database.exec(schema);
}

function databaseVersion(database: DatabaseSync): number {
  const exists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_info'")
    .get();
  if (!exists) return 0;
  const row = database.prepare("SELECT version FROM schema_info").get() as { version: number } | undefined;
  return row?.version ?? 0;
}

function migrateExistingDatabase(database: DatabaseSync): void {
  const version = databaseVersion(database);
  if (version > schemaVersion) throw new Error("Newer AgentDeck database schema " + version + ". Upgrade before writing.");
  if (version === schemaVersion) return;

  // Recheck the version after taking the write lock: another process may have
  // migrated the database while this connection waited.
  database.exec("PRAGMA foreign_keys = OFF;");
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      const lockedVersion = databaseVersion(database);
      if (lockedVersion > schemaVersion) throw new Error("Newer AgentDeck database schema " + lockedVersion);
      if (lockedVersion < schemaVersion) {
        database.exec(schema);
        const columns = database.prepare("PRAGMA table_info(tasks)").all();
        const existing = new Set(columns.map((column) => column.name));
        for (const [name, definition] of Object.entries(taskColumns)) {
          if (!existing.has(name)) {
            database.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`);
          }
        }
        const claimCols = database.prepare("PRAGMA table_info(claims)").all();
        const existingClaimCols = new Set(claimCols.map((column) => column.name));
        if (!existingClaimCols.has("source_root")) {
          database.exec("ALTER TABLE claims ADD COLUMN source_root TEXT");
        }
        if (!existingClaimCols.has("card_ref")) {
          database.exec("ALTER TABLE claims ADD COLUMN card_ref TEXT");
        }
        if (!existingClaimCols.has("execution_run_id")) {
          database.exec("ALTER TABLE claims ADD COLUMN execution_run_id INTEGER");
        }
        const historyCols = database.prepare("PRAGMA table_info(claim_history)").all();
        if (!historyCols.some((column) => column.name === "card_ref")) {
          database.exec("ALTER TABLE claim_history ADD COLUMN card_ref TEXT");
        }
        database.exec("DROP TRIGGER IF EXISTS record_claim_end;");
        database.exec(schema);
        const runCols = database.prepare("PRAGMA table_info(task_runs)").all();
        const existingRunCols = new Set(runCols.map((column) => column.name));
        for (const [name, definition] of [["model", "TEXT"], ["effort", "TEXT"], ["model_tier", "TEXT"],
          ["effective_prompt", "TEXT"], ["execution_kind", "TEXT"], ["session_id", "TEXT"],
          ["last_activity_at", "TEXT"], ["agent_reply", "TEXT"], ["transfer_reason", "TEXT"]] as const) {
          if (!existingRunCols.has(name)) {
            database.exec(`ALTER TABLE task_runs ADD COLUMN ${name} ${definition}`);
          }
        }
        if (existing.has("profile")) database.exec("ALTER TABLE tasks DROP COLUMN profile");
        if (existingRunCols.has("profile")) database.exec("ALTER TABLE task_runs DROP COLUMN profile");
        allowCurrentStatuses(database);
        database.prepare("UPDATE schema_info SET version = ?").run(schemaVersion);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.exec("PRAGMA foreign_keys = ON;");
  }
}

export function getAgentDeckPaths(
  projectRoot = process.cwd(),
  stateDir = process.env.AGENTDECK_STATE_DIR,
): AgentDeckPaths {
  const agentDeckDir = stateDir === undefined ? join(projectRoot, ".agentdeck/state") : resolve(stateDir);
  const contextDir = join(agentDeckDir, "context");

  return {
    root: projectRoot,
    agentDeckDir,
    database: join(agentDeckDir, "agentdeck.db"),
    contextDir,
    map: join(contextDir, "MAP.md"),
    journalDir: join(agentDeckDir, "journal"),
    tasksDir: join(agentDeckDir, "tasks"),
  };
}

export function openDatabase(projectRoot = process.cwd(), stateDir?: string): DatabaseSync {
  const paths = getAgentDeckPaths(projectRoot, stateDir);
  mkdirSync(paths.agentDeckDir, { recursive: true });

  const database = new DatabaseSync(paths.database);

  try {
    // busy_timeout makes a writer briefly wait when another process is writing.
    database.exec("PRAGMA busy_timeout = 5000;");
    database.exec("PRAGMA journal_mode = WAL;");
    database.exec("PRAGMA synchronous = NORMAL;");
    database.exec("PRAGMA foreign_keys = ON;");
    migrateExistingDatabase(database);
    return database;
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}

export function openReadOnlyDatabase(
  projectRoot = process.cwd(),
  stateDir?: string,
): DatabaseSync | undefined {
  const paths = getAgentDeckPaths(projectRoot, stateDir);
  if (!existsSync(paths.database)) return undefined;

  const database = new DatabaseSync(paths.database, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000;");
    database.exec("PRAGMA query_only = ON;");
    return database;
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}

export function hasFts5(database: DatabaseSync): boolean {
  const row = database
    .prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled")
    .get() as { enabled: number };

  return row.enabled === 1;
}
