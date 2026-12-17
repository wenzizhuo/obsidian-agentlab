import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureCardTaskRow } from "../../src/core/card-lineage.js";
import { openDatabase } from "../../src/core/database.js";
import { runRollback } from "../../src/core/rollback.js";
import { syncObsidianTaskNote } from "../../src/core/task-notes.js";
import { captureRollbackAnchor, persistRollbackAnchor } from "../../src/core/worktrees.js";

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Tester");
  writeFileSync(join(root, "app.ts"), "export const v = 1;\n", "utf8");
  git(root, "add", "app.ts");
  git(root, "commit", "-m", "init");
}

test("git anchor keeps the leading space of the first porcelain line (no trim)", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-porcelain-");
  try {
    initRepo(root);
    writeFileSync(join(root, "app.ts"), "export const v = 2;\n", "utf8");
    const anchor = captureRollbackAnchor({
      taskId: "task-porcelain",
      round: 1,
      sourceRoot: root,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["app.ts"],
      isWorktree: false,
    });
    assert.ok(anchor);
    assert.equal(anchor.git_status_format, "porcelain-z");
    assert.equal(anchor.git_status, " M app.ts\0");
  } finally {
    cleanup();
  }
});

test("worktree anchor binds to the task worktree and rollback never touches the main repo", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-worktree-");
  try {
    initRepo(root);
    const worktree = join(root, "..", `${root.split(/[\\/]/).at(-1)}-wt`);
    git(root, "worktree", "add", "-b", "agentdeck/task-wt", worktree);
    try {
      const anchor = captureRollbackAnchor({
        taskId: "task-wt",
        round: 1,
        sourceRoot: root,
        worktreePath: worktree,
        hubRoot: root,
        permission: "workspace-write",
        scope: ["app.ts"],
        isWorktree: true,
      });
      assert.ok(anchor && anchor.kind === "git");
      assert.equal(anchor.source_root, worktree);
      assert.equal(anchor.workspace_root, root);
      assert.equal(anchor.is_worktree, true);
      assert.equal(anchor.patch_path, undefined);
      persistRollbackAnchor(anchor, "task-wt", root);

      const db = openDatabase(root);
      const nowIso = new Date().toISOString();
      db.prepare(
        "INSERT INTO tasks (id, agent, prompt, status, task_file, log_path, anchor_json, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 't.md', 'l.log', ?, ?, ?)",
      ).run("task-wt", JSON.stringify(anchor), nowIso, nowIso);
      db.close();

      // Task edits inside the worktree; someone else has uncommitted work in the main repo.
      writeFileSync(join(worktree, "app.ts"), "export const v = 999;\n", "utf8");
      writeFileSync(join(root, "app.ts"), "export const v = 'main-dirty';\n", "utf8");

      const applied = runRollback({ ref: "task-wt", projectRoot: root, obsidianDir: root, apply: true });
      assert.equal(applied.source_root, worktree);
      assert.equal(readFileSync(join(worktree, "app.ts"), "utf8"), "export const v = 1;\n");
      assert.equal(readFileSync(join(root, "app.ts"), "utf8"), "export const v = 'main-dirty';\n");
    } finally {
      git(root, "worktree", "remove", "--force", worktree);
    }
  } finally {
    cleanup();
  }
});

test("per-round anchors are persisted and selectable with --round", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-rounds-");
  try {
    initRepo(root);
    for (const round of [1, 2]) {
      const anchor = captureRollbackAnchor({
        taskId: "task-rounds",
        round,
        sourceRoot: root,
        hubRoot: root,
        permission: "workspace-write",
        scope: ["app.ts"],
        isWorktree: false,
      });
      assert.ok(anchor);
      persistRollbackAnchor(anchor, "task-rounds", root);
    }
    const dry1 = runRollback({ ref: "task-rounds", projectRoot: root, obsidianDir: root, round: 1 });
    const dry2 = runRollback({ ref: "task-rounds", projectRoot: root, obsidianDir: root });
    assert.equal(dry1.round, 1);
    assert.equal(dry2.round, 2);
  } finally {
    cleanup();
  }
});

test("non-Git manifests flag truncation / empty scope and --prune-new refuses to delete on incomplete baselines", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-fs-");
  try {
    const workDir = join(root, "workspace");
    mkdirSync(join(workDir, "docs"), { recursive: true });
    for (let i = 0; i < 105; i += 1) writeFileSync(join(workDir, "docs", `f${i}.txt`), `v${i}\n`, "utf8");

    const truncatedAnchor = captureRollbackAnchor({
      taskId: "task-fs-trunc",
      round: 1,
      sourceRoot: workDir,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["docs"],
      isWorktree: false,
    });
    assert.ok(truncatedAnchor);
    assert.equal(truncatedAnchor.truncated, true);
    assert.equal(truncatedAnchor.complete, false);

    const emptyScopeAnchor = captureRollbackAnchor({
      taskId: "task-fs-empty",
      round: 1,
      sourceRoot: workDir,
      hubRoot: root,
      permission: "workspace-write",
      scope: [],
      isWorktree: false,
    });
    assert.ok(emptyScopeAnchor);
    assert.equal(emptyScopeAnchor.complete, false);

    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    for (const [id, anchor] of [["task-fs-trunc", truncatedAnchor], ["task-fs-empty", emptyScopeAnchor]] as const) {
      db.prepare(
        "INSERT INTO tasks (id, agent, prompt, status, task_file, log_path, anchor_json, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 't.md', 'l.log', ?, ?, ?)",
      ).run(id, JSON.stringify(anchor), nowIso, nowIso);
    }
    db.close();

    // Existing file beyond the 100-file baseline cap would look "new" and be deleted without the guard.
    assert.throws(
      () => runRollback({ ref: "task-fs-trunc", projectRoot: root, obsidianDir: root, apply: true, pruneNew: true }),
      /Refusing --prune-new/,
    );
    assert.equal(existsSync(join(workDir, "docs", "f104.txt")), true);
    const dry = runRollback({ ref: "task-fs-empty", projectRoot: root, obsidianDir: root, pruneNew: true });
    assert.ok(dry.warnings.some((w) => w.includes("Refusing --prune-new")));
    assert.ok(dry.diffs.filter((d) => d.status === "new").every((d) => d.restorable === false));
  } finally {
    cleanup();
  }
});

test("python-owned cards are never re-rendered from their lineage placeholder row", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-pycard-");
  try {
    const cardDir = join(root, "其他任务");
    mkdirSync(cardDir, { recursive: true });
    const taskId = "plan-python-owned";
    const cardPath = join(cardDir, "ad-yyyy_python owned.md");
    const original = `---\nsource: python\ntask_id: ${taskId}\ncode: ad-yyyy\ntitle: python owned\nstatus: in_progress\nagent: antigravity\n---\n# precious history\n`;
    writeFileSync(cardPath, original, "utf8");
    ensureCardTaskRow({ taskId, code: "ad-yyyy", path: cardPath, depth: 1, vault: root }, root);
    syncObsidianTaskNote(taskId, root, root);
    assert.equal(readFileSync(cardPath, "utf8"), original);
  } finally {
    cleanup();
  }
});

test("ensureCardTaskRow gives a card-only parent a tasks row and children bind parent_id; >=2 no_card children render ### Subagent N", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-b1-lineage-");
  try {
    const cardDir = join(root, "其他任务");
    mkdirSync(cardDir, { recursive: true });
    const parentId = "plan-card-only-parent";
    const cardPath = join(cardDir, "ad-zzzz_card only parent.md");
    writeFileSync(
      cardPath,
      `---\ntask_id: ${parentId}\ncode: ad-zzzz\ntitle: card only parent\nstatus: in_progress\nagent: antigravity\n---\n# card\n`,
      "utf8",
    );
    assert.equal(ensureCardTaskRow({ taskId: parentId, code: "ad-zzzz", path: cardPath, depth: 1, vault: root }, root), true);
    assert.equal(ensureCardTaskRow({ taskId: parentId, code: "ad-zzzz", path: cardPath, depth: 1, vault: root }, root), false);

    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    const parentRow = db.prepare("SELECT status, depth, parent_id, agent FROM tasks WHERE id = ?").get(parentId) as
      { status: string; depth: number; parent_id: string | null; agent: string };
    assert.equal(parentRow.status, "running");
    assert.equal(parentRow.agent, "antigravity");

    const insertChild = db.prepare(
      `INSERT INTO tasks (id, agent, prompt, status, parent_id, depth, task_file, log_path, no_card, result, session_id, permission, created_at, updated_at)
       VALUES (?, ?, ?, 'completed', ?, 2, 't.md', 'l.log', 1, ?, ?, 'read-only', ?, ?)`,
    );
    insertChild.run("task-child-a", "claude", "full audit A", parentId, "reply A", "sess-a", nowIso, nowIso);
    insertChild.run("task-child-b", "dsh", "full audit B", parentId, "reply B", "sess-b", nowIso, nowIso);
    db.prepare(
      "INSERT INTO task_runs (task_id, agent, model, status, started_at, finished_at, resumed) VALUES ('task-child-b', 'dsh', 'kimi-k3.1-pro', 'failed', ?, ?, 0)",
    ).run(nowIso, nowIso);
    db.prepare(
      "INSERT INTO task_runs (task_id, agent, model, status, started_at, finished_at, resumed) VALUES ('task-child-b', 'claude', 'deepseek-v4.1-flash', 'completed', ?, ?, 0)",
    ).run(nowIso, nowIso);
    db.prepare("UPDATE tasks SET reassignments = 1, handoff_reason = 'HTTP 429' WHERE id = 'task-child-b'").run();
    const childRow = db.prepare("SELECT parent_id, depth, no_card FROM tasks WHERE id = 'task-child-a'").get() as
      { parent_id: string | null; depth: number; no_card: number };
    assert.equal(childRow.parent_id, parentId);
    assert.equal(childRow.depth, 2);
    db.close();

    const notePath = syncObsidianTaskNote(parentId, root, root);
    assert.ok(notePath);
    const md = readFileSync(notePath, "utf8");
    assert.match(md, /> \[!ad-model\] model\r?\n> `Gemini`/);
    assert.match(md, /> \[!ad-collab\]- 协作过程/);
    assert.match(md, /> \*\*1\.\*\* `[^`]+` · \*\*Claude Code\*\* · 已完成 — reply A/);
    assert.match(md, /> \*\*2\.\*\* `[^`]+` · \*\*Claude Code\*\* \(`deepseek-v4\.1-flash`\) · 已完成 — \[DSH → Claude Code\] reply B/);
    assert.match(md, /<!-- ad:sub:task-child-a -->/);
    assert.match(md, /<!-- ad:sub:task-child-b -->/);
    assert.doesNotMatch(md, /^### Subagent \d+$/m);
    assert.doesNotMatch(md, /<div class="ad-receipt"/);
    assert.match(md, /转派链路 `dsh → claude`（HTTP 429）/);
    assert.match(md, /sess-a/);
    assert.match(md, /sess-b/);
    assert.equal((md.match(/\[!ad-trace\]- 执行细节/g) ?? []).length >= 2, true);
  } finally {
    cleanup();
  }
});
