import { formatCompactRelativeTime } from "./sidebar.js"
import { button, element, formatRelativeTime } from "./workbench.js"

export const QUOTA_COLLAPSED_KEY = "agentdesk:quota-collapsed"

export type QuotaDisplay = { label: string; primary: string; secondary: string; detail: string }
export type QuotaPool = {
  id: string
  provider: string
  kind?: string
  status: string
  source: string
  level: string
  "5h_level"?: string | null
  weekly_level?: string | null
  soon_reset?: boolean
  display?: QuotaDisplay
  error?: string | null
}
export type QuotaSnapshot = {
  status: "ready" | "loading" | "error"
  refreshing: boolean
  stale: boolean
  checked_at: string | null
  cached_at: string | null
  error: string | null
  pools: QuotaPool[]
  summary?: Record<string, string[]> | null
}
export type QuotaViewState = { snapshot: QuotaSnapshot | null; collapsed: boolean; offline?: boolean; hiddenPools?: string[] }
export type QuotaCallbacks = { onToggleCollapse: () => void; onRefresh: () => void }

export function readQuotaCollapsed(storage?: Pick<Storage, "getItem"> | null): boolean {
  return storage?.getItem?.(QUOTA_COLLAPSED_KEY) === "true"
}

export function writeQuotaCollapsed(storage: Pick<Storage, "setItem"> | null | undefined, collapsed: boolean) {
  storage?.setItem(QUOTA_COLLAPSED_KEY, collapsed ? "true" : "false")
}

function statusText(state: QuotaViewState, hasPools: boolean): string {
  const snapshot = state.snapshot
  if (snapshot?.refreshing) return "刷新中…"
  if (state.offline && snapshot && hasPools) {
    const at = snapshot.cached_at || snapshot.checked_at
    return at ? "缓存 · " + formatCompactRelativeTime(at) : "缓存"
  }
  if (state.offline) return "离线"
  const at = snapshot?.checked_at || snapshot?.cached_at
  return at ? formatCompactRelativeTime(at) : ""
}

function emptyText(state: QuotaViewState): string {
  if (state.snapshot?.status === "loading" || state.snapshot?.refreshing) return "查询额度中…"
  if (state.offline) return "本地 MCP 未连接"
  return "暂无额度数据"
}

function renderAmount(parent: HTMLElement, text: string) {
  const parts = text.split(/(周|积分|¥|·)/)
  if (parts.length === 1) {
    parent.textContent = text
    return
  }
  parts.forEach((part, index) => {
    if (part) element(parent, "span", index % 2 ? "ad-quota-unit" : "ad-quota-number", part)
  })
}

function renderQuotaValue(row: HTMLElement, pool: QuotaPool) {
  const primary = pool.display?.primary ?? (pool.status === "ok" ? "-" : "未知")
  const value = element(row, "span", "ad-quota-value")
  // The probe owns severity, including weekly-only plans and rounded percentages.
  const parts = primary.split(" · ")
  if (parts.length === 2 && parts[1].startsWith("周")) {
    const fallback = pool["5h_level"] || pool.weekly_level ? "unknown" : pool.level
    element(value, "span", "ad-quota-window", parts[0]).dataset.level = pool["5h_level"] ?? fallback
    element(value, "span", "ad-quota-separator", " · ")
    const weekly = element(value, "span", "ad-quota-window")
    weekly.dataset.level = pool.weekly_level ?? fallback
    renderAmount(weekly, parts[1])
  } else {
    renderAmount(value, primary)
  }
}

export function renderQuotaFooter(host: HTMLElement, state: QuotaViewState, callbacks: QuotaCallbacks) {
  const pools = state.snapshot?.pools.filter(pool => !state.hiddenPools?.includes(pool.id)) ?? []
  host.replaceChildren()
  const root = element(host, "div", "ad-quota")
  const head = element(root, "div", "ad-quota-head")
  const toggle = button(head, "ad-quota-toggle",
    (state.collapsed ? "▸ " : "▾ ") + "额度", callbacks.onToggleCollapse)
  toggle.setAttribute("aria-expanded", String(!state.collapsed))
  const actions = element(head, "div", "ad-quota-actions")
  element(actions, "span", "ad-quota-status", statusText(state, pools.length > 0))
  const refresh = button(actions, "ad-quota-refresh", "↻", callbacks.onRefresh)
  refresh.title = "刷新多端额度"
  refresh.setAttribute("aria-label", "刷新多端额度")
  refresh.disabled = Boolean(state.snapshot?.refreshing)

  const list = element(root, "div", "ad-quota-list")
  list.hidden = state.collapsed

  if (!pools.length) {
    element(list, "div", "ad-quota-empty", emptyText(state))
    return
  }
  for (const pool of pools) {
    const row = element(list, "div", "ad-quota-row")
    row.dataset.level = pool.level || "unknown"
    row.dataset.soonReset = String(Boolean(pool.soon_reset))
    element(row, "span", "ad-status-dot")
    element(row, "span", "ad-quota-label", pool.display?.label ?? pool.id)
    if (pool.soon_reset) {
      const soon = element(row, "span", "ad-quota-soon", "↻")
      soon.title = "即将重置"
    }
    renderQuotaValue(row, pool)
    let title = pool.display?.detail ?? pool.id
    if (pool.error && !pool.display?.detail?.includes(pool.error)) title += "\n" + pool.error
    if (state.snapshot?.stale && state.snapshot.cached_at) {
      title += "\n缓存于 " + formatRelativeTime(state.snapshot.cached_at).full
    }
    row.title = title
  }
}
