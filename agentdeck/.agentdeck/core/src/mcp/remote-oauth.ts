import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDatabase } from "../core/database.js";
import type {
  RemoteMcpConfig,
  RemoteMcpMode,
  RemoteOAuthClientConfig,
} from "./remote-config.js";

const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 3600;
const AUTH_CODE_TTL_SECONDS = 60;
const CSRF_TTL_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_LOCK_MS = 5 * 60 * 1000;

const MODE_RANK: Record<RemoteMcpMode, number> = {
  readonly: 1,
  review: 2,
  brain: 3,
  orchestrate: 4,
};

export interface OAuthAuthContext {
  authType: "oauth2" | "secret-path";
  clientId?: string;
  agentId: string;
  scopes: RemoteMcpMode[];
  effectiveMode: RemoteMcpMode;
}

export function hashSecretScrypt(secret: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(secret, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export function verifyScryptHash(candidate: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    const dummy = Buffer.alloc(64);
    timingSafeEqual(dummy, dummy);
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) {
    const dummy = Buffer.alloc(64);
    timingSafeEqual(dummy, dummy);
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const actual = scryptSync(candidate, salt, expected.length, { N: 16384, r: 8, p: 1 });
  if (actual.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufB, bufB);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function maxScopeMode(scopes: readonly RemoteMcpMode[]): RemoteMcpMode {
  let best: RemoteMcpMode = "readonly";
  for (const scope of scopes) {
    if (MODE_RANK[scope] > MODE_RANK[best]) best = scope;
  }
  return best;
}

export function capModeByScopes(serverMode: RemoteMcpMode, scopes: readonly RemoteMcpMode[]): RemoteMcpMode {
  const tokenBest = maxScopeMode(scopes);
  return MODE_RANK[tokenBest] < MODE_RANK[serverMode] ? tokenBest : serverMode;
}

export function scopeAllowsMode(scopes: readonly RemoteMcpMode[], required: RemoteMcpMode): boolean {
  return MODE_RANK[maxScopeMode(scopes)] >= MODE_RANK[required];
}

export function resolvePublicOrigin(config: RemoteMcpConfig, req: IncomingMessage, fallbackBaseUrl: string): string {
  if (config.publicUrl) {
    return config.publicUrl;
  }
  const forwardedHost = typeof req.headers["x-forwarded-host"] === "string"
    ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
    : undefined;
  const host = forwardedHost || (typeof req.headers.host === "string" ? req.headers.host.trim() : undefined);
  const protoHeader = typeof req.headers["x-forwarded-proto"] === "string"
    ? req.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase()
    : undefined;
  if (host && /^[a-z0-9.\-:[\]]+$/i.test(host)) {
    const proto = protoHeader === "https" || protoHeader === "http" ? protoHeader : "http";
    return `${proto}://${host}`;
  }
  return fallbackBaseUrl;
}

function normalizeResourceUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.hash = "";
    parsed.search = "";
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return undefined;
  }
}

export function matchesConfiguredResource(candidate: string, publicOrigin: string): boolean {
  const normCandidate = normalizeResourceUrl(candidate);
  const normOrigin = normalizeResourceUrl(publicOrigin);
  if (!normCandidate || !normOrigin) return false;
  return normCandidate === normOrigin || normCandidate === `${normOrigin}/mcp`;
}

export function isRedirectUriAllowed(redirectUri: string, allowlist: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return false;
  }
  for (const pattern of allowlist) {
    if (pattern === redirectUri) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      try {
        const prefixUrl = new URL(prefix);
        if (
          parsed.origin === prefixUrl.origin &&
          parsed.pathname.startsWith(prefixUrl.pathname) &&
          !parsed.pathname.includes("..")
        ) {
          return true;
        }
      } catch {
        continue;
      }
    }
  }
  return false;
}

function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key || Object.hasOwn(out, key)) continue;
    let val = part.slice(idx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function parseScopesParam(rawScope: string | null, clientScopes: readonly RemoteMcpMode[]): RemoteMcpMode[] | null {
  if (!rawScope || !rawScope.trim()) {
    return [...clientScopes];
  }
  const requested = rawScope.trim().split(/\s+/).filter(Boolean);
  if (requested.length === 0) return [...clientScopes];
  const valid: RemoteMcpMode[] = [];
  for (const item of requested) {
    if (item !== "readonly" && item !== "review" && item !== "brain" && item !== "orchestrate") {
      return null;
    }
    if (!clientScopes.includes(item)) {
      return null;
    }
    if (!valid.includes(item)) valid.push(item);
  }
  return valid;
}

interface PendingCsrf {
  expiresAt: number;
  clientId: string;
  redirectUri: string;
}

interface RateLimitEntry {
  failures: number[];
  lockedUntil: number;
}

export class RemoteOAuthService {
  private readonly csrfStore = new Map<string, PendingCsrf>();
  private readonly authFailures = new Map<string, RateLimitEntry>();

  constructor(private readonly config: RemoteMcpConfig) {}

  private findClient(clientId: string): RemoteOAuthClientConfig | undefined {
    return this.config.oauthClients.find((client) => client.clientId === clientId);
  }

  private pruneCsrf(now: number): void {
    for (const [token, entry] of this.csrfStore.entries()) {
      if (entry.expiresAt <= now) this.csrfStore.delete(token);
    }
  }

  private rateLimitKey(req: IncomingMessage): string {
    const forwarded = typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0]?.trim()
      : undefined;
    return forwarded || req.socket.remoteAddress || "unknown";
  }

  private checkRateLimit(key: string, now: number): number | undefined {
    const entry = this.authFailures.get(key);
    if (!entry) return undefined;
    if (entry.lockedUntil > now) {
      return Math.ceil((entry.lockedUntil - now) / 1000);
    }
    entry.failures = entry.failures.filter((ts) => now - ts <= RATE_LIMIT_WINDOW_MS);
    if (entry.failures.length === 0) this.authFailures.delete(key);
    return undefined;
  }

  private recordFailure(key: string, now: number): void {
    const entry = this.authFailures.get(key) ?? { failures: [], lockedUntil: 0 };
    entry.failures = entry.failures.filter((ts) => now - ts <= RATE_LIMIT_WINDOW_MS);
    entry.failures.push(now);
    if (entry.failures.length >= RATE_LIMIT_MAX_ATTEMPTS) {
      entry.lockedUntil = now + RATE_LIMIT_LOCK_MS;
    }
    this.authFailures.set(key, entry);
  }

  private clearFailures(key: string): void {
    this.authFailures.delete(key);
  }

  getProtectedResourceMetadata(origin: string): Record<string, unknown> {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["readonly", "review", "brain", "orchestrate"],
    };
  }

  getAuthorizationServerMetadata(origin: string): Record<string, unknown> {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      scopes_supported: ["readonly", "review", "brain", "orchestrate"],
    };
  }

  authenticateBearer(req: IncomingMessage): {
    ok: true;
    context: OAuthAuthContext;
  } | {
    ok: false;
    status: 401 | 403;
    error: "invalid_token" | "insufficient_scope" | "missing_token";
    description: string;
  } {
    const header = req.headers.authorization;
    if (!header || typeof header !== "string") {
      return {
        ok: false,
        status: 401,
        error: "missing_token",
        description: "Bearer access token is required.",
      };
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match?.[1]) {
      return {
        ok: false,
        status: 401,
        error: "invalid_token",
        description: "Malformed Authorization header.",
      };
    }
    const tokenHash = sha256Hex(match[1]);
    const nowIso = new Date().toISOString();
    const db = openDatabase(this.config.projectRoot, this.config.stateDir);
    try {
      const row = db.prepare(`
        SELECT client_id, agent_id, scopes_json, expires_at, revoked_at
        FROM oauth_access_tokens
        WHERE token_hash = ?
      `).get(tokenHash) as {
        client_id: string;
        agent_id: string;
        scopes_json: string;
        expires_at: string;
        revoked_at: string | null;
      } | undefined;
      if (!row || row.revoked_at !== null || row.expires_at <= nowIso) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Access token is invalid, expired, or revoked.",
        };
      }
      const client = this.findClient(row.client_id);
      if (!client) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "OAuth client is no longer registered.",
        };
      }
      const rawScopes = JSON.parse(row.scopes_json) as unknown;
      const scopes = Array.isArray(rawScopes)
        ? rawScopes.filter((s): s is RemoteMcpMode => s === "readonly" || s === "review" || s === "brain" || s === "orchestrate")
        : [];
      if (scopes.length === 0) {
        return {
          ok: false,
          status: 403,
          error: "insufficient_scope",
          description: "Token carries no permitted scopes.",
        };
      }
      return {
        ok: true,
        context: {
          authType: "oauth2",
          clientId: client.clientId,
          agentId: client.agentId,
          scopes,
          effectiveMode: capModeByScopes(this.config.mode, scopes),
        },
      };
    } finally {
      db.close();
    }
  }

  private verifySameOrigin(
    req: IncomingMessage,
    origin: string,
    baseUrl?: string,
  ): {
    ok: boolean;
    originForLog: string;
    refererForLog: string;
    expected: string[];
  } {
    const allowed = new Set<string>();
    const addAllowedOrigin = (candidate: string | undefined): void => {
      if (!candidate) return;
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          allowed.add(parsed.origin);
        }
      } catch {
        // Ignore invalid origin candidate.
      }
    };
    addAllowedOrigin(origin);
    addAllowedOrigin(this.config.publicUrl);
    addAllowedOrigin(baseUrl);
    if (!baseUrl && this.config.port > 0) {
      addAllowedOrigin(`http://${this.config.host}:${this.config.port}`);
    }
    const expected = [...allowed];

    const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    const rawReferer = typeof req.headers.referer === "string" ? req.headers.referer.trim() : "";

    const sanitizeOrigin = (raw: string): string | undefined => {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
        return parsed.origin;
      } catch {
        return undefined;
      }
    };

    const originIsNull = rawOrigin.toLowerCase() === "null";
    const parsedOrigin = rawOrigin && !originIsNull ? sanitizeOrigin(rawOrigin) : undefined;
    const originForLog = !rawOrigin
      ? "-"
      : originIsNull
        ? "null"
        : parsedOrigin ?? "<invalid>";

    const parsedReferer = rawReferer ? sanitizeOrigin(rawReferer) : undefined;
    const refererForLog = !rawReferer ? "-" : parsedReferer ?? "<invalid>";

    if (expected.length === 0) {
      return { ok: false, originForLog, refererForLog, expected };
    }

    if (rawOrigin && !originIsNull) {
      return {
        ok: parsedOrigin !== undefined && allowed.has(parsedOrigin),
        originForLog,
        refererForLog,
        expected,
      };
    }

    if (rawReferer) {
      return {
        ok: parsedReferer !== undefined && allowed.has(parsedReferer),
        originForLog,
        refererForLog,
        expected,
      };
    }

    return { ok: true, originForLog, refererForLog, expected };
  }

  private renderHtmlPage(res: ServerResponse, status: number, title: string, bodyHtml: string, headers: Record<string, string> = {}): void {
    const html = [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${htmlEscape(title)}</title>`,
      "<style>",
      "body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}",
      ".card{background:#1e293b;border:1px solid #334155;border-radius:12px;max-width:460px;width:100%;padding:24px;box-shadow:0 16px 40px rgba(0,0,0,.35)}",
      "h1{font-size:18px;margin:0 0 12px}p{font-size:14px;line-height:1.5;color:#cbd5e1}",
      "dl{background:#0f172a;border:1px solid #334155;border-radius:8px;padding:12px;margin:14px 0;font-size:13px}",
      "dt{color:#94a3b8;font-weight:600;margin-top:6px}dt:first-child{margin-top:0}dd{margin:2px 0 0;word-break:break-all}",
      "label{display:block;font-size:13px;font-weight:600;margin:12px 0 6px}",
      "input[type=password]{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:14px}",
      ".actions{display:flex;flex-direction:row-reverse;gap:10px;margin-top:16px}",
      "button{flex:1;padding:10px 14px;border-radius:8px;border:0;font-size:14px;font-weight:600;cursor:pointer}",
      ".approve{background:#2563eb;color:#fff}.deny{background:#334155;color:#e2e8f0}",
      ".error{background:#7f1d1d;border:1px solid #dc2626;color:#fecaca;padding:10px;border-radius:8px;font-size:13px;margin:12px 0}",
      "</style>",
      "</head>",
      "<body>",
      `<div class="card">${bodyHtml}</div>`,
      "</body>",
      "</html>",
    ].join("");
    res.writeHead(status, {
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "Referrer-Policy": "no-referrer",
      "Content-Type": "text/html; charset=utf-8",
      ...headers,
    });
    res.end(html);
  }

  private renderAuthorizeError(res: ServerResponse, status: number, title: string, message: string): void {
    this.renderHtmlPage(
      res,
      status,
      title,
      `<h1>${htmlEscape(title)}</h1><div class="error">${htmlEscape(message)}</div>`,
    );
  }

  private redirectWithParams(res: ServerResponse, redirectUri: string, params: Record<string, string | undefined>): void {
    const target = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) target.searchParams.set(key, value);
    }
    res.writeHead(302, {
      Location: target.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
  }

  private validateAuthorizeRequest(params: URLSearchParams, origin: string): {
    ok: true;
    client: RemoteOAuthClientConfig;
    redirectUri: string;
    scopes: RemoteMcpMode[];
    codeChallenge: string;
    state?: string;
    resource?: string;
  } | {
    ok: false;
    status: number;
    error: string;
    description: string;
    safeRedirectUri?: string;
    state?: string;
  } {
    const clientId = params.get("client_id")?.trim() ?? "";
    const redirectUri = params.get("redirect_uri")?.trim() ?? "";
    const state = params.get("state") ?? undefined;
    if (!clientId) {
      return { ok: false, status: 400, error: "invalid_request", description: "Missing client_id." };
    }
    const client = this.findClient(clientId);
    if (!client) {
      return { ok: false, status: 400, error: "unauthorized_client", description: "Unknown OAuth client_id." };
    }
    if (!redirectUri || !isRedirectUriAllowed(redirectUri, client.redirectUris)) {
      return { ok: false, status: 400, error: "invalid_request", description: "Invalid or disallowed redirect_uri." };
    }

    const responseType = params.get("response_type")?.trim() ?? "";
    if (responseType !== "code") {
      return {
        ok: false,
        status: 302,
        error: "unsupported_response_type",
        description: "Only response_type=code is supported.",
        safeRedirectUri: redirectUri,
        state,
      };
    }

    const codeChallengeMethod = params.get("code_challenge_method")?.trim() ?? "";
    const codeChallenge = params.get("code_challenge")?.trim() ?? "";
    if (codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return {
        ok: false,
        status: 302,
        error: "invalid_request",
        description: "PKCE S256 code_challenge is required.",
        safeRedirectUri: redirectUri,
        state,
      };
    }

    const resource = params.get("resource")?.trim();
    if (resource && !matchesConfiguredResource(resource, origin)) {
      return {
        ok: false,
        status: 302,
        error: "invalid_target",
        description: "Requested resource does not match this server.",
        safeRedirectUri: redirectUri,
        state,
      };
    }

    const scopes = parseScopesParam(params.get("scope"), client.scopes);
    if (!scopes) {
      return {
        ok: false,
        status: 302,
        error: "invalid_scope",
        description: "Requested scope is not permitted for this client.",
        safeRedirectUri: redirectUri,
        state,
      };
    }

    return {
      ok: true,
      client,
      redirectUri,
      scopes,
      codeChallenge,
      state,
      resource: resource || undefined,
    };
  }

  private renderConsentForm(
    res: ServerResponse,
    origin: string,
    req: IncomingMessage,
    data: {
      client: RemoteOAuthClientConfig;
      redirectUri: string;
      scopes: RemoteMcpMode[];
      codeChallenge: string;
      state?: string;
      resource?: string;
      errorMessage?: string;
    },
    status = 200,
    options: { reuseExistingCsrf?: boolean } = {},
  ): void {
    const now = Date.now();
    this.pruneCsrf(now);
    const existingCookieToken = options.reuseExistingCsrf
      ? parseCookies(req.headers.cookie).sh_oauth_csrf?.trim() ?? ""
      : "";
    const existingPending = existingCookieToken ? this.csrfStore.get(existingCookieToken) : undefined;
    const canReuseExisting = Boolean(
      existingCookieToken &&
      existingPending &&
      existingPending.expiresAt > now &&
      existingPending.clientId === data.client.clientId &&
      existingPending.redirectUri === data.redirectUri,
    );
    const csrfToken = canReuseExisting ? existingCookieToken : randomBytes(32).toString("hex");
    this.csrfStore.set(csrfToken, {
      expiresAt: now + CSRF_TTL_MS,
      clientId: data.client.clientId,
      redirectUri: data.redirectUri,
    });
    const isHttps = origin.startsWith("https://") ||
      (typeof req.headers["x-forwarded-proto"] === "string" &&
        req.headers["x-forwarded-proto"].toLowerCase().includes("https"));
    const cookieParts = [
      `sh_oauth_csrf=${encodeURIComponent(csrfToken)}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/oauth/authorize",
      "Max-Age=600",
      ...(isHttps ? ["Secure"] : []),
    ];
    const redirectUrl = new URL(data.redirectUri);
    const redirectHost = redirectUrl.host;
    const redirectOrigin = redirectUrl.origin;
    // Chromium enforces CSP form-action on 302 redirects after form submission; allow HTTPS OAuth callbacks (and validated loopback HTTP).
    const formActionSources = [
      "'self'",
      "https:",
      ...(redirectOrigin.startsWith("http://") ? [redirectOrigin] : []),
    ];
    const errorHtml = data.errorMessage ? `<div class="error">${htmlEscape(data.errorMessage)}</div>` : "";
    const hidden = (name: string, value: string | undefined) =>
      value === undefined ? "" : `<input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}">`;

    this.renderHtmlPage(
      res,
      status,
      "Authorize Deck Core Remote MCP",
      [
        "<h1>Authorize Remote MCP Client</h1>",
        "<p>Review the client identity and requested permissions, then enter your local Deck Core admin password to approve.</p>",
        "<dl>",
        `<dt>Client ID</dt><dd>${htmlEscape(data.client.clientId)}</dd>`,
        `<dt>Agent Identity</dt><dd>${htmlEscape(data.client.agentId)}</dd>`,
        `<dt>Requested Scopes</dt><dd>${htmlEscape(data.scopes.join(" "))}</dd>`,
        `<dt>Server Mode Ceiling</dt><dd>${htmlEscape(this.config.mode)}</dd>`,
        `<dt>Redirect Host</dt><dd>${htmlEscape(redirectHost)}</dd>`,
        "</dl>",
        errorHtml,
        '<form method="POST" action="/oauth/authorize">',
        hidden("csrf_token", csrfToken),
        hidden("client_id", data.client.clientId),
        hidden("redirect_uri", data.redirectUri),
        hidden("response_type", "code"),
        hidden("code_challenge", data.codeChallenge),
        hidden("code_challenge_method", "S256"),
        hidden("scope", data.scopes.join(" ")),
        hidden("state", data.state),
        hidden("resource", data.resource),
        '<label for="admin_password">Local Admin Password</label>',
        '<input id="admin_password" name="admin_password" type="password" autocomplete="current-password" autofocus>',
        '<div class="actions">',
        '<button class="approve" type="submit" name="decision" value="approve">Approve</button>',
        '<button class="deny" type="submit" name="decision" value="deny">Deny</button>',
        "</div>",
        "</form>",
      ].join(""),
      {
        "Set-Cookie": cookieParts.join("; "),
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action ${formActionSources.join(" ")}`,
      },
    );
  }

  handleAuthorizeGet(req: IncomingMessage, res: ServerResponse, url: URL, origin: string): { errorReason?: string } {
    const validated = this.validateAuthorizeRequest(url.searchParams, origin);
    if (!validated.ok) {
      if (validated.safeRedirectUri) {
        this.redirectWithParams(res, validated.safeRedirectUri, {
          error: validated.error,
          error_description: validated.description,
          state: validated.state,
        });
        return { errorReason: validated.error };
      }
      this.renderAuthorizeError(res, validated.status, "Invalid Authorization Request", validated.description);
      return { errorReason: validated.error };
    }
    this.renderConsentForm(res, origin, req, validated, 200, { reuseExistingCsrf: true });
    return {};
  }

  async handleAuthorizePost(
    req: IncomingMessage,
    res: ServerResponse,
    origin: string,
    rawBody: string,
    baseUrl?: string,
  ): Promise<{ errorReason?: string; logDetail?: string }> {
    const contentType = String(req.headers["content-type"] ?? "");
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType && mediaType !== "application/x-www-form-urlencoded") {
      this.renderAuthorizeError(res, 415, "Unsupported Media Type", "Expected application/x-www-form-urlencoded.");
      return { errorReason: "invalid_content_type" };
    }

    const params = new URLSearchParams(rawBody);
    const validated = this.validateAuthorizeRequest(params, origin);
    if (!validated.ok) {
      if (validated.safeRedirectUri) {
        this.redirectWithParams(res, validated.safeRedirectUri, {
          error: validated.error,
          error_description: validated.description,
          state: validated.state,
        });
        return { errorReason: validated.error };
      }
      this.renderAuthorizeError(res, validated.status, "Invalid Authorization Request", validated.description);
      return { errorReason: validated.error };
    }

    const csrfFromBody = params.get("csrf_token") ?? "";
    const cookies = parseCookies(req.headers.cookie);
    const csrfFromCookie = cookies.sh_oauth_csrf ?? "";
    const now = Date.now();
    const pending = csrfFromBody ? this.csrfStore.get(csrfFromBody) : undefined;
    let csrfFailureReason:
      | "origin_mismatch"
      | "missing_form_token"
      | "missing_cookie"
      | "expired"
      | "token_mismatch"
      | undefined;

    const originCheck = this.verifySameOrigin(req, origin, baseUrl);
    let csrfLogDetail: string | undefined;
    if (!originCheck.ok) {
      csrfFailureReason = "origin_mismatch";
      csrfLogDetail = `origin=${originCheck.originForLog} | referer=${originCheck.refererForLog} | expected=${originCheck.expected.join(",") || "-"}`;
    } else if (!csrfFromBody) {
      csrfFailureReason = "missing_form_token";
    } else if (!csrfFromCookie) {
      csrfFailureReason = "missing_cookie";
    } else if (!safeEqualStrings(csrfFromBody, csrfFromCookie) || !pending) {
      csrfFailureReason = "token_mismatch";
    } else if (pending.expiresAt <= now) {
      csrfFailureReason = "expired";
    } else if (pending.clientId !== validated.client.clientId || pending.redirectUri !== validated.redirectUri) {
      csrfFailureReason = "token_mismatch";
    }
    this.pruneCsrf(now);
    if (csrfFailureReason) {
      this.renderConsentForm(res, origin, req, {
        ...validated,
        errorMessage: "Session expired or CSRF check failed. Please retry.",
      }, 403);
      return {
        errorReason: `csrf_${csrfFailureReason}`,
        ...(csrfLogDetail ? { logDetail: csrfLogDetail } : {}),
      };
    }
    this.csrfStore.delete(csrfFromBody);

    const decision = params.get("decision");
    if (decision === "deny") {
      this.redirectWithParams(res, validated.redirectUri, {
        error: "access_denied",
        error_description: "The user denied the authorization request.",
        state: validated.state,
      });
      return { errorReason: "access_denied" };
    }

    const rlKey = this.rateLimitKey(req);
    const retryAfter = this.checkRateLimit(rlKey, now);
    if (retryAfter !== undefined) {
      this.renderConsentForm(res, origin, req, {
        ...validated,
        errorMessage: `Too many invalid password attempts. Try again in ${retryAfter}s.`,
      }, 429);
      return { errorReason: "rate_limited" };
    }

    const password = params.get("admin_password") ?? "";
    if (!this.config.adminPasswordHash || !password || !verifyScryptHash(password, this.config.adminPasswordHash)) {
      this.recordFailure(rlKey, now);
      this.renderConsentForm(res, origin, req, {
        ...validated,
        errorMessage: "Invalid admin password.",
      }, 403);
      return { errorReason: "invalid_admin_password" };
    }
    this.clearFailures(rlKey);

    const code = randomBytes(32).toString("base64url");
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + AUTH_CODE_TTL_SECONDS * 1000).toISOString();
    const db = openDatabase(this.config.projectRoot, this.config.stateDir);
    try {
      db.prepare(`
        INSERT INTO oauth_auth_codes (
          code_hash, client_id, agent_id, redirect_uri, scopes_json,
          code_challenge, code_challenge_method, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'S256', ?, ?)
      `).run(
        sha256Hex(code),
        validated.client.clientId,
        validated.client.agentId,
        validated.redirectUri,
        JSON.stringify(validated.scopes),
        validated.codeChallenge,
        expiresAt,
        createdAt,
      );
    } finally {
      db.close();
    }

    this.redirectWithParams(res, validated.redirectUri, {
      code,
      state: validated.state,
    });
    return {};
  }

  private authenticateClientRequest(req: IncomingMessage, params: URLSearchParams): RemoteOAuthClientConfig | undefined {
    let clientId = params.get("client_id")?.trim();
    let clientSecret = params.get("client_secret");
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon > 0) {
          const rawId = decoded.slice(0, colon);
          const rawSecret = decoded.slice(colon + 1);
          const decodeFormComponent = (val: string) => {
            try {
              return decodeURIComponent(val.replaceAll("+", " "));
            } catch {
              return val;
            }
          };
          clientId = decodeFormComponent(rawId).trim();
          clientSecret = decodeFormComponent(rawSecret);
        }
      } catch {
        return undefined;
      }
    }
    if (!clientId || !clientSecret) return undefined;
    const client = this.findClient(clientId);
    if (!client) return undefined;
    return verifyScryptHash(clientSecret, client.clientSecretHash) ? client : undefined;
  }

  handleTokenPost(req: IncomingMessage, res: ServerResponse, origin: string, rawBody: string): {
    status: number;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
  } {
    let params: URLSearchParams;
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
        params = new URLSearchParams();
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") params.set(k, v);
        }
      } catch {
        return { status: 400, body: { error: "invalid_request", error_description: "Malformed JSON body." } };
      }
    } else {
      params = new URLSearchParams(rawBody);
    }

    const client = this.authenticateClientRequest(req, params);
    if (!client) {
      return {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="agentdeck-oauth"' },
        body: { error: "invalid_client", error_description: "Client authentication failed." },
      };
    }

    const resource = params.get("resource")?.trim();
    if (resource && !matchesConfiguredResource(resource, origin)) {
      return {
        status: 400,
        body: { error: "invalid_target", error_description: "Requested resource does not match this server." },
      };
    }

    const grantType = params.get("grant_type")?.trim();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const accessExpiresAt = new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
    const refreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString();

    if (grantType === "authorization_code") {
      const code = params.get("code")?.trim() ?? "";
      const redirectUri = params.get("redirect_uri")?.trim() ?? "";
      const codeVerifier = params.get("code_verifier")?.trim() ?? "";
      if (!code || !redirectUri || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        return {
          status: 400,
          body: { error: "invalid_request", error_description: "Missing code, redirect_uri, or valid PKCE code_verifier." },
        };
      }

      const db = openDatabase(this.config.projectRoot, this.config.stateDir);
      try {
        db.exec("BEGIN IMMEDIATE");
        const codeHash = sha256Hex(code);
        const row = db.prepare(`
          SELECT code_hash, client_id, agent_id, redirect_uri, scopes_json, code_challenge, expires_at, used_at
          FROM oauth_auth_codes
          WHERE code_hash = ?
        `).get(codeHash) as {
          code_hash: string;
          client_id: string;
          agent_id: string;
          redirect_uri: string;
          scopes_json: string;
          code_challenge: string;
          expires_at: string;
          used_at: string | null;
        } | undefined;
        if (
          !row ||
          row.used_at !== null ||
          row.expires_at <= nowIso ||
          row.client_id !== client.clientId ||
          row.redirect_uri !== redirectUri
        ) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_grant", error_description: "Authorization code is invalid, expired, or already used." },
          };
        }

        const expectedChallenge = sha256Base64Url(codeVerifier);
        if (!safeEqualStrings(expectedChallenge, row.code_challenge)) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_grant", error_description: "PKCE code_verifier mismatch." },
          };
        }

        const consumed = db.prepare(`
          UPDATE oauth_auth_codes
          SET used_at = ?
          WHERE code_hash = ? AND used_at IS NULL
        `).run(nowIso, codeHash);
        if (consumed.changes !== 1) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_grant", error_description: "Authorization code already consumed." },
          };
        }

        const accessToken = `sh_at_${randomBytes(32).toString("base64url")}`;
        const refreshToken = `sh_rt_${randomBytes(32).toString("base64url")}`;
        const refreshHash = sha256Hex(refreshToken);

        db.prepare(`
          INSERT INTO oauth_refresh_tokens (
            token_hash, client_id, agent_id, scopes_json, expires_at, last_used_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(refreshHash, client.clientId, client.agentId, row.scopes_json, refreshExpiresAt, nowIso, nowIso);

        db.prepare(`
          INSERT INTO oauth_access_tokens (
            token_hash, client_id, agent_id, scopes_json, refresh_token_hash, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(sha256Hex(accessToken), client.clientId, client.agentId, row.scopes_json, refreshHash, accessExpiresAt, nowIso);

        db.exec("COMMIT");
        const grantedScopes = JSON.parse(row.scopes_json) as RemoteMcpMode[];
        return {
          status: 200,
          body: {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: ACCESS_TOKEN_TTL_SECONDS,
            refresh_token: refreshToken,
            scope: grantedScopes.join(" "),
          },
        };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
        throw error;
      } finally {
        db.close();
      }
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token")?.trim() ?? "";
      if (!refreshToken) {
        return {
          status: 400,
          body: { error: "invalid_request", error_description: "Missing refresh_token." },
        };
      }
      const refreshHash = sha256Hex(refreshToken);
      const db = openDatabase(this.config.projectRoot, this.config.stateDir);
      try {
        db.exec("BEGIN IMMEDIATE");
        const row = db.prepare(`
          SELECT token_hash, client_id, agent_id, scopes_json, expires_at, revoked_at
          FROM oauth_refresh_tokens
          WHERE token_hash = ?
        `).get(refreshHash) as {
          token_hash: string;
          client_id: string;
          agent_id: string;
          scopes_json: string;
          expires_at: string;
          revoked_at: string | null;
        } | undefined;
        if (!row || row.revoked_at !== null || row.expires_at <= nowIso || row.client_id !== client.clientId) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_grant", error_description: "Refresh token is invalid, expired, or revoked." },
          };
        }

        const storedScopes = (JSON.parse(row.scopes_json) as RemoteMcpMode[]).filter((s) =>
          client.scopes.includes(s),
        );
        if (storedScopes.length === 0) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_scope", error_description: "Client no longer holds valid scopes." },
          };
        }

        const requestedScopes = parseScopesParam(params.get("scope"), storedScopes);
        if (!requestedScopes) {
          db.exec("ROLLBACK");
          return {
            status: 400,
            body: { error: "invalid_scope", error_description: "Requested scope exceeds original grant." },
          };
        }

        // Non-rotating Refresh Token (Google Persistent Linking): keep same refreshToken & slide expiry.
        db.prepare(`
          UPDATE oauth_refresh_tokens
          SET expires_at = ?, last_used_at = ?
          WHERE token_hash = ? AND revoked_at IS NULL
        `).run(refreshExpiresAt, nowIso, refreshHash);

        const accessToken = `sh_at_${randomBytes(32).toString("base64url")}`;
        db.prepare(`
          INSERT INTO oauth_access_tokens (
            token_hash, client_id, agent_id, scopes_json, refresh_token_hash, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          sha256Hex(accessToken),
          client.clientId,
          client.agentId,
          JSON.stringify(requestedScopes),
          refreshHash,
          accessExpiresAt,
          nowIso,
        );

        db.exec("COMMIT");
        return {
          status: 200,
          body: {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: ACCESS_TOKEN_TTL_SECONDS,
            refresh_token: refreshToken,
            scope: requestedScopes.join(" "),
          },
        };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
        throw error;
      } finally {
        db.close();
      }
    }

    return {
      status: 400,
      body: { error: "unsupported_grant_type", error_description: `Unsupported grant_type "${grantType ?? ""}".` },
    };
  }

  handleRevokePost(req: IncomingMessage, rawBody: string): {
    status: number;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
  } {
    const params = new URLSearchParams(rawBody);
    const client = this.authenticateClientRequest(req, params);
    if (!client) {
      return {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="agentdeck-oauth"' },
        body: { error: "invalid_client", error_description: "Client authentication failed." },
      };
    }

    const token = params.get("token")?.trim();
    if (token) {
      const tokenHash = sha256Hex(token);
      const nowIso = new Date().toISOString();
      const db = openDatabase(this.config.projectRoot, this.config.stateDir);
      try {
        db.exec("BEGIN IMMEDIATE");
        const revRefresh = db.prepare(`
          UPDATE oauth_refresh_tokens
          SET revoked_at = COALESCE(revoked_at, ?)
          WHERE token_hash = ? AND client_id = ?
        `).run(nowIso, tokenHash, client.clientId);
        if (revRefresh.changes > 0) {
          db.prepare(`
            UPDATE oauth_access_tokens
            SET revoked_at = COALESCE(revoked_at, ?)
            WHERE refresh_token_hash = ? AND client_id = ?
          `).run(nowIso, tokenHash, client.clientId);
        } else {
          db.prepare(`
            UPDATE oauth_access_tokens
            SET revoked_at = COALESCE(revoked_at, ?)
            WHERE token_hash = ? AND client_id = ?
          `).run(nowIso, tokenHash, client.clientId);
        }
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    }
    return { status: 200, body: {} };
  }
}
