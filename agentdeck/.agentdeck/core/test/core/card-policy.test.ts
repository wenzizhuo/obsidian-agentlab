import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { auditUntrackedChanges, formatAuditUntrackedReport } from "../../src/core/audit.js";
import {
  DEFAULT_CARD_POLICY,
  evaluateClaimPolicy,
  loadCardPolicy,
  matchesPolicyGlob,
} from "../../src/core/card-policy.js";
import {
  claimPaths,
  heartbeatClaims,
  listActiveClaims,
  releaseClaims,
} from "../../src/core/claims.js";
import { openDatabase } from "../../src/core/database.js";
import { installClaudeClaimHook } from "../../src/core/hooks.js";
import { startRemoteMcpServer } from "../../src/mcp/remote-server.js";

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);
  return res.stdout.trim();
}

async function writeCard(
  root: string,
  code: string,
  status: string,
  updatedAt = new Date().toISOString().slice(0, 19).replace("T", " "),
): Promise<void> {
  await mkdir(join(root, "其他任务"), { recursive: true });
  await writeFile(
    join(root, "其他任务", `${code}_测试卡_${status}.md`),
    `---\ncode: "${code}"\ntask_id: "py-${code}"\nstatus: "${status}"\ntitle: "测试卡 ${code}"\nworkspace: "${root.replaceAll("\\", "/")}"\nupdated_at: "${updatedAt}"\n---\n`,
    "utf8",
  );
}

test("interactive DB card lease uses the same session for claim, heartbeat and release", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(),"deck-session-"));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await writeCard(projectRoot,"ad-act1","in_progress");
  const db = openDatabase(projectRoot);
  try {
    db.prepare("INSERT INTO tasks(id,agent,prompt,status,task_file,log_path,created_at,updated_at) VALUES ('py-ad-act1','codex','test','running','task','log','2026-01-01','2026-01-01')").run();
  } finally { db.close(); }
  const session = {projectRoot,agent:"codex",sessionId:"interactive"};
  const input = {...session,interactive:true,taskRef:"ad-act1",paths:["src/core/claims.ts"],intent:"test"};
  assert.equal(claimPaths(input)[0]?.taskId,"py-ad-act1");
  assert.throws(()=>claimPaths({...input,sessionId:"second"}),/overlaps/);
  assert.equal(heartbeatClaims(session),1);
  assert.equal(releaseClaims(session),1);
});

test("numbering policy ignores legacy project mode fields and keeps unified numbering", async () => {
  assert.deepEqual(Object.keys(DEFAULT_CARD_POLICY.numbering).sort(), ["acceptedPrefixes", "allowInitZero", "prefix"]);
  const format = JSON.parse(
    await readFile(new URL("../../src/core/card-code-format.json", import.meta.url), "utf8"),
  ) as { defaults: Record<string, unknown> };
  assert.deepEqual(Object.keys(format.defaults).sort(), ["acceptedPrefixes", "allowInitZero", "prefix"]);

  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-numbering-legacy-"));
  try {
    await mkdir(join(projectRoot, ".agentdeck", "state"), { recursive: true });
    await writeFile(
      join(projectRoot, ".agentdeck", "state", "card-policy.json"),
      JSON.stringify({
        numbering: {
          prefix: "card",
          acceptedPrefixes: ["ah"],
          defaultProjectMode: "hash",
          projectModes: { Legacy: "sequential" },
          inboxStyle: "sequential",
          allowInitZero: true,
        },
      }),
      "utf8",
    );
    const loaded = loadCardPolicy(projectRoot);
    assert.equal(loaded.numbering.prefix, "card");
    assert.deepEqual(loaded.numbering.acceptedPrefixes, ["ah"]);
    assert.equal(loaded.numbering.allowInitZero, true);
    assert.deepEqual(Object.keys(loaded.numbering).sort(), ["acceptedPrefixes", "allowInitZero", "prefix"]);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("card-policy matches nested and root exempt globs and enforces trivial boundaries", () => {
  assert.equal(matchesPolicyGlob(DEFAULT_CARD_POLICY.exemptGlobs, "remote-mcp.local.json"), true);
  assert.equal(matchesPolicyGlob(DEFAULT_CARD_POLICY.exemptGlobs, "config/nested/env.local.json"), true);
  assert.equal(matchesPolicyGlob(DEFAULT_CARD_POLICY.exemptGlobs, ".agentdeck/state/card-policy.json"), true);
  assert.equal(matchesPolicyGlob(DEFAULT_CARD_POLICY.exemptGlobs, "src/index.ts"), false);

  assert.equal(
    evaluateClaimPolicy(DEFAULT_CARD_POLICY, ["README.md"], { trivial: true, taskBound: false }).allowed,
    true,
  );
  assert.equal(
    evaluateClaimPolicy(DEFAULT_CARD_POLICY, ["src/index.ts"], { trivial: true, taskBound: false }).allowed,
    false,
  );
  assert.equal(
    evaluateClaimPolicy(DEFAULT_CARD_POLICY, ["README.md", "CHANGELOG.md"], { trivial: true, taskBound: false }).allowed,
    false,
  );
});

test("claim hard gate enforces taskRef/taskId, rejects closed/cancelled cards, and persists card_ref FK-safely", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-card-gate-"));
  try {
    await writeCard(projectRoot, "ad-act1", "in_progress");
    await writeCard(projectRoot, "ad-cls1", "closed");
    await writeCard(projectRoot, "ad-can1", "cancelled");

    // Unbound claim on core path fails with actionable card suggestions.
    assert.throws(
      () =>
        claimPaths({
          agent: "codex",
          sessionId: "s-gate",
          paths: ["src/core/claims.ts"],
          intent: "modify claims",
          projectRoot,
        }),
      (error: Error) =>
        /Claim refused/.test(error.message) &&
        /ad-act1/.test(error.message) &&
        /ad-cls1/.test(error.message),
    );

    // trivial: true is rejected on core source paths.
    assert.throws(
      () =>
        claimPaths({
          agent: "codex",
          sessionId: "s-gate",
          paths: ["src/core/claims.ts"],
          intent: "sneak trivial",
          trivial: true,
          projectRoot,
        }),
      /cannot use trivial: true/,
    );

    // Closed and cancelled cards are rejected.
    assert.throws(
      () =>
        claimPaths({
          agent: "codex",
          sessionId: "s-gate",
          taskRef: "ad-cls1",
          paths: ["src/core/claims.ts"],
          intent: "reuse closed",
          projectRoot,
        }),
      /is closed\. Reopen\/continue it first/,
    );
    assert.throws(
      () =>
        claimPaths({
          agent: "codex",
          sessionId: "s-gate",
          taskRef: "ad-can1",
          paths: ["src/core/claims.ts"],
          intent: "reuse cancelled",
          projectRoot,
        }),
      /is cancelled/,
    );

    // Active Python card works without FK error and records card_ref in claims & claim_history.
    const claims = claimPaths({
      agent: "codex",
      sessionId: "s-gate",
      taskRef: "ad-act1",
      paths: ["src/core/claims.ts"],
      intent: "implement gate",
      projectRoot,
    });
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.taskId, undefined);
    assert.equal(claims[0]?.cardRef, "ad-act1");
    assert.equal(listActiveClaims(projectRoot)[0]?.cardRef, "ad-act1");
    assert.equal(heartbeatClaims({ agent: "codex", sessionId: "s-gate", projectRoot }), 1);
    assert.equal(releaseClaims({ agent: "codex", sessionId: "s-gate", projectRoot }), 1);

    const db = openDatabase(projectRoot);
    try {
      const history = db
        .prepare("SELECT card_ref, task_id FROM claim_history")
        .all() as Array<{ card_ref: string | null; task_id: string | null }>;
      assert.equal(history.length, 1);
      assert.equal(history[0]?.card_ref, "ad-act1");
      assert.equal(history[0]?.task_id, null);
    } finally {
      db.close();
    }

    // Exempt local config path is allowed without a card.
    const exempt = claimPaths({
      agent: "codex",
      sessionId: "s-gate",
      paths: ["config/env.local.json"],
      intent: "local override",
      projectRoot,
    });
    assert.equal(exempt.length, 1);

    // A lease is not an execution event: open/pending/todo cards keep their status,
    // owner, model, timestamp, ad:meta and ad:status after claim, renewal or release.
    for (const [idx, initialStatus] of (["open", "pending", "todo"] as const).entries()) {
      const code = `ad-op${idx + 1}`;
      const cardPath = join(projectRoot, "其他任务", `${code}_待开始卡_${initialStatus}.md`);
      const original = [
        "---",
        `code: "${code}"`,
        `task_id: "plan-${code}"`,
        `status: "${initialStatus}"`,
        'review_status: "pending"',
        'agent: "gemini-web:main"',
        `title: "待开始卡 ${initialStatus}"`,
        `workspace: "${projectRoot.replaceAll("\\", "/")}"`,
        'updated_at: "2026-11-28 10:00:00"',
        "---",
        "",
        `<!-- ad:meta -->\n<div class="ad-meta" data-focus="next"><span><b>状态</b> 待开始</span><span><b>更新</b> 11-28 10:00</span></div>\n<!-- /ad:meta -->`,
        "",
        "<!-- ad:status -->\n> [!ad-status] ○ 待开始\n> 创建来源 · gemini-web:main\n<!-- /ad:status -->",
        "",
      ].join("\n");
      await writeFile(cardPath, original, "utf8");
      const seed = openDatabase(projectRoot);
      try {
        seed.prepare(`INSERT INTO tasks
          (id, agent, prompt, status, task_file, log_path, created_at, updated_at, model_override, effort)
          VALUES (?, 'gemini-web:main', 'plan', 'queued', 'task.json', 'log', '2026-01-01T00:00:00Z', '2026-11-28 10:00:00', 'old-model', 'high')`)
          .run(`plan-${code}`);
      } finally {
        seed.close();
      }
      const claims = claimPaths({
        agent: "antigravity",
        interactive: true,
        sessionId: `s-claim-${idx}`,
        taskRef: code,
        paths: [`src/claim-${idx}.ts`],
        intent: "take a lease without starting execution",
        projectRoot,
      });
      assert.equal(claims.length, 1);
      assert.equal(claims[0]?.agent, "antigravity");
      assert.equal(await readFile(cardPath, "utf8"), original);
      assert.equal(heartbeatClaims({ agent: "antigravity", sessionId: `s-claim-${idx}`, projectRoot }), 1);
      assert.equal(releaseClaims({ agent: "antigravity", sessionId: `s-claim-${idx}`, projectRoot }), 1);
      assert.equal(await readFile(cardPath, "utf8"), original);
      const check = openDatabase(projectRoot);
      try {
        const row = check.prepare("SELECT agent, status, model_override, effort, updated_at FROM tasks WHERE id = ?")
          .get(`plan-${code}`) as { agent: string; status: string; model_override: string | null; effort: string | null; updated_at: string };
        assert.equal(row.agent, "gemini-web:main");
        assert.equal(row.status, "queued");
        assert.equal(row.model_override, "old-model");
        assert.equal(row.effort, "high");
        assert.equal(row.updated_at, "2026-11-28 10:00:00");
        assert.equal((check.prepare("SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?").get(`plan-${code}`) as { c: number }).c, 0);
      } finally {
        check.close();
      }
    }
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("SessionStart prime hook is fail-open and claim guard blocks unbound core leases", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-hooks-v2-"));
  try {
    installClaudeClaimHook(projectRoot);
    const settings = JSON.parse(await readFile(join(projectRoot, ".claude", "settings.json"), "utf8"));
    assert.ok(Array.isArray(settings.hooks?.SessionStart));

    const hookEnv = { ...process.env };
    for (const key of ["CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "CODEX_THREAD_ID", "AGENTDECK_SESSION_ID", "AGENTDECK_TASK_ID"]) {
      delete hookEnv[key];
    }
    const primeHook = join(projectRoot, ".claude", "hooks", "agentdeck-session-prime.mjs");
    // Fail-open when DB is absent.
    const emptyRun = spawnSync(process.execPath, [primeHook], {
      cwd: projectRoot,
      env: { ...hookEnv, AGENTDECK_HUB_ROOT: projectRoot, AGENTDECK_OBSIDIAN_DIR: projectRoot },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(emptyRun.status, 0);

    // With active card and DB, prints concise prime summary.
    await writeCard(projectRoot, "ad-pr01", "in_progress");
    openDatabase(projectRoot).close();
    const primed = spawnSync(process.execPath, [primeHook], {
      cwd: projectRoot,
      env: { ...hookEnv, AGENTDECK_HUB_ROOT: projectRoot, AGENTDECK_OBSIDIAN_DIR: projectRoot },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(primed.status, 0);
    assert.match(primed.stdout, /Deck Core Prime/);
    assert.match(primed.stdout, /ad-pr01/);

    // If an unbound lease somehow exists in DB for src/**, claim guard blocks editing it.
    const db = openDatabase(projectRoot);
    try {
      const now = new Date().toISOString();
      const exp = new Date(Date.now() + 600_000).toISOString();
      db.prepare(
        "INSERT INTO claims (id, owner_key, agent, task_id, card_ref, path_pattern, intent, created_at, heartbeat_at, expires_at) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)",
      ).run("c-unbound", "agent:claude", "claude", "src/sneak.ts", "unbound", now, now, exp);
    } finally {
      db.close();
    }
    const guardHook = join(projectRoot, ".claude", "hooks", "agentdeck-claim-guard.mjs");
    const blocked = spawnSync(process.execPath, [guardHook], {
      cwd: projectRoot,
      env: { ...hookEnv, AGENTDECK_HUB_ROOT: projectRoot, AGENTDECK_AGENT: "claude" },
      input: JSON.stringify({ cwd: projectRoot, tool_input: { file_path: join(projectRoot, "src/sneak.ts") } }),
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /not bound to a task card/);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("auditUntrackedChanges includes untracked ?? files, respects exemptGlobs, and recognizes card_ref coverage", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-audit-"));
  try {
    await writeFile(join(projectRoot, "README.md"), "init\n", "utf8");
    git(projectRoot, "init", "-b", "main");
    git(projectRoot, "add", ".");
    git(projectRoot, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial");

    await mkdir(join(projectRoot, "src"), { recursive: true });
    await mkdir(join(projectRoot, "sub"), { recursive: true });
    await writeFile(join(projectRoot, "src", "new-file.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    await writeFile(join(projectRoot, "sub", "app.local.json"), '{"secret":true}\n', "utf8");

    const beforeClaim = auditUntrackedChanges({ projectRoot, workspaceRoot: projectRoot });
    assert.equal(beforeClaim.isGitRepo, true);
    assert.equal(beforeClaim.requiresCard, true);
    assert.deepEqual(beforeClaim.exemptFiles, ["sub/app.local.json"]);
    assert.equal(beforeClaim.uncoveredFiles.length, 1);
    assert.equal(beforeClaim.uncoveredFiles[0]?.path, "src/new-file.ts");
    assert.equal(beforeClaim.uncoveredFiles[0]?.untracked, true);
    assert.equal(beforeClaim.uncoveredFiles[0]?.linesChanged, 2);
    assert.match(formatAuditUntrackedReport(beforeClaim), /ALERT: 1 uncovered file/);

    // Bind an active card claim covering src/** -> audit passes.
    await writeCard(projectRoot, "ad-au01", "in_progress");
    claimPaths({
      agent: "codex",
      taskRef: "ad-au01",
      paths: ["src/**"],
      intent: "add new file",
      projectRoot,
    });
    const afterClaim = auditUntrackedChanges({ projectRoot, workspaceRoot: projectRoot });
    assert.equal(afterClaim.requiresCard, false);
    assert.equal(afterClaim.coveredFiles.length, 1);
    assert.equal(afterClaim.coveredFiles[0]?.coveredBy, "ad-au01");

    // Verify loadCardPolicy merges overrides properly.
    await mkdir(join(projectRoot, ".agentdeck/state"), { recursive: true });
    await writeFile(
      join(projectRoot, ".agentdeck/state", "card-policy.json"),
      JSON.stringify({ mode: "warn", trivial: { maxLines: 5 } }),
      "utf8",
    );
    const loaded = loadCardPolicy(projectRoot);
    assert.equal(loaded.mode, "warn");
    assert.equal(loaded.trivial.maxLines, 5);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("startRemoteMcpServer writes logFile and manages pidFile lifecycle", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-remote-pid-"));
  const logFile = join(scratch, "logs", "remote.log");
  const pidFile = join(scratch, "run", "remote.pid");
  try {
    const running = await startRemoteMcpServer(
      {
        secret: "test-remote-secret-9f8e7d6c5b4a3210",
        port: 0,
        projectRoot: scratch,
        obsidianDir: scratch,
        logFile,
        pidFile,
      },
      {},
    );
    assert.equal(existsSync(pidFile), true);
    assert.equal((await readFile(pidFile, "utf8")).trim(), String(process.pid));
    assert.equal(existsSync(logFile), true);
    assert.match(await readFile(logFile, "utf8"), /Listening on/);

    await running.close();
    assert.equal(existsSync(pidFile), false);
    assert.match(await readFile(logFile, "utf8"), /Server stopping/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("claim leaves an English pending card unchanged under the configured legacy prefix", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "ad-en-claim-"));
  try {
    await mkdir(join(projectRoot, "Inbox"), { recursive: true });
    await mkdir(join(projectRoot, ".agentdeck", "state"), { recursive: true });
    await writeFile(join(projectRoot, ".agentdeck", "state", "card-policy.json"), JSON.stringify({
      numbering: { prefix: "card", acceptedPrefixes: ["ah"] },
    }));
    const cardPath = join(projectRoot, "Inbox", "ah-ex.1_Example.md");
    const original = [
      "---", "task_id: plan-example", "status: open", "review_status: pending", "---",
      "# Task Overview", "<!-- ad:meta -->",
      '<div class="ad-meta" data-status="open"><span><b>Status</b> Open</span><span><b>Updated</b> 01-01 00:00</span></div>',
      "<!-- /ad:meta -->", "<!-- ad:status -->", "> [!ad-status] Current Status", "<!-- /ad:status -->", "",
    ].join("\n");
    await writeFile(cardPath, original);
    const leases = claimPaths({ projectRoot, agent: "codex", taskRef: "ah-ex.1", paths: ["src/example.ts"], intent: "Take a lease" });
    assert.equal(leases.length, 1);
    assert.equal(await readFile(cardPath, "utf8"), original);
    releaseClaims({ projectRoot, agent: "codex", sessionId: "one", paths: ["src/example.ts"] });
    assert.equal(await readFile(cardPath, "utf8"), original);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
