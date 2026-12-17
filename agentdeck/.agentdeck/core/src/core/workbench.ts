import { cardFolders, deckLabels, inboxFolders, resolveDeckLang, type DeckLang, type DeckLabels } from "./i18n.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { getAgentDeckPaths, openDatabase } from "./database.js";
import { syncProjectHubs, writeGraphPresetBundle } from "./graph.js";
import { taskVault } from "./task-codes.js";
import { canonicalCardStatus, isCardActive } from "./status-contract.js";

export const WORKBENCH_FILENAME = deckLabels.zh.dashboard;
export const STATS_START = "<!-- ad:dashboard-stats -->";
export const STATS_END = "<!-- /ad:dashboard-stats -->";
export const PROJECTS_START = "<!-- ad:projects -->";
export const PROJECTS_END = "<!-- /ad:projects -->";

const WORKBENCH_FENCE = ["```ad-workbench", "```"].join("\n");

function renderWorkbenchFallback({ workbench: labels, base }: DeckLabels, showOrder = true): string {
  const ledger = escapeHtml(base + "#" + labels.ledger);
  const order = [labels.projectHeading, labels.currentHeading, labels.recentHeading].map(escapeHtml).join(" → ");
  return '<p class="ad-workbench-fallback">' + (showOrder ? order + " · " : "") +
    '<a class="internal-link" data-href="' + ledger + '" href="' + ledger + '">' +
    escapeHtml(labels.ledger) + "</a> · " + escapeHtml(labels.dashboardFallback) + "</p>";
}

export function renderWorkbenchBody(labels: DeckLabels): string {
  return [WORKBENCH_FENCE, "", renderWorkbenchFallback(labels)].join("\n");
}

export function renderWorkbenchNote(labels: DeckLabels): string {
  return ["---", "cssclasses: [ad-home]", "---", "", renderWorkbenchBody(labels), ""].join("\n");
}

function migrateStockWorkbench(markdown: string, labels: DeckLabels): string {
  const normalized = markdown.replaceAll("\r\n", "\n");
  const start = normalized.indexOf(STATS_START);
  const statsEnd = normalized.indexOf(STATS_END);
  const projectsStart = normalized.indexOf(PROJECTS_START);
  const projectsEnd = normalized.indexOf(PROJECTS_END);
  if (start < 0 || statsEnd < start || projectsStart < statsEnd || projectsEnd < projectsStart) return markdown;
  const { base, workbench } = labels;
  const baseEmbed = (heading: string) => "## " + heading + "\n\n![[" + base + "#" + heading + "]]";
  const between = normalized.slice(statsEnd + STATS_END.length, projectsStart).trim();
  const legacyHeadings = [workbench.projectHeading, "项目"];
  if (!legacyHeadings.some((heading) => between === baseEmbed(workbench.currentHeading) + "\n\n## " + heading)) {
    return markdown;
  }
  const suffix = normalized.slice(projectsEnd + PROJECTS_END.length);
  if (suffix.trim() !== baseEmbed(workbench.recentHeading)) return markdown;

  const oldStats = normalized.slice(start + STATS_START.length, statsEnd);
  const links = oldStats.split("\n").map((line) => line.trim())
    .filter((line) => line.startsWith('<a class="external-link ad-nav-pill" href="file://'));
  const navigation = links.length ? "\n\n" + '<div class="ad-nav-pills ad-workbench-fallback">' + links.join("") + "</div>" : "";
  return normalized.slice(0, start) + renderWorkbenchBody(labels) + navigation + "\n";
}

export interface WorkbenchCardSummary {
  code?: string;
  taskId?: string;
  title: string;
  project?: string;
  status: string;
  reviewStatus?: string;
  handoffPending: boolean;
  hasPendingCommands: boolean;
  stagedCommandsCount: number;
  updatedAt?: string;
  updatedMs: number;
  relativePath: string;
}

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

function parseTimestampMs(raw?: string): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    const parsed = Date.parse(`${trimmed.replace(" ", "T")}+08:00`);
    if (Number.isFinite(parsed)) return parsed;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractFrontmatter(markdown: string): Record<string, unknown> {
  const normalized = markdown.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return {};
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx < 0) return {};
  try {
    const parsed = parseYaml(normalized.slice(4, endIdx));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function scanWorkbenchCards(obsidianDir: string): WorkbenchCardSummary[] {
  const cards: WorkbenchCardSummary[] = [];
  const collectFile = (fullPath: string, projectFromDir?: string): void => {
    const relPath = normalizeSlashes(relative(obsidianDir, fullPath));
    let raw = "";
    try {
      raw = readFileSync(fullPath, "utf8");
    } catch {
      return;
    }
    const fm = extractFrontmatter(raw);
    const status = typeof fm.status === "string" ? fm.status.trim() : "";
    if (!status) return;
    const cssclasses = Array.isArray(fm.cssclasses) ? fm.cssclasses.map(String) : [];
    if (cssclasses.includes("ad-transcript")) return;
    const isSummary = Object.values(deckLabels).some(({ summary }) => relPath.endsWith("/" + summary));
    const taskId = typeof fm.task_id === "string" && fm.task_id.trim() ? fm.task_id.trim() : undefined;
    if (!isSummary && !taskId) return;

    const code = typeof fm.code === "string" && fm.code.trim() ? fm.code.trim() : undefined;
    const title = typeof fm.title === "string" && fm.title.trim()
      ? fm.title.trim()
      : basename(relPath, ".md");
    const project = typeof fm.project === "string" && fm.project.trim()
      ? fm.project.trim()
      : projectFromDir;
    const updatedAt = typeof fm.updated_at === "string" ? fm.updated_at.trim() : undefined;
    let updatedMs = parseTimestampMs(updatedAt);
    if (!updatedMs) {
      try {
        updatedMs = statSync(fullPath).mtimeMs;
      } catch {
        updatedMs = 0;
      }
    }
    const stagedCount = typeof fm.staged_commands_count === "number" && Number.isFinite(fm.staged_commands_count)
      ? fm.staged_commands_count
      : 0;

    cards.push({
      code,
      taskId,
      title,
      project,
      status,
      reviewStatus: typeof fm.review_status === "string" ? fm.review_status.trim() : undefined,
      handoffPending: fm.handoff_pending === true,
      hasPendingCommands: fm.has_pending_commands === true,
      stagedCommandsCount: stagedCount,
      updatedAt,
      updatedMs,
      relativePath: relPath,
    });
  };

  for (const inbox of inboxFolders) {
    const otherDir = join(obsidianDir, inbox);
    if (existsSync(otherDir)) {
      try {
        for (const entry of readdirSync(otherDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".md")) {
            collectFile(join(otherDir, entry.name));
          }
        }
      } catch {
        // Ignore unreadable directory.
      }
    }

  }

  // Scan flat cards and legacy summary folders in each project layout.
  for (const { projects } of Object.values(deckLabels)) {
    const projectsDir = join(obsidianDir, projects);
    if (existsSync(projectsDir)) {
      try {
        for (const projEntry of readdirSync(projectsDir, { withFileTypes: true })) {
          if (!projEntry.isDirectory()) continue;
          const projPath = join(projectsDir, projEntry.name);
          for (const item of readdirSync(projPath, { withFileTypes: true })) {
            if (item.isFile() && item.name.endsWith(".md")) {
              collectFile(join(projPath, item.name), projEntry.name);
            } else if (item.isDirectory()) {
              for (const { summary } of Object.values(deckLabels)) {
                const summaryPath = join(projPath, item.name, summary);
                if (existsSync(summaryPath)) collectFile(summaryPath, projEntry.name);
              }
            }
          }
        }
      } catch {
        // Ignore unreadable directory.
      }
    }
  }

  return cards;
}

function isAlertCard(card: WorkbenchCardSummary): boolean {
  return (
    ["blocked", "failed", "orphaned", "needs_reassignment"].includes(card.status) ||
    card.reviewStatus === "failed"
  );
}

function isNeedsHumanCard(card: WorkbenchCardSummary): boolean {
  if (card.status === "closed" || card.status === "cancelled") return false;
  return (
    isAlertCard(card) ||
    card.stagedCommandsCount > 0 ||
    card.hasPendingCommands ||
    card.handoffPending ||
    (card.status === "completed" && card.reviewStatus === "pending")
  );
}

function isActiveCard(card: WorkbenchCardSummary): boolean {
  return isCardActive(card.status);
}

function replaceBlock(markdown: string, startTag: string, endTag: string, innerContent: string): string {
  const startIdx = markdown.indexOf(startTag);
  const endIdx = markdown.indexOf(endTag);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) return markdown;
  const before = markdown.slice(0, startIdx + startTag.length);
  const after = markdown.slice(endIdx);
  return `${before}\n${innerContent.trimEnd()}\n${after}`;
}

function renderDashboardStatsBlock(
  cards: WorkbenchCardSummary[],
  stagedCommandsTotal: number,
  { workbench: labels, base }: DeckLabels,
  projectRoot: string,
  stateDir?: string,
): string {
  const nowMs = Date.now();
  const sevenDaysAgo = nowMs - 7 * 24 * 3600 * 1000;
  const activeCount = cards.filter((card) => canonicalCardStatus(card.status) === "in_progress").length;
  const needsHumanCount = cards.filter(isNeedsHumanCard).length;
  const asyncCount = cards.filter((c) => c.status === "async").length;
  const deferredCount = cards.filter((c) => c.status === "deferred" || c.status === "paused").length;
  const delivered7dCount = cards.filter(
    (c) => (c.status === "closed" || c.status === "completed") && c.updatedMs >= sevenDaysAgo,
  ).length;

  const workflow = join(projectRoot, ".agentdeck", "AGENTDECK-WORKFLOW.md");
  return [
    '<div class="ad-top-strip">',
    '  <div class="ad-stats-bar">',
    `    <span class="ad-stat-pill ad-stat-active"><b>${labels.active}</b> ${activeCount}</span>`,
    `    <span class="ad-stat-pill ad-stat-human"><b>${labels.human}</b> ${needsHumanCount}</span>`,
    `    <span class="ad-stat-pill ad-stat-async"><b>${labels.async}</b> ${asyncCount}</span>`,
    `    <span class="ad-stat-pill ad-stat-deferred"><b>${labels.deferred}</b> ${deferredCount}</span>`,
    `    <span class="ad-stat-pill ad-stat-cmd"><b>${labels.commands}</b> ${stagedCommandsTotal}</span>`,
    `    <span class="ad-stat-pill ad-stat-done"><b>${labels.delivered}</b> ${delivered7dCount}</span>`,
    "  </div>",
    '  <div class="ad-nav-pills">',
    `    <a class="internal-link ad-nav-pill" data-href="${base}#${labels.ledger}" href="${base}#${labels.ledger}">${labels.ledger}</a>`,
        `    <a class="external-link ad-nav-pill" href="${pathToFileURL(getAgentDeckPaths(projectRoot, stateDir).map).href}">${labels.map}</a>`,
    ...(existsSync(workflow) ? [`    <a class="external-link ad-nav-pill" href="${pathToFileURL(workflow).href}">${labels.workflow}</a>`] : []),
    "  </div>",
    "</div>",
  ].join("\n");
}

function renderLegacyProjectList(
  cards: WorkbenchCardSummary[],
  labels: DeckLabels["workbench"],
  hubTargets?: Map<string, string>,
): string {
  const byProject = new Map<string, WorkbenchCardSummary[]>();
  for (const card of cards) {
    if (!card.project || card.status === "cancelled") continue;
    const list = byProject.get(card.project) ?? [];
    list.push(card);
    byProject.set(card.project, list);
  }
  if (hubTargets) {
    for (const projectName of hubTargets.keys()) {
      if (!byProject.has(projectName)) {
        byProject.set(projectName, []);
      }
    }
  }

  if (byProject.size === 0) {
    return `<p><strong>${labels.empty}</strong> · ${labels.emptyDescription}</p>`;
  }

  const sortedProjects = [...byProject.entries()].sort((a, b) => {
    const aActive = a[1].filter(isActiveCard).length;
    const bActive = b[1].filter(isActiveCard).length;
    if (aActive !== bActive) return bActive - aActive;
    const aMax = a[1].length > 0 ? Math.max(...a[1].map((c) => c.updatedMs)) : 0;
    const bMax = b[1].length > 0 ? Math.max(...b[1].map((c) => c.updatedMs)) : 0;
    if (aMax !== bMax) return bMax - aMax;
    return a[0].localeCompare(b[0], "en");
  });

  const cardHtmlList = sortedProjects.map(([projectName, projCards]) => {
    const active = projCards.filter(isActiveCard).length;
    const human = projCards.filter(isNeedsHumanCard).length;
    const latest = [...projCards].sort((a, b) => b.updatedMs - a.updatedMs)[0];
    const latestTarget = latest ? escapeHtml(latest.relativePath.replace(/\.md$/i, "")) : "";
    const latestLabel = latest
      ? escapeHtml(latest.code ? `${latest.code} · ${latest.title}` : latest.title)
      : "—";
    const latestLink = latest
      ? `<a class="internal-link" data-href="${latestTarget}" href="${latestTarget}">${latestLabel}</a>`
      : "—";
    const hubTarget = hubTargets?.get(projectName);
    const titleHtml = hubTarget
      ? `<a class="internal-link" data-href="${escapeHtml(hubTarget)}" href="${escapeHtml(hubTarget)}">${escapeHtml(projectName)}</a>`
      : escapeHtml(projectName);

    return `  <li><strong>${titleHtml}</strong> · ${labels.projectActive} ${active} · ${labels.projectHuman} ${human} · ${labels.latest} ${latestLink}</li>`;
  });

  return `<ul>\n${cardHtmlList.join("\n")}\n</ul>`;
}

const recentSelfWrites = new Map<string, { hash: string; at: number }>();

function contentSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function recordSelfWrite(filePath: string, content: string): void {
  recentSelfWrites.set(filePath, { hash: contentSha256(content), at: Date.now() });
}

function mergeInitializedProjectHubs(obsidianDir: string, hubTargets: Map<string, string>): void {
  for (const { projects } of Object.values(deckLabels)) {
    const projectsDir = join(obsidianDir, projects);
    if (!existsSync(projectsDir)) continue;
    try {
      for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const hubPath = join(projectsDir, entry.name, `${entry.name}.md`);
        if (!existsSync(hubPath)) continue;
        const fm = extractFrontmatter(readFileSync(hubPath, "utf8"));
        if (fm.ad_type !== "project_hub") continue;
        const projectName = typeof fm.project === "string" && fm.project.trim() ? fm.project.trim() : entry.name;
        if (!hubTargets.has(projectName)) {
          hubTargets.set(projectName, normalizeSlashes(relative(obsidianDir, hubPath)).replace(/\.md$/i, ""));
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
}

export function refreshWorkbench(
  projectRoot: string,
  obsidianDir: string,
  stateDir?: string,
  lang?: DeckLang,
): { updated: boolean; hubsUpdated?: number; missingDashboard?: string } {
  const labels = deckLabels[resolveDeckLang({ lang, projectRoot, stateDir, vaultRoot: obsidianDir })];
  const workbenchPath = join(obsidianDir, labels.dashboard);
  if (!existsSync(workbenchPath)) {
    return { updated: false, missingDashboard: workbenchPath };
  }

  const cards = scanWorkbenchCards(obsidianDir);
  const hubs = syncProjectHubs(obsidianDir, cards, labels, recordSelfWrite);
  mergeInitializedProjectHubs(obsidianDir, hubs.hubTargets);
  if (existsSync(join(obsidianDir, ".agentdeck"))) {
    writeGraphPresetBundle(obsidianDir, stateDir);
  }

  const original = readFileSync(workbenchPath, "utf8");
  let next = migrateStockWorkbench(original, labels);
  if (next.includes(WORKBENCH_FENCE)) {
    next = next.replace(renderWorkbenchFallback(labels, false), renderWorkbenchFallback(labels));
    const changed = next !== original;
    if (changed) {
      recordSelfWrite(workbenchPath, next);
      atomicWrite(workbenchPath, next);
    }
    return { updated: changed || hubs.updatedCount > 0, hubsUpdated: hubs.updatedCount };
  }

  let stagedTotal = cards
    .filter((c) => c.status !== "closed" && c.status !== "cancelled")
    .reduce((acc, c) => acc + c.stagedCommandsCount, 0);

  const dbPath = getAgentDeckPaths(projectRoot, stateDir).database;
  if (existsSync(dbPath)) {
    const db = openDatabase(projectRoot, stateDir);
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS cnt FROM staged_commands WHERE status = 'staged'")
        .get() as { cnt: number } | undefined;
      if (row && typeof row.cnt === "number") {
        stagedTotal = row.cnt;
      }
    } finally {
      db.close();
    }
  }

  next = replaceBlock(next, STATS_START, STATS_END, renderDashboardStatsBlock(cards, stagedTotal, labels, projectRoot, stateDir));
  next = replaceBlock(next, PROJECTS_START, PROJECTS_END, renderLegacyProjectList(cards, labels.workbench, hubs.hubTargets));

  let dashboardUpdated = false;
  if (next !== original) {
    recordSelfWrite(workbenchPath, next);
    atomicWrite(workbenchPath, next);
    dashboardUpdated = true;
  }
  return {
    updated: dashboardUpdated || hubs.updatedCount > 0,
    hubsUpdated: hubs.updatedCount,
  };
}

export interface WorkbenchWatcherOptions {
  projectRoot: string;
  obsidianDir?: string;
  stateDir?: string;
  debounceMs?: number;
  logger?: (message: string) => void;
  onRefresh?: (result: { updated: boolean }) => void;
}

export interface WorkbenchWatcherHandle {
  close: () => void;
  triggerNow: () => { updated: boolean };
}

export function isSelfWrittenWorkbenchContent(workbenchPath: string, currentContent: string, windowMs = 5000): boolean {
  const entry = recentSelfWrites.get(workbenchPath);
  if (!entry) return false;
  if (Date.now() - entry.at > windowMs) {
    recentSelfWrites.delete(workbenchPath);
    return false;
  }
  return entry.hash === contentSha256(currentContent);
}

export function startWorkbenchWatcher(options: WorkbenchWatcherOptions): WorkbenchWatcherHandle {
  const obsidianDir = options.obsidianDir ?? taskVault(options.projectRoot) ?? options.projectRoot;
  const labels = deckLabels[resolveDeckLang({ projectRoot: options.projectRoot, stateDir: options.stateDir, vaultRoot: obsidianDir })];
  const workbenchPath = join(obsidianDir, labels.dashboard);
  const debounceMs = Math.max(200, options.debounceMs ?? 1600);
  const watchers = new Map<string, FSWatcher>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let refreshing = false;

  const triggerNow = (): { updated: boolean } => {
    refreshing = true;
    try {
      const res = refreshWorkbench(options.projectRoot, obsidianDir, options.stateDir);
      options.onRefresh?.(res);
      return res;
    } catch (error) {
      options.logger?.(
        `[workbench-watcher] refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { updated: false };
    } finally {
      refreshing = false;
    }
  };

  const scheduleRefresh = (filename: string | Buffer | null, watchedDir: string, isWorkbenchFile: boolean): void => {
    if (closed || refreshing) return;
    const name = filename ? normalizeSlashes(String(filename)) : "";
    if (name && (name.includes(".tmp-") || (!name.endsWith(".md") && !isWorkbenchFile))) {
      return;
    }
    const candidatePath = isWorkbenchFile
      ? workbenchPath
      : (name ? join(watchedDir, name) : "");
    if (candidatePath && existsSync(candidatePath)) {
      try {
        const current = readFileSync(candidatePath, "utf8");
        if (isSelfWrittenWorkbenchContent(candidatePath, current)) {
          return;
        }
      } catch {
        // Ignore transient read error.
      }
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) triggerNow();
    }, debounceMs);
  };

  const watchDirSafe = (dir: string, recursive: boolean, isWorkbenchRoot = false): void => {
    if (watchers.has(dir) || !existsSync(dir)) return;
    try {
      const w = watch(dir, { recursive }, (_eventType, filename) => {
        if (isWorkbenchRoot) {
          const name = filename ? normalizeSlashes(String(filename)) : "";
          if (cardFolders.includes(name)) {
            const folder = join(obsidianDir, name);
            if (existsSync(folder)) watchDirSafe(folder, true);
            else {
              watchers.get(folder)?.close();
              watchers.delete(folder);
            }
            scheduleRefresh(null, dir, false);
          } else if (!name || name === labels.dashboard) {
            scheduleRefresh(filename, dir, true);
          }
        } else {
          scheduleRefresh(filename, dir, false);
        }
      });
      watchers.set(dir, w);
    } catch (error) {
      options.logger?.(
        `[workbench-watcher] unable to watch "${dir}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  watchDirSafe(obsidianDir, false, true);
  for (const folder of cardFolders) watchDirSafe(join(obsidianDir, folder), true, false);

  return {
    triggerNow,
    close: () => {
      if (closed) return;
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const w of watchers.values()) {
        try {
          w.close();
        } catch {
          // Ignore close errors.
        }
      }
      watchers.clear();
    },
  };
}
