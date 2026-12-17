import "../fixtures/isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadRemoteMcpConfig } from "../../src/mcp/remote-config.js";
import { capModeByScopes, hashSecretScrypt, verifyScryptHash } from "../../src/mcp/remote-oauth.js";
import { startRemoteMcpServer, type RunningRemoteMcpServer } from "../../src/mcp/remote-server.js";

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

function parseCsrfFromHtml(html: string): string {
  const match = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  assert.ok(match?.[1], "Expected csrf_token hidden field in consent HTML");
  return match[1];
}

function parseSetCookie(headers: Headers): string {
  const raw = headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

async function authorizeAndGetCode(params: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  adminPassword: string;
  scope?: string;
  state?: string;
  resource?: string;
  extraHeaders?: Record<string, string>;
}): Promise<{ location: URL; setCookieHeader: string }> {
  const authUrl = new URL(`${params.baseUrl}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", params.clientId);
  authUrl.searchParams.set("redirect_uri", params.redirectUri);
  authUrl.searchParams.set("code_challenge", params.codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  if (params.scope !== undefined) authUrl.searchParams.set("scope", params.scope);
  if (params.state !== undefined) authUrl.searchParams.set("state", params.state);
  if (params.resource !== undefined) authUrl.searchParams.set("resource", params.resource);

  const getRes = await fetch(authUrl, { headers: params.extraHeaders });
  assert.equal(getRes.status, 200);
  const setCookieHeader = getRes.headers.get("set-cookie") ?? "";
  const cookiePair = parseSetCookie(getRes.headers);
  const html = await getRes.text();
  const csrf = parseCsrfFromHtml(html);

  const form = new URLSearchParams({
    csrf_token: csrf,
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    admin_password: params.adminPassword,
    decision: "approve",
    ...(params.scope !== undefined ? { scope: params.scope } : {}),
    ...(params.state !== undefined ? { state: params.state } : {}),
    ...(params.resource !== undefined ? { resource: params.resource } : {}),
  });

  const postRes = await fetch(`${params.baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookiePair,
      ...(params.extraHeaders ?? {}),
    },
    body: form.toString(),
    redirect: "manual",
  });
  assert.equal(postRes.status, 302);
  const location = postRes.headers.get("location");
  assert.ok(location, "Expected redirect Location after approve");
  return { location: new URL(location), setCookieHeader };
}

describe("Deck Core Remote MCP OAuth 2.1", () => {
  const adminPassword = "super-secret-admin-password-2026";
  const mainSecret = "main-client-secret-value-123456";
  const altSecret = "alt-client-secret-value-654321";
  const mainRedirect = "https://oauth-redirect.googleusercontent.com/r/project-main";
  const altRedirect = "https://oauth-redirect-sandbox.googleusercontent.com/a/project-alt";

  let rootDir: string;
  let hubDir: string;
  let clientsPath: string;
  let server: RunningRemoteMcpServer;
  const capturedLogs: string[] = [];

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "agentdeck-oauth-test-"));
    hubDir = join(rootDir, "AgentDeck");
    mkdirSync(join(hubDir, ".agentdeck/state", "context"), { recursive: true });
    writeFileSync(join(hubDir, ".agentdeck/state", "context", "MAP.md"), "# Map\n", "utf8");

    clientsPath = join(hubDir, ".agentdeck/state", "remote-oauth-clients.local.json");
    writeFileSync(
      clientsPath,
      JSON.stringify({
        clients: [
          {
            clientId: "gemini-web-main",
            clientSecretHash: hashSecretScrypt(mainSecret),
            agentId: "gemini-web:main",
            scopes: ["readonly", "review"],
            redirectUris: [
              "https://oauth-redirect.googleusercontent.com/r/*",
              "https://oauth-redirect.googleusercontent.com/a/*",
            ],
          },
          {
            clientId: "gemini-web-alt",
            clientSecretHash: hashSecretScrypt(altSecret),
            agentId: "gemini-web:alt",
            scopes: ["readonly", "review", "orchestrate"],
            redirectUris: [
              "https://oauth-redirect-sandbox.googleusercontent.com/a/*",
            ],
          },
        ],
      }),
      "utf8",
    );

    server = await startRemoteMcpServer({
      auth: "oauth2",
      mode: "orchestrate",
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://mcp.example.ts.net",
      adminPasswordHash: hashSecretScrypt(adminPassword),
      oauthClientsPath: clientsPath,
      projectRoot: hubDir,
      obsidianDir: hubDir,
      logger: (line) => capturedLogs.push(line),
    });
  });

  after(async () => {
    await server?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("config enforces oauth2 for review/orchestrate and requires adminPasswordHash + clients", () => {
    assert.throws(
      () => loadRemoteMcpConfig({ auth: "oauth2", mode: "review", projectRoot: hubDir, oauthClientsPath: clientsPath }, {}),
      /AGENTDECK_REMOTE_ADMIN_PASSWORD_HASH/,
    );
    assert.throws(
      () => loadRemoteMcpConfig({ auth: "secret-path", mode: "orchestrate", secret: "x".repeat(24), projectRoot: hubDir }, {}),
      /AGENTDECK_REMOTE_AUTH=oauth2 is required/,
    );
  });

  test("RFC 9728 / RFC 8414 metadata and pre-auth 401 behavior on /mcp", async () => {
    for (const wkPath of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await fetch(`${server.baseUrl}${wkPath}`);
      assert.equal(res.status, 200);
      const body = await res.json() as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
      assert.equal(body.resource, "https://mcp.example.ts.net/mcp");
      assert.deepEqual(body.authorization_servers, ["https://mcp.example.ts.net"]);
      assert.deepEqual(body.scopes_supported, ["readonly", "review", "brain", "orchestrate"]);
    }

    assert.equal(capModeByScopes("brain", ["readonly", "review", "orchestrate"]), "brain");
    assert.equal(capModeByScopes("orchestrate", ["readonly", "review", "brain"]), "brain");

    const asRes = await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json() as {
      issuer: string;
      response_types_supported: string[];
      grant_types_supported: string[];
      code_challenge_methods_supported: string[];
      revocation_endpoint: string;
      scopes_supported: string[];
    };
    assert.deepEqual(asMeta.scopes_supported, ["readonly", "review", "brain", "orchestrate"]);
    assert.equal(asMeta.issuer, "https://mcp.example.ts.net");
    assert.deepEqual(asMeta.response_types_supported, ["code"]);
    assert.deepEqual(asMeta.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
    assert.equal(asMeta.revocation_endpoint, "https://mcp.example.ts.net/oauth/revoke");

    // Unauthenticated POST, GET, HEAD to /mcp MUST all return 401 + WWW-Authenticate before 405
    for (const method of ["POST", "GET", "HEAD"]) {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
      });
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} /mcp`);
      const www = res.headers.get("www-authenticate") ?? "";
      assert.match(www, /^Bearer resource_metadata="https:\/\/mcp\.example\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/);
    }

    // OPTIONS still returns 204
    const opt = await fetch(`${server.baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(opt.status, 204);
  });

  test("PKCE S256, omitted scope fallback, RFC 8707 resource, non-rotating refresh, restart persistence, and revoke", async () => {
    const pkce = pkcePair();
    const { location, setCookieHeader } = await authorizeAndGetCode({
      baseUrl: server.baseUrl,
      clientId: "gemini-web-main",
      redirectUri: mainRedirect,
      codeChallenge: pkce.challenge,
      adminPassword,
      // omit scope -> defaults to client's ["readonly", "review"]
      state: "opaque-state-123",
      resource: "https://mcp.example.ts.net/mcp/",
    });
    assert.match(setCookieHeader, /;\s*Secure\b/i);
    assert.equal(location.searchParams.get("state"), "opaque-state-123");
    const code = location.searchParams.get("code");
    assert.ok(code);

    // Exchange using client_secret_basic
    const basicAuth = Buffer.from(`gemini-web-main:${mainSecret}`).toString("base64");
    const tokenRes = await fetch(`${server.baseUrl}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: mainRedirect,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = await tokenRes.json() as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    };
    assert.equal(tokenBody.token_type, "Bearer");
    assert.equal(tokenBody.scope, "readonly review");
    assert.ok(tokenBody.access_token);
    assert.ok(tokenBody.refresh_token);

    // Replay of single-use auth code must fail
    const replay = await fetch(`${server.baseUrl}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: mainRedirect,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    assert.equal(replay.status, 400);

    // Authenticated GET /mcp -> 405
    const getAuthed = await fetch(`${server.baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    });
    assert.equal(getAuthed.status, 405);

    // Refresh via client_secret_post MUST preserve exact same refresh_token (non-rotating)
    const refreshRes = await fetch(`${server.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "gemini-web-main",
        client_secret: mainSecret,
        refresh_token: tokenBody.refresh_token,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json() as { access_token: string; refresh_token: string };
    assert.equal(refreshed.refresh_token, tokenBody.refresh_token);
    assert.notEqual(refreshed.access_token, tokenBody.access_token);

    // Restart server: tokens remain valid via SQLite persistence
    await server.close();
    server = await startRemoteMcpServer({
      auth: "oauth2",
      mode: "orchestrate",
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://mcp.example.ts.net",
      adminPasswordHash: hashSecretScrypt(adminPassword),
      oauthClientsPath: clientsPath,
      projectRoot: hubDir,
      obsidianDir: hubDir,
      logger: (line) => capturedLogs.push(line),
    });

    const postRestart = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${refreshed.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(postRestart.status, 200);

    // Revoke refresh token -> invalidates both refresh_token and access_token
    const revokeRes = await fetch(`${server.baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({ token: tokenBody.refresh_token }).toString(),
    });
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${refreshed.access_token}`,
      },
      body: "{}",
    });
    assert.equal(afterRevoke.status, 401);

    // Verify no plaintext secrets/tokens leaked into diagnostic logs
    const joinedLogs = capturedLogs.join("\n");
    for (const secretVal of [adminPassword, mainSecret, altSecret, code, tokenBody.access_token, tokenBody.refresh_token, refreshed.access_token]) {
      assert.equal(joinedLogs.includes(secretVal), false);
    }
    const auditPath = join(hubDir, ".agentdeck/state", "remote-audit.jsonl");
    if (existsSync(auditPath)) {
      const auditRaw = readFileSync(auditPath, "utf8");
      assert.equal(auditRaw.includes(refreshed.access_token), false);
    }
  });

  test("deny preserves state, bad redirect_uri never redirects, and wrong password triggers rate limit", async () => {
    const pkce = pkcePair();
    // Disallowed redirect_uri -> 400 HTML (no 302)
    const badRedirect = await fetch(
      `${server.baseUrl}/oauth/authorize?response_type=code&client_id=gemini-web-main&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    assert.equal(badRedirect.status, 400);

    // Deny preserves state
    const getRes = await fetch(
      `${server.baseUrl}/oauth/authorize?response_type=code&client_id=gemini-web-alt&redirect_uri=${encodeURIComponent(altRedirect)}&code_challenge=${pkce.challenge}&code_challenge_method=S256&state=deny-state`,
    );
    assert.equal(getRes.status, 200);
    const cookie = parseSetCookie(getRes.headers);
    const csrf = parseCsrfFromHtml(await getRes.text());
    const denyRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
      body: new URLSearchParams({
        csrf_token: csrf,
        client_id: "gemini-web-alt",
        redirect_uri: altRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "deny-state",
        decision: "deny",
      }).toString(),
      redirect: "manual",
    });
    assert.equal(denyRes.status, 302);
    const denyLoc = new URL(denyRes.headers.get("location")!);
    assert.equal(denyLoc.searchParams.get("error"), "access_denied");
    assert.equal(denyLoc.searchParams.get("state"), "deny-state");

    // Repeated wrong password triggers 429 lockout
    let got429 = false;
    for (let i = 0; i < 6; i += 1) {
      const formPage = await fetch(
        `${server.baseUrl}/oauth/authorize?response_type=code&client_id=gemini-web-alt&redirect_uri=${encodeURIComponent(altRedirect)}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
        { headers: { "x-forwarded-for": "203.0.113.99" } },
      );
      const c = parseSetCookie(formPage.headers);
      const token = parseCsrfFromHtml(await formPage.text());
      const attempt = await fetch(`${server.baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: c,
          "x-forwarded-for": "203.0.113.99",
        },
        body: new URLSearchParams({
          csrf_token: token,
          client_id: "gemini-web-alt",
          redirect_uri: altRedirect,
          response_type: "code",
          code_challenge: pkce.challenge,
          code_challenge_method: "S256",
          admin_password: "wrong-password",
          decision: "approve",
        }).toString(),
      });
      if (attempt.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);
  });

  test("HTTPS reverse-proxy browser flow: CSP permits cross-origin 302 redirect, multi-cookie & charset=UTF-8 POST succeed, and CSRF errors log reason codes", async () => {
    const pkce = pkcePair();
    const authUrl = new URL(`${server.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "gemini-web-main");
    authUrl.searchParams.set("redirect_uri", mainRedirect);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "proxy-e2e-state");

    const getRes = await fetch(authUrl, {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp.example.ts.net",
      },
    });
    assert.equal(getRes.status, 200);
    const setCookieHeader = getRes.headers.get("set-cookie") ?? "";
    assert.match(setCookieHeader, /^sh_oauth_csrf=[^;]+/);
    assert.match(setCookieHeader, /;\s*HttpOnly\b/i);
    assert.match(setCookieHeader, /;\s*SameSite=Lax\b/i);
    assert.match(setCookieHeader, /;\s*Path=\/oauth\/authorize\b/i);
    assert.match(setCookieHeader, /;\s*Secure\b/i);
    assert.equal(/;\s*Domain=/i.test(setCookieHeader), false);

    const csp = getRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /\bform-action\s+[^;]*'self'/);
    assert.match(csp, /\bform-action\s+[^;]*https:/);

    const cookiePair = parseSetCookie(getRes.headers);
    const html = await getRes.text();
    const csrfToken = parseCsrfFromHtml(html);

    const baseFormParams = {
      csrf_token: csrfToken,
      client_id: "gemini-web-main",
      redirect_uri: mainRedirect,
      response_type: "code",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state: "proxy-e2e-state",
      admin_password: adminPassword,
      decision: "approve",
    };

    // 1. Cross-origin submission must fail with 403 and log csrf_origin_mismatch (without consuming/leaking token)
    const badOriginLogStart = capturedLogs.length;
    const badOriginRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://evil.example.com",
        Cookie: cookiePair,
      },
      body: new URLSearchParams(baseFormParams).toString(),
      redirect: "manual",
    });
    assert.equal(badOriginRes.status, 403);
    assert.match(await badOriginRes.text(), /Session expired or CSRF check failed/);
    assert.match(capturedLogs.slice(badOriginLogStart).join("\n"), /error=csrf_origin_mismatch\b/);

    // 2. Missing cookie logs csrf_missing_cookie AND error redraw issues a fresh cookie + hidden token that works on retry
    const noCookieLogStart = capturedLogs.length;
    const noCookieRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://mcp.example.ts.net",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp.example.ts.net",
      },
      body: new URLSearchParams(baseFormParams).toString(),
      redirect: "manual",
    });
    assert.equal(noCookieRes.status, 403);
    assert.match(capturedLogs.slice(noCookieLogStart).join("\n"), /error=csrf_missing_cookie\b/);
    const retryCookiePair = parseSetCookie(noCookieRes.headers);
    const retryCsrf = parseCsrfFromHtml(await noCookieRes.text());

    // 2b. Missing form token logs csrf_missing_form_token; mismatched token logs csrf_token_mismatch
    const missingFormLogStart = capturedLogs.length;
    const missingFormRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://mcp.example.ts.net",
        Cookie: retryCookiePair,
      },
      body: new URLSearchParams({
        ...baseFormParams,
        csrf_token: "",
      }).toString(),
      redirect: "manual",
    });
    assert.equal(missingFormRes.status, 403);
    assert.match(capturedLogs.slice(missingFormLogStart).join("\n"), /error=csrf_missing_form_token\b/);
    const mismatchCookiePair = parseSetCookie(missingFormRes.headers);
    const mismatchCsrf = parseCsrfFromHtml(await missingFormRes.text());

    const mismatchLogStart = capturedLogs.length;
    const mismatchRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://mcp.example.ts.net",
        Cookie: mismatchCookiePair,
      },
      body: new URLSearchParams({
        ...baseFormParams,
        csrf_token: "0".repeat(64),
      }).toString(),
      redirect: "manual",
    });
    assert.equal(mismatchRes.status, 403);
    assert.match(capturedLogs.slice(mismatchLogStart).join("\n"), /error=csrf_token_mismatch\b/);
    const finalCookiePair = parseSetCookie(mismatchRes.headers);
    const finalCsrf = parseCsrfFromHtml(await mismatchRes.text());

    // 3. Valid proxied browser POST with Origin: <publicUrl>, multi-value Cookie (spaces, '=' inside values, malformed '%'), and charset=UTF-8
    const postRes = await fetch(`${server.baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://mcp.example.ts.net",
        Referer: authUrl.toString().replace(server.baseUrl, "https://mcp.example.ts.net"),
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp.example.ts.net",
        Cookie: `bad_pct=100%ZZ; extra=a=b=c;  ${finalCookiePair} ; trailing=x==`,
      },
      body: new URLSearchParams({
        ...baseFormParams,
        csrf_token: finalCsrf,
      }).toString(),
      redirect: "manual",
    });
    assert.equal(postRes.status, 302);
    const location = new URL(postRes.headers.get("location")!);
    assert.equal(location.origin + location.pathname, mainRedirect);
    assert.ok(location.searchParams.get("code"));
    assert.equal(location.searchParams.get("state"), "proxy-e2e-state");

    // Verify neither CSRF tokens nor adminPassword leaked to logs
    const joined = capturedLogs.join("\n");
    assert.equal(joined.includes(csrfToken), false);
    assert.equal(joined.includes(retryCsrf), false);
    assert.equal(joined.includes(mismatchCsrf), false);
    assert.equal(joined.includes(finalCsrf), false);
    assert.equal(joined.includes(adminPassword), false);
  });

  test("Tailscale proxy Host: 127.0.0.1:3847 + Origin, missing/null Origin, cross-site Referer/Origin diagnostics, and double GET CSRF reuse", async () => {
    const pkce = pkcePair();
    const authUrl = new URL(`${server.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "gemini-web-main");
    authUrl.searchParams.set("redirect_uri", mainRedirect);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "tailscale-race-state");

    // Helper using node:http so we can override Host header (undici fetch forbids Host)
    const rawHttpPost = (
      headers: Record<string, string>,
      body: string,
    ): Promise<{ status: number; location?: string; text: string }> =>
      new Promise((resolve, reject) => {
        const target = new URL(`${server.baseUrl}/oauth/authorize`);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: target.pathname,
            method: "POST",
            headers: {
              ...headers,
              "Content-Length": String(Buffer.byteLength(body, "utf8")),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                location: typeof res.headers.location === "string" ? res.headers.location : undefined,
                text: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        req.write(body);
        req.end();
      });

    // 1. Consecutive double GET /oauth/authorize reuses the valid CSRF cookie and does not overwrite it
    const get1 = await fetch(authUrl, {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "mcp.example.ts.net" },
    });
    assert.equal(get1.status, 200);
    const cookie1 = parseSetCookie(get1.headers);
    const csrf1 = parseCsrfFromHtml(await get1.text());

    const get2 = await fetch(authUrl, {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp.example.ts.net",
        Cookie: cookie1,
      },
    });
    assert.equal(get2.status, 200);
    const cookie2 = parseSetCookie(get2.headers);
    const csrf2 = parseCsrfFromHtml(await get2.text());
    assert.equal(csrf2, csrf1, "Second GET must reuse existing valid CSRF token");
    assert.equal(cookie2, cookie1, "Second GET must not overwrite existing valid CSRF cookie");

    // 2. Cross-site Origin and cross-site Referer are blocked with sanitized diagnostics (no path/query/cookie/password)
    const crossOriginLogsStart = capturedLogs.length;
    const evilOriginRes = await rawHttpPost(
      {
        Host: "127.0.0.1:3847",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
        Cookie: cookie1,
      },
      new URLSearchParams({
        csrf_token: csrf1,
        client_id: "gemini-web-main",
        redirect_uri: mainRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "tailscale-race-state",
        admin_password: adminPassword,
        decision: "approve",
      }).toString(),
    );
    assert.equal(evilOriginRes.status, 403);
    const evilOriginLog = capturedLogs.slice(crossOriginLogsStart).join("\n");
    assert.match(evilOriginLog, /error=csrf_origin_mismatch\b/);
    assert.match(evilOriginLog, /origin=https:\/\/evil\.example\b/);
    assert.match(evilOriginLog, /expected=https:\/\/mcp\.example\.ts\.net,/);
    assert.equal(evilOriginLog.includes(adminPassword), false);
    assert.equal(evilOriginLog.includes(csrf1), false);

    const crossRefLogsStart = capturedLogs.length;
    const evilRefRes = await rawHttpPost(
      {
        Host: "127.0.0.1:3847",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "null",
        Referer: "https://evil.example/phish?secret_param=do-not-log",
        Cookie: cookie1,
      },
      new URLSearchParams({
        csrf_token: csrf1,
        client_id: "gemini-web-main",
        redirect_uri: mainRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "tailscale-race-state",
        admin_password: adminPassword,
        decision: "approve",
      }).toString(),
    );
    assert.equal(evilRefRes.status, 403);
    const evilRefLog = capturedLogs.slice(crossRefLogsStart).join("\n");
    assert.match(evilRefLog, /error=csrf_origin_mismatch\b/);
    assert.match(evilRefLog, /origin=null\b/);
    assert.match(evilRefLog, /referer=https:\/\/evil\.example\b/);
    assert.equal(evilRefLog.includes("do-not-log"), false);
    assert.equal(evilRefLog.includes("phish"), false);

    // 3. Tailscale Funnel proxy: Host rewritten to 127.0.0.1:3847 + Origin: <publicUrl> succeeds 302
    const proxiedPost = await rawHttpPost(
      {
        Host: "127.0.0.1:3847",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://mcp.example.ts.net:443",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp.example.ts.net",
        Cookie: cookie1,
      },
      new URLSearchParams({
        csrf_token: csrf1,
        client_id: "gemini-web-main",
        redirect_uri: mainRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "tailscale-race-state",
        admin_password: adminPassword,
        decision: "approve",
      }).toString(),
    );
    assert.equal(proxiedPost.status, 302);
    assert.ok(proxiedPost.location);
    const proxiedLoc = new URL(proxiedPost.location);
    assert.ok(proxiedLoc.searchParams.get("code"));
    assert.equal(proxiedLoc.searchParams.get("state"), "tailscale-race-state");

    // 4. Missing Origin & Referer (e.g. Referrer-Policy: no-referrer) falls through to CSRF cookie + password and succeeds 302
    const getNoHdr = await fetch(authUrl);
    assert.equal(getNoHdr.status, 200);
    const noHdrCookie = parseSetCookie(getNoHdr.headers);
    const noHdrCsrf = parseCsrfFromHtml(await getNoHdr.text());
    const noOriginPost = await rawHttpPost(
      {
        Host: "127.0.0.1:3847",
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: noHdrCookie,
      },
      new URLSearchParams({
        csrf_token: noHdrCsrf,
        client_id: "gemini-web-main",
        redirect_uri: mainRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "no-origin-state",
        admin_password: adminPassword,
        decision: "approve",
      }).toString(),
    );
    assert.equal(noOriginPost.status, 302);
    assert.ok(noOriginPost.location);
    assert.equal(new URL(noOriginPost.location).searchParams.get("state"), "no-origin-state");

    // 5. Origin: null without Referer also falls through to CSRF cookie + password and succeeds 302
    const getNullHdr = await fetch(authUrl);
    assert.equal(getNullHdr.status, 200);
    const nullHdrCookie = parseSetCookie(getNullHdr.headers);
    const nullHdrCsrf = parseCsrfFromHtml(await getNullHdr.text());
    const nullOriginPost = await rawHttpPost(
      {
        Host: "127.0.0.1:3847",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "null",
        Cookie: nullHdrCookie,
      },
      new URLSearchParams({
        csrf_token: nullHdrCsrf,
        client_id: "gemini-web-main",
        redirect_uri: mainRedirect,
        response_type: "code",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "null-origin-state",
        admin_password: adminPassword,
        decision: "approve",
      }).toString(),
    );
    assert.equal(nullOriginPost.status, 302);
    assert.ok(nullOriginPost.location);
    assert.equal(new URL(nullOriginPost.location).searchParams.get("state"), "null-origin-state");
  });

  test("CLI remote-oauth init-admin and add-client generate valid local configs", () => {
    const cliRoot = mkdtempSync(join(tmpdir(), "agentdeck-oauth-cli-"));
    try {
      const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
      const tsxCli = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url));
      const initOut = execFileSync(
        process.execPath,
        [tsxCli, cliPath, "remote-oauth", "init-admin", "--password", "cli-admin-pw-2026", "--write", "--project-root", cliRoot],
        { encoding: "utf8", windowsHide: true },
      );
      const initParsed = JSON.parse(initOut) as { adminPasswordHash: string; writtenTo: string };
      assert.equal(verifyScryptHash("cli-admin-pw-2026", initParsed.adminPasswordHash), true);
      assert.equal(existsSync(initParsed.writtenTo), true);

      const addOut = execFileSync(
        process.execPath,
        [
          tsxCli,
          cliPath,
          "remote-oauth",
          "add-client",
          "--client-id",
          "web-main",
          "--agent-id",
          "gemini-web:main",
          "--scopes",
          "readonly,review",
          "--project-root",
          cliRoot,
        ],
        { encoding: "utf8", windowsHide: true },
      );
      const addParsed = JSON.parse(addOut) as { clientId: string; clientSecret: string; writtenTo: string };
      assert.equal(addParsed.clientId, "web-main");
      assert.ok(addParsed.clientSecret.startsWith("sh_cs_"));

      const loaded = loadRemoteMcpConfig({ projectRoot: cliRoot, mode: "review", auth: "oauth2" }, {});
      assert.equal(loaded.oauthClients.length, 1);
      assert.equal(loaded.oauthClients[0]!.agentId, "gemini-web:main");
      assert.equal(verifyScryptHash(addParsed.clientSecret, loaded.oauthClients[0]!.clientSecretHash), true);
    } finally {
      rmSync(cliRoot, { recursive: true, force: true });
    }
  });

  test("consent form places Approve as first submit button so pressing Enter approves", async () => {
    const { challenge } = pkcePair();
    const authUrl = new URL(`${server.baseUrl}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "gemini-web-main");
    authUrl.searchParams.set("redirect_uri", mainRedirect);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const res = await fetch(authUrl);
    assert.equal(res.status, 200);
    const html = await res.text();
    const approveIdx = html.indexOf('value="approve"');
    const denyIdx = html.indexOf('value="deny"');
    assert.ok(approveIdx > 0 && denyIdx > 0, "Expected both approve and deny buttons in consent HTML");
    assert.ok(approveIdx < denyIdx, "Approve must appear before Deny in DOM so Enter submits approve");
  });
});
