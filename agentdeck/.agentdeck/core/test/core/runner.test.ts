import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { AgentRegistry } from "../../src/adapters/adapter.js";
import { findAgentExecutable, findOnPath, resolveAgentExecutable, runAgent } from "../../src/core/runner.js";

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "fake-agent.mjs",
);

const registry: AgentRegistry = {
  version: 1,
  agents: {
    fakecodex: {
      displayName: "Fake Codex",
      command: process.execPath,
      run: { args: [fixturePath, "codex-jsonl", "{prompt}"] },
      resume: {
        args: [fixturePath, "codex-jsonl", "{prompt}", "{session}"],
      },
      output: "codex-jsonl",
      instructionsFile: "AGENTS.md",
    },
    fakeclaude: {
      displayName: "Fake Claude",
      command: process.execPath,
      run: { args: [fixturePath, "claude-json", "{prompt}"] },
      resume: {
        args: [fixturePath, "claude-json", "{prompt}", "{session}"],
      },
      output: "claude-json",
      instructionsFile: "CLAUDE.md",
    },
  },
};

test("runs an agent without shell interpretation and saves its output", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-runner-"));
  const prompt = 'literal & ; | $(command) "quoted" text';
  try {
    const result = await runAgent({
      agent: "fakecodex",
      prompt,
      projectRoot,
      registry,
    });
    assert.equal(result.finalMessage, `Codex heard: ${prompt}`);
    assert.equal(result.sessionId, "fake-session-123");
    assert.equal(result.resumed, false);
    assert.match(await readFile(result.logPath, "utf8"), /Codex heard/);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("resumes an agent session and parses Claude output", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-resume-"));
  try {
    const result = await runAgent({
      agent: "fakeclaude",
      prompt: "continue",
      sessionId: "existing-session",
      projectRoot,
      registry,
    });
    assert.equal(result.finalMessage, "Claude heard: continue");
    assert.equal(result.sessionId, "existing-session");
    assert.equal(result.resumed, true);
    assert.equal(result.usage.cachedInputTokens, 4);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("resolves Windows npm launchers to native executables or Node scripts", {
  skip: process.platform !== "win32",
}, async () => {
  const folder = await mkdtemp(join(tmpdir(), "agentdeck runner shims "));
  try {
    const modulePath = join("node_modules", "@anthropic-ai", "claude-code", "bin");
    const exe = join(folder, modulePath, "claude.exe");
    await mkdir(dirname(exe), { recursive: true });
    await writeFile(exe, "");
    const shim = join(folder, "claude.cmd");
    const env = { Path: '"' + folder + '"' };
    for (const prefix of ["%dp0%\\", "%~dp0", "%~dp0\\"]) {
      await writeFile(shim, `@echo off\r\n"${prefix}${modulePath}\\claude.exe"   %*\r\n`);
      assert.deepEqual(resolveAgentExecutable("claude", env), { command: exe, prefixArgs: [] });
      assert.deepEqual(resolveAgentExecutable(shim, {}), { command: exe, prefixArgs: [] });
      assert.deepEqual(resolveAgentExecutable(".\\claude.cmd", {}, folder), { command: exe, prefixArgs: [] });
    }
    assert.deepEqual(resolveAgentExecutable(exe, {}), { command: exe, prefixArgs: [] });
    assert.equal(findOnPath("claude.cmd", env), shim);
    const native = join(folder, "claude.exe");
    await writeFile(native, "");
    assert.deepEqual(findAgentExecutable("claude", env), { command: native, prefixArgs: [] });

    for (const extension of ["js", "mjs", "cjs"]) {
      const script = join(folder, `entry.${extension}`);
      await writeFile(script, "");
      await writeFile(shim, `IF EXIST "%dp0%\\node.exe" (\r\n)\r\n"%_prog%" "%dp0%\\entry.${extension}" %*\r\n`);
      assert.deepEqual(resolveAgentExecutable(shim, {}), {
        command: process.execPath,
        prefixArgs: [script],
      });
    }
    await writeFile(shim, "@echo this is an ordinary batch file");
    assert.equal(findAgentExecutable(shim, {}), undefined);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("uses explicit cwd override for spawning while keeping projectRoot for default logs", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-proj-"));
  const customCwd = await mkdtemp(join(tmpdir(), "agentdeck-cwd-"));
  try {
    const result = await runAgent({
      agent: "fakecodex",
      prompt: "check cwd",
      projectRoot,
      cwd: customCwd,
      registry,
    });
    assert.equal(result.finalMessage, "Codex heard: check cwd");
    assert.ok(result.logPath.startsWith(projectRoot));
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(customCwd, { recursive: true, force: true });
  }
});


test("reports Codex structured failures before stderr and uses a portable log path", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-runner-errors-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const script = [
    'console.error("Reading additional input from stdin...");',
    'console.error("ERROR transport stopped");',
    'console.log(JSON.stringify({ type: "turn.failed", error: { message: "Account quota exceeded" } }));',
    'process.exitCode = 1;',
  ].join("\n");
  const agent = { ...registry.agents.fakecodex!, run: { args: ["-e", script] } };
  await assert.rejects(runAgent({
    agent: "fakecodex",
    prompt: "test",
    projectRoot,
    logPath: join(projectRoot, "logs", "worker.log"),
    registry: { version: 1, agents: { fakecodex: agent } },
  }), { message: "fakecodex exited with code 1. See logs/worker.log. Account quota exceeded\nERROR transport stopped" });
});

test("reports Claude Code's JSON error result in place of raw model diagnostics", async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-runner-claude-error-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const apiError = "API Error: 400 The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-v4.1-flash.";
  const stderr = '[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash","query_source":"sdk"}';
  const script = [
    `console.error(${JSON.stringify(stderr)});`,
    `console.log(JSON.stringify(${JSON.stringify({ type: "result", is_error: true, result: apiError })}));`,
    "process.exitCode = 1;",
  ].join("\n");
  const agent = { ...registry.agents.fakeclaude!, run: { args: ["-e", script] } };
  await assert.rejects(runAgent({
    agent: "claude",
    prompt: "test",
    projectRoot,
    logPath: join(projectRoot, "logs", "worker.log"),
    registry: { version: 1, agents: { claude: agent } },
  }), { message: `claude exited with code 1. See logs/worker.log. ${apiError}` });
});
