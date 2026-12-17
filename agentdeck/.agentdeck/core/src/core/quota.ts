import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentAdapter } from "../adapters/adapter.js";
import { getAgentDeckPaths } from "./database.js";

export const DEFAULT_HANDOFF_THRESHOLD = 7;
export type QuotaState = "ok" | "handoff" | "unknown";

export interface QuotaWindow {
  name: string;
  remainingPercent: number;
  resetsAt?: string;
}

export interface QuotaReport {
  agent: string;
  state: QuotaState;
  windows: QuotaWindow[];
  lowest?: QuotaWindow;
  reason?: string;
  source: string;
  observedAt?: string;
  threshold: number;
}

export function decideQuota(input: {
  agent: string;
  source: string;
  windows: QuotaWindow[];
  observedAt?: string;
  threshold?: number;
  now?: number;
}): QuotaReport {
  const { agent, source, observedAt } = input;
  const threshold = input.threshold ?? DEFAULT_HANDOFF_THRESHOLD;
  const now = input.now ?? Date.now();
  const windows = input.windows.filter(window =>
    typeof window?.name === "string" && window.name.trim() &&
    Number.isFinite(window.remainingPercent) && window.remainingPercent >= 0 &&
    window.remainingPercent <= 100 &&
    (window.resetsAt === undefined || typeof window.resetsAt === "string" && Date.parse(window.resetsAt) > now),
  );
  const base = { agent, source, observedAt, threshold, windows };
  if (windows.length === 0) return { ...base, state: "unknown", reason: "no current usage windows were reported" };
  const lowest = windows.reduce((a, b) => a.remainingPercent <= b.remainingPercent ? a : b);
  const age = observedAt === undefined ? 0 : (now - Date.parse(observedAt)) / 60_000;
  const belowThreshold = lowest.remainingPercent <= threshold;
  if (belowThreshold && (lowest.resetsAt !== undefined || age >= 0 && age <= 15)) {
    return { ...base, state: "handoff", lowest, reason: lowest.name + " window at " + lowest.remainingPercent + "% remaining" };
  }
  if (!Number.isFinite(age) || age < 0 || age > 15) {
    return { ...base, state: "unknown", lowest, reason: "usage reading is stale or missing a valid observation time" };
  }
  return { ...base, state: "ok", lowest };
}

/** Read the optional model-neutral snapshot produced by an external reporter. */
export function checkQuota(
  agent: string,
  usage?: AgentAdapter["usage"],
  projectRoot = process.env.AGENTDECK_HUB_ROOT ?? process.cwd(),
  stateDir?: string,
  now?: number,
): QuotaReport {
  const source = usage?.file ?? "unconfigured";
  const base = { agent, source, threshold: usage?.threshold ?? DEFAULT_HANDOFF_THRESHOLD };
  if (!usage) return { ...base, windows: [], state: "unknown", reason: "no usage snapshot configured" };
  try {
    const directory = getAgentDeckPaths(projectRoot, stateDir).agentDeckDir;
    const snapshot = JSON.parse(readFileSync(resolve(directory, usage.file), "utf8"));
    if (typeof snapshot?.observedAt !== "string" || !Array.isArray(snapshot.windows)) {
      throw new Error("expected observedAt and windows");
    }
    return decideQuota({ ...base, observedAt: snapshot.observedAt, windows: snapshot.windows, now });
  } catch {
    return { ...base, windows: [], state: "unknown", reason: "usage snapshot unavailable or invalid" };
  }
}

export function describeQuota(report: QuotaReport): string {
  const windows = report.windows.map(window => window.name + " " + window.remainingPercent + "% left").join(", ");
  const context = [windows, report.reason].filter(Boolean).join("; ");
  const state = { ok: "keep working", handoff: "HAND OFF", unknown: "could not tell" }[report.state];
  return report.agent + ": " + state + (context ? " (" + context + ")" : "") + " [source: " + report.source + "]";
}
