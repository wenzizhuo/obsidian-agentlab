import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { stringify } from "yaml";
import { listActiveClaims } from "../../src/core/claims.js";
import { openDatabase } from "../../src/core/database.js";
import { listTaskNotices } from "../../src/core/notices.js";
import {
  delegateTask,
  getTaskLineage,
  handoffNotePath,
  isAllowanceError,
  reassignTask,
  replyToTask,
  waitForTask,
} from "../../src/core/tasks.js";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "fake-agent.mjs",
);

function git(projectRoot: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", projectRoot, ...args], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

/** A fake agent; extra run arguments switch on the QUOTA or HANDOFF behaviour. */
function fakeAgent(extra: string[] = [], withUsage = false) {
  return {
    displayName: "Fake",
    command: process.execPath,
    run: { args: [fixturePath, "codex-jsonl", "{prompt}", "", ...extra] },
    resume: { args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"] },
    ...(withUsage ? { usage: { file: "usage.json" } } : {}),
    output: "codex-jsonl",
    instructionsFile: "AGENTS.md",
  };
}

async function project(agents: Record<string, object>): Promise<{ root: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(join(tmpdir(), "agentdeck-handoff-"));
  const configPath = join(root, "agents.yaml");
  await writeFile(configPath, stringify({ version: 1, agents }), "utf8");
  await writeFile(join(root, ".gitignore"), "agents.yaml\ncodex-home/\n.agentdeck/\n", "utf8");
  await writeFile(join(root, "README.md"), "start\n", "utf8");
  git(root, "init", "-b", "main");
  git(root, "add", ".");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial");
  const state = join(root, ".agentdeck", "state");
  await mkdir(state, { recursive: true });
  await saveQuota(root, 0);
  return { root, env: { AGENTDECK_AGENTS_CONFIG: configPath } };
}

function saveQuota(root: string, remainingPercent: number) {
  return writeFile(join(root, ".agentdeck", "state", "usage.json"), JSON.stringify({
    observedAt: new Date().toISOString(),
    windows: [{ name: "weekly", remainingPercent }],
  }));
}

async function cleanup(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test("allowance errors are recognised, ordinary failures are not", () => {
  assert.ok(isAllowanceError("codex exited with code 1. Output: {\"message\":\"Your workspace is out of credits.\"}"));
  assert.ok(isAllowanceError("You've hit your usage limit. Try again at 3pm."));
  assert.ok(isAllowanceError("429 Too Many Requests"));
  assert.ok(!isAllowanceError("TypeError: cannot read properties of undefined"));
});

test("an agent that runs out of credits mid-task is taken over on the same branch", async () => {
  const { root, env } = await project({ quitter: fakeAgent(["QUOTA"]), finisher: fakeAgent() });
  try {
    const delegated = delegateTask({
      agent: "quitter",
      callerAgent: "test",
      prompt: "build the widget",
      scope: ["work/**"],
      projectRoot: root,
      env: { ...env, FAKE_EDIT_PATH: "work/widget.txt" },
    });
    const task = (await waitForTask(delegated.id, 60_000, root)).task;
    assert.equal(task.status, "completed", task.error ?? "task did not complete");
    assert.equal(task.agent, "finisher");
    assert.equal(task.reassignments, 1);
    assert.match(task.handoffReason ?? "", /quitter ran out of allowance: .*out of credits/);
    // The new agent started from the handoff, which carries the original request.
    assert.match(task.result ?? "", /handed this task to you from quitter/);
    assert.match(task.result ?? "", /## Original request\n\nbuild the widget/);
    assert.deepEqual(getTaskLineage(task.id, root), ["test", "finisher"]);
    assert.equal(task.totalUsage.runs, 2);
    assert.equal(task.totalUsage.runsWithoutUsage, 1, "the run that died reported no usage");
    // The quitter's work was saved before the handoff and survives on the same branch.
    assert.match(git(root, "log", "--format=%s", task.branchName ?? ""), /save task-/);
    assert.equal(git(root, "show", `${task.branchName}:work/widget.txt`), "edited by fake agent");
    assert.ok(existsSync(handoffNotePath(task.id, root)));
    assert.ok(listTaskNotices(task.id, root).some((notice) => notice.kind === "handoff" && /quitter to finisher/.test(notice.message)));
    assert.deepEqual(listActiveClaims(root), []);
    assert.equal(existsSync(task.worktreePath ?? ""), false);
  } finally {
    await cleanup(root);
  }
});

test("with nobody available the task waits, skips agents out of allowance, and can be reassigned by hand", async () => {
  const { root, env } = await project({
    quitter: fakeAgent(["QUOTA"]),
    caller: fakeAgent(),
    spare: fakeAgent([], true),
  });
  try {
    const delegated = delegateTask({
      agent: "quitter",
      callerAgent: "caller",
      prompt: "tidy the docs",
      projectRoot: root,
      env,
    });
    const waiting = (await waitForTask(delegated.id, 30_000, root)).task;
    assert.equal(waiting.status, "needs_reassignment");
    assert.match(waiting.handoffReason ?? "", /out of credits/);
    const notice = listTaskNotices(delegated.id, root).find((item) => item.kind === "handoff");
    assert.match(notice?.message ?? "", /no other agent is available \(skipped: spare \(weekly window at 0% remaining\)\)/);
    const note = await readFile(handoffNotePath(delegated.id, root), "utf8");
    assert.match(note, /- From: quitter/);
    assert.match(note, /## Original request\n\ntidy the docs/);

    await assert.rejects(
      reassignTask(delegated.id, { projectRoot: root, env, agent: "caller" }),
      /already in this task's delegation chain/,
    );
    await saveQuota(root, 90);
    await reassignTask(delegated.id, { projectRoot: root, env, agent: "spare" });
    const done = (await waitForTask(delegated.id, 30_000, root)).task;
    assert.equal(done.status, "completed", done.error ?? "manual reassignment failed");
    assert.equal(done.agent, "spare");
  } finally {
    await cleanup(root);
  }
});

test("a checkpoint HANDOFF reply and an already-exhausted agent both hand off cleanly", async () => {
  // finisher is listed first, so it is the automatic choice for both handoffs.
  const { root, env } = await project({
    finisher: fakeAgent(),
    checkpointer: fakeAgent(["HANDOFF"]),
    exhausted: fakeAgent([], true),
  });
  try {
    const stopped = delegateTask({ agent: "checkpointer", callerAgent: "test", prompt: "first job", projectRoot: root, env });
    const exhausted = delegateTask({ agent: "exhausted", callerAgent: "test", prompt: "second job", projectRoot: root, env });
    const [first, second] = await Promise.all([
      waitForTask(stopped.id, 30_000, root),
      waitForTask(exhausted.id, 30_000, root),
    ]);
    assert.equal(first.task.status, "completed", first.task.error ?? "");
    assert.match(first.task.handoffReason ?? "", /checkpointer stopped at a checkpoint to hand off: five-hour window at 5% remaining/);
    assert.match(first.task.result ?? "", /## Last reply from the previous agent\n\nHANDOFF:/);
    assert.equal(first.task.agent, "finisher");

    assert.equal(second.task.status, "completed", second.task.error ?? "");
    assert.match(second.task.handoffReason ?? "", /exhausted was at its allowance threshold before starting/);
    assert.equal(second.task.agent, "finisher");
    assert.equal(second.task.totalUsage.runs, 1, "the exhausted agent was never started");
  } finally {
    await cleanup(root);
  }
});

test("human authorization overrides a positive reserve once and records the audit reason", async t => {
  const adapter = fakeAgent([], true);
  adapter.run.args.push("{modelArgs}");
  const { root, env } = await project({
    codex: { ...adapter, modelAliases: { "review": "fixture-model" }, modelFlags: { model: ["-m", "{value}"] } },
    spare: fakeAgent([], true),
  });
  t.after(() => cleanup(root));
  await saveQuota(root, 5);
  const input = { agent: "codex", callerAgent: "controller", prompt: "verify the report", projectRoot: root, env };
  const authorization = { overrideAllowance: true, allowanceOverrideReason: "The human explicitly requested Codex." };
  assert.throws(() => delegateTask({ ...input, overrideAllowance: true }), /requires a reason/);
  assert.throws(() => delegateTask({ ...input, allowanceOverrideReason: authorization.allowanceOverrideReason }), /requires overrideAllowance/);

  const normal = delegateTask(input);
  const parked = (await waitForTask(normal.id, 30_000, root)).task;
  assert.equal(parked.status, "needs_reassignment");
  assert.equal(parked.totalUsage.runs, 0);
  assert.match(parked.handoffReason ?? "", /weekly window at 5% remaining/);
  assert.ok(listTaskNotices(normal.id, root).some(notice => /skipped: spare.*5% remaining/.test(notice.message)));
  await assert.rejects(reassignTask(normal.id, { projectRoot: root, env, ...authorization }), /explicitly selected agent/);
  await assert.rejects(reassignTask(normal.id, { projectRoot: root, env, model: "fixture-model" }), /explicitly selected agent/);

  await reassignTask(normal.id, {
    ...input, ...authorization, model: "fixture-model", callerAgent: "human-controller",
    env: { ...env, FAKE_REPORT_ARGS: "1" },
  });
  const reassigned = (await waitForTask(normal.id, 30_000, root)).task;
  assert.equal(reassigned.status, "completed", reassigned.error ?? "authorized reassignment failed");
  assert.equal(reassigned.branchName, normal.branchName);
  assert.equal(reassigned.modelOverride, "fixture-model");
  assert.match(reassigned.result ?? "", /ARGS \["-m","fixture-model"\]/);
  const audits = () => listTaskNotices(normal.id, root).filter(notice => notice.kind === "allowance_override");
  assert.equal(audits()[0]?.recipientAgent, "human-controller");
  assert.match(audits()[0]?.message ?? "", /applied.*5% remaining.*The human explicitly requested Codex/);

  replyToTask(normal.id, "follow up", { projectRoot: root, env });
  const followedUp = (await waitForTask(normal.id, 30_000, root)).task;
  assert.equal(followedUp.status, "needs_reassignment", followedUp.error ?? "follow-up did not respect threshold");
  assert.equal(followedUp.totalUsage.runs, 1);
  assert.equal(followedUp.allowanceOverride, undefined);
  assert.equal(audits().length, 1);

  const forced = delegateTask({ ...input, ...authorization });
  assert.equal((await waitForTask(forced.id, 30_000, root)).task.status, "completed");

  await saveQuota(root, 0);
  const exhausted = delegateTask({ ...input, ...authorization });
  const refused = (await waitForTask(exhausted.id, 30_000, root)).task;
  assert.equal(refused.status, "needs_reassignment");
  assert.equal(refused.totalUsage.runs, 0);
  assert.ok(listTaskNotices(exhausted.id, root).some(notice =>
    notice.kind === "allowance_override" && /refused because allowance was exhausted/.test(notice.message)));
});
