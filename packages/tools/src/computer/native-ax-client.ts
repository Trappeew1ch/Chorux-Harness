import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export class NativeAXHelperError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = "NativeAXHelperError";
  }
}

export class NativeAXHelperCrashError extends Error {
  readonly dispatched = true;

  constructor(message: string) {
    super(message);
    this.name = "NativeAXHelperCrashError";
  }
}

export interface NativeAXCapabilities {
  accessibilityTrusted: boolean;
  screenRecordingAllowed: boolean;
  displays: number;
  frontmostApp?: string;
  frontmostBundleId?: string;
}

export interface NativeAXWindowInfo {
  windowId: number;
  pid: number;
  startSec?: number;
  startUsec?: number;
  owner: string;
  bundleId?: string;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface NativeAXElementInfo {
  handle: string;
  role: string;
  title: string;
  label: string;
  identifier: string;
  enabled: boolean;
  actionable: boolean;
  frame: [number, number, number, number];
  value?: string;
}

export interface NativeAXObserveResult {
  pid: number;
  startSec: number;
  startUsec: number;
  appName: string;
  bundleId?: string;
  generation: number;
  elements: NativeAXElementInfo[];
  truncated: boolean;
}

export function resolveNativeAxHelperPath(startDir?: string): string | null {
  const localOverride = join(homedir(), "Library/Application Support/app.chorux.desktop/ax-helper/chorux-ax-helper");
  const envBin = process.env.CHORUX_AX_HELPER_BIN?.trim();
  const isBundledDefaultEnv = envBin === "/Applications/Chorux.app/Contents/MacOS/chorux-ax-helper";
  if (envBin && !isBundledDefaultEnv && existsSync(envBin)) return envBin;

  if (existsSync(localOverride)) return localOverride;
  if (envBin && existsSync(envBin)) return envBin;

  // Bundled macOS app sidecar places chorux-ax-helper next to chorux-server in Contents/MacOS/
  if (process.execPath) {
    const siblingBin = join(dirname(process.execPath), "chorux-ax-helper");
    if (existsSync(siblingBin)) return siblingBin;
  }

  const roots = [
    startDir ? resolve(startDir) : process.cwd(),
    resolve(import.meta.dir, "../../../.."),
  ];
  for (const base of roots) {
    let cur = base;
    for (let i = 0; i < 6; i++) {
      const candidates = [
        join(cur, "apps/desktop/native/ChoruxAX/.build/release/chorux-ax-helper"),
        join(cur, "apps/desktop/native/ChoruxAX/.build/debug/chorux-ax-helper"),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Length-prefixed JSON IPC client for the signed macOS chorux-ax-helper binary.
 * Spawns lazily over private stdin/stdout pipes and shuts down cleanly on close/abort.
 */
export class NativeAXHelperClient {
  private child: ChildProcess | null = null;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private pending = new Map<string, PendingRpc>();
  private eventHandlers = new Set<(ev: Record<string, unknown>) => void>();
  private epoch = 1;
  private closed = false;

  onEvent(handler: (ev: Record<string, unknown>) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  constructor(private readonly helperPath?: string) {}

  get isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  private ensureStarted(): ChildProcess {
    if (this.closed) {
      throw new NativeAXHelperError("NativeAXHelperClient is closed.", "closed");
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const bin = this.helperPath ?? resolveNativeAxHelperPath();
    if (!bin) {
      throw new NativeAXHelperError("chorux-ax-helper binary not found. Build apps/desktop/native/ChoruxAX first.", "helper_missing");
    }
    const isTestProcess = process.env.NODE_ENV === "test"
      || process.env.BUN_ENV === "test"
      || process.env.CI === "true"
      || process.argv.some((arg) => arg.includes(".test."));
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (isTestProcess && process.env.CHORUX_AX_HEADLESS === undefined) {
      childEnv.CHORUX_AX_HEADLESS = "1";
    }
    const child = spawn(bin, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });
    this.child = child;
    this.buffer = Buffer.alloc(0);

    child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    child.on("exit", (code, sig) => {
      const msg = `chorux-ax-helper exited (${code ?? sig ?? "unknown"})`;
      for (const [reqId, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new NativeAXHelperCrashError(msg));
        this.pending.delete(reqId);
      }
      if (this.child === child) this.child = null;
    });
    child.on("error", (err) => {
      for (const [reqId, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new NativeAXHelperCrashError(err.message));
        this.pending.delete(reqId);
      }
      if (this.child === child) this.child = null;
    });

    return child;
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const frameLen = this.buffer.readUInt32BE(0);
      if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
        this.close();
        return;
      }
      if (this.buffer.length < 4 + frameLen) break;
      const body = this.buffer.subarray(4, 4 + frameLen).toString("utf8");
      this.buffer = this.buffer.subarray(4 + frameLen);

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof parsed.event === "string" && !parsed.requestId) {
        for (const h of this.eventHandlers) {
          try { h(parsed); } catch { /* ignore listener errors */ }
        }
        continue;
      }
      const reqId = String(parsed.requestId ?? "");
      const waiter = this.pending.get(reqId);
      if (!waiter) continue;
      this.pending.delete(reqId);
      if (waiter.timer) clearTimeout(waiter.timer);

      if (parsed.ok) {
        waiter.resolve((parsed.result as Record<string, unknown> | undefined) ?? {});
      } else {
        waiter.reject(new NativeAXHelperError(
          String(parsed.error ?? "Helper error"),
          String(parsed.code ?? "helper_error"),
        ));
      }
    }
  }

  async call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    opts.signal?.throwIfAborted();
    const child = this.ensureStarted();
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? 8_000;
    const payload = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      epoch: this.epoch,
      deadlineMs: Date.now() + timeoutMs,
      method,
      params,
    };
    const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
    if (jsonBuf.length > MAX_FRAME_BYTES) {
      throw new NativeAXHelperError("Request exceeds max frame size", "frame_too_large");
    }
    const frame = Buffer.allocUnsafe(4 + jsonBuf.length);
    frame.writeUInt32BE(jsonBuf.length, 0);
    jsonBuf.copy(frame, 4);

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          if (entry.timer) clearTimeout(entry.timer);
          void this.cancel("aborted").catch(() => undefined);
          rejectPromise(new NativeAXHelperError("Aborted", "aborted"));
        }
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          opts.signal?.removeEventListener("abort", onAbort);
          rejectPromise(new NativeAXHelperError(`Native AX RPC '${method}' timed out after ${timeoutMs}ms`, "timeout"));
        }
      }, timeoutMs);

      opts.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, {
        timer,
        resolve: (val) => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolvePromise(val as T);
        },
        reject: (err) => {
          opts.signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
      });

      child.stdin?.write(frame, (err) => {
        if (err) {
          const entry = this.pending.get(requestId);
          if (entry) {
            this.pending.delete(requestId);
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            rejectPromise(new NativeAXHelperCrashError(err.message));
          }
        }
      });
    });
  }

  hello(signal?: AbortSignal) {
    return this.call<{
      protocolVersion: number;
      helper: string;
      pid: number;
      epoch: number;
      generation: number;
      modes: string[];
      headless?: boolean;
      capabilities: NativeAXCapabilities;
    }>("hello", {}, { signal });
  }

  capabilities(signal?: AbortSignal) {
    return this.call<NativeAXCapabilities>("capabilities", {}, { signal });
  }

  capture(params: { maxEdge?: number; quality?: number } = {}, signal?: AbortSignal) {
    return this.call<{
      jpegBase64: string;
      widthPt: number;
      heightPt: number;
      widthPx: number;
      heightPx: number;
      frontmostApp?: string;
      frontmostUrl?: string;
    }>("capture", params, { signal, timeoutMs: 2_500 });
  }

  callPill(
    params: {
      active: boolean;
      alwaysShow?: boolean;
      callState?: string;
      muted?: boolean;
      glideEnabled?: boolean;
      statusText?: string;
      attention?: string;
      level?: number;
      elapsedSec?: number;
      botName?: string;
    },
    signal?: AbortSignal,
  ) {
    return this.call<{ ok: boolean; headless?: boolean }>("callPill", params, { signal, timeoutMs: 1_500 });
  }

  requestPermissions(
    params: { accessibility?: boolean; screenRecording?: boolean } = {},
    signal?: AbortSignal,
  ) {
    return this.call<NativeAXCapabilities>("requestPermissions", params, { signal, timeoutMs: 15_000 });
  }

  overlay(
    params: {
      action: "status" | "say" | "point" | "highlight" | "circle" | "arrow" | "clear" | "done" | "error" | "hide";
      text?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      x2?: number;
      y2?: number;
      seconds?: number;
    },
    signal?: AbortSignal,
  ) {
    return this.call<{ ok: boolean; action: string; headless: boolean }>("overlay", params, { signal });
  }

  listWindows(params: { app?: string; includeExcluded?: boolean; excludedApps?: string[] } = {}, signal?: AbortSignal) {
    return this.call<{ windows: NativeAXWindowInfo[] }>("listWindows", params, { signal });
  }

  observe(params: { app?: string; pid?: number; limit?: number; query?: string; excludedApps?: string[] }, signal?: AbortSignal) {
    return this.call<NativeAXObserveResult>("observe", params, { signal });
  }

  resolve(handle: string, signal?: AbortSignal) {
    return this.call<{
      handle: string;
      pid: number;
      role: string;
      title: string;
      label: string;
      identifier: string;
      enabled: boolean;
      value?: string;
      actions: string[];
    }>("resolve", { handle }, { signal });
  }

  perform(
    params: {
      mode?: "dry-run" | "background" | "drive" | "guide";
      allowDrive?: boolean;
      app?: string;
      handle?: string;
      command?: string;
      label?: string;
      action?: "press" | "setValue" | "focus";
      value?: string;
      expectedPid?: number;
      expectedStartSec?: number;
      expectedStartUsec?: number;
      excludedApps?: string[];
    },
    signal?: AbortSignal,
  ) {
    return this.call<{
      via: string;
      handle?: string;
      observedValue?: string;
      focusPreserved?: boolean;
      observed?: Record<string, string>;
    }>("perform", params, { signal });
  }

  verify(
    params: { handle: string; expectedValue?: string; expectedEnabled?: boolean },
    signal?: AbortSignal,
  ) {
    return this.call<{
      ok: boolean;
      observedValue: string;
      observedEnabled: boolean;
      role: string;
      title: string;
    }>("verify", params, { signal });
  }

  async cancel(reason = "cancel"): Promise<{ epoch: number; released: string[] }> {
    this.epoch += 1;
    if (!this.isRunning) {
      return { epoch: this.epoch, released: [] };
    }
    const res = await this.call<{ epoch: number; released: string[] }>("cancel", { reason }, { timeoutMs: 2_000 });
    this.epoch = Math.max(this.epoch, res.epoch);
    return res;
  }

  release(signal?: AbortSignal) {
    return this.call<{ generation: number }>("release", {}, { signal });
  }

  close(): void {
    this.closed = true;
    for (const [reqId, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new NativeAXHelperError("Client closed", "closed"));
      this.pending.delete(reqId);
    }
    if (this.child) {
      try { this.child.stdin?.end(); } catch { /* ignore */ }
      try { this.child.kill("SIGTERM"); } catch { /* ignore */ }
      this.child = null;
    }
  }
}

let sharedClient: NativeAXHelperClient | null = null;

export function getSharedNativeAXClient(): NativeAXHelperClient {
  if (!sharedClient) {
    sharedClient = new NativeAXHelperClient();
  }
  return sharedClient;
}

/**
 * Closes any running helper process and resets the shared client so macOS
 * re-evaluates process-cached TCC permissions on the next spawn.
 */
export function restartSharedNativeAXClient(): NativeAXHelperClient {
  if (sharedClient) {
    sharedClient.close();
    sharedClient = null;
  }
  sharedClient = new NativeAXHelperClient();
  return sharedClient;
}
