import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getAgentDeckPaths } from "./database.js";

export type PrivacyRuleId =
  | "tracked-local-or-db"
  | "personal-path"
  | "private-domain"
  | "secret-or-token"
  | "custom-term";

export interface PrivacyAllowEntry {
  path: string;
  rule?: PrivacyRuleId;
  literal: string;
}

export interface PrivacyAuditConfig {
  customSensitiveTerms: string[];
  allowPaths: string[];
  allowEntries: PrivacyAllowEntry[];
}

export interface PrivacyFinding {
  file: string;
  line: number;
  rule: PrivacyRuleId;
  match: string;
}

export interface PrivacyAuditResult {
  root: string;
  mode: "git" | "release";
  configPath?: string;
  scannedFiles: number;
  skippedFiles: number;
  unreadablePaths: number;
  findings: PrivacyFinding[];
  passed: boolean;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", "__pycache__", ".venv", ".pytest_cache"]);
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
  ".woff", ".woff2", ".ttf", ".eot", ".zip", ".gz", ".tar",
  ".pdf", ".exe", ".dll", ".so", ".dylib", ".bin",
]);

const LOCAL_FILE_PATTERN = /(?:^|\/)(?!remote-mcp\.local\.example\.json$)[^/]*\.local\.[^/]+$/i;
const OBSIDIAN_WORKSPACE_PATTERN = /(?:^|\/)\.obsidian\/workspace(?:-mobile)?\.json$/i;
const DEMO_WORKSPACE_PATTERN = /^docs\/demo-vault\/(?:en|zh)\/\.obsidian\/workspace\.json$/;

const TRACKED_FORBIDDEN_PATH_PATTERNS: RegExp[] = [
  LOCAL_FILE_PATTERN,
  /^docs\/\.?demo-vault\/(?:en|zh)\/(?:\.agentdeck\/|\.obsidian\/plugins\/)/i,
  /(?:^|\/)\.obsidian\/plugins\/[^/]+\/data\.json$/i,
  /(?:^|\/)\.agenthub\/eval\//i,
  /\.(?:db|db-wal|db-shm|sqlite|sqlite3)$/i,
  /(?:^|\/)remote-audit\.jsonl$/i,
  /(?:^|\/)remote-heartbeat\.json$/i,
  /(?:^|\/)remote-mcp\.(?:pid|log(?:\.\d+)?)$/i,
  /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$/i,
  /^\.agentdeck\/(?:raw\/(?!\.gitkeep$)|state\/(?:ad-[^/]+\/|runs\/|tasks\/|journal\/|later\/|locks\/))/i,
  /^(?:项目|其他任务|Other Tasks|Projects|Inbox)\//i,
];

function forbiddenPath(path: string): boolean {
  if (OBSIDIAN_WORKSPACE_PATTERN.test(path)) return !DEMO_WORKSPACE_PATTERN.test(path);
  return TRACKED_FORBIDDEN_PATH_PATTERNS.some(pattern => pattern.test(path));
}

const PERSONAL_PATH_PATTERNS: RegExp[] = [
  /[A-Za-z]:[\\/]+Users[\\/]+(?!(?:user|example|dev|demo|your[_-]?name|<[^>]+>)\b)[A-Za-z0-9._-]+/gi,
  /(?<![A-Za-z]:)\/Users\/(?!(?:user|example|dev|demo|your[_-]?name|<[^>]+>)\b)[A-Za-z0-9._-]+\//g,
  /\/home\/(?!(?:user|example|dev|demo|your[_-]?name|<[^>]+>)\b)[A-Za-z0-9._-]+\//g,
];

const PRIVATE_DOMAIN_PATTERNS: RegExp[] = [
  /\b[a-zA-Z0-9][a-zA-Z0-9.-]*(?<!\.example)\.ts\.net\b/gi,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
];

const SECRET_TOKEN_PATTERNS: RegExp[] = [
  /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsh_cs_[A-Za-z0-9_-]{12,}\b/g,
  /\bscrypt:[a-f0-9]{16,}:[a-f0-9]{32,}\b/gi,
];

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[\\^$+?.()|{}[\]]/g, "\\$&");
    }
  }
  return new RegExp(`${re}$`, "i");
}

function loadPrivacyAuditConfig(
  root: string,
  explicitConfig?: string,
  stateDir?: string,
): { config: PrivacyAuditConfig; configPath?: string } {
  const candidates = [
    explicitConfig ? resolve(explicitConfig) : undefined,
    process.env.AGENTDECK_PRIVACY_AUDIT_CONFIG ? resolve(process.env.AGENTDECK_PRIVACY_AUDIT_CONFIG) : undefined,
    join(getAgentDeckPaths(root, stateDir).agentDeckDir, "privacy-audit.local.json"),
    join(root, ".agentdeck/state", "privacy-audit.local.json"),
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const raw = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
    const customSensitiveTerms = Array.isArray(raw.customSensitiveTerms)
      ? raw.customSensitiveTerms.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim())
      : [];
    const allowPaths = Array.isArray(raw.allowPaths)
      ? raw.allowPaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim())
      : [];
    const allowEntries = Array.isArray(raw.allowEntries)
      ? raw.allowEntries.filter(
          (item): item is PrivacyAllowEntry =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as PrivacyAllowEntry).path === "string" &&
            typeof (item as PrivacyAllowEntry).literal === "string",
        )
      : [];
    return {
      configPath: candidate,
      config: { customSensitiveTerms, allowPaths, allowEntries },
    };
  }
  return {
    config: { customSensitiveTerms: [], allowPaths: [], allowEntries: [] },
  };
}

function collectReleaseFiles(root: string, counts: { skipped: number; unreadable: number }): string[] {
  const results = new Set<string>();
  const addFile = (full: string): void => {
    const rel = relative(root, full).replaceAll("\\", "/");
    if (forbiddenPath(rel)) {
      counts.skipped += 1;
      return;
    }
    results.add(rel);
  };
  const entriesAt = (dir: string) => {
    try {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return [];
      return readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") counts.unreadable += 1;
      return [];
    }
  };
  const walk = (dir: string): void => {
    for (const entry of entriesAt(dir)) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        counts.skipped += 1;
      } else if (entry.isDirectory()) {
        const rel = relative(root, full).replaceAll("\\", "/");
        if (SKIP_DIRS.has(entry.name.toLowerCase()) ||
            forbiddenPath(rel + "/")) {
          counts.skipped += 1;
        } else {
          walk(full);
        }
      } else if (entry.isFile()) {
        addFile(full);
      }
    }
  };

  const isHubRoot = existsSync(join(root, ".agentdeck", "core"));
  if (isHubRoot) {
    for (const dir of [
      ".agentdeck/core/src",
      ".agentdeck/core/scripts",
      ".agentdeck/core/bin",
      ".agentdeck/core/docs",
      ".agentdeck/core/examples",
      ".agentdeck/core/test",
      ".obsidian/plugins/deck-office",
      "docs",
      ".agentdeck/templates",
      ".agentdeck/commands",
      ".agentdeck/state/context",
    ]) {
      walk(join(root, dir));
    }
    for (const file of [
      ".agentdeck/agent_dispatch.py",
      ".agentdeck/test_agent_dispatch.py",
      ".agentdeck/test_office_reader.cjs",
      ".agentdeck/test_graph_layout.cjs",
      ".agentdeck/test_graph_startree.cjs",
      ".agentdeck/test_card_actions.cjs",
      ".agentdeck/test_workbench_reader.cjs",
      ".agentdeck/test_reliability.py",
      ".agentdeck/test_round2.py",
      ".agentdeck/status-contract.json",
      ".agentdeck/lifecycle.cjs",
      ".agentdeck/telemetry-shared.cjs",
      ".agentdeck/core/package-lock.json",
      "CONTRIBUTING.md",
      ".agentdeck/AGENTDECK-WORKFLOW.md",
      ".agentdeck/SUBAGENT-DISPATCH.md",
      ".agentdeck/SKILL.md",
      ".agentdeck/core/AGENTS.md",
      ".agentdeck/core/CLAUDE.md",
      ".agentdeck/core/package.json",
      ".agentdeck/core/README.md",
      ".agentdeck/core/.gitignore",
      ".gitignore",
      "README.md",
      "README_zh.md",
      "CHANGELOG.md",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "工作台.md",
      "Dashboard.md",
      ".obsidian/snippets/agentdeck-visual.css",
      "AGENTS.md",
      "CLAUDE.md",
    ]) {
      if (existsSync(join(root, file))) addFile(join(root, file));
    }
    for (const entry of entriesAt(root)) {
      if (entry.isFile() && entry.name.endsWith(".base")) addFile(join(root, entry.name));
    }
    const agentdeckDir = join(root, ".agentdeck/state");
    if (existsSync(agentdeckDir)) {
      for (const entry of entriesAt(agentdeckDir)) {
        if (entry.isFile() && (entry.name.includes(".example.") || entry.name === "checks.json")) {
          addFile(join(agentdeckDir, entry.name));
        }
      }
    }
  } else {
    walk(root);
  }
  return [...results].sort();
}

function collectGitFiles(root: string): string[] {
  const raw = execFileSync("git", ["-C", root, "ls-files", "-z"], {
    windowsHide: true,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  return raw
    .toString("utf8")
    .split("\0")
        .filter(Boolean)
    .sort();
}

function isInsideGitWorkTree(root: string): boolean {
  if (existsSync(join(root, ".git"))) return true;
  try {
    const out = execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], {
      windowsHide: true,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.toString("utf8").trim() === "true";
  } catch {
    return false;
  }
}

function hasInlineAllow(line: string, rule: PrivacyRuleId): boolean {
  const match = /agentdeck-privacy:\s*allow\s+([a-z0-9_-]+)/i.exec(line);
  return Boolean(match && match[1]?.toLowerCase() === rule);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function runPrivacyAudit(options: {
  root?: string;
  scope?: "auto" | "git" | "release";
  configPath?: string;
  stateDir?: string;
} = {}): PrivacyAuditResult {
  const root = resolve(options.root ?? process.cwd());
  const requestedScope = options.scope ?? "auto";
  const hasGit = isInsideGitWorkTree(root);
  const mode: "git" | "release" = requestedScope === "auto" ? (hasGit ? "git" : "release") : requestedScope;

  if (mode === "git" && !hasGit) {
    throw new Error(`--scope git requested, but "${root}" is not a Git repository.`);
  }

  const { config, configPath } = loadPrivacyAuditConfig(root, options.configPath, options.stateDir);
  const allowPathMatchers = config.allowPaths.map(globToRegExp);
  const counts = { skipped: 0, unreadable: 0 };
  let scannedFiles = 0;
  const files = mode === "git" ? collectGitFiles(root) : collectReleaseFiles(root, counts);
  const findings: PrivacyFinding[] = [];

  const isAllowEntry = (relPath: string, rule: PrivacyRuleId, snippet: string): boolean => {
    const norm = relPath.replaceAll("\\", "/");
    return config.allowEntries.some(
      (entry) =>
        entry.path.replaceAll("\\", "/").toLowerCase() === norm.toLowerCase() &&
        (!entry.rule || entry.rule === rule) &&
        snippet.includes(entry.literal),
    );
  };

  for (const relPath of files) {
    if (allowPathMatchers.some((re) => re.test(relPath))) {
      counts.skipped += 1;
      continue;
    }

    if (mode === "git" && forbiddenPath(relPath)) {
      findings.push({
        file: relPath,
        line: 1,
        rule: "tracked-local-or-db",
        match: relPath,
      });
      counts.skipped += 1;
      continue;
    }

    const dotIdx = relPath.lastIndexOf(".");
    if (dotIdx >= 0 && BINARY_EXTENSIONS.has(relPath.slice(dotIdx).toLowerCase())) {
      counts.skipped += 1;
      continue;
    }

    const fullPath = join(root, relPath);
    let buf: Buffer;
    try {
      const st = lstatSync(fullPath);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) {
        counts.skipped += 1;
        continue;
      }
      buf = readFileSync(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") counts.skipped += 1;
      else counts.unreadable += 1;
      continue;
    }
    if (isBinaryBuffer(buf)) {
      counts.skipped += 1;
      continue;
    }
    scannedFiles += 1;

    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? "";
      const lineNum = idx + 1;

      const checkPatterns = (rule: PrivacyRuleId, patterns: RegExp[]) => {
        if (hasInlineAllow(lineText, rule)) return;
        for (const pattern of patterns) {
          pattern.lastIndex = 0;
          for (const m of lineText.matchAll(pattern)) {
            const snippet = m[0];
            if (isAllowEntry(relPath, rule, snippet)) continue;
            findings.push({ file: relPath, line: lineNum, rule, match: rule === "secret-or-token" ? "[REDACTED]" : snippet });
          }
        }
      };

      checkPatterns("personal-path", PERSONAL_PATH_PATTERNS);
      checkPatterns("private-domain", PRIVATE_DOMAIN_PATTERNS);
      checkPatterns("secret-or-token", SECRET_TOKEN_PATTERNS);

      if (config.customSensitiveTerms.length > 0 && !hasInlineAllow(lineText, "custom-term")) {
        const lowerLine = lineText.toLowerCase();
        for (const term of config.customSensitiveTerms) {
          if (lowerLine.includes(term.toLowerCase()) && !isAllowEntry(relPath, "custom-term", term)) {
            findings.push({ file: relPath, line: lineNum, rule: "custom-term", match: term });
          }
        }
      }
    }
  }

  return {
    root,
    mode,
    ...(configPath ? { configPath } : {}),
    scannedFiles,
    skippedFiles: counts.skipped,
    unreadablePaths: counts.unreadable,
    findings,
    passed: findings.length === 0 && counts.unreadable === 0,
  };
}

export function formatPrivacyAuditReport(result: PrivacyAuditResult): string {
  const lines = [
    `Privacy audit (${result.mode}) root: ${result.root}`,
    `Scanned files: ${result.scannedFiles}`,
    `Skipped files or directories: ${result.skippedFiles}`,
    `Unreadable paths: ${result.unreadablePaths}`,
    ...(result.configPath ? [`Config: ${result.configPath}`] : []),
  ];
  if (result.passed) {
    lines.push("Status: PASS (0 privacy findings).");
    return lines.join("\n");
  }
  lines.push(`Status: FAIL (${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}, ${result.unreadablePaths} unreadable paths).`);
  for (const item of result.findings) {
    lines.push(`- ${item.file}:${item.line} [${item.rule}] ${item.match}`);
  }
  return lines.join("\n");
}
