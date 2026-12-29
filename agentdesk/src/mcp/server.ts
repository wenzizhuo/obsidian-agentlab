import { searchHistory, type LibrarianProvider } from "../core/api.js"
import { configuredProvider } from "../core/librarian-provider.js"
import { createServer } from "node:http"
import { timingSafeEqual, randomBytes } from "node:crypto"
import { once } from "node:events"
import { readFileSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import { overview, read_card, upsert_card, append_record, context_io } from "../core/api.js"
import { readMachineConfig, quotaCommand } from "../core/config.js"
import { writeFileAtomic } from "../core/store.js"
import { createOAuth, type AuthContext, type OAuthConfig } from "./oauth.js"
import { commandProbe, createQuotaService, type QuotaPayload } from "./quota.js"

const str = z.string()
const optional = str.optional()
const status = z.enum(["active", "archived", "review", "doing", "running", "open", "paused", "done", "dropped"]).optional()
const actor = z.strictObject({ env: z.enum(["web", "local", "human"]).optional(), client: optional,
  provider: optional, model: optional, effort: optional }).optional()
const record = {
  actor, collaborators: z.array(z.strictObject({ actor, role: str })).optional(),
  details: z.array(z.strictObject({ title: str, body: str })).optional(), ai_detail: optional,
}
const result = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] })

const searchSchema = z.strictObject({
  query: str.trim().min(1), project: optional, ancestor: optional, limit: z.int().positive().optional(),
  bm25_only: z.boolean().optional(), include_archived: z.boolean().optional(), include_contexts: z.boolean().optional(),
})
function tools(dir: string, auth: AuthContext, provider?: LibrarianProvider) {
  const server = new McpServer({ name: "agentdesk", version: "0.1.0" })
  function requireWrite() {
    if (!auth.writable) throw new Error("Write scope required")
  }
  server.registerTool("overview", { description: "List projects and active tasks or inspect a hub subtree.",
    inputSchema: z.strictObject({ hub: optional, include_done: z.boolean().optional() }) },
    input => result(overview(dir, input)))
  server.registerTool("search_history", {
    description: "Search historical evidence. Scoped notes require a filename prefix matching a card code, ID or project slug. Follow backlinks to verify.",
    annotations: { readOnlyHint: true }, inputSchema: searchSchema },
    async input => result(await searchHistory(dir, input, provider)))
  server.registerTool("read_card", {
    description: "By default read_card does not expand details bodies to save tokens and avoid stale drafts. " +
      "Use record_id or full: true to expand, or read_card(ancestor_code) / context_io(read) to fill context.",
    inputSchema: z.strictObject({ ref: str, full: z.boolean().optional(), record_id: optional }) },
    input => result(read_card(dir, input)))
  server.registerTool("upsert_card", { description: "Create a card or update by ref. No deletions.",
    inputSchema: z.strictObject({ ref: optional, code: optional, new_code: optional, title: optional,
      kind: z.enum(["hub", "task"]).optional(), parent: str.nullable().optional(), status,
      goal: optional, current_conclusion: optional, ai_brief: optional, links: z.array(str).optional(),
      workspace: str.nullable().optional(),
      edit_record: z.strictObject({ record_id: str, summary: optional, ...record }).optional() }) },
    async input => {
      requireWrite()
      return result(await upsert_card(dir, input))
    })
  server.registerTool("append_record", { description: "Append progress and optionally update status or conclusion.",
    inputSchema: z.strictObject({ ref: str, summary: str, status, current_conclusion: optional, ...record }) },
    async input => {
      requireWrite()
      return result(await append_record(dir, { ...input, actor: input.actor ?? { env: "web", client: auth.agentId } }))
    })
  server.registerTool("context_io", { description: "List, read or write a Markdown context file.",
    inputSchema: z.strictObject({ op: z.enum(["list", "read", "write"]), name: optional, content: optional }) },
    async ({ op, name, content }) => {
      if (op === "list") return result(await context_io(dir, { op }))
      if (!name) throw new Error("Name required")
      if (op === "read") return result(await context_io(dir, { op, name }))
      requireWrite()
      if (content === undefined) throw new Error("Content required")
      return result(await context_io(dir, { op, name, content }))
    })
  return server
}

export const defaultControlPath = () =>
  join(process.env.USERPROFILE || process.env.HOME || homedir(), ".agentdesk-mcp.json")
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded",
  "tailscale-user-login"]
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i
const LOOPBACK_REMOTE = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])

function bearerMatches(header: string | undefined, expected: string) {
  const bearer = header?.match(/^Bearer (\S+)$/i)?.[1]
  return bearer !== undefined && Buffer.byteLength(bearer) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(bearer), Buffer.from(expected))
}

export interface ServerOptions {
  librarianProvider?: LibrarianProvider
  dataDir: string
  host?: string
  port?: number
  publicUrl?: string
  noAuth?: boolean
  token?: string
  oauth?: OAuthConfig
  storePath?: string
  controlPath?: string
  onRestart?: () => void
  quotaProbe?: () => Promise<QuotaPayload>
  quotaTtlMs?: number
  disableQuotaWarmup?: boolean
}
export async function startServer(options: ServerOptions) {
  const machine = readMachineConfig()
  const token = (options.token ?? process.env.AGENTDESK_MCP_TOKEN ?? machine.mcpToken)?.trim()
  const config = options.oauth ?? machine.oauth as OAuthConfig | undefined
  const oauth = config?.adminPasswordHash && config.clients?.length ?
    createOAuth(config, options.storePath) : undefined
  if (!options.noAuth && !token && !oauth) throw new Error("Configure OAuth or AGENTDESK_MCP_TOKEN or use --no-auth")
  const host = options.host ?? "127.0.0.1"
  const publicUrl = options.publicUrl !== undefined
    ? options.publicUrl.trim()
    : (process.env.AGENTDESK_PUBLIC_URL?.trim() || machine.publicUrl?.trim() || "")
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : undefined
  const controlToken = randomBytes(32).toString("hex")
  const startedAt = new Date().toISOString()
  const controlFile = options.controlPath ?? defaultControlPath()
  const provider = options.librarianProvider ?? configuredProvider()
  const command = quotaCommand(machine)
  const probe = options.quotaProbe ?? (command && commandProbe(command))
  const quota = probe && createQuotaService({ probe, ttlMs: options.quotaTtlMs })
  const server = createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1")
      const pathname = requestUrl.pathname
      if (pathname === "/admin/health" || pathname === "/admin/restart" || pathname === "/admin/quota" ||
          pathname === "/admin/librarian/search") {
        if (PROXY_HEADERS.some(name => req.headers[name] !== undefined)) {
          res.writeHead(403).end()
          return
        }
        const hostHeader = req.headers.host
        if (typeof hostHeader !== "string" || !LOOPBACK_HOST.test(hostHeader)) {
          res.writeHead(403).end()
          return
        }
        const remote = req.socket.remoteAddress
        if (!remote || !LOOPBACK_REMOTE.has(remote)) {
          res.writeHead(403).end()
          return
        }
        if (!bearerMatches(req.headers.authorization, controlToken)) {
          res.writeHead(401).end()
          return
        }
        if (pathname === "/admin/librarian/search") {
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" }).end()
            return
          }
          const body: Buffer[] = []
          let size = 0
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            size += chunk.length
            if (size > 65536) {
              req.resume()
              res.writeHead(413).end()
              return
            }
            body.push(chunk)
          }
          try {
            const input = searchSchema.parse(JSON.parse(Buffer.concat(body).toString("utf8")))
            const data = await searchHistory(options.dataDir, input, provider)
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
              .end(JSON.stringify(data))
          } catch { res.writeHead(400).end() }
          return
        }
        if (pathname === "/admin/quota") {
          if (req.method !== "GET") {
            res.writeHead(405, { Allow: "GET" }).end()
            return
          }
          const force = requestUrl.searchParams.get("force") === "1"
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
            .end(JSON.stringify(quota?.getSnapshot(force) ?? { status: "disabled", pools: [] }))
          return
        }
        if (pathname === "/admin/health") {
          if (req.method !== "GET") {
            res.writeHead(405, { Allow: "GET" }).end()
            return
          }
          res.writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ ok: true, pid: process.pid, startedAt }))
          return
        }
        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST" }).end()
          return
        }
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" })
          .end(JSON.stringify({ restarting: true, pid: process.pid }))
        setImmediate(() => {
          server.close()
          options.onRestart?.()
        })
        return
      }
      const origin = publicOrigin ?? "http://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + req.socket.localPort
      const url = new URL(req.url ?? "/", origin)
      if (url.origin !== origin || (!publicOrigin && req.headers.host !== url.host)) {
        res.writeHead(403).end()
        return
      }
      if (url.pathname !== "/mcp") {
        if (oauth) return await oauth.handle(req, res, url)
        res.writeHead(404).end()
        return
      }
      const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
      let auth: AuthContext | undefined
      if (options.noAuth) auth = { agentId: "local", writable: true }
      else if (bearer && token && Buffer.byteLength(bearer) === Buffer.byteLength(token) &&
        timingSafeEqual(Buffer.from(token), Buffer.from(bearer))) auth = { agentId: "static", writable: true }
      else if (bearer && oauth) auth = oauth.authenticate(bearer, origin)
      if (!auth) {
        res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="' + origin +
          '/.well-known/oauth-protected-resource/mcp"' }).end()
        return
      }
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" }).end()
        return
      }
      const mcp = tools(options.dataDir, auth, provider)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.once("close", () => { void mcp.close() })
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  server.listen(options.port ?? 3848, host)
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw new Error("Server did not bind to a TCP port")
  }
  try {
    writeFileAtomic(controlFile, JSON.stringify({
      pid: process.pid, host, port: address.port, token: controlToken, startedAt,
    }, null, 2) + "\n")
  } catch (err) {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw err
  }
  let warmupTimer: ReturnType<typeof setTimeout> | undefined
  if (quota && !options.disableQuotaWarmup) warmupTimer = setTimeout(() => quota.warmup(), 50).unref()
  server.once("close", () => {
    clearTimeout(warmupTimer)
    quota?.dispose()
    try {
      const current = JSON.parse(readFileSync(controlFile, "utf8"))
      if (current?.token === controlToken) unlinkSync(controlFile)
    } catch { /* ignore missing or unreadable control file */ }
  })
  return server
}
