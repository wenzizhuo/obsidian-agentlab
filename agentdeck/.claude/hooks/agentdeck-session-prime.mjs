#!/usr/bin/env node
// AgentDeck SessionStart prime hook (strictly read-only & fail-open).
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
  const match = head.match(new RegExp("^" + key + ":[ \\t]*(.*)$", "m"));
  if (!match) return "";
  return match[1].trim().replace(/^["']|["']$/g, "");
}

// Card numbering lives in card-policy.json `numbering`: the active `prefix` plus
// legacy `acceptedPrefixes`. Full dotted codes (ad-ex.7.5.10) stay valid.
const DEFAULT_PREFIX = "ad";
const DEFAULT_ACCEPTED_PREFIXES = ["ah"];
function normalizePrefix(value) {
  return typeof value === "string" && /^[a-z][a-z0-9]*$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : "";
}
function cardCodePattern(policy) {
  const numbering = policy && typeof policy.numbering === "object" && policy.numbering ? policy.numbering : {};
  const prefixes = [
    normalizePrefix(numbering.prefix),
    ...(Array.isArray(numbering.acceptedPrefixes) ? numbering.acceptedPrefixes.map(normalizePrefix) : []),
  ].filter(Boolean);
  const list = [...new Set(prefixes.length ? prefixes : [DEFAULT_PREFIX, ...DEFAULT_ACCEPTED_PREFIXES])];
  return new RegExp("^(?:" + list.join("|") + ")-[a-z0-9]+(?:\\.[a-z0-9]+)*$", "i");
}

function scanVaultCards(vaultRoot, recentHours, codeRe) {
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
          if (!codeRe.test(code)) continue;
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
  walk(join(vaultRoot, "其他任务"));
  walk(join(vaultRoot, "Projects"));
  walk(join(vaultRoot, "Inbox"));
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
  const dbPath = stateDir ? join(stateDir, "agentdeck.db") : join(projectRoot, ".agentdeck", "state", "agentdeck.db");
  const policy = readJsonSafe(join(projectRoot, ".agentdeck", "state", "card-policy.json"));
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

  const vault = scanVaultCards(obsidianDir, recentHours, cardCodePattern(policy));
  const activeLabels = [
    ...vault.active.map((c) => c.ref + " [" + c.status + "] \"" + c.title + "\""),
    ...activeTasks.map((t) => t.id + " [" + t.status + "] \"" + String(t.title || "").split(/\r?\n/)[0].slice(0, 48) + "\""),
  ].slice(0, 5);
  const lines = [];
  if (activeLabels.length > 0 || vault.recent.length > 0 || activeLeases > 0) {
    lines.push("[AgentDeck Prime] Policy=" + policyMode + " | Active leases=" + activeLeases);
    if (activeLabels.length > 0) lines.push("Active cards/tasks: " + activeLabels.join("; "));
    if (vault.recent.length > 0) {
      lines.push("Recent (" + recentHours + "h) continuable: " + vault.recent.map((c) => c.ref + " [" + c.status + "] \"" + c.title + "\"").join("; "));
    }
    lines.push("Claiming core/multi-file edits requires an active taskRef/taskId (prefer continuing a recent card before creating a new one).");
    console.log(lines.join("\n"));
  }
} catch {
  // Fail-open: SessionStart must never block CLI startup.
}
process.exit(0);
