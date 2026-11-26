import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { ToolResult } from "@chorux/core";
import type { ToolDefinition } from "./index";
import { screenshotBrowser } from "./screenshots";

const smokeSchema = z.object({ url: z.url().max(2048), selector: z.string().trim().min(1).max(400) });
const inputSchema = z.discriminatedUnion("action", [
  smokeSchema.extend({ action: z.literal("smoke") }),
  z.object({ action: z.literal("open"), url: z.url().max(4096) }),
  z.object({ action: z.literal("inspect") }),
  z.object({ action: z.literal("extract"), selector: z.string().min(1).max(400), limit: z.number().int().min(1).max(100).optional() }),
  z.object({ action: z.literal("click"), selector: z.string().min(1).max(400) }),
  z.object({ action: z.literal("fill"), selector: z.string().min(1).max(400), text: z.string().max(4000) }),
  z.object({ action: z.literal("screenshot") }),
  z.object({ action: z.literal("close") }),
]);

interface ProtocolResult {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message: string };
  method?: string;
  params?: { type?: string; entry?: { level?: string; source?: string }; exceptionDetails?: { exception?: { className?: string } } };
  sessionId?: string;
}
type Pending = (message: ProtocolResult) => void;
const browsers = new Map<string, BrowserSession>();

class BrowserSession {
  private counter = 0;
  private pending = new Map<number, Pending>();
  private readonly input: Writable;
  private readonly output: Readable;
  private bytes = Buffer.alloc(0);
  private tab?: string;
  private idle?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  closed = false;

  constructor(private readonly child: ChildProcess, profile: string, private readonly observe?: (event: ProtocolResult) => void) {
    this.input = child.stdio[3] as Writable;
    this.output = child.stdio[4] as Readable;
    this.output.on("data", (chunk: Buffer) => this.receive(chunk));
    this.output.on("error", () => this.close());
    this.input.on("error", () => this.close());
    child.once("error", () => this.close());
    child.once("close", () => {
      this.close();
      void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    });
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
        else this.observe?.(data);
        if (data.method === "Page.javascriptDialogOpening" && this.tab && this.active) {
          void this.send("Page.handleJavaScriptDialog", { accept: false }, this.active.signal, this.tab).catch(() => undefined);
        }
      } catch { this.close(); }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    this.active?.abort();
    for (const resolve of this.pending.values()) resolve({ error: { message: "The browser closed." } });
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
      if (!this.closed) {
        this.idle = setTimeout(() => this.close(), 3 * 60_000);
        this.idle.unref?.();
      }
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
      await this.send("Browser.setDownloadBehavior", { behavior: "deny" }, signal);
      await this.send("Page.enable", {}, signal, this.tab);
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

async function launchBrowser(executable: string, observe?: (event: ProtocolResult) => void): Promise<BrowserSession> {
  const profile = await mkdtemp(join(tmpdir(), "chorux-browser-"));
  const child = spawn(executable, [
    "--headless", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--disable-sync",
    "--disable-background-timer-throttling", "--window-size=1440,1000", `--user-data-dir=${profile}`,
  ], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { HOME: homedir(), PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: process.env.LANG },
  });
  return new BrowserSession(child, profile, observe);
}

async function browserFor(sessionId: string): Promise<BrowserSession> {
  const existing = browsers.get(sessionId);
  if (existing && !existing.closed) return existing;
  for (const [id, session] of browsers) if (session.closed) browsers.delete(id);
  if (browsers.size >= 5) throw new Error("Five chats have open browsers. Close one before opening a new browser.");
  const executable = await screenshotBrowser();
  if (!executable) throw new Error("Install Chrome, Chromium or Edge to use the browser.");
  const browser = await launchBrowser(executable);
  browsers.set(sessionId, browser);
  return browser;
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
  const browser = await launchBrowser(executable, (event) => {
    if (errors.length >= 20) return;
    if (event.method === "Runtime.exceptionThrown") {
      const name = event.params?.exceptionDetails?.exception?.className;
      errors.push(typeof name === "string" && /^[A-Za-z0-9]{1,40}$/.test(name) ? name : "Uncaught JavaScript exception");
    }
    if (event.method === "Runtime.consoleAPICalled" && event.params?.type === "error") errors.push("console.error");
    if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error" && event.params.entry.source !== "network") errors.push("Browser error");
  });
  try {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(8000)]);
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

export function closeBrowsers(sessionId?: string) {
  if (sessionId) {
    browsers.get(sessionId)?.close();
    browsers.delete(sessionId);
    return;
  }
  for (const browser of browsers.values()) browser.close();
  browsers.clear();
}

export const BrowserTool: ToolDefinition<typeof inputSchema> = {
  name: "Browser",
  description: "Use a browser in this chat to open HTTP pages, inspect links and controls, click, fill, extract data with CSS selectors, or capture the current page. Use smoke with a local URL and an expected CSS selector to collect a DOM result, console errors, and screenshot in a clean browser.",
  schema: inputSchema,
  risk: "read-only",
  riskFor(input) {
    const action = (input as { action?: unknown } | null)?.action;
    return action === "click" || action === "fill" ? "destructive-exec" : "read-only";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    if (input.action === "smoke") return browserSmoke(input, ctx.attachmentsDir ?? ctx.tmpDir, ctx.signal);
    if (input.action === "close") {
      closeBrowsers(ctx.sessionId);
      return { content: "Browser closed." };
    }
    if (ctx.planMode.active && (input.action === "click" || input.action === "fill")) throw new Error("Browser interaction is unavailable in read-only plan mode.");
    const url = input.action === "open" ? httpUrl(input.url) : undefined;
    const browser = url ? await browserFor(ctx.sessionId) : browsers.get(ctx.sessionId);
    if (!browser || browser.closed) throw new Error("Open a page with Browser first.");
    return browser.use(ctx.signal, async (signal) => {
      if (url) {
        const { errorText } = await browser.page("Page.navigate", { url: url.href }, signal);
        if (typeof errorText === "string") throw new Error(errorText);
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
        await browser.evaluate(selected(input.selector, 'if (!el.getClientRects().length || el.disabled) throw new Error("Element is unavailable."); el.scrollIntoView({block:"center"}); el.click(); return true;'), signal);
      }
      if (input.action === "fill") {
        await browser.evaluate(selected(input.selector, `const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          if ((! (el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) || el.disabled || el.readOnly || ["file","password","hidden"].includes(el.type)) throw new Error("Element is not an editable text field.");
          el.focus(); Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, ${JSON.stringify(input.text)});
          el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true;`), signal);
      }
      if (input.action === "screenshot") {
        await browser.evaluate(`(() => { ${pageGuard} return true; })()`, signal);
        const { data } = await browser.page("Page.captureScreenshot", { format: "png" }, signal);
        if (typeof data !== "string" || data.length > 10 * 1024 * 1024) throw new Error("The screenshot is too large.");
        const directory = join(ctx.attachmentsDir ?? ctx.tmpDir, "screenshots");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, `browser-${randomUUID()}.png`);
        await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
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
      return { content: JSON.stringify(await browser.evaluate(inspectPage, signal), null, 2) };
    });
  },
};
