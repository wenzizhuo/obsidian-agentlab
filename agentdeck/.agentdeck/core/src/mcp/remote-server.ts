import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { openDatabase } from "../core/database.js";
import { startWorkbenchWatcher, type WorkbenchWatcherHandle } from "../core/workbench.js";
import {
  loadRemoteMcpConfig,
  type RemoteMcpAuthMode,
  type RemoteMcpConfig,
  type RemoteMcpConfigOverrides,
} from "./remote-config.js";
import {
  RemoteOAuthService,
  resolvePublicOrigin,
  type OAuthAuthContext,
} from "./remote-oauth.js";
import { secretsMatch } from "./remote-security.js";
import { registerRemoteReadOnlyTools } from "./remote-tools.js";

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
};

export function redactRemotePathname(pathname: string): string {
  return pathname.replace(/(\/mcp\/)[^/]+/g, "$1***");
}

function describeJsonRpc(parsed: unknown): string {
  if (!parsed) return "-";
  if (Array.isArray(parsed)) {
    return parsed.map((item) => describeJsonRpc(item)).join(",");
  }
  if (typeof parsed === "object" && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.method === "string") {
      if (rec.method === "tools/call" && rec.params && typeof rec.params === "object") {
        const name = (rec.params as Record<string, unknown>).name;
        if (typeof name === "string" && name.trim()) {
          return `tools/call(${name.trim()})`;
        }
      }
      return rec.method;
    }
  }
  return "non-rpc-json";
}

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("Request body must be valid JSON.");
    this.name = "InvalidJsonError";
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
): void {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : JSON.stringify(body));
}

async function readTextBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const text = (await readTextBody(req, maxBytes)).trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJsonError();
  }
}

function extractMcpSecret(pathname: string): string | undefined {
  const match = /^\/mcp\/([^/]+)\/?$/.exec(pathname);
  return match?.[1];
}

export interface RunningRemoteMcpServer {
  host: string;
  port: number;
  auth: RemoteMcpAuthMode;
  mode: RemoteMcpConfig["mode"];
  agent: string;
  baseUrl: string;
  publicUrl?: string;
  logFile?: string;
  pidFile?: string;
  close: () => Promise<void>;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function appendRemoteLog(logFile: string, line: string): void {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    if (existsSync(logFile) && statSync(logFile).size >= MAX_LOG_BYTES) {
      const rotated = `${logFile}.1`;
      if (existsSync(rotated)) rmSync(rotated, { force: true });
      renameSync(logFile, rotated);
    }
    appendFileSync(logFile, `${line}\n`, "utf8");
  } catch {
    // Logging errors must never crash the server.
  }
}

function writePidFile(pidFile: string): void {
  mkdirSync(dirname(pidFile), { recursive: true });
  writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

function removeOwnPidFile(pidFile: string | undefined): void {
  if (!pidFile || !existsSync(pidFile)) return;
  try {
    const content = readFileSync(pidFile, "utf8").trim();
    if (content === String(process.pid)) {
      rmSync(pidFile, { force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
}

export async function startRemoteMcpServer(
  overrides: RemoteMcpConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunningRemoteMcpServer> {
  const config = loadRemoteMcpConfig(overrides, env);
  if (config.auth === "oauth2") {
    openDatabase(config.projectRoot, config.stateDir).close();
  }
  const oauthService = config.auth === "oauth2" ? new RemoteOAuthService(config) : undefined;
  let boundBaseUrl = `http://${config.host}:${config.port}`;
  const logLine = (line: string): void => {
    if (config.logFile) appendRemoteLog(config.logFile, line);
    if (overrides.logger) overrides.logger(line);
    else if (!config.logFile) console.log(line);
  };

  const httpServer = createServer(async (req, res) => {
    const startedAt = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", `http://${config.host}`);
    const pathname = url.pathname;
    const redactedPath = redactRemotePathname(pathname);
    const mcpProto = typeof req.headers["mcp-protocol-version"] === "string"
      ? req.headers["mcp-protocol-version"]
      : "-";
    let rpcDesc = "-";
    let errorReason: string | undefined;
    let errorDetail: string | undefined;

    res.once("finish", () => {
      const durationMs = Date.now() - startedAt;
      const errSuffix = errorReason ? ` | error=${errorReason}` : "";
      const detailSuffix = errorDetail ? ` | ${errorDetail}` : "";
      logLine(
        `[${new Date().toISOString()}] [remote-mcp] ${method} ${redactedPath} | rpc=${rpcDesc} | status=${res.statusCode} | proto=${mcpProto} | ${durationMs}ms${errSuffix}${detailSuffix}`,
      );
    });

    try {
      if (method === "OPTIONS") {
        res.writeHead(204, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }

      const origin = resolvePublicOrigin(config, req, boundBaseUrl);
      let authContext: OAuthAuthContext;

      if (config.auth === "oauth2" && oauthService) {
        if (
          (method === "GET" || method === "HEAD") &&
          (pathname === "/.well-known/oauth-protected-resource" ||
            pathname === "/.well-known/oauth-protected-resource/mcp")
        ) {
          sendJson(res, 200, oauthService.getProtectedResourceMetadata(origin), {}, method === "HEAD");
          return;
        }
        if ((method === "GET" || method === "HEAD") && pathname === "/.well-known/oauth-authorization-server") {
          sendJson(res, 200, oauthService.getAuthorizationServerMetadata(origin), {}, method === "HEAD");
          return;
        }
        if (pathname === "/oauth/authorize") {
          if (method === "GET") {
            const authResult = oauthService.handleAuthorizeGet(req, res, url, origin);
            if (authResult.errorReason) errorReason = authResult.errorReason;
            return;
          }
          if (method === "POST") {
            const rawBody = await readTextBody(req, Math.min(config.maxBodyBytes, 64 * 1024));
            const authResult = await oauthService.handleAuthorizePost(req, res, origin, rawBody, boundBaseUrl);
            if (authResult.errorReason) errorReason = authResult.errorReason;
            if (authResult.logDetail) errorDetail = authResult.logDetail;
            return;
          }
          errorReason = "method_not_allowed";
          sendJson(res, 405, { error: "invalid_request", error_description: `Method ${method} not allowed.` }, { Allow: "GET, POST" }, method === "HEAD");
          return;
        }
        if (pathname === "/oauth/token") {
          if (method !== "POST") {
            errorReason = "method_not_allowed";
            sendJson(res, 405, { error: "invalid_request", error_description: "POST required." }, { Allow: "POST" }, method === "HEAD");
            return;
          }
          const rawBody = await readTextBody(req, config.maxBodyBytes);
          const result = oauthService.handleTokenPost(req, res, origin, rawBody);
          if (result.status >= 400) errorReason = String(result.body.error ?? "oauth_token_error");
          sendJson(res, result.status, result.body, result.headers ?? {});
          return;
        }
        if (pathname === "/oauth/revoke") {
          if (method !== "POST") {
            errorReason = "method_not_allowed";
            sendJson(res, 405, { error: "invalid_request", error_description: "POST required." }, { Allow: "POST" }, method === "HEAD");
            return;
          }
          const rawBody = await readTextBody(req, config.maxBodyBytes);
          const result = oauthService.handleRevokePost(req, rawBody);
          if (result.status >= 400) errorReason = String(result.body.error ?? "oauth_revoke_error");
          sendJson(res, result.status, result.body, result.headers ?? {});
          return;
        }
        if (pathname !== "/mcp" && pathname !== "/mcp/") {
          errorReason = "not_found";
          sendJson(res, 404, { error: "not_found" }, {}, method === "HEAD");
          return;
        }

        // Authenticate Bearer token BEFORE method routing on /mcp.
        const authResult = oauthService.authenticateBearer(req);
        if (!authResult.ok) {
          errorReason = authResult.error;
          const resourceMeta = `${origin}/.well-known/oauth-protected-resource/mcp`;
          const errorPart = authResult.error === "missing_token" ? "" : `, error="${authResult.error}"`;
          sendJson(
            res,
            authResult.status,
            { error: authResult.error, error_description: authResult.description },
            { "WWW-Authenticate": `Bearer resource_metadata="${resourceMeta}"${errorPart}` },
            method === "HEAD",
          );
          return;
        }
        authContext = authResult.context;
      } else {
        // secret-path mode: respond cleanly to OAuth/metadata well-known probes without hanging or 5xx.
        if (pathname.startsWith("/.well-known/")) {
          errorReason = "well_known_disabled";
          sendJson(
            res,
            404,
            { error: "not_found", message: "OAuth metadata is not enabled on this endpoint." },
            {},
            method === "HEAD",
          );
          return;
        }

        const candidateSecret = extractMcpSecret(pathname);
        if (!candidateSecret || !config.secret || !secretsMatch(candidateSecret, config.secret)) {
          errorReason = "not_found_or_bad_secret";
          sendJson(res, 404, { error: "not_found" }, {}, method === "HEAD");
          return;
        }
        authContext = {
          authType: "secret-path",
          agentId: config.agent,
          scopes: [config.mode],
          effectiveMode: config.mode,
        };
      }

      // Stateless Streamable HTTP: reject GET / HEAD with 405 so clients never attempt SSE streams.
      if (method === "GET" || method === "HEAD") {
        errorReason = "method_not_allowed";
        sendJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed: stateless Streamable HTTP endpoint accepts POST only.",
            },
            id: null,
          },
          { Allow: "POST, DELETE" },
          method === "HEAD",
        );
        return;
      }

      // Stateless mode has no session to tear down; acknowledge DELETE cleanly.
      if (method === "DELETE") {
        errorReason = "method_not_allowed";
        sendJson(res, 405, {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Method not allowed: stateless server does not manage sessions.",
          },
          id: null,
        }, { Allow: "POST" });
        return;
      }

      if (method !== "POST") {
        errorReason = "method_not_allowed";
        sendJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: `Method ${method} not allowed.` },
            id: null,
          },
          { Allow: "POST" },
        );
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req, config.maxBodyBytes);
        rpcDesc = describeJsonRpc(parsedBody);
      } catch (error: unknown) {
        if (error instanceof PayloadTooLargeError) {
          errorReason = "payload_too_large";
          sendJson(res, 413, {
            jsonrpc: "2.0",
            error: { code: -32000, message: error.message },
            id: null,
          });
          return;
        }
        if (error instanceof InvalidJsonError) {
          rpcDesc = "INVALID_JSON";
          errorReason = "invalid_json";
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32700, message: error.message },
            id: null,
          });
          return;
        }
        throw error;
      }

      for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
        res.setHeader(key, value);
      }

      const mcpServer = new McpServer({
        name: "agentdeck-remote",
        version: "0.2.0",
      });
      registerRemoteReadOnlyTools(mcpServer, config, authContext);

      // Align with PoC: use default SSE response (enableJsonResponse: false) for Gemini compatibility.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: false,
      });

      res.once("close", () => {
        void transport.close();
        void mcpServer.close();
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error: unknown) {
      errorReason = error instanceof Error ? error.message : "internal_error";
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal server error",
          },
          id: null,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    httpServer.once("error", rejectPromise);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = httpServer.address() as AddressInfo;
  const boundPort = address.port;
  const baseUrl = `http://${config.host}:${boundPort}`;
  boundBaseUrl = baseUrl;

  if (config.pidFile) {
    writePidFile(config.pidFile);
  }
  const onExitCleanup = (): void => removeOwnPidFile(config.pidFile);
  process.once("exit", onExitCleanup);

  const endpointHint = config.auth === "oauth2"
    ? `${config.publicUrl ?? baseUrl}/mcp`
    : `${baseUrl}/mcp/<AGENTDECK_REMOTE_SECRET>`;
  logLine(
    `[${new Date().toISOString()}] [remote-mcp] Listening on ${endpointHint} (auth=${config.auth}, mode=${config.mode}, agent=${config.agent}, pid=${process.pid})`,
  );

  const watchDisabled = env.AGENTDECK_WORKBENCH_WATCH === "0" || env.AGENTDECK_WORKBENCH_WATCH === "false";
  let watcher: WorkbenchWatcherHandle | undefined;
  if (!watchDisabled && existsSync(config.obsidianDir)) {
    watcher = startWorkbenchWatcher({
      projectRoot: config.projectRoot,
      obsidianDir: config.obsidianDir,
      stateDir: config.stateDir,
      logger: (msg) => logLine(`[${new Date().toISOString()}] ${msg}`),
    });
  }

  let closed = false;
  return {
    host: config.host,
    port: boundPort,
    auth: config.auth,
    mode: config.mode,
    agent: config.agent,
    baseUrl,
    ...(config.publicUrl ? { publicUrl: config.publicUrl } : {}),
    logFile: config.logFile,
    pidFile: config.pidFile,
    close: () =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        if (closed) {
          resolvePromise();
          return;
        }
        closed = true;
        watcher?.close();
        process.off("exit", onExitCleanup);
        removeOwnPidFile(config.pidFile);
        logLine(`[${new Date().toISOString()}] [remote-mcp] Server stopping (pid=${process.pid})`);
        httpServer.close((error) => {
          if (error) rejectPromise(error);
          else resolvePromise();
        });
      }),
  };
}

async function runCliEntrypoint(): Promise<void> {
  const running = await startRemoteMcpServer();
  const endpointHint = running.auth === "oauth2"
    ? `${running.publicUrl ?? running.baseUrl}/mcp`
    : `${running.baseUrl}/mcp/<AGENTDECK_REMOTE_SECRET>`;
  console.log(
    `Deck Core Remote MCP listening on ${endpointHint} ` +
      `(auth=${running.auth}, mode=${running.mode}, agent=${running.agent}). Press Ctrl+C to stop.`,
  );
  await new Promise<void>((resolvePromise) => {
    process.once("SIGINT", () => resolvePromise());
    process.once("SIGTERM", () => resolvePromise());
  });
  await running.close();
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runCliEntrypoint().catch((error: unknown) => {
    console.error(
      "Deck Core Remote MCP failed to start:",
      error instanceof Error ? error.message : String(error),
    );
    process.exitCode = 1;
  });
}
