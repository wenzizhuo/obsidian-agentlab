import { taskHistory } from "../core/history.js";
import { resumeTask } from "../core/resume.js";
import { existsSync, readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  contextMap,
  logProgress,
  searchMemory,
} from "../core/memory.js";
import { readChunk, updateChunk } from "../core/context.js";
import { appendNote, readNotes } from "../core/notes.js";
import {
  claimPaths,
  heartbeatClaims,
  releaseClaims,
} from "../core/claims.js";
import { takePendingNotices } from "../core/notices.js";
import { describeScope } from "../core/scope.js";
import { checkQuota, describeQuota } from "../core/quota.js";
import { getAgentAdapter, loadAgentRegistry } from "../adapters/adapter.js";
import {
  describeCheckResult,
  describeChecks,
  loadChecksForWorkspace,
  runCheck,
} from "../core/checks.js";
import { formatPreflightFailure, runPreflightChecks } from "../core/preflight.js";
import { computeRoutingTelemetry } from "../core/telemetry.js";
import {
  cancelTask,
  delegateTask,
  describeUsage,
  reassignTask,
  getTask,
  replyToTask,
  waitForTask,
  type AgentDeckTask,
} from "../core/tasks.js";
import { syncObsidianTaskNote } from "../core/task-notes.js";
import { registerCommandTools } from "./command-tools.js";

function cliFlag(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  const prefix = `${flag}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

// Delegated workers may start inside a scope folder; the worker exports the checkout root.
const workspaceRoot = resolve(
  cliFlag("--workspace") || process.env.AGENTDECK_WORKSPACE_ROOT || process.cwd(),
);
const projectRoot = resolve(
  cliFlag("--project-root") || process.env.AGENTDECK_HUB_ROOT || workspaceRoot,
);
const explicitStateDir = cliFlag("--state-dir");
if (explicitStateDir && !process.env.AGENTDECK_STATE_DIR) {
  process.env.AGENTDECK_STATE_DIR = resolve(explicitStateDir);
}
const currentAgent = process.env.AGENTDECK_AGENT?.trim() || "unknown";
const currentTaskId = process.env.AGENTDECK_TASK_ID?.trim() || undefined;
const nativeSession = process.env.AGENTDECK_SESSION_ID ||
  (currentAgent === "codex" ? process.env.CODEX_THREAD_ID : currentAgent === "claude" ? process.env.CLAUDE_CODE_SESSION_ID : process.env.ANTIGRAVITY_CONVERSATION_ID);
const connectionId = randomUUID();
const sessionParameter = z.string().trim().min(1).max(256).optional().describe(
  "Your native chat/session ID for interactive leases. Use the same ID for claim, heartbeat, release and the edit hook. A dedicated MCP connection supplies a fallback.",
);
const currentTask = currentTaskId ? getTask(currentTaskId, projectRoot) : undefined;
const sourceRoot = currentTask?.sourceRoot ?? workspaceRoot;

function assertManagedChild(taskId: string) {
  if (!currentTaskId) return;
  const owner = getTask(currentTaskId, projectRoot);
  const target = getTask(taskId, projectRoot);
  if (owner.status !== "running" || target.parentId !== owner.id) {
    throw new Error("Worker control is limited to its direct children.");
  }
}

function toolReply(text: string, relatedTaskId?: string) {
  const notices = takePendingNotices({
    projectRoot,
    agent: currentAgent,
    taskId: currentTaskId,
    relatedTaskId,
  });
  const noticeText = notices.length
    ? `\n\nAgentDeck notices:\n${notices
        .map((notice) => `- [${notice.kind}] ${notice.message}`)
        .join("\n")}`
    : "";
  return { content: [{ type: "text" as const, text: `${text}${noticeText}` }] };
}

function taskStatusText(task: AgentDeckTask): string {
  const lines = [
    ...(task.code ? [`Task code: ${task.code}`] : []),
    `Task ID: ${task.id}`,
    `Agent: ${task.agent}`,
    `Status: ${task.status}`,
  ];
  if (task.result) lines.push(`Result:\n${task.result}`);
  if (task.error) lines.push(`Error:\n${task.error}`);
  if (task.sessionId) lines.push(`Session: ${task.sessionId}`);
  if (task.branchName) lines.push(`Task branch: ${task.branchName}`);
  if (task.resultCommit) lines.push(`Result commit: ${task.resultCommit}`);
  if (task.changedFiles.length > 0) {
    lines.push(`Changed files: ${task.changedFiles.join(", ")}`);
  }
  lines.push(`Scope: ${describeScope(task.scope)}`);
  lines.push(`Model tier: ${task.modelTier ?? (task.modelTierReason?.startsWith("explicit model") ? "explicit model" : "agent default")}${task.modelTierReason ? ` (${task.modelTierReason})` : ""}`);
  if (task.observedModel || task.modelOverride) {
    lines.push(`Model: ${task.observedModel ?? task.modelOverride}`);
  }
  lines.push(`Usage: ${describeUsage(task)}`);
  if (task.reassignments > 0) lines.push(`Reassignments: ${task.reassignments}`);
  if (task.handoffReason) lines.push(`Handoff reason: ${task.handoffReason}`);
  if (task.allowanceOverride) {
    lines.push(`Latest launch allowance override requested by ${task.allowanceOverride.requestedBy}: ${task.allowanceOverride.reason}`);
  }
  if (task.status === "needs_reassignment") {
    lines.push("Next: call reassign with this task ID (optionally naming an agent).");
  }
  if (task.scopeViolations.length > 0) {
    lines.push(
      `Scope violations (kept off the task branch): ${task.scopeViolations.join(", ")}`,
    );
  }
  return lines.join("\n");
}

function runtimeDigest() {
  const hash = createHash("sha256");
  for (const file of ["server.ts", "../core/claims.ts", "../core/card-policy.ts", "../core/history.ts", "../core/resume.ts",
    "../core/task-notes.ts", "../core/tasks.ts", "../core/database.ts", "../../../status-contract.json"]) {
    hash.update(file).update(readFileSync(new URL(file, import.meta.url)));
  }
  return hash.digest("hex");
}

const loaded = runtimeDigest();
const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const server = new McpServer({
  name: "agentdeck",
  version,
});

server.registerTool(
  "ping",
  {
    description: "Check that Deck Core is reachable and return a greeting.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      name: z.string().min(1).describe("Name to greet"),
    },
  },
  async ({ name }) => {
    if (name !== "agentdeck:runtime") return toolReply("pong from Deck Core, hello " + name);
    const disk = runtimeDigest();
    return toolReply(JSON.stringify({ version, entry: import.meta.url, pid: process.pid,
      loaded, disk, reloadRequired: loaded !== disk }));
  },
);

server.registerTool(
  "whoami",
  {
    description: "Return the name of the agent connected to Deck Core.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => toolReply(currentAgent),
);

server.registerTool(
  "note",
  {
    description: "Append a note to this project's shared Deck Core notebook.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      text: z.string().trim().min(1).describe("Note to share with other agents"),
    },
  },
  async ({ text }) => {
    await appendNote(text, projectRoot);
    return toolReply(`Saved note: ${text}`);
  },
);

server.registerTool(
  "notes",
  {
    description: "Read all notes from this project's shared Deck Core notebook.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => toolReply(await readNotes(projectRoot)),
);

server.registerTool(
  "context_map",
  {
    description:
      "Read the generated map of this project's shared context and see which chunks are relevant or stale.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    return toolReply(contextMap(projectRoot, sourceRoot));
  },
);

server.registerTool(
  "read_chunk",
  {
    description:
      "Read one shared context chunk after choosing it from the context map.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      id: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .describe("Chunk id, such as architecture or api"),
    },
  },
  async ({ id }) => {
    return toolReply(readChunk(id, projectRoot, sourceRoot));
  },
);

server.registerTool(
  "update_chunk",
  {
    description:
      "Create or update one context chunk. This also refreshes MAP.md and the full-text search index.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      id: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .describe("Stable lowercase chunk id"),
      content: z.string().describe("Markdown body for the chunk"),
      title: z.string().trim().min(1).optional().describe("Human-readable title"),
      readWhen: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("When another agent should read this chunk"),
      coversFiles: z
        .array(z.string().trim().min(1))
        .optional()
        .describe("Project-relative files or glob patterns covered by the chunk"),
    },
  },
  async ({ id, content, title, readWhen, coversFiles }) => {
    if (currentTask && currentTask.permission !== "workspace-write" && sourceRoot !== projectRoot) {
      throw new Error("Updating the source project's context requires workspace-write permission.");
    }
    const chunk = updateChunk(
      { id, content, title, readWhen, coversFiles },
      projectRoot,
      sourceRoot,
    );
    return toolReply(
      `Updated context chunk "${chunk.title}" (${chunk.id}). MAP.md and search index regenerated.`,
    );
  },
);

server.registerTool(
  "search",
  {
    description:
      "Full-text search across shared context chunks and progress journal entries.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      query: z.string().trim().min(1).describe("Words to find"),
      limit: z.number().int().min(1).max(20).optional().describe("Maximum results"),
    },
  },
  async ({ query, limit }) => {
    const results = searchMemory(query, limit, projectRoot, sourceRoot);
    const text =
      results.length === 0
        ? `No shared context matched "${query}".`
        : results
            .map(
              (result, index) =>
                `${index + 1}. [${result.kind}:${result.reference}] ${result.title}\n${result.snippet}`,
            )
            .join("\n\n");
    return toolReply(text);
  },
);

server.registerTool(
  "claim",
  {
    description:
      "Claim project-relative files or narrow path patterns before editing. Requires an active taskId/taskRef (e.g. ad-xxxx) unless trivial=true on eligible single-file non-core edits. Overlapping active claims are refused.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      sessionId: sessionParameter,
      taskId: z.string().trim().min(1).optional().describe("Active Deck Core task ID or card short code"),
      taskRef: z.string().trim().min(1).optional().describe("Active task card short code (e.g. ad-xxxx), path, or task ID"),
      trivial: z.boolean().optional().describe("Explicitly opt into single-file non-core trivial exemption per .agentdeck/state/card-policy.json"),
      paths: z.array(z.string().trim().min(1)).min(1).max(50),
      intent: z.string().trim().min(1).describe("Short description of the planned edits"),
      ttlSeconds: z.number().int().min(30).max(86_400).optional(),
    },
  },
  async ({ paths, intent, ttlSeconds, sessionId, taskId, taskRef, trivial }) => {
    const session = sessionId ?? nativeSession ?? connectionId;
    if (currentTaskId && (currentTask?.permission === "read-only" ||
        (taskId && taskId !== currentTaskId) || taskRef || trivial)) {
      throw new Error("A worker can only claim for its assigned task.");
    }
    const claims = claimPaths({
      interactive: !currentTaskId,
      agent: currentAgent,
      taskId: taskId ?? currentTaskId,
      taskRef,
      trivial,
      sessionId: session,
      sourceRoot: workspaceRoot,
      paths,
      intent,
      ttlSeconds,
      projectRoot,
    });
    const boundRef = claims[0]?.cardRef ?? claims[0]?.taskId;
    return toolReply(
      `Claimed ${claims.map((claim) => claim.path).join(", ")} until ${claims[0]?.expiresAt}.` +
        (boundRef ? ` Task: ${boundRef}.` : "") +
        (currentTaskId ? "" : " Session: " + session),
    );
  },
);

server.registerTool(
  "heartbeat",
  {
    description: "Extend this agent or task's active claims.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      sessionId: sessionParameter,
      ttlSeconds: z.number().int().min(30).max(86_400).optional(),
    },
  },
  async ({ ttlSeconds, sessionId }) => {
    const count = heartbeatClaims({
      agent: currentAgent,
      sessionId: sessionId ?? nativeSession ?? connectionId,
      taskId: currentTaskId,
      ttlSeconds,
      projectRoot,
    });
    return toolReply(`Refreshed ${count} active claim${count === 1 ? "" : "s"}.`);
  },
);

server.registerTool(
  "release",
  {
    description: "Release some or all claims held by this agent or delegated task.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      sessionId: sessionParameter,
      paths: z.array(z.string().trim().min(1)).max(50).optional(),
    },
  },
  async ({ paths, sessionId }) => {
    // A delegated scope stays claimed until the task ends, even if the worker releases.
    const count = releaseClaims({
      agent: currentAgent,
      sessionId: sessionId ?? nativeSession ?? connectionId,
      sourceRoot: currentTaskId ? undefined : workspaceRoot,
      taskId: currentTaskId,
      paths,
      projectRoot,
      keepScope: true,
    });
    const hint = count || !paths?.length ? "" : currentTaskId
      ? " Delegated scope stays reserved until task completion."
      : " No matching lease in this workspace. Check sessionId, task workspace, paths and expiry.";
    return toolReply(`Released ${count} claim${count === 1 ? "" : "s"}.${hint}`);
  },
);

const allowanceOverrideSchema = {
  overrideAllowance: z.boolean().optional().describe(
    "Allow this run below the local allowance threshold while some quota remains. Use only when the human explicitly authorizes dispatch to the named agent. Requires allowanceOverrideReason.",
  ),
  allowanceOverrideReason: z.string().trim().min(1).optional().describe(
    "Record the human's explicit instruction when overrideAllowance is true.",
  ),
};

server.registerTool(
  "delegate",
  {
    description:
      "Start a configured coding agent in the background and immediately return a task ID. Use delegation only when another agent adds specialist, review, parallel, or explicitly requested value.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      agent: z.string().trim().min(1).describe("Configured agent name"),
      task: z.string().trim().min(1).describe("Work for the agent to perform"),
      workspace: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional target project or directory where the delegated agent runs (defaults to the current workspace)."),
      project: z
        .string()
        .trim()
        .optional()
        .describe("Optional project hint. Only verified project-file changes promote a card from the inbox."),
      title: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional short human-readable task title for the Obsidian task note."),
      parent: z.string().trim().min(1).optional().describe("Parent task code, card path, or Deck Core task ID."),
      code: z.string().trim().min(1).optional().describe("Explicit project card code (e.g. .0 or a numbered code for a configured prefix); use standaloneCard for numbered children."),
      permission: z
        .enum(["read-only", "workspace-write"])
        .optional()
        .describe("Explicit sandbox/permission mode for the worker (read-only for review/research, workspace-write for edits)."),
      scope: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(50)
        .optional()
        .describe(
          "Optional project-relative files, folders, or globs the worker may change, such as src/ui/**. Omit for whole-project access.",
        ),
      budgetTokens: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Optional limit on fresh tokens (new input plus output) across all runs of this task, including follow-ups and reassignments.",
        ),
      requestId: z.string().trim().min(1).max(160).optional().describe("Reuse for retries of this delegation."),
      tier: z
        .enum(["fast", "balanced", "strong", "auto", "default"])
        .optional()
        .describe(
          "How hard the task is; omit or \"default\" keeps the agent's own configured model. Pick fast/balanced/strong explicitly or \"auto\" to let Deck Core guess.",
        ),
      model: z.string().trim().min(1).optional().describe(
        "Configured model ID or alias. Use with the default tier.",
      ),
      noCard: z.boolean().optional().describe(
        "Skip creating an independent Obsidian card (defaults to true when parent is supplied).",
      ),
      standaloneCard: z.boolean().optional().describe(
        "Explicitly create a separate .1/.2 child card when parent is supplied (use only on explicit user request).",
      ),
      reworkOf: z.string().trim().min(1).optional().describe(
        "Optional prior task ID or short code that this delegation is reworking (for 1/n leaf telemetry).",
      ),
      ...allowanceOverrideSchema,
    },
  },
  async ({ agent, task, requestId, workspace, project, title, parent, code, permission, scope, budgetTokens, tier, model, noCard, standaloneCard, reworkOf, overrideAllowance, allowanceOverrideReason }) => {
    const adapter = getAgentAdapter(agent);
    const fallbackWorkspace =
      adapter.sessionWorkspace &&
      workspaceRoot === projectRoot &&
      existsSync(adapter.sessionWorkspace)
        ? resolve(adapter.sessionWorkspace)
        : workspaceRoot;
    const targetWorkspace = workspace ? resolve(workspaceRoot, workspace) : fallbackWorkspace;
    const preflight = await runPreflightChecks({
      agent,
      projectRoot,
      sourceRoot: targetWorkspace,
      prompt: task,
      permission,
      scope,
      projectName: project,
      parentRef: parent ?? currentTaskId,
      createsChildCard: !(noCard ?? ((parent ?? currentTaskId) ? !standaloneCard : false)),
      overrideAllowance,
      allowanceOverrideReason,
      skipQuotaCheck: !overrideAllowance && process.env.AGENTDECK_SKIP_PREFLIGHT_QUOTA === "1",
    });
    if (!preflight.ok) {
      throw new Error(formatPreflightFailure(preflight));
    }
    const delegated = delegateTask({
      requestId,
      agent,
      prompt: task,
      projectRoot,
      sourceRoot: targetWorkspace,
      callerAgent: currentAgent,
      requireScope: true,
      projectName: project,
      title,
      parent,
      code,
      permission,
      scope,
      budgetTokens,
      tier,
      model,
      noCard,
      standaloneCard,
      reworkOf,
      overrideAllowance,
      allowanceOverrideReason,
    });
    const warnings = delegated.duplicateWarnings?.length
      ? ` Warnings: ${delegated.duplicateWarnings.join(" ")}`
      : "";
    return toolReply(
      `Delegated to ${agent}. ${delegated.code ? "Task code: " + delegated.code + ". " : ""}Task ID: ${delegated.id}. Status: ${delegated.status}. Scope: ${describeScope(delegated.scope)}.${warnings}`,
      delegated.id,
    );
  },
);

server.registerTool(
  "status",
  {
    description: "For card takeover use view=resume. Otherwise read delegated task state and result.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      taskId: z.string().trim().min(1).describe("Task code, card path, or Deck Core task ID"),
      view: z.enum(["resume","history","artifacts"]).optional(),
      search: z.string().min(1).optional(),
      offset: z.number().int().nonnegative().optional(),
    },
  },
  async ({ taskId, view, search, offset = 0 }) => {
    if (view === "history" || view === "artifacts") {
      const body = taskHistory(taskId,projectRoot,search,view === "artifacts");
      return toolReply(JSON.stringify({text:body.slice(offset,offset+8000),next:body.length>offset+8000 ? offset+8000 : null}),taskId);
    }
    if (view === "resume") return toolReply(JSON.stringify(resumeTask(taskId, projectRoot)), taskId);
    const task = getTask(taskId, projectRoot);
    return toolReply(taskStatusText(task), task.id);
  },
);

server.registerTool(
  "wait",
  {
    description:
      "Wait briefly for a delegated task to finish, or return its latest state when the timeout expires.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      taskId: z.string().trim().min(1).describe("Task code, card path, or Deck Core task ID"),
      timeoutSeconds: z
        .number()
        .int()
        .min(0)
        .max(30)
        .optional()
        .describe("Seconds to wait; defaults to 30"),
    },
  },
  async ({ taskId, timeoutSeconds }) => {
    const waited = await waitForTask(
      taskId,
      (timeoutSeconds ?? 30) * 1_000,
      projectRoot,
    );
    const prefix = waited.timedOut
      ? "Wait timed out; the task is still active.\n"
      : "Task reached a final state.\n";
    return toolReply(`${prefix}${taskStatusText(waited.task)}`, waited.task.id);
  },
);

server.registerTool(
  "reply",
  {
    description:
      "Send a follow-up to a completed task by resuming the same agent session.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      taskId: z.string().trim().min(1).describe("Completed task ID"),
      message: z.string().trim().min(1).describe("Follow-up request"),
    },
  },
  async ({ taskId, message }) => {
    assertManagedChild(taskId);
    const task = replyToTask(taskId, message, { projectRoot });
    return toolReply(
      `Follow-up queued for ${task.id} in session ${task.sessionId}. Status: ${task.status}.`,
      task.id,
    );
  },
);

server.registerTool(
  "cancel",
  {
    description: "Cancel a queued or running delegated task.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      taskId: z.string().trim().min(1).describe("Active task ID"),
    },
  },
  async ({ taskId }) => {
    assertManagedChild(taskId);
    const task = cancelTask(taskId, projectRoot);
    return toolReply(`Cancelled ${task.id}. Status: ${task.status}.`, task.id);
  },
);

server.registerTool(
  "usage",
  {
    description:
      "Check remaining subscription allowance at a checkpoint (between major steps, not in a loop). Says keep working, HAND OFF (at or below the configured threshold), or could not tell.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      agent: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Configured agent to check; defaults to the calling agent"),
    },
  },
  async ({ agent }) => {
    const name = agent ?? currentAgent;
    const adapter = loadAgentRegistry(undefined, projectRoot).agents[name];
    const lines = [describeQuota(checkQuota(name, adapter?.usage, projectRoot))];
    if (currentTaskId && !agent) {
      lines.push(`This task so far: ${describeUsage(getTask(currentTaskId, projectRoot))}`);
    }
    return toolReply(lines.join("\n"), currentTaskId);
  },
);

server.registerTool(
  "reassign",
  {
    description:
      "Hand a task that needs reassignment (or failed) to another agent, which continues on the same task branch from a handoff note. Omit agent to let Deck Core pick one with allowance left.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      taskId: z.string().trim().min(1).describe("Task waiting in needs_reassignment, or a failed task"),
      agent: z.string().trim().min(1).optional().describe("Agent to take over; defaults to automatic choice"),
      model: z.string().trim().min(1).optional().describe("Exact configured model ID. Requires an explicit agent."),
      ...allowanceOverrideSchema,
    },
  },
  async ({ taskId, agent, model, overrideAllowance, allowanceOverrideReason }) => {
    assertManagedChild(taskId);
    const task = await reassignTask(taskId, {
      projectRoot, agent, model, overrideAllowance, allowanceOverrideReason, callerAgent: currentAgent,
    });
    return toolReply(
      `Reassigned ${task.id} to ${task.agent}. Status: ${task.status}. It continues on ${task.branchName ?? "the same workspace"}.`,
      task.id,
    );
  },
);

server.registerTool(
  "log_progress",
  {
    description:
      "Add a dated progress note to the shared journal so work can be searched and handed off.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      task: z.string().trim().min(1).describe("Task name or id"),
      note: z.string().trim().min(1).describe("Concise progress update"),
    },
  },
  async ({ task, note }) => {
    const entry = logProgress(task, note, currentAgent, projectRoot, sourceRoot);
    return toolReply(
      `Logged progress for "${entry.task}" as ${entry.agent} at ${entry.createdAt}.`,
    );
  },
);

server.registerTool(
  "run_check",
  {
    description:
      "Run one owner-approved project check (tests, typecheck, lint) from .agentdeck/state/checks.json in your workspace, including uncommitted edits. Omit name to list the approved checks. Use this instead of terminal commands for those checks.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      name: z.string().trim().min(1).optional().describe("Approved check name, such as test; omit to list them"),
    },
  },
  async ({ name }) => {
    // The allow-list comes from the owner's central state, never from the
    // worker's own worktree copy, which the worker could edit to add commands.
    const checks = loadChecksForWorkspace(projectRoot, sourceRoot);
    if (!name) return toolReply(describeChecks(checks), currentTaskId);
    const result = await runCheck({ name, workspaceRoot, checks });
    return toolReply(describeCheckResult(result), currentTaskId);
  },
);

server.registerTool(
  "routing_telemetry",
  {
    description:
      "Read-only execution telemetry aggregated by (agent, model, effort) from task_runs, .run.json manifests, and Vault review_status for lightweight routing reference.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      days: z.number().int().min(1).max(365).optional().describe("Lookback window in days (default 30)"),
      project: z.string().trim().min(1).optional().describe("Optional project name filter"),
      agent: z.string().trim().min(1).optional().describe("Optional agent filter"),
      min_samples: z.number().int().min(1).max(100).optional().describe("Minimum runs per bucket (default 1)"),
    },
  },
  async ({ days, project, agent, min_samples }) => {
    const telemetry = computeRoutingTelemetry({
      projectRoot,
      days,
      project,
      agent,
      minSamples: min_samples,
    });
    return toolReply(JSON.stringify(telemetry, null, 2), currentTaskId);
  },
);

registerCommandTools(server, {
  projectRoot,
  workspaceRoot,
  currentTaskId,
  onChanged: (taskId) => {
    try {
      syncObsidianTaskNote(taskId, projectRoot);
    } catch (error) {
      console.error(
        `Deck Core warning: failed to refresh Obsidian task mirror for ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  console.error("Deck Core MCP server failed to start:", error);
  process.exitCode = 1;
});
