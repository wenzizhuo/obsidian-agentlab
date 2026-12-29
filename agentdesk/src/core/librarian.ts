import { createHash, randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { context_io } from "./api.js"
import { ancestors, loadCards, resolveRef } from "./store.js"
import type { CardRecord, LibrarianProvider, LibrarianStaleness, SearchHistoryHit as Hit,
  SearchHistoryInput, SearchHistoryResult } from "./types.js"

const labels = { current: "当前", historical_record: "历史记录（非最新）", completed_card: "已完成卡片",
  archived_or_dropped: "已归档/已取消", paused: "暂缓" }
type Chunk = { hit: Hit; text: string; document: string }

function parts(body: string) {
  const out: string[] = []
  while (body.length > 900) {
    const window = body.slice(0, 900)
    const end = window.lastIndexOf("\n\n") + 1 || window.lastIndexOf("\n") + 1 ||
      (/[\uD800-\uDBFF]$/.test(window) ? 899 : 900)
    out.push(body.slice(0, end))
    body = body.slice(end).trimStart()
  }
  if (body) out.push(body)
  return out
}

async function collect(dir: string, input: SearchHistoryInput) {
  if (!lstatSync(join(dir, ".desk")).isDirectory()) throw new Error("Invalid data directory")
  if (!lstatSync(join(dir, ".desk/cards")).isDirectory()) throw new Error("Invalid cards directory")
  const cards = loadCards(dir)
  const project = input.project === undefined ? undefined : resolveRef(cards, input.project)
  if (project && (project.parent !== null || project.kind !== "hub")) throw new Error("Expected root project")
  const branch = input.ancestor === undefined ? undefined : resolveRef(cards, input.ancestor)
  const chunks: Chunk[] = []
  const inScope = new Set<string>()
  const archived = new Set<string>()
  function add(hit: Hit, text: string) {
    const document = "[" + (hit.project ?? "") + "][" + (hit.code ?? "") + "] " + hit.title + "\n" + text
    chunks.push({ hit, text, document })
  }
  for (const card of cards) {
    const chain = [...ancestors(cards, card), card]
    const root = chain[0]
    const hidden = chain.some(c => c.status === "archived" || c.status === "dropped")
    if (hidden) archived.add(card.id)
    if ((project && root !== project) || (branch && !chain.includes(branch)) ||
        (hidden && input.include_archived === false)) continue
    inScope.add(card.id)
    function emit(text: string, record?: CardRecord, detail_index: number | null = null, part = 0) {
      const latest = record ? record === card.records.at(-1) : null
      const staleness: LibrarianStaleness = hidden ? "archived_or_dropped" :
        card.status === "done" ? "completed_card" : card.status === "paused" ? "paused" :
        latest === false ? "historical_record" : "current"
      const args = { ref: card.id, ...(record ? { record_id: record.id } : {}) }
      add({ chunk_id: [card.id, record?.id ?? "meta", detail_index, part].join(":"),
        chunk_kind: record ? "record" : "card_meta", card_id: card.id, code: card.code, title: card.title,
        project: root.code, record_id: record?.id ?? null, detail_index, context_file: null, heading: null,
        timestamp: record?.at ?? card.updated_at, status: card.status, is_latest_record: latest,
        staleness, staleness_label: labels[staleness], scores: {}, snippet: "",
        backlink: { tool: "read_card", args, obsidian_path: "cards/" + card.id + ".md" } }, text)
    }
    emit([card.code, card.title, card.goal, card.current_conclusion, card.ai_brief].filter(Boolean).join("\n"))
    for (const record of card.records) {
      const main = [record.summary, record.ai_detail]
      record.details?.forEach(({ title, body }, i) => {
        main.push(title)
        if (body.length <= 900) main.push(body)
        else parts(body).forEach((piece, j) => emit(title + "\n" + piece, record, i, j))
      })
      emit(main.filter(Boolean).join("\n"), record)
    }
  }

  const names = new Set<string>()
  const indexed = new Set<string>()
  if (input.include_contexts !== false) {
    // Longest code, immutable ID or root slug (without ad-) followed by a separator.
    // Unowned notes are global only. Branch searches require an explicit owner in the subtree.
    const prefixes = cards.flatMap(card => [card.code, card.id, ...(!card.parent ? [card.code.replace(/^ad-/, "")] : [])]
      .map(key => ({ key: key.toLowerCase(), card }))).sort((a, b) => b.key.length - a.key.length)
    const list = await context_io(dir, { op: "list" }).catch(() => ({ files: [] }))
    if ("files" in list) for (const name of list.files) {
      names.add(name)
      const stem = name.slice(0, -3).toLowerCase()
      const owner = prefixes.find(({ key }) => stem === key || (stem.startsWith(key) &&
        /^[-_ .]/.test(stem.slice(key.length)) && !/^\.\d/.test(stem.slice(key.length))))?.card
      if (owner ? !inScope.has(owner.id) : project || branch) continue
      const note = await context_io(dir, { op: "read", name }).catch(() => null)
      if (!note || !("content" in note)) continue
      indexed.add(name)
      const root = owner && (ancestors(cards, owner)[0] ?? owner)
      const staleness = owner && archived.has(owner.id) ? "archived_or_dropped" : "current"
      const timestamp = lstatSync(join(dir, ".desk/context", name), { throwIfNoEntry: false })?.mtime.toISOString() ?? null
      let i = 0
      for (const section of note.content.split(/(?=^#{2,3}[ \t]+)/m)) {
        const heading = section.match(/^#{2,3}[ \t]+(.+)/)?.[1].trim() ?? null
        for (const piece of parts(section.trim())) {
          add({ chunk_id: "context:" + name + ":" + i++, chunk_kind: "context", card_id: null, code: null,
            project: root?.code ?? null, title: name, record_id: null, detail_index: null, context_file: name,
            heading, timestamp, status: null, is_latest_record: null, staleness,
            staleness_label: labels[staleness], snippet: "", scores: {},
            backlink: { tool: "context_io", args: { op: "read", name } } },
          heading && !piece.startsWith("#") ? heading + "\n" + piece : piece)
        }
      }
    }
  }
  const ids = new Set(cards.map(c => c.id))
  function retain(id: string) {
    const [key, name] = id.split(":")
    return key === "context" ? input.include_contexts === false || (names.has(name) && !indexed.has(name)) :
      ids.has(key) && !inScope.has(key)
  }
  return { chunks, retain }
}

export function tokenize(text: string) {
  const tokens: string[] = []
  for (const [s] of text.toLowerCase().matchAll(/[a-z0-9_]+(?:[.-][a-z0-9_]+)*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    if (/^[a-z0-9_]/.test(s)) tokens.push(s)
    else {
      const chars = [...s]
      chars.forEach((c, i) => {
        tokens.push(c)
        if (i) tokens.push(chars[i - 1] + c)
      })
    }
  }
  return tokens
}

function lexical(chunks: Chunk[], terms: Set<string>) {
  const df = new Map<string, number>()
  let total = 0
  const docs = chunks.map(chunk => {
    const tokens = tokenize(chunk.text)
    total += tokens.length
    const tf = new Map<string, number>()
    for (const word of tokens) if (terms.has(word)) tf.set(word, (tf.get(word) ?? 0) + 1)
    for (const word of tf.keys()) df.set(word, (df.get(word) ?? 0) + 1)
    return { chunk, tf, length: tokens.length }
  })
  for (const { chunk, tf, length } of docs) {
    let score = 0
    for (const [word, count] of tf) {
      const n = df.get(word)!
      const idf = Math.log1p((docs.length - n + .5) / (n + .5))
      score += idf * count * 2.5 / (count + 1.5 * (.25 + .75 * length * docs.length / total))
    }
    chunk.hit.scores.bm25 = score
  }
  return chunks.filter(c => c.hit.scores.bm25! > 0).sort((a, b) => b.hit.scores.bm25! - a.hit.scores.bm25!)
}

const dim = 512
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
type Entry = { hash: string; vector: Float32Array }
function cache(dir: string) {
  const folder = join(dir, ".desk/.cache/librarian")
  const manifest = join(folder, "manifest.json")
  const vectors = join(folder, "vectors.f32")
  function guard(create: boolean) {
    for (const path of [join(dir, ".desk"), join(dir, ".desk/.cache"), folder]) {
      if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
      if (!lstatSync(path).isDirectory()) throw new Error("Unsafe cache directory")
    }
  }
  function read(): Map<string, Entry> {
    try {
      guard(false)
      if (!lstatSync(manifest).isFile() || !lstatSync(vectors).isFile()) return new Map()
      const meta = JSON.parse(readFileSync(manifest, "utf8"))
      const bytes = readFileSync(vectors)
      if (meta.dim !== dim || bytes.length !== meta.entries.length * dim * 4 || sha(bytes) !== meta.digest) return new Map()
      const all = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
      return new Map(meta.entries.map(({ id, hash }: { id: string; hash: string }, i: number) =>
        [id, { hash, vector: all.subarray(i * dim, (i + 1) * dim) }]))
    } catch { return new Map() }
  }
  function save(rows: Map<string, Entry>) {
    try {
      guard(true)
      const all = new Float32Array(rows.size * dim)
      const entries = Array.from(rows, ([id, { hash, vector }], i) => {
        all.set(vector, i * dim)
        return { id, hash }
      })
      const bytes = Buffer.from(all.buffer)
      const suffix = "." + randomUUID() + ".tmp"
      // Publish manifest last. Digest rejects interrupted or interleaved replacements.
      try {
        writeFileSync(vectors + suffix, bytes, { flag: "wx", mode: 0o600 })
        writeFileSync(manifest + suffix, JSON.stringify({ dim, entries, digest: sha(bytes) }), { flag: "wx", mode: 0o600 })
        renameSync(vectors + suffix, vectors)
        renameSync(manifest + suffix, manifest)
      } finally {
        rmSync(vectors + suffix, { force: true })
        rmSync(manifest + suffix, { force: true })
      }
    } catch { /* The index is disposable. */ }
  }
  return { read, save }
}

async function embed(provider: LibrarianProvider, texts: string[]) {
  const response = await provider.embed(texts, { dim })
  if (response.dim !== dim || response.vectors.length !== texts.length) throw new Error("Invalid embedding shape")
  return response.vectors.map(row => {
    if (row.length !== dim || !row.every(Number.isFinite)) throw new Error("Invalid embedding")
    const norm = Math.hypot(...row)
    if (!norm || !Number.isFinite(norm)) throw new Error("Invalid embedding norm")
    return Float32Array.from(row, n => n / norm)
  })
}

async function semantic(dir: string, scope: Awaited<ReturnType<typeof collect>>, provider: LibrarianProvider,
  query: string, rebuild: boolean) {
  const store = cache(dir)
  const rows = store.read()
  const live = new Set(scope.chunks.map(c => c.hit.chunk_id))
  let dirty = false
  for (const id of rows.keys()) if (!live.has(id) && !scope.retain(id)) {
    rows.delete(id)
    dirty = true
  }
  const missing = scope.chunks.filter(c => rebuild || rows.get(c.hit.chunk_id)?.hash !== sha(c.document))
  for (let i = 0; i < missing.length; i += 256) {
    const batch = missing.slice(i, i + 256)
    const vectors = await embed(provider, batch.map(c => c.document))
    batch.forEach((c, j) => rows.set(c.hit.chunk_id, { hash: sha(c.document), vector: vectors[j] }))
  }
  if (dirty || missing.length) store.save(rows)
  if (!scope.chunks.length) return []
  const [q] = await embed(provider, [
    "Instruct: Given a project research or engineering query, retrieve relevant historical task records, failed attempts, decisions, and context notes\nQuery: " + query])
  for (const { hit } of scope.chunks) {
    const v = rows.get(hit.chunk_id)!.vector
    let score = 0
    for (let i = 0; i < dim; i++) score += v[i] * q[i]
    hit.scores.vector = score
  }
  return [...scope.chunks].sort((a, b) => b.hit.scores.vector! - a.hit.scores.vector!)
}

export async function searchHistory(dir: string, input: SearchHistoryInput, provider?: LibrarianProvider): Promise<SearchHistoryResult> {
  const query = input.query.trim()
  const limit = input.limit ?? 8
  if (!query || !Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected query and positive integer limit")
  const scope = await collect(dir, input)
  const terms = new Set(tokenize(query))
  const bm = lexical(scope.chunks, terms)
  function finish(mode: SearchHistoryResult["mode"], ranked: Chunk[], degraded_reason?: string): SearchHistoryResult {
    const hits = ranked.slice(0, limit).map(({ hit, text }) => {
      const clean = text.replace(/\s+/g, " ")
      const lower = clean.toLowerCase()
      let match = lower.indexOf(query.toLowerCase())
      if (match < 0) for (const term of terms) {
        match = lower.indexOf(term)
        if (match >= 0) break
      }
      const start = Math.max(0, match - 80)
      return { ...hit, snippet: clean.slice(start, start + 260) }
    })
    return { mode, hits, ...(degraded_reason ? { degraded_reason } : {}) }
  }
  if (input.bm25_only || input.bm25Only || !provider) return finish("bm25_only", bm)
  let vec: Chunk[]
  try {
    vec = await semantic(dir, scope, provider, query, !!(input.rebuild_index || input.rebuildIndex))
  } catch (error) { return finish("bm25_only", bm, String(error)) }
  const union = new Set<Chunk>()
  for (const list of [bm, vec]) list.slice(0, 50).forEach((c, i) => {
    union.add(c)
    c.hit.scores.rrf = (c.hit.scores.rrf ?? 0) + 1 / (61 + i)
  })
  const candidates = [...union].sort((a, b) => b.hit.scores.rrf! - a.hit.scores.rrf!).slice(0, 16)
  if (!candidates.length) return finish("hybrid_rrf", [])
  try {
    const { results } = await provider.rerank(query, candidates.map(c => c.document), { topN: limit })
    if (!results.length || new Set(results.map(r => r.index)).size !== results.length ||
        results.some(r => !Number.isInteger(r.index) || !candidates[r.index] || !Number.isFinite(r.relevance_score))) {
      throw new Error("Invalid rerank results")
    }
    return finish("hybrid_rerank", results.map(({ index, relevance_score }) => {
      const c = candidates[index]
      c.hit.scores.rerank = relevance_score
      return c
    }))
  } catch (error) { return finish("hybrid_rrf", candidates, String(error)) }
}
