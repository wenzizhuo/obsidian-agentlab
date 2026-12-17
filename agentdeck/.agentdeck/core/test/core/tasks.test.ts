import { initProject, upsertSubHub } from "../../src/core/project-init.js";
import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { stringify } from "yaml";
import { getAgentDeckPaths, openDatabase } from "../../src/core/database.js";
import {
  cancelTask,
  delegateTask,
  getTask,
  getTaskLineage,
  listTaskMessages,
  replyToTask,
  waitForTask,
} from "../../src/core/tasks.js";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "fake-agent.mjs",
);

async function waitUntilFinished(
  taskId: string,
  projectRoot: string,
): Promise<ReturnType<typeof getTask>> {
  const waited = await waitForTask(taskId, 30_000, projectRoot);
  if (waited.timedOut) throw new Error("Timed out waiting for detached task.");
  return waited.task;
}

test("Windows broker writes the terminal receipt to the requested vault without a wait client", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "broker 中文-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const config = join(root, "agents.yaml"), vault = join(root, "笔记 库");
  const args = [fixturePath, "codex-jsonl", "{prompt}"];
  await writeFile(config, stringify({ version: 1, agents: { fake: { displayName: "Fake", command: process.execPath,
    run: { args }, resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" } } }));
  for (const [key, value] of Object.entries({ AGENTDECK_STATE_DIR: join(root, "状态 区"), AGENTDECK_OBSIDIAN_DIR: vault, AGENTDECK_AGENTS_CONFIG: config })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const task = delegateTask({ agent: "fake", prompt: "broker receipt", projectRoot: root });
  assert.equal(task.permission, "read-only");
  const [name] = await readdir(join(vault, "其他任务"));
  const card = join(vault, "其他任务", name!);
  const deadline = Date.now() + 25_000;
  let note = "";
  do {
    note = await readFile(card, "utf8");
    if (/^status: completed$/m.test(note)) break;
    await new Promise(done => setTimeout(done, 100));
  } while (Date.now() < deadline);
  assert.match(note, /^status: completed$/m);
  assert.equal(getTask(task.id, root).status, "completed");
});

test("delegate accepts a Python parent card and a Deck Core parent short code", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentdeck-parent-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const vault = join(root, "vault");
  const previous = process.env.AGENTDECK_OBSIDIAN_DIR;
  process.env.AGENTDECK_OBSIDIAN_DIR = vault;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR;
    else process.env.AGENTDECK_OBSIDIAN_DIR = previous;
  });
  const other = join(vault, "其他任务");
  await mkdir(other, { recursive: true });
  const parentPath = join(other, "ad-k7p2_父卡.md");
  await writeFile(parentPath, "---\ncode: ad-k7p2\nsource: python\ntask_id: python-parent\n---\n");
  const config = join(root, "agents.yaml");
  const args = [fixturePath, "codex-jsonl", "{prompt}"];
  const fake = (displayName: string) => ({ displayName, command: process.execPath,
    run: { args }, resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" });
  await writeFile(config, stringify({ version: 1, agents: { fake: fake("Fake"), second: fake("Second") } }));
  const env = { AGENTDECK_AGENTS_CONFIG: config };
  // Default parented delegation skips creating a standalone child .md card
  const embedded = delegateTask({ agent: "fake", prompt: "默认不生成子卡", parent: parentPath, projectRoot: root, env });
  assert.equal(embedded.noCard, true);
  assert.equal(embedded.code, undefined);
  assert.equal((await waitUntilFinished(embedded.id, root)).status, "completed");

  // Explicit standaloneCard=true preserves .1/.1.1 child card allocation when explicitly requested
  const child = delegateTask({ agent: "fake", prompt: "子任务", parent: parentPath, standaloneCard: true, projectRoot: root, env });
  assert.equal(child.code, "ad-k7p2.1");
  assert.equal(getTask(child.code!, root).id, child.id);
  assert.equal((await waitUntilFinished(child.code!, root)).status, "completed");

  const grandchild = delegateTask({ agent: "second", prompt: "下级任务", parent: child.code, standaloneCard: true, projectRoot: root, env });
  assert.equal(grandchild.code, "ad-k7p2.1.1");
  assert.equal(grandchild.parentId, child.id);
  assert.equal((await waitUntilFinished(grandchild.code!, root)).status, "completed");
  assert.match(await readFile(join(other, "ad-k7p2.1.1_下级任务.md"), "utf8"), /^parent: ad-k7p2\.1$/m);
});

test("delegate reserves an explicit project experiment card", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentdeck-project-code-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const config = join(root, "agents.yaml");
  const vault = join(root, "vault");
  const routesDir = join(vault, ".agentdeck", "state");
  await mkdir(routesDir, { recursive: true });
  await writeFile(join(routesDir, "project-routing.local.json"), JSON.stringify({ codes: { Demo: "dm" } }));
  const previous = process.env.AGENTDECK_OBSIDIAN_DIR;
  process.env.AGENTDECK_OBSIDIAN_DIR = vault;
  t.after(() => { if (previous === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR; else process.env.AGENTDECK_OBSIDIAN_DIR = previous; });
  const args = [fixturePath, "codex-jsonl", "{prompt}"];
  await writeFile(config, stringify({ version: 1, agents: { fake: { displayName: "Fake", command: process.execPath,
    run: { args }, resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" } } }));
  const task = delegateTask({ agent: "fake", prompt: "Explicit code", title: "S10", projectName: "Demo", code: "ad-dm.7.5.10",
    projectRoot: root, env: { AGENTDECK_AGENTS_CONFIG: config, AGENTDECK_OBSIDIAN_DIR: vault } });
  assert.equal(task.code, "ad-dm.7.5.10");
  assert.equal(getTask("ad-dm.7.5.10", root).id, task.id);
  await waitUntilFinished(task.id, root);
});

test("delegation returns a task ID while a detached worker continues", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-task-"));
  const configPath = join(projectRoot, "agents.yaml");
  await writeFile(
    configPath,
    stringify({
      version: 1,
      agents: {
        fake: {
          displayName: "Fake Agent",
          command: process.execPath,
          run: { args: [fixturePath, "codex-jsonl", "{prompt}"] },
          resume: {
            args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"],
          },
          output: "codex-jsonl",
          instructionsFile: "AGENTS.md",
        },
      },
    }),
    "utf8",
  );

  try {
    const delegated = delegateTask({
      agent: "fake",
      prompt: "do the slow work",
      projectRoot,
      env: {
        AGENTDECK_AGENTS_CONFIG: configPath,
        FAKE_AGENT_DELAY_MS: "3000",
        FAKE_REPORT_AGENTDECK_ENV: "1",
      },
    });
    assert.match(delegated.id, /^task-[0-9a-f-]+$/);
    // The fake job takes 3 s; delegation must hand back the task before it ends.
    assert.ok(["queued", "running"].includes(delegated.status), "delegation should return before work ends");

    const finished = await waitUntilFinished(delegated.id, projectRoot);
    assert.equal(finished.status, "completed", finished.error ?? "task failed");
    assert.match(finished.result ?? "", /You are a Deck Core delegated worker/);
    assert.match(finished.result ?? "", /Minimize token overhead/);
    assert.match(finished.result ?? "", /Cross-agent delegation is coordinated by the primary controller/);
    assert.match(finished.result ?? "", /Follow explicit instructions from the human user when they override this rule/);
    assert.match(finished.result ?? "", /Request:\ndo the slow work/);
    assert.match(finished.result ?? "", /Project context map:\n# Deck Core context map/);
    assert.match(
      finished.result ?? "",
      new RegExp(`"taskId":"${delegated.id}"`),
    );
    assert.match(finished.result ?? "", /"parent":""/);
    assert.match(finished.result ?? "", /"depth":"1"/);
    assert.equal(finished.sessionId, "fake-session-123");
    assert.match(await readFile(finished.taskFile, "utf8"), /Status: completed/);
    assert.match(await readFile(finished.logPath, "utf8"), /Codex heard/);

    const followUp = replyToTask(delegated.id, "now explain it", {
      projectRoot,
      env: {
        AGENTDECK_AGENTS_CONFIG: configPath,
        FAKE_AGENT_DELAY_MS: "50",
      },
    });
    assert.ok(["queued", "running"].includes(followUp.status));
    const followedUp = await waitUntilFinished(delegated.id, projectRoot);
    assert.equal(followedUp.status, "completed", followedUp.error ?? "reply failed");
    assert.equal(followedUp.result, "Codex heard: now explain it");
    assert.equal(followedUp.sessionId, "fake-session-123");
    assert.deepEqual(
      listTaskMessages(delegated.id, projectRoot).map((message) => message.role),
      ["user", "assistant", "user", "assistant"],
    );

    const waited = await waitForTask(delegated.id, 0, projectRoot);
    assert.equal(waited.timedOut, false);
    assert.equal(waited.task.status, "completed");
  } finally {
    // The detached worker may still be exiting (its cwd is this folder) under load.
    await rm(projectRoot, {
      recursive: true,
      force: true,
      maxRetries: 50,
      retryDelay: 100,
    });
  }
});

test("task lineage rejects cycles and delegation deeper than three levels", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-lineage-"));
  const configPath = join(projectRoot, "agents.yaml");
  const fakeAdapter = {
    displayName: "Fake Agent",
    command: process.execPath,
    run: { args: [fixturePath, "codex-jsonl", "{prompt}"] },
    resume: {
      args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"],
    },
    output: "codex-jsonl",
    instructionsFile: "AGENTS.md",
  };
  await writeFile(
    configPath,
    stringify({
      version: 1,
      agents: { claude: fakeAdapter, codex: fakeAdapter },
    }),
    "utf8",
  );

  try {
    const delegated = delegateTask({
      agent: "codex",
      callerAgent: "claude",
      prompt: "child work",
      projectRoot,
      env: { AGENTDECK_AGENTS_CONFIG: configPath },
    });
    assert.deepEqual(getTaskLineage(delegated.id, projectRoot), [
      "claude",
      "codex",
    ]);
    assert.throws(
      () =>
        delegateTask({
          agent: "claude",
          callerAgent: "codex",
          parentId: delegated.id,
          prompt: "loop back",
          projectRoot,
          env: { AGENTDECK_AGENTS_CONFIG: configPath },
        }),
      /Delegation cycle refused: claude -> codex -> claude/,
    );
    assert.throws(
      () =>
        delegateTask({
          agent: "codex",
          callerAgent: "claude",
          depth: 4,
          prompt: "too deep",
          projectRoot,
          env: { AGENTDECK_AGENTS_CONFIG: configPath },
        }),
      /maximum depth of 3/,
    );
    await waitUntilFinished(delegated.id, projectRoot);
  } finally {
    await rm(projectRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

test("cancellation wins over a running worker", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-cancel-"));
  const configPath = join(projectRoot, "agents.yaml");
  await writeFile(
    configPath,
    stringify({
      version: 1,
      agents: {
        fake: {
          displayName: "Fake Agent",
          command: process.execPath,
          run: { args: [fixturePath, "codex-jsonl", "{prompt}"] },
          resume: {
            args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"],
          },
          output: "codex-jsonl",
          instructionsFile: "AGENTS.md",
        },
      },
    }),
    "utf8",
  );

  try {
    const delegated = delegateTask({
      agent: "fake",
      prompt: "work until cancelled",
      projectRoot,
      env: {
        AGENTDECK_AGENTS_CONFIG: configPath,
        FAKE_AGENT_DELAY_MS: "5000",
      },
    });
    const deadline = Date.now() + 5_000;
    let running = getTask(delegated.id, projectRoot);
    while ((!running.agentPid || running.status !== "running") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      running = getTask(delegated.id, projectRoot);
    }
    assert.equal(running.status, "running");
    assert.ok(running.agentPid);

    const cancelled = cancelTask(delegated.id, projectRoot);
    assert.equal(cancelled.status, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(getTask(delegated.id, projectRoot).status, "cancelled");
  } finally {
    // The stopped worker may still be exiting (its cwd is this folder) under load.
    await rm(projectRoot, {
      recursive: true,
      force: true,
      maxRetries: 50,
      retryDelay: 100,
    });
  }
});

test("reports a missing task supervisor as orphaned without changing the database", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-orphan-"));
  try {
    const now = new Date().toISOString();
    const paths = getAgentDeckPaths(projectRoot);
    const database = openDatabase(projectRoot);
    database
      .prepare(
        `INSERT INTO tasks (
          id, agent, prompt, status, depth, task_file, log_path, worker_pid,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "task-orphan-test",
        "fake",
        "stale work",
        "running",
        1,
        join(paths.tasksDir, "task-orphan-test.md"),
        join(paths.tasksDir, "task-orphan-test.log"),
        2_147_483_647,
        now,
        now,
      );
    database.close();

    const observed = getTask("task-orphan-test", projectRoot);
    assert.equal(observed.status, "orphaned");
    assert.match(observed.error ?? "", /supervisor is no longer running/);

    const unchanged = openDatabase(projectRoot);
    const row = unchanged
      .prepare("SELECT status FROM tasks WHERE id = ?")
      .get("task-orphan-test") as { status: string };
    unchanged.close();
    assert.equal(row.status, "running");

    assert.equal(cancelTask("task-orphan-test", projectRoot).status, "cancelled");
  } finally {
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("an older database is upgraded in place to accept paused tasks", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-migrate-"));
  try {
    const now = new Date().toISOString();
    const database = openDatabase(projectRoot);
    // Recreate the version-5 tasks table, whose status list has no 'paused'.
    const sql = (database.prepare("SELECT sql FROM sqlite_master WHERE name = 'tasks'").get() as { sql: string }).sql;
    database.exec("PRAGMA foreign_keys = OFF");
    database.exec("DROP TABLE tasks");
    database.exec(sql.replace(", 'paused', 'closed', 'orphaned')", ")"));
    database.exec("UPDATE schema_info SET version = 5");
    database
      .prepare("INSERT INTO tasks (id, agent, prompt, status, depth, task_file, log_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("task-old", "fake", "old work", "completed", 1, "x.md", "x.log", now, now);
    assert.throws(() => database.prepare("UPDATE tasks SET status = 'paused' WHERE id = 'task-old'").run(), /CHECK/);
    database.close();

    const upgraded = openDatabase(projectRoot);
    try {
      upgraded.prepare("UPDATE tasks SET status = 'paused' WHERE id = 'task-old'").run();
      const row = upgraded.prepare("SELECT status, prompt FROM tasks WHERE id = 'task-old'").get() as { status: string; prompt: string };
      assert.deepEqual({ ...row }, { status: "paused", prompt: "old work" });
      const version = upgraded.prepare("SELECT version FROM schema_info").get() as { version: number };
      assert.equal(version.version, 29);
    } finally {
      upgraded.close();
    }
  } finally {
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test(
  "Windows broker launches a worker outside the caller's process tree",
  { skip: process.platform !== "win32" },
  async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-broker-"));
    const configPath = join(projectRoot, "agents.yaml");
    await writeFile(
      configPath,
      stringify({
        version: 1,
        agents: {
          fake: {
            displayName: "Fake Agent",
            command: process.execPath,
            // A 3 s job, so the worker is still running when the broker reports its ID.
            run: { args: [fixturePath, "codex-jsonl", "{prompt}", "", "DELAY=3000"] },
            resume: {
              args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"],
            },
            output: "codex-jsonl",
            instructionsFile: "AGENTS.md",
          },
        },
      }),
      "utf8",
    );
    const previousConfig = process.env.AGENTDECK_AGENTS_CONFIG;
    process.env.AGENTDECK_AGENTS_CONFIG = configPath;

    try {
      const delegated = delegateTask({
        agent: "fake",
        callerAgent: "test",
        prompt: "brokered work",
        projectRoot,
      });
      assert.ok(delegated.workerPid);
      const finished = await waitUntilFinished(delegated.id, projectRoot);
      assert.equal(finished.status, "completed", finished.error ?? "broker failed");
      assert.match(finished.result ?? "", /Request:\nbrokered work/);
    } finally {
      if (previousConfig === undefined) {
        delete process.env.AGENTDECK_AGENTS_CONFIG;
      } else {
        process.env.AGENTDECK_AGENTS_CONFIG = previousConfig;
      }
      await rm(projectRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
);

test("delegate resolves default model from agents.yaml, and serializes parallel no_card backfill", async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-backfill-"));
  const vault = join(projectRoot, "vault");
  const other = join(vault, "其他任务");
  await mkdir(other, { recursive: true });
  await mkdir(join(projectRoot, ".agentdeck/state"), { recursive: true });
  const parentPath = join(other, "ad-dk99_主控父卡.md");
  await writeFile(
    parentPath,
    [
      "---",
      "cssclasses:",
      "  - ad-card",
      "source: python",
      "task_id: plan-backfill-parent",
      "code: ad-ex.99",
      "title: 主控父卡",
      "status: in_progress",
      "agent: gemini-web:main",
      "---",
      "# 任务概览",
      "",
      "<!-- ad:status -->",
      "> [!ad-status] ● 进行中",
      "<!-- /ad:status -->",
      "",
      "# 进展与执行记录",
      "",
      "<!-- ad:interactions -->",
      "",
      "## 2026-12-01 20:57:12",
      "",
      "> [!ad-model] model",
      "> `Web` · `Gemini`",
      "",
      "- 云端派发协同子任务",
      "",
    ].join("\n"),
    "utf8",
  );

  const configPath = join(projectRoot, "agents.yaml");
  await writeFile(
    configPath,
    stringify({
      version: 1,
      agents: {
        codex: {
          displayName: "Codex",
          command: process.execPath,
          run: { args: [fixturePath, "codex-jsonl", "{modelArgs}", "{prompt}"] },
          resume: { args: [fixturePath, "codex-jsonl", "{modelArgs}", "{prompt}", "{session}"] },
          tiers: {
            fast: { model: "codex-fixture-fast", effort: "medium" },
            balanced: { model: "codex-fixture-balanced", effort: "high" },
            strong: { model: "codex-fixture-balanced", effort: "high" },
          },
          modelDefaults: { model: "codex-fixture-balanced", effort: "high" },
          modelFlags: { model: ["-m", "{value}"] },
          output: "codex-jsonl",
          instructionsFile: "AGENTS.md",
        },
        dsh: {
          displayName: "DeepSeek Harness",
          command: process.execPath,
          run: { args: [fixturePath, "invalid-format", "{prompt}"] },
          resume: { args: [fixturePath, "invalid-format", "{prompt}", "{session}"] },
          tiers: { balanced: { model: "dsh-fixture-balanced", effort: "high" } },
          modelDefaults: { model: "dsh-fixture-default", effort: "high" },
          modelEnv: { model: "DSH_MODEL", effort: "DSH_REASONING_EFFORT" },
          output: "codex-jsonl",
          instructionsFile: "AGENTS.md",
        },
      },
    }),
    "utf8",
  );
  const prevObsidian = process.env.AGENTDECK_OBSIDIAN_DIR;
  const prevState = process.env.AGENTDECK_STATE_DIR;
  const prevConfig = process.env.AGENTDECK_AGENTS_CONFIG;
  process.env.AGENTDECK_OBSIDIAN_DIR = vault;
  process.env.AGENTDECK_STATE_DIR = join(projectRoot, ".agentdeck/state");
  process.env.AGENTDECK_AGENTS_CONFIG = configPath;
  t.after(async () => {
    if (prevObsidian === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR;
    else process.env.AGENTDECK_OBSIDIAN_DIR = prevObsidian;
    if (prevState === undefined) delete process.env.AGENTDECK_STATE_DIR;
    else process.env.AGENTDECK_STATE_DIR = prevState;
    if (prevConfig === undefined) delete process.env.AGENTDECK_AGENTS_CONFIG;
    else process.env.AGENTDECK_AGENTS_CONFIG = prevConfig;
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }).catch(() => {});
  });

  const env = {
    AGENTDECK_AGENTS_CONFIG: configPath,
    AGENTDECK_OBSIDIAN_DIR: vault,
    AGENTDECK_STATE_DIR: join(projectRoot, ".agentdeck/state"),
  };

  // 1) Omitting model resolves from agents.yaml (codex -> codex-fixture-balanced) and configured DSH defaults
  const child1 = delegateTask({
    agent: "codex",
    callerAgent: "gemini-web:main",
    prompt: "Parallel child one",
    parent: parentPath,
    noCard: true,
    projectRoot,
    env,
  });
  assert.equal(child1.modelOverride, "codex-fixture-balanced");
  assert.equal(child1.effort, "high");

  const child2 = delegateTask({
    agent: "dsh",
    callerAgent: "gemini-web:main",
    prompt: "Parallel child two",
    parent: parentPath,
    noCard: true,
    projectRoot,
    env,
  });
  assert.equal(child2.modelOverride, "dsh-fixture-default");
  assert.equal(child2.effort, "high");

  const done1 = await waitUntilFinished(child1.id, projectRoot);
  assert.equal(done1.status, "completed");
  const done2 = await waitUntilFinished(child2.id, projectRoot);
  assert.equal(done2.status, "failed");

  const prompt1 = JSON.parse(
    await readFile(join(projectRoot, ".agentdeck", "raw", "by-id", child1.id, "round-01_prompt.json"), "utf8"),
  ) as { model: string | null };
  assert.equal(prompt1.model, "codex-fixture-balanced");
  const prompt2 = JSON.parse(
    await readFile(join(projectRoot, ".agentdeck", "raw", "by-id", child2.id, "round-01_prompt.json"), "utf8"),
  ) as { model: string | null };
  assert.equal(prompt2.model, "dsh-fixture-default");
  assert.match(await readFile(child1.logPath, "utf8"), /Model: codex-fixture-balanced/);
  assert.doesNotMatch(await readFile(child1.logPath, "utf8"), /Model: agent default/);

  const db = openDatabase(projectRoot);
  try {
    const run1 = db.prepare("SELECT model, effort FROM task_runs WHERE task_id = ?").get(child1.id) as { model: string; effort: string };
    assert.equal(run1.model, "codex-fixture-balanced");
    assert.equal(run1.effort, "high");
    const wire = db.prepare("SELECT effective_prompt, agent_reply FROM task_runs WHERE task_id=?").get(child1.id)!;
    assert.equal(wire.effective_prompt, (prompt1 as unknown as { effective_prompt: string }).effective_prompt);
    assert.ok(wire.agent_reply);
  } finally {
    db.close();
  }

  // 2) Wait for both detached workers to complete serialized backfill into the parent Markdown card
  const deadline = Date.now() + 20_000;
  let parentText = "";
  while (Date.now() < deadline) {
    parentText = await readFile(parentPath, "utf8");
    if (parentText.includes(`<!-- ad:sub:${child1.id} -->`) && parentText.includes(`<!-- ad:sub:${child2.id} -->`)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(parentText, new RegExp(`<!-- ad:sub:${child1.id} -->`));
  assert.match(parentText, new RegExp(`<!-- ad:sub:${child2.id} -->`));
  assert.match(parentText, /> \[!ad-model\] model/);
  assert.match(parentText, /> \[!ad-collab\]- 协作过程/);
  assert.match(parentText, /> > \[!ad-dispatch\]- 原始派单/);
  assert.match(parentText, /> > \[!ad-reply\]- 真实回复/);
  assert.match(parentText, /> > \[!ad-trace\]- 执行细节/);
  assert.doesNotMatch(parentText, /^### Subagent \d+$/m);
});

test("worker passes hub agents.local.yaml registry to runAgent when sourceRoot differs from projectRoot", async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-hub-reg-"));
  const sourceRoot = await mkdtemp(join(tmpdir(), "agentdeck-src-reg-"));
  const stateDir = join(projectRoot, ".agentdeck/state");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "agents.local.yaml"),
    stringify({
      version: 1,
      agents: {
        codex: {
          displayName: "Hub Local Codex",
          command: process.execPath,
          run: { args: [fixturePath, "codex-jsonl", "{prompt}"] },
          resume: { args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"] },
          output: "codex-jsonl",
          instructionsFile: "AGENTS.md",
        },
      },
    }),
    "utf8",
  );
  const prevState = process.env.AGENTDECK_STATE_DIR;
  const prevConfig = process.env.AGENTDECK_AGENTS_CONFIG;
  delete process.env.AGENTDECK_AGENTS_CONFIG;
  delete process.env.AGENTDECK_STATE_DIR;
  t.after(async () => {
    if (prevState === undefined) delete process.env.AGENTDECK_STATE_DIR;
    else process.env.AGENTDECK_STATE_DIR = prevState;
    if (prevConfig === undefined) delete process.env.AGENTDECK_AGENTS_CONFIG;
    else process.env.AGENTDECK_AGENTS_CONFIG = prevConfig;
    await rm(projectRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }).catch(() => {});
    await rm(sourceRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }).catch(() => {});
  });

  const task = delegateTask({
    agent: "codex",
    prompt: "Verify hub registry override",
    projectRoot,
    sourceRoot,
    permission: "read-only",
    noCard: true,
    env: {},
  });
  const done = await waitUntilFinished(task.id, projectRoot);
  assert.equal(done.status, "completed");
  assert.match(done.result ?? "", /Codex heard:[\s\S]*Verify hub registry override/);
});

test("a standalone worker can create a leaf under an arbitrarily nested coordinator", async t => {
  const root = await mkdtemp(join(tmpdir(), "agentdeck-hub-child-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const vault = join(root, "vault");
  const config = join(root, "agents.yaml");
  const args = [fixturePath, "codex-jsonl", "{prompt}"];
  await writeFile(config, stringify({ version: 1, agents: { fake: { displayName: "Fake", command: process.execPath,
    run: { args }, resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" } } }));
  const context = { projectRoot: root, obsidianDir: vault };
  initProject({ ...context, name: "Alpha", code: "al", lang: "en" });
  let parent = "Projects/Alpha/Alpha.md";
  for (let level = 1; level <= 4; level++) {
    parent = upsertSubHub({ ...context, title: "Branch " + level, parent }).code!;
  }
  const child = delegateTask({
    agent: "fake", title: "Leaf", prompt: "Verify the standalone task.", parent, standaloneCard: true,
    projectRoot: root, env: { AGENTDECK_AGENTS_CONFIG: config, AGENTDECK_OBSIDIAN_DIR: vault },
  });
  assert.equal(child.depth, 1);
  assert.equal(child.code, parent + ".1");
  assert.equal(child.parentId, undefined);
  assert.equal((await waitUntilFinished(child.id, root)).status, "completed");
  const note = await readFile(join(vault, "Projects", "Alpha", child.code + "_Leaf.md"), "utf8");
  assert.ok(note.split("\n").includes("parent: " + parent));
});
