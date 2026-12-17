import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPrivacyAudit } from "../../src/core/privacy-audit.js";

const agentdeckRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

describe("agentdeck audit-privacy", () => {
  let tmpRoot: string;

  before(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "agentdeck-privacy-"));
    execFileSync("git", ["init"], { cwd: tmpRoot, windowsHide: true });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpRoot, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpRoot, windowsHide: true });

    mkdirSync(join(tmpRoot, "src"), { recursive: true });
    mkdirSync(join(tmpRoot, "test"), { recursive: true });
    mkdirSync(join(tmpRoot, ".agentdeck/state"), { recursive: true });

    writeFileSync(
      join(tmpRoot, "src", "leak.ts"),
      [
        `const home = "${"C:/Users/" + "alice"}/secret";`,
        `const domain = "my-box.${"tail1234.ts"}.net";`,
        'const hostAlias = "secret_compute_alias";',
        `const allowed = "${"C:/Users/" + "bob"}/exempt"; // agentdeck-privacy: allow personal-path`,
        'const okPlaceholder = "/home/user/workspace";',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(tmpRoot, "src", "clean_with_entry.ts"),
      `const docExample = "${"C:/Users/" + "charlie"}/project";\n`,
      "utf8",
    );
    writeFileSync(
      join(tmpRoot, "test", "fixture.ts"),
      `const testHost = "fixture.${"tail999.ts"}.net";\n`,
      "utf8",
    );
    writeFileSync(join(tmpRoot, ".agentdeck/state", "remote-targets.local.json"), '{"targets":{}}\n', "utf8");

    const cfgPath = join(tmpRoot, "privacy-audit.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        customSensitiveTerms: ["secret_compute_alias"],
        allowPaths: ["test/**"],
        allowEntries: [
          {
            path: "src/clean_with_entry.ts",
            rule: "personal-path",
            literal: "C:/Users/" + "charlie",
          },
        ],
      }),
      "utf8",
    );

    execFileSync("git", ["add", "src/leak.ts", "src/clean_with_entry.ts", "test/fixture.ts", ".agentdeck/state/remote-targets.local.json"], {
      cwd: tmpRoot,
      windowsHide: true,
    });
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test("detects personal paths, ts.net domains, custom terms, and tracked local files while honoring 3-layer exemptions", () => {
    const result = runPrivacyAudit({
      root: tmpRoot,
      scope: "git",
      configPath: join(tmpRoot, "privacy-audit.json"),
    });
    assert.equal(result.passed, false);
    const rules = new Set(result.findings.map((f) => `${f.file}:${f.rule}`));
    assert.ok(rules.has("src/leak.ts:personal-path"));
    assert.ok(rules.has("src/leak.ts:private-domain"));
    assert.ok(rules.has("src/leak.ts:custom-term"));
    assert.ok(rules.has(".agentdeck/state/remote-targets.local.json:tracked-local-or-db"));

    // Exempted items must NOT appear
    assert.equal(result.findings.some((f) => f.file === "test/fixture.ts"), false);
    assert.equal(result.findings.some((f) => f.file === "src/clean_with_entry.ts"), false);
    assert.equal(result.findings.some((f) => f.match.includes("bob")), false);
    assert.equal(result.findings.some((f) => f.match.includes("/home/user/")), false);
  });

  test("passes cleanly on Deck Core open-source src/scripts/example configs", () => {
    const res = runPrivacyAudit({
      root: agentdeckRoot,
      scope: "release",
    });
    const scratch = relative(agentdeckRoot, tmpdir()).replaceAll("\\", "/");
    const scratchIsInCore = scratch !== "" && !scratch.startsWith("../") && !scratch.includes(":");
    const nonTestFindings = res.findings.filter(f =>
      !f.file.startsWith("test/") && !(scratchIsInCore && f.file.startsWith(scratch + "/")),
    );
    assert.deepEqual(nonTestFindings, []);
  });
});


test("the project passes the git and release privacy audits", () => {
  const projectRoot = resolve(agentdeckRoot, "..", "..");
  for (const scope of ["git", "release"] as const) {
    const result = runPrivacyAudit({ root: projectRoot, scope });
    assert.equal(result.passed, true, `Privacy audit (${scope}) failed`);
    assert.deepEqual(result.findings, []);
  }
});

test("audits local YAML, bilingual cards, Obsidian workspace state, and evaluation paths", () => {
  const root = mkdtempSync(join(tmpdir(), "ad-priv-"));
  const localPaths = [
    "agents.local.yaml", ".agentdeck/state/agents.local.yml", "Projects/Example/card.md",
    "Inbox/card.md", "项目/Test/card.md", "其他任务/card.md", "Other Tasks/card.md",
    ".obsidian/workspace.json", ".obsidian/workspace-mobile.json", ".obsidian/plugins/deck-office/data.json",
    "docs/demo-vault/fr/.obsidian/workspace.json", ".agenthub/eval/result.json",
  ];
  const included = [
    "docs/demo-vault/en/.obsidian/workspace.json", "docs/demo-vault/zh/.obsidian/workspace.json",
    ".agentdeck/SKILL.md", ".agentdeck/SUBAGENT-DISPATCH.md",
    ".agentdeck/core/AGENTS.md", ".agentdeck/core/CLAUDE.md",
    ".agentdeck/core/scripts/remote-mcp.local.example.json",
  ];
  const token = ["sk", "x".repeat(26)].join("-");
  try {
    execFileSync("git", ["init"], { cwd: root, windowsHide: true });
    for (const path of [...localPaths, ...included]) {
      const full = join(root, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, token);
    }
    execFileSync("git", ["add", "-f", "--", ...localPaths, ...included], { cwd: root, windowsHide: true });
    const tracked = runPrivacyAudit({ root, scope: "git" });
    assert.deepEqual(tracked.findings.filter(finding => finding.rule === "tracked-local-or-db").map(finding => finding.file).sort(),
      [...localPaths].sort());
    assert.deepEqual(tracked.findings.filter(finding => finding.rule === "secret-or-token").map(finding => finding.file).sort(),
      [...included].sort());
    const release = runPrivacyAudit({ root, scope: "release" });
    assert.equal(release.scannedFiles, included.length);
    assert.equal(release.unreadablePaths, 0);
    assert.deepEqual(release.findings.map(finding => finding.file).sort(), [...included].sort());
    assert.ok(release.findings.every(finding => finding.match === "[REDACTED]"));
    assert.ok(!JSON.stringify(tracked).includes(token));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
