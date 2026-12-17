#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scopeDirectories } from "./core/scope.js";

import { buildCodexMcpOverride, getAgentAdapter, loadAgentRegistry } from "./adapters/adapter.js";
import { getAgentDeckPaths, openDatabase } from "./core/database.js";
import { cardFolders } from "./core/i18n.js";
import { checkQuota } from "./core/quota.js";
import { resolveEffectiveModel } from "./core/tiers.js";
import { runAgent } from "./core/runner.js";
import { contextMap } from "./core/memory.js";
import { heartbeatClaims, releaseClaims } from "./core/claims.js";
import { createNotice } from "./core/notices.js";
import { beginDirectTracking, clearDirectTracking, directWorkspaceResult } from "./core/task-routing.js";
import { watchTaskEdits } from "./core/collisions.js";
import { findTaskCard, taskVault } from "./core/task-codes.js";
import { syncObsidianTaskNote } from "./core/task-notes.js";
import { executionDirectory, finalizeTaskWorkspace } from "./core/worktrees.js";
import {
  assertBudgetLeft,
  completeTask,
  failTask,
  handOffTask,
  noticeBudget,
  isAllowanceError,
  recordAgentReply,
  finishTaskRun,
  startTaskRun,
  getTask,
  latestTaskPrompt,
  markTaskRunning,
  outOfScopePatchPath,
  recordTaskWorkspaceResult,
  setTaskAgentProcess,
  isStoppedByUser,
} from "./core/tasks.js";

function scopeInstructions(scope: string[] | undefined, isolated: boolean, workspaceRoot: string): string[] {
  if (!scope) return [];
  return [
    `- Your write scope is: ${scope.join(", ")}. Deck Core already claimed it for this task; only claim files inside it.`,
    `- Resolve relative paths in the scope and request from the task project root: ${workspaceRoot}. Resolve file paths against that root even when your CLI starts in a narrower directory. Use project-relative paths for Deck Core claims.`,
    isolated ? "- Keep edits inside that scope. Deck Core saves out-of-scope changes separately from the task branch."
      : "- Keep every edit, including shell operations, inside that scope. The scope reservation grants access. Claim the specific files you will edit to record ownership in this shared directory.",
  ];
}

/** The agent cannot (or should not) continue; save its work and hand the task on. */
class AllowanceHandoff extends Error {}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 300) ?? "";
}

export const STATIC_WORKER_PROTOCOL_PREFIX = [
  "## Runtime Protocol (Contract v1)",
  "- Language: Write all Agent-to-Agent receipts, progress notes, and replies in concise English; use the configured vault language (`vault_lang`, `en` or `zh`) for human-facing chat or card overview (`# Task Overview` / `# 任务概览`).",
  "- Fail-fast (stop immediately and report BLOCKED if): (1) required input/path is missing, (2) instructions conflict unresolvably, (3) permission/tool boundary blocks the task, or (4) external dependency/env is broken.",
  "- 2-Strike Breaker: If the same root-cause error recurs twice with no state change, stop retrying and report BLOCKED.",
  "- Receipt format: Start final reply with `[DONE | <MODE>]`, `[DONE_WITH_FOLLOWUPS | <MODE>]`, `[PARTIAL | <MODE>]`, or `[BLOCKED | <MODE>]` (or `HANDOFF:` on quota stop), listing facts, changed files, and verified checks.",
  "- Workspace hygiene: Never create external temp files (e.g. `/tmp`); keep all scratch files inside the workspace or `.agentdeck/state/`.",
].join("\n");

export function buildRuntimeBoundaryNotes(opts: {
  agent: string;
  permission: string;
  executionRoot: string;
  projectRoot: string;
  launchCwd: string;
  scope?: string[];
}): string[] {
  const notes: string[] = [
    `Roots: executionRoot=${opts.executionRoot}, projectRoot=${opts.projectRoot}${opts.launchCwd !== opts.executionRoot ? `, launchCwd=${opts.launchCwd}` : ""}. Resolve relative target paths against executionRoot.`,
  ];
  const scopeLabel = opts.scope?.length ? opts.scope.join(", ") : "(unscoped)";
  if (opts.agent === "antigravity") {
    notes.push(`Tool boundary (antigravity, ${opts.permission}): headless mode forbids terminal commands (any denial ends the turn immediately); no native path isolation, rely on Deck Core claim + edit hooks.`);
  } else if (opts.agent === "claude") {
    notes.push(
      opts.permission === "read-only"
        ? "Tool boundary (claude, read-only): running in `--permission-mode plan`; file edits are disabled."
        : `Tool boundary (claude, workspace-write): running in \`dontAsk\` with Edit/Write allowlisted to ${scopeLabel}; out-of-scope edits will be denied.`,
    );
  } else if (opts.agent === "codex") {
    notes.push(`Tool boundary (codex, ${opts.permission}): sandbox \`-s ${opts.permission}\`${opts.scope?.length ? ` with \`--cd\`/\`--add-dir\` (${scopeLabel})` : ""}; writing to \`/tmp\` is forbidden.`);
  } else if (opts.agent === "dsh") {
    notes.push(`Tool boundary (dsh, ${opts.permission}): CLI starts in sessionWorkspace (${opts.launchCwd}) under \`DSH_PERMISSION_MODE=${opts.permission}\`; resolve all target paths against executionRoot (${opts.executionRoot}).`);
  }
  return notes;
}

export interface PromptArtifact {
  task_id: string;
  round: number;
  original_task: string;
  effective_prompt: string;
  prompt_hash: string;
  execution_root: string;
  project_root: string;
  permission: string;
  agent: string;
  model: string | null;
  selection?: { tier?: string; effort?: string; serviceTier?: string; modelMapped: boolean; effortMapped: boolean };
  created_at: string;
}

export function persistPromptArtifact(opts: {
  projectRoot: string;
  taskId: string;
  originalTask: string;
  effectivePrompt: string;
  executionRoot: string;
  permission: string;
  agent: string;
  model?: string | null;
  selection?: PromptArtifact["selection"];
}): { path: string; artifact: PromptArtifact } {
  const byIdDir = join(opts.projectRoot, ".agentdeck", "raw", "by-id", opts.taskId);
  mkdirSync(byIdDir, { recursive: true });
  let maxRound = 0;
  for (const entry of readdirSync(byIdDir)) {
    const match = /^round-(\d+)_prompt\.json$/i.exec(entry);
    if (match) {
      const n = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(n) && n > maxRound) maxRound = n;
    }
  }
  const round = maxRound + 1;
  const promptHash = createHash("sha256").update(opts.effectivePrompt, "utf8").digest("hex");
  const artifact: PromptArtifact = {
    task_id: opts.taskId,
    round,
    original_task: opts.originalTask,
    effective_prompt: opts.effectivePrompt,
    prompt_hash: promptHash,
    execution_root: opts.executionRoot,
    project_root: opts.projectRoot,
    permission: opts.permission,
    agent: opts.agent,
    model: opts.model ?? null,
    ...(opts.selection ? { selection: opts.selection } : {}),
    created_at: new Date().toISOString(),
  };
  const filePath = join(byIdDir, `round-${String(round).padStart(2, "0")}_prompt.json`);
  writeFileSync(filePath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  return { path: filePath, artifact };
}

export function compactContextMap(map: string): string {
  if (Buffer.byteLength(map) <= 1800) return map;
  const index = map.split("\n").flatMap(line => {
    const match = /^\| \[(.+?)\]\(\.\/(.+?)\.md\)/.exec(line);
    return match ? [match[2] + ": " + match[1]] : [];
  });
  return [map.split("\n")[0], ...index.slice(0, 20),
    "Use context_map for details and read_chunk only as needed. For card takeover use status(view=resume)."].join("\n");
}

export function delegatedPrompt(
  taskId: string,
  request: string,
  projectRoot: string,
  sourceRoot: string,
  isolated: boolean,
  scopeNotes: string[],
  allowanceOverride: boolean,
  workerNotes: string[] = [],
): string {
  return [
    STATIC_WORKER_PROTOCOL_PREFIX,
    "",
    "You are a Deck Core delegated worker.",
    `Task ID: ${taskId}`,
    "",
    "Task instructions:",
    "- Complete the request in the current project and verify your work.",
    "- Use the context map below to choose any relevant context chunks; do not read every chunk automatically.",
    "- Minimize token overhead: inspect only the context, files, and command output needed for this task; do not reread unchanged material or dump large logs.",
    "- Complete the assigned work directly. Cross-agent delegation is coordinated by the primary controller by default. Follow explicit instructions from the human user when they override this rule.",
    "- Record meaningful progress with Deck Core's log_progress tool.",
    "- Before editing, call Deck Core's claim tool with the exact files you will change and a short intent. Overlapping claims are refused.",
    "- Keep claims alive with heartbeat during long work and release them when finished. Deck Core also refreshes task claims automatically.",
    isolated ? "- You are working in an isolated Git worktree. Deck Core will save changes on the task branch and hand the commit back; do not merge it yourself."
      : "- This task runs directly in the requested project directory. File edits take effect there immediately.",
    "- For approved project checks (tests, typecheck, lint), use Deck Core's run_check tool instead of terminal commands; call it without a name to list them. It runs in your worktree and sees your uncommitted edits.",
    ...scopeNotes,
    ...workerNotes.map((note) => `- ${note}`),
    "- Update relevant shared context when your work changes what future agents need to know.",
    "- Keep progress notes and the final summary concise, while still stating what changed and what checks passed.",
    "- Between major steps (not continuously), call Deck Core's usage tool. If it says HAND OFF, stop starting new work, make your changes consistent, record a log_progress handoff (done, in progress, next steps), and begin your final reply with \"HANDOFF:\" so Deck Core can pass the task to another agent.",
    ...(allowanceOverride ? [
      "- The human authorized this run to continue past Deck Core's allowance threshold while the lowest window still has a positive balance. Follow the handoff instruction if a window reaches zero or the provider reports a limit.",
    ] : []),
    "",
    "Request:",
    request,
    "",
    "Project context map:",
    compactContextMap(contextMap(projectRoot, sourceRoot)),
  ].join("\n");
}

async function main(): Promise<void> {
  const taskId = process.argv[2] || process.env.AGENTDECK_TASK_ID;
  const projectRoot =
    process.argv[3] || process.env.AGENTDECK_HUB_ROOT || process.cwd();
  const configPath = process.argv[4];
  if (!taskId) throw new Error("The worker needs a task ID.");
  if (configPath) process.env.AGENTDECK_AGENTS_CONFIG = configPath;
  if (process.argv[5]) {
    const settings = JSON.parse(Buffer.from(process.argv[5], "base64url").toString("utf8"));
    for (const key of [
      "AGENTDECK_STATE_DIR",
      "AGENTDECK_OBSIDIAN_DIR",
      "AGENTDECK_PROJECT_ROUTING",
    ]) {
      if (typeof settings[key] === "string" && settings[key]) process.env[key] = settings[key];
    }
  }

  const task = markTaskRunning(taskId, projectRoot);
  if (!task) return;
  const workspaceRoot = executionDirectory(task.sourceRoot ?? projectRoot, task.worktreePath);
  process.chdir(workspaceRoot);
  process.env.AGENTDECK_HUB_ROOT = projectRoot;
  process.env.AGENTDECK_WORKSPACE_ROOT = workspaceRoot;
  process.env.AGENTDECK_TASK_ID = task.id;
  process.env.AGENTDECK_AGENT = task.agent;
  process.env.AGENTDECK_PARENT = task.parentId ?? "";
  process.env.AGENTDECK_DEPTH = String(task.depth);
  const watcher = watchTaskEdits({
    taskId: task.id,
    agent: task.agent,
    projectRoot,
    worktreePath: task.worktreePath,
    directory: workspaceRoot,
    baseCommit: task.baseCommit,
    scope: task.scope,
  });
  const heartbeat = setInterval(() => {
    try {
      heartbeatClaims({
        agent: task.agent,
        taskId: task.id,
        projectRoot,
      });
    } catch {
      // A later Deck Core call or final release will report persistent failures.
    }
  }, 30_000);
  heartbeat.unref();

  beginDirectTracking(task, projectRoot);
  let output = "";
  const saveAndCleanWorkspace = (): void => {
    watcher.stop();
    // Windows cannot remove a worktree while this supervisor's cwd is inside it.
    process.chdir(projectRoot);
    const finalized = directWorkspaceResult(task, projectRoot, output) ?? finalizeTaskWorkspace({
      projectRoot,
      sourceRoot: task.sourceRoot ?? projectRoot,
      taskId: task.id,
      worktreePath: task.worktreePath,
      baseCommit: task.baseCommit,
      scope: task.scope,
      patchPath: outOfScopePatchPath(task.id, projectRoot),
    });
    recordTaskWorkspaceResult(task.id, finalized, projectRoot);
    clearDirectTracking(task, projectRoot);
    if (finalized.blockedFiles.length > 0) {
      createNotice({
        projectRoot,
        recipientAgent: task.callerAgent,
        taskId: task.id,
        kind: "scope_violation",
        message: `Task ${task.id} changed ${finalized.blockedFiles.join(", ")} outside its scope (${task.scope?.join(", ")}). Those changes were kept off ${task.branchName ?? "the task branch"} and saved to ${relative(projectRoot, outOfScopePatchPath(task.id, projectRoot)).replaceAll("\\", "/")}.`,
      });
    }
    if (!finalized.cleanedUp && task.worktreePath) {
      createNotice({
        projectRoot,
        recipientAgent: task.callerAgent,
        taskId: task.id,
        kind: "worktree_cleanup_failed",
        message: `Task changes were saved on ${task.branchName}, but Deck Core could not remove ${task.worktreePath}.`,
      });
    }
  };
  let runId: number | undefined;
  try {
    const latestPrompt = latestTaskPrompt(task.id, projectRoot);
    const directories = task.scope
      ? scopeDirectories(task.scope).map((directory) => join(workspaceRoot, directory))
      : [];
    // Sandboxed CLIs refuse a missing working folder, so create scope folders first.
    for (const directory of directories) mkdirSync(directory, { recursive: true });
    const registry = loadAgentRegistry(undefined, projectRoot);
    const adapter = getAgentAdapter(task.agent, registry);
    // A task over its fresh-token budget never starts another run.
    assertBudgetLeft(getTask(task.id, projectRoot));
    // Human authorization applies to the local reserve while some allowance remains.
    const quota = checkQuota(task.agent, adapter.usage, projectRoot);
    const thresholdOverridden = task.allowanceOverride !== undefined &&
      quota.state === "handoff" && (quota.lowest?.remainingPercent ?? 0) > 0;
    if (task.allowanceOverride) {
      const outcome = thresholdOverridden ? "applied"
        : quota.state === "handoff" ? "refused because allowance was exhausted" : "not needed at launch";
      createNotice({
        projectRoot,
        recipientAgent: task.allowanceOverride.requestedBy,
        taskId: task.id,
        kind: "allowance_override",
        message: `Human allowance override for ${task.agent}: ${outcome} (${quota.reason ?? quota.state}). Requested by ${task.allowanceOverride.requestedBy}. Reason: ${task.allowanceOverride.reason}`,
      });
    }
    if (quota.state === "handoff" && !thresholdOverridden) {
      throw new AllowanceHandoff(task.agent + " was at its allowance threshold before starting: " + quota.reason);
    }
    const selectedModel = resolveEffectiveModel(adapter, {
      explicitModel: task.modelOverride,
      tier: task.modelTier,
    });
    const cliModel = task.effort ? { ...selectedModel, effort: task.effort } : selectedModel;
    runId = startTaskRun(task.id, task.agent, Boolean(task.sessionId), projectRoot, {
      model: selectedModel?.model,
      effort: cliModel?.effort,
      modelTier: task.modelTier ?? undefined,
    });
    const binPath = fileURLToPath(new URL("../bin/agentdeck.mjs", import.meta.url));
    let mcpArgs: string[] | undefined;
    if (task.agent === "codex") {
      mcpArgs = [
        "-c",
        buildCodexMcpOverride({
          binPath,
          cwd: projectRoot,
          envVars: [
            "AGENTDECK_HUB_ROOT",
            "AGENTDECK_STATE_DIR",
            "AGENTDECK_WORKSPACE_ROOT",
            "AGENTDECK_OBSIDIAN_DIR",
            "AGENTDECK_TASK_ID",
            "AGENTDECK_AGENT",
            "AGENTDECK_PARENT",
            "AGENTDECK_DEPTH",
          ],
        }),
      ];
    } else if (task.agent === "claude") {
      const localMcp = join(workspaceRoot, ".mcp.json");
      if (existsSync(localMcp) && workspaceRoot === projectRoot) {
        mcpArgs = ["--mcp-config", ".mcp.json", "--strict-mcp-config"];
      } else {
        const mcpConfigPath = join(getAgentDeckPaths(projectRoot).tasksDir, `${task.id}.mcp.json`);
        mkdirSync(getAgentDeckPaths(projectRoot).tasksDir, { recursive: true });
        writeFileSync(
          mcpConfigPath,
          `${JSON.stringify(
            {
              mcpServers: {
                agentdeck: {
                  type: "stdio",
                  command: process.execPath,
                  args: [binPath, "mcp"],
                  env: {
                    AGENTDECK_AGENT: "claude",
                    AGENTDECK_HUB_ROOT: projectRoot,
                    AGENTDECK_WORKSPACE_ROOT: workspaceRoot,
                    ...(process.env.AGENTDECK_STATE_DIR
                      ? { AGENTDECK_STATE_DIR: process.env.AGENTDECK_STATE_DIR }
                      : {}),
                    ...(process.env.AGENTDECK_OBSIDIAN_DIR
                      ? { AGENTDECK_OBSIDIAN_DIR: process.env.AGENTDECK_OBSIDIAN_DIR }
                      : {}),
                    AGENTDECK_TASK_ID: task.id,
                  },
                },
              },
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
        mcpArgs = ["--mcp-config", mcpConfigPath, "--strict-mcp-config"];
      }
    }
    const scopeNotes = scopeInstructions(task.scope, Boolean(task.worktreePath), workspaceRoot);
    const launchCwd = adapter.sessionWorkspace && existsSync(adapter.sessionWorkspace)
      ? resolve(adapter.sessionWorkspace)
      : workspaceRoot;
    const workerNotes = [
      ...buildRuntimeBoundaryNotes({
        agent: task.agent,
        permission: task.permission ?? "read-only",
        executionRoot: workspaceRoot,
        projectRoot,
        launchCwd,
        scope: task.scope,
      }),
      ...(adapter.workerNotes ?? []),
      ...(task.permission === "read-only"
        ? ["This task is read-only: do not create, modify, or delete any files."]
        : []),
    ];
    const effectivePrompt = task.sessionId
      ? [...scopeNotes, latestPrompt].join("\n")
      : delegatedPrompt(
          task.id,
          latestPrompt,
          projectRoot,
          task.sourceRoot ?? projectRoot,
          Boolean(task.worktreePath),
          scopeNotes,
          Boolean(task.allowanceOverride),
          workerNotes,
        );
    const template = task.sessionId ? adapter.resume.args : adapter.run.args;
    const serviceTier = template.find(x => x.startsWith("service_tier="))?.split("=")[1]?.replaceAll('"', "");
    persistPromptArtifact({
      projectRoot,
      taskId: task.id,
      originalTask: task.prompt || latestPrompt,
      effectivePrompt,
      executionRoot: workspaceRoot,
      permission: task.permission ?? "read-only",
      agent: task.agent,
      model: cliModel?.model ?? null,
      selection: {
        tier: task.modelTier, serviceTier, effort: cliModel?.effort,
        modelMapped: !!adapter.modelEnv?.model || (template.includes("{modelArgs}") &&
          !!adapter.modelFlags?.model?.some(x => x.includes("{value}"))),
        effortMapped: !!adapter.modelEnv?.effort || (template.includes("{modelArgs}") &&
          !!adapter.modelFlags?.effort?.some(x => x.includes("{value}"))),
      },
    });
    const result = await runAgent({
      agent: task.agent,
      prompt: effectivePrompt,
      projectRoot: workspaceRoot,
      cwd: launchCwd,
      sessionId: task.sessionId,
      registry,
      scope: task.scope ? { patterns: task.scope, directories } : undefined,
      model: cliModel,
      mcpArgs,
      permission: task.permission,
      logPath: task.logPath,
      onSpawn: (processId) => {
        if (processId && runId !== undefined) {
          captureRunMessage(projectRoot, runId, "effective_prompt", effectivePrompt, task.handoffReason);
        }
        setTaskAgentProcess(task.id, processId, projectRoot);
      },
      onOutput: (stdout) => { output = stdout; },
    });
    captureRunMessage(projectRoot, runId, "agent_reply", result.finalMessage);
    finishTaskRun(runId, "completed", projectRoot, result.usage, undefined, result.model, {
    });
    noticeBudget(task.id, projectRoot);
    if (/^\s*HANDOFF:/i.test(result.finalMessage)) {
      recordAgentReply(task.id, result.finalMessage, projectRoot);
      throw new AllowanceHandoff(
        `${task.agent} stopped at a checkpoint to hand off: ${firstLine(result.finalMessage.replace(/^\s*HANDOFF:\s*/i, ""))}`,
      );
    }
    saveAndCleanWorkspace();
    clearInterval(heartbeat);
    releaseClaims({ agent: task.agent, taskId: task.id, projectRoot });
    completeTask(
      task.id,
      result.finalMessage,
      result.sessionId,
      result.usage,
      projectRoot,
      result.model,
    );
    await backfillParentCardIfNeeded(task.id, projectRoot);
  } catch (error) {
    clearInterval(heartbeat);
    const message = error instanceof Error ? error.message : String(error);
    if (runId !== undefined) {
      const cancelled = isStoppedByUser(getTask(task.id, projectRoot).status);
      finishTaskRun(runId, cancelled ? "cancelled" : "failed", projectRoot, undefined, message);
    }
    try {
      if (getTask(task.id, projectRoot).status === "running") {
        saveAndCleanWorkspace();
      }
    } catch (workspaceError) {
      createNotice({
        projectRoot,
        recipientAgent: task.agent,
        taskId: task.id,
        kind: "worktree_cleanup_failed",
        message: `Deck Core could not safely save and remove the task worktree: ${workspaceError instanceof Error ? workspaceError.message : String(workspaceError)}. The worktree was left in place for recovery.`,
      });
    }
    releaseClaims({ agent: task.agent, taskId: task.id, projectRoot });
    const handoffReason =
      error instanceof AllowanceHandoff
        ? message
        : isAllowanceError(message)
          ? `${task.agent} ran out of allowance: ${firstLine(message)}`
          : undefined;
    if (handoffReason && getTask(task.id, projectRoot).status === "running") {
      try {
        // A brokered supervisor relaunches through the broker; a directly
        // spawned one (tests, custom environments) relaunches directly.
        const relaunchEnv = process.argv.length >= 4 ? undefined : {};
        await handOffTask(task.id, handoffReason, projectRoot, relaunchEnv);
        return;
      } catch (handoffError) {
        const detail = handoffError instanceof Error ? handoffError.message : String(handoffError);
        failTask(task.id, `${handoffReason}. Handoff failed: ${detail}`, projectRoot);
        await backfillParentCardIfNeeded(task.id, projectRoot);
        return;
      }
    }
    if (!isStoppedByUser(getTask(task.id, projectRoot).status)) {
      failTask(task.id, message, projectRoot);
    }
    await backfillParentCardIfNeeded(task.id, projectRoot);
  }
}

// Capture at the adapter boundary, independently of mutable task.result and later retries.
function captureRunMessage(root: string, id: number, field: "effective_prompt" | "agent_reply", text: string, reason?: string) {
  let db;
  try {
    db = openDatabase(root);
    db.prepare(`UPDATE task_runs SET ${field} = COALESCE(${field}, ?),
      transfer_reason = COALESCE(transfer_reason, ?) WHERE id = ?`).run(text, reason ?? null, id);
  } catch (error) {
    // A journal failure must not interrupt a spawned agent or discard its final result.
    console.warn("AgentDeck could not capture run", id, field, error);
  } finally {
    db?.close();
  }
}

const BACKFILL_TERMINAL_STATUSES = new Set(["completed", "failed", "blocked", "cancelled"]);

async function withParentBackfillLock<T>(
  projectRoot: string,
  parentId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = join(getAgentDeckPaths(projectRoot).agentDeckDir, "locks");
  mkdirSync(lockDir, { recursive: true });
  const digest = createHash("sha1").update(parentId).digest("hex").slice(0, 16);
  const lockPath = join(lockDir, `backfill-${digest}.lock`);
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 120_000) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring parent-card backfill lock for ${parentId}.`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function runPythonSubagentBackfill(
  dispatchPy: string,
  parentCardPath: string,
  childTaskId: string,
  projectRoot: string,
  obsidianDir: string,
): Promise<void> {
  const pythonBin = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTDECK_HUB_ROOT: projectRoot,
    AGENTDECK_OBSIDIAN_DIR: obsidianDir,
    ...(process.env.AGENTDECK_STATE_DIR ? { AGENTDECK_STATE_DIR: process.env.AGENTDECK_STATE_DIR } : {}),
  };
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      pythonBin,
      ["-B", "-X", "utf8", dispatchPy, "subagent", "--task-dir", parentCardPath, "--child-task-id", childTaskId],
      {
        cwd: projectRoot,
        env,
        windowsHide: true,
        timeout: 30_000,
      },
      (error, _stdout, stderr) => {
        if (error) {
          rejectPromise(new Error(stderr?.trim() || error.message));
          return;
        }
        resolvePromise();
      },
    );
  });
}

export async function backfillParentCardIfNeeded(
  taskId: string,
  projectRoot: string,
): Promise<void> {
  let finalTask;
  try {
    finalTask = getTask(taskId, projectRoot);
  } catch {
    return;
  }
  if (!finalTask.parentId || !finalTask.noCard || !BACKFILL_TERMINAL_STATUSES.has(finalTask.status)) {
    return;
  }
  const obsidianDir =
    process.env.AGENTDECK_OBSIDIAN_DIR ||
    taskVault(projectRoot) ||
    (cardFolders.some(folder => existsSync(join(projectRoot, folder))) ? projectRoot : undefined);
  if (!obsidianDir) return;

  try {
    await withParentBackfillLock(projectRoot, finalTask.parentId, async () => {
      const parent = getTask(finalTask.parentId!, projectRoot);
      if (["closed", "cancelled"].includes(parent.status)) return;
      const parentCard = findTaskCard(obsidianDir, finalTask.parentId!);
      let isPythonOwned = false;
      if (parentCard?.path && existsSync(parentCard.path)) {
        const text = readFileSync(parentCard.path, "utf8");
        const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
        isPythonOwned = /^source:\s*python\b/m.test(fm) || !/^source:\s*agentdeck\b/m.test(fm);
      }
      if (isPythonOwned && parentCard?.path) {
        const localDispatch = join(projectRoot, ".agentdeck", "agent_dispatch.py");
        const bundledDispatch = resolve(dirname(fileURLToPath(import.meta.url)), "../..", "agent_dispatch.py");
        const dispatchPy = existsSync(localDispatch) ? localDispatch : bundledDispatch;
        if (existsSync(dispatchPy)) {
          await runPythonSubagentBackfill(dispatchPy, parentCard.path, finalTask.id, projectRoot, obsidianDir);
          return;
        }
      }
      syncObsidianTaskNote(finalTask.parentId!, projectRoot, obsidianDir);
    });
  } catch (error) {
    try {
      createNotice({
        projectRoot,
        recipientAgent: finalTask.callerAgent,
        taskId: finalTask.id,
        kind: "parent_backfill_failed",
        message: `Automatic parent-card backfill failed for ${finalTask.id} -> ${finalTask.parentId}: ${error instanceof Error ? error.message : String(error)}`,
      });
    } catch {
      // Never let notice failure obscure worker exit.
    }
  }
}

const isEntrypoint = Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch(async (error: unknown) => {
    const taskId = process.argv[2] || process.env.AGENTDECK_TASK_ID;
    const projectRoot =
      process.argv[3] || process.env.AGENTDECK_HUB_ROOT || process.cwd();
    const message = error instanceof Error ? error.message : String(error);
    if (taskId) {
      try {
        const task = getTask(taskId, projectRoot);
        releaseClaims({ agent: task.agent, taskId, projectRoot });
        if (!isStoppedByUser(getTask(taskId, projectRoot).status)) {
          failTask(taskId, message, projectRoot);
          await backfillParentCardIfNeeded(taskId, projectRoot);
        }
      } catch {
        // There is no task record to update, so stderr is the only fallback.
      }
    }
    console.error(`Deck Core worker failed: ${message}`);
    process.exitCode = 1;
  });
}
