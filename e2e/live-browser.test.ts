import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeBrowsers, getSessionBrowser, openSessionBrowser } from "../packages/tools/src/browser";

const REPO = resolve(import.meta.dir, "..");
const PORT = 5350 + Math.floor(Math.random() * 150);
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let workspace = "";
let server: ReturnType<typeof Bun.spawn> | null = null;
let site: ReturnType<typeof Bun.serve> | null = null;
let serverLog = "";
let pointerClicks = 0;
let pointerDoubleClicks = 0;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${text.slice(0, 600)}`);
  return body as T;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-e2e-browser-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-e2e-browser-work-"));
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/login") {
        return new Response(
          `<!doctype html><html><head><title>Demo Sign In</title></head><body>
            <h1>Sign in required</h1>
            <input id="user" type="text" autofocus placeholder="Username" />
            <button id="go" onclick="document.cookie='auth=ok; path=/'; location.href='/home';">Log in</button>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (url.pathname === "/pointer") {
        return new Response(`<!doctype html><title>Pointer fixture</title>
          <button style="position:fixed;right:20px;bottom:15px;width:32px;height:20px"
            onclick="fetch('/pointer-click')" ondblclick="fetch('/pointer-double')">OK</button>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.pathname === "/pointer-click") pointerClicks++;
      if (url.pathname === "/pointer-double") pointerDoubleClicks++;
      if (url.pathname === "/home") {
        const cookie = req.headers.get("cookie") ?? "";
        return new Response(
          `<!doctype html><html><head><title>${cookie.includes("auth=ok") ? "Authenticated Feed" : "Logged Out"}</title></head>
          <body><h1>${cookie.includes("auth=ok") ? "Welcome authenticated user" : "Please log in"}</h1></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("ok");
    },
  });

  server = Bun.spawn(["bun", "apps/server/src/index.ts"], {
    cwd: REPO,
    env: {
      ...process.env,
      CHORUX_MOCK: "1",
      CHORUX_PORT: String(PORT),
      CHORUX_DATA_DIR: dataDir,
      CHORUX_CWD: workspace,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const collect = async (stream: ReadableStream<Uint8Array> | undefined) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        serverLog += decoder.decode(value, { stream: true });
      }
    } catch { /* killed */ }
  };
  void collect(server.stdout as ReadableStream<Uint8Array>);
  void collect(server.stderr as ReadableStream<Uint8Array>);

  const started = Date.now();
  while (Date.now() - started < 25_000) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not start. Log:\n${serverLog}`);
}, 40_000);

afterAll(async () => {
  site?.stop(true);
  server?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));
  try { server?.kill("SIGKILL"); } catch { /* noop */ }
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("Live Built-in Canvas Browser E2E", () => {
  test("opens a page, streams live JPEG screencast frames, accepts user click/text sign-in, snaps PNG, and closes cleanly", async () => {
    const created = await api<{ id: string }>("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workspace, title: "Browser sign-in flow" }),
    });
    const loginUrl = `http://127.0.0.1:${site!.port}/login`;

    // 1. Open login page in built-in Chrome session
    const opened = await api<{ state: { open: boolean; url?: string } }>(`/api/sessions/${created.id}/browser/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: loginUrl }),
    });
    expect(opened.state.open).toBe(true);
    expect(opened.state.url).toBe(loginUrl);

    // 2. Subscribe to /browser/stream and verify live state + JPEG screencast frame arrive
    const abort = new AbortController();
    const streamRes = await fetch(`${BASE}/api/sessions/${created.id}/browser/stream`, { signal: abort.signal });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let seenState = false;
    let seenFrame = false;
    let buf = "";
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && (!seenState || !seenFrame)) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = JSON.parse(line.slice(5).trim()) as { type: string; data?: string; open?: boolean };
        if (payload.type === "state" && payload.open) seenState = true;
        if (payload.type === "frame" && typeof payload.data === "string" && payload.data.length > 100) seenFrame = true;
      }
    }
    abort.abort();
    expect(seenState).toBe(true);
    expect(seenFrame).toBe(true);

    // 3. Dispatch user mouse/text input to sign in directly via Canvas bridge
    await api(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "text", text: "alice" }),
    });
    // Click login button (rendered below h1 + input near top-left; trigger navigate/click via reload check after button press or Tab+Enter)
    await api(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "key", eventType: "keyDown", key: "Tab" }),
    });
    await api(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "key", eventType: "keyDown", key: "Enter" }),
    });
    await api(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "key", eventType: "keyUp", key: "Enter" }),
    });
    await new Promise((r) => setTimeout(r, 400));

    // Verify detail reports active browser on /home (authenticated!)
    const detail = await api<{ browser?: { open: boolean; url?: string; title?: string } }>(`/api/sessions/${created.id}?view=recent`);
    expect(detail.browser?.open).toBe(true);
    expect(detail.browser?.url).toBe(`http://127.0.0.1:${site!.port}/home`);

    // 4. Multi-tab input & cached JPEG thumbnail route + PNG snap
    const tab2Res = await api<{ ok: boolean; state: { open: boolean; tabs?: Array<{ tabId: string }> } }>(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tab_new", url: loginUrl, label: "second" }),
    });
    expect(tab2Res.ok).toBe(true);
    expect(tab2Res.state.tabs?.length).toBe(2);

    const thumbRes = await fetch(`${BASE}/api/sessions/${created.id}/browser/thumb`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");
    expect((await thumbRes.arrayBuffer()).byteLength).toBeGreaterThan(200);

    await api(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tab_close", tabId: "t2" }),
    });

    // 5. Snap screenshot -> served cleanly by /api/attachment
    const snap = await api<{ ok: boolean; screenshotPath?: string }>(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "snap" }),
    });
    expect(snap.ok).toBe(true);
    expect(snap.screenshotPath).toBeTruthy();
    const imgRes = await fetch(`${BASE}/api/attachment?path=${encodeURIComponent(snap.screenshotPath!)}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");

    // 5. Close cleanly
    const closed = await api<{ ok: boolean; state: { open: boolean } }>(`/api/sessions/${created.id}/browser/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "close" }),
    });
    expect(closed.state.open).toBe(false);
  }, 25_000);

  test("clicks a small control near the bottom of the real Bots browser in both layouts", async () => {
    const created = await api<{ bot: { id: string } }>("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Pointer Preview", role: "analyst", capabilities: ["web"] }),
    });
    const { sessionId } = await api<{ sessionId: string }>(`/api/bots/${created.bot.id}/session`, { method: "POST" });
    await api(`/api/sessions/${sessionId}/browser/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: new URL("/pointer", site!.url).href }),
    });

    const viewerId = "bots-pointer-test-viewer";
    const signal = AbortSignal.timeout(20_000);
    try {
      await openSessionBrowser(viewerId, workspace, BASE);
      const viewer = getSessionBrowser(viewerId)!;
      async function evaluate<T>(expression: string): Promise<T | undefined> {
        const { result } = await viewer.page("Runtime.evaluate", { expression, returnByValue: true }, signal);
        return (result as { value?: T }).value;
      }
      async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
        const deadline = Date.now() + 6_000;
        while (Date.now() < deadline) {
          const value = await check();
          if (value !== undefined) return value;
          await Bun.sleep(50);
        }
        throw new Error(`Timed out waiting for ${label}.`);
      }
      async function clickElement(selector: string) {
        const query = JSON.stringify(selector);
        await waitFor(() => evaluate(`document.querySelector(${query}) ? true : undefined`), selector);
        await evaluate(`document.querySelector(${query}).click()`);
      }
      async function clickFrame(selector: string, count = 1) {
        const query = JSON.stringify(selector);
        const point = await waitFor(() => evaluate<{ x: number; y: number; ratio: number; imageRatio: number }>(`(() => {
          const img = document.querySelector(${query});
          if (!img?.naturalWidth) return;
          const rect = img.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          return {
            x: rect.right - rect.width * 36 / img.naturalWidth,
            y: rect.bottom - rect.height * 25 / img.naturalHeight,
            ratio: rect.width / rect.height,
            imageRatio: img.naturalWidth / img.naturalHeight,
          };
        })()`), selector);
        expect(point.ratio).toBeCloseTo(point.imageRatio, 2);
        for (let clickCount = 1; clickCount <= count; clickCount++) {
          const coords = { x: point.x, y: point.y, button: "left", clickCount };
          await viewer.page("Input.dispatchMouseEvent", { type: "mousePressed", ...coords }, signal);
          await viewer.page("Input.dispatchMouseEvent", { type: "mouseReleased", ...coords }, signal);
        }
      }

      await clickElement('button[aria-label="Choose Dot or Bots mode"]');
      await clickElement('button[role="menuitemradio"]:last-of-type');
      await clickElement('[aria-label="Open Pointer Preview"]');
      await clickElement('button[aria-label="Live browser"]');
      await clickFrame(".bot-inspector .live-browser-canvas-wrap img");
      await waitFor(() => pointerClicks === 1 ? true : undefined, "click from the bot inspector");
      await clickElement('.bot-inspector button[aria-label="Expand browser"]');
      await clickFrame(".bot-browser-modal .live-browser-canvas-wrap img", 2);
      await waitFor(() => pointerClicks === 3 && pointerDoubleClicks === 1 ? true : undefined, "double-click from the expanded browser");
    } finally {
      closeBrowsers(viewerId);
    }
  }, 25_000);
});
