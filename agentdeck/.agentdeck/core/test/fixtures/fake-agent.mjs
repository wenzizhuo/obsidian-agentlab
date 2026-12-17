import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const [format, prompt, resumedSession, ...extraArgs] = process.argv.slice(2);
const sessionId = resumedSession || "fake-session-123";

// FAKE_EDIT_PATH may list several comma-separated files, simulating shell writes.
async function editFiles() {
  for (const path of (process.env.FAKE_DELETE_PATH || "").split(",").filter(Boolean)) {
    await rm(resolve(process.cwd(), path));
  }
  for (const path of (process.env.FAKE_EDIT_PATH || "").split(",").filter(Boolean)) {
    const editPath = resolve(process.cwd(), path);
    await mkdir(dirname(editPath), { recursive: true });
    await writeFile(
      editPath,
      process.env.FAKE_EDIT_CONTENT || "edited by fake agent\n",
      "utf8",
    );
    if (process.env.FAKE_REPORT_WRITES && format === "codex-jsonl") {
      console.log(JSON.stringify({ type: "item.completed", item: {
        type: "file_change", status: "completed", changes: [{ path }],
      } }));
    }
  }
}

// FAKE_EDIT_FIRST writes before the delay, so a test can cancel mid-task.
if (process.env.FAKE_EDIT_FIRST) await editFiles();
// DELAY=<ms> as an extra argument works where the environment does not reach
// (the Windows broker starts workers with a fresh environment).
const delayArg = extraArgs.find((arg) => arg.startsWith("DELAY="));
const delay = Number(delayArg ? delayArg.slice(6) : process.env.FAKE_AGENT_DELAY_MS || 0);
if (delay > 0) {
  await new Promise((resolve) => setTimeout(resolve, delay));
}
if (process.env.FAKE_WAIT_FOR_FILE) {
  const deadline = Date.now() + 20_000;
  while (!existsSync(process.env.FAKE_WAIT_FOR_FILE)) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test fixture");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
if (!process.env.FAKE_EDIT_FIRST) await editFiles();

// "QUOTA" mimics Codex running out of credits after doing some work.
if (extraArgs.includes("QUOTA")) {
  console.log(
    JSON.stringify({
      type: "error",
      message: "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
    }),
  );
  console.error("Reading additional input from stdin...");
  process.exit(1);
}
// "HANDOFF" mimics an agent that checked its usage and stopped deliberately.
const handoffPrefix = extraArgs.includes("HANDOFF")
  ? "HANDOFF: five-hour window at 5% remaining; progress saved, next step is the tests. "
  : "";

const environmentReport = process.env.FAKE_REPORT_AGENTDECK_ENV
  ? `\nENV ${JSON.stringify({
      taskId: process.env.AGENTDECK_TASK_ID,
      parent: process.env.AGENTDECK_PARENT,
      depth: process.env.AGENTDECK_DEPTH,
    })}`
  : "";
const argsReport = process.env.FAKE_REPORT_ARGS
  ? `\nARGS ${JSON.stringify(extraArgs)}`
  : "";

if (format === "codex-jsonl") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        text: `${handoffPrefix}Codex heard: ${prompt}${environmentReport}${argsReport}`,
      },
    }),
  );
  console.log(
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 12,
        cached_input_tokens: 3,
        output_tokens: 5,
        reasoning_output_tokens: 2,
      },
    }),
  );
} else if (format === "claude-json") {
  console.log(
    JSON.stringify({
      session_id: sessionId,
      result: `Claude heard: ${prompt}${environmentReport}`,
      usage: {
        input_tokens: 9,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 4,
        output_tokens: 6,
      },
    }),
  );
} else if (format === "antigravity-json") {
  console.log(
    JSON.stringify({
      conversation_id: sessionId,
      status: "SUCCESS",
      response: `Antigravity heard: ${prompt}${environmentReport}${argsReport}\n`,
      num_turns: 1,
      usage: { input_tokens: 12, output_tokens: 5, thinking_tokens: 3, cache_read_tokens: 2, total_tokens: 17 },
      denied_actions: [{ action: "command", display_name: "RunCommand" }],
    }),
  );
} else {
  console.error(`Unknown fake format: ${format}`);
  process.exitCode = 2;
}
