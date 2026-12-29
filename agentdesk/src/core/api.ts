import { mkdirSync, readdirSync, readFileSync, lstatSync, unlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import type {
  ActiveCounts, IdleHub, HubHeaderInfo, AppendRecordInput, AppendRecordResult, Card, CardHeaderMeta, CardSummary,
  ContextIoInput, ContextIoResult, DirectoryData, DirectoryNode, GlobalOverview, HubOverview, OverviewInput, OverviewResult,
  ReadCardInput, ReadCardResult, Stats, UpsertCardInput, UpsertCardResult, WorkbenchData,
} from "./types.js"
import { withWriteLock } from "./lock.js"
import { ACTIVE_TASK_STATUSES as active, descendantCards, deriveHubState, isActiveTaskStatus, compareCodes,
  ancestors, append, asRef, children, loadCards, reprefixHubStore, resolveRef,
  saveCard, upsert, writeFileAtomic } from "./store.js"
import { affectedCards, renderCard, renderWorkbench } from "./render.js"
import { writeMachineConfig } from "./config.js"

export type * from "./types.js"
export { searchHistory } from "./librarian.js"

function header(card: Card): CardHeaderMeta {
  const { kind, status, updated_at } = card
  return { ...asRef(card), kind, status, updated_at }
}
function summary(card: Card): CardSummary {
  const { parent, completed_at, current_conclusion } = card
  return { ...header(card), parent, completed_at, current_conclusion }
}
function hubOf(cards: Card[], ref: string) {
  const card = resolveRef(cards, ref)
  if (card.kind !== "hub") throw new Error("Expected hub: " + ref)
  return card
}
export function getCardHeaderMeta(dir: string, ref: string, preloaded?: Card[]) {
  return header(resolveRef(preloaded ?? loadCards(dir), ref))
}

export function overview(dir: string, input: OverviewInput & { hub: string }): HubOverview
export function overview(dir: string, input?: OverviewInput & { hub?: undefined }): GlobalOverview
export function overview(dir: string, input: OverviewInput): OverviewResult
export function overview(dir: string, input: OverviewInput = {}): OverviewResult {
  if (input.hub === undefined) {
    const { active_projects, silent_projects, active_tasks } = getWorkbenchData(dir)
    const projects = [...active_projects, ...silent_projects].map(({ id, code, title, status, counts }) =>
      ({ id, code, title, status, counts }))
    return { projects, active_tasks }
  }
  const cards = loadCards(dir)
  const hub = hubOf(cards, input.hub)
  return { hub: header(hub), cards: cards.filter(c =>
    (input.include_done || !["done", "dropped", "archived"].includes(c.status)) &&
    (c === hub || ancestors(cards, c).includes(hub))).map(summary) }
}

function contextDir(dir: string) {
  let folder = dir
  for (const segment of [".desk", "context"]) {
    folder = join(folder, segment)
    if (!lstatSync(folder).isDirectory()) throw new Error("Invalid context directory")
  }
  return folder
}
function validName(name: string) {
  return typeof name === "string" && name.length > 3 && name.endsWith(".md") &&
    !name.includes("..") && !/[\\/:*?"<>|\x00-\x1f]/.test(name) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
}
function listContexts(dir: string) {
  return readdirSync(contextDir(dir), { withFileTypes: true })
    .filter(e => e.isFile() && validName(e.name)).map(e => e.name).sort()
}
export async function context_io(dir: string, input: ContextIoInput): Promise<ContextIoResult> {
  if (input.op === "list") return { files: listContexts(dir) }
  const { name } = input
  if (!validName(name)) throw new Error("Invalid context filename")
  function safePath() {
    const path = join(contextDir(dir), name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) throw new Error("Invalid context file")
    return path
  }
  if (input.op === "read") return { name, content: readFileSync(safePath(), "utf8") }
  if (input.op !== "write" || typeof input.content !== "string") throw new Error("Invalid context operation")
  return withWriteLock(dir, () => {
    writeFileAtomic(safePath(), input.content)
    return { name, content: input.content }
  })
}

export function read_card(dir: string, input: ReadCardInput): ReadCardResult {
  const cards = loadCards(dir)
  const card = resolveRef(cards, input.ref)
  const chain = ancestors(cards, card)
  if (input.record_id !== undefined && !card.records.some(r => r.id === input.record_id)) {
    throw new Error("Unknown record: " + input.record_id)
  }
  return {
    ...card,
    parent: card.parent ? asRef(resolveRef(cards, card.parent)) : null,
    links: card.links.flatMap(id => {
      const target = cards.find(c => c.id === id || c.code === id)
      return target ? [asRef(target)] : []
    }),
    ancestors: chain.map(c => ({ ...asRef(c), goal: c.goal,
      current_conclusion: c.current_conclusion, ai_brief: c.ai_brief })),
    effective_workspace: [...chain, card].findLast(c => c.workspace !== null)?.workspace ?? null,
    available_contexts: listContexts(dir),
    records: card.records.map(({ details, ...record }) => ({
      ...record,
      details: (details ?? []).map(({ title, body }, index) =>
        input.full || input.record_id === record.id ? { index, title, body } : { index, title }),
    })),
  }
}

function render(dir: string, cards: Card[], targets: Iterable<Card> = cards) {
  const vault = join(dir, "vault")
  for (const card of targets) {
    writeFileAtomic(join(vault, "cards", card.id + ".md"), renderCard(card, cards))
  }
  writeFileAtomic(join(vault, "工作台.md"), renderWorkbench())
}

function persist(dir: string, cards: Card[], card: Card, changed: Card[], oldChain: Card[] = [], refresh = false) {
  const targets = new Set<Card>()
  for (const c of changed) {
    for (const target of affectedCards(cards, c, c === card ? oldChain : [], c === card && refresh)) targets.add(target)
  }
  for (const c of changed) saveCard(dir, c)
  render(dir, cards, targets)
}

export function upsert_card(dir: string, input: UpsertCardInput): Promise<UpsertCardResult> {
  return withWriteLock(dir, () => {
    const cards = loadCards(dir)
    const { card, changed, oldChain, created } = upsert(cards, input)
    const refresh = card.kind === "hub" && !created &&
      (input.title !== undefined || input.new_code !== undefined || input.parent !== undefined)
    persist(dir, cards, card, changed, oldChain, refresh)
    return { ...header(card), created }
  })
}
export function append_record(dir: string, input: AppendRecordInput): Promise<AppendRecordResult> {
  return withWriteLock(dir, () => {
    const cards = loadCards(dir)
    const { card, changed, record_id } = append(cards, input)
    persist(dir, cards, card, changed)
    return { ...header(card), record_id }
  })
}

export function getHubHeaderInfo(dir: string, ref: string, preloaded?: Card[]): HubHeaderInfo {
  const cards = preloaded ?? loadCards(dir)
  const hub = hubOf(cards, ref)
  return hubInfo(cards, hub, descendantCards(cards, hub))
}

function hubInfo(cards: Card[], hub: Card, descendants: Card[]): HubHeaderInfo {
  const active_task_count = descendants.filter(c => c.kind === "task" && isActiveTaskStatus(c.status)).length
  const active_subhub_count = descendants.filter(c => c.kind === "hub" && c.status === "active").length
  return { status: hub.status, active_task_count, active_subhub_count,
    hub_state: deriveHubState(cards, hub, active_task_count) }
}

function idleForest(cards: Card[], tasksByHub: Map<string, Card[]>) {
  const idle = new Map<string, IdleHub>()
  const chains = new Map<string, Card[]>()
  const subhubs = new Map<string, number>()
  for (const hub of cards) {
    if (hub.kind !== "hub" || !hub.parent || hub.status !== "active") continue
    const chain = ancestors(cards, hub)
    for (const parent of chain) subhubs.set(parent.id, (subhubs.get(parent.id) ?? 0) + 1)
    const tasks = tasksByHub.get(hub.id) ?? []
    if (tasks.some(t => isActiveTaskStatus(t.status))) continue
    chains.set(hub.id, chain)
    // The group already includes tasks in every child subtree.
    let latest: string | null = null
    for (const t of tasks) {
      const stamp = t.completed_at && t.completed_at > t.updated_at ? t.completed_at : t.updated_at
      if (!latest || stamp > latest) latest = stamp
    }
    idle.set(hub.id, {
      ...summary(hub), project: chain[0] ? asRef(chain[0]) : null, depth: 0,
      done_count: tasks.filter(t => t.status === "done").length,
      dropped_count: tasks.filter(t => t.status === "dropped").length,
      latest_activity_at: latest, active_subhub_count: 0,
    })
  }
  const groups = new Map<string, IdleHub[]>()
  for (const hub of idle.values()) {
    hub.active_subhub_count = subhubs.get(hub.id) ?? 0
    const parent = chains.get(hub.id)!.findLast(c => idle.has(c.id))?.id ?? ""
    const siblings = groups.get(parent) ?? []
    siblings.push(hub)
    groups.set(parent, siblings)
  }
  const result: IdleHub[] = []
  function visit(id: string, depth: number) {
    const siblings = groups.get(id) ?? []
    siblings.sort((a, b) => (b.latest_activity_at ?? "").localeCompare(a.latest_activity_at ?? "") ||
      b.updated_at.localeCompare(a.updated_at) || compareCodes(a.code, b.code))
    for (const hub of siblings) {
      hub.depth = depth
      result.push(hub)
      visit(hub.id, depth + 1)
    }
  }
  visit("", 0)
  return result
}

function counts(tasks: Card[]): ActiveCounts {
  const result = { review: 0, doing: 0, running: 0, open: 0, paused: 0 }
  for (const task of tasks) {
    for (const status of active) if (task.status === status) result[status]++
  }
  return result
}
export function getWorkbenchData(dir: string, preloaded?: Card[]): WorkbenchData {
  const cards = preloaded ?? loadCards(dir)
  const tasks = cards.filter(c => c.kind === "task")
  const now = Date.now()
  const recent = (c: CardSummary) => {
    if (c.status !== "done" || !c.completed_at) return false
    const age = now - Date.parse(c.completed_at)
    return age >= 0 && age <= 7 * 86400000
  }
  const stats = (group: Card[]): Stats => ({ ...counts(group), done_7d: group.filter(recent).length })
  const projects = new Map<string, Card[]>()
  const grouped = tasks.map(task => {
    const chain = ancestors(cards, task)
    const root = chain[0]
    for (const ancestor of chain) {
      const group = projects.get(ancestor.id) ?? []
      group.push(task)
      projects.set(ancestor.id, group)
    }
    return { ...summary(task), project: root ? asRef(root) : null }
  })
  const data: WorkbenchData = {
    archived_projects: [], idle_hubs: idleForest(cards, projects),
    stats: stats(tasks), active_projects: [], silent_projects: [],
    active_tasks: active.flatMap(status => grouped.filter(t => t.status === status)),
    archive: { done_7d: [], done_all: [], dropped: grouped.filter(t => t.status === "dropped") },
  }
  const done = grouped.filter(t => t.status === "done")
    .sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""))
  data.archive.done_all = done
  data.archive.done_7d = done.filter(recent)
  for (const root of cards.filter(c => c.kind === "hub" && c.parent === null)) {
    const totals = stats(projects.get(root.id) ?? [])
    const list = root.status === "archived" ? data.archived_projects : active.some(s => totals[s]) ? data.active_projects : data.silent_projects
    list.push({ ...summary(root), counts: totals })
  }
  return data
}

export function getDirectoryData(dir: string, hubRef: string, preloaded?: Card[]): DirectoryData {
  const cards = preloaded ?? loadCards(dir)
  const hub = hubOf(cards, hubRef)
  const descendants = new Map<string, Card[]>()
  for (const card of cards) {
    for (const parent of ancestors(cards, card)) {
      const group = descendants.get(parent.id) ?? []
      group.push(card)
      descendants.set(parent.id, group)
    }
  }
  function node(card: Card, expand: boolean): DirectoryNode {
    const group = descendants.get(card.id) ?? []
    const direct = card.kind === "hub" ? children(cards, card.id) : []
    return {
      ...summary(card), dropped: card.status === "dropped",
      ...(card.kind === "hub" ? { ...hubInfo(cards, card, group), counts: counts(group) } : {}),
      children: expand ? direct.map(c => node(c, false)) : [],
    }
  }
  return { hub: { ...header(hub), ...hubInfo(cards, hub, descendants.get(hub.id) ?? []) },
    children: children(cards, hub.id).map(c => node(c, true)) }
}

export function initDataDir(dir: string, options: { setDefault?: boolean } = {}) {
  return withWriteLock(dir, () => {
    for (const sub of [".desk/cards", ".desk/context", "vault/cards"]) {
      mkdirSync(join(dir, sub), { recursive: true })
    }
    render(dir, loadCards(dir))
    if (options.setDefault) writeMachineConfig({ dataDir: resolve(dir) })
    return { dataDir: dir }
  })
}
export function rebuildVault(dir: string) {
  return withWriteLock(dir, () => {
    const cards = loadCards(dir)
    render(dir, cards)
    const folder = join(dir, "vault/cards")
    mkdirSync(folder, { recursive: true })
    const live = new Set(cards.map(c => c.id + ".md"))
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md") && !live.has(entry.name)) {
        unlinkSync(join(folder, entry.name))
      }
    }
    return { count: cards.length }
  })
}
export function reprefixHub(dir: string, ref: string, prefix: string) {
  return reprefixHubStore(dir, ref, prefix, cards => render(dir, cards))
}
