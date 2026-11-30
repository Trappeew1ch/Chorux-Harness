import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./index";
import { checkToolPermission, execCommand, formatMacTccError, toAppleScriptExpr } from "./mac-automation";

export const DEFAULT_NOTIFICATION_TITLE = "Chorux Notification";

const NotifySchema = z.object({
  title: z.string().max(200).optional().describe("Notification title (defaults to Chorux Notification)"),
  message: z.string().trim().min(1).max(1000).describe("Notification body message"),
  subtitle: z.string().max(200).optional().describe("Optional notification subtitle"),
  sound: z.string().max(100).optional().describe("Optional macOS alert sound name, e.g. Glass or Ping"),
});

type HookContext = ToolContext & {
  onHookEvent?: (event: string, payload: Record<string, unknown>) => unknown;
};

export function resolveNotificationTitle(title?: string): string {
  const trimmed = title?.trim();
  return trimmed ? trimmed : DEFAULT_NOTIFICATION_TITLE;
}

export function buildNotificationAppleScript(input: z.infer<typeof NotifySchema>): string {
  const parts = [`display notification ${toAppleScriptExpr(input.message)}`];
  parts.push(`with title ${toAppleScriptExpr(resolveNotificationTitle(input.title))}`);
  if (input.subtitle?.trim()) parts.push(`subtitle ${toAppleScriptExpr(input.subtitle.trim())}`);
  if (input.sound?.trim()) parts.push(`sound name ${toAppleScriptExpr(input.sound.trim())}`);
  return parts.join(" ");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function toPowerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildWindowsToastScript(input: { title?: string; message: string; subtitle?: string }): string {
  const title = escapeXml(resolveNotificationTitle(input.title));
  const body = escapeXml(input.subtitle?.trim() ? `${input.subtitle.trim()} — ${input.message}` : input.message);
  const xml = `<toast><visual><binding template="ToastText02"><text id="1">${title}</text><text id="2">${body}</text></binding></visual></toast>`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    `$doc = New-Object Windows.Data.Xml.Dom.XmlDocument`,
    `$doc.LoadXml(${toPowerShellSingleQuoted(xml)})`,
    `$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)`,
    `$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('app.chorux.desktop')`,
    `$notifier.Show($toast)`,
  ].join("; ");
}

export const NotifyTool: ToolDefinition<typeof NotifySchema> = {
  name: "Notify",
  description: "Display a native desktop notification with the Chorux icon and trigger Notification hooks.",
  schema: NotifySchema,
  risk: "reversible-write",
  concurrency: "parallel",
  async execute(input, ctx) {
    const title = resolveNotificationTitle(input.title);
    const subtitle = input.subtitle?.trim() || undefined;
    const sound = input.sound?.trim() || undefined;
    const denied = await checkToolPermission({
      toolName: "Notify",
      risk: "reversible-write",
      action: "notify",
      detail: title,
      approvalTitle: "Send desktop notification",
      approvalDetail: `${title}: ${input.message}`,
    }, ctx);
    if (denied) return denied;

    const extCtx = ctx as HookContext;
    await Promise.resolve(extCtx.onHookEvent?.("Notification", {
      title,
      message: input.message,
    })).catch(() => undefined);

    const handledByDesktop = await Promise.resolve(ctx.desktopNotify?.({
      title,
      message: input.message,
      ...(subtitle ? { subtitle } : {}),
      ...(sound ? { sound } : {}),
    })).catch(() => false);

    if (handledByDesktop) {
      return {
        content: `Notification sent: "${title}".`,
        metadata: { title, message: input.message, subtitle, sound, transport: "desktop" },
      };
    }

    if (process.platform === "darwin") {
      const script = buildNotificationAppleScript({ ...input, title });
      const res = await execCommand("/usr/bin/osascript", ["-e", script], {
        cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
      });
      if (res.exitCode !== 0 || res.timedOut) {
        const raw = res.stderr.trim() || `osascript notification exited with code ${res.exitCode}`;
        return { content: formatMacTccError(raw) ?? raw, isError: true };
      }
      return {
        content: `Notification sent: "${title}".`,
        metadata: { title, message: input.message, subtitle, sound, transport: "osascript" },
      };
    }

    if (process.platform === "win32") {
      const psScript = buildWindowsToastScript({ title, message: input.message, subtitle });
      const res = await execCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
      });
      if (res.exitCode !== 0 || res.timedOut) {
        return {
          content: res.stderr.trim() || `Windows notification exited with code ${res.exitCode}`,
          isError: true,
        };
      }
      return {
        content: `Notification sent: "${title}".`,
        metadata: { title, message: input.message, subtitle, sound, transport: "winrt" },
      };
    }

    return {
      content: "No connected Chorux desktop window for native notification. Notification hook dispatched if configured.",
      isError: true,
    };
  },
};
