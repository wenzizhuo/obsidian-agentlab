import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../src/core/database.js";
import { runRollback } from "../../src/core/rollback.js";
import { captureRollbackAnchor } from "../../src/core/worktrees.js";

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("runRollback previews and applies Git anchor with pre-rollback safety patch", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-rollback-git-");
  try {
    execFileSync("git", ["init"], { cwd: root, windowsHide: true });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root, windowsHide: true });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: root, windowsHide: true });
    writeFileSync(join(root, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: root, windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: root, windowsHide: true });

    // Pre-existing dirty change before dispatch
    writeFileSync(join(root, "app.ts"), "export const v = 2;\n", "utf8");

    const anchor = captureRollbackAnchor({
      taskId: "task-git-rb",
      round: 1,
      sourceRoot: root,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["app.ts"],
      isWorktree: false,
    });
    assert.ok(anchor && anchor.kind === "git");

    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    db.prepare(
      "INSERT INTO tasks (id, agent, prompt, status, project_name, task_file, log_path, anchor_json, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 'Demo', 't.md', 'l.log', ?, ?, ?)",
    ).run("task-git-rb", JSON.stringify(anchor), nowIso, nowIso);
    db.close();

    // Agent mutates tracked file and creates a new untracked file
    writeFileSync(join(root, "app.ts"), "export const v = 999;\n", "utf8");
    writeFileSync(join(root, "extra.ts"), "export const extra = true;\n", "utf8");

    const dry = runRollback({ ref: "task-git-rb", projectRoot: root, obsidianDir: root });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.kind, "git");
    assert.ok(dry.diffs.some((d) => d.path === "app.ts" && d.status === "modified"));
    assert.ok(dry.diffs.some((d) => d.path === "extra.ts" && d.status === "new"));
    assert.equal(readFileSync(join(root, "app.ts"), "utf8"), "export const v = 999;\n");

    const applied = runRollback({ ref: "task-git-rb", projectRoot: root, obsidianDir: root, apply: true });
    assert.equal(applied.mode, "apply");
    assert.ok(applied.safety_backup_path && existsSync(join(root, applied.safety_backup_path)));
    assert.equal(readFileSync(join(root, "app.ts"), "utf8"), "export const v = 2;\n");
    assert.ok(existsSync(join(root, "extra.ts")));
    assert.deepEqual(applied.retained_new_files, ["extra.ts"]);
  } finally {
    cleanup();
  }
});

test("runRollback previews and applies non-Git FS anchor with --prune-new support", () => {
  const { dir: root, cleanup } = makeTempDir("agentdeck-rollback-fs-");
  try {
    const workDir = join(root, "workspace");
    mkdirSync(join(workDir, "docs"), { recursive: true });
    writeFileSync(join(workDir, "docs", "note.txt"), "baseline-text\n", "utf8");

    const anchor = captureRollbackAnchor({
      taskId: "task-fs-rb",
      round: 1,
      sourceRoot: workDir,
      hubRoot: root,
      permission: "workspace-write",
      scope: ["docs/*.txt"],
      isWorktree: false,
    });
    assert.ok(anchor && anchor.kind === "fs");

    const db = openDatabase(root);
    const nowIso = new Date().toISOString();
    db.prepare(
      "INSERT INTO tasks (id, agent, prompt, status, project_name, task_file, log_path, anchor_json, created_at, updated_at) VALUES (?, 'codex', 'p', 'completed', 'Demo', 't.md', 'l.log', ?, ?, ?)",
    ).run("task-fs-rb", JSON.stringify(anchor), nowIso, nowIso);
    db.close();

    writeFileSync(join(workDir, "docs", "note.txt"), "corrupted-text\n", "utf8");
    writeFileSync(join(workDir, "docs", "new.txt"), "post-anchor-file\n", "utf8");
    writeFileSync(join(workDir, "docs", "outside.json"), "{}");

    const dry = runRollback({ ref: "task-fs-rb", projectRoot: root, obsidianDir: root });
    assert.equal(dry.mode, "dry-run");
    assert.equal(dry.kind, "fs");
    assert.ok(dry.diffs.some((d) => d.path === "docs/note.txt" && d.status === "modified"));
    assert.ok(dry.diffs.some((d) => d.path === "docs/new.txt" && d.status === "new"));

    const applied = runRollback({
      ref: "task-fs-rb",
      projectRoot: root,
      obsidianDir: root,
      apply: true,
      pruneNew: true,
    });
    assert.equal(applied.mode, "apply");
    assert.ok(applied.safety_backup_path);
    assert.equal(readFileSync(join(workDir, "docs", "note.txt"), "utf8"), "baseline-text\n");
    assert.equal(existsSync(join(workDir, "docs", "new.txt")), false);
    assert.deepEqual(applied.pruned_files, ["docs/new.txt"]);
    assert.ok(existsSync(join(workDir, "docs", "outside.json")));
  } finally {
    cleanup();
  }
});

test("Git rollback previews committed files and prunes individual NUL-delimited paths", () => {
  const { dir: root, cleanup } = makeTempDir("ad-git-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" });
  try {
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(root, "original name.txt"), "baseline\n");
    git("add", ".");
    git("commit", "-m", "baseline");
    mkdirSync(join(root, "scratch"));
    writeFileSync(join(root, "scratch", "保留.txt"), "before");
    const anchor = captureRollbackAnchor({
      taskId: "git-guard", round: 1, sourceRoot: root, hubRoot: root, permission: "workspace-write",
    })!;
    const raw = join(root, ".agentdeck", "raw", "by-id", "git-guard");
    mkdirSync(raw, { recursive: true });
    writeFileSync(join(raw, "round-01_rollback-anchor.json"), JSON.stringify(anchor));
    git("mv", "original name.txt", "committed rename.txt");
    git("commit", "-m", "rename");
    git("mv", "committed rename.txt", "staged rename.txt");
    writeFileSync(join(root, "scratch", "清理.txt"), "new");
    const options = { ref: "git-guard", projectRoot: root, pruneNew: true };
    const preview = runRollback(options);
    assert.deepEqual(new Set(preview.diffs.map(item => item.path)), new Set([
      "original name.txt", "committed rename.txt", "staged rename.txt", "scratch/清理.txt",
    ]));
    assert.equal(existsSync(join(root, ".agentdeck", "state", "agentdeck.db")), false);
    const applied = runRollback({ ...options, apply: true });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.pruned_files, ["scratch/清理.txt"]);
    assert.equal(readFileSync(join(root, "scratch", "保留.txt"), "utf8"), "before");
    assert.ok(existsSync(join(root, "original name.txt")));
    assert.ok(existsSync(join(root, applied.safety_backup_path!, "index.patch")));
  } finally {
    cleanup();
  }
});
