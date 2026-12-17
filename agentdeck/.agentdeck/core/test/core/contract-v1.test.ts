import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../src/core/database.js";
import { runSyncPreflightChecks } from "../../src/core/preflight.js";
import { registerRemoteReadOnlyTools } from "../../src/mcp/remote-tools.js";
import {
  buildRuntimeBoundaryNotes,
  delegatedPrompt,
  persistPromptArtifact,
  STATIC_WORKER_PROTOCOL_PREFIX,
} from "../../src/worker.js";

test("worker static protocol prefix, dynamic runtime boundaries, and round-NN_prompt.json persistence", () => {
  assert.ok(STATIC_WORKER_PROTOCOL_PREFIX.includes("Fail-fast"));
  assert.ok(STATIC_WORKER_PROTOCOL_PREFIX.includes("2-Strike Breaker"));
  assert.ok(STATIC_WORKER_PROTOCOL_PREFIX.includes("[DONE | <MODE>]"));
  assert.ok(STATIC_WORKER_PROTOCOL_PREFIX.includes("vault_lang"));

  const dshNotes = buildRuntimeBoundaryNotes({
    agent: "dsh",
    permission: "workspace-write",
    executionRoot: "D:/repo/.worktrees/t1",
    projectRoot: "D:/repo",
    launchCwd: "/workspace/agent-session",
    scope: ["src/core/foo.ts"],
  });
  assert.ok(dshNotes.some((n) => n.includes("executionRoot=D:/repo/.worktrees/t1") && n.includes("launchCwd=/workspace/agent-session")));
  assert.ok(dshNotes.some((n) => n.includes("DSH_PERMISSION_MODE=workspace-write")));

  const agNotes = buildRuntimeBoundaryNotes({
    agent: "antigravity",
    permission: "read-only",
    executionRoot: "D:/repo",
    projectRoot: "D:/repo",
    launchCwd: "D:/repo",
  });
  assert.ok(agNotes.some((n) => n.includes("headless mode forbids terminal commands")));

  const claudeNotes = buildRuntimeBoundaryNotes({
    agent: "claude",
    permission: "workspace-write",
    executionRoot: "D:/repo",
    projectRoot: "D:/repo",
    launchCwd: "D:/repo",
    scope: ["src/a.ts"],
  });
  assert.ok(claudeNotes.some((n) => n.includes("dontAsk") && n.includes("src/a.ts")));

  // L0/L1/L2 delegatedPrompt embeds static prefix + request
  const root = mkdtempSync(join(tmpdir(), "agentdeck-contract-v1-"));
  try {
    for (const mode of ["L0 (TRIAGE)", "L1 (RESEARCH)", "L2 (IMPLEMENTATION)"]) {
      const prompt = delegatedPrompt(
        "t-sample",
        `[ORDER | mode: ${mode}] Inspect and verify.`,
        root,
        root,
        false,
        [],
        false,
        dshNotes,
      );
      assert.ok(prompt.startsWith(STATIC_WORKER_PROTOCOL_PREFIX));
      assert.ok(prompt.includes(mode));
    }

    const r1 = persistPromptArtifact({
      projectRoot: root,
      taskId: "t-artifact",
      originalTask: "Original user task",
      effectivePrompt: "Effective prompt round 1",
      executionRoot: root,
      permission: "read-only",
      agent: "codex",
      model: "gpt-6.2-sol",
    });
    assert.equal(r1.artifact.round, 1);
    assert.equal(
      r1.artifact.prompt_hash,
      createHash("sha256").update("Effective prompt round 1", "utf8").digest("hex"),
    );
    assert.ok(existsSync(r1.path));

    const r2 = persistPromptArtifact({
      projectRoot: root,
      taskId: "t-artifact",
      originalTask: "Original user task",
      effectivePrompt: "Effective prompt round 2",
      executionRoot: root,
      permission: "workspace-write",
      agent: "codex",
      model: "gpt-6.2-sol",
    });
    assert.equal(r2.artifact.round, 2);
    const persisted = JSON.parse(readFileSync(r2.path, "utf8")) as Record<string, unknown>;
    assert.equal(persisted.original_task, "Original user task");
    assert.equal(persisted.effective_prompt, "Effective prompt round 2");
    assert.equal(persisted.execution_root, root);
    assert.equal(persisted.project_root, root);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort after SQLite handles close.
    }
  }
});

test("preflight emits non-blocking prompt-hygiene warnings without failing ok", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-preflight-warn-"));
  try {
    const res1 = runSyncPreflightChecks({
      agent: "antigravity",
      projectRoot: root,
      sourceRoot: root,
      permission: "read-only",
      prompt: "Please edit foo.ts and run bash pytest to cleanup old files.",
      skipBinaryCheck: true,
    });
    assert.equal(res1.ok, true);
    const codes1 = new Set(res1.issues.map((i) => i.code));
    assert.ok(codes1.has("WARN_READONLY_WRITE_INTENT"));
    assert.ok(codes1.has("WARN_ANTIGRAVITY_TERMINAL"));
    assert.ok(codes1.has("WARN_BATCH_NO_BACKUP"));
    assert.ok(res1.issues.every((i) => i.severity === "warning"));

    const res2 = runSyncPreflightChecks({
      agent: "codex",
      projectRoot: root,
      sourceRoot: root,
      permission: "workspace-write",
      scope: ["src/a.ts"],
      prompt: "Refactor helper function in src/a.ts.",
      skipBinaryCheck: true,
    });
    assert.equal(res2.ok, true);
    assert.ok(res2.issues.some((i) => i.code === "WARN_WRITE_NO_VERIFICATION" && i.severity === "warning"));
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort after SQLite handles close.
    }
  }
});

test("read_evidence returns original_task, prompt_meta, and changed_files", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-read-evidence-"));
  const obsidianDir = join(root, "obsidian");
  mkdirSync(obsidianDir, { recursive: true });
  try {
    const db = openDatabase(root);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, agent, prompt, status, source_root, task_file, log_path, permission, changed_files_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "t-ev-1",
      "codex",
      "Original DB task prompt",
      "completed",
      root,
      join(root, "task.md"),
      join(root, "task.log"),
      "workspace-write",
      JSON.stringify(["src/worker.ts", "src/core/preflight.ts"]),
      now,
      now,
    );
    db.close();

    persistPromptArtifact({
      projectRoot: root,
      taskId: "t-ev-1",
      originalTask: "Original DB task prompt",
      effectivePrompt: "Effective prompt body",
      executionRoot: root,
      permission: "workspace-write",
      agent: "codex",
      model: "gpt-6.2-sol",
    });

    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>();
    const fakeServer = {
      registerTool(name: string, _meta: unknown, fn: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) {
        handlers.set(name, fn);
      },
    };
    registerRemoteReadOnlyTools(fakeServer as never, {
      auth: "secret-path",
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      oauthClientsPath: join(root, "oauth-clients.json"),
      oauthClients: [],
      agent: "gemini-web",
      projectRoot: root,
      obsidianDir,
      auditLogPath: join(root, "audit.jsonl"),
      heartbeatPath: join(root, "heartbeat.json"),
      allowedRoots: [root],
    } as never);

    const readEvidence = handlers.get("read_evidence");
    assert.ok(readEvidence);
    const out = await readEvidence({ task_ref: "t-ev-1" });
    const parsed = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
    assert.equal(parsed.original_task, "Original DB task prompt");
    assert.deepEqual(parsed.changed_files, ["src/worker.ts", "src/core/preflight.ts"]);
    assert.ok(Array.isArray(parsed.prompt_meta) && parsed.prompt_meta.length === 1);
    const meta0 = (parsed.prompt_meta as Array<Record<string, unknown>>)[0]!;
    assert.equal(meta0.round, 1);
    assert.equal(meta0.locator, "by-id/t-ev-1/round-01_prompt.json");
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort after SQLite handles close.
    }
  }
});
