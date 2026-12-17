import { readChunk } from "../../src/core/context.js";
import { existsSync } from "node:fs";
import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { findOnPath } from "../../src/core/runner.js";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const tsxArgs = [
  "--require",
  fileURLToPath(new URL("../../node_modules/tsx/dist/preflight.cjs", import.meta.url)),
  "--import",
  new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
];

/**
 * Run init with a PATH holding only a stand-in `claude` (plus Git), so agent
 * detection does not depend on what this machine has installed.
 */
async function agentPath(projectRoot: string): Promise<NodeJS.ProcessEnv> {
  const bin = join(projectRoot, "..", `${basename(projectRoot)}-bin`);
  await mkdir(bin, { recursive: true });
  if (process.platform === "win32") {
    await writeFile(join(bin, "claude.cmd"), "@echo off\r\n", "utf8");
  } else {
    await writeFile(join(bin, "claude"), "#!/bin/sh\n", "utf8");
    await chmod(join(bin, "claude"), 0o755);
  }
  const git = findOnPath("git");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  return { ...env, PATH: [bin, ...(git ? [dirname(git)] : [])].join(delimiter) };
}

async function runInit(projectRoot: string): Promise<string> {
  const env = await agentPath(projectRoot);
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...tsxArgs, cliPath, "init", "--no-global"], {
      cwd: projectRoot,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`agentdeck init exited with ${code}: ${errors}`));
      }
    });
  });
}

test("agentdeck init creates the context layout without overwriting it", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "agentdeck-init-"));

  try {
    await writeFile(
      join(projectRoot, "package.json"),
      JSON.stringify({ name: "demo", description: "A demo project." }),
      "utf8",
    );
    await writeFile(join(projectRoot, "AGENTS.md"), "# Existing rules\n\nKeep me.\n", "utf8");

    const firstOutput = await runInit(projectRoot);
    assert.match(firstOutput, /Created chunks: architecture/);
    const map = await readFile(
      join(projectRoot, ".agentdeck/state", "context", "MAP.md"),
      "utf8",
    );
    assert.match(map, /\*\*demo\*\* — A demo project\./);
    assert.doesNotMatch(map, /architecture\.md/);
    assert.match(
      await readFile(
        join(projectRoot, ".agentdeck/state", "context", "architecture.md"),
        "utf8",
      ),
      /read-when:/,
    );

    const agents = await readFile(join(projectRoot, "AGENTS.md"), "utf8");
    const claude = await readFile(join(projectRoot, "CLAUDE.md"), "utf8");
    assert.match(agents, /Keep me\./);
    assert.match(agents, /\.agentdeck\/state\/context\/MAP\.md/);
    assert.match(claude, /\.agentdeck\/state\/context\/MAP\.md/);
    assert.match(agents, /\.agentdeck\/SKILL\.md/);
    assert.match(claude, /\.agentdeck\/SKILL\.md/);
    assert.match(
      await readFile(join(projectRoot, ".gitignore"), "utf8"),
      /\.agentdeck\/state\/agentdeck\.db/,
    );
    assert.match(agents, /active `taskRef` or `taskId`/);
    assert.match(
      await readFile(join(projectRoot, ".claude", "settings.json"), "utf8"),
      /agentdeck-claim-guard\.mjs/,
    );
    assert.match(
      await readFile(
        join(projectRoot, ".claude", "hooks", "agentdeck-claim-guard.mjs"),
        "utf8",
      ),
      /blocked an unclaimed edit/,
    );

    const mcp = JSON.parse(await readFile(join(projectRoot, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.agentdeck.command, "node");
    assert.match(mcp.mcpServers.agentdeck.args[0], /bin[\\/]agentdeck\.mjs$/);
    assert.equal(mcp.mcpServers.agentdeck.args[1], "mcp");
    assert.match(firstOutput, /codex: `codex` is not on PATH; skipped\./);
    assert.match(firstOutput, /antigravity: `agy` is not on PATH; skipped\./);
    assert.match(firstOutput, /Created an empty \.agentdeck\/state\/checks\.json/);

    const architecturePath = join(
      projectRoot,
      ".agentdeck/state",
      "context",
      "architecture.md",
    );
    const originalArchitecture = await readFile(architecturePath, "utf8");
    const secondOutput = await runInit(projectRoot);
    assert.match(secondOutput, /none were overwritten/i);
    assert.equal(await readFile(architecturePath, "utf8"), originalArchitecture);
    assert.equal(
      (await readFile(join(projectRoot, "AGENTS.md"), "utf8")).match(
        /<!-- agentdeck-context:start -->/g,
      )?.length,
      1,
    );
    assert.equal(
      (await readFile(join(projectRoot, ".gitignore"), "utf8")).match(
        /^\.agentdeck\/state\/agentdeck\.db$/gm,
      )?.length,
      1,
    );
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(`${projectRoot}-bin`, { recursive: true, force: true });
  }
});

test("reading an unknown chunk leaves a fresh context directory unwritten", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "ad-read-"));
  try {
    assert.throws(() => readChunk("missing", projectRoot));
    assert.equal(existsSync(join(projectRoot, ".agentdeck")), false);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
