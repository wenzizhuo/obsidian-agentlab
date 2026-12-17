import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type CardKind = "task" | "project_hub" | "sub_hub";
export type CoordinatorCardKind = Exclude<CardKind, "task">;
export type SubHubStatus = "active" | "archived";

interface StatusContract {
  cardKinds: {
    default: "task";
    coordinators: CoordinatorCardKind[];
    subHubStatuses: SubHubStatus[];
  };
  card: {
    statuses: string[];
    flags: string[];
    legacyFlagMap: Record<string, string>;
    labels: Record<string, string>;
    aliases: Record<string, string>;
    active: string[];
    terminal: string[];
    alert: string[];
    recentClosed: string[];
    claimRefused: string[];
    runRefused: string[];
  };
  task: {
    persisted: string[];
    terminal: string[];
    persistedTerminal: string[];
    stoppable: string[];
    pausable: string[];
  };
}

const contractPath = fileURLToPath(new URL("../../../status-contract.json", import.meta.url));
const contract = JSON.parse(readFileSync(contractPath, "utf8")) as StatusContract;

export const COORDINATOR_CARD_KINDS = contract.cardKinds.coordinators;
export const SUB_HUB_STATUSES = new Set<string>(contract.cardKinds.subHubStatuses);

export function isCoordinatorCardKind(value: unknown): value is CoordinatorCardKind {
  return contract.cardKinds.coordinators.some(kind => value === kind);
}

export function cardKind(value: unknown): CardKind {
  return isCoordinatorCardKind(value) ? value : contract.cardKinds.default;
}

export const CARD_STATUSES = new Set(contract.card.statuses);
export const CARD_FLAGS = new Set(contract.card.flags);
export const CARD_LEGACY_FLAG_MAP: Readonly<Record<string, string>> = contract.card.legacyFlagMap;
export const CARD_STATUS_LABELS: Readonly<Record<string, string>> = contract.card.labels;
export const CARD_ACTIVE_STATUSES = new Set(contract.card.active);
export const CARD_TERMINAL_STATUSES = new Set(contract.card.terminal);
export const CARD_ALERT_STATUSES = new Set(contract.card.alert);
export const CARD_RECENT_CLOSED_STATUSES = new Set(contract.card.recentClosed);
export const CLAIM_REFUSED_STATUSES = new Set(contract.card.claimRefused);
export const RUN_REFUSED_STATUSES = new Set(contract.card.runRefused);
export const TASK_PERSISTED_STATUSES = contract.task.persisted;
export const TASK_TERMINAL_STATUSES = new Set(contract.task.terminal);
export const TASK_PERSISTED_TERMINAL_STATUSES = new Set(contract.task.persistedTerminal);
export const TASK_STOPPABLE_STATUSES = contract.task.stoppable;
export const TASK_PAUSABLE_STATUSES = contract.task.pausable;

/** Candidates only. Use lifecycle() for review-aware membership. */
export const CARD_ACTIVE_WITH_ALIASES = new Set([
  ...contract.card.active,
  ...Object.entries(contract.card.aliases)
    .filter(([, target]) => contract.card.active.includes(target))
    .map(([alias]) => alias),
]);

/** Normalize a raw status (case, aliases) to a canonical card status when known. */
export function canonicalCardStatus(raw: string | undefined | null): string {
  const key = String(raw ?? "").trim().toLowerCase();
  return contract.card.aliases[key] ?? key;
}

export interface LifecycleInput {
  status?: string | null;
  reviewStatus?: string;
  adType?: string;
  blocked?: boolean | string;
  async?: boolean | string;
  orphaned?: boolean | string;
  needsReassignment?: boolean | string;
  externalState?: string | null;
  needsDecision?: boolean | string;
  handoffPending?: boolean | string;
}

export interface LifecycleFlags {
  blocked: boolean;
  async: boolean;
  orphaned: boolean;
  needs_reassignment: boolean;
  handoff_pending: boolean;
  needs_decision: boolean;
}

export const lifecycle: (input: LifecycleInput) => {
  status: string;
  group: "open" | "in_progress" | "async" | "attention" | "deferred" | "history" | "excluded";
  reason: "blocked" | "decision" | "acceptance" | "review_failed" | "handoff" | null;
  current: boolean;
  delivered: boolean;
  flags: LifecycleFlags;
} = createRequire(import.meta.url)("../../../lifecycle.cjs").lifecycle;

export function isCardActive(status: LifecycleInput["status"], reviewStatus?: string): boolean {
  return lifecycle({ status, reviewStatus }).current;
}
