import { getDirectoryData, type DirectoryData, type DirectoryNode } from "../core/api.js"
import { active, button, copyButton, element, labels, splitCode } from "./workbench.js"
export { splitCode }

const natural = new Intl.Collator("en", { numeric: true })
const TASK_RANK: Record<string, number> = {
  review: 0, doing: 1, running: 2, open: 3, paused: 4, done: 5, dropped: 6
}

export function isActiveDirectoryNode(node: DirectoryNode): boolean {
  if (node.kind === "task") return active.some(status => status === node.status)
  return node.status === "active" ||
    ((node.counts?.review ?? 0) + (node.counts?.doing ?? 0) + (node.counts?.running ?? 0) > 0)
}

export function compareDirectoryTasks(a: DirectoryNode, b: DirectoryNode): number {
  const rank = (TASK_RANK[a.status] ?? 99) - (TASK_RANK[b.status] ?? 99)
  if (rank !== 0) return rank
  const updated = b.updated_at.localeCompare(a.updated_at)
  if (updated !== 0) return updated
  return natural.compare(a.code, b.code)
}

export function partitionDirectoryNodes(nodes: DirectoryNode[], activeOnly = true) {
  const filtered = activeOnly ? nodes.filter(isActiveDirectoryNode) : nodes
  return {
    hubs: filtered.filter(node => node.kind === "hub")
      .sort((a, b) => natural.compare(a.code, b.code)),
    tasks: filtered.filter(node => node.kind === "task")
      .sort(compareDirectoryTasks),
  }
}

export function visibleNodes(nodes: DirectoryNode[], showAll = false) {
  const { hubs, tasks } = partitionDirectoryNodes(nodes, !showAll)
  return [...hubs, ...tasks]
}

function countHidden(nodes: DirectoryNode[]): number {
  let total = 0
  for (const node of nodes) {
    if (!isActiveDirectoryNode(node)) total++
    if (node.children.length) total += countHidden(node.children)
  }
  return total
}

function hubState(node: DirectoryNode) {
  return node.hub_state ?? (node.status === "archived" ? "archived" : "active")
}

export function directoryLabel(node: DirectoryNode) {
  const counts = node.counts
  return {
    status: labels[node.kind === "hub" ? hubState(node) : node.status],
    badges: counts ? active.filter(key => counts[key]).map(key => ({
      key, text: (key === "running" ? "后台" : labels[key]) + " " + counts[key]
    })) : []
  }
}

export function directory(host: HTMLElement, dir: string, ref: string, open: (id: string) => void,
  loadData: (ref: string) => DirectoryData = r => getDirectoryData(dir, r)) {
  let activeOnly = true
  return function refresh() {
    const data = loadData(ref)
    const storage = host.ownerDocument.defaultView!.localStorage
    const hiddenCount = countHidden(data.children)
    function draw() {
      host.replaceChildren()
      const root = element(host, "div", "ad-directory")
      const head = element(root, "div", "ad-directory-head")
      element(head, "h2", "ad-directory-heading", "直属目录")
      const filter = button(head, "ad-directory-filter",
        activeOnly ? "仅看活跃" : "显示全部", () => { activeOnly = !activeOnly; draw() })
      filter.setAttribute("aria-pressed", String(activeOnly))
      filter.title = activeOnly
        ? (hiddenCount > 0 ? "已隐藏 " + hiddenCount + " 项非活跃卡片，点击显示全部"
          : "当前仅看活跃，点击显示全部")
        : "当前显示全部，点击仅看活跃"
      function row(parent: HTMLElement, node: DirectoryNode, nested: boolean) {
        const line = element(parent, "div", "ad-directory-line" + (nested ? " is-nested" : ""))
        line.dataset.status = line.dataset.group = node.status
        if (node.kind === "hub") {
          line.dataset.coordinator = "true"
          line.dataset.hubState = hubState(node)
        }
        const arrow = element(line, "span", "ad-directory-arrow")
        const { status, badges } = directoryLabel(node)
        const dot = element(line, "span", "ad-directory-dot")
        dot.title = status
        dot.setAttribute("aria-label", status)
        element(dot, "span", "ad-status-dot")
        const link = element(line, "a", "internal-link", node.title)
        link.title = node.title
        link.href = link.dataset.href = "cards/" + node.id + ".md"
        link.onclick = event => {
          event.preventDefault()
          event.stopPropagation()
          open(node.id)
        }
        if (badges.length) {
          const counts = element(line, "span", "ad-directory-counts")
          for (const { key, text } of badges) {
            element(counts, "span", "", text).dataset.status = key
          }
        }
        const copy = copyButton(line, node.code, "ad-code")
        copy.title = node.code
        const { prefix, tail } = splitCode(node.code)
        element(copy, "span", "ad-code-prefix", prefix)
        element(copy, "span", "ad-code-tail", tail)
        if (nested) return
        const { hubs, tasks } = partitionDirectoryNodes(node.children, activeOnly)
        if (!hubs.length && !tasks.length) return
        const key = ["agentdesk", dir, data.hub.id, node.id].join(":")
        const group = element(parent, "div", "ad-directory-children")
        const toggle = button(arrow, "ad-directory-toggle", "", () => {
          setExpanded(group.hidden)
          storage.setItem(key, String(!group.hidden))
        })
        toggle.setAttribute("aria-label", "展开或收起 " + node.title)
        function setExpanded(expanded: boolean) {
          group.hidden = !expanded
          toggle.setAttribute("aria-expanded", String(expanded))
          toggle.textContent = expanded ? "▾" : "▸"
        }
        setExpanded(storage.getItem(key) === "true")
        renderGroup(group, node.children, node.id, true)
      }
      function renderGroup(parent: HTMLElement, nodes: DirectoryNode[], scopeId: string,
        nested: boolean) {
        const { hubs, tasks } = partitionDirectoryNodes(nodes, activeOnly)
        for (const hub of hubs) row(parent, hub, nested)
        if (hubs.length > 0 && tasks.length > 0) {
          const key = ["agentdesk", "dir-tasks", dir, data.hub.id, scopeId].join(":")
          const saved = storage?.getItem?.(key)
          let expanded = saved === "true" ? true : saved === "false" ? false
            : tasks.some(task => task.status === "review" || task.status === "doing" || task.status === "running")
          const toggle = button(parent, "ad-directory-tasks-toggle", "", () => {
            expanded = !expanded
            sync()
            storage?.setItem?.(key, String(expanded))
          })
          const group = element(parent, "div", "ad-directory-tasks")
          function sync() {
            group.hidden = !expanded
            toggle.setAttribute("aria-expanded", String(expanded))
            toggle.textContent = (expanded ? "▾" : "▸") + " 直属任务 " + tasks.length
          }
          sync()
          for (const task of tasks) row(group, task, nested)
        } else {
          for (const task of tasks) row(parent, task, nested)
        }
      }
      renderGroup(root, data.children, data.hub.id, false)
    }
    draw()
  }
}
