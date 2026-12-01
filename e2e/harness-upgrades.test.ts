import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const PORT = 5200 + Math.floor(Math.random() * 200);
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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${label}. Log:\n${serverLog.slice(-3000)}`);
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${text.slice(0, 500)}`);
  return parsed as T;
}

const jsonReq = (method: string, payload?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: payload === undefined ? undefined : JSON.stringify(payload),
});

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-upg-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-upg-work-"));
  mkdirSync(join(workspace, "src"), { recursive: true });
  writeFileSync(join(workspace, "src", "app.ts"), "export const hello = 'world';\n");

  // Initialize git repo in workspace for Diffs, GitOps, and Rewind tests
  Bun.spawnSync(["git", "init"], { cwd: workspace });
  Bun.spawnSync(["git", "config", "user.email", "test@chorux.local"], { cwd: workspace });
  Bun.spawnSync(["git", "config", "user.name", "Chorux Test"], { cwd: workspace });
  Bun.spawnSync(["git", "add", "-A"], { cwd: workspace });
  Bun.spawnSync(["git", "commit", "-m", "initial commit"], { cwd: workspace });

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
}, 20_000);

afterAll(() => {
  try { server?.kill("SIGTERM"); } catch { /* noop */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* noop */ }
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* noop */ }
});

describe("Chorux Harness Upgrades E2E", () => {
  test("macOS TCC probe, permission allow rules CRUD, and trusted paths", async () => {
    const mac = await api<{ macOS: boolean; screenRecording: boolean; browser: boolean; items?: unknown[] }>("/api/permissions/macos");
    expect(mac.macOS).toBe(process.platform === "darwin");
    if (mac.macOS) {
      expect(Array.isArray(mac.items)).toBe(true);
      expect(mac.items!.length).toBeGreaterThanOrEqual(5);
    }

    const addedRule = await api<{ rules: Array<{ id: string; pattern: string }> }>(
      "/api/permissions/rules",
      jsonReq("POST", { pattern: "Bash(git status:*)", scope: "global", note: "safe git check" }),
    );
    expect(addedRule.rules.some((r) => r.pattern === "Bash(git status:*)")).toBe(true);
    const ruleId = addedRule.rules.find((r) => r.pattern === "Bash(git status:*)")!.id;

    const afterDelete = await api<{ rules: Array<{ id: string }> }>(`/api/permissions/rules/${ruleId}`, { method: "DELETE" });
    expect(afterDelete.rules.some((r) => r.id === ruleId)).toBe(false);

    const extraDir = mkdtempSync(join(tmpdir(), "chorux-trusted-"));
    try {
      const addedPath = await api<{ trustedPaths: string[] }>("/api/permissions/trusted-paths", jsonReq("POST", { path: extraDir }));
      expect(addedPath.trustedPaths.some((p) => p.includes("chorux-trusted-"))).toBe(true);
      const removedPath = await api<{ trustedPaths: string[] }>("/api/permissions/trusted-paths", jsonReq("DELETE", { path: extraDir }));
      expect(removedPath.trustedPaths.some((p) => p.includes("chorux-trusted-"))).toBe(false);
    } finally {
      rmSync(extraDir, { recursive: true, force: true });
    }

    // Native desktop notification SSE bridge (/api/session-events -> desktop.notify)
    const abort = new AbortController();
    const sseRes = await fetch(`${BASE}/api/session-events`, { signal: abort.signal });
    expect(sseRes.ok).toBe(true);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const notifyRes = await api<{ ok: boolean; delivered: boolean; title: string }>("/api/notifications/desktop", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:4317",
        "x-chorux-integration": "1",
      },
      body: JSON.stringify({ message: "Build ready" }),
    });
    expect(notifyRes.ok).toBe(true);
    expect(notifyRes.delivered).toBe(true);
    expect(notifyRes.title).toBe("Chorux Notification");
    let sseChunk = "";
    for (let i = 0; i < 10; i++) {
      const part = await reader.read();
      if (part.value) sseChunk += decoder.decode(part.value);
      if (sseChunk.includes("desktop.notify")) break;
    }
    abort.abort();
    expect(sseChunk).toContain('"type":"desktop.notify"');
    expect(sseChunk).toContain('"title":"Chorux Notification"');
    expect(sseChunk).toContain('"message":"Build ready"');
  });

  test("Composer prefixes (! inline bash, # memory save), /btw ephemeral query, Context X-Ray, and /insights", async () => {
    const session = await api<{ id: string }>("/api/sessions", jsonReq("POST", { cwd: workspace, title: "upgrades test" }));

    // Inline bash (!)
    const bash = await api<{ stdout: string; exitCode: number }>(`/api/sessions/${session.id}/bash`, jsonReq("POST", { command: "echo inline-ok && pwd" }));
    expect(bash.exitCode).toBe(0);
    expect(bash.stdout).toContain("inline-ok");

    // Memory save (#)
    const mem = await api<{ ok: boolean; path: string }>(`/api/sessions/${session.id}/memory`, jsonReq("POST", { fact: "Always run bun test packages" }));
    expect(mem.ok).toBe(true);
    expect(mem.path).toBe(join(workspace, "MEMORY.md"));
    expect(readFileSync(mem.path, "utf8")).toContain("Always run bun test packages");

    // Normal message + /btw check (does NOT add messages to transcript!)
    await api(`/api/sessions/${session.id}/messages`, jsonReq("POST", { text: "Say hello", effort: "standard" }));
    await waitUntil(async () => {
      const detail = await api<{ running: boolean; messages: unknown[] }>(`/api/sessions/${session.id}`);
      return !detail.running && detail.messages.length >= 2 ? detail.messages.length : undefined;
    }, 10_000, "initial turn complete");

    const beforeCount = (await api<{ messages: unknown[] }>(`/api/sessions/${session.id}`)).messages.length;
    const btw = await api<{ answer: string; question: string }>(`/api/sessions/${session.id}/btw`, jsonReq("POST", { question: "Quick check?" }));
    expect(btw.question).toBe("Quick check?");
    expect(typeof btw.answer).toBe("string");
    const afterCount = (await api<{ messages: unknown[] }>(`/api/sessions/${session.id}`)).messages.length;
    expect(afterCount).toBe(beforeCount);

    // Context X-Ray & Prune
    const ctx = await api<{ tokens: number; window: number; sections: { systemPrompt: number; userMessages: number } }>(`/api/sessions/${session.id}/context`);
    expect(ctx.window).toBeGreaterThan(0);
    expect(ctx.sections.systemPrompt).toBeGreaterThan(0);
    expect(ctx.sections.userMessages).toBeGreaterThan(0);

    const pruned = await api<{ pruned: number; breakdown: { window: number } }>(`/api/sessions/${session.id}/prune`, jsonReq("POST"));
    expect(pruned.breakdown.window).toBe(ctx.window);

    // Insights HTML report
    const insights = await api<{ sessionCount: number; htmlReportPath?: string }>("/api/insights?days=7");
    expect(insights.sessionCount).toBeGreaterThanOrEqual(1);
    expect(insights.htmlReportPath && existsSync(insights.htmlReportPath)).toBe(true);
  });

  test("FilesPanel tree/write, Git ops (status/stage/commit/revert), MCP/Hooks/LSP APIs", async () => {
    const session = await api<{ id: string }>("/api/sessions", jsonReq("POST", { cwd: workspace, title: "git & files test" }));

    // Write file via Canvas Files API
    const wr = await api<{ path: string; bytes: number }>(`/api/sessions/${session.id}/files/write`, jsonReq("POST", {
      path: "src/app.ts",
      content: "export const hello = 'chorux';\nexport const v = 2;\n",
    }));
    expect(wr.bytes).toBeGreaterThan(10);

    const tree = await api<{ git: boolean; entries: Array<{ name: string; children?: Array<{ name: string; gitStatus?: string }> }> }>(
      `/api/sessions/${session.id}/files/tree`,
    );
    expect(tree.git).toBe(true);
    const srcNode = tree.entries.find((e) => e.name === "src");
    expect(srcNode?.children?.some((c) => c.name === "app.ts" && c.gitStatus)).toBe(true);

    // Git status & revert
    const statusBefore = await api<{ isRepo: boolean; changed: Array<{ path: string }> }>(`/api/sessions/${session.id}/git/status`);
    expect(statusBefore.isRepo).toBe(true);
    expect(statusBefore.changed.some((c) => c.path === "src/app.ts")).toBe(true);

    await api(`/api/sessions/${session.id}/git/revert`, jsonReq("POST", { file: "src/app.ts" }));
    expect(readFileSync(join(workspace, "src", "app.ts"), "utf8")).toBe("export const hello = 'world';\n");

    // Stage & commit a new file
    await api(`/api/sessions/${session.id}/files/write`, jsonReq("POST", { path: "src/extra.ts", content: "export const extra = 1;\n" }));
    const stageRes = await api<{ ok: boolean; staged: number }>(`/api/sessions/${session.id}/git/stage`, jsonReq("POST", { files: ["src/extra.ts"] }));
    expect(stageRes.ok).toBe(true);
    const commitRes = await api<{ commit: string }>(`/api/sessions/${session.id}/git/commit`, jsonReq("POST", { message: "feat: add extra" }));
    expect(commitRes.commit.length).toBeGreaterThan(3);

    // Hooks CRUD API
    await api("/api/hooks", jsonReq("PUT", {
      cwd: workspace,
      scope: "project",
      hooks: { PreToolUse: [{ matcher: "Bash", command: "echo blocked >&2; exit 2" }] },
    }));
    const hooksRes = await api<{ project: { PreToolUse?: Array<{ matcher?: string }> } }>(`/api/hooks?cwd=${encodeURIComponent(workspace)}`);
    expect(hooksRes.project.PreToolUse?.[0]?.matcher).toBe("Bash");
    // Clear hook cleanly after verification
    await api("/api/hooks", jsonReq("PUT", { cwd: workspace, scope: "project", hooks: {} }));

    // LSP status
    const lsp = await api<{ servers: Array<{ language: string }> }>(`/api/lsp/status?cwd=${encodeURIComponent(workspace)}`);
    expect(lsp.servers.some((s) => s.language === "typescript")).toBe(true);
    expect(lsp.servers.some((s) => s.language === "rust")).toBe(true);

    // MCP config API (save & delete)
    const mcpAdd = await api<{ servers: Array<{ name: string; scope: string }> }>("/api/mcp", jsonReq("POST", {
      cwd: workspace,
      server: { name: "test-http", transport: "http", url: "http://127.0.0.1:65432/mcp", enabled: false, scope: "project" },
    }));
    expect(mcpAdd.servers.some((s) => s.name === "test-http")).toBe(true);
    const mcpDel = await api<{ servers: Array<{ name: string }> }>(
      `/api/mcp/test-http?cwd=${encodeURIComponent(workspace)}&scope=project`,
      { method: "DELETE" },
    );
    expect(mcpDel.servers.some((s) => s.name === "test-http")).toBe(false);
  });

  test("Interactive PTY start, input, stream output, resize, signal, and close", async () => {
    const pty = await api<{ id: string; alive: boolean }>("/api/pty/start", jsonReq("POST", {
      cwd: workspace,
      cols: 90,
      rows: 24,
    }));
    expect(pty.alive).toBe(true);

    // Send echo command into PTY and verify output arrives over SSE
    const controller = new AbortController();
    const sseRes = await fetch(`${BASE}/api/pty/${pty.id}/stream`, { signal: controller.signal });
    expect(sseRes.ok).toBe(true);

    await api(`/api/pty/${pty.id}/input`, jsonReq("POST", { data: "echo CHORUX_PTY_E2E_OK\r" }));
    await api(`/api/pty/${pty.id}/resize`, jsonReq("POST", { cols: 110, rows: 32 }));

    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let collected = "";
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && !collected.includes("CHORUX_PTY_E2E_OK")) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 1200)),
      ]);
      if (chunk.value) collected += dec.decode(chunk.value, { stream: true });
      if (chunk.done) break;
    }
    await reader.cancel().catch(() => {});
    controller.abort();
    expect(collected).toContain("CHORUX_PTY_E2E_OK");

    const closed = await api<{ ok: boolean }>(`/api/pty/${pty.id}`, { method: "DELETE" });
    expect(closed.ok).toBe(true);
  }, 10_000);

  test("session mode: chat answers without edits, /build switches it, and a change request escalates", async () => {
    const session = await api<{ id: string; meta: Record<string, unknown> }>(
      "/api/sessions",
      jsonReq("POST", { cwd: workspace, title: "mode test", mode: "chat" }),
    );
    expect(session.meta.mode).toBe("chat");

    await api(`/api/sessions/${session.id}/messages`, jsonReq("POST", { text: "What is in this workspace?", effort: "standard" }));
    await waitUntil(async () => {
      const detail = await api<{ running: boolean; messages: Array<{ role: string }>; work: unknown }>(`/api/sessions/${session.id}`);
      return !detail.running && detail.messages.some((m) => m.role === "assistant") ? detail : undefined;
    }, 10_000, "chat answer");

    const afterChat = await api<{ session: { meta: Record<string, unknown> }; work: unknown; suggestions: Array<{ label: string }> }>(
      `/api/sessions/${session.id}?view=meta`,
    );
    expect(afterChat.session.meta.mode).toBe("chat");
    expect(afterChat.work).toBeNull();
    expect(afterChat.suggestions.map((chip) => chip.label)).toContain("Switch to Build");

    await api(`/api/sessions/${session.id}/messages`, jsonReq("POST", { text: "/build" }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await api<{ session: { meta: Record<string, unknown> } }>(`/api/sessions/${session.id}?view=meta`)).session.meta.mode).toBe("build");

    const switched = await api<{ id: string; meta: Record<string, unknown> }>(
      "/api/sessions",
      jsonReq("POST", { cwd: workspace, title: "escalation test", mode: "chat" }),
    );
    await api(`/api/sessions/${switched.id}/messages`, jsonReq("POST", { text: "Fix the failing test in src/app.ts" }));
    const escalated = await waitUntil(async () => {
      const detail = await api<{ session: { meta: Record<string, unknown> } }>(`/api/sessions/${switched.id}?view=meta`);
      return detail.session.meta.mode === "build" ? detail : undefined;
    }, 5_000, "chat → build escalation");
    expect(escalated.session.meta.mode).toBe("build");

    const rejected = await fetch(`${BASE}/api/sessions/${switched.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "sideways" }),
    });
    expect(rejected.status).toBe(400);

    // A new Chat session never inherits heavy effort from a prior Build session,
    // and switching Build -> Chat resets sticky effort back to auto.
    await api(`/api/sessions/${switched.id}`, jsonReq("PATCH", { effort: "xhigh" }));
    const freshChat = await api<{ id: string; effort: string; meta: Record<string, unknown> }>(
      "/api/sessions",
      jsonReq("POST", { cwd: workspace, title: "fresh chat", mode: "chat" }),
    );
    expect(freshChat.meta.mode).toBe("chat");
    expect(freshChat.effort).toBe("auto");

    await api(`/api/sessions/${switched.id}`, jsonReq("PATCH", { mode: "chat" }));
    const resetChat = await api<{ session: { effort: string; meta: Record<string, unknown> } }>(
      `/api/sessions/${switched.id}?view=meta`,
    );
    expect(resetChat.session.meta.mode).toBe("chat");
    expect(resetChat.session.effort).toBe("auto");

    // Non-code action prompts (motion video, automation) also escalate from Chat -> Build.
    await api(`/api/sessions/${freshChat.id}/messages`, jsonReq("POST", { text: "Создай автоматизацию для ежедневного дайджеста" }));
    const escalatedAuto = await waitUntil(async () => {
      const detail = await api<{ session: { meta: Record<string, unknown> } }>(`/api/sessions/${freshChat.id}?view=meta`);
      return detail.session.meta.mode === "build" ? detail : undefined;
    }, 5_000, "chat → build automation escalation");
    expect(escalatedAuto.session.meta.mode).toBe("build");
  }, 20_000);

  test("Slash commands /context, /mcp, /hooks, /lsp, /fork, /export, /rewind (chat-only) execute cleanly", async () => {
    const session = await api<{ id: string }>("/api/sessions", jsonReq("POST", { cwd: workspace, title: "commands test" }));
    await api(`/api/sessions/${session.id}/messages`, jsonReq("POST", { text: "First turn", effort: "standard" }));
    await waitUntil(async () => {
      const detail = await api<{ running: boolean; messages: Array<{ role: string; parts: unknown[] }> }>(`/api/sessions/${session.id}`);
      return !detail.running && detail.messages.length >= 2 ? true : undefined;
    }, 10_000, "first turn complete");

    for (const cmd of ["/context", "/mcp", "/hooks", "/lsp", "/export", "/fork custom-branch"]) {
      await api(`/api/sessions/${session.id}/messages`, jsonReq("POST", { text: cmd, effort: "standard" }));
      await new Promise((r) => setTimeout(r, 80));
    }

    const detail = await api<{ messages: Array<{ id: string; role: string; parts: Array<{ type: string; text?: string }> }> }>(
      `/api/sessions/${session.id}`,
    );
    const texts = detail.messages.flatMap((m) => m.parts.map((p) => p.text ?? ""));
    expect(texts.some((t) => t.includes("Context X-Ray"))).toBe(true);
    expect(texts.some((t) => t.includes("typescript"))).toBe(true);
    expect(texts.some((t) => t.includes("Exported transcript"))).toBe(true);
    expect(texts.some((t) => t.includes("Forked conversation"))).toBe(true);

    // Rewind chat-only back to the second message
    const targetMsgId = detail.messages[1].id;
    const rewind = await api<{ ok: boolean; messagesTruncated: number }>(
      `/api/sessions/${session.id}/rewind`,
      jsonReq("POST", { messageId: targetMsgId, scope: "chat" }),
    );
    expect(rewind.ok).toBe(true);
    expect(rewind.messagesTruncated).toBeGreaterThan(2);

    const afterRewind = await api<{ messages: Array<{ id: string }> }>(`/api/sessions/${session.id}`);
    expect(afterRewind.messages.length).toBe(2);
    expect(afterRewind.messages[1].id).toBe(targetMsgId);
  });
});
