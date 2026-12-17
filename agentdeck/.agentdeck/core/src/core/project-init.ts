import { SUB_HUB_STATUSES, type SubHubStatus } from "./status-contract.js";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findVaultCard } from "./card-policy.js";
import { getAgentDeckPaths } from "./database.js";
import {
  coordinatorParent, ensureGraphConfig, hubLabel, subHubStatusLabel, HUB_BREADCRUMB_END, HUB_BREADCRUMB_START, HUB_GOAL_END, HUB_GOAL_START,
  HUB_NOTES_END, HUB_NOTES_START, renderHubBreadcrumb, renderHubGoal, renderHubNotes, renderSubHubMarkdown, replaceHubBlock,
  resolveProjectHubPath, subHubBreadcrumb, upsertProjectHub, type ProjectHubInitInfo,
} from "./graph.js";
import { deckLabels, resolveDeckLang, type DeckLang } from "./i18n.js";
import { reserveTaskCode, taskVault } from "./task-codes.js";
import { loadProjectRoutes, type ProjectRoutes } from "./task-routing.js";
import { refreshWorkbench, scanWorkbenchCards } from "./workbench.js";

export interface InitProjectOptions {
  name: string;
  code?: string;
  workspace?: string;
  aliases?: string[];
  goal?: string;
  notes?: string;
  initializedAt?: string;
  lang?: DeckLang;
  projectRoot: string;
  obsidianDir?: string;
  stateDir?: string;
  routingFile?: string;
  syncGraph?: boolean;
}

export interface InitProjectResult {
  project: string;
  typeLabel: string;
  code?: string;
  workspace?: string;
  aliases: string[];
  hubPath: string;
  relativeHubPath: string;
  hubCreated: boolean;
  hubUpdated: boolean;
  routingPath?: string;
  routingUpdated: boolean;
  workbenchUpdated: boolean;
  graphUpdated?: boolean;
}

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWrite(filePath, JSON.stringify(data, null, 2) + "\n");
}

function atomicWrite(filePath: string, text: string, create = false): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
    if (create && existsSync(filePath)) throw new Error("Card already exists: " + filePath);
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readRoutingJson(filePath: string): ProjectRoutes {
  if (!existsSync(filePath)) return {};
  const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid project routing JSON at ${filePath}.`);
  }
  return parsed as ProjectRoutes;
}

function resolveTargetRoutingFile(projectRoot: string, explicitFile?: string, stateDir?: string): string {
  if (explicitFile?.trim()) return resolve(explicitFile.trim());
  const fromEnv = process.env.AGENTDECK_PROJECT_ROUTING?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(getAgentDeckPaths(projectRoot, stateDir).agentDeckDir, "project-routing.local.json");
}

/**
 * Initialize a project by registering optional routing metadata (`project-routing.local.json`)
 * and creating/updating its Project Hub note (`Projects/<Name>/<Name>.md` or `项目/<Name>/<Name>.md`)
 * as the canonical initialization card—no separate `.0` or `.1` initialization task card needed.
 */
export function initProject(options: InitProjectOptions): InitProjectResult {
  const project = options.name.trim();
  if (!project || /[\\/]/.test(project) || project === "." || project === ".." || project.includes("..")) {
    throw new Error(`Invalid project name: ${JSON.stringify(options.name)}`);
  }

  let normalizedCode: string | undefined;
  if (options.code !== undefined) {
    const raw = options.code.trim().toLowerCase();
    if (!/^[a-z0-9]+$/.test(raw)) {
      throw new Error(`Invalid project code "${options.code}". Use ASCII letters and digits only (e.g. "ex").`);
    }
    normalizedCode = raw;
  }

  const normalizedWorkspace = options.workspace?.trim()
    ? normalizeSlashes(resolve(options.workspace.trim()))
    : undefined;

  const normalizedAliases = [...new Set(
    (options.aliases ?? [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item !== project),
  )];

  const routingPath = resolveTargetRoutingFile(options.projectRoot, options.routingFile, options.stateDir);
  const existingRoutes = readRoutingJson(routingPath);
  const nextRoutes: Required<ProjectRoutes> = {
    projectParent: typeof existingRoutes.projectParent === "string" ? existingRoutes.projectParent : "",
    roots: { ...(existingRoutes.roots ?? {}) },
    aliases: { ...(existingRoutes.aliases ?? {}) },
    codes: { ...(existingRoutes.codes ?? {}) },
  };

  let routingDirty = false;

  if (normalizedCode) {
    for (const [existingProj, existingCode] of Object.entries(nextRoutes.codes)) {
      if (existingProj !== project && existingCode.toLowerCase() === normalizedCode) {
        throw new Error(`Project code "${normalizedCode}" is already assigned to "${existingProj}".`);
      }
    }
    if (nextRoutes.codes[project] !== normalizedCode) {
      nextRoutes.codes[project] = normalizedCode;
      routingDirty = true;
    }
  }

  if (normalizedWorkspace) {
    if (nextRoutes.roots[project] !== normalizedWorkspace) {
      nextRoutes.roots[project] = normalizedWorkspace;
      routingDirty = true;
    }
  }

  for (const alias of normalizedAliases) {
    const existingTarget = nextRoutes.aliases[alias];
    if (existingTarget && existingTarget !== project) {
      throw new Error(`Project alias "${alias}" is already assigned to "${existingTarget}".`);
    }
    if (existingTarget !== project) {
      nextRoutes.aliases[alias] = project;
      routingDirty = true;
    }
  }

  let routingUpdated = false;
  if (routingDirty) {
    atomicWriteJson(routingPath, nextRoutes);
    routingUpdated = true;
  }

  const effectiveCode = normalizedCode ?? nextRoutes.codes[project];
  const parentCandidate = nextRoutes.projectParent ? join(nextRoutes.projectParent, project) : undefined;
  const effectiveWorkspace =
    normalizedWorkspace ??
    nextRoutes.roots[project] ??
    (parentCandidate && existsSync(parentCandidate) ? normalizeSlashes(parentCandidate) : undefined);

  const obsidianDir = options.obsidianDir
    ? resolve(options.obsidianDir)
    : (taskVault(options.projectRoot) ?? resolve(options.projectRoot));
  const lang = resolveDeckLang({
    lang: options.lang,
    projectRoot: options.projectRoot,
    stateDir: options.stateDir,
    vaultRoot: obsidianDir,
  });
  const labels = deckLabels[lang];
  const allCards = scanWorkbenchCards(obsidianDir, true);
  const projectCards = allCards.filter((card) => card.project === project);

  const initInfo: ProjectHubInitInfo = {
    projectCode: effectiveCode,
    workspace: effectiveWorkspace,
    initializedAt: options.initializedAt?.trim() || todayLocalIsoDate(),
    goal: options.goal?.trim() || undefined,
    notes: options.notes?.trim() || undefined,
  };

  const hub = upsertProjectHub({
    obsidianDir,
    projectName: project,
    cards: projectCards,
    labels,
    initInfo,
  });

  const workbench = refreshWorkbench(options.projectRoot, obsidianDir, options.stateDir, lang, new Set([project]));
  const graphResult = options.syncGraph
    ? ensureGraphConfig(obsidianDir, { stateDir: options.stateDir })
    : undefined;

  return {
    project,
    code: effectiveCode,
    workspace: effectiveWorkspace,
    typeLabel: hubLabel(labels, "projectHubType", "Project Hub", "项目中心卡"),
    aliases: Object.entries(nextRoutes.aliases)
      .filter(([, target]) => target === project)
      .map(([alias]) => alias),
    hubPath: hub.fullPath,
    relativeHubPath: hub.relativePath,
    hubCreated: hub.created,
    hubUpdated: hub.updated,
    routingPath: routingUpdated || existsSync(routingPath) ? routingPath : undefined,
    routingUpdated,
    workbenchUpdated: workbench.updated,
    ...(graphResult ? { graphUpdated: graphResult.updated } : {}),
  };
}

export interface UpsertSubHubOptions {
  projectRoot: string;
  obsidianDir: string;
  stateDir?: string;
  ref?: string;
  project?: string;
  workspace?: string;
  parent?: string;
  code?: string;
  title?: string;
  status?: SubHubStatus;
  goal?: string;
  notes?: string;
  requestId?: string;
}

export function upsertSubHub(options: UpsertSubHubOptions) {
  const { projectRoot, obsidianDir, stateDir } = options;
  if (options.status && !SUB_HUB_STATUSES.has(options.status)) throw new Error("sub_hub status must be active or archived.");
  if (options.ref && (options.code || options.title)) throw new Error("Use --ref to update status, positioning, notes or parent on an existing sub-hub.");
  const current = options.ref ? findVaultCard(obsidianDir, options.ref, stateDir) : undefined;
  if (options.ref && current?.adType !== "sub_hub") throw new Error("Sub-hub not found: " + options.ref);
  const selectedParent = options.parent ? findVaultCard(obsidianDir, options.parent, stateDir) : undefined;
  if (options.parent && (!selectedParent || selectedParent.adType === "task")) {
    throw new Error("A sub-hub parent must be a coordinator card.");
  }
  const project = current?.project ?? selectedParent?.project ?? options.project?.trim();
  if (!project || project === "." || project === ".." || /[<>:"/\\|?*\p{Cc}]/u.test(project)) throw new Error("A sub-hub requires a valid project name or coordinator parent.");
  if ((options.project && options.project !== project) || (selectedParent && selectedParent.project !== project)) {
    throw new Error("The parent coordinator and sub-hub must belong to the same project.");
  }
  const labels = deckLabels[resolveDeckLang({ projectRoot, stateDir, vaultRoot: obsidianDir })];
  const summary = (status: string) => ({
    ad_type: "sub_hub",
    type_label: hubLabel(labels, "subHubType", "Sub-hub", "次中心统筹卡"),
    status,
    status_label: subHubStatusLabel(labels, status),
  });
  const allCards = scanWorkbenchCards(obsidianDir, true).filter(card => card.project === project);
  const hub = resolveProjectHubPath(obsidianDir, project, allCards, labels);
  const vaultRoot = realpathSync(obsidianDir);
  const folder = dirname(hub.fullPath);
  const folderRel = relative(vaultRoot, existsSync(folder) ? realpathSync(folder) : resolve(folder));
  if (isAbsolute(folderRel) || folderRel === ".." || folderRel.startsWith(".." + sep)) throw new Error("Project folder is outside the vault.");

  const prev = allCards.find(card => card.relativePath === current?.relativePath);
  const parent = selectedParent?.adType === "sub_hub" ? selectedParent : undefined;
  if (parent && (!parent.code || !parent.taskId)) throw new Error("Sub-hub parent lacks a card identity.");
  if (prev && parent) {
    const seen = new Set([prev.relativePath]);
    let cursor = allCards.find(card => card.relativePath === parent.relativePath);
    while (cursor) {
      if (seen.has(cursor.relativePath)) throw new Error("Cyclic coordinator parent reference.");
      seen.add(cursor.relativePath);
      cursor = coordinatorParent(allCards, cursor.parent);
    }
  }
  const now = new Date().toISOString();

  if (current) {
    if (!prev) throw new Error("Sub-hub is missing project metadata.");
    const path = resolve(obsidianDir, current.relativePath);
    const raw = readFileSync(path, "utf8");
    let next = raw;
    const status = options.status ?? prev.status;
    if (options.status && options.status !== prev.status) next = replaceHubScalar(next, "status", status);
    if (options.parent) {
      next = replaceHubScalar(next, "parent", parent?.code);
      next = replaceHubBlock(next, HUB_BREADCRUMB_START, HUB_BREADCRUMB_END,
        renderHubBreadcrumb(subHubBreadcrumb({ ...prev, parent: parent?.code }, allCards, hub.relativePath, labels)));
    }
    if (options.goal !== undefined) next = replaceHubBlock(next, HUB_GOAL_START, HUB_GOAL_END, renderHubGoal(options.goal, labels));
    if (options.notes !== undefined) next = replaceHubBlock(next, HUB_NOTES_START, HUB_NOTES_END, renderHubNotes(options.notes, labels));
    if (next !== raw) atomicWrite(path, replaceHubScalar(next, "updated_at", now));
    refreshWorkbench(projectRoot, obsidianDir, stateDir, undefined, new Set([project]), true);
    return { action: "updated", ...summary(status), code: current.code, task_id: current.taskId, card_path: current.relativePath };
  }

  const title = options.title?.trim().replace(/\r?\n/g, " ");
  if (!title) throw new Error("A new sub-hub requires a title.");
  if (options.requestId) {
    for (const card of allCards) {
      if (card.adType !== "sub_hub") continue;
      const content = readFileSync(join(obsidianDir, card.relativePath), "utf8");
      if (!content.startsWith("---")) continue;
      const headerEnd = content.indexOf("\n---", 3);
      if (!content.slice(0, headerEnd).split(/\r?\n/).includes("plan_request_id: " + JSON.stringify(options.requestId))) continue;
      if (title !== card.title || ((options.parent || !options.code) && (parent?.code ?? "") !== (card.parent ?? ""))) {
        throw new Error("request_id already exists with a different sub-hub title or parent.");
      }
      return { action: "deduplicated", ...summary(card.status), code: card.code, task_id: card.taskId, card_path: card.relativePath };
    }
  }
  const taskId = "plan-" + randomUUID();
  const { code, parent: assignedParent } = reserveTaskCode(obsidianDir, taskId, project, parent?.taskId,
    options.code, undefined, stateDir, selectedParent?.adType === "project_hub");
  const fileName = code + "_" + title.replace(/[<>:"/\\|?*\p{Cc}]/gu, "-").replace(/[. ]+$/, "").slice(0, 120) + ".md";
  const path = join(folder, fileName);
  const relativePath = relative(obsidianDir, path).replaceAll("\\", "/");
  const status = options.status ?? "active";
  const effectiveWorkspace = options.workspace?.trim()
    ? options.workspace
    : (selectedParent?.workspace?.trim() ||
      loadProjectRoutes(projectRoot, undefined, stateDir).roots?.[project]?.trim() ||
      undefined);
  const values = {
    cssclasses: ["ad-project-hub"], ad_type: "sub_hub", source: "python", task_id: taskId,
    code, title, project, workspace: effectiveWorkspace, parent: assignedParent ?? undefined,
    status, plan_request_id: options.requestId, created_at: now, updated_at: now,
  };
  const frontmatter = ["---", ...Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => key + ": " + JSON.stringify(value)), "---"].join("\n");
  const card = {
    code, taskId, title, project, parent: assignedParent ?? undefined, relativePath, status,
    handoffPending: false, hasPendingCommands: false, stagedCommandsCount: 0, updatedMs: Date.parse(now),
  };
  atomicWrite(path, renderSubHubMarkdown(frontmatter, card, [...allCards, card], labels, options.goal, options.notes), true);
  refreshWorkbench(projectRoot, obsidianDir, stateDir, undefined, new Set([project]), true);
  return { action: "created", ...summary(status), code, task_id: taskId, card_path: relativePath };
}

function replaceHubScalar(markdown: string, key: string, value: string | undefined): string {
  return markdown.replace(/^(\uFEFF?---)(\r?\n)([\s\S]*?)(\r?\n---)(?=\r?\n|$)/, (_, start, newline, yaml, end) => {
    const entries = String(yaml).split(newline);
    const index = entries.findIndex(line => line.startsWith(key + ":"));
    if (value === undefined) {
      if (index >= 0) entries.splice(index, 1);
    } else {
      const line = key + ": " + JSON.stringify(value);
      if (index >= 0) entries[index] = line;
      else entries.push(line);
    }
    return start + newline + entries.join(newline) + end;
  });
}
