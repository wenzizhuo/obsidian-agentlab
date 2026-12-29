import { openLibrarian, scopeRefs } from "./librarian.js"
import { readFileSync } from "node:fs"
import { request } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { FileSystemAdapter, ItemView, MarkdownRenderChild, MarkdownView, Menu, Modal, Notice, Plugin,
  setIcon, type App, type MarkdownPostProcessorContext, type TFile, type WorkspaceLeaf } from "obsidian"
import { quotaCommand, readMachineConfig, toolHubScript } from "../core/config.js"
import { searchHistory, append_record, upsert_card, type CardStatus } from "../core/api.js"
import { CardCache } from "./cache.js"
import { button, copyButton, element, labels, statusSelect, taskStates, timeLabel, workbench } from "./workbench.js"
import { directory } from "./directory.js"
import { readQuotaCollapsed, renderQuotaFooter, writeQuotaCollapsed,
  type QuotaSnapshot, type QuotaViewState } from "./quota.js"
import { buildSidebarModel, readSidebarActiveOnly, renderSidebarBody, SIDEBAR_VIEW_TYPE,
  writeSidebarActiveOnly, type SidebarTarget } from "./sidebar.js"

import { cardFile, vaultRoot } from "./navigation.js"

type McpControl = { port?: number; token?: string; pid?: number }

function readMcpControl(): McpControl | null {
  const file = join(process.env.USERPROFILE || process.env.HOME || homedir(), ".agentdesk-mcp.json")
  try {
    return JSON.parse(readFileSync(file, "utf8")) as McpControl
  } catch {
    return null
  }
}

function isHealthy(body: string, expectedPid: number) {
  try {
    const parsed = JSON.parse(body) as { ok?: boolean; pid?: number }
    return parsed?.ok === true && parsed?.pid === expectedPid
  } catch {
    return false
  }
}

function httpJson(port: number, method: string, path: string, token: string, payload?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    const req = request({
      hostname: "127.0.0.1",
      port,
      path,
      method,
      headers: { Authorization: "Bearer " + token, Host: "127.0.0.1:" + port,
        ...(payload ? { "Content-Type": "application/json" } : {}) }
    }, res => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk: string) => { body += chunk })
      res.on("error", err => done(() => reject(err)))
      res.on("aborted", () => done(() => reject(new Error("本地 MCP 响应中断"))))
      res.on("end", () => done(() => resolve({ status: res.statusCode ?? 0, body })))
    })
    req.setTimeout(payload ? 45000 : 2000, () => req.destroy(new Error("本地 MCP 请求超时")))
    req.on("error", err => done(() => reject(err)))
    req.end(payload)
  })
}

async function copyCode(el: HTMLElement, code: string) {
  const doc = el.ownerDocument
  try {
    await doc.defaultView!.navigator.clipboard.writeText(code)
  } catch {
    const buffer = element(doc.body, "textarea", "ad-wb-copy-buffer")
    const focus = doc.activeElement as HTMLElement | null
    try {
      buffer.style.cssText = "position:fixed;left:-9999px;top:0"
      buffer.value = code
      buffer.select()
      if (!doc.execCommand("copy")) throw new Error("复制失败")
    } catch {
      new Notice("复制失败")
      return
    } finally {
      buffer.remove()
      focus?.focus({ preventScroll: true })
    }
  }
  new Notice("已复制 " + code, 1500)
  el.classList.add("is-copied")
  window.setTimeout(() => el.classList.remove("is-copied"), 1000)
}

class IdeaModal extends Modal {
  constructor(app: App, private save: (summary: string) => Promise<void>) { super(app) }

  onOpen() {
    this.modalEl.classList.add("ad-idea-modal")
    this.titleEl.textContent = "记想法"
    const input = element(this.contentEl, "textarea", "ad-idea-textarea")
    input.placeholder = "写下你的想法…"
    const error = element(this.contentEl, "div", "ad-idea-error")
    const actions = element(this.contentEl, "div", "ad-idea-actions")
    button(actions, "ad-idea-cancel", "取消", () => this.close())
    const submit = button(actions, "mod-cta ad-idea-submit", "保存", async () => {
      const summary = input.value.trim()
      if (!summary) { input.focus(); return }
      submit.disabled = true
      try {
        await this.save(summary)
        this.close()
      } catch (err) {
        error.textContent = String(err)
        submit.disabled = false
      }
    })
    input.focus()
  }
}

function mountHeaders(root: HTMLElement, cache: CardCache) {
  for (const bar of root.querySelectorAll<HTMLElement>(".ad-action-bar[data-card-id]:empty")) {
    const code = bar.dataset.cardCode
    if (code) {
      const copy = copyButton(bar, code, "ad-code")
      copy.textContent = code
      copy.title = "复制 " + code
    }
    const status = statusSelect(bar, bar.dataset.cardId!, bar.dataset.status as CardStatus)
    if (bar.dataset.cardKind === "hub") {
      status.setAttribute("aria-label", "统筹卡状态")
    } else {
      button(bar, "ad-idea-btn", "+ 记想法").dataset.cardId = bar.dataset.cardId
    }
    if (bar.dataset.updatedAt) timeLabel(bar, "ad-action-time", bar.dataset.updatedAt)
  }
  for (const bar of root.querySelectorAll<HTMLElement>('.ad-action-bar[data-card-kind="hub"][data-card-id]')) {
    const control = bar.querySelector<HTMLButtonElement>("button.ad-status-select")
    const id = bar.dataset.cardId!
    if (!control || !cache.getCard(id)) continue
    const info = cache.getHubHeaderInfo(id)
    Object.assign(bar.dataset, { status: info.status, hubState: info.hub_state,
      activeTasks: String(info.active_task_count), activeSubhubs: String(info.active_subhub_count) })
    control.dataset.status = info.status
    control.querySelector(".ad-status-select-label")!.textContent = labels[info.hub_state]
    const caret = control.querySelector(".ad-status-select-caret")!
    if (info.hub_state === "active") {
      control.setAttribute("aria-disabled", "true")
      control.title = "活跃统筹不可归档：仍有 " + info.active_task_count + " 个活跃任务"
      control.setAttribute("aria-label", control.title)
      if (!caret.querySelector("svg")) caret.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>'
    } else {
      control.removeAttribute("aria-disabled")
      control.removeAttribute("title")
      control.setAttribute("aria-label", "统筹卡状态 · " + labels[info.hub_state])
      caret.textContent = "▾"
    }
  }
}

function targetFromFile(file: TFile | null | undefined): SidebarTarget {
  if (!file) return { mode: "other" }
  if (file.path === "工作台.md") return { mode: "workbench" }
  const match = file.path.match(/^cards\/([a-z0-9]{8})\.md$/)
  if (match) return { mode: "card", cardId: match[1] }
  return { mode: "other" }
}

class AgentDeskSidebarView extends ItemView {
  private scrollEl!: HTMLElement
  private footerEl!: HTMLElement

  constructor(leaf: WorkspaceLeaf, private plugin: AgentDesk) {
    super(leaf)
  }

  getViewType() { return SIDEBAR_VIEW_TYPE }
  getDisplayText() { return "AgentDesk" }
  getIcon() { return "layout-list" }

  async onOpen() {
    this.contentEl.empty()
    this.contentEl.classList.add("ad-sidebar-content")
    const root = element(this.contentEl, "div", "ad-sidebar")
    this.scrollEl = element(root, "div", "ad-sidebar-scroll")
    if (this.plugin.quotaEnabled) this.footerEl = element(root, "div", "ad-sidebar-footer")
    this.render()
    this.plugin.ensureQuotaLoaded()
  }

  async onClose() {
    this.contentEl.classList.remove("ad-sidebar-content")
    this.contentEl.empty()
  }

  renderQuota() {
    if (!this.footerEl) return
    renderQuotaFooter(this.footerEl, this.plugin.getQuotaState(), {
      onToggleCollapse: () => this.plugin.toggleQuotaCollapsed(),
      onRefresh: () => { void this.plugin.refreshQuota(true) },
    })
  }

  render() {
    if (!this.scrollEl) return
    const model = buildSidebarModel(this.plugin.getCards(), this.plugin.getSidebarTarget(),
      { activeOnly: this.plugin.getSidebarActiveOnly() })
    renderSidebarBody(this.scrollEl, model, {
      openWorkbench: () => { void this.plugin.openWorkbench() },
      openSearch: () => this.plugin.openSearch(),
      openCard: id => { void this.plugin.openCard(id) },
      onToggleActiveOnly: () => this.plugin.toggleSidebarActiveOnly(),
    })
    this.renderQuota()
  }
}

export default class AgentDesk extends Plugin {
  private dir = ""
  private cache!: CardCache
  private blocks = new Set<() => void>()
  private timer = 0
  private dirty = false
  private mcpRestarting: Promise<void> | null = null
  private lastMainTarget: SidebarTarget = { mode: "other" }
  private sidebarActiveOnly = false
  readonly quotaEnabled = !!quotaCommand()
  private quotaState: QuotaViewState = { snapshot: null, collapsed: false, offline: false }
  private quotaLastFetchAt = 0
  private quotaInFlight: Promise<void> | null = null
  private quotaPollTimer = 0
  private quotaPollAttempt = 0
  private quotaReqGen = 0
  private unloaded = false

  getCards() { return this.cache.getCards() }
  getSidebarTarget() { return this.lastMainTarget }
  getSidebarActiveOnly() { return this.sidebarActiveOnly }
  getQuotaState() { return this.quotaState }

  toggleSidebarActiveOnly() {
    this.sidebarActiveOnly = !this.sidebarActiveOnly
    writeSidebarActiveOnly(window.localStorage, this.sidebarActiveOnly)
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE)) {
      if (leaf.view instanceof AgentDeskSidebarView) leaf.view.render()
    }
  }

  private renderQuotaViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE)) {
      if (leaf.view instanceof AgentDeskSidebarView) leaf.view.renderQuota()
    }
  }

  toggleQuotaCollapsed() {
    const collapsed = !this.quotaState.collapsed
    this.quotaState = { ...this.quotaState, collapsed }
    writeQuotaCollapsed(window.localStorage, collapsed)
    this.renderQuotaViews()
  }

  ensureQuotaLoaded() {
    if (!this.quotaState.snapshot || Date.now() - this.quotaLastFetchAt > 120_000) {
      void this.refreshQuota(false)
    }
  }

  private scheduleQuotaPoll() {
    window.clearTimeout(this.quotaPollTimer)
    if (this.unloaded || this.quotaPollAttempt >= 12) return
    this.quotaPollAttempt++
    this.quotaPollTimer = window.setTimeout(() => {
      if (!this.unloaded) void this.refreshQuota(false, true)
    }, 1500)
  }

  async refreshQuota(force = false, fromPoll = false): Promise<void> {
    if (!this.quotaEnabled) return
    if (this.unloaded) return
    if (this.quotaInFlight && !force) return this.quotaInFlight
    const gen = ++this.quotaReqGen
    if (force) {
      this.quotaPollAttempt = 0
      window.clearTimeout(this.quotaPollTimer)
      const prev = this.quotaState.snapshot
      this.quotaState = {
        ...this.quotaState,
        offline: false,
        snapshot: prev
          ? { ...prev, refreshing: true }
          : { status: "loading", refreshing: true, stale: true, checked_at: null, cached_at: null, error: null, pools: [] },
      }
      this.renderQuotaViews()
    }
    if (!fromPoll && !force) this.quotaPollAttempt = 0

    const run = (async () => {
      const ctrl = readMcpControl()
      if (!ctrl?.port || !ctrl.token) {
        if (this.unloaded || gen !== this.quotaReqGen) return
        const prev = this.quotaState.snapshot
        this.quotaState = {
          ...this.quotaState,
          offline: true,
          snapshot: prev ? { ...prev, refreshing: false, stale: true } : null,
        }
        window.clearTimeout(this.quotaPollTimer)
        return
      }
      try {
        const res = await httpJson(ctrl.port, "GET", force ? "/admin/quota?force=1" : "/admin/quota", ctrl.token)
        if (this.unloaded || gen !== this.quotaReqGen) return
        if (res.status !== 200) throw new Error("HTTP " + res.status)
        const parsed = JSON.parse(res.body) as QuotaSnapshot
        this.quotaLastFetchAt = Date.now()
        if (parsed.refreshing && this.quotaPollAttempt >= 12) {
          this.quotaState = { ...this.quotaState, snapshot: { ...parsed, refreshing: false, stale: true }, offline: false }
          window.clearTimeout(this.quotaPollTimer)
        } else if (parsed.refreshing) {
          this.quotaState = { ...this.quotaState, snapshot: parsed, offline: false }
          this.scheduleQuotaPoll()
        } else {
          this.quotaState = { ...this.quotaState, snapshot: parsed, offline: false }
          this.quotaPollAttempt = 0
          window.clearTimeout(this.quotaPollTimer)
        }
      } catch {
        if (this.unloaded || gen !== this.quotaReqGen) return
        // Preserve previous cached pools and timestamp when MCP is unreachable or times out.
        const prev = this.quotaState.snapshot
        this.quotaState = {
          ...this.quotaState,
          offline: true,
          snapshot: prev ? { ...prev, refreshing: false, stale: true } : null,
        }
        window.clearTimeout(this.quotaPollTimer)
      }
    })()

    this.quotaInFlight = run
    try {
      await run
    } finally {
      if (this.quotaInFlight === run) this.quotaInFlight = null
      if (!this.unloaded && gen === this.quotaReqGen) this.renderQuotaViews()
    }
  }

  private mainLeaf() {
    const { workspace } = this.app
    const recent = workspace.getMostRecentLeaf()
    if (recent && recent.getRoot() === workspace.rootSplit) return recent
    return workspace.getLeaf(false)
  }

  openSearch() {
    const target = this.getSidebarTarget()
    const refs = scopeRefs(this.getCards(), target.mode === "card" ? target.cardId : undefined)
    openLibrarian(Modal, this.app, this.dir, refs, async input => {
      if (input.bm25_only || !toolHubScript()) return searchHistory(this.dir, input)
      const ctrl = readMcpControl()
      if (!ctrl?.port || !ctrl.token) throw new Error("未找到控制文件")
      const res = await httpJson(ctrl.port, "POST", "/admin/librarian/search", ctrl.token, JSON.stringify(input))
      if (res.status !== 200) throw new Error("HTTP " + res.status)
      return JSON.parse(res.body)
    }, id => { void this.openCard(id) }, text => { new Notice(text) })
  }

  async openCard(id: string) {
    try {
      const file = cardFile(this.app.vault, id)
      await this.mainLeaf().openFile(file, { state: { mode: "preview" } })
    } catch (err) {
      new Notice(String(err))
    }
  }

  async openWorkbench() {
    const file = this.app.vault.getFileByPath("工作台.md")
    if (!file) {
      new Notice("未找到工作台.md，请先运行 desk rebuild")
      return
    }
    await this.mainLeaf().openFile(file, { state: { mode: "preview" } })
  }

  private async ensureSidebarLeaf(reveal = false) {
    const { workspace } = this.app
    let leaf = workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE)[0]
    if (!leaf) {
      const left = workspace.getLeftLeaf(false)
      if (!left) return
      await left.setViewState({ type: SIDEBAR_VIEW_TYPE, active: true })
      leaf = left
    }
    if (reveal) workspace.revealLeaf(leaf)
  }

  private schedule(refresh = false) {
    if (this.unloaded) return
    this.dirty ||= refresh
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => {
      if (this.unloaded) return
      if (this.dirty) for (const render of this.blocks) render()
      this.dirty = false
      this.syncViews()
    }, 120)
  }

  private syncViews() {
    const { workspace, metadataCache } = this.app
    for (const leaf of workspace.getLeavesOfType("markdown")) {
      const view = leaf.view
      if (!(view instanceof MarkdownView)) continue
      mountHeaders(view.containerEl, this.cache)
      const file = view.file
      if (!file || !/^cards\/[^/]+\.md$/.test(file.path)) continue
      const fm = metadataCache.getFileCache(file)?.frontmatter
      const titleEl = (leaf as typeof leaf & { tabHeaderInnerTitleEl?: HTMLElement }).tabHeaderInnerTitleEl
        ?? (view as MarkdownView & { titleEl?: HTMLElement }).titleEl
      if (!titleEl) continue
      try {
        const meta = fm?.code && (fm.title || fm.aliases?.[1])
          ? { code: fm.code, title: fm.title || fm.aliases[1] }
          : this.cache.getHeaderMeta(file.basename)
        const title = meta.code + " " + meta.title
        if (titleEl.textContent !== title) titleEl.textContent = title
      } catch { /* File may have been removed while the leaf was open. */ }
    }
    for (const leaf of workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE)) {
      if (leaf.view instanceof AgentDeskSidebarView) leaf.view.render()
    }
  }

  private mount(host: HTMLElement, ctx: MarkdownPostProcessorContext, draw: () => void) {
    const child = new MarkdownRenderChild(host)
    const render = () => {
      try { draw() } catch (err) { host.textContent = String(err) }
    }
    this.blocks.add(render)
    child.register(() => this.blocks.delete(render))
    ctx.addChild(child)
    render()
  }

  private restartLocalMcp() {
    if (this.mcpRestarting) return this.mcpRestarting
    const run = (async () => {
      const current = readMcpControl()
      if (!current?.port || !current.token) {
        new Notice("未找到本地 MCP 控制文件，请先启动本地 MCP 服务", 4000)
        return
      }
      try {
        const res = await httpJson(current.port, "POST", "/admin/restart", current.token)
        if (res.status !== 200) {
          new Notice("重启请求失败: " + res.status, 4000)
          return
        }
        const deadline = Date.now() + 8000
        while (Date.now() < deadline && !this.unloaded) {
          await new Promise<void>(done => window.setTimeout(done, 300))
          if (this.unloaded) return
          const next = readMcpControl()
          if (!next?.token || !next.pid || next.pid === current.pid) continue
          try {
            const health = await httpJson(next.port ?? current.port, "GET", "/admin/health", next.token)
            if (this.unloaded) return
            if (health.status === 200 && isHealthy(health.body, next.pid)) {
              new Notice("本地 MCP 服务已重启 (PID " + next.pid + ")", 3000)
              return
            }
          } catch { /* Server may still be starting; continue polling until deadline. */ }
        }
      } catch {
        if (!this.unloaded) new Notice("本地 MCP 重启超时或失败，请检查服务是否配置了自动重启", 4000)
        return
      }
      if (!this.unloaded) new Notice("本地 MCP 重启超时或失败，请检查服务是否配置了自动重启", 4000)
    })()
    this.mcpRestarting = run.finally(() => {
      this.mcpRestarting = null
      if (!this.unloaded) {
        this.schedule(true)
        void this.refreshQuota(false)
      }
    })
    return this.mcpRestarting
  }

  private async changeStatus(control: HTMLButtonElement, status: CardStatus) {
    const ref = control.dataset.cardId!
    control.disabled = true
    try {
      await upsert_card(this.dir, { ref, status })
      control.dataset.status = status
      const bar = control.closest<HTMLElement>(".ad-action-bar")
      if (bar) bar.dataset.status = status
      const label = control.querySelector(".ad-status-select-label")
      if (label) label.textContent = labels[status]
    } catch (err) {
      new Notice(String(err))
    } finally {
      control.disabled = false
      this.cache.invalidate()
      this.schedule(true)
    }
  }

  onload() {
    const { workspace, vault, metadataCache } = this.app
    try {
      if (!(vault.adapter instanceof FileSystemAdapter)) throw new Error("AgentDesk 需要本地文件库")
      this.dir = vaultRoot(vault.adapter.getBasePath())
      this.cache = new CardCache(this.dir)
      this.sidebarActiveOnly = readSidebarActiveOnly(window.localStorage)
      const hidden = readMachineConfig().quotaHiddenPools
      this.quotaState = { snapshot: null, collapsed: readQuotaCollapsed(window.localStorage), offline: false,
        hiddenPools: Array.isArray(hidden) ? hidden.filter(id => typeof id === "string") : [] }
    } catch (err) {
      new Notice(String(err), 12000)
      return
    }
    const open = (id: string) => { void this.openCard(id) }
    this.addCommand({ id: "open-librarian", name: "图书管理员：检索历史证据", callback: () => this.openSearch() })
    this.registerView(SIDEBAR_VIEW_TYPE, leaf => new AgentDeskSidebarView(leaf, this))
    this.addRibbonIcon("layout-list", "打开 AgentDesk 侧栏", () => { void this.ensureSidebarLeaf(true) })
    this.addCommand({
      id: "open-sidebar",
      name: "打开 AgentDesk 侧栏",
      callback: () => { void this.ensureSidebarLeaf(true) },
    })
    this.registerMarkdownCodeBlockProcessor("ad-workbench", (_, host, ctx) => {
      this.mount(host, ctx, workbench(host, this.dir, open, setIcon, () => this.restartLocalMcp(),
        () => this.mcpRestarting !== null, () => this.cache.getWorkbenchData(), async hub => {
          try {
            await upsert_card(this.dir, { ref: hub.id, status: "archived" })
          } catch (err) {
            new Notice(String(err))
          } finally {
            this.cache.invalidate()
            this.schedule(true)
          }
        }))
    })
    this.registerMarkdownCodeBlockProcessor("ad-directory", (source, host, ctx) => {
      const file = vault.getFileByPath(ctx.sourcePath) ?? workspace.getActiveFile()
      const fm = file && metadataCache.getFileCache(file)?.frontmatter
      const ref = source.trim() || fm?.id || fm?.code || file?.basename
      if (ref) this.mount(host, ctx, directory(host, this.dir, ref, open, r => this.cache.getDirectoryData(r)))
      else host.textContent = "缺少统筹卡编号"
    })
    this.registerMarkdownPostProcessor(root => mountHeaders(root, this.cache))
    const container = workspace.containerEl
    this.registerDomEvent(container, "click", event => {
      const control = (event.target as Element).closest<HTMLElement>(
        ".ad-copy-code[data-code], .ad-idea-btn[data-card-id], button.ad-status-select[data-card-id]")
      if (!control) return
      event.preventDefault()
      event.stopPropagation()
      const ref = control.dataset.cardId!
      if (control.dataset.code) void copyCode(control, control.dataset.code)
      else if (control.classList.contains("ad-idea-btn")) {
        new IdeaModal(this.app, async summary => {
          await append_record(this.dir, { ref, actor: { env: "human" }, summary })
          this.cache.invalidate()
          this.schedule(true)
        }).open()
      } else if (control.classList.contains("ad-status-select")) {
        if (control.getAttribute("aria-disabled") === "true") return
        const bar = control.closest<HTMLElement>(".ad-action-bar")
        const count = Number(bar?.dataset.activeSubhubs)
        const current = control.dataset.status
        const menu = new Menu()
        const states = current === "active" || current === "archived" ? ["active", "archived"] as const : taskStates
        for (const state of states) {
          menu.addItem(item => {
            let title = labels[state]
            if (state === "active") title = current === "archived" ? "恢复" : labels[bar?.dataset.hubState === "idle" ? "idle" : "active"]
            if (state === "archived" && current !== "archived") title = count > 0 ? "归档（含 " + count + " 个子统筹）" : "归档"
            item.setTitle(title).setChecked(state === current)
              .onClick(() => { void this.changeStatus(control as HTMLButtonElement, state) })
          })
        }
        const rect = control.getBoundingClientRect()
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 })
      }
    }, true)
    const sync = () => this.schedule()
    const syncLeaf = (leaf: WorkspaceLeaf | null) => {
      if (leaf && leaf.getRoot() === workspace.rootSplit && leaf.view instanceof MarkdownView) {
        this.lastMainTarget = targetFromFile(leaf.view.file)
      }
      this.schedule()
    }
    const syncFile = (file: TFile | null) => {
      const activeMd = workspace.getActiveViewOfType(MarkdownView)
      if (file && activeMd && activeMd.leaf.getRoot() === workspace.rootSplit && activeMd.file === file) {
        this.lastMainTarget = targetFromFile(file)
      }
      this.schedule()
    }
    const initialMd = workspace.getActiveViewOfType(MarkdownView)
    this.lastMainTarget = targetFromFile(
      initialMd && initialMd.leaf.getRoot() === workspace.rootSplit ? initialMd.file : workspace.getActiveFile())
    this.registerEvent(workspace.on("layout-change", sync))
    this.registerEvent(workspace.on("active-leaf-change", syncLeaf))
    this.registerEvent(workspace.on("file-open", syncFile))
    this.registerEvent(workspace.on("editor-change", sync))
    this.registerEvent(metadataCache.on("changed", sync))
    const changed = (file: { path: string }) => {
      if (/^(?:cards\/[^/]+\.md|\.desk\/cards\/[^/]+\.json)$/.test(file.path)) {
        this.cache.invalidate()
        this.schedule(true)
      }
    }
    this.registerEvent(vault.on("modify", changed))
    this.registerEvent(vault.on("create", changed))
    this.registerEvent(vault.on("delete", changed))
    this.registerEvent(vault.on("rename", (file, path) => { changed(file); changed({ path }) }))
    this.registerDomEvent(window, "focus", () => {
      this.cache.invalidate()
      this.schedule(true)
      if (Date.now() - this.quotaLastFetchAt > 120_000) void this.refreshQuota(false)
    })
    workspace.onLayoutReady(() => { void this.ensureSidebarLeaf() })
    // Live Preview can materialize HTML widgets after the editor event.
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && (node.matches(".ad-action-bar,.ad-header") ||
          node.querySelector(".ad-action-bar,.ad-header"))) { sync(); return }
      }
    })
    observer.observe(container, { childList: true, subtree: true })
    this.register(() => {
      this.unloaded = true
      observer.disconnect()
      window.clearTimeout(this.timer)
      window.clearTimeout(this.quotaPollTimer)
      this.blocks.clear()
    })
    sync()
  }
}
