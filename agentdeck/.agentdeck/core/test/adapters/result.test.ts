import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAgentOutput } from "../../src/adapters/result.js";

test("normalizes Claude JSON output", () => {
  const result = parseAgentOutput(
    "claude-json",
    JSON.stringify({
      session_id: "claude-session",
      result: "Finished from Claude",
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 4,
      },
    }),
  );
  assert.equal(result.sessionId, "claude-session");
  assert.equal(result.finalMessage, "Finished from Claude");
  assert.deepEqual(result.usage, {
    inputTokens: 10,
    freshInputTokens: 12,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 2,
    outputTokens: 4,
  });
});

test("normalizes Codex JSON-lines output", () => {
  const output = [
    { type: "thread.started", thread_id: "codex-thread" },
    {
      type: "item.completed",
      item: { type: "agent_message", text: "Finished from Codex" },
    },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 20,
        cached_input_tokens: 7,
        output_tokens: 8,
        reasoning_output_tokens: 5,
      },
    },
  ].map((event) => JSON.stringify(event)).join("\n");
  const result = parseAgentOutput("codex-jsonl", output);
  assert.equal(result.sessionId, "codex-thread");
  assert.equal(result.finalMessage, "Finished from Codex");
  assert.deepEqual(result.usage, {
    inputTokens: 20,
    freshInputTokens: 13,
    cachedInputTokens: 7,
    outputTokens: 8,
    reasoningOutputTokens: 5,
  });
});

test("normalizes DSH headless JSON-lines output across steps", () => {
  const output = [
    { type: "session", sessionId: "session-dsh-1", cwd: "D:\\work" },
    { type: "status", phase: "turn_start", turn: 1 },
    { type: "thinking", text: "checking" },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 12 } },
    { type: "text", text: "PONG" },
    { type: "status", phase: "step_end", turn: 1, step: 2, usage: { inputTokens: 150, cachedInputTokens: 50, outputTokens: 8 } },
    { type: "final", text: "PONG" },
  ].map((event) => JSON.stringify(event)).join("\n");
  const result = parseAgentOutput("dsh-jsonl", output);
  assert.equal(result.sessionId, "session-dsh-1");
  assert.equal(result.finalMessage, "PONG");
  assert.deepEqual(result.usage, {
    inputTokens: 250,
    // DSH counts fresh input and cache reads separately per step.
    freshInputTokens: 250,
    cachedInputTokens: 50,
    outputTokens: 20,
  });
});

test("keeps DSH fresh input when cache reads exceed input tokens (ad-7a9u)", () => {
  const output = [
    { type: "session", sessionId: "session-7a9u" },
    { type: "status", phase: "step_end", turn: 1, step: 1, usage: { inputTokens: 10000, cacheReadTokens: 2432, outputTokens: 157, totalTokens: 12589 } },
    { type: "status", phase: "step_end", turn: 1, step: 2, usage: { inputTokens: 317, cacheReadTokens: 12416, outputTokens: 183, totalTokens: 12916 } },
    { type: "status", phase: "step_end", turn: 1, step: 3, usage: { inputTokens: 233, cacheReadTokens: 12672, outputTokens: 118, totalTokens: 13023 } },
    { type: "final", text: "Read-only smoke verification passed." },
  ].map((event) => JSON.stringify(event)).join("\n");
  const result = parseAgentOutput("dsh-jsonl", output);
  assert.deepEqual(result.usage, {
    inputTokens: 10550,
    freshInputTokens: 10550,
    cachedInputTokens: 27520,
    outputTokens: 458,
  });
  assert.notEqual(result.usage.freshInputTokens, 0);
});
