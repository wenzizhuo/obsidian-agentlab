import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { request as httpRequest, type IncomingHttpHeaders } from "node:http"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { initDataDir } from "../../src/core/api.js"
import { writeMachineConfig } from "../../src/core/config.js"
import { createQuotaService, sanitizeQuotaError, type QuotaPayload } from "../../src/mcp/quota.js"
import { startServer, type ServerOptions } from "../../src/mcp/server.js"
import { hashSecretScrypt, redirectUriAllowed } from "../../src/mcp/oauth.js"

async function fixture(t: TestContext, opts: Partial<ServerOptions>) {
  const dir = mkdtempSync(join(import.meta.dirname, "http-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storePath = join(dir, "store.json")
  await initDataDir(dir)
  const server = await startServer({ port: 0, dataDir: dir, storePath, token: "", oauth: {}, publicUrl: "",
    controlPath: join(dir, "mcp-control.json"), disableQuotaWarmup: true, ...opts })
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr !== "string")
  const base = "http://127.0.0.1:" + addr.port
  let id = 0
  function rpc(token?: string, method = "tools/list", params = {}) {
    return fetch(base + "/mcp", { method: "POST", headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })
  }
  async function list(token?: string) {
    const res = await rpc(token)
    assert.equal(res.status, 200)
    assert.ok(!res.headers.has("mcp-session-id"))
    const { result } = await res.json()
    assert.deepEqual(result.tools.map((tool: { name: string }) => tool.name).sort(),
      ["append_record", "context_io", "overview", "read_card", "search_history", "upsert_card"])
  }
  return { base, rpc, list, storePath, port: addr.port, controlPath: join(dir, "mcp-control.json") }
}

test("search_history and guarded admin search use injected provider", async t => {
  let calls = 0
  const { base, controlPath, rpc } = await fixture(t, { token: "static", librarianProvider: {
    async embed(texts) { calls++; return { dim: 512, vectors: texts.map(() => Array(512).fill(1)) } },
    async rerank() { return { results: [{ index: 0, relevance_score: 1 }] } },
  } })
  const call = async (name: string, args: object) => {
    const { result } = await (await rpc("static", "tools/call", { name, arguments: args })).json()
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const root = await call("upsert_card", { code: "ad-xy", title: "evidence", kind: "hub" })
  const input = { query: "evidence", project: root.id }
  assert.equal((await call("search_history", input)).mode, "hybrid_rerank")
  const { token } = JSON.parse(readFileSync(controlPath, "utf8"))
  const post = (headers: Record<string, string>, body = JSON.stringify(input)) =>
    fetch(base + "/admin/librarian/search", { method: "POST", headers, body })
  const auth = { Authorization: "Bearer " + token }
  assert.equal((await post({ Authorization: "Bearer static" })).status, 401)
  assert.equal((await post({ ...auth, "X-Forwarded-For": "127.0.0.1" })).status, 403)
  assert.equal((await post(auth, "x".repeat(65537))).status, 413)
  assert.equal((await post(auth, "{}")).status, 400)
  const res = await post(auth)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).hits[0].card_id, root.id)
  assert.equal(calls, 3)
})

test("requires credentials unless explicitly disabled, supports static bearer", async t => {
  await assert.rejects(startServer({ dataDir: ".", token: "", oauth: {}, port: 0 }), /Configure/)
  const dev = await fixture(t, { noAuth: true })
  await dev.list()
  const api = await fixture(t, { token: "secret" })
  assert.equal((await api.rpc("wrong")).status, 401)
  await api.list("secret")
})

test("OAuth discovery, consent, PKCE, stateless tools, rotation and revocation", async t => {
  const redirect_uri = "https://example.org/cb"
  const client_id = "app", client_secret = "secret"
  const { base, rpc, list, storePath } = await fixture(t, {
    oauth: { adminPasswordHash: hashSecretScrypt("pw"), clients: [{
      clientId: client_id, agentId: "agent", clientSecretHash: hashSecretScrypt(client_secret),
      redirectUris: [redirect_uri],
    }] },
  })
  const denied = await rpc()
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get("www-authenticate"),
    'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"')
  for (const name of ["oauth-protected-resource", "oauth-protected-resource/mcp", "oauth-authorization-server"]) {
    const url = base + "/.well-known/" + name
    assert.equal((await fetch(url, { method: "HEAD" })).status, 200)
    const meta = await (await fetch(url)).json()
    if (meta.issuer) assert.equal(meta.token_endpoint, base + "/oauth/token")
    else assert.equal(meta.resource, base + "/mcp")
  }
  const code_verifier = "v".repeat(64)
  const query = new URLSearchParams({ client_id, redirect_uri, response_type: "code", state: "a&b",
    resource: base + "/mcp", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url") })
  const authorize = base + "/oauth/authorize?"
  assert.equal((await fetch(authorize + query + "&scope=invalid")).status, 400)
  const form = await fetch(authorize + query)
  const cookie = form.headers.get("set-cookie")!.split(";")[0]
  const csrf = (await form.text()).match(/name="csrf_token" value="([^"]+)"/)![1]
  query.set("csrf_token", csrf)
  query.set("admin_password", "pw")
  query.set("decision", "approve")
  const consent = { method: "POST", body: query, redirect: "manual" as const }
  assert.equal((await fetch(authorize, consent)).status, 403)
  assert.equal((await fetch(authorize, { ...consent, headers: { cookie, Origin: "https://evil.example" } })).status, 403)
  const approval = await fetch(authorize, { ...consent, headers: { cookie } })
  assert.equal(approval.status, 302)
  const callback = new URL(approval.headers.get("location")!)
  assert.equal(callback.searchParams.get("state"), "a&b")
  const code = callback.searchParams.get("code")!
  function post(fields: Record<string, string>, basic = false, endpoint = "token") {
    return fetch(base + "/oauth/" + endpoint, { method: "POST",
      headers: basic ? { Authorization: "Basic " + Buffer.from("app:secret").toString("base64") } : {},
      body: new URLSearchParams(basic ? fields : { client_id, client_secret, ...fields }) })
  }
  const grant = { grant_type: "authorization_code", code, code_verifier, redirect_uri }
  assert.equal((await post({ ...grant, resource: "https://other.org" })).status, 400)
  assert.equal((await post({ ...grant, code_verifier: "x".repeat(64) })).status, 400)
  const tokens = await (await post(grant, true)).json()
  assert.ok(tokens.refresh_token)
  assert.equal((await post(grant)).status, 400)
  const access = tokens.access_token
  const init = await rpc(access, "initialize", { protocolVersion: "2025-03-26",
    clientInfo: { name: "test", version: "1" }, capabilities: {} })
  assert.ok((await init.json()).result.serverInfo)
  await list(access)
  async function call(name: string, args: object) {
    const response = await rpc(access, "tools/call", { name, arguments: args })
    const { result } = await response.json()
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  await call("upsert_card", { code: "p", title: "Project", kind: "hub" })
  const { id: ref } = await call("upsert_card", { parent: "p", title: "Task", status: "review" })
  assert.equal((await call("read_card", { ref })).status, "review")
  await call("upsert_card", { ref, status: "doing" })
  await call("append_record", { ref, summary: "ok", status: "review", details: [{ title: "draft", body: "hidden" }] })
  const card = await call("read_card", { ref })
  assert.equal(card.status, "review")
  assert.equal((await call("overview", {})).active_tasks[0].status, "review")
  assert.deepEqual(card.records[0].actor, { env: "web", client: "agent" })
  assert.deepEqual(card.records[0].details, [{ index: 0, title: "draft" }])
  assert.equal((await call("overview", {})).active_tasks[0].id, ref)
  assert.deepEqual(await call("context_io", { op: "list" }), { files: [] })
  const refresh = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, scope: "readonly" }
  const next = await (await post(refresh)).json()
  assert.notEqual(next.refresh_token, tokens.refresh_token)
  assert.equal((await post(refresh)).status, 400)
  assert.equal((await rpc(access)).status, 401)
  await list(next.access_token)
  const write = await rpc(next.access_token, "tools/call", { name: "append_record", arguments: { ref, summary: "bad" } })
  assert.equal((await write.json()).result.isError, true)
  const stored = readFileSync(storePath, "utf8")
  for (const key of [next.access_token, next.refresh_token, code]) assert.ok(!stored.includes(key))
  assert.equal((await post({ token: next.refresh_token }, false, "revoke")).status, 200)
  assert.equal((await rpc(next.access_token)).status, 401)
})

test("redirect allowlist supports exact matches and trailing * prefixes like v1", () => {
  const allow = ["https://oauth-redirect.googleusercontent.com/r/*",
    "https://chatgpt.com/connector/oauth/*", "https://chatgpt.com/connector_platform_oauth_redirect"]
  assert.ok(redirectUriAllowed("https://oauth-redirect.googleusercontent.com/r/project-main", allow))
  assert.ok(redirectUriAllowed("https://chatgpt.com/connector/oauth/abc123", allow))
  assert.ok(redirectUriAllowed("https://chatgpt.com/connector_platform_oauth_redirect", allow))
  assert.ok(!redirectUriAllowed("https://evil.example.com/r/project-main", allow))
  assert.ok(!redirectUriAllowed("https://oauth-redirect.googleusercontent.com/r/../a/x", allow))
  assert.ok(!redirectUriAllowed("https://oauth-redirect.googleusercontent.com/a/project-main", allow))
  assert.ok(!redirectUriAllowed("https://chatgpt.com/connector/oauth/x#frag", allow))
})

test("cross-origin /mcp allowed with bearer and publicUrl falls back to env and machine config", async t => {
  const dir = mkdtempSync(join(import.meta.dirname, "pub-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keys = ["HOME", "USERPROFILE", "AGENTDESK_PUBLIC_URL"]
  const saved = keys.map(k => process.env[k])
  t.after(() => keys.forEach((k, i) => {
    if (saved[i] === undefined) delete process.env[k]
    else process.env[k] = saved[i]
  }))
  process.env.HOME = process.env.USERPROFILE = dir
  await initDataDir(dir)
  writeMachineConfig({ publicUrl: "https://cfg.example.com/base" })
  delete process.env.AGENTDESK_PUBLIC_URL
  const s1 = await startServer({ port: 0, dataDir: dir, token: "tok", oauth: {}, storePath: join(dir, "s1.json"),
    controlPath: join(dir, "mcp-control.json"), disableQuotaWarmup: true })
  t.after(() => new Promise<void>(resolve => s1.close(() => resolve())))
  const a1 = s1.address()
  assert.ok(a1 && typeof a1 !== "string")
  const b1 = "http://127.0.0.1:" + a1.port
  const denied1 = await fetch(b1 + "/mcp", { method: "POST" })
  assert.equal(denied1.status, 401)
  assert.equal(denied1.headers.get("www-authenticate"),
    'Bearer resource_metadata="https://cfg.example.com/.well-known/oauth-protected-resource/mcp"')
  const cross = await fetch(b1 + "/mcp", {
    method: "POST",
    headers: {
      Origin: "https://chatgpt.com",
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  })
  assert.equal(cross.status, 200)

  process.env.AGENTDESK_PUBLIC_URL = "https://env.example.com"
  const s2 = await startServer({ port: 0, dataDir: dir, token: "tok", oauth: {}, storePath: join(dir, "s2.json"),
    controlPath: join(dir, "mcp-control.json"), disableQuotaWarmup: true })
  t.after(() => new Promise<void>(resolve => s2.close(() => resolve())))
  const a2 = s2.address()
  assert.ok(a2 && typeof a2 !== "string")
  const denied2 = await fetch("http://127.0.0.1:" + a2.port + "/mcp", { method: "POST" })
  assert.equal(denied2.headers.get("www-authenticate"),
    'Bearer resource_metadata="https://env.example.com/.well-known/oauth-protected-resource/mcp"')
})

test("consent POST accepts Chromium Origin: null under no-referrer, requires cookie, and reuses token on reload", async t => {
  const redirect_uri = "https://oauth-redirect.googleusercontent.com/r/test-project"
  const client_id = "gemini-web-main"
  const { base } = await fixture(t, {
    oauth: {
      adminPasswordHash: hashSecretScrypt("pw"),
      clients: [{
        clientId: client_id, agentId: "gemini", clientSecretHash: hashSecretScrypt("secret"),
        redirectUris: ["https://oauth-redirect.googleusercontent.com/r/*"],
      }],
    },
  })
  const challenge = createHash("sha256").update("v".repeat(64)).digest("base64url")
  const query = new URLSearchParams({ client_id, redirect_uri, response_type: "code", state: "s1",
    scope: "readonly review brain orchestrate", code_challenge_method: "S256", code_challenge: challenge })
  const url = base + "/oauth/authorize?" + query
  const get1 = await fetch(url)
  assert.equal(get1.status, 200)
  assert.equal(get1.headers.get("referrer-policy"), "no-referrer")
  const setCookie = get1.headers.get("set-cookie")!
  assert.match(setCookie, /Path=\/oauth\/authorize/)
  assert.match(get1.headers.get("content-security-policy")!, /form-action 'self' https:/)
  const cookie = setCookie.split(";")[0]
  const csrf1 = (await get1.text()).match(/name="csrf_token" value="([^"]+)"/)![1]
  const get2 = await fetch(url, { headers: { Cookie: cookie } })
  assert.equal(get2.status, 200)
  assert.equal((await get2.text()).match(/name="csrf_token" value="([^"]+)"/)![1], csrf1)
  const fields = {
    response_type: "code", client_id, redirect_uri, code_challenge: challenge,
    code_challenge_method: "S256", state: "s1", scope: "readonly review brain orchestrate", resource: "",
    csrf_token: csrf1, admin_password: "wrong", decision: "approve",
  }
  const post = (headers: Record<string, string>, override: Record<string, string> = {}) =>
    fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", Cookie: cookie, ...headers },
      body: new URLSearchParams({ ...fields, ...override }).toString() })
  const badOrigin = await post({ Origin: "https://evil.example" })
  assert.equal(badOrigin.status, 403)
  assert.equal((await badOrigin.json()).error, "invalid_csrf")
  const missingCookie = await post({ Cookie: "" })
  assert.equal(missingCookie.status, 403)
  assert.equal((await missingCookie.json()).error, "invalid_csrf")
  const badCookie = await post({ Cookie: "sh_oauth_csrf=bogus" })
  assert.equal(badCookie.status, 403)
  assert.equal((await badCookie.json()).error, "invalid_csrf")
  const wrongPassword = await post({})
  assert.equal(wrongPassword.status, 403)
  assert.equal((await wrongPassword.json()).error, "access_denied")
  const get3 = await fetch(url)
  const cookie3 = get3.headers.get("set-cookie")!.split(";")[0]
  const csrf3 = (await get3.text()).match(/name="csrf_token" value="([^"]+)"/)![1]
  const deny = await fetch(base + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", Cookie: cookie3 },
    body: new URLSearchParams({ ...fields, csrf_token: csrf3, admin_password: "", decision: "deny" }).toString() })
  assert.equal(deny.status, 302)
  const location = new URL(deny.headers.get("location")!)
  assert.equal(location.origin + location.pathname, redirect_uri)
  assert.equal(location.searchParams.get("error"), "access_denied")
  assert.equal(location.searchParams.get("state"), "s1")
})

function localRequester(port: number) {
  return function requestLocal(method: string, path: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path, method,
        headers: { Connection: "close", ...headers } }, res => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", chunk => { body += chunk })
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      })
      req.on("error", reject)
      req.end()
    })
  }
}

test("local admin health and restart require control token, loopback host and no proxy headers", async t => {
  const dir = mkdtempSync(join(import.meta.dirname, "admin-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await initDataDir(dir)
  const controlPath = join(dir, "mcp-control.json")
  let restarts = 0
  let markRestarted: () => void = () => {}
  const restarted = new Promise<void>(resolve => { markRestarted = resolve })
  const server = await startServer({ port: 0, dataDir: dir, token: "static", oauth: {},
    storePath: join(dir, "store.json"), publicUrl: "https://mcp.example.com", controlPath,
    disableQuotaWarmup: true, onRestart: () => { restarts++; markRestarted() } })
  let closedResolve: () => void = () => {}
  const closed = new Promise<void>(resolve => { closedResolve = resolve })
  server.once("close", () => closedResolve())
  t.after(() => new Promise<void>(resolve => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
  }))
  const addr = server.address()
  assert.ok(addr && typeof addr !== "string")
  const port = addr.port
  const control = JSON.parse(readFileSync(controlPath, "utf8"))
  assert.equal(control.pid, process.pid)
  assert.equal(control.port, port)
  assert.equal(control.host, "127.0.0.1")
  assert.match(control.token, /^[0-9a-f]{64}$/)
  assert.equal(typeof control.startedAt, "string")
  assert.ok(!Number.isNaN(Date.parse(control.startedAt)))
  const token = control.token as string

  const requestLocal = localRequester(port)
  const auth = { Authorization: "Bearer " + token }

  assert.equal((await requestLocal("GET", "/admin/health")).status, 401)
  assert.equal((await requestLocal("GET", "/admin/health", { Authorization: "Bearer short" })).status, 401)
  assert.equal((await requestLocal("GET", "/admin/health",
    { Authorization: "Bearer " + "0".repeat(token.length) })).status, 401)
  for (const [name, value] of [
    ["X-Forwarded-For", "127.0.0.1"], ["X-Forwarded-Host", "mcp.example.com"],
    ["X-Forwarded-Proto", "https"], ["Forwarded", "for=127.0.0.1"],
    ["Tailscale-User-Login", "user@example.com"],
  ]) {
    assert.equal((await requestLocal("GET", "/admin/health", { ...auth, [name]: value })).status, 403)
  }
  assert.equal((await requestLocal("GET", "/admin/health", { ...auth, Host: "evil.example:3848" })).status, 403)
  assert.equal((await requestLocal("GET", "/admin/health", { ...auth, Host: "127.0.0.1" })).status, 403)

  const health = await requestLocal("GET", "/admin/health", auth)
  assert.equal(health.status, 200)
  assert.deepEqual(JSON.parse(health.body), { ok: true, pid: process.pid, startedAt: control.startedAt })
  assert.equal((await requestLocal("POST", "/admin/health", auth)).status, 405)
  assert.equal((await requestLocal("GET", "/admin/restart", auth)).status, 405)

  const restart = await requestLocal("POST", "/admin/restart", auth)
  assert.equal(restart.status, 200)
  assert.equal(restart.headers.connection, "close")
  assert.deepEqual(JSON.parse(restart.body), { restarting: true, pid: process.pid })
  await restarted
  assert.equal(restarts, 1)
  await closed
  assert.ok(!existsSync(controlPath))
})

test("GET /admin/quota enforces local control access and serves cache during a single refresh", { timeout: 5000 }, async t => {
  let finish!: (payload: QuotaPayload) => void
  let fail!: (error: Error) => void
  const first = new Promise<QuotaPayload>(resolve => { finish = resolve })
  const second = new Promise<QuotaPayload>((_, reject) => { fail = reject })
  let calls = 0
  const { port, controlPath } = await fixture(t, {
    token: "static", quotaProbe: () => ++calls === 1 ? first : second,
  })
  const request = localRequester(port)
  const path = "/admin/quota"
  const auth = { Authorization: "Bearer " + JSON.parse(readFileSync(controlPath, "utf8")).token }
  assert.equal((await request("GET", path)).status, 401)
  assert.equal((await request("GET", path, { Authorization: "Bearer static" })).status, 401)
  assert.equal((await request("GET", path, { ...auth, Host: "example.org:3848" })).status, 403)
  for (const header of ["X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Forwarded", "Tailscale-User-Login"]) {
    assert.equal((await request("GET", path, { ...auth, [header]: "proxy" })).status, 403)
  }
  const post = await request("POST", path, auth)
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, "GET")
  assert.equal(calls, 0)

  async function snapshot(query = "") {
    const response = await request("GET", path + query, auth)
    assert.equal(response.status, 200)
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal(response.headers["content-type"], "application/json")
    assert.doesNotMatch(response.body, /sk-|Bearer|eyJ|privateToken/i)
    return JSON.parse(response.body)
  }
  const start = performance.now()
  const loading = await snapshot()
  assert.ok(performance.now() - start < 40)
  assert.equal(loading.status, "loading")
  assert.equal(loading.refreshing, true)
  assert.deepEqual(loading.pools, [])
  assert.deepEqual(await snapshot("?force=1"), loading)
  assert.equal(calls, 1)

  finish({ checked_at: new Date().toISOString(), summary: { ok: ["demo"] },
    pools: [{ id: "demo", provider: "demo", source: "test", level: "ok", status: "ok",
      error: "Bearer privateToken", extra: { detail: "eyJabc.def.ghi" } }] })
  const ready = await snapshot()
  assert.equal(ready.status, "ready")
  assert.equal(ready.refreshing, false)
  assert.equal(ready.stale, false)
  assert.ok(ready.cached_at)
  assert.equal(ready.pools[0].id, "demo")
  assert.equal(ready.pools[0].error, "<redacted>")
  assert.deepEqual(await snapshot("?force=0"), ready)
  assert.deepEqual(await snapshot("?force=1"), { ...ready, refreshing: true })
  assert.equal(calls, 2)
  fail(new Error("failed   sk-secret123"))
  assert.deepEqual(await snapshot(), { ...ready, stale: true, error: "failed <redacted>" })
})

test("quota expiry refreshes in background and disposal ignores late results", async () => {
  assert.equal(sanitizeQuotaError("  Bearer abc\n eyJabc.def.ghi sk-abc  "), "<redacted> <redacted> <redacted>")
  assert.equal(sanitizeQuotaError("token e30.eyJhIjoiYiJ9.sig"), "token <redacted>")
  assert.equal(sanitizeQuotaError("a".repeat(200)).length, 160)
  let calls = 0
  const service = createQuotaService({ ttlMs: 0, probe: async () => ({
    checked_at: String(++calls), pools: [], summary: {},
  }) })
  service.warmup()
  await new Promise(resolve => setImmediate(resolve))
  const expired = service.getSnapshot()
  assert.equal(expired.checked_at, "1")
  assert.ok(expired.stale && expired.refreshing)
  await Promise.resolve()
  service.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(service.getSnapshot(true), { ...expired, refreshing: false })
  assert.equal(calls, 2)

  let failedCalls = 0
  const failing = createQuotaService({ retryCooldownMs: 60_000, probe: async () => {
    failedCalls++
    throw new Error("bad e30.eyJhIjoiYiJ9.sig")
  } })
  assert.equal(failing.getSnapshot().status, "loading")
  await new Promise(resolve => setImmediate(resolve))
  const errSnap = failing.getSnapshot()
  assert.equal(errSnap.status, "error")
  assert.equal(errSnap.refreshing, false)
  assert.equal(errSnap.error, "bad <redacted>")
  assert.equal(failing.getSnapshot().status, "error")
  assert.equal(failedCalls, 1)
  assert.equal(failing.getSnapshot(true).refreshing, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failedCalls, 2)
})

test("a clean profile disables quota even on forced refresh", async t => {
  const dir = mkdtempSync(join(import.meta.dirname, "clean-"))
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.HOME = process.env.USERPROFILE = dir
  const { port, controlPath } = await fixture(t, { token: "static", disableQuotaWarmup: false })
  const auth = { Authorization: "Bearer " + JSON.parse(readFileSync(controlPath, "utf8")).token }
  const response = await localRequester(port)("GET", "/admin/quota?force=1", auth)
  assert.deepEqual(JSON.parse(response.body), { status: "disabled", pools: [] })
})
