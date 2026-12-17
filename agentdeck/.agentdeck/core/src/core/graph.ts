import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { deckLabels, type DeckLabels } from "./i18n.js";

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
  numberingPrefix?: string;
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

function isAlert(card: ProjectHubCard): boolean {
  return (
    ["blocked", "failed", "orphaned", "needs_reassignment"].includes(card.status) ||
    card.reviewStatus === "failed"
  );
}

function isActive(card: ProjectHubCard): boolean {
  return ["in_progress", "running"].includes(card.status);
}

function isNeedsHuman(card: ProjectHubCard): boolean {
  if (card.status === "closed" || card.status === "cancelled") return false;
  return (
    isAlert(card) ||
    card.stagedCommandsCount > 0 ||
    card.hasPendingCommands ||
    card.handoffPending ||
    (card.status === "completed" && card.reviewStatus === "pending")
  );
}

function urgencyRank(card: ProjectHubCard): number {
  if (isAlert(card)) return 1;
  if (isActive(card)) return 2;
  if (card.status === "completed") return 3;
  if (card.status === "open" || card.status === "queued") return 4;
  if (card.status === "async") return 5;
  if (card.status === "deferred" || card.status === "paused") return 6;
  return 7;
}

function replaceBlock(markdown: string, startTag: string, endTag: string, innerContent: string): string {
  const startIdx = markdown.indexOf(startTag);
  const endIdx = markdown.indexOf(endTag);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) return markdown;
  const before = markdown.slice(0, startIdx + startTag.length);
  const after = markdown.slice(endIdx);
  return `${before}\n${innerContent.trimEnd()}\n${after}`;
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

function formatCardBullet(card: ProjectHubCard, labels: DeckLabels): string {
  const statusMap = labels.statusLabels as Record<string, string>;
  const badge = statusMap[card.status] ?? card.status;
  const target = normalizeSlashes(card.relativePath).replace(/\.md$/i, "");
  const display = (card.code ? `${card.code} · ${card.title}` : card.title)
    .replaceAll("|", "｜")
    .replaceAll("[", "（")
    .replaceAll("]", "）");
  return `- \`${badge}\` [[${target}|${display}]]`;
}

function renderHubStatsBlock(projCards: ProjectHubCard[], labels: DeckLabels): string {
  const hub = labels.projectHub;
  const activeCount = projCards.filter(isActive).length;
  const humanCount = projCards.filter(isNeedsHuman).length;
  const asyncCount = projCards.filter((c) => c.status === "async").length;
  const closedCount = projCards.filter((c) => c.status === "closed").length;

  return [
    '<div class="ad-hub-strip">',
    `  <span class="ad-stat-pill ad-stat-active"><b>${hub.active}</b> ${activeCount}</span>`,
    `  <span class="ad-stat-pill ad-stat-human"><b>${hub.human}</b> ${humanCount}</span>`,
    `  <span class="ad-stat-pill ad-stat-async"><b>${hub.async}</b> ${asyncCount}</span>`,
    `  <span class="ad-stat-pill ad-stat-done"><b>${hub.closed}</b> ${closedCount}</span>`,
    `  <span class="ad-stat-pill"><b>${hub.total}</b> ${projCards.length}</span>`,
    "</div>",
  ].join("\n");
}

function renderHubCardsBlock(projCards: ProjectHubCard[], labels: DeckLabels): string {
  const hub = labels.projectHub;
  const openCards = projCards
    .filter((c) => c.status !== "closed")
    .sort((a, b) => {
      const rankDiff = urgencyRank(a) - urgencyRank(b);
      if (rankDiff !== 0) return rankDiff;
      return b.updatedMs - a.updatedMs;
    });

  const closedCards = projCards
    .filter((c) => c.status === "closed")
    .sort((a, b) => b.updatedMs - a.updatedMs);

  const lines: string[] = [`## ${hub.activeHeading}`, ""];
  if (openCards.length === 0) {
    lines.push(`> ${hub.emptyActive}`);
  } else {
    for (const card of openCards) {
      lines.push(formatCardBullet(card, labels));
    }
  }

  if (closedCards.length > 0) {
    const archiveTitle = hub.archiveHeading.replace("{count}", String(closedCards.length));
    lines.push("", `> [!ad-hub-archive]- ${archiveTitle}`);
    for (const card of closedCards) {
      lines.push(`> ${formatCardBullet(card, labels)}`);
    }
  }

  return lines.join("\n");
}

function buildHubBreadcrumb(labels: DeckLabels): string {
  const dashboardBase = labels.dashboard.replace(/\.md$/i, "");
  const baseHref = escapeHtml(`${labels.base}#${labels.workbench.byProject}`);
  const ledgerText = escapeHtml(labels.projectHub.projectLedger);
  // Keep Dashboard as a real wikilink (anchors the project galaxy to Dashboard),
  // while linking Tasks.base via HTML <a> so .base never creates a false center hub in Graph View.
  return `← [[${dashboardBase}|${labels.projectHub.backToDashboard}]] · <a class="internal-link" data-href="${baseHref}" href="${baseHref}">${ledgerText}</a>`;
}

function renderHubInitBlock(initInfo: ProjectHubInitInfo | undefined, labels: DeckLabels): string {
  const hub = labels.projectHub;
  const lines: string[] = [`## ${hub.initHeading}`, ""];
  const metaLines: string[] = [];
  if (initInfo?.projectCode) {
    const prefix = (initInfo.numberingPrefix || "ad").trim().toLowerCase();
    const sample = `${prefix}-${initInfo.projectCode}.1`;
    const hint = hub.codeHint.replace("{sample}", `\`${sample}\``);
    metaLines.push(`- **${hub.codeLabel}**：\`${initInfo.projectCode}\`${hint}`);
  }
  if (initInfo?.workspace) {
    metaLines.push(`- **${hub.workspaceLabel}**：\`${initInfo.workspace}\``);
  }
  if (initInfo?.initializedAt) {
    metaLines.push(`- **${hub.initializedLabel}**：${initInfo.initializedAt}`);
  }
  if (initInfo?.goal) {
    metaLines.push(`- **${hub.goalLabel}**：${initInfo.goal}`);
  }
  if (initInfo?.notes) {
    metaLines.push(`- **${hub.notesLabel}**：${initInfo.notes}`);
  }
  if (metaLines.length === 0) {
    lines.push(`> ${hub.emptyPlaceholder}`);
  } else {
    lines.push(...metaLines);
  }
  return lines.join("\n");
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
  projectName: string,
  statsBlock: string,
  cardsBlock: string,
  labels: DeckLabels,
  initInfo?: ProjectHubInitInfo,
): string {
  const yamlProject = JSON.stringify(projectName);
  const fmLines = [
    "---",
    "cssclasses:",
    "  - ad-project-hub",
    "ad_type: project_hub",
    `project: ${yamlProject}`,
  ];
  if (initInfo?.projectCode) fmLines.push(`project_code: ${JSON.stringify(initInfo.projectCode)}`);
  if (initInfo?.workspace) fmLines.push(`workspace: ${JSON.stringify(initInfo.workspace)}`);
  if (initInfo?.initializedAt) fmLines.push(`initialized_at: ${JSON.stringify(initInfo.initializedAt)}`);
  fmLines.push("---");

  const sections = [
    ...fmLines,
    "",
    buildHubBreadcrumb(labels),
    "",
    `# ${projectName}`,
    "",
    HUB_STATS_START,
    statsBlock,
    HUB_STATS_END,
    "",
  ];
  if (initInfo) {
    sections.push(HUB_INIT_START, renderHubInitBlock(initInfo, labels), HUB_INIT_END, "");
  }
  sections.push(HUB_CARDS_START, cardsBlock, HUB_CARDS_END, "");
  return sections.join("\n");
}

/**
 * Create or update a single Project Hub note (`项目/<Project>/<Project>.md` or `Projects/<Project>/<Project>.md`),
 * optionally recording project initialization metadata (`project_code`, `workspace`, `goal`, `notes`).
 */
export function upsertProjectHub(options: UpsertProjectHubOptions): UpsertProjectHubResult {
  const { obsidianDir, projectName, cards, labels, initInfo, onBeforeWrite } = options;
  const { fullPath, relativePath } = resolveProjectHubPath(obsidianDir, projectName, cards, labels);
  const statsBlock = renderHubStatsBlock(cards, labels);
  const cardsBlock = renderHubCardsBlock(cards, labels);
  const existed = existsSync(fullPath);

  let original = "";
  let nextContent: string;
  if (existed) {
    original = readFileSync(fullPath, "utf8");
    const hasMarkers =
      original.includes(HUB_STATS_START) &&
      original.includes(HUB_STATS_END) &&
      original.includes(HUB_CARDS_START) &&
      original.includes(HUB_CARDS_END);
    if (!hasMarkers) {
      return { fullPath, relativePath, created: false, updated: false };
    }
    nextContent = upgradeLegacyBaseBreadcrumb(original, labels);
    nextContent = upsertHubFrontmatterFields(nextContent, initInfo);
    nextContent = replaceBlock(nextContent, HUB_STATS_START, HUB_STATS_END, statsBlock);
    if (initInfo) {
      const initBlock = renderHubInitBlock(initInfo, labels);
      if (nextContent.includes(HUB_INIT_START) && nextContent.includes(HUB_INIT_END)) {
        nextContent = replaceBlock(nextContent, HUB_INIT_START, HUB_INIT_END, initBlock);
      } else {
        nextContent = nextContent.replace(
          HUB_STATS_END,
          `${HUB_STATS_END}\n\n${HUB_INIT_START}\n${initBlock}\n${HUB_INIT_END}`,
        );
      }
    }
    nextContent = replaceBlock(nextContent, HUB_CARDS_START, HUB_CARDS_END, cardsBlock);
  } else {
    nextContent = buildInitialHubMarkdown(projectName, statsBlock, cardsBlock, labels, initInfo);
  }

  if (nextContent !== original) {
    onBeforeWrite?.(fullPath, nextContent);
    atomicWrite(fullPath, nextContent);
    return { fullPath, relativePath, created: !existed, updated: true };
  }
  return { fullPath, relativePath, created: false, updated: false };
}

/**
 * Upgrade legacy `[[任务索引.base#...]]` / `[[Tasks.base#...]]` hub breadcrumbs
 * to non-graph HTML internal links so `.base` stops creating a false center hub.
 */
function upgradeLegacyBaseBreadcrumb(markdown: string, labels: DeckLabels): string {
  const dashboardBase = labels.dashboard.replace(/\.md$/i, "");
  const legacy = `← [[${dashboardBase}|${labels.projectHub.backToDashboard}]] · [[${labels.base}#${labels.workbench.byProject}|${labels.projectHub.projectLedger}]]`;
  if (!markdown.includes(legacy)) return markdown;
  return markdown.replace(legacy, buildHubBreadcrumb(labels));
}

/**
 * Create or incrementally refresh one lightweight Project Hub note per active project
 * (`项目/<Project>/<Project>.md` or `Projects/<Project>/<Project>.md`).
 * - Deliberately omits `task_id` and `status` so it never pollutes Tasks.base or Deck Office.
 * - Preserves any user-authored notes outside the `<!-- ad:hub-* -->` markers.
 */
export function syncProjectHubs(
  obsidianDir: string,
  cards: ProjectHubCard[],
  labels: DeckLabels,
  onBeforeWrite?: (filePath: string, nextContent: string) => void,
): SyncProjectHubsResult {
  const byProject = new Map<string, ProjectHubCard[]>();
  for (const card of cards) {
    if (!card.project || card.status === "cancelled") continue;
    const list = byProject.get(card.project) ?? [];
    list.push(card);
    byProject.set(card.project, list);
  }

  const updatedPaths: string[] = [];
  const hubTargets = new Map<string, string>();

  for (const [projectName, projCards] of byProject.entries()) {
    const { fullPath, relativePath } = resolveProjectHubPath(obsidianDir, projectName, projCards, labels);
    hubTargets.set(projectName, relativePath.replace(/\.md$/i, ""));

    const statsBlock = renderHubStatsBlock(projCards, labels);
    const cardsBlock = renderHubCardsBlock(projCards, labels);

    let nextContent: string;
    let original = "";
    if (existsSync(fullPath)) {
      original = readFileSync(fullPath, "utf8");
      const hasMarkers =
        original.includes(HUB_STATS_START) &&
        original.includes(HUB_STATS_END) &&
        original.includes(HUB_CARDS_START) &&
        original.includes(HUB_CARDS_END);
      if (hasMarkers) {
        nextContent = upgradeLegacyBaseBreadcrumb(original, labels);
        nextContent = replaceBlock(nextContent, HUB_STATS_START, HUB_STATS_END, statsBlock);
        nextContent = replaceBlock(nextContent, HUB_CARDS_START, HUB_CARDS_END, cardsBlock);
      } else {
        // Respect a user-owned file that happens to share the name without our markers.
        continue;
      }
    } else {
      nextContent = buildInitialHubMarkdown(projectName, statsBlock, cardsBlock, labels);
    }

    if (nextContent !== original) {
      onBeforeWrite?.(fullPath, nextContent);
      atomicWrite(fullPath, nextContent);
      updatedPaths.push(fullPath);
    }
  }

  return {
    updatedCount: updatedPaths.length,
    updatedPaths,
    hubTargets,
  };
}
