import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claimPaths } from "../../src/core/claims.js";
import { openDatabase } from "../../src/core/database.js";
import { runPreflightChecks, runSyncPreflightChecks } from "../../src/core/preflight.js";
import { syncObsidianTaskNote } from "../../src/core/task-notes.js";
import { backfillTelemetryHistory, computeRoutingTelemetry } from "../../src/core/telemetry.js";
import { captureRollbackAnchor } from "../../src/core/worktrees.js";

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("preflight checks cover dispatch errors and support overrideAllowance", async () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-preflight-");
  try {
    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    // Seed an active run for ERR_ACTIVE_RUN_EXISTS
    db.prepare(
      "INSERT INTO tasks (id, agent, prompt, status, task_file, log_path, created_at, updated_at) VALUES (?, 'codex', 'p', 'running', 't.md', 'l.log', ?, ?)",
    ).run("task-active-1", nowIso, nowIso);
    db.prepare(
      "INSERT INTO task_runs (task_id, agent, status, started_at) VALUES ('task-active-1', 'codex', 'running', ?)",
    ).run(nowIso);
    db.close();

    // 1. ERR_WORKSPACE_INVALID + ERR_SCOPE_REQUIRED + ERR_ACTIVE_RUN_EXISTS
    const r1 = runSyncPreflightChecks({
      agent: "codex",
      projectRoot: root,
      sourceRoot: join(root, "missing-dir"),
      permission: "workspace-write",
      taskId: "task-active-1",
      skipBinaryCheck: true,
    });
    assert.equal(r1.ok, false);
    const codes1 = new Set(r1.issues.map((i) => i.code));
    assert.ok(codes1.has("ERR_WORKSPACE_INVALID"));
    assert.ok(codes1.has("ERR_SCOPE_REQUIRED"));
    assert.ok(codes1.has("ERR_ACTIVE_RUN_EXISTS"));

    // 2. ERR_CLAIM_CONFLICT
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n", "utf8");
    claimPaths({
      agent: "claude",
      paths: ["a.ts"],
      intent: "other work",
      projectRoot: root,
      sourceRoot: root,
      taskId: "task-active-1",
    });
    const r2 = runSyncPreflightChecks({
      agent: "codex",
      projectRoot: root,
      sourceRoot: root,
      permission: "workspace-write",
      scope: ["a.ts"],
      skipBinaryCheck: true,
    });
    assert.equal(r2.ok, false);
    assert.ok(r2.issues.some((i) => i.code === "ERR_CLAIM_CONFLICT"));

    // 3. ERR_AGENT_BINARY_MISSING
    const customAgentsPath = join(root, "agents.yaml");
    writeFileSync(
      customAgentsPath,
      [
        "version: 1",
        "agents:",
        "  ghost:",
        "    displayName: Ghost",
        "    command: definitely-missing-binary-xyz-999",
        "    run:",
        "      args: ['run', '{prompt}']",
        "    resume:",
        "      args: ['resume', '{session}', '{prompt}']",
        "    output: codex-jsonl",
        "    instructionsFile: AGENTS.md",
      ].join("\n"),
      "utf8",
    );
    const r3 = runSyncPreflightChecks({
      agent: "ghost",
      projectRoot: root,
      sourceRoot: root,
      env: { ...process.env, AGENTDECK_AGENTS_CONFIG: customAgentsPath, AGENTDECK_SKIP_BINARY_CHECK: "0" },
    });
    assert.equal(r3.ok, false);
    assert.ok(r3.issues.some((i) => i.code === "ERR_AGENT_BINARY_MISSING"));

    // 5. ERR_QUOTA_HANDOFF via mocked quotaChecker
    const r5 = await runPreflightChecks({
      agent: "codex",
      projectRoot: root,
      sourceRoot: root,
      skipBinaryCheck: true,
      quotaChecker: async () => ({
        agent: "codex",
        state: "handoff",
        windows: [{ name: "session", remainingPercent: 4 }],
        lowest: { name: "session", remainingPercent: 4 },
        reason: "5h window at 4% remaining",
        source: "mock",
        threshold: 10,
      }),
    });
    assert.equal(r5.ok, false);
    assert.ok(r5.issues.some((i) => i.code === "ERR_QUOTA_HANDOFF" && i.overridable));

    // 6. ERR_DIRTY_GIT_NON_ISOLATED
    const gitDir = join(root, "git-repo");
    mkdirSync(gitDir, { recursive: true });
    execFileSync("git", ["-C", gitDir, "init"], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "config", "user.email", "test@example.com"], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "config", "user.name", "Test"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(gitDir, "README.md"), "init\n", "utf8");
    execFileSync("git", ["-C", gitDir, "add", "."], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "commit", "-m", "init"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(gitDir, "README.md"), "dirty\n", "utf8");
    const r6 = runSyncPreflightChecks({
      agent: "codex",
      projectRoot: root,
      sourceRoot: gitDir,
      permission: "workspace-write",
      scope: ["README.md"],
      isolated: false,
      skipBinaryCheck: true,
    });
    assert.equal(r6.ok, false);
    assert.ok(r6.issues.some((i) => i.code === "ERR_DIRTY_GIT_NON_ISOLATED"));
  } finally {
    cleanup();
  }
});

test("DB v21 anchor_json, rollback anchors (Git & non-Git), and structured ad:alert-meta", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-anchor-");
  try {
    // Non-Git anchor
    const nonGitDir = join(root, "plain-proj");
    mkdirSync(nonGitDir, { recursive: true });
    writeFileSync(join(nonGitDir, "hello.txt"), "world\n", "utf8");
    const fsAnchor = captureRollbackAnchor({
      taskId: "task-fs-1",
      round: 1,
      sourceRoot: nonGitDir,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["hello.txt"],
      isWorktree: false,
    });
    assert.ok(fsAnchor);
    assert.equal(fsAnchor.kind, "fs");
    assert.equal(fsAnchor.file_count, 1);
    assert.ok(fsAnchor.manifest_path && existsSync(join(root, fsAnchor.manifest_path)));

    // Git in-place dirty anchor
    const gitDir = join(root, "git-proj");
    mkdirSync(gitDir, { recursive: true });
    execFileSync("git", ["-C", gitDir, "init"], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "config", "user.email", "test@example.com"], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "config", "user.name", "Test"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(gitDir, "file.txt"), "v1\n", "utf8");
    execFileSync("git", ["-C", gitDir, "add", "."], { stdio: "ignore", windowsHide: true });
    execFileSync("git", ["-C", gitDir, "commit", "-m", "init"], { stdio: "ignore", windowsHide: true });
    writeFileSync(join(gitDir, "file.txt"), "v2\n", "utf8");
    const gitAnchor = captureRollbackAnchor({
      taskId: "task-git-1",
      round: 2,
      sourceRoot: gitDir,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["file.txt"],
      isWorktree: false,
    });
    assert.ok(gitAnchor);
    assert.equal(gitAnchor.kind, "git");
    assert.ok(gitAnchor.patch_path && existsSync(join(root, gitAnchor.patch_path)));

    // DB schema version is read dynamically (never hard-code it) + structured ad:alert-meta in Obsidian card
    const db = openDatabase(root);
    const versionRow = db.prepare("SELECT version FROM schema_info").get() as { version: number };
    const sourceVersion = Number(/const schemaVersion = (\d+);/.exec(
      readFileSync(new URL("../../src/core/database.ts", import.meta.url), "utf8"),
    )?.[1]);
    assert.ok(Number.isInteger(sourceVersion) && sourceVersion >= 21);
    assert.equal(versionRow.version, sourceVersion);
    const nowIso = new Date().toISOString();
    db.prepare(
      "INSERT INTO tasks (id, agent, prompt, status, error, task_file, log_path, anchor_json, created_at, updated_at) VALUES (?, 'codex', 'fix bug', 'failed', 'boom', 't.md', 'l.log', ?, ?, ?)",
    ).run("task-alert-1", JSON.stringify(fsAnchor), nowIso, nowIso);
    db.close();

    const notePath = syncObsidianTaskNote("task-alert-1", root, root);
    assert.ok(notePath);
    const md = readFileSync(notePath, "utf8");
    assert.ok(md.includes("<!-- ad:alert-meta "));
    assert.ok(md.includes('"anchor_id":"task-fs-1:round-01"'));
    assert.ok(md.includes("**阻塞类型**："));
    assert.ok(md.includes("**触发原因**："));
    assert.ok(md.includes("**恢复建议与回滚锚点**："));
  } finally {
    cleanup();
  }
});

test("computeRoutingTelemetry aggregates SQLite task_runs and .run.json with low_confidence", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-telemetry-");
  try {
    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    db.prepare(
      "INSERT INTO tasks (id, agent, prompt, status, project_name, task_file, log_path, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 'DemoProj', 't.md', 'l.log', ?, ?)",
    ).run("task-tel-1", nowIso, nowIso);
    for (let i = 0; i < 5; i += 1) {
      db.prepare(
        "INSERT INTO task_runs (task_id, agent, model, effort, status, usage_json, started_at, finished_at) VALUES (?, 'codex', 'gpt-6.2-sol', 'high', 'completed', ?, ?, ?)",
      ).run(
        "task-tel-1",
        JSON.stringify({ inputTokens: 1000, cachedInputTokens: 400, freshInputTokens: 600, outputTokens: 200 }),
        nowIso,
        new Date(Date.now() + 10_000).toISOString(),
      );
    }
    db.close();

    // Also add 1 .run.json manifest for claude
    const rawDir = join(root, ".agentdeck", "raw", "by-id", "task-tel-2");
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, "round-01_claude_abc.run.json"),
      JSON.stringify({
        run_id: "abc",
        round: 1,
        agent: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        state: "completed",
        exit_code: 0,
        started_at: nowIso,
        finished_at: new Date(Date.now() + 5000).toISOString(),
        usage: { input_tokens: 500, cache_read_input_tokens: 100, output_tokens: 50 },
      }),
      "utf8",
    );

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 30 });
    assert.equal(res.total_runs, 6);
    const codexBucket = res.buckets.find((b) => b.agent === "codex");
    const claudeBucket = res.buckets.find((b) => b.agent === "claude");
    assert.ok(codexBucket);
    assert.equal(codexBucket.runs_total, 5);
    assert.equal(codexBucket.low_confidence, false);
    assert.equal(codexBucket.exec_success_rate, 1);
    assert.equal(codexBucket.avg_fresh_tokens, 800);
    assert.equal(codexBucket.cache_hit_ratio, 0.4);

    assert.ok(claudeBucket);
    assert.equal(claudeBucket.runs_total, 1);
    assert.equal(claudeBucket.low_confidence, true);
    assert.equal(claudeBucket.samples_needed, 4);
    assert.ok(res.fallback_by_model.some((b) => b.agent === "codex" && b.model === "gpt-6.2-sol" && b.runs_total === 5));
    assert.ok(res.fallback_by_agent.some((b) => b.agent === "claude" && b.runs_total === 1 && b.samples_needed === 4));
  } finally {
    cleanup();
  }
});

test("backfillTelemetryHistory fills verifiable metadata idempotently without fabricating tokens", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-telemetry-backfill-");
  try {
    mkdirSync(join(root, "其他任务"), { recursive: true });
    writeFileSync(
      join(root, "其他任务", "ad-bf01_测试回填.md"),
      [
        "---",
        "task_id: task-bf-1",
        "code: ad-bf01",
        "status: completed",
        "review_status: passed",
        "model: gpt-6.2-sol",
        "---",
        "# Test",
      ].join("\n"),
      "utf8",
    );
    const rawTaskDir = join(root, ".agentdeck", "raw", "by-id", "task-bf-1");
    mkdirSync(rawTaskDir, { recursive: true });
    const runPath = join(rawTaskDir, "round-01.run.json");
    writeFileSync(
      runPath,
      JSON.stringify({
        run_id: "run-bf-1",
        task_id: "task-bf-1",
        agent: "codex",
        state: "completed",
        exit_code: 0,
        started_at: "2026-11-30T00:00:00.000Z",
        finished_at: "2026-11-30T00:00:12.500Z",
      }),
      "utf8",
    );

    const first = backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });
    assert.equal(first.updated_run_json, 1);
    assert.equal(first.fields_filled.code, 1);
    assert.equal(first.fields_filled.model, 1);
    assert.equal(first.fields_filled.review_status, 1);
    assert.equal(first.fields_filled.duration_s, 1);

    const updatedRun = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;
    assert.equal(updatedRun.code, "ad-bf01");
    assert.equal(updatedRun.model, "gpt-6.2-sol");
    assert.equal(updatedRun.review_status, "passed");
    assert.equal(updatedRun.duration_s, 12.5);
    assert.equal(updatedRun.usage, undefined);
    assert.equal(updatedRun.effort, "unknown");

    const second = backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });
    assert.equal(second.updated_run_json, 0);
  } finally {
    cleanup();
  }
});
