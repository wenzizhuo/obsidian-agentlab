import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkQuota, decideQuota } from "../../src/core/quota.js";

const observedAt = "2030-01-01T12:00:00Z";
const now = Date.parse(observedAt);
const source = "fixture";

test("usage windows use the configured threshold and ignore expired windows", () => {
  const active = { name: "session", remainingPercent: 9 };
  const expired = { name: "expired", remainingPercent: 1, resetsAt: observedAt };
  const input = { agent: "fixture", source, windows: [active, expired], observedAt, now };
  assert.deepEqual(decideQuota(input).windows, [active]);
  assert.equal(decideQuota(input).state, "ok");
  assert.equal(decideQuota({ ...input, threshold: 9 }).state, "handoff");
  assert.equal(decideQuota({ ...input, now: now + 16 * 60_000 }).state, "unknown");
  assert.equal(decideQuota({ ...input, windows: [{ ...active, remainingPercent: -1 }] }).state, "unknown");
});

test("usage reads relative JSON snapshots and reports absent or malformed readings", t => {
  const state = mkdtempSync(join(tmpdir(), "deck-usage-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const path = join(state, "usage.json");
  const options = { file: "usage.json", threshold: 10 };
  const read = () => checkQuota("fixture", options, state, state, now);
  assert.equal(read().state, "unknown");
  writeFileSync(path, "unexpected");
  assert.equal(read().state, "unknown");
  writeFileSync(path, JSON.stringify({ observedAt, windows: [{ name: "session", remainingPercent: 10 }] }));
  assert.equal(read().state, "handoff");
  assert.equal(read().lowest?.remainingPercent, 10);
});
