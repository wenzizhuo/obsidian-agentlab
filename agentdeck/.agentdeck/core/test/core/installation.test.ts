import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setupProject } from "../../src/core/setup.js";
import { openDatabase } from "../../src/core/database.js";
import { installation } from "../../src/core/installation.js";
import { uninstallProject } from "../../src/core/uninstall.js";

function fixture(t: TestContext) {
  const projectRoot = mkdtempSync(join(tmpdir(), "deck-新 & "));
  t.after(() => rmSync(projectRoot, { force: true, recursive: true }));
  return { projectRoot, homeDir: join(projectRoot, "home"), env: { PATH: projectRoot },
    client: "local" as const, lang: "zh" as const, global: false };
}

for (const folder of ["其他任务", "Other Tasks"]) {
  test("local init and reinstall respect " + folder, t => {
    const opts = fixture(t);
    const root = opts.projectRoot;
    if (folder === "Other Tasks") mkdirSync(join(root, folder));
    writeFileSync(join(root, "AGENTS.md"), "My rules\n");
    setupProject(opts);
    const card = join(root, folder, "Example.md");
    writeFileSync(card, "Handwritten");
    setupProject(opts);
    const rules = readFileSync(join(root, "AGENTS.md"), "utf8");
    assert.equal(rules.split("agentdeck-context:start").length, 2);
    assert.ok(rules.includes(folder + "/"));
    assert.equal(existsSync(join(root, "其他任务")), folder === "其他任务");
    assert.equal(existsSync(opts.homeDir), false);
    uninstallProject(opts);
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), "My rules\n");
    assert.equal(readFileSync(card, "utf8"), "Handwritten");
    setupProject(opts);
    assert.equal(readFileSync(card, "utf8"), "Handwritten");
  });
}

test("an unrelated or subsequently edited MCP config cannot be silently replaced or removed", t => {
  const opts = fixture(t);
  const file = join(opts.projectRoot, ".mcp.json");
  const custom = '{"mcpServers":{"agentdeck":{"command":"other"}}}';
  writeFileSync(file, custom);
  const record = installation(opts.projectRoot);
  assert.throws(() => record.prepare([".mcp.json"]), /preserved/);
  uninstallProject(opts);
  assert.equal(readFileSync(file, "utf8"), custom);
  record.remember(".mcp.json", file);
  writeFileSync(file, custom + "\n");
  assert.throws(() => uninstallProject(opts), /changed/);
  assert.equal(readFileSync(file, "utf8"), custom + "\n");
});

test("shared registrations created elsewhere survive explicit global disconnect", t => {
  const opts = fixture(t);
  const codex = join(opts.homeDir, ".codex");
  mkdirSync(codex, { recursive: true });
  const original = '[mcp_servers.agentdeck]\ncommand = "other"\n';
  writeFileSync(join(codex, "config.toml"), original);
  uninstallProject({ ...opts, global: true, runCommand: () => assert.fail("not our registration") });
  assert.equal(readFileSync(join(codex, "config.toml"), "utf8"), original);
});

test("manual mirrors allow disconnect but actual launches and active manifests block it", t => {
  const opts = fixture(t);
  setupProject(opts);
  const id = "a".repeat(32);
  const raw = join(opts.projectRoot, ".agentdeck/raw/by-id", id);
  mkdirSync(raw, { recursive: true });
  const db = openDatabase(opts.projectRoot);
  db.prepare("INSERT INTO tasks (id,agent,prompt,status,task_file,log_path,created_at,updated_at) " +
    "VALUES (?, 'codex', 'demo', 'running', ?, ?, '2026', '2026')").run(id, join(raw, "task.json"), join(raw, "dispatch.log"));
  db.exec("UPDATE tasks SET worker_pid = 123");
  assert.throws(() => uninstallProject(opts), /still running/);
  db.exec("UPDATE tasks SET worker_pid = NULL");
  db.close();
  const manifest = join(raw, "fixture.run.json");
  writeFileSync(manifest, JSON.stringify({ state: "running" }));
  assert.throws(() => uninstallProject(opts), /still running/);
  writeFileSync(manifest, JSON.stringify({ state: "completed" }));
  uninstallProject(opts);
  assert.ok(existsSync(manifest));
});
