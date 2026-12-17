import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { deckLabels, resolveDeckLang } from "./i18n.js";
import { findOnPath } from "./runner.js";
import { loadAgentRegistry } from "../adapters/adapter.js";

// Store fingerprints only. Never copy a user's credentials into the vault.
export const clientFiles = [
  ".mcp.json", ".agents/mcp_config.json", ".agents/hooks.json",
  ".claude/settings.json", ".claude/settings.local.json",
  ".claude/hooks/agentdeck-claim-guard.mjs", ".claude/hooks/agentdeck-session-prime.mjs",
  ".claude/hooks/agentdeck-execution-hook.mjs",
];
export function fingerprint(file: string) {
  return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : undefined;
}

export function checkLocalPath(root: string, name: string) {
  let part = root;
  for (const segment of name.split("/")) {
    part = join(part, segment);
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("Linked install path: " + name);
  }
}

export function installation(root: string) {
  const record = ".agentdeck/state/install.local.json";
  checkLocalPath(root, record);
  const path = join(root, record);
  const files: Record<string, string> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const save = () => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(files, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, path);
  };
  const matches = (key: string, file: string) => Boolean(files[key] && files[key] === fingerprint(file));
  const remember = (key: string, file: string) => {
    const digest = fingerprint(file);
    if (digest) files[key] = digest;
    else delete files[key];
    save();
  };
  const managed = (name: string) => matches(name, join(root, name));
  const prepare = (names: string[]) => {
    for (const name of names) {
      checkLocalPath(root, name);
      const file = join(root, name);
      if (!existsSync(file) || managed(name)) continue;
      const raw = readFileSync(file, "utf8");
      if (files[name] || name.endsWith(".mjs") || /agentdeck/i.test(raw)) {
        throw Error("Existing or edited AgentDeck integration preserved. Review before connecting: " + name);
      }
      if (raw.trim()) {
        const config = JSON.parse(raw);
        if (!config || typeof config !== "object" || Array.isArray(config)) throw Error("Invalid settings object: " + name);
      }
    }
  };
  return { files, matches, managed, prepare, save, remember };
}

export function diagnostics(root: string, state: string, vault: string, bin: string, health = true) {
  const lang = resolveDeckLang({ projectRoot: root, stateDir: state, vaultRoot: vault, fallback: "en" });
  const zh = lang === "zh";
  const labels = deckLabels[lang];
  const missing = [join(state, "agentdeck.db"), join(state, "deck.config.json"), join(vault, labels.dashboard),
    join(vault, labels.base), join(root, ".agentdeck/agent_dispatch.py"), join(root, ".agentdeck/SKILL.md")]
    .filter(file => !existsSync(file)).map(file => relative(root, file).split(sep).join("/"));
  const lines = ["Node " + process.versions.node + " · " + bin];
  const python = ["python", "python3"].find(cmd => {
    const check = spawnSync(cmd, ["-B", "-c",
      "import sys, importlib.util; print(sys.version.split()[0], 'PyYAML' if importlib.util.find_spec('yaml') else ''); sys.exit(sys.version_info < (3,10))"],
      { encoding: "utf8", windowsHide: true, timeout: 5000 });
    if (check.status !== 0) return false;
    lines.push(cmd + " " + check.stdout.trim());
    return true;
  });
  if (!python) lines.push(zh ? "请安装 Python 3.10 或更新版本并重开终端。" : "Install Python 3.10+ and reopen your terminal.");
  if (missing.length) lines.push((zh ? "缺少文件，请核对目录并重新初始化 " : "Check the folder and rerun init. Missing ") + missing.join(", "));
  const plugin = join(vault, ".obsidian/plugins/deck-office");
  const bundled = ["main.js", "manifest.json", "reader.cjs", "sqlite-image.cjs", "workbench.js", "graph-layout.js", "graph-startree.js", "graph-hover.js", "graph-view.js", "local-graph-view.js"].every(f => existsSync(join(plugin, f)));
  let enabled = false;
  try { enabled = JSON.parse(readFileSync(join(vault, ".obsidian/community-plugins.json"), "utf8")).includes("deck-office"); } catch { /* Optional */ }
  lines.push("Deck Office · " + (!bundled ? (zh ? "未安装或不完整" : "absent or incomplete") : enabled ?
    (zh ? "配置已启用，需在 Obsidian 确认加载" : "enabled in settings, verify in Obsidian") :
    (zh ? "已提供，在社区插件中启用" : "available, enable in Community plugins")));
  let ok = !!python && !missing.length;
  if (health) {
    const registry = loadAgentRegistry(undefined, root, state);
    const codex = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
    for (const [name, adapter] of Object.entries(registry.agents)) {
      const found = findOnPath(adapter.command);
      let config = "—";
      if (name === "codex") {
        const text = existsSync(codex) ? readFileSync(codex, "utf8") : "";
        const section = text.split(/^\s*\[mcp_servers\.agentdeck\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
        config = !section ? "MCP –" : section.replaceAll("\\\\", "/").replaceAll("\\", "/").includes(bin.replaceAll("\\", "/")) ? "MCP ✓" : "MCP ≠ " + bin;
      } else if (name === "claude" || name === "antigravity") {
        const file = join(root, name === "claude" ? ".mcp.json" : ".agents/mcp_config.json");
        try {
          const entry = existsSync(file) && JSON.parse(readFileSync(file, "utf8")).mcpServers?.agentdeck;
          config = !entry ? "MCP –" : entry.args?.some((arg: string) => resolve(root, arg) === bin) ? "MCP ✓" : "MCP ≠ " + bin;
        } catch { config = "MCP ? " + file; }
      }
      lines.push(name + (found ? " · PATH ✓ · " : " · PATH – · ") + config);
    }
    const script = join(root, ".agentdeck/core/src/core/deck_health.py");
    if (python && existsSync(script)) {
      const check = spawnSync(python, ["-B", "-X", "utf8", script, vault, "--state-dir", state],
        { encoding: "utf8", windowsHide: true, timeout: 30000 });
      ok &&= check.status === 0;
      lines.push(check.status === 0 ? "deck_health ✓" : (zh ? "需核查 " : "Inspect ") + python + ' -B -X utf8 "' + script + '" "' + vault + '" --state-dir "' + state + '"');
    }
    lines.push(zh ? "✓ 仅表示路径匹配。重连 MCP，调用 ping，name 传 agentdeck:runtime，核对入口和 reloadRequired。" :
      "✓ indicates a path match only. Reconnect MCP and ping with name agentdeck:runtime. Check entry and reloadRequired.");
  }
  return { ok, lines, python };
}
