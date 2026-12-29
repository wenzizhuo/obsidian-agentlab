import test from "node:test"
import assert from "node:assert/strict"
import { buildSidebarModel, formatCompactRelativeTime, isRandomCode, readSidebarActiveOnly,
  renderSidebarBody, SIDEBAR_ACTIVE_ONLY_KEY, SIDEBAR_VIEW_TYPE, workbenchCounts,
  workbenchSummary, writeSidebarActiveOnly } from "../../src/plugin/sidebar.js"
import { formatRelativeTime } from "../../src/plugin/workbench.js"
import type { Card, CardKind, CardRecord, CardStatus } from "../../src/core/types.js"

class ViewNode {
  children: ViewNode[] = []
  className = ""
  title = ""
  textContent = ""
  type = ""
  dataset: Record<string, string> = {}
  styleProps = new Map<string, string>()
  style = { setProperty: (name: string, value: string) => { this.styleProps.set(name, value) } }
  attributes = new Map<string, string>()
  ownerDocument = { createElement: () => new ViewNode() }
  onclick?: () => void
  append(child: ViewNode) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  find(name: string): ViewNode {
    const child = this.children.find(node => node.className.split(" ").includes(name))
    assert.ok(child, name)
    return child
  }
  findAll(name: string): ViewNode[] {
    return this.children.filter(node => node.className.split(" ").includes(name))
  }
}

function collect(node: ViewNode, name: string, found: ViewNode[] = []) {
  if (node.className.split(" ").includes(name)) found.push(node)
  for (const child of node.children) collect(child, name, found)
  return found
}
function click(node: ViewNode) { node.onclick?.() }
function hasClass(node: ViewNode, name: string) {
  return node.className.split(" ").includes(name)
}

interface CardInput {
  id: string
  code: string
  title?: string
  kind?: CardKind
  status?: CardStatus
  parent?: string | null
  updated_at?: string
  current_conclusion?: string
  records?: CardRecord[]
}

function card(input: CardInput): Card {
  const kind = input.kind ?? "task"
  const result: Card = {
    id: input.id,
    code: input.code,
    kind,
    title: input.title ?? input.code + " 标题",
    parent: input.parent ?? null,
    status: input.status ?? (kind === "hub" ? "active" : "open"),
    links: [],
    workspace: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: input.updated_at ?? "2026-01-01T00:00:00.000Z",
    completed_at: null,
    records: input.records ?? [],
  }
  if (input.current_conclusion !== undefined) result.current_conclusion = input.current_conclusion
  return result
}

function record(id: string, at: string, summary: string, actor?: CardRecord["actor"]): CardRecord {
  return { id, at, summary, ...(actor ? { actor } : {}) }
}

test("sidebar view type, random code detection, compact time and filter persistence", () => {
  assert.equal(SIDEBAR_VIEW_TYPE, "agentdesk-sidebar")
  assert.equal(SIDEBAR_ACTIVE_ONLY_KEY, "agentdesk:sidebar-siblings-active-only")
  assert.equal(isRandomCode("ad-ux.3vm5"), true)
  assert.equal(isRandomCode("ad-ux.8"), false)
  assert.equal(isRandomCode("ad-xy.4.7"), false)
  assert.equal(isRandomCode("ad-ux"), false)
  assert.equal(isRandomCode("ad-ux.9x"), true)

  const base = Date.parse("2026-01-10T12:00:00.000Z")
  assert.equal(formatCompactRelativeTime("2026-01-10T12:00:00.000Z", base), "1m")
  assert.equal(formatCompactRelativeTime("2026-01-10T11:45:00.000Z", base), "15m")
  assert.equal(formatCompactRelativeTime("2026-01-10T09:00:00.000Z", base), "3h")
  assert.equal(formatCompactRelativeTime("2026-01-08T12:00:00.000Z", base), "2d")

  const store = new Map<string, string>()
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
  }
  assert.equal(readSidebarActiveOnly(), false)
  assert.equal(readSidebarActiveOnly(storage), false)
  writeSidebarActiveOnly(storage, true)
  assert.equal(readSidebarActiveOnly(storage), true)
  writeSidebarActiveOnly(storage, false)
  assert.equal(readSidebarActiveOnly(storage), false)
})

test("workbench summary counts all active task statuses", () => {
  const hub = card({ id: "hub", code: "ad-ux", kind: "hub" })
  const doing = [1, 2].map(i => card({ id: "d" + i, code: "ad-ux." + i, parent: "hub", status: "doing" }))
  const running = card({ id: "r", code: "ad-ux.3", parent: "hub", status: "running" })
  const open = card({ id: "o", code: "ad-ux.4", parent: "hub", status: "open" })
  const paused = card({ id: "p", code: "ad-ux.5", parent: "hub", status: "paused" })
  const done = card({ id: "done", code: "ad-ux.6", parent: "hub", status: "done" })

  assert.deepEqual(workbenchCounts([hub, ...doing, running, open, paused, done, card({ status: "review", id: "rev", code: "ad-ux.7" })]), {
    review: 1, doing: 2, running: 1, open: 1, paused: 1,
  })
  assert.equal(workbenchSummary([hub, ...doing, running, open, paused, done, card({ status: "review", id: "rev", code: "ad-ux.7" })]), "当前 6")
  assert.equal(workbenchSummary([hub, done]), "当前 0")
})

test("workbench mode renders two-line header and title-first recent feed with compact time and tooltip", () => {
  const now = Date.now()
  const stamp = (hours: number) => new Date(now - hours * 3600000 - 30000).toISOString()
  const codes: [string, CardKind, CardStatus, string][] = [
    ["ad-ux", "hub", "active", "根枢纽"],
    ["ad-t.3vm5", "task", "doing", "随机码卡片"],
    ["ad-t.1", "task", "open", "普通编号卡片"],
    ["ad-t.2", "task", "doing", "另一个进行任务"],
    ["ad-t.3", "task", "running", "后台任务"],
    ["ad-t.4", "task", "open", "待办四"],
    ["ad-t.5", "task", "paused", "暂缓任务"],
    ["ad-t.6", "task", "done", "完成卡片"],
    ["ad-t.7", "task", "dropped", "取消卡片"],
    ["ad-t.8", "task", "open", "无摘要卡片"],
    ["ad-t.9", "task", "open", "第十一张"],
    ["ad-t.10", "task", "review", "第十二张"],
  ]
  const cards = codes.map(([code, kind, status, title], i) => {
    const input: CardInput = { id: "a" + i, code, kind, status, title, updated_at: stamp(i) }
    if (i === 0) {
      input.current_conclusion = "旧结论"
      input.records = [
        record("r1", "2026-01-01T00:00:00.000Z", "旧摘要", { env: "web", client: "Old" }),
        record("r2", "2026-01-02T00:00:00.000Z", "最新结论摘要", { env: "human" }),
      ]
    } else if (i === 1) {
      input.records = [record("r1", "2026-01-02T00:00:00.000Z", "记录摘要",
        { env: "local", model: "deepseek" })]
    } else if (i === 2) {
      input.current_conclusion = "当前结论"
    }
    return card(input)
  })
  const model = buildSidebarModel(cards, { mode: "workbench" })
  assert.equal(model.mode, "workbench")
  assert.equal(model.workbenchSummary, "当前 9")
  assert.deepEqual(model.activeCounts, { review: 1, doing: 2, running: 1, open: 4, paused: 1 })
  assert.deepEqual(model.recent.map(item => item.id), ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"])

  const host = new ViewNode()
  const opened: string[] = []
  let workbenchOpened = 0
  renderSidebarBody(host as unknown as HTMLElement, model, {
    openWorkbench: () => { workbenchOpened++ },
    openCard: id => { opened.push(id) },
  })
  const body = host.find("ad-sb-body")
  const wb = body.find("ad-sb-wb")
  assert.equal(hasClass(wb, "is-current"), true)
  assert.equal(wb.find("ad-sb-wb-top").find("ad-sb-wb-label").textContent, "工作台")
  assert.equal(wb.find("ad-sb-wb-top").find("ad-sb-wb-total").textContent, "当前 9")
  const wbStats = wb.find("ad-sb-wb-stats").findAll("ad-sb-wb-stat")
  assert.deepEqual(wbStats.map(s => s.dataset.status), ["open", "doing", "running", "review", "paused"])
  assert.deepEqual(wbStats.map(s => s.children[1].textContent), ["4待", "2进", "1后台", "1验", "1缓"])
  assert.deepEqual(wbStats.map(s => s.title), ["待办 4", "进行中 2", "后台运行 1", "待验收 1", "暂缓 1"])
  assert.deepEqual(wbStats.map(s => s.attributes.get("aria-label")), ["待办 4", "进行中 2", "后台运行 1", "待验收 1", "暂缓 1"])
  click(wb)
  assert.equal(workbenchOpened, 1)

  assert.equal(body.find("ad-sb-section").textContent, "最新动态")
  const rows = body.find("ad-sb-feed").findAll("ad-sb-row")
  assert.equal(rows.length, 10)
  assert.deepEqual(rows[0].children.map(child => child.className.split(" ")[0]),
    ["ad-status-dot", "ad-sb-title", "ad-sb-time"])
  assert.equal(rows[0].find("ad-sb-title").textContent, "根枢纽")
  assert.equal(rows[1].find("ad-sb-title").textContent, "随机码卡片")
  assert.equal(rows[2].find("ad-sb-title").textContent, "普通编号卡片")
  assert.equal(rows[0].find("ad-sb-time").textContent, formatCompactRelativeTime(stamp(0)))
  assert.equal(rows[1].find("ad-sb-time").textContent, formatCompactRelativeTime(stamp(1)))
  assert.equal(collect(rows[0], "ad-sb-code").length, 0)
  assert.equal(rows[0].title,
    "ad-ux 根枢纽\n我 · " + formatRelativeTime(stamp(0)).full + "\n最新结论摘要")
  assert.equal(rows[1].title,
    "ad-t.3vm5 随机码卡片\ndeepseek · " + formatRelativeTime(stamp(1)).full + "\n记录摘要")
  assert.equal(rows[2].title,
    "ad-t.1 普通编号卡片\n" + formatRelativeTime(stamp(2)).full + "\n当前结论")
  assert.equal(rows[9].title,
    "ad-t.8 无摘要卡片\n" + formatRelativeTime(stamp(9)).full)
  click(rows[0])
  click(rows[1])
  assert.deepEqual(opened, ["a0", "a1"])
})

test("card mode renders flat flush-left ancestors and siblings showing done/archived by default with active-only toggle", () => {
  const cards = [
    card({ id: "root", code: "ad-ux", title: "Atlas", kind: "hub", status: "active" }),
    card({ id: "nested", code: "ad-ux.1", title: "子枢纽", kind: "hub", status: "active", parent: "root" }),
    card({ id: "current", code: "ad-ux.1.8", title: "已完成当前任务", status: "done",
      parent: "nested", updated_at: "2026-01-02T00:00:00.000Z" }),
    card({ id: "doing", code: "ad-ux.1.2", title: "进行任务", status: "doing",
      parent: "nested", updated_at: "2026-01-02T00:00:00.000Z" }),
    card({ id: "running", code: "ad-ux.1.3", title: "后台任务", status: "running",
      parent: "nested", updated_at: "2026-01-01T00:00:00.000Z" }),
    card({ id: "random", code: "ad-ux.1.k9m2", title: "随机编码", status: "open",
      parent: "nested", updated_at: "2026-02-01T00:00:00.000Z" }),
    card({ id: "open", code: "ad-ux.1.4", title: "待办任务", status: "open", parent: "nested" }),
    card({ id: "paused", code: "ad-ux.1.5", title: "暂缓任务", status: "paused",
      parent: "nested", updated_at: "2026-03-01T00:00:00.000Z" }),
    card({ id: "other-done", code: "ad-ux.1.6", title: "已完成其他", status: "done", parent: "nested",
      updated_at: "2026-03-05T00:00:00.000Z" }),
    card({ id: "other-dropped", code: "ad-ux.1.7", title: "已取消", status: "dropped", parent: "nested" }),
    card({ id: "busy-hub", code: "ad-ux.1.10", title: "归档但运行", kind: "hub", status: "archived",
      parent: "nested" }),
    card({ id: "busy-child", code: "ad-ux.1.10.1", title: "运行中的子任务", status: "running",
      parent: "busy-hub" }),
    card({ id: "idle-hub", code: "ad-ux.1.9", title: "归档闲置", kind: "hub", status: "archived",
      parent: "nested" }),
    card({ id: "idle-child", code: "ad-ux.1.9.1", title: "待办子任务", status: "open",
      parent: "idle-hub" }),
  ]

  // Default: activeOnly = false ("全部") shows all non-dropped siblings including done/archived
  const modelAll = buildSidebarModel(cards, { mode: "card", cardId: "current" })
  assert.equal(modelAll.mode, "card")
  assert.equal(modelAll.siblingsActiveOnly, false)
  assert.equal(modelAll.currentId, "current")
  assert.deepEqual(modelAll.ancestors.map(item => item.title), ["Atlas", "子枢纽"])
  assert.deepEqual(modelAll.siblings.map(item => item.code), [
    "ad-ux.1.9", "ad-ux.1.10", "ad-ux.1.2", "ad-ux.1.3", "ad-ux.1.k9m2", "ad-ux.1.4",
    "ad-ux.1.5", "ad-ux.1.6", "ad-ux.1.8",
  ])

  const host = new ViewNode()
  const opened: string[] = []
  let toggled = 0
  renderSidebarBody(host as unknown as HTMLElement, modelAll, {
    openWorkbench: () => {},
    openCard: id => { opened.push(id) },
    onToggleActiveOnly: () => { toggled++ },
  })
  const body = host.find("ad-sb-body")
  assert.equal(hasClass(body.find("ad-sb-wb"), "is-current"), false)
  assert.equal(collect(body, "ad-sb-tree").length, 0)

  const ancestorsEl = body.find("ad-sb-ancestors")
  const ancestorBtns = ancestorsEl.findAll("ad-sb-ancestor")
  assert.equal(ancestorBtns.length, 2)
  assert.equal(ancestorBtns[0].styleProps.size, 0)
  assert.equal(ancestorBtns[1].styleProps.size, 0)
  assert.equal(ancestorBtns[0].find("ad-sb-back").textContent, "‹")
  assert.equal(ancestorBtns[0].find("ad-sb-title").textContent, "Atlas")
  assert.equal(ancestorBtns[0].title, "ad-ux Atlas")
  assert.equal(ancestorBtns[1].find("ad-sb-back").textContent, "‹")
  assert.equal(ancestorBtns[1].find("ad-sb-title").textContent, "子枢纽")
  assert.equal(ancestorBtns[1].title, "ad-ux.1 子枢纽")

  const head = body.find("ad-sb-siblings-head")
  assert.equal(head.find("ad-sb-section-label").textContent, "同级")
  const filter = head.find("ad-sb-filter")
  assert.equal(filter.textContent, "全部")
  assert.equal(filter.attributes.get("aria-pressed"), "false")
  click(filter)
  assert.equal(toggled, 1)

  const siblingBtns = body.find("ad-sb-siblings").findAll("ad-sb-sibling")
  assert.equal(siblingBtns.length, 9)
  assert.ok(siblingBtns.every(node => node.styleProps.size === 0))
  assert.equal(siblingBtns[0].find("ad-sb-title").textContent, "归档闲置")
  assert.equal(siblingBtns[7].find("ad-sb-title").textContent, "已完成其他")
  const current = siblingBtns[8]
  assert.equal(hasClass(current, "is-current"), true)
  assert.equal(current.attributes.get("aria-current"), "page")
  assert.equal(current.dataset.status, "done")
  assert.equal(current.title, "ad-ux.1.8 已完成当前任务")
  click(ancestorBtns[0])
  click(ancestorBtns[1])
  click(siblingBtns[7])
  assert.deepEqual(opened, ["root", "nested", "other-done"])

  // Active-only mode filters out done tasks and idle archived hubs (while keeping current)
  const modelActive = buildSidebarModel(cards, { mode: "card", cardId: "current" }, { activeOnly: true })
  assert.equal(modelActive.siblingsActiveOnly, true)
  assert.deepEqual(modelActive.siblings.map(item => item.code), [
    "ad-ux.1.10", "ad-ux.1.2", "ad-ux.1.3", "ad-ux.1.k9m2", "ad-ux.1.4", "ad-ux.1.5", "ad-ux.1.8",
  ])
  const hostActive = new ViewNode()
  renderSidebarBody(hostActive as unknown as HTMLElement, modelActive, {
    openWorkbench: () => {},
    openCard: () => {},
  })
  const activeFilter = hostActive.find("ad-sb-body").find("ad-sb-siblings-head").find("ad-sb-filter")
  assert.equal(activeFilter.textContent, "仅活跃")
  assert.equal(activeFilter.attributes.get("aria-pressed"), "true")
})

test("top-level project hub shows root hubs including archived by default with 项目 label", () => {
  const cards = [
    card({ id: "proj-a", code: "ad-a", title: "项目甲", kind: "hub", status: "active" }),
    card({ id: "proj-b", code: "ad-b", title: "项目乙", kind: "hub", status: "active" }),
    card({ id: "proj-c", code: "ad-c", title: "归档繁忙", kind: "hub", status: "archived" }),
    card({ id: "busy-child", code: "ad-c.1", title: "运行任务", status: "doing", parent: "proj-c" }),
    card({ id: "proj-d", code: "ad-d", title: "归档闲置", kind: "hub", status: "archived" }),
    card({ id: "idle-child", code: "ad-d.1", title: "待办", status: "open", parent: "proj-d" }),
    card({ id: "proj-e", code: "ad-e", title: "归档当前", kind: "hub", status: "archived" }),
  ]
  const model = buildSidebarModel(cards, { mode: "card", cardId: "ad-e" })
  assert.equal(model.mode, "card")
  assert.equal(model.currentId, "proj-e")
  assert.deepEqual(model.ancestors, [])
  assert.deepEqual(model.siblings.map(item => item.code), ["ad-a", "ad-b", "ad-c", "ad-d", "ad-e"])

  const host = new ViewNode()
  renderSidebarBody(host as unknown as HTMLElement, model, { openWorkbench: () => {}, openCard: () => {} })
  const body = host.find("ad-sb-body")
  assert.equal(collect(body, "ad-sb-ancestors").length, 0)
  assert.equal(body.find("ad-sb-siblings-head").find("ad-sb-section-label").textContent, "项目")
  const rows = body.find("ad-sb-siblings").findAll("ad-sb-sibling")
  assert.deepEqual(rows.map(node => node.find("ad-sb-title").textContent),
    ["项目甲", "项目乙", "归档繁忙", "归档闲置", "归档当前"])
  const current = rows[4]
  assert.equal(hasClass(current, "is-current"), true)
  assert.equal(current.attributes.get("aria-current"), "page")
  assert.equal(current.dataset.status, "archived")
})

test("missing card target falls back to other mode with workbench and latest feed", () => {
  const cards = [
    card({ id: "hub", code: "ad-ux", title: "根枢纽", kind: "hub", status: "active",
      updated_at: "2026-01-02T00:00:00.000Z" }),
    card({ id: "task", code: "ad-ux.1", title: "任务", status: "doing", parent: "hub",
      updated_at: "2026-01-03T00:00:00.000Z",
      records: [record("r1", "2026-01-03T00:00:00.000Z", "进展摘要")] }),
    card({ id: "tail", code: "ad-ux.2", title: "尾部", status: "open", parent: "hub",
      updated_at: "2026-01-01T00:00:00.000Z" }),
  ]
  const fallback = buildSidebarModel(cards, { mode: "card", cardId: "missing" })
  assert.equal(fallback.mode, "other")
  assert.deepEqual(fallback.recent.map(item => item.id), ["task", "hub", "tail"])
  assert.equal(fallback.ancestors.length, 0)
  assert.equal(fallback.siblings.length, 0)
  const explicit = buildSidebarModel(cards, { mode: "other" })
  assert.equal(explicit.mode, "other")
  assert.equal(explicit.workbenchSummary, "当前 2")

  const host = new ViewNode()
  let openedWb = 0
  const opened: string[] = []
  renderSidebarBody(host as unknown as HTMLElement, explicit, {
    openWorkbench: () => { openedWb++ },
    openCard: id => { opened.push(id) },
  })
  const body = host.find("ad-sb-body")
  const wb = body.find("ad-sb-wb")
  assert.equal(hasClass(wb, "is-current"), false)
  assert.equal(wb.find("ad-sb-wb-top").find("ad-sb-wb-total").textContent, "当前 2")
  assert.deepEqual(body.children.map(child => child.className.split(" ")[0]),
    ["ad-sb-wb", "ad-sb-section", "ad-sb-feed"])
  assert.equal(body.find("ad-sb-section").textContent, "最新动态")
  const rows = body.find("ad-sb-feed").findAll("ad-sb-row")
  assert.deepEqual(rows.map(row => row.dataset.status), ["doing", "active", "open"])
  assert.equal(rows[0].find("ad-sb-title").textContent, "任务")
  assert.ok(rows[0].title.startsWith("ad-ux.1 任务\n") && rows[0].title.endsWith("\n进展摘要"))
  click(wb)
  click(rows[0])
  assert.equal(openedWb, 1)
  assert.deepEqual(opened, ["task"])
})

test("review leads active siblings and keeps archived ancestors visible", () => {
  const cards = [
    card({ id: "root", code: "ad-r", kind: "hub", status: "active" }),
    card({ id: "busy", code: "ad-r.1", kind: "hub", status: "archived", parent: "root" }),
    card({ id: "child", code: "ad-r.1.1", status: "review", parent: "busy" }),
    card({ id: "work", code: "ad-r.2", status: "doing", parent: "root" }),
    card({ id: "ready", code: "ad-r.3", status: "review", parent: "root" }),
  ]
  const model = buildSidebarModel(cards, { mode: "card", cardId: "work" }, { activeOnly: true })
  assert.deepEqual(model.siblings.map(s => s.id), ["busy", "ready", "work"])
  assert.equal(model.activeTotal, 3)
  assert.equal(model.activeCounts.review, 2)
})
