import { findVaultCard, listVaultCards } from "./card-policy.js";
import { canonicalCardStatus, isCoordinatorCardKind, lifecycle } from "./status-contract.js";
import { cardCodePattern, codeFromCardPath, loadCardPolicy } from "./card-policy.js";
import { cardFolders, deckLabels, resolveDeckLang, resolveInboxFolder, type DeckLabels } from "./i18n.js";
import { archiveEntry, expandArchive, paginateArchive } from "./history.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { readStagedCommands, type StagedCommandRecord } from "./commands.js";
import { candidateProject, loadProjectRoutes } from "./task-routing.js";
import { getAgentDeckPaths, openDatabase } from "./database.js";
import { findTaskCard, reserveTaskCode, resolveTaskId } from "./task-codes.js";
import { getAgentAdapter } from "../adapters/adapter.js";
import { modelForTier } from "./tiers.js";
import { refreshWorkbench } from "./workbench.js";

export const relationLabels: Record<string, string> = deckLabels.zh.relationLabels;
const frontmatterPreservedRelations = new Set(["parent", "merged_task_ids"]);
type TaskRelations = Record<string, string[]>;

export function relationLink(value: string, vault: string): string | undefined {
  let reference = value.trim();
  let wrapped = false;
  while (reference.startsWith("[[") && reference.endsWith("]]")) {
    reference = reference.slice(2, -2);
    wrapped = true;
  }
  if (wrapped) reference = reference.split(/[|#]/, 1)[0]!.trim();
  reference = reference.replace(/\.md$/i, "");
  if (!reference) return undefined;
  const target = findTaskCard(vault, reference)?.path;
  return "[[" + (target ? basename(target, ".md") : reference) + "]]";
}

export function relationsSection(relations: TaskRelations, vault: string, labels = deckLabels[resolveDeckLang({ vaultRoot: vault })]): string {
  const entries = Object.entries(relations).map(([key, values]) => ({
    key,
    label: (labels.relationLabels as Record<string, string>)[key],
    links: [...new Set(values.map(value => relationLink(value, vault)).filter((value): value is string => Boolean(value)))],
  })).filter(entry => Boolean(entry.label) && entry.links.length > 0);
  const totalLinks = entries.reduce((sum, entry) => sum + entry.links.length, 0);
  const chinese = labels === deckLabels.zh;
  const heading = "**" + labels.callouts.relations + "**" + (chinese ? "：" : ": ");
  let body = heading + (chinese ? "无" : "None");
  if (totalLinks === 1) {
    const only = entries[0]!;
    body = `${heading}${only.label} ${only.links[0]!}`;
  } else if (totalLinks > 1) {
    body = entries.map(entry => `- **${entry.label}**${chinese ? "：" : ": "}${entry.links.join(chinese ? "、" : ", ")}`).join("\n");
  }
  return `<!-- ad:relations -->\n${body}\n<!-- /ad:relations -->`;
}

export function renderRelationsFromFrontmatter(
  fields: Record<string, unknown>,
  vault: string,
  selfTaskId?: string,
): string {
  const relations: TaskRelations = {};
  for (const key of Object.keys(relationLabels)) {
    const value = fields[key];
    const values = Array.isArray(value) ? value : [value];
    const filtered = values.filter((entry): entry is string => {
      if (typeof entry !== "string" || !entry.trim()) return false;
      if (key === "merged_task_ids" && selfTaskId && entry.trim() === selfTaskId) return false;
      return true;
    });
    if (filtered.length) relations[key] = filtered;
  }
  return relationsSection(relations, vault);
}

interface TaskNoteRow {
  id: string;
  project_name: string | null;
  changed_files_json: string | null;
  permission: string | null;
  title: string | null;
  status: string;
  agent: string;
  model_tier: string | null;
  model_override: string | null;
  observed_model: string | null;
  effort?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  source_root: string | null;
  worktree_path: string | null;
  session_id: string | null;
  caller_agent: string | null;
  prompt: string;
  result: string | null;
  error: string | null;
  log_path: string;
  launch_token?: string | null;
  mirror_path: string | null;
  no_card?: number | null;
  anchor_json?: string | null;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").replace(/\s+/g, " ").trim();
  const segment = [...cleaned].slice(0, 50).join("").replace(/^[. ]+|[. ]+$/g, "") || fallback;
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment) ? "_" + segment : segment;
}

function taskTitle(task: TaskNoteRow): string {
  return task.title?.trim() || task.prompt.split(/\r?\n/).find((line) => line.trim())?.trim() || "任务";
}

type NoteMetadata = Partial<Record<string, string | number | boolean | string[]>> & { reviewer_agent?: string };

function tableCell(value: string | undefined): string {
  return value?.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, " ") ?? "";
}

/** Shift embedded Markdown headings down so they never outrank section H2s. */
export function demoteHeadings(markdown: string, minLevel = 3): string {
  const lines = markdown.split(/\r?\n/);
  let fence: { char: string; length: number } | undefined;
  let smallest = Infinity;
  const parsed = lines.map((line) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!.trim();
      if (!fence) fence = { char: marker[0]!, length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length && rest === "") fence = undefined;
      return { line, heading: undefined };
    }
    if (fence) return { line, heading: undefined };
    const headingMatch = /^(#{1,6})(\s+.*)$/.exec(line);
    if (!headingMatch) return { line, heading: undefined };
    const level = headingMatch[1]!.length;
    if (level < smallest) smallest = level;
    return { line, heading: { level, rest: headingMatch[2]! } };
  });
  const shift = smallest < minLevel ? minLevel - smallest : 0;
  if (shift === 0) return markdown;
  return parsed
    .map(({ line, heading }) =>
      heading ? `${"#".repeat(Math.min(6, heading.level + shift))}${heading.rest}` : line,
    )
    .join("\n");
}

/** Read details and timeline rounds independently, ignoring headings inside code fences. */
export function splitCardSummarySections(body: string): { rounds: string[]; details: string[] } {
  const rounds: string[] = [];
  const details: string[] = [];
  let inTimeline = false;
  let section: { target: string[]; lines: string[] } | undefined;
  let fence: string | undefined;
  const saveSection = () => {
    if (!section) return;
    section.target.push(section.lines.join("\n").trimEnd().replace(/\n\s*---$/, "").trimEnd());
    section = undefined;
  };

  for (const line of body.split("\n")) {
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    } else if (!fence) {
      if (line.trim() === "<!-- ad:interactions -->") {
        saveSection();
        inTimeline = true;
        continue;
      }
      if (/^# +/.test(line)) {
        saveSection();
        inTimeline = false;
        if (/^# +(?:补充细节|Details)(?:[\s（(：:]|$)/.test(line)) section = { target: details, lines: [] };
      } else if (inTimeline && /^## +/.test(line)) {
        saveSection();
        section = { target: rounds, lines: [] };
      }
    }
    section?.lines.push(line);
  }
  saveSection();
  return { rounds, details };
}

export function callout(kind: string, title: string, body: string, collapsed = false): string {
  const quoted = body.split(/\r?\n/).map((line) => line ? "> " + line : ">");
  return [`> [!ad-${kind}]${collapsed ? "-" : ""} ${title}`, ...quoted].join("\n");
}

/** Format a custom-titled collapsible `[!ad-attachment]-` archive block verbatim without list-prefix corruption. */
/** Format a custom-titled collapsible `[!ad-attachment]-` archive block; omit fencing for markdown. */
export function formatAttachmentCallout(title: string | undefined, body: string, lang?: string, labels = deckLabels[resolveDeckLang()]): string {
  const cleanTitle = (title ?? "").replace(/[\r\n]+/g, " ").trim() || labels.callouts.attachment;
  const normalizedBody = body.replaceAll("\r\n", "\n").replace(/^\n+|\n+$/g, "");
  if (!normalizedBody.trim()) {
    throw new Error("attachment_body must not be blank.");
  }
  const cleanLang = (lang ?? "").trim();
  if (cleanLang && /[`\s]/.test(cleanLang)) {
    throw new Error("attachment_lang must not contain whitespace or backticks.");
  }
  let inner = normalizedBody;
  if (cleanLang && !/^(?:md|markdown)$/i.test(cleanLang)) {
    let maxRun = 0;
    for (const match of normalizedBody.matchAll(/`+/g)) {
      if (match[0].length > maxRun) maxRun = match[0].length;
    }
    const fence = "`".repeat(Math.max(3, maxRun + 1));
    inner = `${fence}${cleanLang}\n${normalizedBody}\n${fence}`;
  }
  return callout("attachment", cleanTitle, inner, true);
}

/** Format a collapsible `[!ad-handoff]-` key handoff appendix in normal Markdown. */
export function formatHandoffAppendixCallout(title: string | undefined, body: string, labels = deckLabels[resolveDeckLang()]): string {
  const cleanTitle = (title ?? "").replace(/[\r\n]+/g, " ").trim() || labels.callouts.handoffAppendix;
  const normalizedBody = body.replaceAll("\r\n", "\n").replace(/^\n+|\n+$/g, "");
  if (!normalizedBody.trim()) {
    throw new Error("handoff_body must not be blank.");
  }
  return callout("handoff", cleanTitle, demoteHeadings(normalizedBody, 4), true);
}

const PROTECTED_INLINE_PATTERN =
  /(`+[^`]+`+|\[\[[^\]]+\]\]|\[[^\]]+\]\([^\n)]+\)|https?:\/\/[^\s<>)\]]+|&[A-Za-z0-9#]+;|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)|（(?!\d+）)(?:[^（）\n]|\([^()\n]*\))*）|\((?!\d+\))(?:[^()\n]|\([^()\n]*\))*\))/g;
const REDUNDANT_ITEM_PREFIX = /^(?:[-*+]\s+|(?:\(\d+\)|（\d+）|\d+[)）、])\s*|\d+\.\s+)/;
const LIST_ITEM_LINE_PATTERN = /^([ \t]*)[-*+]\s+\S/;

export function formatLocalTimestamp(value: string | Date = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const WEB_AGENT_NAME = /^[a-z0-9]+-web(?:[:@_-].*)?$/i;

export function isWebAgentName(value: string): boolean {
  return WEB_AGENT_NAME.test(value.trim());
}

/** Resolve the concrete AI behind a Web caller: OAuth client id first, then caller_model keywords. */
export function resolveWebAiLabel(agent?: string | null, callerModel?: string | null): string | undefined {
  const byClient = /^(gemini|chatgpt|openai|claude)-web(?:[:@_-].*)?$/i.exec((agent ?? "").trim());
  if (byClient) {
    const key = byClient[1].toLowerCase();
    return key === "gemini" ? "Gemini" : key === "claude" ? "Claude" : "ChatGPT";
  }
  const model = (callerModel ?? "").toLowerCase();
  if (/gemini/.test(model)) return "Gemini";
  if (/chatgpt|gpt|openai/.test(model)) return "ChatGPT";
  if (/claude/.test(model)) return "Claude";
  return undefined;
}

const UNKNOWN_PROGRESS_TOKENS = new Set(["未知", "默认", "unknown", "default"]);

function cleanProgressToken(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || UNKNOWN_PROGRESS_TOKENS.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

/** Web callers normalize to "Web" and omit model/effort; local callers omit unknown tokens. */
export function resolveCallerIdentity(
  agent: string,
  callerModel?: string | null,
  callerEffort?: string | null,
): { model?: string; effort?: string } {
  if (isWebAgentName(agent)) {
    const model = cleanProgressToken(callerModel);
    return model ? { model } : {};
  }
  return {
    ...(cleanProgressToken(callerModel) ? { model: cleanProgressToken(callerModel) } : {}),
    ...(cleanProgressToken(callerEffort) ? { effort: cleanProgressToken(callerEffort) } : {}),
  };
}

/**
 * Render one pure-timestamp progress H2 (`## YYYY-MM-DD HH:mm:ss`).
 */
export function formatProgressHeading(input: {
  controller?: string;
  controllerModel?: string | null;
  controllerEffort?: string | null;
  timestamp: string;
  subAgent?: string | null;
  subModel?: string | null;
  subEffort?: string | null;
  targetOnly?: boolean;
}): string {
  return `## ${input.timestamp}`;
}

export function formatModelTokenLine(
  agent: string,
  model?: string | null,
  effort?: string | null,
  statusSuffix?: string | null,
): string {
  const raw = agent.trim() || "主控";
  if (isWebAgentName(raw) || /^web$/i.test(raw)) {
    const label = resolveWebAiLabel(raw, model);
    return label ? `\`Web\` · \`${label}\`` : "`Web`";
  }
  const tokens = [
    raw,
    cleanProgressToken(model),
    cleanProgressToken(effort),
    statusSuffix?.trim() || undefined,
  ].filter((part): part is string => Boolean(part));
  return tokens.map((token) => `\`${token}\``).join(" · ");
}

export function formatModelCallout(input: {
  controller: string;
  controllerModel?: string | null;
  controllerEffort?: string | null;
  subAgents?: Array<{
    agent: string;
    model?: string | null;
    effort?: string | null;
    statusSuffix?: string | null;
  }>;
}, labels = deckLabels[resolveDeckLang()]): string {
  const sep = labels === deckLabels.en ? ": " : "：";
  if (!input.subAgents?.length) {
    return callout(
      "model",
      labels.callouts.model,
      formatModelTokenLine(input.controller, input.controllerModel, input.controllerEffort),
    );
  }
  const lines = [
    `- **${labels.callouts.controller}**${sep}${formatModelTokenLine(input.controller, input.controllerModel, input.controllerEffort)}`,
    ...input.subAgents.map(
      (sub, index) =>
        `- **Subagent ${index + 1}**：${formatModelTokenLine(sub.agent, sub.model, sub.effort, sub.statusSuffix)}`,
    ),
  ];
  return callout("model", labels.callouts.teamModel, lines.join("\n"));
}

/** Short local stamp used by the Python-compatible ad:meta 更新 row. */
export function formatCardMetaStamp(value: string | Date | undefined | null): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value)
    && !/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value.trim())) {
    return value.slice(5, 16);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value.slice(0, 16).replace("T", " ") : "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}

export function splitProtectedItems(raw: string | string[]): {
  overview?: string;
  items: string[];
  isSingleLine: boolean;
} {
  const inputs = Array.isArray(raw) ? raw : [raw];
  const rawPieces: string[] = [];
  for (const entry of inputs) {
    const text = (entry ?? "").replaceAll("\r\n", "\n").trim();
    if (!text) continue;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:\||>|#|```|~~~)/.test(line)) {
        rawPieces.push(line);
        continue;
      }
      const listMatch = LIST_ITEM_LINE_PATTERN.exec(rawLine);
      if (listMatch) {
        const indent = (listMatch[1] ?? "").length >= 2 ? "  " : "";
        rawPieces.push(indent ? `${indent}- ${line.replace(/^[-*+]\s+/, "")}` : line);
        continue;
      }
      const chunks = line.split(PROTECTED_INLINE_PATTERN);
      const rebuilt: string[] = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i] ?? "";
        if (i % 2 === 0) {
          rebuilt.push(
            chunk
              .replace(/[；;]/g, "\n")
              .replace(/([\s：:])(?=(?:\(\d+\)|（\d+）|\d+[)）]))/g, "$1\n")
              .replace(/([\u4e00-\u9fff])(?=(?:\(\d+\)|（\d+）))/g, "$1\n")
              .replace(/(^|[\s。！？!?：:])(?=\d+\.\s+)/g, "$1\n"),
          );
        } else {
          rebuilt.push(chunk);
        }
      }
      for (const piece of rebuilt.join("").split("\n")) {
        const trimmed = piece.trim();
        if (trimmed) rawPieces.push(trimmed);
      }
    }
  }
  const cleanPiece = (piece: string) =>
    /^[ \t]+[-*+]\s+/.test(piece) ? piece : piece.replace(REDUNDANT_ITEM_PREFIX, "").trim();
  if (rawPieces.length === 0) return { items: [], isSingleLine: true };
  if (rawPieces.length === 1) {
    const only = rawPieces[0]!;
    if (/^[ \t]+[-*+]\s+/.test(only)) {
      return { items: [only], isSingleLine: false };
    }
    const hasPrefix = REDUNDANT_ITEM_PREFIX.test(only);
    const cleaned = cleanPiece(only);
    return {
      items: cleaned ? [cleaned] : [],
      isSingleLine: !hasPrefix,
    };
  }
  const first = rawPieces[0]!;
  const firstIsItem = REDUNDANT_ITEM_PREFIX.test(first) || /^[ \t]+[-*+]\s+/.test(first);
  const hasExplicitFollower = rawPieces
    .slice(1)
    .some((p) => REDUNDANT_ITEM_PREFIX.test(p) || /^[ \t]+[-*+]\s+/.test(p));
  if (!firstIsItem && (/[：:]$/.test(first) || hasExplicitFollower)) {
    const items = rawPieces.slice(1).map(cleanPiece).filter(Boolean);
    return { overview: first, items, isSingleLine: false };
  }
  return {
    items: rawPieces.map(cleanPiece).filter(Boolean),
    isSingleLine: false,
  };
}

function structuredMarkdown(raw: string | string[]): string | undefined {
  const text = Array.isArray(raw) ? raw.join("\n") : raw;
  if (/[\r\n]/.test(text) && /^(?:[ \t]*(?:`{3,}|~{3,}|[-*+]\s|\d+[.)]\s)|[#>|]|[ \t]{2,}\S)/m.test(text)) {
    return text.trimEnd();
  }
  return undefined;
}

export function formatStructuredProse(raw: string | string[]): string {
  const markdown = structuredMarkdown(raw);
  if (markdown !== undefined) return markdown;
  const { overview, items, isSingleLine } = splitProtectedItems(raw);
  if (!overview && items.length === 0) return "";
  if (!overview && isSingleLine && items.length === 1) {
    return items[0]!;
  }
  const lines: string[] = [];
  if (overview) lines.push(overview);
  for (const item of items) {
    lines.push(/^(?:[ \t]+[-*+]\s+|\||>|#|```|~~~)/.test(item) ? item : `- ${item}`);
  }
  return lines.join("\n");
}

export function formatBulletedSummary(raw: string | string[]): string {
  const markdown = structuredMarkdown(raw);
  if (markdown !== undefined) return markdown;
  const { overview, items } = splitProtectedItems(raw);
  if (!overview && items.length === 0) return "";
  const lines: string[] = [];
  if (overview) lines.push(`- ${overview}`);
  for (const item of items) {
    lines.push(/^(?:[ \t]+[-*+]\s+|\||>|#|```|~~~)/.test(item) ? item : `- ${item}`);
  }
  return lines.join("\n");
}

export function formatGoalCallout(rawGoal: string, title = deckLabels[resolveDeckLang()].callouts.goal): string {
  const stripped = rawGoal
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => !/^>\s*\[!ad-goal\b/i.test(line.trim()))
    .map((line) => line.replace(/^>\s?/, ""))
    .join("\n")
    .trim();
  const body = formatStructuredProse(stripped) || stripped;
  return callout("goal", title, body);
}

export interface StructuredSubAgentPayload {
  id?: string;
  time?: string;
  agent: string;
  model?: string;
  effort?: string;
  statusSuffix?: string;
  outcome?: string;
  summary?: string;
  prompt?: string;
  reply?: string;
  turns?: Array<{
    time?: string;
    instructionKind?: "original" | "followup";
    prompt?: string;
    reply?: string;
    error?: string;
  }>;
  trace?: {
    usage?: string;
    changes?: string;
    boundary?: string;
    handle?: string;
  };
}

export interface StructuredProgressPayload {
  timestamp?: string;
  controller: string;
  controllerModel?: string;
  controllerEffort?: string;
  summary: string | string[];
  dispatch?: {
    summary?: string;
    suggestedScope?: string[];
    acceptance?: string | string[];
  };
  prompt?: string;
  reply?: string;
  attachment?: {
    title?: string;
    body: string;
    lang?: string;
  };
  handoff?: {
    title?: string;
    body: string;
  };
  trace?: StructuredSubAgentPayload["trace"];
  subAgents?: StructuredSubAgentPayload[];
}

export interface CollabActionEntry {
  id?: string;
  time?: string;
  agent: string;
  model?: string;
  effort?: string;
  outcome: string;
  summary: string;
  callouts: string[];
}

function formatClockStamp(value?: string | Date | null): string {
  const ts = formatLocalTimestamp(value || "");
  if (!ts) return "";
  const m = /\b(\d{2}:\d{2}:\d{2})$/.exec(ts);
  return m ? m[1]! : ts;
}

function formatCollabOutcome(status: string | undefined, reply: string | undefined, labels: DeckLabels): string {
  const receipt = parseReceiptHeader(reply);
  const zh = labels === deckLabels.zh;
  if (receipt) {
    const map: Record<ReceiptHeader["status"], string> = zh
      ? { DONE: "已完成", DONE_WITH_FOLLOWUPS: "完成待续", PARTIAL: "部分完成", BLOCKED: "阻塞" }
      : { DONE: "Done", DONE_WITH_FOLLOWUPS: "Done (follow-ups)", PARTIAL: "Partial", BLOCKED: "Blocked" };
    return map[receipt.status];
  }
  const key = (status ?? "").trim().toLowerCase();
  const map: Record<string, string> = zh
    ? {
        completed: "已完成", failed: "失败", blocked: "阻塞", cancelled: "已取消",
        orphaned: "进程失联", running: "执行中", queued: "排队中", paused: "已暂停",
      }
    : {
        completed: "Done", failed: "Failed", blocked: "Blocked", cancelled: "Cancelled",
        orphaned: "Orphaned", running: "Running", queued: "Queued", paused: "Paused",
      };
  return map[key] || (zh ? "已记录" : "Recorded");
}

function cleanCollabSummaryLine(raw: string, fallback: string): string {
  const cleaned = raw
    .replaceAll("\r\n", "\n")
    .replace(/^<div class="ad-receipt"[^>]*>[\s\S]*?<\/div>\s*/i, "")
    .trim();
  const line = roundSummary(cleaned) || cleaned.split(/\n/).map((l) => l.trim()).find(Boolean) || fallback;
  const compact = line.replace(/^[-*]\s+/, "").replace(/\s+/g, " ").trim();
  return compact.length > 140 ? `${compact.slice(0, 139).trimEnd()}…` : compact;
}

export function formatCollaborationCallout(
  entries: CollabActionEntry[],
  labels = deckLabels[resolveDeckLang()],
): string {
  const chunks: string[] = [];
  entries.forEach((entry, index) => {
    const metaTokens = [cleanProgressToken(entry.model), cleanProgressToken(entry.effort)]
      .filter((part): part is string => Boolean(part))
      .map((part) => `\`${part}\``)
      .join(" · ");
    const timePart = entry.time ? `\`${entry.time}\` · ` : "";
    const modelPart = metaTokens ? ` (${metaTokens})` : "";
    const summaryPart = entry.summary ? ` — ${entry.summary}` : "";
    const actionLine = `**${index + 1}.** ${timePart}**${entry.agent}**${modelPart} · ${entry.outcome}${summaryPart}`;
    const bodyParts = [actionLine, ...entry.callouts.filter((item) => item.trim())];
    const joined = bodyParts.join("\n\n");
    chunks.push(entry.id ? `<!-- ad:sub:${entry.id} -->\n${joined}\n<!-- /ad:sub:${entry.id} -->` : joined);
  });
  return callout("collab", labels.callouts.collab, chunks.join("\n\n"), true);
}

/** Filter only generated overview echoes. Keep literal and structured Markdown intact. */
export function progressDelta(body: string, summary: string, next = ""): string {
  const key = (s: string) => s.trim().replace(/^-\s+/, "").replace(/。$/, "");
  const known = new Set([summary, ...next.split(/\r?\n/)].map(key));
  if (known.has(key(body))) return "";
  const lines = body.split(/\r?\n/);
  if (lines.some(row => /^(?:\s+|[>#|]|[-*] (?:~~~|```)|~~~|```)/.test(row))) return body;
  return lines.filter(row => {
    const value = key(row);
    if (!value || known.has(value)) return false;
    known.add(value);
    return true;
  }).join("\n");
}

function renderStructuredTrace(trace: NonNullable<StructuredSubAgentPayload["trace"]>, labels: DeckLabels): string {
  const callouts = labels.callouts;
  if (!Object.values(trace).some(value => value?.trim())) return "";
  const sep = labels === deckLabels.en ? ": " : "：";
  const lines = [
    `- **${callouts.usage}**${sep}${trace.usage || callouts.noUsage}`,
    `- **${callouts.changes}**${sep}${trace.changes || callouts.noChanges}`,
    `- **${callouts.boundary}**${sep}${trace.boundary || callouts.unknown}`,
    `- **${callouts.handle}**${sep}${trace.handle || callouts.unknown}`,
  ];
  return callout("trace", callouts.trace, lines.join("\n"), true);
}

/** Render a structured JSON progress payload into Obsidian Callout markdown. */
export function renderStructuredProgressEntry(payload: StructuredProgressPayload, labels = deckLabels[resolveDeckLang()]): string {
  const timestamp = formatLocalTimestamp(payload.timestamp || new Date());
  const heading = formatProgressHeading({ controller: payload.controller, timestamp });
  const subs = payload.subAgents ?? [];
  const modelBlock = formatModelCallout({
    controller: payload.controller,
    controllerModel: payload.controllerModel,
    controllerEffort: payload.controllerEffort,
  }, labels);
  const roundReceipt = (!subs.length && parseReceiptHeader(payload.reply))
    || (typeof payload.summary === "string" && parseReceiptHeader(payload.summary));
  const summaryBlock = roundReceipt
    ? formatReceiptSummary(roundReceipt, labels)
    : formatBulletedSummary(payload.summary);
  const fallback = labels === deckLabels.zh
    ? (payload.reply ? "执行回执 · " : "派单说明 · ") + payload.controller : "Round updated.";
  const line = compactProgress(summaryBlock, compactProgress(payload.reply || "", fallback, labels), labels);
  const parts: string[] = [heading, "- " + line, modelBlock];
  if (roundReceipt) parts.push(summaryBlock);
  else {
    const delta = progressDelta(summaryBlock, line);
    if (delta) parts.push(callout("trace", labels.callouts.trace, delta, true));
  }

  if (payload.dispatch) {
    const dispatchBody = formatHandoffNextBlock({
      summary: payload.dispatch.summary,
      suggestedScope: payload.dispatch.suggestedScope,
      acceptance: payload.dispatch.acceptance,
      forDispatchCallout: true,
    }, labels);
    if (dispatchBody) parts.push(callout("dispatch", labels.callouts.dispatch, dispatchBody, true));
  }

  if (subs.length) {
    const collabEntries: CollabActionEntry[] = subs.map((sub) => {
      const callouts: string[] = [];
      if (sub.turns?.length) {
        sub.turns.forEach((turn, turnIdx) => {
          if (turn.prompt?.trim()) {
            const title = turn.instructionKind === "followup" || turnIdx > 0
              ? labels.callouts.followupDispatch
              : labels.callouts.originalDispatch;
            callouts.push(callout("dispatch", title, demoteHeadings(turn.prompt.trim(), 6), true));
          }
          if (turn.reply?.trim()) callouts.push(formatReplyCallout(turn.reply, undefined, false, labels.callouts.realReply));
          if (turn.error?.trim()) callouts.push(callout("trace", "Error", turn.error.trim(), true));
        });
      } else {
        if (sub.prompt?.trim()) callouts.push(callout("dispatch", labels.callouts.originalDispatch, demoteHeadings(sub.prompt.trim(), 6), true));
        if (sub.reply?.trim()) callouts.push(formatReplyCallout(sub.reply, undefined, false, labels.callouts.realReply));
      }
      const detail = sub.trace && renderStructuredTrace(sub.trace, labels);
      if (detail) callouts.push(detail);
      const outcome = sub.outcome?.trim() || formatCollabOutcome(undefined, sub.reply, labels);
      const summary = cleanCollabSummaryLine(
        sub.summary?.trim() || sub.reply?.trim() || sub.prompt?.trim() || "",
        outcome,
      );
      return {
        ...(sub.id ? { id: sub.id } : {}),
        ...(sub.time ? { time: formatClockStamp(sub.time) || sub.time } : {}),
        agent: sub.agent,
        model: sub.model,
        effort: sub.effort,
        outcome,
        summary,
        callouts,
      };
    });
    parts.push(formatCollaborationCallout(collabEntries, labels));
  } else {
    if (payload.prompt?.trim()) parts.push(callout("dispatch", "Prompt", demoteHeadings(payload.prompt.trim(), 6), true));
    if (payload.reply?.trim()) parts.push(formatReplyCallout(payload.reply));
    const detail = payload.trace && renderStructuredTrace(payload.trace, labels);
    if (detail) parts.push(detail);
  }
  if (payload.handoff?.body?.trim()) {
    parts.push(formatHandoffAppendixCallout(payload.handoff.title, payload.handoff.body, labels));
  }
  if (payload.attachment?.body?.trim()) {
    parts.push(formatAttachmentCallout(payload.attachment.title, payload.attachment.body, payload.attachment.lang, labels));
  }

  return parts.join("\n\n");
}

export function formatHandoffNextBlock(params: {
  targetAgent?: string;
  fromAgent?: string;
  summary?: string;
  suggestedScope?: string[];
  acceptance?: string | string[];
  forDispatchCallout?: boolean;
}, labels = deckLabels[resolveDeckLang()]): string {
  const callouts = labels.callouts;
  const sep = labels === deckLabels.en ? ": " : "：";
  const lines: string[] = [];
  if (params.targetAgent && !params.forDispatchCallout) {
    const from = params.fromAgent ? callouts.handoffFrom.replace("{agent}", "`" + params.fromAgent + "`") : "";
    lines.push("- **" + callouts.handoffTarget + "**" + sep + "`" + params.targetAgent + "`" + from);
  }
  if (params.summary?.trim()) {
    const { overview, items, isSingleLine } = splitProtectedItems(params.summary);
    if (!overview && isSingleLine && items.length === 1) {
      lines.push(`- **${callouts.action}**${sep}${items[0]}`);
    } else if (overview) {
      lines.push(`- **${callouts.action}**${sep}${overview}`);
      for (const item of items) lines.push(`  - ${item}`);
    } else if (items.length > 0) {
      lines.push("- **" + callouts.action + "**" + sep.trimEnd());
      for (const item of items) lines.push(`  - ${item}`);
    }
  }
  if (params.suggestedScope?.length) {
    if (params.forDispatchCallout || params.suggestedScope.length <= 3) {
      lines.push("- **" + callouts.suggestedScope + "**" + sep.trimEnd());
      for (const scopeItem of params.suggestedScope) {
        lines.push(`  - \`${scopeItem}\``);
      }
    } else {
      lines.push(
        callout(
          "reference",
          `建议 Scope（${params.suggestedScope.length} 项）`,
          params.suggestedScope.map((scopeItem) => `- \`${scopeItem}\``).join("\n"),
          true,
        ),
      );
    }
  }
  if (!params.forDispatchCallout && params.acceptance && (Array.isArray(params.acceptance) ? params.acceptance.length > 0 : params.acceptance.trim())) {
    const { overview, items, isSingleLine } = splitProtectedItems(params.acceptance);
    if (!overview && isSingleLine && items.length === 1) {
      lines.push(`- **${callouts.acceptance}**${sep}${items[0]}`);
    } else if (items.length > 0) {
      lines.push(`- **${callouts.acceptance}**${sep}${overview ?? ""}`.trimEnd());
      for (const item of items) lines.push(`  - ${item}`);
    }
  }
  return lines.join("\n");
}

/** Wrap one managed checkpoint so the block can be re-read and hand-edited later. */
function checkpoint(key: string, content: string): string {
  return ["<!-- ad:" + key + " -->", content, "<!-- /ad:" + key + " -->"].join("\n");
}


const agentLabels: Record<string, string> = { antigravity: "Gemini", codex: "Codex", claude: "Claude Code", dsh: "DSH" };

function resolveModelDisplay(
  agent: string,
  modelOverride?: string | null,
  observedModel?: string | null,
  modelTier?: string | null,
  explicitEffort?: string | null,
): { model?: string; effort?: string } {
  let tierModel: { model?: string; effort?: string } | undefined;
  try {
    const adapter = getAgentAdapter(agent);
    const tier = modelTier === "fast" || modelTier === "balanced" || modelTier === "strong"
      ? modelTier : undefined;
    tierModel = modelForTier(adapter, tier);
  } catch {
    tierModel = undefined;
  }
  const model = observedModel?.trim() || modelOverride?.trim() || tierModel?.model;
  let effort = explicitEffort?.trim() || tierModel?.effort;
  if (!effort && model) {
    const suffix = /-(low|medium|high|xhigh|max)$/i.exec(model);
    if (suffix) effort = suffix[1]!.toLowerCase();
  }
  if (!effort && agent === "dsh") effort = "high";
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function resolveTaskModelDisplay(task: TaskNoteRow): { model?: string; effort?: string } {
  return resolveModelDisplay(task.agent, task.model_override, task.observed_model, task.model_tier, task.effort);
}

function notePath(path: string): string {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replaceAll("\\", "/") : path;
}

function sanitizeFileLinks(markdown: string, workspace: string): string {
  function fileLink(label: string, value: string, line = ""): string {
    const path = notePath(value);
    const windows = /^[A-Za-z]:\//.test(path) || path.startsWith("//");
    const absolute = windows || isAbsolute(path) ? path : resolve(workspace, path);
    const url = pathToFileURL(absolute, { windows: windows || /^[A-Za-z]:[\\/]/.test(absolute) }).href;
    return "[" + label + "](<" + url + ">)" + (line ? "（L" + line + "）" : "");
  }
  let fence: string | undefined;
  return markdown.split(/\r?\n/).map(line => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      return line;
    }
    if (fence) return line;
    return line.split(/(`+[^`\n]+`+)/g).map((part, index) => index % 2 ? part :
      part.replace(/:codex-file-citation\{path="([^"\r\n]+)"[^}\r\n]*\}/g, (_all, path: string) =>
        fileLink(notePath(path).split("/").at(-1)!.replace(/[\[\]]/g, "\\$&"), path))
        .replace(/\[([^\]]+)\]\(<?\/?([A-Za-z]:[/\\][^>\r\n]+?)(?::(\d+(?:-\d+)?))?>?\)/g,
          (_all, label: string, path: string, line: string | undefined) => fileLink(label, path, line))
        .replace(/(?<!\\)\\(?=\.)/g, "\\\\"),
    ).join("");
  }).join("\n");
}

export function formatDispatchPrompt(prompt: string, workspace: string): string {
  const header = /^\[(ORDER|HANDOFF)(?:\s*\|\s*([^\r\n]*))?\][ \t]*(?:\r?\n|$)/.exec(prompt.trimStart());
  const body = (header ? prompt.trimStart().slice(header[0].length) : prompt).trim();
  const lines: string[] = [];
  let fence: string | undefined;
  let previousList = false;
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const list = /^ {0,3}(?:[-+*]|\d+[.)])\s+\S/.test(line);
    if (!fence && (marker || (list && !previousList)) && lines.at(-1)?.trim()) lines.push("");
    lines.push(line);
    if (marker && !fence) fence = marker[1];
    else if (marker && fence && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    previousList = !fence && list;
  }
  const formattedBody = demoteHeadings(sanitizeFileLinks(lines.join("\n"), workspace), 6);
  if (!header) return formattedBody;
  const metadata = (header[2] ?? "").split("|").map(field => field.trim()).filter(Boolean).map(field => {
    const delimiter = "`".repeat(Math.max(0, ...[...field.matchAll(/`+/g)].map(run => run[0].length)) + 1);
    return delimiter + " " + field + " " + delimiter;
  });
  return [["**" + header[1] + "**", ...metadata].join(" · "), formattedBody].filter(Boolean).join("\n\n");
}

function html(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const receiptDefaults = {
  DONE: { en: "Work completed.", zh: "工作已完成。" },
  DONE_WITH_FOLLOWUPS: { en: "Work completed with follow-ups.", zh: "工作已完成，仍有后续事项。" },
  PARTIAL: { en: "Work partially completed.", zh: "工作已部分完成。" },
  BLOCKED: { en: "Work is blocked.", zh: "工作受阻。" },
};

interface ReceiptHeader {
  status: keyof typeof receiptDefaults;
  mode: string;
  metadata: string[];
  body: string;
}

function parseReceiptHeader(reply = ""): ReceiptHeader | undefined {
  const text = reply.trimStart();
  const header = /^\[(DONE|DONE_WITH_FOLLOWUPS|PARTIAL|BLOCKED)[ \t]*\|([^\r\n]*)\][ \t]*(?:\r?\n|$)/.exec(text);
  if (!header) return undefined;
  const [mode, ...metadata] = header[2]!.split("|").map(field => field.trim());
  if (!mode) return undefined;
  return {
    status: header[1] as ReceiptHeader["status"], mode,
    metadata: metadata.filter(Boolean), body: text.slice(header[0].length),
  };
}

function receiptSummary(receipt: ReceiptHeader, labels: DeckLabels): string {
  return roundSummary(receipt) || receiptDefaults[receipt.status][labels === deckLabels.en ? "en" : "zh"];
}

function formatReceiptCapsule(status: string, mode: string, metadata: string[] = []): string {
  const spans = [
    `<span class="ad-receipt-status">${html(status)}</span>`,
    `<span class="ad-receipt-mode">${html(mode)}</span>`,
    ...metadata.map(field => `<span class="ad-receipt-${/^cause\s*:/i.test(field) ? "cause" : "meta"}">${html(field)}</span>`),
  ];
  return `<div class="ad-receipt" data-status="${status.toLowerCase()}">${spans.join("")}</div>`;
}

function formatReceiptSummary(receipt: ReceiptHeader, labels: DeckLabels, workspace?: string): string {
  const { status, mode, metadata } = receipt;
  return formatReceiptCapsule(status, mode, metadata) + "\n\n"
    + sanitizeFileLinks(receiptSummary(receipt, labels), workspace ?? process.cwd());
}

const childStatusText: Partial<Record<string, { en: string; zh: string }>> = {
  queued: { en: "Subagent is queued.", zh: "子 Agent 正在排队。" },
  running: { en: "Subagent is running.", zh: "子 Agent 正在执行中。" },
  paused: { en: "Subagent is paused.", zh: "子 Agent 已暂停。" },
  failed: { en: "Subagent failed.", zh: "子 Agent 执行失败。" },
  blocked: { en: "Subagent is blocked.", zh: "子 Agent 执行受阻。" },
  cancelled: { en: "Subagent was cancelled.", zh: "子 Agent 已取消。" },
  orphaned: { en: "Subagent was orphaned.", zh: "子 Agent 已失去执行进程。" },
  completed: receiptDefaults.DONE,
};

function formatChildStatusSummary(child: NoCardChild, reply: string, labels: DeckLabels, workspace: string): string {
  const receipt = parseReceiptHeader(reply);
  if (receipt) return formatReceiptSummary(receipt, labels, workspace);
  const { status } = child;
  if (!Object.hasOwn(childStatusText, status)) return "";
  let excerpt = "";
  if (["failed", "blocked", "cancelled", "orphaned"].includes(status)) {
    const error = child.error?.trim() || reply;
    const log = /\bSee [^\r\n]+?\.log\.(?=\s|$)/.exec(error);
    const reason = log ? error.slice(log.index + log[0].length).trim() || error.slice(0, log.index) : error;
    excerpt = roundSummary(reason);
  } else if (status === "completed") {
    excerpt = roundSummary(reply);
  }
  const summary = excerpt || childStatusText[status]![labels === deckLabels.en ? "en" : "zh"];
  const capsule = formatReceiptCapsule(status === "completed" ? "DONE" : status.toUpperCase(), (child.permission?.trim() || "exec").toUpperCase());
  return capsule + "\n\n" + sanitizeFileLinks(summary, workspace);
}

function formatReplyCallout(rawReply: string, workspace?: string, legacyDispatch = false, title = "Reply"): string {
  const receipt = parseReceiptHeader(rawReply);
  if (!receipt) {
    const reply = rawReply.trim();
    const body = legacyDispatch && workspace
      ? formatDispatchPrompt(rawReply, workspace)
      : demoteHeadings(workspace ? sanitizeFileLinks(reply, workspace) : reply, 6);
    return callout("reply", title, body, true);
  }
  const fields = [receipt.mode, ...receipt.metadata].map(field => {
    const delimiter = "`".repeat(Math.max(0, ...[...field.matchAll(/`+/g)].map(run => run[0].length)) + 1);
    return delimiter.length === 1 ? `\`${field}\`` : `${delimiter} ${field} ${delimiter}`;
  });
  const header = [`**${receipt.status}**`, ...fields].join(" · ");
  const body = demoteHeadings(sanitizeFileLinks(receipt.body.trim(), workspace ?? process.cwd()), 6);
  return callout("reply", title, [header, body].filter(Boolean).join("\n\n"), true);
}

const OUTCOME_LABEL_COLON = /^([^\[*`：:\n]{2,20})([：:])/;

/**
 * Bold only genuine leading labels. Half-width colons require a following
 * space, and numeric prefixes (12:30), drive paths (C:\...), URLs and quoted
 * keys are left untouched instead of being mangled into "**12**:30".
 */
function boldOutcomeLabel(text: string): string {
  const match = OUTCOME_LABEL_COLON.exec(text);
  if (!match) return text;
  const prefix = match[1]!.trim();
  const colon = match[2]!;
  const rest = text.slice(match[0].length);
  if (!prefix || /^[\d\s.\-T]+$/.test(prefix) || /^["']/.test(prefix)) return text;
  if (colon === ":" && !/^(?:\s|$)/.test(rest)) return text;
  if (/^[\\/]/.test(rest)) return text;
  return `**${prefix}**${colon}${rest}`;
}

function outcomeItems(result: string, labels: DeckLabels): string {
  const receipt = parseReceiptHeader(result);
  if (receipt) return "- " + receiptSummary(receipt, labels);
  const lines = result.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() && !/^#{1,6}\s/.test(line));
  if (start < 0) return "- " + result.replace(/^#{1,6}\s*/, "");
  const summary = lines[start]!.trim().replace(/^[-*]\s+/, "");
  if (/^(?:```|~~~|\|)/.test(summary)) return "- 详细结果见进展与执行记录。";
  const clauses = summary.split(/(`+[^`]+`+|\[[^\]]+\]\([^\n]*?\)|（[^）]*）)/g)
    .map((part, i) => i % 2 ? part : part.replace(/；|;(?=\s|$)/g, "\n")).join("").split("\n");
  for (const line of lines.slice(start + 1)) {
    if (!/^\s*[-*]\s+\S/.test(line) || clauses.length >= 3) break;
    clauses.push(line.trim().slice(2));
  }
  return clauses.filter(item => item.trim()).slice(0, 3)
    .map(item => "- " + boldOutcomeLabel(item.trim())).join("\n");
}

function rawCommand(command: StagedCommandRecord): string {
  const fence = "~".repeat(Math.max(3, ...Array.from(command.command.matchAll(/~+/g), (match) => match[0].length + 1)));
  const body = [
    `工作目录：${notePath(command.cwd)}`,
    ...(command.prerequisites.length ? [`前置条件：${command.prerequisites.join("、")}`] : []),
    "",
    fence + "text",
    command.command,
    fence,
  ].join("\n");
  return callout("command", `命令 ${command.id}`, body, true);
}

interface Message { role: string; content: string; created_at: string }
interface DeliveryReview { delivery_round: number; status: string; reviewer: string | null }

/** A `no_card` child delegation (sub-agent) hanging under a card, rendered inside the controller's round. */
export function compactProgress(raw: string, fallback: string, labels: DeckLabels): string {
  const lines = raw.split(/\r?\n/).map(line => line.replace(/^[-#>*\s]+/, "").trim());
  const line = lines.find(value => value && !/^(?:<|\[!)/.test(value) &&
    (labels !== deckLabels.zh || /\p{Script=Han}/u.test(value))) || fallback;
  return line.length > 96 ? line.slice(0, 95) + "…" : line;
}

function exactMessage(kind: string, title: string, value: string): string {
  const fence = "~".repeat(Math.max(2, ...(value.match(/~+/g) ?? []).map(item => item.length)) + 1);
  return callout(kind, title, fence + "text\n" + value + "\n" + fence, true);
}

interface Exchange {
  id: number;
  effective_prompt: string | null;
  agent_reply: string | null;
  transfer_reason: string | null;
}

function runExchange(run: NoCardChild["runs"][number], labels = deckLabels[resolveDeckLang()], _workspace?: string, turnIndex = 0): string[] {
  const identity = [run.id, formatLocalTimestamp(run.started_at) || run.started_at, run.agent, run.model, run.effort, run.status]
    .map(value => value || "未捕获").join(" · ");
  const dispatchLabel = turnIndex === 0 ? labels.callouts.originalDispatch : labels.callouts.followupDispatch;
  return [
    exactMessage("dispatch", `${dispatchLabel} · ${identity}`, run.effective_prompt || "实际 Prompt 未捕获"),
    exactMessage("reply", `${labels.callouts.realReply} · ${run.id}`, run.agent_reply || (run.status === "running" ? "尚未返回" : "Reply 未捕获")),
    ...(run.error ? [exactMessage("trace", "Error", run.error)] : []),
    ...(run.transfer_reason ? [exactMessage("trace", "Transfer", run.transfer_reason)] : []),
  ];
}

function childMessages(child: NoCardChild, labels = deckLabels[resolveDeckLang()], workspace?: string): string[] {
  const blocks = child.runs.flatMap((run, idx) => runExchange(run, labels, workspace, idx));
  const replies = child.runs.map(run => run.agent_reply);
  const prompts = child.runs.map(run => run.effective_prompt);
  const messages = child.messages.slice();
  if (!messages.some(m => m.role === "user") && child.prompt && !child.runs.some(run => run.effective_prompt)) {
    messages.unshift({ role: "user", content: child.prompt, created_at: child.created_at });
  }
  if (!child.runs.length) blocks.push(callout("dispatch", labels.callouts.originalDispatch, "实际 Prompt 未捕获", true));
  let userTurnCount = child.runs.length;
  for (const item of messages) {
    const index = replies.indexOf(item.content);
    if (item.role === "user") {
      const prompt = prompts.indexOf(item.content);
      if (prompt >= 0) prompts.splice(prompt, 1);
      else {
        const title = userTurnCount === 0 ? labels.callouts.originalDispatch : labels.callouts.followupDispatch;
        userTurnCount += 1;
        blocks.push(exactMessage("dispatch", title, item.content));
      }
    }
    else if (index >= 0) replies.splice(index, 1);
    else blocks.push(exactMessage("reply", labels.callouts.realReply, item.content));
  }
  if (child.result && !messages.some(m => m.role === "assistant" && m.content === child.result) &&
      !child.runs.some(r => r.agent_reply === child.result)) {
    blocks.push(exactMessage("reply", labels.callouts.realReply, child.result));
  } else if (!child.runs.length && !child.result && !messages.some(m => m.role === "assistant")) {
    blocks.push(callout("reply", labels.callouts.realReply, ["running", "queued"].includes(child.status) ? "尚未返回" : "Reply 未捕获", true));
  }
  if (child.error && !child.runs.some(r => r.error === child.error)) blocks.push(exactMessage("trace", "Error", child.error));
  return blocks;
}

export interface NoCardChild {
  id: string;
  agent: string;
  status: string;
  prompt: string;
  result: string | null;
  error: string | null;
  session_id: string | null;
  model_override: string | null;
  observed_model: string | null;
  model_tier: string | null;
  effort: string | null;
  permission: string | null;
  reassignments: number | null;
  handoff_reason: string | null;
  rework_of: string | null;
  changed_files_json: string | null;
  created_at: string;
  messages: Message[];
  runs: Array<Exchange & {
    agent: string;
    model: string | null;
    effort: string | null;
    model_tier: string | null;
    status: string;
    started_at: string;
    finished_at: string | null;
    usage_json: string | null;
    error: string | null;
  }>;
}
const reviewLabels: Record<string, string> = { pending: "待复核", passed: "已通过", failed: "未通过" };
const reviewSymbols: Record<string, string> = { pending: "◷ ", passed: "✓ ", failed: "× " };
interface Run extends Exchange {
  resumed: number;
  usage_json: string | null;
  agent: string;
  model: string | null;
  effort: string | null;
  model_tier: string | null;
  status: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}
interface WebNoteRow {
  id: number;
  agent_id: string;
  kind: "plan" | "review" | "handoff";
  content: string;
  created_at: string;
}
interface WebNotePayload {
  goal?: string;
  constraints?: string;
  acceptance?: string;
  next?: string;
  note?: string;
  summary?: string;
  reviewKind?: string;
  targetAgent?: string;
  suggestedScope?: string[];
  callerModel?: string;
  callerEffort?: string;
  attachmentTitle?: string;
  attachmentBody?: string;
  attachmentLang?: string;
  handoffTitle?: string;
  handoffBody?: string;
  delegation?: boolean;
}
function parseWebNotePayload(raw: string): WebNotePayload {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as WebNotePayload;
    }
  } catch {
    // Fall back to plain note string.
  }
  return { note: raw };
}
const manualStart = "<!-- ad:manual -->";
const manualEnd = "<!-- /ad:manual -->";
function manualSection(note: string): string {
  const start = /^<!-- ad:manual -->[ \t]*(?=\r?$)/m.exec(note);
  if (!start) return manualStart + "\n\n" + manualEnd;
  const content = note.slice(start.index);
  const end = /^<!-- \/ad:manual -->[ \t]*(?=\r?$)/m.exec(content);
  if (!end) throw new Error("手工区缺少结束标记");
  return content.slice(0, end.index + end[0].length);
}

/** Keep a hand-maintained optional checkpoint (for example the experiment log) verbatim. */
function rawCheckpoint(note: string, key: string): string {
  const match = new RegExp("^<!-- ad:" + key + " -->[ \\t]*\\r?\\n([\\s\\S]*?)^<!-- /ad:" + key + " -->", "m").exec(note);
  const body = match?.[1]?.trim();
  return body ? checkpoint(key, body) : "";
}

/** Read one managed checkpoint block from the previous card, if present. */
function checkpointBody(note: string, key: string): string {
  const match = new RegExp("^<!-- ad:" + key + " -->[ \\t]*\\r?\\n([\\s\\S]*?)^<!-- /ad:" + key + " -->", "m")
    .exec(note);
  const body = match?.[1]?.trim();
  if (!body) return "";
  const lines = body.split(/\r?\n/).filter(line => !/^> \[!ad-/.test(line.trim()));
  return lines.map(line => line.replace(/^> ?/, "").trimEnd()).join("\n").trim();
}

/** Pull a titled block out of the hand-maintained area. */
function manualBlock(manual: string, titles: string[]): string {
  const lines = manual.split(/\r?\n/);
  for (const title of titles) {
    const start = lines.findIndex(line => new RegExp("^#{1,6}\\s*" + title).test(line.trim()));
    if (start < 0) continue;
    const level = /^#+/.exec(lines[start]!.trim())![0].length;
    const body: string[] = [];
    for (const line of lines.slice(start + 1)) {
      const heading = /^(#{1,6})\s/.exec(line.trim());
      if (heading && heading[1]!.length <= level) break;
      if (/^<!-- \/ad:/.test(line.trim())) break;
      body.push(line);
    }
    const text = body.join("\n").trim();
    if (text) return text;
  }
  return "";
}

/** One-line goal derived from the first dispatch prompt. */
function promptSummary(prompt: string): string {
  const line = prompt.split(/\r?\n/).map(value => value.trim())
    .find(value => value && !/^(?:[-*>`|#]|```|~~~)/.test(value)) ?? "";
  const plain = line.replace(/^[-*]\s+/, "").replace(/[*`]/g, "");
  return [...plain].slice(0, 160).join("") + (plain.length > 160 ? "…" : "");
}

/** Short execution summary shown above the folded Prompt and reply. */
function roundSummary(reply: string | ReceiptHeader): string {
  const receipt = typeof reply === "string" ? parseReceiptHeader(reply) : reply;
  const body = typeof reply === "string" ? receipt?.body ?? reply : reply.body;
  const skipLine = /^(?:#{1,6}\s|```|~~~|\|)/;
  let fallback = "";
  let summary = "";
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    if (receipt) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker) {
        if (!fence) fence = marker[1]!;
        else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
        continue;
      }
      if (fence) continue;
    }
    const trimmed = line.trim();
    const text = trimmed.replace(/^(?:[-*][ \t]+|>[ \t]*)+/, "").trim();
    if (/^(?:\*\*(?:FACT|ASSUMPTION|UNKNOWN)\*\*|FACT|ASSUMPTION|UNKNOWN)[ \t]*[:：]?$/.test(text)) continue;
    const withoutFact = text.replace(/^\*\*FACT\*\*(?:[ \t]*[:：][ \t]*|[ \t]+)/, "");
    const candidate = receipt || withoutFact !== text
      ? withoutFact
      : trimmed.replace(/^[-*]\s+/, "").replace(/^>\s?/, "");
    if (receipt && !candidate) continue;
    if (!receipt && !fallback && trimmed) fallback = candidate;
    if (trimmed && !skipLine.test(receipt ? candidate : trimmed) && (!receipt || !candidate.startsWith("<!--"))) {
      summary = candidate;
      break;
    }
  }
  const text = (summary || fallback).replace(/^#{1,6}\s*/, "").trim();
  const chars = [...text];
  return chars.length > 200 ? chars.slice(0, 199).join("") + "…" : text;
}


function renderNote(vault: string, task: TaskNoteRow, commands: StagedCommandRecord[], projectRoot: string, messages: Message[], runs: Run[], manual: string, extra: NoteMetadata, reviews: DeliveryReview[], relations: string, previous = "", webNotes: WebNoteRow[] = [], children: NoCardChild[] = [], labels: DeckLabels = deckLabels.zh, inbox = labels.inbox): string {
  const title = taskTitle(task).replace(/\s+/g, " ");
  const parsedWebNotes = webNotes.map((row) => ({ row, payload: parseWebNotePayload(row.content) }));
  // delegate_task writes one plan note carrying the caller model/effort and a
  // short delegation line. It must merge into round 1 instead of rendering as
  // a second standalone "方案定稿" entry for the same dispatch.
  const delegationNotes = parsedWebNotes.filter(({ row, payload }) =>
    row.kind === "plan" && (payload.delegation === true || /^Delegated to\b/.test(payload.note ?? "")));
  const delegationIds = new Set(delegationNotes.map(({ row }) => row.id));
  const delegationNote = delegationNotes[0];
  const latestWebField = (field: "goal" | "constraints" | "acceptance" | "next"): string => {
    for (let i = parsedWebNotes.length - 1; i >= 0; i -= 1) {
      const val = parsedWebNotes[i]!.payload[field];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    return "";
  };
  const modelInfo = resolveTaskModelDisplay(task);
  const runDisplays = runs.map((run) => ({
    run,
    ...resolveModelDisplay(run.agent, run.model, null, run.model_tier, run.effort),
  }));
  const participatedAgents = Array.from(new Set([...runs.map((run) => run.agent), task.agent].filter(Boolean)));
  const participatedModels = Array.from(new Set([
    ...runDisplays.map((item) => item.model).filter((value): value is string => Boolean(value)),
    ...(modelInfo.model ? [modelInfo.model] : []),
  ]));
  const stagedCommandsCount = commands.filter((cmd) => cmd.status === "staged").length;
  const handoffPending = Boolean(extra.handoff_pending) && task.status !== "closed" && task.status !== "cancelled";
  const reviewStatusValue = typeof extra.review_status === "string" ? extra.review_status.trim() : "";
  const state = lifecycle({
    status: task.status,
    reviewStatus: reviewStatusValue,
    blocked: extra.blocked === true,
    async: extra.async === true,
    orphaned: extra.orphaned === true,
    needsReassignment: extra.needs_reassignment === true,
    needsDecision: extra.needs_decision === true,
    handoffPending,
  });
  const metadataExtra = { ...extra };
  delete metadataExtra.handoff_pending;
  delete metadataExtra.blocked;
  delete metadataExtra.async;
  delete metadataExtra.orphaned;
  delete metadataExtra.needs_reassignment;
  delete metadataExtra.needs_decision;
  const metadata = stringify({
    cssclasses: ["ad-card"],
    source: "agentdeck",
    task_id: task.id,
    title,
    project: task.project_name,
    status: state.status,
    ...(state.flags.blocked ? { blocked: true } : {}),
    ...(state.flags.async ? { async: true } : {}),
    ...(state.flags.orphaned ? { orphaned: true } : {}),
    ...(state.flags.needs_reassignment ? { needs_reassignment: true } : {}),
    ...(state.flags.needs_decision ? { needs_decision: true } : {}),
    agent: task.agent,
    ...(task.created_by ? { created_by: task.created_by } : {}),
    ...(task.updated_by ? { updated_by: task.updated_by } : {}),
    ...(participatedAgents.length > 1 ? { agents: participatedAgents } : {}),
    ...(modelInfo.model ? { model: modelInfo.model } : {}),
    ...(participatedModels.length > 1 ? { models: participatedModels } : {}),
    ...(modelInfo.effort ? { effort: modelInfo.effort } : {}),
    ...(task.model_tier ? { model_tier: task.model_tier } : {}),
    ...(stagedCommandsCount > 0 ? { staged_commands_count: stagedCommandsCount } : {}),
    ...(handoffPending ? { handoff_pending: true } : {}),
    workspace: notePath(task.source_root ?? projectRoot),
    worktree: task.worktree_path === null ? null : notePath(task.worktree_path),
    session_id: task.session_id,
    created_at: task.created_at,
    updated_at: task.updated_at,
    ...metadataExtra,
  }, { lineWidth: 0 }).trimEnd();

  const status = state.delivered && state.status === "completed"
    ? (labels === deckLabels.zh ? "✓ 已验收" : "✓ Accepted")
    : (labels.statusLabels as Record<string, string>)[state.reason === "review_failed" ? "blocked" : state.status] ?? task.status;
  const agent = agentLabels[task.agent] ?? task.agent;
  const running = task.status === "queued" || task.status === "running";
  const updated = new Date(task.updated_at);
  // Same source and same local format as the frontmatter updated_at value.
  const displayTime = Number.isNaN(updated.getTime()) ? task.updated_at : formatLocalTimestamp(updated);
  const deliveryRound = Number.isSafeInteger(Number(extra.delivery_round)) && Number(extra.delivery_round) > 0
    ? Number(extra.delivery_round)
    : Math.max(1, messages.filter((message) => message.role === "user").length);
  const workspace = notePath(task.source_root ?? projectRoot);
  const message = (text: string, depth = 3) => demoteHeadings(sanitizeFileLinks(text, workspace), depth);
  const alert = state.current && (Boolean(task.error?.trim()) || state.reason === "blocked" || state.reason === "review_failed");
  const result = task.result?.trim();
  const meta = [[labels.project, task.project_name || inbox], [labels.status, status.replace(/^[^\p{L}\d]+/u, "")],
    [labels.updated, displayTime], [labels.workspace, workspace.replace(/\/$/, "").split("/").at(-1) || workspace]];
  const metaRow = meta.map(([label, value]) =>
    "<span" + (label === labels.workspace ? ' title="' + html(workspace) + '"' : "") +
    "><b>" + label + "</b> " + html(value!) + "</span>").join("");
  const code = typeof extra.code === "string" && extra.code.trim() ? extra.code.trim() : "";
  const heading = code
    ? `<div class="ad-header"><span class="ad-code">${html(code)}</span><span class="ad-title">${html(title)}</span></div>`
    : "# " + title;
  const sections = [
    ["---", metadata, "---"].join("\n"),
    heading,
    '<div class="ad-meta" data-focus="' + (alert ? "alert" : !running && result ? "evidence" : "next") + '" data-status="' + html(task.status) + '">' + metaRow + "</div>",
    relations,
  ];
  if (alert) {
    let anchorId: string | undefined;
    if (task.anchor_json) {
      try {
        const parsedAnchor = JSON.parse(task.anchor_json) as { anchor_id?: string };
        if (parsedAnchor?.anchor_id) anchorId = parsedAnchor.anchor_id;
      } catch {
        // Ignore malformed anchor_json.
      }
    }
    const isReviewFail = reviewStatusValue === "failed";
    const alertMeta = {
      code: isReviewFail ? "ERR_REVIEW_FAILED" : `ERR_TASK_${task.status.toUpperCase()}`,
      category: isReviewFail ? "review" : "execution",
      round: deliveryRound || runs.length || 1,
      run_id: task.id,
      ...(anchorId ? { anchor_id: anchorId } : {}),
    };
    const blockType = isReviewFail ? "复核未通过" : status;
    const cause = message(task.error?.trim() || (isReviewFail ? "最新交付轮次复核未通过" : status));
    const recovery = anchorId
      ? `请检查异常日志并修订或回滚；回滚锚点 \`${anchorId}\``
      : "请检查异常日志与任务状态后决定重试、改派或关闭";
    const alertBody = [
      `- **阻塞类型**：${blockType}`,
      `- **触发原因**：${cause}`,
      `- **恢复建议与回滚锚点**：${recovery}`,
    ].join("\n");
    sections.push(checkpoint("alert", `<!-- ad:alert-meta ${JSON.stringify(alertMeta)} -->\n${callout("alert", labels.callouts.alert, alertBody)}`));
  }
  sections.push("# " + labels.overview);
  const goal = checkpointBody(previous, "goal") || latestWebField("goal") || manualBlock(manual, ["任务目标与范围", "任务目标", "目标", "Goal"])
    || promptSummary(task.prompt);
  if (goal) sections.push(checkpoint("goal", formatGoalCallout(message(goal), labels.callouts.goal)));
  const zh = labels === deckLabels.zh;
  const final = state.status === "completed" || state.status === "closed";
  const preservedNext = (handoffPending ? latestWebField("next") : "") || checkpointBody(previous, "next") || latestWebField("next");
  const reviewNext = state.delivered && reviewStatusValue === "passed"
    ? (task.status === "closed"
        ? `- **已结案** · 第 ${deliveryRound} 轮复核已通过，任务已关闭。`
        : `- **结案** · 第 ${deliveryRound} 轮复核已通过，可关闭或归档。`)
    : state.reason === "review_failed"
      ? `- **返工** · 第 ${deliveryRound} 轮复核未通过，请按评审意见修订后重新交付。`
      : "";
  const nextCheckpointIndex = sections.length;
  sections.push(""); // placeholder populated after timeline sort so ad:next can link to latest heading anchor
  const doneIndex = sections.length;
  sections.push("");
  sections.push("---", "# " + labels.progress + "\n<!-- ad:interactions -->\n\n<!-- ad:volume:1 -->");
  if (!messages.length) {
    messages = [{ role: "user", content: task.prompt, created_at: task.created_at }];
  }
  if (task.result && !messages.some(message => message.role === "assistant" && message.content === task.result)) {
    messages.push({ role: "assistant", content: task.result, created_at: task.updated_at });
  }
  const caller = task.caller_agent?.trim();
  const totalAgent = !caller || caller === "unknown"
    ? "主控" : agentLabels[caller] ?? caller;
  const callerIdentity = resolveCallerIdentity(totalAgent, delegationNote?.payload.callerModel, delegationNote?.payload.callerEffort);
  const traceLogUrl = pathToFileURL(resolve(projectRoot, task.log_path)).href;
  let changedFiles: string[] = [];
  if (task.changed_files_json) {
    try {
      const parsed = JSON.parse(task.changed_files_json) as unknown;
      if (Array.isArray(parsed)) {
        changedFiles = parsed.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
      }
    } catch { /* Ignore malformed changed_files_json. */ }
  }
  const formatDurationSec = (startedAt: string, finishedAt: string | null): string => {
    if (!startedAt || !finishedAt) return "";
    const startMs = Date.parse(startedAt);
    const endMs = Date.parse(finishedAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return "";
    return `${((endMs - startMs) / 1000).toFixed(1)}s`;
  };
  const formatUsageLine = (usageJson: string | null): string => {
    if (usageJson) {
      try {
        const counts = JSON.parse(usageJson) as Record<string, unknown>;
        const hasInput = Number.isSafeInteger(counts?.inputTokens);
        const hasFresh = Number.isSafeInteger(counts?.freshInputTokens);
        const hasCached = Number.isSafeInteger(counts?.cachedInputTokens);
        const hasOutput = Number.isSafeInteger(counts?.outputTokens);
        if (hasInput || hasFresh || hasCached || hasOutput) {
          const cached = hasCached ? Number(counts.cachedInputTokens) : 0;
          const input = hasInput
            ? Number(counts.inputTokens)
            : (hasFresh ? Number(counts.freshInputTokens) : 0) + cached;
          const output = hasOutput ? Number(counts.outputTokens) : 0;
          return `- **资源用量**：输入 \`${input}\`（缓存命中 \`${cached}\`）· 输出 \`${output}\` tokens`;
        }
      } catch { /* Older receipts may omit structured usage. */ }
    }
    return "- **资源用量**：未捕获 token 用量";
  };
  let round = 0, runIndex = 0, speaker = agent;
  const trace = (run: Run) => {
    const dur = formatDurationSec(run.started_at, run.finished_at);
    const exitLabel = run.status === "completed" ? "exit 0" : run.status;
    const changeDesc = changedFiles.length
      ? changedFiles.map((file) => `\`${file}\``).join("、")
      : "无文件写入";
    const verifyDesc = run.error ? `执行异常：${run.error}` : `执行状态：${run.status}`;
    const boundaryParts = [
      `权限 \`${task.permission || "read-only"}\``,
      task.worktree_path ? "已启用 `worktree`" : "未启用 `worktree`",
      `\`${exitLabel}${dur ? ` · ${dur}` : ""}\``,
    ];
    return callout("trace", labels.callouts.trace, [
      formatUsageLine(run.usage_json),
      `- **变更与核验**：${changeDesc}；${verifyDesc}`,
      `- **执行边界**：${boundaryParts.join(" · ")}`,
      `- **追溯句柄**：会话 \`${task.session_id || "未捕获"}\` / \`${task.id}\` · 原始日志 \`<${traceLogUrl}>\``,
    ].join("\n"), true);
  };
  const summary = (text: string) => {
    const receipt = parseReceiptHeader(text);
    if (receipt) return formatReceiptSummary(receipt, labels, workspace);
    const line = roundSummary(text);
    return message(formatBulletedSummary(line || (zh ? "执行回执 · " + title : "Receipt · " + title)));
  };
  interface RoundBlock {
    round: number;
    createdAt: string;
    heading: string;
    summary: string;
    planNote?: string;
    promptCallout?: string;
    replyCallout: string;
    hasReceipt?: boolean;
    traces: string[];
    runList: Run[];
    agent: string;
  }
  const rounds: RoundBlock[] = [];
  const capturedReplies = runs.map(run => run.agent_reply);
  for (const item of messages) {
    if (item.role === "user" || !round) {
      while (round && runIndex < runs.length && Date.parse(runs[runIndex]!.started_at) < Date.parse(item.created_at)) {
        const extraRun = runs[runIndex++]!;
        rounds.at(-1)?.runList.push(extraRun);
        rounds.at(-1)?.traces.push(trace(extraRun));
      }
      round++;
      const currentRun = runs[runIndex];
      const owner = currentRun?.agent;
      speaker = owner ? agentLabels[owner] ?? owner : agent;
      const entry: RoundBlock = {
        round,
        createdAt: item.created_at,
        heading: `<!-- round:${round} -->\n${formatProgressHeading({
          controller: totalAgent,
          timestamp: formatLocalTimestamp(item.created_at),
        })}`,
        summary: "",
        ...(round === 1 && delegationNote?.payload.note?.trim()
          ? { planNote: message(formatBulletedSummary(delegationNote.payload.note.trim())) }
          : {}),
        promptCallout: item.role === "user"
          ? callout("dispatch", "Prompt", formatDispatchPrompt(item.content, workspace), true)
          : undefined,
        replyCallout: "",
        traces: [],
        runList: currentRun ? [currentRun] : [],
        agent: speaker,
      };
      if (currentRun) {
        entry.traces.push(trace(currentRun));
        runIndex++;
      }
      rounds.push(entry);
      continue;
    }
    const entry = rounds.at(-1);
    if (!entry) continue;
    entry.summary = summary(item.content);
    entry.hasReceipt = Boolean(parseReceiptHeader(item.content));
    const captured = capturedReplies.indexOf(item.content);
    if (captured >= 0) capturedReplies.splice(captured, 1);
    else entry.replyCallout = [entry.replyCallout, formatReplyCallout(item.content, workspace, true)].filter(Boolean).join("\n\n");
  }
  for (const run of runs.slice(runIndex)) {
    rounds.at(-1)?.runList.push(run);
    rounds.at(-1)?.traces.push(trace(run));
  }

  const timeline: Array<{ createdAt: string; order: number; parts: string[]; isWebPlan?: boolean; webAuthor?: string }> = rounds.map((entry, idx) => {
    // >= 1 no_card child delegations in this round: isolate each under `### Subagent N`
    // so single-child Web-delegated rounds and multi-child rounds are both explicitly visible.
    const roundStart = Date.parse(entry.createdAt);
    const roundEnd = rounds[idx + 1] ? Date.parse(rounds[idx + 1]!.createdAt) : Number.POSITIVE_INFINITY;
    const roundChildren = children.filter((child) => {
      const at = Date.parse(child.created_at);
      return (idx === 0 || at >= roundStart) && at < roundEnd;
    });
    if (roundChildren.length >= 1) {
      const childViews = roundChildren.map((child) => {
        const lastRun = child.runs.at(-1);
        const display = resolveModelDisplay(
          lastRun?.agent ?? child.agent,
          child.model_override ?? lastRun?.model,
          child.observed_model,
          child.model_tier ?? lastRun?.model_tier,
          child.effort ?? lastRun?.effort,
        );
        const chain = child.runs.map((run) => run.agent).filter((value, i, all) => i === 0 || all[i - 1] !== value);
        const transferred = chain.length > 1 || (child.reassignments ?? 0) > 0;
        const dur = lastRun ? formatDurationSec(lastRun.started_at, lastRun.finished_at) : "";
        const mark = child.status === "completed" ? "✓" : ["running", "queued", "paused"].includes(child.status) ? "…" : "×";
        const chainText = chain.map((a) => agentLabels[a] ?? a).join(" → ");
        const statusSuffix = [transferred && chainText ? `转派 ${chainText}` : "", dur ? `${mark} ${dur}` : mark]
          .filter(Boolean).join(" ");
        return { child, lastRun, display, chain, transferred, statusSuffix };
      });
      const roundController = (!caller || caller === "unknown") && !task.parent_id && task.agent && task.agent !== "unknown"
        ? (agentLabels[task.agent] ?? task.agent)
        : totalAgent;
      const modelCallout = formatModelCallout({
        controller: roundController,
        controllerModel: callerIdentity.model,
        controllerEffort: callerIdentity.effort,
      }, labels);
      const collabEntries: CollabActionEntry[] = childViews.map(({ child, lastRun, display, chain, transferred }) => {
        const replyText = child.result?.trim() || child.error?.trim() || "";
        const statusSummary = formatChildStatusSummary(child, replyText, labels, workspace);
        let childChanged: string[] = [];
        try {
          const parsed = child.changed_files_json ? JSON.parse(child.changed_files_json) as unknown : [];
          if (Array.isArray(parsed)) childChanged = parsed.filter((f): f is string => typeof f === "string" && Boolean(f.trim()));
        } catch { /* ignore malformed changed_files_json */ }
        const handle = [
          `会话 \`${child.session_id || "未捕获"}\` / \`${child.id}\``,
          transferred ? `转派链路 \`${chain.join(" → ")}\`${child.handoff_reason ? `（${child.handoff_reason}）` : ""}` : "",
          child.rework_of ? `返工自 \`${child.rework_of}\`` : "",
        ].filter(Boolean).join(" · ");
        const traceBlock = callout("trace", labels.callouts.trace, [
          formatUsageLine(lastRun?.usage_json ?? null),
          `- **变更与核验**：${childChanged.length ? childChanged.map((f) => `\`${f}\``).join("、") : "无文件写入"}；执行状态：${child.error ? `执行异常：${sanitizeFileLinks(child.error, workspace)}` : child.status}`,
          `- **执行边界**：权限 \`${child.permission || "read-only"}\``,
          `- **追溯句柄**：${handle}`,
        ].join("\n"), true);
        const outcome = formatCollabOutcome(child.status, replyText, labels);
        const summaryLine = cleanCollabSummaryLine(
          statusSummary || replyText || child.prompt,
          outcome,
        );
        const routeNote = transferred && chain.length ? `[${chain.map((a) => agentLabels[a] ?? a).join(" → ")}] ` : "";
        return {
          id: child.id,
          time: formatClockStamp(lastRun?.started_at || child.created_at),
          agent: agentLabels[lastRun?.agent ?? child.agent] ?? lastRun?.agent ?? child.agent,
          model: display.model,
          effort: display.effort,
          outcome,
          summary: `${routeNote}${summaryLine}`,
          callouts: [...childMessages(child, labels, workspace), traceBlock],
        };
      });
      const collabBlock = formatCollaborationCallout(collabEntries, labels);
      const parts = [entry.heading, modelCallout, ...(entry.planNote ? [entry.planNote] : []),
        entry.summary, entry.promptCallout || "", entry.replyCallout, ...entry.traces, collabBlock].filter(Boolean);
      return { createdAt: entry.createdAt, order: idx, parts };
    }
    const subAgents = entry.runList.length
      ? entry.runList.map((run) => {
          const rm = resolveModelDisplay(run.agent, run.model, null, run.model_tier, run.effort);
          const dur = formatDurationSec(run.started_at, run.finished_at);
          const statusSuffix = dur ? `${run.status === "completed" ? "✓" : "×"} ${dur}` : undefined;
          return {
            agent: agentLabels[run.agent] ?? run.agent,
            model: rm.model,
            effort: rm.effort,
            statusSuffix,
          };
        })
      : [{
          agent: entry.agent,
          model: modelInfo.model,
          effort: modelInfo.effort,
        }];
    const isMultiAgentRound = Boolean(caller && caller !== "unknown" && entry.runList.length > 0) && (
      entry.runList.length >= 2 ||
      isWebAgentName(caller ?? "") ||
      entry.runList.some((run) => (agentLabels[run.agent] ?? run.agent) !== totalAgent)
    );
    const firstRun = entry.runList[0];
    const soloDisplay = firstRun
      ? resolveModelDisplay(firstRun.agent, firstRun.model, null, firstRun.model_tier, firstRun.effort)
      : modelInfo;
    const modelCallout = isMultiAgentRound
      ? formatModelCallout({
          controller: totalAgent,
          controllerModel: callerIdentity.model,
          controllerEffort: callerIdentity.effort,
        }, labels)
      : formatModelCallout({
          controller: entry.runList.length ? (agentLabels[firstRun!.agent] ?? firstRun!.agent) : entry.agent,
          controllerModel: soloDisplay.model,
          controllerEffort: soloDisplay.effort,
        }, labels);
    const summaryText = entry.summary || message("- 本轮尚无执行结果，详见下方过程记录。");
    const replyBlock = entry.replyCallout || (entry.runList.some(run => run.effective_prompt || run.agent_reply)
      ? "" : callout("reply", "Reply", "（本轮未解析到回复文本）", true));
    const bodyParts: string[] = [];
    if (isMultiAgentRound) {
      const collabEntries: CollabActionEntry[] = entry.runList.map((run, subIdx) => {
        const rm = resolveModelDisplay(run.agent, run.model, null, run.model_tier, run.effort);
        const rawReply = run.agent_reply || (subIdx === 0 ? entry.replyCallout : "");
        const outcome = formatCollabOutcome(run.status, rawReply, labels);
        const callouts: string[] = [];
        if (run.effective_prompt || run.agent_reply) {
          callouts.push(...runExchange({ ...run, agent_reply: run.agent_reply }, labels, workspace, subIdx));
        } else if (subIdx === 0) {
          if (entry.promptCallout) callouts.push(entry.promptCallout);
          if (replyBlock) callouts.push(replyBlock);
        }
        if (entry.traces[subIdx]) callouts.push(entry.traces[subIdx]!);
        return {
          time: formatClockStamp(run.started_at || entry.createdAt),
          agent: agentLabels[run.agent] ?? run.agent,
          model: rm.model,
          effort: rm.effort,
          outcome,
          summary: cleanCollabSummaryLine(
            run.agent_reply || (subIdx === 0 ? summaryText : "") || run.error || "",
            outcome,
          ),
          callouts,
        };
      });
      bodyParts.push(formatCollaborationCallout(collabEntries, labels));
    } else {
      if (entry.promptCallout) bodyParts.push(entry.promptCallout);
      if (replyBlock) bodyParts.push(replyBlock);
      bodyParts.push(...entry.traces);
    }
    return {
      createdAt: entry.createdAt,
      order: idx,
      parts: [
        entry.heading,
        modelCallout,
        ...(entry.planNote ? [entry.planNote] : []),
        summaryText,
        ...bodyParts,
      ],
    };
  });
  for (const { row, payload } of parsedWebNotes) {
    if (delegationIds.has(row.id)) continue;
    const identity = resolveCallerIdentity(row.agent_id, payload.callerModel, payload.callerEffort);
    const modelCallout = formatModelCallout({
      controller: row.agent_id,
      controllerModel: identity.model,
      controllerEffort: identity.effort,
    }, labels);
    if (row.kind === "handoff") {
      const dispatchBody = formatHandoffNextBlock({
        targetAgent: payload.targetAgent,
        fromAgent: row.agent_id,
        summary: payload.summary,
        suggestedScope: payload.suggestedScope,
        acceptance: payload.acceptance,
        forDispatchCallout: true,
      }, labels);
      if (!dispatchBody.trim()) continue;
      const summaryLine = message(
        formatBulletedSummary(
          payload.summary
            ? (payload.summary.split(/\r?\n/)[0] ?? payload.summary)
            : "已下发本地执行指令。",
        ),
      );
      const dispatchCallout = callout("dispatch", "传达命令", message(dispatchBody), true);
      const handoffCallout = payload.handoffBody?.trim()
        ? formatHandoffAppendixCallout(payload.handoffTitle, payload.handoffBody, labels)
        : "";
      const prev = timeline.at(-1);
      if (prev?.isWebPlan && prev.webAuthor === row.agent_id) {
        prev.createdAt = row.created_at;
        prev.order = rounds.length + row.id;
        prev.isWebPlan = false;
        prev.parts[0] = formatProgressHeading({
          controller: row.agent_id,
          timestamp: formatLocalTimestamp(row.created_at),
        });
        prev.parts.push(dispatchCallout);
        if (handoffCallout) prev.parts.push(handoffCallout);
      } else {
        timeline.push({
          createdAt: row.created_at,
          order: rounds.length + row.id,
          parts: [
            formatProgressHeading({
              controller: row.agent_id,
              timestamp: formatLocalTimestamp(row.created_at),
            }),
            modelCallout,
            summaryLine,
            dispatchCallout,
            ...(handoffCallout ? [handoffCallout] : []),
          ],
        });
      }
      continue;
    }
    const bodyText = payload.note ? formatBulletedSummary(payload.note) : "";
    const handoffCallout = payload.handoffBody?.trim()
      ? formatHandoffAppendixCallout(payload.handoffTitle, payload.handoffBody, labels)
      : "";
    const attachmentCallout = payload.attachmentBody?.trim()
      ? formatAttachmentCallout(payload.attachmentTitle, payload.attachmentBody, payload.attachmentLang, labels)
      : "";
    if (!bodyText?.trim() && !handoffCallout && !attachmentCallout) continue;
    timeline.push({
      createdAt: row.created_at,
      order: rounds.length + row.id,
      isWebPlan: row.kind === "plan" && isWebAgentName(row.agent_id),
      webAuthor: row.agent_id,
      parts: [
        formatProgressHeading({
          controller: row.agent_id,
          timestamp: formatLocalTimestamp(row.created_at),
        }),
        modelCallout,
        ...(bodyText?.trim() ? [message(bodyText)] : []),
        ...(handoffCallout ? [handoffCallout] : []),
        ...(attachmentCallout ? [attachmentCallout] : []),
      ],
    });
  }
  timeline.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || b.order - a.order);
  const latestHeadingMatch = timeline[0]?.parts[0]?.match(/^##\s+([^\r\n]+)/m);
  const latestAnchorTitle = latestHeadingMatch?.[1]?.trim();
  const compactPreservedNext = (() => {
    if (!preservedNext) return "";
    if (/\[\[#[^\]]+\]\]/.test(preservedNext)) return message(preservedNext);
    const firstLine = preservedNext
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*]\s+/, "").trim())
      .find(Boolean) ?? "";
    const shortLine = firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
    return latestAnchorTitle
      ? `- ${shortLine || "待继续推进"}（详见 [[#${latestAnchorTitle}|最新进展]]）`
      : `- ${shortLine || "待继续推进"}`;
  })();
  const latest = timeline[0];
  sections[doneIndex] = checkpoint("done", final ? callout("evidence", zh ? "交付物" : "Deliverables",
    changedFiles.length ? changedFiles.join("、") : (result ? (zh ? "本轮回复（见执行记录）" : "Recorded reply") : (zh ? "未登记交付物" : "Not recorded"))) : "");
  sections[nextCheckpointIndex] = final ? checkpoint("next", "") : checkpoint(
    "next",
    running
      ? callout(
          "next",
          labels.next,
          task.status === "queued"
            ? "- **启动** · 等待 " + agent + " 接单。"
            : "- **回执** · " + agent + " 执行后核对本轮结果。",
        )
      : reviewNext
        ? callout("next", labels.next, reviewNext)
        : compactPreservedNext
          ? callout("next", labels.next, compactPreservedNext)
          : callout("next", labels.next, zh ? "待明确" : "Pending"),
  );
  const userMessages = messages.filter(m => m.role === "user");
  const offsets: number[] = [];
  let archive = rawCheckpoint(previous, "archive");
  const known = new Set(expandArchive(vault,task.id,archive).match(/\/[a-f0-9]{64}\.md>/g) ?? []);
  const priorText = previous.replaceAll("\r\n", "\n");
  timeline.forEach((entry, index) => {
    offsets.push(sections.length);
    if (index > 0) sections.push("---");
    const [heading, model, ...rest] = entry.parts;
    const matched = rounds[entry.order]?.heading === heading ? rounds[entry.order] : undefined;
    if (matched) {
      const captured = matched.runList.filter(run => run.effective_prompt || run.agent_reply);
      const hasCollab = rest.some(item => /^> \[!ad-collab\]-/m.test(item));
      if (captured.length && !hasCollab) {
        const original = userMessages[matched.round - 1];
        if (matched.promptCallout && original && captured.some(run => run.effective_prompt === original.content)) {
          const duplicate = rest.indexOf(matched.promptCallout);
          if (duplicate >= 0) rest.splice(duplicate, 1);
        }
        rest.push(...captured.flatMap((run, idx) => runExchange(run, labels, workspace, idx)));
      }
    }
    const plain = rest.filter(item => !/^(?:> |### |<div)/.test(item));
    const subject = matched ? (matched.summary ? "执行回执" : "等待回复") : "交接说明";
    const fallback = subject + " · " + title;
    const line = compactProgress([matched?.summary, ...plain].filter(Boolean).join("\n"), zh ? fallback : "Round updated.", labels);
    const header = [heading!, "- " + line, model!];
    // DB mirrors regenerate on every sync. Reuse a legacy rendering only on an
    // exact match, including its receipt, so late replies still reach the card.
    if (previous) {
      const legacy = [...header];
      for (const item of rest) {
        if (item.replace(/^-\s*/, "").trim() === line) continue;
        legacy.push(plain.includes(item) ? callout("trace", zh ? "执行细节" : "Details", item, true)
          : item.replace(/^(> (?:> )*)\[!ad-trace\]- 执行细节$/gm, "$1[!ad-trace]- 过程细节"));
      }
      const body = legacy.join("\n\n");
      const archived = known.size && known.has("/" + createHash("sha256").update("---\n\n" + body + "\n").digest("hex") + ".md>");
      if (archived || priorText.includes("\n" + body + "\n")) {
        sections.push(...legacy);
        return;
      }
    }
    sections.push(...header);
    for (const item of rest) {
      if (item.replace(/^-\s*/, "").trim() === line) continue;
      if (!plain.includes(item)) sections.push(item);
      else {
        const delta = progressDelta(item, line, entry === latest && !final ? preservedNext || "" : "");
        if (delta) sections.push(callout("trace", labels.callouts.trace, delta, true));
      }
    }
  });
  const endTimeline = sections.length;
  sections.push("---", "# " + labels.details);
  const constraints = checkpointBody(previous, "constraints") || latestWebField("constraints") || manualBlock(manual, ["方案与关键约束", "关键约束", "方案", "Constraints"]);
  if (constraints) {
    const formattedConstraints = formatStructuredProse(message(constraints)) || message(constraints);
    sections.push(checkpoint("constraints", callout("constraint", labels.callouts.constraints, formattedConstraints)));
  }
  const acceptance = checkpointBody(previous, "acceptance") || latestWebField("acceptance") || manualBlock(manual, ["验收标准", "验收", "Acceptance criteria"]);
  if (acceptance) {
    const formattedAcceptance = formatStructuredProse(message(acceptance)) || message(acceptance);
    sections.push(checkpoint("acceptance", callout("acceptance", labels.callouts.acceptance, formattedAcceptance)));
  }
  const priorEvidence = checkpointBody(previous, "evidence");
  const evidence = result ? outcomeItems(sanitizeFileLinks(result, workspace), labels) : "";
  sections.push(checkpoint("evidence", callout("reference", labels.callouts.evidence,
    [priorEvidence, evidence && !priorEvidence.includes(evidence) ? evidence : ""].filter(Boolean).join("\n") ||
      "- 执行回执与运行日志见执行记录。", true)));
  const contextBody = [
    `- **任务句柄**：\`${code || task.id}\` · \`${task.id}\` · 状态 \`${task.status}\``,
    `- **执行上下文**：端 \`${task.agent}\` · 模型 \`${modelInfo.model || "default"}\` · 工作区 \`${workspace}\``,
    `- **最近改动**：${changedFiles.length ? changedFiles.slice(0, 12).map((f) => `\`${f}\``).join("、") : "暂无"}`,
    `- **轮次与命令**：累计 ${runs.length} 轮运行 · 待批命令 ${stagedCommandsCount} 条`,
  ].join("\n");
  sections.push(checkpoint("context", callout("context", labels.callouts.context, contextBody, true)));
  for (const key of ["resume","artifacts","lifecycle","external-jobs"]) {
    const saved = rawCheckpoint(previous, key);
    if (saved) sections.push(saved);
  }
  const experiment = rawCheckpoint(previous, "experiment");
  if (experiment) sections.push(experiment);
  if (reviews.length) sections.push(callout("trace", "历史复核", reviews.map(review => {
    const delivery = review.delivery_round ? "第 " + review.delivery_round + " 轮" : "旧卡（轮次未标注）";
    return delivery + " · " + reviewLabels[review.status] + (review.reviewer ? " · " + review.reviewer : "");
  }).join("\n"), true));
  // Keep free-form paragraphs outside managed blocks when rebuilding a DB-owned mirror.
  // In particular, a note appended after the log link must survive the next sync.
  const free = previous.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/^<!-- ad:([\w-]+) -->\r?\n[\s\S]*?^<!-- \/ad:\1 -->/gm, "")
    .replace(/^## 暂存命令\r?\n[\s\S]*?(?=^\[打开运行日志\])/m, "");
  const generated = new Set(sections.join("\n\n").split(/\r?\n\r?\n/).map(block => block.trim()));
  const additions = free.split(/\r?\n\r?\n/).map(block => block.trim()).filter(block =>
    block && !generated.has(block) && !/^(?:<!--|<div |---$|# |## \d{4}-|### Subagent |>\s*\[!ad-|\[打开运行日志\])/.test(block));
  sections.push(additions.length ? manual.replace(manualEnd, () => additions.join("\n\n") + "\n" + manualEnd) : manual);
  if (commands.length) {
    const table = [
      "| ID | 状态 | 用途 | 外部引用 | 结果摘要 |",
      "| --- | --- | --- | --- | --- |",
      ...commands.map((command) => "| " + [
        command.id, command.status, command.purpose, command.refId, command.resultSummary,
      ].map(tableCell).join(" | ") + " |"),
    ];
    sections.push("## 暂存命令", table.join("\n"), ...commands.map(rawCommand));
  }
  const logUrl = pathToFileURL(resolve(projectRoot, task.log_path)).href;
  sections.push(`[打开运行日志](<${logUrl}>)`);
  if (offsets.length > 3 && (offsets.length > 8 || Buffer.byteLength(sections.slice(offsets[0], endTimeline).join("\n\n")) > 32768 || archive)) {
    const links: string[] = [];
    for (let i = 3; i < offsets.length; i++) {
      const body = sections.slice(offsets[i], offsets[i+1] ?? endTimeline).join("\n\n") + "\n";
      const uri = archiveEntry(vault, task.id, body);
      const key = uri.slice(uri.lastIndexOf("/")) + ">";
      if (known.has(key)) continue;
      known.add(key);
      links.push("> - [" + (zh ? "历史" : "History") + "](<" + uri + ">)");
    }
    sections.splice(offsets[3]!, endTimeline - offsets[3]!);
    const prior = archive ? archive.split("\n").slice(1,-1).join("\n") : "> [!ad-trace]- " + (zh ? "完整历史" : "History");
    archive = checkpoint("archive", paginateArchive(vault,task.id,[prior,...links].join("\n"), zh ? "历史" : "History"));
  }
  if (archive) sections.push(archive);
  return sections.join("\n\n") + "\n";
}

function isInside(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

function safeDestination(root: string, mirrorPath: string): string {
  const vault = resolve(root);
  const destination = resolve(vault, mirrorPath);
  if (isAbsolute(mirrorPath) || !isInside(vault, destination) || destination === vault) {
    throw new Error(`Invalid task mirror path "${mirrorPath}".`);
  }
  mkdirSync(vault, { recursive: true });
  // Check an existing ancestor before creating directories beneath it. A
  // symlinked vault is fine, but a subfolder must still lead into that vault.
  const directory = dirname(destination);
  let ancestor = directory;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  if (!isInside(realpathSync(vault), realpathSync(ancestor))) {
    throw new Error(`Task mirror path "${mirrorPath}" leaves the Obsidian vault.`);
  }
  if (existsSync(destination) && !isInside(realpathSync(vault), realpathSync(destination))) throw new Error("卡片越出库目录");
  return destination;
}

function writeNote(root: string, mirrorPath: string, content: string): string {
  const destination = safeDestination(root, mirrorPath);
  const directory = dirname(destination);
  mkdirSync(directory, { recursive: true });
  if (existsSync(destination) && readFileSync(destination, "utf8") === content) return destination;

  const temporary = join(directory, `.agentdeck-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
  return destination;
}

function findMovedNote(vault: string, id: string): string | undefined {
  const matches: string[] = [];
  const visit = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(path, "utf8"));
      if (header?.[1]?.includes(id) && parse(header[1])?.task_id === id) matches.push(path);
    }
  };
  for (const folder of cardFolders) visit(safeDestination(vault, folder));
  if (matches.length > 1) throw new Error("同一 task_id 存在多张卡片，请核对：" + matches.join("、"));
  return matches[0];
}

export function syncObsidianTaskNote(
  taskId: string,
  projectRoot: string,
  obsidianRoot = process.env.AGENTDECK_OBSIDIAN_DIR,
  options: { code?: string; stateDir?: string; projectRoutingPath?: string; projectName?: string } = {},
): string | undefined {
  if (!obsidianRoot) return undefined;
  const stateDir = getAgentDeckPaths(projectRoot, options.stateDir).agentDeckDir;
  taskId = resolveTaskId(taskId, obsidianRoot, options.projectRoutingPath, stateDir);

  const database = openDatabase(projectRoot, stateDir);
  try {
    // SQLite queues writers across CLI and MCP processes. Take the write lock
    // before reading either table and keep it through the atomic rename so an
    // older snapshot cannot overwrite a newer note for the same task.
    database.exec("BEGIN IMMEDIATE");
    const task = database.prepare(`
      SELECT id, project_name, title, status, agent, model_tier, model_override, observed_model, effort,
             created_by, updated_by, source_root, worktree_path, session_id, caller_agent,
             prompt, result, error, log_path, mirror_path, no_card, anchor_json, parent_id, changed_files_json, permission, created_at, updated_at
      FROM tasks WHERE id = ?
    `).get(taskId) as unknown as TaskNoteRow | undefined;
    if (!task) throw new Error(`Unknown task "${taskId}".`);
    if (task.no_card) {
      database.exec("COMMIT");
      return undefined;
    }

    const commands = readStagedCommands(database, { taskId });
    const source = task.source_root ?? projectRoot;
    const routes = loadProjectRoutes(projectRoot, options.projectRoutingPath, stateDir);
    const candidate = candidateProject(source, routes, projectRoot);

    const lang = resolveDeckLang({ projectRoot, vaultRoot: obsidianRoot, stateDir });
    const labels = deckLabels[lang];
    const inbox = resolveInboxFolder(obsidianRoot, lang);
    const aliases = loadProjectRoutes(obsidianRoot, options.projectRoutingPath).aliases ?? {};
    const assignedProject = task.project_name && (aliases[task.project_name] ?? task.project_name);
    const existingProjectCard = Object.values(deckLabels).some(label => task.mirror_path?.startsWith(label.projects + "/"));
    // Project routing derives from the workspace and verified deliveries.
    task.project_name = options.projectName ?? (options.code
      ? candidate ?? assignedProject ?? null
      : assignedProject === candidate || existingProjectCard ? assignedProject : null);
    if (task.mirror_path && !existingProjectCard && task.project_name && !options.code && !options.projectName) {
      const name = task.project_name;
      const registered = routes.roots?.[name] || routes.codes?.[name] || Object.values(routes.aliases ?? {}).includes(name);
      if (!registered && !existsSync(join(obsidianRoot, labels.projects, safeSegment(name, labels.project)))) {
        task.project_name = null;
      }
    }
    let original = task.mirror_path ? safeDestination(obsidianRoot, task.mirror_path) : undefined;
    const readOwned = (path: string) => {
      if (!existsSync(path)) return undefined;
      const content = readFileSync(path, "utf8");
      const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(content);
      return head && parse(head[1]!)?.task_id === task.id ? content : null;
    };
    let oldText = original ? readOwned(original) : undefined;
    if (!oldText) {
      const moved = findMovedNote(obsidianRoot, taskId);
      if (!moved && oldText === null) throw new Error("原路径属于另一张卡片");
      original = moved;
      oldText = moved ? readOwned(moved) : undefined;
    }
    const oldHeader = oldText && /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(oldText);
    const fields = oldHeader ? (parse(oldHeader[1]!) ?? {}) as Record<string, unknown> : {};
    if (original && (fields.source === "python" || isCoordinatorCardKind(fields.ad_type))) {
      // Python-owned card (history lives in the Markdown file): the SQLite row is only a lineage
      // placeholder/mirror, so never re-render the card from the database.
      database.exec("COMMIT");
      return original;
    }
    if (oldText && typeof fields.status === "string" && typeof fields.updated_at === "string") {
      const mdMs = Date.parse(fields.updated_at);
      const dbMs = Date.parse(task.updated_at);
      if (Number.isFinite(mdMs) && Number.isFinite(dbMs) && mdMs > dbMs) {
        const mdPrimary = canonicalCardStatus(fields.status);
        const dbStatus = mdPrimary === "open" ? "queued" : mdPrimary === "in_progress" ? "running" : mdPrimary;
        const mdUpdatedBy = typeof fields.updated_by === "string" && fields.updated_by.trim()
          ? fields.updated_by.trim()
          : task.updated_by;
        task.status = dbStatus;
        task.updated_at = fields.updated_at;
        task.updated_by = mdUpdatedBy;
        database.prepare("UPDATE tasks SET status = ?, updated_at = ?, updated_by = ? WHERE id = ?")
          .run(dbStatus, fields.updated_at, mdUpdatedBy ?? null, taskId);
      }
    }
    const assigned = reserveTaskCode(obsidianRoot, task.id, task.project_name ?? "", task.parent_id ?? undefined, options.code, options.projectRoutingPath, stateDir);
    if (assigned.parent && !task.project_name) {
      task.project_name = findTaskCard(obsidianRoot, assigned.parent, options.projectRoutingPath, stateDir)?.project || null;
    }
    const folder = task.project_name?.trim()
      ? labels.projects + "/" + safeSegment(task.project_name, labels.project)
      : inbox;
    const oldPath = original && notePath(relative(obsidianRoot, original));
    const oldName = original && basename(original);
    const formerTitle = oldName && (/^\d{8}_/.test(oldName) ||
      codeFromCardPath(oldName, cardCodePattern(loadCardPolicy(obsidianRoot, undefined, stateDir).numbering)))
      ? oldName.slice(oldName.indexOf("_") + 1).replace(/\.md$/i, "")
      : undefined;
    const mirrorPath = oldPath && (oldPath.startsWith(folder + "/") || fields.project === task.project_name)
      && fields.code === assigned.code
      ? oldPath : `${folder}/${assigned.code}_${formerTitle ?? safeSegment(taskTitle(task), "任务")}.md`;
    const target = safeDestination(obsidianRoot, mirrorPath);
    const targetText = readOwned(target);
    if (targetText === null) throw new Error("目标卡片名称冲突：" + mirrorPath);
    const previous = oldText ?? targetText ?? "";
    const manual = manualSection(previous);
    const extra: NoteMetadata = { code: assigned.code };
    const effectiveCardStatus = canonicalCardStatus(task.status);
    if (!["completed", "closed", "cancelled"].includes(effectiveCardStatus)) {
      for (const flagKey of ["blocked", "async", "orphaned", "needs_reassignment", "needs_decision"] as const) {
        if (fields[flagKey] === true) extra[flagKey] = true;
      }
    }
    const relations: TaskRelations = {};
    const existingParent = typeof fields.parent === "string" && fields.parent.trim() ? fields.parent.trim() : undefined;
    const coordinator = existingParent ? findVaultCard(obsidianRoot, existingParent, stateDir) : undefined;
    const parentCode = coordinator?.adType === "sub_hub" ? existingParent : assigned.parent ?? existingParent;
    for (const key of Object.keys(relationLabels)) {
      const value = key === "parent" ? (coordinator?.adType === "sub_hub" ? parentCode
        : [fields.parent, assigned.parent, task.parent_id]) : fields[key];
      const values = Array.isArray(value) ? value : [value];
      const normalized = values
        .filter((entry): entry is string => {
          if (typeof entry !== "string" || !entry.trim()) return false;
          if (key === "merged_task_ids" && entry.trim() === task.id) return false;
          return true;
        })
        .map(entry => relationLink(entry, obsidianRoot))
        .filter((entry): entry is string => Boolean(entry));
      if (normalized.length) {
        relations[key] = [...new Set(normalized)];
        if (!frontmatterPreservedRelations.has(key)) {
          extra[key] = relations[key].length === 1 && !Array.isArray(value) ? relations[key][0]! : relations[key];
        }
      }
    }
    if (parentCode) extra.parent = parentCode;
    if (Array.isArray(fields.merged_task_ids)) {
      const mergedIds = fields.merged_task_ids.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()));
      if (mergedIds.length) extra.merged_task_ids = [...new Set(mergedIds)];
    }
    if (assigned.aliases.length) extra.aliases = assigned.aliases;
    for (const key of ["reviewer_agent", "collaboration_id", "collaborator_agent", "collaboration_state",
      "legacy_name", "legacy_path", "initial_card", "raw_key"]) {
      if (typeof fields?.[key] === "string") extra[key] = fields[key];
    }
    if (!extra.legacy_name && oldName && /^\d{8}_/.test(oldName)) extra.legacy_name = oldName;
    const oldPaths = Array.isArray(fields.legacy_paths) ? fields.legacy_paths.filter(
      (entry): entry is string => typeof entry === "string",
    ) : [];
    if (oldPath && oldPath !== mirrorPath) oldPaths.push(oldPath);
    if (oldPaths.length) extra.legacy_paths = [...new Set(oldPaths)];
    const messages = database.prepare("SELECT role, content, created_at FROM task_messages WHERE task_id=? ORDER BY id").all(taskId) as unknown as Message[];
    const messageRounds = messages.filter(message => message.role === "user").length;
    const round = Math.max(1, messageRounds);
    if (messageRounds) extra.delivery_round = round;
    if (typeof fields.review_status === "string" && Object.hasOwn(reviewLabels, fields.review_status)) {
      // A migrated multi-round card has no evidence of which delivery was reviewed.
      const legacyRounds = previous.split("<!-- ad:interactions -->").at(-1)?.match(/^<!-- round:\d+ -->\r?$/gm)?.length ?? 0;
      const taggedRound = Number(fields.delivery_round);
      const reviewedRound = Number.isSafeInteger(taggedRound) && taggedRound > 0 && taggedRound <= round
        ? taggedRound : legacyRounds <= 1 ? 1 : 0;
      database.prepare(`INSERT INTO task_reviews(task_id, delivery_round, status, reviewer) VALUES(?,?,?,?)
        ON CONFLICT(task_id, delivery_round) DO UPDATE SET status=excluded.status, reviewer=excluded.reviewer`)
        .run(taskId, reviewedRound, fields.review_status, extra.reviewer_agent ?? null);
    }
    const reviews = database.prepare("SELECT delivery_round, status, reviewer FROM task_reviews WHERE task_id=? ORDER BY delivery_round")
      .all(taskId) as unknown as DeliveryReview[];
    const current = reviews.find(review => review.delivery_round === round);
    const reviewer = current?.reviewer ?? [...reviews].reverse().find(review => review.reviewer)?.reviewer;
    if (reviewer && !extra.reviewer_agent) extra.reviewer_agent = reviewer;
    if (reviews.length || extra.reviewer_agent) {
      extra.review_status = current?.status ?? "pending";
      if (!current) database.prepare("INSERT INTO task_reviews(task_id,delivery_round,status,reviewer) VALUES(?,?,'pending',?)")
        .run(taskId, round, extra.reviewer_agent ?? null);
    }
    const runs = database.prepare("SELECT id, effective_prompt, agent_reply, transfer_reason, agent, model, effort, model_tier, status, started_at, finished_at, resumed, usage_json, error FROM task_runs WHERE task_id=? ORDER BY id").all(taskId) as unknown as Run[];
    const webNotes = database.prepare("SELECT id, agent_id, kind, content, created_at FROM task_web_notes WHERE task_id=? ORDER BY id").all(taskId) as unknown as WebNoteRow[];
    const pendingHandoffNotice = database
      .prepare("SELECT 1 FROM notices WHERE task_id = ? AND kind = 'web_handoff' AND delivered_at IS NULL LIMIT 1")
      .get(taskId);
    if (pendingHandoffNotice && task.status !== "closed" && task.status !== "cancelled") {
      extra.handoff_pending = 1;
    }
    const children = (database.prepare(`SELECT id, agent, status, prompt, result, error, session_id, model_override, observed_model,
        model_tier, effort, permission, reassignments, handoff_reason, rework_of, changed_files_json, created_at
      FROM tasks WHERE parent_id = ? AND COALESCE(no_card, 0) = 1 ORDER BY created_at, id`).all(taskId) as unknown as Array<Omit<NoCardChild, "runs">>)
      .map((child) => ({
        ...child,
        messages: database.prepare("SELECT role, content, created_at FROM task_messages WHERE task_id=? ORDER BY id")
          .all(child.id) as unknown as Message[],
        runs: database.prepare("SELECT id, effective_prompt, agent_reply, transfer_reason, agent, model, effort, model_tier, status, started_at, finished_at, usage_json, error FROM task_runs WHERE task_id=? ORDER BY id")
          .all(child.id) as unknown as NoCardChild["runs"],
      }));
    const content = renderNote(obsidianRoot, task, commands, projectRoot, messages, runs, manual, extra, reviews.filter(review => review.delivery_round !== round), relationsSection(relations, obsidianRoot, labels), previous, webNotes, children, labels, inbox);
    if (original && original !== target && oldText !== undefined) {
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) throw new Error("重分类目标已存在，请核对卡片");
      renameSync(original, target);
    }
    let destination: string;
    try {
      destination = writeNote(obsidianRoot, mirrorPath, content);
    } catch (error) {
      if (original && original !== target && oldText !== undefined) renameSync(target, original);
      throw error;
    }
    database.prepare("UPDATE tasks SET mirror_path = ?, project_name = ? WHERE id = ?").run(mirrorPath, task.project_name, taskId);
    database.exec("COMMIT");
    try {
      // A mirror write affects its source and destination directories, including an inbox promotion.
      const projects = new Set([fields.project, task.project_name].filter(
        (project): project is string => typeof project === "string" && Boolean(project.trim()),
      ));
      refreshWorkbench(projectRoot, obsidianRoot, undefined, undefined, projects);
    } catch {
      // Best-effort workbench refresh.
    }
    return destination;
  } finally {
    database.close();
  }
}

export function rebuildObsidianTaskNotes(
  projectRoot: string,
  options: { taskId?: string; obsidianRoot?: string } = {},
): string[] {
  const obsidianRoot = options.obsidianRoot ?? process.env.AGENTDECK_OBSIDIAN_DIR;
  if (!obsidianRoot) return [];
  if (options.taskId !== undefined) {
    return [syncObsidianTaskNote(options.taskId, projectRoot, obsidianRoot)!];
  }
  const database = openDatabase(projectRoot);
  let taskIds: string[];
  try {
    taskIds = database.prepare("SELECT id FROM tasks WHERE COALESCE(no_card, 0) = 0 ORDER BY created_at, id").all().map(({ id }) => id as string);
  } finally {
    database.close();
  }
  return taskIds.map((taskId) => syncObsidianTaskNote(taskId, projectRoot, obsidianRoot)).filter((p): p is string => Boolean(p));
}

/** Rebuild or sync the SQLite `tasks` query index from Markdown vault cards without touching runtime tables. */
export function rebuildTaskIndexFromCards(
  projectRoot: string,
  obsidianRoot = process.env.AGENTDECK_OBSIDIAN_DIR,
  stateDir?: string,
): { scanned: number; inserted: number; updated: number; skipped: number } {
  if (!obsidianRoot) return { scanned: 0, inserted: 0, updated: 0, skipped: 0 };
  const resolvedStateDir = getAgentDeckPaths(projectRoot, stateDir).agentDeckDir;
  const nowIso = new Date().toISOString();
  let scanned = 0;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  const database = openDatabase(projectRoot, resolvedStateDir);
  try {
    database.exec("BEGIN IMMEDIATE");
    // Scan cards and re-read frontmatter inside the SQLite write lock so concurrent writers cannot drift.
    const cards = listVaultCards(obsidianRoot, resolvedStateDir);
    const selectStmt = database.prepare("SELECT id, updated_at FROM tasks WHERE id = ?");
    const insertStmt = database.prepare(`
      INSERT INTO tasks (
        id, agent, prompt, status, project_name, title,
        task_file, log_path, source_root, mirror_path, no_card, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 0, ?, ?)
    `);
    const updateStmt = database.prepare(`
      UPDATE tasks
      SET status = ?, title = COALESCE(?, title), prompt = CASE WHEN id LIKE 'plan-%' THEN COALESCE(?, prompt) ELSE prompt END, project_name = ?, mirror_path = ?, updated_at = ?
      WHERE id = ?
    `);

    for (const card of cards) {
      scanned += 1;
      if (isCoordinatorCardKind(card.adType) || !card.taskId) {
        skipped += 1;
        continue;
      }
      let fm: Record<string, unknown> = {};
      try {
        const text = readFileSync(safeDestination(obsidianRoot, card.relativePath), "utf8");
        const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
        if (header?.[1]) {
          const parsed = parse(header[1]) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            fm = parsed as Record<string, unknown>;
          }
        }
      } catch {
        // Fallback cleanly to card summary metadata.
      }
      const freshStatus = typeof fm.status === "string" && fm.status.trim() ? fm.status.trim().toLowerCase() : card.status;
      const freshTitle = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : card.title;
      const freshProject = typeof fm.project === "string" && fm.project.trim() ? fm.project.trim() : card.project;
      const freshUpdatedAt = typeof fm.updated_at === "string" && fm.updated_at.trim() ? fm.updated_at.trim() : card.updatedAt;
      const primaryStatus = canonicalCardStatus(freshStatus);
      const dbStatus = primaryStatus === "open" ? "queued" : primaryStatus === "in_progress" ? "running" : primaryStatus;
      const updatedAt = freshUpdatedAt ?? nowIso;
      const createdAt = typeof fm.created_at === "string" && fm.created_at.trim() ? fm.created_at.trim() : updatedAt;
      const agent = typeof fm.agent === "string" && fm.agent.trim() ? fm.agent.trim() : "codex";

      const existing = selectStmt.get(card.taskId) as { id: string; updated_at: string } | undefined;
      if (!existing) {
        insertStmt.run(
          card.taskId,
          agent,
          freshTitle,
          dbStatus,
          freshProject ?? null,
          freshTitle,
          card.relativePath,
          card.workspace ?? projectRoot,
          card.relativePath,
          createdAt,
          updatedAt,
        );
        inserted += 1;
      } else {
        const dbMs = Date.parse(existing.updated_at);
        const cardMs = Date.parse(updatedAt);
        if (Number.isFinite(dbMs) && Number.isFinite(cardMs) && dbMs > cardMs) {
          skipped += 1;
          continue;
        }
        updateStmt.run(
          dbStatus,
          freshTitle || null,
          freshTitle || null,
          freshProject ?? null,
          card.relativePath,
          updatedAt,
          card.taskId,
        );
        updated += 1;
      }
    }
    database.exec("COMMIT");
    return { scanned, inserted, updated, skipped };
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve original error.
    }
    throw error;
  } finally {
    database.close();
  }
}
