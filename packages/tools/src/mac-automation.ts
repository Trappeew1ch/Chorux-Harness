import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { globToRegExp, killProcessGroup, matchGlob, registerProcessGroupCleanup, type Risk, type ToolResult, toolFailure } from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Shared OS-tool helpers (permissions, bounded spawn, AppleScript)    */
/* ------------------------------------------------------------------ */

export function resolveUserPath(cwd: string, rawPath: string): string {
  const expanded = rawPath === "~"
    ? homedir()
    : rawPath.startsWith("~/")
      ? join(homedir(), rawPath.slice(2))
      : rawPath;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Match PermissionGate allow rules such as "DesktopControl", "DesktopControl(*)", or "DesktopControl(click:*)". */
export function isToolAllowed(allow: string[], toolName: string, action?: string, detail?: string): boolean {
  for (const rawRule of allow) {
    const rule = rawRule.trim();
    if (!rule) continue;
    if (rule === toolName || rule === "*") return true;
    const paren = rule.match(/^([^(]+)\((.*)\)$/);
    if (paren) {
      if (paren[1].trim() !== toolName) continue;
      const inner = paren[2].trim();
      if (!inner || inner === "*") return true;
      if (!action) continue;
      if (inner === action || inner === `${action}:*`) return true;
      const candidates = detail ? [action, `${action}:${detail}`] : [action];
      const re = new RegExp(`^${globToRegExp(inner).source}$`);
      if (candidates.some((c) => re.test(c))) return true;
      continue;
    }
    if (!rule.includes("(") && new RegExp(`^${globToRegExp(rule).source}$`).test(toolName)) {
      return true;
    }
  }
  return false;
}

export interface PermissionCheckOptions {
  toolName: string;
  risk: Risk;
  action?: string;
  detail?: string;
  blockInReadonly?: boolean;
  requireApprovalInAsk?: boolean;
  requireApprovalInAuto?: boolean;
  approvalTitle?: string;
  approvalDetail?: string;
}

/**
 * Enforce plan mode, deny/allow rules, readonly, and ask/auto approval prompts.
 * Covers both ToolRegistry.execute() and direct tool.execute() invocations.
 */
export async function checkToolPermission(opts: PermissionCheckOptions, ctx: ToolContext): Promise<ToolResult | undefined> {
  const { toolName, risk, action, detail } = opts;
  if (ctx.planMode.active && risk !== "read-only") {
    return {
      content: `Blocked: plan mode is read-only. Finish the plan and call ExitPlanMode before using ${toolName}.`,
      isError: true,
      failure: toolFailure("policy_blocked"),
    };
  }
  if (ctx.permissions.deny.some((p) => matchGlob(toolName, p))) {
    return {
      content: `Denied: Tool "${toolName}" is denied by policy.`,
      isError: true,
      failure: toolFailure("policy_blocked"),
    };
  }
  if (ctx.permissions.mode === "readonly" && (risk !== "read-only" || opts.blockInReadonly)) {
    return {
      content: "Denied: Read-only mode is active. This action cannot modify state or access protected system surfaces.",
      isError: true,
      failure: toolFailure("policy_blocked"),
    };
  }
  if (ctx.permissions.mode === "yolo") return undefined;
  const sessionAllow = (ctx.permissions as { sessionAllow?: string[] }).sessionAllow ?? [];
  if (
    isToolAllowed(ctx.permissions.allow, toolName, action, detail) ||
    isToolAllowed(sessionAllow, toolName, action, detail)
  ) {
    return undefined;
  }

  const needsApproval =
    (ctx.permissions.mode === "ask" && (risk !== "read-only" || opts.requireApprovalInAsk)) ||
    (ctx.permissions.mode === "auto" && Boolean(opts.requireApprovalInAuto));

  if (!needsApproval) return undefined;

  const title = opts.approvalTitle ?? toolName;
  const promptDetail = (opts.approvalDetail ?? (detail ? `${action ?? toolName}: ${detail}` : action ?? toolName)).slice(0, 400);
  if (!ctx.requestApproval) {
    return {
      content: `Denied: ${title} requires explicit approval.`,
      isError: true,
      failure: toolFailure("declined"),
    };
  }
  const suggestedPattern = action ? `${toolName}(${action})` : toolName;
  const meta = {
    toolName,
    pattern: detail ? `${toolName}(${action ?? "*"}:${detail})` : suggestedPattern,
    suggestedPattern,
    riskLevel: risk,
  };
  const response = await (ctx.requestApproval as (
    t: string, d: string, i?: unknown, m?: unknown,
  ) => Promise<boolean | { approved?: boolean; decision?: string; pattern?: string }>)(
    title, promptDetail, undefined, meta,
  );
  const approved = typeof response === "boolean"
    ? response
    : Boolean(response && response.approved && response.decision !== "deny");
  if (!approved) {
    return {
      content: `Denied: User declined ${title}.`,
      isError: true,
      failure: toolFailure("declined"),
    };
  }
  if (typeof response === "object" && response) {
    const rule = response.pattern?.trim() || suggestedPattern;
    if (response.decision === "session") {
      const perms = ctx.permissions as { sessionAllow?: string[] };
      if (perms.sessionAllow && !perms.sessionAllow.includes(rule)) perms.sessionAllow.push(rule);
    } else if (response.decision === "always") {
      if (!ctx.permissions.allow.includes(rule)) ctx.permissions.allow.push(rule);
    }
  }
  return undefined;
}

export interface ExecCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdin?: string;
  maxBuffer?: number;
}

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

/** Run an executable directly (no shell) with bounded timeout, buffer, and AbortSignal handling. */
export function execCommand(cmd: string, args: string[], opts: ExecCommandOptions = {}): Promise<ExecCommandResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBuffer = opts.maxBuffer ?? 2 * 1024 * 1024;
  return new Promise((resolvePromise, rejectPromise) => {
    if (opts.signal?.aborted) {
      return rejectPromise(opts.signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: {
        HOME: homedir(),
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        TMPDIR: tmpdir(),
        LANG: process.env.LANG ?? "en_US.UTF-8",
      },
    });
    const unregisterCleanup = registerProcessGroupCleanup(child.pid);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (err?: Error, exitCode = 0) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      unregisterCleanup();
      if (err) return rejectPromise(err);
      resolvePromise({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        exitCode,
        timedOut,
      });
    };

    const killTree = (signal: NodeJS.Signals = "SIGTERM") => {
      killProcessGroup(child.pid, signal, 400);
      try { child.kill(signal); } catch { /* ignore */ }
    };

    const onAbort = () => {
      killTree("SIGTERM");
      finish(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error("Aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGKILL");
    }, timeoutMs);
    const pushChunk = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= maxBuffer) return;
      const room = maxBuffer - totalBytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      totalBytes += slice.length;
      target.push(slice);
    };

    child.stdout?.on("data", (d: Buffer) => pushChunk(outChunks, d));
    child.stderr?.on("data", (d: Buffer) => pushChunk(errChunks, d));
    child.on("error", (err) => finish(err));
    child.on("close", (code) => finish(undefined, code ?? (timedOut ? 124 : 1)));

    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

/** Safely encode arbitrary JS string into an AppleScript string expression without injection risk. */
export function toAppleScriptExpr(value: string): string {
  const parts = value.split(/\r\n|\n|\r/);
  return parts
    .map((part) => {
      const cleaned = part.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
      const escaped = cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `"${escaped}"`;
    })
    .join(" & linefeed & ");
}

/** Translate macOS TCC error codes (-1743, -25211, -1719) into actionable guidance. */
export function formatMacTccError(message: string): string | undefined {
  if (/-1743\b|not authorized to send apple events/i.test(message)) {
    return "macOS Automation permission required (-1743). Open System Settings -> Privacy & Security -> Automation and allow access.";
  }
  if (/-25211\b|-1719\b|not allowed assistive access|assistive access/i.test(message)) {
    return "macOS Accessibility permission required (-25211 / -1719). Open System Settings -> Privacy & Security -> Accessibility and allow access.";
  }
  if (/screen recording|cannot record|could not create image from display/i.test(message)) {
    return "macOS Screen Recording permission required. Open System Settings -> Privacy & Security -> Screen Recording and allow access.";
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* MacAutomation tool                                                  */
/* ------------------------------------------------------------------ */

const MacAutomationSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("run_applescript"),
    script: z.string().trim().min(1).max(20_000).describe("AppleScript source code to execute via osascript"),
  }),
  z.object({
    action: z.literal("run_jxa"),
    script: z.string().trim().min(1).max(20_000).describe("JavaScript for Automation (JXA) code to execute via osascript"),
  }),
  z.object({
    action: z.literal("list_shortcuts"),
  }),
  z.object({
    action: z.literal("run_shortcut"),
    name: z.string().trim().min(1).max(300).describe("Name or identifier of the macOS Shortcut"),
    input: z.string().max(50_000).optional().describe("Optional text input passed to the shortcut"),
  }),
  z.object({
    action: z.literal("list_apps"),
  }),
  z.object({
    action: z.literal("activate_app"),
    app: z.string().trim().min(1).max(200).describe("Application name or .app path to bring to front"),
  }),
  z.object({
    action: z.literal("open_url"),
    url: z.string().trim().min(1).max(4096).describe("URL to open in the default macOS handler"),
  }),
  z.object({
    action: z.literal("open_path"),
    path: z.string().trim().min(1).max(4096).describe("File or directory path to open in macOS"),
  }),
]);

const READ_ONLY_ACTIONS = new Set(["list_shortcuts", "list_apps"]);
const BLOCKED_URL_PROTOCOLS = new Set(["javascript:", "data:", "vbscript:"]);

export const MacAutomationTool: ToolDefinition<typeof MacAutomationSchema> = {
  name: "MacAutomation",
  description: "Run macOS AppleScript, JXA, Shortcuts, list running GUI apps, activate apps, or open URLs/paths via native macOS APIs.",
  schema: MacAutomationSchema,
  risk: "destructive-exec",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action && READ_ONLY_ACTIONS.has(action) ? "read-only" : "destructive-exec";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    const risk: Risk = READ_ONLY_ACTIONS.has(input.action) ? "read-only" : "destructive-exec";
    const detail = "app" in input ? input.app
      : "name" in input ? input.name
      : "url" in input ? input.url
      : "path" in input ? input.path
      : undefined;

    const denied = await checkToolPermission({
      toolName: "MacAutomation",
      risk,
      action: input.action,
      detail,
      approvalTitle: `MacAutomation (${input.action})`,
      approvalDetail: detail ?? ("script" in input ? input.script.slice(0, 200) : input.action),
    }, ctx);
    if (denied) return denied;

    if (process.platform !== "darwin") {
      return { content: "MacAutomation is only supported on macOS (darwin).", isError: true };
    }

    try {
      switch (input.action) {
        case "run_applescript": {
          const res = await execCommand("/usr/bin/osascript", ["-e", input.script], {
            cwd: ctx.cwd, timeoutMs: 15_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            const raw = res.stderr.trim() || res.stdout.trim() || `osascript exited with code ${res.exitCode}`;
            const tcc = formatMacTccError(raw);
            return { content: tcc ? `${tcc}\nDetails: ${raw}` : raw, isError: true };
          }
          return { content: res.stdout.trim() || "(AppleScript completed with no output)" };
        }

        case "run_jxa": {
          const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", input.script], {
            cwd: ctx.cwd, timeoutMs: 15_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            const raw = res.stderr.trim() || res.stdout.trim() || `osascript JXA exited with code ${res.exitCode}`;
            const tcc = formatMacTccError(raw);
            return { content: tcc ? `${tcc}\nDetails: ${raw}` : raw, isError: true };
          }
          return { content: res.stdout.trim() || "(JXA completed with no output)" };
        }

        case "list_shortcuts": {
          const res = await execCommand("/usr/bin/shortcuts", ["list"], {
            cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            return { content: res.stderr.trim() || `shortcuts exited with code ${res.exitCode}`, isError: true };
          }
          const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          return {
            content: lines.length ? lines.join("\n") : "No macOS Shortcuts found.",
            metadata: { count: lines.length },
          };
        }

        case "run_shortcut": {
          let inputFile: string | undefined;
          try {
            const args = ["run", input.name];
            if (input.input !== undefined) {
              await mkdir(ctx.tmpDir, { recursive: true });
              inputFile = join(ctx.tmpDir, `shortcut-input-${randomUUID()}.txt`);
              await writeFile(inputFile, input.input, "utf8");
              args.push("--input-path", inputFile);
            }
            const res = await execCommand("/usr/bin/shortcuts", args, {
              cwd: ctx.cwd, timeoutMs: 25_000, signal: ctx.signal,
            });
            if (res.exitCode !== 0 || res.timedOut) {
              const raw = res.stderr.trim() || res.stdout.trim() || `shortcuts run exited with code ${res.exitCode}`;
              const tcc = formatMacTccError(raw);
              return { content: tcc ? `${tcc}\nDetails: ${raw}` : raw, isError: true };
            }
            return { content: res.stdout.trim() || `Shortcut "${input.name}" completed.` };
          } finally {
            if (inputFile) await rm(inputFile, { force: true }).catch(() => undefined);
          }
        }

        case "list_apps": {
          const jxa = `JSON.stringify(Application("System Events").processes.whose({backgroundOnly: false}).name())`;
          const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
            cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            const raw = res.stderr.trim() || res.stdout.trim() || `osascript exited with code ${res.exitCode}`;
            const tcc = formatMacTccError(raw);
            return { content: tcc ? `${tcc}\nDetails: ${raw}` : raw, isError: true };
          }
          return { content: res.stdout.trim() || "[]" };
        }

        case "activate_app": {
          const res = await execCommand("/usr/bin/open", ["-a", input.app], {
            cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            return { content: res.stderr.trim() || `Could not activate "${input.app}".`, isError: true };
          }
          return { content: `Activated application: ${input.app}` };
        }

        case "open_url": {
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(input.url);
          } catch {
            return { content: `Invalid URL: ${input.url}`, isError: true };
          }
          if (BLOCKED_URL_PROTOCOLS.has(parsedUrl.protocol.toLowerCase())) {
            return { content: `Blocked unsafe URL protocol: ${parsedUrl.protocol}`, isError: true };
          }
          const res = await execCommand("/usr/bin/open", [parsedUrl.href], {
            cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            return { content: res.stderr.trim() || `Could not open URL: ${parsedUrl.href}`, isError: true };
          }
          return { content: `Opened URL: ${parsedUrl.href}` };
        }

        case "open_path": {
          const target = resolveUserPath(ctx.cwd, input.path);
          const exists = await stat(target).then(() => true, () => false);
          if (!exists) {
            return { content: `Path does not exist: ${target}`, isError: true };
          }
          const res = await execCommand("/usr/bin/open", [target], {
            cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0 || res.timedOut) {
            return { content: res.stderr.trim() || `Could not open path: ${target}`, isError: true };
          }
          return { content: `Opened path: ${target}` };
        }
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      return { content: formatMacTccError(msg) ?? msg, isError: true };
    }
  },
};
