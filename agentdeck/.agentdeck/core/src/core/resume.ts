import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { findTaskCard, taskVault } from "./task-codes.js";
import { splitCardSummarySections } from "./task-notes.js";

export interface HandoffContextItem {
  round: string;
  kind: "handoff" | "attachment" | "dispatch";
  title: string;
  content: string;
  truncated?: boolean;
  total_chars?: number;
}

export interface LatestCollabSummary {
  round: string;
  actions: string[];
}

const MAX_HANDOFF_ROUNDS = 3;
const MAX_HANDOFF_ITEMS = 2;
const MAX_ITEM_CHARS = 2400;
const MAX_TOTAL_CHARS = 4000;
const MAX_COLLAB_ACTIONS = 8;

function extractTopLevelCallouts(roundChunk: string): Array<{
  round: string;
  kind: "handoff" | "attachment" | "dispatch" | "collab";
  title: string;
  content: string;
}> {
  const lines = roundChunk.split("\n");
  const round = (lines[0] ?? "").replace(/^##\s+/, "").trim();
  const found: Array<{
    round: string;
    kind: "handoff" | "attachment" | "dispatch" | "collab";
    title: string;
    content: string;
  }> = [];
  let i = 1;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const match = /^>\s*\[!ad-(handoff|attachment|dispatch|collab)\]-?\s*(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }
    const kind = match[1] as "handoff" | "attachment" | "dispatch" | "collab";
    const title = (match[2] ?? "").trim();
    const quoted: string[] = [];
    i += 1;
    while (i < lines.length && /^>(?:\s|$)/.test(lines[i] ?? "")) {
      quoted.push((lines[i] ?? "").replace(/^>\s?/, ""));
      i += 1;
    }
    const content = quoted.join("\n").trim();
    if (content) found.push({ round, kind, title, content });
  }
  return found;
}

function extractRoundTakeoverContext(rounds: string[]): {
  items: HandoffContextItem[];
  truncated: boolean;
  latestCollab?: LatestCollabSummary;
} {
  const candidates: Array<{
    round: string;
    kind: "handoff" | "attachment" | "dispatch";
    title: string;
    content: string;
    priority: number;
  }> = [];
  let latestCollab: LatestCollabSummary | undefined;

  for (let idx = 0; idx < Math.min(rounds.length, MAX_HANDOFF_ROUNDS); idx += 1) {
    const callouts = extractTopLevelCallouts(rounds[idx]!);
    for (const c of callouts) {
      if (c.kind === "collab") {
        if (idx === 0 && !latestCollab) {
          const actions: string[] = [];
          for (const rawLine of c.content.split("\n")) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith(">") || trimmed.startsWith("<!--")) continue;
            if (/^(?:\*\*\d+\.\*\*|[-*]\s+)/.test(trimmed)) {
              const clean = trimmed.replace(/^[-*]\s+/, "");
              actions.push(clean.length > 200 ? `${clean.slice(0, 199)}…` : clean);
              if (actions.length >= MAX_COLLAB_ACTIONS) break;
            }
          }
          if (actions.length) latestCollab = { round: c.round, actions };
        }
        continue;
      }
      if (c.kind === "dispatch" && !/^(?:传达命令|Dispatch)(?=$|[·:：（(\s])/i.test(c.title)) {
        continue;
      }
      const priority = c.kind === "handoff" ? 0 : c.kind === "attachment" ? 1 : 2;
      candidates.push({
        round: c.round,
        kind: c.kind,
        title: c.title || c.kind,
        content: c.content,
        priority: idx * 10 + priority,
      });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  const items: HandoffContextItem[] = [];
  let remaining = MAX_TOTAL_CHARS;
  let listTruncated = false;

  for (const cand of candidates) {
    if (items.length >= MAX_HANDOFF_ITEMS || remaining <= 0) {
      listTruncated = true;
      break;
    }
    const budget = Math.min(MAX_ITEM_CHARS, remaining);
    const totalChars = cand.content.length;
    const clipped = totalChars > budget;
    const content = clipped ? `${cand.content.slice(0, Math.max(0, budget - 1))}…` : cand.content;
    remaining -= content.length;
    items.push({
      round: cand.round,
      kind: cand.kind,
      title: cand.title,
      content,
      ...(clipped ? { truncated: true, total_chars: totalChars } : {}),
    });
  }

  return { items, truncated: listTruncated, latestCollab };
}

export function resumeView(raw: string) {
  const text = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const result: Record<string, unknown> = {};
  let meta: Record<string, unknown> = {};
  try { if (head) meta = parse(head[1]!) ?? {}; }
  catch { result.warning = "Malformed frontmatter. Check card before acting."; }
  for (const key of ["task_id","code","title","workspace","worktree","parent","depends_on","status","review_status","updated_at","external_state","external_ref","external_sequence","external_result","needs_decision","handoff_pending"]) {
    if (meta[key] != null && meta[key] !== "") result[key] = meta[key];
  }
  const block = (key: string) => new RegExp("^<!-- ad:" + key + " -->\\n([\\s\\S]*?)^<!-- /ad:" + key + " -->", "m").exec(text)?.[1]?.trim() ?? "";
  for (const key of ["goal","status","next","done","alert","constraints","acceptance","evidence","experiment","resume","archive","artifacts"]) {
    const value = block(key).replace(/^> \[!ad-[^\n]+/,"").replace(/^> ?/gm,"").trim();
    if (!value) continue;
    if (key === "archive") {
      // Counts are a display hint. Only history reads and verifies the actual pages.
      let volumes = value.match(/\.md>/g)?.length ?? 0;
      for (const page of value.matchAll(/ × (\d+)\]\(<[^\n>]+\.index\.md>/g))
        volumes += Number(page[1]) - 1;
      result.history = { volumes, via: "tasks history" };
    }
    else if (key === "resume") {
      try { result.resume = JSON.parse(value); } catch { result.resumeWarning = "Check malformed resume block in card"; }
    } else if (key === "evidence" || key === "experiment" || key === "artifacts") {
      const items = value.split("\n");
      result[key] = { lines: items.length, latest: items.slice(-5).map(v => v.length > 180 ? v.slice(0,180)+"…" : v) };
    } else result[key === "status" ? "progress" : key] = value;
  }
  const body = text.slice(head?.[0].length ?? 0);
  if (block("hub-goal")) {
    result.goal = block("hub-goal").replace(/^> \[![^\n]+/, "").replace(/^> ?/gm, "").trim();
    const notes = block("hub-notes").replace(/^## [^\n]+/, "").trim();
    if (notes) result.notes = notes.length > 1200 ? notes.slice(0,1200)+"… [expand card]" : notes;
  }
  if (!result.goal && !result.progress) result.legacy = body.split("<!-- ad:interactions -->")[0]!.slice(0,1600);
  if (!result.constraints || !result.acceptance) {
    const manual = block("manual");
    if (manual) result.manual = manual.length > 800 ? manual.slice(0,800)+"… [expand card]" : manual;
  }
  const interactionsPart = body.split("<!-- ad:interactions -->")[1] ?? "";
  const recent = interactionsPart.match(/^## [^\n]+\n+(?:<[^\n]+\n+)?- ([^\n]+)/m)?.[1];
  const latest = recent?.replace(/^\*\*.+?\*\* · /, "");
  if (latest && latest !== result.progress) result.latest = latest.slice(0,240);
  if (!result.progress && latest) result.progress = latest.slice(0, 240);
  const { rounds } = splitCardSummarySections(body);
  if (rounds.length) {
    const takeover = extractRoundTakeoverContext(rounds);
    if (takeover.items.length) {
      result.handoff_context = takeover.items;
      if (takeover.truncated) result.handoff_context_truncated = true;
    }
    if (takeover.latestCollab) {
      result.latest_collab = takeover.latestCollab;
    }
  }
  result.check = "Verify workspace changes, permissions and volatile jobs before relying on records. Expand card for history.";
  return result;
}

export function resumeTask(ref: string, root: string) {
  const card = findTaskCard(taskVault(root) ?? root, ref);
  if (!card) throw new Error("Unknown task card " + ref);
  return { card: card.path, ...resumeView(readFileSync(card.path,"utf8")) };
}
