import test from "node:test"
import assert from "node:assert/strict"
import {
  QUOTA_COLLAPSED_KEY, readQuotaCollapsed, renderQuotaFooter, writeQuotaCollapsed,
  type QuotaPool, type QuotaSnapshot, type QuotaViewState,
} from "../../src/plugin/quota.js"
import { formatRelativeTime } from "../../src/plugin/workbench.js"

class QuotaNode {
  children: QuotaNode[] = []
  className = ""
  title = ""
  private text = ""
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join("") }
  set textContent(value: string) { this.text = value; this.children = [] }
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  hidden = false
  disabled = false
  type = ""
  onclick: (() => void) | null = null
  ownerDocument = { createElement: () => new QuotaNode() }
  append(child: QuotaNode) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  find(name: string): QuotaNode {
    const found = this.findAll(name)[0]
    assert.ok(found, "missing ." + name)
    return found
  }
  findAll(name: string): QuotaNode[] {
    const out: QuotaNode[] = []
    const walk = (node: QuotaNode) => {
      for (const child of node.children) {
        if (child.className.split(" ").includes(name)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
}

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    data,
  }
}

function makePool(id: string, provider: string, overrides: Partial<QuotaPool> = {}): QuotaPool {
  return { id, provider, source: provider, status: "ok", level: "ok", ...overrides }
}

function makeSnapshot(pools: QuotaPool[], overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    status: "ready", refreshing: false, stale: false,
    checked_at: null, cached_at: null, error: null, pools, ...overrides,
  }
}

function render(state: QuotaViewState, callbacks = { onToggleCollapse: () => {}, onRefresh: () => {} }) {
  const host = new QuotaNode()
  renderQuotaFooter(host as unknown as HTMLElement, state, callbacks)
  return host.find("ad-quota")
}

test("quota collapse preference defaults to expanded and persists true/false", () => {
  assert.equal(QUOTA_COLLAPSED_KEY, "agentdesk:quota-collapsed")
  assert.equal(readQuotaCollapsed(), false)
  assert.equal(readQuotaCollapsed(null), false)
  const storage = memoryStorage()
  assert.equal(readQuotaCollapsed(storage), false)
  writeQuotaCollapsed(storage, true)
  assert.equal(storage.getItem(QUOTA_COLLAPSED_KEY), "true")
  assert.equal(readQuotaCollapsed(storage), true)
  writeQuotaCollapsed(storage, false)
  assert.equal(storage.getItem(QUOTA_COLLAPSED_KEY), "false")
  assert.equal(readQuotaCollapsed(storage), false)
  assert.equal(readQuotaCollapsed({ getItem: () => "other" }), false)
  writeQuotaCollapsed(null, true)
  writeQuotaCollapsed(undefined, true)
})

test("quota footer renders all provider shapes, missing displays, errors and soon reset", () => {
  const pools: QuotaPool[] = [
    makePool("demo-fast", "demo", {
      source: "demo-fast", level: "ok",
      display: { label: "Gemini Pro", primary: "84%", secondary: "5h", detail: "5 小时窗口 · 剩余 84%" },
    }),
    makePool("demo-pro", "demo", {
      source: "demo-pro", level: "low", status: "ok",
      display: { label: "Demo Pro", primary: "18%", secondary: "5h", detail: "5 小时窗口 · 剩余 18%" },
    }),
    makePool("codex", "openai", {
      source: "codex", level: "ok",
      display: { label: "Codex", primary: "71%", secondary: "week", detail: "周窗口 · 71%" },
    }),
    makePool("minimax", "minimax", {
      source: "minimax", kind: "weekly", level: "ok",
      display: { label: "MiniMax 周", primary: "67%", secondary: "周", detail: "仅周额度 · 剩余 67%" },
    }),
    makePool("example-cn", "example", {
      source: "example-cn", level: "critical",
      display: { label: "Example Local", primary: "4%", secondary: "5h", detail: "5 小时窗口 · 余量告急" },
    }),
    makePool("deepseek", "deepseek", {
      source: "deepseek", level: "exhausted",
      display: { label: "DeepSeek", primary: "0%", secondary: "day", detail: "今日额度已用尽" },
    }),
    makePool("quota-401", "unknown-provider", {
      source: "unknown", status: "error", level: "unknown", error: "HTTP 401",
    }),
    makePool("soon-pool", "example", {
      source: "example-cn", level: "ok", soon_reset: true,
      display: { label: "即将重置", primary: "9%", secondary: "5h", detail: "即将重置 · 剩余 9%" },
    }),
    makePool("fallback-ok", "other", { source: "other", status: "ok", level: "ok" }),
  ]
  const root = render({ snapshot: makeSnapshot(pools), collapsed: false })
  const rows = root.findAll("ad-quota-row")
  assert.equal(rows.length, pools.length)
  assert.deepEqual(rows.map(row => row.find("ad-quota-label").textContent), [
    "Gemini Pro", "Demo Pro", "Codex", "MiniMax 周", "Example Local",
    "DeepSeek", "quota-401", "即将重置", "fallback-ok",
  ])
  assert.deepEqual(rows.map(row => row.find("ad-quota-value").textContent), [
    "84%", "18%", "71%", "67%", "4%", "0%", "未知", "9%", "-",
  ])
  assert.deepEqual(rows.map(row => row.dataset.level), [
    "ok", "low", "ok", "ok", "critical", "exhausted", "unknown", "ok", "ok",
  ])
  assert.deepEqual(rows.map(row => row.dataset.soonReset), [
    "false", "false", "false", "false", "false", "false", "false", "true", "false",
  ])
  for (const row of rows) {
    assert.equal(row.children[0].className, "ad-status-dot")
    assert.deepEqual(row.children.map(child => child.className), row.dataset.soonReset === "true"
      ? ["ad-status-dot", "ad-quota-label", "ad-quota-soon", "ad-quota-value"]
      : ["ad-status-dot", "ad-quota-label", "ad-quota-value"])
  }
  assert.equal(rows[6].title, "quota-401" + String.fromCharCode(10) + "HTTP 401")
  assert.equal(rows[7].find("ad-quota-soon").textContent, "↻")
  assert.equal(rows[7].find("ad-quota-soon").title, "即将重置")
  assert.equal(rows[0].title, "5 小时窗口 · 剩余 84%")
})

test("quota footer hides body when collapsed and wires toggle and refresh callbacks", () => {
  let toggles = 0
  let refreshes = 0
  const callbacks = { onToggleCollapse: () => { toggles++ }, onRefresh: () => { refreshes++ } }
  const pool = makePool("codex", "openai", {
    source: "codex", display: { label: "Codex", primary: "50%", secondary: "5h", detail: "detail" },
  })
  const collapsed = render({ snapshot: makeSnapshot([pool]), collapsed: true }, callbacks)
  assert.equal(collapsed.find("ad-quota-list").hidden, true)
  assert.equal(collapsed.find("ad-quota-toggle").textContent, "▸ 额度")
  assert.equal(collapsed.find("ad-quota-toggle").attributes.get("aria-expanded"), "false")
  collapsed.find("ad-quota-toggle").onclick?.()
  assert.equal(toggles, 1)
  const refresh = collapsed.find("ad-quota-refresh")
  assert.equal(refresh.textContent, "↻")
  assert.equal(refresh.title, "刷新多端额度")
  assert.equal(refresh.attributes.get("aria-label"), "刷新多端额度")
  assert.equal(refresh.disabled, false)
  refresh.onclick?.()
  assert.equal(refreshes, 1)

  const expanded = render({ snapshot: makeSnapshot([pool]), collapsed: false }, callbacks)
  assert.equal(expanded.find("ad-quota-list").hidden, false)
  assert.equal(expanded.find("ad-quota-toggle").textContent, "▾ 额度")
  assert.equal(expanded.find("ad-quota-toggle").attributes.get("aria-expanded"), "true")
  expanded.find("ad-quota-toggle").onclick?.()
  assert.equal(toggles, 2)
})

test("quota footer shows loading states and disables refresh while refreshing", () => {
  const loading = render({ snapshot: makeSnapshot([], { status: "loading" }), collapsed: false })
  assert.equal(loading.find("ad-quota-empty").textContent, "查询额度中…")
  assert.equal(loading.find("ad-quota-status").textContent, "")
  assert.equal(loading.find("ad-quota-refresh").disabled, false)

  const refreshing = render({
    snapshot: makeSnapshot([], { status: "ready", refreshing: true,
      checked_at: "2026-01-01T00:00:00.000Z" }),
    collapsed: false,
  })
  assert.equal(refreshing.find("ad-quota-empty").textContent, "查询额度中…")
  assert.equal(refreshing.find("ad-quota-status").textContent, "刷新中…")
  assert.equal(refreshing.find("ad-quota-refresh").disabled, true)

  const readyEmpty = render({ snapshot: makeSnapshot([]), collapsed: false })
  assert.equal(readyEmpty.find("ad-quota-empty").textContent, "暂无额度数据")

  const noSnapshot = render({ snapshot: null, collapsed: false })
  assert.equal(noSnapshot.find("ad-quota-empty").textContent, "暂无额度数据")
  assert.equal(noSnapshot.find("ad-quota-status").textContent, "")
})

test("quota footer reports offline without cache", () => {
  const root = render({ snapshot: null, collapsed: false, offline: true })
  assert.equal(root.find("ad-quota-status").textContent, "离线")
  assert.equal(root.find("ad-quota-empty").textContent, "本地 MCP 未连接")
  const cachedNoTime = render({
    snapshot: makeSnapshot([makePool("codex", "openai", {
      source: "codex", display: { label: "Codex", primary: "10%", secondary: "5h", detail: "cached" },
    })]),
    collapsed: false,
    offline: true,
  })
  assert.equal(cachedNoTime.find("ad-quota-status").textContent, "缓存")
  assert.equal(cachedNoTime.findAll("ad-quota-row").length, 1)
})

test("quota footer preserves cached pools and timestamp when offline or stale", () => {
  const cachedAt = new Date(Date.now() - 3600000).toISOString()
  const relative = formatRelativeTime(cachedAt)
  const pools = [
    makePool("minimax", "minimax", {
      source: "minimax", kind: "weekly", level: "low",
      display: { label: "MiniMax 周", primary: "33%", secondary: "周", detail: "周额度 · 33%" },
      error: "timeout",
    }),
    makePool("deepseek", "deepseek", {
      source: "deepseek", level: "ok",
      display: { label: "DeepSeek", primary: "80%", secondary: "5h", detail: "detail already has timeout" },
      error: "timeout",
    }),
  ]
  const offline = render({
    snapshot: makeSnapshot(pools, { stale: true, cached_at: cachedAt, checked_at: null }),
    collapsed: false,
    offline: true,
  })
  assert.equal(offline.find("ad-quota-status").textContent, "缓存 · 1h")
  const rows = offline.findAll("ad-quota-row")
  assert.equal(rows.length, 2)
  assert.equal(rows[0].find("ad-quota-label").textContent, "MiniMax 周")
  assert.equal(rows[0].find("ad-quota-value").textContent, "33%")
  assert.equal(rows[0].title, "周额度 · 33%" + String.fromCharCode(10) + "timeout" +
    String.fromCharCode(10) + "缓存于 " + relative.full)
  assert.equal(rows[1].title, "detail already has timeout" + String.fromCharCode(10) +
    "缓存于 " + relative.full)
})

test("quota footer prefers checked_at for status and omits cache title when fresh", () => {
  const checkedAt = new Date(Date.now() - 120000).toISOString()
  const cachedAt = new Date(Date.now() - 3600000).toISOString()
  const pool = makePool("demo-fast", "demo", {
    source: "demo-fast", display: { label: "Gemini", primary: "90%", secondary: "5h", detail: "ok" },
  })
  const root = render({
    snapshot: makeSnapshot([pool], { checked_at: checkedAt, cached_at: cachedAt, stale: false }),
    collapsed: false,
  })
  assert.equal(root.find("ad-quota-status").textContent, "2m")
  assert.equal(root.find("ad-quota-row").title, "ok")
  const cachedOnly = render({
    snapshot: makeSnapshot([pool], { checked_at: null, cached_at: cachedAt, stale: false }),
    collapsed: false,
  })
  assert.equal(cachedOnly.find("ad-quota-status").textContent, "1h")
})

test("quota values use separate probe levels without changing pool priority or reset hints", () => {
  const pools = [
    makePool("dual", "mock", { level: "critical", "5h_level": "critical", weekly_level: "ok", soon_reset: true,
      display: { label: "Dual", primary: "10% · 周85%", secondary: "", detail: "detail" } }),
    makePool("weekly", "mock", { level: "low", "5h_level": "exhausted", weekly_level: "low",
      display: { label: "Weekly", primary: "0% · 周23%", secondary: "", detail: "" } }),
    makePool("points", "mock", { level: "ok", display: { label: "Points", primary: "450 积分", secondary: "", detail: "" } }),
  ]
  const rows = render({ snapshot: makeSnapshot(pools), collapsed: false }).findAll("ad-quota-row")
  assert.deepEqual(rows.map(r => r.dataset.level), ["critical", "low", "ok"])
  assert.deepEqual(rows.map(r => r.findAll("ad-quota-window").map(w => w.dataset.level)),
    [["critical", "ok"], ["exhausted", "low"], []])
  assert.equal(rows[0].find("ad-quota-value").children.map(c => c.textContent).join(""), "10% · 周85%")
  assert.equal(rows[0].find("ad-quota-soon").textContent, "↻")
  assert.equal(rows[2].find("ad-quota-value").textContent, "450 积分")
})

test("quota units stay separate from amounts in mixed and single values", () => {
  const values = ["100% · 周9%", "周0%", "450 积分", "¥1.25"]
  const pools = values.map((primary, i) => makePool(String(i), "mock", {
    level: "critical", "5h_level": "ok", weekly_level: "critical",
    display: { label: "Mock", primary, secondary: "", detail: "" },
  }))
  const rows = render({ snapshot: makeSnapshot(pools), collapsed: false }).findAll("ad-quota-value")
  assert.deepEqual(rows.map(row => row.textContent), values)
  assert.deepEqual(rows.map(row => row.find("ad-quota-unit").textContent), ["周", "周", "积分", "¥"])
  assert.deepEqual(rows[0].findAll("ad-quota-window").map(w => w.dataset.level), ["ok", "critical"])
  assert.equal(rows[0].find("ad-quota-separator").textContent, " · ")
})

test("sidebar hides only configured pools without mutating the snapshot", () => {
  const globalPool = makePool("example-global", "example", { level: "unknown" })
  const cn = makePool("example-cn", "example")
  const snapshot = makeSnapshot([globalPool, cn])
  assert.equal(render({ snapshot, collapsed: false }).findAll("ad-quota-label").length, 2)
  const root = render({ snapshot, collapsed: false, hiddenPools: [globalPool.id] })
  assert.deepEqual(root.findAll("ad-quota-label").map(node => node.textContent), ["example-cn"])
  assert.equal(snapshot.pools.length, 2)
  const offline = render({ snapshot: makeSnapshot([globalPool]), hiddenPools: [globalPool.id], collapsed: false, offline: true })
  assert.equal(offline.find("ad-quota-status").textContent, "离线")
  assert.equal(offline.find("ad-quota-empty").textContent, "本地 MCP 未连接")
})
