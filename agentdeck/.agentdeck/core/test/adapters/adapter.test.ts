import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import {
  buildAgentCommand,
  buildCodexMcpOverride,
  loadAgentRegistry,
} from "../../src/adapters/adapter.js";

test("loads Antigravity, Codex, Claude, and DSH adapters from YAML in display order", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  assert.deepEqual(Object.keys(registry.agents), ["antigravity", "codex", "claude", "dsh"]);
  assert.equal(registry.agents.claude?.output, "claude-json");
  assert.equal(registry.agents.codex?.output, "codex-jsonl");
  assert.equal(registry.agents.dsh?.output, "dsh-jsonl");
  assert.equal(registry.agents.dsh?.sessionWorkspace, "/workspace/agent-session");
});

test("builds DSH headless run/resume commands with env permission and model overrides", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const readOnly = buildAgentCommand("dsh", "inspect repo", undefined, registry, undefined, { model: "dsh-fixture-fast", effort: "high" });
  assert.equal(readOnly.command, "dsh");
  assert.deepEqual(readOnly.args, ["--json", "inspect repo"]);
  assert.deepEqual(readOnly.env, {
    DSH_PERMISSION_MODE: "read-only",
    DSH_MODEL: "dsh-fixture-fast",
    DSH_REASONING_EFFORT: "high",
  });
  const resumed = buildAgentCommand("dsh", "continue", "session-abc", registry, undefined, { model: "dsh-fixture-strong" }, { permission: "workspace-write" });
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.args, ["--json", "--session-id", "session-abc", "continue"]);
  assert.deepEqual(resumed.env, {
    DSH_PERMISSION_MODE: "workspace-write",
    DSH_MODEL: "dsh-fixture-strong",
  });
});

test("passes the complete Codex MCP override as a single argument", () => {
  const override = buildCodexMcpOverride({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    binPath: 'D:\\Share Lane\\"test"\\bin\\agentdeck.mjs',
    cwd: "D:\\Task Worktree",
    envVars: ["AGENTDECK_STATE_DIR", "AGENTDECK_TASK_ID"],
  });
  assert.equal(override, 'mcp_servers.agentdeck={command="C:\\\\Program Files\\\\nodejs\\\\node.exe",args=["D:\\\\Share Lane\\\\\\"test\\"\\\\bin\\\\agentdeck.mjs","mcp"],cwd="D:\\\\Task Worktree",env_vars=["AGENTDECK_STATE_DIR","AGENTDECK_TASK_ID"],default_tools_approval_mode="approve"}');
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  for (const session of [undefined, "session-id"]) {
    const { args } = buildAgentCommand("codex", "$& {prompt}", session, registry, undefined, undefined, {
      permission: "read-only",
      mcpArgs: ["-c", override],
    });
    assert.deepEqual(args.slice(0, 3), ["exec", "-s", "read-only"]);
    assert.deepEqual(args.slice(3, 5), ["-c", 'service_tier="default"']);
    assert.deepEqual(args.slice(args.indexOf(override) - 1, args.indexOf(override) + 1), ["-c", override]);
    assert.equal(args.at(-1), "$& {prompt}");
    assert.equal(args.filter(x => x === "--skip-git-repo-check").length, 1);
    if (session) assert(!args.slice(args.indexOf("resume") + 1).some((arg) => arg === "-s" || arg === "--sandbox"));
  }
  const legacy = buildAgentCommand("codex", "hello", undefined, registry).args;
  assert(!legacy.some((arg) => arg.includes("mcp_servers.agentdeck")));
  assert(!legacy.some((arg) => arg.includes("{mcpArgs}")));
});

test("uses one native permission mode for Claude and Antigravity", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const scope = { directories: ["project/src"], patterns: ["src/**"] };
  for (const [agent, flag, writeMode] of [
    ["claude", "--permission-mode", "dontAsk"],
    ["antigravity", "--mode", "accept-edits"],
  ]) {
    for (const session of [undefined, "session-id"]) {
      for (const permission of ["read-only", "workspace-write"] as const) {
        const { args } = buildAgentCommand(agent, "hello", session, registry, scope, undefined, { permission });
        assert.equal(args.filter((arg) => arg === flag).length, 1);
        assert.equal(args[args.indexOf(flag) + 1], permission === "read-only" ? "plan" : writeMode);
      }
    }
  }
});

test("omitting permission starts and resumes each built-in CLI read-only even with a scope", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  for (const [agent, flag, expected] of [["codex", "-s", "read-only"], ["claude", "--permission-mode", "plan"], ["antigravity", "--mode", "plan"]] as const) {
    for (const session of [undefined, "session-id"]) {
      const { args } = buildAgentCommand(agent, "inspect", session, registry, { patterns: ["src/**"], directories: ["src"] });
      assert.equal(args[args.indexOf(flag) + 1], expected);
      assert.ok(!args.includes("workspace-write") && !args.includes("acceptEdits") && !args.includes("--add-dir"));
    }
  }
});

test("Claude workers retain task tools and omit default delegation on run and resume", () => {
  const claude = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url))).agents.claude!;
  for (const args of [claude.run.args, claude.resume.args]) {
    const allowed = args[args.indexOf("--allowedTools") + 1]!.split(",");
    assert(allowed.includes("mcp__agentdeck__usage"));
    assert(allowed.includes("mcp__agentdeck__run_check"));
    assert(allowed.includes("mcp__agentdeck__claim"));
    assert(!allowed.includes("mcp__agentdeck__delegate"));
  }
});

test("builds run and resume commands without shell parsing", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const dangerousLookingPrompt = 'Calculate "2 & 3"; Remove-Item -Recurse .';
  const run = buildAgentCommand("codex", dangerousLookingPrompt, undefined, registry);
  assert.equal(run.command, "codex");
  assert.equal(run.resumed, false);
  assert.equal(run.args.at(-1), dangerousLookingPrompt);
  assert.equal(
    run.args.filter((argument) => argument === dangerousLookingPrompt).length,
    1,
  );

  const resume = buildAgentCommand(
    "claude",
    "Please continue.",
    "session-123",
    registry,
  );
  assert.equal(resume.command, "claude");
  assert.equal(resume.resumed, true);
  assert.equal(resume.args[resume.args.indexOf("--resume") + 1], "session-123");
  assert.equal(resume.args[resume.args.indexOf("-p") + 1], "Please continue.");
});

test("a new agent is added through configuration without code changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentdeck-adapter-"));
  const configPath = join(directory, "agents.yaml");

  try {
    await writeFile(
      configPath,
      stringify({
        version: 1,
        agents: {
          example: {
            displayName: "Example Agent",
            command: "example-agent",
            run: { args: ["run", "{prompt}"] },
            resume: { args: ["resume", "{session}", "{prompt}"] },
            output: "codex-jsonl",
            instructionsFile: "AGENTS.md",
          },
        },
      }),
      "utf8",
    );
    const registry = loadAgentRegistry(configPath);
    const command = buildAgentCommand(
      "example",
      "hello",
      undefined,
      registry,
    );
    assert.equal(command.command, "example-agent");
    assert.deepEqual(command.args, ["run", "hello"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects unknown agents with the configured choices", () => {
  assert.throws(
    () => buildAgentCommand("missing", "hello"),
    /Unknown agent "missing"\. Available agents: antigravity, claude, codex, dsh\./,
  );
});

test("agent registry selects local, project, example, and explicit files in order", async t => {
  const root = await mkdtemp(join(tmpdir(), "deck-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, ".agentdeck", "state");
  await mkdir(state, { recursive: true });
  const names = ["agents.example.yaml", "agents.yaml", "agents.local.yaml"];
  for (const [index, name] of names.entries()) {
    const command = "fixture-" + index;
    await writeFile(join(state, name), stringify({
      version: 1,
      agents: { sample: {
        displayName: "Fixture",
        command,
        run: { args: ["{prompt}"] },
        resume: { args: ["{session}", "{prompt}"] },
        output: "codex-jsonl",
        instructionsFile: "AGENTS.md",
      } },
    }));
    assert.equal(loadAgentRegistry(undefined, root).agents.sample?.command, command);
  }
  assert.equal(loadAgentRegistry(join(state, names[0]!), root).agents.sample?.command, "fixture-0");
});

test("a braced UUID in a Windows path is literal while invalid adapter slots still fail", async t => {
  const root = await mkdtemp(join(tmpdir(), "deck-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "agents.yaml");
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const path = "C:\\sandbox.{12345678-1234-1234-1234-123456789abc}\\cli.js";
  const args = registry.agents.claude!.run.args;
  args.unshift(path);
  await writeFile(config, stringify(registry));
  assert.equal(loadAgentRegistry(config).agents.claude!.run.args[0], path);
  args.push("{typo}");
  await writeFile(config, stringify(registry));
  assert.throws(() => loadAgentRegistry(config), /unknown placeholder/);
});
