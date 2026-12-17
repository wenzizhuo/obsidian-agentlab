import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAgentCommand, getAgentAdapter, loadAgentRegistry } from "../../src/adapters/adapter.js";
import { chooseTier, describeModel, guessTier, modelForTier, resolveEffectiveModel } from "../../src/core/tiers.js";

test("the free guess reads the request's wording and size", () => {
  assert.deepEqual(guessTier("Refactor the auth module to use sessions"), { tier: "strong", reason: 'auto: mentions "refactor"' });
  assert.equal(guessTier("Investigate why the sync job deadlocks").tier, "strong");
  assert.equal(guessTier("x".repeat(1600)).tier, "strong", "a long, detailed request is treated as hard");
  assert.deepEqual(guessTier("Fix the typo in the README"), { tier: "fast", reason: 'auto: small change ("typo")' });
  assert.equal(guessTier("Rename getUser to fetchUser").tier, "fast");
  assert.deepEqual(guessTier("Build a simple tic-tac-toe game"), { tier: "balanced", reason: "auto: ordinary task" });
});

test("an explicit choice wins over the guess, and default means the agent's own model", () => {
  assert.deepEqual(chooseTier("strong", "fix a typo", "claude"), { tier: "strong", reason: "chosen by claude" });
  assert.deepEqual(chooseTier("auto", "fix a typo", "you"), { tier: "fast", reason: 'auto: small change ("typo")' });
  assert.deepEqual(chooseTier(undefined, "refactor the auth module", "you"), { reason: "the agent's own model, chosen by you" });
  assert.deepEqual(chooseTier("default", "anything", "you"), { reason: "the agent's own model, chosen by you" });
});

test("each shipped agent maps tiers to real model flags in new and resumed runs", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const args = (agent: string, tier: "fast" | "balanced" | "strong", session?: string) =>
    buildAgentCommand(agent, "do it", session, registry, undefined, modelForTier(getAgentAdapter(agent, registry), tier)).args;

  const claude = args("claude", "fast");
  assert.deepEqual(claude.slice(claude.indexOf("--model"), claude.indexOf("--model") + 2), ["--model", "claude-fixture-fast"]);
  assert.ok(args("claude", "strong", "s1").includes("claude-fixture-strong"), "resumed runs keep the tier");

  const codex = args("codex", "strong");
  assert.deepEqual(codex.slice(codex.indexOf("-m"), codex.indexOf("-m") + 2), ["-m", "codex-fixture-strong"]);
  assert.ok(codex.includes('model_reasoning_effort="high"'));
  const codexResume = args("codex", "fast", "s1");
  assert.ok(codexResume.includes("codex-fixture-fast"));
  for (const command of [codex, codexResume]) {
    assert.deepEqual(command.filter(arg => arg.startsWith("service_tier=")), ['service_tier="default"']);
  }
  assert.ok(codexResume.indexOf("-m") < codexResume.indexOf("resume"), "options come before the resume subcommand");

  assert.ok(args("antigravity", "fast").includes("antigravity-fixture-fast"));
  assert.ok(args("antigravity", "balanced").includes("antigravity-fixture-balanced"));
  assert.ok(args("antigravity", "strong", "s1").includes("antigravity-fixture-strong"));

  const dshEnv = (tier: "fast" | "balanced" | "strong", session?: string) =>
    buildAgentCommand("dsh", "do it", session, registry, undefined, modelForTier(getAgentAdapter("dsh", registry), tier)).env;
  assert.equal(dshEnv("fast")?.DSH_MODEL, "dsh-fixture-fast");
  assert.equal(dshEnv("balanced")?.DSH_MODEL, "dsh-fixture-balanced");
  assert.equal(dshEnv("strong", "s1")?.DSH_MODEL, "dsh-fixture-strong");
  assert.equal(dshEnv("strong", "s1")?.DSH_REASONING_EFFORT, "high");

  const plain = buildAgentCommand("claude", "do it", undefined, registry).args;
  assert.ok(!plain.includes("--model"), "no tier means no model flag: the agent's own default");
  assert.equal(describeModel(modelForTier(getAgentAdapter("codex", registry), "balanced")), "codex-fixture-balanced · high effort");
  assert.equal(describeModel(undefined), "agent default");
});

test("selection follows defaults, aliases, and effort-only tiers from configuration", () => {
  const registry = loadAgentRegistry(fileURLToPath(new URL("../fixtures/agents.yaml", import.meta.url)));
  const adapter = getAgentAdapter("codex", registry);
  assert.deepEqual(resolveEffectiveModel(adapter), { model: "codex-fixture-balanced", effort: "high" });
  assert.deepEqual(resolveEffectiveModel(adapter, { tier: "fast" }), { model: "codex-fixture-fast", effort: "medium" });
  assert.deepEqual(resolveEffectiveModel(adapter, { explicitModel: "fixture-review" }), { model: "codex-fixture-strong", effort: "high" });
  assert.deepEqual(resolveEffectiveModel({ ...adapter, tiers: { fast: { effort: "quick" } } }, { tier: "fast" }), { effort: "quick" });
  assert.deepEqual(resolveEffectiveModel(adapter, { explicitModel: "unrelated-high" }), { model: "unrelated-high" });
  assert.equal(resolveEffectiveModel({ ...adapter, modelDefaults: undefined, tiers: undefined }), undefined);
});
