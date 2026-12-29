import type { Actor, Card, CardRecord } from "./types.js"
import { activeDescendantTasks, deriveHubState, ancestors, children, resolveRef } from "./store.js"

export function renderWorkbench() {
  return "---\ncssclasses: [ad-workbench-page]\n---\n\n```ad-workbench\n```\n"
}
const line = (s: string) => s.replace(/[\r\n]+/g, " ")
const wiki = (card: Card) => "[[" + card.id + "|" + card.code + " " +
  line(card.title).replaceAll("|", "｜").replaceAll("]", "］") + "]]"
const html = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;")
const quote = (s: string) => s.split(/\r?\n/).map(l => "> " + l).join("\n")
const joinParts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ")
const LIST_OR_BLOCK = /^\s*(?:[-*+]\s|\d+\.\s|#{1,6}\s|>|\||```|~~~|(?:\*{3,}|-{3,}|_{3,})\s*$)/m
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/m

function splitTopLevel(text: string, delimiter: string) {
  const parts: string[] = []
  let current = ""
  let depth = 0
  let tickLen = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "`") {
      let run = 1
      while (text[i + run] === "`") run++
      const ticks = "`".repeat(run)
      if (tickLen === 0) tickLen = run
      else if (run === tickLen) tickLen = 0
      current += ticks
      i += run - 1
      continue
    }
    if (tickLen === 0) {
      if (ch === "(" || ch === "（" || ch === "[" || ch === "【" || ch === "《") depth++
      else if (ch === ")" || ch === "）" || ch === "]" || ch === "】" || ch === "》") depth = Math.max(0, depth - 1)
    }
    if (ch === delimiter && depth === 0 && tickLen === 0) {
      parts.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

function mergeTail(parts: string[], separator: string) {
  if (parts.length >= 2 && parts[parts.length - 1].length < 8) {
    const tail = parts.pop()!
    parts[parts.length - 1] += separator + tail
  }
  return parts
}

export function formatShortList(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  if (LIST_OR_BLOCK.test(trimmed) || TABLE_SEP.test(trimmed)) return trimmed
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (lines.length >= 2) return lines.map(l => "- " + l).join("\n")
  if (trimmed.length >= 55) {
    const semi = splitTopLevel(trimmed, "；").map(p => p.trim()).filter(Boolean)
    if (semi.length >= 2) {
      mergeTail(semi, "；")
      return semi.map(p => "- " + p).join("\n")
    }
    const periods = splitTopLevel(trimmed, "。").map(p => p.trim()).filter(Boolean)
    if (periods.length >= 2) {
      mergeTail(periods, "。")
      return periods.map(p => "- " + (p.endsWith("。") ? p : p + "。")).join("\n")
    }
  }
  return trimmed
}

export function goalExcerpt(goal: string, maxLen = 48): string {
  const first = goal.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? ""
  let text = first
  const marker = /^(?:[-*+]\s+|\d+\.\s+|#{1,6}\s*|\*\*|`+)/
  while (marker.test(text)) text = text.replace(marker, "")
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > maxLen ? clean.slice(0, maxLen) + "…" : clean
}

function isLongGoal(goal: string) {
  const lines = goal.split(/\r?\n/).filter(l => l.trim().length > 0)
  return goal.trim().length > 160 || lines.length > 4
}

export function formatActor(actor?: Actor) {
  if (!actor) return ""
  const { env, client, model, effort, provider } = actor
  if (env === "human") return "我"
  if (env === "web") {
    const redundant = client && model?.toLowerCase().includes(client.toLowerCase())
    return joinParts("Web", redundant ? undefined : client, model, effort)
  }
  const app = client && provider ? client + " (" + provider + ")" : client || provider
  return joinParts("Local", app, model, effort)
}

export function shortActor(actor?: Actor): string {
  if (!actor) return ""
  if (actor.env === "human") return "我"
  return actor.client || actor.model || actor.provider || (actor.env === "web" ? "Web" : "Local")
}

function renderRecord(record: CardRecord) {
  const date = new Date(record.at)
  const pad = (n: number) => String(n).padStart(2, "0")
  const stamp = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-") +
    " " + pad(date.getHours()) + ":" + pad(date.getMinutes())
  const parts = ["## " + stamp, formatShortList(record.summary)]
  const actor = formatActor(record.actor)
  const team = (record.collaborators ?? []).map(c =>
    "- " + (c.actor ? formatActor(c.actor) + " — " : "") + c.role)
  if (team.length) {
    const head = actor ? shortActor(record.actor) + " · +" + team.length + " 协作者" : "+" + team.length + " 协作者"
    const bodyLines = actor ? ["- 总控：" + actor, ...team] : team
    parts.push(quote(["[!ad-model]- " + head, ...bodyLines].join("\n")))
  } else if (actor) {
    parts.push(quote("[!ad-model] " + actor))
  }
  const details = record.details ?? []
  if (details.length === 1) {
    const d = details[0]
    parts.push(quote("[!ad-detail]- " + line(d.title) + "\n" + d.body))
  } else if (details.length >= 2) {
    const nested = details.map(d =>
      quote(quote("[!ad-detail]- " + line(d.title) + "\n" + d.body))).join("\n>\n")
    parts.push("> [!ad-details-group]- 技术详情 (" + details.length + ")\n" + nested)
  }
  return parts.join("\n\n")
}

export function renderCard(card: Card, cards: Card[]) {
  const hub = card.kind === "hub"
  const parent = card.parent ? resolveRef(cards, card.parent) : null
  const front = [
    "---", "id: " + JSON.stringify(card.id), "code: " + JSON.stringify(card.code),
    "kind: " + card.kind, "status: " + card.status,
    "aliases: " + JSON.stringify([card.code, card.title]),
    "cssclasses: " + JSON.stringify(["ad-card", "ad-" + card.kind]),
  ]
  if (parent) front.push("parent: " + JSON.stringify(wiki(parent)))
  if (hub) front.push("children: " + JSON.stringify(children(cards, card.id).map(wiki)))
  front.push("---")
  const chain = ["[[工作台|工作台]]", ...ancestors(cards, card).map(wiki)].join(" / ")
  const activeCount = hub ? activeDescendantTasks(cards, card).length : 0
  const attrs = `data-card-id="${card.id}" data-card-code="${html(card.code)}" data-card-kind="${card.kind}" data-status="${card.status}"`
    + (hub ? ` data-hub-state="${deriveHubState(cards, card, activeCount)}" data-active-tasks="${activeCount}"` : "")
  const header = `<div class="ad-header" ${attrs}><div class="ad-title">${html(card.title)}</div></div>`
  const links = card.links.flatMap(id => {
    const target = cards.find(c => c.id === id || c.code === id)
    return target ? [wiki(target)] : []
  })
  const parts = [front.join("\n")]
  parts.push(quote("[!ad-nav]\n" + chain))
  parts.push(header)
  parts.push(`<div class="ad-action-bar" ${attrs} data-updated-at="${card.updated_at}"></div>`)
  if (card.current_conclusion) parts.push(quote("[!ad-conclusion] 当前结论\n" +
    formatShortList(card.current_conclusion)))
  if (card.goal) {
    const title = hub ? "定位与目标" : "目标"
    const body = formatShortList(card.goal)
    if (isLongGoal(card.goal)) {
      parts.push(quote("[!ad-goal]- " + title + " · " + goalExcerpt(card.goal) + "\n" + body))
    } else {
      parts.push(quote("[!ad-goal] " + title + "\n" + body))
    }
  }
  if (!hub && links.length) {
    parts.push(quote(["[!ad-links]", "关联：", ...links.map(l => "- " + l)].join("\n")))
  }
  if (hub) {
    parts.push("```ad-directory\n" + card.id + "\n```")
    if (links.length) parts.push("## 关联\n\n" + links.map(l => "- " + l).join("\n"))
    if (card.records.length) parts.push("## 结论与沉淀")
  } else {
    parts.push("## 进展与执行记录")
  }
  // Reverse insertion order breaks ties when two appends share a millisecond.
  const records = [...card.records].reverse().sort((a, b) => b.at.localeCompare(a.at))
  return [...parts, ...records.map(renderRecord)].join("\n\n") + "\n"
}

export function affectedCards(cards: Card[], target: Card, oldChain: Card[] = [], refreshTree = false) {
  const affected = new Set([target, ...ancestors(cards, target), ...oldChain])
  for (const card of cards) {
    if (card.links.includes(target.id) || (refreshTree && ancestors(cards, card).includes(target))) {
      affected.add(card)
    }
  }
  return affected
}
