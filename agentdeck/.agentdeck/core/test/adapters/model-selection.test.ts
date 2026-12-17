import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import {
  buildAgentCommand,
  getAgentAdapter,
  loadAgentRegistry,
  validateModelOverride,
} from "../../src/adapters/adapter.js";
import { delegateTask, replyToTask, waitForTask } from "../../src/core/tasks.js";

test("Codex aliases and model IDs resolve to configured CLI models to both exec and resume", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const adapter = getAgentAdapter("codex", registry);
  for (const id of ["codex-fixture-balanced", "codex-fixture-fast", "fixture-review"]) {
    const model = validateModelOverride(adapter, id);
    for (const session of [undefined, "saved-session"]) {
      const { args } = buildAgentCommand("codex", "review", session, registry, undefined, { model });
      assert.equal(args[args.indexOf("-m") + 1], id === "fixture-review" ? "codex-fixture-strong" : id);
      assert.ok(args.includes('service_tier="default"'));
    }
  }
  assert.throws(() => validateModelOverride(adapter, "unknown-model"), /Unsupported model/);
  assert.ok(!buildAgentCommand("codex", "review", undefined, registry).args.includes("-m"));
});

test("an explicit Antigravity model reaches the CLI and is preserved on a reply", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentdeck-model-"));
  const previousState = process.env.AGENTDECK_STATE_DIR;
  process.env.AGENTDECK_STATE_DIR = join(root, ".agentdeck/state");
  try {
    const config = join(root, "agents.yaml");
    const model = "antigravity-fixture-strong";
    const observed = "observed-fixture";
    const adapter = getAgentAdapter("antigravity", loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url))));
    const receipt = `
      const args = process.argv.slice(2);
      const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
      console.log(JSON.stringify({
        conversation_id: option("--conversation") || "isolated-session",
        status: "SUCCESS",
        response: JSON.stringify({ model: option("--model"), resumed: option("--conversation") }),
        model_id: ${JSON.stringify(observed)}
      }));
    `;
    const script = join(root, "receipt.mjs");
    await writeFile(script, receipt);
    await writeFile(config, stringify({
      version: 1,
      agents: { antigravity: {
        ...adapter, command: process.execPath,
        run: { args: [script, ...adapter.run.args] },
        resume: { args: [script, ...adapter.resume.args] },
      } },
    }));
    const env = { AGENTDECK_AGENTS_CONFIG: config, AGENTDECK_OBSIDIAN_DIR: root };
    const options = { agent: "antigravity", callerAgent: "codex", prompt: "review", projectRoot: root, env };
    assert.throws(() => delegateTask({ ...options, model: "--dangerously-skip-permissions" }), /Unsupported model/);
    assert.throws(() => delegateTask({ ...options, model, tier: "strong" }), /explicit model or a non-default tier/);
    const task = delegateTask({ ...options, model });
    assert.equal(task.modelOverride, model);
    const finished = (await waitForTask(task.id, 30_000, root)).task;
    assert.equal(finished.status, "completed", finished.error ?? "initial run failed");
    assert.equal(finished.observedModel, observed);
    assert.deepEqual(JSON.parse(finished.result ?? ""), { model, resumed: null });

    const queued = replyToTask(task.id, "review again", { projectRoot: root, env });
    assert.equal(queued.modelOverride, model);
    const resumed = (await waitForTask(task.id, 30_000, root)).task;
    assert.equal(resumed.status, "completed", resumed.error ?? "resumed run failed");
    assert.equal(resumed.observedModel, observed);
    assert.deepEqual(JSON.parse(resumed.result ?? ""), { model, resumed: "isolated-session" });
    const log = await readFile(task.logPath, "utf8");
    assert.equal(log.split("Model: " + model).length - 1, 2);
  } finally {
    if (previousState === undefined) delete process.env.AGENTDECK_STATE_DIR;
    else process.env.AGENTDECK_STATE_DIR = previousState;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
