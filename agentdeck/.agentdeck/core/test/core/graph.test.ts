import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildDefaultGraphConfig,
  buildDefaultLocalGraphPreset,
  buildGlobalProjectColorGroups,
  buildGraphPresetBundle,
  discoverProjectFolders,
  ensureGraphConfig,
  hexToRgbInt,
  isDefaultEmptyGraphConfig,
  PROJECT_GALAXY_PALETTE,
  syncProjectHubs,
  writeGraphPresetBundle,
} from "../../src/core/graph.js";
import { deckLabels } from "../../src/core/i18n.js";
import { openDatabase } from "../../src/core/database.js";
import { refreshWorkbench, scanWorkbenchCards } from "../../src/core/workbench.js";

test("v3 global graph uses compact pure-project colors; local graph uses 1-hop task-status colors with always-on labels", () => {
  const projects = [
    { name: "AgentDeck", folderPath: "项目/AgentDeck" },
    { name: "Example Analytics", folderPath: "项目/Example Analytics" },
  ];
  const cfg = buildDefaultGraphConfig(projects);
  assert.equal(cfg.showArrow, true);
  assert.equal(cfg.hideUnresolved, true);
  assert.equal(cfg.showOrphans, true);
  assert.ok(cfg.centerStrength >= 0.65, "compact center gravity pulls constellation together");
  assert.ok(cfg.linkDistance <= 120, "compact link distance prevents sprawling layout");
  assert.match(cfg.search, /-path:"AGENTS\.md"/);
  assert.match(cfg.search, /-path:"任务索引\.base"/);
  assert.match(cfg.search, /-path:"Tasks\.base"/);
  assert.match(cfg.search, /-\[status:cancelled\]/);

  // Global Graph: Dashboard + 2 pure project colors + 1 uniform Inbox color = 4 groups (zero status clutter)
  assert.equal(cfg.colorGroups.length, 4);
  assert.equal(cfg.colorGroups[0]!.color.rgb, hexToRgbInt("#E6C384"));
  assert.equal(cfg.colorGroups[1]!.query, 'path:"项目/AgentDeck/"');
  assert.equal(cfg.colorGroups[1]!.color.rgb, hexToRgbInt(PROJECT_GALAXY_PALETTE[0]));
  assert.equal(cfg.colorGroups[2]!.query, 'path:"项目/Example Analytics/"');
  assert.equal(cfg.colorGroups[2]!.color.rgb, hexToRgbInt(PROJECT_GALAXY_PALETTE[1]));
  assert.equal(cfg.colorGroups[3]!.query, 'path:"其他任务/" OR path:"Other Tasks/" OR path:"Inbox/"');

  // Local Graph: 1-hop radial, task-status color groups, negative textFadeMultiplier so labels stay visible
  const local = buildDefaultLocalGraphPreset();
  assert.equal(local.localJumps, 1);
  assert.equal(local.localInterlinks, false);
  assert.ok(local.textFadeMultiplier <= -1.5, "local graph keeps neighbor labels visible without hovering");
  assert.equal(local.colorGroups.length, 9);
  assert.equal(local.colorGroups[1]!.query, "[ad_type:project_hub]");
  assert.doesNotMatch(local.colorGroups[2]!.query, /review_status:failed/);
  assert.equal(local.colorGroups[3]!.query, "[status:in_progress] OR [status:running]");
  assert.equal(local.colorGroups[4]!.query, "[status:async]");

  const bundle = buildGraphPresetBundle(projects);
  assert.equal(bundle.version, 4);
  assert.equal(bundle.hash.length, 16);
});

test("ensureGraphConfig creates, upgrades factory default, preserves custom, discovers projects, and writes graph-preset.json", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "项目", "Alpha"), { recursive: true });
  mkdirSync(join(root, "Projects", "Beta"), { recursive: true });

  const discovered = discoverProjectFolders(root);
  assert.deepEqual(
    discovered.map((p) => p.folderPath),
    ["项目/Alpha", "Projects/Beta"],
  );

  const created = ensureGraphConfig(root);
  assert.equal(created.updated, true);
  assert.equal(created.reason, "created");
  assert.equal(existsSync(join(root, ".obsidian", "graph.json")), true);
  assert.equal(existsSync(join(root, ".agentdeck", "state", "graph-preset.json")), true);
  const written = JSON.parse(readFileSync(join(root, ".obsidian", "graph.json"), "utf8"));
  assert.ok(written.colorGroups.some((g: { query: string }) => g.query === 'path:"项目/Alpha/"'));
  assert.ok(written.colorGroups.some((g: { query: string }) => g.query === 'path:"Projects/Beta/"'));

  // Calling again preserves existing configured graph.json.
  const preserved = ensureGraphConfig(root);
  assert.equal(preserved.updated, false);
  assert.equal(preserved.reason, "preserved");

  // Factory-empty Obsidian graph.json is upgraded cleanly.
  const graphPath = join(root, ".obsidian", "graph.json");
  const emptyFactory = {
    search: "",
    colorGroups: [],
    showArrow: false,
    hideUnresolved: false,
    showOrphans: true,
  };
  assert.equal(isDefaultEmptyGraphConfig(emptyFactory), true);
  writeFileSync(graphPath, JSON.stringify(emptyFactory, null, 2), "utf8");
  const upgraded = ensureGraphConfig(root);
  assert.equal(upgraded.updated, true);
  assert.equal(upgraded.reason, "upgraded-default");

  // User-customized graph.json is preserved unless force=true.
  const custom = { ...buildDefaultGraphConfig(discovered), linkDistance: 320 };
  writeFileSync(graphPath, JSON.stringify(custom, null, 2), "utf8");
  const keepCustom = ensureGraphConfig(root);
  assert.equal(keepCustom.updated, false);
  assert.equal(keepCustom.reason, "preserved");
  assert.equal(JSON.parse(readFileSync(graphPath, "utf8")).linkDistance, 320);

  const forced = ensureGraphConfig(root, { force: true });
  assert.equal(forced.updated, true);
  assert.equal(forced.reason, "forced");
  assert.equal(JSON.parse(readFileSync(graphPath, "utf8")).linkDistance, 105);
});

test("syncProjectHubs avoids .base wikilink hubs, upgrades legacy breadcrumbs, preserves user notes, and excludes cancelled", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-hubs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "项目", "Alpha"), { recursive: true });
  writeFileSync(
    join(root, "工作台.md"),
    "---\ncssclasses: [ad-home]\n---\n\n<!-- ad:dashboard-stats -->\n<!-- /ad:dashboard-stats -->\n\n<!-- ad:projects -->\n<!-- /ad:projects -->\n",
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "Alpha", "ad-al.1_First.md"),
    "---\ntask_id: t1\ncode: ad-al.1\ntitle: First Active\nproject: Alpha\nstatus: in_progress\nupdated_at: 2026-12-04T01:00:00Z\n---\n",
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "Alpha", "ad-al.2_Closed.md"),
    "---\ntask_id: t2\ncode: ad-al.2\ntitle: Done Card\nproject: Alpha\nstatus: closed\nupdated_at: 2026-12-03T01:00:00Z\n---\n",
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "Alpha", "ad-al.3_Cancelled.md"),
    "---\ntask_id: t3\ncode: ad-al.3\ntitle: Cancelled Card\nproject: Alpha\nstatus: cancelled\nupdated_at: 2026-12-04T02:00:00Z\n---\n",
    "utf8",
  );
  const db = openDatabase(root);
  db.close();

  const res1 = refreshWorkbench(root, root, undefined, "zh");
  assert.equal(res1.updated, true);
  assert.equal(res1.hubsUpdated, 1);

  const hubPath = join(root, "项目", "Alpha", "Alpha.md");
  assert.equal(existsSync(hubPath), true);
  const hubText = readFileSync(hubPath, "utf8");
  assert.match(hubText, /ad_type: project_hub/);
  assert.doesNotMatch(hubText, /^task_id:/m);
  assert.doesNotMatch(hubText, /^status:/m);
  assert.match(hubText, /\[\[工作台\|工作台\]\]/);
  assert.doesNotMatch(hubText, /\[\[任务索引\.base/);
  assert.match(hubText, /data-href="任务索引\.base#按项目"/);
  assert.match(hubText, /\[\[项目\/Alpha\/ad-al\.1_First\|ad-al\.1 · First Active\]\]/);
  assert.match(hubText, /> \[!ad-hub-archive\]- 已结案归档（1）/);
  assert.match(hubText, /\[\[项目\/Alpha\/ad-al\.2_Closed\|ad-al\.2 · Done Card\]\]/);
  assert.doesNotMatch(hubText, /ad-al\.3/);

  assert.equal(scanWorkbenchCards(root).length, 3);

  const legacyWithNote =
    hubText.replace(
      /<a class="internal-link"[^>]*>按项目台账<\/a>/,
      "[[任务索引.base#按项目|按项目台账]]",
    ) + "\n## Architecture Notes\n\nKeep this manual note intact.\n";
  writeFileSync(hubPath, legacyWithNote, "utf8");
  const res2 = refreshWorkbench(root, root, undefined, "zh");
  assert.equal(res2.updated, true);
  assert.equal(res2.hubsUpdated, 1);
  const upgradedHub = readFileSync(hubPath, "utf8");
  assert.doesNotMatch(upgradedHub, /\[\[任务索引\.base/);
  assert.match(upgradedHub, /Keep this manual note intact\./);

  const res3 = refreshWorkbench(root, root, undefined, "zh");
  assert.equal(res3.updated, false);
  assert.equal(res3.hubsUpdated, 0);

  const enRoot = mkdtempSync(join(tmpdir(), "agentdeck-hubs-en-"));
  t.after(() => rmSync(enRoot, { recursive: true, force: true }));
  mkdirSync(join(enRoot, "Projects", "Beta"), { recursive: true });
  writeFileSync(
    join(enRoot, "Projects", "Beta", "ad-bt.1_Init.md"),
    "---\ntask_id: te1\ncode: ad-bt.1\ntitle: Init Beta\nproject: Beta\nstatus: open\nupdated_at: 2026-12-04T01:00:00Z\n---\n",
    "utf8",
  );
  const enCards = scanWorkbenchCards(enRoot);
  const enHubs = syncProjectHubs(enRoot, enCards, deckLabels.en);
  assert.equal(enHubs.updatedCount, 1);
  const enHub = readFileSync(join(enRoot, "Projects", "Beta", "Beta.md"), "utf8");
  assert.match(enHub, /\[\[Dashboard\|Dashboard\]\]/);
  assert.doesNotMatch(enHub, /\[\[Tasks\.base/);
  assert.match(enHub, /## Active & Open Tasks/);
});

test("discoverProjectFolders honors valid graph_color frontmatter overrides without shifting other projects", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-graph-color-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "项目", "Alpha"), { recursive: true });
  mkdirSync(join(root, "项目", "Beta"), { recursive: true });
  mkdirSync(join(root, "项目", "Gamma"), { recursive: true });

  writeFileSync(
    join(root, "项目", "Alpha", "Alpha.md"),
    '---\nad_type: project_hub\nproject: "Alpha"\ngraph_color: "#7fb4ca"\n---\n',
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "Beta", "Beta.md"),
    "---\nad_type: project_hub\nproject: Beta\ngraph_color: not-a-color\n---\n",
    "utf8",
  );
  writeFileSync(
    join(root, "项目", "Gamma", "Gamma.md"),
    "---\nad_type: project_hub\nproject: Gamma\ngraph_color: 7EC8A0\n---\n",
    "utf8",
  );

  const discovered = discoverProjectFolders(root);
  assert.deepEqual(discovered, [
    { name: "Alpha", folderPath: "项目/Alpha", color: "#7FB4CA" },
    { name: "Beta", folderPath: "项目/Beta" },
    { name: "Gamma", folderPath: "项目/Gamma", color: "#7EC8A0" },
  ]);

  const groups = buildGlobalProjectColorGroups(discovered);
  assert.equal(groups[1]!.color.rgb, hexToRgbInt("#7FB4CA"));
  assert.equal(groups[2]!.color.rgb, hexToRgbInt(PROJECT_GALAXY_PALETTE[1]));
  assert.equal(groups[3]!.color.rgb, hexToRgbInt("#7EC8A0"));

  const first = writeGraphPresetBundle(root);
  assert.equal(first.updated, true);
  assert.equal(first.bundle.global.colorGroups[1]!.color.rgb, hexToRgbInt("#7FB4CA"));
  assert.equal(first.bundle.global.colorGroups[2]!.color.rgb, hexToRgbInt(PROJECT_GALAXY_PALETTE[1]));
  assert.equal(first.bundle.global.colorGroups[3]!.color.rgb, hexToRgbInt("#7EC8A0"));

  writeFileSync(
    join(root, "项目", "Alpha", "Alpha.md"),
    '---\nad_type: project_hub\nproject: "Alpha"\ngraph_color: "#7EC8A0"\n---\n',
    "utf8",
  );
  const second = writeGraphPresetBundle(root);
  assert.equal(second.updated, true);
  assert.notEqual(second.bundle.hash, first.bundle.hash);
  assert.equal(second.bundle.global.colorGroups[1]!.color.rgb, hexToRgbInt("#7EC8A0"));
});
