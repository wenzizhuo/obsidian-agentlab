#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

function normalize(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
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
        expression += "\\[";
      }
    } else {
      expression += character.replace(/[\\^$+?.()|{}[\]]/g, "\\$&");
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
  catch { block("AgentDeck could not read the workspace MCP configuration."); }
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
  block("AgentDeck blocked an edit outside the delegated workspace.");
}
try {
  const realRoot = realpathSync(workspaceRoot);
  const realTargetAncestor = realpathSync(existingAncestor(absolute));
  if (realTargetAncestor !== realRoot && !insideRoot(realRoot, realTargetAncestor)) {
    block("AgentDeck blocked an edit that resolves outside the delegated workspace.");
  }
} catch {
  // If workspace root cannot be resolved, fail below on DB check when in a delegated task.
}

const stateDir = process.env.AGENTDECK_STATE_DIR || binding.AGENTDECK_STATE_DIR;
const projectRoot = process.env.AGENTDECK_HUB_ROOT || binding.AGENTDECK_HUB_ROOT || workspaceRoot;
const databasePath = stateDir ? joinPath(stateDir, "agentdeck.db") : joinPath(projectRoot, ".agentdeck", "state", "agentdeck.db");
if (!existsSync(databasePath)) {
  if (taskId || binding.AGENTDECK_HUB_ROOT || stateDir) block("AgentDeck blocked an edit because the coordination database is missing: " + databasePath);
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
      "AgentDeck blocked an edit to " + projectPath +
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
  if (taskId || session) block("AgentDeck blocked an edit because lease verification failed: " + (error?.message || String(error)));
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
    "AgentDeck blocked an unclaimed edit to " + projectPath +
    ". Call the AgentDeck claim tool for this file first (with taskRef/taskId or trivial=true if eligible)." + (session && !taskId ? " Use sessionId " + session + "." : "")
  );
}
const hasTaskBoundClaim = matchingClaims.some((claim) => Boolean(claim.task_id || claim.card_ref));
if (!hasTaskBoundClaim) {
  const defaultRequire = ["src/**", "test/**", ".agentdeck/**"];
  const defaultExempt = [".agentdeck/state/**", "**/*.local.json", "**/*.local.yaml"];
  let policy = { mode: "enforce", requireGlobs: defaultRequire, exemptGlobs: defaultExempt };
  try {
    const policyPath = resolve(projectRoot, ".agentdeck", "state", "card-policy.json");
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
      "AgentDeck blocked an edit to " + projectPath +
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

function joinPath(...parts) {
  return parts.join(process.platform === "win32" ? "\\" : "/");
}
