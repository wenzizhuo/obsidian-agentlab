import { timingSafeEqual } from "node:crypto";
import {
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  closeSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { loadProjectRoutes } from "../core/task-routing.js";

export interface ProjectRoutingConfig {
  projectParent?: string;
  roots?: Record<string, string>;
  aliases?: Record<string, string>;
  codes?: Record<string, string>;
}

export interface RegisteredWorkspace {
  name: string;
  aliases: string[];
  realPath: string;
}

export const IGNORED_WORKSPACE_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  "dist",
  ".venv",
  ".pytest_cache",
]);

export const MAX_WORKSPACE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_READ_LINES = 300;
export const MAX_READ_CHARS = 32_000;

/** Constant-time string comparison for secret path segments. */
export function secretsMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function normalizeForCompare(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Case-insensitive on Windows; uses path.relative to prevent sibling-prefix bypass
 * (e.g. "D:/Project/Example-secret" is NOT inside "D:/Project/Example").
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normCandidate = normalizeForCompare(candidate);
  const rel = relative(normRoot, normCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function safeRealpath(target: string): string | undefined {
  try {
    return existsSync(target) ? realpathSync(target) : undefined;
  } catch {
    return undefined;
  }
}

function loadProjectRouting(routingPath?: string, projectRoot?: string): ProjectRoutingConfig {
  if (routingPath) {
    try {
      return JSON.parse(readFileSync(routingPath, "utf8")) as ProjectRoutingConfig;
    } catch {
      return {};
    }
  }
  return loadProjectRoutes(projectRoot);
}

export function listRegisteredWorkspaces(options: {
  allowedRoots?: string[];
  projectRoutingPath?: string;
  projectRoot?: string;
} = {}): RegisteredWorkspace[] {
  const routing = loadProjectRouting(options.projectRoutingPath, options.projectRoot);
  const byRealPath = new Map<string, RegisteredWorkspace>();
  const explicitRootNames = new Set<string>();
  const explicitPaths = new Set<string>();

  for (const [name, dir] of Object.entries(routing.roots ?? {})) {
    explicitRootNames.add(name.toLowerCase());
    if (!dir) continue;
    const real = safeRealpath(dir);
    if (real) explicitPaths.add(normalizeForCompare(real));
  }

  const register = (name: string, dir: string, extraAliases: string[] = []): void => {
    const real = safeRealpath(dir);
    if (!real) return;
    try {
      if (!statSync(real).isDirectory()) return;
    } catch {
      return;
    }
    const key = normalizeForCompare(real);
    const existing = byRealPath.get(key);
    if (existing) {
      for (const alias of [name, ...extraAliases]) {
        if (alias && alias.toLowerCase() !== existing.name.toLowerCase() &&
            !existing.aliases.some((item) => item.toLowerCase() === alias.toLowerCase())) {
          existing.aliases.push(alias);
        }
      }
      return;
    }
    byRealPath.set(key, {
      name,
      aliases: extraAliases.filter((alias) => alias && alias.toLowerCase() !== name.toLowerCase()),
      realPath: real,
    });
  };

  const aliasesFor = (projectName: string): string[] => {
    const out: string[] = [];
    for (const [alias, target] of Object.entries(routing.aliases ?? {})) {
      if (target.toLowerCase() !== projectName.toLowerCase()) continue;
      if (explicitRootNames.has(alias.toLowerCase())) continue;
      out.push(alias);
    }
    const code = routing.codes?.[projectName];
    if (code) out.push(code);
    return out;
  };

  for (const [name, dir] of Object.entries(routing.roots ?? {})) {
    register(name, dir, aliasesFor(name));
  }

  if (routing.projectParent) {
    const parentReal = safeRealpath(routing.projectParent);
    if (parentReal) {
      try {
        for (const entry of readdirSync(parentReal, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
          const childPath = join(parentReal, entry.name);
          const childReal = safeRealpath(childPath);
          if (childReal && explicitPaths.has(normalizeForCompare(childReal))) continue;
          const mappedName = routing.aliases?.[entry.name] ?? entry.name;
          register(mappedName, childPath, [
            ...(mappedName !== entry.name ? [entry.name] : []),
            ...aliasesFor(mappedName),
          ]);
        }
      } catch {
        // Unreadable project parent should not crash remote MCP startup.
      }
    }
  }

  for (const extraRoot of options.allowedRoots ?? []) {
    register(basename(extraRoot) || extraRoot, extraRoot);
  }

  return [...byRealPath.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveAllowedWorkspace(
  workspaceInput: string,
  options: { allowedRoots?: string[]; projectRoutingPath?: string; projectRoot?: string } = {},
): { workspace: RegisteredWorkspace; realRoot: string } {
  const trimmed = workspaceInput.trim();
  if (!trimmed) {
    throw new Error("Workspace name or registered path is required.");
  }
  const registered = listRegisteredWorkspaces(options);
  const lower = trimmed.toLowerCase();

  for (const item of registered) {
    if (item.name.toLowerCase() === lower || item.aliases.some((alias) => alias.toLowerCase() === lower)) {
      return { workspace: item, realRoot: item.realPath };
    }
  }

  const candidateReal = safeRealpath(trimmed);
  if (candidateReal) {
    for (const item of registered) {
      if (isPathWithinRoot(item.realPath, candidateReal)) {
        try {
          if (statSync(candidateReal).isDirectory()) {
            return { workspace: item, realRoot: candidateReal };
          }
        } catch {
          // Fall through to error.
        }
      }
    }
  }

  const available = registered.map((item) => item.name).join(", ") || "(none)";
  throw new Error(
    `Workspace "${trimmed}" is not in the registered project whitelist. Allowed workspaces: ${available}.`,
  );
}

const UNCONDITIONAL_SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".crt",
  ".cer",
  ".der",
  ".ppk",
  ".kdbx",
  ".db",
  ".db-wal",
  ".db-shm",
  ".sqlite",
  ".sqlite3",
]);

const UNCONDITIONAL_SENSITIVE_FILENAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".htpasswd",
  ".pgpass",
  ".git-credentials",
  "authorized_keys",
  "known_hosts",
]);

const UNCONDITIONAL_SSH_KEY_PATTERN = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i;

const CONFIG_LIKE_EXTENSIONS = new Set([
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".xml",
  ".txt",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".cmd",
  ".bat",
  ".rc",
  ".plist",
  ".hcl",
  ".tfvars",
  ".local",
]);

// Matches word-bounded secret/credential/password/api_key names in config files.
const CONFIG_SECRET_WORD_PATTERN =
  /(?:^|[^a-z0-9])(?:secrets?|credentials?|passwords?|passwd|api[_-]?keys?)(?:[^a-z0-9]|$)/i;

// Matches explicit token config files (e.g. token.json, auth_token.yaml) without
// false-positiving on ML files like tokenizer.py or token_merging.yaml.
const CONFIG_TOKEN_PATTERN =
  /^(?:\.?tokens?|.*(?:auth|api|access|refresh|oauth|bearer|github|pat|session|mcp|remote|agentdeck)[_-]?tokens?)$/i;

/**
 * Check whether a workspace-relative path points to a sensitive file or directory.
 * Uses unconditional blocking for .env*, private keys/certs, auth dotfiles, .git/config, and *.db,
 * and word-boundary config-only checks for secret/credential/password/token files.
 */
export function isSensitiveRelativePath(relativePath: string): { sensitive: boolean; reason?: string } {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return { sensitive: false };

  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  const fileName = segments.at(-1)!;
  const lowerName = fileName.toLowerCase();

  // Check directory-level sensitive locations
  if (lowerSegments.includes(".ssh")) {
    return { sensitive: true, reason: "SSH directory is blocked" };
  }
  for (let i = 0; i < lowerSegments.length - 1; i += 1) {
    const pair = `${lowerSegments[i]}/${lowerSegments[i + 1]}`;
    if (pair === ".git/config" || pair === ".aws/credentials" || pair === ".docker/config.json") {
      return { sensitive: true, reason: `Sensitive path "${pair}" is blocked` };
    }
    if (lowerSegments[i] === ".agentdeck" && lowerSegments[i + 1] === "state" && lowerSegments[i + 2]?.startsWith("remote-")) {
      return { sensitive: true, reason: "Deck Core remote telemetry/config files are blocked" };
    }
  }

  // Unconditional filename checks
  if (lowerName === ".env" || lowerName.startsWith(".env.")) {
    return { sensitive: true, reason: "Environment file (.env*) is blocked" };
  }
  if (UNCONDITIONAL_SENSITIVE_FILENAMES.has(lowerName)) {
    return { sensitive: true, reason: `Credential file "${fileName}" is blocked` };
  }
  if (UNCONDITIONAL_SSH_KEY_PATTERN.test(lowerName)) {
    return { sensitive: true, reason: `SSH key file "${fileName}" is blocked` };
  }
  if (lowerName.endsWith(".db-wal") || lowerName.endsWith(".db-shm")) {
    return { sensitive: true, reason: "SQLite database file is blocked" };
  }
  const ext = extname(lowerName);
  if (UNCONDITIONAL_SENSITIVE_EXTENSIONS.has(ext)) {
    return { sensitive: true, reason: `Sensitive file extension "${ext}" is blocked` };
  }

  // Config-like files only: word-boundary secret/credential/password/token check
  const isConfigLike = CONFIG_LIKE_EXTENSIONS.has(ext) || (lowerName.startsWith(".") && !ext);
  if (isConfigLike) {
    const stem = ext ? lowerName.slice(0, -ext.length) : lowerName;
    if (CONFIG_SECRET_WORD_PATTERN.test(stem)) {
      return { sensitive: true, reason: `Sensitive config file "${fileName}" is blocked` };
    }
    if (CONFIG_TOKEN_PATTERN.test(stem)) {
      return { sensitive: true, reason: `Token config file "${fileName}" is blocked` };
    }
  }

  return { sensitive: false };
}

/** Validate and resolve a relative path inside an already-canonicalized root directory. */
export function resolveSafePathInRoot(
  realRoot: string,
  relPath: string,
  options: { checkSensitive?: boolean; expect?: "file" | "directory" } = {},
): { realTarget: string; relativePath: string } {
  if (relPath.includes("\0")) {
    throw new Error("Path must not contain NUL bytes.");
  }
  const trimmed = relPath.trim();
  if (isAbsolute(trimmed) || /^[a-z]:/i.test(trimmed)) {
    throw new Error("Path must be relative to the workspace root.");
  }

  const candidate = resolve(realRoot, trimmed || ".");
  if (!isPathWithinRoot(realRoot, candidate)) {
    throw new Error(`Path "${relPath}" escapes the allowed workspace root.`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Path does not exist: "${relPath}".`);
  }

  const realTarget = realpathSync(candidate);
  if (!isPathWithinRoot(realRoot, realTarget)) {
    throw new Error(`Resolved path "${relPath}" escapes the allowed workspace root via symlink.`);
  }

  const rel = relative(realRoot, realTarget).replaceAll("\\", "/");
  if (options.checkSensitive !== false) {
    const check = isSensitiveRelativePath(rel);
    if (check.sensitive) {
      throw new Error(`Access denied: ${check.reason}.`);
    }
  }

  const stats = statSync(realTarget);
  if (options.expect === "file" && !stats.isFile()) {
    throw new Error(`Path "${relPath}" is not a regular file.`);
  }
  if (options.expect === "directory" && !stats.isDirectory()) {
    throw new Error(`Path "${relPath}" is not a directory.`);
  }

  return { realTarget, relativePath: rel };
}

/** Detect binary content by scanning the first 8 KiB for NUL bytes. */
export function isLikelyBinaryFile(filePath: string): boolean {
  const fd = openSync(filePath, "r");
  try {
    const sample = Buffer.alloc(8192);
    const bytesRead = readSync(fd, sample, 0, sample.length, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (sample[i] === 0) return true;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export interface SlicedTextResult {
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
}

export function sliceTextLines(
  text: string,
  startLine = 1,
  maxLines = 200,
  maxChars = MAX_READ_CHARS,
): SlicedTextResult {
  const normalized = text.replaceAll("\r\n", "\n");
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  const totalLines = allLines.length;
  const clampedStart = Math.max(1, Math.floor(startLine));
  const clampedMax = Math.max(1, Math.min(MAX_READ_LINES, Math.floor(maxLines)));

  if (totalLines === 0 || clampedStart > totalLines) {
    return {
      startLine: clampedStart,
      endLine: clampedStart - 1,
      totalLines,
      truncated: false,
      content: "",
    };
  }

  const sliceEnd = Math.min(totalLines, clampedStart - 1 + clampedMax);
  const selected = allLines.slice(clampedStart - 1, sliceEnd);

  const outputLines: string[] = [];
  let charCount = 0;
  let truncatedByChars = false;
  for (const line of selected) {
    const addition = (outputLines.length > 0 ? 1 : 0) + line.length;
    if (charCount + addition > maxChars) {
      if (outputLines.length === 0) {
        outputLines.push(line.slice(0, maxChars));
      }
      truncatedByChars = true;
      break;
    }
    outputLines.push(line);
    charCount += addition;
  }

  const endLine = clampedStart - 1 + outputLines.length;
  const truncated = truncatedByChars || endLine < totalLines;
  return {
    startLine: clampedStart,
    endLine,
    totalLines,
    truncated,
    content: outputLines.join("\n"),
  };
}

export const AGENTDECK_DOCS_WORKSPACE = "AgentDeck-Docs";

interface VirtualDocSpec {
  virtualPath: string;
}

const VIRTUAL_AGENTDECK_DOCS: readonly VirtualDocSpec[] = [
  { virtualPath: "AGENTS.md" },
  { virtualPath: "CLAUDE.md" },
  { virtualPath: ".agentdeck/AGENTDECK-WORKFLOW.md" },
  { virtualPath: ".agentdeck/SUBAGENT-DISPATCH.md" },
  { virtualPath: "SKILL.md" },
];

export function isVirtualDocsWorkspace(workspaceInput: string): boolean {
  return workspaceInput.trim().toLowerCase() === AGENTDECK_DOCS_WORKSPACE.toLowerCase();
}

export function resolveDefaultAgentDeckSkillPath(): string {
  return join(homedir(), ".agents", "skills", "agentdeck", "SKILL.md");
}

function resolveRegularFile(path: string, root?: string): { realTarget: string; size: number } | undefined {
  const realTarget = safeRealpath(path);
  if (!realTarget || (root && !isPathWithinRoot(root, realTarget))) return undefined;
  const stat = statSync(realTarget, { throwIfNoEntry: false });
  return stat?.isFile() ? { realTarget, size: stat.size } : undefined;
}

function resolveVirtualDocCandidate(
  spec: VirtualDocSpec,
  options: { projectRoot: string; agentDeckSkillPath?: string },
): { realTarget: string; size: number } | undefined {
  const isSkill = spec.virtualPath === "SKILL.md";
  if (isSkill) {
    const configured = options.agentDeckSkillPath?.trim();
    if (configured) return resolveRegularFile(resolve(options.projectRoot, configured));
    const userSkill = resolveRegularFile(resolveDefaultAgentDeckSkillPath());
    if (userSkill) return userSkill;
  }

  const realProjectRoot = safeRealpath(options.projectRoot);
  if (!realProjectRoot) return undefined;
  const relativePath = isSkill ? join(".agentdeck", "SKILL.md") : spec.virtualPath;
  return resolveRegularFile(join(realProjectRoot, relativePath), realProjectRoot);
}

export function listVirtualDocsEntries(options: {
  projectRoot: string;
  agentDeckSkillPath?: string;
  subdir?: string;
  maxDepth?: number;
  limit?: number;
}): {
  entries: Array<{ path: string; kind: "file"; size: number }>;
  truncated: boolean;
  subdir: string;
} {
  const rawSubdir = options.subdir ?? "";
  if (rawSubdir.includes("\0")) {
    throw new Error("Path must not contain NUL bytes.");
  }
  const cleanSubdir = rawSubdir
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");

  if (isAbsolute(cleanSubdir) || /^[a-z]:/i.test(cleanSubdir) || cleanSubdir.split("/").includes("..")) {
    throw new Error(`Access denied: subdir "${rawSubdir}" is not in the ${AGENTDECK_DOCS_WORKSPACE} read-only whitelist.`);
  }
  if (cleanSubdir !== "" && cleanSubdir !== "." && cleanSubdir !== ".agentdeck") {
    throw new Error(`Access denied: subdir "${rawSubdir}" is not in the ${AGENTDECK_DOCS_WORKSPACE} read-only whitelist.`);
  }

  const maxDepth = options.maxDepth ?? 2;
  const maxEntries = options.limit ?? 100;
  const isAgentDeckSubdir = cleanSubdir === ".agentdeck";

  const matched: Array<{ path: string; kind: "file"; size: number }> = [];
  for (const spec of VIRTUAL_AGENTDECK_DOCS) {
    if (isAgentDeckSubdir) {
      if (!spec.virtualPath.startsWith(".agentdeck/")) continue;
    } else {
      const depth = spec.virtualPath.split("/").length;
      if (depth > maxDepth) continue;
    }
    const resolved = resolveVirtualDocCandidate(spec, options);
    if (!resolved) continue;
    matched.push({ path: spec.virtualPath, kind: "file", size: resolved.size });
  }

  const truncated = matched.length > maxEntries;
  return {
    entries: matched.slice(0, maxEntries),
    truncated,
    subdir: cleanSubdir || ".",
  };
}

export function resolveVirtualDocFile(
  relPath: string,
  options: { projectRoot: string; agentDeckSkillPath?: string },
): { virtualPath: string; realTarget: string } {
  if (relPath.includes("\0")) {
    throw new Error("Path must not contain NUL bytes.");
  }
  const trimmed = relPath.trim();
  if (!trimmed || isAbsolute(trimmed) || /^[a-z]:/i.test(trimmed)) {
    throw new Error(`Access denied: path "${relPath}" is not in the ${AGENTDECK_DOCS_WORKSPACE} read-only whitelist.`);
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\/+/, "");
  if (normalized.split("/").includes("..")) {
    throw new Error(`Access denied: path "${relPath}" is not in the ${AGENTDECK_DOCS_WORKSPACE} read-only whitelist.`);
  }

  const spec = VIRTUAL_AGENTDECK_DOCS.find((entry) => entry.virtualPath === normalized);
  if (!spec) {
    throw new Error(`Access denied: path "${relPath}" is not in the ${AGENTDECK_DOCS_WORKSPACE} read-only whitelist.`);
  }

  const resolved = resolveVirtualDocCandidate(spec, options);
  if (!resolved) {
    throw new Error(`Whitelisted document "${spec.virtualPath}" does not exist or is not a regular file.`);
  }
  return { virtualPath: spec.virtualPath, realTarget: resolved.realTarget };
}
