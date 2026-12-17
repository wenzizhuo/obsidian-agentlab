import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { loadCardPolicy } from "./card-policy.js";
import { getAgentDeckPaths } from "./database.js";
import { ensureGraphConfig, upsertProjectHub, type ProjectHubInitInfo } from "./graph.js";
import { deckLabels, resolveDeckLang, type DeckLang } from "./i18n.js";
import { taskVault } from "./task-codes.js";
import type { ProjectRoutes } from "./task-routing.js";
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
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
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
  const policy = loadCardPolicy(options.projectRoot, undefined, options.stateDir);
  const allCards = scanWorkbenchCards(obsidianDir);
  const projectCards = allCards.filter((card) => card.project === project && card.status !== "cancelled");

  const initInfo: ProjectHubInitInfo = {
    projectCode: effectiveCode,
    workspace: effectiveWorkspace,
    initializedAt: options.initializedAt?.trim() || todayLocalIsoDate(),
    goal: options.goal?.trim() || undefined,
    notes: options.notes?.trim() || undefined,
    numberingPrefix: policy.numbering.prefix,
  };

  const hub = upsertProjectHub({
    obsidianDir,
    projectName: project,
    cards: projectCards,
    labels,
    initInfo,
  });

  const workbench = refreshWorkbench(options.projectRoot, obsidianDir, options.stateDir, lang);
  const graphResult = options.syncGraph
    ? ensureGraphConfig(obsidianDir, { stateDir: options.stateDir })
    : undefined;

  return {
    project,
    code: effectiveCode,
    workspace: effectiveWorkspace,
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
