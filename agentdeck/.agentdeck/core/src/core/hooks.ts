import { cardFolders } from "./i18n.js";
import { COORDINATOR_CARD_KINDS } from "./status-contract.js";
import cardCodeFormat from "./card-code-format.json" with { type: "json" };
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HOOK_NAME = "agentdeck-claim-guard.mjs";
const HOOK_COMMAND = "${CLAUDE_PROJECT_DIR}/.claude/hooks/agentdeck-claim-guard.mjs";
const PRIME_HOOK_NAME = "agentdeck-session-prime.mjs";
const PRIME_HOOK_COMMAND = "${CLAUDE_PROJECT_DIR}/.claude/hooks/agentdeck-session-prime.mjs";
const EXECUTION_HOOK_NAME = "agentdeck-execution-hook.mjs";
const EXECUTION_HOOK_COMMAND = "${CLAUDE_PROJECT_DIR}/.claude/hooks/agentdeck-execution-hook.mjs";

const HOOK_SOURCE = `#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

function normalize(value) {
  return value.replaceAll("\\\\", "/").replace(/^\\.\\//, "");
}

function insideRoot(rootDir, targetPath) {
  const rel = normalize(relative(rootDir, targetPath));
  return Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
}

function existingAncestor(targetPath) {
  let cursor = targetPath;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    cursor = parent;
  }
  return cursor;
}

function globExpression(pattern) {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] || "";
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        expression += ".*";
        index += 1;
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else if (character === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end !== -1) {
        expression += pattern.slice(index, end + 1);
        index = end;
      } else {
        expression += "\\\\[";
      }
    } else {
      expression += character.replace(/[\\\\^$+?.()|{}[\\]]/g, "\\\\$&");
    }
  }
  return new RegExp(expression + "$", process.platform === "win32" ? "i" : "");
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
// Claude sends tool_input.file_path; Antigravity sends toolCall.args.TargetFile.
const antigravity = Boolean(event?.toolCall);
const filePath = antigravity ? event.toolCall.args?.TargetFile : event?.tool_input?.file_path;
const taskId = process.env.AGENTDECK_TASK_ID;
const installation = fileURLToPath(new URL("../../", import.meta.url));
const configPath = resolve(installation, antigravity ? ".agents/mcp_config.json" : ".mcp.json");
let binding = {};
if (!taskId && existsSync(configPath)) {
  try { binding = JSON.parse(readFileSync(configPath, "utf8")).mcpServers?.agentdeck?.env || {}; }
  catch { block("Deck Core could not read the workspace MCP configuration."); }
}
const agent = process.env.AGENTDECK_AGENT || binding.AGENTDECK_AGENT || (antigravity ? "antigravity" : event.session_id ? "claude" : undefined);
if (typeof filePath !== "string" || (!taskId && !agent)) process.exit(0);

// Antigravity runs hooks from .agents/, so prefer AGENTDECK_WORKSPACE_ROOT or reported workspacePaths.
const workspaceRoot = resolve(
  process.env.AGENTDECK_WORKSPACE_ROOT || binding.AGENTDECK_WORKSPACE_ROOT || process.env.CLAUDE_PROJECT_DIR ||
    event.workspacePaths?.[0] ||
    event.cwd ||
    process.cwd()
);
const baseCwd = resolve(event.cwd || event.workspacePaths?.[0] || workspaceRoot);
const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(baseCwd, filePath);
const projectPath = normalize(relative(workspaceRoot, absolute));
if (isAbsolute(projectPath) || projectPath === ".." || projectPath.startsWith("../") || projectPath === "") {
  block("Deck Core blocked an edit outside the delegated workspace.");
}
try {
  const realRoot = realpathSync(workspaceRoot);
  const realTargetAncestor = realpathSync(existingAncestor(absolute));
  if (realTargetAncestor !== realRoot && !insideRoot(realRoot, realTargetAncestor)) {
    block("Deck Core blocked an edit that resolves outside the delegated workspace.");
  }
} catch {
  // If workspace root cannot be resolved, fail below on DB check when in a delegated task.
}

const stateDir = process.env.AGENTDECK_STATE_DIR || binding.AGENTDECK_STATE_DIR;
const projectRoot = process.env.AGENTDECK_HUB_ROOT || binding.AGENTDECK_HUB_ROOT || workspaceRoot;
const databasePath = stateDir ? joinPath(stateDir, "agentdeck.db") : joinPath(projectRoot, ".agentdeck/state", "agentdeck.db");
if (!existsSync(databasePath)) {
  if (taskId || binding.AGENTDECK_HUB_ROOT || stateDir) block("Deck Core blocked an edit because the coordination database is missing: " + databasePath);
  process.exit(0);
}
const session = process.env.AGENTDECK_SESSION_ID || binding.AGENTDECK_SESSION_ID || (agent === "claude" ? process.env.CLAUDE_CODE_SESSION_ID || event.session_id
  : agent === "antigravity" ? process.env.ANTIGRAVITY_CONVERSATION_ID || event.conversationId : process.env.CODEX_THREAD_ID);
const ownerKey = taskId ? "task:" + taskId : "agent:" + agent + (session ? "/" + encodeURIComponent(session) : "");
let database;
let scope;
let claims;
try {
  database = new DatabaseSync(databasePath, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 3000;");
  if (taskId) {
    try {
      const row = database.prepare("SELECT scope_json FROM tasks WHERE id = ?").get(taskId);
      if (row && row.scope_json) scope = JSON.parse(row.scope_json);
    } catch {
      // Databases created before scoped delegation have no scope column.
    }
  }
  if (scope && !scope.some((pattern) => globExpression(normalize(pattern)).test(projectPath))) {
    block(
      "Deck Core blocked an edit to " + projectPath +
      " because it is outside this task's delegated scope (" + scope.join(", ") + ")."
    );
  }
  claims = [];
  try {
    claims = database.prepare(
      "SELECT path_pattern, source_root, task_id, card_ref FROM claims WHERE owner_key = ? AND expires_at > ?"
    ).all(ownerKey, new Date().toISOString());
  } catch {
    claims = database.prepare(
      "SELECT path_pattern, source_root, task_id FROM claims WHERE owner_key = ? AND expires_at > ?"
    ).all(ownerKey, new Date().toISOString());
  }
} catch (error) {
  if (taskId || session) block("Deck Core blocked an edit because lease verification failed: " + (error?.message || String(error)));
  process.exit(0);
} finally {
  try { database?.close(); } catch {}
}
const matchingClaims = claims.filter(({ path_pattern: pattern, source_root: source }) => {
  if (taskId || !source) return globExpression(normalize(pattern)).test(projectPath);
  if (!existsSync(source)) return false;
  const fromSource = normalize(relative(realpathSync(source), resolve(realpathSync(workspaceRoot), projectPath)));
  return fromSource && !isAbsolute(fromSource) && fromSource !== ".." && !fromSource.startsWith("../") &&
    globExpression(normalize(pattern)).test(fromSource);
});
if (matchingClaims.length === 0) {
  block(
    "Deck Core blocked an unclaimed edit to " + projectPath +
    ". Call the Deck Core claim tool for this file first (with taskRef/taskId or trivial=true if eligible)." + (session && !taskId ? " Use sessionId " + session + "." : "")
  );
}
const vault = resolve(process.env.AGENTDECK_OBSIDIAN_DIR || binding.AGENTDECK_OBSIDIAN_DIR || projectRoot);
try {
  if (coordinatorBinding(vault, [taskId, ...matchingClaims.flatMap(claim => [claim.task_id, claim.card_ref])])) {
    block("Deck Core blocked an edit because a coordinator card cannot hold a write lease. Claim against an execution task card.");
  }
} catch (error) {
  block("Deck Core could not verify the card kind: " + (error?.message || String(error)));
}
const hasTaskBoundClaim = matchingClaims.some((claim) => Boolean(claim.task_id || claim.card_ref));
if (!hasTaskBoundClaim) {
  const defaultRequire = ["src/**", "test/**", ".agentdeck/**"];
  const defaultExempt = [".agentdeck/state/**", "**/*.local.json"];
  let policy = { mode: "enforce", requireGlobs: defaultRequire, exemptGlobs: defaultExempt };
  try {
    const policyPath = resolve(projectRoot, ".agentdeck/state", "card-policy.json");
    if (existsSync(policyPath)) {
      const parsed = JSON.parse(readFileSync(policyPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (parsed.mode) policy.mode = parsed.mode;
        if (Array.isArray(parsed.requireCard?.pathGlobs)) policy.requireGlobs = parsed.requireCard.pathGlobs;
        if (Array.isArray(parsed.exemptGlobs)) policy.exemptGlobs = parsed.exemptGlobs;
      }
    }
  } catch {}
  const matchesPolicy = (patterns, target) => patterns.some((p) => {
    const clean = normalize(p);
    if (globExpression(clean).test(target)) return true;
    return clean.startsWith("**/") && globExpression(clean.slice(3)).test(target);
  });
  if (policy.mode === "enforce" && !matchesPolicy(policy.exemptGlobs, projectPath) && matchesPolicy(policy.requireGlobs, projectPath)) {
    block(
      "Deck Core blocked an edit to " + projectPath +
      " because its active lease is not bound to a task card (taskId/taskRef). Create or reopen a card and re-claim with taskRef."
    );
  }
}

// Exit code 2 blocks in every supported CLI; Antigravity also reads a JSON decision.
function block(reason) {
  if (antigravity) console.log(JSON.stringify({ decision: "deny", reason }));
  console.error(reason);
  process.exit(2);
}


function coordinatorBinding(vault, references) {
  const identities = new Set(references.filter(Boolean).map(value => normalize(String(value)).toLowerCase().replace(/\\.md$/, "")));
  if (!identities.size) return false;
  const coordinatorKinds = ${JSON.stringify(COORDINATOR_CARD_KINDS)};
  const folders = ${JSON.stringify(cardFolders)};
  function containsCoordinator(folder) {
    if (!existsSync(folder)) return false;
    return readdirSync(folder, { withFileTypes: true }).some(entry => {
      const target = resolve(folder, entry.name);
      if (entry.isDirectory()) return containsCoordinator(target);
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) return false;
      const header = /^\\uFEFF?---\\r?\\n([\\s\\S]*?)\\r?\\n---(?=\\r?\\n|$)/.exec(readFileSync(target, "utf8"));
      if (!header) return false;
      function field(key) {
        return new RegExp("^" + key + ":[ \\t]*([^\\r\\n]*)", "m").exec(header[1])?.[1].trim().replace(/^['"]|['"]$/g, "");
      }
      if (!coordinatorKinds.includes(field("ad_type"))) return false;
      const fileStem = entry.name.replace(/\\.md$/i, "");
      return [field("task_id"), field("code"), fileStem, relative(vault, target)]
        .some(value => value && identities.has(normalize(value).toLowerCase().replace(/\\.md$/, "")));
    });
  }
  return folders.some(folder => containsCoordinator(resolve(vault, folder)));
}

function joinPath(...parts) {
  return parts.join(process.platform === "win32" ? "\\\\" : "/");
}
`;

const PRIME_HOOK_SOURCE = `#!/usr/bin/env node
// Deck Core SessionStart prime hook (strictly read-only & fail-open).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

function readJsonSafe(path) {
  try {
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function parseFrontmatterField(head, key) {
  const match = head.match(new RegExp("^" + key + ":[ \\\\t]*(.*)$", "m"));
  if (!match) return "";
  return match[1].trim().replace(/^["']|["']$/g, "");
}

function scanVaultCards(vaultRoot, recentHours, numbering) {
  const prefixPattern = new RegExp("^" + ${JSON.stringify(cardCodeFormat.prefixPattern)} + "$", "i");
  const valid = (value) => typeof value === "string" && prefixPattern.test(value);
  const defaults = ${JSON.stringify(cardCodeFormat.defaults)};
  const prefix = valid(numbering?.prefix) ? numbering.prefix : defaults.prefix;
  const accepted = Array.isArray(numbering?.acceptedPrefixes) ? numbering.acceptedPrefixes.filter(valid) : defaults.acceptedPrefixes;
  const codePattern = new RegExp("^(?:" + [prefix, ...accepted].join("|") + ")-" + ${JSON.stringify(cardCodeFormat.bodyPattern)} + "$", "i");
  const active = [];
  const recent = [];
  const cutoff = Date.now() - recentHours * 3600 * 1000;
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const head = readFileSync(full, "utf8").slice(0, 8192);
          const code = parseFrontmatterField(head, "code") || (basename(full).split("_")[0] || "");
          if (!codePattern.test(code)) continue;
          const status = (parseFrontmatterField(head, "status") || "open").toLowerCase();
          if (status === "cancelled") continue;
          const title = parseFrontmatterField(head, "title") || basename(full, ".md");
          const updatedAt = parseFrontmatterField(head, "updated_at");
          const updatedMs = updatedAt ? Date.parse(updatedAt.includes("T") ? updatedAt : updatedAt.replace(" ", "T")) : 0;
          if (status === "closed") {
            if (updatedMs >= cutoff) recent.push({ ref: code, status, title: title.slice(0, 48), updatedMs });
          } else {
            active.push({ ref: code, status, title: title.slice(0, 48), updatedMs });
          }
        } catch {}
      }
    }
  };
  walk(join(vaultRoot, "项目"));
  walk(join(vaultRoot, "Other Tasks"));
  walk(join(vaultRoot, "其他任务"));
  active.sort((a, b) => (b.updatedMs || 0) - (a.updatedMs || 0));
  recent.sort((a, b) => (b.updatedMs || 0) - (a.updatedMs || 0));
  return { active: active.slice(0, 5), recent: recent.slice(0, 3) };
}

try {
  const installation = fileURLToPath(new URL("../../", import.meta.url));
  const antigravityCfg = readJsonSafe(resolve(installation, ".agents/mcp_config.json"))?.mcpServers?.agentdeck?.env || {};
  const claudeCfg = readJsonSafe(resolve(installation, ".mcp.json"))?.mcpServers?.agentdeck?.env || {};
  const binding = Object.keys(claudeCfg).length > 0 ? claudeCfg : antigravityCfg;

  const workspaceRoot = resolve(
    process.env.AGENTDECK_WORKSPACE_ROOT || binding.AGENTDECK_WORKSPACE_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  );
  const projectRoot = resolve(
    process.env.AGENTDECK_HUB_ROOT || binding.AGENTDECK_HUB_ROOT || workspaceRoot
  );
  const obsidianDir = resolve(
    process.env.AGENTDECK_OBSIDIAN_DIR || binding.AGENTDECK_OBSIDIAN_DIR || projectRoot
  );
  const stateDir = process.env.AGENTDECK_STATE_DIR || binding.AGENTDECK_STATE_DIR;
  const dbPath = stateDir ? join(stateDir, "agentdeck.db") : join(projectRoot, ".agentdeck/state", "agentdeck.db");
  const policy = readJsonSafe(join(projectRoot, ".agentdeck/state", "card-policy.json"));
  const recentHours = policy?.preferContinuation?.recentWindowHours ?? 48;
  const policyMode = policy?.mode || "enforce";

  let activeTasks = [];
  let activeLeases = 0;
  if (existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1500;");
      activeTasks = db.prepare(
        "SELECT id, status, COALESCE(title, prompt) AS title FROM tasks WHERE status IN ('queued','running','paused','needs_reassignment') ORDER BY updated_at DESC LIMIT 5"
      ).all();
      const row = db.prepare("SELECT COUNT(*) AS count FROM claims WHERE expires_at > ?").get(new Date().toISOString());
      activeLeases = Number(row?.count || 0);
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  const vault = scanVaultCards(obsidianDir, recentHours,
    (stateDir && readJsonSafe(join(stateDir, "card-policy.json")) || readJsonSafe(join(obsidianDir, ".agentdeck/state", "card-policy.json")) || policy)?.numbering);
  const activeLabels = [
    ...vault.active.map((c) => c.ref + " [" + c.status + "] \\"" + c.title + "\\""),
    ...activeTasks.map((t) => t.id + " [" + t.status + "] \\"" + String(t.title || "").split(/\\r?\\n/)[0].slice(0, 48) + "\\""),
  ].slice(0, 5);
  const lines = [];
  if (activeLabels.length > 0 || vault.recent.length > 0 || activeLeases > 0) {
    lines.push("[Deck Core Prime] Policy=" + policyMode + " | Active leases=" + activeLeases);
    if (activeLabels.length > 0) lines.push("Active cards/tasks: " + activeLabels.join("; "));
    if (vault.recent.length > 0) {
      lines.push("Recent (" + recentHours + "h) continuable: " + vault.recent.map((c) => c.ref + " [" + c.status + "] \\"" + c.title + "\\"").join("; "));
    }
    lines.push("Claiming core/multi-file edits requires an active taskRef/taskId (prefer continuing a recent card before creating a new one).");
    console.log(lines.join("\\n"));
  }
} catch {
  // Fail-open: SessionStart must never block CLI startup.
}
process.exit(0);
`;

const EXECUTION_HOOK_SOURCE = `#!/usr/bin/env node
// Deck Core execution lifecycle hook. Observation comes from real tool/lifecycle events,
// never from a timer, model call, read, or bare lease.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

function readJson(path) {
  try {
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, "utf8").replace(/^\\uFEFF/, ""));
  } catch {
    return {};
  }
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

async function main() {
  const forced = process.argv[2] || "";
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let event = {};
  try { event = input.trim() ? JSON.parse(input) : {}; } catch { return; }
  const installation = fileURLToPath(new URL("../../", import.meta.url));
  const claudeCfg = readJson(resolve(installation, ".mcp.json")).mcpServers?.agentdeck?.env || {};
  const antigravityCfg = readJson(resolve(installation, ".agents/mcp_config.json")).mcpServers?.agentdeck?.env || {};
  const binding = Object.keys(claudeCfg).length ? claudeCfg : antigravityCfg;
  const workspaceRoot = resolve(
    process.env.AGENTDECK_WORKSPACE_ROOT || binding.AGENTDECK_WORKSPACE_ROOT ||
    process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd()
  );
  const hubRoot = resolve(process.env.AGENTDECK_HUB_ROOT || binding.AGENTDECK_HUB_ROOT || workspaceRoot);
  const stateDir = process.env.AGENTDECK_STATE_DIR || binding.AGENTDECK_STATE_DIR ||
    join(hubRoot, ".agentdeck", "state");
  const agent = normalize(
    process.env.AGENTDECK_AGENT || binding.AGENTDECK_AGENT ||
    (event.toolCall ? "antigravity" : event.session_id ? "claude" : "")
  );
  const session = String(
    process.env.AGENTDECK_SESSION_ID || binding.AGENTDECK_SESSION_ID ||
    (agent === "claude" ? process.env.CLAUDE_CODE_SESSION_ID || event.session_id :
      agent === "antigravity" ? process.env.ANTIGRAVITY_CONVERSATION_ID || event.conversationId :
      agent === "codex" ? process.env.CODEX_THREAD_ID :
      agent === "dsh" ? process.env.DSH_SESSION_ID : "") || ""
  ).trim();
  if (!agent || agent === "unknown") return;
  const phase = forced || (
    ["Stop", "SessionEnd"].includes(event.hook_event_name) ? "finish" :
      event.hook_event_name === "SessionStart" ? "start" : "activity"
  );
  const stateFile = join(
    stateDir, "execution-hooks",
    createHash("sha1").update(agent + "\\0" + (session || "no-session")).digest("hex") + ".json"
  );
  // Only explicit starts own a generation. A read, session start or newly
  // acquired lease cannot create one. Never rediscover a newer ID on Stop.
  if (!session) return;
  let prior = readJson(stateFile);
  const bound = String(process.env.AGENTDECK_TASK_ID || binding.AGENTDECK_TASK_ID || "").trim();
  let taskRef = prior.taskRef;
  if (phase === "finish") {
    if (!prior.runId || !taskRef || (bound && bound !== taskRef)) return;
  } else {
    const dbPath = join(stateDir, "agentdeck.db");
    if (!existsSync(dbPath)) return;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(
        "SELECT r.task_id,r.id,r.execution_kind FROM task_runs r JOIN tasks t ON t.id=r.task_id " +
        "WHERE r.agent=? AND r.session_id=? AND r.status='running' " +
        "AND ((r.execution_kind='interactive' AND t.status='running') OR " +
        "(r.execution_kind='review' AND t.status='completed')) AND (?='' OR r.task_id=?) LIMIT 2"
      ).all(agent, session, bound, bound);
      if (rows.length !== 1) return;
      const row = rows[0];
      taskRef = row.task_id;
      if (prior.runId !== row.id || prior.taskRef !== taskRef) {
        prior = {taskRef, runId: row.id, kind: row.execution_kind};
      }
    } finally {
      db.close();
    }
  }
  if (!taskRef || !prior.runId) return;
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const dispatchPy = join(hubRoot, ".agentdeck", "agent_dispatch.py");
  if (!existsSync(dispatchPy)) return;
  const call = (extra) => {
    const result = spawnSync(
      python,
      ["-B", "-X", "utf8", dispatchPy, "execution", "--task-dir", taskRef, ...extra],
      {
        cwd: hubRoot,
        env: { ...process.env, AGENTDECK_HUB_ROOT: hubRoot, AGENTDECK_STATE_DIR: stateDir },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      }
    );
    if (result.status !== 0) return {};
    try {
      const line = String(result.stdout || "").trim().split("\\n").at(-1) || "{}";
      return JSON.parse(line);
    } catch {
      return {};
    }
  };
  const save = (runId) => {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({
      taskRef, kind: prior.kind, runId: runId ?? prior.runId ?? null, lastActivityAt: Date.now(), agent, session
    }), "utf8");
  };
  const heartbeatMs = Number(process.env.AGENTDECK_ACTIVE_HEARTBEAT_MS) > 0
    ? Math.max(60 * 1000, Number(process.env.AGENTDECK_ACTIVE_HEARTBEAT_MS))
    : 5 * 60 * 1000;
  if (phase === "start") return;
  if (phase === "activity") {
    if (!prior.lastActivityAt || Date.now() - Number(prior.lastActivityAt) >= heartbeatMs) {
      const result = call([
        "--event", "activity", "--agent", agent, "--session-id", session,
        "--kind", prior.kind || "interactive", "--run-id", String(prior.runId),
      ]);
      if (result.ok && result.updated === 1) {
        prior = { ...prior, taskRef, lastActivityAt: Date.now(), runId: result.run_id ?? prior.runId };
        save(prior.runId);
      }
    }
    return;
  }
  if (phase === "finish") {
    const extra = [
      "--event", "finish", "--agent", agent, "--session-id", session, "--run-status", "completed",
    ];
    if (!prior.runId) return;
    extra.push("--kind", prior.kind || "interactive", "--run-id", String(prior.runId));
    call(extra);
    rmSync(stateFile, { force: true });
  }
}

await main().catch(() => {});
process.exit(0);
`;

interface ClaudeSettings {
  hooks?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Write the shared edit-guard script that both Claude and Antigravity hooks run. */
export function installClaimGuardScript(projectRoot = process.cwd()): void {
  const hookPath = join(projectRoot, ".claude", "hooks", HOOK_NAME);
  mkdirSync(dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, HOOK_SOURCE, "utf8");
}

/** Write the read-only, fail-open SessionStart prime script. */
export function installSessionPrimeScript(projectRoot = process.cwd()): void {
  const primePath = join(projectRoot, ".claude", "hooks", PRIME_HOOK_NAME);
  mkdirSync(dirname(primePath), { recursive: true });
  writeFileSync(primePath, PRIME_HOOK_SOURCE, "utf8");
}

/** Write the tool/lifecycle-driven execution hook (fail-open, no timers or model calls). */
export function installExecutionHookScript(projectRoot = process.cwd()): void {
  const hookPath = join(projectRoot, ".claude", "hooks", EXECUTION_HOOK_NAME);
  mkdirSync(dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, EXECUTION_HOOK_SOURCE, "utf8");
}

export function installClaudeClaimHook(projectRoot = process.cwd()): void {
  const settingsPath = join(projectRoot, ".claude", "settings.json");
  installClaimGuardScript(projectRoot);
  installSessionPrimeScript(projectRoot);
  installExecutionHookScript(projectRoot);

  let settings: ClaudeSettings = {};
  if (existsSync(settingsPath)) {
    const source = readFileSync(settingsPath, "utf8").trim();
    if (source) settings = JSON.parse(source) as ClaudeSettings;
  }
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  const existing = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const isExecutionHook = (group: unknown): boolean =>
    JSON.stringify(group).includes(EXECUTION_HOOK_NAME);
  hooks.PreToolUse = [
    ...existing.filter((group) => {
      const serialized = JSON.stringify(group);
      return !serialized.includes(HOOK_NAME) && !isExecutionHook(group);
    }),
    {
      matcher: "Edit|Write",
      hooks: [{ type: "command", command: "node", args: [HOOK_COMMAND] }],
    },
    {
      matcher: ".*",
      hooks: [{ type: "command", command: "node", args: [EXECUTION_HOOK_COMMAND, "activity"] }],
    },
  ];
  const existingStart = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  hooks.SessionStart = [
    ...existingStart.filter((group) =>
      !JSON.stringify(group).includes(PRIME_HOOK_NAME) && !isExecutionHook(group)),
    {
      hooks: [{ type: "command", command: "node", args: [PRIME_HOOK_COMMAND] }],
    },
    {
      hooks: [{ type: "command", command: "node", args: [EXECUTION_HOOK_COMMAND, "start"] }],
    },
  ];
  for (const [eventName, phase] of [
    ["PostToolUse", "activity"], ["Stop", "finish"], ["SessionEnd", "finish"],
  ] as const) {
    const current = Array.isArray(hooks[eventName]) ? hooks[eventName] as unknown[] : [];
    hooks[eventName] = [
      ...current.filter((group) => !isExecutionHook(group)),
      {
        hooks: [{ type: "command", command: "node", args: [EXECUTION_HOOK_COMMAND, phase] }],
      },
    ];
  }
  settings.hooks = hooks;
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** How an MCP client starts the Deck Core server (no shell is involved). */
export interface McpLauncher {
  command: string;
  args: string[];
}

/**
 * Register Deck Core in the project's .mcp.json for Claude Code, keeping any
 * other servers and settings already there.
 */
export function installClaudeMcpConfig(
  projectRoot: string,
  launcher: McpLauncher,
  extraEnv: Record<string, string> = {},
): void {
  const path = join(projectRoot, ".mcp.json");
  const config = readJson(path);
  config.mcpServers = {
    ...(config.mcpServers as Record<string, unknown> | undefined),
    agentdeck: {
      type: "stdio",
      command: launcher.command,
      args: launcher.args,
      env: { AGENTDECK_AGENT: "claude", ...extraEnv },
    },
  };
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/**
 * Approve the project's Deck Core server for this user, as Claude Code itself
 * does when you accept its prompt. settings.local.json is personal and not
 * committed, so a cloned repo still asks each teammate.
 */
export function approveClaudeMcpServer(projectRoot: string): void {
  const path = join(projectRoot, ".claude", "settings.local.json");
  const settings = readJson(path);
  const enabled = Array.isArray(settings.enabledMcpjsonServers) ? (settings.enabledMcpjsonServers as unknown[]) : [];
  if (enabled.includes("agentdeck")) return;
  settings.enabledMcpjsonServers = [...enabled, "agentdeck"];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Write a JSON file, or delete it when nothing is left in it. */
function writeOrRemove(path: string, value: Record<string, unknown>): void {
  if (Object.keys(value).length === 0) rmSync(path, { force: true });
  else writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Remove a folder only if it is empty. */
function removeIfEmpty(directory: string): void {
  if (existsSync(directory) && readdirSync(directory).length === 0) rmdirSync(directory);
}

/**
 * Undo every agent integration `init` wrote in this project, keeping the
 * user's own servers, hooks and settings. Returns the files it changed.
 */
export function removeAgentIntegrations(projectRoot: string, owned: (path: string) => boolean = () => true): string[] {
  const changed: string[] = [];
  const edit = (relativePath: string, update: (value: Record<string, unknown>) => boolean): void => {
    if (!owned(relativePath.replaceAll("\\", "/"))) return;
    const path = join(projectRoot, relativePath);
    if (!existsSync(path)) return;
    const value = readJson(path);
    if (update(value)) {
      writeOrRemove(path, value);
      changed.push(relativePath);
    }
  };
  const dropServer = (value: Record<string, unknown>): boolean => {
    const servers = value.mcpServers as Record<string, unknown> | undefined;
    if (!servers || !("agentdeck" in servers)) return false;
    delete servers.agentdeck;
    if (Object.keys(servers).length === 0) delete value.mcpServers;
    return true;
  };

  edit(".mcp.json", dropServer);
  edit(join(".agents", "mcp_config.json"), dropServer);
  edit(join(".agents", "hooks.json"), (value) => {
    if (!("agentdeck-claim-guard" in value)) return false;
    delete value["agentdeck-claim-guard"];
    return true;
  });
  edit(join(".claude", "settings.json"), (value) => {
    let touched = false;
    const hooks = value.hooks as Record<string, unknown> | undefined;
    if (hooks && Array.isArray(hooks.PreToolUse)) {
      const kept = hooks.PreToolUse.filter((group) => {
        const serialized = JSON.stringify(group);
        return !serialized.includes(HOOK_NAME) && !serialized.includes(EXECUTION_HOOK_NAME);
      });
      if (kept.length !== hooks.PreToolUse.length) {
        touched = true;
        if (kept.length > 0) hooks.PreToolUse = kept;
        else delete hooks.PreToolUse;
      }
    }
    if (hooks && Array.isArray(hooks.SessionStart)) {
      const kept = hooks.SessionStart.filter((group) => {
        const serialized = JSON.stringify(group);
        return !serialized.includes(PRIME_HOOK_NAME) && !serialized.includes(EXECUTION_HOOK_NAME);
      });
      if (kept.length !== hooks.SessionStart.length) {
        touched = true;
        if (kept.length > 0) hooks.SessionStart = kept;
        else delete hooks.SessionStart;
      }
    }
    for (const eventName of ["PostToolUse", "Stop", "SessionEnd"] as const) {
      if (!Array.isArray(hooks?.[eventName])) continue;
      const kept = (hooks[eventName] as unknown[]).filter((group) =>
        !JSON.stringify(group).includes(EXECUTION_HOOK_NAME));
      if (kept.length !== (hooks[eventName] as unknown[]).length) {
        touched = true;
        if (kept.length > 0) hooks[eventName] = kept;
        else delete hooks[eventName];
      }
    }
    if (hooks && Object.keys(hooks).length === 0) delete value.hooks;
    const statusLine = value.statusLine as { command?: unknown } | undefined;
    if (statusLine && String(statusLine.command ?? "").includes(STATUSLINE_NAME)) {
      delete value.statusLine;
      touched = true;
    }
    return touched;
  });
  edit(join(".claude", "settings.local.json"), (value) => {
    const enabled = value.enabledMcpjsonServers;
    if (!Array.isArray(enabled) || !enabled.includes("agentdeck")) return false;
    const kept = enabled.filter((name) => name !== "agentdeck");
    if (kept.length > 0) value.enabledMcpjsonServers = kept;
    else delete value.enabledMcpjsonServers;
    return true;
  });

  for (const script of [HOOK_NAME, PRIME_HOOK_NAME, EXECUTION_HOOK_NAME, STATUSLINE_NAME]) {
    if (!owned(".claude/hooks/" + script)) continue;
    const path = join(projectRoot, ".claude", "hooks", script);
    if (existsSync(path)) {
      rmSync(path);
      changed.push(join(".claude", "hooks", script));
    }
  }
  removeIfEmpty(join(projectRoot, ".claude", "hooks"));
  removeIfEmpty(join(projectRoot, ".claude"));
  removeIfEmpty(join(projectRoot, ".agents"));
  return changed;
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const source = readFileSync(path, "utf8").trim();
  return source ? (JSON.parse(source) as Record<string, unknown>) : {};
}

/**
 * Connect Antigravity CLI through workspace files in .agents/: the Deck Core
 * MCP server and the shared edit guard as a PreToolUse hook. Existing servers
 * and hooks are preserved. The guard script itself lives in .claude/hooks/ and
 * is written here too. Antigravity also needs one global permission rule,
 * "mcp(agentdeck/*)", because its permission rules are global-only.
 */
export function installAntigravityIntegration(
  projectRoot: string,
  launcher: McpLauncher,
  extraEnv: Record<string, string> = {},
): void {
  const directory = join(projectRoot, ".agents");
  mkdirSync(directory, { recursive: true });
  installClaimGuardScript(projectRoot);
  installSessionPrimeScript(projectRoot);
  installExecutionHookScript(projectRoot);

  const mcpPath = join(directory, "mcp_config.json");
  const mcp = readJson(mcpPath);
  mcp.mcpServers = {
    ...(mcp.mcpServers as Record<string, unknown> | undefined),
    agentdeck: {
      command: launcher.command,
      args: launcher.args,
      env: { AGENTDECK_AGENT: "antigravity", ...extraEnv },
    },
  };
  writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`, "utf8");

  const hooksPath = join(directory, "hooks.json");
  const hooks = readJson(hooksPath);
  hooks["agentdeck-claim-guard"] = {
    enabled: true,
    PreToolUse: [
      {
        matcher: "write_to_file|replace_file_content|multi_replace_file_content",
        // Antigravity runs workspace hooks from .agents/, hence the "../".
        hooks: [{ type: "command", command: `node ../.claude/hooks/${HOOK_NAME}` }],
      },
      {
        // Tool activity (including read-only tools) drives the 5-minute heartbeat gate.
        matcher: ".*",
        hooks: [{ type: "command", command: `node ../.claude/hooks/${EXECUTION_HOOK_NAME} activity` }],
      },
    ],
    SessionStart: [
      {
        hooks: [{ type: "command", command: `node ../.claude/hooks/${PRIME_HOOK_NAME}` }],
      },
      {
        hooks: [{ type: "command", command: `node ../.claude/hooks/${EXECUTION_HOOK_NAME} start` }],
      },
    ],
  };
  writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, "utf8");
}

const STATUSLINE_NAME = "agentdeck-statusline.mjs";
