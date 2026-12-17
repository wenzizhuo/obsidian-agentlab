import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { claimPaths, heartbeatClaims, releaseClaims } from "../../src/core/claims.js";
import { openDatabase } from "../../src/core/database.js";
import { delegateTask, getTask, waitForTask, runtimeIssues, markTaskRunning, setTaskAgentProcess, listTaskMessages, replyToTask } from "../../src/core/tasks.js";
import { stageCommand, updateCommand } from "../../src/core/commands.js";
import { compactContextMap } from "../../src/worker.js";

function setup(t: TestContext) {
  const projectRoot = mkdtempSync(join(tmpdir(), "deck-runtime-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
  const config = join(projectRoot, "mock.yaml");
  const args = [fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url)), "codex-jsonl", "{prompt}"];
  const mock = { displayName: "Mock", command: process.execPath, run: { args },
    resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" };
  writeFileSync(config, JSON.stringify({ version: 1, agents: { mock, other: mock } }));
  return { projectRoot, agent: "mock", prompt: "Inspect fixture", env: { AGENTDECK_AGENTS_CONFIG: config } };
}

test("controller retries, detached receipt, and follow-up preserve one run per request", async t => {
  const input = { ...setup(t), requestId: "stable" };
  const root = input.projectRoot;
  const task = delegateTask(input);
  assert.equal(delegateTask(input).id, task.id);
  assert.throws(() => delegateTask({ ...input, prompt: "changed" }), /Conflicting/);
  assert.equal((await waitForTask(task.id, 20000, root)).task.status, "completed");
  assert.equal(delegateTask(input).id, task.id);
  assert.equal(markTaskRunning(task.id, root), undefined);
  replyToTask(task.id, "follow up", input);
  assert.equal((await waitForTask(task.id, 20000, root)).task.status, "completed");
  assert.deepEqual(listTaskMessages(task.id, root).map(m => m.role), ["user","assistant","user","assistant"]);
});

test("closed parent, orphaned process and queued commands are audited without rewriting evidence", t => {
  const input = setup(t);
  const root = input.projectRoot;
  const db = openDatabase(root);
  try {
    db.exec(`INSERT INTO tasks (id,agent,prompt,status,task_file,log_path,created_at,updated_at)
      VALUES ('parent','mock','x','running','p','log','now','now');
      INSERT INTO tasks (id,agent,prompt,status,task_file,log_path,created_at,updated_at,parent_id,no_card,worker_pid)
      VALUES ('child','other','y','running','c','log','now','now','parent',1,2147483646)`);
    // Cancellation rewrites task_file. Keep both fixtures inside the temporary hub.
    for (const id of ["parent", "child"]) {
      db.prepare("UPDATE tasks SET task_file=?,log_path=? WHERE id=?")
        .run(join(root, id + ".md"), join(root, id + ".log"), id);
    }
    const staged = stageCommand({taskId:"parent", command:"x", purpose:"fixture"}, root);
    const submitted = stageCommand({taskId:"parent", command:"y", purpose:"fixture"}, root);
    updateCommand(submitted.id, {revision:0,status:"submitted",refId:"r"}, root);
    assert.throws(() => updateCommand(submitted.id,{revision:1,status:"staged"},root), /transition/);
    assert.throws(() => updateCommand(submitted.id,{revision:1,status:"running",refId:"other"},root), /conflict/);
    db.exec("UPDATE tasks SET status='closed' WHERE id='parent'");
    mkdirSync(join(root, "Projects", "Demo"), { recursive: true });
    writeFileSync(join(root, "Projects", "Demo", "ad-xx.1_Hub.md"),
      "---\nad_type: sub_hub\ncode: ad-xx.1\ntask_id: parent\nstatus: archived\n---\n");
    const audit = runtimeIssues(root);
    assert.equal(audit.commands.length, 2);
    assert.equal(audit.commands[0]?.card?.status, "archived");
    assert.equal(audit.workers[0]?.parent_card?.type, "sub_hub");
    assert.equal(audit.workers[0]?.parent_status, "closed");
    assert.equal(runtimeIssues(root).workers.length, 1);
    assert.equal(getTask("child",root).status,"orphaned");
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id='child'").get()?.status,"running");
    assert.throws(() => updateCommand(staged.id,{revision:0,status:"submitted",refId:"r"},root), /inactive/);
    db.exec("UPDATE tasks SET status='queued' WHERE id='child'");
    assert.throws(() => markTaskRunning("child",root), /closed/);
    db.exec("UPDATE tasks SET status='cancelled' WHERE id='child'");
    setTaskAgentProcess("child",123,root);
    assert.equal(getTask("child",root).agentPid,undefined);
  } finally { db.close(); }
});

test("compact map retains chunk IDs and skips long path lists", () => {
  const map = "# Deck Core context map\n| [Dispatch](./dispatch.md) | " + "long-path".repeat(400);
  assert.match(compactContextMap(map), /dispatch: Dispatch/);
  assert.doesNotMatch(compactContextMap(map), /long-path/);
  assert.equal(compactContextMap("small"), "small");
});

test("controller can exit before the worker and a new client can collect the receipt", async t => {
  const input = setup(t);
  const script = `import {delegateTask} from "./src/core/tasks.ts";
    const task = delegateTask(JSON.parse(process.argv[1]));
    console.log(task.id);`;
  const id = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script,
    JSON.stringify({...input,env:{...input.env,FAKE_AGENT_DELAY_MS:"300"}})],
    {encoding:"utf8",windowsHide:true,timeout:15000}).trim();
  const result = await waitForTask(id, 20000, input.projectRoot);
  assert.equal(result.task.status,"completed");
  assert.equal(listTaskMessages(id,input.projectRoot).length,2);
});

test("two sessions cannot release each other's leases and a child cannot widen scope", t => {
  const input = setup(t);
  const projectRoot = input.projectRoot;
  const db = openDatabase(projectRoot);
  try {
    db.prepare(`INSERT INTO tasks (id,agent,prompt,status,task_file,log_path,created_at,updated_at,scope_json,permission,source_root)
      VALUES ('owner','mock','inspect','running','p','log','now','now','["allowed/**"]','workspace-write',?)`).run(projectRoot);
  } finally { db.close(); }
  const a = {agent:"mock", sessionId:"A", projectRoot};
  const b = {...a, sessionId:"B"};
  const spec = {interactive:true, taskId:"owner", paths:["allowed/a.ts"], intent:"edit"};
  assert.equal(claimPaths({...a,...spec})[0]?.taskId,"owner");
  assert.throws(() => claimPaths({...b,...spec}));
  assert.throws(() => claimPaths({...a,...spec,paths:["elsewhere.ts"]}),/outside/);
  assert.equal(releaseClaims(b),0);
  assert.equal(heartbeatClaims(a),1);
  assert.equal(releaseClaims(a),1);
  assert.equal(claimPaths({...b,...spec}).length,1);
  assert.equal(releaseClaims(b),1);
  assert.throws(() => delegateTask({...input,agent:"other",permission:"workspace-write",
    scope:["elsewhere.ts"],env:{...input.env,AGENTDECK_TASK_ID:"owner"}}),/expand delegated scope/);
});
