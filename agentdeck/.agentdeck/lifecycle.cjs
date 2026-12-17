"use strict";
const { card, cardKinds } = require("./status-contract.json");

const isTrue = (value) => value === true || String(value ?? "").trim().toLowerCase() === "true";

function lifecycle(input = {}) {
  const rawKey = String(input.status ?? "").trim().toLowerCase();
  const status = Object.hasOwn(card.aliases, rawKey) ? card.aliases[rawKey] : rawKey;
  const review = String(input.reviewStatus ?? input.review_status ?? "").trim().toLowerCase();
  const legacyFlag = (card.legacyFlagMap && Object.hasOwn(card.legacyFlagMap, rawKey))
    ? card.legacyFlagMap[rawKey]
    : null;

  const flags = {
    blocked: isTrue(input.blocked) || legacyFlag === "blocked",
    async: isTrue(input.async) || Boolean(String(input.externalState ?? input.external_state ?? "").trim()) || legacyFlag === "async",
    orphaned: isTrue(input.orphaned) || legacyFlag === "orphaned",
    needs_reassignment: isTrue(input.needsReassignment ?? input.needs_reassignment) || legacyFlag === "needs_reassignment",
    handoff_pending: isTrue(input.handoffPending ?? input.handoff_pending),
    needs_decision: isTrue(input.needsDecision ?? input.needs_decision),
  };

  const accepted = status === card.accepted.status && review === card.accepted.review;
  const baseGroup = cardKinds.coordinators.includes(input.adType ?? input.ad_type) || !card.statuses.includes(status)
    ? "excluded"
    : accepted
      ? "history"
      : card.groups[status];
  const delivered = baseGroup === "history" && (accepted || status === "closed");
  if (["history", "excluded", "deferred"].includes(baseGroup)) {
    return { status, group: baseGroup, current: false, delivered, reason: null, flags };
  }

  const hasAlert = flags.blocked || flags.orphaned || flags.needs_reassignment;
  const reason = review === "failed"
    ? "review_failed"
    : hasAlert
      ? (flags.needs_decision ? "decision" : "blocked")
      : flags.needs_decision
        ? "decision"
        : status === "completed"
          ? "acceptance"
          : flags.handoff_pending
            ? "handoff"
            : null;
  const effectiveGroup = reason
    ? "attention"
    : (status === "in_progress" && flags.async ? "async" : baseGroup);

  return { status, group: effectiveGroup, current: true, delivered, reason, flags };
}

module.exports = { lifecycle };
