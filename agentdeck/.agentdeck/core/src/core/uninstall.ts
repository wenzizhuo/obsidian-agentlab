import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { getAgentDeckPaths, openDatabase } from "./database.js";
import { checkLocalPath, clientFiles, installation } from "./installation.js";
import { removeAgentIntegrations } from "./hooks.js";
import { removeAgentInstructions } from "./instructions.js";
import { removeGlobalSettings, type CommandRunner } from "./setup.js";

export interface UninstallOptions {
  projectRoot: string;
  /** Also remove the per-computer settings every project shares. */
  global?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runCommand?: CommandRunner;
}

/** `agentdeck uninstall`: remove everything `init` added to this project. */
export function uninstallProject(options: UninstallOptions): string[] {
  const { projectRoot } = options;
  const paths = getAgentDeckPaths(projectRoot);

  checkLocalPath(projectRoot, ".agentdeck/state/agentdeck.db");
  if (existsSync(paths.database)) {
    const database = openDatabase(projectRoot);
    try {
      // Python mirrors open/in-progress Markdown cards as queued/running.
      // Only exempt a local manual card with no live process, lease or run.
      const rows = database.prepare(`SELECT id, task_file, worker_pid, agent_pid, launch_token
        FROM tasks WHERE status IN ('queued','running')`).all();
      const busy = rows.filter(row => {
        if (row.worker_pid || row.agent_pid || row.launch_token || !/^[0-9a-f]{32}$/.test(String(row.id))) return true;
        const relative = ".agentdeck/raw/by-id/" + row.id;
        const dir = join(projectRoot, relative);
        if (resolve(String(row.task_file)) !== join(dir, "task.json")) return true;
        checkLocalPath(projectRoot, relative);
        if (!existsSync(dir)) return false;
        return readdirSync(dir).filter(file => file.endsWith(".run.json")).some(file => {
          checkLocalPath(dir, file);
          const run = JSON.parse(readFileSync(join(dir, file), "utf8"));
          return ["starting", "running"].includes(run.state);
        });
      });
      const inUse = database.prepare(`SELECT 1 FROM task_runs WHERE status = 'running'
        UNION ALL SELECT 1 FROM claims WHERE julianday(expires_at) > julianday('now') LIMIT 1`).get();
      if (inUse) throw Error("Active runs or leases. Finish work and release claims before uninstall.");
      if (busy.length > 0) {
        throw new Error(
          `${busy.length} delegated task(s) are still running here. Stop them first (agentdeck dashboard, then Stop), then run uninstall again.`,
        );
      }
    } finally {
      database.close();
    }
  }

  const lines: string[] = [];
  const record = installation(projectRoot);
  for (const file of [...clientFiles, "AGENTS.md", "CLAUDE.md", ".gitignore"]) checkLocalPath(projectRoot, file);
  const edited = clientFiles.filter(name => record.files[name] && !record.managed(name));
  if (edited.length) throw Error("Integration changed since init. Review before uninstall: " + edited.join(", "));
  for (const file of removeAgentIntegrations(projectRoot, record.managed)) lines.push(`Removed Deck Core from ${file.replaceAll("\\", "/")}.`);
  for (const file of removeAgentInstructions(projectRoot)) lines.push(`Removed the Deck Core block from ${file}.`);
  // Preserve runtime exclusions because the state and raw data remain on disk.

  for (const name of clientFiles) delete record.files[name];
  if (existsSync(paths.agentDeckDir)) record.save();

  const removedFromProject = lines.length > 0;
  lines.push("Kept Git privacy exclusions, cards, .agentdeck/state/ (databases and settings), raw history, source and Obsidian files. Disable Deck Office separately.");
  if (options.global) {
    lines.push(...removeGlobalSettings({ projectRoot, env: options.env, homeDir: options.homeDir, runCommand: options.runCommand }));
  } else {
    lines.push(
      "Kept the global Codex and Antigravity settings, which your other projects use. To remove those too: agentdeck uninstall --global",
    );
  }

  const branches = spawnSync("git", ["branch", "--list", "agentdeck/*", "--format=%(refname:short)"], {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  const taskBranches = (branches.stdout ?? "").split(/\r?\n/).filter(Boolean);
  if (taskBranches.length > 0) {
    lines.push(
      `Kept ${taskBranches.length} task branch(es) (agentdeck/…), which may hold work you haven't merged. Merge what you want, then delete each with: git branch -D <name>`,
    );
  }
  const heading = removedFromProject ? "Deck Core was removed from this project." : "Deck Core was not set up in this project.";
  return [heading, "", ...lines.map((line) => `- ${line}`)];
}
