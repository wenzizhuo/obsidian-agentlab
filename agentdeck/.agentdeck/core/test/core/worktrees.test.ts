import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskWorkspace, finalizeTaskWorkspace } from "../../src/core/worktrees.js";

test("Windows task cleanup unlinks nested junctions without touching their targets", {
  skip: process.platform !== "win32",
}, t => {
  const scratch = mkdtempSync(join(tmpdir(), "deck-junction-"));
  let worktreePath: string | undefined;
  const projectRoot = join(scratch, "repo");
  mkdirSync(projectRoot);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: projectRoot, windowsHide: true });
  t.after(() => {
    try {
      if (worktreePath && existsSync(worktreePath)) git("worktree", "remove", "--force", worktreePath);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial");
  const taskId = "junction-cleanup";
  const task = createTaskWorkspace({ projectRoot, taskId });
  assert.ok(task.worktreePath);
  worktreePath = task.worktreePath;
  const target = join(scratch, "dependencies");
  mkdirSync(target);
  writeFileSync(join(target, "sentinel.txt"), "preserve");
  const nested = join(task.worktreePath, "packages", "child");
  mkdirSync(nested, { recursive: true });
  symlinkSync(target, join(nested, "dependencies"), "junction");

  const finalized = finalizeTaskWorkspace({ projectRoot, taskId, ...task });
  assert.equal(finalized.cleanedUp, true);
  assert.deepEqual(finalized.changedFiles, []);
  assert.equal(existsSync(task.worktreePath), false);
  assert.equal(readFileSync(join(target, "sentinel.txt"), "utf8"), "preserve");
});
