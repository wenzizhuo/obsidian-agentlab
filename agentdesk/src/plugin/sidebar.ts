import type { ActiveCounts, Card, CardKind, CardRecord, CardStatus } from "../core/types.js"
import { ancestors, compareCodes } from "../core/store.js"
import { shortActor } from "../core/render.js"
import { active, button, element, formatRelativeTime, labels } from "./workbench.js"

export const SIDEBAR_VIEW_TYPE = "agentdesk-sidebar"
export const SIDEBAR_ACTIVE_ONLY_KEY = "agentdesk:sidebar-siblings-active-only"

export type SidebarTarget =
  | { mode: "workbench" }
  | { mode: "card"; cardId: string }
  | { mode: "other" }

type ActiveStatus = typeof active[number]
const SHORT_STATUS_LABELS: Record<ActiveStatus, string> = {
  open: "待",
  doing: "进",
  running: "后台",
  review: "验",
  paused: "缓",
}
const TASK_RANK: Record<string, number> = {
  review: 0, doing: 1, running: 2, open: 3, paused: 4, done: 5, dropped: 6
}

export interface SidebarRecentItem {
  id: string
  code: string
  title: string
  kind: CardKind
  status: CardStatus
  updated_at: string
  actorLabel: string
  summary: string
}

export interface SidebarAncestor {
  id: string
  code: string
  title: string
  kind: CardKind
  status: CardStatus
  parent: string | null
}

export interface SidebarSibling {
  id: string
  code: string
  title: string
  kind: CardKind
  status: CardStatus
  updated_at: string
  parent: string | null
}

export interface SidebarModel {
  mode: SidebarTarget["mode"]
  workbenchSummary: string
  activeCounts: ActiveCounts
  activeTotal: number
  siblingsActiveOnly: boolean
  currentId?: string
  recent: SidebarRecentItem[]
  ancestors: SidebarAncestor[]
  siblings: SidebarSibling[]
}

export interface SidebarCallbacks {
  openSearch?: () => void
  openWorkbench: () => void
  openCard: (id: string) => void
  onToggleActiveOnly?: () => void
}

export function readSidebarActiveOnly(storage?: Pick<Storage, "getItem"> | null): boolean {
  return storage?.getItem?.(SIDEBAR_ACTIVE_ONLY_KEY) === "true"
}

export function writeSidebarActiveOnly(storage: Pick<Storage, "setItem"> | null | undefined, activeOnly: boolean) {
  storage?.setItem(SIDEBAR_ACTIVE_ONLY_KEY, activeOnly ? "true" : "false")
}

export function isRandomCode(code: string): boolean {
  const dot = code.lastIndexOf(".")
  if (dot < 0) return false
  const tail = code.slice(dot + 1)
  return /[a-z]/i.test(tail) && !/^\d+$/.test(tail)
}

export function formatCompactRelativeTime(at: string, now = Date.now()): string {
  const ts = Date.parse(at)
  if (Number.isNaN(ts)) return ""
  const minutes = Math.max(0, Math.floor((now - ts) / 60000))
  const day = 1440
  if (minutes < 60) return Math.max(1, minutes) + "m"
  if (minutes < day) return Math.floor(minutes / 60) + "h"
  if (minutes < 30 * day) return Math.floor(minutes / day) + "d"
  if (minutes < 365 * day) return Math.floor(minutes / (30 * day)) + "mo"
  return Math.floor(minutes / (365 * day)) + "y"
}

function isActiveStatus(status: CardStatus): status is ActiveStatus {
  return (active as readonly string[]).includes(status)
}

function descendantCounts(cards: Card[]) {
  const counts = new Map<string, ActiveCounts>()
  for (const card of cards) {
    if (card.kind !== "task" || !isActiveStatus(card.status)) continue
    for (const hub of ancestors(cards, card)) {
      let entry = counts.get(hub.id)
      if (!entry) {
        entry = { review: 0, doing: 0, running: 0, open: 0, paused: 0 }
        counts.set(hub.id, entry)
      }
      entry[card.status]++
    }
  }
  return counts
}

export function workbenchCounts(cards: Card[]): ActiveCounts {
  const totals: ActiveCounts = { review: 0, doing: 0, running: 0, open: 0, paused: 0 }
  for (const card of cards) {
    if (isActiveStatus(card.status)) totals[card.status]++
  }
  return totals
}

export function workbenchSummary(cards: Card[]): string {
  const totals = workbenchCounts(cards)
  return "当前 " + (totals.review + totals.doing + totals.running + totals.open + totals.paused)
}

function latestRecord(card: Card): CardRecord | undefined {
  let latest: CardRecord | undefined
  for (const record of card.records) {
    if (!latest || record.at >= latest.at) latest = record
  }
  return latest
}

function compareActiveTasks(a: Card, b: Card) {
  const rank = (TASK_RANK[a.status] ?? 99) - (TASK_RANK[b.status] ?? 99)
  if (rank !== 0) return rank
  const updated = b.updated_at.localeCompare(a.updated_at)
  if (updated !== 0) return updated
  return compareCodes(a.code, b.code)
}

export function buildSidebarModel(
  cards: Card[],
  target: SidebarTarget,
  options?: { activeOnly?: boolean },
): SidebarModel {
  const activeOnly = Boolean(options?.activeOnly)
  const activeCounts = workbenchCounts(cards)
  const activeTotal = activeCounts.review + activeCounts.doing + activeCounts.running + activeCounts.open + activeCounts.paused
  const workbenchSummaryText = "当前 " + activeTotal

  if (target.mode === "card") {
    const current = cards.find(card => card.id === target.cardId || card.code === target.cardId)
    if (current) {
      const counts = descendantCounts(cards)
      const chain = ancestors(cards, current)
      const ancestorsList: SidebarAncestor[] = chain.map(card => ({
        id: card.id,
        code: card.code,
        title: card.title,
        kind: card.kind,
        status: card.status,
        parent: card.parent,
      }))
      const visible = cards.filter(card => {
        if (card.id === current.id) return true
        if (card.parent !== current.parent) return false
        if (!activeOnly) return card.status !== "dropped"
        if (card.kind === "task") return isActiveStatus(card.status)
        if (card.status === "active") return true
        const hubCounts = counts.get(card.id)
        return (hubCounts?.review ?? 0) + (hubCounts?.doing ?? 0) + (hubCounts?.running ?? 0) > 0
      })
      const hubs = visible.filter(card => card.kind === "hub")
        .sort((a, b) => compareCodes(a.code, b.code))
      const tasks = visible.filter(card => card.kind === "task").sort(compareActiveTasks)
      const siblings: SidebarSibling[] = [...hubs, ...tasks].map(card => ({
        id: card.id,
        code: card.code,
        title: card.title,
        kind: card.kind,
        status: card.status,
        updated_at: card.updated_at,
        parent: card.parent,
      }))
      return {
        mode: "card",
        workbenchSummary: workbenchSummaryText,
        activeCounts,
        activeTotal,
        siblingsActiveOnly: activeOnly,
        currentId: current.id,
        recent: [],
        ancestors: ancestorsList,
        siblings,
      }
    }
  }

  const mode = target.mode === "card" ? "other" : target.mode
  const recent: SidebarRecentItem[] = [...cards]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 10)
    .map(card => {
      const latest = latestRecord(card)
      return {
        id: card.id,
        code: card.code,
        title: card.title,
        kind: card.kind,
        status: card.status,
        updated_at: card.updated_at,
        actorLabel: shortActor(latest?.actor),
        summary: latest?.summary ?? card.current_conclusion ?? "",
      }
    })
  return {
    mode,
    workbenchSummary: workbenchSummaryText,
    activeCounts,
    activeTotal,
    siblingsActiveOnly: activeOnly,
    recent,
    ancestors: [],
    siblings: [],
  }
}

export function renderSidebarBody(host: HTMLElement, model: SidebarModel, callbacks: SidebarCallbacks) {
  host.replaceChildren()
  const body = element(host, "div", "ad-sb-body")
  if (callbacks.openSearch) button(body, "ad-lib-trigger", "⌕ 检索历史证据", callbacks.openSearch)
  const wb = button(body, "ad-sb-wb" + (model.mode === "workbench" ? " is-current" : ""), "",
    () => callbacks.openWorkbench())
  const wbTop = element(wb, "span", "ad-sb-wb-top")
  element(wbTop, "span", "ad-sb-wb-label", "工作台")
  element(wbTop, "span", "ad-sb-wb-total", model.workbenchSummary)
  const wbStats = element(wb, "span", "ad-sb-wb-stats")
  const activeBreakdown: string[] = []
  for (const status of active) {
    const count = model.activeCounts[status]
    if (count <= 0) continue
    activeBreakdown.push(labels[status] + " " + count)
    const stat = element(wbStats, "span", "ad-sb-wb-stat")
    stat.dataset.status = status
    stat.title = labels[status] + " " + count
    stat.setAttribute("aria-label", stat.title)
    element(stat, "span", "ad-status-dot")
    element(stat, "span", "", count + SHORT_STATUS_LABELS[status])
  }
  if (!activeBreakdown.length) {
    element(wbStats, "span", "ad-sb-wb-empty", "暂无活跃")
  }
  wb.title = activeBreakdown.length
    ? "打开工作台 · " + activeBreakdown.join(" · ")
    : "打开工作台 · 暂无活跃任务"

  if (model.mode === "workbench" || model.mode === "other") {
    element(body, "div", "ad-sb-section", "最新动态")
    const feed = element(body, "div", "ad-sb-feed")
    for (const item of model.recent) {
      const row = button(feed, "ad-sb-row", "", () => callbacks.openCard(item.id))
      row.dataset.status = item.status
      element(row, "span", "ad-status-dot")
      element(row, "span", "ad-sb-title", item.title)
      element(row, "span", "ad-sb-time", formatCompactRelativeTime(item.updated_at))
      const timeFull = formatRelativeTime(item.updated_at).full
      const metaLine = [item.actorLabel, timeFull].filter(Boolean).join(" · ")
      row.title = [item.code + " " + item.title, metaLine, item.summary].filter(Boolean).join("\n")
    }
    return
  }

  if (model.ancestors.length > 0) {
    const ancestorsEl = element(body, "div", "ad-sb-ancestors")
    for (const ancestor of model.ancestors) {
      const node = button(ancestorsEl, "ad-sb-ancestor", "", () => callbacks.openCard(ancestor.id))
      node.dataset.status = ancestor.status
      const back = element(node, "span", "ad-sb-back", "‹")
      back.setAttribute("aria-hidden", "true")
      element(node, "span", "ad-sb-title", ancestor.title)
      node.title = ancestor.code + " " + ancestor.title
    }
  }

  const head = element(body, "div", "ad-sb-siblings-head")
  element(head, "span", "ad-sb-section-label", model.ancestors.length === 0 ? "项目" : "同级")
  const filter = button(head, "ad-sb-filter", model.siblingsActiveOnly ? "仅活跃" : "全部",
    () => callbacks.onToggleActiveOnly?.())
  filter.setAttribute("aria-pressed", String(model.siblingsActiveOnly))
  filter.title = model.siblingsActiveOnly
    ? "当前仅看活跃同级，点击显示全部（含已完成/归档）"
    : "当前显示全部非取消同级，点击仅看活跃"

  const siblingsEl = element(body, "div", "ad-sb-siblings")
  for (const sibling of model.siblings) {
    const current = sibling.id === model.currentId
    const node = button(siblingsEl, "ad-sb-sibling" + (current ? " is-current" : ""), "",
      () => callbacks.openCard(sibling.id))
    node.dataset.status = sibling.status
    if (current) node.setAttribute("aria-current", "page")
    element(node, "span", "ad-status-dot")
    element(node, "span", "ad-sb-title", sibling.title)
    node.title = sibling.code + " " + sibling.title
  }
}
