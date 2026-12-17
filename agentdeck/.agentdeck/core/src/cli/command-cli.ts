import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  commandStatusSchema, listCommands, stageCommand, stageCommandSchema, updateCommand, updateCommandSchema,
} from "../core/commands.js";

async function readJson(path: string): Promise<unknown> {
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}

export async function runCommandCli(
  extra: string[],
  options: { projectRoot?: string; onChanged?: (taskId: string) => void } = {},
): Promise<void> {
  const [action, ...args] = extra;
  const { projectRoot = process.cwd(), onChanged } = options;
  const stringOption = { type: "string" as const };

  switch (action) {
    case "stage": {
      const { values } = parseArgs({ args, options: { task: stringOption, file: stringOption } });
      if (!values.task || !values.file) throw new Error("Usage: command stage --task <id> --file <json>");
      const input = stageCommandSchema.omit({ taskId: true }).parse(await readJson(values.file));
      const record = stageCommand({ ...input, taskId: values.task }, projectRoot);
      onChanged?.(record.taskId);
      console.log(JSON.stringify(record, null, 2));
      return;
    }
    case "list": {
      const { values } = parseArgs({
        args,
        options: { task: stringOption, status: stringOption, ref: stringOption, json: { type: "boolean" } },
      });
      if (!values.task) throw new Error("Usage: command list --task <id> [--status <s>] [--ref <r>] [--json]");
      const records = listCommands({
        taskId: values.task,
        status: commandStatusSchema.optional().parse(values.status),
        refId: values.ref,
      }, projectRoot);
      if (values.json) {
        console.log(JSON.stringify(records, null, 2));
      } else {
        for (const { id, status, revision, refId, purpose } of records) {
          console.log([id, status, `revision ${revision}`, refId ?? "", purpose].join("\t"));
        }
      }
      return;
    }
    case "update": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { file: stringOption } });
      if (positionals.length !== 1 || !values.file) throw new Error("Usage: command update <id> --file <json>");
      const input = updateCommandSchema.parse(await readJson(values.file));
      const record = updateCommand(positionals[0], input, projectRoot);
      onChanged?.(record.taskId);
      console.log(JSON.stringify(record, null, 2));
      return;
    }
    default:
      throw new Error("Usage: command <stage|list|update>");
  }
}
