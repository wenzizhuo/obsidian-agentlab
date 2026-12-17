import assert from "node:assert/strict";
import test from "node:test";
import { lifecycle } from "../../src/core/status-contract.js";

test("card groups are exclusive and review cannot resurrect history", () => {
  for (const [status, reviewStatus, group] of [
    ["pending", "", "open"], ["todo", "", "open"], ["queued", "", "open"],
    ["running", "pending", "in_progress"], ["async", "pending", "async"],
    ["completed", "passed", "history"], ["closed", "pending", "history"],
    ["cancelled", "failed", "history"], ["paused", "failed", "deferred"],
    ["completed", "", "attention"], ["completed", "pending", "attention"],
    ["completed", "failed", "attention"], ["orphaned", "", "attention"],
    ["failed", "", "attention"], ["needs_reassignment", "", "attention"],
  ] as const) assert.equal(lifecycle({ status, reviewStatus }).group, group, status);
  for (const status of ["closed", "completed", "cancelled", "deferred"]) {
    assert.equal(lifecycle({ status, reviewStatus: "passed", handoffPending: true }).current, false);
  }
  assert.equal(lifecycle({ status: "open", handoffPending: true }).reason, "handoff");
  assert.equal(lifecycle({ status: "blocked", needsDecision: true }).reason, "decision");
  assert.equal(lifecycle({ status: "blocked" }).status, "in_progress");
  assert.equal(lifecycle({ status: "blocked" }).flags.blocked, true);
  assert.equal(lifecycle({ status: "in_progress", blocked: true, needsDecision: true }).reason, "decision");
  assert.equal(lifecycle({ status: "in_progress", async: true }).group, "async");
  assert.equal(lifecycle({ status: "in_progress", async: true }).flags.async, true);
  assert.equal(lifecycle({ status: "closed" }).delivered, true);
  assert.equal(lifecycle({ status: "cancelled" }).delivered, false);
  assert.equal(lifecycle({ status: "open", adType: "sub_hub" }).current, false);
});
