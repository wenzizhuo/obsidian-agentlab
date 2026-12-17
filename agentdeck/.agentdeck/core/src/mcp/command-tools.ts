import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveTaskId, taskVault } from "../core/task-codes.js";
import {
  listCommands, listCommandsSchema, stageCommand, stageCommandSchema, updateCommand, updateCommandSchema,
} from "../core/commands.js";

interface CommandToolDependencies {
  projectRoot: string;
  workspaceRoot: string;
  currentTaskId?: string;
  onChanged?: (taskId: string) => void;
}

function reply(record: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(record, null, 2) }] };
}

export function registerCommandTools(server: McpServer, deps: CommandToolDependencies): void {
  const { projectRoot, currentTaskId, onChanged } = deps;
  const taskIdOrCurrent = (taskId: string | undefined): string => {
    const id = taskId ?? currentTaskId;
    if (!id) throw new Error("taskId is required outside a task worker.");
    return resolveTaskId(id, taskVault(projectRoot));
  };

  server.registerTool("stage_command", {
    description: "Save a command and its purpose for a task without executing it. Reuse requestId to retry the same payload.",
    inputSchema: stageCommandSchema.partial({ taskId: true }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, ({ taskId, ...input }) => {
    const id = taskIdOrCurrent(taskId);
    if (currentTaskId !== undefined && id !== currentTaskId) {
      throw new Error(`Worker for task "${currentTaskId}" cannot stage a command for another task.`);
    }
    const command = stageCommand({ ...input, taskId: id }, projectRoot);
    onChanged?.(command.taskId);
    return reply(command);
  });

  server.registerTool("list_commands", {
    description: "List a task's staged commands, optionally filtered by status or external reference ID.",
    inputSchema: listCommandsSchema.partial({ taskId: true }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ taskId, ...filters }) =>
    reply(listCommands({ ...filters, taskId: taskIdOrCurrent(taskId) }, projectRoot)),
  );

  server.registerTool("update_command", {
    description: "Record the status or result of a staged command using its current revision.",
    inputSchema: updateCommandSchema.extend({ id: z.string().trim().min(1) }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, ({ id, ...input }) => {
    const command = updateCommand(id, input, projectRoot, currentTaskId);
    onChanged?.(command.taskId);
    return reply(command);
  });
}
