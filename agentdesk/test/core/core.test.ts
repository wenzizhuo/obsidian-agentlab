import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { append_record, context_io, getCardHeaderMeta, getHubHeaderInfo, getDirectoryData, getWorkbenchData,
  initDataDir, overview, read_card, rebuildVault, reprefixHub, upsert_card } from "../../src/core/api.js"
import { readMachineConfig, resolveDataDir, writeMachineConfig } from "../../src/core/config.js"
import { formatActor, formatShortList, goalExcerpt } from "../../src/core/render.js"
import { deriveHubState, loadCards, saveCard, writeFileAtomic } from "../../src/core/store.js"

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, "fixture-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function fixture(t: TestContext) {
  const dir = sandbox(t)
  await initDataDir(dir)
  const root = await upsert_card(dir, { kind: "hub", code: "ad-ux", title: "项目",
    workspace: join(dir, "project"), goal: "根目标", ai_brief: "private brief" })
  const hub = await upsert_card(dir, { kind: "hub", parent: root.code, title: "小组" })
  const task = await upsert_card(dir, { parent: hub.id, title: "实验", goal: "公开目标" })
  const md = (id: string) => readFileSync(join(dir, "vault/cards", id + ".md"), "utf8")
  return { dir, root, hub, task, md }
}

test("home priority and private machine configuration merge", async t => {
  const dir = sandbox(t)
  const keys = ["HOME", "USERPROFILE", "AGENTDESK_HOME"]
  const saved = keys.map(k => process.env[k])
  t.after(() => keys.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k]
    else process.env[k] = saved[i]
  }))
  process.env.HOME = process.env.USERPROFILE = dir
  delete process.env.AGENTDESK_HOME
  assert.throws(() => resolveDataDir(), /AGENTDESK_HOME/)
  const extra = { oauth: { key: "secret" }, mcpToken: "token", future: 1 }
  writeMachineConfig(extra)
  const data = join(dir, "data")
  await initDataDir(data, { setDefault: true })
  assert.deepEqual(readMachineConfig(), { ...extra, dataDir: data })
  assert.equal(resolveDataDir(), data)
  process.env.AGENTDESK_HOME = dir
  assert.equal(resolveDataDir(), dir)
  assert.equal(resolveDataDir(data), data)
  assert.equal(existsSync(join(data, ".desk", ".agentdesk.json")), false)
})

test("natural numbering, stable files, root validation, reparent and cycle rejection", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  assert.match(task.id, /^[a-z0-9]{8}$/)
  for (let i = 2; i <= 10; i++) {
    const child = await upsert_card(dir, { title: String(i), parent: hub.code })
    assert.equal(child.code, hub.code + "." + i)
  }
  const directory = getDirectoryData(dir, hub.id)
  assert.deepEqual(directory.children.map(c => c.code), Array.from({ length: 10 }, (_, i) => hub.code + "." + (i+1)))
  assert.match(md(hub.id), /children: .*ad-ux\.1\.2 .*ad-ux\.1\.10 /)
  assert.ok(md(hub.id).includes("```ad-directory\n" + hub.id + "\n```"))
  await assert.rejects(upsert_card(dir, { kind: "hub", title: "no code" }), /requires code/)
  await assert.rejects(upsert_card(dir, { kind: "hub", title: "dup", code: root.code }), /Duplicate/)
  await assert.rejects(upsert_card(dir, { ref: root.id, parent: hub.id }), /cycle/)
  await assert.rejects(upsert_card(dir, { ref: hub.id, parent: hub.id }), /cycle/)
  await assert.rejects(upsert_card(dir, { ref: hub.id, new_code: root.code }), /Duplicate/)
  await upsert_card(dir, { ref: hub.id, new_code: "ad-renamed" })
  assert.equal(read_card(dir, { ref: task.id }).code, task.code)
  assert.match(md(task.id), /ad-renamed/)
  assert.ok(existsSync(join(dir, ".desk/cards", hub.id + ".json")))
  assert.match(md(hub.id), /ad-renamed/)
  const other = await upsert_card(dir, { kind: "hub", code: "ad-xy", title: "另一个" })
  await upsert_card(dir, { ref: hub.id, parent: other.id })
  assert.ok(!md(root.id).includes(hub.id))
  assert.ok(md(other.id).includes(hub.id))
  assert.ok(md(task.id).includes(other.id))
  const explicitTask = await upsert_card(dir, { parent: other.id, code: "ad-ux.8.9.4", title: "指定卡号任务" })
  assert.equal(explicitTask.code, "ad-ux.8.9.4")
  const explicitHub = await upsert_card(dir, { kind: "hub", parent: other.id, code: "ad-xy.3", title: "指定卡号统筹" })
  assert.equal(explicitHub.code, "ad-xy.3")
  const autoNext = await upsert_card(dir, { parent: other.id, title: "自动编号" })
  assert.equal(autoNext.code, "ad-xy.5")
  await assert.rejects(upsert_card(dir, { parent: other.id, code: "ad-ux.8.9.4", title: "dup child" }), /Duplicate/)
  await assert.rejects(upsert_card(dir, { parent: other.id, code: "bad code", title: "bad child" }), /Invalid code/)
})

test("completion is stable until reopened, conclusion replaced and reverse links refreshed", async t => {
  const { dir, root, task, md } = await fixture(t)
  const ref = task.code
  const peer = await upsert_card(dir, { parent: root.id, links: [ref], title: "观察" })
  await upsert_card(dir, { ref, current_conclusion: "旧" })
  const result = await append_record(dir, { ref, summary: "完成", status: "done", current_conclusion: "新" })
  const done = read_card(dir, { ref })
  assert.equal(done.completed_at, result.updated_at)
  assert.equal(done.current_conclusion, "新")
  await upsert_card(dir, { ref, title: "新标题" })
  assert.match(md(peer.id), /新标题/)
  await upsert_card(dir, { ref, new_code: "ad-other.1" })
  assert.match(md(peer.id), /ad-other\.1 新标题/)
  assert.equal(read_card(dir, { ref: task.id }).completed_at, done.completed_at)
  assert.deepEqual(read_card(dir, { ref: peer.id }).links, [{ id: task.id, code: "ad-other.1", title: "新标题" }])
  await upsert_card(dir, { ref: task.id, status: "open" })
  assert.equal(read_card(dir, { ref: task.id }).completed_at, null)
  assert.equal(read_card(dir, { ref: root.id }).completed_at, null)
})

test("summary guard, record edits, inherited metadata, private fields and reverse chronology", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  const ref = task.id
  await context_io(dir, { op: "write", name: "说明.md", content: "内容" })
  assert.deepEqual(await context_io(dir, { op: "read", name: "说明.md" }), { name: "说明.md", content: "内容" })
  assert.deepEqual(await context_io(dir, { op: "list" }), { files: ["说明.md"] })
  const { record_id } = await append_record(dir, { ref, summary: "第一条", ai_detail: "private record",
    details: [{ title: "证据", body: "line1\nline2" }],
    actor: { env: "web", client: "gemini", model: "Gemini 4 Neon", effort: "high" },
    collaborators: [{ actor: { env: "human" }, role: "验收" }, { role: "复核" }] })
  await append_record(dir, { ref, summary: "第二条", details: [{ title: "详情", body: "body2" }] })
  const small = read_card(dir, { ref })
  assert.deepEqual(small.ancestors.map(c => c.id), [root.id, hub.id])
  assert.equal(small.ancestors[0].ai_brief, "private brief")
  assert.equal(small.parent?.id, hub.id)
  assert.equal(small.effective_workspace, join(dir, "project"))
  assert.deepEqual(small.available_contexts, ["说明.md"])
  assert.deepEqual(small.records[0].details, [{ index: 0, title: "证据" }])
  assert.equal(small.records[0].ai_detail, "private record")
  assert.ok(!JSON.stringify(small).includes('"body"'))
  const selective = read_card(dir, { ref, record_id }).records
  assert.equal(selective[0].details[0].body, "line1\nline2")
  assert.ok(!("body" in selective[1].details[0]))
  assert.equal(read_card(dir, { ref, full: true }).records[1].details[0].body, "body2")
  const page = md(ref)
  assert.doesNotMatch(page + md(root.id), /private/)
  assert.ok(page.includes("第一条") && page.indexOf("第二条") < page.indexOf("第一条"))
  assert.match(page, /> \[!ad-model\]- gemini · \+2 协作者\n> - 总控：Web · Gemini 4 Neon · high\n> - 我 — 验收\n> - 复核/)
  assert.match(page, /> \[!ad-detail\]- 证据\n> line1\n> line2/)
  assert.match(page, /ad-action-bar.*data-updated-at/)
  assert.equal(formatActor({ client: "CLI", provider: "Lab", model: "M" }), "Local · CLI (Lab) · M")
  const singleTask = await upsert_card(dir, { parent: hub.id, title: "单模型" })
  await append_record(dir, { ref: singleTask.id, summary: "单人", actor: { env: "web", client: "Gemini", model: "Gemini 4 Neon", effort: "high" } })
  await append_record(dir, { ref: singleTask.id, summary: "人工", actor: { env: "human" } })
  await append_record(dir, { ref: singleTask.id, summary: "仅协同", collaborators: [{ role: "校对" }] })
  const singleMd = md(singleTask.id)
  assert.match(singleMd, /> \[!ad-model\] Web · Gemini 4 Neon · high\n$/)
  assert.match(singleMd, /> \[!ad-model\] 我\n\n/)
  assert.match(singleMd, /> \[!ad-model\]- \+1 协作者\n> - 校对/)
  const taskPath = join(dir, ".desk/cards", singleTask.id + ".json")
  const rawTask = JSON.parse(readFileSync(taskPath, "utf8"))
  rawTask.links = ["deadbeef", task.id]
  writeFileSync(taskPath, JSON.stringify(rawTask))
  await rebuildVault(dir)
  assert.deepEqual(read_card(dir, { ref: singleTask.id }).links.map(l => l.id), [task.id])
  assert.ok(!md(singleTask.id).includes("deadbeef") && md(singleTask.id).includes(task.code))
  await upsert_card(dir, { ref, edit_record: { record_id, summary: "修订" } })
  assert.match(md(ref), /修订/)
  const edit_record = { record_id, delete: true }
  await assert.rejects(upsert_card(dir, { ref, edit_record }), /deletion/)
  assert.equal(read_card(dir, { ref }).records.length, 2)
})

test("context rejects traversal, absolute paths, device names and non-Markdown", async t => {
  const { dir } = await fixture(t)
  for (const name of ["..", "../a.md", "a..b.md", "/a.md", "a\\b.md", "C:x.md", "NUL.md", "x.txt"]) {
    await assert.rejects(context_io(dir, { op: "read", name }), /Invalid/)
    await assert.rejects(context_io(dir, { op: "write", name, content: "" }), /Invalid/)
  }
})

test("workbench counts, completion window, two-level directory, rebuild and batch rename", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  await upsert_card(dir, { ref: task.id, status: "done" })
  const path = join(dir, ".desk/cards", task.id + ".json")
  const old = JSON.parse(readFileSync(path, "utf8"))
  old.completed_at = "2000-01-01T00:00:00.000Z"
  writeFileSync(path, JSON.stringify(old))
  for (const status of ["paused", "doing", "open", "running", "dropped", "done", "review"] as const) {
    await upsert_card(dir, { title: status, parent: hub.id, status })
  }
  await upsert_card(dir, { title: "empty", kind: "hub", code: "ad-empty" })
  await upsert_card(dir, { title: "archived root", kind: "hub", code: "ad-old", status: "archived" })
  const data = getWorkbenchData(dir)
  const counts = { review: 1, doing: 1, running: 1, open: 1, paused: 1 }
  assert.deepEqual(data.stats, { ...counts, done_7d: 1 })
  assert.deepEqual(data.active_projects[0].counts, data.stats)
  assert.deepEqual(data.silent_projects.map(p => p.code), ["ad-empty"])
  assert.ok(![...data.active_projects, ...data.silent_projects].some(p => p.code === "ad-old"))
  assert.deepEqual(data.active_tasks.map(c => c.status), Object.keys(counts))
  assert.equal(data.archive.done_all.length, 2)
  assert.equal(data.archive.done_7d.length, 1)
  assert.equal(data.archive.dropped.length, 1)
  const child = getDirectoryData(dir, root.code).children[0]
  assert.equal(child.status, "active")
  assert.deepEqual(data.archived_projects.map(p => p.code), ["ad-old"])
  assert.deepEqual(Object.keys(overview(dir)).sort(), ["active_tasks", "projects"])
  assert.deepEqual(child.counts, counts)
  assert.equal(child.children[0].status, "done")
  assert.equal(child.children[5].dropped, true)
  assert.equal(overview(dir, { hub: root.id, include_done: true }).cards.length, 10)
  const scoped = overview(dir, { hub: root.id })
  assert.equal(scoped.hub.id, root.id)
  assert.equal(scoped.cards.length, 7)
  assert.ok(scoped.cards.every(c => !["archived", "done", "dropped"].includes(c.status)))
  const global = overview(dir)
  assert.deepEqual(global.projects.map(p => p.code), ["ad-ux", "ad-empty"])
  assert.deepEqual(global.projects[0].counts, data.stats)
  assert.deepEqual(global.active_tasks, data.active_tasks)
  for (const item of [...data.active_tasks, ...Object.values(data.archive).flat()]) {
    assert.deepEqual(item.project, { id: root.id, code: root.code, title: root.title })
  }
  const orphan = join(dir, "vault/cards/orphan.md")
  writeFileSync(orphan, "")
  writeFileSync(orphan + ".txt", "")
  writeFileAtomic(join(dir, "vault/cards", task.id + ".md"), "stale")
  await rebuildVault(dir)
  assert.ok(!existsSync(orphan) && existsSync(orphan + ".txt"))
  assert.match(md(task.id), /ad-header/)
  assert.match(readFileSync(join(dir, "vault/工作台.md"), "utf8"), /ad-workbench-page[\s\S]*```ad-workbench/)
  await assert.rejects(reprefixHub(dir, root.id, "ad-empty"), /Duplicate/)
  assert.equal((await reprefixHub(dir, root.code, "ad-new")).changed, 10)
  const nested = await upsert_card(dir, { kind: "hub", parent: hub.id, title: "nested" })
  await upsert_card(dir, { parent: nested.id, title: "deep" })
  const updated = getDirectoryData(dir, root.id).children[0]
  assert.equal(updated.status, "active")
  assert.deepEqual(updated.counts, { ...counts, open: 2 })
  assert.equal(updated.children.at(-1)?.counts?.open, 1)
  assert.equal(getCardHeaderMeta(dir, task.id).code, "ad-new.1.1")
  assert.match(md(hub.id), /ad-new\.1\.1/)
})

test("task card hierarchy, quiet navigation and goal collapse", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  await upsert_card(dir, { ref: task.id, current_conclusion: "当前结论内容", goal: "公开目标" })
  const peer = await upsert_card(dir, { parent: root.id, title: "关联任务" })
  await upsert_card(dir, { ref: task.id, links: [peer.id] })
  await append_record(dir, { ref: task.id, summary: "进展一条" })
  const page = md(task.id)
  const markers = ["[!ad-nav]", "ad-header", "ad-action-bar", "[!ad-conclusion]", "[!ad-goal]",
    "[!ad-links]", "## 进展与执行记录"]
  const positions = markers.map(m => page.indexOf(m))
  assert.ok(positions.every(p => p >= 0))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  assert.doesNotMatch(page, /ad-header-meta|ad-copy-code/)
  assert.match(page, /class="ad-header"[^>]*><div class="ad-title">[^<]*<\/div><\/div>/)
  assert.equal(page.match(/class="ad-action-bar"[^>]*data-card-code="([^"]+)"/)?.[1], task.code)
  assert.match(page.split("\n\n")[0], /^---\n[\s\S]*\n---$/)
  assert.ok(page.split("\n\n")[1].startsWith("> [!ad-nav]\n> [[工作台|工作台]] / "))
  assert.match(page, /> \[!ad-conclusion\] 当前结论\n> 当前结论内容/)
  assert.match(page, /> \[!ad-goal\] 目标\n> 公开目标/)
  const links = page.split("\n\n").find(part => part.startsWith("> [!ad-links]")) ?? ""
  assert.match(links, /> 关联：\n> - \[\[[^\]]+\]\]/)
  assert.ok(links.includes("> - [[" + peer.id + "|"))

  const longGoal = "这是一个需要折叠展示的非常长目标描述".repeat(12)
  assert.ok(longGoal.length > 160)
  const longTask = await upsert_card(dir, { parent: hub.id, title: "长目标", goal: longGoal })
  const longPage = md(longTask.id)
  assert.match(longPage, /> \[!ad-goal\]- 目标 · /)
  assert.ok(!longPage.includes("[!ad-goal] 目标\n"))
  const excerpt = longPage.match(/> \[!ad-goal\]- 目标 · (.+)\n/)![1]
  assert.ok(excerpt.endsWith("…"))
  assert.ok(excerpt.replace("…", "").length <= 48)

  const multiLineGoal = "第一行目标\n第二行\n第三行\n第四行\n第五行"
  const multiTask = await upsert_card(dir, { parent: hub.id, title: "多行目标", goal: multiLineGoal })
  const multiPage = md(multiTask.id)
  assert.match(multiPage, /> \[!ad-goal\]- 目标 · 第一行目标\n/)
  assert.match(multiPage, /> - 第一行目标\n> - 第二行\n/)

  await upsert_card(dir, { ref: hub.id, goal: longGoal })
  const hubPage = md(hub.id)
  assert.doesNotMatch(hubPage, /ad-header-meta|ad-hub-tag|ad-status-slot|ad-copy-code|>统筹</)
  assert.match(hubPage, /class="ad-title">[^<]*<\/div><\/div>\s*<div class="ad-action-bar"/)
  for (const ref of [task.id, longTask.id, multiTask.id]) await upsert_card(dir, { ref, status: "done" })
  for (const status of ["active", "archived", "active"] as const) {
    const updated = await upsert_card(dir, { ref: hub.id, status })
    const bars = md(hub.id).match(/<div class="ad-action-bar"[^>]*><\/div>/g)
    assert.equal(bars?.length, 1)
    for (const attr of ['data-card-kind="hub"', 'data-card-id="' + hub.id + '"', 'data-card-code="' + hub.code + '"',
      'data-status="' + status + '"', 'data-updated-at="' + updated.updated_at + '"']) {
      assert.ok(bars![0].includes(attr), attr)
    }
  }
  assert.match(hubPage, /> \[!ad-goal\]- 定位与目标 · /)
  assert.match(hubPage, /> \[!ad-nav\]\n> \[\[工作台\|工作台\]\]/)
})

test("goalExcerpt strips leading markers, collapses whitespace and truncates", () => {
  assert.equal(goalExcerpt("- 第一行目标\n第二行"), "第一行目标")
  assert.equal(goalExcerpt("1. 编号目标"), "编号目标")
  assert.equal(goalExcerpt("## 标题   内容"), "标题 内容")
  assert.equal(goalExcerpt("**加粗  目标"), "加粗 目标")
  assert.equal(goalExcerpt("`代码目标"), "代码目标")
  assert.equal(goalExcerpt("长".repeat(60), 10), "长".repeat(10) + "…")
})

test("formatShortList normalizes dense prose, fragments, markup and plain lines", () => {
  assert.equal(formatShortList("  \n "), "")
  assert.equal(formatShortList("简短目标"), "简短目标")
  const existingList = "  - 第一项\n  - 第二项  "
  assert.equal(formatShortList(existingList), existingList.trim())
  const heading = "# 标题\n正文段落"
  assert.equal(formatShortList(heading), heading)
  assert.equal(formatShortList("| a | b |\n| - | - |"), "| a | b |\n| - | - |")
  assert.equal(formatShortList("第一行\n\n第二行\n第三行"), "- 第一行\n- 第二行\n- 第三行")

  const p1 = "完成核心渲染模块的层级重排以及默认折叠交互"
  const p2 = "补充覆盖所有新行为的单元测试并确认现有断言全部通过"
  const p3 = "更新相关文档说明并保持向后兼容"
  const semiText = [p1, p2, p3].join("；")
  assert.ok(semiText.length >= 55)
  assert.equal(formatShortList(semiText), [p1, p2, p3].map(p => "- " + p).join("\n"))

  const tail = "收尾"
  const semiTail = [p1, p2 + "且保持兼容", tail].join("；")
  assert.ok(semiTail.length >= 55)
  assert.equal(formatShortList(semiTail), "- " + p1 + "\n- " + p2 + "且保持兼容；" + tail)

  const parenText = "保留（括号内的分号；不拆分）以及 `代码里的；分号` 保持不变；" + p2
  assert.ok(parenText.length >= 55)
  assert.equal(formatShortList(parenText),
    "- 保留（括号内的分号；不拆分）以及 `代码里的；分号` 保持不变\n- " + p2)

  const periodText = [p1, p2, p3].join("。") + "。"
  assert.ok(periodText.length >= 55)
  assert.equal(formatShortList(periodText), [p1, p2, p3].map(p => "- " + p + "。").join("\n"))

  const periodTail = [p1, p2 + "且保持兼容并且覆盖边界情况", "完成"].join("。") + "。"
  assert.ok(periodTail.length >= 55)
  assert.equal(formatShortList(periodTail), "- " + p1 + "。\n- " + p2 + "且保持兼容并且覆盖边界情况。完成。")

  const nestedPeriod = "保留（括号内的句号。不拆分）以及 `代码。也不拆分` 这段说明足够长。" + p2 + "。" + p3 + "。"
  assert.ok(nestedPeriod.length >= 55)
  const nestedResult = formatShortList(nestedPeriod)
  assert.ok(nestedResult.includes("（括号内的句号。不拆分）"))
  assert.ok(nestedResult.includes("`代码。也不拆分`"))
  assert.equal(nestedResult.split("\n").length, 3)

  const mdLink = "[计划；实施方案](https://a.b/a;b)" + "文".repeat(55)
  assert.equal(formatShortList(mdLink), mdLink)
  const doubleTick = "``x；y``" + "文".repeat(55)
  assert.equal(formatShortList(doubleTick), doubleTick)
  const tildeFence = "~~~js\nx()\n~~~"
  assert.equal(formatShortList(tildeFence), tildeFence)
  const pipeLessTable = "a | b\n--- | ---\n1 | 2"
  assert.equal(formatShortList(pipeLessTable), pipeLessTable)
})

test("record details group when multiple and keep single detail callout", async t => {
  const { dir, task, md } = await fixture(t)
  await append_record(dir, { ref: task.id, summary: "单一详情",
    details: [{ title: "证据", body: "line1\nline2" }] })
  let page = md(task.id)
  assert.match(page, /> \[!ad-detail\]- 证据\n> line1\n> line2/)
  assert.ok(!page.includes("ad-details-group"))

  await append_record(dir, { ref: task.id, summary: "多重详情",
    details: [
      { title: "一", body: "b1" },
      { title: "二", body: "b2" },
      { title: "三", body: "b3" },
    ] })
  page = md(task.id)
  assert.match(page, /> \[!ad-details-group\]- 技术详情 \(3\)/)
  assert.equal((page.match(/> > \[!ad-detail\]- /g) ?? []).length, 3)
  assert.ok(page.indexOf("> > [!ad-detail]- 一") < page.indexOf("> > [!ad-detail]- 二"))
  assert.ok(page.indexOf("> > [!ad-detail]- 二") < page.indexOf("> > [!ad-detail]- 三"))
  assert.match(page, /> > b1\n>\n> > \[!ad-detail\]- 二/)
})

test("archive guard checks direct and deep tasks before either write, legacy metadata stays editable", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  const leaf = await upsert_card(dir, { kind: "hub", parent: hub.id, title: "叶" })
  for (const status of ["review", "doing", "running", "open", "paused"] as const) {
    await upsert_card(dir, { ref: task.id, parent: leaf.id, status })
    const before = loadCards(dir)
    assert.deepEqual(getHubHeaderInfo(dir, root.id, before), {
      status: "active", hub_state: "active", active_task_count: 1, active_subhub_count: 2,
    })
    for (const ref of [root.id, leaf.id]) {
      assert.equal(deriveHubState(before, before.find(c => c.id === ref)!), "active")
      const page = md(ref)
      const message = (err: Error) => err.message.includes("1 个活跃任务") &&
        err.message.includes(task.code + " 实验 [" + status + "]")
      await assert.rejects(upsert_card(dir, { ref, title: "changed", status: "archived" }), message)
      await assert.rejects(append_record(dir, { ref, summary: "reject", status: "archived" }), message)
      assert.equal(md(ref), page)
      assert.deepEqual(loadCards(dir), before)
    }
  }
  const cards = loadCards(dir)
  saveCard(dir, { ...cards.find(c => c.id === root.id)!, status: "archived" })
  await upsert_card(dir, { ref: root.id, title: "legacy" })
  await append_record(dir, { ref: root.id, summary: "legacy" })
  await upsert_card(dir, { ref: task.id, title: "edited" })
  assert.equal(read_card(dir, { ref: root.id }).status, "archived")
  await append_record(dir, { ref: task.id, summary: "explicit", status: "paused" })
  assert.equal(read_card(dir, { ref: root.id }).status, "active")
})

test("archive cascades and renders, reopening and moves wake only the destination chain", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  const leaf = await upsert_card(dir, { parent: hub.id, kind: "hub", title: "leaf" })
  const states = () => [root, hub, leaf].map(c => getCardHeaderMeta(dir, c.id).status)
  const close = () => upsert_card(dir, { ref: root.id, status: "archived" })
  await upsert_card(dir, { ref: task.id, parent: leaf.id, status: "done" })
  for (const state of ["idle", "archived"]) {
    const cards = loadCards(dir)
    for (const c of cards.filter(c => c.kind === "hub")) {
      assert.equal(deriveHubState(cards, c), state)
      assert.equal(md(c.id).split('data-hub-state="' + state + '" data-active-tasks="0"').length, 3)
    }
    if (state === "idle") await append_record(dir, { ref: root.id, status: "archived", summary: "close" })
  }
  for (const status of ["done", "dropped"] as const) {
    const old = await upsert_card(dir, { parent: leaf.id, title: status, status })
    await upsert_card(dir, { ref: old.id, title: "history" })
    assert.deepEqual(states(), ["archived", "archived", "archived"])
  }
  await upsert_card(dir, { ref: root.id, status: "active" })
  assert.deepEqual(states(), ["active", "archived", "archived"])
  await close()
  await append_record(dir, { ref: leaf.id, status: "active", summary: "restore" })
  assert.deepEqual(states(), ["active", "active", "active"])
  await close()
  await append_record(dir, { ref: task.id, status: "open", summary: "resume" })
  assert.deepEqual(states(), ["active", "active", "active"])
  await upsert_card(dir, { ref: task.id, status: "done" })
  await close()
  const created = await upsert_card(dir, { parent: leaf.id, title: "new" })
  assert.deepEqual(states(), ["active", "active", "active"])
  const other = await upsert_card(dir, { kind: "hub", code: "ad-other", title: "other" })
  await upsert_card(dir, { ref: created.id, parent: other.id })
  assert.match(md(root.id), /data-hub-state="idle"/)
  const moved = await upsert_card(dir, { kind: "hub", parent: other.id, title: "move" })
  for (const ref of [moved.id, created.id]) {
    await close()
    await upsert_card(dir, { ref, parent: leaf.id })
    assert.deepEqual(states(), ["active", "active", "active"])
  }
  assert.match(md(other.id), /data-hub-state="idle"/)
})

test("idle forest groups descendants and orders task activity ahead of empty buckets", async t => {
  const { dir, root, hub, task } = await fixture(t)
  const add = (parent: string, title: string) => upsert_card(dir, { parent, title, kind: "hub" })
  const empty = await add(root.id, "empty")
  const older = await add(root.id, "older")
  const child = await add(hub.id, "child")
  const old = await upsert_card(dir, { parent: older.id, title: "old", status: "done" })
  const drop = await upsert_card(dir, { parent: child.id, title: "drop", status: "dropped" })
  assert.ok(!getWorkbenchData(dir).idle_hubs.some(h => h.id === hub.id))
  await upsert_card(dir, { ref: task.id, status: "done" })
  const cards = loadCards(dir)
  Object.assign(cards.find(c => c.id === old.id)!, { updated_at: "2000", completed_at: "2001" })
  cards.find(c => c.id === drop.id)!.updated_at = "2099"
  const hubs = getWorkbenchData(dir, cards).idle_hubs
  assert.deepEqual(hubs.map(h => [h.id, h.depth, h.done_count, h.dropped_count, h.active_subhub_count, h.latest_activity_at]), [
    [hub.id, 0, 1, 1, 1, "2099"], [child.id, 1, 0, 1, 0, "2099"],
    [older.id, 0, 1, 0, 0, "2001"], [empty.id, 0, 0, 0, 0, null],
  ])
  assert.ok(hubs.every(h => h.project?.id === root.id))
})

test("idle forest skips archived ancestors and breaks activity ties by update then natural code", async t => {
  const { dir, hub, task } = await fixture(t)
  await upsert_card(dir, { ref: task.id, status: "done" })
  const middle = await upsert_card(dir, { kind: "hub", parent: hub.id, title: "middle", status: "archived" })
  const cards = loadCards(dir)
  const base = cards.find(c => c.id === hub.id)!
  for (const n of [10, 2, 1]) {
    cards.push({ ...base, id: String(n).padStart(8, "0"), parent: middle.id,
      code: middle.code + "." + n, updated_at: n === 1 ? "2025-01-01" : "2025-01-02" })
  }
  assert.deepEqual(getWorkbenchData(dir, cards).idle_hubs.map(h => [h.code, h.depth]), [
    [hub.code, 0], [middle.code + ".2", 1], [middle.code + ".10", 1], [middle.code + ".1", 1],
  ])
})

test("repeated archive and child metadata edits preserve legacy mixed hub states", async t => {
  const { dir, root, hub, task } = await fixture(t)
  await upsert_card(dir, { ref: task.id, status: "done" })
  saveCard(dir, { ...loadCards(dir).find(c => c.id === root.id)!, status: "archived" })
  const states = () => [root, hub].map(c => read_card(dir, { ref: c.id }).status)
  await upsert_card(dir, { ref: root.id, status: "archived" })
  assert.deepEqual(states(), ["archived", "active"])
  await upsert_card(dir, { ref: hub.id, title: "renamed", goal: "revised" })
  assert.deepEqual(states(), ["archived", "active"])
})

test("review supports rework and reopening, wakes ancestors and stays outside archives", async t => {
  const { dir, root, hub, task, md } = await fixture(t)
  const ref = task.id
  await assert.rejects(upsert_card(dir, { ref: hub.id, status: "review" }), /Invalid status for hub/)
  for (const status of ["doing", "review", "doing", "review", "done"] as const) {
    await append_record(dir, { ref, status, summary: status })
    const card = read_card(dir, { ref })
    assert.equal(card.status, status)
    assert.equal(card.completed_at !== null, status === "done")
  }
  await upsert_card(dir, { ref: root.id, status: "archived" })
  await upsert_card(dir, { ref, status: "review" })
  assert.equal(read_card(dir, { ref }).completed_at, null)
  assert.match(md(ref), /^status: review$/m)
  for (const name of ["ad-header", "ad-action-bar"]) {
    assert.match(md(ref), new RegExp('class="' + name + '"[^>]*data-status="review"'))
  }
  for (const parent of [root, hub]) assert.match(md(parent.id), /data-hub-state="active"/)
  const data = getWorkbenchData(dir)
  assert.equal(data.stats.review, 1)
  assert.equal(data.stats.done_7d, 0)
  assert.deepEqual(data.archive.done_all, [])
  assert.deepEqual(data.archive.done_7d, [])
  assert.deepEqual(data.idle_hubs, [])
  assert.deepEqual(data.silent_projects, [])
  assert.ok(overview(dir, { hub: root.id }).cards.some(c => c.id === ref && c.status === "review"))
  const dest = await upsert_card(dir, { kind: "hub", code: "ad-dest", title: "destination" })
  const child = await upsert_card(dir, { kind: "hub", parent: dest.id, title: "child" })
  await upsert_card(dir, { ref: dest.id, status: "archived" })
  await upsert_card(dir, { ref, parent: child.id })
  for (const parent of [dest, child]) assert.equal(read_card(dir, { ref: parent.id }).status, "active")
})
