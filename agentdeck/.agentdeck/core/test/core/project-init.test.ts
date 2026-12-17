import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cardCodePattern, DEFAULT_CARD_POLICY } from "../../src/core/card-policy.js";
import { openDatabase } from "../../src/core/database.js";
import { initProject } from "../../src/core/project-init.js";
import { refreshWorkbench, scanWorkbenchCards } from "../../src/core/workbench.js";

const coreRoot = fileURLToPath(new URL("../..", import.meta.url));
const bin = join(coreRoot, "bin/agentdeck.mjs");

test("initProject registers routing, creates Project Hub as init card, and preserves user notes on refresh", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-project-init-zh-"));
  const workspace = join(root, "workspaces", "Nova");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    join(root, "工作台.md"),
    "---\ncssclasses: [ad-home]\n---\n\n<!-- ad:dashboard-stats -->\n<!-- /ad:dashboard-stats -->\n\n<!-- ad:projects -->\n<!-- /ad:projects -->\n",
    "utf8",
  );
  const db = openDatabase(root);
  db.close();

  const res = initProject({
    name: "Nova",
    code: "nv",
    workspace,
    aliases: ["NV"],
    goal: "搭建 Nova 项目空间与首轮实验流水线。",
    notes: "采用项目主页作为初始化卡片，业务任务直接从 ad-nv.1 起号。",
    initializedAt: "2026-12-04",
    lang: "zh",
    projectRoot: root,
    obsidianDir: root,
  });

  assert.equal(res.project, "Nova");
  assert.equal(res.code, "nv");
  assert.deepEqual(res.aliases, ["NV"]);
  assert.equal(res.hubCreated, true);
  assert.equal(res.hubUpdated, true);
  assert.equal(res.routingUpdated, true);
  assert.equal(res.relativeHubPath, "项目/Nova/Nova.md");
  assert.equal(existsSync(res.hubPath), true);

  const hubText = readFileSync(res.hubPath, "utf8");
  assert.match(hubText, /ad_type: project_hub/);
  assert.match(hubText, /project: "Nova"/);
  assert.match(hubText, /project_code: "nv"/);
  assert.match(hubText, /initialized_at: "2026-12-04"/);
  assert.doesNotMatch(hubText, /^task_id:/m);
  assert.doesNotMatch(hubText, /^status:/m);
  assert.match(hubText, /## 项目初始化与概况/);
  assert.match(hubText, /`nv`（新任务从 `ad-nv\.1` 起）/);
  assert.match(hubText, /搭建 Nova 项目空间与首轮实验流水线。/);
  assert.match(hubText, /业务任务直接从 ad-nv\.1 起号。/);

  // Must not pollute task scans or Tasks.base.
  assert.equal(scanWorkbenchCards(root).length, 0);

  // Initialized 0-card project appears in Dashboard Bento Grid with link to its hub.
  const dashboard = readFileSync(join(root, "工作台.md"), "utf8");
  assert.match(dashboard, /data-href="项目\/Nova\/Nova"/);
  assert.match(dashboard, />Nova<\/a>/);

  // Routing JSON records code, workspace root, and alias.
  const routing = JSON.parse(readFileSync(res.routingPath!, "utf8")) as {
    codes: Record<string, string>;
    roots: Record<string, string>;
    aliases: Record<string, string>;
  };
  assert.equal(routing.codes.Nova, "nv");
  assert.equal(routing.aliases.NV, "Nova");
  assert.ok(routing.roots.Nova?.endsWith("/workspaces/Nova"));

  // Adding a real task card and refreshing preserves the initialization overview intact.
  writeFileSync(
    join(root, "项目", "Nova", "ad-nv.1_FirstTask.md"),
    "---\ntask_id: t-nv-1\ncode: ad-nv.1\ntitle: First Real Task\nproject: Nova\nstatus: in_progress\nupdated_at: 2026-12-04T10:00:00Z\n---\n",
    "utf8",
  );
  const refreshed = refreshWorkbench(root, root, undefined, "zh");
  assert.equal(refreshed.updated, true);
  const afterRefresh = readFileSync(res.hubPath, "utf8");
  assert.match(afterRefresh, /搭建 Nova 项目空间与首轮实验流水线。/);
  assert.match(afterRefresh, /\[\[项目\/Nova\/ad-nv\.1_FirstTask\|ad-nv\.1 · First Real Task\]\]/);

  // Conflicting code or alias for a different project is rejected.
  assert.throws(
    () =>
      initProject({
        name: "Other",
        code: "nv",
        projectRoot: root,
        obsidianDir: root,
        lang: "zh",
      }),
    /already assigned to "Nova"/,
  );
  assert.throws(
    () =>
      initProject({
        name: "Other",
        aliases: ["NV"],
        projectRoot: root,
        obsidianDir: root,
        lang: "zh",
      }),
    /already assigned to "Nova"/,
  );
});

test("deck project init CLI supports English vaults and backfills existing legacy hubs without losing custom notes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-project-init-en-"));
  const workspace = join(root, "repos", "Helios");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, "Projects", "Helios"), { recursive: true });
  writeFileSync(
    join(root, "Dashboard.md"),
    "---\ncssclasses: [ad-home]\n---\n\n<!-- ad:dashboard-stats -->\n<!-- /ad:dashboard-stats -->\n\n<!-- ad:projects -->\n<!-- /ad:projects -->\n",
    "utf8",
  );
  // Simulate an older project hub that has no initialization overview section yet.
  const hubPath = join(root, "Projects", "Helios", "Helios.md");
  writeFileSync(
    hubPath,
    [
      "---",
      "cssclasses:",
      "  - ad-project-hub",
      "ad_type: project_hub",
      'project: "Helios"',
      "---",
      "",
      "← [[Dashboard|Dashboard]] · <a class=\"internal-link\" data-href=\"Tasks.base#By Project\" href=\"Tasks.base#By Project\">By Project</a>",
      "",
      "# Helios",
      "",
      "<!-- ad:hub-stats -->",
      "placeholder",
      "<!-- /ad:hub-stats -->",
      "",
      "<!-- ad:hub-cards -->",
      "placeholder",
      "<!-- /ad:hub-cards -->",
      "",
      "## Manual Notes",
      "",
      "Keep these handwritten notes.",
      "",
    ].join("\n"),
    "utf8",
  );

  const stdout = execFileSync(
    process.execPath,
    [
      bin,
      "project",
      "init",
      "Helios",
      "--code",
      "hl",
      "--workspace",
      workspace,
      "--goal",
      "Coordinate Helios runtime tasks.",
      "--lang",
      "en",
      "--project-root",
      root,
      "--obsidian-dir",
      root,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true },
  );

  const parsed = JSON.parse(stdout) as {
    project: string;
    code: string;
    hubCreated: boolean;
    hubUpdated: boolean;
    relativeHubPath: string;
  };
  assert.equal(parsed.project, "Helios");
  assert.equal(parsed.code, "hl");
  assert.equal(parsed.hubCreated, false);
  assert.equal(parsed.hubUpdated, true);
  assert.equal(parsed.relativeHubPath, "Projects/Helios/Helios.md");

  const updated = readFileSync(hubPath, "utf8");
  assert.match(updated, /project_code: "hl"/);
  assert.match(updated, /## Project Overview & Initialization/);
  assert.match(updated, /`hl` \(tasks start at `ad-hl\.1`\)/);
  assert.match(updated, /Coordinate Helios runtime tasks\./);
  assert.match(updated, /Keep these handwritten notes\./);
});

test("card numbering defaults disable top-level .0 while cardCodePattern accepts zero sub-segments", () => {
  assert.equal(DEFAULT_CARD_POLICY.numbering.allowInitZero, false);
  const pattern = cardCodePattern();
  assert.equal(pattern.test("ad-ex.1.4.0.1"), true);
  assert.equal(pattern.test("ad-ex.1.0"), true);
  assert.equal(pattern.test("ad-ex.1.4.01"), false);
  assert.equal(pattern.test("ad-ex.1.4.00"), false);
});
