import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startRemoteMcpServer, type RunningRemoteMcpServer } from "../../src/mcp/remote-server.js";
import {
  buildSshProbeArgs,
  RemoteTransportError,
  validateProbePath,
  validateSshHost,
  type RemoteProbeRequest,
  type RemoteTargetConfig,
} from "../../src/mcp/remote-targets.js";

const probeScriptPath = fileURLToPath(
  new URL("../../scripts/agentdeck_remote_probe.py", import.meta.url),
);

function runProbePython(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const python = process.env.AGENTDECK_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(python, ["-B", "-X", "utf8", probeScriptPath], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      rejectPromise(new Error("python probe timed out"));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { stdout += c; });
    child.stderr.on("data", (c: string) => { stderr += c; });
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`python probe exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()) as Record<string, unknown>);
      } catch (err) {
        rejectPromise(err);
      }
    });
    child.stdin.end(JSON.stringify(request), "utf8");
  });
}

describe("SSH remote targets and Python read-only probe", () => {
  let rootDir: string;
  let remoteRoot: string;
  let outsideRoot: string;
  let targetsFile: string;
  let server: RunningRemoteMcpServer;
  let emptyServer: RunningRemoteMcpServer;
  const TEST_SECRET = "remote-targets-secret-token-123456";
  let simulateOffline = false;

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "agentdeck-remote-targets-"));
    remoteRoot = join(rootDir, "remote-workspace");
    outsideRoot = join(rootDir, "outside-secret");
    mkdirSync(join(remoteRoot, "src"), { recursive: true });
    mkdirSync(join(remoteRoot, ".ssh"), { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    writeFileSync(join(remoteRoot, "README.md"), "# Remote Repo\nline two\n", "utf8");
    writeFileSync(join(remoteRoot, "src", "train.py"), "def train():\n    return 'ok'\n", "utf8");
    writeFileSync(join(remoteRoot, "src", "metrics.log"), "step=1\nstep=2\nstep=3\nloss=0.12\n", "utf8");
    writeFileSync(join(remoteRoot, ".env"), "API_KEY=secret\n", "utf8");
    writeFileSync(join(remoteRoot, ".ssh", "id_ed25519"), "PRIVATE KEY\n", "utf8");
    writeFileSync(
      join(remoteRoot, "queue.json"),
      JSON.stringify({
        running: [{ job_id: "101", name: "eval-run" }],
        pending: [],
        dependency_waiting: [{ job_id: "102", name: "post-eval", dependency: "afterok:101" }],
        recent_finished: [{ job_id: "100", name: "prep", state: "COMPLETED" }],
      }),
      "utf8",
    );
    writeFileSync(join(outsideRoot, "secret.txt"), "OUTSIDE\n", "utf8");

    targetsFile = join(rootDir, "remote-targets.local.json");
    writeFileSync(
      targetsFile,
      JSON.stringify({
        version: 1,
        targets: {
          "mock-gpu": {
            sshHost: "mock-gpu.internal",
            probePath: "/opt/agentdeck/agentdeck_remote_probe.py",
            allowedRoots: {
              workspace: remoteRoot,
            },
            queueAdapter: {
              type: "json-file",
              path: join(remoteRoot, "queue.json"),
            },
            timeoutMs: 5000,
          },
        },
      }),
      "utf8",
    );

    server = await startRemoteMcpServer({
      auth: "secret-path",
      secret: TEST_SECRET,
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      projectRoot: rootDir,
      obsidianDir: rootDir,
      remoteTargetsPath: targetsFile,
      remoteTargetRunner: async (_target: RemoteTargetConfig, request: RemoteProbeRequest) => {
        if (simulateOffline) {
          throw new RemoteTransportError("Simulated SSH network interruption");
        }
        if (request.action === "telemetry") {
          return {
            ok: true,
            action: "telemetry",
            timestamp: "2026-11-29T12:00:00Z",
            data: {
              hostname: "mock-gpu-node",
              gpu: { available: true, gpus: [{ index: 0, name: "RTX 4090", memory_used_mib: 1024 }] },
            },
          };
        }
        return (await runProbePython(request as unknown as Record<string, unknown>)) as {
          ok: boolean;
          action?: string;
          timestamp?: string;
          code?: string;
          error?: string;
          data?: Record<string, unknown>;
        };
      },
    });

    emptyServer = await startRemoteMcpServer({
      auth: "secret-path",
      secret: TEST_SECRET,
      mode: "readonly",
      host: "127.0.0.1",
      port: 0,
      projectRoot: join(rootDir, "unconfigured-hub"),
      obsidianDir: rootDir,
      remoteTargetsPath: join(rootDir, "missing-targets.local.json"),
    });
  });

  after(async () => {
    await server?.close();
    await emptyServer?.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("validates sshHost/probePath and builds safe SSH args", () => {
    assert.throws(() => validateSshHost("-oProxyCommand=calc", "bad"), /must not start with '-'/);
    assert.throws(() => validateSshHost("host with space", "bad"), /whitespace/);
    assert.throws(() => validateProbePath("/opt/probe.py; rm -rf /", "bad"), /forbidden/);
    assert.equal(validateSshHost("gpu-node-1", "ok"), "gpu-node-1");
    assert.equal(validateProbePath("/opt/agentdeck/agentdeck_remote_probe.py", "ok"), "/opt/agentdeck/agentdeck_remote_probe.py");

    const args = buildSshProbeArgs({
      id: "gpu-node-1",
      sshHost: "gpu-node-1",
      probePath: "/opt/agentdeck/agentdeck_remote_probe.py",
      allowedRoots: {},
      queueAdapter: { type: "none" },
      timeoutMs: 8000,
    });
    assert.ok(args.includes("-T"));
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("LogLevel=ERROR"));
  });

  test("python probe enforces realpath containment, sensitive blacklist, total_files, and grep", async () => {
    const listed = await runProbePython({
      action: "list_files",
      root_path: remoteRoot,
      subdir: ".",
      extensions: [".py"],
      max_depth: 3,
      limit: 1,
    });
    assert.equal(listed.ok, true);
    const listData = listed.data as { total_files: number; entries: Array<{ path: string }> };
    assert.equal(listData.total_files, 1);
    assert.equal(listData.entries[0]?.path, "src/train.py");

    const listAll = await runProbePython({
      action: "list_files",
      root_path: remoteRoot,
      subdir: ".",
      max_depth: 3,
      limit: 50,
    });
    const allPaths = ((listAll.data as { entries: Array<{ path: string }> }).entries).map((e) => e.path);
    assert.equal(allPaths.includes(".env"), false);
    assert.equal(allPaths.some((p) => p.includes("id_ed25519")), false);

    const escaped = await runProbePython({
      action: "read_or_search",
      root_path: remoteRoot,
      mode: "slice",
      path: "../outside-secret/secret.txt",
    });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, "path_escape");

    const sensitive = await runProbePython({
      action: "read_or_search",
      root_path: remoteRoot,
      mode: "slice",
      path: ".env",
    });
    assert.equal(sensitive.ok, false);
    assert.equal(sensitive.code, "sensitive_file");

    const grepped = await runProbePython({
      action: "read_or_search",
      root_path: remoteRoot,
      mode: "grep",
      path: ".",
      query: "def train",
    });
    assert.equal(grepped.ok, true);
    assert.equal((grepped.data as { match_count: number }).match_count, 1);
  });

  test("MCP remote_* tools handle unconfigured state, live calls, grep omitted path, and stale cache fallback", async () => {
    async function callTool(baseUrl: string, name: string, args: Record<string, unknown>) {
      const res = await fetch(`${baseUrl}/mcp/${TEST_SECRET}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await res.text();
      const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
      const payload = JSON.parse(dataLine ? dataLine.slice(6) : text) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      return {
        isError: Boolean(payload.result?.isError),
        text: payload.result?.content?.[0]?.text ?? "",
      };
    }

    async function listTools(baseUrl: string): Promise<string[]> {
      const res = await fetch(`${baseUrl}/mcp/${TEST_SECRET}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const text = await res.text();
      const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
      const payload = JSON.parse(dataLine ? dataLine.slice(6) : text) as {
        result?: { tools?: Array<{ name: string }> };
      };
      return (payload.result?.tools ?? []).map((t) => t.name);
    }

    // 1. Unconfigured server omits SSH probe tools entirely; configured server registers all 4
    const emptyTools = await listTools(emptyServer.baseUrl);
    for (const sshTool of ["remote_host_telemetry", "remote_queue_status", "remote_list_files", "remote_read_or_search"]) {
      assert.equal(emptyTools.includes(sshTool), false, `emptyServer should omit ${sshTool}`);
    }
    const configuredTools = await listTools(server.baseUrl);
    for (const sshTool of ["remote_host_telemetry", "remote_queue_status", "remote_list_files", "remote_read_or_search"]) {
      assert.equal(configuredTools.includes(sshTool), true, `configured server should register ${sshTool}`);
    }

    // 2. Telemetry + cache population
    simulateOffline = false;
    const tel = await callTool(server.baseUrl, "remote_host_telemetry", { target: "mock-gpu" });
    assert.equal(tel.isError, false, tel.text);
    const telJson = JSON.parse(tel.text) as { stale: boolean; hostname: string };
    assert.equal(telJson.stale, false);
    assert.equal(telJson.hostname, "mock-gpu-node");

    // 3. Queue status (json-file adapter)
    const qRes = await callTool(server.baseUrl, "remote_queue_status", { target: "mock-gpu" });
    assert.equal(qRes.isError, false, qRes.text);
    const qJson = JSON.parse(qRes.text) as { adapter: string; running: unknown[]; dependency_waiting: unknown[] };
    assert.equal(qJson.adapter, "json-file");
    assert.equal(qJson.running.length, 1);
    assert.equal(qJson.dependency_waiting.length, 1);

    // 4. List files
    const listRes = await callTool(server.baseUrl, "remote_list_files", {
      target: "mock-gpu",
      root: "workspace",
      extensions: [".py"],
    });
    assert.equal(listRes.isError, false, listRes.text);
    assert.equal((JSON.parse(listRes.text) as { total_files: number }).total_files, 1);

    // 5. Read/search with grep omitting path
    const grepRes = await callTool(server.baseUrl, "remote_read_or_search", {
      target: "mock-gpu",
      root: "workspace",
      mode: "grep",
      query: "loss=0.12",
    });
    assert.equal(grepRes.isError, false, grepRes.text);
    assert.equal((JSON.parse(grepRes.text) as { match_count: number }).match_count, 1);

    // 6. Simulated SSH outage falls back to cached telemetry with stale: true
    simulateOffline = true;
    const staleTel = await callTool(server.baseUrl, "remote_host_telemetry", { target: "mock-gpu" });
    assert.equal(staleTel.isError, false, staleTel.text);
    const staleJson = JSON.parse(staleTel.text) as { stale: boolean; hostname: string; ssh_error: string };
    assert.equal(staleJson.stale, true);
    assert.equal(staleJson.hostname, "mock-gpu-node");
    assert.match(staleJson.ssh_error, /Simulated SSH/);
  });
});
