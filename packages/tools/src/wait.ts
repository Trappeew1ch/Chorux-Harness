import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { z } from "zod";
import type { ToolResult } from "@chorux/core";
import { killProcessGroup, registerProcessGroupCleanup } from "@chorux/core";
import { resolvePath, type ToolContext, type ToolDefinition } from "./index";

const WaitInput = z.object({
  reason: z.string().max(400).optional().describe(
    "Short human-readable status shown in the UI while paused at zero tokens (e.g. 'Waiting for deploy health check' or 'Waiting 15m before next check').",
  ),
  seconds: z.number().min(1).max(86_400).optional().describe(
    "Fixed sleep duration in seconds (1..86400) when waiting on a timer, or maximum timeout in seconds when polling url/file_path/check_command. Consumes 0 LLM tokens while waiting.",
  ),
  poll_seconds: z.number().min(0.2).max(3_600).optional().describe(
    "Check interval in seconds for url, file_path, or check_command (default: 15s). Consumes 0 LLM tokens per check.",
  ),
  file_path: z.string().max(1_000).optional().describe(
    "Wait locally at 0 tokens until this file exists (or changes mtime/size when watch_change=true).",
  ),
  watch_change: z.boolean().optional().describe(
    "When true with file_path or url, wait until the file mtime/size or page body changes from its initial snapshot instead of waking when already present/2xx.",
  ),
  url: z.string().max(2_000).optional().describe(
    "HTTP/HTTPS URL to check locally at 0 tokens until reachable (status 200-399) or until its content changes when watch_change=true.",
  ),
  check_command: z.string().max(2_000).optional().describe(
    "Lightweight shell condition evaluated locally at 0 LLM tokens every poll_seconds; wakes the agent as soon as exit code is 0.",
  ),
});

function formatWaitSpan(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}

function fileSnapshot(absPath: string): string | null {
  if (!existsSync(absPath)) return null;
  try {
    const st = statSync(absPath);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

async function fetchUrlSnapshot(url: string, signal: AbortSignal): Promise<{ ok: boolean; status: number; hash?: string; error?: string }> {
  const ctrl = AbortSignal.timeout(10_000);
  const combined = AbortSignal.any([signal, ctrl]);
  try {
    const res = await fetch(url, { method: "GET", redirect: "follow", signal: combined });
    const text = await res.text().catch(() => "");
    const hash = createHash("sha256").update(`${res.status}:${text}`).digest("hex").slice(0, 16);
    return { ok: res.status >= 200 && res.status < 400, status: res.status, hash };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runCheckCommand(command: string, cwd: string, signal: AbortSignal): Promise<{ ok: boolean; code: number; output: string }> {
  return await new Promise((resolve) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      detached: process.platform !== "win32",
    });
    const unregisterCleanup = registerProcessGroupCleanup(child.pid);
    let out = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const killTree = (sig: NodeJS.Signals) => {
      killProcessGroup(child.pid, sig, 400);
      try { child.kill(sig); } catch { /* ignore */ }
    };
    const finish = (ok: boolean, code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      unregisterCleanup();
      resolve({ ok, code, output: out.trim().slice(-1500) });
    };
    const append = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.length > 8_000) out = out.slice(-4_000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const onAbort = () => {
      killTree("SIGTERM");
      finish(false, -1);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      killTree("SIGKILL");
      finish(false, 124);
    }, 15_000);
    child.on("close", (code) => finish(code === 0, code ?? 1));
    child.on("error", () => finish(false, 1));
  });
}

async function sleepInterruptible(
  ms: number,
  signal: AbortSignal,
  onSteering?: (cb: () => void) => () => void,
  hasSteering?: () => boolean,
): Promise<"elapsed" | "aborted" | "steered"> {
  if (signal.aborted) return "aborted";
  if (hasSteering?.()) return "steered";
  return await new Promise((resolve) => {
    let settled = false;
    const done = (reason: "elapsed" | "aborted" | "steered") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      unsub?.();
      resolve(reason);
    };
    const onAbort = () => done("aborted");
    const timer = setTimeout(() => done("elapsed"), Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
    const unsub = onSteering?.(() => done("steered"));
    if (hasSteering?.()) done("steered");
  });
}

function emitWaiting(ctx: ToolContext, startedAt: number, detail: string): void {
  try {
    ctx.emit({
      type: "run.progress",
      sessionId: ctx.sessionId,
      progress: {
        phase: "waiting",
        since: Date.now(),
        startedAt,
        detail,
      },
    });
  } catch { /* best-effort telemetry */ }
}

/**
 * Zero-token pause & local watcher.
 * Keeps long-running 24/7 tasks asleep without calling the LLM until either
 * the timer elapses, a local condition/file/URL triggers, or the user steers.
 */
export const WaitTool: ToolDefinition<typeof WaitInput> = {
  name: "Wait",
  description: [
    "Pause autonomously at ZERO LLM tokens until a timer expires or a local condition becomes true.",
    "Use this whenever you need to wait for a build, deploy, URL health check, file creation/change, command exit 0, or periodic cooldown — never burn LLM steps polling repeatedly.",
    "Supports: seconds (pure sleep or max timeout), file_path (with optional watch_change), url (2xx-3xx or watch_change), and check_command (runs locally every poll_seconds).",
    "Wakes immediately if the operator sends a new message.",
  ].join(" "),
  schema: WaitInput,
  risk: "read-only",
  riskFor: (input) => ((input as { check_command?: string } | undefined)?.check_command?.trim() ? "destructive-exec" : "read-only"),
  concurrency: "parallel",
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const hasCondition = Boolean(input.file_path?.trim() || input.url?.trim() || input.check_command?.trim());
    if (!hasCondition && input.seconds === undefined) {
      return {
        content: "Specify at least one of seconds, file_path, url, or check_command.",
        isError: true,
      };
    }

    if (input.check_command?.trim() && ctx.readOnlyRun) {
      return {
        content: "Wait check_command is disabled in read-only Chat mode; use seconds, file_path, or url.",
        isError: true,
      };
    }

    if (input.url?.trim()) {
      let parsed: URL;
      try {
        parsed = new URL(input.url.trim());
      } catch {
        return { content: `Invalid url: ${input.url}`, isError: true };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { content: "Wait url must use http:// or https://.", isError: true };
      }
    }

    const totalMs = input.seconds !== undefined ? Math.round(input.seconds * 1000) : undefined;
    const pollMs = Math.round((input.poll_seconds ?? 15) * 1000);
    const reason = input.reason?.trim();

    if (!hasCondition && totalMs !== undefined) {
      const label = reason || `Sleeping ${formatWaitSpan(totalMs)} (0 tokens)`;
      emitWaiting(ctx, startedAt, label);
      const outcome = await sleepInterruptible(totalMs, ctx.signal, ctx.onSteering, ctx.hasSteering);
      const elapsed = formatWaitSpan(Date.now() - startedAt);
      if (outcome === "aborted") {
        return { content: `Wait cancelled after ${elapsed} (0 tokens spent while waiting).`, isError: true };
      }
      if (outcome === "steered") {
        return { content: `Wait woken early after ${elapsed} because new user instructions arrived (0 tokens spent while waiting).` };
      }
      return { content: `Wait finished after ${elapsed}${reason ? ` — ${reason}` : ""} (0 tokens spent while waiting).` };
    }

    const absFile = input.file_path?.trim() ? resolvePath(ctx, input.file_path.trim()) : undefined;
    const initialFile = absFile && input.watch_change ? fileSnapshot(absFile) : undefined;
    const initialUrlHash = input.url?.trim() && input.watch_change
      ? (await fetchUrlSnapshot(input.url.trim(), ctx.signal)).hash
      : undefined;

    const deadline = totalMs !== undefined ? startedAt + totalMs : undefined;
    let checks = 0;

    while (!ctx.signal.aborted) {
      if (ctx.hasSteering?.()) {
        return {
          content: `Wait woken early after ${formatWaitSpan(Date.now() - startedAt)} and ${checks} zero-token check(s) because new user instructions arrived.`,
        };
      }

      checks++;
      const statusDetail = reason || (absFile
        ? `Waiting on ${input.file_path} (check #${checks}, 0 tokens)`
        : input.url
          ? `Polling ${input.url} (check #${checks}, 0 tokens)`
          : `Checking condition locally (check #${checks}, 0 tokens)`);
      emitWaiting(ctx, startedAt, statusDetail);

      if (absFile) {
        const snap = fileSnapshot(absFile);
        const ready = input.watch_change ? (snap !== null && snap !== initialFile) : snap !== null;
        if (ready) {
          return {
            content: `${input.watch_change ? "File updated" : "File appeared"} after ${formatWaitSpan(Date.now() - startedAt)} (${checks} zero-token checks): ${input.file_path}`,
          };
        }
      }

      if (input.url?.trim()) {
        const res = await fetchUrlSnapshot(input.url.trim(), ctx.signal);
        const ready = input.watch_change
          ? Boolean(res.hash && initialUrlHash && res.hash !== initialUrlHash)
          : res.ok;
        if (ready) {
          return {
            content: `${input.watch_change ? "Page content changed" : `URL reachable (HTTP ${res.status})`} after ${formatWaitSpan(Date.now() - startedAt)} (${checks} zero-token checks): ${input.url.trim()}`,
          };
        }
      }

      if (input.check_command?.trim()) {
        const res = await runCheckCommand(input.check_command.trim(), ctx.cwd, ctx.signal);
        if (res.ok) {
          return {
            content: [
              `Condition succeeded (exit 0) after ${formatWaitSpan(Date.now() - startedAt)} (${checks} zero-token checks).`,
              res.output ? `Output:\n${res.output}` : "",
            ].filter(Boolean).join("\n\n"),
          };
        }
      }

      if (ctx.signal.aborted) break;
      const nowMs = Date.now();
      if (deadline !== undefined && nowMs >= deadline) {
        return {
          content: `Wait timeout reached after ${formatWaitSpan(nowMs - startedAt)} (${checks} zero-token checks); condition was not triggered yet.`,
        };
      }

      const waitStep = deadline !== undefined ? Math.min(pollMs, Math.max(100, deadline - nowMs)) : pollMs;
      const outcome = await sleepInterruptible(waitStep, ctx.signal, ctx.onSteering, ctx.hasSteering);
      if (outcome === "steered") {
        return {
          content: `Wait woken early after ${formatWaitSpan(Date.now() - startedAt)} and ${checks} zero-token check(s) because new user instructions arrived.`,
        };
      }
      if (outcome === "aborted") break;
    }

    return { content: `Wait cancelled after ${formatWaitSpan(Date.now() - startedAt)} (0 tokens spent while waiting).`, isError: true };
  },
};
