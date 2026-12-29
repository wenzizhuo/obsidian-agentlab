import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import type { Card } from "../../src/core/api.js"
import { CardCache } from "../../src/plugin/cache.js"
import { workbench } from "../../src/plugin/workbench.js"

const hub: Card = {
  id: "hub00001", code: "ad-test", kind: "hub", title: "Project", status: "active",
  parent: null, links: [], workspace: null, records: [], completed_at: null,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
}
const task: Card = { ...hub, id: "task0001", code: "ad-test.1", kind: "task",
  title: "Original", status: "open", parent: hub.id }

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agentdesk-cache-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const folder = join(dir, ".desk", "cards")
  mkdirSync(folder, { recursive: true })
  const path = (card: Card) => join(folder, card.id + ".json")
  const write = (card: Card) => writeFileSync(path(card), JSON.stringify(card))
  // Avoid relying on filesystem timestamp resolution or sleeps.
  const stamp = (step: number) => utimesSync(folder, 1700000000, 1700000000 + step * 10)
  write(hub)
  write(task)
  stamp(0)
  return { dir, cache: new CardCache(dir), write, path, stamp }
}

test("all views reuse the same cards until invalidated after an in-place edit", t => {
  const { cache, write, stamp } = fixture(t)
  const cards = cache.getCards()
  assert.strictEqual(cache.getCard(task.id), cards[1])
  assert.strictEqual(cache.getCard(task.code), cards[1])
  write({ ...task, title: "Edited", code: "ad-test.2" })
  stamp(0)
  for (let i = 0; i < 2; i++) {
    assert.equal(cache.getWorkbenchData().active_tasks[0].title, task.title)
    assert.equal(cache.getDirectoryData(hub.code).children[0].title, task.title)
    assert.equal(cache.getHeaderMeta(task.id).title, task.title)
    assert.strictEqual(cache.getCards(), cards)
  }
  cache.invalidate()
  assert.equal(cache.getCard(task.code), undefined)
  assert.equal(cache.getCard("ad-test.2")?.title, "Edited")
  assert.equal(cache.getHeaderMeta(task.id).title, "Edited")
  assert.notStrictEqual(cache.getCards(), cards)
})

test("directory timestamp changes refresh cards and indexes on creation and deletion", t => {
  const { cache, write, path, stamp } = fixture(t)
  const before = cache.getCards()
  const extra = { ...task, id: "task0002", code: "ad-test.2" }
  write(extra)
  stamp(1)
  assert.deepEqual(cache.getCard(extra.code), extra)
  const added = cache.getCards()
  assert.notStrictEqual(added, before)
  assert.equal(added.length, 3)
  unlinkSync(path(extra))
  stamp(2)
  assert.equal(cache.getCard(extra.id), undefined)
  assert.deepEqual(cache.getCards(), before)
})

test("workbench invokes the injected cache loader on every refresh", t => {
  const { cache, dir, write } = fixture(t)
  const labels: string[] = []
  function createElement() {
    return {
      ownerDocument: { createElement }, dataset: {}, setAttribute() {},
      append(child: HTMLElement) { labels.push(child.textContent ?? "") },
      replaceChildren() { labels.length = 0 },
    }
  }
  const host = createElement() as unknown as HTMLElement
  const refresh = workbench(host, join(dir, "unused"), () => {}, undefined, undefined,
    undefined, () => cache.getWorkbenchData())
  refresh()
  assert.ok(labels.includes(hub.title))
  write({ ...hub, title: "Renamed" })
  cache.invalidate()
  refresh()
  assert.ok(labels.includes("Renamed"))
})
