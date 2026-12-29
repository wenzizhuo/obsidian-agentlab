import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { randomBytes } from "node:crypto"
import { withWriteLock } from "./lock.js"
import type { Actor, Card, CardStatus, HubDisplayState, UpsertCardInput, AppendRecordInput, CardRecord } from "./types.js"

export function writeFileAtomic(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp"
  try {
    writeFileSync(tmp, content, { flag: "wx", mode: 0o600 })
    for (let attempt = 0; ; attempt++) {
      try { renameSync(tmp, path); return }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error
        const until = Date.now() + 4 * (attempt + 1)
        // Electron renderers may disallow Atomics.wait on the main thread.
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4 * (attempt + 1)) }
        catch { while (Date.now() < until) { /* bounded fallback */ } }
      }
    }
  } finally { rmSync(tmp, { force: true }) }
}

const collator = new Intl.Collator("en", { numeric: true })
export const compareCodes = (a: string, b: string) => collator.compare(a, b)
const cardsDir = (dir: string) => join(dir, ".desk", "cards")

export function loadCards(dir: string): Card[] {
  const folder = cardsDir(dir)
  return readdirSync(folder).filter(name => name.endsWith(".json")).map(name => {
    const card: Card = JSON.parse(readFileSync(join(folder, name), "utf8"))
    if (!/^[a-z0-9]{8}$/.test(card.id) || card.id + ".json" !== name) {
      throw new Error("Invalid card filename: " + name)
    }
    return card
  }).sort((a, b) => compareCodes(a.code, b.code))
}

export function saveCard(dir: string, card: Card) {
  writeFileAtomic(join(cardsDir(dir), card.id + ".json"), JSON.stringify(card, null, 2) + "\n")
}

export function resolveRef(cards: Card[], ref: string): Card {
  const match = cards.find(c => c.id === ref || c.code === ref)
  if (!match) throw new Error("Unknown card: " + ref)
  return match
}
export const asRef = ({ id, code, title }: Card) => ({ id, code, title })
export const children = (cards: Card[], parent: string) =>
  cards.filter(c => c.parent === parent).sort((a, b) => compareCodes(a.code, b.code))

export function ancestors(cards: Card[], card: Card): Card[] {
  const chain: Card[] = []
  const seen = new Set([card.id])
  while (card.parent !== null) {
    card = resolveRef(cards, card.parent)
    if (seen.has(card.id)) throw new Error("Parent cycle")
    seen.add(card.id)
    chain.unshift(card)
  }
  return chain
}

export const ACTIVE_TASK_STATUSES = ["review", "doing", "running", "open", "paused"] as const
export const isActiveTaskStatus = (status: CardStatus) => ACTIVE_TASK_STATUSES.some(s => s === status)

export function descendantCards(cards: Card[], hub: Card): Card[] {
  const byParent = new Map<string, Card[]>()
  for (const card of cards) {
    if (!card.parent) continue
    const group = byParent.get(card.parent) ?? []
    group.push(card)
    byParent.set(card.parent, group)
  }
  const result = [...(byParent.get(hub.id) ?? [])]
  for (const child of result) {
    if (child.id === hub.id) throw new Error("Parent cycle")
    result.push(...(byParent.get(child.id) ?? []))
  }
  return result
}
export function activeDescendantTasks(cards: Card[], hub: Card) {
  return descendantCards(cards, hub).filter(c => c.kind === "task" && isActiveTaskStatus(c.status))
}
export function activeDescendantHubs(cards: Card[], hub: Card) {
  return descendantCards(cards, hub).filter(c => c.kind === "hub" && c.status === "active")
}
export function deriveHubState(cards: Card[], hub: Card, activeCount = activeDescendantTasks(cards, hub).length): HubDisplayState {
  return hub.status === "archived" ? "archived" : activeCount ? "active" : "idle"
}

function uniqueId(prefix: string, length: number, used: (id: string) => boolean) {
  for (;;) {
    const id = prefix + randomBytes(length).toString("hex").slice(0, length)
    if (!used(id)) return id
  }
}

function validateCodes(cards: Card[]) {
  const used = new Set(cards.map(c => c.id))
  for (const { code } of cards) {
    if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(code)) throw new Error("Invalid code: " + code)
    if (used.has(code)) throw new Error("Duplicate code: " + code)
    used.add(code)
  }
}

function nextCode(cards: Card[], parent: Card) {
  let max = 0
  for (const child of children(cards, parent.id)) {
    const suffix = child.code.match(/\.(\d+)$/)
    if (suffix) max = Math.max(max, Number(suffix[1]))
  }
  return parent.code + "." + (max + 1)
}

function transition(card: Card, status: CardStatus, now: string) {
  const allowed = card.kind === "hub" ? ["active", "archived"] :
    [...ACTIVE_TASK_STATUSES, "done", "dropped"]
  if (!allowed.includes(status)) throw new Error("Invalid status for " + card.kind)
  card.status = status
  card.completed_at = status === "done" ? card.completed_at ?? now : null
  card.updated_at = now
}

function validateActor(actor?: Actor) {
  if (actor === undefined) return
  if (!actor || typeof actor !== "object" || Array.isArray(actor) ||
    (actor.env !== undefined && !["web", "local", "human"].includes(actor.env)) ||
    [actor.client, actor.provider, actor.model, actor.effort].some(v => v !== undefined && typeof v !== "string")) {
    throw new Error("Invalid actor")
  }
}

function patchRecord(record: CardRecord, patch: Partial<CardRecord>) {
  for (const field of ["summary", "details", "ai_detail", "actor", "collaborators"] as const) {
    if (patch[field] !== undefined) Object.assign(record, { [field]: patch[field] })
  }
  if (!record.summary?.trim()) throw new Error("Record summary required")
  validateActor(record.actor)
  if (record.collaborators !== undefined) {
    if (!Array.isArray(record.collaborators)) throw new Error("Invalid collaborators")
    for (const member of record.collaborators) {
      if (!member?.role?.trim()) throw new Error("Collaborator role required")
      validateActor(member.actor)
    }
  }
  if (record.details !== undefined && (!Array.isArray(record.details) ||
    record.details.some(d => typeof d?.title !== "string" || typeof d.body !== "string"))) {
    throw new Error("Invalid record details")
  }
}

// Validate the draft and plan the entire transition before touching shared cards.
function commit(cards: Card[], existing: Card | undefined, draft: Card, status?: CardStatus) {
  const now = draft.updated_at
  const chain = ancestors(cards, draft)
  let related: Card[] = []
  if (draft.kind === "hub" && status === "archived") {
    const blockers = activeDescendantTasks(cards, draft)
    if (blockers.length) {
      const examples = blockers.slice(0, 3).map(c => c.code + " " + c.title + " [" + c.status + "]")
      throw new Error("无法归档：仍有 " + blockers.length + " 个活跃任务：" + examples.join("、"))
    }
    if (existing?.status === "active") related = activeDescendantHubs(cards, draft)
  } else {
    const moved = !existing || existing.parent !== draft.parent
    const wake = draft.kind === "hub"
      ? draft.status === "active" && (moved || existing?.status === "archived")
      : isActiveTaskStatus(draft.status) && (moved || status !== undefined)
    if (wake) related = chain.filter(c => c.kind === "hub" && c.status === "archived")
  }
  const card = existing ? Object.assign(existing, draft) : draft
  if (!existing) cards.push(card)
  for (const hub of related) transition(hub, status === "archived" ? "archived" : "active", now)
  return { card, changed: [card, ...related] }
}

export function upsert(cards: Card[], input: UpsertCardInput) {
  if ("delete_record" in input || "remove_record" in input || "records" in input || input.edit_record === null) {
    throw new Error("Record deletion is forbidden")
  }
  const now = new Date().toISOString()
  const existing = input.ref === undefined ? undefined : resolveRef(cards, input.ref)
  const oldChain = existing ? ancestors(cards, existing) : []
  const parentRef = input.parent === undefined ? existing?.parent ?? null : input.parent
  const parent = parentRef === null ? null : resolveRef(cards, parentRef)
  if (parent && parent.kind !== "hub") throw new Error("Parent must be a hub")
  const kind = input.kind ?? existing?.kind ?? "task"
  if (!["task", "hub"].includes(kind) || (existing && existing.kind !== kind)) throw new Error("Invalid kind")
  if (!parent && kind !== "hub") throw new Error("Root must be a hub")
  if (!existing && !parent && !input.code) throw new Error("Root hub requires code")
  if (existing && input.code !== undefined && input.code !== existing.code) throw new Error("Use new_code to rename")
  if (!existing && input.new_code !== undefined) throw new Error("new_code requires ref")
  const card: Card = existing ? { ...existing, records: existing.records.map(r => ({ ...r })) } : {
    id: uniqueId("", 8, id => cards.some(c => c.id === id || c.code === id) || input.code === id),
    code: input.code ?? nextCode(cards, parent!),
    kind, title: "", parent: null, status: kind === "hub" ? "active" : "open",
    links: [], workspace: null, records: [], created_at: now, updated_at: now, completed_at: null,
  }
  const staged = [...cards.filter(c => c !== existing), card]
  card.parent = parent?.id ?? null
  if (input.new_code !== undefined) card.code = input.new_code
  validateCodes(staged)
  for (const key of ["title", "goal", "current_conclusion", "ai_brief", "workspace"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "string" &&
      !(key === "workspace" && input[key] === null)) throw new Error("Invalid " + key)
    if (input[key] !== undefined) Object.assign(card, { [key]: input[key] })
  }
  if (!card.title.trim()) throw new Error("Card title required")
  if (input.links !== undefined) card.links = input.links.map(ref => resolveRef(staged, ref).id)
  if (input.edit_record !== undefined) {
    const edit = input.edit_record
    const allowed = ["record_id", "summary", "details", "ai_detail", "actor", "collaborators"]
    if (Object.keys(edit).some(key => !allowed.includes(key))) {
      throw new Error("Record deletion or immutable field edit forbidden")
    }
    const record = card.records.find(r => r.id === edit.record_id)
    if (!record) throw new Error("Unknown record: " + edit.record_id)
    patchRecord(record, edit)
  }
  transition(card, input.status ?? card.status, now)
  return { ...commit(cards, existing, card, input.status), oldChain, created: !existing }
}

export function append(cards: Card[], input: AppendRecordInput) {
  const existing = resolveRef(cards, input.ref)
  const card = { ...existing, records: [...existing.records] }
  const at = new Date().toISOString()
  const id = uniqueId("r_", 6, id => card.records.some(r => r.id === id))
  const record = { id, at, summary: input.summary }
  patchRecord(record, input)
  card.records.push(record)
  if (input.current_conclusion !== undefined) {
    if (typeof input.current_conclusion !== "string") throw new Error("Invalid current_conclusion")
    card.current_conclusion = input.current_conclusion
  }
  transition(card, input.status ?? card.status, at)
  return { ...commit(cards, existing, card, input.status), record_id: id }
}

export function reprefixHubStore(dir: string, ref: string, prefix: string,
  render?: (cards: Card[]) => void) {
  return withWriteLock(dir, () => {
    const cards = loadCards(dir)
    const hub = resolveRef(cards, ref)
    if (hub.kind !== "hub") throw new Error("Expected hub")
    const old = hub.code
    const changed = cards.filter(c => c === hub ||
      (c.code.startsWith(old + ".") && ancestors(cards, c).includes(hub)))
    const now = new Date().toISOString()
    for (const card of changed) {
      card.code = prefix + card.code.slice(old.length)
      card.updated_at = now
    }
    validateCodes(cards)
    for (const card of changed) saveCard(dir, card)
    render?.(cards)
    return { changed: changed.length }
  })
}
