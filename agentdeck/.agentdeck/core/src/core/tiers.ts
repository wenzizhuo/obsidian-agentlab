// Model tiers: the delegating agent (or you) picks how hard a task is, and
// each agent's adapter maps that tier to a real model or reasoning effort.
// Omitted tiers use the installed agent's model. Callers can request a free
// keyword guess with "auto".

import type { AgentAdapter } from "../adapters/adapter.js";

export const MODEL_TIERS = ["fast", "balanced", "strong"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
/** What a caller may ask for: a tier, "auto" (guess), or "default" (the agent's own setting). */
export type TierRequest = ModelTier | "auto" | "default";

export interface TierChoice {
  /** undefined means the agent runs on its own configured model. */
  tier?: ModelTier;
  /** Why this tier, in plain words, shown on the dashboard. */
  reason: string;
}

const strongWords =
  /\b(refactor\w*|architect\w*|redesign\w*|security|vulnerab\w*|auth\w*|migrat\w*|concurren\w*|race conditions?|deadlocks?|performance|optimi[sz]\w*|debug\w*|investigat\w*|root cause|algorithm\w*)\b/i;
const fastWords =
  /\b(typos?|renam\w*|readme|docs?|documentation|comments?|formatting|lint\w*|bump|changelog|wording|spelling)\b/i;

/** A free first guess at difficulty from the request's wording and length. */
export function guessTier(prompt: string): TierChoice {
  const strong = strongWords.exec(prompt);
  if (strong) return { tier: "strong", reason: `auto: mentions "${strong[0].toLowerCase()}"` };
  if (prompt.length > 1500) return { tier: "strong", reason: "auto: long, detailed request" };
  const fast = fastWords.exec(prompt);
  if (fast && prompt.length < 600) return { tier: "fast", reason: `auto: small change ("${fast[0].toLowerCase()}")` };
  return { tier: "balanced", reason: "auto: ordinary task" };
}

/** Resolve what a caller asked for into the tier stored on the task. */
export function chooseTier(request: TierRequest | undefined, prompt: string, chosenBy: string): TierChoice {
  if (request === "auto") return guessTier(prompt);
  if (request === undefined || request === "default") return { reason: `the agent's own model, chosen by ${chosenBy}` };
  return { tier: request, reason: `chosen by ${chosenBy}` };
}

export interface ModelSelection {
  model?: string;
  effort?: string;
}

const MISSING_MODEL_TOKENS = new Set(["", "unknown", "agent default", "default", "null", "undefined", "~", "none"]);

export function normalizeModelToken(raw: string | undefined | null): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || MISSING_MODEL_TOKENS.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

export function inferEffortForModel(
  adapter: AgentAdapter | undefined,
  model?: string | null,
  tier?: ModelTier | null,
): string | undefined {
  if (!adapter) return undefined;
  const selected = modelForTier(adapter, tier ?? undefined);
  if (selected?.effort && (!selected.model || selected.model === model)) return selected.effort;
  const defaults = adapter.modelDefaults;
  const defaultModel = defaults?.model && (adapter.modelAliases?.[defaults.model] ?? defaults.model);
  if (defaults?.effort && (!defaultModel || defaultModel === model)) return defaults.effort;
  return Object.values(adapter.tiers ?? {}).find(setting =>
    setting.model && (adapter.modelAliases?.[setting.model] ?? setting.model) === model && setting.effort,
  )?.effort;
}

export function resolveEffectiveModel(
  adapter: AgentAdapter,
  options: { explicitModel?: string | null; tier?: ModelTier | null } = {},
): ModelSelection | undefined {
  const explicit = normalizeModelToken(options.explicitModel);
  if (explicit) {
    const model = adapter.modelAliases?.[explicit] ?? explicit;
    const effort = inferEffortForModel(adapter, model, options.tier);
    return effort ? { model, effort } : { model };
  }
  const tier = options.tier ?? undefined;
  if (tier) return modelForTier(adapter, tier);
  const defaults = adapter.modelDefaults;
  if (!defaults?.model && !defaults?.effort) return undefined;
  return { ...defaults, ...(defaults.model ? { model: adapter.modelAliases?.[defaults.model] ?? defaults.model } : {}) };
}

/** The model and effort an agent uses for a tier, or undefined for its own default. */
export function modelForTier(adapter: AgentAdapter, tier: ModelTier | undefined): ModelSelection | undefined {
  if (!tier) return undefined;
  const selection = adapter.tiers?.[tier];
  if (!selection?.model && !selection?.effort) return undefined;
  return { ...selection, ...(selection.model ? { model: adapter.modelAliases?.[selection.model] ?? selection.model } : {}) };
}

export function describeModel(selection: ModelSelection | undefined): string {
  if (!selection) return "agent default";
  return [selection.model, selection.effort ? `${selection.effort} effort` : ""].filter(Boolean).join(" · ");
}
