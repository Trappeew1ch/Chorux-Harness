import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { BrowserVaultProfile, ChoruxEvent, ToolResult } from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";
import { screenshotBrowser } from "./screenshots";

const smokeSchema = z.object({ url: z.url().max(2048), selector: z.string().trim().min(1).max(400) });
const inputSchema = z.discriminatedUnion("action", [
  smokeSchema.extend({ action: z.literal("smoke") }),
  z.object({
    action: z.literal("open"),
    url: z.url().max(4096),
    headed: z.boolean().optional().describe("Open a visible browser window instead of headless mode"),
    connector: z.string().max(120).optional().describe("Optional authorized browser vault connector ID"),
  }),
  z.object({ action: z.literal("inspect") }),
  z.object({ action: z.literal("extract"), selector: z.string().min(1).max(400), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ action: z.literal("click"), selector: z.string().min(1).max(400) }),
  z.object({ action: z.literal("fill"), selector: z.string().min(1).max(400), text: z.string().max(4000) }),
  z.object({
    action: z.literal("scroll"),
    x: z.number().min(-50_000).max(50_000).optional(),
    y: z.number().min(-50_000).max(50_000).optional(),
    selector: z.string().min(1).max(400).optional(),
  }),
  z.object({
    action: z.literal("press_key"),
    key: z.string().trim().min(1).max(40).describe("Key name such as Enter, Escape, Tab, ArrowDown, Backspace, or a single character"),
  }),
  z.object({
    action: z.literal("wait_for"),
    selector: z.string().min(1).max(400).optional(),
    text: z.string().min(1).max(1000).optional(),
    timeoutMs: z.number().int().min(100).max(20_000).optional(),
  }),
  z.object({ action: z.literal("hover"), selector: z.string().min(1).max(400) }),
  z.object({ action: z.literal("select"), selector: z.string().min(1).max(400), value: z.string().max(1000) }),
  z.object({
    action: z.literal("console_logs"),
    limit: z.number().int().min(1).max(200).optional(),
    clear: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("network_requests"),
    failedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  z.object({ action: z.literal("screenshot") }),
  z.object({ action: z.literal("close") }),
]);

interface ConsoleEntry {
  type: string;
  text: string;
  url?: string;
  timestamp: number;
}

interface NetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed?: boolean;
  errorText?: string;
  timestamp: number;
}

interface ProtocolResult {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message: string };
  method?: string;
  params?: {
    type?: string;
    args?: Array<{ value?: unknown; description?: string; type?: string }>;
    entry?: { level?: string; source?: string; text?: string; url?: string };
    exceptionDetails?: {
      text?: string;
      url?: string;
      exception?: { className?: string; description?: string };
    };
    requestId?: string;
    request?: { url?: string; method?: string };
    response?: { status?: number; statusText?: string; mimeType?: string };
    errorText?: string;
    data?: string;
    sessionId?: number;
    metadata?: { deviceWidth?: number; deviceHeight?: number; offsetTop?: number };
    frame?: { id?: string; parentId?: string; url?: string };
    url?: string;
  };
  sessionId?: string;
}

export interface BrowserLiveState {
  open: boolean;
  url?: string;
  title?: string;
  profileLabel?: string;
}

export type BrowserViewerEvent =
  | { type: "frame"; data: string; width: number; height: number }
  | ({ type: "state" } & BrowserLiveState);

export type BrowserInputCommand =
  | { type: "mouse"; eventType: "mouseMoved" | "mousePressed" | "mouseReleased"; x: number; y: number; button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: number }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "key"; eventType: "keyDown" | "keyUp"; key: string; modifiers?: number }
  | { type: "text"; text: string }
  | { type: "navigate"; url: string }
  | { type: "history"; delta: -1 | 1 }
  | { type: "reload" }
  | { type: "snap" };

const BROWSER_IDLE_TIMEOUT_MS = 15 * 60_000;

type Pending = (message: ProtocolResult) => void;
const browsers = new Map<string, BrowserSession>();
const activeBrowserKeys = new Map<string, string>();

interface LaunchOptions {
  observe?: (event: ProtocolResult) => void;
  headed?: boolean;
  downloadDir?: string;
  captureTelemetry?: boolean;
  profileDir?: string;
  profileLabel?: string;
  profileAccess?: "read" | "act";
}

const MAX_CONSOLE_LOGS = 200;
const MAX_NETWORK_REQUESTS = 150;

class BrowserSession {
  private counter = 0;
  private pending = new Map<number, Pending>();
  private readonly input: Writable;
  private readonly output: Readable;
  private bytes = Buffer.alloc(0);
  private tab?: string;
  private idle?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private consoleLogs: ConsoleEntry[] = [];
  private networkOrder: string[] = [];
  private networkById = new Map<string, NetworkEntry>();
  private currentUrl?: string;
  private currentTitle?: string;
  private viewers = new Set<(event: BrowserViewerEvent) => void>();
  private lastFrame?: { data: string; width: number; height: number };
  private screencastActive = false;
  private inputQueue: Promise<unknown> = Promise.resolve();
  readonly headed: boolean;
  readonly profileAccess?: "read" | "act";
  readonly profileLabel?: string;
  private readonly downloadDir?: string;
  private readonly captureTelemetry: boolean;
  private readonly observe?: (event: ProtocolResult) => void;
  closed = false;

  constructor(private readonly child: ChildProcess, profile: string, opts: LaunchOptions = {}) {
    this.headed = Boolean(opts.headed);
    this.profileAccess = opts.profileAccess;
    this.profileLabel = opts.profileLabel;
    this.downloadDir = opts.downloadDir;
    this.captureTelemetry = Boolean(opts.captureTelemetry);
    this.observe = opts.observe;
    this.input = child.stdio[3] as Writable;
    this.output = child.stdio[4] as Readable;
    this.output.on("data", (chunk: Buffer) => this.receive(chunk));
    this.output.on("error", () => this.close());
    this.input.on("error", () => this.close());
    child.once("error", () => this.close());
    child.once("close", () => {
      this.close();
      if (!opts.profileDir) {
        void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      }
    });
  }

  getState(): BrowserLiveState {
    return {
      open: !this.closed,
      url: this.currentUrl,
      title: this.currentTitle,
      profileLabel: this.profileLabel,
    };
  }

  setLocation(url?: string, title?: string) {
    const cleanUrl = url && /^https?:/.test(url) ? url : this.currentUrl;
    const cleanTitle = title !== undefined ? title.slice(0, 200) : this.currentTitle;
    if (cleanUrl === this.currentUrl && cleanTitle === this.currentTitle) return;
    this.currentUrl = cleanUrl;
    this.currentTitle = cleanTitle;
    this.emitViewer({ type: "state", ...this.getState() });
  }

  private emitViewer(event: BrowserViewerEvent) {
    for (const viewer of this.viewers) {
      try { viewer(event); } catch { /* viewer closed */ }
    }
  }

  private scheduleIdle() {
    clearTimeout(this.idle);
    if (this.closed || this.viewers.size > 0) return;
    this.idle = setTimeout(() => this.close(), BROWSER_IDLE_TIMEOUT_MS);
    this.idle.unref?.();
  }

  subscribe(listener: (event: BrowserViewerEvent) => void): () => void {
    this.viewers.add(listener);
    clearTimeout(this.idle);
    try { listener({ type: "state", ...this.getState() }); } catch { /* ignore */ }
    if (this.lastFrame) {
      try { listener({ type: "frame", ...this.lastFrame }); } catch { /* ignore */ }
    }
    if (!this.screencastActive && !this.closed) {
      this.screencastActive = true;
      void this.startViewerFeed();
    }
    return () => {
      this.viewers.delete(listener);
      if (this.viewers.size === 0 && this.screencastActive) {
        this.screencastActive = false;
        if (this.tab && !this.closed) {
          void this.send("Page.stopScreencast", {}, AbortSignal.timeout(2_000), this.tab).catch(() => undefined);
        }
        if (!this.active) this.scheduleIdle();
      }
    };
  }

  private async startViewerFeed() {
    try {
      const signal = AbortSignal.timeout(5_000);
      await this.page("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: 1440, maxHeight: 1000 }, signal).catch(() => undefined);
      const shot = await this.page("Page.captureScreenshot", { format: "jpeg", quality: 82 }, signal).catch(() => undefined);
      if (shot && typeof shot.data === "string") {
        this.lastFrame = { data: shot.data, width: 1440, height: 1000 };
        this.emitViewer({ type: "frame", ...this.lastFrame });
      }
      await this.refreshLocation(signal).catch(() => undefined);
    } catch { /* closed */ }
  }

  private async refreshLocation(signal: AbortSignal) {
    const info = await this.evaluate<{ url?: string; title?: string }>(
      '({ url: location.protocol.startsWith("http") ? location.href : undefined, title: document.title })',
      signal,
    ).catch(() => undefined);
    if (info) this.setLocation(info.url, info.title);
  }

  dispatchInput(command: BrowserInputCommand, outputDir?: string): Promise<{ ok: true; state: BrowserLiveState; screenshotPath?: string }> {
    const task = this.inputQueue.then(async () => {
      if (this.closed) throw new Error("Browser closed.");
      const signal = AbortSignal.timeout(10_000);
      if (command.type === "mouse") {
        await this.page("Input.dispatchMouseEvent", {
          type: command.eventType,
          x: Math.max(0, Math.min(1440, Math.round(command.x))),
          y: Math.max(0, Math.min(1000, Math.round(command.y))),
          button: command.button ?? (command.eventType === "mouseMoved" ? "none" : "left"),
          clickCount: command.clickCount ?? (command.eventType === "mouseMoved" ? 0 : 1),
          modifiers: command.modifiers ?? 0,
        }, signal);
        if (command.eventType === "mouseReleased") {
          setTimeout(() => { void this.refreshLocation(AbortSignal.timeout(3_000)); }, 150);
        }
      } else if (command.type === "wheel") {
        await this.page("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: Math.max(0, Math.min(1440, Math.round(command.x))),
          y: Math.max(0, Math.min(1000, Math.round(command.y))),
          deltaX: command.deltaX,
          deltaY: command.deltaY,
        }, signal);
      } else if (command.type === "text") {
        await this.page("Input.insertText", { text: command.text }, signal);
      } else if (command.type === "key") {
        const k = resolveCdpKey(command.key);
        const mod = command.modifiers ?? 0;
        const commands = (mod & (2 | 4)) && command.key.toLowerCase() === "a" ? ["selectAll"] : undefined;
        await this.page("Input.dispatchKeyEvent", {
          type: command.eventType === "keyDown" ? (k.text && !mod ? "keyDown" : "rawKeyDown") : "keyUp",
          key: k.key,
          code: k.code,
          ...(command.eventType === "keyDown" && k.text && !mod ? { text: k.text, unmodifiedText: k.text } : {}),
          modifiers: mod,
          windowsVirtualKeyCode: k.keyCode,
          nativeVirtualKeyCode: k.keyCode,
          ...(commands ? { commands } : {}),
        }, signal);
        if (command.key === "Enter" && command.eventType === "keyUp") {
          setTimeout(() => { void this.refreshLocation(AbortSignal.timeout(3_000)); }, 250);
        }
      } else if (command.type === "navigate") {
        const target = httpUrl(command.url);
        const { errorText } = await this.page("Page.navigate", { url: target.href }, signal);
        if (typeof errorText === "string") throw new Error(errorText);
        await this.refreshLocation(signal);
      } else if (command.type === "reload") {
        await this.page("Page.reload", {}, signal);
        await this.refreshLocation(signal);
      } else if (command.type === "history") {
        const hist = await this.page("Page.getNavigationHistory", {}, signal) as {
          currentIndex?: number;
          entries?: Array<{ id: number; url: string }>;
        };
        const entries = hist.entries ?? [];
        const nextIdx = (hist.currentIndex ?? 0) + command.delta;
        const entry = entries[nextIdx];
        if (entry) {
          await this.page("Page.navigateToHistoryEntry", { entryId: entry.id }, signal);
          await this.refreshLocation(signal);
        }
      } else if (command.type === "snap") {
        const { data } = await this.page("Page.captureScreenshot", { format: "png" }, signal);
        if (typeof data !== "string") throw new Error("Screenshot failed.");
        const dir = join(outputDir ?? tmpdir(), "screenshots");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const screenshotPath = join(dir, `browser-${randomUUID()}.png`);
        await writeFile(screenshotPath, Buffer.from(data, "base64"), { mode: 0o600 });
        return { ok: true as const, state: this.getState(), screenshotPath };
      }
      return { ok: true as const, state: this.getState() };
    });
    this.inputQueue = task.catch(() => undefined);
    return task;
  }

  private recordTelemetry(event: ProtocolResult) {
    if (!this.captureTelemetry || !event.method) return;
    const params = event.params;
    if (event.method === "Runtime.consoleAPICalled" && params) {
      const text = (params.args ?? [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
        .filter(Boolean)
        .join(" ")
        .slice(0, 1000);
      this.pushConsole({ type: params.type ?? "log", text, timestamp: Date.now() });
      return;
    }
    if (event.method === "Runtime.exceptionThrown" && params?.exceptionDetails) {
      const ex = params.exceptionDetails;
      const text = (ex.exception?.description || ex.text || ex.exception?.className || "Uncaught exception").slice(0, 1000);
      this.pushConsole({ type: "exception", text, url: ex.url, timestamp: Date.now() });
      return;
    }
    if (event.method === "Log.entryAdded" && params?.entry) {
      const entry = params.entry;
      this.pushConsole({
        type: entry.level ?? "log",
        text: (entry.text ?? "").slice(0, 1000),
        url: entry.url,
        timestamp: Date.now(),
      });
      return;
    }
    if (event.method === "Network.requestWillBeSent" && params?.requestId && params.request) {
      const id = params.requestId;
      if (!this.networkById.has(id)) {
        this.networkOrder.push(id);
        while (this.networkOrder.length > MAX_NETWORK_REQUESTS) {
          const oldest = this.networkOrder.shift();
          if (oldest) this.networkById.delete(oldest);
        }
      }
      this.networkById.set(id, {
        requestId: id,
        url: (params.request.url ?? "").slice(0, 1000),
        method: params.request.method ?? "GET",
        resourceType: params.type,
        timestamp: Date.now(),
      });
      return;
    }
    if (event.method === "Network.responseReceived" && params?.requestId && params.response) {
      const entry = this.networkById.get(params.requestId);
      if (entry) {
        entry.status = params.response.status;
        entry.statusText = params.response.statusText;
        entry.mimeType = params.response.mimeType;
      }
      return;
    }
    if (event.method === "Network.loadingFailed" && params?.requestId) {
      const entry = this.networkById.get(params.requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = params.errorText ?? "Failed";
      }
    }
  }

  private pushConsole(entry: ConsoleEntry) {
    this.consoleLogs.push(entry);
    while (this.consoleLogs.length > MAX_CONSOLE_LOGS) this.consoleLogs.shift();
  }

  getConsoleLogs(limit = 50, clear = false): ConsoleEntry[] {
    const slice = this.consoleLogs.slice(-Math.min(limit, MAX_CONSOLE_LOGS));
    if (clear) this.consoleLogs = [];
    return slice;
  }

  getNetworkRequests(failedOnly = false, limit = 50): NetworkEntry[] {
    const entries = this.networkOrder
      .map((id) => this.networkById.get(id))
      .filter((e): e is NetworkEntry => Boolean(e))
      .filter((e) => !failedOnly || Boolean(e.failed) || (typeof e.status === "number" && e.status >= 400));
    return entries.slice(-Math.min(limit, 50));
  }

  private receive(chunk: Buffer) {
    this.bytes = Buffer.concat([this.bytes, chunk]);
    if (this.bytes.length > 16 * 1024 * 1024) return this.close();
    let newline: number;
    while ((newline = this.bytes.indexOf(0)) >= 0) {
      const frame = this.bytes.subarray(0, newline).toString("utf8");
      this.bytes = this.bytes.subarray(newline + 1);
      try {
        const data = JSON.parse(frame) as ProtocolResult;
        if (typeof data.id === "number") this.pending.get(data.id)?.(data);
        else {
          if (data.method === "Page.screencastFrame" && data.params?.data && typeof data.params.sessionId === "number") {
            const ackId = data.params.sessionId;
            if (this.tab && !this.closed) {
              void this.send("Page.screencastFrameAck", { sessionId: ackId }, AbortSignal.timeout(2_000), this.tab).catch(() => undefined);
            }
            const meta = data.params.metadata;
            this.lastFrame = {
              data: data.params.data,
              width: meta?.deviceWidth ?? 1440,
              height: meta?.deviceHeight ?? 1000,
            };
            this.emitViewer({ type: "frame", ...this.lastFrame });
          } else if (data.method === "Page.frameNavigated" && data.params?.frame && !data.params.frame.parentId) {
            this.setLocation(data.params.frame.url);
          } else if (data.method === "Page.navigatedWithinDocument" && data.params?.url) {
            this.setLocation(data.params.url);
          }
          this.recordTelemetry(data);
          this.observe?.(data);
        }
        if (data.method === "Page.javascriptDialogOpening" && this.tab && this.active) {
          void this.send("Page.handleJavaScriptDialog", { accept: false }, this.active.signal, this.tab).catch(() => undefined);
        }
      } catch { this.close(); }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.screencastActive = false;
    clearTimeout(this.idle);
    this.active?.abort();
    for (const resolve of this.pending.values()) resolve({ error: { message: "The browser closed." } });
    this.emitViewer({ type: "state", open: false });
    this.viewers.clear();
    this.child.kill();
    this.child.unref();
  }

  async use<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active) throw new Error("The browser for this chat is already working.");
    clearTimeout(this.idle);
    const active = new AbortController();
    this.active = active;
    try { return await run(AbortSignal.any([signal, active.signal, AbortSignal.timeout(22_000)])); }
    finally {
      this.active = undefined;
      if (signal.aborted) this.close();
      if (!this.closed) this.scheduleIdle();
    }
  }

  private async send(method: string, params: unknown, signal: AbortSignal, sessionId?: string): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    if (this.closed) throw new Error("The browser closed.");
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.pending.delete(id);
        reject(signal.reason);
      };
      this.pending.set(id, (message) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", abort);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result ?? {});
      });
      signal.addEventListener("abort", abort, { once: true });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  async page(method: string, params: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.tab) {
      const { targetId } = await this.send("Target.createTarget", { url: "about:blank" }, signal);
      const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true }, signal);
      if (typeof sessionId !== "string") throw new Error("Could not open a browser tab.");
      this.tab = sessionId;
      if (this.downloadDir) {
        await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });
        await this.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: this.downloadDir }, signal, this.tab).catch(() => undefined);
        await this.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: this.downloadDir }, signal).catch(() => undefined);
      } else {
        await this.send("Browser.setDownloadBehavior", { behavior: "deny" }, signal);
      }
      await this.send("Page.enable", {}, signal, this.tab);
      if (this.captureTelemetry) {
        await this.send("Runtime.enable", {}, signal, this.tab).catch(() => undefined);
        await this.send("Log.enable", {}, signal, this.tab).catch(() => undefined);
        await this.send("Network.enable", {}, signal, this.tab).catch(() => undefined);
      }
    }
    return this.send(method, params, signal, this.tab);
  }

  async evaluate<T>(expression: string, signal: AbortSignal): Promise<T> {
    const response = await this.page("Runtime.evaluate", { expression, returnByValue: true }, signal);
    if (response.exceptionDetails) {
      const exception = response.result as { description?: string } | undefined;
      throw new Error(exception?.description?.split("\n")[0] || "The page could not complete the action.");
    }
    return (response.result as { value: T }).value;
  }
}

async function launchBrowser(executable: string, opts: LaunchOptions = {}): Promise<BrowserSession> {
  const profile = opts.profileDir ?? await mkdtemp(join(tmpdir(), "chorux-browser-"));
  if (opts.profileDir) await mkdir(profile, { recursive: true, mode: 0o700 });
  const flags = [
    ...(opts.headed ? [] : ["--headless=new"]),
    "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--disable-sync",
    "--disable-background-timer-throttling", "--window-size=1440,1000", `--user-data-dir=${profile}`,
  ];
  const child = spawn(executable, flags, {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { HOME: homedir(), PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: process.env.LANG },
  });
  return new BrowserSession(child, profile, opts);
}

function matchBrowserProfile(ctx: ToolContext, url: URL, explicitConnector?: string) {
  const profiles = ctx.browserProfiles ?? [];
  if (!profiles.length) return undefined;
  if (explicitConnector) return profiles.find((p) => p.id === explicitConnector);
  const host = url.hostname.toLowerCase();
  return profiles.find((p) => p.domains.some((d) => {
    const clean = d.toLowerCase();
    return host === clean || host.endsWith(`.${clean}`);
  }));
}

async function browserFor(
  sessionId: string,
  cwd: string,
  headed?: boolean,
  profile?: { id: string; label: string; dir: string; access: "read" | "act" },
): Promise<BrowserSession> {
  const key = profile ? `${sessionId}:profile:${profile.id}` : sessionId;
  activeBrowserKeys.set(sessionId, key);
  const existing = browsers.get(key);
  if (existing && !existing.closed) {
    if (headed === undefined || existing.headed === headed) return existing;
    existing.close();
    browsers.delete(key);
  }
  for (const [id, session] of browsers) if (session.closed) browsers.delete(id);
  if (browsers.size >= 5) throw new Error("Five chats have open browsers. Close one before opening a new browser.");
  const executable = await screenshotBrowser();
  if (!executable) throw new Error("Install Chrome, Chromium or Edge to use the browser.");
  try {
    const browser = await launchBrowser(executable, {
      headed: Boolean(headed),
      downloadDir: join(cwd, ".chorux", "tmp", "downloads"),
      captureTelemetry: true,
      profileDir: profile?.dir,
      profileLabel: profile?.label,
      profileAccess: profile?.access,
    });
    browsers.set(key, browser);
    return browser;
  } catch (err) {
    if (profile) {
      throw new Error(`Could not open browser profile for ${profile.label}. Close any open sign-in window first and retry. (${err instanceof Error ? err.message : String(err)})`);
    }
    throw err;
  }
}

export async function probeBrowser(): Promise<"missing" | "launch_failed" | "render_failed" | "ready"> {
  const executable = await screenshotBrowser();
  if (!executable) return "missing";
  let browser: BrowserSession | undefined;
  let rendered = false;
  try {
    browser = await launchBrowser(executable);
    const probe = browser;
    return await probe.use(AbortSignal.timeout(6500), async (signal) => {
      const marker = await probe.evaluate<string>(`(() => {
        document.body.textContent = "Chorux browser check";
        return document.body.textContent;
      })()`, signal);
      if (marker !== "Chorux browser check") return "render_failed";
      rendered = true;
      const { data } = await probe.page("Page.captureScreenshot", {
        format: "png", clip: { x: 0, y: 0, width: 240, height: 80, scale: 1 },
      }, signal);
      return typeof data === "string" && data.startsWith("iVBORw0KGgo") ? "ready" : "render_failed";
    });
  } catch {
    return rendered ? "render_failed" : "launch_failed";
  } finally {
    browser?.close();
  }
}

function httpUrl(value: string): URL {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS URL without credentials in the address.");
  }
  return url;
}

export function readBrowserSmoke(value: unknown) {
  const parsed = smokeSchema.safeParse(value);
  if (!parsed.success) return undefined;
  try {
    const url = httpUrl(parsed.data.url);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search || url.hash) return undefined;
    return { url: url.href, selector: parsed.data.selector };
  } catch { return undefined; }
}

export async function browserSmoke(
  request: z.infer<typeof smokeSchema>, outputDirectory: string, parent: AbortSignal,
): Promise<ToolResult> {
  const spec = readBrowserSmoke(request);
  if (!spec) throw new Error("Use an HTTP localhost URL without query parameters or a fragment for a browser smoke check.");
  const executable = await screenshotBrowser();
  if (!executable) throw new Error("Install Chrome, Chromium or Edge to run a browser smoke check.");
  const errors: string[] = [];
  const browser = await launchBrowser(executable, {
    observe: (event) => {
      if (errors.length >= 20) return;
      if (event.method === "Runtime.exceptionThrown") {
        const name = event.params?.exceptionDetails?.exception?.className;
        errors.push(typeof name === "string" && /^[A-Za-z0-9]{1,40}$/.test(name) ? name : "Uncaught JavaScript exception");
      }
      if (event.method === "Runtime.consoleAPICalled" && event.params?.type === "error") errors.push("console.error");
      if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error" && event.params.entry.source !== "network") errors.push("Browser error");
    },
  });
  try {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
    return await browser.use(signal, async (cancel) => {
      await browser.page("Runtime.enable", {}, cancel);
      await browser.page("Log.enable", {}, cancel);
      const navigation = await browser.page("Page.navigate", { url: spec.url }, cancel);
      if (typeof navigation.errorText === "string") throw new Error("The browser could not open the local page.");
      const expectedOrigin = new URL(spec.url).origin;
      const expression = `(() => {
        if (location.protocol === "about:") return { ready: false };
        if (location.origin !== ${JSON.stringify(expectedOrigin)}) return { otherOrigin: true };
        const element = document.querySelector(${JSON.stringify(spec.selector)});
        const style = element && getComputedStyle(element);
        return {
          ready: document.readyState !== "loading",
          visible: Boolean(element?.getClientRects().length && style?.visibility === "visible" && style.opacity !== "0"),
          element: element?.tagName.toLowerCase(),
          title: document.title.slice(0, 160),
        };
      })()`;
      type DomCheck = { ready?: boolean; otherOrigin?: boolean; visible?: boolean; element?: string; title?: string };
      let dom: DomCheck = {};
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        cancel.throwIfAborted();
        try { dom = await browser.evaluate<DomCheck>(expression, cancel); }
        catch (error) {
          if (!/context|navigat/i.test(String(error))) throw error;
        }
        if (dom.otherOrigin) throw new Error("The local page redirected to another origin.");
        if (dom.ready && dom.visible) break;
        await Bun.sleep(80);
      }
      if (!dom.ready) throw new Error("The local page did not finish loading.");
      const { data } = await browser.page("Page.captureScreenshot", { format: "png" }, cancel);
      if (typeof data !== "string" || !data.startsWith("iVBORw0KGgo") || data.length > 10 * 1024 * 1024) {
        throw new Error("The browser did not produce a usable PNG.");
      }
      const final = await browser.evaluate<DomCheck>(expression, cancel);
      if (!final.ready || final.otherOrigin) throw new Error("The local page changed while capturing its output.");
      const directory = join(outputDirectory, "screenshots");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, `browser-smoke-${randomUUID()}.png`);
      cancel.throwIfAborted();
      await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600, flag: "wx" });
      const passed = Boolean(final.visible && !errors.length);
      const content = JSON.stringify({
        status: passed ? "passed" : "failed", url: spec.url,
        expectedSelector: spec.selector, visible: Boolean(final.visible), pageTitle: final.title,
        element: final.element, consoleErrors: errors,
      }, null, 2);
      return {
        content, isError: !passed, metadata: { browserSmoke: { version: 1, ...spec, passed } },
        attachments: [{ kind: "image", path, mediaType: "image/png", label: "Browser smoke screenshot" }],
      };
    });
  } finally { browser.close(); }
}

const pageGuard = 'if (!/^https?:$/.test(location.protocol)) throw new Error("Open an HTTP or HTTPS page first.");';
const inspectPage = `(() => {
  ${pageGuard}
  const controls = Array.from(document.querySelectorAll("a[href],button,input,textarea,select,[role=button]"))
    .filter(el => el.getClientRects().length).slice(0, 60)
    .map(el => ({
      tag: el.tagName.toLowerCase(), id: el.id || undefined,
      name: el.getAttribute("name") || undefined,
      text: (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || "").trim().slice(0, 140),
      href: el.tagName === "A" && /^https?:/.test(el.href) ? el.href : undefined,
    }));
  return { url: location.href, title: document.title, text: (document.body?.innerText || "").trim().slice(0, 14000), controls };
})()`;

function selected(selector: string, script: string): string {
  return `(() => { ${pageGuard}
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("No element matched the selector.");
    ${script}
  })()`;
}

const SPECIAL_KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

function resolveCdpKey(rawKey: string): { key: string; code: string; keyCode: number; text?: string } {
  const mapped = SPECIAL_KEYS[rawKey.toLowerCase()];
  if (mapped) return mapped;
  if (rawKey === " ") return SPECIAL_KEYS.space;
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(rawKey) ? `Digit${rawKey}` : rawKey;
    return { key: rawKey, code, keyCode: upper.charCodeAt(0), text: rawKey };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}

export function getSessionBrowser(sessionId: string): BrowserSession | undefined {
  const activeKey = activeBrowserKeys.get(sessionId) ?? sessionId;
  const current = browsers.get(activeKey);
  return current && !current.closed ? current : undefined;
}

export function getSessionBrowserState(sessionId: string): BrowserLiveState | undefined {
  const browser = getSessionBrowser(sessionId);
  return browser ? browser.getState() : undefined;
}

export async function openSessionBrowser(
  sessionId: string,
  cwd: string,
  rawUrl: string,
  opts?: { browserProfiles?: BrowserVaultProfile[]; emit?: (event: ChoruxEvent) => void },
): Promise<BrowserLiveState> {
  const target = httpUrl(rawUrl);
  const profiles = opts?.browserProfiles ?? [];
  const host = target.hostname.toLowerCase();
  const profile = profiles.find((p) => p.domains.some((d) => {
    const clean = d.toLowerCase();
    return host === clean || host.endsWith(`.${clean}`);
  }));
  const browser = await browserFor(sessionId, cwd, undefined, profile);
  await browser.dispatchInput({ type: "navigate", url: target.href });
  const state = browser.getState();
  opts?.emit?.({ type: "browser.state", sessionId, ...state });
  return state;
}

export function closeBrowsers(sessionId?: string) {
  if (sessionId) {
    for (const [key, browser] of [...browsers.entries()]) {
      if (key === sessionId || key.startsWith(`${sessionId}:`)) {
        browser.close();
        browsers.delete(key);
      }
    }
    activeBrowserKeys.delete(sessionId);
    return;
  }
  for (const browser of browsers.values()) browser.close();
  browsers.clear();
  activeBrowserKeys.clear();
}

const INTERACTIVE_ACTIONS = new Set(["click", "fill", "press_key", "select", "hover"]);

export const BrowserTool: ToolDefinition<typeof inputSchema> = {
  name: "Browser",
  description: "Use a browser in this chat to open HTTP pages (headless or headed), inspect links and controls, click, fill, scroll, hover, select, press_key, wait_for, read console_logs and network_requests, extract data with CSS selectors, or capture screenshots. When you open a page or pause for the user to log in, Chorux streams the live browser tab inside the right Canvas panel so the user can view or sign in directly.",
  schema: inputSchema,
  risk: "read-only",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action && INTERACTIVE_ACTIONS.has(action) ? "destructive-exec" : "read-only";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    if (input.action === "smoke") return browserSmoke(input, ctx.attachmentsDir ?? ctx.tmpDir, ctx.signal);
    if (input.action === "close") {
      closeBrowsers(ctx.sessionId);
      ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, open: false });
      return { content: "Browser closed." };
    }
    if (ctx.planMode.active && INTERACTIVE_ACTIONS.has(input.action)) {
      throw new Error("Browser interaction is unavailable in read-only plan mode.");
    }
    const url = input.action === "open" ? httpUrl(input.url) : undefined;
    const matchedProfile = url ? matchBrowserProfile(ctx, url, input.action === "open" ? input.connector : undefined) : undefined;
    const activeKey = activeBrowserKeys.get(ctx.sessionId) ?? ctx.sessionId;
    const browser = url
      ? await browserFor(ctx.sessionId, ctx.cwd, input.action === "open" ? input.headed : undefined, matchedProfile)
      : browsers.get(activeKey);
    if (!browser || browser.closed) throw new Error("Open a page with Browser first.");
    if (browser.profileAccess === "read" && (input.action === "fill" || input.action === "press_key" || input.action === "select")) {
      throw new Error(
        `Connector "${browser.profileLabel ?? "browser profile"}" is in Read-only mode. Switch it to "Read & Act" in Accounts to type, select, or submit actions.`,
      );
    }
    return browser.use(ctx.signal, async (signal) => {
      const syncBrowserState = async () => {
        const meta = await browser.evaluate<{ url?: string; title?: string }>(
          '({ url: location.protocol.startsWith("http") ? location.href : undefined, title: document.title })',
          signal,
        ).catch(() => undefined);
        browser.setLocation(meta?.url, meta?.title);
        ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...browser.getState() });
      };
      if (url) {
        browser.setLocation(url.href);
        ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...browser.getState() });
        const { errorText } = await browser.page("Page.navigate", { url: url.href }, signal);
        if (typeof errorText === "string") throw new Error(errorText);
      }
      if (input.action === "console_logs") {
        const logs = browser.getConsoleLogs(input.limit ?? 50, Boolean(input.clear));
        const currentUrl = await browser.evaluate<string>("location.href", signal).catch(() => undefined);
        return { content: JSON.stringify({ url: currentUrl, count: logs.length, logs }, null, 2) };
      }
      if (input.action === "network_requests") {
        const requests = browser.getNetworkRequests(Boolean(input.failedOnly), input.limit ?? 50);
        const currentUrl = await browser.evaluate<string>("location.href", signal).catch(() => undefined);
        return { content: JSON.stringify({ url: currentUrl, count: requests.length, requests }, null, 2) };
      }
      if (input.action === "extract") {
        const data = await browser.evaluate(`(() => { ${pageGuard}
          return { url: location.href, items: Array.from(document.querySelectorAll(${JSON.stringify(input.selector)}))
            .slice(0, ${input.limit ?? 20}).map(el => ({
              text: (el.innerText || el.textContent || "").trim().slice(0, 1000),
              href: /^https?:/.test(el.href || "") ? el.href : undefined,
            })) };
        })()`, signal);
        return { content: JSON.stringify(data, null, 2) };
      }
      if (input.action === "click") {
        await browser.evaluate(selected(input.selector, 'if (!el.getClientRects().length || el.disabled) throw new Error("Element is unavailable."); el.scrollIntoView({block:"center"}); if (typeof el.focus === "function") el.focus(); el.click(); return true;'), signal);
      }
      if (input.action === "fill") {
        await browser.evaluate(selected(input.selector, `const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          if ((! (el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) || el.disabled || el.readOnly || ["file","password","hidden"].includes(el.type)) throw new Error("Element is not an editable text field.");
          el.focus(); Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, ${JSON.stringify(input.text)});
          el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true;`), signal);
      }
      if (input.action === "scroll") {
        const x = input.x ?? 0;
        const y = input.y ?? 0;
        if (input.selector) {
          await browser.evaluate(selected(input.selector, `
            if (${x !== 0 || y !== 0}) { el.scrollBy(${x}, ${y}); }
            else { el.scrollIntoView({ block: "center", inline: "center" }); }
            return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
          `), signal);
        } else {
          await browser.evaluate(`(() => { ${pageGuard} window.scrollBy(${x}, ${y}); return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) }; })()`, signal);
        }
      }
      if (input.action === "hover") {
        const point = await browser.evaluate<{ x: number; y: number }>(selected(input.selector, `
          if (!el.getClientRects().length) throw new Error("Element is not visible.");
          el.scrollIntoView({ block: "center", inline: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        `), signal);
        await browser.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, signal);
        await Bun.sleep(100);
      }
      if (input.action === "select") {
        await browser.evaluate(selected(input.selector, `
          if (!(el instanceof HTMLSelectElement) || el.disabled) throw new Error("Element is not an enabled select control.");
          const want = ${JSON.stringify(input.value)};
          const opt = Array.from(el.options).find(o => o.value === want)
            || Array.from(el.options).find(o => (o.textContent || "").trim() === want);
          if (!opt) throw new Error("No option matched value: " + want);
          el.focus();
          el.value = opt.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        `), signal);
      }
      if (input.action === "press_key") {
        await browser.evaluate(`(() => { ${pageGuard} return true; })()`, signal);
        const k = resolveCdpKey(input.key);
        await browser.page("Input.dispatchKeyEvent", {
          type: k.text ? "keyDown" : "rawKeyDown",
          key: k.key,
          code: k.code,
          windowsVirtualKeyCode: k.keyCode,
          nativeVirtualKeyCode: k.keyCode,
          ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}),
        }, signal);
        await browser.page("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: k.key,
          code: k.code,
          windowsVirtualKeyCode: k.keyCode,
          nativeVirtualKeyCode: k.keyCode,
        }, signal);
      }
      if (input.action === "wait_for") {
        if (!input.selector && !input.text) {
          throw new Error("Provide a selector or text to wait for.");
        }
        const timeoutMs = Math.min(input.timeoutMs ?? 5000, 20_000);
        const deadline = performance.now() + timeoutMs;
        let matched = false;
        while (performance.now() < deadline) {
          signal.throwIfAborted();
          try {
            matched = await browser.evaluate<boolean>(`(() => {
              ${pageGuard}
              const selOk = ${input.selector ? `Boolean(document.querySelector(${JSON.stringify(input.selector)})?.getClientRects().length)` : "true"};
              const txtOk = ${input.text ? `(document.body?.innerText || "").includes(${JSON.stringify(input.text)})` : "true"};
              return selOk && txtOk;
            })()`, signal);
            if (matched) break;
          } catch (error) {
            if (!/context|navigat/i.test(String(error))) throw error;
          }
          await Bun.sleep(80);
        }
        if (!matched) {
          throw new Error(`Timed out waiting for ${input.selector ? `selector "${input.selector}"` : `text "${input.text}"`} after ${timeoutMs}ms.`);
        }
      }
      if (input.action === "screenshot") {
        await browser.evaluate(`(() => { ${pageGuard} return true; })()`, signal);
        const { data } = await browser.page("Page.captureScreenshot", { format: "png" }, signal);
        if (typeof data !== "string" || data.length > 10 * 1024 * 1024) throw new Error("The screenshot is too large.");
        const directory = join(ctx.attachmentsDir ?? ctx.tmpDir, "screenshots");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, `browser-${randomUUID()}.png`);
        await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
        await syncBrowserState();
        return { content: "Captured the current browser tab.", attachments: [{ kind: "image", path, mediaType: "image/png", label: "Browser tab" }] };
      }
      // Wait briefly for a new document after navigation or a click.
      for (let attempt = 0; attempt < 25; attempt++) {
        signal.throwIfAborted();
        try {
          if (await browser.evaluate('location.protocol !== "about:" && document.readyState !== "loading"', signal)) break;
        } catch (error) {
          if (attempt === 24) throw error;
        }
        await Bun.sleep(100);
      }
      await syncBrowserState();
      return { content: JSON.stringify(await browser.evaluate(inspectPage, signal), null, 2) };
    });
  },
};
