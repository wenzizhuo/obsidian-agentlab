import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { getDirectoryData, getWorkbenchData, initDataDir, upsert_card, type DirectoryData,
  type DirectoryNode } from "../../src/core/api.js"
import { compareDirectoryTasks, directory, directoryLabel, isActiveDirectoryNode, partitionDirectoryNodes,
  splitCode, visibleNodes } from "../../src/plugin/directory.js"
import { copyAttributes, formatRelativeTime, groupTasks, taskStates, tasksFor,
  visibleProjectCounts, workbench } from "../../src/plugin/workbench.js"

const root = resolve(import.meta.dirname, "..", "..")

test("task menu follows the lifecycle and keeps cancelled last", () => {
  assert.deepEqual(taskStates, ["open", "doing", "running", "review", "paused", "done", "dropped"])
})

test("relative time clamps future dates and switches units at each boundary", () => {
  const at = "2026-01-01T08:30:00Z"
  const full = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(at))
  const relative = new Intl.RelativeTimeFormat("zh-CN", { style: "narrow", numeric: "auto" })
  const day = 1440
  for (const [minutes, value, unit] of [
    [-1, 0, "minute"], [0, 0, "minute"], [59.9, -59, "minute"], [60, -1, "hour"],
    [1439, -23, "hour"], [day, -1, "day"], [30 * day - 1, -29, "day"],
    [30 * day, -1, "month"], [365 * day - 1, -12, "month"], [365 * day, -1, "year"]
  ] as const) {
    assert.deepEqual(formatRelativeTime(at, Date.parse(at) + minutes * 60000),
      { text: relative.format(value, unit), full })
  }
})

test("project metrics omit zero counts and preserve active status order", () => {
  const empty = { review: 0, doing: 0, running: 0, open: 0, paused: 0, done_7d: 0 }
  assert.deepEqual(visibleProjectCounts(empty), { active: [], done_7d: null })
  assert.deepEqual(visibleProjectCounts({ ...empty, running: 2, paused: 1, done_7d: 3 }), {
    active: [
      { key: "running", label: "后台运行", count: 2 },
      { key: "paused", label: "暂缓", count: 1 }
    ],
    done_7d: 3
  })
})

test("plugin stylesheet stays compact and free of legacy selectors and callout conflicts", () => {
  const css = readFileSync(join(root, "src", "plugin", "styles.css"), "utf8")
  const lines = css.trimEnd().split(/\r?\n/).length
  assert.ok(lines >= 420 && lines <= 960, `unexpected stylesheet length: ${lines}`)
  for (const token of ["--callout-color", ".ad-wb-inbox", "data-ad-status", ".ad-live-directory",
    "review_failed", "data-reason", ".ad-wb-task-tag", ".ad-wb-ledger", "ad-directory-dropped"]) {
    assert.ok(!css.includes(token), token)
  }
})

test("zinc controls, flowing projects, single-line rows and document callouts", () => {
  const css = readFileSync(join(root, "src", "plugin", "styles.css"), "utf8")
  function check(selector: string, ...properties: string[]) {
    const start = css.indexOf(selector)
    assert.ok(start >= 0, selector)
    const body = css.slice(css.indexOf("{", start), css.indexOf("}", start))
    for (const property of properties) assert.ok(body.includes(property), selector + " requires " + property)
  }
  for (const theme of ["light", "dark"]) check("body.theme-" + theme, "color-scheme: " + theme,
    "--accent-h: 240", "--accent-s: 5%", "--interactive-accent:", "--link-color:")
  check(".ad-card {", "--callout-default: 113, 113, 122")
  check(":is(.callout-icon, .callout-fold) :is(svg, .svg-icon)", "stroke: currentColor", "color: var(--ad-ink-quiet)")
  check("body.theme-dark", "--ad-ink-review: #e8a052")
  check("body.theme-light", "--ad-ink-review: #b35c00")
  check('[data-status="review"] {', "--ad-state: var(--ad-ink-review)")
  check('[data-status="review"] .ad-status-dot {', "box-shadow: 0 0 0 2px color-mix(in srgb, var(--ad-state) 24%, transparent)")
  check('.ad-action-bar button.ad-status-select[data-status="review"] {', "color: var(--ad-ink-review)", "45%")
  check('.ad-action-bar button.ad-status-select[data-status="review"]::before', "background: var(--ad-state)")
  assert.match(css, /@media \(forced-colors: active\)\s*\{\s*\[data-status="review"\] \.ad-status-dot \{ border: 2px solid Highlight;/)
  check(".ad-status-dot {", "width: 6px", "height: 6px", "background: var(--ad-state)")
  check('[data-status="open"] .ad-status-dot {', "border: 1px solid var(--ad-state)", "background: transparent")
  check('[data-status="done_all"]) .ad-status-dot::before {', 'content: "✓"')
  for (const [level, ink] of Object.entries({low: "quota-low", critical: "quota-critical", exhausted: "quota-exhausted"})) {
    check('.ad-quota :is(.ad-quota-row, .ad-quota-window)[data-level="' + level + '"] {', "--ad-state: var(--ad-" + ink + ")")
  }
  check('.ad-quota-row[data-level="ok"] .ad-status-dot {', "background: var(--ad-ink-progress)")
  check('.ad-quota-row[data-level="exhausted"] .ad-status-dot {', "border: 1.5px solid var(--ad-quota-exhausted)", "background: transparent")
  check('.ad-quota-window:is([data-level="ok"], [data-level="unknown"]) {', "color: var(--ad-text-secondary)")
  check(".ad-quota-separator, .ad-quota-unit {", "color: var(--ad-ink-quiet)")
  check("\n.ad-quota-window {", "text-align: right")
  check(".ad-quota-window:last-child {", "display: inline-flex", "justify-content: space-between")
  check(".ad-quota-soon {", "color: var(--ad-quota-soon)")
  check(".ad-wb-stats {", "border: 0", "background: transparent", "border-bottom: 1px")
  check(".ad-wb-projects {", "display: flex", "flex-wrap: wrap")
  check(".ad-wb-row {", "grid-template-columns: 14px minmax(0, 1fr) min(calc((var(--ad-code-columns, 12) + 1) * 0.45em), 24cqi) 5em")
  check(".ad-workbench button.ad-wb-status-select", "justify-self: start", "justify-content: flex-start")
  check(".ad-directory-line {", "grid-template-columns: 16px 14px minmax(0, 1fr) auto auto")
  check(".ad-wb-row, .ad-directory-line {", "height: 34px", "min-height: 34px")
  check(".ad-directory-head {", "display: flex", "justify-content: space-between", "border-bottom: 1px")
  check(".ad-directory-heading {", "font-size: 1.1em", "font-weight: 650", "margin: 0")
  check(".ad-directory-filter {", "color: var(--ad-ink-quiet)", "border-radius: 6px")
  check(".ad-directory-tasks-toggle {", "height: 28px", "color: var(--ad-ink-quiet)")
  check(".ad-directory-tasks {", "margin-top: 2px")
  for (const selector of [".ad-workbench .ad-wb-task-link,", ".ad-directory-line a.internal-link {",
    '[data-callout="ad-nav"] .callout-content p', '[data-callout="ad-links"] li a']) {
    check(selector, "white-space: nowrap", "text-overflow: ellipsis")
  }
  check(".ad-workbench .ad-wb-mcp-btn {", "margin-inline-start: auto", "color: var(--ad-ink-quiet)")
  check(".ad-workbench .ad-wb-mcp-btn:hover:not(:disabled)", "background: var(--ad-surface-hover)")
  check(".ad-workbench .ad-wb-mcp-btn:disabled", "cursor: wait")
  check(".ad-workbench .ad-wb-group-toggle", "color: var(--ad-text-secondary)")
  check(".ad-workbench h3.ad-wb-group", "background: transparent", "border-bottom: 1px")
  check(".ad-wb-group-count", "color: var(--ad-ink-quiet)")
  check('[data-callout="ad-conclusion"] {', "border: 0", "border-inline-start: 2px", "background: transparent")
  check('[data-callout="ad-model"] {', "width: fit-content", "background: transparent")
  check(".ad-card li {", "line-height: 1.62", "height: auto", "overflow: visible")
  assert.equal(css.includes(":where(.ad-workbench, .ad-directory, .ad-action-bar, .ad-header, .ad-sidebar) button"), false,
    "zero-specificity :where button reset must be removed")
  assert.equal(css.includes("ad-sb-node"), false, "staircase sidebar node class must be removed")
  assert.equal(css.includes("--ad-depth"), false, "staircase indentation variable must be removed")
  check(":is(.ad-workbench, .ad-directory, .ad-action-bar, .ad-header, .ad-sidebar) button {",
    "justify-content: flex-start", "background: transparent", "border: 0", "box-shadow: none")
  assert.doesNotMatch(css, /ad-header-meta|ad-hub-status/)
  check(".ad-card .ad-action-bar {", "border-bottom: 1px solid var(--ad-hairline)")
  check('.ad-action-bar[data-card-kind="hub"] button.ad-status-select::before {',
    "width: 6px", "height: 6px", "background: var(--ad-state)")
  check(".ad-action-bar button.ad-status-select {", "color: var(--ad-text-secondary)", "border: 1px solid var(--ad-hairline)")
  check(".ad-sidebar-footer {", "margin-top: auto")
  const copy = ":is(.ad-workbench, .ad-directory, .ad-header, .ad-action-bar) .ad-copy-code"
  for (const state of ["", ":hover", ".is-copied"]) check(copy + state + " {", "background:")
  check(".ad-action-bar .ad-copy-code {",
    "box-sizing: border-box", "height: 26px", "align-items: center", "font-size: 0.84em")
  for (const selector of [".ad-action-bar .ad-idea-btn", ".ad-action-bar button.ad-status-select"]) {
    check(selector + " {", "box-sizing: border-box", "height: 26px")
  }
})

test("shared action bar mounts code, status, task-only idea and time", () => {
  const entry = readFileSync(join(root, "src", "plugin", "main.ts"), "utf8")
  const mount = entry.slice(entry.indexOf("function mountHeaders(")).split(/\r?\n}/)[0]
  assert.doesNotMatch(entry, /ad-status-slot|ad-hub-status/)
  assert.match(mount, /bar.dataset.cardKind === "hub"[\s\S]*?} else \{\s*button\(bar, "ad-idea-btn"/)
  assert.ok(entry.includes('current === "active" || current === "archived" ? ["active", "archived"] as const : taskStates'))
  const order = [".ad-action-bar[data-card-id]:empty", "bar.dataset.cardCode",
    'copyButton(bar, code, "ad-code")', "copy.textContent = code", "statusSelect(bar,",
    'button(bar, "ad-idea-btn"', "timeLabel(bar,"]
  let previous = -1
  for (const token of order) {
    const index = mount.indexOf(token)
    assert.ok(index > previous, token)
    previous = index
  }
})

test("MCP restart stays in process", () => {
  const source = readFileSync(join(root, "src", "plugin", "workbench.ts"), "utf8")
  assert.ok(source.includes("restartMcp?: () => Promise<void>"))
  assert.ok(source.includes("ad-wb-mcp-btn") && source.includes("重启 MCP") && source.includes("重启中…"))
  assert.ok(!source.includes("ad-wb-project-done"), "project cards must drop the 7-day done metric")
  const entry = readFileSync(join(root, "src", "plugin", "main.ts"), "utf8")
  assert.ok(entry.includes("restartLocalMcp") && entry.includes('"node:http"'))
  assert.ok(entry.includes("new Menu()") && entry.includes("button.ad-status-select"))
  for (const forbidden of ["child_process", "spawnSync", "execSync", "execFile"]) {
    assert.equal(entry.includes(forbidden), false, `plugin entry must not use ${forbidden}`)
  }
})

const pluginExternals = [
  "obsidian",
  "electron",
  "@codemirror/autocomplete",
  "@codemirror/collab",
  "@codemirror/commands",
  "@codemirror/language",
  "@codemirror/lint",
  "@codemirror/search",
  "@codemirror/state",
  "@codemirror/view",
  "@lezer/common",
  "@lezer/highlight",
  "@lezer/lr",
]

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, "fixture-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("plugin bundle is non-empty without child processes and manifest is desktop-only", async () => {
  const result = await build({
    entryPoints: [join(root, "src", "plugin", "main.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node20",
    outfile: join(root, "dist", "plugin", "main.js"),
    external: pluginExternals,
    sourcemap: false,
    write: false,
    logLevel: "silent",
  })
  assert.equal(result.errors.length, 0)
  const output = result.outputFiles ?? []
  assert.equal(output.length, 1)
  const bundle = output[0].text
  assert.ok(bundle.length > 0, "bundled plugin output must be non-empty")
  for (const forbidden of ["child_process", "spawnSync", "execSync", "execFile", "node:child_process"]) {
    assert.equal(bundle.includes(forbidden), false, `bundle must not contain ${forbidden}`)
  }
  const manifest = JSON.parse(readFileSync(join(root, "src", "plugin", "manifest.json"), "utf8"))
  assert.equal(manifest.id, "agentdesk")
  assert.equal(manifest.isDesktopOnly, true)
})

// Only the DOM operations used by the two renderers are needed in Node.
class ViewNode {
  children: ViewNode[] = []
  className = ""
  title = ""
  textContent = ""
  dataset = {}
  style = { setProperty: () => {} }
  attributes = new Map<string, string>()
  hidden = false
  storage = new Map<string, string>()
  ownerDocument = {
    createElement: () => new ViewNode(),
    defaultView: {
      localStorage: {
        getItem: (key: string) => this.storage.get(key) ?? null,
        setItem: (key: string, value: string) => { this.storage.set(key, value) },
      }
    }
  }
  classList = { add: (name: string) => { this.className += " " + name } }
  append(child: ViewNode) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  find(name: string): ViewNode {
    const child = this.children.find(node => node.className.split(" ").includes(name))
    assert.ok(child, name)
    return child
  }
  classes() { return this.children.map(child => child.className.split(" ")[0]) }
  findAll(name: string): ViewNode[] {
    return this.children.filter(node => node.className.split(" ").includes(name))
  }
}

test("workbench view data includes paused, filters old done and groups by project", async t => {
  const dir = sandbox(t)
  initDataDir(dir)
  const atlas = await upsert_card(dir, { kind: "hub", code: "ad-ux", title: "Atlas" })
  const agentlab = await upsert_card(dir, { kind: "hub", code: "ad-xy", title: "AgentLab" })
  const review = await upsert_card(dir, { parent: atlas.id, title: "review task", status: "review" })
  const doing = await upsert_card(dir, { parent: atlas.id, title: "doing task", status: "doing" })
  const running = await upsert_card(dir, { parent: atlas.id, title: "running task", status: "running" })
  const open = await upsert_card(dir, { parent: atlas.id, title: "open task", status: "open" })
  const paused = await upsert_card(dir, { parent: atlas.id, title: "paused task", status: "paused" })
  const recentDone = await upsert_card(dir, { parent: atlas.id, title: "recent done", status: "done" })
  const oldDone = await upsert_card(dir, { parent: atlas.id, title: "old done", status: "done" })
  const dropped = await upsert_card(dir, { parent: atlas.id, title: "dropped task", status: "dropped" })
  const agentlabDoing = await upsert_card(dir, { parent: agentlab.id, title: "agentlab doing", status: "doing" })

  const oldPath = join(dir, ".desk", "cards", oldDone.id + ".json")
  const oldCard = JSON.parse(readFileSync(oldPath, "utf8"))
  oldCard.completed_at = new Date(Date.now() - 14 * 86400000).toISOString()
  writeFileSync(oldPath, JSON.stringify(oldCard))

  for (let i = 0; i < 5; i++) {
    await upsert_card(dir, { kind: "hub", code: "ad-quiet" + i, title: "Quiet " + i })
  }
  const host = new ViewNode()
  workbench(host as unknown as HTMLElement, dir, () => {})()
  const view = host.find("ad-workbench")
  const stats = view.find("ad-wb-stats").children
  assert.deepEqual(stats.map(s => s.dataset), ["open", "doing", "running", "review", "paused", "done_7d"].map(status => ({ status, count: status === "doing" ? "2" : "1" })))
  for (const stat of stats) assert.equal(stat.find("ad-status-dot").attributes.get("aria-hidden"), "true")
  const filters = view.find("ad-wb-toolbar").find("ad-wb-filters").children
  assert.deepEqual(filters.map(f => f.textContent), ["全部", "待办", "进行中", "后台运行", "待验收", "暂缓"])
  const strip = view.find("ad-wb-projects")
  assert.equal(strip.children.length, 7)
  assert.equal(strip.children.filter(p => p.className.includes("is-quiet")).length, 5)
  const pill = strip.children.find(p => p.title.includes("暂缓"))!
  assert.equal(pill.title, "待办 1 · 进行中 1 · 后台运行 1 · 待验收 1 · 暂缓 1")
  assert.equal(pill.find("ad-wb-project-select").find("ad-wb-project-count").textContent, "5")
  const rowsContainer = view.find("ad-wb-rows")
  assert.equal(rowsContainer.children.filter(n => n.className.includes("ad-wb-row")).length, 0)
  const firstToggle = rowsContainer.find("ad-wb-group").find("ad-wb-group-toggle")
  assert.equal(firstToggle.attributes.get("aria-expanded"), "false")
  ;(firstToggle as unknown as { onclick?: () => void }).onclick?.()
  const expandedRows = host.find("ad-workbench").find("ad-wb-rows")
  assert.equal(expandedRows.find("ad-wb-group").find("ad-wb-group-toggle").attributes.get("aria-expanded"), "true")
  const row = expandedRows.find("ad-wb-row")
  assert.deepEqual(row.classes(), ["ad-wb-status", "ad-wb-task-link", "ad-wb-code", "ad-status-select"])
  assert.deepEqual(row.find("ad-wb-status").classes(), ["ad-status-dot"])
  assert.equal(row.find("ad-status-select").attributes.get("aria-haspopup"), "menu")

  const data = getWorkbenchData(dir)
  const all = tasksFor(data, "all")
  assert.deepEqual(all.map(task => task.status), ["review", "doing", "doing", "running", "open", "paused"])
  assert.deepEqual(tasksFor(data, "review").map(task => task.id), [review.id])
  assert.ok(all.some(task => task.id === paused.id))
  assert.deepEqual(tasksFor(data, "paused").map(task => task.id), [paused.id])
  assert.deepEqual(tasksFor(data, "done_7d").map(task => task.id), [recentDone.id])
  assert.ok(!tasksFor(data, "done_7d").some(task => task.id === oldDone.id))
  assert.deepEqual(data.archive.done_all.map(task => task.id).sort(), [recentDone.id, oldDone.id].sort())
  assert.deepEqual(data.archive.dropped.map(task => task.id), [dropped.id])
  assert.equal(data.stats.done_7d, 1)

  const groups = groupTasks(all)
  assert.equal(groups.size, 2)
  assert.deepEqual([...groups.keys()], [agentlab.id, atlas.id])
  assert.deepEqual(groups.get(atlas.id)?.map(task => task.id), [review.id, doing.id, running.id, open.id, paused.id])
  assert.deepEqual(groups.get(agentlab.id)?.map(task => task.id), [agentlabDoing.id])
  assert.deepEqual(groups.get(atlas.id)?.[0].project, { id: atlas.id, code: "ad-ux", title: "Atlas" })

  assert.deepEqual(copyAttributes("ad-ux.1"), {
    "data-code": "ad-ux.1",
    "data-ad-copy": "ad-ux.1",
    "aria-label": "复制 ad-ux.1",
  })
})

test("directory helpers sort naturally, filter active tasks and label hub status and counts", async t => {
  const dir = sandbox(t)
  initDataDir(dir)
  const rootHub = await upsert_card(dir, { kind: "hub", code: "ad-ux", title: "Atlas" })
  const subHub = await upsert_card(dir, { kind: "hub", parent: rootHub.id, title: "子枢纽", status: "active" })
  assert.equal(subHub.code, "ad-ux.1")
  assert.equal(subHub.status, "active")
  const doing = await upsert_card(dir, { parent: subHub.id, title: "doing", status: "doing" })
  const done = await upsert_card(dir, { parent: subHub.id, title: "done", status: "done" })
  const dropped = await upsert_card(dir, { parent: subHub.id, title: "dropped", status: "dropped" })
  for (let i = 2; i <= 10; i++) {
    const child = await upsert_card(dir, { kind: "hub", parent: rootHub.id, title: "子枢纽 " + i })
    assert.equal(child.code, "ad-ux." + i)
  }

  const host = new ViewNode()
  directory(host as unknown as HTMLElement, dir, rootHub.code, () => {})()
  const line = host.find("ad-directory").find("ad-directory-line")
  assert.deepEqual(line.classes(), ["ad-directory-arrow", "ad-directory-dot", "internal-link", "ad-directory-counts", "ad-code"])
  const dot = line.find("ad-directory-dot")
  assert.deepEqual(dot.classes(), ["ad-status-dot"])
  assert.equal(dot.title, "活跃")
  assert.equal(dot.attributes.get("aria-label"), dot.title)

  const data = getDirectoryData(dir, rootHub.code)
  const expectedCodes = Array.from({ length: 10 }, (_, i) => "ad-ux." + (i + 1))
  assert.deepEqual(data.children.map(node => node.code), expectedCodes)
  const sorted = visibleNodes([...data.children].reverse())
  assert.deepEqual(sorted.map(node => node.code), expectedCodes)
  assert.ok(sorted.findIndex(node => node.code === "ad-ux.2") <
    sorted.findIndex(node => node.code === "ad-ux.10"))

  const subNode = data.children.find(node => node.code === "ad-ux.1")!
  assert.deepEqual(subNode.children.map(node => node.code), [doing.code, done.code, dropped.code])
  const visible = visibleNodes(subNode.children)
  assert.deepEqual(visible.map(node => node.code), [doing.code])
  assert.deepEqual(visible.map(node => node.status), ["doing"])
  assert.ok(visible.every(node => !node.dropped))
  const withDropped = visibleNodes(subNode.children, true)
  assert.deepEqual(withDropped.map(node => node.code), [doing.code, done.code, dropped.code])
  assert.deepEqual(withDropped.map(node => node.status), ["doing", "done", "dropped"])
  assert.equal(withDropped[2].dropped, true)

  assert.deepEqual(splitCode("ad-ux.12"), { prefix: "ad-ux", tail: ".12" })
  assert.deepEqual(splitCode("ad-xy.3.1"), { prefix: "ad-xy", tail: ".3.1" })
  assert.deepEqual(splitCode("ad-xy.4.1"), { prefix: "ad-xy", tail: ".4.1" })
  assert.deepEqual(splitCode("ad-ux.8.9.4"), { prefix: "ad-ux.8", tail: ".9.4" })
  assert.deepEqual(splitCode("ad-demo"), { prefix: "ad-demo", tail: "" })

  const activeLabel = directoryLabel(subNode)
  assert.deepEqual(activeLabel, {
    status: "活跃",
    badges: [{ key: "doing", text: "进行中 1" }],
  })
  assert.deepEqual(activeLabel.badges.map(badge => badge.key), ["doing"])

  await upsert_card(dir, { ref: doing.id, status: "done" })
  assert.equal(getDirectoryData(dir, rootHub.id).children[0].hub_state, "idle")
  await upsert_card(dir, { ref: subHub.id, status: "archived" })
  const archivedSub = getDirectoryData(dir, rootHub.id).children.find(node => node.code === "ad-ux.1")!
  assert.equal(archivedSub.status, "archived")
  assert.equal(isActiveDirectoryNode(archivedSub), false)
  assert.deepEqual(directoryLabel(archivedSub), {
    status: "已归档",
    badges: [],
  })
})

function directoryNode(node: Partial<DirectoryNode> &
  Pick<DirectoryNode, "id" | "code" | "kind" | "title" | "status">): DirectoryNode {
  const { id, code, kind, title, status, ...rest } = node
  return {
    id, code, kind, title, status,
    parent: null,
    updated_at: "2026-01-01T00:00:00.000Z",
    completed_at: null,
    dropped: status === "dropped",
    children: [],
    ...rest,
  }
}

function directoryCounts(doing = 0, running = 0, open = 0, paused = 0) {
  return { review: 0, doing, running, open, paused }
}

function collectByClass(node: ViewNode, name: string, found: ViewNode[] = []): ViewNode[] {
  if (node.className.split(" ").includes(name)) found.push(node)
  for (const child of node.children) collectByClass(child, name, found)
  return found
}

function lineTitles(container: ViewNode): string[] {
  return container.findAll("ad-directory-line")
    .map(line => line.find("internal-link").textContent)
}

function clickNode(node: ViewNode) {
  ;(node as unknown as { onclick?: () => void }).onclick?.()
}

test("directory partitions active nodes, keeps busy archives and layers hubs above tasks", () => {
  const hubActive = directoryNode({ id: "h-active", code: "ad-h.10", kind: "hub",
    title: "Active hub", status: "active" })
  const hubDoing = directoryNode({ id: "h-doing", code: "ad-h.1", kind: "hub",
    title: "Archived doing hub", status: "archived", counts: directoryCounts(1) })
  const hubRunning = directoryNode({ id: "h-running", code: "ad-h.2", kind: "hub",
    title: "Archived running hub", status: "archived", counts: directoryCounts(0, 1) })
  const hubIdle = directoryNode({ id: "h-idle", code: "ad-h.3", kind: "hub",
    title: "Archived idle hub", status: "archived", counts: directoryCounts(0, 0, 5, 2) })
  const hubEmpty = directoryNode({ id: "h-empty", code: "ad-h.4", kind: "hub",
    title: "Archived empty hub", status: "archived" })
  const doingA = directoryNode({ id: "t-1", code: "ad-t.10", kind: "task",
    title: "Doing 10", status: "doing", updated_at: "2026-01-03T00:00:00.000Z" })
  const doingB = directoryNode({ id: "t-2", code: "ad-t.2", kind: "task",
    title: "Doing 2", status: "doing", updated_at: "2026-01-03T00:00:00.000Z" })
  const doingOld = directoryNode({ id: "t-3", code: "ad-t.1", kind: "task",
    title: "Doing old", status: "doing", updated_at: "2026-01-01T00:00:00.000Z" })
  const running = directoryNode({ id: "t-4", code: "ad-t.3", kind: "task",
    title: "Running", status: "running", updated_at: "2026-01-09T00:00:00.000Z" })
  const open = directoryNode({ id: "t-5", code: "ad-t.4", kind: "task",
    title: "Open", status: "open", updated_at: "2026-01-05T00:00:00.000Z" })
  const paused = directoryNode({ id: "t-6", code: "ad-t.5", kind: "task",
    title: "Paused", status: "paused", updated_at: "2026-01-08T00:00:00.000Z" })
  const done = directoryNode({ id: "t-7", code: "ad-t.6", kind: "task",
    title: "Done", status: "done", updated_at: "2026-01-10T00:00:00.000Z" })
  const dropped = directoryNode({ id: "t-8", code: "ad-t.7", kind: "task",
    title: "Dropped", status: "dropped", updated_at: "2026-01-11T00:00:00.000Z" })

  for (const node of [hubActive, hubDoing, hubRunning]) {
    assert.equal(isActiveDirectoryNode(node), true, node.code)
  }
  assert.equal(isActiveDirectoryNode(hubIdle), false)
  assert.equal(isActiveDirectoryNode(hubEmpty), false)
  for (const node of [doingA, doingB, doingOld, running, open, paused]) {
    assert.equal(isActiveDirectoryNode(node), true, node.code)
  }
  assert.equal(isActiveDirectoryNode(done), false)
  assert.equal(isActiveDirectoryNode(dropped), false)

  assert.ok(compareDirectoryTasks(doingOld, running) < 0)
  assert.ok(compareDirectoryTasks(running, open) < 0)
  assert.ok(compareDirectoryTasks(open, paused) < 0)
  assert.ok(compareDirectoryTasks(paused, done) < 0)
  assert.ok(compareDirectoryTasks(done, dropped) < 0)
  assert.ok(compareDirectoryTasks(doingA, doingB) > 0)

  const all = [done, hubIdle, dropped, paused, hubRunning, doingA, open, hubEmpty,
    doingOld, hubActive, running, hubDoing, doingB]
  const active = partitionDirectoryNodes(all)
  assert.deepEqual(active.hubs.map(node => node.code), ["ad-h.1", "ad-h.2", "ad-h.10"])
  assert.deepEqual(active.tasks.map(node => node.code),
    ["ad-t.2", "ad-t.10", "ad-t.1", "ad-t.3", "ad-t.4", "ad-t.5"])
  const unfiltered = partitionDirectoryNodes(all, false)
  assert.deepEqual(unfiltered.hubs.map(node => node.code),
    ["ad-h.1", "ad-h.2", "ad-h.3", "ad-h.4", "ad-h.10"])
  assert.deepEqual(unfiltered.tasks.map(node => node.code),
    ["ad-t.2", "ad-t.10", "ad-t.1", "ad-t.3", "ad-t.4", "ad-t.5", "ad-t.6", "ad-t.7"])
  assert.deepEqual(visibleNodes(all).map(node => node.code),
    [...active.hubs, ...active.tasks].map(node => node.code))
  assert.deepEqual(visibleNodes(all, true).map(node => node.code),
    [...unfiltered.hubs, ...unfiltered.tasks].map(node => node.code))
})

test("directory renders header filter, conditional task bar, layering and persistence", () => {
  const task = (id: string, code: string, title: string, status: DirectoryNode["status"],
    updated_at = "2026-01-01T00:00:00.000Z") =>
    directoryNode({ id, code, title, status, kind: "task", updated_at })
  const hubA = directoryNode({ id: "hub-a", code: "ad-x.2", kind: "hub", title: "活跃枢纽 A",
    status: "active", children: [
      task("a-open", "ad-x.2.1", "开放子任务", "open"),
      task("a-paused", "ad-x.2.2", "暂缓子任务", "paused"),
    ] })
  const nestedHub = directoryNode({ id: "hub-nested", code: "ad-x.10.1", kind: "hub",
    title: "嵌套枢纽", status: "active" })
  const hubB = directoryNode({ id: "hub-b", code: "ad-x.10", kind: "hub", title: "归档但仍运行",
    status: "archived", counts: directoryCounts(0, 1), children: [
      nestedHub,
      task("b-open", "ad-x.10.2", "嵌套待办", "open"),
    ] })
  const hubIdle = directoryNode({ id: "hub-idle", code: "ad-x.1", kind: "hub", title: "归档闲置",
    status: "archived", counts: directoryCounts(0, 0, 2, 1) })
  const doingNew = task("t-new", "ad-x.5", "进行中-新", "doing", "2026-01-03T00:00:00.000Z")
  const doingOld = task("t-old", "ad-x.6", "进行中-旧", "doing", "2026-01-01T00:00:00.000Z")
  const running = task("t-run", "ad-x.7", "后台运行", "running", "2026-01-04T00:00:00.000Z")
  const pausedDirect = task("t-pause", "ad-x.8", "暂缓", "paused", "2026-01-02T00:00:00.000Z")
  const doneDirect = task("t-done", "ad-x.9", "已完成", "done")
  const droppedDirect = task("t-drop", "ad-x.11", "已取消", "dropped")
  const data: DirectoryData = {
    hub: { id: "hub-root", code: "ad-x", title: "Root", kind: "hub", status: "active",
      updated_at: "2026-01-01T00:00:00.000Z" },
    children: [doneDirect, hubB, pausedDirect, hubIdle, doingOld, hubA, running,
      droppedDirect, doingNew],
  }
  const host = new ViewNode()
  const render = directory(host as unknown as HTMLElement, "/data", "ad-x", () => {}, () => data)
  render()
  let root = host.find("ad-directory")
  const head = root.find("ad-directory-head")
  assert.equal(head.children[0].className, "ad-directory-heading")
  assert.equal(head.children[0].textContent, "直属目录")
  const filter = head.find("ad-directory-filter")
  assert.equal(filter.textContent, "仅看活跃")
  assert.equal(filter.attributes.get("aria-pressed"), "true")
  assert.equal(filter.title, "已隐藏 3 项非活跃卡片，点击显示全部")
  assert.deepEqual(lineTitles(root), ["活跃枢纽 A", "归档但仍运行"])
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▾ 直属任务 4")
  assert.equal(root.find("ad-directory-tasks-toggle").attributes.get("aria-expanded"), "true")
  assert.equal(root.find("ad-directory-tasks").hidden, false)
  assert.deepEqual(lineTitles(root.find("ad-directory-tasks")),
    ["进行中-新", "进行中-旧", "后台运行", "暂缓"])
  assert.equal(collectByClass(root, "ad-directory-dropped").length, 0)

  const hubALine = root.children.find(child =>
    child.className.includes("ad-directory-line") &&
    child.find("internal-link").textContent === "活跃枢纽 A")!
  const hubAGroup = root.children[root.children.indexOf(hubALine) + 1]
  assert.ok(hubAGroup.className.includes("ad-directory-children"))
  assert.equal(hubAGroup.findAll("ad-directory-tasks-toggle").length, 0)
  assert.deepEqual(lineTitles(hubAGroup), ["开放子任务", "暂缓子任务"])

  const hubBLine = root.children.find(child =>
    child.className.includes("ad-directory-line") &&
    child.find("internal-link").textContent === "归档但仍运行")!
  const hubBGroup = root.children[root.children.indexOf(hubBLine) + 1]
  assert.equal(hubBGroup.find("ad-directory-line").find("internal-link").textContent, "嵌套枢纽")
  const nestedToggle = hubBGroup.find("ad-directory-tasks-toggle")
  assert.equal(nestedToggle.textContent, "▸ 直属任务 1")
  assert.equal(nestedToggle.attributes.get("aria-expanded"), "false")
  assert.equal(hubBGroup.find("ad-directory-tasks").hidden, true)
  assert.deepEqual(lineTitles(hubBGroup.find("ad-directory-tasks")), ["嵌套待办"])

  clickNode(root.find("ad-directory-tasks-toggle"))
  root = host.find("ad-directory")
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▸ 直属任务 4")
  assert.equal(root.find("ad-directory-tasks-toggle").attributes.get("aria-expanded"), "false")
  assert.equal(root.find("ad-directory-tasks").hidden, true)
  const rootKey = "agentdesk:dir-tasks:/data:hub-root:hub-root"
  assert.equal(host.ownerDocument.defaultView.localStorage.getItem(rootKey), "false")
  render()
  root = host.find("ad-directory")
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▸ 直属任务 4")
  assert.equal(root.find("ad-directory-tasks").hidden, true)

  clickNode(root.find("ad-directory-tasks-toggle"))
  root = host.find("ad-directory")
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▾ 直属任务 4")
  assert.equal(host.ownerDocument.defaultView.localStorage.getItem(rootKey), "true")
  render()
  root = host.find("ad-directory")
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▾ 直属任务 4")

  clickNode(root.find("ad-directory-head").find("ad-directory-filter"))
  root = host.find("ad-directory")
  const showAll = root.find("ad-directory-head").find("ad-directory-filter")
  assert.equal(showAll.textContent, "显示全部")
  assert.equal(showAll.attributes.get("aria-pressed"), "false")
  assert.equal(showAll.title, "当前显示全部，点击仅看活跃")
  assert.deepEqual(lineTitles(root), ["归档闲置", "活跃枢纽 A", "归档但仍运行"])
  assert.equal(root.find("ad-directory-tasks-toggle").textContent, "▾ 直属任务 6")
  assert.deepEqual(lineTitles(root.find("ad-directory-tasks")),
    ["进行中-新", "进行中-旧", "后台运行", "暂缓", "已完成", "已取消"])
  assert.equal(collectByClass(root, "ad-directory-dropped").length, 0)

  const pureOpen = task("pure-open", "ad-p.2", "纯任务待办", "open", "2026-01-02T00:00:00.000Z")
  const purePaused = task("pure-paused", "ad-p.1", "纯任务暂缓", "paused",
    "2026-01-03T00:00:00.000Z")
  const pureData: DirectoryData = {
    hub: { id: "hub-pure", code: "ad-p", title: "Pure", kind: "hub", status: "active",
      updated_at: "2026-01-01T00:00:00.000Z" },
    children: [purePaused, pureOpen],
  }
  const pureHost = new ViewNode()
  directory(pureHost as unknown as HTMLElement, "/pure", "ad-p", () => {}, () => pureData)()
  const pureRoot = pureHost.find("ad-directory")
  assert.equal(pureRoot.findAll("ad-directory-tasks-toggle").length, 0)
  assert.deepEqual(lineTitles(pureRoot), ["纯任务待办", "纯任务暂缓"])
  assert.equal(pureRoot.find("ad-directory-head").find("ad-directory-filter").title,
    "当前仅看活跃，点击显示全部")
  const directorySource = readFileSync(join(resolve(import.meta.dirname, "..", ".."),
    "src", "plugin", "directory.ts"), "utf8")
  assert.ok(!directorySource.includes("ad-directory-dropped"))
})

test("archived project capsule persists and idle hub actions respect project scope", async t => {
  const dir = sandbox(t)
  initDataDir(dir)
  const first = await upsert_card(dir, { kind: "hub", code: "ad-a", title: "A" })
  const second = await upsert_card(dir, { kind: "hub", code: "ad-b", title: "B" })
  const parent = await upsert_card(dir, { kind: "hub", parent: first.id, title: "parent" })
  const child = await upsert_card(dir, { kind: "hub", parent: parent.id, title: "child" })
  await upsert_card(dir, { kind: "hub", parent: second.id, title: "other" })
  const host = new ViewNode()
  const opened: string[] = [], archived: string[] = []
  const refresh = workbench(host as unknown as HTMLElement, dir, id => opened.push(id),
    undefined, undefined, undefined, undefined, async hub => { archived.push(hub.id) })
  const all = (name: string) => collectByClass(host, name)
  const toggle = () => all("ad-wb-archive-toggle")[0]
  refresh()
  assert.equal(toggle(), undefined)
  const old = await upsert_card(dir, { kind: "hub", code: "ad-old", title: "old", status: "archived" })
  refresh()
  assert.equal(toggle().textContent, "▸ 往期 1")
  clickNode(toggle())
  refresh()
  assert.equal(toggle().textContent, "▾ 往期 1")
  assert.equal(toggle().attributes.get("aria-expanded"), "true")
  clickNode(all("is-archived")[0])
  assert.deepEqual(opened, [old.id])
  clickNode(toggle())
  assert.equal(all("is-archived").length, 0)
  const tab = () => all("ad-wb-tab")[1]
  assert.equal(tab().textContent, "静默统筹")
  assert.equal(tab().children[0].textContent, "3")
  clickNode(tab())
  clickNode(all("ad-wb-project-select").find(n => n.find("ad-wb-project-name").textContent === "A")!)
  assert.equal(tab().children[0].textContent, "2")
  assert.equal(all("ad-wb-filter").length, 0)
  assert.equal(all("ad-wb-selection").length, 1)
  const [a, b] = all("ad-wb-hub-row")
  const clicks = new Set<EventListener>()
  Object.assign(a.ownerDocument, {
    addEventListener(type: string, fn: EventListener, capture: boolean) {
      if (type === "click" && capture) clicks.add(fn)
    },
    removeEventListener(type: string, fn: EventListener, capture: boolean) {
      if (type === "click" && capture) clicks.delete(fn)
    },
  })
  const row = Object.assign(a, { contains: (target: unknown) => target === a }) as unknown as HTMLElement
  for (const dismissal of ["Escape", "outside"]) {
    clickNode(a.find("ad-wb-hub-btn"))
    assert.equal(all("ad-wb-hub-confirm").length, 1)
    assert.equal(clicks.size, 1)
    if (dismissal === "Escape") row.onkeydown!({ key: "Escape", stopPropagation() {} } as KeyboardEvent)
    else for (const click of clicks) click({ target: b } as unknown as Event)
    assert.equal(all("ad-wb-hub-confirm").length, 0)
    assert.equal(row.onkeydown, null)
    assert.equal(clicks.size, 0)
  }
  clickNode(a.find("ad-wb-hub-btn"))
  const box = a.find("ad-wb-hub-confirm")
  assert.equal(box.textContent, "含 1 个子统筹")
  clickNode(box.children[1])
  assert.deepEqual(archived, [])
  clickNode(a.find("ad-wb-hub-btn"))
  clickNode(a.find("ad-wb-hub-confirm").find("is-danger"))
  clickNode(b.find("ad-wb-hub-btn"))
  assert.deepEqual(archived, [parent.id, child.id])
})

test("directory dots expose derived states and accessible labels", async t => {
  const dir = sandbox(t)
  initDataDir(dir)
  const root = await upsert_card(dir, { kind: "hub", code: "ad-a", title: "A" })
  for (const state of ["active", "idle", "archived"]) {
    const hub = await upsert_card(dir, { kind: "hub", parent: root.id, title: state,
      status: state === "archived" ? "archived" : "active" })
    if (state === "active") await upsert_card(dir, { parent: hub.id, title: "task" })
  }
  const host = new ViewNode()
  directory(host as unknown as HTMLElement, dir, root.id, () => {})()
  clickNode(host.find("ad-directory").find("ad-directory-head").find("ad-directory-filter"))
  const lines = host.find("ad-directory").findAll("ad-directory-line")
  assert.deepEqual(lines.map(line => {
    const dot = line.find("ad-directory-dot")
    return [(line.dataset as DOMStringMap).hubState, dot.title, dot.attributes.get("aria-label")]
  }), [["active", "活跃", "活跃"], ["idle", "静默", "静默"], ["archived", "已归档", "已归档"]])
})

test("review alone expands direct tasks and keeps archived hubs visible", () => {
  const review = directoryNode({ id: "rev", code: "ad-r.3", title: "Review", kind: "task", status: "review" })
  const doing = directoryNode({ id: "do", code: "ad-r.1", title: "Doing", kind: "task", status: "doing" })
  const hub = directoryNode({ id: "busy", code: "ad-r.2", title: "Busy", kind: "hub",
    status: "archived", counts: { ...directoryCounts(), review: 1 } })
  assert.deepEqual(visibleNodes([doing, hub, review]), [hub, review, doing])
  assert.deepEqual(directoryLabel(hub).badges, [{ key: "review", text: "待验收 1" }])
  const host = new ViewNode()
  directory(host as unknown as HTMLElement, "/data", "ad-r", () => {}, () => ({
    hub: { ...hub, id: "root", code: "ad-r", status: "active" }, children: [hub, review],
  }))()
  assert.equal(host.find("ad-directory").find("ad-directory-tasks").hidden, false)
})
