import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { searchHistory, context_io, type Card, type LibrarianProvider } from "../../src/core/api.js"
import { tokenize } from "../../src/core/librarian.js"
import { createToolHubLibrarianProvider, LibrarianProviderError } from "../../src/core/librarian-provider.js"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, "lib-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cards = join(dir, ".desk/cards"), notes = join(dir, ".desk/context")
  mkdirSync(cards, { recursive: true })
  mkdirSync(notes)
  const at = "2026-10-01T12:00:00Z"
  function put(id: string, code: string, parent: string | null, fields: Partial<Card> = {}) {
    const card: Card = { id, code, parent, title: "evidence", status: "active", kind: "hub",
      workspace: null, links: [], completed_at: null, created_at: at, updated_at: at, records: [], ...fields }
    writeFileSync(join(cards, id + ".json"), JSON.stringify(card))
    return card
  }
  put("project1", "ad-xy", null)
  put("branch01", "ad-xy.4", "project1")
  const leaf = put("leaf0001", "ad-xy.4.11", "branch01", { kind: "task", status: "doing", ai_brief: "needle",
    records: [{ id: "r_12b8f2", at, summary: "OSError 1455", ai_detail: "q8_0",
      details: [{ title: "failure", body: "试".repeat(950) + "\n\npp-doclayoutv4" }] },
    { id: "r_000002", at, summary: "recovered" }] })
  put("project2", "ad-b", null, { title: "excluded evidence" })
  put("archive1", "ad-xy.5", "project1", { status: "archived" })
  writeFileSync(join(notes, "al-guide.md"), "## Setup\n配置设备\n### Restart\n重新启动")
  writeFileSync(join(notes, "ad-b-guide.md"), "excluded evidence")
  writeFileSync(join(notes, "ad-xy.4-note.md"), "branch evidence")
  return { dir, notes, cards, leaf, put }
}

function mock() {
  const batches: string[][] = []
  const provider: LibrarianProvider = {
    async embed(texts) {
      batches.push(texts)
      return { dim: 512, vectors: texts.map(() => Array(512).fill(2)) }
    },
    async rerank(_, docs, options) {
      return { results: docs.map((_, index) => ({ index, relevance_score: index })).reverse().slice(0, options?.topN) }
    },
  }
  return { provider, batches }
}

test("exact identifiers, three evidence layers, historical backlinks and immutable card files", async t => {
  const { dir, cards, leaf } = fixture(t)
  const path = join(cards, leaf.id + ".json")
  const before = statSync(path).mtimeMs
  const tokens = "ad-xy.4.11 r_12b8f2 1455 q8_0 pp-doclayoutv4"
  assert.deepEqual(tokenize(tokens), tokens.split(" "))
  const hit = async (query: string) => (await searchHistory(dir, { query })).hits[0]
  assert.equal((await hit("ad-xy.4.11")).chunk_kind, "card_meta")
  const old = await hit("OSError 1455")
  assert.equal(old.staleness_label, "历史记录（非最新）")
  assert.equal(old.is_latest_record, false)
  assert.deepEqual(old.backlink, { tool: "read_card", args: { ref: leaf.id, record_id: "r_12b8f2" },
    obsidian_path: "cards/leaf0001.md" })
  const sub = await hit("pp-doclayoutv4")
  assert.equal(sub.record_id, old.record_id)
  assert.equal(sub.detail_index, 0)
  assert.ok(sub.snippet.length <= 260 && sub.snippet.includes("pp-doclayoutv4"))
  assert.equal((await hit("recovered")).is_latest_record, true)
  const note = await hit("重新启动")
  assert.equal(note.heading, "Restart")
  assert.deepEqual(note.backlink, { tool: "context_io", args: { op: "read", name: "al-guide.md" } })
  assert.equal(statSync(path).mtimeMs, before)
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(leaf))
})

test("scope precedes provider calls and blocks traversal and linked contexts", async t => {
  const { dir, notes } = fixture(t)
  const { provider, batches } = mock()
  await searchHistory(dir, { query: "evidence", project: "ad-xy", include_archived: false }, provider)
  assert.doesNotMatch(batches[0].join(" "), /excluded|ad-xy\.5/)
  const branch = await searchHistory(dir, { query: "evidence", ancestor: "branch01" })
  assert.deepEqual(new Set(branch.hits.map(h => h.code ?? h.context_file)), new Set(["ad-xy.4", "ad-xy.4.11", "ad-xy.4-note.md"]))
  assert.equal((await searchHistory(dir, { query: "ad-xy.5" })).hits[0].staleness_label, "已归档/已取消")
  assert.deepEqual((await searchHistory(dir, { query: "配置", include_contexts: false })).hits, [])
  await assert.rejects(context_io(dir, { op: "read", name: "../escape.md" }))
  writeFileSync(join(notes, "bad..md"), "escape")
  assert.deepEqual((await searchHistory(dir, { query: "escape" })).hits, [])
  rmSync(notes, { recursive: true })
  const outside = join(dir, "other")
  mkdirSync(outside)
  writeFileSync(join(outside, "unsafe.md"), "escape")
  symlinkSync(outside, notes, "junction")
  assert.deepEqual((await searchHistory(dir, { query: "escape" })).hits, [])
})

test("normalized float cache reuses hashes, updates one chunk and prunes removed records", async t => {
  const { dir, leaf, put } = fixture(t)
  const { provider, batches } = mock()
  const run = () => searchHistory(dir, { query: "needle" }, provider)
  await run()
  const folder = join(dir, ".desk/.cache/librarian")
  const meta = () => JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"))
  const count = meta().entries.length
  assert.match(meta().entries[0].hash, /^[a-f0-9]{64}$/)
  const bytes = readFileSync(join(folder, "vectors.f32"))
  assert.equal(bytes.length, count * 512 * 4)
  assert.ok(Math.abs(bytes.readFloatLE() - 1 / Math.sqrt(512)) < 1e-6)
  assert.match(batches[1][0], /^Instruct: .*context notes\nQuery: needle$/)
  await run()
  assert.equal(batches.length, 3)
  leaf.ai_brief = "changed"
  leaf.records.pop()
  put(leaf.id, leaf.code, leaf.parent, leaf)
  await run()
  assert.equal(batches[3].length, 1)
  assert.equal(batches[3][0], "[ad-xy][ad-xy.4.11] evidence\nad-xy.4.11\nevidence\nchanged")
  assert.equal(meta().entries.length, count - 1)
  assert.doesNotMatch(JSON.stringify(meta()), /r_000002/)
  writeFileSync(join(folder, "manifest.json"), JSON.stringify({ ...meta(), dim: 256 }))
  await run()
  assert.equal(batches[5].length, count - 1)
  assert.equal(meta().dim, 512)
})

test("unwritable cache leaves hybrid results available and manual mode skips providers", async t => {
  const { dir } = fixture(t)
  writeFileSync(join(dir, ".desk/.cache"), "not a directory")
  const { provider, batches } = mock()
  const input = { query: "needle" }
  assert.equal((await searchHistory(dir, { ...input, bm25Only: true }, provider)).mode, "bm25_only")
  assert.equal(batches.length, 0)
  assert.equal((await searchHistory(dir, input, provider)).mode, "hybrid_rerank")
  assert.equal(readFileSync(join(dir, ".desk/.cache"), "utf8"), "not a directory")
})

test("rerank, RRF and BM25 failures retain the preceding ranking", async t => {
  const { dir } = fixture(t)
  const { provider } = mock()
  const input = { query: "OSError 1455", limit: 16 }
  const best = await searchHistory(dir, input, provider)
  assert.equal(best.mode, "hybrid_rerank")
  provider.rerank = async () => { throw Error("busy") }
  const fused = await searchHistory(dir, input, provider)
  assert.equal(fused.mode, "hybrid_rrf")
  assert.match(fused.degraded_reason!, /busy/)
  assert.deepEqual(fused.hits.map(h => h.chunk_id), best.hits.map(h => h.chunk_id).reverse())
  provider.embed = async () => { throw Error("VRAM_INSUFFICIENT") }
  const fallback = await searchHistory(dir, input, provider)
  assert.equal(fallback.mode, "bm25_only")
  assert.match(fallback.degraded_reason!, /VRAM_INSUFFICIENT/)
  assert.deepEqual(fallback.hits, (await searchHistory(dir, input)).hits)
  assert.equal((await searchHistory(dir, { ...input, bm25_only: true }, provider)).degraded_reason, undefined)
})

test("ToolHub subprocess receives frozen argv and stdin in 256-text batches, preserves typed errors", async () => {
  const calls: { args: string[]; input: any }[] = []
  const fake = (_python: string, args: string[], opts: { windowsHide: boolean }) => {
    assert.equal(opts.windowsHide, true)
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let raw = ""
    child.stdin.on("data", chunk => { raw += chunk })
    child.stdin.on("end", () => {
      const input = JSON.parse(raw)
      calls.push({ args, input })
      const result = input.texts ? { dim: 512, count: input.texts.length, vectors: input.texts.map(() => Array(512).fill(1)) } :
        { results: [{ index: 0, relevance_score: .9 }] }
      const fail = input.query === "fail"
      child.stdout.end(JSON.stringify(fail ? { ok: false, error: { code: "BUSY", message: "busy", retryable: true } } :
        { ok: true, actual_device: "mock", metrics: { elapsed_ms: 2 }, result }))
      child.emit("close", fail ? 1 : 0)
    })
    return child
  }
  const previous = process.env.AGENTDESK_TOOLHUB_SCRIPT
  process.env.AGENTDESK_TOOLHUB_SCRIPT = "fixture.py"
  const provider = createToolHubLibrarianProvider(fake as unknown as typeof spawn)
  if (previous === undefined) delete process.env.AGENTDESK_TOOLHUB_SCRIPT
  else process.env.AGENTDESK_TOOLHUB_SCRIPT = previous
  assert.equal((await provider.embed(Array(257).fill("测试"))).vectors.length, 257)
  assert.equal(calls[0].input.texts.length, 256)
  assert.deepEqual(calls[1].input, { texts: ["测试"], dimensions: 512, normalize: true })
  assert.equal((await provider.rerank("query", ["doc"], { topN: 1 })).actual_device, "mock")
  assert.deepEqual(calls[2].input, { query: "query", documents: ["doc"], top_n: 1 })
  for (const [i, { args }] of calls.entries()) {
    assert.equal(args[0], "-B")
    assert.deepEqual(args.slice(2), ["run", i < 2 ? "ai.embed" : "ai.rerank", "--input-json", "-",
      ...(i < 2 ? ["--dim", "512"] : ["--top-n", "1"]), "--wait-ms",
      process.env.AGENTDESK_LIBRARIAN_WAIT_MS || "8000", "--source", "cli", "--json"])
  }
  await assert.rejects(provider.rerank("fail", ["doc"]), e =>
    e instanceof LibrarianProviderError && e.code === "BUSY" && e.retryable)
})
