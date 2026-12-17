import { cardCodePattern, loadCardPolicy } from "./card-policy.js";
import { cardFolders } from "./i18n.js";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface CardReference {
  path: string;
  task_id: string | null;
  code: string;
  project: string;
  depth: number;
}

interface CardCode {
  code: string;
  aliases: string[];
  parent: string | null;
}

const helper = fileURLToPath(new URL("./card_codes.py", import.meta.url));

function cardCommand<T>(
  operation: "reserve" | "lookup",
  vault: string,
  value: string,
  args: string[] = [],
  projectRoutingPath?: string,
  stateDir?: string,
): T {
  const python = process.env.AGENTDECK_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const env = projectRoutingPath
    ? { ...process.env, AGENTDECK_PROJECT_ROUTING: resolve(projectRoutingPath) }
    : process.env;
  const result = spawnSync(python, ["-B", "-X", "utf8", helper, operation, vault, value, ...(stateDir ? ["--state-dir=" + resolve(stateDir)] : []), ...args], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    timeout: 45_000,
    env,
  });
  if (result.error) throw new Error("Could not run the AgentDeck card allocator", { cause: result.error });
  if (result.status !== 0) throw new Error(result.stderr.trim() || "AgentDeck card allocator failed.");
  return JSON.parse(result.stdout) as T;
}

export function findTaskCard(vault: string, reference: string, projectRoutingPath?: string, stateDir?: string): CardReference | null {
  return cardCommand<CardReference | null>("lookup", vault, reference, [], projectRoutingPath, stateDir);
}

export function taskVault(projectRoot: string, configured = process.env.AGENTDECK_OBSIDIAN_DIR): string | undefined {
  return configured ?? ([".obsidian", ...cardFolders].some(folder => existsSync(join(projectRoot, folder))) ? projectRoot : undefined);
}

export function resolveTaskId(reference: string, vault = process.env.AGENTDECK_OBSIDIAN_DIR, projectRoutingPath?: string, stateDir?: string): string {
  if (!vault || /^task-[0-9a-f-]{36}$/i.test(reference)) return reference;
  const pattern = cardCodePattern(loadCardPolicy(vault, undefined, stateDir).numbering);
  const cardReference = pattern.test(reference) || /[\\/]|\.md$/i.test(reference) || isAbsolute(reference);
  return (cardReference ? findTaskCard(vault, reference, projectRoutingPath, stateDir)?.task_id : undefined) || reference;
}

export function reserveTaskCode(
  vault: string,
  id: string,
  project = "",
  parentId?: string,
  code = "",
  projectRoutingPath?: string,
  stateDir?: string,
): CardCode {
  return cardCommand<CardCode>("reserve", vault, id, [
    "--project=" + project,
    ...(parentId ? ["--parent-id=" + parentId] : []),
    ...(code ? ["--code=" + code] : []),
  ], projectRoutingPath, stateDir);
}
