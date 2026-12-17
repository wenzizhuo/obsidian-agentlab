import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolveInboxFolder } from "./i18n.js";
import { join } from "node:path";

const START_MARKER = "<!-- agentdeck-context:start -->";
const END_MARKER = "<!-- agentdeck-context:end -->";
const BLOCK = `${START_MARKER}
## AgentDeck rules

- Explicit human instructions take precedence within the runtime permission boundary.
- Use the configured vault language (\`vault_lang\`, \`en\` or \`zh\`) for user dialogue, card overview (\`# Task Overview\` / \`# 任务概览\`), and UI. Use concise English for agent-to-agent specs, Orders, Prompts, Receipts, \`log_progress\`, \`note\`, and card details (\`# Details\` / \`# 补充细节\`). Keep literal vault names and badges in backticks, such as \`Projects/\`, \`项目/\`, \`Inbox/\`, \`其他任务/\`, \`Dashboard.md\`, \`工作台.md\`, and \`✔ 已结案\`.
- Bind claims for non-trivial edits to an active \`taskRef\` or \`taskId\`. Claim precise paths before editing, renew with \`heartbeat\`, and finish with \`release\`. Follow the configured card policy for micro-edits and continuation.
- Omit \`--user-instruction\` and \`user_instructions\` unless the user explicitly requests verbatim local archival. Preserve formal dispatch and actual worker exchanges.
- Use one master card for coordinated work. Stage external or heavy commands and report verified evidence. End card-related user replies with the card code and title.

### Read only the route you need

| Task | Reference |
|---|---|
| Card operations, CLI, leases, staging | \`.agentdeck/SKILL.md\` |
| Agent selection and Hop-2 dispatch | \`.agentdeck/SUBAGENT-DISPATCH.md\` |
| Web handoff, status, rollback, SSH | \`.agentdeck/AGENTDECK-WORKFLOW.md\` |
| Source changes and relevant context | \`.agentdeck/state/context/MAP.md\` |
${END_MARKER}`;

const ONBOARDING_HINT = "If onboarding context is pending and \`.agentdeck/state/ONBOARDING.md\` exists, complete the one-time mapping steps inside it.";

function installBlock(path: string, heading: string, onboardingPending: boolean, inbox: string): void {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : `${heading}\n`;
  const start = existing.indexOf(START_MARKER);
  const end = existing.indexOf(END_MARKER);
  const template = BLOCK.replace("其他任务/", inbox + "/");
  const block = onboardingPending ? template.replace(END_MARKER, `\n${ONBOARDING_HINT}\n${END_MARKER}`) : template;
  let updated: string;

  if (start !== -1 && end !== -1 && end > start) {
    updated = `${existing.slice(0, start)}${block}${existing.slice(end + END_MARKER.length)}`;
  } else {
    updated = `${existing.trimEnd()}\n\n${block}\n`;
  }
  writeFileSync(path, updated, "utf8");
}

export function installAgentInstructions(projectRoot = process.cwd(), onboardingPending = false): void {
  const inbox = resolveInboxFolder(projectRoot, "zh");
  installBlock(join(projectRoot, "AGENTS.md"), "# Agent instructions", onboardingPending, inbox);
  installBlock(join(projectRoot, "CLAUDE.md"), "# Claude Code instructions", onboardingPending, inbox);
}

const runtimeIgnorePatterns = [
  ".agentdeck/state/install.local.json*",
  ".agentdeck/state/card-codes.db*",
  ".agentdeck/raw/",
  ".agentdeck/state/notes.txt",
  ".agentdeck/state/journal/",
  ".agentdeck/state/runs/",
  ".agentdeck/state/tasks/",
  ".agentdeck/state/later/",
  ".agentdeck/state/agentdeck.db",
  ".agentdeck/state/agentdeck.db-shm",
  ".agentdeck/state/agentdeck.db-wal",
  ".claude/settings.local.json",
  ".agentdeck/state/ONBOARDING.md",
];

/**
 * Remove the Deck Core block from AGENTS.md and CLAUDE.md, deleting a file
 * that only held the heading `init` created. Returns the files it changed.
 */
export function removeAgentInstructions(projectRoot = process.cwd()): string[] {
  const changed: string[] = [];
  for (const [name, heading] of [
    ["AGENTS.md", "# Agent instructions"],
    ["CLAUDE.md", "# Claude Code instructions"],
  ] as const) {
    const path = join(projectRoot, name);
    if (!existsSync(path)) continue;
    const existing = readFileSync(path, "utf8");
    const start = existing.indexOf(START_MARKER);
    const end = existing.indexOf(END_MARKER);
    if (start === -1 || end < start) continue;
    const rest = `${existing.slice(0, start).trimEnd()}\n${existing.slice(end + END_MARKER.length).trimStart()}`.trim();
    if (rest === "" || rest === heading) rmSync(path);
    else writeFileSync(path, `${rest}\n`, "utf8");
    changed.push(name);
  }
  return changed;
}

/**
 * Remove Deck Core's ignore lines. The settings.local.json line stays while
 * that file exists, because it can hold the user's own private settings.
 */
export function removeRuntimeIgnores(projectRoot = process.cwd()): boolean {
  const path = join(projectRoot, ".gitignore");
  if (!existsSync(path)) return false;
  const existing = readFileSync(path, "utf8");
  const ours = new Set<string>(["# Deck Core local runtime", ...runtimeIgnorePatterns]);
  if (existsSync(join(projectRoot, ".claude", "settings.local.json"))) ours.delete(".claude/settings.local.json");
  const lines = existing.split(/\r?\n/);
  const start = lines.lastIndexOf("# Deck Core local runtime");
  if (start < 0) return false;
  const kept = lines.filter((line, i) => i < start || !ours.has(line.trim()));
  if (kept.length === lines.length) return false;
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text === "") rmSync(path);
  else writeFileSync(path, `${text}\n`, "utf8");
  return true;
}

export function installRuntimeIgnores(projectRoot = process.cwd()): void {
  const path = join(projectRoot, ".gitignore");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = runtimeIgnorePatterns.filter((pattern) => !lines.has(pattern));
  if (missing.length === 0) return;
  const separator = existing.trimEnd() ? "\n\n" : "";
  writeFileSync(
    path,
    `${existing.trimEnd()}${separator}# Deck Core local runtime\n${missing.join("\n")}\n`,
    "utf8",
  );
}
