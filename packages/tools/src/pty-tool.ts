import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./index";
import { checkToolPermission } from "./mac-automation";

export type PtyActionResult = boolean | { ok: boolean; error?: string } | void;

export interface PtyInputBridge {
  write?: (taskId: string, data: string) => Promise<PtyActionResult> | PtyActionResult;
  signal?: (taskId: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL") => Promise<PtyActionResult> | PtyActionResult;
  resize?: (taskId: string, cols: number, rows: number) => Promise<PtyActionResult> | PtyActionResult;
}

type PtyToolContext = ToolContext & { ptyInput?: PtyInputBridge };

const TaskInputSchema = z.object({
  task_id: z.string().trim().min(1).max(200).describe("ID of the running PTY or background task"),
  action: z.enum(["write", "signal", "resize"]).optional().default("write")
    .describe("Action to send: write stdin text, send a POSIX signal, or resize PTY dimensions"),
  input: z.string().max(16_000).optional().describe("Text/bytes to write to stdin (for action 'write')"),
  signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]).optional().describe("Signal to send (defaults to SIGINT for action 'signal')"),
  cols: z.number().int().min(20).max(400).optional().describe("Terminal columns (for action 'resize')"),
  rows: z.number().int().min(5).max(120).optional().describe("Terminal rows (for action 'resize')"),
});

function interpretOutcome(res: PtyActionResult): { ok: boolean; error?: string } {
  if (res === true) return { ok: true };
  if (res === false || res === undefined) return { ok: false };
  return { ok: Boolean(res.ok), error: res.error };
}

export const TaskInputTool: ToolDefinition<typeof TaskInputSchema> = {
  name: "TaskInput",
  description: "Send interactive stdin input, POSIX signals (SIGINT/SIGTERM/SIGKILL), or terminal resize commands to a running PTY or background task.",
  schema: TaskInputSchema,
  risk: "destructive-exec",
  concurrency: "serial",
  async execute(input, ctx) {
    const action = input.action ?? "write";
    const denied = await checkToolPermission({
      toolName: "TaskInput",
      risk: "destructive-exec",
      action,
      detail: input.task_id,
      approvalTitle: `TaskInput (${action})`,
      approvalDetail: `${action} -> ${input.task_id}`,
    }, ctx);
    if (denied) return denied;

    const extCtx = ctx as PtyToolContext;
    const pty = extCtx.ptyInput;

    if (action === "write") {
      if (input.input === undefined) {
        return { content: 'Input text is required for action "write".', isError: true };
      }
      if (pty?.write) {
        const outcome = interpretOutcome(await pty.write(input.task_id, input.input));
        if (outcome.ok) {
          return {
            content: `Sent ${input.input.length} character(s) to task ${input.task_id}.`,
            metadata: { taskId: input.task_id, action, bytes: Buffer.byteLength(input.input) },
          };
        }
        if (outcome.error) return { content: outcome.error, isError: true };
      }
      const bg = ctx.background.get(input.task_id);
      if (bg) {
        return {
          content: `Background task "${input.task_id}" (${bg.status}) does not have an interactive PTY stream for stdin writes.`,
          isError: true,
        };
      }
      return {
        content: pty?.write
          ? `Task "${input.task_id}" was not found or is no longer running.`
          : `Interactive PTY input is unavailable in this runtime (task "${input.task_id}" cannot receive stdin).`,
        isError: true,
      };
    }

    if (action === "signal") {
      const sig = input.signal ?? "SIGINT";
      if (pty?.signal) {
        const outcome = interpretOutcome(await pty.signal(input.task_id, sig));
        if (outcome.ok) {
          return {
            content: `Sent ${sig} to task ${input.task_id}.`,
            metadata: { taskId: input.task_id, action, signal: sig },
          };
        }
        if (outcome.error) return { content: outcome.error, isError: true };
      }
      const bg = ctx.background.get(input.task_id);
      if (bg) {
        if (bg.status !== "running") {
          return { content: `Task "${input.task_id}" is already ${bg.status}.`, isError: true };
        }
        const stopped = ctx.background.stop(input.task_id, sig);
        if (stopped) {
          return {
            content: `Sent ${sig} to background task ${input.task_id}.`,
            metadata: { taskId: input.task_id, action, signal: sig },
          };
        }
        return { content: `Could not signal background task "${input.task_id}".`, isError: true };
      }
      return {
        content: `Task "${input.task_id}" was not found or is not running.`,
        isError: true,
      };
    }

    // action === "resize"
    if (input.cols === undefined || input.rows === undefined) {
      return { content: 'Both "cols" and "rows" are required for action "resize".', isError: true };
    }
    if (pty?.resize) {
      const outcome = interpretOutcome(await pty.resize(input.task_id, input.cols, input.rows));
      if (outcome.ok) {
        return {
          content: `Resized task ${input.task_id} to ${input.cols}x${input.rows}.`,
          metadata: { taskId: input.task_id, action, cols: input.cols, rows: input.rows },
        };
      }
      if (outcome.error) return { content: outcome.error, isError: true };
    }
    const bg = ctx.background.get(input.task_id);
    if (bg) {
      return {
        content: `Background task "${input.task_id}" is not a PTY session and cannot be resized.`,
        isError: true,
      };
    }
    return {
      content: pty?.resize
        ? `Task "${input.task_id}" was not found or is not resizable.`
        : `PTY resize is unavailable in this runtime (task "${input.task_id}" not found).`,
      isError: true,
    };
  },
};
