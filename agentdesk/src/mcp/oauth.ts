import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../core/store.js"

export interface Client {
  clientId: string
  clientSecretHash: string
  agentId: string
  redirectUris: string[]
}
export interface OAuthConfig {
  adminPasswordHash?: string
  clients?: Client[]
  store?: string
}
export interface AuthContext { agentId: string; writable: boolean }
export const randomSecret = () => randomBytes(32).toString("base64url")
export function hashSecretScrypt(secret: string) {
  if (!secret) throw new Error("Empty secret")
  const salt = randomBytes(16).toString("hex")
  return "scrypt:" + salt + ":" + scryptSync(secret, salt, 64).toString("hex")
}
function verify(secret: string, hash: string) {
  const [algorithm, salt, key] = hash.split(":")
  return !!secret && algorithm === "scrypt" && !!salt && /^[a-f0-9]{128}$/.test(key) &&
    timingSafeEqual(scryptSync(secret, salt, 64), Buffer.from(key, "hex"))
}
const digest = (value: string) => createHash("sha256").update(value).digest("base64url")
export function validRedirect(uri: string) {
  const url = new URL(uri)
  return !uri.includes("#") && !url.username && !url.password &&
    (url.protocol === "https:" || (url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
}
export function redirectUriAllowed(uri: string, allowlist: readonly string[]) {
  let parsed: URL
  try { parsed = new URL(uri) } catch { return false }
  if (parsed.hash) return false
  return allowlist.some(pattern => {
    if (pattern === uri) return true
    if (!pattern.endsWith("*")) return false
    try {
      const prefix = new URL(pattern.slice(0, -1))
      return parsed.origin === prefix.origin && parsed.pathname.startsWith(prefix.pathname) &&
        !parsed.pathname.includes("..")
    } catch { return false }
  })
}

function cookieValues(header: string | undefined, name: string) {
  const values: string[] = []
  if (!header) return values
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0 || part.slice(0, idx).trim() !== name) continue
    let value = part.slice(idx + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try { values.push(decodeURIComponent(value)) } catch { values.push(value) }
  }
  return values
}
// Chromium sends "Origin: null" on form POSTs when Referrer-Policy is no-referrer.
// Like v1, accept null/missing Origin when no cross-origin Referer is present; the
// double-submit CSRF cookie plus server-side binding still guard the POST.
function sameOriginPost(req: IncomingMessage, origin: string) {
  const raw = typeof req.headers.origin === "string" ? req.headers.origin.trim() : ""
  if (raw && raw.toLowerCase() !== "null") return raw === origin
  const referer = typeof req.headers.referer === "string" ? req.headers.referer.trim() : ""
  if (referer) {
    try { return new URL(referer).origin === origin } catch { return false }
  }
  return true
}

interface Grant {
  type: "code" | "access" | "refresh"
  clientId: string
  agentId: string
  origin: string
  scope: string
  expires: number
  redirect?: string
  challenge?: string
  refreshHash?: string
}
const scopes = ["readonly", "review", "brain", "orchestrate"]
const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const pkce = /^[A-Za-z0-9._~-]{43,128}$/
const minute = 60000

export function createOAuth(config: OAuthConfig, storePath = process.env.AGENTDESK_OAUTH_STORE ||
  config.store || join(homedir(), ".agentdesk-oauth-store.json")) {
  const clients = config.clients ?? []
  const csrf = new Map<string, { expires: number; binding: string }>()
  const rates = new Map<string, { expires: number; count: number }>()
  function limited(key: string, limit: number) {
    const now = Date.now()
    for (const [k, entry] of rates) if (entry.expires <= now) rates.delete(k)
    const rate = rates.get(key) ?? { expires: now + minute, count: 0 }
    rates.set(key, rate)
    return ++rate.count > limit
  }

  // No awaits between reading and replacing the store in this single server process.
  function load(): Map<string, Grant> {
    const entries: [string, Grant][] = existsSync(storePath) ?
      JSON.parse(readFileSync(storePath, "utf8")) : []
    return new Map(entries.filter(([, g]) => g.expires > Date.now()))
  }
  function save(grants: Map<string, Grant>) {
    writeFileAtomic(storePath, JSON.stringify([...grants]))
  }
  function authenticate(token: string, origin: string): AuthContext | undefined {
    const grant = load().get(digest(token))
    if (grant?.type !== "access" || grant.origin !== origin ||
      !clients.some(c => c.clientId === grant.clientId && c.agentId === grant.agentId)) return
    return { agentId: grant.agentId, writable: grant.scope.split(/\s+/).some(s => s === "brain" || s === "orchestrate") }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { pathname, origin } = url
    const method = req.method
    res.setHeader("Cache-Control", "no-store")
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(method === "HEAD" ? undefined : JSON.stringify(body))
    }
    const fail = (error: string, status = 400) => send(status, { error })
    if (method === "GET" || method === "HEAD") {
      if (["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"].includes(pathname)) {
        return send(200, { resource: origin + "/mcp", authorization_servers: [origin],
          bearer_methods_supported: ["header"], scopes_supported: scopes })
      }
      if (pathname === "/.well-known/oauth-authorization-server") {
        return send(200, { issuer: origin, authorization_endpoint: origin + "/oauth/authorize",
          token_endpoint: origin + "/oauth/token", revocation_endpoint: origin + "/oauth/revoke",
          response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"], scopes_supported: scopes,
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"] })
      }
    }
    const authorize = pathname === "/oauth/authorize"
    if (!(authorize && method === "GET") &&
      !(method === "POST" && ["/oauth/authorize", "/oauth/token", "/oauth/revoke"].includes(pathname))) {
      return fail("not_found", 404)
    }
    const ip = req.socket.remoteAddress ?? ""
    if (limited(ip + pathname, 60)) return fail("rate_limited", 429)
    let params = url.searchParams
    if (method === "POST") {
      if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) return fail("invalid_request")
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > 32768) return fail("invalid_request", 413)
        chunks.push(chunk)
      }
      params = new URLSearchParams(Buffer.concat(chunks).toString())
    }
    if (new Set(params.keys()).size !== params.size) return fail("invalid_request")
    const field = (key: string) => params.get(key) ?? ""
    const resource = field("resource").replace(/\/$/, "")
    if (resource && resource !== origin && resource !== origin + "/mcp") return fail("invalid_target")
    let clientId = field("client_id")
    let secret = field("client_secret")
    const basic = req.headers.authorization?.match(/^Basic (.+)$/i)
    if (!authorize && basic) {
      const pair = Buffer.from(basic[1], "base64").toString()
      const split = pair.indexOf(":")
      if (split < 1 || secret) return fail("invalid_client", 401)
      const decode = (v: string) => new URLSearchParams("v=" + v).get("v")!
      const id = decode(pair.slice(0, split))
      if (clientId && clientId !== id) return fail("invalid_client", 401)
      clientId = id
      secret = decode(pair.slice(split + 1))
    }
    const client = clients.find(c => c.clientId === clientId)
    if (!client) return fail("invalid_client", 401)
    const { agentId } = client
    const redirect = field("redirect_uri")
    if (authorize) {
      const challenge = field("code_challenge")
      if (field("response_type") !== "code" || !redirectUriAllowed(redirect, client.redirectUris) ||
        !validRedirect(redirect) || field("code_challenge_method") !== "S256" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request")
      const scope = field("scope").trim() || scopes.join(" ")
      if (scope.split(/\s+/).some(s => !scopes.includes(s))) return fail("invalid_scope")
      const fields = { response_type: "code", client_id: clientId, redirect_uri: redirect,
        code_challenge: challenge, code_challenge_method: "S256", state: field("state"), scope, resource }
      const binding = digest(JSON.stringify(fields))
      const now = Date.now()
      for (const [key, value] of csrf) if (value.expires <= now) csrf.delete(key)
      if (method === "GET") {
        const existing = cookieValues(req.headers.cookie, "sh_oauth_csrf").find(t => csrf.get(t)?.binding === binding)
        const csrf_token = existing ?? randomSecret()
        csrf.set(csrf_token, { binding, expires: now + 10 * minute })
        res.setHeader("Set-Cookie", "sh_oauth_csrf=" + csrf_token +
          "; Path=/oauth/authorize; HttpOnly; SameSite=Lax; Max-Age=600" + (url.protocol === "https:" ? "; Secure" : ""))
        const formAction = ["'self'", "https:", ...(redirect.startsWith("http://") ? [new URL(redirect).origin] : [])]
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " + formAction.join(" "),
          "Referrer-Policy": "no-referrer" })
        const hidden = Object.entries({ ...fields, csrf_token }).map(([k, v]) =>
          '<input type="hidden" name="' + k + '" value="' + escapeHtml(v) + '">').join("")
        return void res.end('<h1>AgentDesk</h1><p>' + escapeHtml(clientId + " / " + agentId + " / " + scope) +
          '</p><form method="post" action="/oauth/authorize">' + hidden +
          '<label>Admin password <input type="password" name="admin_password"></label>' +
          '<button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>')
      }
      const token = field("csrf_token")
      const pending = token ? csrf.get(token) : undefined
      const hasCsrfCookie = cookieValues(req.headers.cookie, "sh_oauth_csrf").includes(token)
      if (!sameOriginPost(req, origin) || !hasCsrfCookie || !pending ||
        pending.binding !== binding || pending.expires <= now) return fail("invalid_csrf", 403)
      csrf.delete(token)
      const target = new URL(redirect)
      if (fields.state) target.searchParams.set("state", fields.state)
      if (field("decision") === "deny") target.searchParams.set("error", "access_denied")
      else {
        if (limited(ip + ":password", 8)) return fail("rate_limited", 429)
        if (!config.adminPasswordHash || !verify(field("admin_password") || field("password"), config.adminPasswordHash)) {
          return fail("access_denied", 403)
        }
        const code = randomSecret()
        const grants = load()
        grants.set(digest(code), { type: "code", clientId, agentId, origin, scope, challenge, redirect,
          expires: Date.now() + 5 * minute })
        save(grants)
        target.searchParams.set("code", code)
      }
      res.writeHead(302, { Location: target.href })
      return void res.end()
    }

    if (!verify(secret, client.clientSecretHash)) return fail("invalid_client", 401)
    const grants = load()
    function revoke(hash: string) {
      grants.delete(hash)
      for (const [key, g] of grants) if (g.refreshHash === hash) grants.delete(key)
    }
    if (pathname === "/oauth/revoke") {
      const hash = digest(field("token"))
      const entry = grants.get(hash)
      if (entry && entry.clientId === clientId && entry.type !== "code") {
        revoke(hash)
        save(grants)
      }
      return send(200, {})
    }
    const refresh = field("grant_type") === "refresh_token"
    if (!refresh && field("grant_type") !== "authorization_code") return fail("unsupported_grant_type")
    const hash = digest(field(refresh ? "refresh_token" : "code"))
    const grant = grants.get(hash)
    if (!grant || grant.clientId !== clientId || grant.agentId !== agentId || grant.origin !== origin ||
      grant.type !== (refresh ? "refresh" : "code")) return fail("invalid_grant")
    const verifier = field("code_verifier")
    if (!refresh && (grant.redirect !== redirect || !pkce.test(verifier) ||
      digest(verifier) !== grant.challenge)) return fail("invalid_grant")
    const scope = field("scope").trim() || grant.scope
    if (scope.split(/\s+/).some(s => !grant.scope.split(/\s+/).includes(s))) return fail("invalid_scope")
    revoke(hash)
    const access_token = randomSecret(), refresh_token = randomSecret()
    const refreshHash = digest(refresh_token)
    const common = { clientId, agentId, origin, scope }
    grants.set(refreshHash, { ...common, type: "refresh", expires: Date.now() + 30 * 86400000 })
    grants.set(digest(access_token), { ...common, type: "access", refreshHash, expires: Date.now() + 60 * minute })
    save(grants)
    send(200, { access_token, refresh_token, token_type: "Bearer", expires_in: 3600, scope })
  }
  return { handle, authenticate }
}
