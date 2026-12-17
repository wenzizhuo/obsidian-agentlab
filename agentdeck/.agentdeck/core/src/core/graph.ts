import { cardKind, type CardKind } from "./status-contract.js";
import { parse as parseYaml } from "yaml";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { deckLabels, type DeckLabels } from "./i18n.js";

export const HUB_GOAL_START = "<!-- ad:hub-goal -->";
export const HUB_GOAL_END = "<!-- /ad:hub-goal -->";
export const HUB_CHILDREN_START = "<!-- ad:hub-children -->";
export const HUB_CHILDREN_END = "<!-- /ad:hub-children -->";
export const HUB_NOTES_START = "<!-- ad:hub-notes -->";
export const HUB_NOTES_END = "<!-- /ad:hub-notes -->";
export const HUB_BREADCRUMB_START = "<!-- ad:hub-breadcrumb -->";
export const HUB_BREADCRUMB_END = "<!-- /ad:hub-breadcrumb -->";

const HUB_HEADER_START = "<!-- ad:hub-header -->";
const HUB_HEADER_END = "<!-- /ad:hub-header -->";

export const HUB_STATS_START = "<!-- ad:hub-stats -->";
export const HUB_STATS_END = "<!-- /ad:hub-stats -->";
export const HUB_INIT_START = "<!-- ad:hub-init -->";
export const HUB_INIT_END = "<!-- /ad:hub-init -->";
export const HUB_CARDS_START = "<!-- ad:hub-cards -->";
export const HUB_CARDS_END = "<!-- /ad:hub-cards -->";

export interface ProjectHubInitInfo {
  projectCode?: string;
  workspace?: string;
  initializedAt?: string;
  goal?: string;
  notes?: string;
}

export interface UpsertProjectHubOptions {
  obsidianDir: string;
  projectName: string;
  cards: ProjectHubCard[];
  labels: DeckLabels;
  initInfo?: ProjectHubInitInfo;
  onBeforeWrite?: (filePath: string, nextContent: string) => void;
}

export interface UpsertProjectHubResult {
  fullPath: string;
  relativePath: string;
  created: boolean;
  updated: boolean;
}

export interface GraphColorGroup {
  query: string;
  color: {
    a: number;
    rgb: number;
  };
}

export interface ObsidianGraphConfig {
  "collapse-filter": boolean;
  search: string;
  showTags: boolean;
  showAttachments: boolean;
  hideUnresolved: boolean;
  showOrphans: boolean;
  "collapse-color-groups": boolean;
  colorGroups: GraphColorGroup[];
  "collapse-display": boolean;
  showArrow: boolean;
  textFadeMultiplier: number;
  nodeSizeMultiplier: number;
  lineSizeMultiplier: number;
  "collapse-forces": boolean;
  centerStrength: number;
  repelStrength: number;
  linkStrength: number;
  linkDistance: number;
  scale: number;
  close: boolean;
}

export interface ObsidianLocalGraphPreset {
  search: string;
  showTags: boolean;
  showAttachments: boolean;
  hideUnresolved: boolean;
  localJumps: number;
  localBacklinks: boolean;
  localForelinks: boolean;
  localInterlinks: boolean;
  colorGroups: GraphColorGroup[];
  showArrow: boolean;
  textFadeMultiplier: number;
  nodeSizeMultiplier: number;
  lineSizeMultiplier: number;
  centerStrength: number;
  repelStrength: number;
  linkStrength: number;
  linkDistance: number;
}

export interface AgentDeckGraphPresetBundle {
  version: number;
  hash: string;
  global: ObsidianGraphConfig;
  local: ObsidianLocalGraphPreset;
}

export interface ProjectHubCard {
  code?: string;
  taskId?: string;
  adType?: CardKind;
  parent?: string;
  aliases?: string[];
  legacyPaths?: string[];
  title: string;
  project?: string;
  status: string;
  reviewStatus?: string;
  handoffPending: boolean;
  hasPendingCommands: boolean;
  stagedCommandsCount: number;
  updatedMs: number;
  relativePath: string;
}

export interface EnsureGraphConfigResult {
  updated: boolean;
  path: string;
  presetPath?: string;
  reason: "created" | "upgraded-default" | "forced" | "preserved";
}

export interface SyncProjectHubsResult {
  updatedCount: number;
  updatedPaths: string[];
  hubTargets: Map<string, string>;
}

/**
 * Curated Morandi / Catppuccin mineral-pastel galaxy colors for Global Graph
 * (1 cohesive, low-glare hue per project; harmonious on both dark and light canvases).
 */
export const PROJECT_GALAXY_PALETTE = [
  "#B4A7F5", // Soft Lavender
  "#7EC8A0", // Sage Green
  "#7FB4CA", // Glacier Mist Blue
  "#D98FA0", // Dusty Rose
  "#E0A370", // Warm Apricot Sand
  "#8CC8C4", // Muted Turquoise
  "#C4B382", // Oat Gold
  "#A3B8D9", // Morning Periwinkle
] as const;

const DEFAULT_GRAPH_SEARCH =
  '-path:"AGENTS.md" -path:"CLAUDE.md" -path:"任务索引.base" -path:"Tasks.base" -[status:cancelled]';

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function atomicWrite(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, content, "utf8");
  renameSync(tempPath, targetPath);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sanitizeHubFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").replace(/\s+/g, " ").trim();
  const safe = cleaned.replace(/^[. ]+|[. ]+$/g, "") || "Project";
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(safe) ? `_${safe}` : safe;
}

export function hexToRgbInt(hex: string): number {
  const normalized = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return Number.parseInt(normalized, 16);
}

export interface DiscoveredProjectFolder {
  name: string;
  folderPath: string;
  color?: string;
}

const HEX_COLOR_RE = /^#?[0-9a-fA-F]{6}$/;

function readProjectHubColor(hubPath: string): string | undefined {
  if (!existsSync(hubPath)) return undefined;
  let raw = "";
  try {
    raw = readFileSync(hubPath, "utf8");
  } catch {
    return undefined;
  }
  const normalized = raw.replaceAll("\r\n", "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) return undefined;
  const lineMatch = /^graph_color\s*:\s*(.+)$/m.exec(fmMatch[1]!);
  if (!lineMatch) return undefined;
  let value = lineMatch[1]!.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (!HEX_COLOR_RE.test(value)) return undefined;
  return `#${value.replace(/^#/, "").toUpperCase()}`;
}

/** Discover actual project folders in both zh (`项目/`) and en (`Projects/`) layouts. */
export function discoverProjectFolders(obsidianDir?: string): DiscoveredProjectFolder[] {
  if (!obsidianDir || !existsSync(obsidianDir)) return [];
  const seen = new Map<string, DiscoveredProjectFolder>();
  for (const { projects } of Object.values(deckLabels)) {
    const dir = join(obsidianDir, projects);
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const key = entry.name.toLowerCase();
        if (!seen.has(key)) {
          const hubPath = join(dir, entry.name, `${sanitizeHubFileName(entry.name)}.md`);
          const color = readProjectHubColor(hubPath);
          seen.set(key, {
            name: entry.name,
            folderPath: `${projects}/${entry.name}`,
            ...(color ? { color } : {}),
          });
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * Global Graph color groups — Morandi / Catppuccin macro map:
 * - Dashboard anchor: Warm Ivory Gold (#E6C384)
 * - 1 cohesive mineral-pastel color per project (`path:"项目/<Name>/"` or `Projects/<Name>/`)
 * - 1 calm matte charcoal-slate color for Inbox / Other Tasks (`#565F73`)
 */
export function buildGlobalProjectColorGroups(projects: DiscoveredProjectFolder[] = []): GraphColorGroup[] {
  const group = (query: string, hex: string): GraphColorGroup => ({
    query,
    color: { a: 1, rgb: hexToRgbInt(hex) },
  });

  const groups: GraphColorGroup[] = [
    group('path:"工作台.md" OR path:"Dashboard.md"', "#E6C384"),
  ];

  projects.forEach((proj, idx) => {
    const customColor = proj.color?.trim();
    const color =
      customColor && HEX_COLOR_RE.test(customColor)
        ? customColor
        : PROJECT_GALAXY_PALETTE[idx % PROJECT_GALAXY_PALETTE.length]!;
    const escapedPath = proj.folderPath.replaceAll('"', '\\"');
    groups.push(group(`path:"${escapedPath}/"`, color));
  });

  if (projects.length === 0) {
    groups.push(group("[ad_type:project_hub]", "#B4A7F5"));
  }

  groups.push(group('path:"其他任务/" OR path:"Other Tasks/" OR path:"Inbox/"', "#565F73"));
  return groups;
}

/**
 * Local Graph color groups — Morandi / Catppuccin micro task-status radar:
 * Shows the live execution status of each connected neighbor around the active card.
 */
export function buildLocalStatusColorGroups(): GraphColorGroup[] {
  const group = (query: string, hex: string): GraphColorGroup => ({
    query,
    color: { a: 1, rgb: hexToRgbInt(hex) },
  });

  return [
    group('path:"工作台.md" OR path:"Dashboard.md"', "#9CABCA"),
    group("[ad_type:project_hub]", "#E6C384"),
    group(
      "[status:blocked] OR [status:failed] OR [status:orphaned] OR [status:needs_reassignment]",
      "#E06C75",
    ),
    group("[status:in_progress] OR [status:running]", "#6BA6E8"),
    group("[status:async]", "#6CC6C0"),
    group("[status:completed]", "#E5A46B"),
    group("[status:open] OR [status:queued]", "#89C997"),
    group("[status:deferred] OR [status:paused]", "#B89CE0"),
    group("[status:closed]", "#6E788B"),
  ];
}

/**
 * Global Graph View preset:
 * - Compact, balanced constellation (`centerStrength: 0.72`, `repelStrength: 8.5`, `linkDistance: 105`)
 * - Pure per-project colors + prominent Dashboard gold center + uniform Inbox slate
 * - Preserves orphans (`showOrphans: true`) and reveals short labels cleanly as you zoom (`textFadeMultiplier: 0.25`)
 *   while Deck Office keeps Dashboard & Project Hub labels always visible and boosts their hub sizes
 */
export function buildDefaultGraphConfig(projects: DiscoveredProjectFolder[] = []): ObsidianGraphConfig {
  return {
    "collapse-filter": true,
    search: DEFAULT_GRAPH_SEARCH,
    showTags: false,
    showAttachments: false,
    hideUnresolved: true,
    showOrphans: true,
    "collapse-color-groups": true,
    colorGroups: buildGlobalProjectColorGroups(projects),
    "collapse-display": true,
    showArrow: true,
    textFadeMultiplier: 0.25,
    nodeSizeMultiplier: 1.35,
    lineSizeMultiplier: 0.9,
    "collapse-forces": true,
    centerStrength: 0.72,
    repelStrength: 8.5,
    linkStrength: 1,
    linkDistance: 105,
    scale: 0.85,
    close: true,
  };
}

/**
 * Corner-friendly Local Graph preset:
 * - 1-hop direct radial neighborhood (`localJumps: 1`, `localInterlinks: false`)
 * - Colored strictly by task status (`buildLocalStatusColorGroups`)
 * - Always displays concise node labels (`textFadeMultiplier: -2.0`) paired with
 *   Deck Office short-label rendering so small corner panes stay immediately readable without hovering
 */
export function buildDefaultLocalGraphPreset(): ObsidianLocalGraphPreset {
  return {
    search: DEFAULT_GRAPH_SEARCH,
    showTags: false,
    showAttachments: false,
    hideUnresolved: true,
    localJumps: 1,
    localBacklinks: true,
    localForelinks: true,
    localInterlinks: false,
    colorGroups: buildLocalStatusColorGroups(),
    showArrow: true,
    textFadeMultiplier: -2.0,
    nodeSizeMultiplier: 1.1,
    lineSizeMultiplier: 0.85,
    centerStrength: 0.55,
    repelStrength: 14,
    linkStrength: 0.9,
    linkDistance: 120,
  };
}

export function buildGraphPresetBundle(projects: DiscoveredProjectFolder[] = []): AgentDeckGraphPresetBundle {
  const globalCfg = buildDefaultGraphConfig(projects);
  const localCfg = buildDefaultLocalGraphPreset();
  const payload = { version: 4, global: globalCfg, local: localCfg };
  const hash = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex").slice(0, 16);
  return { ...payload, hash };
}

/** Detect an untouched Obsidian factory-default graph.json that can be safely upgraded. */
export function isDefaultEmptyGraphConfig(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const cfg = raw as Record<string, unknown>;
  const groups = cfg.colorGroups;
  const hasGroups = Array.isArray(groups) && groups.length > 0;
  const hasSearch = typeof cfg.search === "string" && cfg.search.trim().length > 0;
  return !hasGroups && !hasSearch && cfg.showArrow !== true && cfg.hideUnresolved !== true;
}

/**
 * Write the non-Obsidian-managed preset file `.agentdeck/state/graph-preset.json`
 * so Deck Office can sync native Global & Local Graph views in-process without
 * Obsidian's in-memory flush clobbering disk edits.
 */
export function writeGraphPresetBundle(
  obsidianDir: string,
  stateDir?: string,
  projects = discoverProjectFolders(obsidianDir),
): { path: string; updated: boolean; bundle: AgentDeckGraphPresetBundle } {
  const resolvedState = stateDir ?? join(obsidianDir, ".agentdeck", "state");
  const presetPath = join(resolvedState, "graph-preset.json");
  const bundle = buildGraphPresetBundle(projects);
  const nextContent = `${JSON.stringify(bundle, null, 2)}\n`;
  let existing = "";
  if (existsSync(presetPath)) {
    try {
      existing = readFileSync(presetPath, "utf8");
    } catch {
      existing = "";
    }
  }
  if (existing !== nextContent) {
    atomicWrite(presetPath, nextContent);
    return { path: presetPath, updated: true, bundle };
  }
  return { path: presetPath, updated: false, bundle };
}

export function ensureGraphConfig(
  obsidianDir: string,
  options: { force?: boolean; stateDir?: string } = {},
): EnsureGraphConfigResult {
  const projects = discoverProjectFolders(obsidianDir);
  const preset = writeGraphPresetBundle(obsidianDir, options.stateDir, projects);
  const graphPath = join(obsidianDir, ".obsidian", "graph.json");
  const nextContent = `${JSON.stringify(preset.bundle.global, null, 2)}\n`;

  if (!existsSync(graphPath)) {
    atomicWrite(graphPath, nextContent);
    return { updated: true, path: graphPath, presetPath: preset.path, reason: "created" };
  }

  let existingRaw = "";
  let parsed: unknown;
  try {
    existingRaw = readFileSync(graphPath, "utf8");
    parsed = JSON.parse(existingRaw.replace(/^\uFEFF/, ""));
  } catch {
    if (!options.force) {
      return { updated: false, path: graphPath, presetPath: preset.path, reason: "preserved" };
    }
  }

  if (options.force) {
    if (existingRaw === nextContent) {
      return { updated: false, path: graphPath, presetPath: preset.path, reason: "preserved" };
    }
    atomicWrite(graphPath, nextContent);
    return { updated: true, path: graphPath, presetPath: preset.path, reason: "forced" };
  }

  if (isDefaultEmptyGraphConfig(parsed)) {
    atomicWrite(graphPath, nextContent);
    return { updated: true, path: graphPath, presetPath: preset.path, reason: "upgraded-default" };
  }

  return { updated: false, path: graphPath, presetPath: preset.path, reason: "preserved" };
}

function hubBlock(markdown: string, start: string, end: string): string | undefined {
  const lineMarker = (marker: string) => new RegExp("^" + marker + "(?=\\r?$)", "m");
  const notesStart = start === HUB_NOTES_START ? -1 : markdown.search(lineMarker(HUB_NOTES_START));
  const managed = notesStart < 0 ? markdown : markdown.slice(0, notesStart);
  const first = managed.search(lineMarker(start));
  if (first < 0) return undefined;
  const from = first + start.length;
  const last = managed.slice(from).search(lineMarker(end));
  return last < 0 ? undefined : managed.slice(from, from + last);
}

function block(start: string, end: string, content: string): string {
  return [start, content.trimEnd(), end].join("\n");
}

export function replaceHubBlock(markdown: string, start: string, end: string, content: string): string {
  const previous = hubBlock(markdown, start, end);
  return previous === undefined ? markdown : markdown.replace(start + previous + end, () => block(start, end, content));
}

export function hubLabel(labels: DeckLabels, key: string, en: string, zh: string): string {
  return (labels.projectHub as Record<string, string>)[key] ?? (labels === deckLabels.en ? en : zh);
}

export function subHubStatusLabel(labels: DeckLabels, status: string): string {
  return status === "archived"
    ? hubLabel(labels, "archivedStatus", "Archived", "已归档")
    : hubLabel(labels, "activeStatus", "Active", "有效");
}

function referenceKey(value: string): string {
  return normalizeSlashes(value.trim().replace(/^\[\[|\]\]$/g, "").split(/[|#]/, 1)[0]!)
    .replace(/^\.\//, "").replace(/\.md$/i, "").toLowerCase();
}

export function coordinatorParent(cards: ProjectHubCard[], reference: string | undefined): ProjectHubCard | undefined {
  if (!reference) return undefined;
  const key = referenceKey(reference);
  return cards.find(card => [
    card.code, card.taskId, card.relativePath, basename(card.relativePath), ...(card.aliases ?? []), ...(card.legacyPaths ?? []),
  ].some(value => value && referenceKey(value) === key));
}

export function resolveProjectHubPath(
  obsidianDir: string,
  projectName: string,
  projCards: ProjectHubCard[],
  labels: DeckLabels,
): { fullPath: string; relativePath: string } {
  const knownProjectRoots = new Set(Object.values(deckLabels).map((d) => d.projects));
  let folderRoot = labels.projects;
  let folderName = sanitizeHubFileName(projectName);

  for (const card of projCards) {
    const parts = normalizeSlashes(card.relativePath).split("/");
    if (parts.length >= 3 && knownProjectRoots.has(parts[0]!)) {
      folderRoot = parts[0]!;
      folderName = parts[1]!;
      break;
    }
  }

  const fileName = `${sanitizeHubFileName(folderName)}.md`;
  const fullPath = join(obsidianDir, folderRoot, folderName, fileName);
  const relativePath = normalizeSlashes(relative(obsidianDir, fullPath));
  return { fullPath, relativePath };
}

const numberedHubCode = /^[^-]+-([a-z][a-z0-9]*(?:\.(?:0|[1-9]\d*))+)$/i;

export function hubDisplayTitle(code: string | undefined, title: string): string {
  const label = title.replace(/\r?\n/g, " ").trim();
  const shortCode = numberedHubCode.exec(code ?? "")?.[1];
  if (!shortCode || !label.toLowerCase().startsWith(shortCode.toLowerCase())) return label;
  const suffix = label.slice(shortCode.length);
  if (!/^[\s·:：–—-]/u.test(suffix)) return label;
  return suffix.replace(/^[\s·:：–—-]+/u, "") || label;
}

function hubLink(card: ProjectHubCard, includeCode = false): string {
  const target = normalizeSlashes(card.relativePath).replace(/\.md$/i, "");
  const title = hubDisplayTitle(card.code, card.title);
  const display = (includeCode && card.code ? card.code + " · " + title : title)
    .replaceAll("|", "｜").replaceAll("[", "（").replaceAll("]", "）");
  return '[[' + target + '|' + display + ']]';
}

function renderHubChildren(cards: ProjectHubCard[], labels: DeckLabels): string {
  const numbered = (code?: string) => /^[^-]+-(?:[a-z][a-z0-9]*(?:\.\d+)+|\d+)$/i.test(code ?? "");
  const children = [...cards].sort((a, b) => {
    const aNumbered = numbered(a.code);
    const bNumbered = numbered(b.code);
    if (aNumbered !== bNumbered) return aNumbered ? -1 : 1;
    return (a.code ?? "").localeCompare(b.code ?? "", "en", { numeric: true });
  });
  const rows = children.map((card) => {
    const coordinator = card.adType === "sub_hub";
    const type = coordinator ? labels.projectHub.coordinatorRole : labels.projectHub.taskRole;
    const role = hubRole(type, coordinator ? "coordinator" : "task");
    const code = card.code ? '<span class="ad-code">' + escapeHtml(card.code) + '</span> ' : "";
    return "- " + role + " " + code + hubLink(card);
  });
  return ["## " + labels.projectHub.childrenHeading, "", ...rows].join("\n");
}

function hubRole(label: string, kind: "coordinator" | "task"): string {
  return '<span class="ad-hub-role ad-hub-role-' + kind + '">' + escapeHtml(label) + '</span>';
}

function hubHeader(title: string, labels: DeckLabels, code?: string, initInfo?: ProjectHubInitInfo): string {
  const role = hubRole(code ? labels.projectHub.coordinatorRole : labels.projectHub.projectRole, "coordinator");
  const name = '<span class="ad-title">' + escapeHtml(hubDisplayTitle(code, title)) + '</span>';
  if (code) {
    return '<div class="ad-header"><span class="ad-code">' + escapeHtml(code) + '</span> ' + name + ' ' + role + '</div>';
  }
  const hub = labels.projectHub;
  const entries = [
    [hub.codeLabel, initInfo?.projectCode],
    [hub.workspaceLabel, initInfo?.workspace],
    [hub.initializedLabel, initInfo?.initializedAt],
  ];
  const pills = entries.flatMap(([label, value]) => label && value
    ? ['<span><b>' + escapeHtml(label) + '</b> ' + escapeHtml(value) + '</span>'] : []);
  return '<div class="ad-header">' + role + ' ' + name + '</div>' +
    (pills.length ? '\n<div class="ad-meta">' + pills.join("") + '</div>' : "");
}

export function renderHubBreadcrumb(links: string): string {
  // Keep links in the native Markdown paragraph. Obsidian renders HTML span contents verbatim.
  return '<span class="ad-hub-breadcrumb"></span>' + links;
}

export function renderHubGoal(goal: string | undefined, labels: DeckLabels): string {
  const title = "> [!ad-goal] " + labels.projectHub.positioningHeading;
  if (!goal?.trim()) return title;
  return [title, ">", ...goal.trimEnd().split(/\r?\n/).map(line => line ? "> " + line : ">")].join("\n");
}

export function renderHubNotes(notes: string | undefined, labels: DeckLabels): string {
  const marker = notes?.trim() ? "ad-hub-notes-heading" : "ad-hub-notes-heading ad-hub-notes-empty";
  return ['## <span class="' + marker + '">' + labels.projectHub.conclusionsHeading + '</span>', "", notes ?? ""].join("\n");
}

export function subHubBreadcrumb(card: ProjectHubCard, projectCards: ProjectHubCard[], rootPath: string, labels: DeckLabels): string {
  const rootLink = hubLink({ ...card, relativePath: rootPath, title: card.project ?? "", code: undefined });
  const ancestors: string[] = [];
  const seen = new Set([card.relativePath]);
  let parent = coordinatorParent(projectCards, card.parent);
  while (parent && parent.adType !== "project_hub" && !seen.has(parent.relativePath)) {
    seen.add(parent.relativePath);
    ancestors.unshift(hubLink(parent, true));
    parent = coordinatorParent(projectCards, parent.parent);
  }
  return [`← [[${labels.dashboard.replace(/\.md$/i, "")}|${labels.projectHub.backToDashboard}]]`, rootLink, ...ancestors].join(" → ");
}

export function renderSubHubMarkdown(
  frontmatter: string, card: ProjectHubCard, projectCards: ProjectHubCard[], labels: DeckLabels,
  goal?: string, notes?: string,
): string {
  const { relativePath: rootPath } = resolveProjectHubPath(".", card.project!, projectCards, labels);
  return [
    frontmatter.trimEnd(),
    block(HUB_BREADCRUMB_START, HUB_BREADCRUMB_END, renderHubBreadcrumb(subHubBreadcrumb(card, projectCards, rootPath, labels))),
    block(HUB_HEADER_START, HUB_HEADER_END, hubHeader(card.title, labels, card.code)),
    block(HUB_GOAL_START, HUB_GOAL_END, renderHubGoal(goal, labels)),
    block(HUB_CHILDREN_START, HUB_CHILDREN_END, renderHubChildren([], labels)),
    block(HUB_NOTES_START, HUB_NOTES_END, renderHubNotes(notes, labels)),
    "",
  ].join("\n\n");
}

function buildHubBreadcrumb(labels: DeckLabels): string {
  const dashboardBase = labels.dashboard.replace(/\.md$/i, "");
  const baseHref = escapeHtml(`${labels.base}#${labels.workbench.byProject}`);
  const ledgerText = escapeHtml(labels.projectHub.projectLedger);
  // Keep Dashboard as a real wikilink (anchors the project galaxy to Dashboard),
  // while linking Tasks.base via HTML <a> so .base never creates a false center hub in Graph View.
  return `← [[${dashboardBase}|${labels.projectHub.backToDashboard}]] · <a class="internal-link" data-href="${baseHref}" href="${baseHref}">${ledgerText}</a>`;
}

function legacyHubGoal(previous: string, labels: DeckLabels, projectRoot: boolean): { goal: string; history: string[] } {
  const hub = labels.projectHub;
  const lines = previous.trim().split(/\r?\n/);
  if (lines[0] === "## " + hub.positioningHeading || lines[0] === "## " + hub.initHeading) lines.shift();
  const history: string[] = [];
  const goal = lines.flatMap(line => {
    if (!projectRoot) return [line];
    if ([hub.codeLabel, hub.workspaceLabel, hub.initializedLabel].some(label =>
      line.startsWith("- **" + label + "**"))) return [];
    if (line === "> " + hub.emptyPlaceholder) return [];
    const goalPrefix = "- **" + hub.goalLabel + "**";
    if (line.startsWith(goalPrefix)) return [line.slice(goalPrefix.length).replace(/^\s*[:：]\s*/, "")];
    if (line.startsWith("- **" + hub.notesLabel + "**")) {
      history.push(line);
      return [];
    }
    return [line];
  }).join("\n").trim();
  return { goal, history };
}

function upsertHubChrome(markdown: string, breadcrumb: string, header: string, labels: DeckLabels): string {
  const breadcrumbBlock = block(HUB_BREADCRUMB_START, HUB_BREADCRUMB_END, renderHubBreadcrumb(breadcrumb));
  const headerBlock = block(HUB_HEADER_START, HUB_HEADER_END, header);
  const notes = markdown.indexOf(HUB_NOTES_START);
  let managed = notes < 0 ? markdown : markdown.slice(0, notes);
  const suffix = notes < 0 ? "" : markdown.slice(notes);
  if (hubBlock(managed, HUB_BREADCRUMB_START, HUB_BREADCRUMB_END) === undefined) {
    const dashboard = labels.dashboard.replace(/\.md$/i, "");
    const legacyLine = managed.split(/\r?\n/).find(line => line.startsWith('← [[' + dashboard + '|'));
    const frontmatter = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---)(?=\r?\n|$)/.exec(managed)?.[0];
    if (legacyLine) managed = managed.replace(legacyLine, () => breadcrumbBlock);
    else if (frontmatter) managed = frontmatter + "\n\n" + breadcrumbBlock + managed.slice(frontmatter.length);
    else managed = breadcrumbBlock + "\n\n" + managed;
  } else {
    managed = replaceHubBlock(managed, HUB_BREADCRUMB_START, HUB_BREADCRUMB_END, renderHubBreadcrumb(breadcrumb));
  }
  if (hubBlock(managed, HUB_HEADER_START, HUB_HEADER_END) !== undefined) {
    return replaceHubBlock(managed, HUB_HEADER_START, HUB_HEADER_END, header) + suffix;
  }
  const crumbEnd = managed.indexOf(HUB_BREADCRUMB_END) + HUB_BREADCRUMB_END.length;
  const following = managed.slice(crumbEnd);
  const body = following.replace(/^(?:\r?\n)+# [^\r\n]+(?=\r?\n|$)/, "").trimStart();
  return managed.slice(0, crumbEnd) + "\n\n" + headerBlock + "\n\n" + body + suffix;
}

function upsertHubFrontmatterFields(markdown: string, initInfo?: ProjectHubInitInfo): string {
  if (!initInfo) return markdown;
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(markdown);
  if (!match) return markdown;
  const lines = match[2]!.split(/\r?\n/);
  const setField = (key: string, value: string | undefined): void => {
    if (!value) return;
    const serialized = `${key}: ${JSON.stringify(value)}`;
    const idx = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (idx >= 0) lines[idx] = serialized;
    else lines.push(serialized);
  };
  setField("project_code", initInfo.projectCode);
  setField("workspace", initInfo.workspace);
  setField("initialized_at", initInfo.initializedAt);
  return `${match[1]}${lines.join("\n")}${match[3]}${markdown.slice(match[0].length)}`;
}

function buildInitialHubMarkdown(
  projectName: string, children: ProjectHubCard[], labels: DeckLabels, initInfo?: ProjectHubInitInfo,
): string {
  const frontmatter = ["---", "cssclasses:", "  - ad-project-hub", "ad_type: project_hub", "project: " + JSON.stringify(projectName), "---"].join("\n");
  return [
    upsertHubFrontmatterFields(frontmatter, initInfo),
    block(HUB_BREADCRUMB_START, HUB_BREADCRUMB_END, renderHubBreadcrumb(buildHubBreadcrumb(labels))),
    block(HUB_HEADER_START, HUB_HEADER_END, hubHeader(projectName, labels, undefined, initInfo)),
    block(HUB_INIT_START, HUB_INIT_END, renderHubGoal(initInfo?.goal, labels)),
    block(HUB_CHILDREN_START, HUB_CHILDREN_END, renderHubChildren(children, labels)),
    block(HUB_NOTES_START, HUB_NOTES_END, renderHubNotes(initInfo?.notes, labels)),
    "",
  ].join("\n\n");
}

export function upsertProjectHub(options: UpsertProjectHubOptions): UpsertProjectHubResult {
  const { obsidianDir, projectName, cards, labels, initInfo, onBeforeWrite } = options;
  const { fullPath, relativePath } = resolveProjectHubPath(obsidianDir, projectName, cards, labels);
  const children = cards.filter(card => card.adType !== "project_hub" && !card.parent?.trim());
  const exists = existsSync(fullPath);
  const original = exists ? readFileSync(fullPath, "utf8") : "";
  let next = original;
  if (!exists) {
    next = buildInitialHubMarkdown(projectName, children, labels, initInfo);
  } else {
    const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(original);
    const fm = match ? parseYaml(match[1]!) : {};
    const legacy = hubBlock(original, HUB_CARDS_START, HUB_CARDS_END);
    if (cardKind(fm?.ad_type) !== "project_hub" && legacy === undefined) {
      return { fullPath, relativePath, created: false, updated: false };
    }

    const meta = {
      projectCode: initInfo?.projectCode ?? fm?.project_code,
      workspace: initInfo?.workspace ?? fm?.workspace,
      initializedAt: initInfo?.initializedAt ?? fm?.initialized_at,
    };
    next = upsertHubChrome(next, buildHubBreadcrumb(labels), hubHeader(projectName, labels, undefined, meta), labels);
    const oldStats = hubBlock(next, HUB_STATS_START, HUB_STATS_END);
    if (oldStats !== undefined) next = next.replace(HUB_STATS_START + oldStats + HUB_STATS_END, "");
    if (legacy !== undefined) {
      next = next.replace(HUB_CARDS_START + legacy + HUB_CARDS_END,
        () => block(HUB_CHILDREN_START, HUB_CHILDREN_END, renderHubChildren(children, labels)));
    }
    const previous = hubBlock(next, HUB_INIT_START, HUB_INIT_END);
    if (previous === undefined) {
      const initBlock = block(HUB_INIT_START, HUB_INIT_END, renderHubGoal(initInfo?.goal, labels));
      const childrenIndex = next.indexOf(HUB_CHILDREN_START);
      next = childrenIndex < 0 ? next.trimEnd() + "\n\n" + initBlock + "\n"
        : next.slice(0, childrenIndex) + initBlock + "\n\n" + next.slice(childrenIndex);
    } else if (initInfo?.goal !== undefined || !previous.trimStart().startsWith("> [!ad-goal]")) {
      const migrated = legacyHubGoal(previous, labels, true);
      next = replaceHubBlock(next, HUB_INIT_START, HUB_INIT_END, renderHubGoal(initInfo?.goal ?? migrated.goal, labels));
      if (migrated.history.length) {
        const history = "\n\n<!-- ad:hub-initialization-history\n" +
          migrated.history.join("\n").replaceAll("-->", "--&gt;") + "\n-->";
        next = next.replace(HUB_INIT_END, () => HUB_INIT_END + history);
      }
    }
    next = upsertHubFrontmatterFields(next, initInfo);
    if (hubBlock(next, HUB_CHILDREN_START, HUB_CHILDREN_END) === undefined) {
      next = next.trimEnd() + "\n\n" + block(HUB_CHILDREN_START, HUB_CHILDREN_END, renderHubChildren(children, labels)) + "\n";
    } else {
      next = replaceHubBlock(next, HUB_CHILDREN_START, HUB_CHILDREN_END, renderHubChildren(children, labels));
    }
    if (hubBlock(next, HUB_NOTES_START, HUB_NOTES_END) === undefined) {
      next = next.trimEnd() + "\n\n" + block(HUB_NOTES_START, HUB_NOTES_END, renderHubNotes(initInfo?.notes, labels)) + "\n";
    } else if (initInfo?.notes !== undefined) {
      next = replaceHubBlock(next, HUB_NOTES_START, HUB_NOTES_END, renderHubNotes(initInfo.notes, labels));
    }
  }
  if (next !== original) {
    onBeforeWrite?.(fullPath, next);
    atomicWrite(fullPath, next);
  }
  return { fullPath, relativePath, created: !exists, updated: next !== original };
}

/** Refresh project roots and sub-hub directories from the same card snapshot. */
export function syncProjectHubs(
  obsidianDir: string,
  cards: ProjectHubCard[],
  labels: DeckLabels,
  onBeforeWrite?: (filePath: string, nextContent: string) => void,
  onlyProjects?: ReadonlySet<string>,
  createForExecutionOnly = true,
  migrateLegacyHubs = true,
): SyncProjectHubsResult {
  const byProject = new Map<string, ProjectHubCard[]>();
  for (const card of cards) {
    if (!card.project) continue;
    const list = byProject.get(card.project) ?? [];
    list.push(card);
    byProject.set(card.project, list);
  }

  const updatedPaths: string[] = [];
  const hubTargets = new Map<string, string>();
  for (const [projectName, projectCards] of byProject) {
    const { fullPath, relativePath } = resolveProjectHubPath(obsidianDir, projectName, projectCards, labels);
    if (!createForExecutionOnly && !existsSync(fullPath) && !projectCards.some(card => card.adType === "sub_hub")) continue;
    hubTargets.set(projectName, relativePath.replace(/\.md$/i, ""));
    if (onlyProjects && !onlyProjects.has(projectName)) continue;
    // Initial migration is explicit. A background task edit can update an already migrated hub.
    if (!migrateLegacyHubs && existsSync(fullPath) &&
        hubBlock(readFileSync(fullPath, "utf8"), HUB_HEADER_START, HUB_HEADER_END) === undefined) continue;
    const result = upsertProjectHub({ obsidianDir, projectName, cards: projectCards, labels, onBeforeWrite });
    if (result.updated) updatedPaths.push(result.fullPath);

    const childrenByHub = new Map<ProjectHubCard, ProjectHubCard[]>();
    for (const card of projectCards) {
      const parent = coordinatorParent(projectCards, card.parent);
      if (parent?.adType !== "sub_hub" || parent === card || card.adType === "project_hub") continue;
      const children = childrenByHub.get(parent) ?? [];
      children.push(card);
      childrenByHub.set(parent, children);
    }
    for (const card of projectCards) {
      if (card.adType !== "sub_hub") continue;
      const path = join(obsidianDir, card.relativePath);
      const original = readFileSync(path, "utf8");
      const directory = renderHubChildren(childrenByHub.get(card) ?? [], labels);
      let next = replaceHubBlock(original, HUB_CHILDREN_START, HUB_CHILDREN_END, directory);
      if (hubBlock(next, HUB_CHILDREN_START, HUB_CHILDREN_END) === undefined) {
        const childrenBlock = block(HUB_CHILDREN_START, HUB_CHILDREN_END, directory);
        const notesIndex = next.indexOf(HUB_NOTES_START);
        next = notesIndex < 0 ? next.trimEnd() + "\n\n" + childrenBlock + "\n"
          : next.slice(0, notesIndex) + childrenBlock + "\n\n" + next.slice(notesIndex);
      }
      next = upsertHubChrome(next, subHubBreadcrumb(card, projectCards, relativePath, labels), hubHeader(card.title, labels, card.code), labels);
      const previousGoal = hubBlock(next, HUB_GOAL_START, HUB_GOAL_END);
      if (previousGoal !== undefined && !previousGoal.trimStart().startsWith("> [!ad-goal]")) {
        next = replaceHubBlock(next, HUB_GOAL_START, HUB_GOAL_END, renderHubGoal(legacyHubGoal(previousGoal, labels, false).goal, labels));
      }
      if (next === original) continue;
      onBeforeWrite?.(path, next);
      atomicWrite(path, next);
      updatedPaths.push(path);
    }
  }
  return { updatedCount: updatedPaths.length, updatedPaths, hubTargets };
}
