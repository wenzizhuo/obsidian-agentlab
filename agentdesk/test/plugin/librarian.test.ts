import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { initDataDir, upsert_card } from "../../src/core/api.js"
import { loadCards } from "../../src/core/store.js"
import { modalSearch, modeLabel, scopeRefs } from "../../src/plugin/librarian.js"

test("modal resolves current project and branch and keeps scope offline", async t => {
  const dir = mkdtempSync(join(import.meta.dirname, "modal-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await initDataDir(dir)
  const root = await upsert_card(dir, { kind: "hub", code: "ad-xy", title: "test" })
  const leaf = await upsert_card(dir, { parent: root.id, title: "test" })
  const cards = loadCards(dir)
  assert.equal(scopeRefs(cards), undefined)
  const refs = scopeRefs(cards, leaf.id)
  assert.deepEqual(refs, { project: root.id, ancestor: leaf.id })
  const result = await modalSearch(dir, { query: "test", ...refs }, async () => { throw Error("offline") })
  assert.deepEqual(result.hits.map(h => h.card_id), [leaf.id])
  assert.match(modeLabel(result, false), /关键词回退.*offline/)
  assert.match(modeLabel(result, true), /仅关键词/)
  assert.equal(modeLabel({ mode: "hybrid_rrf", hits: [], degraded_reason: "busy" }, false), "混合召回 · busy")
  const remote = await modalSearch(dir, { query: "test" }, async () => ({ mode: "hybrid_rerank", hits: [] }))
  assert.equal(modeLabel(remote, false), "GPU 混合精排")
})

test("unconfigured BM25 is a normal search mode", () => {
  assert.equal(modeLabel({ mode: "bm25_only", hits: [] }, false), "仅关键词 (BM25)")
})
