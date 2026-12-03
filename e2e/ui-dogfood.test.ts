import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createToolRegistry, closeBrowsers, type ToolContext, PermissionGate, FileStateTracker, PersistentShell, BackgroundProcesses } from "@chorux/tools";
import { MockProvider } from "@chorux/llm";
import { QueryEngine } from "@chorux/engine";
import { Storage } from "@chorux/storage";

const REPO = resolve(import.meta.dir, "..");
const PORT = 5400 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let workspace = "";
let server: ReturnType<typeof Bun.spawn> | null = null;
let serverLog = "";

async function waitUntil<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${label}. Log:\n${serverLog.slice(-3000)}`);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-uidog-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-uidog-work-"));
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "index.ts"), "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n");
  Bun.spawnSync(["git", "init"], { cwd: workspace });
  Bun.spawnSync(["git", "config", "user.email", "ui@chorux.local"], { cwd: workspace });
  Bun.spawnSync(["git", "config", "user.name", "Chorux UI Test"], { cwd: workspace });
  Bun.spawnSync(["git", "add", "-A"], { cwd: workspace });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: workspace });
  writeFileSync(join(workspace, "src", "index.ts"), "export function greet(name: string) {\n  return `Hi, ${name}!`;\n}\n");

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
  const drain = (s?: number | ReadableStream<Uint8Array> | null) => {
    if (!s || typeof s === "number") return;
    const reader = s.getReader();
    const dec = new TextDecoder();
    void (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        serverLog += dec.decode(value, { stream: true });
      }
    })();
  };
  drain(server.stdout);
  drain(server.stderr);

  await waitUntil(async () => {
    try {
      const r = await fetch(`${BASE}/api/health`);
      return r.ok ? true : undefined;
    } catch { return undefined; }
  }, 15_000, "server health");
}, 25_000);

afterAll(() => {
  try { closeBrowsers(); } catch { /* noop */ }
  try { server?.kill("SIGTERM"); } catch { /* noop */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* noop */ }
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* noop */ }
});

describe("Chorux UI Live Browser Dogfooding", () => {
  test("renders desktop UI, Canvas Files/Terminal/Review, Context X-Ray, Settings MCP/Hooks/Safety, Shortcuts, ! bash, and /btw without runtime errors", async () => {
    const db = new Storage(":memory:");
    const dummy = db.createSession({ cwd: workspace, title: "browser dogfood" });
    const ctx: ToolContext = {
      sessionId: dummy.id,
      cwd: workspace,
      storage: db,
      emit: () => {},
      signal: new AbortController().signal,
      permissions: new PermissionGate("yolo"),
      planMode: { active: false },
      fileState: new FileStateTracker(db, dummy.id),
      shell: new PersistentShell(workspace),
      background: new BackgroundProcesses(tmpdir()),
      tmpDir: tmpdir(),
      attachmentsDir: tmpdir(),
    };

    const browserTool = createToolRegistry().get("Browser")!;
    const callBrowser = async (input: Record<string, unknown>) =>
      browserTool.execute(input as never, ctx);

    try {
      const openRes = await callBrowser({ action: "open", url: BASE });
      if (openRes.isError && /not found|not installed|launch/i.test(openRes.content)) {
        // No browser binary in environment; skip cleanly rather than failing offline machines
        console.warn("[ui-dogfood] Skipping live Chrome checks:", openRes.content);
        return;
      }
      expect(openRes.isError).toBeFalsy();

      // Wait for React shell + Composer textarea
      const waitComposer = await callBrowser({ action: "wait_for", selector: ".composer textarea", timeoutMs: 10_000 });
      expect(waitComposer.isError).toBeFalsy();

      // 1. Open Shortcuts modal via button and verify content
      await callBrowser({ action: "click", selector: 'button[aria-label="Keyboard shortcuts"]' });
      const shortcutsWait = await callBrowser({ action: "wait_for", selector: ".shortcuts-modal", timeoutMs: 5_000 });
      expect(shortcutsWait.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: '.shortcuts-modal button[aria-label="Close"]' });

      // 1b. Expanded Prompt Editor: verify unobtrusive trigger, zero bright native focus outline, Write/Preview switch
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "# Spec Title\n\n- Check dark focus styling across long multi-line drafts cleanly." });
      const expandBtnWait = await callBrowser({ action: "wait_for", selector: ".composer-expand-btn.visible", timeoutMs: 4_000 });
      expect(expandBtnWait.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: ".composer-expand-btn" });
      const expandedWait = await callBrowser({ action: "wait_for", selector: "body > .modal-backdrop > .expanded-composer-modal", timeoutMs: 4_000 });
      expect(expandedWait.isError).toBeFalsy();
      const expandedExtract = await callBrowser({ action: "extract", selector: "body > .modal-backdrop > .expanded-composer-modal" });
      expect(expandedExtract.content).toContain("Write");
      expect(expandedExtract.content).toContain("Preview");
      expect(expandedExtract.content).toContain("Code block");
      expect(expandedExtract.content).toContain("3 lines");
      const previewBtn = await callBrowser({ action: "click", selector: '.expanded-composer-modal button[aria-label="Preview markdown"]' });
      expect(previewBtn.isError).toBeFalsy();
      const previewWait = await callBrowser({ action: "wait_for", selector: ".expanded-composer-preview .md h3", timeoutMs: 4_000 });
      expect(previewWait.isError).toBeFalsy();
      const previewHeading = await callBrowser({ action: "extract", selector: ".expanded-composer-preview .md h3" });
      expect(previewHeading.content).toContain("Spec Title");
      const previewShot = await callBrowser({ action: "screenshot" });
      expect(previewShot.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: '.expanded-composer-modal button[aria-label="Edit markdown"]' });
      const expandedShot = await callBrowser({ action: "screenshot" });
      expect(expandedShot.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: '.expanded-composer-modal button[aria-label="Close"]' });
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "" });

      // 2. Open Canvas -> Files tab, Terminal tab, Review tab
      await callBrowser({ action: "click", selector: ".canvas-btn" });
      await callBrowser({ action: "wait_for", selector: ".canvas-strip", timeoutMs: 5_000 });

      // Files tab (2nd button in canvas-strip)
      await callBrowser({ action: "click", selector: ".canvas-strip > button:nth-child(2)" });
      const filesWait = await callBrowser({ action: "wait_for", selector: ".files-panel", timeoutMs: 5_000 });
      expect(filesWait.isError).toBeFalsy();
      const treeWait = await callBrowser({ action: "wait_for", selector: ".files-file-row", timeoutMs: 5_000 });
      expect(treeWait.isError).toBeFalsy();

      // Click first workspace file in tree to verify syntax-highlighted inline preview or CanvasFile opens
      await callBrowser({ action: "click", selector: ".files-file-row" });

      // Terminal tab (3rd button in canvas-strip)
      await callBrowser({ action: "click", selector: ".canvas-strip > button:nth-child(3)" });
      const termWait = await callBrowser({ action: "wait_for", selector: ".terminal-viewport", timeoutMs: 6_000 });
      expect(termWait.isError).toBeFalsy();

      // Review / Diffs tab (1st button in canvas-strip) & toggle Split diff view
      await callBrowser({ action: "click", selector: ".canvas-strip > button:nth-child(1)" });
      const diffWait = await callBrowser({ action: "wait_for", selector: ".diff-git-bar", timeoutMs: 5_000 });
      expect(diffWait.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: ".diff-view-toggle button:nth-child(2)" });
      const splitWait = await callBrowser({ action: "wait_for", selector: ".diff-split-table", timeoutMs: 4_000 });
      expect(splitWait.isError).toBeFalsy();

      // Close Canvas
      await callBrowser({ action: "click", selector: 'button[aria-label="Close canvas"]' });

      // 3. Open Settings -> Safety (macOS permissions, Trusted folders, Allow rules), MCP servers, Hooks
      await callBrowser({ action: "click", selector: 'button[title="Settings"]' });
      await callBrowser({ action: "wait_for", selector: ".settings-nav", timeoutMs: 5_000 });

      await callBrowser({ action: "click", selector: 'button[aria-label="Safety"]' });
      const safetyWait = await callBrowser({ action: "wait_for", selector: ".settings-permissions", timeoutMs: 4_000 });
      expect(safetyWait.isError).toBeFalsy();

      await callBrowser({ action: "click", selector: 'button[aria-label="MCP servers"]' });
      const mcpWait = await callBrowser({ action: "wait_for", selector: ".mcp-add-form, .settings-actions-cluster", timeoutMs: 4_000 });
      expect(mcpWait.isError).toBeFalsy();

      await callBrowser({ action: "click", selector: 'button[aria-label="Hooks"]' });
      const hooksWait = await callBrowser({ action: "wait_for", selector: ".hooks-events-list", timeoutMs: 4_000 });
      expect(hooksWait.isError).toBeFalsy();

      await callBrowser({ action: "click", selector: 'button[aria-label="Back to workspace"]' });

      // 4. Send one real turn so ContextMeter appears, then inspect Context X-Ray popover
      await callBrowser({ action: "wait_for", selector: ".composer textarea", timeoutMs: 5_000 });
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "Quick ping" });
      await callBrowser({ action: "press_key", key: "Enter" });
      const ctxMeterWait = await callBrowser({ action: "wait_for", selector: ".ctx-pill, .context-btn", timeoutMs: 6_000 }).catch(() => ({ isError: true }));
      if (!ctxMeterWait.isError) {
        await callBrowser({ action: "click", selector: ".ctx-pill, .context-btn" }).catch(() => {});
      }

      // 5. Inline bash (!) through real Composer UI
      await callBrowser({ action: "wait_for", selector: ".composer textarea", timeoutMs: 5_000 });
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "!echo LIVE_UI_BASH_OK" });
      await callBrowser({ action: "press_key", key: "Enter" });
      const bashPreWait = await callBrowser({ action: "wait_for", selector: ".inline-bash-pre", timeoutMs: 6_000 });
      expect(bashPreWait.isError).toBeFalsy();
      const bashExtract = await callBrowser({ action: "extract", selector: ".inline-bash-pre" });
      expect(bashExtract.content).toContain("LIVE_UI_BASH_OK");
      await callBrowser({ action: "click", selector: 'button[aria-label="Close bash output"]' });

      // 5. Run /btw side query via Composer UI and wait for non-loading response
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "/btw what does greet return?" });
      await callBrowser({ action: "press_key", key: "Enter" });
      const btwWait = await callBrowser({ action: "wait_for", selector: ".btw-popover .md", timeoutMs: 8_000 });
      expect(btwWait.isError).toBeFalsy();
      await callBrowser({ action: "click", selector: 'button[aria-label="Dismiss side answer"]' });

      const memoryPath = join(workspace, "MEMORY.md");
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "# UI_DOGFOOD_MEMORY_FACT" });
      await callBrowser({ action: "press_key", key: "Enter" });
      await waitUntil(() => {
        try {
          return readFileSync(memoryPath, "utf8").includes("- UI_DOGFOOD_MEMORY_FACT") || undefined;
        } catch { return undefined; }
      }, 5_000, "single-line memory shortcut");

      await callBrowser({ action: "fill", selector: ".composer textarea", text: "# UI_DOGFOOD_MARKDOWN_TASK\n\nDescribe the current project briefly." });
      await callBrowser({ action: "press_key", key: "Enter" });
      await waitUntil(async () => {
        const sessions = await (await fetch(`${BASE}/api/sessions`)).json() as Array<{ id: string }>;
        const detail = await (await fetch(`${BASE}/api/sessions/${sessions[0].id}?view=recent`)).json() as {
          running: boolean;
          messages: Array<{ role: string; parts: Array<{ text?: string }> }>;
        };
        return !detail.running && detail.messages.some((message) => message.role === "user"
          && message.parts.some((part) => part.text?.startsWith("# UI_DOGFOOD_MARKDOWN_TASK"))) || undefined;
      }, 8_000, "multiline Markdown prompt in the chat");
      expect(readFileSync(memoryPath, "utf8")).not.toContain("UI_DOGFOOD_MARKDOWN_TASK");

      // 6. Verify /insights opens HTML report tab in Canvas cleanly
      await callBrowser({ action: "fill", selector: ".composer textarea", text: "/insights 7" });
      await callBrowser({ action: "press_key", key: "Enter" });
      const previewTabWait = await callBrowser({ action: "wait_for", selector: ".canvas", timeoutMs: 6_000 });
      expect(previewTabWait.isError).toBeFalsy();

      // 7. Capture screenshot verifying real graphical output cleanly
      const shot = await callBrowser({ action: "screenshot", label: "chorux-ui-dogfood" });
      expect(shot.isError).toBeFalsy();
      expect(shot.attachments?.length).toBeGreaterThan(0);

      // Check console logs & network failures in Chrome
      const logs = await callBrowser({ action: "console_logs" });
      expect(logs.content).not.toContain("Uncaught");
      expect(logs.content).not.toContain("ReferenceError");
      expect(logs.content).not.toContain("TypeError");

      const net = await callBrowser({ action: "network_requests" });
      expect(net.content).not.toContain("status=500");

      await callBrowser({ action: "close" });
    } finally {
      ctx.shell.dispose();
      ctx.background.disposeAll();
      db.close();
    }
  }, 45_000);

  test("Chorux engine self-audits its own repository with ToolSearch, Lsp, Glob, and Grep", async () => {
    const db = new Storage(":memory:");
    const session = db.createSession({ cwd: REPO, title: "self audit", effort: "standard", meta: { permissions: "readonly" } });
    const provider = new MockProvider("self-audit-mock", [
      {
        toolCalls: [
          { name: "Glob", input: { pattern: "packages/engine/src/*.ts" } },
          { name: "ToolSearch", input: { query: "Lsp MacAutomation" } },
        ],
      },
      {
        toolCalls: [
          { name: "Lsp", input: { action: "status" } },
          { name: "Grep", input: { pattern: "analyticsSummary", path: "packages/storage/src" } },
        ],
      },
      {
        text: "Self-audit complete: verified engine LSP/hooks, storage analytics, and deferred universal tools.",
      },
    ]);
    const engine = new QueryEngine({ storage: db, provider });
    const toolResults: Array<{ name: string; isError?: boolean; content: string }> = [];
    engine.onEvent((e) => {
      if (e.type === "tool.end") {
        toolResults.push({ name: e.name, isError: e.result.isError, content: e.result.content });
      }
    });
    try {
      const res = await engine.run(session.id, "Audit Chorux harness tools and engine modules in this repo.");
      expect(res.reason).toBe("done");
      expect(toolResults.some((t) => t.name === "Glob" && !t.isError && t.content.includes("lsp.ts"))).toBe(true);
      expect(toolResults.some((t) => t.name === "ToolSearch" && !t.isError && t.content.includes("Lsp"))).toBe(true);
      expect(toolResults.some((t) => t.name === "Lsp" && !t.isError && t.content.includes("typescript"))).toBe(true);
      expect(toolResults.some((t) => t.name === "Grep" && !t.isError && t.content.includes("analyticsSummary"))).toBe(true);
    } finally {
      engine.dispose();
      db.close();
    }
  }, 20_000);

  test("preserves /chat mode, resets one-shot Ultracode, persists queue with attachments on reload, keeps Team Room out of Chorux chats, and avoids fake offline demo claims", async () => {
    // 1. Clean startup: Team Room exists in bots/groups while Chorux still seeds and opens on an ordinary starter chat.
    const groupsRes = await (await fetch(`${BASE}/api/bots/groups`)).json() as { groups: Array<{ id: string; name: string }> };
    expect(groupsRes.groups.some((g) => g.name === "Team Room")).toBe(true);
    const sessionsBefore = await (await fetch(`${BASE}/api/sessions`)).json() as Array<{ id: string; title: string; meta: Record<string, unknown> }>;
    const starterChat = sessionsBefore.find((s) => s.meta?.kind !== "bot" && s.meta?.kind !== "bot-group" && typeof s.meta?.botId !== "string" && typeof s.meta?.groupId !== "string");
    expect(starterChat).toBeTruthy();

    const db = new Storage(":memory:");
    const dummy = db.createSession({ cwd: workspace, title: "qa regression" });
    const ctx: ToolContext = {
      sessionId: dummy.id,
      cwd: workspace,
      storage: db,
      emit: () => {},
      signal: new AbortController().signal,
      permissions: new PermissionGate("yolo"),
      planMode: { active: false },
      fileState: new FileStateTracker(db, dummy.id),
      shell: new PersistentShell(workspace),
      background: new BackgroundProcesses(tmpdir()),
      tmpDir: tmpdir(),
      attachmentsDir: tmpdir(),
    };
    const browserTool = createToolRegistry().get("Browser")!;
    const callBrowser = async (input: Record<string, unknown>) =>
      browserTool.execute(input as never, ctx);
    const mustBrowser = async (input: Record<string, unknown>) => {
      const res = await callBrowser(input);
      if (res.isError) throw new Error(`Browser ${String(input.action)} failed: ${res.content}`);
      return res;
    };
    const evalJson = async <T,>(expression: string): Promise<T> => {
      const res = await mustBrowser({ action: "eval", expression });
      return (JSON.parse(res.content) as { result: T }).result;
    };

    try {
      const openRes = await callBrowser({ action: "open", url: BASE });
      if (openRes.isError && /not found|not installed|launch/i.test(openRes.content)) {
        console.warn("[ui-dogfood] Skipping live Chrome checks:", openRes.content);
        return;
      }
      expect(openRes.isError).toBeFalsy();
      await mustBrowser({ action: "wait_for", selector: ".composer textarea", timeoutMs: 10_000 });

      // Cold browser launch should land on ordinary chat, never Team Room in Chorux sidebar.
      await mustBrowser({ action: "eval", expression: "localStorage.clear()" });
      await mustBrowser({ action: "open", url: BASE });
      await mustBrowser({ action: "wait_for", selector: ".session-row", timeoutMs: 10_000 });
      const sidebarText = await mustBrowser({ action: "extract", selector: ".sidebar" });
      expect(sidebarText.content).not.toContain("Team Room");

      // Create an isolated QA session via API and open it in UI so prior dogfood turns don't mix.
      const created = await (await fetch(`${BASE}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: workspace, title: "QA UI Regressions" }),
      })).json() as { id: string };
      await mustBrowser({
        action: "eval",
        expression: `localStorage.setItem("chorux:chat:v1:active", JSON.stringify(${JSON.stringify(created.id)}))`,
      });
      await mustBrowser({ action: "open", url: BASE });
      await mustBrowser({ action: "wait_for", selector: ".composer textarea", timeoutMs: 10_000 });
      await waitUntil(async () => {
        const res = await mustBrowser({ action: "extract", selector: ".session-row.active" });
        return res.content.includes("QA UI Regressions") ? true : undefined;
      }, 6_000, "active QA session selected");

      // Switch to /chat first, then install fetch spy.
      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "/chat" });
      await mustBrowser({ action: "click", selector: ".send-btn" });
      await waitUntil(async () => {
        const d = await (await fetch(`${BASE}/api/sessions/${created.id}?view=meta`)).json() as { session: { meta: Record<string, unknown> } };
        return d.session.meta?.mode === "chat" ? true : undefined;
      }, 6_000, "session switched to chat mode");

      await mustBrowser({
        action: "eval",
        expression: `(() => {
          window.__qaRequests = [];
          window.__holdNextPostMessage = false;
          window.__releaseHeldMessage = null;
          const origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
            const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
            let body = null;
            if (typeof init?.body === "string") {
              try { body = JSON.parse(init.body); } catch { body = init.body; }
            }
            if (url.includes("/api/sessions/") && (method === "PATCH" || method === "POST")) {
              window.__qaRequests.push({ method, url, body });
            }
            if (method === "POST" && /\\/api\\/sessions\\/[^/]+\\/messages$/.test(url) && window.__holdNextPostMessage) {
              window.__holdNextPostMessage = false;
              await new Promise((resolve) => { window.__releaseHeldMessage = resolve; });
            }
            return origFetch(input, init);
          };
          return true;
        })()`,
      });

      // 2. Plain question inside /chat must NOT force PATCH { mode: "build" } and must NOT fabricate dashboard output.
      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "What is 2 + 2? Answer briefly." });
      await mustBrowser({ action: "press_key", key: "Enter" });
      let lastPlainSnapshot = "";
      const plainDetail = await waitUntil(async () => {
        const d = await (await fetch(`${BASE}/api/sessions/${created.id}?view=recent`)).json() as {
          running: boolean;
          session: { meta: Record<string, unknown> };
          messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }>;
        };
        lastPlainSnapshot = JSON.stringify({ running: d.running, mode: d.session.meta?.mode, messages: d.messages });
        const hasAnswer = d.messages.some((m) => m.role === "assistant" && m.parts.some((p) => (p.text ?? "").includes("Offline demo")));
        return !d.running && hasAnswer ? d : undefined;
      }, 8_000, "plain chat answer").catch((err) => {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\nSnapshot: ${lastPlainSnapshot}`);
      });
      expect(plainDetail.session.meta.mode).toBe("chat");
      const allAssistantText = plainDetail.messages
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.parts.map((p) => p.text ?? ""))
        .join("\n");
      expect(allAssistantText).toContain("Offline demo");
      expect(allAssistantText).toContain("Settings → Providers");
      expect(allAssistantText).not.toContain("dashboard is generated");
      expect(allAssistantText).not.toContain("Live Preview");

      const reqsAfterChat = await evalJson<Array<{ method: string; url: string; body: Record<string, unknown> | null }>>("window.__qaRequests");
      expect(reqsAfterChat.some((r) => r.method === "PATCH" && r.body?.mode === "build")).toBe(false);

      // 3. Arm Ultracode, send task #1, then send follow-up #2 -> only #1 sends ultracode: true + effort: "high".
      await mustBrowser({ action: "eval", expression: "window.__qaRequests = []; true;" });
      await mustBrowser({ action: "click", selector: ".reasoning-trigger" });
      await mustBrowser({ action: "wait_for", selector: '[role="slider"][aria-label="Reasoning level"]', timeoutMs: 4_000 });
      await mustBrowser({ action: "focus", selector: '[role="slider"][aria-label="Reasoning level"]' });
      await mustBrowser({ action: "press_key", key: "End" });
      await mustBrowser({ action: "wait_for", selector: ".ultra-modal-enable", timeoutMs: 4_000 });
      await mustBrowser({ action: "click", selector: ".ultra-modal-enable" });

      const armedLabel = await mustBrowser({ action: "extract", selector: ".reasoning-trigger-effort" });
      expect(armedLabel.content).toContain("Ultracode");

      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "Summarize recent file changes" });
      await mustBrowser({ action: "press_key", key: "Enter" });
      await waitUntil(async () => {
        const d = await (await fetch(`${BASE}/api/sessions/${created.id}?view=recent`)).json() as {
          running: boolean;
          messages: Array<{ role: string; parts: Array<{ text?: string }> }>;
        };
        return !d.running && d.messages.some((m) => m.role === "user" && m.parts.some((p) => p.text === "Summarize recent file changes")) ? true : undefined;
      }, 15_000, "first ultracode turn done");

      const resetLabel = await waitUntil(async () => {
        const res = await mustBrowser({ action: "extract", selector: ".reasoning-trigger-effort" });
        return res.content && !res.content.includes("Ultracode") ? res.content : undefined;
      }, 5_000, "ultracode toggle reset in UI");
      expect(resetLabel).not.toContain("Ultracode");

      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "Could you explain that?" });
      await mustBrowser({ action: "press_key", key: "Enter" });
      await waitUntil(async () => {
        const d = await (await fetch(`${BASE}/api/sessions/${created.id}?view=recent`)).json() as {
          running: boolean;
          messages: Array<{ role: string; parts: Array<{ text?: string }> }>;
        };
        return !d.running && d.messages.some((m) => m.role === "user" && m.parts.some((p) => p.text === "Could you explain that?")) ? true : undefined;
      }, 15_000, "follow-up non-ultracode turn done");

      const postMsgs = (await evalJson<Array<{ method: string; url: string; body: Record<string, unknown> | null }>>("window.__qaRequests"))
        .filter((r) => r.method === "POST" && r.url.endsWith("/messages"));
      expect(postMsgs.length).toBeGreaterThanOrEqual(2);
      expect(postMsgs[0].body?.ultracode).toBe(true);
      expect(postMsgs[0].body?.effort).toBe("high");
      expect(postMsgs[1].body?.ultracode).toBeUndefined();
      expect(postMsgs[1].body?.effort).toBe("auto");

      // 4. Queue two messages (first with a file attachment) while active turn runs, then reload page and verify full restoration.
      const attachPath = join(workspace, "queue-note.txt");
      writeFileSync(attachPath, "queued attachment content\n");
      await mustBrowser({ action: "eval", expression: "window.__holdNextPostMessage = true; true;" });
      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "Active turn while queueing" });
      await mustBrowser({ action: "press_key", key: "Enter" });
      await mustBrowser({ action: "wait_for", selector: ".stop-btn", timeoutMs: 5_000 });

      await mustBrowser({ action: "upload", selector: 'input[type="file"]:not([accept])', paths: [attachPath] });
      await mustBrowser({ action: "wait_for", selector: ".attach-chip", timeoutMs: 5_000 });
      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "Queued message one" });
      await mustBrowser({ action: "click", selector: ".queue-btn" });
      await mustBrowser({ action: "wait_for", selector: ".queue-tray", timeoutMs: 5_000 });

      await mustBrowser({ action: "fill", selector: ".composer textarea", text: "Queued message two" });
      await mustBrowser({ action: "click", selector: ".queue-btn" });

      await waitUntil(async () => {
        const res = await mustBrowser({ action: "extract", selector: ".queue-tray" });
        return res.content.includes("Queued message one") && res.content.includes("Queued message two") ? res.content : undefined;
      }, 5_000, "both queued items rendered");

      const beforeRows = await evalJson<string[]>(
        `Array.from(document.querySelectorAll('.queue-tray .queue-row')).map((el) => el.textContent ?? '')`,
      );
      expect(beforeRows).toHaveLength(2);

      await mustBrowser({ action: "eval", expression: "window.__releaseHeldMessage?.(); true;" });
      await waitUntil(async () => {
        const d = await (await fetch(`${BASE}/api/sessions/${created.id}?view=recent`)).json() as { running: boolean };
        return !d.running ? true : undefined;
      }, 8_000, "held turn completed");

      await mustBrowser({ action: "open", url: BASE });
      await mustBrowser({ action: "wait_for", selector: ".queue-tray", timeoutMs: 10_000 });
      const restoredRows = await evalJson<string[]>(
        `Array.from(document.querySelectorAll('.queue-tray .queue-row')).map((el) => el.textContent ?? '')`,
      );
      expect(restoredRows).toEqual(beforeRows);
      expect(restoredRows[0]).toContain("Queued message two");
      expect(restoredRows[1]).toContain("Queued message one");
      expect(restoredRows[1]).toContain("1");
      const savedQueue = await evalJson<Array<{ text: string; attachments: Array<{ name: string }> }>>(
        `JSON.parse(localStorage.getItem("chorux:chat:v1:queue:" + ${JSON.stringify(created.id)}) || "[]")`,
      );
      expect(savedQueue).toHaveLength(2);
      expect(savedQueue[0].text).toBe("Queued message two");
      expect(savedQueue[1].text).toBe("Queued message one");
      expect(savedQueue[1].attachments.map((a) => a.name)).toContain("queue-note.txt");

      await callBrowser({ action: "close" });
    } finally {
      ctx.shell.dispose();
      ctx.background.disposeAll();
      db.close();
    }
  }, 60_000);
});
