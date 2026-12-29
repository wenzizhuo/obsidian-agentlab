import { execFile } from "node:child_process"

export type QuotaDisplay = { label: string; primary: string; secondary: string; detail: string }
export type QuotaPool = {
  id: string
  provider: string
  kind?: string
  status: string
  source: string
  level: string
  "5h_level"?: string | null
  weekly_level?: string | null
  effective_pct?: number | null
  soon_reset?: boolean
  balance?: number
  unit?: string
  currency?: string
  effective_window?: string
  display?: QuotaDisplay
  error?: string | null
  [key: string]: unknown
}
export type QuotaPayload = {
  checked_at: string
  pools: QuotaPool[]
  summary: Record<string, string[]>
}
export type QuotaSnapshot = {
  status: "ready" | "loading" | "error"
  refreshing: boolean
  stale: boolean
  checked_at: string | null
  cached_at: string | null
  error: string | null
  pools: QuotaPool[]
  summary: Record<string, string[]> | null
}

function isBase64Json(segment: string): boolean {
  try {
    return Buffer.from(segment, "base64url").toString("utf8").trimStart().startsWith("{")
  } catch {
    return false
  }
}

function redact(text: string) {
  return text
    .replace(/Bearer\s+\S+/gi, "<redacted>")
    .replace(/\b([A-Za-z0-9_-]{3,})\.([A-Za-z0-9_-]{3,})\.([A-Za-z0-9_-]*)\b/g, (full, h) =>
      h.startsWith("eyJ") || isBase64Json(h) ? "<redacted>" : full)
    .replace(/\bsk-[A-Za-z0-9_-]+/gi, "<redacted>")
}

export function sanitizeQuotaError(msg: string): string {
  return redact(msg).replace(/\s+/g, " ").trim().slice(0, 160)
}

// Even successful probes can include provider errors and arbitrary nested metadata.
function cleanPayload(value: unknown): unknown {
  if (typeof value === "string") return redact(value)
  if (Array.isArray(value)) return value.map(cleanPayload)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    redact(key), key === "error" && typeof item === "string" ? sanitizeQuotaError(item) : cleanPayload(item),
  ]))
}

export function commandProbe([executable, ...args]: string[]) {
  return (signal?: AbortSignal): Promise<QuotaPayload> => {
    return new Promise((resolve, reject) => {
      execFile(executable, args,
        { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024, signal }, (err, stdout) => {
          // The script can exit non-zero when every pool reports an error.
          try {
            const parsed = JSON.parse(stdout)
            if (Array.isArray(parsed?.pools)) return resolve(parsed)
          } catch { /* Never include raw stdout in parse errors. */ }
          reject(new Error(sanitizeQuotaError(err?.message ?? "Invalid quota probe output")))
        })
    })
  }
}

export function createQuotaService(options: {
  probe: (signal?: AbortSignal) => Promise<QuotaPayload>
  ttlMs?: number
  retryCooldownMs?: number
}) {
  const probe = options.probe
  const ttlMs = options?.ttlMs ?? 150_000
  const retryCooldownMs = options?.retryCooldownMs ?? 10_000
  let inFlight: Promise<void> | null = null
  let activeAbort: AbortController | null = null
  let cached: QuotaPayload | null = null
  let cachedAt = 0
  let lastFailureAt = 0
  let lastError: string | null = null
  let disposed = false

  function triggerRefresh() {
    if (disposed || inFlight) return
    const controller = new AbortController()
    activeAbort = controller
    inFlight = Promise.resolve().then(() => {
      if (disposed || controller.signal.aborted) return undefined
      return probe(controller.signal)
    }).then(payload => {
      if (disposed || !payload) return
      cached = cleanPayload(payload) as QuotaPayload
      cachedAt = Date.now()
      lastFailureAt = 0
      lastError = null
    }).catch(err => {
      if (!disposed) {
        lastFailureAt = Date.now()
        lastError = sanitizeQuotaError(err instanceof Error ? err.message : String(err))
      }
    }).finally(() => {
      if (activeAbort === controller) activeAbort = null
      inFlight = null
    })
  }

  function getSnapshot(force = false): QuotaSnapshot {
    const now = Date.now()
    const expired = !cached || now - cachedAt >= ttlMs
    const inCooldown = !cached && lastFailureAt > 0 && now - lastFailureAt < retryCooldownMs
    if (force || (expired && !inCooldown)) triggerRefresh()
    return {
      status: cached ? "ready" : inFlight ? "loading" : "error",
      refreshing: inFlight !== null,
      stale: expired || lastError !== null,
      checked_at: cached?.checked_at ?? null,
      cached_at: cachedAt ? new Date(cachedAt).toISOString() : null,
      error: lastError,
      pools: cached?.pools ?? [],
      summary: cached?.summary ?? null,
    }
  }

  return {
    getSnapshot,
    warmup: triggerRefresh,
    dispose() {
      disposed = true
      activeAbort?.abort()
    },
  }
}
