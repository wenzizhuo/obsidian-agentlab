import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../src/core/database.js";
import {
  isSelfWrittenWorkbenchContent,
  refreshWorkbench,
  startWorkbenchWatcher,
} from "../../src/core/workbench.js";

function makeWorkbenchFixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-workbench-"));
  mkdirSync(join(root, "项目", "DemoProj"), { recursive: true });
  mkdirSync(join(root, "其他任务"), { recursive: true });
  writeFileSync(
    join(root, "工作台.md"),
    [
      "---",
      "cssclasses: [ad-home]",
      "---",
      "",
      "<!-- ad:dashboard-stats -->",
      "placeholder",
      "<!-- /ad:dashboard-stats -->",
      "",
      "## 当前焦点与已定共识",
      "",
      "<!-- ad:focus -->",
      "**主线摘要**：暂无共享焦点备忘",
      "**置顶卡号**：—",
      "**已定共识**：",
      "- 暂无",
      '<!-- ad:focus-meta {"hash":"","synced_at":""} -->',
      "<!-- /ad:focus -->",
      "",
      "## 项目阵地",
      "",
      "<!-- ad:projects -->",
      "placeholder",
      "<!-- /ad:projects -->",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "DemoProj", "ad-demo.1_Sample.md"),
    [
      "---",
      "task_id: task-demo-1",
      "code: ad-demo.1",
      "title: Sample",
      "project: DemoProj",
      "status: in_progress",
      "handoff_pending: true",
      "updated_at: 2026-11-30T02:00:00.000Z",
      "---",
      "",
    ].join("\n"),
    "utf8",
  );
  const db = openDatabase(root);
  db.close();
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("refreshWorkbench renders stats and projects", () => {
  const { root, cleanup } = makeWorkbenchFixture();
  try {
    const res1 = refreshWorkbench(root, root);
    assert.equal(res1.updated, true);
    assert.equal("focusSyncStatus" in res1, false);
    const md1 = readFileSync(join(root, "工作台.md"), "utf8");
    assert.ok(md1.includes("<b>推进中</b> 0"), "pending handoff is counted only under needs human");
    assert.ok(md1.includes("<b>待我处理</b> 1"));
    assert.ok(md1.includes("DemoProj"));
    assert.ok(md1.includes("ad-demo.1"));

    // A hand-edited ad:focus block in Obsidian is never absorbed into the DB or rewritten.
    const edited = md1.replace("**主线摘要**：暂无共享焦点备忘", "**主线摘要**：Obsidian 手改主线");
    writeFileSync(join(root, "工作台.md"), edited, "utf8");
    const res2 = refreshWorkbench(root, root);
    assert.equal(res2.updated, false);
    assert.ok(readFileSync(join(root, "工作台.md"), "utf8").includes("Obsidian 手改主线"));

  } finally {
    cleanup();
  }
});

test("startWorkbenchWatcher suppresses self-writes and debounces card changes", async () => {
  const { root, cleanup } = makeWorkbenchFixture();
  try {
    refreshWorkbench(root, root);
    const workbenchPath = join(root, "工作台.md");
    const currentMd = readFileSync(workbenchPath, "utf8");
    const untouchedFolder = join(root, "项目", "Other");
    mkdirSync(untouchedFolder, { recursive: true });
    const untouchedRoot = join(untouchedFolder, "Other.md");
    const legacyHub = "---\nad_type: project_hub\nproject: Other\n---\n\n# Other\n";
    writeFileSync(untouchedRoot, legacyHub, "utf8");
    assert.equal(isSelfWrittenWorkbenchContent(workbenchPath, currentMd), true);
    assert.equal(isSelfWrittenWorkbenchContent(workbenchPath, currentMd + "\n<!-- manual edit -->"), false);

    let refreshCount = 0;
    const watcher = startWorkbenchWatcher({
      projectRoot: root,
      obsidianDir: root,
      debounceMs: 220,
      onRefresh: () => {
        refreshCount += 1;
      },
    });
    try {
      // Simulate manual card status change in Obsidian
      const cardPath = join(root, "项目", "DemoProj", "ad-demo.1_Sample.md");
      const cardRaw = readFileSync(cardPath, "utf8");
      writeFileSync(cardPath, cardRaw.replace("status: in_progress", "status: closed"), "utf8");

      await new Promise((r) => setTimeout(r, 600));
      assert.ok(refreshCount >= 1, "watcher should debounce and trigger refresh on card edit");
      const updatedMd = readFileSync(workbenchPath, "utf8");
      assert.ok(updatedMd.includes("<b>推进中</b> 0"), "stats should reflect closed card");
      assert.equal(readFileSync(untouchedRoot, "utf8"), legacyHub,
        "a card edit must leave unrelated legacy project hubs intact");
      writeFileSync(join(untouchedFolder, "ad-other.1_Task.md"),
        "---\ntask_id: other-task\ncode: ad-other.1\nstatus: open\n---\n", "utf8");
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(readFileSync(untouchedRoot, "utf8"), legacyHub,
        "a background edit in a legacy project must leave migration to an explicit refresh");
    } finally {
      watcher.close();
    }
  } finally {
    cleanup();
  }
});

test("refreshWorkbench adds the ordered fallback to earlier plugin dashboards while preserving user content", () => {
  const { root, cleanup } = makeWorkbenchFixture();
  try {
    const workbenchPath = join(root, "工作台.md");
    const ledger = "任务索引.base#全部台账";
    const oldFallback = '<p class="ad-workbench-fallback"><a class="internal-link" data-href="' +
      ledger + '" href="' + ledger + '">全部台账</a> · 打开任务台账可查看当前任务和近期动态。</p>';
    writeFileSync(workbenchPath, ["\`\`\`ad-workbench", "\`\`\`", "", oldFallback, "", "User note", ""].join("\n"), "utf8");
    assert.equal(refreshWorkbench(root, root).updated, true);
    const dashboard = readFileSync(workbenchPath, "utf8");
    assert.match(dashboard, /项目阵地 → 当前任务 → 近期动态/);
    assert.match(dashboard, /User note/);
    assert.equal(refreshWorkbench(root, root).updated, false);
  } finally {
    cleanup();
  }
});

test("refreshWorkbench migrates the stock dashboard into a single plugin block and preserves fallback navigation", () => {
  const { root, cleanup } = makeWorkbenchFixture();
  try {
    const workbenchPath = join(root, "工作台.md");
    writeFileSync(workbenchPath, [
      "---", "cssclasses: [ad-home]", "---", "",
      "<!-- ad:dashboard-stats -->",
      '<a class="external-link ad-nav-pill" href="file:///vault/MAP.md">中心 MAP</a>',
      "<!-- /ad:dashboard-stats -->", "",
      "## 当前任务", "", "![[任务索引.base#当前任务]]", "",
      "## 项目阵地", "", "<!-- ad:projects -->", "<!-- /ad:projects -->", "",
      "## 近期动态", "", "![[任务索引.base#近期动态]]", "",
    ].join("\r\n"), "utf8");
    assert.equal(refreshWorkbench(root, root).updated, true);
    const dashboard = readFileSync(workbenchPath, "utf8");
    assert.match(dashboard, /```ad-workbench\n```/);
    assert.match(dashboard, /class="ad-workbench-fallback".*任务索引.base#全部台账/);
    assert.match(dashboard, /项目阵地 → 当前任务 → 近期动态/);
    assert.match(dashboard, /href="file:\/\/\/vault\/MAP.md"/);
    assert.doesNotMatch(dashboard, /!\[\[|ad-bento|ad:projects/);
    assert.equal(refreshWorkbench(root, root).updated, false);
  } finally {
    cleanup();
  }
});
