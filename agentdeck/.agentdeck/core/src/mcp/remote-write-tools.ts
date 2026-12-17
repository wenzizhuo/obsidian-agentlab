import { deckLabels, resolveDeckLang, resolveInboxFolder, type DeckLabels } from "../core/i18n.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { getAgentAdapter, loadAgentRegistry } from "../adapters/adapter.js";
import { stageCommand } from "../core/commands.js";
import { ensureCardTaskRow } from "../core/card-lineage.js";
import { getAgentDeckPaths, openDatabase } from "../core/database.js";
import { DatabaseSync } from "node:sqlite";
import { checkQuota } from "../core/quota.js";
import { describeScope, normalizeScope } from "../core/scope.js";
import { findTaskCard, reserveTaskCode } from "../core/task-codes.js";
import {
  formatAttachmentCallout,
  formatBulletedSummary,
  formatCardMetaStamp,
  formatGoalCallout,
  formatHandoffNextBlock,
  formatLocalTimestamp,
  formatModelCallout,
  formatProgressHeading,
  formatStructuredProse,
  relationLink,
  renderRelationsFromFrontmatter,
  resolveCallerIdentity,
  syncObsidianTaskNote,
} from "../core/task-notes.js";
import { candidateProject, loadProjectRoutes, resolveProjectRoutingPath } from "../core/task-routing.js";
import { delegateTask, dismissNoCardChildren, getTask, isParentCompletionStatus } from "../core/tasks.js";
import { refreshWorkbench } from "../core/workbench.js";
import type { RemoteMcpConfig } from "./remote-config.js";
import { scopeAllowsMode, type OAuthAuthContext } from "./remote-oauth.js";
import {
  isPathWithinRoot,
  isVirtualDocsWorkspace,
  resolveAllowedWorkspace,
  resolveSafePathInRoot,
  type ProjectRoutingConfig,
} from "./remote-security.js";

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const IDEMPOTENT_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TRANSIENT_FS_ERRORS = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST"]);
const CLOSED_STATUSES = new Set(["closed", "cancelled"]);
const REVIEW_ROUND_PATTERN = /^<!-- round:(\d+) -->\r?$/gm;

export interface RemoteWriteCardRef {
  filePath: string;
  relativePath: string;
  code?: string;
  taskId?: string;
  title?: string;
  project?: string;
  status?: string;
  agent?: string;
  source?: string;
  rawKey?: string;
}

export interface RemoteWriteDeps {
  resolveCard: (ref: string) => RemoteWriteCardRef | undefined;
  scanCards: () => RemoteWriteCardRef[];
  jsonReply: (payload: unknown) => { content: Array<{ type: "text"; text: string }> };
  wrapTool: <TArgs extends Record<string, unknown>, TResult>(
    toolName: string,
    requiredMode: "readonly" | "review" | "orchestrate",
    extractTaskRef: (args: TArgs) => string | undefined,
    handler: (args: TArgs) => Promise<TResult> | TResult,
  ) => (args: TArgs) => Promise<TResult>;
}

function sanitizeCardTitle(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\0]+/g, " ")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\.\.+/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    throw new Error("Title must not be blank after sanitization.");
  }
  return [...cleaned].slice(0, 80).join("").trim();
}

function safeFileSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
    .replace(/\.\.+/g, ".")
    .replace(/\s+/g, " ")
    .trim();
  const segment = [...cleaned].slice(0, 50).join("").replace(/^[. ]+|[. ]+$/g, "") || fallback;
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment) ? `_${segment}` : segment;
}

function normalizePathSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tempPath, targetPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (!TRANSIENT_FS_ERRORS.has(code) || attempt >= 20) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/** SQLite releases the lock even if a server exits between persisting state and updating a card. */
function withFileLock<T>(lockDir: string, key: string, action: () => T): T {
  mkdirSync(lockDir, { recursive: true });
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const lock = new DatabaseSync(join(lockDir, "remote-" + hash + ".db"));
  try {
    lock.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE;");
    return action();
  } finally {
    lock.close();
  }
}

function loadProjectRoutingConfig(routingPath?: string, projectRoot?: string): ProjectRoutingConfig {
  if (routingPath) {
    try {
      return JSON.parse(readFileSync(routingPath, "utf8")) as ProjectRoutingConfig;
    } catch {
      return {};
    }
  }
  return loadProjectRoutes(projectRoot);
}

function resolveProjectNameForWorkspace(
  workspaceRealRoot: string,
  fallbackName: string,
  routingPath?: string,
  projectRoot?: string,
): string {
  const routing = loadProjectRoutingConfig(routingPath, projectRoot);
  const routes = {
    projectParent: routing.projectParent ?? "",
    roots: routing.roots ?? {},
    aliases: routing.aliases ?? {},
  };
  return candidateProject(workspaceRealRoot, routes, projectRoot) ?? fallbackName;
}

function splitFrontmatterAndBody(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(markdown);
  if (!match) {
    return { frontmatter: {}, body: markdown };
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(match[1]!);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      frontmatter = parsed as Record<string, unknown>;
    }
  } catch {
    frontmatter = {};
  }
  return { frontmatter, body: match[2] ?? "" };
}

function rebuildMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  const yaml = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${body.replace(/^\r?\n/, "")}`;
}

function formatCallout(kind: string, title: string, body: string, collapsed = false): string {
  const quoted = body
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"));
  return [`> [!ad-${kind}]${collapsed ? "-" : ""} ${title}`, ...quoted].join("\n");
}

function formatDetailCallout(kind: "constraint" | "acceptance", title: string, raw: string): string {
  const trimmed = raw.trim();
  const formatted = formatStructuredProse(trimmed) || trimmed;
  return formatCallout(kind, title, formatted);
}

function validateAttachmentArgs(args: {
  attachment_title?: string;
  attachment_body?: string;
  attachment_lang?: string;
}, labels: DeckLabels): string | undefined {
  if (args.attachment_body === undefined) {
    if (args.attachment_title !== undefined || args.attachment_lang !== undefined) {
      throw new Error("attachment_body is required when attachment_title or attachment_lang is provided.");
    }
    return undefined;
  }
  return formatAttachmentCallout(args.attachment_title, args.attachment_body, args.attachment_lang, labels);
}

/** Extract 1-2 concise bulleted summary items for the main timeline; full instructions stay inside ad-dispatch. */
function summarizeHandoffProse(summary: string): string {
  const cleaned = summary
    .replace(/\r?\n+/g, " ")
    .replace(/^\s*(?:[-*+]\s+|\d+[.)、]\s*|[（(]\d+[)）]\s*)+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "- 已下发本地执行指令。";
  const sentences = cleaned.match(/[^。！？!?]+[。！？!?]?/g)?.map((s) => s.trim()).filter(Boolean) ?? [cleaned];
  let concise = sentences.slice(0, 2).join(" ").trim();
  if ([...concise].length > 140) {
    concise = `${[...concise].slice(0, 139).join("").trimEnd()}…`;
  }
  return formatBulletedSummary(concise) || "- 已下发本地执行指令。";
}

/**
 * Render a standalone controller progress entry (`## YYYY-MM-DD HH:mm:ss` +
 * `[!ad-model]` + bulleted summary + optional flat `传达命令`).
 */
function callerProgressEntry(params: {
  author: string;
  callerModel?: string;
  callerEffort?: string;
  timestamp: string;
  body: string;
  targetAgent?: string;
  dispatchBody?: string;
  attachmentCallout?: string;
}, labels: DeckLabels): string {
  const identity = resolveCallerIdentity(params.author, params.callerModel, params.callerEffort);
  const h2Line = formatProgressHeading({
    controller: params.author,
    timestamp: params.timestamp,
  });
  const modelCallout = formatModelCallout({
    controller: params.author,
    controllerModel: identity.model,
    controllerEffort: identity.effort,
  }, labels);
  const parts = [h2Line, modelCallout, params.body];
  if (params.dispatchBody) {
    parts.push(formatCallout("dispatch", labels.callouts.dispatch, params.dispatchBody, true));
  }
  if (params.attachmentCallout) {
    parts.push(params.attachmentCallout);
  }
  return parts.join("\n\n");
}

const MERGE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Merge a Web handoff into the top Web planning/review entry if it occurred
 * within the same round window and has no dispatch block yet; otherwise
 * prepend a new H2 handoff entry.
 */
function mergeOrPrependWebHandoff(
  body: string,
  params: {
    author: string;
    callerModel?: string;
    callerEffort?: string;
    timestamp: string;
    summaryLine: string;
    targetAgent?: string;
    dispatchBody: string;
    reqTag?: string;
  },
  labels: DeckLabels,
): string {
  const dispatchCallout = formatCallout("dispatch", labels.callouts.dispatch, params.dispatchBody, true);
  const newH2 = formatProgressHeading({
    controller: params.author,
    timestamp: params.timestamp,
  });

  const markerMatch = /^<!-- ad:interactions -->[ \t]*(?:\r?\n)*/m.exec(body);
  if (markerMatch) {
    let startIdx = markerMatch.index + markerMatch[0].length;
    const afterMarker = body.slice(startIdx);
    const volMatch = /^<!-- ad:volume:\d+ -->[ \t]*(?:\r?\n)*/.exec(afterMarker);
    if (volMatch) startIdx += volMatch[0].length;
    const rest = body.slice(startIdx);
    const sepMatch = /\r?\n---\r?\n/.exec(rest);
    const detailsIdx = rest.search(/^# (?:补充细节|Details)/m);
    const endOffset = sepMatch
      ? sepMatch.index
      : detailsIdx >= 0
        ? detailsIdx
        : rest.length;
    const topEntry = rest.slice(0, endOffset).trimEnd();
    const newTopMatch = /^(?:<!-- ad:req:[^\r\n]+ -->\r?\n)*## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\r?\n\r?\n> \[!ad-model\] model\r?\n> `Web`/m.exec(topEntry);
    const legacyTopMatch = !newTopMatch
      ? /^(?:<!-- ad:req:[^\r\n]+ -->\r?\n)*## Web · (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\b/m.exec(topEntry)
      : null;
    const topH2Match = newTopMatch ?? legacyTopMatch;
    if (topH2Match && !/^### ↳ /m.test(topEntry) && !/^> \[!ad-dispatch\]- (?:传达命令|Dispatch)[ \t]*\r?$/m.test(topEntry)) {
      const topMs = Date.parse(topH2Match[1]!.replace(" ", "T"));
      const curMs = Date.parse(params.timestamp.replace(" ", "T"));
      const withinWindow = Number.isNaN(topMs) || Number.isNaN(curMs) || Math.abs(curMs - topMs) <= MERGE_WINDOW_MS;
      if (withinWindow) {
        const updatedTop = newTopMatch
          ? topEntry.replace(/^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/m, newH2)
          : topEntry.replace(
              /^## Web · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/m,
              `${newH2}\n\n${formatModelCallout({ controller: params.author }, labels)}`,
            );
        const taggedTop = params.reqTag ? `${params.reqTag}${updatedTop}` : updatedTop;
        const mergedTop = `${taggedTop}\n\n${dispatchCallout}`;
        const suffix = rest.slice(endOffset).replace(/^(?:\r?\n)+/, "\n\n");
        return `${body.slice(0, startIdx)}${mergedTop}${suffix}`;
      }
    }
  }

  const fullEntry = `${params.reqTag ?? ""}${callerProgressEntry({
    author: params.author,
    callerModel: params.callerModel,
    callerEffort: params.callerEffort,
    timestamp: params.timestamp,
    body: params.summaryLine,
    targetAgent: params.targetAgent,
    dispatchBody: params.dispatchBody,
  }, labels)}`;
  return prependInteractionEntry(body, fullEntry);
}

function cardLabels(body: string, fallback: DeckLabels = deckLabels.zh): DeckLabels {
  const headings = new Set(body.split(/\r?\n/).map(line => line.trimEnd()));
  return Object.values(deckLabels).find(labels => headings.has("# " + labels.overview)) ?? fallback;
}

/** Keep the ad:meta 状态 and 更新 stamp in step with frontmatter. */
function refreshCardMetaRow(body: string, frontmatter: Record<string, unknown>): string {
  const stamp = formatCardMetaStamp(typeof frontmatter.updated_at === "string" ? frontmatter.updated_at : "");
  const statusKey = typeof frontmatter.status === "string" ? frontmatter.status.trim().toLowerCase() : "";
  const labels = cardLabels(body);
  const statusLabel = (labels.statusLabels as Record<string, string>)[statusKey]?.replace(/^[^\p{L}\d]+/u, "");
  if (!stamp && !statusLabel) return body;

  const updateMetaFragment = (fragment: string, allowAppend: boolean): string => {
    let updated = fragment;
    if (statusKey) {
      // Keep the machine-readable data-status in step with frontmatter status.
      if (/<div class="ad-meta"[^>]*\sdata-status="[^"]*"/.test(updated)) {
        updated = updated.replace(/(<div class="ad-meta"[^>]*\sdata-status=")[^"]*(")/, `$1${statusKey}$2`);
      } else {
        updated = updated.replace(/<div class="ad-meta"/, `<div class="ad-meta" data-status="${statusKey}"`);
      }
    }
    if (statusLabel) {
      if (updated.includes(`<b>${labels.status}</b>`)) {
        updated = updated.replace(
          new RegExp(`(<span[^>]*><b>${labels.status}</b>\\s*)[^<]*(</span>)`),
          (_match, before, after) => before + statusLabel + after,
        );
      } else if (allowAppend) {
        updated = updated.replace(/<\/div>/, ` <span><b>${labels.status}</b> ${statusLabel}</span></div>`);
      }
    }
    if (stamp) {
      if (updated.includes(`<b>${labels.updated}</b>`)) {
        updated = updated.replace(
          new RegExp(`(<span[^>]*><b>${labels.updated}</b>\\s*)[^<]*(</span>)`),
          (_match, before, after) => before + stamp + after,
        );
      } else if (allowAppend) {
        updated = updated.replace(/<\/div>/, ` <span><b>${labels.updated}</b> ${stamp}</span></div>`);
      }
    }
    return updated;
  };

  const metaBlock = /<!-- ad:meta -->[\s\S]*?<!-- \/ad:meta -->/.exec(body);
  if (metaBlock) {
    const block = updateMetaFragment(metaBlock[0], true);
    return body.slice(0, metaBlock.index) + block + body.slice(metaBlock.index + metaBlock[0].length);
  }
  // Older remote-created cards carried a bare ad-meta row without the markers.
  const bareMeta = /^<div class="ad-meta"[^>]*>.*?<\/div>[ \t]*$/m.exec(body);
  if (bareMeta) {
    const updated = updateMetaFragment(bareMeta[0], false);
    return body.slice(0, bareMeta.index) + updated + body.slice(bareMeta.index + bareMeta[0].length);
  }
  const header = /^<div class="ad-header">.*?<\/div>[ \t]*$/m.exec(body);
  if (!header) return body;
  const spans = [
    ...(statusLabel ? [`<span><b>${labels.status}</b> ${statusLabel}</span>`] : []),
    ...(stamp ? [`<span><b>${labels.updated}</b> ${stamp}</span>`] : []),
  ].join("");
  const row = `<div class="ad-meta" data-focus="next" data-status="${statusKey}">${spans}</div>`;
  const idx = header.index + header[0].length;
  return `${body.slice(0, idx)}\n\n<!-- ad:meta -->\n${row}\n<!-- /ad:meta -->${body.slice(idx)}`;
}

/** Keep the overview status and verdict in step with card metadata. */
function refreshPythonStatusBlock(body: string, frontmatter: Record<string, unknown>): string {
  const review = typeof frontmatter.review_status === "string" ? frontmatter.review_status.trim() : "";
  const status = typeof frontmatter.status === "string" ? frontmatter.status.trim() : "open";
  const labels = cardLabels(body);
  const statusLabel = (labels.statusLabels as Record<string, string>)[status] ?? status;
  const verdict = (labels.reviewLabels as Record<string, string>)[review] ?? review;
  const reviewLabel = verdict ? ({ pending: "◷ ", passed: "✓ ", failed: "× " }[review] ?? "") + verdict : "";
  const reviewHeading = labels === deckLabels.en ? "Review" : "复核";
  const pattern = /^<!-- ad:status -->[ \t]*\r?\n([\s\S]*?)^<!-- \/ad:status -->/m;
  const existing = pattern.exec(body);
  const lines = (existing?.[1] ?? "").trimEnd().split(/\r?\n/).filter(Boolean);
  const provenance = lines.filter(line => !/^> (?:\[!ad-status\]|复核 · |Review · )/.test(line));
  const statusLines = [
    "> [!ad-status] " + statusLabel,
    ...(reviewLabel ? ["> " + reviewHeading + " · " + "`" + reviewLabel + "`"] : []),
    ...(reviewLabel ? [] : provenance),
  ];
  return replaceOrInsertCheckpoint(body, "status", statusLines.join("\n"));
}

function replaceOrInsertCheckpoint(
  body: string,
  key: "goal" | "status" | "next" | "constraints" | "acceptance",
  innerContent: string,
): string {
  const startMarker = `<!-- ad:${key} -->`;
  const endMarker = `<!-- /ad:${key} -->`;
  const block = `${startMarker}\n${innerContent}\n${endMarker}`;
  const pattern = new RegExp(`^<!-- ad:${key} -->[ \\t]*\\r?\\n[\\s\\S]*?^<!-- /ad:${key} -->`, "m");
  if (pattern.test(body)) {
    return body.replace(pattern, () => block);
  }
  const overviewMatch = /^# (?:任务概览|Task Overview)[ \t]*\r?$/m.exec(body);
  if (key === "goal" || key === "status" || key === "next") {
    if (overviewMatch) {
      const idx = overviewMatch.index + overviewMatch[0].length;
      return `${body.slice(0, idx)}\n\n${block}${body.slice(idx)}`;
    }
  }
  const detailMatch = /^# (?:补充细节|Details)[^\r\n]*\r?$/m.exec(body);
  if (detailMatch) {
    const idx = detailMatch.index + detailMatch[0].length;
    return `${body.slice(0, idx)}\n\n${block}${body.slice(idx)}`;
  }
  return `${body.trimEnd()}\n\n${block}\n`;
}

function prependInteractionEntry(body: string, entryMarkdown: string): string {
  const marker = "<!-- ad:interactions -->";
  const markerRegex = /^<!-- ad:interactions -->[ \t]*(?:\r?\n)?/m;
  const match = markerRegex.exec(body);
  if (match) {
    const insertAt = match.index + match[0].length;
    const after = body.slice(insertAt).replace(/^\r?\n+/, "");
    const separator = after && !after.startsWith("---") && !/^# (?:补充细节|Details)/.test(after) ? "\n\n---\n\n" : "\n\n";
    return `${body.slice(0, insertAt)}\n${entryMarkdown.trim()}${separator}${after}`;
  }
  const labels = cardLabels(body);
  const heading = "# " + labels.progress;
  const detailsIndex = body.search(/^# (?:补充细节|Details)/m);
  const divider = detailsIndex < 0 ? body.length : detailsIndex;
  const prefix = body.slice(0, divider).trimEnd();
  const suffix = body.slice(divider);
  return `${prefix}\n\n---\n\n${heading}\n${marker}\n\n${entryMarkdown.trim()}\n\n${suffix}`.trimEnd() + "\n";
}

function htmlEscapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function normalizeRelationLinks(values: string[] | undefined, vault: string): string[] {
  if (!values?.length) return [];
  const links = values
    .map((value) => relationLink(value, vault))
    .filter((value): value is string => Boolean(value));
  return [...new Set(links)];
}

function mergeRelationFrontmatter(existing: unknown, additions: string[] | undefined, vault: string): string[] | undefined {
  const current = Array.isArray(existing)
    ? existing.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : typeof existing === "string" && existing.trim()
      ? [existing.trim()]
      : [];
  const merged = normalizeRelationLinks([...current, ...(additions ?? [])], vault);
  return merged.length > 0 ? merged : undefined;
}

function replaceOrInsertRelations(body: string, relationsBlock: string): string {
  const closed = /^<!-- ad:relations -->[ \t]*\r?\n[\s\S]*?^<!-- \/ad:relations -->/m;
  if (closed.test(body)) {
    return body.replace(closed, () => relationsBlock);
  }
  const unclosed = /^<!-- ad:relations -->[ \t]*\r?\n[\s\S]*?(?=^<!-- ad:|^# |(?![\s\S]))/m;
  if (unclosed.test(body)) {
    return body.replace(unclosed, () => `${relationsBlock}\n\n`);
  }
  const meta = /^<!-- \/ad:meta -->[ \t]*$/m.exec(body);
  if (meta) {
    const idx = meta.index + meta[0].length;
    return `${body.slice(0, idx)}\n\n${relationsBlock}${body.slice(idx)}`;
  }
  const header = /^<div class="ad-header">.*?<\/div>[ \t]*$/m.exec(body);
  if (header) {
    const idx = header.index + header[0].length;
    return `${body.slice(0, idx)}\n\n${relationsBlock}${body.slice(idx)}`;
  }
  return `${relationsBlock}\n\n${body}`;
}

function buildNewPlanningCard(params: {
  code: string;
  taskId: string;
  title: string;
  projectName?: string;
  workspacePath?: string;
  parentCode?: string;
  derivedFrom?: string[];
  dependsOn?: string[];
  obsidianDir: string;
  labels: DeckLabels;
  agentId: string;
  goal?: string;
  constraints?: string;
  acceptance?: string;
  next?: string;
  note?: string;
  requestId?: string;
  nowIso: string;
  callerModel?: string;
  callerEffort?: string;
  attachmentCallout?: string;
}): string {
  const derivedLinks = normalizeRelationLinks(params.derivedFrom, params.obsidianDir);
  const dependsLinks = normalizeRelationLinks(params.dependsOn, params.obsidianDir);
  const meta: Record<string, unknown> = {
    cssclasses: ["ad-card"],
    source: "python",
    task_id: params.taskId,
    raw_key: `by-id/${params.taskId}`,
    code: params.code,
    ...(params.parentCode ? { parent: params.parentCode } : {}),
    ...(derivedLinks.length ? { derived_from: derivedLinks } : {}),
    ...(dependsLinks.length ? { depends_on: dependsLinks } : {}),
    title: params.title,
    project: params.projectName ?? null,
    status: "open",
    review_status: "pending",
    agent: params.agentId,
    created_by: params.agentId,
    updated_by: params.agentId,
    ...(params.workspacePath ? { workspace: normalizePathSlashes(params.workspacePath) } : {}),
    worktree: "",
    created_at: params.nowIso,
    updated_at: params.nowIso,
  };
  const { labels } = params;
  const initTimestamp = formatLocalTimestamp(params.nowIso);
  const nextLine = params.next?.trim()
    ? params.next.trim().split(/\r?\n/)[0]!.replace(/^[-*]\s+/, "")
    : "等待本地端或主控进一步推进。";
  const nextBody = formatCallout(
    "next",
    labels.next,
    /\[\[#/.test(nextLine) ? `- ${nextLine}` : `- ${nextLine}（详见 [[#${initTimestamp}|最新进展]]）`,
  );
  const goalBlock = formatGoalCallout(params.goal?.trim() ? params.goal.trim() : params.title, labels.callouts.goal);
  const constraintsBlock = params.constraints?.trim()
    ? formatDetailCallout("constraint", labels.callouts.constraints, params.constraints)
    : "";
  const acceptanceBlock = params.acceptance?.trim()
    ? formatDetailCallout("acceptance", labels.callouts.acceptance, params.acceptance)
    : "";
  const reqTag = params.requestId ? `<!-- ad:req:${params.requestId} -->\n` : "";
  const noteBody = params.note?.trim()
    ? formatBulletedSummary(params.note.trim())
    : `- 建卡规划：${params.title}`;
  const initialHistory = reqTag + callerProgressEntry({
    author: params.agentId,
    callerModel: params.callerModel,
    callerEffort: params.callerEffort,
    timestamp: initTimestamp,
    body: noteBody,
    attachmentCallout: params.attachmentCallout,
  }, labels);
  const relationsBlock = renderRelationsFromFrontmatter(meta, params.obsidianDir, params.taskId);
  const workspaceName = params.workspacePath?.replaceAll("\\", "/").replace(/\/+$/, "").split("/").at(-1) ?? "";
  const metaRow = [
    `<span><b>${labels.project}</b> ${htmlEscapeText(params.projectName ?? resolveInboxFolder(params.obsidianDir, labels === deckLabels.en ? "en" : "zh"))}</span>`,
    `<span><b>${labels.status}</b> ${labels.statusLabels.open.slice(2)}</span>`,
    `<span><b>${labels.updated}</b> ${formatCardMetaStamp(params.nowIso)}</span>`,
    ...(workspaceName ? [`<span title="${htmlEscapeText(params.workspacePath ?? "")}"><b>${labels.workspace}</b> ${htmlEscapeText(workspaceName)}</span>`] : []),
  ].join("");

  const sections = [
    `---\n${stringifyYaml(meta, { lineWidth: 0 }).trimEnd()}\n---`,
    `<div class="ad-header"><span class="ad-code">${htmlEscapeText(params.code)}</span><span class="ad-title">${htmlEscapeText(params.title)}</span></div>`,
    `<!-- ad:meta -->\n<div class="ad-meta" data-focus="next">${metaRow}</div>\n<!-- /ad:meta -->`,
    relationsBlock,
    "# " + labels.overview,
    `<!-- ad:goal -->\n${goalBlock}\n<!-- /ad:goal -->`,
    "<!-- ad:status -->\n> [!ad-status] " + labels.statusLabels.open + "\n> " + (labels === deckLabels.en ? "Created by" : "创建来源") + " · " + params.agentId + "\n<!-- /ad:status -->",
    `<!-- ad:next -->\n${nextBody}\n<!-- /ad:next -->`,
    "<!-- ad:done -->\n<!-- /ad:done -->",
    "---",
    `# ${labels.progress}\n<!-- ad:interactions -->\n\n${initialHistory}`,
    "---",
    "# " + labels.details,
    `<!-- ad:constraints -->${constraintsBlock ? `\n${constraintsBlock}\n` : "\n"}<!-- /ad:constraints -->`,
    `<!-- ad:acceptance -->${acceptanceBlock ? `\n${acceptanceBlock}\n` : "\n"}<!-- /ad:acceptance -->`,
    "<!-- ad:evidence -->\n<!-- /ad:evidence -->",
    `<!-- ad:context -->\n> [!ad-context]- 滚动上下文快照（点击展开）\n> - **任务句柄**：\`${params.code}\` · \`${params.taskId}\` · 状态 \`open\`\n> - **执行上下文**：端 \`${params.agentId}\` · 工作区 \`${params.workspacePath ?? ""}\`\n<!-- /ad:context -->`,
    "<!-- ad:manual -->\n\n<!-- /ad:manual -->",
  ];
  return sections.join("\n\n") + "\n";
}

function isAgentDeckTaskInDb(config: RemoteMcpConfig, taskId: string | undefined): boolean {
  if (!taskId) return false;
  const db = openDatabase(config.projectRoot, config.stateDir);
  try {
    const row = db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId);
    return Boolean(row);
  } finally {
    db.close();
  }
}

function checkWebNoteIdempotency(
  config: RemoteMcpConfig,
  taskId: string,
  requestId: string | undefined,
): { id: number; created_at: string } | undefined {
  if (!requestId) return undefined;
  const db = openDatabase(config.projectRoot, config.stateDir);
  try {
    return db
      .prepare("SELECT id, created_at FROM task_web_notes WHERE task_id = ? AND request_id = ?")
      .get(taskId, requestId) as { id: number; created_at: string } | undefined;
  } finally {
    db.close();
  }
}

function recordWebNoteInDb(
  config: RemoteMcpConfig,
  input: {
    taskId: string;
    requestId?: string;
    agentId: string;
    kind: "plan" | "review" | "handoff";
    payload: Record<string, unknown>;
    updateTitle?: string;
    reviewStatus?: "pending" | "passed" | "failed";
    reviewRound?: number;
    targetStatus?: "completed" | "closed";
  },
): { inserted: boolean; createdAt: string } {
  const nowIso = new Date().toISOString();
  const db = openDatabase(config.projectRoot, config.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (input.requestId) {
      const existing = db
        .prepare("SELECT id, created_at FROM task_web_notes WHERE task_id = ? AND request_id = ?")
        .get(input.taskId, input.requestId) as { id: number; created_at: string } | undefined;
      if (existing) {
        db.exec("COMMIT");
        return { inserted: false, createdAt: existing.created_at };
      }
    }

    if (input.reviewStatus && (input.reviewStatus === "passed" || input.reviewStatus === "failed")) {
      const taskRow = db.prepare("SELECT status FROM tasks WHERE id = ?").get(input.taskId) as { status: string } | undefined;
      if (!taskRow) throw new Error(`Unknown Deck Core task "${input.taskId}".`);
      if (taskRow.status === "running" || taskRow.status === "queued") {
        throw new Error(`Task "${input.taskId}" is still ${taskRow.status}; wait for completion before marking review ${input.reviewStatus}.`);
      }
      const userRounds = (
        db.prepare("SELECT COUNT(*) AS cnt FROM task_messages WHERE task_id = ? AND role = 'user'").get(input.taskId) as { cnt: number }
      ).cnt;
      const latestRound = Math.max(1, userRounds);
      if (userRounds > 0 && input.reviewRound !== undefined && input.reviewRound !== latestRound) {
        throw new Error(`review_round ${input.reviewRound} does not match latest round ${latestRound}.`);
      }
      const targetRound = input.reviewRound ?? latestRound;
      db.prepare(`
        INSERT INTO task_reviews (task_id, delivery_round, status, reviewer)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id, delivery_round) DO UPDATE SET status = excluded.status, reviewer = excluded.reviewer
      `).run(input.taskId, targetRound, input.reviewStatus, input.agentId);
    }

    db.prepare(`
      INSERT INTO task_web_notes (task_id, request_id, agent_id, kind, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(input.taskId, input.requestId ?? null, input.agentId, input.kind, JSON.stringify(input.payload), nowIso);

    if (input.updateTitle && input.targetStatus) {
      db.prepare("UPDATE tasks SET title = ?, status = ?, updated_at = ? WHERE id = ?").run(input.updateTitle, input.targetStatus, nowIso, input.taskId);
    } else if (input.updateTitle) {
      db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?").run(input.updateTitle, nowIso, input.taskId);
    } else if (input.targetStatus) {
      db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(input.targetStatus, nowIso, input.taskId);
    } else {
      db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(nowIso, input.taskId);
    }
    if (input.targetStatus) {
      if (isParentCompletionStatus(input.targetStatus)) dismissNoCardChildren(db, input.taskId, nowIso);
      db.prepare("UPDATE notices SET delivered_at = ? WHERE task_id = ? AND kind = 'web_handoff' AND delivered_at IS NULL").run(nowIso, input.taskId);
    }
    db.exec("COMMIT");
    return { inserted: true, createdAt: nowIso };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve original error.
    }
    throw error;
  } finally {
    db.close();
  }
}

function syncCardStatusToDbIfPresent(
  config: RemoteMcpConfig,
  input: {
    taskId?: string;
    targetStatus?: "completed" | "closed";
    updatedAt: string;
  },
): void {
  if (!input.taskId) return;
  const db = openDatabase(config.projectRoot, config.stateDir);
  try {
    const existing = db.prepare("SELECT id FROM tasks WHERE id = ?").get(input.taskId) as { id: string } | undefined;
    if (!existing) return;
    db.exec("BEGIN IMMEDIATE");
    if (input.targetStatus) {
      db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(
        input.targetStatus,
        input.updatedAt,
        input.taskId,
      );
      db.prepare(
        "UPDATE notices SET delivered_at = ? WHERE task_id = ? AND kind = 'web_handoff' AND delivered_at IS NULL",
      ).run(input.updatedAt, input.taskId);
      dismissNoCardChildren(db, input.taskId, input.updatedAt);
    } else {
      db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(input.updatedAt, input.taskId);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve original error.
    }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Card file and SQLite are written separately (file first), so a DB lock failure can leave the
 * card closed/completed while the DB row keeps its old status. Compare both sides and repair the
 * DB from the card. Called before writing and when a request_id dedupe hit would otherwise skip
 * the DB update. Returns true when the DB row was changed.
 */
function reconcileCardStatusWithDb(
  config: RemoteMcpConfig,
  taskId: string | undefined,
  cardRaw: string,
): boolean {
  if (!taskId) return false;
  const { frontmatter } = splitFrontmatterAndBody(cardRaw);
  const cardStatus = typeof frontmatter.status === "string" ? frontmatter.status.trim().toLowerCase() : "";
  if (cardStatus !== "completed" && cardStatus !== "closed") return false;
  const db = openDatabase(config.projectRoot, config.stateDir);
  let stale = false;
  try {
    const row = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | undefined;
    stale = Boolean(row) && row!.status !== cardStatus;
  } finally {
    db.close();
  }
  if (!stale) return false;
  syncCardStatusToDbIfPresent(config, {
    taskId,
    targetStatus: cardStatus,
    updatedAt: new Date().toISOString(),
  });
  return true;
}

function getPythonCardLatestRound(config: RemoteMcpConfig, taskId: string | undefined, cardBody: string): {
  latestRound: number;
  hasRuns: boolean;
  latestRunState?: string;
} {
  let latestRound = 0;
  let match: RegExpExecArray | null;
  REVIEW_ROUND_PATTERN.lastIndex = 0;
  while ((match = REVIEW_ROUND_PATTERN.exec(cardBody)) !== null) {
    latestRound = Math.max(latestRound, Number(match[1]));
  }
  let hasRuns = false;
  let latestRunState: string | undefined;
  if (taskId) {
    const byIdDir = join(config.projectRoot, ".agentdeck", "raw", "by-id", taskId);
    if (existsSync(byIdDir)) {
      const files = findRunJsonFilesShallow(byIdDir);
      for (const file of files) {
        try {
          const parsed = JSON.parse(readFileSync(file, "utf8")) as { round?: number; state?: string };
          const round = Number(parsed.round ?? 0);
          if (round > 0) {
            hasRuns = true;
            if (round >= latestRound) {
              latestRound = round;
              latestRunState = parsed.state;
            }
          }
        } catch {
          // Ignore malformed run manifest.
        }
      }
    }
  }
  return { latestRound, hasRuns, latestRunState };
}

function findRunJsonFilesShallow(dir: string): string[] {
  try {
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".run.json"))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function resolveCardOrMaterialize(
  config: RemoteMcpConfig,
  deps: RemoteWriteDeps,
  ref: string,
): RemoteWriteCardRef | undefined {
  const found = deps.resolveCard(ref);
  if (found) return found;
  if (!isAgentDeckTaskInDb(config, ref.trim())) return undefined;
  syncObsidianTaskNote(ref.trim(), config.projectRoot, config.obsidianDir, config);
  return deps.resolveCard(ref.trim());
}

export function registerRemoteWriteTools(
  server: McpServer,
  config: RemoteMcpConfig,
  auth: OAuthAuthContext,
  deps: RemoteWriteDeps,
): void {
  const lockDir = join(getAgentDeckPaths(config.projectRoot, config.stateDir).agentDeckDir, "locks");
  const defaultLabels = deckLabels[resolveDeckLang({ projectRoot: config.projectRoot, stateDir: config.stateDir, vaultRoot: config.obsidianDir })];
  const projectRoutingPath = resolveProjectRoutingPath(config.projectRoot, config.projectRoutingPath, config.stateDir);
  const cardOptions = { stateDir: config.stateDir, projectRoutingPath };
  const workspaceOpts = { allowedRoots: config.allowedRoots, projectRoutingPath };

  if (scopeAllowsMode([auth.effectiveMode], "review")) {
    // 1. upsert_plan_card (review / orchestrate)
    server.registerTool(
      "upsert_plan_card",
      {
        description:
          "Create a new planning task card or update/continue an existing active/recent card with structured goal, constraints, acceptance, and next steps.",
        annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
        inputSchema: {
          ref: z.string().trim().min(1).optional().describe("Existing card code, task_id, or relative path to update/continue."),
          title: z.string().trim().min(1).optional().describe("Card title (required when creating a new card)."),
          workspace: z.string().trim().min(1).optional().describe("Optional registered project workspace; defaults to the inbox when omitted."),
          parent: z.string().trim().min(1).optional().describe("Optional parent card code or task_id when creating a child card."),
          derived_from: z.array(z.string().trim().min(1)).max(20).optional().describe("Optional source card codes, task_ids, or links this card is derived from."),
          depends_on: z.array(z.string().trim().min(1)).max(20).optional().describe("Optional prerequisite card codes, task_ids, or links this card depends on."),
          code: z.string().trim().min(1).optional().describe("Optional explicit short code (e.g. ad-ex.1). Cannot be combined with parent."),
          goal: z.string().trim().min(1).optional().describe("Core goal block (ad:goal)."),
          constraints: z.string().trim().min(1).optional().describe("Plan boundaries and key constraints (ad:constraints)."),
          acceptance: z.string().trim().min(1).optional().describe("Acceptance criteria (ad:acceptance)."),
          next: z.string().trim().min(1).optional().describe("Next action items (ad:next)."),
          note: z.string().trim().min(1).optional().describe("Optional progress summary entry recorded under interactions."),
          attachment_title: z.string().trim().min(1).max(200).optional().describe("Optional custom title for a collapsible [!ad-attachment]- archive block."),
          attachment_body: z.string().min(1).max(60_000).optional().describe("Optional verbatim content for the [!ad-attachment]- block (preserves indentation and lines without list prefixes)."),
          attachment_lang: z.string().trim().min(1).max(40).optional().describe("Optional fenced code language for attachment_body (e.g. latex, yaml, json, diff)."),
          caller_model: z.string().trim().min(1).max(120).optional().describe("Caller model label for the controller round heading; defaults to the client's agent family."),
          caller_effort: z.string().trim().min(1).max(60).optional().describe("Caller reasoning effort for the controller round heading; web clients always display Web."),
          request_id: z.string().trim().min(1).optional().describe("Optional idempotency key for safe retries."),
        },
      },
      deps.wrapTool("upsert_plan_card", "review", ({ ref, code }) => ref ?? code, (args) => {
        const attachmentCallout = validateAttachmentArgs(args, defaultLabels);
        if (args.code && args.parent) {
          throw new Error("Explicit code cannot be combined with parent.");
        }
        let targetWorkspacePath: string | undefined;
        let resolvedProjectName: string | undefined;
        if (args.workspace) {
          if (isVirtualDocsWorkspace(args.workspace)) {
            throw new Error(
              'Workspace "AgentDeck-Docs" is a read-only virtual docs workspace and cannot be used with upsert_plan_card.',
            );
          }
          const { workspace: reg, realRoot } = resolveAllowedWorkspace(args.workspace, workspaceOpts);
          targetWorkspacePath = realRoot;
          resolvedProjectName = resolveProjectNameForWorkspace(realRoot, reg.name, projectRoutingPath, config.projectRoot);
        }

        if (args.derived_from?.length) {
          for (const relRef of args.derived_from) {
            if (!deps.resolveCard(relRef) && !findTaskCard(config.obsidianDir, relRef, projectRoutingPath, config.stateDir)) {
              throw new Error(`Invalid derived_from reference "${relRef}": target card does not exist.`);
            }
          }
        }
        if (args.depends_on?.length) {
          for (const relRef of args.depends_on) {
            if (!deps.resolveCard(relRef) && !findTaskCard(config.obsidianDir, relRef, projectRoutingPath, config.stateDir)) {
              throw new Error(`Invalid depends_on reference "${relRef}": target card does not exist.`);
            }
          }
        }

        const sanitizedTitle = args.title ? sanitizeCardTitle(args.title) : undefined;
        let existing = args.ref ? resolveCardOrMaterialize(config, deps, args.ref) : undefined;
        if (args.ref && !existing) {
          throw new Error(`Task card not found for reference "${args.ref}".`);
        }

        // If ref omitted, try matching a non-closed recent card with the same title (+ workspace)
        if (!existing && sanitizedTitle) {
          const cutoffMs = Date.now() - 48 * 3600 * 1000;
          const needleTitle = sanitizedTitle.toLowerCase();
          const candidates = deps.scanCards().filter((card) => {
            if (card.status && CLOSED_STATUSES.has(card.status.toLowerCase())) return false;
            if ((card.title ?? "").trim().toLowerCase() !== needleTitle) return false;
            if (resolvedProjectName && card.project && card.project.toLowerCase() !== resolvedProjectName.toLowerCase()) {
              return false;
            }
            return true;
          });
          if (candidates.length === 1) {
            const matched = candidates[0]!;
            const cardText = readFileSync(matched.filePath, "utf8");
            const { frontmatter } = splitFrontmatterAndBody(cardText);
            const updatedMs = typeof frontmatter.updated_at === "string" ? Date.parse(frontmatter.updated_at) : 0;
            const active = !matched.status || !CLOSED_STATUSES.has(matched.status.toLowerCase());
            if (active || updatedMs >= cutoffMs) {
              existing = matched;
            }
          }
        }

        if (existing) {
          if (existing.status && CLOSED_STATUSES.has(existing.status.toLowerCase())) {
            throw new Error(`Card "${existing.code ?? existing.relativePath}" is ${existing.status}; create a new card instead of mutating a closed card.`);
          }
          const isAgentDeck = existing.source === "agentdeck" && isAgentDeckTaskInDb(config, existing.taskId);
          if (isAgentDeck && existing.taskId) {
            const prior = checkWebNoteIdempotency(config, existing.taskId, args.request_id);
            if (prior) {
              return deps.jsonReply({
                action: "deduplicated",
                code: existing.code,
                task_id: existing.taskId,
                card_path: existing.relativePath,
                updated_by: auth.agentId,
              });
            }
            return withFileLock(lockDir, existing.filePath, () => {
              const raw = readFileSync(existing!.filePath, "utf8");
              let { frontmatter, body } = splitFrontmatterAndBody(raw);
              if (args.goal) body = replaceOrInsertCheckpoint(body, "goal", formatGoalCallout(args.goal, cardLabels(body).callouts.goal));
              if (args.constraints) body = replaceOrInsertCheckpoint(body, "constraints", formatDetailCallout("constraint", cardLabels(body).callouts.constraints, args.constraints));
              if (args.acceptance) body = replaceOrInsertCheckpoint(body, "acceptance", formatDetailCallout("acceptance", cardLabels(body).callouts.acceptance, args.acceptance));
              if (args.next) body = replaceOrInsertCheckpoint(body, "next", formatCallout("next", "下一步", args.next));
              if (args.parent && !frontmatter.parent) {
                const resolvedParent = deps.resolveCard(args.parent) ?? findTaskCard(config.obsidianDir, args.parent, projectRoutingPath, config.stateDir);
                frontmatter.parent = resolvedParent?.code ?? args.parent;
              }
              const mergedDerived = mergeRelationFrontmatter(frontmatter.derived_from, args.derived_from, config.obsidianDir);
              if (mergedDerived) frontmatter.derived_from = mergedDerived;
              const mergedDepends = mergeRelationFrontmatter(frontmatter.depends_on, args.depends_on, config.obsidianDir);
              if (mergedDepends) frontmatter.depends_on = mergedDepends;
              body = replaceOrInsertRelations(
                body,
                renderRelationsFromFrontmatter(frontmatter, config.obsidianDir, existing!.taskId),
              );
              frontmatter.updated_by = auth.agentId;
              if (sanitizedTitle) frontmatter.title = sanitizedTitle;
              atomicWriteText(existing!.filePath, rebuildMarkdown(frontmatter, body));

              recordWebNoteInDb(config, {
                taskId: existing!.taskId!,
                requestId: args.request_id,
                agentId: auth.agentId,
                kind: "plan",
                updateTitle: sanitizedTitle,
                payload: {
                  goal: args.goal,
                  constraints: args.constraints,
                  acceptance: args.acceptance,
                  next: args.next,
                  note: args.note,
                  ...(args.attachment_title ? { attachmentTitle: args.attachment_title } : {}),
                  ...(args.attachment_body ? { attachmentBody: args.attachment_body } : {}),
                  ...(args.attachment_lang ? { attachmentLang: args.attachment_lang } : {}),
                  callerModel: args.caller_model,
                  callerEffort: args.caller_effort,
                },
              });
              const updatedPath = syncObsidianTaskNote(existing!.taskId!, config.projectRoot, config.obsidianDir, cardOptions);
              try {
                refreshWorkbench(config.projectRoot, config.obsidianDir, config.stateDir);
              } catch {
                // Best-effort workbench refresh.
              }
              return deps.jsonReply({
                action: "updated",
                source: "agentdeck",
                code: existing!.code,
                task_id: existing!.taskId,
                card_path: updatedPath
                  ? normalizePathSlashes(relative(realpathSync(config.obsidianDir), updatedPath))
                  : existing!.relativePath,
                updated_by: auth.agentId,
              });
            });
          }

          return withFileLock(lockDir, existing.filePath, () => {
            const raw = readFileSync(existing!.filePath, "utf8");
            try {
              // Card-only card (no tasks row yet): materialize a placeholder so lineage can bind.
              if (existing!.taskId && existing!.code) {
                ensureCardTaskRow(
                  {
                    taskId: existing!.taskId,
                    code: existing!.code,
                    path: existing!.filePath,
                    project: existing!.project ?? null,
                    vault: config.obsidianDir,
                  },
                  config.projectRoot,
                  config.stateDir,
                );
              }
            } catch {
              // Best-effort lineage placeholder.
            }
            if (args.request_id && raw.includes(`<!-- ad:req:${args.request_id} -->`)) {
              return deps.jsonReply({
                action: "deduplicated",
                code: existing!.code,
                task_id: existing!.taskId,
                card_path: existing!.relativePath,
                updated_by: auth.agentId,
              });
            }
            const { frontmatter, body: origBody } = splitFrontmatterAndBody(raw);
            const nowIso = new Date().toISOString();
            let body = origBody;
            if (args.goal) body = replaceOrInsertCheckpoint(body, "goal", formatGoalCallout(args.goal, cardLabels(body).callouts.goal));
            if (args.constraints) body = replaceOrInsertCheckpoint(body, "constraints", formatDetailCallout("constraint", cardLabels(body).callouts.constraints, args.constraints));
            if (args.acceptance) body = replaceOrInsertCheckpoint(body, "acceptance", formatDetailCallout("acceptance", cardLabels(body).callouts.acceptance, args.acceptance));
            if (args.next) body = replaceOrInsertCheckpoint(body, "next", formatCallout("next", "下一步", args.next));
            if (args.parent && !frontmatter.parent) {
              const resolvedParent = deps.resolveCard(args.parent) ?? findTaskCard(config.obsidianDir, args.parent, projectRoutingPath, config.stateDir);
              frontmatter.parent = resolvedParent?.code ?? args.parent;
            }
            const mergedDerived = mergeRelationFrontmatter(frontmatter.derived_from, args.derived_from, config.obsidianDir);
            if (mergedDerived) frontmatter.derived_from = mergedDerived;
            const mergedDepends = mergeRelationFrontmatter(frontmatter.depends_on, args.depends_on, config.obsidianDir);
            if (mergedDepends) frontmatter.depends_on = mergedDepends;
            body = replaceOrInsertRelations(
              body,
              renderRelationsFromFrontmatter(frontmatter, config.obsidianDir, existing!.taskId),
            );
            if (args.note || attachmentCallout || args.request_id) {
              const reqTag = args.request_id ? `<!-- ad:req:${args.request_id} -->\n` : "";
              const noteText = args.note
                ? (formatBulletedSummary(args.note) || `- ${args.note}`)
                : attachmentCallout
                  ? "- 归档完整文本附件，详见下方折叠记录。"
                  : "- 更新任务目标、约束或验收标准。";
              const entry = reqTag + callerProgressEntry({
                author: auth.agentId,
                callerModel: args.caller_model,
                callerEffort: args.caller_effort,
                timestamp: formatLocalTimestamp(nowIso),
                body: noteText,
                attachmentCallout: validateAttachmentArgs(args, cardLabels(body, defaultLabels)),
              }, cardLabels(body, defaultLabels));
              body = prependInteractionEntry(body, entry);
            }
            if (sanitizedTitle) frontmatter.title = sanitizedTitle;
            frontmatter.updated_by = auth.agentId;
            frontmatter.updated_at = nowIso;
            body = refreshCardMetaRow(body, frontmatter);
            atomicWriteText(existing!.filePath, rebuildMarkdown(frontmatter, body));
            try {
              refreshWorkbench(config.projectRoot, config.obsidianDir, config.stateDir);
            } catch {
              // Best-effort workbench refresh.
            }
            return deps.jsonReply({
              action: "updated",
              source: existing!.source ?? "python",
              code: existing!.code,
              task_id: existing!.taskId,
              card_path: existing!.relativePath,
              updated_by: auth.agentId,
            });
          });
        }

        // Create a new planning card
        if (!sanitizedTitle) {
          throw new Error("title is required when creating a new task card.");
        }
        const cleanedGoal = (args.goal ?? "")
          .replace(/^[-*+]\s+/gm, "")
          .replace(/^目标[：:]\s*/i, "")
          .replace(/\s+/g, " ")
          .trim();
        const placeholderGoals = new Set(["待定", "todo", "tbd", "无", "暂无", "none", "n/a", "test", "测试", "placeholder"]);
        if (cleanedGoal.length < 8 || placeholderGoals.has(cleanedGoal.toLowerCase())) {
          throw new Error("goal must be a substantive description (>= 8 characters and not a placeholder) when creating a new task card.");
        }
        if (cleanedGoal.toLowerCase() === sanitizedTitle.trim().toLowerCase()) {
          throw new Error("goal cannot be identical to title when creating a new task card.");
        }

        let parentTaskId: string | undefined;
        let parentCode: string | undefined;
        if (args.parent) {
          const resolvedParent = deps.resolveCard(args.parent);
          const fallbackParent = resolvedParent ? null : findTaskCard(config.obsidianDir, args.parent, projectRoutingPath, config.stateDir);
          if (!resolvedParent && !fallbackParent) {
            throw new Error(`Parent card not found: "${args.parent}".`);
          }
          parentTaskId = resolvedParent ? resolvedParent.taskId : (fallbackParent?.task_id ?? undefined);
          parentCode = resolvedParent ? resolvedParent.code : fallbackParent?.code;
          const parentProject = resolvedParent ? resolvedParent.project : fallbackParent?.project;
          if (!parentTaskId) {
            throw new Error(`Parent card "${args.parent}" lacks a task_id.`);
          }
          if (!resolvedProjectName && parentProject) {
            resolvedProjectName = parentProject;
          }
        }

        const taskId = `plan-${randomUUID()}`;
        const reserved = reserveTaskCode(
          config.obsidianDir,
          taskId,
          resolvedProjectName ?? "",
          parentTaskId,
          args.code ?? "",
          projectRoutingPath,
          config.stateDir,
        );
        const labels = defaultLabels;
        const folderRel = resolvedProjectName
          ? `${labels.projects}/${safeFileSegment(resolvedProjectName, labels.project)}`
          : resolveInboxFolder(config.obsidianDir, labels === deckLabels.en ? "en" : "zh");
        const fileName = `${reserved.code}_${safeFileSegment(sanitizedTitle, "任务")}.md`;
        const relativePath = `${folderRel}/${fileName}`;
        const realVault = existsSync(config.obsidianDir)
          ? realpathSync(config.obsidianDir)
          : (mkdirSync(config.obsidianDir, { recursive: true }), realpathSync(config.obsidianDir));
        const targetPath = resolve(realVault, relativePath);
        if (!isPathWithinRoot(realVault, targetPath)) {
          throw new Error("Resolved card path escapes Obsidian vault.");
        }
        if (existsSync(targetPath)) {
          throw new Error(`Card file already exists: "${relativePath}".`);
        }

        const nowIso = new Date().toISOString();
        const markdown = buildNewPlanningCard({
          code: reserved.code,
          taskId,
          title: sanitizedTitle,
          projectName: resolvedProjectName,
          workspacePath: targetWorkspacePath,
          parentCode: reserved.parent ?? parentCode,
          derivedFrom: args.derived_from,
          dependsOn: args.depends_on,
          obsidianDir: config.obsidianDir,
          labels,
          agentId: auth.agentId,
          goal: args.goal,
          constraints: args.constraints,
          acceptance: args.acceptance,
          next: args.next,
          note: args.note,
          requestId: args.request_id,
          nowIso,
          callerModel: args.caller_model,
          callerEffort: args.caller_effort,
          attachmentCallout,
        });
        atomicWriteText(targetPath, markdown);
        try {
          // Give the new card a minimal tasks row so child delegations bind parent_id/depth.
          const parentRow = parentTaskId ? findTaskCard(config.obsidianDir, parentCode ?? parentTaskId, projectRoutingPath, config.stateDir) : null;
          ensureCardTaskRow(
            {
              taskId,
              code: reserved.code,
              path: targetPath,
              project: resolvedProjectName ?? null,
              depth: parentRow ? parentRow.depth + 1 : 1,
              parentTaskId,
              vault: realVault,
            },
            config.projectRoot,
            config.stateDir,
          );
        } catch {
          // Best-effort: delegate() also creates the placeholder lazily.
        }
        try {
          refreshWorkbench(config.projectRoot, config.obsidianDir, config.stateDir);
        } catch {
          // Best-effort workbench refresh.
        }

        return deps.jsonReply({
          action: "created",
          source: "python",
          code: reserved.code,
          task_id: taskId,
          title: sanitizedTitle,
          project: resolvedProjectName ?? null,
          card_path: relativePath,
          created_by: auth.agentId,
        });
      }),
    );

    // 2. append_review_note (review / orchestrate)
    server.registerTool(
      "append_review_note",
      {
        description:
          "Append a timestamped review, analysis, or acceptance note to an existing task card without overwriting historical evidence.",
        annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
        inputSchema: {
          ref: z.string().trim().min(1).describe("Task short code, task_id, or relative card path."),
          kind: z.enum(["review", "analysis", "acceptance"]).describe("Category of the appended note."),
          note: z.string().trim().min(1).max(8000).describe("Review, experiment analysis, or acceptance note content."),
          attachment_title: z.string().trim().min(1).max(200).optional().describe("Optional custom title for a collapsible [!ad-attachment]- archive block."),
          attachment_body: z.string().min(1).max(60_000).optional().describe("Optional verbatim content for the [!ad-attachment]- block (preserves indentation and lines without list prefixes)."),
          attachment_lang: z.string().trim().min(1).max(40).optional().describe("Optional fenced code language for attachment_body (e.g. latex, yaml, json, diff)."),
          review_status: z.enum(["pending", "passed", "failed"]).optional().describe("Optional review verdict update."),
          review_round: z.number().int().min(1).max(10_000).optional().describe("Round number when setting passed/failed on a card with run rounds."),
          target_status: z.enum(["completed", "closed"]).optional().describe("Optional terminal status transition (completed | closed), allowed ONLY when review_status === \"passed\"."),
          caller_model: z.string().trim().min(1).max(120).optional().describe("Reviewer model label for the controller round heading; defaults to the client's agent family."),
          caller_effort: z.string().trim().min(1).max(60).optional().describe("Reviewer reasoning effort for the controller round heading; web clients always display Web."),
          request_id: z.string().trim().min(1).optional().describe("Optional idempotency key for safe retries."),
        },
      },
      deps.wrapTool("append_review_note", "review", ({ ref }) => ref, (args) => {
        const attachmentCallout = validateAttachmentArgs(args, defaultLabels);
        if (args.target_status !== undefined && args.review_status !== "passed") {
          throw new Error(
            'Validation error: target_status ("completed" | "closed") is only allowed when review_status === "passed".',
          );
        }
        const card = resolveCardOrMaterialize(config, deps, args.ref);
        if (!card) {
          throw new Error(`Task card not found for reference "${args.ref}".`);
        }
        const isAgentDeck = card.source === "agentdeck" && isAgentDeckTaskInDb(config, card.taskId);
        if (isAgentDeck && card.taskId) {
          const outcome = recordWebNoteInDb(config, {
            taskId: card.taskId,
            requestId: args.request_id,
            agentId: auth.agentId,
            kind: "review",
            reviewStatus: args.review_status,
            reviewRound: args.review_round,
            targetStatus: args.target_status,
            payload: {
              reviewKind: args.kind,
              note: args.note,
              ...(args.attachment_title ? { attachmentTitle: args.attachment_title } : {}),
              ...(args.attachment_body ? { attachmentBody: args.attachment_body } : {}),
              ...(args.attachment_lang ? { attachmentLang: args.attachment_lang } : {}),
              callerModel: args.caller_model,
              callerEffort: args.caller_effort,
              ...(args.target_status ? { targetStatus: args.target_status } : {}),
            },
          });
          if (!outcome.inserted) {
            return deps.jsonReply({
              action: "deduplicated",
              code: card.code,
              task_id: card.taskId,
              card_path: card.relativePath,
              author: auth.agentId,
            });
          }
          syncObsidianTaskNote(card.taskId, config.projectRoot, config.obsidianDir, cardOptions);
          return deps.jsonReply({
            action: "appended",
            source: "agentdeck",
            code: card.code,
            task_id: card.taskId,
            card_path: card.relativePath,
            kind: args.kind,
            author: auth.agentId,
            created_at: outcome.createdAt,
            ...(args.review_status ? { review_status: args.review_status } : {}),
            ...(args.target_status ? { status: args.target_status } : {}),
          });
        }

        return withFileLock(lockDir, card.filePath, () => {
          const raw = readFileSync(card.filePath, "utf8");
          // Pre-write reconciliation: repair a DB row left stale by an earlier failed DB sync.
          const preReconciled = reconcileCardStatusWithDb(config, card.taskId, raw);
          if (args.request_id && raw.includes(`<!-- ad:req:${args.request_id} -->`)) {
            return deps.jsonReply({
              action: "deduplicated",
              code: card.code,
              task_id: card.taskId,
              card_path: card.relativePath,
              author: auth.agentId,
              ...(preReconciled ? { db_reconciled: true } : {}),
            });
          }
          const { frontmatter, body: origBody } = splitFrontmatterAndBody(raw);
          if (args.review_status && (args.review_status === "passed" || args.review_status === "failed")) {
            const roundInfo = getPythonCardLatestRound(config, card.taskId, origBody);
            if (roundInfo.hasRuns && roundInfo.latestRound > 0) {
              if (args.review_round === undefined) {
                throw new Error("review_round is required when setting review_status passed/failed on a card with run rounds.");
              }
              if (args.review_round !== roundInfo.latestRound) {
                throw new Error(`review_round ${args.review_round} does not match latest round ${roundInfo.latestRound}.`);
              }
              if (roundInfo.latestRunState && roundInfo.latestRunState !== "completed") {
                throw new Error(`Latest round ${roundInfo.latestRound} is in state "${roundInfo.latestRunState}", not completed.`);
              }
            }
            frontmatter.review_status = args.review_status;
            if (args.review_round !== undefined) {
              frontmatter.review_round = args.review_round;
            }
          } else if (args.review_status === "pending") {
            frontmatter.review_status = "pending";
          }

          if (args.target_status) {
            frontmatter.status = args.target_status;
            delete frontmatter.handoff_pending;
          }

          const nowIso = new Date().toISOString();
          const reqTag = args.request_id ? `<!-- ad:req:${args.request_id} -->\n` : "";
          const verdictSuffix = args.review_status ? `\n\n- **复核结论**：\`${args.review_status}\`` : "";
          const noteBody = formatBulletedSummary(args.note) || `- ${args.note}`;
          const entry = reqTag + callerProgressEntry({
            author: auth.agentId,
            callerModel: args.caller_model,
            callerEffort: args.caller_effort,
            timestamp: formatLocalTimestamp(nowIso),
            body: `${noteBody}${verdictSuffix}`,
            attachmentCallout: validateAttachmentArgs(args, cardLabels(origBody, defaultLabels)),
          }, cardLabels(origBody, defaultLabels));
          frontmatter.updated_by = auth.agentId;
          frontmatter.updated_at = nowIso;
          let updatedBody = refreshCardMetaRow(
            refreshPythonStatusBlock(prependInteractionEntry(origBody, entry), frontmatter),
            frontmatter,
          );
          if (args.target_status) {
            const statusText = args.target_status === "closed" ? "已关闭" : "已完成";
            updatedBody = replaceOrInsertCheckpoint(
              updatedBody,
              "next",
              `> [!ad-next] 下一步\n> - **已结案** · 复核已通过，任务状态已更新为 \`${statusText}\`。`,
            );
          }
          atomicWriteText(card.filePath, rebuildMarkdown(frontmatter, updatedBody));
          try {
            syncCardStatusToDbIfPresent(config, {
              taskId: card.taskId,
              targetStatus: args.target_status,
              updatedAt: nowIso,
            });
          } catch (error) {
            // The card is already written; a retry with the same request_id reconciles the DB
            // (see reconcileCardStatusWithDb) instead of being skipped as a duplicate.
            throw new Error(
              `Card ${card.code ?? card.relativePath} was updated but the SQLite status sync failed: ${error instanceof Error ? error.message : String(error)}. Retry the same request to reconcile.`,
            );
          }
          try {
            refreshWorkbench(config.projectRoot, config.obsidianDir, config.stateDir);
          } catch {
            // Best-effort workbench refresh.
          }

          return deps.jsonReply({
            action: "appended",
            source: card.source ?? "python",
            code: card.code,
            task_id: card.taskId,
            card_path: card.relativePath,
            kind: args.kind,
            author: auth.agentId,
            created_at: nowIso,
            ...(args.review_status ? { review_status: args.review_status } : {}),
            ...(args.target_status ? { status: args.target_status } : {}),
          });
        });
      }),
    );

    // 3. handoff_to_local (review / orchestrate)
    server.registerTool(
      "handoff_to_local",
      {
        description:
          "Record a structured handoff notice for local execution in Deck Core notices and refresh the card's next-steps block without prescribing a specific agent or model.",
        annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
        inputSchema: {
          ref: z.string().trim().min(1).describe("Task short code, task_id, or relative card path."),
          target_agent: z.enum(["antigravity", "codex", "claude", "dsh"]).optional().describe("Optional target local agent; omit for generic local handoff."),
          summary: z.string().trim().min(1).max(4000).describe("Structured handoff summary and instructions."),
          suggested_scope: z.array(z.string().trim().min(1)).max(50).optional().describe("Suggested project-relative scope paths/globs."),
          acceptance: z.array(z.string().trim().min(1)).max(30).optional().describe("Acceptance checklist items for the local agent."),
          caller_model: z.string().trim().min(1).max(120).optional().describe("Caller model label for the controller round heading; defaults to the client's agent family."),
          caller_effort: z.string().trim().min(1).max(60).optional().describe("Caller reasoning effort for the controller round heading; web clients always display Web."),
          request_id: z.string().trim().min(1).optional().describe("Optional idempotency key for safe retries."),
        },
      },
      deps.wrapTool("handoff_to_local", "review", ({ ref }) => ref, (args) => {
        const substantialSummary = args.summary.replace(/\s+/g, " ").trim();
        if (substantialSummary.length < 10) {
          throw new Error("summary must be at least 10 substantial characters for handoff_to_local.");
        }
        for (const path of args.suggested_scope ?? []) {
          try {
            normalizeScope([path], config.projectRoot);
          } catch (error) {
            throw new Error("Invalid suggested_scope " + JSON.stringify(path) + ": " + (error as Error).message);
          }
        }
        const card = resolveCardOrMaterialize(config, deps, args.ref);
        if (!card) {
          throw new Error(`Task card not found for reference "${args.ref}".`);
        }
        if (card.status && CLOSED_STATUSES.has(card.status.toLowerCase())) {
          throw new Error(`Card "${card.code ?? card.relativePath}" is ${card.status}; reopen or create a new card before handing off.`);
        }
        const existingCardRaw = existsSync(card.filePath) ? readFileSync(card.filePath, "utf8") : "";
        const acceptanceMatch = /<!--\s*ad:acceptance\s*-->([\s\S]*?)<!--\s*\/ad:acceptance\s*-->/.exec(existingCardRaw);
        const acceptanceBody = acceptanceMatch?.[1]?.replace(/\s+/g, " ").trim() ?? "";
        const hasExistingAcceptance =
          (acceptanceBody.length > 0 && !/^(?:待补充|暂无|无|—|-)$/.test(acceptanceBody)) ||
          /\[!ad-acceptance\]/i.test(existingCardRaw);
        const warnings: string[] = [];
        if (!hasExistingAcceptance && (!args.acceptance || args.acceptance.length === 0)) {
          warnings.push("Target card lacks ad:acceptance and no acceptance checklist was provided in handoff_to_local.");
        }

        const labels = cardLabels(existingCardRaw, defaultLabels);
        const dbTaskId = card.source === "agentdeck" && isAgentDeckTaskInDb(config, card.taskId) ? card.taskId : undefined;
        const fingerprint = createHash("sha256").update(JSON.stringify([
          args.target_agent, args.summary, args.suggested_scope, args.acceptance, args.caller_model, args.caller_effort,
        ])).digest("hex");
        const requestKey = args.request_id
          ? createHash("sha256").update(JSON.stringify([auth.agentId, args.request_id, card.taskId ?? card.relativePath])).digest("hex")
          : undefined;

        return withFileLock(lockDir, card.filePath, () => {
          const raw = readFileSync(card.filePath, "utf8");
          const { frontmatter, body: originalBody } = splitFrontmatterAndBody(raw);
          const noticeDb = openDatabase(config.projectRoot, config.stateDir);
          let noticeId: number;
          let createdAt: string;
          let deduplicated = false;
          const formatNext = (at: string): string => {
            const local = labels.callouts;
            const namedAgent = args.target_agent ? "`" + args.target_agent + "`" : local.localAgent;
            const agent = args.target_agent && labels === deckLabels.zh ? " " + namedAgent + " " : namedAgent;
            const link = "[[#" + formatLocalTimestamp(at) + "|" + local.handoffLink + "]]";
            return "- " + local.handoffWaiting.replace("{agent}", () => agent).replace("{link}", () => link);
          };

          try {
            noticeDb.exec("BEGIN IMMEDIATE");
            const existing = requestKey ? noticeDb.prepare(
              "SELECT id, created_at, message FROM notices WHERE kind = 'web_handoff' AND json_valid(message) " +
              "AND json_extract(message, '$.requestKey') = ?",
            ).get(requestKey) as { id: number; created_at: string; message: string } | undefined : undefined;
            if (existing && JSON.parse(existing.message).fingerprint !== fingerprint) {
              throw new Error("request_id already exists with different handoff arguments.");
            }
            const legacy = !existing && args.request_id ? noticeDb.prepare(
              "SELECT id, created_at, message FROM notices WHERE kind = 'web_handoff' AND json_valid(message) " +
              "AND json_extract(message, '$.requestId') = ? AND json_extract(message, '$.from') = ? " +
              "AND ((? IS NOT NULL AND json_extract(message, '$.taskId') = ?) OR json_extract(message, '$.cardPath') = ?)",
            ).get(args.request_id, auth.agentId, card.taskId ?? null, card.taskId ?? null, card.relativePath) as
              { id: number; created_at: string; message: string } | undefined : undefined;
            const prior = existing ?? legacy;
            const noteKey = requestKey ? "handoff:" + requestKey : null;
            const existingNote = dbTaskId && args.request_id ? noticeDb.prepare(
              "SELECT id, kind, created_at FROM task_web_notes WHERE task_id = ? AND request_id IN (?, ?) ORDER BY id DESC LIMIT 1",
            ).get(dbTaskId, noteKey, args.request_id) as { id: number; kind: string; created_at: string } | undefined : undefined;
            if (existingNote && existingNote.kind !== "handoff") throw new Error("request_id already belongs to another card operation.");
            createdAt = prior?.created_at ?? existingNote?.created_at ?? new Date().toISOString();
            deduplicated = Boolean(prior || existingNote);
            if (prior) noticeId = prior.id;
            else {
              const payload = {
                from: auth.agentId, targetAgent: args.target_agent, taskId: card.taskId,
                cardCode: card.code, cardPath: card.relativePath, summary: args.summary,
                suggestedScope: args.suggested_scope ?? [], acceptance: args.acceptance ?? [],
                requestId: args.request_id, requestKey, fingerprint,
              };
              noticeId = Number(noticeDb.prepare(
                "INSERT INTO notices (recipient_agent, task_id, kind, message, created_at) VALUES (?, ?, 'web_handoff', ?, ?)",
              ).run(args.target_agent ?? null, dbTaskId ?? null, JSON.stringify(payload), createdAt).lastInsertRowid);
            }
            if (dbTaskId && !existingNote) {
              const payload = { targetAgent: args.target_agent, summary: args.summary, next: formatNext(createdAt),
                suggestedScope: args.suggested_scope, acceptance: args.acceptance?.join("\n"),
                callerModel: args.caller_model, callerEffort: args.caller_effort };
              noticeDb.prepare(
                "INSERT INTO task_web_notes (task_id, request_id, agent_id, kind, content, created_at) VALUES (?, ?, ?, 'handoff', ?, ?)",
              ).run(dbTaskId, noteKey, auth.agentId, JSON.stringify(payload), createdAt);
              noticeDb.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(createdAt, dbTaskId);
            }
            noticeDb.exec("COMMIT");
          } finally {
            noticeDb.close();
          }

          if (dbTaskId) {
            // Both records are committed together; a retry can rebuild a failed mirror.
            syncObsidianTaskNote(dbTaskId, config.projectRoot, config.obsidianDir, cardOptions);
          } else {
            const marker = requestKey ? "<!-- ad:req:" + requestKey + " -->" : "";
            const oldMarker = args.request_id ? "<!-- ad:req:" + args.request_id + " -->" : "";
            if (!marker || (!raw.includes(marker) && !raw.includes(oldMarker))) {
              const timestamp = formatLocalTimestamp(createdAt);
              let body = replaceOrInsertCheckpoint(originalBody, "next", formatCallout("next", labels.next, formatNext(createdAt)));
              const dispatchBody = formatHandoffNextBlock({
                targetAgent: args.target_agent, fromAgent: auth.agentId, summary: args.summary,
                suggestedScope: args.suggested_scope, acceptance: args.acceptance, forDispatchCallout: true,
              }, labels);
              body = mergeOrPrependWebHandoff(body, {
                author: auth.agentId, callerModel: args.caller_model, callerEffort: args.caller_effort,
                timestamp, summaryLine: summarizeHandoffProse(args.summary), targetAgent: args.target_agent,
                dispatchBody, reqTag: marker ? marker + "\n" : undefined,
              }, labels);
              frontmatter.handoff_pending = true;
              frontmatter.updated_by = auth.agentId;
              frontmatter.updated_at = createdAt;
              atomicWriteText(card.filePath, rebuildMarkdown(frontmatter, refreshCardMetaRow(body, frontmatter)));
            }
          }
          try {
            refreshWorkbench(config.projectRoot, config.obsidianDir, config.stateDir);
          } catch {
            // The persisted notice and card are authoritative.
          }
          return deps.jsonReply({
            action: deduplicated ? "deduplicated" : "handed_off", notice_id: noticeId,
            source: dbTaskId ? "agentdeck" : card.source ?? "python",
            code: card.code, task_id: card.taskId, card_path: card.relativePath,
            ...(args.target_agent ? { target_agent: args.target_agent } : {}),
            from_agent: auth.agentId, ...(warnings.length ? { warnings } : {}),
          });
        });
      }),
    );

  }

  if (scopeAllowsMode([auth.effectiveMode], "orchestrate")) {
    // 4a. delegate_task (orchestrate only; only headless execution agents)
    server.registerTool(
      "delegate_task",
      {
        description:
          "Delegate a task to a headless local execution worker (codex, claude, or dsh) with usage guards, workspace whitelist, and narrow scope enforcement. Handing off to interactive Antigravity must use handoff_to_local.",
        annotations: WRITE_ANNOTATIONS,
        inputSchema: {
          agent: z.enum(["codex", "claude", "dsh"]).describe("Headless local worker agent (antigravity uses handoff_to_local)."),
          task: z.string().trim().min(1).max(16_000).describe("Work prompt for the delegated agent."),
          workspace: z.string().trim().min(1).describe("Registered project workspace name/alias or whitelisted root path."),
          title: z.string().trim().min(1).optional().describe("Short task title for the Obsidian task card."),
          parent: z.string().trim().min(1).optional().describe("Optional parent card code or Deck Core task_id."),
          code: z.string().trim().min(1).optional().describe("Optional explicit project card code (e.g. ad-ex.1)."),
          permission: z.enum(["read-only", "workspace-write"]).optional().describe('Permission mode (default: "read-only").'),
          scope: z.array(z.string().trim().min(1)).max(50).optional().describe("Required narrow project-relative scope when permission is workspace-write."),
          tier: z.enum(["fast", "balanced", "strong", "auto", "default"]).optional().describe("Optional model tier."),
          model: z.string().trim().min(1).optional().describe("Optional exact model ID configured for the target agent."),
          budget_tokens: z.number().int().min(1).max(50_000_000).optional().describe("Optional fresh token budget."),
          override_allowance: z.boolean().optional().describe("Explicitly override usage guard with human authorization reason."),
          allowance_override_reason: z.string().trim().min(1).optional().describe("Recorded human authorization reason when override_allowance is true."),
          caller_model: z.string().trim().min(1).max(120).optional().describe("Controller model label for the round heading; omitted for Web callers."),
          caller_effort: z.string().trim().min(1).max(60).optional().describe("Controller reasoning effort for the round heading; omitted for Web callers."),
          no_card: z.boolean().optional().describe("Skip creating an independent Obsidian card (defaults to true when parent is supplied)."),
          standalone_card: z.boolean().optional().describe("Explicitly create a separate .1/.2 child card when parent is supplied."),
          rework_of: z.string().trim().min(1).optional().describe("Optional prior task ID or short code that this delegation is reworking."),
          request_id: z.string().trim().min(1).optional().describe("Optional idempotency key."),
        },
      },
      deps.wrapTool("delegate_task", "orchestrate", ({ parent, code }) => parent ?? code, (args) => {
        if (args.no_card && (args.standalone_card || args.code)) {
          throw new Error("no_card cannot be combined with standalone_card or code.");
        }
        if (isVirtualDocsWorkspace(args.workspace)) {
          throw new Error(
            'Workspace "AgentDeck-Docs" is a read-only virtual docs workspace and cannot be used with delegate_task.',
          );
        }
        const { workspace: reg, realRoot } = resolveAllowedWorkspace(args.workspace, workspaceOpts);
        const permission = args.permission ?? "read-only";
        if (permission === "workspace-write" && (!args.scope || args.scope.length === 0)) {
          throw new Error('Remote delegate_task requires a non-empty narrow "scope" when permission is "workspace-write".');
        }

        const requestId = args.request_id;
        const key = requestId ? "delegate:" + createHash("sha256").update(JSON.stringify([auth.agentId, requestId])).digest("hex") : undefined;
        const fingerprint = createHash("sha256").update(JSON.stringify(Object.entries(args)
          .filter(([name]) => name !== "request_id").sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
        const issue = () => {
          if (key) {
            const db = openDatabase(config.projectRoot, config.stateDir);
            try {
              const prev = db
                .prepare("SELECT task_id, content FROM task_web_notes WHERE agent_id = ? AND request_id IN (?, ?) AND kind = 'plan' LIMIT 1")
                .get(auth.agentId, key, "delegate:" + requestId) as { task_id: string; content: string } | undefined;
              if (prev) {
                const saved = JSON.parse(prev.content).fingerprint;
                if (saved && saved !== fingerprint) throw new Error("request_id already exists with different delegation arguments.");
                const existing = getTask(prev.task_id, config.projectRoot, config.stateDir, config.obsidianDir);
                return deps.jsonReply({
                  action: "deduplicated",
                  task_id: existing.id,
                  code: existing.code,
                  agent: existing.agent,
                  status: existing.status,
                  caller_agent: existing.callerAgent,
                });
              }
            } finally {
              db.close();
            }
          }

          const registry = loadAgentRegistry(process.env.AGENTDECK_AGENTS_CONFIG, config.projectRoot, config.stateDir);
          const adapter = getAgentAdapter(args.agent, registry);
          const resolvedProjectName = resolveProjectNameForWorkspace(
            realRoot,
            reg.name,
            projectRoutingPath,
            config.projectRoot,
          );
          const quota = checkQuota(args.agent, adapter.usage, config.projectRoot, config.stateDir);
          if (quota.state === "handoff" && !(args.override_allowance && (quota.lowest?.remainingPercent ?? 0) > 0)) {
            throw new Error("Quota guard blocked delegation to " + args.agent + ": " + quota.reason);
          }

          const callerIdentity = resolveCallerIdentity(auth.agentId, args.caller_model, args.caller_effort);
          const delegated = delegateTask({
            agent: args.agent,
            prompt: args.task,
            projectRoot: config.projectRoot,
            sourceRoot: realRoot,
            callerAgent: auth.agentId,
            projectName: resolvedProjectName,
            title: args.title ? sanitizeCardTitle(args.title) : undefined,
            parent: args.parent,
            code: args.code?.trim().toLowerCase(),
            permission,
            scope: args.scope,
            budgetTokens: args.budget_tokens,
            tier: args.tier,
            model: args.model,
            noCard: args.no_card,
            requireScope: true,
            ...(key ? { request: { key, fingerprint, callerModel: callerIdentity.model, callerEffort: callerIdentity.effort } } : {}),
            standaloneCard: args.standalone_card,
            reworkOf: args.rework_of,
            overrideAllowance: args.override_allowance,
            allowanceOverrideReason: args.allowance_override_reason,
            env: {
              AGENTDECK_OBSIDIAN_DIR: config.obsidianDir,
              ...(config.stateDir ? { AGENTDECK_STATE_DIR: config.stateDir } : {}),
              ...(projectRoutingPath ? { AGENTDECK_PROJECT_ROUTING: projectRoutingPath } : {}),
            },
          });

          if (!key) recordWebNoteInDb(config, {
            taskId: delegated.id,
            agentId: auth.agentId,
            kind: "plan",
            payload: {
              delegation: true,
              callerModel: callerIdentity.model,
              callerEffort: callerIdentity.effort,
              note: `Delegated to ${delegated.agent} (${describeScope(delegated.scope)})`,
            },
          });
          if (!key && !delegated.noCard) {
            try {
              // Re-render so the merged H2+H3 round carries the caller model/effort.
              syncObsidianTaskNote(delegated.id, config.projectRoot, config.obsidianDir, cardOptions);
            } catch {
              // Non-fatal mirror refresh error.
            }
          }

          return deps.jsonReply({
            action: "delegated",
            task_id: delegated.id,
            code: delegated.code ?? null,
            agent: delegated.agent,
            model: delegated.modelOverride ?? null,
            ...(delegated.effort ? { effort: delegated.effort } : {}),
            status: delegated.status,
            caller_agent: delegated.callerAgent,
            workspace: reg.name,
            permission: delegated.permission,
            scope: delegated.scope ?? null,
            ...(delegated.duplicateWarnings?.length ? { duplicate_warnings: delegated.duplicateWarnings } : {}),
          });
        };
        return key
          ? withFileLock(lockDir, "delegate:" + key, issue)
          : issue();
      }),
    );

    // 4b. stage_command (orchestrate only; never executes commands)
    server.registerTool(
      "stage_command",
      {
        description:
          "Stage a command on an existing Deck Core task for local operator submission without executing it.",
        annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
        inputSchema: {
          task_ref: z.string().trim().min(1).describe("Deck Core task_id, short code, or mirror card path."),
          command: z.string().trim().min(1).max(8000).describe("Exact command text to stage (not executed)."),
          purpose: z.string().trim().min(1).max(500).describe("Why this command is staged."),
          cwd: z.string().trim().min(1).optional().describe("Optional registered workspace or relative path inside task workspace."),
          prerequisites: z.array(z.string().trim().min(1)).max(20).optional().describe("Prerequisites before running."),
          request_id: z.string().trim().min(1).optional().describe("Idempotency key for safe retries."),
        },
      },
      deps.wrapTool("stage_command", "orchestrate", ({ task_ref }) => task_ref, (args) => {
        const task = getTask(args.task_ref, config.projectRoot, config.stateDir, config.obsidianDir);
        let resolvedCwd = task.sourceRoot ?? config.projectRoot;
        if (args.cwd) {
          if (isVirtualDocsWorkspace(args.cwd)) {
            throw new Error(
              'Workspace "AgentDeck-Docs" is a read-only virtual docs workspace and cannot be used as stage_command cwd.',
            );
          }
          try {
            resolvedCwd = resolveAllowedWorkspace(args.cwd, workspaceOpts).realRoot;
          } catch {
            const baseRoot = task.sourceRoot ? realpathSync(task.sourceRoot) : realpathSync(config.projectRoot);
            resolvedCwd = resolveSafePathInRoot(baseRoot, args.cwd, { checkSensitive: true, expect: "directory" }).realTarget;
          }
        }
        const staged = stageCommand(
          {
            taskId: task.id,
            requestId: args.request_id,
            command: args.command,
            cwd: resolvedCwd,
            purpose: args.purpose,
            prerequisites: args.prerequisites,
          },
          config.projectRoot,
        );
        let syncedPath: string | undefined;
        try {
          syncedPath = syncObsidianTaskNote(task.id, config.projectRoot, config.obsidianDir, cardOptions);
        } catch {
          // Non-fatal mirror refresh error.
        }
        const code = task.code
          ?? (syncedPath ? basename(syncedPath, ".md").split("_")[0] : undefined)
          ?? deps.resolveCard(task.id)?.code
          ?? null;
        return deps.jsonReply({
          action: "staged",
          staged_id: staged.id,
          task_id: staged.taskId,
          code,
          status: staged.status,
          revision: staged.revision,
          cwd: normalizePathSlashes(staged.cwd),
          staged_by: auth.agentId,
        });
      }),
    );
  }
}
