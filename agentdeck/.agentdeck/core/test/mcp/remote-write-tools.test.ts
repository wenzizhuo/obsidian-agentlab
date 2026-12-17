import { getTask } from "../../src/core/tasks.js";
import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../src/core/database.js";
import { claimPaths } from "../../src/core/claims.js";
import { listCommands } from "../../src/core/commands.js";
import { formatCardMetaStamp } from "../../src/core/task-notes.js";
import { listTaskNotices, takePendingNotices } from "../../src/core/notices.js";
import { hashSecretScrypt } from "../../src/mcp/remote-oauth.js";
import { startRemoteMcpServer, type RunningRemoteMcpServer } from "../../src/mcp/remote-server.js";

function parseRpcPayload(raw: string, contentType: string | null): {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
} {
  if (contentType?.includes("text/event-stream")) {
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    return JSON.parse(dataLines[dataLines.length - 1]!) as { result?: Record<string, unknown> };
  }
  return JSON.parse(raw) as { result?: Record<string, unknown> };
}

async function issueToken(params: {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  adminPassword: string;
}): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  const authUrl = new URL(`${params.baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", params.clientId);
  authUrl.searchParams.set("redirect_uri", params.redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const getRes = await fetch(authUrl);
  const cookie = (getRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const html = await getRes.text();
  const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)![1]!;

  const postRes = await fetch(`${params.baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams({
      csrf_token: csrf,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      admin_password: params.adminPassword,
      decision: "approve",
    }).toString(),
    redirect: "manual",
  });
  const code = new URL(postRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await fetch(`${params.baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code,
      redirect_uri: params.redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  const tokenBody = await tokenRes.json() as { access_token: string };
  return tokenBody.access_token;
}

async function rpc(baseUrl: string, token: string, method: string, params: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return parseRpcPayload(await response.text(), response.headers.get("content-type"));
}

async function callTool(baseUrl: string, token: string, name: string, args: Record<string, unknown>) {
  const body = await rpc(baseUrl, token, "tools/call", { name, arguments: args });
  const content = (body.result?.content ?? []) as Array<{ text: string }>;
  return {
    isError: Boolean(body.result?.isError),
    text: content[0]?.text ?? "",
  };
}

describe("Deck Core Remote MCP Phase 2 controlled write tools", () => {
  const adminPassword = "phase2-admin-password-2026";
  const reviewSecret = "review-client-secret-2026";
  const orchSecret = "orch-client-secret-2026";
  const chatgptSecret = "chatgpt-client-secret-2026";
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/phase2";

  let rootDir: string;
  let hubDir: string;
  let dqDir: string;
  let routingFile: string;
  let server: RunningRemoteMcpServer;
  let reviewToken: string;
  let brainToken: string;
  let orchToken: string;
  let chatgptToken: string;

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "agentdeck-remote-write-"));
    hubDir = join(rootDir, "AgentDeck");
    dqDir = join(rootDir, "Projects", "Example Project");
    for (const dir of [
      join(hubDir, ".agentdeck/state", "context"),
      join(hubDir, ".agentdeck/state", "tasks"),
      join(hubDir, "项目", "Example Project"),
      join(hubDir, "其他任务"),
      join(dqDir, "src"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(hubDir, ".agentdeck/state", "context", "MAP.md"), "# Hub\n", "utf8");
    routingFile = join(rootDir, "project-routing.json");
    writeFileSync(
      routingFile,
      JSON.stringify({
        projectParent: join(rootDir, "NonExistentParent"),
        roots: { "Example Project": dqDir },
        aliases: { EX: "Example Project" },
        codes: { "Example Project": "ex" },
      }),
      "utf8",
    );

    // Seed one Deck Core task
    const db = openDatabase(hubDir);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, status, source_root, project_name, title, task_file, log_path, created_at, updated_at)
        VALUES (?, 'codex', 'Initial prompt', 'completed', ?, 'Example Project', '已有AgentDeck卡', ?, ?, '2026-11-29T08:00:00.000Z', '2026-11-29T08:30:00.000Z')
      `).run(
        "task-sl-001",
        dqDir,
        join(hubDir, ".agentdeck/state", "tasks", "task-sl-001.md"),
        join(hubDir, ".agentdeck/state", "tasks", "task-sl-001.log"),
      );
    } finally {
      db.close();
    }

    const clientsPath = join(hubDir, ".agentdeck/state", "remote-oauth-clients.local.json");
    writeFileSync(
      clientsPath,
      JSON.stringify({
        clients: [
          {
            clientId: "gemini-web-main",
            clientSecretHash: hashSecretScrypt(reviewSecret),
            agentId: "gemini-web:main",
            scopes: ["readonly", "review"],
            redirectUris: ["https://oauth-redirect.googleusercontent.com/r/*"],
          },
          {
            clientId: "gemini-web-alt",
            clientSecretHash: hashSecretScrypt(orchSecret),
            agentId: "gemini-web:alt",
            scopes: ["readonly", "review", "brain", "orchestrate"],
            redirectUris: ["https://oauth-redirect.googleusercontent.com/r/*"],
          },
          {
            clientId: "gemini-web-brain",
            clientSecretHash: hashSecretScrypt(reviewSecret),
            agentId: "gemini-web:brain",
            scopes: ["readonly", "review", "brain"],
            redirectUris: ["https://oauth-redirect.googleusercontent.com/r/*"],
          },
          {
            clientId: "chatgpt-web-main",
            clientSecretHash: hashSecretScrypt(chatgptSecret),
            agentId: "chatgpt-web:main",
            scopes: ["readonly", "review", "brain", "orchestrate"],
            redirectUris: ["https://oauth-redirect.googleusercontent.com/r/*"],
          },
        ],
      }),
      "utf8",
    );

    server = await startRemoteMcpServer({
      auth: "oauth2",
      mode: "orchestrate",
      host: "127.0.0.1",
      port: 0,
      adminPasswordHash: hashSecretScrypt(adminPassword),
      oauthClientsPath: clientsPath,
      projectRoot: hubDir,
      obsidianDir: hubDir,
      projectRoutingPath: routingFile,
    });

    reviewToken = await issueToken({
      baseUrl: server.baseUrl,
      clientId: "gemini-web-main",
      clientSecret: reviewSecret,
      redirectUri,
      adminPassword,
    });
    brainToken = await issueToken({
      baseUrl: server.baseUrl,
      clientId: "gemini-web-brain",
      clientSecret: reviewSecret,
      redirectUri,
      adminPassword,
    });
    orchToken = await issueToken({
      baseUrl: server.baseUrl,
      clientId: "gemini-web-alt",
      clientSecret: orchSecret,
      redirectUri,
      adminPassword,
    });
    chatgptToken = await issueToken({
      baseUrl: server.baseUrl,
      clientId: "chatgpt-web-main",
      clientSecret: chatgptSecret,
      redirectUri,
      adminPassword,
    });
  });

  test("Web write entries render the concrete AI as `Web` · `Gemini|ChatGPT` without duplicate Web", async () => {
    const readCard = (p: string) => readFileSync(join(hubDir, p), "utf8");
    const modelLines = (text: string) => text.split(/\r?\n/).filter((l) => /^> `Web`/.test(l));
    for (const [token, label] of [
      [chatgptToken, "ChatGPT"],
      [orchToken, "Gemini"],
    ] as const) {
      const created = await callTool(server.baseUrl, token, "upsert_plan_card", {
        title: `web-ai-badge-${label}`,
        goal: "verify web ai badge",
        request_id: `req-badge-plan-${label}`,
      });
      assert.equal(created.isError, false, created.text);
      const card = JSON.parse(created.text) as { code: string; card_path: string };
      const review = await callTool(server.baseUrl, token, "append_review_note", {
        ref: card.code,
        kind: "review",
        note: "review note",
        request_id: `req-badge-review-${label}`,
      });
      assert.equal(review.isError, false, review.text);
      const handoff = await callTool(server.baseUrl, token, "handoff_to_local", {
        ref: card.code,
        target_agent: "antigravity",
        summary: "handoff to local agent for web badge verification",
        request_id: `req-badge-handoff-${label}`,
      });
      assert.equal(handoff.isError, false, handoff.text);
      const lines = modelLines(readCard(card.card_path));
      assert.ok(lines.length >= 1);
      for (const line of lines) {
        assert.equal(line, `> \`Web\` · \`${label}\``);
      }
    }
  });

  after(async () => {
    await server?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("scope hierarchy exposes review tools to review token and orchestrate tools only to orchestrate token with clean schemas", async () => {
    const reviewList = await rpc(server.baseUrl, reviewToken, "tools/list", {});
    const reviewTools = (reviewList.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      inputSchema?: Record<string, unknown>;
    }>;
    assert.deepEqual(
      reviewTools.map((t) => t.name),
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
        "upsert_plan_card",
        "append_review_note",
        "handoff_to_local",
      ],
    );

    const brainList = await rpc(server.baseUrl, brainToken, "tools/list", {});
    const brainTools = (brainList.result?.tools ?? []) as Array<{ name: string }>;
    assert.deepEqual(
      brainTools.map((t) => t.name),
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
        "upsert_plan_card",
        "append_review_note",
        "handoff_to_local",
        "transition_card_status",
        "update_context_chunk",
        "manage_shared_notes",
      ],
    );

    const orchList = await rpc(server.baseUrl, orchToken, "tools/list", {});
    const orchTools = (orchList.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      inputSchema?: Record<string, unknown>;
    }>;
    assert.deepEqual(
      orchTools.map((t) => t.name),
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
        "upsert_plan_card",
        "append_review_note",
        "handoff_to_local",
        "transition_card_status",
        "update_context_chunk",
        "manage_shared_notes",
        "delegate_task",
        "stage_command",
      ],
    );

    const assertCleanGeminiSchema = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertCleanGeminiSchema(item, `${path}[${idx}]`));
        return;
      }
      const forbiddenKeys = new Set([
        "anyOf",
        "oneOf",
        "allOf",
        "not",
        "pattern",
        "nullable",
        "default",
        "const",
        "if",
        "then",
        "else",
      ]);
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        assert.equal(forbiddenKeys.has(key), false, `${path}.${key} is forbidden in Gemini Tool Schema`);
        if (key === "type") {
          assert.notEqual(value, "null", `${path}.type must not be "null"`);
          if (Array.isArray(value)) {
            assert.equal(value.includes("null"), false, `${path}.type must not include "null"`);
          }
        }
        if (
          (key === "maximum" || key === "exclusiveMaximum" || key === "minimum" || key === "exclusiveMinimum") &&
          typeof value === "number"
        ) {
          assert.equal(
            Math.abs(value) >= Number.MAX_SAFE_INTEGER,
            false,
            `${path}.${key} must not reach MAX_SAFE_INTEGER`,
          );
        }
        if (key === "enum") {
          assert.ok(
            Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string"),
            `${path}.enum must be a non-empty string array`,
          );
        }
        assertCleanGeminiSchema(value, `${path}.${key}`);
      }
    };

    for (const tool of orchTools) {
      assertCleanGeminiSchema(tool.inputSchema ?? {}, tool.name);
    }

    for (const tool of orchTools.slice(10)) {
      assert.equal(tool.annotations?.readOnlyHint, false, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} destructiveHint`);
    }

    // Brain token cannot call orchestrate-only stage_command or delegate_task
    const deniedBrainStage = await callTool(server.baseUrl, brainToken, "stage_command", {
      task_ref: "task-sl-001",
      command: "echo hi",
      purpose: "test",
    });
    assert.equal(deniedBrainStage.isError, true);

    // Review token calling stage_command must fail
    const denied = await callTool(server.baseUrl, reviewToken, "stage_command", {
      task_ref: "task-sl-001",
      command: "echo hi",
      purpose: "test",
    });
    assert.equal(denied.isError, true);

    // delegate_task must only allow codex/claude/dsh (NOT antigravity)
    const delegateSchema = orchTools.find((t) => t.name === "delegate_task")!.inputSchema as {
      properties: { agent: { enum: string[] } };
    };
    assert.deepEqual(delegateSchema.properties.agent.enum, ["codex", "claude", "dsh"]);
  });

  test("card relations, analysis status, and summary details preserve Markdown", async () => {
    const target = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "[!ad-attachment]- 字面标题",
      goal: "确认关系双链支持带方括号的标题。",
    });
    assert.equal(target.isError, false, target.text);
    const { code: targetCode, card_path: targetPath } = JSON.parse(target.text);
    const linked = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "结构与状态回归测试",
      goal: "保留关系、状态、进展与细节。",
      relation_evidence: "Uses prior results",
      derived_from: [targetCode],
    });
    assert.equal(linked.isError, false, linked.text);
    const { code, card_path: cardPath } = JSON.parse(linked.text);
    const path = join(hubDir, cardPath);
    const wiki = "[[" + basename(targetPath, ".md") + "]]";
    const first = readFileSync(path, "utf8");
    assert.ok(first.includes(wiki), first);
    const updated = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      ref: code, title: "结构与状态回归测试", goal: "更新时保留原有关系。",
      relation_evidence: "Uses prior results",
      derived_from: [targetCode],
    });
    assert.equal(updated.isError, false, updated.text);
    const card = readFileSync(path, "utf8");
    assert.ok(card.includes(wiki), card);
    assert.doesNotMatch(card, /\[\[\[\[/);

    // Repair a legacy card whose status row was out of sync.
    writeFileSync(path, card.replace(/<!-- ad:status -->[\s\S]*?<!-- \/ad:status -->/, "") +
      "\n# 补充细节\n\n## 手写证据\n保留自定义细节。\n");
    const note = [
      "- Parent",
      "    - Nested item",
      "",
      "~~~text",
      "## heading in a fence",
      "# 补充细节",
      "  x = 1; y = 2;",
      "~~~",
    ].join("\n");
    const review = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: code, kind: "analysis", note,
    });
    assert.equal(review.isError, false, review.text);
    const rendered = readFileSync(path, "utf8");
    assert.match(rendered, /^status: open$/m);
    assert.match(rendered, /data-status="open"/);
    assert.doesNotMatch(rendered, /<!-- ad:status -->|<!-- ad:retained -->/);
    const unfolded = (raw: string) => raw.replace(/^> ?/gm, "");
    assert.ok(unfolded(rendered).includes(note), rendered);

    const summary = await callTool(server.baseUrl, reviewToken, "read_task_card", {
      ref: code, view: "summary", recent_rounds: 1,
    });
    assert.equal(summary.isError, false, summary.text);
    const parsed = JSON.parse(summary.text);
    assert.equal(parsed.meta.status, "open");
    assert.equal(parsed.recent_interactions.total_rounds, 3); // creation, relationship evidence, review
    assert.ok(unfolded(parsed.recent_interactions.rounds[0].content).includes(note));
    assert.ok(!parsed.recent_interactions.rounds[0].content.includes("手写证据"));
    assert.equal(parsed.details.sections.length, 2);
    assert.match(parsed.details.sections[0], /^# 补充细节（约束/);
    assert.match(parsed.details.sections[1], /## 手写证据\n保留自定义细节/);
    const compact = await callTool(server.baseUrl,reviewToken,"read_task_card",{ref:code,view:"resume"});
    assert.equal(compact.isError,false,compact.text);
    const takeover = JSON.parse(compact.text);
    assert.equal(takeover.view,"resume");
    assert.equal(takeover.code,code);
    assert.equal(takeover.recent_interactions,undefined);
    const withoutDetails = await callTool(server.baseUrl, reviewToken, "read_task_card", {
      ref: code, view: "summary", recent_rounds: 0, include_details: false,
    });
    assert.equal(withoutDetails.isError, false, withoutDetails.text);
    assert.equal(Object.hasOwn(JSON.parse(withoutDetails.text), "details"), false);
  });

  test("upsert_plan_card, append_review_note, handoff_to_local, and stage_command work across Python & Deck Core cards", async () => {
    // 1. upsert_plan_card without workspace -> 其他任务/
    const miscCreate = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "远程规划: 验证/路径",
      goal: "验证网页端定稿建卡。",
      constraints: "仅写调度层，不改业务代码。",
      acceptance: "卡片写入 其他任务/ 并包含四维区块。",
      next: "- 交给本地端执行。",
      request_id: "req-plan-1",
    });
    assert.equal(miscCreate.isError, false, miscCreate.text);
    const miscData = JSON.parse(miscCreate.text) as { action: string; code: string; card_path: string; created_by: string };
    assert.equal(miscData.action, "created");
    assert.equal(miscData.created_by, "gemini-web:main");
    assert.match(miscData.card_path, /^其他任务\/ad-[a-z0-9]+_远程规划_ 验证_路径\.md$/);

    // Retry with same request_id -> deduplicated
    const miscRetry = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      ref: miscData.code,
      title: "远程规划: 验证/路径",
      goal: "重复提交",
      request_id: "req-plan-1",
    });
    assert.equal(JSON.parse(miscRetry.text).action, "deduplicated");

    // 2. upsert_plan_card with workspace "EX" and explicit code validation
    const badCode = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "Bad Code",
      workspace: "EX",
      code: "../bad-code",
    });
    assert.equal(badCode.isError, true);

    const dqCreate = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "EX 方案评审",
      workspace: "EX",
      user_approved: true,
      code: "ad-ex.9.1",
      goal: "评估 DQ9 量化精度与显存表现。",
    });
    assert.equal(dqCreate.isError, false, dqCreate.text);
    const dqData = JSON.parse(dqCreate.text) as { code: string; card_path: string };
    assert.equal(dqData.code, "ad-ex.9.1");
    assert.match(dqData.card_path, /^项目\/Example Project\/ad-ex\.9\.1_/);

    // 2b. upsert_plan_card supports derived_from/depends_on/parent short codes and stays open; a claim stays neutral
    const linkedCreate = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "阶段二关联规划卡",
      relation_evidence: "Uses prior results",
      derived_from: [miscData.code],
      depends_on: [dqData.code],
      related: [miscData.code],
      goal: "验证远端建卡自动解析关联短号。",
    });
    assert.equal(linkedCreate.isError, false, linkedCreate.text);
    const linkedData = JSON.parse(linkedCreate.text) as { code: string; card_path: string };
    const linkedRawBefore = readFileSync(join(hubDir, linkedData.card_path), "utf8");
    assert.match(linkedRawBefore, /Uses prior results/);
    assert.match(linkedRawBefore, /^related:/m);
    assert.match(linkedRawBefore, /^status:\s*open$/m);
    assert.match(linkedRawBefore, new RegExp(`- \\*\\*依赖\\*\\*：\\[\\[${dqData.code}_`));
    assert.match(linkedRawBefore, new RegExp(`- \\*\\*延续\\*\\*：\\[\\[${miscData.code}_`));
    assert.match(linkedRawBefore, /<!-- \/ad:relations -->/);

    claimPaths({
      agent: "codex",
      sessionId: "s-plan-claim",
      taskRef: linkedData.code,
      paths: ["README.md"],
      intent: "start work on remote plan card",
      projectRoot: hubDir,
      obsidianDir: hubDir,
    });
    const linkedRawAfter = readFileSync(join(hubDir, linkedData.card_path), "utf8");
    // A lease is not an execution event: status, owner and card display stay unchanged.
    assert.equal(linkedRawAfter, linkedRawBefore);
    assert.match(linkedRawAfter, /^status:\s*open$/m);
    assert.match(linkedRawAfter, /^agent:\s*gemini-web:main$/m);
    assert.match(linkedRawAfter, /<b>状态<\/b> 待开始/);
    assert.doesNotMatch(linkedRawAfter, /<!-- ad:status -->|<!-- ad:retained -->/);

    // 3. append_review_note preserves historical content
    const reviewRes = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: miscData.code,
      kind: "review",
      note: "第一条评审意见：结构清晰。",
      review_status: "passed",
      caller_model: "gemini-3-pro",
      request_id: "req-rev-1",
    });
    assert.equal(reviewRes.isError, false, reviewRes.text);
    const cardRaw = readFileSync(join(hubDir, miscData.card_path), "utf8");
    assert.match(cardRaw, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
    assert.match(cardRaw, /^> \[!ad-model\] model\r?\n> `Web` · `Gemini`$/m);
    assert.doesNotMatch(cardRaw, /^### ↳ /m);
    assert.match(cardRaw, /第一条评审意见：结构清晰/);
    assert.match(cardRaw, /验证网页端定稿建卡/);
    assert.doesNotMatch(cardRaw, /<!-- ad:status -->|<!-- ad:retained -->/);
    const updatedAt = /^updated_at: "?([^"\r\n]+)"?$/m.exec(cardRaw)?.[1]?.trim();
    assert.ok(updatedAt, cardRaw);
    assert.ok(cardRaw.includes(`<b>更新</b> ${formatCardMetaStamp(updatedAt)}`), cardRaw);

    // 4. handoff_to_local on Python card writes notice (without FK failure!) & updates ad:next
    const handoffPy = await callTool(server.baseUrl, reviewToken, "handoff_to_local", {
      ref: miscData.code,
      target_agent: "antigravity",
      summary: "请本地 Antigravity 按方案执行验证。",
      suggested_scope: ["src/core/**"],
      acceptance: ["测试全绿"],
      request_id: "req-ho-py-1",
    });
    assert.equal(handoffPy.isError, false, handoffPy.text);
    const agyNotices = takePendingNotices({ projectRoot: hubDir, agent: "antigravity" });
    assert.ok(agyNotices.some((n) => n.kind === "web_handoff" && n.message.includes(miscData.code)));

    // 5. Deck Core task: append_review_note + handoff_to_local + stage_command survive syncObsidianTaskNote
    const slReview = await callTool(server.baseUrl, orchToken, "append_review_note", {
      ref: "task-sl-001",
      kind: "analysis",
      note: "Deck Core 任务分析结论。",
      request_id: "req-sl-rev-1",
    });
    assert.equal(slReview.isError, false, slReview.text);

    const slHandoff = await callTool(server.baseUrl, orchToken, "handoff_to_local", {
      ref: "task-sl-001",
      target_agent: "codex",
      summary: "请 Codex 补跑基准。",
      suggested_scope: ["src/kernels/**"],
      request_id: "req-sl-ho-1",
    });
    assert.equal(slHandoff.isError, false, slHandoff.text);
    const slHandoffData = JSON.parse(slHandoff.text) as { card_path: string };
    const slCardRaw = readFileSync(join(hubDir, slHandoffData.card_path), "utf8");
    assert.match(slCardRaw, /Deck Core 任务分析结论/);
    assert.match(slCardRaw, /请 Codex 补跑基准/);

    const stagedRes = await callTool(server.baseUrl, orchToken, "stage_command", {
      task_ref: "task-sl-001",
      command: "pytest -q tests/test_quant.py",
      purpose: "Verify quantization kernels",
      prerequisites: ["GPU free"],
      request_id: "req-cmd-1",
    });
    assert.equal(stagedRes.isError, false, stagedRes.text);
    const stagedData = JSON.parse(stagedRes.text) as { code?: string | null };
    assert.match(stagedData.code ?? "", /^ad-[a-z0-9]+(?:\.[a-z0-9]+)*$/);
    const cmds = listCommands({ taskId: "task-sl-001" }, hubDir);
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0]!.command, "pytest -q tests/test_quant.py");

    // 5b. A passed review refreshes the Deck Core card's top-level ad:status and ad:next.
    const slPass = await callTool(server.baseUrl, orchToken, "append_review_note", {
      ref: "task-sl-001",
      kind: "acceptance",
      note: "验收通过，允许结案。",
      review_status: "passed",
      caller_model: "gemini-3-pro",
      caller_effort: "high",
      request_id: "req-sl-pass-1",
    });
    assert.equal(slPass.isError, false, slPass.text);
    const slPassData = JSON.parse(slPass.text) as { card_path: string };
    const slPassCard = readFileSync(join(hubDir, slPassData.card_path), "utf8");
    assert.match(slPassCard, /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
    assert.match(slPassCard, /^> \[!ad-model\] model\r?\n> `Web` · `Gemini`$/m);
    assert.doesNotMatch(slPassCard, /^### ↳ Web/m);
    assert.match(slPassCard, /验收通过，允许结案/);
    assert.match(slPassCard, /<!-- ad:done -->\r?\n> \[!ad-evidence\] 交付物/);
    assert.doesNotMatch(slPassCard, /<!-- ad:status -->|<!-- ad:retained -->/);
    assert.doesNotMatch(slPassCard, /^> \[!ad-next\]/m);

    // 6. delegate_task guard: workspace-write without scope is rejected; antigravity is rejected
    const noScope = await callTool(server.baseUrl, orchToken, "delegate_task", {
      agent: "codex",
      workspace: "EX",
      permission: "workspace-write",
      task: "Edit files",
    });
    assert.equal(noScope.isError, true);

    const badAgent = await callTool(server.baseUrl, orchToken, "delegate_task", {
      agent: "antigravity",
      workspace: "EX",
      task: "Should reject",
    });
    assert.equal(badAgent.isError, true);

    const docsDelegate = await callTool(server.baseUrl, orchToken, "delegate_task", {
      agent: "codex",
      workspace: "AgentDeck-Docs",
      task: "Should reject read-only virtual docs workspace",
    });
    assert.equal(docsDelegate.isError, true);
    assert.match(docsDelegate.text, /AgentDeck-Docs/);

    const docsStage = await callTool(server.baseUrl, orchToken, "stage_command", {
      task_ref: "task-sl-001",
      command: "echo test",
      purpose: "Should reject AgentDeck-Docs cwd",
      cwd: "AgentDeck-Docs",
    });
    assert.equal(docsStage.isError, true);
    assert.match(docsStage.text, /AgentDeck-Docs/);

    // 7. Verify multi-client remote-heartbeat.json tracks both gemini-web:main and gemini-web:alt independently
    const hb = JSON.parse(readFileSync(join(hubDir, ".agentdeck/state", "remote-heartbeat.json"), "utf8")) as {
      version: number;
      clients: Record<string, { agentId: string; calls24h: number; lastTool: string }>;
    };
    assert.equal(hb.version, 2);
    assert.equal(hb.clients["gemini-web:main"]!.calls24h >= 3, true);
    assert.equal(hb.clients["gemini-web:alt"]!.calls24h >= 3, true);
    assert.equal(existsSync(join(hubDir, ".agentdeck/state", "remote-audit.jsonl")), true);
  });

  test("remote planning writes to Other Tasks in an established Chinese vault", async () => {
    const inbox = join(hubDir, "Other Tasks");
    mkdirSync(inbox);
    try {
      const result = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
        title: "已存在的收件目录",
        goal: "验证网页端建卡路径。",
      });
      assert.equal(result.isError, false, result.text);
      const data = JSON.parse(result.text);
      assert.match(data.card_path, /^Other Tasks\//);
      assert.match(readFileSync(join(hubDir, data.card_path), "utf8"), /<b>项目<\/b> Other Tasks/);
    } finally {
      rmSync(inbox, { recursive: true, force: true });
    }
  });

  test("unifies goal/constraints/acceptance auto-splitting and merges Web plan+handoff into one H2", async () => {
    const createRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "排版统一与拆条回归",
      goal: "完成统一排版：(1) 保留 https://a.b/x?m=1;n=2 与 `code; bar`；(2) 支持 [[ad-3thp_测试|双链;保护]]",
      constraints: "1. 严守单卡模式。2. 保留 v4.1 与 127.0.0.1:3847。",
      acceptance: "1. typecheck 0 errors。2. 全量测试通过。",
      note: "定稿说明：(1) 统一 Callout；(2) 列表化交接",
      request_id: "req-fmt-plan-1",
    });
    assert.equal(createRes.isError, false, createRes.text);
    const created = JSON.parse(createRes.text) as { code: string; card_path: string };

    // Immediate handoff merges into the top ## Web entry (Scheme 2)
    const handoffRes = await callTool(server.baseUrl, reviewToken, "handoff_to_local", {
      ref: created.code,
      target_agent: "antigravity",
      summary: "请本地执行：(1) 改造写卡器；(2) 补充单测",
      suggested_scope: ["a.ts", "b.ts", "c.ts", "d.ts"],
      acceptance: ["typecheck 通过", "单测全绿"],
      request_id: "req-fmt-ho-1",
    });
    assert.equal(handoffRes.isError, false, handoffRes.text);

    // Subsequent review starts a separate ## Web H2 above
    const reviewRes = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: created.code,
      kind: "review",
      note: "评审通过：1) 保护 URL；2) 标题降级为 H3",
      review_status: "passed",
      request_id: "req-fmt-rev-1",
    });
    assert.equal(reviewRes.isError, false, reviewRes.text);

    const cardText = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.match(
      cardText,
      /<!-- ad:goal -->\n> \[!ad-goal\] 核心目标\n> 完成统一排版：\n> - 保留 https:\/\/a\.b\/x\?m=1;n=2 与 `code; bar`\n> - 支持 \[\[ad-3thp_测试\|双链;保护\]\]\n<!-- \/ad:goal -->/,
    );
    assert.match(
      cardText,
      /<!-- ad:constraints -->\n> \[!ad-constraint\] 方案边界与关键约束\n> - 严守单卡模式。\n> - 保留 v4\.1 与 127\.0\.0\.1:3847。\n<!-- \/ad:constraints -->/,
    );
    assert.match(
      cardText,
      /<!-- ad:acceptance -->\n> \[!ad-acceptance\] 验收标准\n> - typecheck 0 errors。\n> - 全量测试通过。\n<!-- \/ad:acceptance -->/,
    );
    // 2 H2 entries total: merged plan+handoff, and review above it, separated by ---
    assert.equal(cardText.match(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/gm)?.length, 2);
    assert.doesNotMatch(cardText, /<!-- ad:status -->|<!-- ad:retained -->/);
    assert.match(cardText, /<!-- ad:interactions -->[\s\S]*?## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[\s\S]*?\n---\n[\s\S]*?## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.match(cardText, /^> \[!ad-model\] model\r?\n> `Web` · `Gemini`$/m);
    assert.doesNotMatch(cardText, /^### ↳ /m);
    assert.match(cardText, /> \[!ad-dispatch\]- 传达命令\r?\n/);
    assert.doesNotMatch(cardText, /> \[!ad-dispatch\]- 传达命令 → /);
    assert.doesNotMatch(cardText, /未知|默认/);
    assert.doesNotMatch(cardText, /^### gemini-web:main（/m);
    assert.match(cardText, /- \*\*行动指令\*\*：请本地执行：\n>   - 改造写卡器\n>   - 补充单测/);
    assert.doesNotMatch(cardText, /> \[!ad-dispatch\]- 传达命令[\s\S]*?\*\*验收标准\*\*/);
    assert.match(cardText, /- \*\*建议 Scope\*\*：\n>   - `a\.ts`/);

    // Second handoff merges into the top append_review_note entry (still 2 H2s) without target_agent
    const longHandoff = await callTool(server.baseUrl, reviewToken, "handoff_to_local", {
      ref: created.code,
      summary: "请本地修复渲染缺陷。第二句说明背景。\n- 列表项不应在主时间线展开\n- 第二项也不应展开",
      suggested_scope: ["src/a.ts"],
      acceptance: ["全量单测通过"],
      request_id: "req-fmt-ho-2",
    });
    assert.equal(longHandoff.isError, false, longHandoff.text);
    const updatedText = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.equal(updatedText.match(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/gm)?.length, 2);
    assert.match(updatedText, /> \[!ad-dispatch\]- 传达命令\r?\n/);
    assert.doesNotMatch(updatedText, /交接目标/);
    assert.doesNotMatch(updatedText, /^### ↳ /m);
    assert.doesNotMatch(updatedText, /^- 列表项不应在主时间线展开$/m);
    assert.doesNotMatch(updatedText, /未知|默认|gemini-web:main · Gemini/);
  });

  test("broadcast web handoffs appear in the workstate snapshot and summary mode reads the card", async () => {
    // Verify broadcast web_handoff (target_agent omitted) sets handoff_pending and is surfaced in snapshot + takePendingNotices
    const cardRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "广播交接测试卡",
      goal: "验证广播交接在工作状态快照中的显示",
      request_id: "memo-card-1",
    });
    const cardData = JSON.parse(cardRes.text) as { code: string; card_path: string };
    const handoffRequest = {
      ref: cardData.code,
      summary: "请任意本地端接手执行验证",
      request_id: "memo-ho-1",
    };
    const hoRes = await callTool(server.baseUrl, reviewToken, "handoff_to_local", handoffRequest);
    const repeated = await callTool(server.baseUrl, reviewToken, "handoff_to_local", handoffRequest);
    assert.equal(repeated.isError, false, repeated.text);
    assert.equal(JSON.parse(repeated.text).action, "deduplicated");
    assert.equal(JSON.parse(repeated.text).notice_id, JSON.parse(hoRes.text).notice_id);
    assert.equal(hoRes.isError, false, hoRes.text);

    const cardMd = readFileSync(join(hubDir, cardData.card_path), "utf8");
    assert.match(cardMd, /^handoff_pending: true$/m);

    const snapRes = await callTool(server.baseUrl, reviewToken, "read_workstate_snapshot", {});
    assert.equal(snapRes.isError, false, snapRes.text);
    const snap = JSON.parse(snapRes.text) as {
      pending_handoffs: { web_handoffs: Array<{ card_code?: string; broadcast?: boolean }> };
    };
    assert.ok(
      snap.pending_handoffs.web_handoffs.some((h) => h.card_code === cardData.code && h.broadcast === true),
    );

    // Delegated sub-worker (with taskId) must NOT swallow controller broadcast notice
    const workerNotices = takePendingNotices({ projectRoot: hubDir, agent: "codex", taskId: "worker-task-1" });
    assert.equal(workerNotices.some((n) => n.kind === "web_handoff" && n.message.includes(cardData.code)), false);

    // Interactive controller (no taskId) receives broadcast web_handoff
    const ctrlNotices = takePendingNotices({ projectRoot: hubDir, agent: "codex" });
    assert.ok(ctrlNotices.some((n) => n.kind === "web_handoff" && n.message.includes(cardData.code)));

    // Phase 2: streamlined validations allow short goals while hard safety boundaries still reject dead links & escaping paths
    const shortGoalRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "短目标放行测试",
      goal: "待定",
    });
    assert.equal(shortGoalRes.isError, false, shortGoalRes.text);

    const deadLinkRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "死双链拦截测试",
      goal: "验证不存在的 derived_from 会被拒绝",
      relation_evidence: "Uses prior results",
      derived_from: ["ad-nonexistent99"],
    });
    assert.equal(deadLinkRes.isError, true);

    const badScopeHo = await callTool(server.baseUrl, reviewToken, "handoff_to_local", {
      ref: cardData.code,
      summary: "请执行绝对路径越界校验测试",
      suggested_scope: ["D:/abs/path.ts"],
    });
    assert.equal(badScopeHo.isError, true);

    const hoParsed = JSON.parse(hoRes.text) as { warnings?: string[] };
    assert.ok(Array.isArray(hoParsed.warnings) && hoParsed.warnings.length > 0);

    const cardSummaryRes = await callTool(server.baseUrl, reviewToken, "read_task_card", {
      ref: cardData.code,
      recent_rounds: 1,
    });
    assert.equal(cardSummaryRes.isError, false, cardSummaryRes.text);
    const cardSummary = JSON.parse(cardSummaryRes.text) as {
      view: string;
      overview: { goal?: string; next?: string };
      recent_interactions: { total_rounds: number; returned_rounds: number };
    };
    assert.equal(cardSummary.view, "summary");
    assert.ok(cardSummary.overview.goal?.includes("验证广播交接在工作状态快照中的显示"));
    assert.equal(cardSummary.recent_interactions.total_rounds >= 1, true);
    assert.equal(cardSummary.recent_interactions.returned_rounds, 1);

    // Closure loop: target_status is rejected unless review_status === "passed", and closes Python card cleanly when passed
    const badClose = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: cardData.code,
      kind: "acceptance",
      note: "尝试未通过就结案",
      review_status: "failed",
      target_status: "closed",
    });
    assert.equal(badClose.isError, true);

    const badCloseNoVerdict = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: cardData.code,
      kind: "acceptance",
      note: "尝试无复核结论就结案",
      target_status: "completed",
    });
    assert.equal(badCloseNoVerdict.isError, true);

    const okClose = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: cardData.code,
      kind: "acceptance",
      note: "验收通过并一键结案",
      review_status: "passed",
      target_status: "closed",
    });
    assert.equal(okClose.isError, false, okClose.text);
    const closedParsed = JSON.parse(okClose.text) as { status?: string; review_status?: string };
    assert.equal(closedParsed.status, "closed");
    assert.equal(closedParsed.review_status, "passed");
    const closedCardRaw = readFileSync(join(hubDir, cardData.card_path), "utf8");
    assert.match(closedCardRaw, /^status:\s*closed$/m);
    assert.equal(/^handoff_pending:/m.test(closedCardRaw), false);
    assert.ok(closedCardRaw.includes("已结案"));
    assert.match(closedCardRaw, /<b>状态<\/b>\s*已结案/);
  });

  test("append_review_note syncs terminal status to SQLite for python cards and refreshes ad:meta status label", async () => {
    const syncTaskId = "plan-sync-test-1";
    const syncCode = "ad-syn1";
    const syncRelPath = `其他任务/${syncCode}_SQLite同步与meta重绘回归.md`;
    const syncFullPath = join(hubDir, syncRelPath);
    const nowIso = new Date().toISOString();

    writeFileSync(
      syncFullPath,
      [
        "---",
        "source: python",
        `task_id: ${syncTaskId}`,
        `code: ${syncCode}`,
        "title: SQLite同步与meta重绘回归",
        "project: null",
        "status: in_progress",
        "review_status: pending",
        "agent: antigravity",
        `created_at: ${nowIso}`,
        `updated_at: ${nowIso}`,
        "---",
        `<div class="ad-header"><span class="ad-code">${syncCode}</span><span class="ad-title">SQLite同步与meta重绘回归</span></div>`,
        "",
        "<!-- ad:meta -->",
        '<div class="ad-meta" data-focus="next"><span><b>项目</b> 其他任务</span><span><b>状态</b> 进行中</span><span><b>更新</b> 11-30 21:00</span></div>',
        "<!-- /ad:meta -->",
        "",
        "# 任务概览",
        "",
        "<!-- ad:status -->",
        "> [!ad-status] 当前状态",
        "> `▶ 进行中` · 复核 `◷ 待审`",
        "<!-- /ad:status -->",
        "",
        "<!-- ad:next -->",
        "> [!ad-next] 下一步",
        "> - 进行中",
        "<!-- /ad:next -->",
        "",
        "# 进展与执行记录",
        "<!-- ad:interactions -->",
        "",
      ].join("\n"),
      "utf8",
    );

    const db = openDatabase(hubDir);
    try {
      db.prepare(`
        INSERT INTO tasks (id, agent, prompt, task_file, log_path, status, title, mirror_path, source_root, created_at, updated_at)
        VALUES (?, 'antigravity', 'sync regression', ?, ?, 'running', 'SQLite同步与meta重绘回归', ?, ?, ?, ?)
      `).run(
        syncTaskId,
        join(hubDir, ".agentdeck/state", "tasks", `${syncTaskId}.md`),
        join(hubDir, ".agentdeck/state", "tasks", `${syncTaskId}.log`),
        syncRelPath,
        hubDir,
        nowIso,
        nowIso,
      );
    } finally {
      db.close();
    }

    const closeRes = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: syncCode,
      kind: "acceptance",
      note: "验证 python 卡命中 SQLite 行时终态同步与 ad:meta 重绘",
      review_status: "passed",
      target_status: "closed",
    });
    assert.equal(closeRes.isError, false, closeRes.text);

    const updatedCard = readFileSync(syncFullPath, "utf8");
    assert.match(updatedCard, /^status:\s*closed$/m);
    assert.match(updatedCard, /<b>状态<\/b>\s*已结案/);
    assert.equal(/<b>状态<\/b>\s*进行中/.test(updatedCard), false);

    const dbAfter = openDatabase(hubDir);
    const row = dbAfter.prepare("SELECT status FROM tasks WHERE id = ?").get(syncTaskId) as { status: string } | undefined;
    dbAfter.close();
    assert.equal(row?.status, "closed");

    const activeList = await callTool(server.baseUrl, reviewToken, "read_workstate_snapshot", { status: "active" });
    assert.equal(activeList.isError, false, activeList.text);
    const activeData = JSON.parse(activeList.text) as { tasks: Array<{ task_id?: string; code?: string }> };
    assert.equal(activeData.tasks.some((t) => t.task_id === syncTaskId || t.code === syncCode), false);

    const snapshotRes = await callTool(server.baseUrl, reviewToken, "read_workstate_snapshot", {});
    assert.equal(snapshotRes.isError, false, snapshotRes.text);
    const snapshot = JSON.parse(snapshotRes.text) as { active_tasks: Array<{ task_id?: string; code?: string }> };
    assert.equal(snapshot.active_tasks.some((t) => t.task_id === syncTaskId || t.code === syncCode), false);

    // Also verify Deck Core-native card closing renders ad:meta 状态 as 已关闭
    const slTaskId = "sl-close-meta-1";
    const dbSl = openDatabase(hubDir);
    try {
      dbSl.prepare(`
        INSERT INTO tasks (id, agent, prompt, task_file, log_path, status, title, source_root, created_at, updated_at)
        VALUES (?, 'codex', 'agentdeck close meta', ?, ?, 'completed', 'AgentDeck关闭meta测试', ?, ?, ?)
      `).run(
        slTaskId,
        join(hubDir, ".agentdeck/state", "tasks", `${slTaskId}.md`),
        join(hubDir, ".agentdeck/state", "tasks", `${slTaskId}.log`),
        hubDir,
        nowIso,
        nowIso,
      );
    } finally {
      dbSl.close();
    }

    const slCloseRes = await callTool(server.baseUrl, orchToken, "append_review_note", {
      ref: slTaskId,
      kind: "acceptance",
      note: "Deck Core 卡片关闭验证",
      review_status: "passed",
      target_status: "closed",
    });
    assert.equal(slCloseRes.isError, false, slCloseRes.text);
    const slCloseData = JSON.parse(slCloseRes.text) as { card_path: string };
    const slCardRaw = readFileSync(join(hubDir, slCloseData.card_path), "utf8");
    assert.match(slCardRaw, /<b>状态<\/b>\s*已结案/);
  });

  test("upsert_plan_card and append_review_note render custom-titled [!ad-attachment]- blocks cleanly", async () => {
    const latexBody = [
      "% !TeX program = xelatex",
      "\\documentclass{article}",
      "",
      "  \\begin{itemize}",
      "    \\item first",
      "  \\end{itemize}",
    ].join("\n");

    const createRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "attachment-callout-test",
      goal: "Verify custom-titled [!ad-attachment]- rendering across remote write tools",
      attachment_title: "实验对比报告 LaTeX 源码（点击展开）",
      attachment_body: latexBody,
      attachment_lang: "latex",
      request_id: "req-att-create",
    });
    assert.equal(createRes.isError, false, createRes.text);
    const created = JSON.parse(createRes.text) as { code: string; card_path: string };
    const createdText = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.match(
      createdText,
      /> \[!ad-attachment\]- 实验对比报告 LaTeX 源码（点击展开）\r?\n> ```latex\r?\n> % !TeX program = xelatex\r?\n> \\documentclass\{article\}\r?\n>\r?\n>   \\begin\{itemize\}\r?\n>     \\item first\r?\n>   \\end\{itemize\}\r?\n> ```/,
    );

    const reviewRes = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: created.code,
      kind: "analysis",
      note: "补充 YAML 配置归档",
      attachment_title: "模型路由配置片段",
      attachment_body: "  primary: gpt-6.2-sol\n  fallback: deepseek-v4.1-flash",
      attachment_lang: "yaml",
      request_id: "req-att-review",
    });
    assert.equal(reviewRes.isError, false, reviewRes.text);
    const updatedText = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.match(
      updatedText,
      /> \[!ad-attachment\]- 模型路由配置片段\r?\n> ```yaml\r?\n>   primary: gpt-6\.2-sol\r?\n>   fallback: deepseek-v4\.1-flash\r?\n> ```/,
    );
    assert.doesNotMatch(updatedText, /> -   primary: gpt-6\.2-sol/);

    const badAttachment = await callTool(server.baseUrl, reviewToken, "append_review_note", {
      ref: created.code,
      kind: "review",
      note: "missing body",
      attachment_title: "缺少正文",
    });
    assert.equal(badAttachment.isError, true);

    const slTaskId = "sl-attachment-1";
    const nowIso = new Date().toISOString();
    const dbSl = openDatabase(hubDir);
    try {
      dbSl.prepare(`
        INSERT INTO tasks (id, agent, prompt, task_file, log_path, status, title, source_root, created_at, updated_at)
        VALUES (?, 'codex', 'agentdeck attachment test', ?, ?, 'completed', 'AgentDeck附件渲染测试', ?, ?, ?)
      `).run(
        slTaskId,
        join(hubDir, ".agentdeck/state", "tasks", `${slTaskId}.md`),
        join(hubDir, ".agentdeck/state", "tasks", `${slTaskId}.log`),
        hubDir,
        nowIso,
        nowIso,
      );
    } finally {
      dbSl.close();
    }

    const slReviewRes = await callTool(server.baseUrl, orchToken, "append_review_note", {
      ref: slTaskId,
      kind: "analysis",
      note: "附 Deck Core 对比报告",
      attachment_title: "对比报告原文",
      attachment_body: "Line 1\n\nLine 2",
      request_id: "req-att-sl-review",
    });
    assert.equal(slReviewRes.isError, false, slReviewRes.text);
    const slCardPath = (JSON.parse(slReviewRes.text) as { card_path: string }).card_path;
    const slCardText = readFileSync(join(hubDir, slCardPath), "utf8");
    assert.match(slCardText, /> \[!ad-attachment\]- 对比报告原文\r?\n> Line 1\r?\n>\r?\n> Line 2/);

    // Test handoff_title/handoff_body normal Markdown + attachment_lang:"markdown" + displaced checkpoints in ad:retained + resume reading
    const mdPlanRes = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      ref: created.code,
      note: "补充网页端阶段共识",
      goal: "Verify cross-end handoff appendix and clean checkpoint retention.",
      handoff_title: "Web 阶段接力附录",
      handoff_body: "## 已确认事项\n\n- 保持倒序\n- 仅代码加围栏",
      attachment_title: "Markdown 附录不套围栏",
      attachment_body: "### 小节\n\n- 原样渲染",
      attachment_lang: "markdown",
      request_id: "req-handoff-md-1",
    });
    assert.equal(mdPlanRes.isError, false, mdPlanRes.text);
    const mdCardText = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.match(mdCardText, /> \[!ad-handoff\]- Web 阶段接力附录\r?\n> #### 已确认事项/);
    assert.match(mdCardText, /> \[!ad-attachment\]- Markdown 附录不套围栏\r?\n> ### 小节/);
    assert.doesNotMatch(mdCardText, /```markdown/);
    const timelinePart = mdCardText.split("# 进展与执行记录")[1]!.split("# 补充细节")[0]!;
    assert.doesNotMatch(timelinePart, /Previous checkpoint/);
    assert.doesNotMatch(mdCardText, /<!-- ad:retained -->|<!-- ad:status -->/);

    const resumedRes = await callTool(server.baseUrl, reviewToken, "read_task_card", {
      ref: created.code,
      view: "resume",
    });
    assert.equal(resumedRes.isError, false, resumedRes.text);
    const resumedJson = JSON.parse(resumedRes.text) as {
      handoff_context?: Array<{ kind: string; title: string; content: string }>;
    };
    assert.ok(resumedJson.handoff_context?.some((item) => item.kind === "handoff" && item.title === "Web 阶段接力附录"));
    assert.ok(resumedJson.handoff_context?.some((item) => item.kind === "attachment" && item.title === "Markdown 附录不套围栏"));
  });

  test("delegate_task resolves default model from agents.yaml and backfills single Web child onto parent card", async () => {
    const planRes = await callTool(server.baseUrl, orchToken, "upsert_plan_card", {
      title: "web-delegate-default-model-backfill",
      goal: "Verify Web delegate_task resolves default model and renders ### Subagent 1 on parent card.",
      request_id: "req-del-bf-plan",
    });
    assert.equal(planRes.isError, false, planRes.text);
    const planCard = JSON.parse(planRes.text) as { code: string; card_path: string; task_id: string };

    const fixturePath = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));
    const customConfig = join(hubDir, "delegate-agents.yaml");
    writeFileSync(
      customConfig,
      [
        "version: 1",
        "agents:",
        "  dsh:",
        "    displayName: DeepSeek Harness",
        `    command: ${JSON.stringify(process.execPath)}`,
        "    run:",
        `      args: [${JSON.stringify(fixturePath)}, "codex-jsonl", "{prompt}"]`,
        "    resume:",
        `      args: [${JSON.stringify(fixturePath)}, "codex-jsonl", "{prompt}", "{session}"]`,
        "    tiers:",
        "      balanced: { model: dsh-fixture-default, effort: high }",
        "    modelDefaults: { model: dsh-fixture-default, effort: high }",
        "    modelEnv:",
        "      model: DSH_MODEL",
        "      effort: DSH_REASONING_EFFORT",
        "    output: codex-jsonl",
        "    instructionsFile: AGENTS.md",
      ].join("\n"),
      "utf8",
    );

    const prevConfig = process.env.AGENTDECK_AGENTS_CONFIG;
    const prevObsidian = process.env.AGENTDECK_OBSIDIAN_DIR;
    process.env.AGENTDECK_AGENTS_CONFIG = customConfig;
    process.env.AGENTDECK_OBSIDIAN_DIR = hubDir;
    try {
      const dispatchRequest = {
        agent: "dsh",
        workspace: "EX",
        parent: planCard.code,
        no_card: true,
        override_allowance: true,
        allowance_override_reason: "Automated test override",
        task: "Run single Web-delegated inspection",
        request_id: "req-del-bf-1",
      };
      const delRes = await callTool(server.baseUrl, orchToken, "delegate_task", dispatchRequest);
      const repeated = await callTool(server.baseUrl, orchToken, "delegate_task", dispatchRequest);
      assert.equal(repeated.isError, false, repeated.text);
      assert.equal(JSON.parse(repeated.text).action, "deduplicated");
      assert.equal(JSON.parse(repeated.text).task_id, JSON.parse(delRes.text).task_id);
      const conflicting = await callTool(server.baseUrl, orchToken, "delegate_task", { ...dispatchRequest, task: "Changed request" });
      assert.equal(conflicting.isError, true);
      assert.equal(delRes.isError, false, delRes.text);
      const delData = JSON.parse(delRes.text) as { task_id: string; model: string | null; effort?: string };
      assert.equal(delData.model, "dsh-fixture-default");
      assert.equal(delData.effort, "high");

      const deadline = Date.now() + 25_000;
      let parentText = "";
      while (Date.now() < deadline) {
        parentText = readFileSync(join(hubDir, planCard.card_path), "utf8");
        if (parentText.includes(`<!-- ad:sub:${delData.task_id} -->`)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const child = getTask(delData.task_id, hubDir);
      assert.equal(child.status, "completed", child.error ?? "child worker did not complete");
      assert.match(parentText, new RegExp(`<!-- ad:sub:${delData.task_id} -->`), listTaskNotices(delData.task_id, hubDir).map(n => n.message).join("\n"));
      assert.match(parentText, /> \[!ad-model\] model\r?\n> `Web` · `Gemini`/);
      assert.match(parentText, /> \[!ad-collab\]- 协作过程/);
      assert.match(parentText, /> \*\*1\.\*\* `[^`]+` · \*\*DSH\*\* \(`dsh-fixture-default` · `high`\)/);
      assert.match(parentText, /> > \[!ad-dispatch\]- 原始派单/);
      assert.match(parentText, /> > \[!ad-reply\]- 真实回复/);
      assert.match(parentText, /> > \[!ad-trace\]- 执行细节/);
      assert.doesNotMatch(parentText, /^### Subagent 1$/m);
    } finally {
      if (prevConfig === undefined) delete process.env.AGENTDECK_AGENTS_CONFIG;
      else process.env.AGENTDECK_AGENTS_CONFIG = prevConfig;
      if (prevObsidian === undefined) delete process.env.AGENTDECK_OBSIDIAN_DIR;
      else process.env.AGENTDECK_OBSIDIAN_DIR = prevObsidian;
    }
  });
  test("planning routes reuse, ambiguous duplicates, approval and evidence", async () => {
    const plan = (args: Record<string, unknown>) => callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "Route isolated sample", goal: "Exercise reuse decisions.", ...args,
    });
    const first = JSON.parse((await plan({})).text);
    assert.ok(first.task_id);
    assert.equal(JSON.parse((await plan({ title: "ROUTE isolated sample" })).text).task_id, first.task_id);
    assert.equal((await plan({ parent: first.code })).isError, true);
    assert.equal((await plan({ related: [first.code] })).isError, true);
    assert.equal((await plan({ ref: first.code, related: [first.code], relation_evidence: "self" })).isError, true);
    // Fuzzy substring title no longer blocks new card creation, and relation_evidence is optional
    const similarOk = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      title: "Route isolated sample follow-up",
      related: [first.code],
      request_id: "route-similar-ok",
    });
    assert.equal(similarOk.isError, false, similarOk.text);
    const similarCard = readFileSync(join(hubDir, JSON.parse(similarOk.text).card_path), "utf8");
    assert.match(similarCard, new RegExp(`Relations ${first.code}`));
    const next = { new_deliverable: true, request_id: "route-independent" };
    const second = JSON.parse((await plan(next)).text);
    assert.ok(second.task_id && second.task_id !== first.task_id);
    assert.equal(JSON.parse((await plan(next)).text).task_id, second.task_id);
    assert.equal((await plan({})).isError, true);
  });

  test("coordinator plan writes use their own lifecycle and reject remote worker or command binding", async () => {
    const create = () => callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      workspace: "EX", title: "Coordinator branch", user_approved: true, ad_type: "sub_hub", goal: "Coordinate child planning.",
      notes: "Preserve this conclusion.", request_id: "coord-plan",
    });
    const created = await create();
    assert.equal(created.isError, false, created.text);
    const hub = JSON.parse(created.text);
    assert.equal(hub.ad_type, "sub_hub");
    assert.equal(hub.status, "active");
    assert.equal(JSON.parse((await create()).text).action, "deduplicated");
    const archived = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", { ref: hub.code, status: "archived" });
    assert.equal(archived.isError, false, archived.text);
    assert.equal(JSON.parse(archived.text).status, "archived");
    for (const [suffix, explicit] of [[".2", false], [".3", true]] as const) {
      const result = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
        title: "Numbered child " + suffix, goal: "Verify independent card ancestry.",
        code: hub.code + suffix, ...(explicit ? { parent: hub.code } : {}),
        ...(explicit ? {} : { workspace: "EX" }),
      });
      assert.equal(result.isError, false, result.text);
      const body = readFileSync(join(hubDir, JSON.parse(result.text).card_path), "utf8");
      assert.ok(body.split("\n").some(line => line.startsWith("parent:") && line.includes(hub.code)), body.slice(0, 400));
      if (explicit) {
        assert.match(body, /^workspace:\s*\S+/m);
      }
    }
    const note = readFileSync(join(hubDir, hub.card_path), "utf8");
    assert.match(note, /<!-- ad:hub-notes -->[\s\S]*Preserve this conclusion\./);
    assert.doesNotMatch(note, /ad:hub-stats|ad-hub-archive/);
    for (const [name, params] of [
      ["delegate_task", { agent: "codex", task: "Verify the coordinator binding.", workspace: "EX", parent: hub.code, no_card: true }],
      ["stage_command", { task_ref: hub.task_id, command: "echo check", purpose: "Verify the command guard." }],
      ["append_review_note", { ref: hub.code, kind: "acceptance", note: "Check guard", review_status: "passed", target_status: "closed" }],
    ] as const) {
      const refused = await callTool(server.baseUrl, orchToken, name, params);
      assert.equal(refused.isError, true, refused.text);
      assert.match(refused.text, /Coordinator card/);
    }
  });

  test("brain mode: transition_card_status, re-parent, task->sub_hub upgrade, handoff overwrite/withdraw, update_context_chunk, manage_shared_notes", async () => {
    // 1. Create parent sub_hub and child execution card
    const hubA = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      workspace: "EX",
      ad_type: "sub_hub",
      title: "Brain Coordinator A",
      goal: "Coordinate A.",
      request_id: "brain-hub-a",
    })).text) as { code: string; task_id: string };
    const hubB = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      workspace: "EX",
      ad_type: "sub_hub",
      title: "Brain Coordinator B",
      goal: "Coordinate B.",
      request_id: "brain-hub-b",
    })).text) as { code: string; task_id: string };

    const childRes = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      parent: hubA.code,
      title: "Brain Child Task",
      goal: "Exercise transition and reparent.",
      request_id: "brain-child-1",
    });
    assert.equal(childRes.isError, false, childRes.text);
    const child = JSON.parse(childRes.text) as { code: string; task_id: string; card_path: string };

    // 2. transition_card_status: close then reopen, plus sub_hub archive/active, plus running-task guard
    const closeRes = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: child.code,
      target_status: "closed",
      reason: "Completed scope directly.",
    });
    assert.equal(closeRes.isError, false, closeRes.text);
    assert.equal(JSON.parse(closeRes.text).status, "closed");
    assert.match(readFileSync(join(hubDir, child.card_path), "utf8"), /状态流转.*open.*closed.*Completed scope directly/);

    const reopenRes = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: child.code,
      target_status: "open",
      reason: "Reopened for follow-up tweak.",
    });
    assert.equal(reopenRes.isError, false, reopenRes.text);
    assert.equal(JSON.parse(reopenRes.text).status, "open");
    assert.match(readFileSync(join(hubDir, child.card_path), "utf8"), /^status:\s*open$/m);

    // Running-task guard blocks non-forced transition when a worker run is active, allows force=true
    const dbRun = openDatabase(hubDir);
    dbRun.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(child.task_id);
    dbRun.prepare(
      "INSERT INTO task_runs (task_id, agent, status, started_at) VALUES (?, 'codex', 'running', ?)",
    ).run(child.task_id, new Date().toISOString());
    dbRun.close();
    const blockedTrans = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: child.code,
      target_status: "deferred",
      reason: "Try pause",
    });
    assert.equal(blockedTrans.isError, true);
    const forcedTrans = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: child.code,
      target_status: "deferred",
      reason: "Force pause",
      force: true,
    });
    assert.equal(forcedTrans.isError, false, forcedTrans.text);
    assert.equal(JSON.parse(forcedTrans.text).status, "deferred");
    const dbDoneRun = openDatabase(hubDir);
    dbDoneRun.prepare("UPDATE task_runs SET status = 'completed' WHERE task_id = ?").run(child.task_id);
    dbDoneRun.close();

    const hubArchive = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: hubB.code,
      target_status: "archived",
      reason: "Archive check",
    });
    assert.equal(hubArchive.isError, false, hubArchive.text);
    assert.equal(JSON.parse(hubArchive.text).status, "archived");
    const hubReactivate = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: hubB.code,
      target_status: "active",
      reason: "Reactivate for child attach",
    });
    assert.equal(hubReactivate.isError, false, hubReactivate.text);

    // 3. Re-parent existing card from hubA -> hubB (and reject reviewToken without brain scope or self-parent)
    const reviewReparentDenied = await callTool(server.baseUrl, reviewToken, "upsert_plan_card", {
      ref: child.code,
      parent: hubB.code,
    });
    assert.equal(reviewReparentDenied.isError, true);

    const selfParentDenied = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      ref: child.code,
      parent: child.code,
    });
    assert.equal(selfParentDenied.isError, true);

    const reparentOk = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      ref: child.code,
      parent: hubB.code,
      request_id: "brain-reparent-b",
    });
    assert.equal(reparentOk.isError, false, reparentOk.text);
    assert.match(readFileSync(join(hubDir, child.card_path), "utf8"), new RegExp(`^parent:\\s*${hubB.code}$`, "m"));

    // 4. Upgrade execution task -> sub_hub preserves history & rejects task-parent inheritance
    const taskParent = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      workspace: "EX",
      title: "Execution Task Parent",
      goal: "Top task.",
      request_id: "brain-task-parent",
    })).text) as { code: string };
    const taskChild = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      parent: taskParent.code,
      title: "Execution Task Child",
      goal: "Nested under execution task.",
      request_id: "brain-task-child",
    })).text) as { code: string };
    const badUpgradeRes = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      ref: taskChild.code,
      ad_type: "sub_hub",
    });
    assert.equal(badUpgradeRes.isError, true);

    const upgradeRes = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      ref: child.code,
      ad_type: "sub_hub",
      notes: "Upgraded to coordinator.",
    });
    assert.equal(upgradeRes.isError, false, upgradeRes.text);
    const upgradeJson = JSON.parse(upgradeRes.text);
    assert.equal(upgradeJson.action, "upgraded");
    assert.equal(upgradeJson.ad_type, "sub_hub");
    const upgradedMd = readFileSync(join(hubDir, child.card_path), "utf8");
    assert.match(upgradedMd, /^ad_type:\s*"?sub_hub"?$/m);
    assert.match(upgradedMd, /<!-- ad:hub-notes -->/);
    assert.match(upgradedMd, /<!-- ad:interactions -->/);

    // 5. handoff_to_local overwrite and withdraw unconsumed notice
    const hoCard = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      workspace: "EX",
      title: "Handoff Mutable Card",
      goal: "Test handoff overwrite and withdraw.",
      request_id: "brain-ho-card",
    })).text) as { code: string; card_path: string };

    const firstHo = await callTool(server.baseUrl, brainToken, "handoff_to_local", {
      ref: hoCard.code,
      summary: "Initial handoff instructions to be replaced.",
      request_id: "ho-1",
    });
    assert.equal(firstHo.isError, false, firstHo.text);
    const firstNoticeId = JSON.parse(firstHo.text).notice_id as number;

    const overwriteHo = await callTool(server.baseUrl, brainToken, "handoff_to_local", {
      ref: hoCard.code,
      action: "overwrite",
      summary: "Updated handoff instructions after planning review.",
      request_id: "ho-2",
    });
    assert.equal(overwriteHo.isError, false, overwriteHo.text);
    const overwriteJson = JSON.parse(overwriteHo.text) as { action: string; superseded_notice_ids: number[]; notice_id: number };
    assert.equal(overwriteJson.action, "overwritten");
    assert.ok(overwriteJson.superseded_notice_ids.includes(firstNoticeId));
    assert.notEqual(overwriteJson.notice_id, firstNoticeId);

    const withdrawHo = await callTool(server.baseUrl, brainToken, "handoff_to_local", {
      ref: hoCard.code,
      action: "withdraw",
      summary: "Cancel pending local handoff.",
      request_id: "ho-3",
    });
    assert.equal(withdrawHo.isError, false, withdrawHo.text);
    const withdrawJson = JSON.parse(withdrawHo.text) as { action: string; withdrawn_notice_ids: number[] };
    assert.equal(withdrawJson.action, "withdrawn");
    assert.ok(withdrawJson.withdrawn_notice_ids.includes(overwriteJson.notice_id));
    assert.equal(/^handoff_pending:/m.test(readFileSync(join(hubDir, hoCard.card_path), "utf8")), false);

    // Retry with same request_id deduplicates, whereas new request_id fails when already withdrawn
    const withdrawRetry = await callTool(server.baseUrl, brainToken, "handoff_to_local", {
      ref: hoCard.code,
      action: "withdraw",
      request_id: "ho-3",
    });
    assert.equal(withdrawRetry.isError, false, withdrawRetry.text);
    assert.equal(JSON.parse(withdrawRetry.text).action, "deduplicated");

    const withdrawAgain = await callTool(server.baseUrl, brainToken, "handoff_to_local", {
      ref: hoCard.code,
      action: "withdraw",
      request_id: "ho-4",
    });
    assert.equal(withdrawAgain.isError, true);

    // 6. update_context_chunk & manage_shared_notes
    const chunkRes = await callTool(server.baseUrl, brainToken, "update_context_chunk", {
      id: "decisions",
      title: "Project Decisions",
      read_when: "Making architecture choices.",
      content: "# Project Decisions\n\n- Recorded from brain mode.\n",
    });
    assert.equal(chunkRes.isError, false, chunkRes.text);
    assert.equal(JSON.parse(chunkRes.text).map_refreshed, true);
    assert.match(readFileSync(join(hubDir, ".agentdeck/state/context/decisions.md"), "utf8"), /Recorded from brain mode/);
    assert.match(readFileSync(join(hubDir, ".agentdeck/state/context/MAP.md"), "utf8"), /decisions\.md/);

    const docsChunkDenied = await callTool(server.baseUrl, brainToken, "update_context_chunk", {
      id: "decisions",
      content: "no",
      workspace: "AgentDeck-Docs",
    });
    assert.equal(docsChunkDenied.isError, true);

    const appendNoteRes = await callTool(server.baseUrl, brainToken, "manage_shared_notes", {
      action: "append",
      text: "Brain mode shared decision note",
    });
    assert.equal(appendNoteRes.isError, false, appendNoteRes.text);
    const readNotesRes = await callTool(server.baseUrl, brainToken, "manage_shared_notes", {
      action: "read",
    });
    assert.equal(readNotesRes.isError, false, readNotesRes.text);
    assert.match(JSON.parse(readNotesRes.text).notes, /Brain mode shared decision note/);
  });

  test("Phase 4B: 6-state transition_card_status flags & Markdown SSoT overrides drifted SQLite", async () => {
    const created = JSON.parse((await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
      workspace: "EX",
      title: "6-State Flags & SSoT Card",
      goal: "Verify narrowed 6 states, flags, and Markdown SSoT.",
      request_id: "p4b-card-1",
    })).text) as { code: string; task_id: string; card_path: string };

    // Legacy status names rejected as primary target_status
    for (const legacyStatus of ["blocked", "async"]) {
      const rejected = await callTool(server.baseUrl, brainToken, "transition_card_status", {
        ref: created.code,
        target_status: legacyStatus,
        reason: "Legacy target should be rejected",
      });
      assert.equal(rejected.isError, true, `expected ${legacyStatus} to be rejected`);
    }

    // Set in_progress with independent alert/async flags
    const flagged = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: created.code,
      target_status: "in_progress",
      blocked: true,
      async: true,
      needs_decision: true,
      reason: "Waiting on external decision",
    });
    assert.equal(flagged.isError, false, flagged.text);
    const flaggedJson = JSON.parse(flagged.text) as { status: string; blocked?: boolean; async?: boolean; needs_decision?: boolean };
    assert.equal(flaggedJson.status, "in_progress");
    assert.equal(flaggedJson.blocked, true);
    assert.equal(flaggedJson.async, true);
    assert.equal(flaggedJson.needs_decision, true);

    const snapFlagged = JSON.parse((await callTool(server.baseUrl, brainToken, "read_workstate_snapshot", {
      status: "all",
    })).text) as {
      alerts: Array<{ code?: string; status: string; blocked?: boolean }>;
      tasks: Array<{ code?: string; status: string; blocked?: boolean; async?: boolean; needs_decision?: boolean }>;
    };
    const snapTask = snapFlagged.tasks.find((item) => item.code === created.code);
    assert.equal(snapTask?.status, "in_progress");
    assert.equal(snapTask?.blocked, true);
    assert.equal(snapTask?.async, true);
    assert.equal(snapTask?.needs_decision, true);
    assert.ok(snapFlagged.alerts.some((item) => item.code === created.code && item.blocked === true));

    // Toggle blocked=false while keeping in_progress
    const clearedBlocked = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: created.code,
      target_status: "in_progress",
      blocked: false,
      reason: "Blocker resolved",
    });
    assert.equal(clearedBlocked.isError, false, clearedBlocked.text);
    const clearedJson = JSON.parse(clearedBlocked.text) as { action: string; blocked?: boolean; async?: boolean };
    assert.equal(clearedJson.action, "transitioned");
    assert.equal(clearedJson.blocked, undefined);
    assert.equal(clearedJson.async, true);
    const cardMdAfterClear = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.equal(/^blocked:/m.test(cardMdAfterClear), false);
    assert.match(cardMdAfterClear, /^async:\s*true$/m);

    // Standalone needs_decision=true appears in alerts even without blocked/orphaned
    const decisionOnly = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: created.code,
      target_status: "in_progress",
      async: false,
      needs_decision: true,
      reason: "Needs human decision",
    });
    assert.equal(decisionOnly.isError, false, decisionOnly.text);
    const snapDecision = JSON.parse((await callTool(server.baseUrl, brainToken, "read_workstate_snapshot", {
      status: "all",
    })).text) as {
      alerts: Array<{ code?: string; needs_decision?: boolean; reason: string }>;
    };
    assert.ok(snapDecision.alerts.some((item) => item.code === created.code && item.needs_decision === true));

    // Ordinary in_progress (no active worker_pid or task_runs) transitions to deferred without force=true and clears transient flags
    const deferred = await callTool(server.baseUrl, brainToken, "transition_card_status", {
      ref: created.code,
      target_status: "deferred",
      reason: "Defer work",
    });
    assert.equal(deferred.isError, false, deferred.text);
    const deferredMd = readFileSync(join(hubDir, created.card_path), "utf8");
    assert.equal(/^(?:blocked|async|needs_decision):/m.test(deferredMd), false);

    // Markdown SSoT overrides SQLite even when source === "agentdeck"
    const ssotCardPath = join(hubDir, created.card_path);
    const updatedMd = readFileSync(ssotCardPath, "utf8")
      .replace(/^source:\s*.*$/m, "source: agentdeck")
      .replace(/^status:\s*.*$/m, "status: completed");
    writeFileSync(ssotCardPath, updatedMd, "utf8");
    const dbDrift = openDatabase(hubDir);
    try {
      dbDrift.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(created.task_id);
    } finally {
      dbDrift.close();
    }
    const snapSsot = JSON.parse((await callTool(server.baseUrl, brainToken, "read_workstate_snapshot", {
      status: "all",
    })).text) as {
      tasks: Array<{ code?: string; status: string }>;
    };
    assert.equal(snapSsot.tasks.find((item) => item.code === created.code)?.status, "completed");
  });

  test("AgentDeck-OSS workspace routing preserves OSS directory and transition_card_status links review_status, ad:context, ad:lifecycle, and staged_commands", async () => {
    const origRouting = readFileSync(routingFile, "utf8");
    const ossDir = join(rootDir, "OSS-Repo");
    mkdirSync(ossDir, { recursive: true });
    try {
      const parsedRouting = JSON.parse(origRouting) as Record<string, unknown>;
      writeFileSync(
        routingFile,
        JSON.stringify({
          ...parsedRouting,
          roots: {
            ...(parsedRouting.roots as Record<string, string>),
            AgentDeck: hubDir,
            "AgentDeck-OSS": ossDir,
          },
          aliases: {
            ...(parsedRouting.aliases as Record<string, string>),
            "AgentDeck-OSS": "AgentDeck",
          },
          codes: {
            ...(parsedRouting.codes as Record<string, string>),
            AgentDeck: "dk",
          },
        }),
        "utf8",
      );

      const ossRes = await callTool(server.baseUrl, brainToken, "upsert_plan_card", {
        title: "OSS Routing Verification Card",
        workspace: "AgentDeck-OSS",
        goal: "Verify OSS workspace stays isolated from live hub.",
        request_id: "oss-routing-1",
      });
      assert.equal(ossRes.isError, false, ossRes.text);
      const ossCard = JSON.parse(ossRes.text) as { code: string; task_id: string; project: string; card_path: string };
      assert.equal(ossCard.project, "AgentDeck");
      const ossMd = readFileSync(join(hubDir, ossCard.card_path), "utf8");
      const normOss = ossDir.replaceAll("\\", "/").toLowerCase();
      assert.ok(ossMd.toLowerCase().includes(`workspace: ${normOss}`), `Expected OSS workspace in card: ${ossMd}`);

      const db = openDatabase(hubDir);
      try {
        db.prepare(`
          INSERT INTO staged_commands (id, task_id, command, cwd, env_json, purpose, prerequisites_json, status, created_at, updated_at)
          VALUES ('cmd-oss-1', ?, 'echo hi', ?, '{}', 'Close test', '[]', 'staged', ?, ?)
        `).run(ossCard.task_id, ossDir, new Date().toISOString(), new Date().toISOString());
      } finally {
        db.close();
      }

      const closeRes = await callTool(server.baseUrl, brainToken, "transition_card_status", {
        ref: ossCard.code,
        target_status: "closed",
        reason: "Verified and accepted",
      });
      assert.equal(closeRes.isError, false, closeRes.text);
      const closedMd = readFileSync(join(hubDir, ossCard.card_path), "utf8");
      assert.match(closedMd, /^review_status:\s*passed$/m);
      assert.match(closedMd, /状态 `closed`/);
      assert.match(closedMd, /<!-- ad:lifecycle -->[\s\S]*Lifecycle open\/pending → closed\/passed/);

      const dbCheck = openDatabase(hubDir);
      try {
        const cmd = dbCheck.prepare("SELECT status, revision FROM staged_commands WHERE id = 'cmd-oss-1'").get() as { status: string; revision: number };
        assert.equal(cmd.status, "cancelled");
        assert.equal(cmd.revision, 1);
      } finally {
        dbCheck.close();
      }

      const reopenRes = await callTool(server.baseUrl, brainToken, "transition_card_status", {
        ref: ossCard.code,
        target_status: "open",
        reason: "Reopen check",
      });
      assert.equal(reopenRes.isError, false, reopenRes.text);
      const reopenedMd = readFileSync(join(hubDir, ossCard.card_path), "utf8");
      assert.match(reopenedMd, /^review_status:\s*pending$/m);
      assert.match(reopenedMd, /状态 `open`/);
      assert.match(reopenedMd, /Lifecycle closed\/passed → open\/pending/);
    } finally {
      writeFileSync(routingFile, origRouting, "utf8");
    }
  });

});
