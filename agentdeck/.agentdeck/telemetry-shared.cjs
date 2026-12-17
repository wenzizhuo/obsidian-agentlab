'use strict';
/**
 * Shared telemetry helpers used by BOTH the TS CLI (core/src/core/telemetry.ts)
 * and the Obsidian Office reader (agentdeck-office/reader.cjs). Keep logic here only
 * so the dashboard and `routing_telemetry` can never diverge again.
 */

const MISSING_MODEL = new Set(['unknown', 'agent default', 'default', 'null', 'undefined', '~', 'none']);
const MISSING_EFFORT = new Set(['default', 'unknown', 'null', 'undefined', '~', 'none']);
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Fold full-width brackets/spaces so "（High）" is parsed like "(High)". */
function foldPunctuation(text) {
  return String(text)
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[［]/g, '[')
    .replace(/[］]/g, ']')
    .replace(/\u3000/g, ' ');
}

/**
 * Parse a raw model label into { model, effort }.
 * Separates a reported effort annotation, such as "example-model (High)", from the model name.
 */
function parseCanonicalModel(raw) {
  if (typeof raw !== 'string') return { model: '', effort: null };
  let text = foldPunctuation(raw).trim();
  if (!text) return { model: '', effort: null };
  let effort = null;
  // Trailing "(Medium)" display-name effort.
  const paren = /\s*\(([^()]*)\)\s*$/.exec(text);
  if (paren) {
    const candidate = paren[1].trim().toLowerCase();
    if (EFFORTS.has(candidate)) {
      effort = candidate;
      text = text.slice(0, paren.index).trim();
    }
  }
  // A trailing bracketed context annotation accompanies the model label.
  text = text.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  return { model: text, effort };
}

function normalizeTelemetryIdentity(agentRaw, modelRaw, effortRaw) {
  const agent = (typeof agentRaw === 'string' && agentRaw.trim() ? agentRaw.trim() : 'unknown').toLowerCase();
  const rawModel = typeof modelRaw === 'string' ? modelRaw.trim() : '';
  const rawEffort = typeof effortRaw === 'string' ? effortRaw.trim() : '';
  const modelMissing = !rawModel || MISSING_MODEL.has(rawModel.toLowerCase());
  const effortMissing = !rawEffort || MISSING_EFFORT.has(rawEffort.toLowerCase());
  const parsed = modelMissing ? { model: '', effort: null } : parseCanonicalModel(rawModel);
  return {
    agent,
    model: parsed.model || 'unknown',
    effort: effortMissing ? (parsed.effort ?? 'unknown') : rawEffort.toLowerCase(),
  };
}

const REWORK_CUE = /(?:返工|重做|重跑|打回|不满意|未通过|修改意见|rework|retry|redo|reject)/i;

function tokenize(raw) {
  return new Set(
    String(raw || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_./-]+/gu, ' ')
      .split(/\s+/)
      .filter(Boolean),
  );
}

function promptSimilarity(a, b) {
  const sa = tokenize(a);
  const sb = tokenize(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

function scopesOverlap(aJson, bJson) {
  if (!aJson || !bJson) return false;
  try {
    const a = JSON.parse(aJson);
    const b = JSON.parse(bJson);
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return false;
    const setA = new Set(a.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
    return b.some((x) => setA.has(String(x).trim().toLowerCase()));
  } catch {
    return false;
  }
}

const ms = (value) => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Leaf-work-unit grouping (the 1/n first-pass denominator).
 *
 * 1. Full `rework_of` chain: ANY task (card or no_card, any parent) linked through
 *    `rework_of` is unioned. Targets may be a task id or a card short code
 *    (resolved with `codeToTaskId`). Union-find makes cycles harmless; cycles are
 *    counted in `cycles` for diagnostics.
 * 2. Heuristic merge for sequential no_card sub-delegations under one parent+agent.
 *
 * tasks: [{ id, agent, status, parent_id, no_card, rework_of, prompt, title,
 *           scope_json, created_at, finished_at }]
 * Returns { has(id), find(id), cycles }.
 */
function buildReworkGroups({ tasks, parentTaskIds, reviews, codeToTaskId }) {
  const byId = new Map();
  for (const t of tasks) if (t && t.id) byId.set(t.id, t);
  const parentOf = new Map();
  const find = (x) => {
    let cur = x;
    while (parentOf.has(cur) && parentOf.get(cur) !== cur) {
      const p = parentOf.get(cur);
      parentOf.set(cur, parentOf.get(p) ?? p);
      cur = p;
    }
    return cur;
  };
  const ensure = (x) => { if (!parentOf.has(x)) parentOf.set(x, x); };
  let cycles = 0;
  const union = (a, b) => {
    ensure(a); ensure(b);
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) { cycles += 1; return; }
    parentOf.set(rb, ra);
  };
  const isParent = (id) => Boolean(parentTaskIds && parentTaskIds.has(id));
  const resolveTarget = (ref) => {
    if (!ref) return null;
    const raw = String(ref).trim();
    if (byId.has(raw)) return raw;
    const viaCode = codeToTaskId && codeToTaskId.get(raw.toLowerCase());
    return viaCode && byId.has(viaCode) ? viaCode : null;
  };

  const groups = new Map();
  for (const t of byId.values()) {
    if (t.no_card === 1 && t.parent_id && !isParent(t.id)) {
      ensure(t.id);
      const key = `${t.parent_id}\0${String(t.agent || '').toLowerCase()}`;
      const list = groups.get(key) || [];
      list.push(t);
      groups.set(key, list);
    }
  }
  for (const t of byId.values()) {
    const target = resolveTarget(t.rework_of);
    if (target && target !== t.id && !isParent(t.id) && !isParent(target)) union(t.id, target);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => ms(a.created_at) - ms(b.created_at) || String(a.id).localeCompare(String(b.id)));
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      const prevEnd = ms(prev.finished_at);
      const curStart = ms(cur.created_at);
      if (prevEnd !== 0 && curStart < prevEnd) continue;
      const prevFailed = prev.status === 'failed' || (reviews && reviews.get(prev.id) === 'failed');
      const sameTitle = Boolean(prev.title && cur.title
        && String(prev.title).trim().toLowerCase() === String(cur.title).trim().toLowerCase());
      const cueOrSim = REWORK_CUE.test(String(cur.prompt || '')) || promptSimilarity(prev.prompt, cur.prompt) >= 0.4;
      if (prevFailed || sameTitle || scopesOverlap(prev.scope_json, cur.scope_json) || cueOrSim) union(prev.id, cur.id);
    }
  }
  return {
    has: (id) => parentOf.has(id),
    find: (id) => find(id),
    cycles,
  };
}

/**
 * Walk up the parent chain and return the first decisive ancestor verdict.
 * accessors: getParentId(id), getStatus(id), getReview(id). Cycle-safe.
 */
function resolveAncestorOutcome(startId, { getParentId, getStatus, getReview, maxHops = 10 }) {
  const seen = new Set([startId]);
  let cur = startId;
  for (let hop = 0; hop < maxHops && cur; hop++) {
    const pid = getParentId(cur);
    if (!pid || seen.has(pid)) break;
    seen.add(pid);
    const status = getStatus(pid);
    const review = getReview(pid);
    if (status === 'cancelled' || review === 'failed') return status === 'cancelled' ? 'cancelled' : 'failed';
    if (review === 'passed' || status === 'closed') return 'passed';
    cur = pid;
  }
  return null;
}

module.exports = {
  parseCanonicalModel,
  normalizeTelemetryIdentity,
  buildReworkGroups,
  resolveAncestorOutcome,
  promptSimilarity,
  scopesOverlap,
};
