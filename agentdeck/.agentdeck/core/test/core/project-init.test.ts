import { installClaimGuardScript } from "../../src/core/hooks.js";
import { upsertSubHub } from "../../src/core/project-init.js";
import { stageCommand } from "../../src/core/commands.js";
import { claimPaths } from "../../src/core/claims.js";
import { delegateTask } from "../../src/core/tasks.js";
import { runSyncPreflightChecks } from "../../src/core/preflight.js";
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
import { reserveTaskCode, resolveTaskId, taskVault } from "../../src/core/task-codes.js";
import { refreshWorkbench, scanWorkbenchCards } from "../../src/core/workbench.js";

const coreRoot = fileURLToPath(new URL("../..", import.meta.url));
const bin = join(coreRoot, "bin/agentdeck.mjs");

function frontmatterField(cardPath: string, field: string): unknown {
  const text = readFileSync(cardPath, "utf8");
  const header = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const line = header.split(/\r?\n/).find((entry) => entry.startsWith(field + ":"));
  assert.ok(line, `missing frontmatter field ${field}`);
  return JSON.parse(line.slice(field.length + 1).trim());
}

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
  assert.match(hubText, /> \[!ad-goal\] 定位与目标/);
  assert.match(hubText, /class="ad-meta"><span><b>项目代号<\/b> nv<\/span>/);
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
  assert.match(afterRefresh, /\[\[项目\/Nova\/ad-nv\.1_FirstTask\|First Real Task\]\]/);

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
  assert.match(updated, /> \[!ad-goal\] Positioning & Goal/);
  assert.match(updated, /class="ad-meta"><span><b>Project Code<\/b> hl<\/span>/);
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

test("numbered hubs infer the nearest live coordinator and honor explicit parents", t => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-numbered-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const vault = { projectRoot: root, obsidianDir: root };
  initProject({ ...vault, name:"Alpha", code:"al", lang:"en" });
  const create = (code:string, parent?:string) => upsertSubHub({ ...vault, project:"Alpha", title:code, code, parent });
  const main = create("8");
  const nested = create("8.7");
  const note = (ref: typeof main) => readFileSync(join(root,ref.card_path),"utf8");
  assert.match(note(nested), /parent: "ad-al\.8"/);
  assert.match(note(create("8.7.0.1")), /parent: "ad-al\.8\.7"/);
  assert.match(note(create("8.7.2",main.code)), /parent: "ad-al\.8"/);
});

test("nested coordinator cards keep a direct directory and reject execution bindings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-coordinators-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = { projectRoot: root, obsidianDir: root };
  const project = initProject({ ...vault, name: "Alpha", code: "al", lang: "en" });
  const alpha = upsertSubHub({ ...vault, project: "Alpha", title: "Branch", code: "ad-al.1", notes: "  keep these notes" });
  const nested = upsertSubHub({ ...vault, title: "Deep Branch", parent: alpha.code });
  const nestedPath = join(root, nested.card_path);
  const leafPath = join(root, "Projects", "Alpha", "ad-al.1.1.1_Leaf.md");
  writeFileSync(leafPath, [
    "---", "task_id: leaf-task", "code: ad-al.1.1.1", "status: in_progress",
    "title: Leaf", "review_status: pending", "parent: " + nested.code, "---", "",
  ].join("\n"));
  refreshWorkbench(root, root, undefined, "en");
  const directory = (path: string) => readFileSync(path, "utf8").split("<!-- ad:hub-children -->")[1]!.split("<!-- /ad:hub-children -->")[0]!;
  assert.match(directory(project.hubPath), /Branch/);
  assert.doesNotMatch(directory(project.hubPath), /Deep Branch|Leaf/);
  assert.match(directory(join(root, alpha.card_path)), /Deep Branch/);
  assert.doesNotMatch(directory(join(root, alpha.card_path)), /Leaf/);
  assert.match(directory(nestedPath), /Leaf/);
  assert.match(readFileSync(nestedPath, "utf8"), /Dashboard.*Alpha.*Branch/);
  const notes = (path: string) => readFileSync(path, "utf8").split("<!-- ad:hub-notes -->")[1];
  const before = notes(join(root, alpha.card_path));
  upsertSubHub({ ...vault, ref: alpha.code, status: "archived" });
  assert.match(readFileSync(join(root, alpha.card_path), "utf8"), /^status: "archived"/m);
  assert.equal(notes(join(root, alpha.card_path)), before);
  assert.equal(refreshWorkbench(root, root, undefined, "en").hubsUpdated, 0);
  assert.deepEqual(scanWorkbenchCards(root).map(card => card.taskId), ["leaf-task"]);
  assert.throws(() => upsertSubHub({ ...vault, ref: alpha.code, parent: nested.code }), /Cyclic/);

  for (const ref of [alpha.code, alpha.task_id, project.relativeHubPath]) {
    assert.ok(ref);
    assert.throws(() => claimPaths({ ...vault, taskRef: ref, paths: ["src/x"], intent: "test", agent: "codex" }), /Coordinator card.*write lease/);
    assert.throws(() => stageCommand({ taskId: ref, command: "echo test", purpose: "test" }, root), /Coordinator card.*stage a command/);
    assert.throws(() => delegateTask({ ...vault, agent: "codex", prompt: "verify the task", parent: ref, noCard: true }), /Coordinator card.*execute a worker/);
    assert.equal(runSyncPreflightChecks({
      agent: "codex", sourceRoot: root, projectRoot: root, taskId: ref,
    }).issues[0]?.code, "ERR_COORDINATOR_CARD");
  }
});

test("new sub-hubs inherit missing workspace from parent or configured project route", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-subhub-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspaces", "Alpha");
  const override = join(root, "workspaces", "Override");
  const betaWorkspace = join(root, "workspaces", "Beta");
  for (const dir of [workspace, override, betaWorkspace]) mkdirSync(dir, { recursive: true });
  const vault = { projectRoot: root, obsidianDir: root, lang: "en" as const };

  const alpha = initProject({ ...vault, name: "Alpha", code: "al", workspace });
  const normalizedWorkspace = workspace.replaceAll("\\", "/");
  const fromHub = upsertSubHub({ ...vault, project: "Alpha", title: "Hub child", parent: alpha.relativeHubPath });
  assert.equal(frontmatterField(join(root, fromHub.card_path), "workspace"), normalizedWorkspace);
  const fromParent = upsertSubHub({ ...vault, project: "Alpha", title: "Nested child", parent: fromHub.code });
  assert.equal(frontmatterField(join(root, fromParent.card_path), "workspace"), normalizedWorkspace);
  const explicit = upsertSubHub({ ...vault, project: "Alpha", title: "Explicit child", parent: fromHub.code, workspace: override });
  assert.equal(frontmatterField(join(root, explicit.card_path), "workspace"), override);

  initProject({ ...vault, name: "Beta", code: "be", workspace: betaWorkspace });
  const routed = upsertSubHub({ ...vault, project: "Beta", title: "Routed child" });
  assert.equal(frontmatterField(join(root, routed.card_path), "workspace"), betaWorkspace.replaceAll("\\", "/"));
});

test("unified numbering ignores legacy project modes for project, child, and inbox cards", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-unified-numbering-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".agentdeck", "state"), { recursive: true });
  writeFileSync(
    join(root, ".agentdeck", "state", "project-routing.local.json"),
    JSON.stringify({
      projectParent: "",
      roots: { Legacy: root },
      aliases: {},
      codes: { Legacy: "lg" },
    }),
    "utf8",
  );
  writeFileSync(
    join(root, ".agentdeck", "state", "card-policy.json"),
    JSON.stringify({
      numbering: {
        prefix: "ad",
        acceptedPrefixes: ["ah"],
        defaultProjectMode: "sequential",
        projectModes: { Legacy: "hash" },
        inboxStyle: "sequential",
        allowInitZero: false,
      },
    }),
    "utf8",
  );

  const parent = reserveTaskCode(root, "legacy-parent", "Legacy", undefined, "8");
  assert.equal(parent.code, "ad-lg.8");
  const child = reserveTaskCode(root, "legacy-child", "Legacy", "legacy-parent");
  assert.equal(child.code, "ad-lg.8.1");
  assert.equal(child.parent, "ad-lg.8");
  const topLevel = reserveTaskCode(root, "legacy-top", "Legacy");
  assert.equal(topLevel.code, "ad-lg.9");
  const inbox = reserveTaskCode(root, "legacy-inbox");
  assert.match(inbox.code, /^ad-[a-z0-9]{4,5}$/);
});

test("task vault defaults to AGENTDECK_HUB_ROOT while explicit obsidian dir overrides it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-hub-vault-"));
  const previousHub = process.env.AGENTDECK_HUB_ROOT;
  const previousObsidian = process.env.AGENTDECK_OBSIDIAN_DIR;
  t.after(() => {
    if (previousHub === undefined) delete process.env.AGENTDECK_HUB_ROOT;
    else process.env.AGENTDECK_HUB_ROOT = previousHub;
    if (previousObsidian === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR;
    else process.env.AGENTDECK_OBSIDIAN_DIR = previousObsidian;
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.AGENTDECK_OBSIDIAN_DIR;
  process.env.AGENTDECK_HUB_ROOT = root;
  mkdirSync(join(root, "Other Tasks"), { recursive: true });
  writeFileSync(
    join(root, "Other Tasks", "ad-al.1_VaultDefault.md"),
    "---\ntask_id: task-hub-vault\ncode: ad-al.1\ntitle: Vault Default\nstatus: open\n---\n",
    "utf8",
  );
  assert.equal(taskVault(join(root, "workspace-placeholder")), root);
  assert.equal(resolveTaskId("ad-al.1"), "task-hub-vault");

  const otherVault = join(root, "OtherVault");
  mkdirSync(otherVault, { recursive: true });
  process.env.AGENTDECK_OBSIDIAN_DIR = otherVault;
  assert.equal(taskVault(root), otherVault);
});

test("the installed claim hook rejects a stale execution lease after conversion", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-hub-claim-hook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "Projects", "Alpha");
  mkdirSync(dir, { recursive: true });
  const card = join(dir, "ad-al.1_Branch.md");
  const header = "---\ntask_id: old-task\ncode: ad-al.1\nstatus: in_progress\n";
  writeFileSync(card, header + "---\n");
  claimPaths({ projectRoot: root, obsidianDir: root, sourceRoot: root, taskRef: "ad-al.1",
    paths: ["src/example.ts"], intent: "verify a legacy lease", agent: "claude", sessionId: "hook-session" });
  writeFileSync(card, header + "ad_type: sub_hub\n---\n");
  installClaimGuardScript(root);
  const env = { ...process.env, AGENTDECK_HUB_ROOT: root, AGENTDECK_OBSIDIAN_DIR: root,
    AGENTDECK_WORKSPACE_ROOT: root, AGENTDECK_AGENT: "claude", AGENTDECK_SESSION_ID: "hook-session" };
  try {
    execFileSync(process.execPath, [join(root, ".claude", "hooks", "agentdeck-claim-guard.mjs")], {
      env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      input: JSON.stringify({ session_id: "hook-session", cwd: root, tool_input: { file_path: "src/example.ts" } }),
    });
    assert.fail("the stale coordinator lease should be rejected");
  } catch (error) {
    assert.equal((error as { status?: number }).status, 2);
    assert.match(String((error as { stderr?: Buffer }).stderr), /coordinator card cannot hold a write lease/);
  }
});
