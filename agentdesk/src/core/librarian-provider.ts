import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import http from "node:http"
import path from "node:path"
import { z } from "zod"
import { readMachineConfig, toolHubScript } from "./config.js"
import type { LibrarianProvider } from "./types.js"

export class LibrarianProviderError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(message)
    this.name = "LibrarianProviderError [" + code + "]"
  }
}

const embedded = z.object({ vectors: z.array(z.array(z.number()).length(512)), dim: z.literal(512), count: z.number() })
const ranked = z.object({ results: z.array(z.object({ index: z.int().nonnegative(), relevance_score: z.number() })) })

export function configuredProvider() {
  return toolHubScript() ? createToolHubLibrarianProvider() : undefined
}

export function createToolHubLibrarianProvider(launch = spawn): LibrarianProvider {
  const machine = (() => { try { return readMachineConfig() } catch { return {} } })()
  const cfgPython = typeof machine.pythonPath === "string" ? machine.pythonPath.trim() : ""
  const python = process.env.AGENTDESK_PYTHON?.trim() || cfgPython || (process.platform === "win32" ? "python" : "python3")
  const script = toolHubScript(machine)
  const wait = process.env.AGENTDESK_LIBRARIAN_WAIT_MS || "8000"
  const timeout = Number(process.env.AGENTDESK_LIBRARIAN_TIMEOUT_MS) || 45000
  const waitSec = Math.max(1, Math.min(120, Math.ceil(Number(wait) / 1000) || 8))
  const deadlineSec = Math.max(1, Math.min(120, Math.ceil(timeout / 1000) || 45))

  function runtimeDir(): string {
    return process.env.LOCALTOOLHUB_RUNTIME_DIR?.trim() ||
      (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "LocalToolHub") : "")
  }

  function readGatewayAuth(): { port: number; instanceId: string; token: string } | null {
    if (process.env.AGENTDESK_DISABLE_GATEWAY_FASTPATH === "1" || launch !== spawn) return null
    const rt = runtimeDir()
    if (!rt) return null
    try {
      const stateRaw = readFileSync(path.join(rt, "gateway_state.json"), "utf8")
      const tokenRaw = readFileSync(path.join(rt, "secrets", "gateway_token.json"), "utf8")
      const state = JSON.parse(stateRaw)
      const tok = JSON.parse(tokenRaw)
      const port = Number(state?.port)
      const instanceId = typeof state?.instance_id === "string" ? state.instance_id : ""
      const token = typeof tok?.token === "string" ? tok.token : ""
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !instanceId || token.length < 32) return null
      return { port, instanceId, token }
    } catch {
      return null
    }
  }

  function httpJson(
    method: "GET" | "POST",
    port: number,
    route: string,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new LibrarianProviderError("ABORTED", "Request cancelled", true))
      const payload = body !== null ? Buffer.from(body, "utf8") : null
      const reqHeaders: Record<string, string> = { ...headers }
      if (payload !== null) reqHeaders["Content-Length"] = String(payload.byteLength)
      const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: reqHeaders }, res => {
        const chunks: Buffer[] = []
        res.on("data", c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) })
          } catch {
            resolve({ status: res.statusCode ?? 0, json: null })
          }
        })
      })
      const onAbort = () => {
        req.destroy(new LibrarianProviderError("ABORTED", "Request cancelled", true))
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => {
        req.destroy(new LibrarianProviderError("TIMEOUT", "Gateway request timed out", true))
      }, timeoutMs)
      req.on("close", () => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener("abort", onAbort)
      })
      req.on("error", err => reject(err))
      if (payload !== null) req.write(payload)
      req.end()
    })
  }

  async function tryGateway<T>(
    route: string,
    body: object,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<{ data: T; actual_device: string | null; elapsed_ms: number | null } | null> {
    const auth = readGatewayAuth()
    if (!auth) return null
    const started = Date.now()
    try {
      const health = await httpJson("GET", auth.port, "/health", { Host: `127.0.0.1:${auth.port}` }, null, 800, signal)
      if (health.status !== 200 || health.json?.instance_id !== auth.instanceId) return null
      const res = await httpJson(
        "POST",
        auth.port,
        route,
        {
          Host: `127.0.0.1:${auth.port}`,
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
          "X-ToolHub-Priority": "search",
          "X-Request-Wait-Sec": String(waitSec),
          "X-Request-Deadline-Sec": String(deadlineSec),
        },
        JSON.stringify(body),
        timeout,
        signal,
      )
      if (res.status !== 200 || !res.json) return null
      const payload = res.json.toolhub ?? res.json
      const parsed = schema.safeParse(payload)
      if (!parsed.success) return null
      const elapsed = typeof res.json.toolhub?.elapsed_ms === "number" ? res.json.toolhub.elapsed_ms : (Date.now() - started)
      const dev = typeof res.json.toolhub?.actual_device === "string" ? res.json.toolhub.actual_device : "gpu:0"
      return { data: parsed.data, actual_device: dev, elapsed_ms: elapsed }
    } catch (err) {
      if (signal?.aborted || (err instanceof LibrarianProviderError && err.code === "ABORTED")) {
        throw new LibrarianProviderError("ABORTED", "Request cancelled", true)
      }
      return null
    }
  }

  function run<T>(tool: string, flags: string[], input: object, schema: z.ZodType<T>, signal?: AbortSignal) {
    return new Promise<{ data: T; actual_device: string | null; elapsed_ms: number | null }>((resolve, reject) => {
      const fail = (code: string, message: string, retry = false) =>
        reject(new LibrarianProviderError(code, message, retry))
      if (signal?.aborted) return fail("ABORTED", "Request cancelled", true)
      if (!script) return fail("TOOLHUB_UNAVAILABLE", "Configure AGENTDESK_TOOLHUB_SCRIPT or toolHubScript in ~/.agentdesk.json")
      let child
      try {
        child = launch(python, ["-B", script, "run", tool, "--input-json", "-", ...flags,
          "--wait-ms", wait, "--source", "cli", "--json"], { windowsHide: true, signal,
          env: { ...process.env, PYTHONIOENCODING: "utf-8" } })
      } catch (error) { return fail("SPAWN_ERROR", String(error)) }
      const timer = setTimeout(() => {
        fail("TIMEOUT", "ToolHub timed out", true)
        child.kill()
      }, timeout)
      let output = ""
      child.stderr.resume()
      child.stdout.setEncoding("utf8").on("data", s => { output += s })
      child.on("error", err => {
        clearTimeout(timer)
        fail(signal?.aborted ? "ABORTED" : "SPAWN_ERROR", err.message, true)
      })
      child.on("close", code => {
        clearTimeout(timer)
        let json
        try { json = JSON.parse(output) } catch {
          return fail(code ? "EXIT_ERROR" : "INVALID_JSON", "Invalid ToolHub output (exit " + code + ")")
        }
        if (json?.ok === false) return fail(json.error?.code ?? "TOOL_ERROR",
          json.error?.message ?? "ToolHub failed", json.error?.retryable === true)
        if (code !== 0) return fail("EXIT_ERROR", "ToolHub exit " + code, true)
        const parsed = schema.safeParse(json?.result)
        if (!parsed.success || json?.ok !== true) return fail("INVALID_RESULT", "Invalid ToolHub response")
        resolve({ data: parsed.data, actual_device: json.actual_device ?? null, elapsed_ms: json.metrics?.elapsed_ms ?? null })
      })
      // Early tool failures can close stdin before the structured error arrives.
      child.stdin.on("error", () => {}).end(JSON.stringify(input))
    })
  }

  return {
    async embed(texts, options) {
      const vectors: number[][] = []
      let device = null, elapsed: number | null = null
      for (let i = 0; i < texts.length; i += 256) {
        const batch = texts.slice(i, i + 256)
        const fast = await tryGateway(
          "/v1/embeddings",
          { input: batch, dimensions: 512, normalize: true },
          embedded,
          options?.signal,
        )
        const res = fast ?? await run("ai.embed", ["--dim", "512"], { texts: batch, dimensions: 512, normalize: true },
          embedded, options?.signal)
        if (res.data.count !== batch.length || res.data.vectors.length !== batch.length)
          throw new LibrarianProviderError("INVALID_RESULT", "Embedding count mismatch", false)
        vectors.push(...res.data.vectors)
        device = res.actual_device
        if (res.elapsed_ms != null) elapsed = (elapsed ?? 0) + res.elapsed_ms
      }
      return { vectors, dim: 512, actual_device: device, elapsed_ms: elapsed }
    },
    async rerank(query, documents, options) {
      const top_n = options?.topN ?? documents.length
      const fast = await tryGateway(
        "/v1/rerank",
        { query, documents, top_n },
        ranked,
        options?.signal,
      )
      const { data, ...metrics } = fast ?? await run("ai.rerank", ["--top-n", String(top_n)],
        { query, documents, top_n }, ranked, options?.signal)
      return { ...data, ...metrics }
    },
  }
}
