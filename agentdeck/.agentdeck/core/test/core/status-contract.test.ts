import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  CARD_ACTIVE_WITH_ALIASES,
  CARD_FLAGS,
  CARD_RECENT_CLOSED_STATUSES,
  CARD_STATUSES,
  CLAIM_REFUSED_STATUSES,
  TASK_PERSISTED_TERMINAL_STATUSES,
  TASK_STOPPABLE_STATUSES,
  canonicalCardStatus,
  isCardActive,
} from "../../src/core/status-contract.js";
import { normalizeTelemetryIdentity } from "../../src/core/telemetry.js";
import { isApplicationInstallDir } from "../../src/core/preflight.js";

const shared = createRequire(import.meta.url)("../../../telemetry-shared.cjs") as {
  parseCanonicalModel(raw: string): { model: string; effort: string | null };
  buildReworkGroups(input: unknown): { has(id: string): boolean; find(id: string): string; cycles: number };
  resolveAncestorOutcome(id: string, accessors: unknown): string | null;
};

test("status matrix: async active, deferred not closed, closed refused for claims and waits", () => {
  assert.deepEqual([...CARD_STATUSES], ["open", "in_progress", "deferred", "completed", "closed", "cancelled"]);
  assert.ok(CARD_FLAGS.has("blocked") && CARD_FLAGS.has("async") && CARD_FLAGS.has("orphaned") && CARD_FLAGS.has("needs_reassignment"));
  assert.equal(canonicalCardStatus("blocked"), "in_progress");
  assert.equal(canonicalCardStatus("async"), "in_progress");
  assert.ok(CARD_ACTIVE_WITH_ALIASES.has("async"));
  assert.equal(CARD_ACTIVE_WITH_ALIASES.has("deferred"), false);
  assert.equal(isCardActive("paused"), false);
  assert.equal(isCardActive("completed", "passed"), false);
  assert.equal(isCardActive("completed", "pending"), true);
  assert.ok(CARD_ACTIVE_WITH_ALIASES.has("running"), "legacy alias stays active");
  assert.equal(CARD_RECENT_CLOSED_STATUSES.has("deferred"), false);
  assert.ok(CLAIM_REFUSED_STATUSES.has("closed"));
  assert.ok(CLAIM_REFUSED_STATUSES.has("cancelled"));
  assert.ok(TASK_PERSISTED_TERMINAL_STATUSES.has("closed"), "waitForTask must stop on closed");
  for (const status of ["async", "blocked", "deferred"]) {
    assert.ok(TASK_STOPPABLE_STATUSES.includes(status), `${status} must be cancellable`);
  }
  assert.equal(canonicalCardStatus("Pending"), "open");
  assert.equal(isCardActive("closed"), false);
});

test("telemetry parses display annotations and preserves reported model IDs", () => {
  assert.deepEqual(shared.parseCanonicalModel("Fixture Model (Medium)"), { model: "Fixture Model", effort: "medium" });
  assert.deepEqual(shared.parseCanonicalModel("Fixture Model（High）"), { model: "Fixture Model", effort: "high" });
  assert.deepEqual(shared.parseCanonicalModel("fixture-large-xhigh"), { model: "fixture-large-xhigh", effort: null });
  assert.equal(shared.parseCanonicalModel("fixture-small[1m]").model, "fixture-small");
});

test("rework_of union-find spans the full chain with short codes and tolerates cycles", () => {
  const base = { agent: "codex", status: "completed", no_card: 0, parent_id: null, prompt: "", title: null, scope_json: null, created_at: "2026-01-01T00:00:00Z", finished_at: null };
  const tasks = [
    { ...base, id: "t1" },
    { ...base, id: "t2", rework_of: "ad-aaaa" }, // short code of t1 on an independent card
    { ...base, id: "t3", rework_of: "t2" },
    { ...base, id: "t4", rework_of: "t5" },
    { ...base, id: "t5", rework_of: "t4" }, // cycle
    { ...base, id: "t6" },
  ];
  const groups = shared.buildReworkGroups({
    tasks,
    parentTaskIds: new Set<string>(),
    reviews: new Map(),
    codeToTaskId: new Map([["ad-aaaa", "t1"]]),
  });
  assert.equal(groups.find("t1"), groups.find("t3"));
  assert.equal(groups.find("t2"), groups.find("t3"));
  assert.equal(groups.find("t4"), groups.find("t5"));
  assert.notEqual(groups.find("t1"), groups.find("t4"));
  assert.equal(groups.has("t6"), false);
  assert.ok(groups.cycles >= 1);
});

test("ancestor outcome walk is cycle-safe and honors closed parents", () => {
  const parents = new Map([["a", "b"], ["b", "c"], ["c", "a"]]);
  const outcome = shared.resolveAncestorOutcome("a", {
    getParentId: (id: string) => parents.get(id),
    getStatus: (id: string) => (id === "c" ? "closed" : "in_progress"),
    getReview: () => undefined,
  });
  assert.equal(outcome, "passed");
  assert.equal(shared.resolveAncestorOutcome("a", {
    getParentId: (id: string) => parents.get(id),
    getStatus: () => "in_progress",
    getReview: () => undefined,
  }), null);
});

test("application install directories are rejected as source roots", () => {
  assert.equal(isApplicationInstallDir("C:\\Program Files\\Antigravity", { ProgramFiles: "C:\\Program Files" }), true);
  assert.equal(isApplicationInstallDir("C:\\Users\\x\\AppData\\Local\\Programs\\App", { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }), true); // agentdeck-privacy: allow personal-path
  assert.equal(isApplicationInstallDir("D:\\workspace\\AgentDeck", { ProgramFiles: "C:\\Program Files" }), false);
});
