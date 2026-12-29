export type CardKind = "hub" | "task"
export type HubStatus = "active" | "archived"
export type TaskStatus = "review" | "doing" | "running" | "open" | "paused" | "done" | "dropped"
export type CardStatus = HubStatus | TaskStatus
export interface Actor {
  env?: "web" | "local" | "human"
  client?: string
  provider?: string
  model?: string
  effort?: string
}
export interface Collaborator { actor?: Actor; role: string }
export interface RecordDetail { title: string; body: string }
export interface CardRecord {
  id: string
  at: string
  actor?: Actor
  collaborators?: Collaborator[]
  summary: string
  details?: RecordDetail[]
  ai_detail?: string
}
export interface Card {
  id: string
  code: string
  kind: CardKind
  title: string
  parent: string | null
  status: CardStatus
  goal?: string
  current_conclusion?: string
  ai_brief?: string
  links: string[]
  workspace: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  records: CardRecord[]
}
export type CardRef = Pick<Card, "id" | "code" | "title">
export type CardHeaderMeta = CardRef & Pick<Card, "kind" | "status" | "updated_at">
export type CardSummary = CardHeaderMeta & Pick<Card, "parent" | "completed_at" | "current_conclusion">
export interface OverviewInput { hub?: string; include_done?: boolean }
export type ProjectTask = CardSummary & { project: CardRef | null }
export interface GlobalOverview {
  projects: (CardRef & Pick<Project, "status" | "counts">)[]
  active_tasks: ProjectTask[]
}
export interface HubOverview { hub: CardHeaderMeta; cards: CardSummary[] }
export type OverviewResult = GlobalOverview | HubOverview
export interface ReadCardInput { ref: string; full?: boolean; record_id?: string }
export interface ReadCardResult extends Omit<Card, "parent" | "links" | "records"> {
  parent: CardRef | null
  links: CardRef[]
  ancestors: (CardRef & Pick<Card, "goal" | "current_conclusion" | "ai_brief">)[]
  effective_workspace: string | null
  available_contexts: string[]
  records: (Omit<CardRecord, "details"> & {
    details: { index: number; title: string; body?: string }[]
  })[]
}
type RecordFields = Omit<CardRecord, "id" | "at">
export interface UpsertCardInput extends Partial<Pick<Card, "code" | "kind" | "title" | "parent" |
  "status" | "goal" | "current_conclusion" | "ai_brief" | "links" | "workspace">> {
  ref?: string
  new_code?: string
  edit_record?: Partial<RecordFields> & { record_id: string }
}
export type UpsertCardResult = CardHeaderMeta & { created: boolean }
export interface AppendRecordInput extends RecordFields {
  ref: string
  current_conclusion?: string
  status?: CardStatus
}
export type AppendRecordResult = CardHeaderMeta & { record_id: string }
export type ContextIoInput = { op: "list" } | { op: "read"; name: string } |
  { op: "write"; name: string; content: string }
export type ContextIoResult = { files: string[] } | { name: string; content: string }
export type ActiveCounts = Record<Exclude<TaskStatus, "done" | "dropped">, number>
export type Stats = ActiveCounts & { done_7d: number }
export type Project = CardSummary & { counts: Stats }
export type HubDisplayState = "active" | "idle" | "archived"
export interface HubHeaderInfo {
  status: CardStatus
  hub_state: HubDisplayState
  active_task_count: number
  active_subhub_count: number
}
export interface IdleHub extends CardSummary {
  project: CardRef | null
  depth: number
  done_count: number
  dropped_count: number
  active_subhub_count: number
  latest_activity_at: string | null
}
export interface WorkbenchData {
  archived_projects: Project[]
  idle_hubs: IdleHub[]
  stats: Stats
  active_projects: Project[]
  silent_projects: Project[]
  active_tasks: ProjectTask[]
  archive: { done_7d: ProjectTask[]; done_all: ProjectTask[]; dropped: ProjectTask[] }
}
export interface DirectoryNode extends CardSummary, Partial<Omit<HubHeaderInfo, "status">> {
  dropped: boolean
  counts?: ActiveCounts
  children: DirectoryNode[]
}
export interface DirectoryData { hub: CardHeaderMeta & Partial<HubHeaderInfo>; children: DirectoryNode[] }

export type LibrarianChunkKind = "card_meta" | "record" | "context"
export type LibrarianMode = "hybrid_rerank" | "hybrid_rrf" | "bm25_only"
export type LibrarianStaleness = "current" | "historical_record" | "completed_card" | "archived_or_dropped" | "paused"
export interface SearchHistoryInput {
  query: string
  project?: string
  ancestor?: string
  limit?: number
  include_archived?: boolean
  include_contexts?: boolean
  bm25_only?: boolean
  bm25Only?: boolean
  rebuild_index?: boolean
  rebuildIndex?: boolean
}
export interface SearchHistoryHit {
  chunk_id: string
  chunk_kind: LibrarianChunkKind
  snippet: string
  card_id: string | null
  code: string | null
  title: string
  project: string | null
  record_id: string | null
  detail_index: number | null
  context_file: string | null
  heading: string | null
  timestamp: string | null
  status: CardStatus | null
  is_latest_record: boolean | null
  staleness: LibrarianStaleness
  staleness_label: string
  scores: { bm25?: number; vector?: number; rrf?: number; rerank?: number }
  backlink: { tool: "read_card"; args: ReadCardInput; obsidian_path: string } |
    { tool: "context_io"; args: { op: "read"; name: string } }
}
export interface SearchHistoryResult {
  mode: LibrarianMode
  degraded_reason?: string
  hits: SearchHistoryHit[]
}
interface ProviderMetrics { actual_device?: string | null; elapsed_ms?: number | null }
export interface LibrarianProvider {
  embed(texts: string[], options?: { dim?: number; signal?: AbortSignal }):
    Promise<ProviderMetrics & { vectors: number[][]; dim: number }>
  rerank(query: string, documents: string[], options?: { topN?: number; signal?: AbortSignal }):
    Promise<ProviderMetrics & { results: { index: number; relevance_score: number }[] }>
}
