import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parse } from "yaml";

export const outputFormatSchema = z.enum(["claude-json", "codex-jsonl", "antigravity-json", "dsh-jsonl"]);
export type AgentOutputFormat = z.infer<typeof outputFormatSchema>;

const commandTemplateSchema = z.object({
  args: z.array(z.string()).min(1),
});

const scopeArgsSchema = z.object({
  // Replaces a "{scopeArgs}" template element when the task has a scope.
  scoped: z.array(z.string()),
  // Replaces "{scopeArgs}" when the task has no explicit scope.
  unscoped: z.array(z.string()).default([]),
});

const tierSettingSchema = z.object({
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
});

const agentAdapterSchema = z.object({
  displayName: z.string().trim().min(1),
  command: z.string().trim().min(1),
  run: commandTemplateSchema,
  resume: commandTemplateSchema,
  scope: scopeArgsSchema.optional(),
  usage: z.object({
    file: z.string().trim().min(1),
    threshold: z.number().min(0).max(100).optional(),
  }).optional(),
  tiers: z.object({ fast: tierSettingSchema, balanced: tierSettingSchema, strong: tierSettingSchema }).partial().optional(),
  modelDefaults: tierSettingSchema.optional(),
  modelAliases: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
  permissions: z.object({
    "read-only": z.array(z.string()).optional(),
    "workspace-write": z.array(z.string()).optional(),
  }).optional(),
  permissionEnv: z.string().trim().min(1).optional(),
  mcpArgs: z.array(z.string()).optional(),
  // Replace a "{modelArgs}" template element: each list is used when the tier
  // sets that value, with "{value}" filled in.
  modelFlags: z
    .object({ model: z.array(z.string()).optional(), effort: z.array(z.string()).optional() })
    .optional(),
  // Pass selected model/effort via environment variables (used by CLIs that read their settings from the environment).
  modelEnv: z
    .object({ model: z.string().trim().min(1).optional(), effort: z.string().trim().min(1).optional() })
    .optional(),
  // Agent-specific lines added to a new delegated task's instructions.
  workerNotes: z.array(z.string().trim().min(1)).optional(),
  // Optional fixed directory where this agent's CLI spawns so its native session logs stay grouped there.
  sessionWorkspace: z.string().trim().min(1).optional(),
  output: outputFormatSchema,
  instructionsFile: z.string().trim().min(1),
});

const registrySchema = z.object({
  version: z.literal(1),
  agents: z.record(z.string().regex(/^[a-z0-9-]+$/), agentAdapterSchema),
});

export type AgentAdapter = z.infer<typeof agentAdapterSchema>;
export type AgentRegistry = z.infer<typeof registrySchema>;

export function validateModelOverride(adapter: AgentAdapter, model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const id = model.trim();
  const aliases = adapter.modelAliases ?? {};
  const resolved = Object.hasOwn(aliases, id) ? aliases[id]! : id;
  const available = new Set([
    ...Object.keys(aliases),
    ...Object.values(aliases),
    ...[adapter.modelDefaults, ...Object.values(adapter.tiers ?? {})].flatMap(setting => setting?.model ? [setting.model] : []),
  ]);
  const canPassModel = Boolean(adapter.modelFlags?.model?.length || adapter.modelEnv?.model);
  if (!canPassModel || !available.has(id)) {
    const suffix = canPassModel && available.size ? " Available: " + [...available].join(", ") + "." : "";
    throw new Error('Unsupported model "' + id + '" for ' + adapter.displayName + "." + suffix);
  }
  return resolved;
}

/** A delegated write scope, resolved against the worker's checkout. */
export interface CommandScope {
  patterns: string[];
  /** Absolute scope directories; the first is the primary sandbox root. */
  directories: string[];
}

export interface AgentCommand {
  agent: string;
  command: string;
  args: string[];
  output: AgentOutputFormat;
  resumed: boolean;
  env?: Record<string, string>;
}

export interface AgentCommandOptions {
  mcpArgs?: string[];
  permission?: "read-only" | "workspace-write";
}

/** The value for one Codex -c argument, using TOML basic strings. */
export function buildCodexMcpOverride(options: {
  nodePath?: string;
  binPath: string;
  cwd: string;
  envVars?: string[];
}): string {
  const quote = (value: string) => JSON.stringify(value).replaceAll("\u007f", "\\u007f");
  const array = (values: string[]) => "[" + values.map(quote).join(",") + "]";
  return [
    "mcp_servers.agentdeck={command=" + quote(options.nodePath ?? process.execPath),
    "args=" + array([options.binPath, "mcp"]),
    "cwd=" + quote(options.cwd),
    "env_vars=" + array(options.envVars ?? []),
    'default_tools_approval_mode="approve"}',
  ].join(",");
}

export const defaultAgentsPath = fileURLToPath(new URL("./agents.yaml", import.meta.url));
const bundledState = fileURLToPath(new URL("../../../state/", import.meta.url));

export function resolveAgentsPath(
  root = process.env.AGENTDECK_HUB_ROOT,
  stateDir = process.env.AGENTDECK_STATE_DIR,
): string {
  const directory = stateDir ?? (root ? join(root, ".agentdeck", "state") : bundledState);
  for (const name of ["agents.local.yaml", "agents.yaml", "agents.example.yaml"]) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  const reference = join(bundledState, "agents.example.yaml");
  return existsSync(reference) ? reference : defaultAgentsPath;
}

function validateTemplate(
  agent: string,
  name: "run" | "resume",
  args: string[],
): void {
  // Windows sandbox/profile paths can include a braced UUID. It is a
  // literal directory component, not a substitution in the adapter contract.
  const joined = args.join("\n").replace(/(^|[\\/.])\{[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}(?=[\\/])/gim, "$1");
  const placeholders = [...joined.matchAll(/\{([^}]+)\}/g)].map(
    (match) => match[1],
  );
  const slots = ["scopeArgs", "modelArgs", "mcpArgs", "permissionArgs"];
  const allowed = new Set(["prompt", ...slots]);
  if (name === "resume") allowed.add("session");
  const unknown = placeholders.filter((placeholder) => !allowed.has(placeholder));
  if (unknown.length > 0) {
    throw new Error(
      `Adapter "${agent}" ${name} command has unknown placeholder {${unknown[0]}}.`,
    );
  }
  if (!placeholders.includes("prompt")) {
    throw new Error(`Adapter "${agent}" ${name} command must include {prompt}.`);
  }
  if (name === "resume" && !placeholders.includes("session")) {
    throw new Error(`Adapter "${agent}" resume command must include {session}.`);
  }
  for (const name of slots) {
    const slot = "{" + name + "}";
    if (args.some((arg) => arg.includes(slot) && arg !== slot)) {
      throw new Error(`Adapter "${agent}" ${name} command must use ${slot} as a whole argument.`);
    }
  }
}

const scopePlaceholders = new Set(["scopePattern", "scopeRoot", "scopeExtraDir"]);

function validateScopeArgs(agent: string, args: string[]): void {
  for (const arg of args) {
    const names = [...arg.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const unknown = names.find((placeholder) => !scopePlaceholders.has(placeholder ?? ""));
    if (unknown) {
      throw new Error(`Adapter "${agent}" scope args have unknown placeholder {${unknown}}.`);
    }
    if (new Set(names).size > 1) {
      throw new Error(`Adapter "${agent}" scope args may use one placeholder per argument.`);
    }
  }
}

/**
 * Expand scope arguments. {scopeRoot} is the first scope directory;
 * an argument containing {scopePattern} or {scopeExtraDir} is repeated once per
 * pattern or per additional directory (and dropped when there are none).
 */
function expandScopeArgs(args: string[], scope: CommandScope): string[] {
  const [root = "", ...extraDirectories] = scope.directories;
  return args.flatMap((arg) => {
    if (arg.includes("{scopePattern}")) {
      return scope.patterns.map((pattern) => arg.replaceAll("{scopePattern}", pattern));
    }
    if (arg.includes("{scopeExtraDir}")) {
      return extraDirectories.map((directory) =>
        arg.replaceAll("{scopeExtraDir}", directory),
      );
    }
    return [arg.replaceAll("{scopeRoot}", root)];
  });
}

export function loadAgentRegistry(
  configPath = process.env.AGENTDECK_AGENTS_CONFIG,
  root?: string,
  stateDir?: string,
): AgentRegistry {
  const source = readFileSync(configPath || resolveAgentsPath(root, stateDir), "utf8");
  const parsed = registrySchema.parse(parse(source));
  if (Object.keys(parsed.agents).length === 0) {
    throw new Error("Agent configuration must contain at least one agent.");
  }

  for (const [name, adapter] of Object.entries(parsed.agents)) {
    validateTemplate(name, "run", adapter.run.args);
    validateTemplate(name, "resume", adapter.resume.args);
    if (adapter.scope) {
      validateScopeArgs(name, adapter.scope.scoped);
      validateScopeArgs(name, adapter.scope.unscoped);
    }
  }
  return parsed;
}

export function getAgentAdapter(
  agent: string,
  registry = loadAgentRegistry(),
): AgentAdapter {
  const adapter = registry.agents[agent];
  if (!adapter) {
    const available = Object.keys(registry.agents).sort().join(", ");
    throw new Error(`Unknown agent "${agent}". Available agents: ${available}.`);
  }
  return adapter;
}

export function buildAgentCommand(
  agent: string,
  prompt: string,
  sessionId?: string,
  registry = loadAgentRegistry(),
  scope?: CommandScope,
  model?: { model?: string; effort?: string },
  options?: AgentCommandOptions,
): AgentCommand {
  const adapter = getAgentAdapter(agent, registry);
  let template = sessionId ? adapter.resume.args : adapter.run.args;
  // Preserve the configured non-Git workspace policy on Codex exec resume.
  if (sessionId && agent === "codex" && template[0] === "exec" && template.includes("resume") &&
      adapter.run.args.includes("--skip-git-repo-check") && !template.includes("--skip-git-repo-check")) {
    const at = template.indexOf("resume") + 1;
    template = [...template.slice(0, at), "--skip-git-repo-check", ...template.slice(at)];
  }
  // A tier may be display-only on legacy adapters with no model transport.
  // validateModelOverride already refuses explicit model IDs for those adapters.
  if (model?.model && adapter.modelFlags?.model && !adapter.modelEnv?.model && (
      template.filter(x => x === "{modelArgs}").length !== 1 ||
      !adapter.modelFlags?.model?.some(x => x.includes("{value}")))) {
    throw new Error("Adapter cannot pass the requested model on " + (sessionId ? "resume" : "start"));
  }
  const permission = options?.permission ?? "read-only";
  const usesPermissionSlot = template.includes("{permissionArgs}");
  const hasWriteScope = scope && (!usesPermissionSlot || permission !== "read-only");
  const scopeArgs = hasWriteScope
    ? expandScopeArgs(adapter.scope?.scoped ?? [], scope)
    : (adapter.scope?.unscoped ?? []);
  const fill = (flag: string[] | undefined, value: string | undefined) =>
    flag && value ? flag.map((part) => part.replaceAll("{value}", value)) : [];
  const modelArgs = [
    ...fill(adapter.modelFlags?.model, model?.model),
    ...fill(adapter.modelFlags?.effort, model?.effort),
  ];
  const permissionArgs = adapter.permissions?.[permission] ?? [];
  const env: Record<string, string> = {};
  if (adapter.permissionEnv) env[adapter.permissionEnv] = permission;
  if (adapter.modelEnv?.model && model?.model) env[adapter.modelEnv.model] = model.model;
  if (adapter.modelEnv?.effort && model?.effort) env[adapter.modelEnv.effort] = model.effort;
  const slots = new Map([
    ["{scopeArgs}", usesPermissionSlot && permission === "read-only" && permissionArgs.length ? [] : scopeArgs],
    ["{modelArgs}", modelArgs],
    ["{mcpArgs}", options?.mcpArgs ?? adapter.mcpArgs ?? []],
    ["{permissionArgs}", permissionArgs],
  ]);
  const args = template.flatMap((argument) => slots.get(argument) ?? [
    argument.replace(/\{(prompt|session)\}/g, (_, name) => name === "prompt" ? prompt : sessionId ?? ""),
  ]);

  return {
    agent,
    command: adapter.command,
    args,
    output: adapter.output,
    resumed: Boolean(sessionId),
    ...(Object.keys(env).length ? { env } : {}),
  };
}
