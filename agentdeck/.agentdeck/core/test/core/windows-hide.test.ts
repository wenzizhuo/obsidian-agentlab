import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const agentdeckRoot = resolve(here, "../..");
const hubRoot = resolve(agentdeckRoot, "../..");

function collectFiles(dir: string, extensions: Set<string>, recursive = true): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) results.push(...collectFiles(full, extensions, true));
    } else if (entry.isFile() && extensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) {
      results.push(full);
    }
  }
  return results;
}

/** Extract the balanced (...) call slice starting at the opening `(` index. */
function extractCallSlice(text: string, openParenIndex: number): string {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let escaped = false;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inBacktick)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inBacktick = !inBacktick;
      continue;
    }
    if (inSingle || inDouble || inBacktick) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openParenIndex, i + 1);
    }
  }
  return text.slice(openParenIndex, Math.min(text.length, openParenIndex + 600));
}

function lineNumberAt(text: string, index: number): number {
  let lines = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

test("all Node/TS subprocess calls hide console windows on Windows", () => {
  const jsFiles = [
    ...collectFiles(join(agentdeckRoot, "src"), new Set([".ts", ".js", ".mjs", ".cjs"])),
    ...collectFiles(join(agentdeckRoot, "test"), new Set([".ts", ".js", ".mjs", ".cjs"])),
    ...collectFiles(join(hubRoot, ".obsidian/plugins/agentdeck-office"), new Set([".cjs", ".js"])),
    ...collectFiles(join(agentdeckRoot, "scripts"), new Set([".mjs", ".js", ".cjs"])),
    ...collectFiles(join(hubRoot, "scripts"), new Set([".mjs", ".js", ".cjs"])),
    ...collectFiles(join(hubRoot, ".agentdeck"), new Set([".cjs"]), false),
  ].filter((file) => !file.endsWith("windows-hide.test.ts"));

  const violations: string[] = [];
  const callPattern = /\b(spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/g;

  for (const file of jsFiles) {
    const text = readFileSync(file, "utf8");
    const rel = relative(hubRoot, file).replaceAll("\\", "/");
    for (const match of text.matchAll(callPattern)) {
      const idx = match.index ?? 0;
      const fn = match[1]!;
      const line = lineNumberAt(text, idx);
      const lineStart = text.lastIndexOf("\n", idx) + 1;
      const lineText = text.slice(lineStart, text.indexOf("\n", idx) === -1 ? text.length : text.indexOf("\n", idx));
      if (lineText.trimStart().startsWith("//") || lineText.trimStart().startsWith("*")) continue;

      const openParen = idx + match[0].length - 1;
      const callSlice = extractCallSlice(text, openParen);

      if (fn === "execSync") {
        violations.push(`${rel}:${line} uses execSync (use execFileSync/spawnSync with windowsHide: true)`);
        continue;
      }

      if (!/\bwindowsHide\s*:\s*true\b/.test(callSlice)) {
        violations.push(`${rel}:${line} ${fn}() is missing windowsHide: true`);
      }

      if ((fn === "spawn" || fn === "spawnSync") && /\bshell\s*:\s*true\b/.test(callSlice)) {
        const allowUserStatusLine =
          rel === ".agentdeck/core/src/core/hooks.ts" &&
          callSlice.includes("command, { shell: true, windowsHide: true");
        if (!allowUserStatusLine) {
          violations.push(`${rel}:${line} ${fn}() uses shell: true`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("Windows Win32_Process broker in tasks.ts hides startup window", () => {
  const tasksPath = join(agentdeckRoot, "src/core/tasks.ts");
  const text = readFileSync(tasksPath, "utf8");
  assert.match(
    text,
    /New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @\{ ShowWindow = \[uint16\]0; CreateFlags = \[uint32\]0x08000000 \}/,
  );
  const createCalls = [...text.matchAll(/Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @\{[^}]+\}/g)];
  assert.ok(createCalls.length >= 2, "expected at least two Win32_Process Create calls in tasks.ts");
  for (const match of createCalls) {
    assert.match(match[0], /ProcessStartupInformation\s*=\s*\$startup/);
  }
  assert.equal(
    /CREATE_NO_WINDOW\s*\|\s*subprocess\.DETACHED_PROCESS/.test(text),
    false,
    "tasks.ts must not combine CREATE_NO_WINDOW with DETACHED_PROCESS",
  );
});

test("src/ never spawns tsx CLI wrapper (which omits windowsHide on child node)", () => {
  const srcFiles = collectFiles(join(agentdeckRoot, "src"), new Set([".ts", ".js", ".mjs", ".cjs"]));
  const violations: string[] = [];
  for (const file of srcFiles) {
    const codeLines = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
      .join("\n");
    const rel = relative(hubRoot, file).replaceAll("\\", "/");
    if (/["']tsx\/cli["']|tsx\/dist\/cli\.mjs/.test(codeLines)) {
      violations.push(`${rel} references tsx CLI wrapper (use tsx/preflight + tsx loader instead)`);
    }
  }
  assert.deepEqual(violations, []);
});

test("all Python subprocess calls in .agentdeck/*.py pass CREATE_NO_WINDOW", () => {
  const globalSkillStage = join(homedir(), ".agents", "skills", "agentdeck", "stage-command.py");
  const pyFiles = [
    ...collectFiles(join(hubRoot, ".agentdeck"), new Set([".py"]), false),
    ...collectFiles(join(agentdeckRoot, "scripts"), new Set([".py"])),
    ...collectFiles(join(hubRoot, "scripts"), new Set([".py"])),
    ...(existsSync(globalSkillStage) ? [globalSkillStage] : []),
  ];
  const violations: string[] = [];
  const pyPattern = /\b(subprocess\.(?:run|Popen|call|check_call|check_output)|os\.system)\s*\(/g;

  for (const file of pyFiles) {
    const text = readFileSync(file, "utf8");
    const rel = relative(hubRoot, file).replaceAll("\\", "/");
    for (const match of text.matchAll(pyPattern)) {
      const idx = match.index ?? 0;
      const fn = match[1]!;
      const line = lineNumberAt(text, idx);
      if (fn === "os.system") {
        violations.push(`${rel}:${line} uses os.system`);
        continue;
      }
      const openParen = idx + match[0].length - 1;
      const callSlice = extractCallSlice(text, openParen);
      const hasNoWindow =
        /\bCREATE_NO_WINDOW\b/.test(callSlice) ||
        (/\*\*process_group\b/.test(callSlice) && text.includes("CREATE_NO_WINDOW"));
      if (!hasNoWindow) {
        violations.push(`${rel}:${line} ${fn}() is missing CREATE_NO_WINDOW`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
