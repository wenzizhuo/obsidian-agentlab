import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { contextMap, searchMemory } from "../../src/core/memory.js";
import { listActiveClaims } from "../../src/core/claims.js";
import { listTaskNotices } from "../../src/core/notices.js";
import { syncObsidianTaskNote } from "../../src/core/task-notes.js";
import { collectTaskChanges, readTaskBranchFile } from "../../src/dashboard/state.js";
import { candidateProject, classifyProject } from "../../src/core/task-routing.js";
import { cancelTask, delegateTask, getTask, replyToTask, waitForTask } from "../../src/core/tasks.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { claimPaths, releaseClaims } from "../../src/core/claims.js";
import { installClaudeClaimHook, installClaudeMcpConfig } from "../../src/core/hooks.js";
import { setupProject } from "../../src/core/setup.js";
import { createTaskWorkspace, executionDirectory, finalizeTaskWorkspace } from "../../src/core/worktrees.js";
import { loadAgentRegistry } from "../../src/adapters/adapter.js";

const serverPath = fileURLToPath(
  new URL("../../src/mcp/server.ts", import.meta.url),
);
const tsxArgs = [
  "--require",
  fileURLToPath(new URL("../../node_modules/tsx/dist/preflight.cjs", import.meta.url)),
  "--import",
  new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
];

test("nested Git dispatch edits the requested project and each delivery has its own review", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-nested-delivery-"));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const hub = join(scratch, "hub"), repo = join(scratch, "repo"), child = join(repo, "子项目");
  await mkdir(child, { recursive: true });
  await mkdir(hub);
  const oldVault = process.env.AGENTDECK_OBSIDIAN_DIR;
  process.env.AGENTDECK_OBSIDIAN_DIR = hub;
  t.after(() => { if (oldVault === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR; else process.env.AGENTDECK_OBSIDIAN_DIR = oldVault; });
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trimEnd();
  };
  git("init");
  await writeFile(join(repo, "README.md"), "root original\n");
  await writeFile(join(child, "README.md"), "child original\n");
  await mkdir(join(child, ".agentdeck/state", "context"), { recursive: true });
  await writeFile(join(child, ".agentdeck/state", "context", "MAP.md"), "# 子项目独有地图");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "baseline");
  for (const dir of [repo, child]) {
    await mkdir(join(dir, "node_modules"));
    await writeFile(join(dir, "node_modules", "marker"), dir);
  }
  const probe = createTaskWorkspace({ projectRoot: hub, sourceRoot: child, taskId: "nested-dependencies" });
  assert.equal(await readFile(join(probe.worktreePath!, "node_modules", "marker"), "utf8"), repo);
  assert.equal(await readFile(join(probe.worktreePath!, "子项目", "node_modules", "marker"), "utf8"), child);
  const empty = finalizeTaskWorkspace({ projectRoot: hub, taskId: "nested-dependencies", ...probe });
  assert.equal(empty.cleanedUp, true);
  assert.deepEqual(empty.changedFiles, []);
  const fixture = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));
  const config = join(scratch, "agents.yaml");
  const run = { args: [fixture, "codex-jsonl", "{prompt}"] };
  await writeFile(config, JSON.stringify({ version: 1, agents: { fake: {
    displayName: "Fixture", command: process.execPath, run, resume: { args: [...run.args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md"
  } } }));
  const env = { AGENTDECK_AGENTS_CONFIG: config, FAKE_EDIT_PATH: "README.md,../README.md", FAKE_EDIT_CONTENT: "v1" };
  const task = delegateTask({ agent: "fake", projectRoot: hub, sourceRoot: child, scope: ["README.md"], permission: "workspace-write", prompt: "first", env });
  const wait = async () => {
    const { task: result } = await waitForTask(task.id, 30_000, hub);
    assert.equal(result.status, "completed", result.error ?? "worker failed");
    return result;
  };
  const first = await wait();
  assert.match(first.result ?? "", /Project context map:\n# 子项目独有地图/);
  assert.deepEqual(first.changedFiles, ["README.md"]);
  assert.deepEqual(first.scopeViolations, ["../README.md"]);
  assert.equal(git("show", first.branchName + ":README.md"), "root original");
  assert.equal(git("show", first.branchName + ":子项目/README.md"), "v1");
  assert.equal(await readFile(join(child, "README.md"), "utf8"), "child original\n");
  assert.deepEqual(collectTaskChanges(task.id, hub).files.map(file => file.path), ["README.md"]);
  assert.equal(readTaskBranchFile(task.id, "README.md", hub)?.toString(), "v1");
  const card = syncObsidianTaskNote(task.id, hub)!;
  const saved = await readFile(card, "utf8");
  await writeFile(card, saved.replace("delivery_round: 1", "delivery_round: 1\nreview_status: passed\nreviewer_agent: gemini"));
  await writeFile(join(repo, "README.md"), "independent upstream edit\n");
  git("add", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "upstream work");
  replyToTask(task.id, "second", { projectRoot: hub, env: { ...env, FAKE_EDIT_PATH: "README.md", FAKE_EDIT_CONTENT: "v2" } });
  const header = (note: string) => parse(note.split("---\n")[1]);
  assert.equal(header(await readFile(card, "utf8")).review_status, "pending");
  await wait();
  const note = await readFile(card, "utf8");
  assert.equal(header(note).delivery_round, 2);
  assert.equal(header(note).review_status, "pending");
  assert.match(note, /第 1 轮 · 已通过 · gemini/);
  assert.equal(readTaskBranchFile(task.id, "README.md", hub)?.toString(), "v2");
  assert.equal(git("show", first.branchName + ":README.md"), "root original");
  assert.equal(await readFile(join(repo, "README.md"), "utf8"), "independent upstream edit\n");
});

test("external projects share a central DB with isolated context and same-agent interactive leases", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-project-context-"));
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const hub = join(scratch, "hub"), a = join(scratch, "A"), b = join(scratch, "B");
  await Promise.all([mkdir(hub), mkdir(a), mkdir(b)]);
  async function connect(root: string, session?: string) {
    const client = new Client({ name: "context-test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [...tsxArgs, serverPath],
      cwd: root, env: { ...getDefaultEnvironment(), AGENTDECK_AGENT: "codex", AGENTDECK_HUB_ROOT: hub,
        AGENTDECK_WORKSPACE_ROOT: root, ...(session ? { CODEX_THREAD_ID: session } : {}) } }));
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]!.text;
      if (result.isError) throw new Error(text);
      return text;
    };
  }
  const [one, two, other, anon1, anon2] = await Promise.all([connect(a, "one"), connect(a, "two"), connect(b, "two"), connect(b), connect(b)]);
  const claim = { paths: ["README.md"], intent: "test lease", ttlSeconds: 60, trivial: true };
  await one("claim", claim);
  await assert.rejects(two("claim", claim), /Claim refused/);
  assert.match(await two("heartbeat"), /Refreshed 0/);
  assert.match(await two("release"), /Released 0/);
  await other("claim", claim);
  await one("release");
  await two("claim", claim);
  assert.equal(listActiveClaims(hub).filter(c => c.path === "README.md").length, 2);
  await two("release", { paths: ["README.md"] });
  assert.equal(listActiveClaims(hub).length, 1);
  await anon1("claim", { ...claim, paths: ["scratch.md"] });
  await assert.rejects(anon2("claim", { ...claim, paths: ["scratch.md"] }), /Claim refused/);
  assert.match(await anon2("release"), /Released 0/);
  await one("context_map");
  assert.equal(existsSync(join(a, ".agentdeck/state")), false);
  await mkdir(join(a, ".agentdeck/state", "context"), { recursive: true });
  await writeFile(join(a, ".agentdeck/state", "context", "MAP.md"), "# A 手工说明\n保留原文。\n");
  await writeFile(join(a, ".agentdeck/state", "context", "architecture.md"), "# 旧版\nplainmarkermd");
  assert.match(await one("search", { query: "plainmarkermd" }), /chunk:architecture/);
  await one("update_chunk", { id: "architecture", title: "A-design", content: "alphauniqueterm" });
  await other("update_chunk", { id: "architecture", title: "B-design", content: "bravouniqueterm" });
  assert.match(await one("context_map"), /A-design/);
  assert.match(await readFile(join(a, ".agentdeck/state", "context", "MAP.md"), "utf8"), /A 手工说明[\s\S]*保留原文。/);
  assert.match(await other("context_map"), /B-design/);
  assert.match(await two("read_chunk", { id: "architecture" }), /alphauniqueterm/);
  assert.match(await one("search", { query: "alphauniqueterm" }), /chunk:architecture/);
  assert.match(await other("search", { query: "alphauniqueterm" }), /No shared context/);
  await one("log_progress", { task: "integrate", note: "journaluniqueterm" });
  assert.match(await one("search", { query: "journaluniqueterm" }), /journal:/);
  assert.match(await other("search", { query: "journaluniqueterm" }), /No shared context/);
  assert.doesNotMatch(contextMap(hub), /A-design|B-design/);
  assert.deepEqual(searchMemory("alphauniqueterm", 3, hub), []);
  assert.match(await one("search", { query: "alphauniqueterm" }), /chunk:architecture/);
  assert.equal(existsSync(join(a, ".agentdeck/state", "agentdeck.db")), false);
  assert.equal(existsSync(join(b, ".agentdeck/state", "agentdeck.db")), false);
});

test("scoped Codex dispatch supplies a project base for relative paths on run and resume", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-codex-cwd-"));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const hub = join(scratch, "hub"), repo = join(scratch, "repo"), project = join(repo, "packages", "app");
  await mkdir(hub);
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "index.ts"), "fixture content");
  for (const args of [["init"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "baseline"]]) {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }

  // Capture the production adapter arguments without making a model request.
  const fixture = join(scratch, "codex.mjs");
  await writeFile(fixture, [
    'import {readFileSync} from "node:fs";',
    'import {join, relative} from "node:path";',
    'const args = process.argv.slice(2), prompt = args.at(-1);',
    'const sandbox = args[args.indexOf("--cd") + 1];',
    'const project = prompt.match(/task project root: (.+)\\. Resolve file paths/)[1];',
    'const note = { cwd: relative(project, sandbox), content: readFileSync(join(project, "src", "index.ts"), "utf8") };',
    'console.log(JSON.stringify({type:"thread.started",thread_id:"codex-cwd-fixture"}));',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(note)}}));',
  ].join("\n"));
  const config = join(scratch, "agents.yaml");
  const bundled = fileURLToPath(new URL("../../src/adapters/agents.yaml", import.meta.url));
  const { agents: { codex } } = loadAgentRegistry(bundled);
  codex.command = process.execPath;
  codex.run.args.unshift(fixture);
  codex.resume.args.unshift(fixture);
  await writeFile(config, JSON.stringify({ version: 1, agents: { codex } }));

  const env = { AGENTDECK_AGENTS_CONFIG: config, AGENTDECK_OBSIDIAN_DIR: hub };
  const task = delegateTask({ agent: "codex", projectRoot: hub, sourceRoot: project, scope: ["src/index.ts"],
    permission: "workspace-write", prompt: "Read src/index.ts", env });
  const verify = async () => {
    const { task: finished } = await waitForTask(task.id, 30_000, hub);
    assert.equal(finished.status, "completed", finished.error ?? "worker failed");
    assert.deepEqual(JSON.parse(finished.result!), { cwd: "src", content: "fixture content" });
  };
  await verify();
  replyToTask(task.id, "Read src/index.ts again", { projectRoot: hub, env });
  await verify();
});

test("the receipt lists both paths of a staged or already committed Git rename", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-rename-"));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const hub = join(scratch, "hub"), repo = join(scratch, "repo"), child = join(repo, "package");
  await mkdir(hub);
  await mkdir(child, { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  const commit = (cwd: string) => git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "test");
  git(repo, "init");
  await writeFile(join(child, "old.md"), "the renamed file\n");
  git(repo, "add", ".");
  commit(repo);
  for (const mode of ["staged", "committed"]) {
    const workspace = createTaskWorkspace({ projectRoot: hub, sourceRoot: child, taskId: mode });
    const cwd = executionDirectory(child, workspace.worktreePath);
    git(cwd, "mv", "old.md", "new.md");
    if (mode === "committed") commit(cwd);
    const finished = finalizeTaskWorkspace({ projectRoot: hub, taskId: mode, ...workspace, scope: ["*.md"] });
    assert.deepEqual(finished.changedFiles, ["new.md", "old.md"]);
    assert.deepEqual(finished.deliveredFiles, ["new.md"]);
    assert.deepEqual(finished.blockedFiles, []);
    assert.equal(finished.cleanedUp, true);
  }
});

test("direct receipts separate worker evidence from manual creates, edits and deletes with or without scope", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-direct-files-"));
  const hub = join(scratch, "hub");
  const tasks: string[] = [];
  t.after(async () => {
    for (const id of tasks) {
      if (["queued", "running"].includes(getTask(id, hub).status)) cancelTask(id, hub);
    }
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await mkdir(hub);
  const fixture = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));
  const config = join(scratch, "agents.yaml");
  const args = [fixture, "codex-jsonl", "{prompt}"];
  await writeFile(config, JSON.stringify({ version: 1, agents: { fake: { displayName: "Fake", command: process.execPath,
    run: { args }, resume: { args: [...args, "{session}"] }, output: "codex-jsonl", instructionsFile: "AGENTS.md" } } }));
  async function waitForEdit(file: string) {
    const deadline = Date.now() + 15_000;
    while (!existsSync(file) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.ok(existsSync(file), "worker wrote the fixture");
  }
  for (const scope of [undefined, ["*.md"]]) {
    const root = join(scratch, scope ? "scoped" : "unscoped");
    await mkdir(root);
    const releaseFile = join(root, ".agentdeck/state", "continue");
    await mkdir(join(root, ".agentdeck/state"), { recursive: true });
    await writeFile(join(root, "manual-delete.md"), "baseline");
    await writeFile(join(root, "manual-edit.md"), "initial");
    const task = delegateTask({ projectRoot: hub, sourceRoot: root, agent: "fake", prompt: "direct", permission: "workspace-write", scope,
      env: { AGENTDECK_AGENTS_CONFIG: config, FAKE_EDIT_PATH: "worker-result.md,.agentdeck/state/internal",
        FAKE_REPORT_WRITES: "1", FAKE_EDIT_FIRST: "1", FAKE_WAIT_FOR_FILE: releaseFile } });
    tasks.push(task.id);
    await waitForEdit(join(root, "worker-result.md"));
    await writeFile(join(root, "manual-create.md"), "created by hand");
    await writeFile(join(root, "manual-edit.md"), "edited by hand");
    await rm(join(root, "manual-delete.md"));
    await writeFile(join(root, "outside.txt"), "outside the scoped run");
    // In the scoped run, the worker must release its reservation before a peer can claim this path.
    if (scope) assert.equal(releaseClaims({ agent: task.agent, taskId: task.id, projectRoot: hub }), 1);
    const peer = {
      agent: "other-session", sessionId: "independent-chat", sourceRoot: root,
      projectRoot: hub, paths: ["peer-result.md"], trivial: true,
    };
    assert.equal(claimPaths({ ...peer, intent: "independent delivery" }).length, 1);
    await writeFile(join(root, "peer-result.md"), "another chat's output");
    assert.equal(releaseClaims(peer), 1);
    assert.equal(getTask(task.id, hub).status, "running");
    assert.equal(listActiveClaims(hub).some(claim => claim.path === "peer-result.md"), false);
    await writeFile(releaseFile, "");
    const { task: finished } = await waitForTask(task.id, 30_000, hub);
    assert.equal(finished.status, "completed", finished.error ?? "worker failed");
    assert.deepEqual(finished.changedFiles, ["worker-result.md"]);
    const pending = ["manual-create.md", "manual-delete.md", "manual-edit.md", ...(scope ? [] : ["outside.txt"])];
    const notices = listTaskNotices(task.id, hub).filter(notice => notice.kind === "unattributed_files");
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.message.includes(JSON.stringify(pending)), notices[0]!.message);
    assert.equal(finished.projectName, undefined);
    assert.match(finished.result ?? "", /directly in the requested project directory/);
  }
  const root = join(scratch, "interrupted");
  await mkdir(root);
  const pending = delegateTask({ projectRoot: hub, sourceRoot: root, agent: "fake", prompt: "interrupt", permission: "workspace-write",
    env: { AGENTDECK_AGENTS_CONFIG: config, FAKE_EDIT_FIRST: "1", FAKE_AGENT_DELAY_MS: "8000", FAKE_EDIT_PATH: "partial.md" } });
  tasks.push(pending.id);
  await waitForEdit(join(root, "partial.md"));
  const own = { agent: pending.agent, taskId: pending.id, projectRoot: hub };
  claimPaths({ ...own, paths: ["active.md", "released.md"], intent: "Write two worker files" });
  await writeFile(join(root, "active.md"), "active lease");
  await writeFile(join(root, "released.md"), "released lease");
  assert.equal(releaseClaims({ ...own, paths: ["released.md"] }), 1);
  assert.deepEqual(cancelTask(pending.id, hub).changedFiles, ["active.md", "released.md"]);
  assert.ok(listTaskNotices(pending.id, hub).some(notice =>
    notice.kind === "unattributed_files" && notice.message.includes('["partial.md"]')));
});

test("cross-workspace claims allow identical relative paths across disjoint repos and block ancestor overlaps", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-claims-split-"));
  const hub = join(scratch, "hub");
  const repoA = join(scratch, "repoA");
  const repoB = join(scratch, "repoB");
  const nestedInA = join(repoA, "packages", "core");
  await Promise.all([
    mkdir(hub, { recursive: true }),
    mkdir(nestedInA, { recursive: true }),
    mkdir(repoB, { recursive: true }),
  ]);

  try {
    await mkdir(join(hub, "其他任务"), { recursive: true });
    await writeFile(join(hub, "其他任务", "ad-ra01_RepoA.md"), `---\ncode: "ad-ra01"\nstatus: "in_progress"\n---\n`);
    await writeFile(join(hub, "其他任务", "ad-rb01_RepoB.md"), `---\ncode: "ad-rb01"\nstatus: "in_progress"\n---\n`);
    await writeFile(join(hub, "其他任务", "ad-ra02_NestedA.md"), `---\ncode: "ad-ra02"\nstatus: "in_progress"\n---\n`);
    claimPaths({
      agent: "codex",
      taskRef: "ad-ra01",
      projectRoot: hub,
      sourceRoot: repoA,
      paths: ["packages/core/index.ts"],
      intent: "edit repoA core index",
    });

    // Disjoint repoB can claim the exact same relative path concurrently.
    const repoBClaims = claimPaths({
      agent: "claude",
      taskRef: "ad-rb01",
      projectRoot: hub,
      sourceRoot: repoB,
      paths: ["packages/core/index.ts"],
      intent: "edit repoB core index",
    });
    assert.equal(repoBClaims.length, 1);

    // A nested child root inside repoA targeting the same physical file must still conflict.
    assert.throws(
      () =>
        claimPaths({
          agent: "antigravity",
          taskRef: "ad-ra02",
          projectRoot: hub,
          sourceRoot: nestedInA,
          paths: ["index.ts"],
          intent: "conflicting nested edit",
        }),
      /Claim refused/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("explicit registered workspaces and project hints classify read-only tasks without writes", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-project-routing-"));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const parent = join(scratch, "Projects");
  const ex = join(parent, "Example Project");
  const lab = join(scratch, "Courses", "SignalsLab");
  const hub = join(scratch, "hub");
  await Promise.all([mkdir(ex, { recursive: true }), mkdir(lab, { recursive: true }), mkdir(hub)]);
  const routes = {
    projectParent: parent,
    roots: { "信号与系统实验": lab, EX: ex },
    aliases: { EX: "Example Project" },
    codes: { "Example Project": "ex", "信号与系统实验": "sig" },
  };

  // An explicitly registered workspace root classifies even when the task only reads.
  assert.deepEqual(classifyProject(lab, routes), {
    project: "信号与系统实验", source: "registered-workspace", explicit: true,
  });
  // A bare workspace name, alias, or short code is explicit without being a path.
  assert.equal(candidateProject("EX", routes), "Example Project");
  assert.equal(candidateProject("sig", routes), "信号与系统实验");
  // An explicit project hint (delegate "project") wins and normalizes aliases/codes.
  assert.equal(candidateProject(hub, routes, undefined, { project: "ex" }), "Example Project");
  assert.equal(candidateProject(join(parent, "Unregistered"), routes, undefined, { project: "EX" }), "Example Project");
  assert.deepEqual(classifyProject(hub, routes, undefined, { project: "信号与系统实验" }), {
    project: "信号与系统实验", source: "explicit-project", explicit: true,
  });
  // Alias-named roots normalize to the canonical 项目/<project>/ folder name.
  assert.equal(candidateProject(ex, { ...routes, roots: { EX: ex } }), "Example Project");
  // projectParent inference still works, but is only a candidate until a delivery proves it.
  assert.deepEqual(classifyProject(ex, { projectParent: parent, roots: {}, aliases: {}, codes: {} }), {
    project: "Example Project", source: "project-parent", explicit: false,
  });
  // Hub paths and unknown hints never invent a project.
  assert.equal(candidateProject(hub, routes), null);
  assert.equal(candidateProject(hub, routes, undefined, { project: "Unknown Project" }), null);
});

test("split-mode claim guard verifies claims in AGENTDECK_HUB_ROOT and normalizes against AGENTDECK_WORKSPACE_ROOT", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-hook-split-"));
  const hub = join(scratch, "hub");
  const target = join(scratch, "target");
  const subdir = join(target, "src");
  await Promise.all([
    mkdir(hub, { recursive: true }),
    mkdir(subdir, { recursive: true }),
  ]);

  try {
    await mkdir(join(hub, "其他任务"), { recursive: true });
    await writeFile(join(hub, "其他任务", "ad-sp01_Split.md"), `---\ncode: "ad-sp01"\nstatus: "in_progress"\n---\n`);
    installClaudeClaimHook(target);
    claimPaths({
      agent: "claude",
      taskRef: "ad-sp01",
      projectRoot: hub,
      sourceRoot: target,
      paths: ["src/model.py"],
      intent: "update model",
    });

    const hookScript = join(target, ".claude", "hooks", "agentdeck-claim-guard.mjs");
    // A host Claude/Codex session id must not leak into the hook's owner key,
    // otherwise agent-level claims made without a session never match.
    const hookEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AGENTDECK_AGENT: "claude",
      AGENTDECK_HUB_ROOT: hub,
      AGENTDECK_WORKSPACE_ROOT: target,
    };
    for (const key of ["CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "CODEX_THREAD_ID"]) {
      delete hookEnv[key];
    }
    const runHook = (filePath: string, cwd: string) =>
      spawnSync(process.execPath, [hookScript], {
        cwd,
        input: JSON.stringify({ cwd, tool_input: { file_path: filePath } }),
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        env: hookEnv,
      });

    // Subdirectory cwd editing "model.py" resolves to "src/model.py" relative to workspaceRoot.
    const allowed = runHook("model.py", subdir);
    assert.equal(allowed.status, 0, allowed.stderr);

    const blocked = runHook("other.py", subdir);
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /src\/other\.py/);
    installClaudeMcpConfig(target, { command: process.execPath, args: [] }, {
      AGENTDECK_HUB_ROOT: hub, AGENTDECK_WORKSPACE_ROOT: target
    });
    claimPaths({ agent: "claude", sessionId: "owner-session", taskRef: "ad-sp01", projectRoot: hub, sourceRoot: target, paths: ["src/chat.md"], intent: "interactive edit" });
    const nativeHook = (session: string) => spawnSync(process.execPath, [hookScript], {
      cwd: subdir, encoding: "utf8", env: getDefaultEnvironment(), shell: false, windowsHide: true,
      input: JSON.stringify({ session_id: session, cwd: subdir, tool_input: { file_path: "chat.md" } }),
    });
    assert.equal(nativeHook("owner-session").status, 0);
    assert.equal(nativeHook("second-session").status, 2);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("split-mode worktrees create and finalize branches in external sourceRoot while keeping Hub clean", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-wt-split-"));
  const hub = join(scratch, "hub");
  const repo = join(scratch, "repo");
  await Promise.all([
    mkdir(hub, { recursive: true }),
    mkdir(repo, { recursive: true }),
  ]);

  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return result.stdout.trim();
    };
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "# repo\n", "utf8");
    git("add", "README.md");
    git("commit", "-m", "initial");

    const ws = createTaskWorkspace({
      projectRoot: hub,
      sourceRoot: repo,
      taskId: "task-split-wt",
    });
    assert.ok(ws.worktreePath, "should create a worktree in external Git repo");
    assert.equal(ws.branchName, "agentdeck/task-split-wt");

    await writeFile(join(ws.worktreePath!, "README.md"), "# updated\n", "utf8");
    const finalized = finalizeTaskWorkspace({
      projectRoot: hub,
      sourceRoot: repo,
      taskId: "task-split-wt",
      worktreePath: ws.worktreePath,
      baseCommit: ws.baseCommit,
    });
    assert.equal(finalized.cleanedUp, true);
    assert.deepEqual(finalized.changedFiles, ["README.md"]);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("split-mode setup and MCP server keep target workspace free of agentdeck.db and stage commands to Obsidian", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agentdeck-mcp-split-"));
  const hub = join(scratch, "hub");
  const target = join(scratch, "target");
  await Promise.all([
    mkdir(hub, { recursive: true }),
    mkdir(target, { recursive: true }),
  ]);

  const fakeBin = join(scratch, "bin");
  await mkdir(fakeBin, { recursive: true });
  if (process.platform === "win32") {
    await writeFile(join(fakeBin, "claude.cmd"), "@echo off\r\n", "utf8");
  }

  let client: Client | undefined;
  try {
    const setupReport = setupProject({
      projectRoot: hub,
      targetWorkspace: target,
      env: { ...process.env, PATH: fakeBin },
      global: false,
      homeDir: join(scratch, "home"),
    });
    assert.match(setupReport.lines.join("\n"), /Split workspace bound/);
    const mcpJson = JSON.parse(await readFile(join(target, ".mcp.json"), "utf8"));
    assert.equal(mcpJson.mcpServers.agentdeck.env.AGENTDECK_HUB_ROOT, resolve(hub));
    assert.equal(mcpJson.mcpServers.agentdeck.env.AGENTDECK_WORKSPACE_ROOT, resolve(target));
    assert.equal(existsSync(join(target, ".agentdeck/state", "agentdeck.db")), false);
    for (const instruction of ["AGENTS.md", "CLAUDE.md"]) {
      const content = await readFile(join(target, instruction), "utf8");
      assert.match(content, /\.agentdeck\/AGENTDECK-WORKFLOW\.md/);
      assert.match(content, /Explicit human instructions take precedence/);
    }

    client = new Client({ name: "agentdeck-split-test", version: "0.1.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...tsxArgs, serverPath],
        cwd: target,
        env: {
          ...getDefaultEnvironment(),
          AGENTDECK_AGENT: "codex",
          AGENTDECK_HUB_ROOT: hub,
          AGENTDECK_WORKSPACE_ROOT: target,
          AGENTDECK_OBSIDIAN_DIR: hub,
        },
      }),
    );

    const mapResult = await client.callTool({ name: "context_map", arguments: {} });
    assert.match((mapResult.content as Array<{ text: string }>)[0]!.text, /Deck Core context map/);
    assert.equal(
      existsSync(join(target, ".agentdeck/state", "agentdeck.db")),
      false,
      "context_map in split mode must never create a second agentdeck.db in target workspace",
    );

    // Stage and update a command bound to a task via CLI/MCP.
    const { delegateTask } = await import("../../src/core/tasks.js");
    // Create a paused/terminal task record without spawning a real CLI.
    const { openDatabase } = await import("../../src/core/database.js");
    const db = openDatabase(hub);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, agent, prompt, status, depth, task_file, log_path, source_root, project_name, title, created_at, updated_at)
       VALUES (?, 'codex', 'verify split mode', 'completed', 1, ?, ?, ?, 'EX', '拆分实测', ?, ?)`,
    ).run(
      "task-split-1",
      join(hub, ".agentdeck/state", "tasks", "task-split-1.md"),
      join(hub, ".agentdeck/state", "tasks", "task-split-1.log"),
      target,
      now,
      now,
    );
    db.close();
    assert.equal(typeof delegateTask, "function");

    const staged = await client.callTool({
      name: "stage_command",
      arguments: {
        taskId: "task-split-1",
        command: "python train.py --epochs 1",
        purpose: "dry run check",
        prerequisites: ["dataset ready"],
      },
    });
    const stagedRecord = JSON.parse((staged.content as Array<{ text: string }>)[0]!.text) as {
      id: string;
      revision: number;
      cwd: string;
      status: string;
    };
    assert.equal(stagedRecord.status, "staged");
    assert.equal(resolve(stagedRecord.cwd), resolve(target));

    const updated = await client.callTool({
      name: "update_command",
      arguments: {
        id: stagedRecord.id,
        revision: stagedRecord.revision,
        status: "submitted",
        refId: "ext:job-42",
      },
    });
    const updatedRecord = JSON.parse((updated.content as Array<{ text: string }>)[0]!.text) as {
      status: string;
      refId: string;
    };
    assert.equal(updatedRecord.status, "submitted");
    assert.equal(updatedRecord.refId, "ext:job-42");

    // A staged command and a project hint do not constitute a file delivery.
    assert.equal(existsSync(join(hub, "其他任务")), true);
    assert.equal(existsSync(join(hub, "项目", "EX")), false);
  } finally {
    await client?.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
