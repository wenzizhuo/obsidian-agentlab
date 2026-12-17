import { coordinatorExecutionError, findVaultCard } from "./card-policy.js";
import { taskVault } from "./task-codes.js";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getAgentAdapter, loadAgentRegistry, type AgentAdapter } from "../adapters/adapter.js";
import { listActiveClaims, scopedClaimsOverlap } from "./claims.js";
import { openDatabase } from "./database.js";
import { checkQuota, type QuotaReport } from "./quota.js";
import { findAgentExecutable, mergeEnvironment } from "./runner.js";
import { normalizeScope } from "./scope.js";
import { isGitWorktree } from "./worktrees.js";

export type PreflightErrorCode =
  | "ERR_COORDINATOR_CARD"
  | "ERR_QUOTA_HANDOFF"
  | "ERR_CLAIM_CONFLICT"
  | "ERR_WORKSPACE_INVALID"
  | "ERR_DIRTY_GIT_NON_ISOLATED"
  | "ERR_ACTIVE_RUN_EXISTS"
  | "ERR_AGENT_BINARY_MISSING"
  | "ERR_SCOPE_REQUIRED"
  | "ERR_SCOPE_INVALID"
  | "ERR_AGENT_CONFIG_INVALID"
  | "WARN_READONLY_WRITE_INTENT"
  | "WARN_ANTIGRAVITY_TERMINAL"
  | "WARN_BATCH_NO_BACKUP"
  | "WARN_WRITE_NO_VERIFICATION";

export interface PreflightIssue {
  code: PreflightErrorCode;
  severity: "error" | "warning";
  message: string;
  remediation: string;
  overridable?: boolean;
}

export interface PreflightResult {
  ok: boolean;
  issues: PreflightIssue[];
}

export interface PreflightCheckInput {
  agent: string;
  projectRoot: string;
  sourceRoot: string;
  prompt?: string;
  permission?: "read-only" | "workspace-write";
  scope?: string[];
  projectName?: string;
  taskId?: string;
  parentRef?: string;
  createsChildCard?: boolean;
  isolated?: boolean;
  overrideAllowance?: boolean;
  allowanceOverrideReason?: string;
  allowUnscoped?: boolean;
  skipBinaryCheck?: boolean;
  skipQuotaCheck?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  quotaChecker?: (agent: string) => QuotaReport | Promise<QuotaReport>;
}

function hasDirtyGitWorkingTree(cwd: string): boolean {
  try {
    const out = execFileSync("git", ["-C", cwd, "status", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

export function isApplicationInstallDir(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const norm = (value: string): string => resolve(value).replace(/[\\/]+$/, "").toLowerCase();
  const target = norm(path);
  const under = (root: string | undefined): boolean => {
    if (!root) return false;
    const base = norm(root);
    return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`);
  };
  const roots = [
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\Programs` : undefined,
    dirname(process.execPath),
  ];
  return roots.some(under);
}

export function runSyncPreflightChecks(input: PreflightCheckInput): PreflightResult {
  const issues: PreflightIssue[] = [];
  const env = mergeEnvironment(process.env, input.env);
  const permission = input.permission ?? "read-only";
  const resolvedSource = resolve(input.sourceRoot);

  const vault = taskVault(input.projectRoot, env.AGENTDECK_OBSIDIAN_DIR);
  const executionRef = input.taskId ?? (!input.createsChildCard ? input.parentRef : undefined);
  const card = vault && executionRef ? findVaultCard(vault, executionRef, env.AGENTDECK_STATE_DIR) : undefined;
  if (card && card.adType !== "task") {
    return { ok: false, issues: [{
      code: "ERR_COORDINATOR_CARD",
      severity: "error",
      message: coordinatorExecutionError(card.code || card.relativePath, "execute a worker directly"),
      remediation: "Create a child execution card and delegate to that task.",
    }] };
  }

  // 1. ERR_WORKSPACE_INVALID
  let workspaceValid = false;
  try {
    workspaceValid = existsSync(resolvedSource) && statSync(resolvedSource).isDirectory();
  } catch {
    workspaceValid = false;
  }
  if (workspaceValid && isApplicationInstallDir(resolvedSource, env)) {
    workspaceValid = false;
    issues.push({
      code: "ERR_WORKSPACE_INVALID",
      severity: "error",
      message: `Target workspace is an application install directory and cannot be used as a source root: "${resolvedSource}".`,
      remediation: "请改用真实项目工作区，避免在应用安装目录（Program Files、Node/Antigravity 安装目录等）执行写入或派单。",
    });
  }
  if (!workspaceValid && !issues.some((issue) => issue.code === "ERR_WORKSPACE_INVALID")) {
    issues.push({
      code: "ERR_WORKSPACE_INVALID",
      severity: "error",
      message: `Target workspace does not exist or is not a directory: "${resolvedSource}".`,
      remediation: "请确认目标工作区路径存在且为有效目录，或通过 workspace 参数指定有效路径。",
    });
  }

  // 2. ERR_SCOPE_REQUIRED
  if (permission === "workspace-write" && !input.allowUnscoped && (!input.scope || input.scope.length === 0)) {
    issues.push({
      code: "ERR_SCOPE_REQUIRED",
      severity: "error",
      message: "workspace-write 派单必须显式指定窄 scope（文件或目录列表）。",
      remediation: "请传入 scope 数组（例如 [\"src/core/foo.ts\"]）限定可写范围，或改用 read-only。",
    });
  }

  // 4. ERR_AGENT_BINARY_MISSING
  let adapter: AgentAdapter | undefined;
  try {
    const registry = loadAgentRegistry(env.AGENTDECK_AGENTS_CONFIG, input.projectRoot, env.AGENTDECK_STATE_DIR);
    adapter = getAgentAdapter(input.agent, registry);
    if (!input.skipBinaryCheck && env.AGENTDECK_SKIP_BINARY_CHECK !== "1") {
      const exe = findAgentExecutable(adapter.command, env, resolvedSource);
      if (!exe) {
        issues.push({
          code: "ERR_AGENT_BINARY_MISSING",
          severity: "error",
          message: `Agent executable "${adapter.command}" for "${input.agent}" was not found in PATH.`,
          remediation: `请确认 "${adapter.command}" 已安装并加入 PATH，或改派其他可用 Agent。`,
        });
      }
    }
  } catch (error) {
    issues.push({
      code: "ERR_AGENT_CONFIG_INVALID",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      remediation: "Choose a configured agent and verify its adapter configuration.",
    });
  }

  // 5. ERR_CLAIM_CONFLICT
  if (workspaceValid && input.scope !== undefined) {
    try {
      const normalized = normalizeScope(input.scope, resolvedSource);
      if (normalized && normalized.length > 0) {
        const activeClaims = listActiveClaims(input.projectRoot, env.AGENTDECK_STATE_DIR);
        const conflicts: Array<{ pattern: string; claim: (typeof activeClaims)[number] }> = [];
        for (const pattern of normalized) {
          const hit = activeClaims.find((claim) =>
            scopedClaimsOverlap({ path: pattern, sourceRoot: resolvedSource }, { path: claim.path, sourceRoot: claim.sourceRoot }),
          );
          if (hit) conflicts.push({ pattern, claim: hit });
        }
        if (conflicts.length > 0) {
          const first = conflicts[0]!;
          const holder = first.claim.taskId
            ? `${first.claim.agent} on ${first.claim.taskId}`
            : first.claim.agent;
          issues.push({
            code: "ERR_CLAIM_CONFLICT",
            severity: "error",
            message: `Scope refused: "${first.pattern}" overlaps "${first.claim.path}", held by ${holder} for ${first.claim.intent} until ${first.claim.expiresAt}.`,
            remediation: "请先等待占用该路径的任务结束或调用 release 释放租约，或缩小 scope 范围。",
          });
        }
      }
    } catch (error) {
      issues.push({
        code: "ERR_SCOPE_INVALID", severity: "error",
        message: error instanceof Error ? error.message : String(error),
        remediation: "Use valid project-relative scope patterns and verify that the claims database is available.",
      });
    }
  }

  // 6. ERR_ACTIVE_RUN_EXISTS
  if (input.taskId) {
    try {
      const db = openDatabase(input.projectRoot, env.AGENTDECK_STATE_DIR);
      try {
        const activeRun = db
          .prepare("SELECT id, status FROM task_runs WHERE task_id = ? AND status IN ('starting', 'running') LIMIT 1")
          .get(input.taskId) as { id: string; status: string } | undefined;
        if (activeRun) {
          issues.push({
            code: "ERR_ACTIVE_RUN_EXISTS",
            severity: "error",
            message: `Task "${input.taskId}" already has an active run (${activeRun.id}, status=${activeRun.status}).`,
            remediation: "请先使用 status 检查正在运行的派单，待其结束或 cancel 后再启动新轮次。",
          });
        }
      } finally {
        db.close();
      }
    } catch {
      // Database may not be initialized yet in fresh fixture.
    }
  }

  // 7. ERR_DIRTY_GIT_NON_ISOLATED
  if (
    workspaceValid &&
    permission === "workspace-write" &&
    input.isolated === false &&
    isGitWorktree(resolvedSource) &&
    hasDirtyGitWorkingTree(resolvedSource)
  ) {
    issues.push({
      code: "ERR_DIRTY_GIT_NON_ISOLATED",
      severity: "error",
      message: `Git workspace "${resolvedSource}" has uncommitted changes and non-isolated write was requested.`,
      remediation: "请先提交或暂存工作区未提交改动，或改用隔离 worktree 模式执行写操作。",
    });
  }


  // Non-blocking prompt-hygiene warnings
  const promptText = input.prompt?.trim();
  if (promptText) {
    if (
      permission === "read-only" &&
      /(\b(edit|write|modify|delete|remove|patch|create|update|commit|push|run_command|bash|powershell)\b|修改|写入|编辑|删除|创建|新建|提交)/i.test(promptText)
    ) {
      issues.push({
        code: "WARN_READONLY_WRITE_INTENT",
        severity: "warning",
        message: "Prompt appears to request file edits or terminal writes while permission is read-only.",
        remediation: "Switch permission to workspace-write with a narrow scope, or clarify that only read-only analysis is expected.",
      });
    }
    if (
      input.agent === "antigravity" &&
      /(\b(bash|shell|terminal|powershell|cmd|npm|pytest|python|git)\b|终端|命令行)/i.test(promptText)
    ) {
      issues.push({
        code: "WARN_ANTIGRAVITY_TERMINAL",
        severity: "warning",
        message: "Prompt mentions terminal/CLI commands for headless antigravity, which denies terminal execution and stops the turn.",
        remediation: "Route shell/test execution to codex or dsh, or instruct antigravity to use Deck Core run_check/file tools only.",
      });
    }
    if (
      /(\b(batch|migrate|migration|bulk|cleanup|purge|drop)\b|批量|迁移|清理|删除)/i.test(promptText) &&
      !/(\b(backup|dry-run|dry_run|rollback|snapshot)\b|备份|演练|回滚)/i.test(promptText)
    ) {
      issues.push({
        code: "WARN_BATCH_NO_BACKUP",
        severity: "warning",
        message: "Batch, migration, or cleanup prompt does not mention backup, snapshot, or dry-run.",
        remediation: "Add an explicit dry-run or backup/rollback step before mutating files in bulk.",
      });
    }
    if (
      permission === "workspace-write" &&
      !/(\b(test|tests|verify|verification|typecheck|check|lint|assert|run_check)\b|测试|验证|核验|检查)/i.test(promptText)
    ) {
      issues.push({
        code: "WARN_WRITE_NO_VERIFICATION",
        severity: "warning",
        message: "workspace-write prompt does not specify a test, typecheck, or verification step.",
        remediation: "Include explicit verification criteria or a Deck Core run_check command in the prompt.",
      });
    }
  }

  return {
    ok: issues.every((issue) => issue.severity !== "error"),
    issues,
  };
}

export async function runPreflightChecks(input: PreflightCheckInput): Promise<PreflightResult> {
  const syncResult = runSyncPreflightChecks(input);
  const issues = [...syncResult.issues];
  const env = mergeEnvironment(process.env, input.env);

  if (syncResult.ok && !input.skipQuotaCheck) {
    const registry = loadAgentRegistry(env.AGENTDECK_AGENTS_CONFIG, input.projectRoot, env.AGENTDECK_STATE_DIR);
    const adapter = registry.agents[input.agent];
    const report = input.quotaChecker
      ? await input.quotaChecker(input.agent)
      : checkQuota(input.agent, adapter?.usage, input.projectRoot, env.AGENTDECK_STATE_DIR, input.now?.getTime());
    if (report.state === "handoff" && !(input.overrideAllowance && (report.lowest?.remainingPercent ?? 0) > 0)) {
      issues.push({
        code: "ERR_QUOTA_HANDOFF",
        severity: "error",
        message: input.agent + " 额度已触及保留线（" + report.reason + "）。",
        remediation: "请选择有额度的 Agent，或提供人工授权及原因以使用保留额度。",
        overridable: (report.lowest?.remainingPercent ?? 0) > 0,
      });
    }
  }

  return {
    ok: issues.every((issue) => issue.severity !== "error"),
    issues,
  };
}

export function formatPreflightFailure(result: PreflightResult): string {
  const errors = result.issues.filter((i) => i.severity === "error");
  if (errors.length === 0) return "Pre-flight passed.";
  return errors
    .map((issue) => `[${issue.code}] ${issue.message} Remediation: ${issue.remediation}`)
    .join("\n");
}
