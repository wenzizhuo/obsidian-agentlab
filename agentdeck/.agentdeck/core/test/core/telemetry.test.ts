import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../../src/core/database.js";
import { backfillTelemetryHistory, computeRoutingTelemetry } from "../../src/core/telemetry.js";

test("computeRoutingTelemetry keeps cache_hit_ratio within [0, 1] across codex, dsh, and claude usage schemas", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-telemetry-ratio-"));
  try {
    mkdirSync(join(root, ".agentdeck/state"), { recursive: true });
    mkdirSync(join(root, ".agentdeck", "raw", "by-id", "t-raw"), { recursive: true });

    const db = openDatabase(root);
    const now = new Date().toISOString();
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, project_name, task_file, log_path, created_at, updated_at)
        VALUES
          ('t-codex', 'codex', 'p', 'completed', 'DemoProj', 't1.md', 'l1.log', ?, ?),
          ('t-dsh', 'dsh', 'p', 'completed', 'DemoProj', 't2.md', 'l2.log', ?, ?),
          ('t-claude', 'claude', 'p', 'completed', 'DemoProj', 't3.md', 'l3.log', ?, ?)
      `).run(now, now, now, now, now, now);

      // 1. Codex: inputTokens includes cachedInputTokens (10000 = 100 fresh + 9900 cached)
      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, status, usage_json, started_at, finished_at)
        VALUES (?, 'codex', 'gpt-6.2-sol', 'medium', 'completed', ?, ?, ?)
      `).run(
        "t-codex",
        JSON.stringify({ inputTokens: 10000, freshInputTokens: 100, cachedInputTokens: 9900, outputTokens: 200 }),
        now,
        now,
      );

      // 2. DSH: adapter sets inputTokens === freshInputTokens (excluding cachedInputTokens)
      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, status, usage_json, started_at, finished_at)
        VALUES (?, 'dsh', 'deepseek-v4.1-flash', 'default', 'completed', ?, ?, ?)
      `).run(
        "t-dsh",
        JSON.stringify({ inputTokens: 1000, freshInputTokens: 1000, cachedInputTokens: 2600, outputTokens: 300 }),
        now,
        now,
      );

      // 3. Claude: adapter sets inputTokens === input_tokens (excluding cache_read_input_tokens)
      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, status, usage_json, started_at, finished_at)
        VALUES (?, 'claude', 'claude-sonnet-5-5', 'medium', 'completed', ?, ?, ?)
      `).run(
        "t-claude",
        JSON.stringify({ inputTokens: 100, freshInputTokens: 150, cachedInputTokens: 9500, outputTokens: 400 }),
        now,
        now,
      );
    } finally {
      db.close();
    }

    // 4. Legacy raw .run.json without freshInputTokens (Anthropic cache_read_input_tokens)
    writeFileSync(
      join(root, ".agentdeck", "raw", "by-id", "t-raw", "round-01.run.json"),
      JSON.stringify({
        run_id: "r-claude-legacy",
        task_id: "t-claude-legacy",
        agent: "claude",
        model: "claude-sonnet-5-5",
        effort: "high",
        state: "completed",
        exit_code: 0,
        started_at: now,
        finished_at: now,
        usage: { input_tokens: 100, cache_read_input_tokens: 9900, output_tokens: 50 },
      }),
      "utf8",
    );

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 30 });
    const byAgent = new Map(res.buckets.map((b) => [`${b.agent}/${b.model}/${b.effort}`, b]));

    const codex = byAgent.get("codex/gpt-6.2-sol/medium");
    assert.ok(codex);
    assert.equal(codex.cache_hit_ratio, 0.99);

    const dsh = byAgent.get("dsh/deepseek-v4.1-flash/unknown");
    assert.ok(dsh);
    // 2600 / (1000 + 2600) = 0.7222
    assert.equal(dsh.cache_hit_ratio, 0.7222);

    const claude = byAgent.get("claude/claude-sonnet-5-5/medium");
    assert.ok(claude);
    // 9500 / (150 + 9500) = 0.9845
    assert.equal(claude.cache_hit_ratio, 0.9845);

    const claudeLegacy = byAgent.get("claude/claude-sonnet-5-5/high");
    assert.ok(claudeLegacy);
    // 9900 / (100 + 9900) = 0.99
    assert.equal(claudeLegacy.cache_hit_ratio, 0.99);

    for (const bucket of [...res.buckets, ...res.fallback_by_model, ...res.fallback_by_agent]) {
      if (bucket.cache_hit_ratio !== null) {
        assert.ok(bucket.cache_hit_ratio >= 0 && bucket.cache_hit_ratio <= 1, `out of range: ${bucket.cache_hit_ratio}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("telemetry normalizes unknown/default models & efforts, keeps missing metadata unknown, sets first_pass=0 on failure, extracts raw_log usage, and backfills project_name", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-telemetry-norm-"));
  try {
    mkdirSync(join(root, ".agentdeck/state"), { recursive: true });
    mkdirSync(join(root, ".agentdeck", "raw", "by-id", "t-raw-codex"), { recursive: true });
    mkdirSync(join(root, ".agentdeck", "raw", "by-id", "t-raw-kimi"), { recursive: true });
    mkdirSync(join(root, "项目", "Example Project"), { recursive: true });

    const now = new Date().toISOString();
    // Card under 项目/Example Project/ with project: null in frontmatter
    writeFileSync(
      join(root, "项目", "Example Project", "ad-9999_Test.md"),
      [
        "---",
        "task_id: t-vdm-codex",
        "code: ad-9999",
        "project: null",
        "---",
        "# Test",
      ].join("\n"),
      "utf8",
    );

    const db = openDatabase(root);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, project_name, mirror_path, task_file, log_path, created_at, updated_at)
        VALUES
          ('t-vdm-codex', 'codex', 'p', 'completed', 'null', '项目/Example Project/ad-9999_Test.md', 't1.md', 'l1.log', ?, ?),
          ('t-ag', 'antigravity', 'p', 'completed', NULL, '其他任务/ad-1111_Ag.md', 't2.md', 'l2.log', ?, ?),
          ('t-dsh-def', 'dsh', 'p', 'completed', NULL, NULL, 't3.md', 'l3.log', ?, ?)
      `).run(now, now, now, now, now, now);

      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
        VALUES
          ('t-vdm-codex', 'codex', 'unknown', NULL, 'completed', ?, ?),
          ('t-ag', 'antigravity', 'agent default', NULL, 'completed', ?, ?),
          ('t-dsh-def', 'dsh', NULL, 'default', 'completed', ?, ?)
      `).run(now, now, now, now, now, now);
    } finally {
      db.close();
    }

    const codexLog = join(root, ".agentdeck", "raw", "by-id", "t-raw-codex", "round-01.jsonl");
    writeFileSync(
      codexLog,
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
      }) + "\n",
      "utf8",
    );
    const codexRunPath = join(root, ".agentdeck", "raw", "by-id", "t-raw-codex", "round-01.run.json");
    writeFileSync(
      codexRunPath,
      JSON.stringify({
        run_id: "r-codex-1",
        task_id: "t-vdm-codex",
        agent: "codex",
        model: "gpt-6.2-sol",
        state: "completed",
        exit_code: 0,
        raw_log: codexLog,
        started_at: now,
        finished_at: now,
      }),
      "utf8",
    );

    const kimiRunPath = join(root, ".agentdeck", "raw", "by-id", "t-raw-kimi", "round-01.run.json");
    writeFileSync(
      kimiRunPath,
      JSON.stringify({
        run_id: "r-kimi-fail",
        task_id: "t-kimi",
        agent: "dsh",
        model: "kimi-k3.1-pro",
        effort: "high",
        state: "failed",
        exit_code: 1,
        started_at: now,
        finished_at: now,
      }),
      "utf8",
    );

    const bf = backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });
    assert.ok(bf.updated_db_runs >= 3);
    assert.equal(bf.updated_run_json, 2);
    assert.ok(bf.fields_filled.project_name >= 1);
    assert.ok(bf.fields_filled.usage >= 1);
    assert.ok(bf.fields_filled.first_pass >= 2);

    const kimiUpdated = JSON.parse(readFileSync(kimiRunPath, "utf8")) as Record<string, unknown>;
    assert.equal(kimiUpdated.first_pass, false);

    const codexUpdated = JSON.parse(readFileSync(codexRunPath, "utf8")) as Record<string, unknown>;
    assert.equal(codexUpdated.effort, "unknown");
    assert.equal(codexUpdated.project_name, "Example Project");
    assert.ok(codexUpdated.usage);

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 30 });
    assert.equal(res.buckets.some((b) => b.model === "unknown"), true);

    const byKey = new Map(res.buckets.map((b) => [`${b.agent}/${b.model}/${b.effort}`, b]));
    const codexBucket = byKey.get("codex/gpt-6.2-sol/unknown");
    assert.ok(codexBucket);
    assert.equal(codexBucket.runs_total, 1);
    assert.equal(byKey.get("codex/unknown/unknown")?.runs_total, 1);
    assert.equal(codexBucket.avg_fresh_tokens, 250);
    assert.equal(codexBucket.cache_hit_ratio, 0.8);

    const agBucket = byKey.get("antigravity/unknown/unknown");
    assert.ok(agBucket);
    assert.equal(agBucket.runs_total, 1);

    const dshBucket = byKey.get("dsh/unknown/unknown");
    assert.ok(dshBucket);
    assert.equal(dshBucket.runs_total, 1);

    const kimiBucket = byKey.get("dsh/kimi-k3.1-pro/high");
    assert.ok(kimiBucket);
    assert.equal(kimiBucket.exec_success_rate, 0);
    assert.equal(kimiBucket.first_pass_rate, 0);

    const vdmFiltered = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 30, project: "Example Project" });
    assert.equal(vdmFiltered.total_runs, 2);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("backfillTelemetryHistory idempotently scans English legacy summaries and bilingual controller labels", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-telemetry-ag-cards-"));
  try {
    mkdirSync(join(root, ".agentdeck/state"), { recursive: true });
    mkdirSync(join(root, "Projects", "Example Project", "Legacy card"), { recursive: true });

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const localTs = (d: Date) =>
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const t1 = localTs(new Date(now.getTime() - 20 * 60 * 1000));
    const t2 = localTs(new Date(now.getTime() - 5 * 60 * 1000));

    writeFileSync(
      join(root, "Projects", "Example Project", "Legacy card", "Summary.md"),
      [
        "---",
        "task_id: plan-ag-hist-1",
        "code: ad-ag99",
        "title: AG Card History",
        "status: in_progress",
        "project: null",
        "---",
        "",
        "# Progress and Execution History",
        `## ${t2}`,
        "> [!ad-model] model",
        "> - **Controller**: `Antigravity` · `Gemini 4 Hydrogen` · `Medium`",
        "- 第二次推进",
        "",
        `## ${t1}`,
        "> [!ad-model] model",
        "> - **总控**：`Antigravity`",
        "- 第一次推进",
      ].join("\n"),
      "utf8",
    );

    const db = openDatabase(root);
    db.close();

    const first = backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });
    assert.equal(first.updated_db_runs, 2);

    const second = backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });
    assert.equal(second.updated_db_runs, 0);

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 7, project: "Example Project" });
    assert.equal(res.total_runs, 2);
    assert.equal(res.buckets.length, 2);
    assert.ok(res.buckets.every(bucket => bucket.agent === "antigravity"));
    assert.ok(res.buckets.some(bucket => bucket.model === "Gemini 4 Hydrogen" && bucket.effort === "medium"));
    assert.ok(res.buckets.some(bucket => bucket.model === "unknown" && bucket.effort === "unknown"));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("computeRoutingTelemetry computes 1/n first_pass_rate for noCard/child delegate task_runs when parent is closed/passed", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-telemetry-nocard-"));
  try {
    mkdirSync(join(root, ".agentdeck/state"), { recursive: true });
    const db = openDatabase(root);
    const now = new Date().toISOString();
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, reassignments, task_file, log_path, created_at, updated_at)
        VALUES
          ('p-1', 'antigravity', 'p', 'closed', NULL, 0, 0, 'tp.md', 'lp.log', ?, ?),
          ('t-nocard-ok', 'claude', 'implement parser module', 'completed', 'p-1', 1, 0, 't1.md', 'l1.log', ?, ?),
          ('t-nocard-rework', 'claude', 'build frontend dashboard', 'completed', 'p-1', 1, 0, 't2.md', 'l2.log', ?, ?)
      `).run(now, now, now, now, now, now);

      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, resumed, status, started_at, finished_at)
        VALUES
          ('t-nocard-ok', 'claude', 'deepseek-v4.1-flash', 'default', 0, 'completed', ?, ?),
          ('t-nocard-rework', 'claude', 'deepseek-v4.1-flash', 'default', 0, 'failed', ?, ?),
          ('t-nocard-rework', 'claude', 'deepseek-v4.1-flash', 'default', 1, 'completed', ?, ?)
      `).run(now, now, now, now, now, now);
    } finally {
      db.close();
    }

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 7 });
    const claudeBucket = res.buckets.find((b) => b.agent === "claude" && b.model === "deepseek-v4.1-flash");
    assert.ok(claudeBucket);
    assert.equal(claudeBucket.runs_total, 3);
    assert.equal(claudeBucket.effective_rated_tasks, 2);
    // (1/1 + 1/2) / 2 = 0.75
    assert.equal(claudeBucket.first_pass_rate, 0.75);
    assert.equal(claudeBucket.rework_rate, 0.25);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("computeRoutingTelemetry unifies 3 pathways, excludes orchestrator nodes, applies 1/n decay, counts cancelled as 0, and keeps pending leaves null", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-telemetry-leaf-1n-"));
  try {
    mkdirSync(join(root, ".agentdeck/state"), { recursive: true });
    mkdirSync(join(root, "其他任务"), { recursive: true });
    mkdirSync(join(root, ".agentdeck", "raw", "by-id", "t-path-a-pass"), { recursive: true });
    mkdirSync(join(root, ".agentdeck", "raw", "by-id", "t-path-a-pending"), { recursive: true });

    const t0 = new Date(Date.now() - 3600_000).toISOString();
    const t1 = new Date(Date.now() - 3000_000).toISOString();
    const t2 = new Date(Date.now() - 2400_000).toISOString();
    const t3 = new Date(Date.now() - 1800_000).toISOString();
    const t4 = new Date(Date.now() - 1200_000).toISOString();

    // Pathway A: standalone passed card with 2 raw runs (1 failed + 1 passed => n=2 => 0.5)
    writeFileSync(
      join(root, "其他任务", "ad-a001_Pass2.md"),
      "---\ntask_id: t-path-a-pass\ncode: ad-a001\nstatus: closed\nreview_status: passed\n---\n# A1\n",
      "utf8",
    );
    writeFileSync(
      join(root, ".agentdeck", "raw", "by-id", "t-path-a-pass", "round-01.run.json"),
      JSON.stringify({ run_id: "ra-1", task_id: "t-path-a-pass", agent: "codex", model: "gpt-6.2-sol", effort: "high", state: "failed", exit_code: 1, started_at: t0, finished_at: t1 }),
      "utf8",
    );
    writeFileSync(
      join(root, ".agentdeck", "raw", "by-id", "t-path-a-pass", "round-02.run.json"),
      JSON.stringify({ run_id: "ra-2", task_id: "t-path-a-pass", agent: "codex", model: "gpt-6.2-sol", effort: "high", state: "completed", exit_code: 0, started_at: t1, finished_at: t2 }),
      "utf8",
    );

    // Pathway A: completed + pending standalone card -> MUST stay null (not in denominator)
    writeFileSync(
      join(root, "其他任务", "ad-a002_Pending.md"),
      "---\ntask_id: t-path-a-pending\ncode: ad-a002\nstatus: completed\nreview_status: pending\n---\n# A2\n",
      "utf8",
    );
    writeFileSync(
      join(root, ".agentdeck", "raw", "by-id", "t-path-a-pending", "round-01.run.json"),
      JSON.stringify({ run_id: "ra-p1", task_id: "t-path-a-pending", agent: "codex", model: "gpt-6.2-sol", effort: "high", state: "completed", exit_code: 0, started_at: t2, finished_at: t3 }),
      "utf8",
    );

    // Pathway C: parent card ad-c001 (closed/passed) + child card ad-c001.1 (pending, inherits passed)
    writeFileSync(
      join(root, "其他任务", "ad-c001_Parent.md"),
      "---\ntask_id: t-path-c-parent\ncode: ad-c001\nstatus: closed\nreview_status: passed\n---\n# Parent\n",
      "utf8",
    );
    writeFileSync(
      join(root, "其他任务", "ad-c001.1_Child.md"),
      "---\ntask_id: t-path-c-child\ncode: ad-c001.1\nparent: ad-c001\nstatus: completed\nreview_status: pending\n---\n# Child\n",
      "utf8",
    );

    const db = openDatabase(root);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, parent_id, no_card, rework_of, title, task_file, log_path, created_at, finished_at, updated_at)
        VALUES
          ('t-path-c-parent', 'antigravity', 'orchestrate C', 'running', NULL, 0, NULL, 'Parent C', 'pc.md', 'pc.log', ?, ?, ?),
          ('t-path-c-child', 'dsh', 'child C', 'completed', 't-path-c-parent', 0, NULL, 'Child C', 'cc.md', 'cc.log', ?, ?, ?),
          ('t-path-b-parent', 'antigravity', 'orchestrate B', 'closed', NULL, 0, NULL, 'Parent B', 'pb.md', 'pb.log', ?, ?, ?),
          ('t-b-1', 'claude', 'implement feature X', 'completed', 't-path-b-parent', 1, NULL, 'Feat X', 'b1.md', 'b1.log', ?, ?, ?),
          ('t-b-2', 'claude', 'rework feature X', 'completed', 't-path-b-parent', 1, 't-b-1', 'Feat X', 'b2.md', 'b2.log', ?, ?, ?),
          ('t-b-3', 'claude', 'rework feature X again', 'completed', 't-path-b-parent', 1, 't-b-2', 'Feat X', 'b3.md', 'b3.log', ?, ?, ?),
          ('t-b-cancel', 'claude', 'cancelled task', 'cancelled', 't-path-b-parent', 1, NULL, 'Cancel Y', 'bc.md', 'bc.log', ?, ?, ?)
      `).run(
        t0, t1, t1,
        t1, t2, t2,
        t0, t4, t4,
        t0, t1, t1,
        t1, t2, t2,
        t2, t3, t3,
        t3, t4, t4,
      );

      db.prepare(`
        INSERT INTO task_runs (task_id, agent, model, effort, resumed, status, started_at, finished_at)
        VALUES
          ('t-path-c-parent', 'antigravity', 'Gemini 4 Hydrogen', 'medium', 0, 'completed', ?, ?),
          ('t-path-b-parent', 'antigravity', 'Gemini 4 Hydrogen', 'medium', 0, 'completed', ?, ?),
          ('t-path-c-child', 'dsh', 'deepseek-v4.1-flash', 'default', 0, 'completed', ?, ?),
          ('t-b-1', 'claude', 'claude-sonnet-5-5', 'medium', 0, 'completed', ?, ?),
          ('t-b-2', 'claude', 'claude-sonnet-5-5', 'medium', 0, 'completed', ?, ?),
          ('t-b-3', 'claude', 'claude-sonnet-5-5', 'medium', 0, 'completed', ?, ?),
          ('t-b-cancel', 'claude', 'claude-sonnet-5-5', 'medium', 0, 'cancelled', ?, ?)
      `).run(t0, t1, t0, t4, t1, t2, t0, t1, t1, t2, t2, t3, t3, t4);
    } finally {
      db.close();
    }

    // Backfill should sync ad-c001's closed + passed into SQLite
    backfillTelemetryHistory({ projectRoot: root, obsidianDir: root });

    const res = computeRoutingTelemetry({ projectRoot: root, obsidianDir: root, days: 7 });
    const byKey = new Map(res.buckets.map((b) => [`${b.agent}/${b.model}/${b.effort}`, b]));

    // Orchestrator antigravity: 2 calls tracked, but 0 rated leaves -> first_pass_rate === null
    const ag = byKey.get("antigravity/Gemini 4 Hydrogen/medium");
    assert.ok(ag);
    assert.equal(ag.runs_total, 2);
    assert.equal(ag.effective_rated_tasks, 0);
    assert.equal(ag.first_pass_rate, null);

    // Pathway A: codex has 1 passed leaf (n=2 -> 0.5) and 1 pending leaf (excluded) => 0.5
    const codex = byKey.get("codex/gpt-6.2-sol/high");
    assert.ok(codex);
    assert.equal(codex.runs_total, 3);
    assert.equal(codex.effective_rated_tasks, 1);
    assert.equal(codex.first_pass_rate, 0.5);

    // Pathway C: dsh child ad-c001.1 inherits passed/closed from ad-c001 => 1/1 = 1.0
    const dsh = byKey.get("dsh/deepseek-v4.1-flash/unknown");
    assert.ok(dsh);
    assert.equal(dsh.effective_rated_tasks, 1);
    assert.equal(dsh.first_pass_rate, 1);

    // Pathway B: claude has 1 reworked leaf (3 chained tasks => 1/3) + 1 cancelled leaf (0) => (1/3 + 0) / 2 = 0.1667
    const claude = byKey.get("claude/claude-sonnet-5-5/medium");
    assert.ok(claude);
    assert.equal(claude.runs_total, 4);
    assert.equal(claude.effective_rated_tasks, 2);
    assert.equal(claude.first_pass_rate, 0.1667);
    assert.equal(claude.rework_rate, 0.8333);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
