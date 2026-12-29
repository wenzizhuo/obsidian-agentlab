import { searchHistory } from "../core/api.js"
import { configuredProvider } from "../core/librarian-provider.js"
import { constants, copyFileSync, existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { append_record, context_io, initDataDir, overview, read_card, rebuildVault, reprefixHub,
  upsert_card, type CardStatus, type UpsertCardInput } from "../core/api.js"
import { loadCards } from "../core/store.js"
import { readMachineConfig, resolveDataDir, writeMachineConfig } from "../core/config.js"
import { hashSecretScrypt, randomSecret, validRedirect, type OAuthConfig } from "../mcp/oauth.js"

const str = { type: "string" } as const
const flag = { type: "boolean" } as const
const many = { ...str, multiple: true } as const
const { values: v, positionals: [cmd, arg, second] } = parseArgs({
  allowPositionals: true, options: {
    project: str, ancestor: str, limit: str, "bm25-only": flag, "rebuild-index": flag,
    home: str, json: flag, "set-default": flag, hub: str, "include-done": flag, full: flag,
    "record-id": str, "json-input": str, ref: str, code: str, "new-code": str, kind: str, title: str,
    parent: str, status: str, goal: str, conclusion: str, "ai-brief": str, links: str, workspace: str,
    "edit-record-id": str, summary: str, "detail-title": many, "detail-body": many, "ai-detail": str,
    "actor-json": str, "collaborators-json": str, file: str, content: str, host: str, port: str,
    "public-url": str, "no-auth": flag, password: str, "client-id": str, "agent-id": str,
    "redirect-uri": many, "client-secret": str,
  },
})
function required(s: string | undefined, name: string) {
  if (!s?.trim()) throw new Error("Missing " + name)
  return s
}
const read = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8")
function oauthCommand() {
  const oauth = (readMachineConfig().oauth ?? {}) as OAuthConfig
  const clients = oauth.clients ?? []
  if (arg === "init-admin") {
    const password = v.password ?? randomSecret()
    writeMachineConfig({ oauth: { ...oauth, adminPasswordHash: hashSecretScrypt(password) } })
    return { initialized: true, password: v.password ? undefined : password }
  }
  if (arg === "list-clients") return { clients: clients.map(({ clientSecretHash, ...client }) => client) }
  if (arg !== "add-client") throw new Error("Expected init-admin, add-client or list-clients")
  const clientId = required(v["client-id"], "--client-id")
  const agentId = required(v["agent-id"], "--agent-id")
  const redirectUris = v["redirect-uri"]
  if (!redirectUris?.length || !redirectUris.every(validRedirect)) throw new Error("Invalid --redirect-uri")
  if (clients.some(c => c.clientId === clientId)) throw new Error("Duplicate client")
  const secret = v["client-secret"] ?? randomSecret()
  clients.push({ clientId, agentId, redirectUris, clientSecretHash: hashSecretScrypt(secret) })
  writeMachineConfig({ oauth: { ...oauth, clients } })
  return { clientId, clientSecret: v["client-secret"] ? undefined : secret }
}

function recordFields() {
  const titles = v["detail-title"] ?? [], bodies = v["detail-body"] ?? []
  if (titles.length !== bodies.length) throw new Error("Pair each --detail-title with --detail-body")
  return {
    summary: v.summary, ai_detail: v["ai-detail"],
    details: titles.length ? titles.map((title, i) => ({ title, body: bodies[i] })) : undefined,
    actor: v["actor-json"] ? JSON.parse(v["actor-json"]) : undefined,
    collaborators: v["collaborators-json"] ? JSON.parse(v["collaborators-json"]) : undefined,
  }
}

async function main() {
  if (cmd === "oauth") return oauthCommand()
  if (cmd === "init") {
    const dir = resolve(v.home || process.env.AGENTDESK_HOME || ".")
    const info = await initDataDir(dir, { setDefault: v["set-default"] })
    if (!loadCards(dir).length) {
      await upsert_card(dir, { kind: "hub", code: "ad-misc", title: "日常" })
    }
    const template = join(import.meta.dirname, "../../templates/dispatch-policy.md")
    const policy = join(dir, ".desk/dispatch-policy.md")
    if (existsSync(template) && !existsSync(policy)) copyFileSync(template, policy, constants.COPYFILE_EXCL)
    return info
  }
  const dir = resolveDataDir(v.home)
  const ref = () => required(arg, "card reference")
  const status = v.status as CardStatus | undefined
  switch (cmd) {
    case "search": return searchHistory(dir, { query: required(arg, "query"), project: v.project,
      ancestor: v.ancestor, limit: v.limit === undefined ? undefined : Number(v.limit),
      bm25_only: v["bm25-only"], rebuild_index: v["rebuild-index"] },
      v["bm25-only"] ? undefined : configuredProvider())
    case "overview": return overview(dir, { hub: v.hub, include_done: v["include-done"] })
    case "read": return read_card(dir, { ref: ref(), full: v.full, record_id: v["record-id"] })
    case "upsert": {
      const input: UpsertCardInput = v["json-input"] ? JSON.parse(read(v["json-input"])) : {}
      const flags = { ref: v.ref, code: v.code, new_code: v["new-code"], kind: v.kind, title: v.title,
        parent: v.parent, status, goal: v.goal, current_conclusion: v.conclusion, ai_brief: v["ai-brief"],
        links: v.links?.split(",").map(s => s.trim()).filter(Boolean), workspace: v.workspace }
      for (const [key, value] of Object.entries(flags)) {
        if (value !== undefined) Object.assign(input, { [key]: value })
      }
      if (v["edit-record-id"]) {
        const fields = Object.fromEntries(Object.entries(recordFields()).filter(([, item]) => item !== undefined))
        input.edit_record = { ...input.edit_record, ...fields, record_id: v["edit-record-id"] }
      }
      return upsert_card(dir, input)
    }
    case "append": {
      const fields = recordFields()
      return append_record(dir, { ...fields, ref: ref(), summary: required(v.summary, "--summary"),
        current_conclusion: v.conclusion, status,
        actor: fields.actor ?? readMachineConfig().defaultActor ?? { env: "local", client: "CLI" } })
    }
    case "context": {
      if (arg === "list") return context_io(dir, { op: "list" })
      const name = required(second, "filename")
      if (arg === "read") return context_io(dir, { op: "read", name })
      if (arg !== "write" || (v.file !== undefined && v.content !== undefined)) throw new Error("Invalid context arguments")
      return context_io(dir, { op: "write", name, content: v.content ?? read(v.file ?? "-") })
    }
    case "reprefix": return reprefixHub(dir, ref(), required(second, "new prefix"))
    case "rebuild": return rebuildVault(dir)
    case "mcp": {
      const { startServer } = await import("../mcp/server.js")
      let server: Awaited<ReturnType<typeof startServer>> | undefined
      server = await startServer({ dataDir: dir, host: v.host, port: Number(v.port ?? 3848),
        publicUrl: v["public-url"], noAuth: v["no-auth"],
        onRestart: () => {
          const force = setTimeout(() => process.exit(75), 1500)
          force.unref()
          if (server?.listening) server.once("close", () => process.exit(75))
          else process.exit(75)
        } })
      return server.address()
    }
    default: throw new Error("Expected init, overview, search, read, upsert, append, context, reprefix, rebuild, mcp or oauth")
  }
}
try {
  console.log(JSON.stringify(await main(), null, v.json ? undefined : 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : "Command failed")
  process.exitCode = 1
}
