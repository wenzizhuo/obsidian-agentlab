import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimPaths, listActiveClaims } from "../../src/core/claims.js";
import { openDatabase } from "../../src/core/database.js";
import { installClaudeClaimHook, installAntigravityIntegration } from "../../src/core/hooks.js";
import { refreshWorkbench } from "../../src/core/workbench.js";
import {
  finishExecution,
  freshTaskRuns,
  isExecutionRunFresh,
  recordExecutionActivity,
  startExecution,
  DEFAULT_INTERACTIVE_INACTIVITY_MS,
} from "../../src/core/execution.js";

function setup(t: TestContext) {
  const projectRoot = mkdtempSync(join(tmpdir(), "deck-execution-"));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const db = openDatabase(projectRoot);
  const insert = db.prepare(`INSERT INTO tasks
    (id, agent, status, prompt, task_file, log_path, created_at, updated_at, title, model_override, effort)
    VALUES (?, ?, ?, 'prompt', 'task.json', 'log', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?, ?, ?)`);
  insert.run("t1", "codex", "running", "Task one", "old-model", "high");
  insert.run("t2", "codex", "running", "Task two", "old-model", "high");
  db.close();
  return { projectRoot };
}

function freshAt(projectRoot: string, nowMs: number) {
  const db = openDatabase(projectRoot);
  try {
    return freshTaskRuns(db, { nowMs });
  } finally {
    db.close();
  }
}

function insertClaim(projectRoot: string, id: string, owner: string, taskId: string, cardRef: string, expiry: string) {
  const db = openDatabase(projectRoot);
  try {
    db.prepare(`INSERT INTO claims
      (id, owner_key, agent, task_id, card_ref, path_pattern, intent, created_at, heartbeat_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'src/**', 'test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)`)
      .run(id, owner, owner.startsWith("agent:") ? owner.split("/")[0]!.slice(6) : "codex", taskId, cardRef, expiry);
  } finally {
    db.close();
  }
}

test("continuous starts dedupe, reads never create runs, and silence expiry does not revive old runs", t => {
  const { projectRoot } = setup(t);
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  // A read/activity with no recorded execution must not create a run.
  assert.equal(recordExecutionActivity({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base,
  }), 0);
  const db = openDatabase(projectRoot);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM task_runs").get() as { c: number }).c, 0);
  db.close();

  const first = startExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1",
    executionKind: "interactive", model: "model-a", effort: "high", nowMs: base,
  });
  assert.equal(first.created, true);
  assert.equal(first.ownershipChanged, false);
  const repeated = startExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1",
    executionKind: "interactive", nowMs: base + 60_000,
  });
  assert.equal(repeated.created, false);
  assert.equal(repeated.runId, first.runId);
  let runs = freshAt(projectRoot, base + 60_000);
  assert.deepEqual(runs.map(run => run.id), [first.runId]);
  runs = [];
  const afterExpiry = freshAt(projectRoot, base + 5 * 60_000 + DEFAULT_INTERACTIVE_INACTIVITY_MS + 1);
  assert.equal(afterExpiry.length, 0);
  // Exact boundary remains fresh, one millisecond later it expires.
  assert.equal(isExecutionRunFresh({
    status: "running", execution_kind: "interactive", started_at: new Date(base).toISOString(),
    last_activity_at: new Date(base).toISOString(),
  }, "running", base + DEFAULT_INTERACTIVE_INACTIVITY_MS), true);
  assert.equal(isExecutionRunFresh({
    status: "running", execution_kind: "interactive", started_at: new Date(base).toISOString(),
    last_activity_at: new Date(base).toISOString(),
  }, "running", base + DEFAULT_INTERACTIVE_INACTIVITY_MS + 1), false);

  const late = base + 60_000 + DEFAULT_INTERACTIVE_INACTIVITY_MS + 60_000;
  assert.equal(recordExecutionActivity({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: late,
  }), 0, "a heartbeat after expiry must not extend the run");
  const resumed = startExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1",
    executionKind: "interactive", nowMs: late,
  });
  assert.equal(resumed.created, true);
  assert.notEqual(resumed.runId, first.runId, "resume after expiry uses a distinct run identity");
  const check = openDatabase(projectRoot);
  try {
    assert.equal((check.prepare("SELECT status FROM task_runs WHERE id = ?").get(first.runId!) as { status: string }).status, "failed");
    assert.equal((check.prepare("SELECT error FROM task_runs WHERE id = ?").get(first.runId!) as { error: string }).error, "interactive inactivity expiry");
    assert.equal((check.prepare("SELECT status FROM task_runs WHERE id = ?").get(resumed.runId!) as { status: string }).status, "running");
  } finally {
    check.close();
  }
  // Late heartbeat for the ended run still does nothing.
  assert.equal(recordExecutionActivity({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: late + 1000,
  }), 0);
});

test("completed pending review, closed and cancelled cards stop driving busy state", t => {
  const { projectRoot } = setup(t);
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base });
  assert.equal(freshAt(projectRoot, base).length, 1);
  for (const status of ["completed", "closed", "cancelled"]) {
    const db = openDatabase(projectRoot);
    db.prepare("UPDATE tasks SET status = ? WHERE id = 't1'").run(status);
    db.close();
    assert.equal(freshAt(projectRoot, base).length, 0, status);
  }
});

test("ownership transfers only on explicit/unambiguous execution start and clears unknown new-owner metadata", t => {
  const { projectRoot } = setup(t);
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base, model: "m1", effort: "high" });
  const blocked = startExecution({
    projectRoot, taskId: "t1", agent: "claude", sessionId: "s2", nowMs: base + 1000,
  });
  assert.equal(blocked.ownershipChanged, false);
  assert.equal(blocked.competing, true);
  let db = openDatabase(projectRoot);
  assert.equal((db.prepare("SELECT agent FROM tasks WHERE id = 't1'").get() as { agent: string }).agent, "codex");
  db.close();

  const takeover = startExecution({
    projectRoot, taskId: "t1", agent: "claude", sessionId: "s2", nowMs: base + 2000, takeover: true,
    model: "unknown", effort: "default",
  });
  assert.equal(takeover.ownershipChanged, true);
  db = openDatabase(projectRoot);
  try {
    const row = db.prepare("SELECT agent, model_override, effort, observed_model FROM tasks WHERE id = 't1'")
      .get() as { agent: string; model_override: string | null; effort: string | null; observed_model: string | null };
    assert.equal(row.agent, "claude");
    assert.equal(row.model_override, null);
    assert.equal(row.effort, null);
    assert.equal(row.observed_model, null);
    const run = db.prepare("SELECT model, effort, execution_kind FROM task_runs WHERE id = ?").get(takeover.runId!) as
      { model: string | null; effort: string | null; execution_kind: string };
    assert.equal(run.model, null);
    assert.equal(run.effort, null);
    assert.equal(run.execution_kind, "interactive");
  } finally {
    db.close();
  }
});

test("finish is idempotent and releases only the ending task/session's own leases", t => {
  const { projectRoot } = setup(t);
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  const expiry = "2026-06-02T00:00:00.000Z";
  startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base });
  insertClaim(projectRoot, "c-own", "agent:codex/s1", "t1", "ad-x.1", expiry);
  insertClaim(projectRoot, "c-other-task", "agent:codex/s1", "t2", "ad-x.2", expiry);
  insertClaim(projectRoot, "c-other-session", "agent:codex/s2", "t1", "ad-x.1", expiry);
  const finished = finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", cardRef: "ad-x.1",
    nowMs: base + 1000,
  });
  assert.equal(finished, 1);
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", cardRef: "ad-x.1",
    nowMs: base + 2000,
  }), 0, "repeated finish is idempotent");
  const db = openDatabase(projectRoot);
  try {
    const ids = (db.prepare("SELECT id FROM claims ORDER BY id").all() as Array<{ id: string }>).map(row => row.id);
    assert.deepEqual(ids, ["c-other-session", "c-other-task"]);
    const run = db.prepare("SELECT status, finished_at FROM task_runs ORDER BY id LIMIT 1").get() as
      { status: string; finished_at: string };
    assert.equal(run.status, "completed");
    assert.ok(run.finished_at);
  } finally {
    db.close();
  }
});

test("Core workbench busy count uses fresh execution evidence, not in_progress alone", t => {
  const root = mkdtempSync(join(tmpdir(), "deck-workbench-exec-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(join(root, "项目", "Demo"), { recursive: true });
  writeFileSync(join(root, "工作台.md"), [
    "---", "cssclasses: [ad-home]", "---", "",
    "<!-- ad:dashboard-stats -->", "placeholder", "<!-- /ad:dashboard-stats -->", "",
    "<!-- ad:projects -->", "placeholder", "<!-- /ad:projects -->", "",
  ].join("\n"));
  writeFileSync(join(root, "项目", "Demo", "ad-d.1_Task.md"), [
    "---", "task_id: task-d", "code: ad-d.1", "title: Task", "project: Demo",
    "status: in_progress", "---", "",
  ].join("\n"));
  const db = openDatabase(root);
  db.prepare(`INSERT INTO tasks (id, agent, status, prompt, task_file, log_path, created_at, updated_at, title)
    VALUES ('task-d', 'codex', 'running', 'Task', 'task.json', 'log', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'Task')`).run();
  db.close();
  refreshWorkbench(root, root, undefined, "zh");
  assert.match(readFileSync(join(root, "工作台.md"), "utf8"), /<b>推进中<\/b> 0/);
  // A real recorded execution is needed for the busy indicator.
  const now = Date.now();
  startExecution({ projectRoot: root, taskId: "task-d", agent: "codex", sessionId: "s", nowMs: now });
  refreshWorkbench(root, root, undefined, "zh");
  assert.match(readFileSync(join(root, "工作台.md"), "utf8"), /<b>推进中<\/b> 1/);
});

test("local hook installers wire start, tool activity, and exit lifecycle events", t => {
  const root = mkdtempSync(join(tmpdir(), "deck-hooks-exec-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  installClaudeClaimHook(root);
  const claudeSettings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")) as {
    hooks?: Record<string, unknown>;
  };
  const serialized = JSON.stringify(claudeSettings.hooks);
  assert.match(serialized, /agentdeck-execution-hook\.mjs/);
  for (const event of ["SessionStart", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"]) {
    assert.ok(serialized.includes(event), event);
  }
  assert.equal(existsSync(join(root, ".claude", "hooks", "agentdeck-execution-hook.mjs")), true);
  installAntigravityIntegration(root, { command: "node", args: ["agentdeck.mjs", "mcp"] });
  const antigravityHooks = JSON.parse(readFileSync(join(root, ".agents", "hooks.json"), "utf8")) as {
    "agentdeck-claim-guard": { PreToolUse: unknown[]; SessionStart: unknown[] };
  };
  const agSerialized = JSON.stringify(antigravityHooks["agentdeck-claim-guard"]);
  assert.match(agSerialized, /agentdeck-execution-hook\.mjs activity/);
  assert.match(agSerialized, /agentdeck-execution-hook\.mjs start/);
  assert.equal(existsSync(join(root, ".claude", "hooks", "agentdeck-claim-guard.mjs")), true);
  assert.equal(existsSync(join(root, ".claude", "hooks", "agentdeck-session-prime.mjs")), true);
});

test("heartbeats require the correct agent and session even with a run ID", t => {
  const { projectRoot } = setup(t);
  const base = Date.now() - 5000;
  const input = { projectRoot, taskId: "t1", agent: "codex", sessionId: "s1" };
  const { runId } = startExecution({ ...input, nowMs: base });
  for (const wrong of [{ sessionId: "s2" }, { agent: "dsh" }, { sessionId: undefined }]) {
    assert.equal(recordExecutionActivity({ ...input, runId, ...wrong }), 0);
  }
  assert.equal(freshAt(projectRoot, base + 1000)[0].last_activity_at, new Date(base).toISOString());
  assert.equal(recordExecutionActivity({ ...input, runId }), 1);
});

test("stale finish after reopen preserves the new run and its generation-bound lease", t => {
  const { projectRoot } = setup(t);
  const base = Date.now() - 60_000;
  const first = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base });
  finishExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: base + 1000 });
  const second = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base + 2000 });
  const unbound = { projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base + 2500 };
  assert.equal(recordExecutionActivity(unbound), 0);
  assert.equal(finishExecution(unbound), 0);
  claimPaths({
    projectRoot, agent: "codex", taskId: "t1", interactive: true, sessionId: "s1",
    paths: ["src/new-lease.ts"], intent: "B generation lease",
  });
  assert.equal(listActiveClaims(projectRoot).length, 1);
  const stale = finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: base + 3000,
  });
  assert.equal(stale, 0);
  assert.equal(listActiveClaims(projectRoot).length, 1, "B lease must survive A's stale finish");
  const db = openDatabase(projectRoot);
  try {
    assert.equal((db.prepare("SELECT status FROM task_runs WHERE id = ?").get(second.runId!) as { status: string }).status, "running");
  } finally {
    db.close();
  }
  const valid = finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: second.runId, nowMs: base + 4000,
  });
  assert.equal(valid, 1);
  assert.equal(listActiveClaims(projectRoot).length, 0);
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: second.runId, nowMs: base + 5000,
  }), 0);
  assert.equal(recordExecutionActivity({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: base + 6000,
  }), 0);
});

test("interactive finish without a session cannot finish dispatch or release its task lease", t => {
  const { projectRoot } = setup(t);
  const base = Date.now() - 60_000;
  const db = openDatabase(projectRoot);
  let dispatchRunId: number;
  let legacyRunId: number;
  try {
    const inserted = db.prepare(`INSERT INTO task_runs
      (task_id, agent, model, effort, resumed, status, started_at, execution_kind, session_id, last_activity_at)
      VALUES ('t1', 'codex', NULL, NULL, 0, 'running', ?, 'dispatch', NULL, ?)`)
      .run(new Date(base).toISOString(), new Date(base).toISOString());
    dispatchRunId = Number(inserted.lastInsertRowid);
    const legacy = db.prepare(`INSERT INTO task_runs
      (task_id, agent, model, effort, resumed, status, started_at, execution_kind, session_id, last_activity_at)
      VALUES ('t1', 'codex', NULL, NULL, 0, 'running', ?, NULL, NULL, ?)`)
      .run(new Date(base).toISOString(), new Date(base).toISOString());
    legacyRunId = Number(legacy.lastInsertRowid);
  } finally {
    db.close();
  }
  claimPaths({
    projectRoot, agent: "codex", taskId: "t1", interactive: false,
    paths: ["src/worker.ts"], intent: "worker task lease",
  });
  assert.equal(listActiveClaims(projectRoot).length, 1);
  const finished = finishExecution({
    projectRoot, taskId: "t1", agent: "codex", nowMs: base + 1000,
  });
  assert.equal(finished, 0);
  const check = openDatabase(projectRoot);
  try {
    assert.equal((check.prepare("SELECT status FROM task_runs WHERE id = ?").get(dispatchRunId) as { status: string }).status, "running");
    assert.equal((check.prepare("SELECT status FROM task_runs WHERE id = ?").get(legacyRunId) as { status: string }).status, "running");
  } finally {
    check.close();
  }
  assert.equal(listActiveClaims(projectRoot).length, 1);
  // Legitimate dispatch cleanup uses the verified dispatch run ID and kind.
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", runId: dispatchRunId,
    executionKind: "dispatch", nowMs: base + 2000,
  }), 1);
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", runId: dispatchRunId,
    executionKind: "dispatch", nowMs: base + 3000,
  }), 0);
  assert.equal(listActiveClaims(projectRoot).length, 0);
  const after = openDatabase(projectRoot);
  try {
    assert.equal((after.prepare("SELECT status FROM task_runs WHERE id = ?").get(dispatchRunId) as { status: string }).status, "completed");
    assert.equal((after.prepare("SELECT status FROM task_runs WHERE id = ?").get(legacyRunId) as { status: string }).status, "running");
  } finally {
    after.close();
  }
});

test("finish identity mismatch and two-session isolation leave unrelated runs and leases intact", t => {
  const { projectRoot } = setup(t);
  const base = Date.now() - 60_000;
  const first = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base });
  const second = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s2", nowMs: base + 1000 });
  claimPaths({ projectRoot, agent: "codex", taskId: "t1", interactive: true, sessionId: "s1", paths: ["src/a.ts"], intent: "s1 lease" });
  claimPaths({ projectRoot, agent: "codex", taskId: "t1", interactive: true, sessionId: "s2", paths: ["src/b.ts"], intent: "s2 lease" });
  assert.equal(listActiveClaims(projectRoot).length, 2);
  for (const mismatched of [
    { agent: "claude", sessionId: "s1", runId: first.runId },
    { agent: "codex", sessionId: "wrong", runId: first.runId },
    { agent: "codex", sessionId: "s1", runId: second.runId },
    { agent: "codex", sessionId: "s1", runId: 999999 },
    { agent: undefined, sessionId: "s1", runId: first.runId },
  ]) {
    assert.equal(finishExecution({
      projectRoot, taskId: "t1", executionKind: "interactive", nowMs: base + 2000,
      ...mismatched,
    }), 0);
  }
  assert.equal(finishExecution({
    projectRoot, taskId: "t2", agent: "codex", sessionId: "s1", runId: first.runId,
    executionKind: "interactive", nowMs: base + 2000,
  }), 0);
  assert.equal(listActiveClaims(projectRoot).length, 2);
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId,
    executionKind: "interactive", nowMs: base + 3000,
  }), 1);
  assert.equal(listActiveClaims(projectRoot).length, 1);
  assert.equal(listActiveClaims(projectRoot)[0]?.executionRunId, second.runId);
  assert.equal(listActiveClaims(projectRoot)[0]?.path, "src/b.ts");
  const db = openDatabase(projectRoot);
  try {
    assert.equal((db.prepare("SELECT status FROM task_runs WHERE id = ?").get(second.runId!) as { status: string }).status, "running");
  } finally {
    db.close();
  }
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId,
    executionKind: "interactive", nowMs: base + 4000,
  }), 0);
  assert.equal(finishExecution({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s2", runId: second.runId,
    executionKind: "interactive", nowMs: base + 5000,
  }), 1);
  assert.equal(listActiveClaims(projectRoot).length, 0);
});

test("completed pending review hides interactive residuals but keeps a live dispatch worker", t => {
  const { projectRoot } = setup(t);
  const base = Date.now() - 60_000;
  const interactive = startExecution({ projectRoot, taskId: "t2", agent: "codex", sessionId: "s", nowMs: base });
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET status = 'completed' WHERE id = 't2'").run();
    const dispatch = db.prepare(`INSERT INTO task_runs
      (task_id, agent, model, effort, resumed, status, started_at, execution_kind, session_id, last_activity_at)
      VALUES ('t1', 'codex', NULL, NULL, 0, 'running', ?, 'dispatch', NULL, ?)`)
      .run(new Date(base).toISOString(), new Date(base).toISOString());
    db.prepare("UPDATE tasks SET status = 'completed' WHERE id = 't1'").run();
    assert.equal(freshAt(projectRoot, base + 1000).length, 0);
    db.prepare("UPDATE tasks SET worker_pid = ? WHERE id = 't1'").run(process.pid);
    const fresh = freshAt(projectRoot, base + 1000);
    assert.deepEqual(fresh.map(run => run.id), [Number(dispatch.lastInsertRowid)]);
    assert.ok(!fresh.some(run => run.id === interactive.runId));
  } finally {
    db.close();
  }
});

test("reopen creates a distinct run while old heartbeats and residual leases do not affect it", t => {
  const { projectRoot } = setup(t);
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  const first = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base });
  finishExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base + 1000 });
  let db = openDatabase(projectRoot);
  db.prepare("UPDATE tasks SET status = 'completed' WHERE id = 't1'").run();
  db.close();
  const reopened = startExecution({ projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", nowMs: base + 2000 });
  assert.equal(reopened.created, true);
  assert.notEqual(reopened.runId, first.runId);
  assert.equal(recordExecutionActivity({
    projectRoot, taskId: "t1", agent: "codex", sessionId: "s1", runId: first.runId, nowMs: base + 3000,
  }), 0);
  db = openDatabase(projectRoot);
  try {
    const status = (db.prepare("SELECT status FROM tasks WHERE id = 't1'").get() as { status: string }).status;
    assert.equal(status, "running");
    assert.equal((db.prepare("SELECT COUNT(*) AS c FROM task_runs WHERE task_id = 't1' AND status = 'running'").get() as { c: number }).c, 1);
  } finally {
    db.close();
  }
});

test("explicit review keeps completed workflow, expires, and only finishes with matching kind", t => {
  const {projectRoot} = setup(t);
  const db = openDatabase(projectRoot);
  db.exec("UPDATE tasks SET status='completed', agent='codex' WHERE id='t1'");
  db.close();
  const base = Date.now();
  const input = {projectRoot,taskId:"t1",agent:"dsh",sessionId:"s",executionKind:"review" as const};
  const review = startExecution({...input,nowMs:base});
  assert.equal(review.ownershipChanged,false);
  const claim = {...input, interactive:true, paths:["src/review.ts"], intent:"Review fix"};
  assert.throws(() => claimPaths({...claim,sessionId:"unrelated"}), /refused/);
  claimPaths(claim);
  assert.equal(listActiveClaims(projectRoot)[0]?.executionRunId, review.runId);
  assert.equal(freshAt(projectRoot,base)[0]?.task_status,"completed");
  assert.equal(freshAt(projectRoot,base+DEFAULT_INTERACTIVE_INACTIVITY_MS+1).length,0);
  assert.equal(finishExecution({...input,executionKind:"interactive",runId:review.runId}),0);
  assert.equal(finishExecution({...input,runId:review.runId}),1);
  assert.equal(listActiveClaims(projectRoot).length,0);
});
