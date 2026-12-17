import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { installAgentInstructions } from "../../src/core/instructions.js";
import { loadRemoteMcpConfig } from "../../src/mcp/remote-config.js";
import { hashSecretScrypt } from "../../src/mcp/remote-oauth.js";
import { listVirtualDocsEntries, resolveVirtualDocFile } from "../../src/mcp/remote-security.js";
import { registerRemoteReadOnlyTools } from "../../src/mcp/remote-tools.js";

const coreRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const bin = join(coreRoot, "bin/agentdeck.mjs");
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8").replaceAll("\r\n", "\n");
const skillPath = ".agentdeck/SKILL.md";
const workflowPath = ".agentdeck/AGENTDECK-WORKFLOW.md";
const dispatchPath = ".agentdeck/SUBAGENT-DISPATCH.md";
const skill = read(skillPath);
const workflow = read(workflowPath);
const toolsApi = read(".agentdeck/state/context/api.md");

async function listTools(client: Client) {
  const tools = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools({ cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return new Map(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()]));
}

function toolRows(heading: string): Map<string, string> {
  const section = toolsApi.split(`## ${heading}\n`)[1]?.split(/^## /m)[0];
  assert.ok(section, `Missing MCP inventory: ${heading}`);
  const rows = new Map<string, string>();
  for (const row of section.matchAll(/^\| `([^`]+)` \|\s*([^|\n]+)\|/gm)) {
    assert.ok(!rows.has(row[1]!), `Duplicate tool in ${heading}: ${row[1]}`);
    rows.set(row[1]!, row[2]!.trim());
  }
  return rows;
}

test("api.md lists every local MCP tool and no phantom tools", async () => {
  const client = new Client({ name: "docs-sync", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp"],
      cwd: repoRoot,
    }));
    const tools = await listTools(client);
    assert.deepEqual([...toolRows("Local MCP tools").keys()].sort(), [...tools.keys()].sort());
    assert.deepEqual(tools.get("stage_command"), [
      "command", "cwd", "env", "prerequisites", "purpose", "requestId", "taskId",
    ]);
  } finally {
    await client.close();
  }
});

test("api.md lists every Remote MCP tool at its registered scope and no phantom tools", async () => {
  const docs = toolRows("Remote MCP tools");
  const fixtureHash = hashSecretScrypt("docs-sync fixture");
  for (const mode of ["readonly", "review", "brain", "orchestrate"] as const) {
    const client = new Client({ name: "docs-sync", version: "1" });
    const server = new McpServer({ name: "agentdeck", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const config = loadRemoteMcpConfig({
      auth: "oauth2",
      configPath: join(coreRoot, "package.json"),
      mode,
      projectRoot: repoRoot,
      remoteTargetsPath: join(coreRoot, "../state/remote-targets.example.json"),
      adminPasswordHash: fixtureHash,
      oauthClients: [{
        clientId: "docs-sync",
        clientSecretHash: fixtureHash,
        agentId: "docs-sync",
        scopes: [mode],
        redirectUris: ["https://example.com/callback"],
      }],
    });
    registerRemoteReadOnlyTools(server, config);
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const tools = await listTools(client);
      const scopes = mode === "readonly"
        ? ["readonly"]
        : mode === "review"
          ? ["readonly", "review"]
          : mode === "brain"
            ? ["readonly", "review", "brain"]
            : ["readonly", "review", "brain", "orchestrate"];
      const expected = [...docs].filter(([, scope]) => scopes.includes(scope)).map(([name]) => name);
      assert.deepEqual([...tools.keys()].sort(), expected.sort(), mode);
      assert.deepEqual(tools.get("read_task_card"), ["include_details", "max_lines", "recent_rounds", "ref", "start_line", "view"]);
      assert.deepEqual(tools.get("read_workstate_snapshot"), ["agent", "include_python_cards", "include_recent_closed", "max_items", "project", "recent_hours", "status"]);
      if (mode !== "readonly") {
        assert.ok(tools.get("handoff_to_local")?.includes("suggested_scope"));
        assert.ok(tools.get("handoff_to_local")?.includes("target_agent"));
        assert.ok(tools.get("upsert_plan_card")?.includes("derived_from"));
        assert.ok(tools.get("upsert_plan_card")?.includes("depends_on"));
        for (const name of ["upsert_plan_card", "append_review_note"]) {
          for (const param of ["attachment_title", "attachment_body", "attachment_lang"]) {
            assert.ok(tools.get(name)?.includes(param), `${name} must expose ${param}`);
          }
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  }
  for (const [name, scope] of docs) {
    assert.ok(["readonly", "review", "brain", "orchestrate"].includes(scope), `${name}: invalid scope ${scope}`);
  }
});

test("AgentDeck-Docs exposes all five tracked documents on a fresh clone", () => {
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[homeKey];
  // A file cannot contain a user-home override, so this is independent of the host installation.
  process.env[homeKey] = join(repoRoot, skillPath);
  try {
    const options = { projectRoot: repoRoot };
    const paths = listVirtualDocsEntries(options).entries.map(entry => entry.path);
    assert.deepEqual(paths, ["AGENTS.md", "CLAUDE.md", workflowPath, dispatchPath, "SKILL.md"]);
    for (const path of paths) {
      assert.equal(resolveVirtualDocFile(path, options).realTarget,
        realpathSync(join(repoRoot, path === "SKILL.md" ? skillPath : path)));
    }
  } finally {
    if (previous === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previous;
  }
});

test("tracked instructions match the installed block and respect byte budgets", () => {
  const root = mkdtempSync(join(tmpdir(), "agentdeck-docs-"));
  try {
    if (existsSync(join(repoRoot, "Other Tasks"))) mkdirSync(join(root, "Other Tasks"));
    installAgentInstructions(root);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const tracked = read(name);
      assert.ok(readFileSync(join(repoRoot, name)).byteLength <= 2048, name);
      assert.equal(tracked, readFileSync(join(root, name), "utf8"), name);
    }
    assert.ok(readFileSync(join(repoRoot, skillPath)).byteLength <= 3584, skillPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function flags(text: string): Set<string> {
  return new Set(text.match(/--[a-z][a-z-]*/g) ?? []);
}

function verifyCommands(
  invocations: string[],
  help: Map<string, string>,
  required: Record<string, string[]>,
): void {
  const documented = new Map<string, Set<string>>();
  for (const invocation of invocations) {
    const route = [...help.keys()].sort((a, b) => b.length - a.length)
      .find(key => invocation === key || invocation.startsWith(key + " "));
    assert.ok(route, `Unknown documented CLI command: ${invocation}`);
    const available = flags(help.get(route)!);
    const seen = documented.get(route) ?? new Set();
    for (const flag of flags(invocation)) {
      assert.ok(available.has(flag), `${route} does not support ${flag}`);
      seen.add(flag);
    }
    documented.set(route, seen);
  }
  for (const [route, requiredFlags] of Object.entries(required)) {
    assert.ok(documented.has(route), `Missing documented CLI command: ${route}`);
    for (const flag of requiredFlags) {
      assert.ok(documented.get(route)?.has(flag), `Missing documented flag: ${route} ${flag}`);
    }
  }
}

test("the daily playbook and workflow agree with the Node and Python CLI help", () => {
  const help = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8", windowsHide: true });
  const nodeRoutes = new Map<string, string>();
  for (const line of help.matchAll(/^  agentdeck ((?:(?:tasks|workbench|project) )?[a-z-]+)(?: |$)(.*)$/gm)) {
    nodeRoutes.set(line[1]!, line[2]!);
  }
  const stage = spawnSync(process.execPath, [bin, "command", "stage"], { encoding: "utf8", windowsHide: true });
  assert.match(help, /agentdeck command <[^>]*\bstage\b[^>]*>/);
  assert.match(stage.stderr, /Usage: command stage\b/);
  nodeRoutes.delete("command");
  nodeRoutes.set("command stage", stage.stderr);
  const nodeInvocations = (doc: string) => [
    ...[...doc.matchAll(/`(?:deck|agentdeck) ([^`]+)`/g)].map(match => match[1]!),
    ...[...doc.matchAll(/^(?:deck|agentdeck) (.+)$/gm)].map(match => match[1]!),
  ];
  const nodeRequired = {
    init: ["--lang"], agents: ["--agent"], "tasks status": [], "tasks delegate": ["--scope"],
    "tasks reassign": [], "tasks rebuild-notes": ["--task"], "command stage": ["--task", "--file"],
    "audit-untracked": [], "audit-privacy": ["--scope"], rollback: ["--dry-run"],
    telemetry: [], "project init": ["--code", "--workspace", "--goal"], "workbench refresh": [],
  };
  verifyCommands(nodeInvocations(skill), nodeRoutes, nodeRequired);
  verifyCommands(nodeInvocations(workflow), nodeRoutes, {
    init: ["--lang"], agents: [], "command stage": ["--task", "--file"],
    "audit-untracked": [], "audit-privacy": ["--scope"], rollback: ["--round", "--dry-run", "--apply", "--prune-new"],
    telemetry: [], "project init": ["--code", "--workspace", "--goal"], "workbench refresh": [],
  });
  assert.match(help, /init \[--lang <en\|zh>\]/);
  assert.match(skill, /deck init --lang en/);
  assert.match(skill, /deck init --lang zh/);

  const python = process.env.PYTHON || "python";
  const pythonArgs = ["-B", "-X", "utf8", ".agentdeck/agent_dispatch.py"];
  const pythonHelp = (...args: string[]) => execFileSync(python, [...pythonArgs, ...args, "--help"], {
    cwd: repoRoot, encoding: "utf8", windowsHide: true,
  });
  const pythonRoutes = pythonHelp().match(/\{([a-z,-]+)\}/)?.[1]?.split(",") ?? [];
  const pythonInvocations = (doc: string) =>
    [...doc.matchAll(/(?:agent_dispatch\.py |^\| `)([a-z]+ [^\n`|]*)/gm)].map(match => match[1]!);
  const skillPython = pythonInvocations(skill.split("## Python card and dispatch CLI")[1]!.split("## Day-to-day operation")[0]!);
  const workflowPython = pythonInvocations(workflow).filter(invocation => !invocation.includes(" | "));
  const pythonRequired = {
    init: ["--workspace", "--title", "--status"], handoff: ["--task-dir", "--status"],
    subagent: ["--task-dir", "--child-task-id"], stage: ["--task-dir", "--command", "--purpose"],
    list: ["--status"], status: ["--task-dir"],
  };
  const relevantRoutes = new Map<string, string>();
  for (const name of Object.keys(pythonRequired)) {
    assert.ok(pythonRoutes.includes(name), `Python CLI no longer exposes ${name}`);
    relevantRoutes.set(name, pythonHelp(name));
  }
  verifyCommands(skillPython, relevantRoutes, pythonRequired);
  verifyCommands(workflowPython, relevantRoutes, { init: pythonRequired.init, handoff: pythonRequired.handoff, stage: pythonRequired.stage });
  for (const doc of [skill, workflow, read(dispatchPath), toolsApi]) {
    assert.doesNotMatch(doc, /\b(?:deck|agentdeck)\s+(?:handoff|stage)\b/);
  }
});

test("the workflow documents exactly the preflight error and warning codes", () => {
  const code = /\b(?:ERR|WARN)_[A-Z_]+\b/g;
  const recorded = new Set(workflow.match(code));
  const implementation = new Set(read(".agentdeck/core/src/core/preflight.ts").match(code));
  assert.deepEqual(recorded, implementation);
  assert.equal([...recorded].filter(name => name.startsWith("ERR_")).length, 10);
  assert.equal([...recorded].filter(name => name.startsWith("WARN_")).length, 4);
});

test("tracked agent instructions and public docs stay model-neutral and free of private identifiers", () => {
  const forbidden = /\b(?:gpt-\d[\w.-]*|gemini[- .]+\d[\w.-]*|gemini\s+(?:flash|pro)|deepseek(?:-[\w.]+)?|kimi(?:-[\w.]+)?|claude-(?:sonnet|opus|haiku)[\w.-]*|haiku|sonnet|opus|luna|sol|astra|sharelane|agenthub|[a]aamydata|[v]dm quantization|[a]d-dq|[a]h-dk)\b/i;
  const docs = [
    "AGENTS.md", "CLAUDE.md", skillPath, workflowPath, dispatchPath,
    ".agentdeck/core/AGENTS.md", ".agentdeck/core/CLAUDE.md", ".agentdeck/core/README.md",
    ".agentdeck/core/src/core/instructions.ts",
  ];
  for (const dir of [".agentdeck/state/context", ".agentdeck/core/docs"]) {
    docs.push(...readdirSync(join(repoRoot, dir), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(?:md|txt)$/i.test(entry.name))
      .map(entry => relative(repoRoot, join(entry.parentPath, entry.name))));
  }
  // The authoring vault has no landing pages. Run the same strict gate against
  // an explicitly supplied distribution, or against this checkout by default.
  const distribution = process.env.DECK_PUBLIC_DOCS_ROOT || repoRoot;
  for (const name of ["README.md", "README_zh.md", "CONTRIBUTING.md"]) {
    assert.doesNotMatch(readFileSync(join(distribution, name), "utf8"), forbidden, name);
  }
  for (const path of docs) {
    assert.doesNotMatch(read(path), forbidden, path);
  }
});
