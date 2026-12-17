import { deckLabels } from "../../src/core/i18n.js";
import { formatHandoffNextBlock } from "../../src/core/task-notes.js";
import { formatDispatchPrompt } from "../../src/core/task-notes.js";
import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { promisify } from "node:util";
import { parse } from "yaml";
import { stageCommand, updateCommand } from "../../src/core/commands.js";
import { recordTaskWorkspaceResult } from "../../src/core/tasks.js";
import { candidateProject, observedWrites, scopedFiles } from "../../src/core/task-routing.js";
import { openDatabase } from "../../src/core/database.js";
import { formatAttachmentCallout, formatBulletedSummary, formatLocalTimestamp, formatModelTokenLine, formatStructuredProse, rebuildObsidianTaskNotes, renderStructuredProgressEntry, resolveCallerIdentity, syncObsidianTaskNote } from "../../src/core/task-notes.js";
import { findTaskCard } from "../../src/core/task-codes.js";

const taskId = "1234abcd-1234-4000-8000-123456789abc";
const createdAt = new Date(2026, 10, 26, 14, 0).toISOString();

async function makeProject(t: TestContext): Promise<{ projectRoot: string; vault: string }> {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-mirror-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const database = openDatabase(projectRoot);
  try {
    const addTask = database.prepare(`
      INSERT INTO tasks (id, agent, prompt, status, project_name, title, task_file, log_path, created_at, updated_at)
      VALUES (?, 'codex', 'Original task goal', 'running', ?, ?, 'task.md', 'logs/task log.txt', ?, ?)
    `);
    addTask.run(taskId, "Project/One", "Check: task <title>", createdAt, createdAt);
    addTask.run("abcdef12", null, null, createdAt, createdAt);
  } finally {
    database.close();
  }
  return { projectRoot, vault: join(projectRoot, "vault") };
}

test("an unset Obsidian directory leaves task notes and project state untouched", (t) => {
  const previous = process.env.AGENTDECK_OBSIDIAN_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR;
    else process.env.AGENTDECK_OBSIDIAN_DIR = previous;
  });
  delete process.env.AGENTDECK_OBSIDIAN_DIR;
  assert.equal(syncObsidianTaskNote("missing", "unused-directory"), undefined);
  assert.deepEqual(rebuildObsidianTaskNotes("unused-directory"), []);
});

test("writes an Obsidian note, persists its path, and rebuilds with current state", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const staged = stageCommand({
    taskId, command: "echo one\n~~~\necho two", purpose: "Compare A | B",
    prerequisites: ["Ready"],
  }, projectRoot);
  const filename = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  assert.match(basename(filename), /^ad-[abcdefghjkmnpqrstuvwxyz2-9]{4}_Check_ task _title_\.md$/);
  assert.equal(relative(vault, filename).split(sep)[0], "其他任务");
  const code = basename(filename).split("_")[0]!;
  const initial = await readFile(filename, "utf8");
  assert.match(initial, /staged/);
  assert.match(initial, /Compare A \\\| B/);
  assert.ok(initial.includes("> [!ad-command]- 命令 " + staged.id));
  assert.match(initial, /^> ~~~~text\n> echo one\n> ~~~\n> echo two\n> ~~~~$/m);
  assert.match(initial, /^> \[!ad-status\] ● 进行中$/m);
  assert.match(initial, /data-focus="next"/);
  assert.match(initial, /\[!ad-next\] 下一步\n> - \*\*回执\*\*/);
  assert.match(initial, /<span[^>]*><b>工作区<\/b>/);
  assert.doesNotMatch(initial, /<details>|### 第 1 卷/);
  assert.match(initial, /<!-- ad:volume:1 -->/);
  assert.match(initial, /file:\/\/\/.*task%20log\.txt/);

  const database = openDatabase(projectRoot);
  try {
    const mirror = database.prepare("SELECT mirror_path FROM tasks WHERE id = ?").get(taskId)?.mirror_path;
    assert.equal(mirror, relative(vault, filename).split(sep).join("/"));
    database.prepare(`
      UPDATE tasks SET project_name = 'New project', title = 'Renamed title', result = 'Task done',
        status = 'completed', session_id = 'session-1' WHERE id = ?
    `).run(taskId);
  } finally {
    database.close();
  }
  updateCommand(staged.id, { revision: staged.revision, status: "completed", resultSummary: "Command done" }, projectRoot);

  assert.deepEqual(rebuildObsidianTaskNotes(projectRoot, { taskId: code, obsidianRoot: vault }), [filename]);
  const latest = await readFile(filename, "utf8");
  assert.deepEqual(parse(latest.split("---\n")[1]), {
    cssclasses: ["ad-card"], source: "agentdeck", task_id: taskId, title: "Renamed title", project: null,
    status: "completed", agent: "codex", workspace: projectRoot.split(sep).join("/"),
    worktree: null, session_id: "session-1", created_at: createdAt, updated_at: createdAt, code,
  });
  assert.match(latest, /Renamed title/);
  assert.match(latest, /Original task goal/);
  assert.match(latest, /Task done/);
  assert.match(latest, /Command done/);

  const paths = rebuildObsidianTaskNotes(projectRoot, { obsidianRoot: vault });
  assert.equal(paths[0], filename);
  assert.match(basename(paths[1]!), /^ad-[abcdefghjkmnpqrstuvwxyz2-9]{4}_Original task goal\.md$/);
  assert.equal((await readdir(join(vault, "其他任务"))).length, 2);
});

test("allocates explicit EX experiments and normalizes Obsidian relation links", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const routesDir = join(vault, ".agentdeck", "state");
  await mkdir(routesDir, { recursive: true });
  await writeFile(join(routesDir, "project-routing.local.json"), JSON.stringify({ codes: { "Example Project": "ex" } }));
  const database = openDatabase(projectRoot);
  try {
    database.prepare("UPDATE tasks SET project_name = ? WHERE id = ?").run("Example Project", taskId);
  } finally {
    database.close();
  }
  const path = syncObsidianTaskNote(taskId, projectRoot, vault, { code: "ex.7.5.s08" })!;
  assert.match(basename(path), /^ad-ex\.7\.5\.8_/);
  const card = await readFile(path, "utf8");
  await writeFile(path, card.replace("updated_at:",
    "depends_on: ad-ex.7.5\nderived_from:\n  - ad-ex.7.5.7\nimproves: \"[[ad-ex.7.5_方向总卡]]\"\noptimizes: [ad-ex.7.5.7]\nupdated_at:"));
  const rebuiltPath = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const rebuilt = await readFile(rebuiltPath, "utf8");
  assert.match(rebuilt, /^depends_on: "\[\[ad-ex\.7\.5\]\]"$/m);
  assert.match(rebuilt, /^  - "\[\[ad-ex\.7\.5\.7\]\]"$/m);
  assert.match(rebuilt, /<!-- ad:relations -->[\s\S]*?\*\*依赖\*\*：\[\[ad-ex\.7\.5\]\]/);
  assert.match(rebuilt, /\*\*延续\*\*：\[\[ad-ex\.7\.5\.7\]\]/);
  assert.match(rebuilt, /\*\*改进\*\*：\[\[ad-ex\.7\.5_方向总卡\]\]/);
  assert.match(rebuilt, /\*\*优化\*\*：\[\[ad-ex\.7\.5\.7\]\]/);
  assert.throws(() => syncObsidianTaskNote(taskId, projectRoot, vault, { code: "ad-ex.7.5.10" }), /不能改为/);

  // Also renders parent and merged_task_ids (excluding self) into ad:relations while preserving them in frontmatter.
  const withMerged = rebuilt.replace(
    "updated_at:",
    `parent: ad-ex.7.5\nmerged_task_ids: ["${taskId}", "merged-source-99"]\nupdated_at:`,
  );
  await writeFile(rebuiltPath, withMerged);
  const rebuiltMerged = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(rebuiltMerged, /^parent:\s*ad-ex\.7\.5$/m);
  assert.match(rebuiltMerged, /merged_task_ids:/);
  assert.match(rebuiltMerged, /\*\*父任务\*\*：\[\[ad-ex\.7\.5\]\]/);
  assert.match(rebuiltMerged, /\*\*合并来源\*\*：\[\[merged-source-99\]\]/);
  assert.doesNotMatch(rebuiltMerged, new RegExp(`\\[\\[${taskId}\\]\\]`));
});

test("renders per-round model and reasoning effort across multi-agent handoffs", async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-round-model-"));
  const vault = await mkdtemp(join(tmpdir(), "agentdeck-round-vault-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  t.after(() => rm(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));

  const taskId = "task-multi-round-model";
  const database = openDatabase(projectRoot);
  try {
    database.prepare(
      `INSERT INTO tasks (id, prompt, agent, status, depth, model_override, permission, created_at, updated_at, task_file, log_path)
       VALUES (?, ?, 'claude', 'cancelled', 1, NULL, 'workspace-write', '2026-11-28T15:55:16.000Z', '2026-11-28T16:21:42.000Z', 'tasks/multi.md', 'logs/multi.log')`,
    ).run(taskId, "Round 1 prompt");
    database.prepare(
      "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'user', 'Round 1 prompt', '2026-11-28T15:55:16.000Z')",
    ).run(taskId);
    database.prepare(
      "INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, 'user', 'Round 2 handoff', '2026-11-28T16:11:25.000Z')",
    ).run(taskId);
    database.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, model_tier, resumed, status, started_at, finished_at)
       VALUES (?, 'dsh', 'kimi-k3.1-pro', 'high', NULL, 0, 'failed', '2026-11-28T15:55:18.000Z', '2026-11-28T16:11:23.000Z')`,
    ).run(taskId);
    database.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, model_tier, resumed, status, started_at, finished_at)
       VALUES (?, 'claude', 'deepseek-flash[1m]', NULL, NULL, 0, 'cancelled', '2026-11-28T16:11:26.000Z', '2026-11-28T16:21:42.000Z')`,
    ).run(taskId);
  } finally {
    database.close();
  }

  const notePath = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const note = await readFile(notePath, "utf8");
  assert.match(note, /^agents:\r?\n  - dsh\r?\n  - claude$/m);
  assert.match(note, /^models:\r?\n  - kimi-k3\.1-pro\r?\n  - deepseek-flash\[1m\]$/m);
  assert.match(note, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
  assert.match(note, /^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`主控`\r?\n> - \*\*Subagent 1\*\*：`DSH` · `kimi-k3\.1-pro` · `high` · `× \d+\.\ds`$/m);
  assert.match(note, /^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`主控`\r?\n> - \*\*Subagent 1\*\*：`Claude Code` · `deepseek-flash\[1m\]` · `× \d+\.\ds`$/m);
  assert.doesNotMatch(note, /未知|默认/);
  assert.equal(note.match(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/gm)?.length, 2);
  assert.doesNotMatch(note, /^### ↳ /m);
  assert.match(note, /# 进展与执行记录\n<!-- ad:interactions -->/);
  assert.match(note, /\[!ad-dispatch\]- Prompt[\s\S]*\[!ad-reply\]- Reply[\s\S]*\[!ad-trace\]- 过程细节/);
  assert.match(note, /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> Round 1 prompt\n<!-- \/ad:goal -->/);
  const progress = note.split("# 进展与执行记录")[1]!;
  assert.ok(progress.indexOf("Round 2 handoff") < progress.indexOf("Round 1 prompt"));
  assert.match(note, /> - \*\*资源用量\*\*：[\s\S]*?> - \*\*变更与核验\*\*：[\s\S]*?> - \*\*执行边界\*\*：[\s\S]*?> - \*\*追溯句柄\*\*：/);
  assert.doesNotMatch(note, /inputTokens|outputTokens|cachedInputTokens/);
});

test("keeps the hand-edited goal, constraints and acceptance blocks in the task body", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET caller_agent = 'antigravity' WHERE id = ?").run(taskId);
  } finally { db.close(); }
  const first = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const text = await readFile(first, "utf8");
  const cleared = text.replace(/<!-- ad:goal -->[\s\S]*?<!-- \/ad:goal -->/, "<!-- ad:goal -->\n<!-- /ad:goal -->");
  assert.notEqual(cleared, text);
  await writeFile(first, cleared.replace("<!-- ad:manual -->", [
    "<!-- ad:manual -->",
    "## 任务目标与范围",
    "完成 S08 组 3 成片并验收。",
    "",
    "## 方案与关键约束",
    "保持种子表 23001–23251 不变。",
    "",
    "## 验收标准",
    "251 段全部通过检查。",
  ].join("\n")));
  const rebuilt = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(rebuilt, /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> 完成 S08 组 3 成片并验收。\n<!-- \/ad:goal -->/);
  assert.match(rebuilt, /<!-- ad:constraints -->\n> \[!ad-constraint\] 方案边界与关键约束\n> 保持种子表 23001–23251 不变。/);
  assert.match(rebuilt, /<!-- ad:acceptance -->\n> \[!ad-acceptance\] 验收标准\n> 251 段全部通过检查。\n<!-- \/ad:acceptance -->/);
  assert.match(rebuilt, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
  assert.match(rebuilt, /^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`Gemini`\r?\n> - \*\*Subagent 1\*\*：`Codex`$/m);
  assert.doesNotMatch(rebuilt, /^### ↳ /m);
  assert.doesNotMatch(rebuilt, /未知|默认/);
  assert.match(rebuilt, /<!-- ad:manual -->[\s\S]*完成 S08 组 3 成片并验收。[\s\S]*<!-- \/ad:manual -->/);
});

test("waits for a cross-process write lock before reading a task and its commands", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const staged = stageCommand({ taskId, command: "external job", purpose: "Collect new state" }, projectRoot);
  const database = openDatabase(projectRoot);
  try {
    database.exec("BEGIN IMMEDIATE");
    const url = new URL("../../src/core/task-notes.ts", import.meta.url).href;
    const child = execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { syncObsidianTaskNote } from ${JSON.stringify(url)};
      process.stdout.write("ready\\n");
      console.log(syncObsidianTaskNote(...process.argv.slice(1)));
    `, taskId, projectRoot, vault], { windowsHide: true });
    let errors = "";
    child.stderr!.on("data", (chunk) => { errors += chunk; });
    const closed = once(child, "close");
    await once(child.stdout!, "data");
    assert.equal(existsSync(vault), false);
    database.prepare("UPDATE tasks SET result = 'Latest task state' WHERE id = ?").run(taskId);
    database.prepare("UPDATE staged_commands SET result_summary = 'Latest command state' WHERE id = ?").run(staged.id);
    database.exec("COMMIT");

    const [exitCode] = await closed;
    assert.equal(exitCode, 0, errors);
    const path = database.prepare("SELECT mirror_path FROM tasks WHERE id = ?").get(taskId)?.mirror_path;
    const note = await readFile(join(vault, path as string), "utf8");
    assert.match(note, /Latest task state/);
    assert.match(note, /Latest command state/);
  } finally {
    database.close();
  }
});

test("demotes embedded Markdown headings below H2 without touching code blocks", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const database = openDatabase(projectRoot);
  try {
    database.prepare("UPDATE tasks SET prompt = ?, result = ? WHERE id = ?").run(
      "Implement the goal header\n\nDetails",
      "# Summary\n## Sub\n```bash\n# shell comment\n```",
      taskId,
    );
  } finally {
    database.close();
  }
  const path = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const note = await readFile(path, "utf8");
  assert.match(note, /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> Implement the goal header/);
  assert.match(note, /^> ###### Summary$/m);
  assert.match(note, /^> ###### Sub$/m);
  assert.match(note, /^> # shell comment$/m);
});

test("puts goal, result and evidence above folded Prompt and reply, omitting an empty command section", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const prompt = ["第一项", "", "第二项", "", "最后的约束"].join("\n");
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET status='failed', result=?, error=?, prompt=?, source_root=?, worktree_path=? WHERE id=?")
      .run("部分结果", "退出码 7", prompt, "D:\\测试 项目", "D:\\树", taskId);
  } finally {
    db.close();
  }
  const path = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const note = await readFile(path, "utf8");
  const meta = parse(note.split("---\n")[1]);
  assert.equal(meta.workspace, "D:/测试 项目");
  assert.equal(meta.worktree, "D:/树");
  assert.equal(meta.status, "failed");
  assert.equal(meta.review_status, undefined);
  assert.match(note, /<!-- ad:alert-meta \{[\s\S]*\[!ad-alert\] 运行异常\n> - \*\*阻塞类型\*\*：[\s\S]*退出码 7[\s\S]*\[!ad-evidence\] 已完成\n> - 部分结果[\s\S]*\[!ad-dispatch\]- Prompt/);
  assert.match(note, /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> 第一项/);
  assert.match(note, /> 第一项\n>\n> 第二项\n>\n> 最后的约束/);
  assert.doesNotMatch(note, /暂存命令|\| ID \||\[!ad-command\]|等待本轮结果/);
});

test("keeps collaboration fields and converts Windows file citations outside code", async t => {
  const {projectRoot,vault} = await makeProject(t);
  const name = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const existing = await readFile(name, "utf8");
  await writeFile(name, existing.replace("updated_at:", "reviewer_agent: gemini\nreview_status: pending\ncollaboration_id: pair\nupdated_at:"));
  const db = openDatabase(projectRoot);
  const literal = ':codex-file-citation{path="D:/literal.md" purpose="example"}';
  try {
    db.prepare("UPDATE tasks SET status='completed', result=? WHERE id=?").run(
      '产物：:codex-file-citation{path="D:/测试 项目/报告.pdf" purpose="output"}；证据：[记录](</D:/验收 文档.md>)\n\n~~~text\n' +
      literal + '\n~~~', taskId);
  } finally { db.close(); }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /data-focus="evidence"/);
  assert.match(note, /^reviewer_agent: gemini$/m);
  assert.match(note, /^collaboration_id: pair$/m);
  assert.match(note, /\[报告\.pdf\]\(<file:\/\/\/D:\/.*%20.*\.pdf>\)/);
  assert.match(note, /\[记录\]\(<file:\/\/\/D:\/.*%20.*\.md>\)/);
  assert.equal(note.match(/:codex-file-citation/g)?.length, 1);
  assert.ok(note.includes(literal));
});

test("a user-renamed or moved card retains its ID, manual text and review through rebuilds", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const first = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const targetFolder = join(vault, "项目", "人工整理");
  await mkdir(targetFolder, { recursive: true });
  const moved = join(targetFolder, "人工命名.md");
  await rename(first, moved);
  const note = (await readFile(moved, "utf8")).replace("updated_at:", "review_status: passed\nupdated_at:")
    .replace("<!-- ad:manual -->", "<!-- ad:manual -->\n保留批注");
  await writeFile(moved, note);
  assert.equal(syncObsidianTaskNote(taskId, projectRoot, vault), moved);
  assert.equal(syncObsidianTaskNote(taskId, projectRoot, vault), moved);
  assert.equal(existsSync(first), false);
  assert.match(await readFile(moved, "utf8"), /review_status: passed[\s\S]*保留批注/);
});

test("an ambiguous verdict on an older multi-round card stays in history until the new round is reviewed", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    const insert = db.prepare("INSERT INTO task_messages(task_id,role,content,created_at) VALUES(?,'user',?,?)");
    insert.run(taskId, "v1", createdAt); insert.run(taskId, "v2", createdAt);
  } finally { db.close(); }
  const path = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  await writeFile(path, (await readFile(path, "utf8")).replace("delivery_round: 2", "review_status: passed"));
  syncObsidianTaskNote(taskId, projectRoot, vault);
  const pending = await readFile(path, "utf8");
  assert.match(pending, /review_status: pending/);
  assert.match(pending, /旧卡（轮次未标注） · 已通过/);
  await writeFile(path, pending.replace("review_status: pending", "review_status: failed"));
  syncObsidianTaskNote(taskId, projectRoot, vault);
  assert.match(await readFile(path, "utf8"), /review_status: failed/);
});

test("非 Git 项目交付、只读分类、完整多轮、手工区及重分类重试", async t => {
  const {projectRoot,vault} = await makeProject(t);
  const routingFile = join(projectRoot, "project-routing.test.json");
  const fakeParent = join(projectRoot, "Projects");
  const ex = join(fakeParent, "Example Project", "OnlineRep");
  await mkdir(ex, { recursive: true });
  await writeFile(routingFile, JSON.stringify({
    projectParent: fakeParent,
    roots: {},
    aliases: { EX: "Example Project" },
    codes: { "Example Project": "ex" },
  }));
  const priorRouting = process.env.AGENTDECK_PROJECT_ROUTING;
  process.env.AGENTDECK_PROJECT_ROUTING = routingFile;
  const priorVault = process.env.AGENTDECK_OBSIDIAN_DIR;
  process.env.AGENTDECK_OBSIDIAN_DIR = vault;
  t.after(() => {
    if (priorRouting === undefined) delete process.env.AGENTDECK_PROJECT_ROUTING; else process.env.AGENTDECK_PROJECT_ROUTING = priorRouting;
    if (priorVault === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR; else process.env.AGENTDECK_OBSIDIAN_DIR = priorVault;
  });
  const db=openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET source_root=?,permission='workspace-write',task_file=? WHERE id=?").run(ex,join(projectRoot,"task.md"),taskId);
    const msg=db.prepare("INSERT INTO task_messages(task_id,role,content,created_at) VALUES(?,?,?,?)");
    for (const [role,content] of [["user","第一问"],["assistant","第一答"],["user","第二问"],["assistant","第二答"]]) msg.run(taskId,role!,content!,content!.startsWith("第二") ? new Date(Date.parse(createdAt)+3000).toISOString() : createdAt);
    db.prepare("INSERT INTO task_runs(task_id,agent,status,started_at) VALUES(?, 'codex','completed',?)").run(taskId,createdAt);
    const first=syncObsidianTaskNote(taskId,projectRoot,vault)!;
    const text=await readFile(first,"utf8");
    await writeFile(first,text.replace("<!-- ad:manual -->","<!-- ad:manual -->\n人工批注").replaceAll("\n","\r\n"));
    const removal = recordTaskWorkspaceResult(taskId, { changedFiles: ["已删除.md"], deliveredFiles: [], blockedFiles: [], cleanedUp: true }, projectRoot);
    assert.equal(removal.projectName, undefined);
    const pending = recordTaskWorkspaceResult(taskId, {
      changedFiles: [], deliveredFiles: [], unattributedFiles: ["manual-create.md"], blockedFiles: [], cleanedUp: false,
    }, projectRoot);
    assert.equal(pending.projectName, undefined);
    assert.deepEqual(pending.changedFiles, removal.changedFiles);
    assert.equal(syncObsidianTaskNote(taskId, projectRoot, vault), first);
    const receipt = recordTaskWorkspaceResult(taskId, { changedFiles: ["交付.md"], blockedFiles: [], cleanedUp: false }, projectRoot);
    assert.equal(receipt.projectName, "Example Project");
    assert.deepEqual(receipt.changedFiles, ["已删除.md", "交付.md"]);
    const final=syncObsidianTaskNote(taskId,projectRoot,vault)!;
    assert.ok(relative(vault,final).startsWith(join("项目","Example Project")));
    assert.match(basename(final), /^ad-ex\.1_Check_ task _title_\.md$/);
    assert.equal(existsSync(first),false);
    const card=await readFile(final,"utf8");
    const alias = basename(first).split("_")[0]!;
    assert.deepEqual(parse(card.split("---\n")[1]!).aliases, [alias]);
    assert.equal(findTaskCard(vault, alias)?.path, final);
    assert.equal(findTaskCard(vault, first)?.path, final);
    assert.match(card,/# 进展与执行记录[\s\S]*第二问[\s\S]*第二答[\s\S]*第一问[\s\S]*第一答[\s\S]*过程细节[\s\S]*# 补充细节[\s\S]*人工批注/);
    assert.equal(syncObsidianTaskNote(taskId,projectRoot,vault),final);
    assert.equal(await readFile(final,"utf8"),card);
    const dir=join(projectRoot,"scope");
    await mkdir(dir); await writeFile(join(dir,"交付.md"),"结果");
    assert.equal(candidateProject(dir,{projectParent:projectRoot,roots:{},aliases:{scope:"Example Project"}}),"Example Project");
    assert.deepEqual([...scopedFiles(dir,["*.md"]).keys()],["交付.md"]);
    const evt=JSON.stringify({type:"item.completed",item:{type:"file_change",changes:[{kind:"add",path:"交付.md"}]}});
    assert.deepEqual(observedWrites(dir,evt,["*.md"]),["交付.md"]);
  } finally { db.close(); }
});

test("project short numbers and children are allocated once, even when mirror paths are stale", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  const fakeParent = join(projectRoot, "Projects");
  const ex = join(fakeParent, "Example Project", "OnlineRep");
  const signals = join(projectRoot, "Courses", "SignalsLab");
  const routingFile = join(projectRoot, "project-routing.test.json");
  await mkdir(ex, { recursive: true });
  await mkdir(signals, { recursive: true });
  await writeFile(routingFile, JSON.stringify({
    projectParent: fakeParent,
    roots: { "信号与系统实验": signals },
    aliases: { EX: "Example Project" },
    codes: { "Example Project": "ex", "信号与系统实验": "sig" },
  }));
  const priorRouting = process.env.AGENTDECK_PROJECT_ROUTING;
  process.env.AGENTDECK_PROJECT_ROUTING = routingFile;
  t.after(() => {
    if (priorRouting === undefined) delete process.env.AGENTDECK_PROJECT_ROUTING;
    else process.env.AGENTDECK_PROJECT_ROUTING = priorRouting;
  });
  try {
    const configure = db.prepare("UPDATE tasks SET source_root=?, project_name=? WHERE id=?");
    configure.run(ex, "Example Project", taskId);
    configure.run(ex, "Example Project", "abcdef12");
    const insert = db.prepare(`
      INSERT INTO tasks (id, parent_id, prompt, agent, status, source_root, project_name, task_file, log_path, created_at, updated_at)
      VALUES (?, ?, ?, 'codex', 'completed', ?, ?, 'task.md', 'log.txt', ?, ?)
    `);
    insert.run("signal", null, "信号", signals, "信号与系统实验", createdAt, createdAt);
    insert.run("child", taskId, "分支", ex, null, createdAt, createdAt);
  } finally {
    db.close();
  }
  const ids = [taskId, "abcdef12", "signal", "child"];
  const paths = ids.map(id => syncObsidianTaskNote(id, projectRoot, vault)!);
  const allocated = paths.map(file => basename(file).split("_")[0]!);
  assert.match(allocated[0]!, /^ad-ex\.\d+$/);
  assert.match(allocated[1]!, /^ad-ex\.\d+$/);
  assert.notEqual(allocated[0], allocated[1]);
  assert.deepEqual(allocated.slice(2), ["ad-sig.1", allocated[0] + ".1"]);
  assert.equal(parse((await readFile(paths[3]!, "utf8")).split("---\n")[1]!).parent, allocated[0]);

  const stale = openDatabase(projectRoot);
  try {
    stale.prepare("UPDATE tasks SET mirror_path=? WHERE id=?").run("项目/Example Project/26112614_旧镜像.md", taskId);
    stale.prepare("UPDATE tasks SET mirror_path=NULL WHERE id=?").run("child");
  } finally {
    stale.close();
  }
  for (const file of paths) {
    assert.deepEqual(rebuildObsidianTaskNotes(projectRoot, { taskId: file, obsidianRoot: vault }), [file]);
  }
  assert.deepEqual(new Set(rebuildObsidianTaskNotes(projectRoot, { obsidianRoot: vault })), new Set(paths));
  assert.equal((await readdir(join(vault, "项目", "Example Project"))).length, 3);
  assert.equal((await readdir(join(vault, "项目", "信号与系统实验"))).length, 1);
});

test("the dispatcher allocator and Deck Core note writers share one project sequence across processes", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const fakeParent = join(projectRoot, "Projects");
  const ex = join(fakeParent, "Example Project");
  const routingFile = join(projectRoot, "project-routing.test.json");
  await mkdir(ex, { recursive: true });
  await writeFile(routingFile, JSON.stringify({
    projectParent: fakeParent,
    roots: {},
    aliases: { EX: "Example Project" },
    codes: { "Example Project": "ex" },
  }));
  const priorRouting = process.env.AGENTDECK_PROJECT_ROUTING;
  process.env.AGENTDECK_PROJECT_ROUTING = routingFile;
  t.after(() => {
    if (priorRouting === undefined) delete process.env.AGENTDECK_PROJECT_ROUTING;
    else process.env.AGENTDECK_PROJECT_ROUTING = priorRouting;
  });
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET source_root=?, project_name='Example Project'").run(ex);
  } finally {
    db.close();
  }
  const run = promisify(execFile);
  const helper = fileURLToPath(new URL("../../src/core/card_codes.py", import.meta.url));
  const notes = new URL("../../src/core/task-notes.ts", import.meta.url).href;
  const python = process.env.AGENTDECK_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const fromPython = (id: string) => run(python, ["-B", "-X", "utf8", helper, "reserve", vault, id, "--project=Example Project"])
    .then(({ stdout }) => JSON.parse(stdout).code as string);
  const fromAgentDeck = (id: string) => run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { syncObsidianTaskNote } from ${JSON.stringify(notes)};
    console.log(syncObsidianTaskNote(...process.argv.slice(1)));
  `, id, projectRoot, vault]).then(({ stdout }) => basename(stdout.trim()).split("_")[0]!);
  const codes = await Promise.all([
    fromPython("python-1"), fromAgentDeck(taskId), fromPython("python-2"), fromAgentDeck("abcdef12"),
  ]);
  assert.equal(new Set(codes).size, 4);
  for (const code of codes) assert.match(code, /^ad-ex\.\d+$/);
  const rebuilt = rebuildObsidianTaskNotes(projectRoot, { obsidianRoot: vault });
  assert.equal(new Set(rebuilt).size, 2);
  assert.equal((await readdir(join(vault, "项目", "Example Project"))).length, 2);
});

test("formats ad:goal Callout with protected splitting, reads legacy bare ad:goal, and formats webNotes locally", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const firstPath = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const legacyNote = (await readFile(firstPath, "utf8")).replace(
    /<!-- ad:goal -->[\s\S]*?<!-- \/ad:goal -->/,
    "<!-- ad:goal -->\n完成三项优化：(1) 保留 https://example.com/?a=1;b=2 与 `code; (2) literal`；(2) 支持 [[ad-8tr5_示例|双链;说明]]\n<!-- /ad:goal -->",
  );
  await writeFile(firstPath, legacyNote);

  const db = openDatabase(projectRoot);
  try {
    db.prepare(
      "INSERT INTO task_web_notes (task_id, request_id, agent_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      taskId,
      "req-tn-web-1",
      "gemini-web:main",
      "handoff",
      JSON.stringify({
        targetAgent: "antigravity",
        summary: "请执行两件事：(1) 更新样式；(2) 跑通单测",
        suggestedScope: ["a.ts", "b.ts", "c.ts", "d.ts"],
        acceptance: ["typecheck 0 errors", "tests pass"],
      }),
      "2026-11-29T11:30:26.336Z",
    );
  } finally {
    db.close();
  }

  const rebuilt = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(
    rebuilt,
    /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> 完成三项优化：\n> - 保留 https:\/\/example\.com\/\?a=1;b=2 与 `code; \(2\) literal`\n> - 支持 \[\[ad-8tr5_示例\|双链;说明\]\]\n<!-- \/ad:goal -->/,
  );
  assert.match(rebuilt, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
  assert.match(rebuilt, /^> \[!ad-model\] model\r?\n> `Web` · `Gemini`$/m);
  assert.doesNotMatch(rebuilt, /^### ↳ /m);
  assert.match(rebuilt, /> \[!ad-dispatch\]- 传达命令\r?\n/);
  assert.doesNotMatch(rebuilt, /> \[!ad-dispatch\]- 传达命令 → /);
  assert.doesNotMatch(rebuilt, /^### gemini-web:main（本地交接）/m);
  assert.match(rebuilt, /- \*\*行动指令\*\*：请执行两件事：\n>   - 更新样式\n>   - 跑通单测/);
  assert.match(rebuilt, /- \*\*建议 Scope\*\*：\n>   - `a\.ts`/);
});

test("a passed review refreshes the Deck Core card's ad:status and ad:next", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET status='completed', result='交付完成' WHERE id=?").run(taskId);
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'user', 'Original task goal', ?)")
      .run(taskId, createdAt);
    db.prepare("INSERT INTO task_reviews(task_id, delivery_round, status, reviewer) VALUES(?, 1, 'passed', 'gemini-web:main')")
      .run(taskId);
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /^review_status: passed$/m);
  assert.match(note, /<!-- ad:status -->\n> \[!ad-status\] ✓ 待验收\n> 执行端 · Codex\n> 复核 · ✓ 已通过\n<!-- \/ad:status -->/);
  assert.match(note, /<!-- ad:next -->\n> \[!ad-next\] 下一步\n> - \*\*结案\*\* · 第 1 轮复核已通过，可关闭或归档。\n<!-- \/ad:next -->/);
});

test("delegate plan notes merge into round 1 and supply the controller model and effort", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET caller_agent='gemini-web:main', status='completed', result='已完成' WHERE id=?").run(taskId);
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'user', '执行子卡', ?)")
      .run(taskId, createdAt);
    db.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
       VALUES (?, 'claude', 'deepseek-flash[1m]', 'high', 'completed', ?, ?)`,
    ).run(taskId, createdAt, createdAt);
    db.prepare("INSERT INTO task_web_notes (task_id, agent_id, kind, content, created_at) VALUES (?, 'gemini-web:main', 'plan', ?, ?)")
      .run(taskId, JSON.stringify({
        delegation: true,
        callerModel: "gemini-3-pro",
        callerEffort: "high",
        note: "Delegated to claude (files: 1)",
      }), createdAt);
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
  assert.match(note, /^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`Web` · `Gemini`\r?\n> - \*\*Subagent 1\*\*：`Claude Code` · `deepseek-flash\[1m\]` · `high` · `✓ 0\.0s`$/m);
  assert.doesNotMatch(note, /^### ↳ /m);
  assert.match(note, /Delegated to claude \(files: 1\)/);
  assert.doesNotMatch(note, /^### gemini-web:main（方案定稿）/m);
  const progress = note.split("# 进展与执行记录")[1]!;
  assert.equal(progress.match(/^## /gm)?.length, 1);
});

test("colon auto-bolding keeps times and drive paths intact in outcome items", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET status='completed', result=? WHERE id=?").run(
      "12:30 开始；单测：21 项通过；路径 C:\\temp 不变",
      taskId,
    );
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /> - 12:30 开始/);
  assert.doesNotMatch(note, /\*\*12\*\*:30/);
  assert.match(note, /> - \*\*单测\*\*：21 项通过/);
  assert.match(note, /C:\\temp 不变/);
  assert.doesNotMatch(note, /\*\*路径/);
});

test("frontmatter updated_at and the ad:meta 更新 stamp stay aligned", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const path = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const note = await readFile(path, "utf8");
  const meta = parse(note.split("---\n")[1]!);
  const db = openDatabase(projectRoot);
  let updated: string;
  try {
    updated = (db.prepare("SELECT updated_at FROM tasks WHERE id = ?").get(taskId) as { updated_at: string }).updated_at;
  } finally {
    db.close();
  }
  assert.equal(meta.updated_at, updated);
  const display = formatLocalTimestamp(updated);
  assert.ok(note.includes(`<b>更新</b> ${display}`), note);
});

test("enables ### Subagent N when >=2 runs share a round and renders 4-line trace with usage on top", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET caller_agent='antigravity', permission='workspace-write', status='completed', result='协同完成' WHERE id=?").run(taskId);
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'user', '并行检查任务', '2026-11-29T10:00:00.000Z')").run(taskId);
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'assistant', '全部检查通过。', '2026-11-29T10:01:00.000Z')").run(taskId);
    db.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, usage_json, status, started_at, finished_at)
       VALUES (?, 'claude', 'claude-sonnet-5-5-high', 'high', '{"inputTokens":1200,"cachedInputTokens":400,"outputTokens":300}', 'completed', '2026-11-29T10:00:01.000Z', '2026-11-29T10:00:25.100Z')`,
    ).run(taskId);
    db.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, usage_json, status, started_at, finished_at)
       VALUES (?, 'dsh', 'deepseek-v4.1-flash', 'high', '{"freshInputTokens":500,"cachedInputTokens":200,"outputTokens":150}', 'completed', '2026-11-29T10:00:02.000Z', '2026-11-29T10:00:16.300Z')`,
    ).run(taskId);
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`Gemini`\r?\n> - \*\*Subagent 1\*\*：`Claude Code` · `claude-sonnet-5-5-high` · `high` · `✓ 24\.1s`\r?\n> - \*\*Subagent 2\*\*：`DSH` · `deepseek-v4\.1-flash` · `high` · `✓ 14\.3s`/);
  assert.match(note, /^### Subagent 1$/m);
  assert.match(note, /^### Subagent 2$/m);
  assert.match(note, /> - \*\*资源用量\*\*：输入 `1200`（缓存命中 `400`）· 输出 `300` tokens/);
  assert.match(note, /> - \*\*资源用量\*\*：输入 `700`（缓存命中 `200`）· 输出 `150` tokens/);
  assert.doesNotMatch(note, /inputTokens|freshInputTokens|cachedInputTokens|outputTokens/);
});

test("protects quotes and nested parentheses from semicolon splitting and preserves existing lists", () => {
  const prose = formatStructuredProse(
    '完成“保留 A；B”与 "keep c; d"、‘单引；e’、\'single; f\' 及（说明：x；y）和 (see foo(1); bar)；下一项',
  );
  assert.equal(
    prose,
    '- 完成“保留 A；B”与 "keep c; d"、‘单引；e’、\'single; f\' 及（说明：x；y）和 (see foo(1); bar)\n- 下一项',
  );

  const list = formatBulletedSummary("- 已成条；不拆分\n  - 子项 1；保持缩进");
  assert.equal(list, "- 已成条；不拆分\n  - 子项 1；保持缩进");
});

test("writes handoff_pending and staged_commands_count only when active or > 0", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const initial = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  const initialFm = parse(initial.split("---\n")[1]!) as Record<string, unknown>;
  assert.equal("handoff_pending" in initialFm, false);
  assert.equal("staged_commands_count" in initialFm, false);

  const db = openDatabase(projectRoot);
  try {
    db.prepare(
      "INSERT INTO notices (recipient_agent, task_id, kind, message, created_at) VALUES (NULL, ?, 'web_handoff', '{}', ?)",
    ).run(taskId, createdAt);
  } finally {
    db.close();
  }
  stageCommand({ taskId, command: "npm test", cwd: projectRoot, purpose: "Run tests" }, projectRoot);

  const updated = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  const updatedFm = parse(updated.split("---\n")[1]!) as Record<string, unknown>;
  assert.equal(updatedFm.handoff_pending, true);
  assert.equal(updatedFm.staged_commands_count, 1);
});

test("Web model capsule distinguishes the concrete AI without duplicating Web", () => {
  const line = (agent: string, model?: string) => {
    const identity = resolveCallerIdentity(agent, model);
    return formatModelTokenLine(agent, identity.model, identity.effort);
  };
  assert.equal(line("gemini-web:alt"), "`Web` · `Gemini`");
  assert.equal(line("chatgpt-web"), "`Web` · `ChatGPT`");
  assert.equal(line("chatgpt-web:main"), "`Web` · `ChatGPT`");
  assert.equal(line("openai-web:x"), "`Web` · `ChatGPT`");
  assert.equal(line("claude-web"), "`Web` · `Claude`");
  assert.equal(line("gemini-web:alt", "Web"), "`Web` · `Gemini`");
  assert.equal(line("unknown-web"), "`Web`");
  assert.equal(line("web"), "`Web`");
  assert.equal(line("web", "GPT-5 Thinking"), "`Web` · `ChatGPT`");
  assert.equal(line("web", "gemini-3-pro"), "`Web` · `Gemini`");
  assert.equal(line("codex", "gpt-6.2-sol"), "`codex` · `gpt-6.2-sol`");
});

test("formatAttachmentCallout preserves indentation/fences and renders webNotes attachment", async (t) => {
  const rendered = formatAttachmentCallout(
    "实验 7.5.8 源码",
    "  \\begin{itemize}\n\n```tex\nx=1\n```",
    "latex",
  );
  assert.equal(
    rendered,
    "> [!ad-attachment]- 实验 7.5.8 源码\n> ````latex\n>   \\begin{itemize}\n>\n> ```tex\n> x=1\n> ```\n> ````",
  );
  assert.throws(() => formatAttachmentCallout("t", "   \n "), /blank/);
  assert.throws(() => formatAttachmentCallout("t", "ok", "bad lang"), /whitespace/);

  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  try {
    db.prepare(
      "INSERT INTO task_web_notes (task_id, request_id, agent_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      taskId,
      "req-tn-attach-1",
      "gemini-web:alt",
      "plan",
      JSON.stringify({
        attachmentTitle: "独立完整文本归档",
        attachmentBody: "  line 1\n\nline 2",
        attachmentLang: "text",
      }),
      "2026-12-01T12:00:00.000Z",
    );
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /> \[!ad-attachment\]- 独立完整文本归档\r?\n> ```text\r?\n>   line 1\r?\n>\r?\n> line 2\r?\n> ```/);
});

test("single-subagent Web-delegated rounds render ### Subagent 1 and resolved model on Deck Core cards", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  const childId = "task-single-web-child";
  const childAt = new Date(2026, 10, 26, 14, 1).toISOString();
  try {
    db.prepare("UPDATE tasks SET caller_agent='gemini-web:main', status='running' WHERE id=?").run(taskId);
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'user', 'Web master goal', ?)").run(taskId, createdAt);
    db.prepare(
      `INSERT INTO tasks (id, parent_id, no_card, agent, prompt, status, model_override, effort, session_id, result, permission, changed_files_json, task_file, log_path, created_at, updated_at)
       VALUES (?, ?, 1, 'codex', 'Inspect single child', 'completed', 'gpt-6.2-sol', 'high', 'sid-web-1', '[DONE | RESEARCH]\n**FACT**\nSingle child done', 'read-only', '[]', 'child.md', 'child.log', ?, ?)`,
    ).run(childId, taskId, childAt, childAt);
    db.prepare(
      `INSERT INTO task_runs (task_id, agent, model, effort, status, started_at, finished_at)
       VALUES (?, 'codex', 'gpt-6.2-sol', 'high', 'completed', ?, ?)`,
    ).run(childId, childAt, childAt);
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /^> \[!ad-model\] 协同模型\r?\n> - \*\*总控\*\*：`Web` · `Gemini`\r?\n> - \*\*Subagent 1\*\*：`Codex` · `gpt-6\.2-sol` · `high` · `✓ 0\.0s`$/m);
  assert.match(note, /^### Subagent 1\n\n<div class="ad-receipt" data-status="done">[^\n]+<\/div>\n\nSingle child done$/m);
  assert.match(note, /> \[!ad-dispatch\]- Prompt[\s\S]*Inspect single child/);
  assert.ok(note.includes("> [!ad-reply]- Reply\n> **DONE** · `RESEARCH`\n>\n> **FACT**\n> Single child done"));
  assert.doesNotMatch(note, /\[DONE \| RESEARCH\]/);
  assert.match(note, /> \[!ad-trace\]- 过程细节[\s\S]*sid-web-1/);

  const structured = renderStructuredProgressEntry({
    controller: "gemini-web:main",
    timestamp: "2026-12-01 21:45:00",
    summary: "Web structured single child",
    subAgents: [{
      agent: "Codex",
      model: "gpt-6.2-sol",
      effort: "high",
      summary: "Explicit legacy child summary.",
      prompt: "Do work",
      reply: "Done work",
    }],
  });
  assert.match(structured, /^### Subagent 1\n\nExplicit legacy child summary\.$/m);
  assert.ok(structured.includes("> [!ad-reply]- Reply\n> Done work"));
  assert.doesNotMatch(structured, /ad-receipt/);
});

test("round children without Contract v1 receipts render capsules for their live and terminal states", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const db = openDatabase(projectRoot);
  const childAt = new Date(2026, 10, 26, 14, 1).toISOString();
  const cases = [
    ["failed", "failed", null, "claude exited with code 1. See ../../../runs/dispatch.jsonl.log. API Error: 400 Invalid model.", "API Error: 400 Invalid model."],
    ["blocked", "blocked", null, "Approval is required.", "Approval is required."],
    ["cancelled", "cancelled", null, null, "子 Agent 已取消。"],
    ["orphaned", "orphaned", null, null, "子 Agent 已失去执行进程。"],
    ["completed", "done", "Legacy child completed.\nMore details.", null, "Legacy child completed."],
    ["queued", "queued", null, null, "子 Agent 正在排队。"],
    ["running", "running", null, null, "子 Agent 正在执行中。"],
    ["paused", "paused", null, null, "子 Agent 已暂停。"],
  ] as const;
  try {
    db.prepare("INSERT INTO task_messages(task_id, role, content, created_at) VALUES(?, 'user', 'Master goal', ?)").run(taskId, createdAt);
    const insert = db.prepare(
      `INSERT INTO tasks (id, parent_id, no_card, agent, prompt, status, result, error, permission, task_file, log_path, created_at, updated_at)
       VALUES (?, ?, 1, 'claude', 'Inspect the adapter', ?, ?, ?, ?, 'child.md', 'child.log', ?, ?)`,
    );
    for (const [status, , result, error] of cases) {
      insert.run("child-" + status, taskId, status, result, error, status === "completed" ? "read-only" : "", childAt, childAt);
    }
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.equal(note.match(/^### Subagent \d+$/gm)?.length, cases.length);
  for (const [status, capsuleStatus, , , summary] of cases) {
    const mode = status === "completed" ? "READ-ONLY" : "EXEC";
    const capsule = `<div class="ad-receipt" data-status="${capsuleStatus}"><span class="ad-receipt-status">${capsuleStatus.toUpperCase()}</span><span class="ad-receipt-mode">${mode}</span></div>`;
    assert.ok(note.includes(`${capsule}\n\n${summary}\n\n> [!ad-dispatch]- Prompt`), status);
  }
});

test("structured progress renders every Contract v1 status with safe metadata and a clean summary", () => {
  const link = String.raw`[detail](C:\example\detail.md:7)`;
  const cases = [
    { status: "DONE", mode: "IMPLEMENTATION", fields: "", formatted: "`IMPLEMENTATION`" },
    { status: "DONE_WITH_FOLLOWUPS", mode: "IMPLEMENTATION", fields: " | next: `tests` | handoff",
      formatted: "`IMPLEMENTATION` · `` next: `tests` `` · `handoff`" },
    { status: "PARTIAL", mode: "RESEARCH", fields: " | team: A & B", formatted: "`RESEARCH` · `team: A & B`" },
    { status: "BLOCKED", mode: "REVIEW", fields: ' | cause: missing_env | detail: <tag> "quote"',
      formatted: '`REVIEW` · `cause: missing_env` · `detail: <tag> "quote"`' },
  ];
  for (const { status, mode, fields, formatted } of cases) {
    const header = `[${status} | ${mode}${fields}]`;
    const reply = [
      " ", `  ${header}  `, "", "## Evidence", "**FACT**", "FACT", "FACT:", "**ASSUMPTION**",
      "**UNKNOWN**", "~~~md", "Ignore this literal.", "# Keep fenced heading", "~~~", "", "**FACT**：Verified the work.", link,
    ].join("\r\n");
    const rendered = renderStructuredProgressEntry({
      controller: "gemini-web:main", summary: "Controller context.",
      subAgents: [{ agent: "Codex", reply, summary: "Previous structured summary." }],
    }, deckLabels.en);
    const capsule = `<div class="ad-receipt" data-status="${status.toLowerCase()}">`
      + `<span class="ad-receipt-status">${status}</span><span class="ad-receipt-mode">${mode}</span>`;
    assert.ok(rendered.includes(`### Subagent 1\n\n${capsule}`), rendered);
    assert.ok(rendered.includes("</div>\n\nVerified the work.\n\n> [!ad-reply]- Reply"), rendered);
    assert.ok(rendered.includes(`> [!ad-reply]- Reply\n> **${status}** · ${formatted}\n>\n> ###### Evidence`), rendered);
    assert.ok(rendered.includes("> Ignore this literal.\n> # Keep fenced heading"));
    assert.ok(rendered.includes("[detail](<file:///C:/example/detail.md>)"));
    assert.ok(!rendered.includes(header));
    if (status === "BLOCKED") {
      assert.ok(rendered.includes('<span class="ad-receipt-cause">cause: missing_env</span>'));
      assert.ok(rendered.includes('<span class="ad-receipt-meta">detail: &lt;tag&gt; &quot;quote&quot;</span>'));
    }
    if (status === "DONE_WITH_FOLLOWUPS") {
      assert.ok(rendered.includes('<span class="ad-receipt-meta">handoff</span>'));
    }
  }
});

test("structured round receipts use status defaults when the reply has no summary", () => {
  const receipt = "[BLOCKED | REVIEW | cause: missing_env]";
  const rendered = renderStructuredProgressEntry({
    controller: "Codex", summary: receipt, reply: `${receipt}\n> - **FACT**`,
  }, deckLabels.en);
  assert.match(rendered, /<div class="ad-receipt" data-status="blocked">[^\n]+<\/div>\n\nWork is blocked\./);
  assert.ok(rendered.includes("> [!ad-reply]- Reply\n> **BLOCKED** · `REVIEW` · `cause: missing_env`\n>\n> > - **FACT**"));
  assert.ok(!rendered.includes(receipt));

  const legacy = renderStructuredProgressEntry({
    controller: "Codex", summary: "Legacy round.", reply: "## Evidence\nLegacy reply.\n[DONE | REVIEW]",
  }, deckLabels.en);
  assert.ok(legacy.includes("> [!ad-reply]- Reply\n> ###### Evidence\n> Legacy reply.\n> [DONE | REVIEW]"));
  assert.doesNotMatch(legacy, /ad-receipt/);
});

test("syncObsidianTaskNote renders a single-agent receipt round and keeps the legacy round", async (t) => {
  const { projectRoot, vault } = await makeProject(t);
  const link = String.raw`[detail](C:\example\detail.md:7)`;
  const reply = `[PARTIAL | IMPLEMENTATION]\n\n## Evidence\n**FACT**\nFACT:\n**FACT**:One step completed.\n${link}`;
  const db = openDatabase(projectRoot);
  try {
    const addMessage = db.prepare("INSERT INTO task_messages (task_id, role, content, created_at) VALUES (?, ?, ?, ?)");
    addMessage.run(taskId, "user", "First task", "2026-11-26T10:00:00Z");
    addMessage.run(taskId, "assistant", "## Legacy heading\n\n- Legacy summary.", "2026-11-26T10:01:00Z");
    addMessage.run(taskId, "user", "Next task", "2026-11-26T10:02:00Z");
    db.prepare("UPDATE tasks SET result=?, updated_at=? WHERE id=?").run(reply, "2026-11-26T10:03:00Z", taskId);
  } finally {
    db.close();
  }
  const note = await readFile(syncObsidianTaskNote(taskId, projectRoot, vault)!, "utf8");
  assert.match(note, /<div class="ad-receipt" data-status="partial">[^\n]+<\/div>\n\nOne step completed\./);
  assert.ok(note.includes("> [!ad-reply]- Reply\n> **PARTIAL** · `IMPLEMENTATION`\n>\n> ###### Evidence"));
  assert.ok(note.includes("[detail](<file:///C:/example/detail.md>)"));
  assert.ok(note.includes("\n- Legacy summary.\n"));
  assert.ok(note.includes("> [!ad-reply]- Reply\n> ###### Legacy heading\n>\n> - Legacy summary."));
  assert.doesNotMatch(note, /\[PARTIAL \| IMPLEMENTATION\]/);
});


test("dispatch prompts preserve fences and Markdown escapes", () => {
  const escaped = String.raw`Check \.agentdeck and [[!Plan|plan]].`;
  const code = "```md\n# Literal\n```";
  const prompt = ["[ORDER | mode: L2 | scope: `src/main.ts`]", escaped, "- First item", code].join("\n");
  const rendered = formatDispatchPrompt(prompt, process.cwd());
  assert.ok(rendered.startsWith("**ORDER** · ` mode: L2 ` · `` scope: `src/main.ts` ``\n\n"));
  assert.ok(rendered.includes([String.raw`Check \\.agentdeck and [[!Plan|plan]].`, "- First item", code].join("\n\n")));
});

test("renders English progress, dispatch scope, trace, and default attachment captions", () => {
  const labels = deckLabels.en;
  const rendered = renderStructuredProgressEntry({
    controller: "Gemini", summary: "Make the change",
    dispatch: { summary: "Run verification", suggestedScope: ["src/example.ts"] },
    subAgents: [{ agent: "Codex", trace: { changes: "One file", handle: "run-1" } }],
    attachment: { body: "Keep this line verbatim." },
  }, labels);
  for (const caption of ["Team models", "Controller", "Dispatch", "Action", "Suggested scope",
    "Execution details", "Resource usage", "Trace reference", "Attachment (expand)"]) {
    assert.ok(rendered.includes(caption), caption);
  }
  assert.match(rendered, /> Keep this line verbatim\./);
  assert.match(formatHandoffNextBlock({ targetAgent: "Codex", fromAgent: "Web" }, labels), /Handoff target.*from/);
});

test("hashed project cards can recode to an explicit numbered code while keeping the hash alias", async t => {
  const { projectRoot, vault } = await makeProject(t);
  const routingFile = join(projectRoot, "project-routing.test.json");
  await writeFile(routingFile, JSON.stringify({
    projectParent: "",
    roots: { Hashed: projectRoot },
    aliases: {},
    codes: { Hashed: "hs" },
  }));
  await mkdir(join(vault, ".agentdeck", "state"), { recursive: true });
  await writeFile(join(vault, ".agentdeck", "state", "card-policy.json"), JSON.stringify({
    numbering: { defaultProjectMode: "sequential", projectModes: { Hashed: "hash" } },
  }));
  const priorRouting = process.env.AGENTDECK_PROJECT_ROUTING;
  process.env.AGENTDECK_PROJECT_ROUTING = routingFile;
  t.after(() => {
    if (priorRouting === undefined) delete process.env.AGENTDECK_PROJECT_ROUTING;
    else process.env.AGENTDECK_PROJECT_ROUTING = priorRouting;
  });
  const db = openDatabase(projectRoot);
  try {
    db.prepare("UPDATE tasks SET source_root=?, project_name='Hashed'").run(projectRoot);
  } finally {
    db.close();
  }
  const hashedPath = syncObsidianTaskNote(taskId, projectRoot, vault)!;
  const hashCode = basename(hashedPath).split("_")[0]!;
  assert.match(hashCode, /^ad-hs\.[a-z0-9]{4,5}$/);

  const recodedPath = syncObsidianTaskNote(taskId, projectRoot, vault, { code: "8.3" })!;
  assert.equal(existsSync(hashedPath), false);
  assert.equal(basename(recodedPath).split("_")[0], "ad-hs.8.3");
  const head = parse(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(await readFile(recodedPath, "utf8"))![1]!) as Record<string, unknown>;
  assert.equal(head.code, "ad-hs.8.3");
  assert.deepEqual(head.aliases, [hashCode]);
  assert.equal(findTaskCard(vault, hashCode, routingFile)?.code, "ad-hs.8.3");
  assert.equal(findTaskCard(vault, "ad-hs.8.3", routingFile)?.code, "ad-hs.8.3");
});
