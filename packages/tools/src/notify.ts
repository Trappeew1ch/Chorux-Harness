import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./index";
import { checkToolPermission, execCommand, formatMacTccError, toAppleScriptExpr } from "./mac-automation";

const NotifySchema = z.object({
  title: z.string().max(200).optional().describe("Notification title (optional)"),
  message: z.string().trim().min(1).max(1000).describe("Notification body message"),
  subtitle: z.string().max(200).optional().describe("Optional notification subtitle"),
  sound: z.string().max(100).optional().describe("Optional macOS alert sound name, e.g. Glass or Ping"),
});

type HookContext = ToolContext & {
  onHookEvent?: (event: string, payload: Record<string, unknown>) => unknown;
};

export function buildNotificationAppleScript(input: z.infer<typeof NotifySchema>): string {
  const parts = [`display notification ${toAppleScriptExpr(input.message)}`];
  if (input.title?.trim()) parts.push(`with title ${toAppleScriptExpr(input.title.trim())}`);
  if (input.subtitle?.trim()) parts.push(`subtitle ${toAppleScriptExpr(input.subtitle.trim())}`);
  if (input.sound?.trim()) parts.push(`sound name ${toAppleScriptExpr(input.sound.trim())}`);
  return parts.join(" ");
}

export const NotifyTool: ToolDefinition<typeof NotifySchema> = {
  name: "Notify",
  description: "Display a native macOS desktop notification alert with optional title, subtitle, and sound, and trigger Notification hooks.",
  schema: NotifySchema,
  risk: "reversible-write",
  concurrency: "parallel",
  async execute(input, ctx) {
    const denied = await checkToolPermission({
      toolName: "Notify",
      risk: "reversible-write",
      action: "notify",
      detail: input.title ?? input.message.slice(0, 80),
      approvalTitle: "Send desktop notification",
      approvalDetail: input.title ? `${input.title}: ${input.message}` : input.message,
    }, ctx);
    if (denied) return denied;

    const extCtx = ctx as HookContext;
    await Promise.resolve(extCtx.onHookEvent?.("Notification", {
      title: input.title,
      message: input.message,
    })).catch(() => undefined);

    if (process.platform !== "darwin") {
      return {
        content: "Native desktop notifications require macOS (darwin). Notification hook dispatched if configured.",
        isError: true,
      };
    }

    const script = buildNotificationAppleScript(input);
    const res = await execCommand("/usr/bin/osascript", ["-e", script], {
      cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      const raw = res.stderr.trim() || `osascript notification exited with code ${res.exitCode}`;
      return { content: formatMacTccError(raw) ?? raw, isError: true };
    }

    return {
      content: `Notification sent${input.title ? `: "${input.title}"` : ""}.`,
      metadata: { title: input.title, message: input.message, subtitle: input.subtitle, sound: input.sound },
    };
  },
};
