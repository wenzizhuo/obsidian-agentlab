import { openDatabase } from "../../src/core/database.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deckLabels, resolveDeckLang } from "../../src/core/i18n.js";
import { findTaskCard, resolveTaskId } from "../../src/core/task-codes.js";
import { splitCardSummarySections, syncObsidianTaskNote } from "../../src/core/task-notes.js";
import { refreshWorkbench, scanWorkbenchCards, startWorkbenchWatcher } from "../../src/core/workbench.js";

const cli = fileURLToPath(new URL("../../bin/agentdeck.mjs", import.meta.url));

test("language precedence follows explicit option, environment, config, and vault layout", t => {
  const root = mkdtempSync(join(tmpdir(), "deck-lang-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { projectRoot: root, env: {} };
  assert.equal(resolveDeckLang(options), "zh");
  mkdirSync(join(root, deckLabels.en.inbox));
  assert.equal(resolveDeckLang(options), "en");
  const state = join(root, ".agentdeck", "state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "deck.config.json"), '{"lang":"zh"}');
  assert.equal(resolveDeckLang(options), "zh");
  assert.equal(resolveDeckLang({ ...options, env: { AGENTDECK_LANG: "en" } }), "en");
  assert.equal(resolveDeckLang({ ...options, lang: "zh", env: { AGENTDECK_LANG: "en" } }), "zh");
});

for (const lang of ["en", "zh"] as const) {
  test(`deck init --lang ${lang} scaffolds a localized vault and reads both card layouts`, t => {
    const root = mkdtempSync(join(tmpdir(), "deck-init-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENTDECK_")));
    const runInit = () => {
      const result = spawnSync(process.execPath, [cli, "init", "--no-global", "--lang", lang], {
        cwd: root, env, encoding: "utf8", windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr);
    };
    const labels = deckLabels[lang];
    runInit();
    assert.deepEqual(JSON.parse(readFileSync(join(root, ".agentdeck", "state", "deck.config.json"), "utf8")), { lang });
    assert.ok(existsSync(join(root, labels.inbox)));
    assert.ok(existsSync(join(root, labels.base)));
    assert.ok(existsSync(join(root, ".obsidian", "snippets", "agentdeck-visual.css")));
    assert.ok(existsSync(join(root, ".agentdeck", "state", "project-routing.example.json")));
    assert.equal(existsSync(join(root, ".obsidian", "plugins", "deck-office")), false);
    const map = readFileSync(join(root, ".agentdeck", "state", "context", "MAP.md"), "utf8");
    assert.doesNotMatch(map, /MAP -->|AgentDeck source/);
    const dashboard = join(root, labels.dashboard);
    const initialDashboard = readFileSync(dashboard, "utf8");
    assert.ok(initialDashboard.includes("ad-workbench"));
    assert.ok(initialDashboard.includes(labels.workbench.dashboardFallback));
    assert.ok(initialDashboard.includes(labels.base + "#" + labels.workbench.ledger));
    const body = [
      "---", "task_id: t-en", "code: ad-bc12", "status: running", "---",
      "# Task Overview", "", "# Progress and Execution History", "<!-- ad:interactions -->",
      "## A round", "Reply", "# Details (Constraints · Acceptance · Evidence)", "Evidence",
    ].join("\n");
    for (const [language, layout] of Object.entries(deckLabels)) {
      const folder = join(root, layout.projects, `Example-${language}`);
      mkdirSync(folder, { recursive: true });
      const code = language === "en" ? "ad-bc12" : "ad-bc13";
      const title = `${code}_Example.md`;
      writeFileSync(join(folder, title), body.replace("t-en", `t-${language}`).replace("ad-bc12", code));
      assert.equal(findTaskCard(root, code)?.task_id, `t-${language}`);
      assert.equal(resolveTaskId(`${layout.projects}/Example-${language}/${title}`, root), `t-${language}`);
    }
    const db = openDatabase(root);
    try {
      db.prepare(`INSERT INTO tasks (id, prompt, title, agent, status, source_root, task_file, log_path, created_at, updated_at)
        VALUES ('generated-task', 'Goal text', 'Generated task', 'codex', 'running', ?, 'task.md', 'logs/run.log', ?, ?)`
      ).run(root, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    } finally {
      db.close();
    }
    const generated = syncObsidianTaskNote("generated-task", root, root)!;
    assert.ok(generated.startsWith(join(root, labels.inbox)));
    const generatedCard = readFileSync(generated, "utf8");
    assert.ok(generatedCard.includes("# " + labels.overview));
    assert.ok(!generatedCard.includes("<!-- ad:status -->"));
    assert.ok(!generatedCard.includes("<!-- ad:retained -->"));
    assert.match(generatedCard, /^status: "?in_progress"?$/m);
    assert.ok(generatedCard.includes("> [!ad-next] " + labels.next));
    assert.equal(scanWorkbenchCards(root).length, 3);
    refreshWorkbench(root, root);
    assert.equal(readFileSync(dashboard, "utf8"), initialDashboard);
    for (const [language, layout] of Object.entries(deckLabels)) {
      assert.ok(existsSync(join(root, layout.projects, "Example-" + language, "Example-" + language + ".md")));
    }
    assert.equal(splitCardSummarySections(body).rounds.length, 1);
    assert.equal(splitCardSummarySections(body).details.length, 1);
    writeFileSync(dashboard, "Custom dashboard");
    runInit();
    assert.equal(readFileSync(dashboard, "utf8"), "Custom dashboard");
  });
}


test("existing Chinese vault keeps Other Tasks for setup and Deck Core note writes", t => {
  const root = mkdtempSync(join(tmpdir(), "deck-existing-inbox-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inbox = join(root, "Other Tasks");
  mkdirSync(inbox);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENTDECK_")));
  const init = spawnSync(process.execPath, [cli, "init", "--no-global", "--lang", "zh"], {
    cwd: root, env, encoding: "utf8", windowsHide: true,
  });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(existsSync(join(root, "其他任务")), false);
  const db = openDatabase(root);
  try {
    db.prepare(`INSERT INTO tasks (id, prompt, agent, status, source_root, task_file, log_path, created_at, updated_at)
      VALUES ('inbox-route', 'Inbox fixture', 'codex', 'running', ?, 'task.md', 'run.log', ?, ?)`
    ).run(root, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  } finally {
    db.close();
  }
  const note = syncObsidianTaskNote("inbox-route", root, root)!;
  assert.ok(note.startsWith(inbox));
  assert.match(readFileSync(note, "utf8"), /<b>项目<\/b> Other Tasks/);
  assert.equal(scanWorkbenchCards(root).length, 1);
});

test("the dashboard watcher picks up a second card layout created after startup", async t => {
  const root = mkdtempSync(join(tmpdir(), "deck-watch-"));
  let refresh: (() => void) | undefined;
  const dashboard = join(root, deckLabels.en.dashboard);
  writeFileSync(dashboard, "<!-- ad:dashboard-stats -->\n<!-- /ad:dashboard-stats -->\n");
  const watcher = startWorkbenchWatcher({ projectRoot: root, debounceMs: 200, onRefresh: () => refresh?.() });
  t.after(() => {
    watcher.close();
    rmSync(root, { recursive: true, force: true });
  });
  const afterRefresh = (action: () => void) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Dashboard refresh timed out")), 5_000);
    refresh = () => {
      clearTimeout(timeout);
      resolve();
    };
    action();
  });
  const inbox = join(root, deckLabels.zh.inbox);
  await afterRefresh(() => mkdirSync(inbox));
  await afterRefresh(() => writeFileSync(join(inbox, "sample.md"), "---\ntask_id: mixed\nstatus: running\n---\n"));
  // The refreshed stats block exists, but running/in_progress alone is not execution evidence.
  assert.match(readFileSync(dashboard, "utf8"), /<b>Active<\/b> 0/);
  assert.match(readFileSync(dashboard, "utf8"), /ad-top-strip/);
});
