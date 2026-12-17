import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getAgentDeckPaths, hasFts5, openDatabase } from "../../src/core/database.js";

const tsxArgs = [
  "--require",
  fileURLToPath(new URL("../../node_modules/tsx/dist/preflight.cjs", import.meta.url)),
  "--import",
  new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
];
const writerPath = fileURLToPath(
  new URL("../fixtures/concurrent-writer.ts", import.meta.url),
);

async function waitForFiles(paths: string[]): Promise<void> {
  const deadline = Date.now() + 5_000;

  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for concurrent writers to become ready");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function startWriter(projectRoot: string, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [...tsxArgs, writerPath, projectRoot, name],
      { stdio: ["ignore", "ignore", "pipe"], shell: false, windowsHide: true },
    );
    let errors = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Writer ${name} exited with ${code}: ${errors}`));
      }
    });
  });
}

test("built-in SQLite has FTS5 and creates the v26 schema", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-db-"));

  try {
    const database = openDatabase(projectRoot);
    assert.equal(hasFts5(database), true);
    assert.equal(
      (database.prepare("PRAGMA journal_mode").get() as { journal_mode: string })
        .journal_mode,
      "wal",
    );
    assert.equal(
      (database.prepare("SELECT version FROM schema_info").get() as {
        version: number;
      }).version,
      26,
    );
    assert.deepEqual(
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('claims', 'notices', 'oauth_access_tokens', 'oauth_auth_codes', 'oauth_refresh_tokens', 'staged_commands', 'task_web_notes') ORDER BY name",
        )
        .all()
        .map((row) => row.name),
      [
        "claims",
        "notices",
        "oauth_access_tokens",
        "oauth_auth_codes",
        "oauth_refresh_tokens",
        "staged_commands",
        "task_web_notes",
      ],
    );
    const claimColumns = database.prepare("PRAGMA table_info(claims)").all().map((row) => row.name);
    assert.ok(claimColumns.includes("card_ref"));

    database
      .prepare(
        "INSERT INTO search_index (kind, reference, title, body) VALUES (?, ?, ?, ?)",
      )
      .run("chunk", "architecture", "Architecture", "shared context works");
    const result = database
      .prepare("SELECT reference FROM search_index WHERE search_index MATCH ?")
      .get("context") as { reference: string };
    assert.equal(result.reference, "architecture");
    database.close();
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("an explicit state directory takes precedence over the environment", (t) => {
  const previous = process.env.AGENTDECK_STATE_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTDECK_STATE_DIR;
    else process.env.AGENTDECK_STATE_DIR = previous;
  });
  delete process.env.AGENTDECK_STATE_DIR;
  assert.equal(getAgentDeckPaths("project").agentDeckDir, join("project", ".agentdeck/state"));
  process.env.AGENTDECK_STATE_DIR = "shared-state";
  assert.equal(getAgentDeckPaths("project").agentDeckDir, resolve("shared-state"));
  assert.equal(getAgentDeckPaths("project", "explicit").database, resolve("explicit", "agentdeck.db"));
});

test("migrates pre-review databases while preserving tasks and dependent rows", async (t) => {
  const schema = readFileSync(new URL("../../src/db/schema.sql", import.meta.url), "utf8");
  const v12 = schema
    .replace(/^  allowance_override_json .+\r?\n/m, "")
    .replace(/^  no_card .+\r?\n/m, "")
    .replace(/^  rework_of .+\r?\n/m, "");
  const v11 = v12.replace(/  (?:model_override|observed_model) TEXT,\r?\n/g, "");
  const v8 = v11
    .replace(/  (?:project_name|title|permission|launch_token|mirror_path) TEXT,\r?\n/g, "")
    .replace(/CREATE TABLE IF NOT EXISTS staged_commands \([\s\S]*?WHERE request_id IS NOT NULL;/, "");
  for (const version of [4, 8, 9, 10, 11, 12]) {
    await t.test("schema v" + version, async () => {
      const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-v8-"));
      try {
        const paths = getAgentDeckPaths(projectRoot);
        await mkdir(paths.agentDeckDir, { recursive: true });
        const old = new DatabaseSync(paths.database);
        try {
          const legacySchema = version === 12 ? v12 : version >= 9 ? v11 : v8;
          old.exec(version === 4 ? legacySchema.replace(", 'needs_reassignment', 'paused', 'closed'", "") : legacySchema);
          old.exec(`
            ${version < 12 ? "DROP TRIGGER record_claim_end; DROP TABLE claim_history;" : ""}
            ${version < 10 ? "DROP TABLE task_reviews;" : ""}
            UPDATE schema_info SET version = ${version};
            INSERT INTO tasks (id, agent, prompt, status, task_file, log_path, created_at, updated_at)
              VALUES ('parent', 'codex', 'Preserve this task', 'completed', 'task.md', 'run.log', 'now', 'now');
            INSERT INTO tasks (id, agent, prompt, status, parent_id, task_file, log_path, created_at, updated_at)
              VALUES ('child', 'claude', 'Preserve this child', 'queued', 'parent', 'child.md', 'child.log', 'now', 'now');
            INSERT INTO task_messages (task_id, role, content, created_at)
              VALUES ('parent', 'user', 'A retained message', 'now');
          `);
        } finally {
          old.close();
        }
        const database = openDatabase(projectRoot);
        try {
          assert.equal(database.prepare("SELECT version FROM schema_info").get()?.version, 26);
          assert.deepEqual(database.prepare("SELECT id FROM claim_history").all(), []);
          assert.equal(database.prepare("SELECT parent_id FROM tasks WHERE id = 'child'").get()?.parent_id, "parent");
          assert.equal(database.prepare("SELECT content FROM task_messages").get()?.content, "A retained message");
          assert.equal(database.prepare("SELECT allowance_override_json FROM tasks WHERE id = 'parent'").get()?.allowance_override_json, null);
          database.prepare("INSERT INTO task_reviews(task_id,delivery_round,status) VALUES('parent',1,'passed')").run();
          assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
          database.exec(`
            UPDATE tasks SET status = 'closed', project_name = 'Project', title = 'Title',
              permission = 'read-only', launch_token = 'test-token', mirror_path = 'task.md',
              model_override = 'claude-opus-5-5-high', observed_model = 'claude-opus-5-5-high', effort = 'high'
            WHERE id = 'parent';
          `);
        } finally {
          database.close();
        }
      } finally {
        await rm(projectRoot, { recursive: true, force: true });
      }
    });
  }
});

test("two Deck Core processes can write concurrently", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-concurrency-"));

  try {
    openDatabase(projectRoot).close();
    const first = startWriter(projectRoot, "claude");
    const second = startWriter(projectRoot, "codex");

    await waitForFiles([
      join(projectRoot, "ready-claude"),
      join(projectRoot, "ready-codex"),
    ]);
    await writeFile(join(projectRoot, "start-writers"), "go", "utf8");
    await Promise.all([first, second]);

    const database = openDatabase(projectRoot);
    const row = database
      .prepare("SELECT COUNT(*) AS count FROM journal")
      .get() as { count: number };
    assert.equal(row.count, 100);
    database.close();
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
