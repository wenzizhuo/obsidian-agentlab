import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface StatusContract {
  card: {
    statuses: string[];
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

export const CARD_STATUSES = new Set(contract.card.statuses);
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

/** Active canonical statuses plus every legacy alias that normalizes to one. */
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

/** Active = shown in "current tasks". Unknown statuses fall back to false. */
export function isCardActive(raw: string | undefined | null): boolean {
  const key = String(raw ?? "").trim().toLowerCase();
  return CARD_ACTIVE_STATUSES.has(key) || CARD_ACTIVE_STATUSES.has(canonicalCardStatus(key));
}
