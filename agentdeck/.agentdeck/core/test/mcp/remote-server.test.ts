import { stageCommand } from "../../src/core/commands.js";
import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openDatabase } from "../../src/core/database.js";
import { loadRemoteMcpConfig } from "../../src/mcp/remote-config.js";
import {
  isPathWithinRoot,
  isSensitiveRelativePath,
  listRegisteredWorkspaces,
  resolveAllowedWorkspace,
  resolveDefaultAgentDeckSkillPath,
} from "../../src/mcp/remote-security.js";
import {
  redactRemotePathname,
  startRemoteMcpServer,
  type RunningRemoteMcpServer,
} from "../../src/mcp/remote-server.js";

const TEST_SECRET = "test-remote-secret-9f8e7d6c5b4a3210";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function parseRpcPayload(raw: string, contentType: string | null): JsonRpcResponse {
  if (contentType?.includes("text/event-stream")) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    assert.ok(dataLines.length > 0, `Expected SSE data line, got: ${raw}`);
    return JSON.parse(dataLines[dataLines.length - 1]!) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

async function rpcCall(
  baseUrl: string,
  secret: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse }> {
  const response = await fetch(`${baseUrl}/mcp/${secret}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const raw = await response.text();
  const body = parseRpcPayload(raw, response.headers.get("content-type"));
  return { status: response.status, headers: response.headers, body };
}

async function callTool(
  baseUrl: string,
  secret: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const { status, body } = await rpcCall(baseUrl, secret, "tools/call", { name, arguments: args }, 2);
  assert.equal(status, 200);
  assert.ok(body.result, `Expected tool result, got error: ${JSON.stringify(body.error)}`);
  const content = body.result.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(content) && content.length > 0);
  return {
    isError: Boolean(body.result.isError),
    text: content[0]!.text,
  };
}

describe("Deck Core Remote MCP (Phase 1 read-only)", () => {
  let rootDir: string;
  let hubDir: string;
  let projectsParent: string;
  let exampleDir: string;
  let dqSiblingDir: string;
  let outsideDir: string;
  let routingFile: string;
  let server: RunningRemoteMcpServer;
  const capturedLogs: string[] = [];

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "agentdeck-remote-test-"));
    hubDir = join(rootDir, "AgentDeck");
    projectsParent = join(rootDir, "Projects");
    exampleDir = join(projectsParent, "Example Project");
    dqSiblingDir = join(projectsParent, "Example Project-secret");
    outsideDir = join(rootDir, "OutsideSecret");

    for (const dir of [
      join(hubDir, ".agentdeck/state", "context"),
      join(hubDir, ".agentdeck/state", "tasks"),
      join(hubDir, ".agentdeck", "raw", "by-id", "py-task-001"),
      join(hubDir, "项目", "Example Project"),
      join(hubDir, "其他任务"),
      join(exampleDir, "src"),
      join(exampleDir, "configs"),
      join(exampleDir, ".git"),
      join(exampleDir, "node_modules", "pkg"),
      join(exampleDir, "__pycache__"),
      join(exampleDir, "dist"),
      join(exampleDir, ".agentdeck/state", "context"),
      dqSiblingDir,
      outsideDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    // Seed project-routing.json (only Example Project under roots, NOT dqSiblingDir)
    routingFile = join(rootDir, "project-routing.json");
    writeFileSync(
      routingFile,
      JSON.stringify({
        projectParent: join(rootDir, "NonExistentParent"),
        roots: {
          "Example Project": exampleDir,
        },
        aliases: {
          EX: "Example Project",
        },
        codes: {
          "Example Project": "ex",
        },
      }),
      "utf8",
    );

    // Seed hub context MAP.md & architecture.md
    writeFileSync(join(hubDir, ".agentdeck/state", "context", "MAP.md"), "# Hub Context Map\n- architecture\n", "utf8");
    writeFileSync(
      join(hubDir, ".agentdeck/state", "context", "architecture.md"),
      "---\ntitle: Architecture\nread-when: Always\ncovers-files: []\nupdated-at: 2026-11-29T00:00:00Z\n---\n\n# Hub Arch\n",
      "utf8",
    );
    writeFileSync(
      join(exampleDir, ".agentdeck/state", "context", "MAP.md"),
      "# EX Project Map\n",
      "utf8",
    );

    // Seed Deck Core SQLite with one task
    const db = openDatabase(hubDir);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, task_file, log_path, caller_agent, project_name, title, mirror_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "task-11111111-1111-1111-1111-111111111111",
        "codex",
        "Verify quantization kernels",
        "running",
        ".agentdeck/state/tasks/task-11111111-1111-1111-1111-111111111111.md",
        ".agentdeck/state/tasks/task-11111111-1111-1111-1111-111111111111.log",
        "antigravity",
        "Example Project",
        "核查量化核函数",
        "项目/Example Project/ad-ex.1_核查量化核函数.md",
        "2026-11-29T07:00:00.000Z",
        "2026-11-29T07:30:00.000Z",
      );
    } finally {
      db.close();
    }

    // Seed Obsidian cards (1 Deck Core mirror + 1 Python card)
    writeFileSync(
      join(hubDir, "项目", "Example Project", "ad-ex.1_核查量化核函数.md"),
      [
        "---",
        "source: agentdeck",
        "code: ad-ex.1",
        "task_id: task-11111111-1111-1111-1111-111111111111",
        "title: 核查量化核函数",
        "project: Example Project",
        "status: running",
        "agent: codex",
        "updated_at: 2026-11-29T07:30:00.000Z",
        "---",
        "",
        "# 任务概览",
        "验证量化核函数精度与速度。",
        "",
        "<!-- ad:evidence -->",
        "> [!ad-reference]- 验证与证据（点击展开）",
        "> - 只读核查完成：量化核函数精度与速度均达标。",
        "<!-- /ad:evidence -->",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(hubDir, "其他任务", "ad-k7p2_单端调研任务.md"),
      [
        "---",
        "source: python",
        "code: ad-k7p2",
        "task_id: py-task-001",
        "title: 单端调研任务",
        "status: in_progress",
        "agent: antigravity",
        "updated_at: 2026-11-29T07:40:00.000Z",
        "---",
        "",
        "# 任务概览",
        "Python 单端卡片内容。",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(hubDir, "outside-note.md"), "# Not a task card\n", "utf8");

    // Seed evidence (.agentdeck/raw/by-id/py-task-001/ and .agentdeck/state/tasks/*.log)
    const rawLogFile = join(hubDir, ".agentdeck", "raw", "by-id", "py-task-001", "round-01_codex_run123.jsonl");
    writeFileSync(rawLogFile, "line1\nline2\nline3\n", "utf8");
    writeFileSync(
      join(hubDir, ".agentdeck", "raw", "by-id", "py-task-001", "round-01_codex_run123.run.json"),
      JSON.stringify({
        run_id: "run123",
        task_id: "py-task-001",
        round: 1,
        agent: "codex",
        sender: "antigravity",
        model: "gpt-6.2-sol",
        state: "completed",
        exit_code: 0,
        session_id: "sess-abc",
        started_at: "2026-11-29 15:00:00",
        finished_at: "2026-11-29 15:02:00",
        raw_log: rawLogFile,
        reply_preview: "Evidence verification passed.",
      }),
      "utf8",
    );
    writeFileSync(
      join(hubDir, ".agentdeck/state", "tasks", "task-11111111-1111-1111-1111-111111111111.log"),
      [
        "Deck Core run: codex",
        "Model: gpt-6.2-sol · high effort",
        "Started: 2026-11-29T07:00:00.000Z",
        "",
        '[stdout] {"type":"session","sessionId":"sess-abc"}',
        "log-line-1",
        "log-line-2",
        "",
        "Finished: 2026-11-29T07:30:00.000Z",
        "Exit code: 0",
      ].join("\n"),
      "utf8",
    );

    // Seed workspace files: normal ML files + sensitive files + ignored dirs + binary + long file
    writeFileSync(join(exampleDir, "src", "tokenizer.py"), "def tokenize(x):\n    return x.split()\n", "utf8");
    writeFileSync(join(exampleDir, "src", "token_merging.py"), "def merge_tokens(x):\n    return x\n", "utf8");
    writeFileSync(join(exampleDir, "configs", "token_merging.yaml"), "ratio: 0.5\nmethod: bipartite\n", "utf8");
    writeFileSync(
      join(exampleDir, "src", "long.txt"),
      Array.from({ length: 20 }, (_, i) => `row-${i + 1}`).join("\n"),
      "utf8",
    );
    writeFileSync(join(exampleDir, "src", "binary.bin"), Buffer.from([0x89, 0x50, 0x00, 0x4e, 0x47]));

    // Sensitive files inside exampleDir
    writeFileSync(join(exampleDir, ".env"), "API_KEY=super-secret\n", "utf8");
    writeFileSync(join(exampleDir, ".env.local"), "SECRET=123\n", "utf8");
    writeFileSync(join(exampleDir, "private.key"), "-----BEGIN " + "PRIVATE KEY-----\n", "utf8"); // agentdeck-privacy: allow secret-or-token
    writeFileSync(join(exampleDir, "cert.pem"), "-----BEGIN CERTIFICATE-----\n", "utf8");
    writeFileSync(join(exampleDir, "id_rsa"), "ssh-key\n", "utf8");
    writeFileSync(join(exampleDir, ".npmrc"), "//registry/:_authToken=abc\n", "utf8");
    writeFileSync(join(exampleDir, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(exampleDir, "local.db"), "sqlite-bytes", "utf8");
    writeFileSync(join(exampleDir, "configs", "secrets.json"), '{"key":"val"}\n', "utf8");
    writeFileSync(join(exampleDir, "configs", "auth_token.yaml"), "token: xyz\n", "utf8");
    writeFileSync(join(exampleDir, "configs", "db_password.ini"), "password=123\n", "utf8");

    // Ignored dir files
    writeFileSync(join(exampleDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    writeFileSync(join(exampleDir, "__pycache__", "a.pyc"), "pyc", "utf8");
    writeFileSync(join(exampleDir, "dist", "bundle.js"), "console.log(1);\n", "utf8");

    // Sibling prefix & outside files
    writeFileSync(join(dqSiblingDir, "leak.txt"), "sibling-leak\n", "utf8");
    writeFileSync(join(outsideDir, "secret.txt"), "outside-secret\n", "utf8");

    // Create a junction/symlink inside exampleDir pointing to outsideDir
    symlinkSync(outsideDir, join(exampleDir, "escape-link"), process.platform === "win32" ? "junction" : "dir");

    server = await startRemoteMcpServer({
      secret: TEST_SECRET,
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      agent: "gemini-web",
      projectRoot: hubDir,
      obsidianDir: hubDir,
      projectRoutingPath: routingFile,
      maxBodyBytes: 16 * 1024,
      logger: (line) => capturedLogs.push(line),
    });
  });

  after(async () => {
    await server?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("explicit workspace roots skip root-key aliases and projectParent duplicates", (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "agentdeck-remote-routing-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const parent = join(scratch, "Projects");
    const liveDir = join(scratch, "LiveVault");
    const ossDir = join(parent, "AgentDeck");
    const otherDir = join(parent, "Other");
    for (const dir of [liveDir, ossDir, otherDir]) mkdirSync(dir, { recursive: true });
    const routingFile = join(scratch, "project-routing.json");
    writeFileSync(
      routingFile,
      JSON.stringify({
        projectParent: parent,
        roots: { AgentDeck: liveDir, "AgentDeck-OSS": ossDir },
        aliases: { "AgentDeck-OSS": "AgentDeck", DK: "AgentDeck" },
        codes: { AgentDeck: "dk" },
      }),
      "utf8",
    );

    const registered = listRegisteredWorkspaces({ projectRoutingPath: routingFile });
    assert.deepEqual(registered.map((item) => item.name).sort(), ["AgentDeck", "AgentDeck-OSS", "Other"]);
    const live = registered.find((item) => item.name === "AgentDeck")!;
    const oss = registered.find((item) => item.name === "AgentDeck-OSS")!;
    assert.equal(live.realPath.toLowerCase(), realpathSync(liveDir).toLowerCase());
    assert.equal(live.aliases.includes("AgentDeck-OSS"), false);
    assert.ok(live.aliases.includes("DK"));
    assert.ok(live.aliases.includes("dk"));
    assert.equal(oss.realPath.toLowerCase(), realpathSync(ossDir).toLowerCase());
    assert.deepEqual(oss.aliases, []);
    assert.equal(resolveAllowedWorkspace("AgentDeck", { projectRoutingPath: routingFile }).workspace.name, "AgentDeck");
    assert.equal(resolveAllowedWorkspace("AgentDeck-OSS", { projectRoutingPath: routingFile }).workspace.name, "AgentDeck-OSS");
    assert.equal(
      resolveAllowedWorkspace("AgentDeck-OSS", { projectRoutingPath: routingFile }).realRoot.toLowerCase(),
      realpathSync(ossDir).toLowerCase(),
    );
  });

  test("config guard rejects missing/short secret and enforces oauth2 for review/orchestrate modes", () => {
    assert.throws(() => loadRemoteMcpConfig({}, {}), /AGENTDECK_REMOTE_SECRET is required/);
    assert.throws(() => loadRemoteMcpConfig({ secret: "too-short" }, {}), /at least 24 characters/);
    assert.throws(() => loadRemoteMcpConfig({ secret: "a".repeat(20) + "/bad" }, {}), /without slashes/);
    assert.throws(
      () => loadRemoteMcpConfig({ secret: TEST_SECRET, mode: "review" }, {}),
      /AGENTDECK_REMOTE_AUTH=oauth2 is required when AGENTDECK_REMOTE_MODE is "review"/,
    );
    assert.throws(
      () => loadRemoteMcpConfig({ secret: TEST_SECRET, mode: "orchestrate" }, {}),
      /AGENTDECK_REMOTE_AUTH=oauth2 is required when AGENTDECK_REMOTE_MODE is "orchestrate"/,
    );
  });

  test("stateless HTTP handshake works across independent requests and exposes exactly 7 read-only tools", async () => {
    const init = await rpcCall(server.baseUrl, TEST_SECRET, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "gemini-web-test", version: "1.0.0" },
    });
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type") ?? "", /text\/event-stream/i);
    assert.equal(init.headers.get("mcp-session-id"), null);
    assert.ok(init.body.result);

    // Independent stateless tools/list call with no session header
    const listed = await rpcCall(server.baseUrl, TEST_SECRET, "tools/list", {}, 2);
    assert.equal(listed.status, 200);
    assert.match(listed.headers.get("content-type") ?? "", /text\/event-stream/i);
    const tools = (listed.body.result?.tools ?? []) as Array<{
      name: string;
      inputSchema?: Record<string, unknown>;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [
        "read_context_map",
        "read_context_chunk",
        "read_workstate_snapshot",
        "read_hub_overview",
        "read_workspace_routing_policy",
        "routing_telemetry",
        "read_task_card",
        "read_evidence",
        "list_workspace_files",
        "read_workspace_file",
      ],
    );
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must have readOnlyHint=true`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must have destructiveHint=false`);
      const schemaJson = JSON.stringify(tool.inputSchema ?? {});
      assert.equal(schemaJson.includes('"anyOf"'), false, `${tool.name} schema must not contain anyOf`);
      assert.equal(schemaJson.includes('"oneOf"'), false, `${tool.name} schema must not contain oneOf`);
      assert.equal(schemaJson.includes('"pattern"'), false, `${tool.name} schema must not contain regex pattern`);
      assert.equal(schemaJson.includes("9007199254740991"), false, `${tool.name} schema must not emit MAX_SAFE_INTEGER`);
    }
  });

  test("reproduces Google Gemini probe sequence and 2025-11-25 handshake with redacted request logs", async () => {
    const startLogCount = capturedLogs.length;

    // 1. Pre-connection probes matching PoC requests.log
    const headProbe = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, { method: "HEAD" });
    assert.equal(headProbe.status, 405);
    assert.equal(await headProbe.text(), "");

    const getProbe = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, { method: "GET" });
    assert.equal(getProbe.status, 405);

    const wkScoped = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/mcp/${TEST_SECRET}`, {
      method: "GET",
    });
    assert.equal(wkScoped.status, 404);

    const wkRoot = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource`, { method: "GET" });
    assert.equal(wkRoot.status, 404);

    const optionsProbe = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, { method: "OPTIONS" });
    assert.equal(optionsProbe.status, 204);
    assert.equal(optionsProbe.headers.get("access-control-allow-origin"), "*");

    // 2. Consecutive handshake with mcp-protocol-version: 2025-11-25
    const protoHeaders = { "mcp-protocol-version": "2025-11-25" };
    const init = await rpcCall(
      server.baseUrl,
      TEST_SECRET,
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "Google", version: "1.0.0" },
      },
      10,
      protoHeaders,
    );
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type") ?? "", /text\/event-stream/i);

    const initializedRes = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json, text/event-stream",
        ...protoHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(initializedRes.status, 202);

    const listRes = await rpcCall(server.baseUrl, TEST_SECRET, "tools/list", {}, 11, protoHeaders);
    assert.equal(listRes.status, 200);
    assert.match(listRes.headers.get("content-type") ?? "", /text\/event-stream/i);

    const callRes = await rpcCall(
      server.baseUrl,
      TEST_SECRET,
      "tools/call",
      { name: "read_workstate_snapshot", arguments: { status: "active" } },
      12,
      protoHeaders,
    );
    assert.equal(callRes.status, 200);
    assert.match(callRes.headers.get("content-type") ?? "", /text\/event-stream/i);
    assert.ok(callRes.body.result);

    // 3. Diagnostic logs must redact secret everywhere
    assert.equal(redactRemotePathname(`/.well-known/oauth-protected-resource/mcp/${TEST_SECRET}`), "/.well-known/oauth-protected-resource/mcp/***");
    const newLogs = capturedLogs.slice(startLogCount);
    assert.ok(newLogs.length >= 9);
    for (const line of newLogs) {
      assert.equal(line.includes(TEST_SECRET), false, `Diagnostic log leaked secret: ${line}`);
    }
    assert.ok(newLogs.some((line) => line.includes("rpc=tools/call(read_workstate_snapshot)") && line.includes("status=200")));

    // 4. Handler still validates chunk id format even without JSON Schema regex pattern
    const badChunk = await callTool(server.baseUrl, TEST_SECRET, "read_context_chunk", { id: "../bad_id" });
    assert.equal(badChunk.isError, true);
  });

  test("probes, 405 on GET/HEAD, secret auth, and payload size guard behave as specified", async () => {
    // .well-known probes return 404 cleanly (non-5xx)
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
      const getRes = await fetch(`${server.baseUrl}${path}`, { method: "GET" });
      assert.equal(getRes.status, 404);
      const headRes = await fetch(`${server.baseUrl}${path}`, { method: "HEAD" });
      assert.equal(headRes.status, 404);
      assert.equal(await headRes.text(), "");
    }

    // GET / HEAD on valid /mcp/<secret> return 405 so clients never open SSE streams
    const getMcp = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, { method: "GET" });
    assert.equal(getMcp.status, 405);
    assert.match(getMcp.headers.get("allow") ?? "", /POST/);

    const headMcp = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, { method: "HEAD" });
    assert.equal(headMcp.status, 405);
    assert.equal(await headMcp.text(), "");

    // Wrong secret / missing secret / unknown path return 404
    const wrongSecret = await fetch(`${server.baseUrl}/mcp/wrong-secret-000000000000000000`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(wrongSecret.status, 404);

    const missingSecret = await fetch(`${server.baseUrl}/mcp/`, { method: "POST", body: "{}" });
    assert.equal(missingSecret.status, 404);

    // Oversized body -> 413; malformed JSON -> 400
    const tooLarge = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(20 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    const badJson = await fetch(`${server.baseUrl}/mcp/${TEST_SECRET}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);
  });

  test("path containment handles sibling-prefix bypass and case-insensitivity on Windows", () => {
    assert.equal(isPathWithinRoot(exampleDir, dqSiblingDir), false);
    assert.equal(isPathWithinRoot(exampleDir, join(exampleDir, "src", "tokenizer.py")), true);
    if (process.platform === "win32") {
      assert.equal(isPathWithinRoot(exampleDir.toUpperCase(), join(exampleDir.toLowerCase(), "src", "tokenizer.py")), true);
    }
  });

  test("sensitive-file filter allows ML token files and blocks real secrets/configs", async () => {
    // Unit-level checks
    assert.equal(isSensitiveRelativePath("src/tokenizer.py").sensitive, false);
    assert.equal(isSensitiveRelativePath("src/token_merging.py").sensitive, false);
    assert.equal(isSensitiveRelativePath("configs/token_merging.yaml").sensitive, false);
    assert.equal(isSensitiveRelativePath(".env").sensitive, true);
    assert.equal(isSensitiveRelativePath(".env.local").sensitive, true);
    assert.equal(isSensitiveRelativePath("private.key").sensitive, true);
    assert.equal(isSensitiveRelativePath("cert.pem").sensitive, true);
    assert.equal(isSensitiveRelativePath("id_rsa").sensitive, true);
    assert.equal(isSensitiveRelativePath(".npmrc").sensitive, true);
    assert.equal(isSensitiveRelativePath(".git/config").sensitive, true);
    assert.equal(isSensitiveRelativePath("local.db").sensitive, true);
    assert.equal(isSensitiveRelativePath("configs/secrets.json").sensitive, true);
    assert.equal(isSensitiveRelativePath("configs/auth_token.yaml").sensitive, true);
    assert.equal(isSensitiveRelativePath("configs/db_password.ini").sensitive, true);

    // End-to-end read_workspace_file allows ML token files via alias "EX"
    const okPy = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_file", {
      workspace: "EX",
      path: "src/tokenizer.py",
    });
    assert.equal(okPy.isError, false);
    assert.match(okPy.text, /def tokenize/);

    const okYaml = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_file", {
      workspace: "EX",
      path: "configs/token_merging.yaml",
    });
    assert.equal(okYaml.isError, false);
    assert.match(okYaml.text, /bipartite/);

    // Blocked files via read_workspace_file
    for (const blocked of [
      ".env",
      ".env.local",
      "private.key",
      "cert.pem",
      "id_rsa",
      ".npmrc",
      ".git/config",
      "local.db",
      "configs/secrets.json",
      "configs/auth_token.yaml",
      "configs/db_password.ini",
      "../Example Project-secret/leak.txt",
      "escape-link/secret.txt",
      "src/binary.bin",
    ]) {
      const res = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_file", {
        workspace: "EX",
        path: blocked,
      });
      assert.equal(res.isError, true, `Expected "${blocked}" to be rejected`);
    }

    // Unregistered sibling workspace rejected
    const siblingWs = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_file", {
      workspace: dqSiblingDir,
      path: "leak.txt",
    });
    assert.equal(siblingWs.isError, true);

    // Line truncation check
    const sliced = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_file", {
      workspace: "EX",
      path: "src/long.txt",
      start_line: 3,
      max_lines: 5,
    });
    assert.equal(sliced.isError, false);
    const parsedSlice = JSON.parse(sliced.text) as {
      start_line: number;
      end_line: number;
      total_lines: number;
      truncated: boolean;
      content: string;
    };
    assert.equal(parsedSlice.start_line, 3);
    assert.equal(parsedSlice.end_line, 7);
    assert.equal(parsedSlice.total_lines, 20);
    assert.equal(parsedSlice.truncated, true);
    assert.equal(parsedSlice.content, "row-3\nrow-4\nrow-5\nrow-6\nrow-7");
  });

  test("list_workspace_files filters ignored dirs, symlinks, and sensitive files", async () => {
    const res = await callTool(server.baseUrl, TEST_SECRET, "list_workspace_files", {
      workspace: "EX",
      max_depth: 3,
      limit: 100,
    });
    assert.equal(res.isError, false);
    const parsed = JSON.parse(res.text) as { entries: Array<{ path: string; kind: string }> };
    const paths = parsed.entries.map((entry) => entry.path);
    assert.ok(paths.includes("src/tokenizer.py"));
    assert.ok(paths.includes("src/token_merging.py"));
    assert.ok(paths.includes("configs/token_merging.yaml"));
    for (const forbidden of [
      ".env",
      "private.key",
      "local.db",
      "configs/secrets.json",
      "configs/auth_token.yaml",
      "node_modules",
      "__pycache__",
      "dist",
      ".git",
      "escape-link",
    ]) {
      assert.equal(
        paths.some((p) => p === forbidden || p.startsWith(forbidden + "/")),
        false,
        `list_workspace_files must omit "${forbidden}"`,
      );
    }
  });

  test("read-only hub tools work end-to-end with zero side effects on DB/MAP/cards and write gemini-web telemetry", async () => {
    const dbPath = join(hubDir, ".agentdeck/state", "agentdeck.db");
    const mapPath = join(hubDir, ".agentdeck/state", "context", "MAP.md");
    const cardPath = join(hubDir, "项目", "Example Project", "ad-ex.1_核查量化核函数.md");

    const beforeDbMtime = statSync(dbPath).mtimeMs;
    const beforeMap = readFileSync(mapPath, "utf8");
    const beforeCard = readFileSync(cardPath, "utf8");

    const mapRes = await callTool(server.baseUrl, TEST_SECRET, "read_context_map", {});
    assert.equal(mapRes.isError, false);
    assert.match(mapRes.text, /# Hub Context Map/);

    const chunkRes = await callTool(server.baseUrl, TEST_SECRET, "read_context_chunk", { id: "architecture" });
    assert.equal(chunkRes.isError, false);
    assert.match(chunkRes.text, /# Hub Arch/);

    const tasksRes = await callTool(server.baseUrl, TEST_SECRET, "read_workstate_snapshot", { status: "active" });
    assert.equal(tasksRes.isError, false);
    const tasksData = JSON.parse(tasksRes.text) as { tasks_total: number; tasks: Array<{ code?: string; source: string }> };
    assert.ok(tasksData.tasks_total >= 2);
    assert.ok(tasksData.tasks.some((t) => t.code === "ad-ex.1" && t.source === "agentdeck"));
    assert.ok(tasksData.tasks.some((t) => t.code === "ad-k7p2" && t.source === "python"));

    const cardRes = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: "ad-ex.1" });
    assert.equal(cardRes.isError, false);
    assert.match(cardRes.text, /验证量化核函数精度与速度/);

    const outsideCard = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: "outside-note.md" });
    assert.equal(outsideCard.isError, true);

    const evidenceRes = await callTool(server.baseUrl, TEST_SECRET, "read_evidence", { task_ref: "ad-k7p2" });
    assert.equal(evidenceRes.isError, false);
    const evidenceData = JSON.parse(evidenceRes.text) as {
      run_count: number;
      runs: Array<{ run_id: string; log_tails?: { stdout?: { lines: string } } }>;
      evidence_sources: { run_json: number; agentdeck_log: boolean; card_evidence: boolean };
    };
    assert.equal(evidenceData.run_count, 1);
    assert.equal(evidenceData.runs[0]!.run_id, "run123");
    assert.match(evidenceData.runs[0]!.log_tails?.stdout?.lines ?? "", /line3/);
    assert.deepEqual(evidenceData.evidence_sources, { run_json: 1, agentdeck_log: false, card_evidence: false });

    // Verify zero side effects on agentdeck.db, MAP.md, starter chunks, and Obsidian cards
    assert.equal(statSync(dbPath).mtimeMs, beforeDbMtime);
    assert.equal(readFileSync(mapPath, "utf8"), beforeMap);
    assert.equal(readFileSync(cardPath, "utf8"), beforeCard);
    assert.equal(existsSync(join(hubDir, ".agentdeck/state", "context", "ui.md")), false);

    // Verify telemetry written with agent="gemini-web" and never leaking TEST_SECRET
    const auditPath = join(hubDir, ".agentdeck/state", "remote-audit.jsonl");
    const heartbeatPath = join(hubDir, ".agentdeck/state", "remote-heartbeat.json");
    assert.equal(existsSync(auditPath), true);
    assert.equal(existsSync(heartbeatPath), true);

    const auditRaw = readFileSync(auditPath, "utf8");
    assert.equal(auditRaw.includes(TEST_SECRET), false, "Secret must never be written to audit log");
    const auditEntries = auditRaw.trim().split("\n").map((line) => JSON.parse(line) as { agent: string; tool: string });
    assert.ok(auditEntries.length > 0);
    assert.ok(auditEntries.every((entry) => entry.agent === "gemini-web"));

    const heartbeat = JSON.parse(readFileSync(heartbeatPath, "utf8")) as {
      version: number;
      clients: Record<string, {
        agentId: string;
        mode: string;
        lastTool: string;
        taskRef?: string;
        calls24h: number;
      }>;
    };
    assert.equal(heartbeat.version, 2);
    assert.equal(heartbeat.clients["gemini-web"]?.agentId, "gemini-web");
    assert.equal(heartbeat.clients["gemini-web"]?.mode, "readonly");
    assert.equal(heartbeat.clients["gemini-web"]?.lastTool, "read_evidence");
    assert.equal(heartbeat.clients["gemini-web"]?.taskRef, "ad-k7p2");
    assert.ok((heartbeat.clients["gemini-web"]?.calls24h ?? 0) >= 1);
  });

  test("read_evidence aggregates agentdeck log metadata and card ad:evidence without a .run.json", async () => {
    const res = await callTool(server.baseUrl, TEST_SECRET, "read_evidence", {
      task_ref: "ad-ex.1",
      include_log_tail: false,
    });
    assert.equal(res.isError, false);
    const data = JSON.parse(res.text) as {
      run_count: number;
      runs: unknown[];
      evidence_sources: { run_json: number; agentdeck_log: boolean; card_evidence: boolean };
      agentdeck_log?: {
        size?: number;
        metadata?: {
          agent?: string;
          model?: string;
          effort?: string;
          session_id?: string;
          started_at?: string;
          finished_at?: string;
          exit_code?: number;
        };
      };
      card_evidence?: { code?: string; card_path: string; summary: string };
      evidence_summary?: string;
    };
    assert.equal(data.run_count, 0);
    assert.deepEqual(data.runs, []);
    assert.deepEqual(data.evidence_sources, { run_json: 0, agentdeck_log: true, card_evidence: true });
    assert.equal(data.agentdeck_log?.metadata?.agent, "codex");
    assert.equal(data.agentdeck_log?.metadata?.model, "gpt-6.2-sol");
    assert.equal(data.agentdeck_log?.metadata?.effort, "high");
    assert.equal(data.agentdeck_log?.metadata?.session_id, "sess-abc");
    assert.equal(data.agentdeck_log?.metadata?.started_at, "2026-11-29T07:00:00.000Z");
    assert.equal(data.agentdeck_log?.metadata?.finished_at, "2026-11-29T07:30:00.000Z");
    assert.equal(data.agentdeck_log?.metadata?.exit_code, 0);
    assert.equal(typeof data.agentdeck_log?.size, "number");
    assert.equal(data.card_evidence?.code, "ad-ex.1");
    assert.match(data.card_evidence?.summary ?? "", /量化核函数精度与速度均达标/);
    assert.match(data.evidence_summary ?? "", /agentdeck_log · agent codex/);
    assert.match(data.evidence_summary ?? "", /model gpt-6\.2-sol \(high\)/);
    assert.match(data.evidence_summary ?? "", /session sess-abc/);
    assert.match(data.evidence_summary ?? "", /exit 0/);
    assert.match(data.evidence_summary ?? "", /card ad-ex\.1 ad:evidence/);
    assert.match(data.evidence_summary ?? "", /量化核函数精度与速度均达标/);
  });

  test("degraded heartbeat write failure does not break read-only tool responses", async () => {
    // Point heartbeatPath to an existing directory so renameSync fails gracefully
    const unwritableHeartbeatDir = join(rootDir, "heartbeat-is-dir");
    mkdirSync(unwritableHeartbeatDir, { recursive: true });
    const degradedServer = await startRemoteMcpServer({
      secret: TEST_SECRET,
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      projectRoot: hubDir,
      obsidianDir: hubDir,
      projectRoutingPath: routingFile,
      heartbeatPath: unwritableHeartbeatDir,
    });
    try {
      const res = await callTool(degradedServer.baseUrl, TEST_SECRET, "read_context_map", {});
      assert.equal(res.isError, false);
      assert.match(res.text, /# Hub Context Map/);
    } finally {
      await degradedServer.close();
    }
  });

  test("AgentDeck-Docs lists five whitelisted docs, paginates the configured skill, and blocks other paths", async () => {
    const docsHub = join(rootDir, "DocsHub");
    mkdirSync(join(docsHub, ".agentdeck"), { recursive: true });
    mkdirSync(join(docsHub, ".agentdeck/state"), { recursive: true });
    writeFileSync(join(docsHub, "AGENTS.md"), "# AGENTS\nRule 1\nRule 2\n", "utf8");
    writeFileSync(join(docsHub, "CLAUDE.md"), "# CLAUDE\nGuide 1\n", "utf8");
    writeFileSync(join(docsHub, ".agentdeck", "AGENTDECK-WORKFLOW.md"), "# WORKFLOW\nStep 1\nStep 2\n", "utf8");
    writeFileSync(join(docsHub, ".agentdeck", "SUBAGENT-DISPATCH.md"), "# DISPATCH\n", "utf8");
    writeFileSync(join(docsHub, ".agentdeck", "SKILL.md"), "# Tracked skill\n", "utf8");
    writeFileSync(join(docsHub, ".agentdeck/state", "remote-mcp.local.json"), '{"secret":"nope"}\n', "utf8");
    writeFileSync(join(docsHub, "package.json"), '{"name":"secret"}\n', "utf8");

    const customSkillPath = join(rootDir, "custom-skill", "SKILL.md");
    mkdirSync(join(rootDir, "custom-skill"), { recursive: true });
    const skillLines = Array.from({ length: 12 }, (_, idx) => `skill-line-${idx + 1}`).join("\n") + "\n";
    writeFileSync(customSkillPath, skillLines, "utf8");

    const localConfigPath = join(docsHub, ".agentdeck/state", "remote-mcp.local.json");
    writeFileSync(localConfigPath, JSON.stringify({ agentDeckSkillPath: customSkillPath }), "utf8");
    const loadedCfg = loadRemoteMcpConfig({
      secret: TEST_SECRET,
      projectRoot: docsHub,
      configPath: localConfigPath,
    });
    assert.equal(loadedCfg.agentDeckSkillPath, customSkillPath);
    assert.equal(
      resolveDefaultAgentDeckSkillPath(),
      join(homedir(), ".agents", "skills", "agentdeck", "SKILL.md"),
    );

    const docsServer = await startRemoteMcpServer({
      secret: TEST_SECRET,
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      projectRoot: docsHub,
      obsidianDir: docsHub,
      projectRoutingPath: routingFile,
      agentDeckSkillPath: customSkillPath,
    });
    try {
      const listRes = await callTool(docsServer.baseUrl, TEST_SECRET, "list_workspace_files", {
        workspace: "AgentDeck-Docs",
      });
      assert.equal(listRes.isError, false, listRes.text);
      const listParsed = JSON.parse(listRes.text) as {
        workspace: string;
        count: number;
        entries: Array<{ path: string; kind: string }>;
      };
      assert.equal(listParsed.workspace, "AgentDeck-Docs");
      assert.deepEqual(
        listParsed.entries.map((entry) => entry.path),
        ["AGENTS.md", "CLAUDE.md", ".agentdeck/AGENTDECK-WORKFLOW.md", ".agentdeck/SUBAGENT-DISPATCH.md", "SKILL.md"],
      );

      const subListRes = await callTool(docsServer.baseUrl, TEST_SECRET, "list_workspace_files", {
        workspace: "AgentDeck-Docs",
        subdir: ".agentdeck",
      });
      assert.equal(subListRes.isError, false, subListRes.text);
      const subParsed = JSON.parse(subListRes.text) as { entries: Array<{ path: string }> };
      assert.deepEqual(
        subParsed.entries.map((entry) => entry.path),
        [".agentdeck/AGENTDECK-WORKFLOW.md", ".agentdeck/SUBAGENT-DISPATCH.md"],
      );

      for (const badSubdir of [".agentdeck/state", "../", "src"]) {
        const badList = await callTool(docsServer.baseUrl, TEST_SECRET, "list_workspace_files", {
          workspace: "AgentDeck-Docs",
          subdir: badSubdir,
        });
        assert.equal(badList.isError, true, `Expected subdir "${badSubdir}" to be rejected`);
      }

      for (const allowedPath of ["AGENTS.md", "CLAUDE.md", ".agentdeck/AGENTDECK-WORKFLOW.md"]) {
        const readRes = await callTool(docsServer.baseUrl, TEST_SECRET, "read_workspace_file", {
          workspace: "AgentDeck-Docs",
          path: allowedPath,
        });
        assert.equal(readRes.isError, false, readRes.text);
      }

      const page1 = await callTool(docsServer.baseUrl, TEST_SECRET, "read_workspace_file", {
        workspace: "AgentDeck-Docs",
        path: "SKILL.md",
        start_line: 2,
        max_lines: 4,
      });
      assert.equal(page1.isError, false, page1.text);
      const page1Data = JSON.parse(page1.text) as {
        workspace: string;
        path: string;
        start_line: number;
        end_line: number;
        total_lines: number;
        truncated: boolean;
        content: string;
      };
      assert.equal(page1Data.workspace, "AgentDeck-Docs");
      assert.equal(page1Data.path, "SKILL.md");
      assert.equal(page1Data.start_line, 2);
      assert.equal(page1Data.end_line, 5);
      assert.equal(page1Data.truncated, true);
      assert.equal(page1Data.content, "skill-line-2\nskill-line-3\nskill-line-4\nskill-line-5");

      for (const blockedPath of [
        "package.json",
        ".agentdeck/state/remote-mcp.local.json",
        ".env",
        "../OutsideSecret/leak.txt",
        ".agentdeck/core/src/mcp/remote-tools.ts",
        "/etc/passwd",
      ]) {
        const blockedRes = await callTool(docsServer.baseUrl, TEST_SECRET, "read_workspace_file", {
          workspace: "AgentDeck-Docs",
          path: blockedPath,
        });
        assert.equal(blockedRes.isError, true, `Expected "${blockedPath}" to be rejected`);
      }
    } finally {
      await docsServer.close();
    }
  });

  test("read_workstate_snapshot aggregates alerts, active tasks, broadcast handoffs, and claims", async () => {
    const db = openDatabase(hubDir);
    try {
      db.prepare(`
        INSERT INTO notices (recipient_agent, task_id, kind, message, created_at)
        VALUES (NULL, NULL, 'web_handoff', ?, '2026-11-30T01:00:00.000Z')
      `).run(JSON.stringify({
        from: "gemini-web:main",
        cardCode: "ad-99zz",
        cardPath: "其他任务/ad-99zz_测试交接.md",
        summary: "广播等待本地接单",
      }));
    } finally {
      db.close();
    }
    const taskId = "task-11111111-1111-1111-1111-111111111111";
    for (const command of ["echo one", "echo two", "echo three"]) {
      stageCommand({ taskId, command, cwd: hubDir, purpose: "Snapshot count" }, hubDir);
    }


    const res = await callTool(server.baseUrl, TEST_SECRET, "read_workstate_snapshot", {
      recent_hours: 72,
      include_recent_closed: false,
      max_items: 15,
    });
    assert.equal(res.isError, false, res.text);
    const snap = JSON.parse(res.text) as {
      digest: string;
      counts: Record<string, number>;
      alerts: Array<Record<string, unknown>>;
      active_tasks: Array<Record<string, unknown>>;
      pending_handoffs: {
        web_handoffs: Array<Record<string, unknown>>;
        staged_commands: Array<Record<string, unknown>>;
      };
      active_claims: Array<Record<string, unknown>>;
    };
    assert.equal(snap.counts.web_handoffs, snap.pending_handoffs.web_handoffs.length);
    const limitedResponse = await callTool(server.baseUrl, TEST_SECRET, "read_workstate_snapshot", { max_items: 2 });
    assert.equal(limitedResponse.isError, false, limitedResponse.text);
    const limited = JSON.parse(limitedResponse.text);
    assert.equal(limited.counts.staged_commands, 3);
    assert.equal(limited.returned_counts.staged_commands, 2);
    assert.equal(limited.availability.staged_commands, true);
    assert.equal(limited.active_tasks.find((task: { task_id: string }) => task.task_id === taskId)?.staged_commands_count, 3);
    assert.ok(
      snap.pending_handoffs.web_handoffs.some(
        (h) => h.broadcast === true && h.card_code === "ad-99zz",
      ),
      `Expected broadcast web_handoff in snapshot: ${JSON.stringify(snap.pending_handoffs)}`,
    );
  });
  test("read_task_card advances past a clipped line and stops beyond the end", async () => {
    const relativePath = "其他任务/ad-89yy_Long.md";
    writeFileSync(join(hubDir, relativePath), "L".repeat(90_000) + "\nnext");
    const clipped = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: relativePath });
    assert.equal(clipped.isError, false, clipped.text);
    const first = JSON.parse(clipped.text);
    assert.equal(first.clipped_line, 1);
    assert.equal(first.next_start_line, 2);
    const next = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: relativePath, start_line: 2 });
    assert.equal(JSON.parse(next.text).content, "next");
    const beyond = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: relativePath, start_line: 200 });
    const page = JSON.parse(beyond.text);
    assert.equal(page.returned_lines, 0);
    assert.equal(page.truncated, false);
    assert.equal(page.next_start_line, undefined);
    const conflict = await callTool(server.baseUrl, TEST_SECRET, "read_task_card", { ref: relativePath, view: "summary", max_lines: 10 });
    assert.equal(conflict.isError, true);
  });

  test("read_hub_overview aggregates sub_hub children and read_workspace_routing_policy exposes routing & policy", async () => {
    const hubRel = "项目/Example/ad-ex.10_SubHub.md";
    const childRel = "项目/Example/ad-ex.10.1_ChildTask.md";
    mkdirSync(join(hubDir, "项目/Example"), { recursive: true });
    writeFileSync(
      join(hubDir, hubRel),
      [
        "---",
        "ad_type: sub_hub",
        "task_id: hub-ex-10",
        "code: ad-ex.10",
        "title: Overview Hub",
        "project: Example",
        "status: active",
        "---",
        "<!-- ad:hub-goal -->",
        "> [!ad-goal] 定位与目标",
        "> Coordinate Experiment 10.",
        "<!-- /ad:hub-goal -->",
        "<!-- ad:hub-notes -->",
        "## 结论与沉淀",
        "- Note A",
        "<!-- /ad:hub-notes -->",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(hubDir, childRel),
      [
        "---",
        "source: python",
        "task_id: child-ex-10-1",
        "code: ad-ex.10.1",
        "parent: ad-ex.10",
        "title: Active Child",
        "project: Example",
        "status: open",
        "---",
      ].join("\n"),
      "utf8",
    );

    const hubRes = await callTool(server.baseUrl, TEST_SECRET, "read_hub_overview", { ref: "ad-ex.10" });
    assert.equal(hubRes.isError, false, hubRes.text);
    const hubJson = JSON.parse(hubRes.text) as {
      hub: { ad_type: string; code: string; goal?: string; notes?: string };
      summary: { total: number; active: number; tasks: number; by_status: Record<string, number> };
      children: Array<{ code: string; status: string }>;
    };
    assert.equal(hubJson.hub.ad_type, "sub_hub");
    assert.equal(hubJson.hub.code, "ad-ex.10");
    assert.match(hubJson.hub.goal ?? "", /Coordinate Experiment 10/);
    assert.equal(hubJson.summary.total, 1);
    assert.equal(hubJson.summary.active, 1);
    assert.equal(hubJson.summary.tasks, 1);
    assert.equal(hubJson.children[0]?.code, "ad-ex.10.1");

    const taskErr = await callTool(server.baseUrl, TEST_SECRET, "read_hub_overview", { ref: "ad-ex.10.1" });
    assert.equal(taskErr.isError, true);
    assert.match(taskErr.text, /read_task_card/);

    const routingRes = await callTool(server.baseUrl, TEST_SECRET, "read_workspace_routing_policy", {});
    assert.equal(routingRes.isError, false, routingRes.text);
    const routingJson = JSON.parse(routingRes.text) as {
      mode: string;
      card_policy: { numbering: { prefix: string } };
      registered_workspaces: Array<{ name: string }>;
      remote_targets: unknown[];
    };
    assert.equal(routingJson.mode, "readonly");
    assert.equal(typeof routingJson.card_policy.numbering.prefix, "string");
    assert.ok(Array.isArray(routingJson.registered_workspaces));
    assert.ok(Array.isArray(routingJson.remote_targets));
  });

  test("read_workstate_snapshot filters historical cardless subtasks & closed staged_commands, and normalizes recent cardless failed alerts", async () => {
    const db = openDatabase(hubDir);
    const oldTs = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
    const freshTs = new Date().toISOString();
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, title, mirror_path, task_file, log_path, created_at, updated_at)
        VALUES (?, 'codex', 'Closed card task', 'closed', 'Closed Card', '项目/Example Project/ad-ex.99_Closed.md', '', '', ?, ?)
      `).run("task-closed-staged", oldTs, freshTs);
      db.prepare(`
        INSERT INTO staged_commands (id, task_id, command, cwd, env_json, purpose, prerequisites_json, status, created_at, updated_at)
        VALUES ('cmd-closed-1', 'task-closed-staged', 'echo stale', ?, '{}', 'Stale cmd', '[]', 'staged', ?, ?)
      `).run(hubDir, freshTs, freshTs);

      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, title, no_card, mirror_path, task_file, log_path, created_at, updated_at)
        VALUES (?, 'dsh', 'Completed cardless child', 'completed', 'Cardless Done', 1, NULL, '', '', ?, ?)
      `).run("task-cardless-done", freshTs, freshTs);

      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, title, no_card, mirror_path, error, task_file, log_path, created_at, updated_at)
        VALUES (?, 'dsh', 'Old failed child', 'failed', 'Old Failed', 1, NULL, 'old err', '', '', ?, ?)
      `).run("task-cardless-old-fail", oldTs, oldTs);

      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, title, no_card, mirror_path, error, task_file, log_path, created_at, updated_at)
        VALUES (?, 'dsh', 'Recent failed child', 'failed', 'Recent Failed', 1, NULL, 'fresh err', '', '', ?, ?)
      `).run("task-cardless-fresh-fail", freshTs, freshTs);
    } finally {
      db.close();
    }
    writeFileSync(
      join(hubDir, "项目", "Example Project", "ad-ex.99_Closed.md"),
      [
        "---",
        "source: agentdeck",
        "code: ad-ex.99",
        "task_id: task-closed-staged",
        "title: Closed Card",
        "project: Example Project",
        "status: closed",
        "updated_at: " + freshTs,
        "---",
      ].join("\n"),
      "utf8",
    );

    const res = await callTool(server.baseUrl, TEST_SECRET, "read_workstate_snapshot", {
      recent_hours: 48,
      max_items: 50,
    });
    assert.equal(res.isError, false, res.text);
    const snap = JSON.parse(res.text) as {
      alerts: Array<{ task_id?: string; status: string; blocked?: boolean }>;
      active_tasks: Array<{ task_id?: string }>;
      pending_handoffs: { staged_commands: Array<{ id: string }> };
    };
    assert.equal(snap.pending_handoffs.staged_commands.some((c) => c.id === "cmd-closed-1"), false);
    assert.equal(snap.active_tasks.some((t) => t.task_id === "task-cardless-done"), false);
    assert.equal(snap.alerts.some((a) => a.task_id === "task-cardless-old-fail"), false);
    const freshAlert = snap.alerts.find((a) => a.task_id === "task-cardless-fresh-fail");
    assert.ok(freshAlert, "Expected recent undismissed cardless failure alert");
    assert.equal(freshAlert.status, "in_progress");
    assert.equal(freshAlert.blocked, true);
  });

  test("read_evidence returns SQLite task_runs, ad:done fallback, and current title for renamed plan-* cards", async () => {
    const planId = "plan-ev-renamed-001";
    const cardPath = join(hubDir, "项目", "Example Project", "ad-ex.88_Renamed_Card.md");
    writeFileSync(
      cardPath,
      [
        "---",
        "source: python",
        "code: ad-ex.88",
        `task_id: ${planId}`,
        "title: New Plan Card Title",
        "project: Example Project",
        "status: completed",
        "updated_at: 2026-12-16T10:00:00.000Z",
        "---",
        "",
        "<!-- ad:done -->",
        "> [!ad-evidence] 交付物",
        "> - Verified interactive evidence fallback.",
        "<!-- /ad:done -->",
      ].join("\n"),
      "utf8",
    );
    const db = openDatabase(hubDir);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, title, project_name, mirror_path, task_file, log_path, created_at, updated_at)
        VALUES (?, 'antigravity', 'Old Stale Prompt Title', 'completed', 'New Plan Card Title', 'Example Project', '项目/Example Project/ad-ex.88_Renamed_Card.md', '', '', '2026-12-16T07:00:00Z', '2026-12-16T10:00:00Z')
      `).run(planId);
      db.prepare(`
        INSERT INTO task_runs (task_id, agent, status, execution_kind, session_id, started_at, finished_at)
        VALUES (?, 'antigravity', 'completed', 'interactive', 'sess-plan-88', '2026-12-16T08:00:00Z', '2026-12-16T09:50:00Z')
      `).run(planId);
    } finally {
      db.close();
    }

    const res = await callTool(server.baseUrl, TEST_SECRET, "read_evidence", {
      task_ref: "ad-ex.88",
      include_log_tail: false,
    });
    assert.equal(res.isError, false, res.text);
    const ev = JSON.parse(res.text) as {
      resolved_task_id: string;
      card_title?: string;
      original_task?: string;
      run_count: number;
      runs: Array<{ source?: string; execution_kind?: string; session_id?: string }>;
      evidence_sources: { run_json: number; task_runs?: number; card_evidence: boolean };
      card_evidence?: { summary: string };
    };
    assert.equal(ev.resolved_task_id, planId);
    assert.equal(ev.card_title, "New Plan Card Title");
    assert.equal(ev.original_task, "New Plan Card Title");
    assert.equal(ev.run_count, 1);
    assert.equal(ev.runs[0]?.source, "task_runs");
    assert.equal(ev.runs[0]?.execution_kind, "interactive");
    assert.equal(ev.runs[0]?.session_id, "sess-plan-88");
    assert.equal(ev.evidence_sources.run_json, 0);
    assert.equal(ev.evidence_sources.task_runs, 1);
    assert.equal(ev.evidence_sources.card_evidence, true);
    assert.match(ev.card_evidence?.summary ?? "", /Verified interactive evidence fallback/);
  });

});
