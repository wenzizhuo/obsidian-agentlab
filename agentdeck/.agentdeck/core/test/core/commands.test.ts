import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runCommandCli } from "../../src/cli/command-cli.js";
import { listCommands, stageCommand, updateCommand } from "../../src/core/commands.js";
import { openDatabase } from "../../src/core/database.js";
import { registerCommandTools } from "../../src/mcp/command-tools.js";

async function makeProject(t: TestContext): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-commands-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const database = openDatabase(projectRoot);
  try {
    const addTask = database.prepare(`
      INSERT INTO tasks (id, agent, prompt, status, source_root, task_file, log_path, created_at, updated_at)
      VALUES (?, 'codex', 'Task goal', 'running', ?, 'task.md', 'run.log', 'now', 'now')
    `);
    addTask.run("task-one", join(projectRoot, "source"));
    addTask.run("task-two", null);
  } finally {
    database.close();
  }
  return projectRoot;
}

test("stages literal commands and deduplicates request IDs within each task", async (t) => {
  const projectRoot = await makeProject(t);
  const marker = join(projectRoot, "executed");
  const payload = {
    taskId: "task-one",
    requestId: "request",
    command: `  node -e 'require("node:fs").writeFileSync(process.argv[1], "ran")' "${marker}"\n`,
    purpose: "Record a command for the operator",
    env: { Z: "last", A: "first" },
    prerequisites: ["Wait for the operator"],
  };
  const record = stageCommand(payload, projectRoot);
  assert.equal(record.status, "staged");
  assert.equal(record.command, payload.command);
  assert.equal(record.cwd, join(projectRoot, "source"));
  assert.equal(record.revision, 0);
  assert.deepEqual(stageCommand({ ...payload, env: { A: "first", Z: "last" } }, projectRoot), record);
  assert.throws(() => stageCommand({ ...payload, prerequisites: [] }, projectRoot), /conflicts/);
  const other = stageCommand({ ...payload, taskId: "task-two" }, projectRoot);
  assert.equal(other.cwd, projectRoot);
  assert.notEqual(other.id, record.id);
  assert.notEqual(stageCommand({ ...payload, requestId: undefined }, projectRoot).id, record.id);
  assert.throws(() => stageCommand({ ...payload, command: "  " }, projectRoot), /blank/);
  assert.throws(() => stageCommand({ ...payload, purpose: "" }, projectRoot), /blank/);
  assert.throws(() => stageCommand({ ...payload, taskId: "missing" }, projectRoot), /Unknown task/);
  assert.equal(existsSync(marker), false);
});

test("validates status metadata and rejects stale updates by revision", async (t) => {
  const projectRoot = await makeProject(t);
  const input = { taskId: "task-one", command: "describe an external job", purpose: "Collect its result" };
  const staged = stageCommand(input, projectRoot);
  for (const status of ["submitted", "running", "completed", "failed", "cancelled"] as const) {
    assert.throws(() => updateCommand(staged.id, { revision: 0, status }, projectRoot), /requires refId/);
  }
  const submitted = updateCommand(staged.id, {
    revision: 0, status: "submitted", refId: "external-7",
  }, projectRoot);
  assert.equal(submitted.revision, 1);
  assert.throws(() => updateCommand(staged.id, { revision: 0, status: "running" }, projectRoot), /revision conflict/);
  const running = updateCommand(staged.id, { revision: 1, status: "running" }, projectRoot);
  assert.equal(running.refId, "external-7");
  assert.deepEqual(listCommands({ taskId: input.taskId, status: "running", refId: "external-7" }, projectRoot), [running]);
  assert.deepEqual(listCommands({ taskId: input.taskId, status: "staged", refId: "external-7" }, projectRoot), []);
  assert.throws(() => updateCommand(staged.id, {
    revision: 2, status: "completed", refId: "unrelated-job",
  }, projectRoot), /refId conflict/);
  const failed = updateCommand(staged.id, {
    revision: 2, status: "failed", refId: null, resultSummary: "External submission rejected.",
  }, projectRoot);
  assert.equal(failed.refId, undefined);
  assert.equal(failed.resultSummary, "External submission rejected.");
  assert.throws(() => updateCommand(staged.id, { revision: 3, resultSummary: null }, projectRoot), /requires refId or resultSummary/);
});

test("MCP task workers can stage and update commands for their own task", async (t) => {
  const projectRoot = await makeProject(t);
  const other = stageCommand({ taskId: "task-two", command: "external job", purpose: "Other task" }, projectRoot);
  const changes: string[] = [];
  const server = new McpServer({ name: "test-server", version: "1.0.0" });
  registerCommandTools(server, {
    projectRoot, workspaceRoot: join(projectRoot, "worktree"), currentTaskId: "task-one",
    onChanged: (id) => changes.push(id),
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const payload = { command: "external job", purpose: "Own task" };
  assert.equal((await call("stage_command", { ...payload, taskId: "task-two" })).isError, true);
  assert.equal((await call("update_command", { id: other.id, revision: 0, status: "running", refId: "external" })).isError, true);
  assert.equal((await call("stage_command", payload)).isError, undefined);
  const [own] = listCommands({ taskId: "task-one" }, projectRoot);
  assert.equal(own.cwd, join(projectRoot, "source"));
  const update = await call("update_command", { id: own.id, revision: 0, status: "running", refId: "external" });
  assert.equal(update.isError, undefined);
  assert.deepEqual(changes, ["task-one", "task-one"]);
  const listed = await call("list_commands", { status: "running" });
  assert.match(JSON.stringify(listed), new RegExp(own.id));
  assert.equal(listCommands({ taskId: "task-two" }, projectRoot)[0].revision, 0);
});

test("command CLI stages and updates JSON files and filters its listing", async (t) => {
  const projectRoot = await makeProject(t);
  const path = join(projectRoot, "command.json");
  const log = t.mock.method(console, "log", () => {});
  const changes: string[] = [];
  const options = { projectRoot, onChanged: (id: string) => changes.push(id) };
  await writeFile(path, "\uFEFF" + JSON.stringify({ command: "external job", purpose: "CLI task" }));
  await runCommandCli(["stage", "--task", "task-one", "--file", path], options);
  const record = JSON.parse(log.mock.calls.at(-1)!.arguments[0]);

  await writeFile(path, JSON.stringify({ revision: record.revision, status: "submitted", refId: "cli-ref" }));
  await runCommandCli(["update", record.id, "--file", path], options);
  await runCommandCli(["list", "--task", "task-one", "--status", "submitted", "--ref", "cli-ref", "--json"], options);
  assert.deepEqual(JSON.parse(log.mock.calls.at(-1)!.arguments[0]).map(({ id }: { id: string }) => id), [record.id]);
  assert.deepEqual(changes, ["task-one", "task-one"]);
});
