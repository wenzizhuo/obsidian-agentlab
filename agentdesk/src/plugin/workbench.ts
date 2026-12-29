import { upsert_card, type IdleHub, getWorkbenchData, type ActiveCounts, type CardStatus, type ProjectTask,
  type Stats, type TaskStatus, type WorkbenchData } from "../core/api.js"

export const active = ["open", "doing", "running", "review", "paused"] as const
const archive = ["done_7d", "done_all", "dropped"] as const
type Filter = "all" | keyof ActiveCounts | typeof archive[number]
export const labels = {
  all: "全部", review: "待验收", open: "待办", doing: "进行中", running: "后台运行", paused: "暂缓",
  done: "已完成", dropped: "已取消", done_7d: "近 7 天完成", done_all: "全部已完成",
  active: "活跃", idle: "静默", archived: "已归档"
}
export const taskStates: readonly TaskStatus[] = ["open", "doing", "running", "review", "paused", "done", "dropped"]

const relative = new Intl.RelativeTimeFormat("zh-CN", { style: "narrow", numeric: "auto" })
const timestamp = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })

export function formatRelativeTime(at: string, now = Date.now()): { text: string; full: string } {
  const date = new Date(at)
  const minutes = Math.max(0, Math.floor((now - date.getTime()) / 60000))
  const day = 1440
  const [size, unit] = minutes < 60 ? [1, "minute"] as const
    : minutes < day ? [60, "hour"] as const
    : minutes < 30 * day ? [day, "day"] as const
    : minutes < 365 * day ? [30 * day, "month"] as const
    : [365 * day, "year"] as const
  return { text: relative.format(-Math.floor(minutes / size), unit), full: timestamp.format(date) }
}

export function visibleProjectCounts(counts: Stats) {
  return {
    active: active.filter(key => counts[key] > 0)
      .map(key => ({ key, label: labels[key], count: counts[key] })),
    done_7d: counts.done_7d > 0 ? counts.done_7d : null
  }
}

export function tasksFor(data: WorkbenchData, filter: Filter, project?: string) {
  const tasks = filter === "done_all" || filter === "done_7d" || filter === "dropped"
    ? data.archive[filter]
    : data.active_tasks.filter(task => filter === "all" || task.status === filter)
  return project ? tasks.filter(task => task.project?.id === project) : tasks
}

function taskStamp(task: { updated_at: string; completed_at: string | null }) {
  const doneAt = task.completed_at ?? ""
  return task.updated_at > doneAt ? task.updated_at : doneAt
}

export function groupTasks(tasks: ProjectTask[]) {
  const raw = new Map<string, { tasks: ProjectTask[]; latest: string }>()
  for (const task of tasks) {
    const id = task.project?.id ?? ""
    const stamp = taskStamp(task)
    const entry = raw.get(id)
    if (entry) {
      entry.tasks.push(task)
      if (stamp > entry.latest) entry.latest = stamp
    } else {
      raw.set(id, { tasks: [task], latest: stamp })
    }
  }
  const sorted = [...raw.entries()].sort((a, b) => b[1].latest.localeCompare(a[1].latest))
  return new Map(sorted.map(([id, entry]) => [id, entry.tasks]))
}

export function element<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement, tag: K, cls: string, text = ""
) {
  const el = parent.ownerDocument.createElement(tag)
  el.className = cls
  el.textContent = text
  parent.append(el)
  return el
}

export function button(parent: HTMLElement, cls: string, text: string, click?: () => void) {
  const el = element(parent, "button", cls, text)
  el.type = "button"
  if (click) el.onclick = click
  return el
}

export function copyAttributes(code: string) {
  return { "data-code": code, "data-ad-copy": code, "aria-label": "复制 " + code }
}

export function splitCode(code: string) {
  const tail = code.match(/(?:\.[^.]+){1,2}$/)?.[0] ?? ""
  return { prefix: code.slice(0, code.length - tail.length), tail }
}

export function copyButton(parent: HTMLElement, code: string, cls: string) {
  const el = button(parent, cls + " ad-copy-code", "")
  for (const [name, value] of Object.entries(copyAttributes(code))) el.setAttribute(name, value)
  return el
}

export function statusSelect(parent: HTMLElement, id: string, status: CardStatus) {
  const btn = button(parent, "ad-status-select", "")
  btn.dataset.cardId = id
  btn.dataset.status = status
  btn.setAttribute("aria-haspopup", "menu")
  btn.setAttribute("aria-label", "任务状态")
  element(btn, "span", "ad-status-select-label", labels[status])
  const caret = element(btn, "span", "ad-status-select-caret", "▾")
  caret.setAttribute("aria-hidden", "true")
  return btn
}

export function timeLabel(parent: HTMLElement, cls: string, at: string) {
  const { text, full } = formatRelativeTime(at)
  const el = element(parent, "time", cls, text)
  el.title = full
  el.dateTime = at
}

export function workbench(host: HTMLElement, dir: string, open: (id: string) => void,
  renderIcon?: (el: HTMLElement, name: string) => void,
  restartMcp?: () => Promise<void>, isRestarting?: () => boolean,
  loadData: () => WorkbenchData = () => getWorkbenchData(dir),
  onArchiveHub?: (hub: IdleHub) => Promise<void>) {
  let showArchived = false
  let silent = false
  let closeConfirm: (() => void) | undefined
  let filter: Filter = "all"
  let project: string | undefined
  let restarting = false
  const expanded = new Set<string>()
  return function refresh() {
    const data = loadData()
    const latestByProject = new Map<string, string>()
    for (const task of [...data.active_tasks, ...data.archive.done_all, ...data.archive.dropped]) {
      const pid = task.project?.id
      if (!pid) continue
      const stamp = taskStamp(task)
      if (stamp > (latestByProject.get(pid) ?? "")) latestByProject.set(pid, stamp)
    }
    const projectStamp = (p: { id: string; updated_at: string }) => {
      const t = latestByProject.get(p.id) ?? ""
      return p.updated_at > t ? p.updated_at : t
    }
    const activeProjects = [...data.active_projects].sort((a, b) => projectStamp(b).localeCompare(projectStamp(a)))
    const silentProjects = [...data.silent_projects].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    const projects = [...activeProjects, ...silentProjects]
    if (!projects.some(p => p.id === project)) project = undefined
    const archived = [...data.archived_projects].sort((a, b) => projectStamp(b).localeCompare(projectStamp(a)))
    async function archiveHub(hub: IdleHub) {
      if (onArchiveHub) return onArchiveHub(hub)
      await upsert_card(dir, { ref: hub.id, status: "archived" })
      refresh()
    }
    function hubRow(rows: HTMLElement, hub: IdleHub) {
      const row = element(rows, "div", "ad-wb-hub-row" + (hub.depth ? " is-child" : ""))
      row.dataset.hubState = "idle"
      row.style.setProperty("--ad-hub-depth", String(hub.depth))
      function render(confirm = false) {
        row.replaceChildren()
        element(row, "span", "ad-hub-dot").setAttribute("aria-hidden", "true")
        const main = element(row, "div", "ad-wb-hub-main")
        button(main, "ad-wb-hub-title", hub.title, () => open(hub.id))
        const meta = [!project && hub.project?.title, hub.latest_activity_at &&
          formatRelativeTime(hub.latest_activity_at).text].filter(Boolean)
        element(main, "div", "ad-wb-hub-meta", meta.join(" · "))
        if (!confirm) {
          const stats = [hub.done_count && hub.done_count + " 已完成",
            hub.dropped_count && hub.dropped_count + " 已取消"].filter(Boolean).join(" · ")
          element(row, "span", "ad-wb-hub-stats" + (stats ? "" : " is-empty"), stats || "空")
          return button(row, "ad-wb-hub-btn", "归档", () => {
            closeConfirm?.()
            if (!hub.active_subhub_count) return archiveHub(hub)
            render(true)
          })
        }
        const doc = row.ownerDocument
        const outside = (event: Event) => { if (!row.contains(event.target as Node)) dismiss(false) }
        const cancel = () => dismiss(true)
        const dismiss = (restoreFocus: boolean) => {
          doc.removeEventListener?.("click", outside, true)
          row.onkeydown = null
          closeConfirm = undefined
          const trigger = render(false)
          if (restoreFocus) trigger?.focus?.()
        }
        closeConfirm = () => dismiss(false)
        const box = element(row, "div", "ad-wb-hub-confirm", "含 " + hub.active_subhub_count + " 个子统筹")
        button(box, "ad-wb-hub-btn is-danger", "确认", () => { cancel(); return archiveHub(hub) })
        button(box, "ad-wb-hub-btn", "取消", cancel).focus?.()
        row.onkeydown = event => {
          if (event.key === "Escape") { event.stopPropagation(); cancel() }
        }
        doc.addEventListener?.("click", outside, true)
      }
      render()
    }
    function draw() {
      closeConfirm?.()
      host.replaceChildren()
      const root = element(host, "div", "ad-workbench")
      const history = filter in data.archive
      root.dataset.view = silent ? "silent" : history ? "archive" : "active"
      const stats = element(root, "div", "ad-wb-stats")
      for (const key of [...active, "done_7d"] as const) {
        const stat = button(stats, "ad-wb-stat", "", () => {
          silent = false
          filter = !project && filter === key ? "all" : key
          project = undefined
          draw()
        })
        stat.dataset.status = key
        stat.dataset.count = String(data.stats[key])
        stat.setAttribute("aria-pressed", String(!silent && !project && filter === key))
        element(stat, "span", "ad-status-dot").setAttribute("aria-hidden", "true")
        element(stat, "strong", "", String(data.stats[key]))
        element(stat, "span", "", labels[key])
      }
      if (restartMcp) {
        const busy = restarting || Boolean(isRestarting?.())
        const mcp = button(stats, "ad-wb-mcp-btn", "", async () => {
          if (restarting || isRestarting?.()) return
          restarting = true
          draw()
          try { await restartMcp() } finally {
            restarting = false
            if (host.isConnected) draw()
          }
        })
        mcp.disabled = busy
        mcp.title = "重启本地 MCP 服务 (3848)"
        mcp.setAttribute("aria-label", "重启本地 MCP 服务")
        const icon = element(mcp, "span", "ad-wb-mcp-icon")
        if (renderIcon) renderIcon(icon, "refresh-cw")
        else icon.textContent = "↻"
        element(mcp, "span", "ad-wb-mcp-label", busy ? "重启中…" : "重启 MCP")
      }
      const strip = element(root, "div", "ad-wb-projects")
      for (const p of projects) {
        const quiet = data.silent_projects.includes(p)
        const card = element(strip, "div", "ad-wb-project" + (quiet ? " is-quiet" : ""))
        const pick = button(card, "ad-wb-project-select", "", () => {
          project = project === p.id ? undefined : p.id
          draw()
        })
        pick.setAttribute("aria-pressed", String(project === p.id))
        element(pick, "span", "ad-wb-project-name", p.title)
        const counts = visibleProjectCounts(p.counts)
        if (counts.active.length) {
          const totalActive = counts.active.reduce((sum, item) => sum + item.count, 0)
          element(pick, "span", "ad-wb-project-count", String(totalActive))
          card.title = counts.active.map(({ label, count }) => label + " " + count).join(" · ")
        }
        const home = button(card, "ad-wb-icon", "", () => open(p.id))
        if (renderIcon) renderIcon(home, "arrow-up-right")
        else home.textContent = "↗"
        home.title = "打开项目主页"
        home.setAttribute("aria-label", home.title + " · " + p.title)
      }
      if (archived.length) {
        const toggle = button(strip, "ad-wb-archive-toggle", (showArchived ? "▾" : "▸") + " 往期 " + archived.length,
          () => { showArchived = !showArchived; draw() })
        toggle.setAttribute("aria-expanded", String(showArchived))
        if (showArchived) for (const p of archived) {
          button(strip, "ad-wb-project is-archived", p.title, () => open(p.id))
        }
      }
      const hubs = data.idle_hubs.filter(h => !project || h.project?.id === project)
      const tabs = element(root, "div", "ad-wb-tabs")
      for (const [view, title, count] of [
        ["active", "当前", tasksFor(data, "all", project).length],
        ["silent", "静默统筹", hubs.length],
        ["archive", "历史归档", tasksFor(data, "done_all", project).length + tasksFor(data, "dropped", project).length],
      ] as const) {
        const tab = button(tabs, "ad-wb-tab", title, () => {
          silent = view === "silent"
          filter = view === "archive" ? "done_7d" : "all"
          draw()
        })
        tab.setAttribute("aria-pressed", String(root.dataset.view === view))
        element(tab, "small", "", String(count))
      }
      const toolbar = element(root, "div", "ad-wb-toolbar")
      const filters = element(toolbar, "div", "ad-wb-filters")
      if (!silent) for (const key of history ? archive : ["all", ...active] as const) {
        const item = button(filters, "ad-wb-filter", labels[key], () => { filter = key; draw() })
        item.dataset.status = key
        item.setAttribute("aria-pressed", String(filter === key))
      }
      const selected = projects.find(p => p.id === project)
      if (selected) button(toolbar, "ad-wb-selection", selected.title + " ×", () => {
        project = undefined
        draw()
      })
      if (silent) {
        const rows = element(root, "div", "ad-wb-rows")
        if (!hubs.length) element(rows, "div", "ad-wb-empty", "暂无静默统筹")
        for (const hub of hubs) hubRow(rows, hub)
        return
      }
      const visibleTasks = tasksFor(data, filter, project)
      const codeCols = Math.min(Math.max(10, ...visibleTasks.map(task => task.code.length)), 18)
      root.style?.setProperty("--ad-code-columns", String(codeCols))
      const rows = element(root, "div", "ad-wb-rows")
      const groups = groupTasks(visibleTasks)
      if (!groups.size) element(rows, "div", "ad-wb-empty", "暂无任务")
      for (const [id, tasks] of groups) {
        const openGroup = Boolean(project) || expanded.has(id)
        const toggle = button(element(rows, "h3", "ad-wb-group"), "ad-wb-group-toggle", "", () => {
          if (expanded.has(id)) expanded.delete(id)
          else expanded.add(id)
          draw()
        })
        toggle.setAttribute("aria-expanded", String(openGroup))
        element(toggle, "span", "ad-wb-group-arrow", openGroup ? "▾" : "▸")
        element(toggle, "span", "ad-wb-group-label", tasks[0].project?.title ?? "未分组")
        element(toggle, "span", "ad-wb-group-count", " · " + tasks.length)
        if (!openGroup) continue
        for (const task of tasks) {
          if (task.status === "active" || task.status === "archived") continue
          const row = element(rows, "div", "ad-wb-row")
          row.dataset.status = task.status
          const status = element(row, "span", "ad-wb-status")
          status.title = labels[task.status]
          status.setAttribute("aria-label", status.title)
          element(status, "span", "ad-status-dot")
          const link = button(row, "ad-wb-task-link", "", () => open(task.id))
          link.title = task.title
          element(link, "span", "ad-wb-task-title", task.title)
          const copy = copyButton(row, task.code, "ad-wb-code")
          const { prefix, tail } = splitCode(task.code)
          element(copy, "span", "ad-code-prefix", prefix)
          element(copy, "span", "ad-code-tail", tail)
          copy.title = task.code
          const trigger = statusSelect(row, task.id, task.status)
          trigger.classList.add("ad-wb-status-select")
        }
      }
    }
    draw()
  }
}
