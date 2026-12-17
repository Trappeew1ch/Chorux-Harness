import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_PROJECT_POLICY, type ChatMessage, type ChoruxEvent, type RunSummary, type WorkRun } from "@chorux/core";
import { beginWork, changeWork, Storage } from "@chorux/storage";
import { captureEvidenceBasis } from "@chorux/engine";
import { WorktreeManager } from "@chorux/ultracode";

const REPO = resolve(import.meta.dir, "..");
const PORT = 4517 + Math.floor(Math.random() * 300);
const DEMO_PORT = 4600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let workspace = "";
let server: ReturnType<typeof Bun.spawn> | null = null;
let serverLog = "";

async function waitUntil<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${label}. Server log:\n${serverLog.slice(-4000)}`);
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${text.slice(0, 600)}`);
  return body as T;
}

interface EventStream {
  events: ChoruxEvent[];
  sequences: number[];
  mode?: "replay" | "snapshot";
  close: () => void;
}

async function openStream(sessionId: string, after?: number): Promise<EventStream> {
  const controller = new AbortController();
  const res = await fetch(`${BASE}/api/sessions/${sessionId}/events`, {
    signal: controller.signal,
    headers: after === undefined ? undefined : { "Last-Event-ID": String(after) },
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const feed: EventStream = { events: [], sequences: [], close: () => controller.abort() };
  let buffer = "";
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const lines = block.split("\n");
          const event = lines.find((line) => line.startsWith("event: "));
          const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
          if (!data) continue;
          try {
            if (event === "event: ready") feed.mode = JSON.parse(data).mode;
            if (event === "event: chorux") {
              feed.events.push(JSON.parse(data) as ChoruxEvent);
              feed.sequences.push(Number(lines.find((line) => line.startsWith("id: "))?.slice(4)));
            }
          } catch { /* partial frame */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return feed;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-e2e-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-e2e-work-"));
  mkdirSync(join(workspace, ".chorux", "skills", "demo"), { recursive: true });
  writeFileSync(
    join(workspace, ".chorux", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Demo skill for acceptance tests\n---\n# Demo\nApply the demo skill to $ARGUMENTS.\n",
  );
  server = Bun.spawn(["bun", "apps/server/src/index.ts"], {
    cwd: REPO,
    env: {
      ...process.env,
      CHORUX_MOCK: "1",
      CHORUX_PORT: String(PORT),
      CHORUX_DEMO_PORT: String(DEMO_PORT),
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
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not start. Log:\n${serverLog}`);
}, 40_000);

afterAll(async () => {
  server?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));
  try { server?.kill("SIGKILL"); } catch { /* noop */ }
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

test("the Chrome tab bridge only accepts its local extension and consumes its grant after a bot turn", async () => {
  const { bots } = await api<{ bots: Array<{ id: string }> }>("/api/bots");
  const route = `/api/bots/${bots[0]!.id}`;
  const tabRoute = `${route}/social-tab`;
  const header = { "x-chorux-social-tab": "1", "content-type": "application/json" };
  const denied = await fetch(BASE + "/api/browser/social-tab", { headers: { origin: "https://www.threads.com" } });
  expect(denied.status).toBe(403);
  const manifest = JSON.parse(readFileSync(join(REPO, "apps/desktop/public/chrome-tab/manifest.json"), "utf8"));
  const extensionId = new Bun.CryptoHasher("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex")
    .slice(0, 32).replace(/./g, (hex) => String.fromCharCode(97 + Number.parseInt(hex, 16)));
  const LocalWebSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  const socket = new LocalWebSocket(BASE.replace(/^http/, "ws") + "/api/browser/social-tab", {
    headers: { origin: `chrome-extension://${extensionId}` },
  });
  const closed = new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("error", reject, { once: true });
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "offer", site: "Threads" })), { once: true });
      socket.addEventListener("message", (event) => {
        if (JSON.parse(String(event.data)).type === "waiting") resolve();
      }, { once: true });
    });
    const waiting = await api<{ connected: boolean; offers: Array<{ id: string; site: string }> }>(tabRoute, { headers: header });
    expect(waiting.connected).toBe(false);
    expect(waiting.offers[0]?.site).toBe("Threads");
    const approval = await api<{ connected: boolean }>(tabRoute, {
      method: "POST", headers: header, body: JSON.stringify({ offerId: waiting.offers[0]!.id }),
    });
    expect(approval.connected).toBe(true);
    const started = await api<{ sessionId: string; mode: string }>(`${route}/runs`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Read this signed-in Threads page", useChromeTab: true }),
    });
    expect(started.mode).toBe("agent");
    await closed;
    expect((await api<{ connected: boolean }>(tabRoute, { headers: header })).connected).toBe(false);
  } finally {
    socket.close();
    await api(tabRoute, { method: "DELETE", headers: header });
  }
});

test("desktop drafts enter the sidebar only after the first message", async () => {
  const sidebar = "/api/sessions?started=1";
  const post = (body: unknown): RequestInit => ({
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const draft = await api<{ id: string }>("/api/sessions", post({ cwd: workspace, draft: true }));
  try {
    expect((await api<Array<{ id: string }>>(sidebar)).some((session) => session.id === draft.id)).toBe(false);
    await api(`/api/sessions/${draft.id}`, { ...post({ effort: "high" }), method: "PATCH" });
    expect((await api<Array<{ id: string }>>(sidebar)).some((session) => session.id === draft.id)).toBe(false);
    await api(`/api/sessions/${draft.id}/messages`, post({ text: "Сделай сводку по доставке заказов за неделю" }));
    const published = await waitUntil(async () =>
      (await api<Array<{ id: string; title: string; meta: Record<string, unknown> }>>(sidebar))
        .find((session) => session.id === draft.id), 15_000, "published desktop draft");
    expect(published.meta.draft).toBeUndefined();
    expect(published.title).not.toBe("New session");
    expect(published.title.length).toBeLessThanOrEqual(70);
  } finally {
    await api(`/api/sessions/${draft.id}`, { method: "DELETE" });
  }
});

describe("Acceptance: slash commands without modals", () => {
  test("/help, /effort, /skill and /goal all resolve inside the chat", async () => {
    const sessions = await api<Array<{ id: string; effort: string }>>("/api/sessions");
    const session = sessions[0];
    const stream = await openStream(session.id);
    try {
      const helpStart = stream.events.length;
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "/help" }),
      });
      const help = await waitUntil(
        () => stream.events.slice(helpStart).find(
          (e) => e.type === "message.end" && e.message.role === "assistant"
            && e.message.parts.some((p) => p.type === "text" && p.text.includes("## Commands")),
        ),
        15_000,
        "/help answer",
      ) as Extract<ChoruxEvent, { type: "message.end" }>;
      expect(JSON.stringify(help)).toContain("/skill demo");

      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "/effort high" }),
      });
      await waitUntil(
        () => fetch(`${BASE}/api/sessions/${session.id}`).then((r) => r.json()).then((d: any) => d.session.effort === "high" ? true : undefined),
        10_000,
        "effort update",
      );

      const patched = await api<{ model?: string; effort: string }>(`/api/sessions/${session.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock-chorux-1", effort: "high" }),
      });
      expect(patched.model).toBe("mock-chorux-1");
      expect(patched.effort).toBe("high");

      const unread = await api<{ unread: boolean; status: string }>(`/api/sessions/${session.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ unread: true }),
      });
      expect(unread.unread).toBe(true);
      expect(unread.status).toBe("done");

      const archived = await api<{ archived: boolean }>(`/api/sessions/${session.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      });
      expect(archived.archived).toBe(true);
      const archivedList = await api<Array<{ id: string }>>("/api/sessions/archived");
      expect(archivedList.some((s) => s.id === session.id)).toBe(true);
      const visible = await api<Array<{ id: string }>>("/api/sessions");
      expect(visible.some((s) => s.id === session.id)).toBe(false);
      await api(`/api/sessions/${session.id}`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: false, unread: false }),
      });

      const skillStart = stream.events.length;
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "/skill demo acceptance" }),
      });
      await waitUntil(
        () => stream.events.slice(skillStart).find((e) => e.type === "turn.end"),
        30_000,
        "skill run completion",
      );

      const goalStart = stream.events.length;
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: '/goal create the marker --turns 1 --verify "test -f marker.txt"' }),
      });
      const terminal = await waitUntil(
        () => stream.events.slice(goalStart).find(
          (e) => e.type === "goal.updated" && (e.goal.state === "budget_limited" || e.goal.state === "achieved"),
        ),
        60_000,
        "goal terminal state",
      ) as Extract<ChoruxEvent, { type: "goal.updated" }>;
      expect(["budget_limited", "achieved"]).toContain(terminal.goal.state);

      const detail = await api<{ messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }>; goal: { state: string } | null }>(`/api/sessions/${session.id}`);
      expect(detail.messages.some((m) => m.parts.some((p) => p.text?.startsWith("/goal create the marker")))).toBe(true);
      expect(detail.goal?.state).toBe("budget_limited");
      // Internal goal prompts must never leak into the chat.
      expect(JSON.stringify(detail.messages)).not.toContain("GOAL MODE — pursue this contract");
    } finally {
      stream.close();
    }
  }, 120_000);
});

describe("Acceptance: routing, advisor and usage", () => {
  test("/route shows, sets and clears; /usage reports; /advisor answers via the mock provider", async () => {
    const sessions = await api<Array<{ id: string }>>("/api/sessions");
    const session = sessions[0];
    const stream = await openStream(session.id);
    const sendText = async (text: string) => {
      const start = stream.events.length;
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      return waitUntil(
        () => stream.events.slice(start).find(
          (e) => e.type === "message.end" && e.message.role === "assistant" && e.message.parts.some((p) => p.type === "text"),
        ),
        15_000,
        text,
      ) as Promise<{ message: { parts: Array<{ type: string; text?: string }> } } | undefined>;
    };

    try {
      const show = await sendText("/route");
      expect(show?.message.parts.some((p) => p.text?.includes("Model routing"))).toBe(true);

      const set = await sendText("/route set worker mock-chorux-1");
      expect(set?.message.parts.some((p) => p.text?.includes("worker"))).toBe(true);

      const routes = await api<Record<string, { model?: string; providerId?: string }>>("/api/routes");
      expect(routes.worker?.model).toBe("mock-chorux-1");

      const cleared = await sendText("/route clear worker");
      expect(cleared?.message.parts.some((p) => p.text?.includes("worker"))).toBe(true);
      const after = await api<Record<string, unknown>>("/api/routes");
      expect(after.worker).toBeUndefined();

      const usage = await sendText("/usage");
      expect(usage?.message.parts.some((p) => p.text?.includes("This session"))).toBe(true);

      const advisor = await sendText("/advisor should I use a queue?");
      const advisorText = advisor?.message.parts.map((p) => p.text ?? "").join("");
      expect(typeof advisorText).toBe("string");
      expect((advisorText ?? "").length).toBeGreaterThan(0);
    } finally {
      await api("/api/routes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
      stream.close();
    }
  }, 30_000);
});

describe("Acceptance: projects, forks and stats", () => {
  test("new sessions pin the active provider account", async () => {
    const settings = await api<{ settings: { providers: Array<{ id: string; protocol: string }>; defaultProviderId: string } }>("/api/settings");
    const providerId = settings.settings.defaultProviderId;
    const created = await api<{ id: string; model?: string; meta: Record<string, unknown> }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "pinned account test" }),
    });
    expect(created.meta.providerId).toBe(providerId);
    expect(created.model).toBeTruthy();
  });

  test("persona files can be read, templated and saved safely", async () => {
    const session = (await api<Array<{ id: string }>>("/api/sessions"))[0];
    const initial = await api<{ files: { agent: string; memory: string }; templates: Array<{ id: string }> }>(`/api/sessions/${session.id}/persona`);
    expect(initial.templates).toHaveLength(10);
    const saved = await api<{ files: { agent: string; memory: string } }>(`/api/sessions/${session.id}/persona`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ template: "calm-engineer", memory: "- prefers Bun\n- values tests\n" }),
    });
    expect(saved.files.agent).toContain("evidence-first");
    expect(saved.files.memory).toContain("prefers Bun");
    const oversized = await fetch(`${BASE}/api/sessions/${session.id}/persona`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "x".repeat(65_537) }),
    });
    expect(oversized.status).toBe(400);
  });

  test("forks a chat, copies its history and exposes aggregated stats", async () => {
    const sessions = await api<Array<{ id: string; title: string }>>("/api/sessions");
    const source = sessions[0];
    const sourceDetail = await api<{ messages: unknown[] }>(`/api/sessions/${source.id}`);
    const fork = await api<{ id: string; title: string; meta: Record<string, unknown> }>(`/api/sessions/${source.id}/fork`, { method: "POST" });
    expect(fork.id).not.toBe(source.id);
    expect(fork.meta.parentSessionId).toBe(source.id);
    expect(fork.title).toContain("fork");
    const forkedDetail = await api<{ messages: unknown[]; session: { meta: Record<string, unknown> } }>(`/api/sessions/${fork.id}`);
    expect(forkedDetail.messages.length).toBe(sourceDetail.messages.length);
    expect(forkedDetail.session.meta.kind).toBe("fork");

    const children = await api<Array<{ id: string }>>(`/api/sessions/${source.id}/children`);
    expect(children.some((c) => c.id === fork.id)).toBe(true);

    const stats = await api<{ sessions: number; projects: number; tokensIn: number; projectList: Array<{ cwd: string }> }>("/api/stats");
    expect(stats.sessions).toBeGreaterThanOrEqual(2);
    expect(stats.projects).toBeGreaterThanOrEqual(1);
    expect(stats.tokensIn).toBeGreaterThan(0);
    expect(stats.projectList[0].cwd).toBe(workspace);
  });
});

describe("Acceptance: worktrees", () => {
  test("lists refs, saves a base and creates a worktree in the background", async () => {
    const repo = mkdtempSync(join(tmpdir(), "chorux-worktree-api-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
      writeFileSync(join(repo, "README.md"), "seed\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-qm", "seed"], { cwd: repo });
      const session = await api<{ id: string }>("/api/sessions", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: repo, title: "worktree api" }),
      });
      const initial = await api<{ refs: string[] }>(`/api/sessions/${session.id}/worktrees`);
      expect(initial.refs).toContain("HEAD");
      await api(`/api/sessions/${session.id}/worktrees/base-ref`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseRef: "HEAD" }),
      });
      await api(`/api/sessions/${session.id}/worktrees/create`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "api-worker", startFrom: "HEAD" }),
      });
      const done = await waitUntil(async () => {
        const state = await api<{ jobs: Array<{ id: string; state: string; result?: { path: string } }> }>(`/api/sessions/${session.id}/worktrees`);
        return state.jobs.find((job) => job.id === "api-worker" && job.state === "done");
      }, 15_000, "background worktree");
      expect(done.result && existsSync(done.result.path)).toBe(true);
      await api(`/api/sessions/${session.id}`, { method: "DELETE" });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }, 30_000);
});

describe("Acceptance: extensions", () => {
  test("imports and invokes skills in an already-connected chat in a different workspace", async () => {
    const project = join(workspace, "extension-scope");
    mkdirSync(project);
    const post = (body: unknown): RequestInit => ({
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const session = await api<{ id: string }>("/api/sessions", post({ cwd: project, title: "Live extensions" }));
    const route = `/api/sessions/${session.id}`;
    const currentSkills = async () => (await api<{ skills: Array<{ name: string }> }>(`${route}/extensions`)).skills.map(({ name }) => name);
    const stream = await openStream(session.id);
    try {
      expect(await currentSkills()).not.toContain("demo");
      const imported = await api<{ name: string }>(`${route}/skills/import`, post({
        filename: "SKILL.md",
        content: "---\r\nname: hot-skill\r\ndescription: Live skill\r\n---\r\nUse $ARGUMENTS.",
      }));
      expect(imported.name).toBe("hot-skill");
      await waitUntil(() => stream.events.find((event) => event.type === "extensions.updated"), 4_000, "live catalog update");
      expect(await currentSkills()).toContain("hot-skill");
      const global = await api<{ skills: Array<{ name: string }> }>("/api/config");
      expect(global.skills.some((skill) => skill.name === "hot-skill")).toBe(false);

      const folder = join(project, "folder-source");
      mkdirSync(join(folder, "references"), { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), "---\nname: folder-import\n---\nRead references/checklist.md.");
      writeFileSync(join(folder, "references", "checklist.md"), "First check");
      await api(`${route}/skills/import`, post({ folder }));
      expect(readFileSync(join(project, ".chorux", "skills", "folder-import", "references", "checklist.md"), "utf8")).toBe("First check");
      expect(await currentSkills()).toContain("folder-import");

      const run = await api<{ started: boolean }>(`${route}/messages`, post({ text: "/skill hot-skill acceptance" }));
      expect(run.started).toBe(true);
      const ended = await waitUntil(() => stream.events.find((event) => event.type === "turn.end"), 10_000, "live skill invocation");
      expect(ended.type === "turn.end" && ended.reason).toBe("done");
    } finally {
      stream.close();
    }
  }, 20_000);

  test("installs a reviewed skill pack and resolves its exact app guide", async () => {
    const session = (await api<Array<{ id: string; cwd: string }>>("/api/sessions")).find((item) => item.cwd === workspace)!;
    const initial = await api<{ catalog: Array<{ target: { kind: string; id: string; version: string } }> }>(`/api/sessions/${session.id}/skillpacks`);
    const starter = initial.catalog.find((entry) => entry.target.id === "starter-engineering")!;
    const review = await api<{ reviewDigest: string; installable: boolean }>(`/api/sessions/${session.id}/skillpacks/preview`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: starter.target }),
    });
    expect(review.installable).toBe(true);
    await api(`/api/sessions/${session.id}/skillpacks/install`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: starter.target, reviewDigest: review.reviewDigest }),
    });
    const installed = await api<{ installed: Array<{ target: { id: string } }> }>(`/api/sessions/${session.id}/skillpacks`);
    expect(installed.installed.some((item) => item.target.id === "starter-engineering")).toBe(true);
    const stream = await openStream(session.id);
    try {
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "/skill guide harness@0.1.0" }),
      });
      const answer = await waitUntil(() => stream.events.find((e) => e.type === "message.end" && e.message.role === "assistant"), 15_000, "guide answer");
      expect(answer && answer.type === "message.end" ? JSON.stringify(answer.message.parts) : "").toContain("Chorux harness");
    } finally { stream.close(); }
    await api(`/api/sessions/${session.id}/skillpacks/uninstall`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: starter.target }),
    });
  });

  test("reviews installs enables and removes a data-only plugin", async () => {
    const session = (await api<Array<{ id: string; cwd: string }>>("/api/sessions")).find((item) => item.cwd === workspace)!;
    const pluginRoot = join(workspace, "test-plugin");
    mkdirSync(join(pluginRoot, ".chorux"), { recursive: true });
    mkdirSync(join(pluginRoot, "skills", "demo"), { recursive: true });
    writeFileSync(join(pluginRoot, ".chorux", "plugin.json"), JSON.stringify({
      manifestVersion: 1, id: "local/test-plugin", version: "1.0.0", engines: { chorux: ">=0.1.0" },
      contributes: {
        theme: { tokens: { "--test-plugin-accent": "#123456" } },
        commands: [{ id: "test-command", title: "Test command", prompt: "Reply with TEST_PLUGIN", tools: [] }],
        skills: { folder: "skills" },
      },
    }));
    writeFileSync(join(pluginRoot, "skills", "demo", "SKILL.md"), "---\nname: test-plugin-skill\ndescription: Test skill\n---\n# Test skill\n");
    const review = await api<{ id: string; contentHash: string; capabilities: string[] }>(`/api/sessions/${session.id}/plugins/prepare`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: pluginRoot }),
    });
    expect(review.capabilities.some((capability) => capability.includes("command"))).toBe(true);
    const pluginInstall = `/api/sessions/${session.id}/plugins/install`;
    const skillFile = join(pluginRoot, "skills", "demo", "SKILL.md");
    const original = readFileSync(skillFile, "utf8");
    const installReviewed = () => ({
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: pluginRoot, reviewedContentHash: review.contentHash }),
    });
    writeFileSync(skillFile, original + "\nChanged after review.\n");
    expect((await fetch(BASE + pluginInstall, installReviewed())).status).toBe(400);
    writeFileSync(skillFile, original);
    const installed = await api<{ id: string; enabled: boolean }>(pluginInstall, installReviewed());
    expect(installed.enabled).toBe(true);
    const extensions = await api<{ skills: Array<{ name: string; pluginId?: string }> }>(`/api/sessions/${session.id}/extensions`);
    expect(extensions.skills).toContainEqual(expect.objectContaining({ name: "test-plugin-skill", pluginId: installed.id }));
    const config = await api<{ commands: Array<{ name: string }>; pluginThemes: Array<{ variables: Record<string, string> }> }>("/api/config");
    expect(config.commands.some((command) => command.name === "test-command")).toBe(true);
    expect(config.pluginThemes.some((theme) => theme.variables["--test-plugin-accent"] === "#123456")).toBe(true);
    await api(`/api/sessions/${session.id}/plugins/uninstall`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: installed.id }),
    });
    const after = await api<{ installed: unknown[] }>(`/api/sessions/${session.id}/plugins`);
    expect(after.installed).toEqual([]);
  });
});

describe("Acceptance: ultracode + live canvas", () => {
  test("builds a dashboard, opens live preview, captures a checkpoint and verifies the served files", async () => {
    const session = await api<{ id: string }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workspace, mode: "build", title: "Dashboard preview" }),
    });
    const stream = await openStream(session.id);
    try {
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Build an interactive dashboard and start a live preview.", effort: "high" }),
      });

      await waitUntil(() => stream.events.find((e) => e.type === "preview.open"), 60_000, "preview.open");
      await waitUntil(() => stream.events.find((e) => e.type === "suggestions"), 60_000, "suggestions");
      await waitUntil(() => stream.events.find((e) => e.type === "turn.end" && e.reason === "done"), 60_000, "turn.end done");

      expect(existsSync(join(workspace, "dashboard/index.html"))).toBe(true);
      expect(readFileSync(join(workspace, "dashboard/index.html"), "utf8")).toContain("Revenue pulse");

      const checkpoints = await api<Array<{ id: string; commit: string }>>(`/api/sessions/${session.id}/checkpoints`);
      expect(checkpoints.length).toBeGreaterThanOrEqual(1);
      expect(checkpoints[0].commit.length).toBeGreaterThan(4);

      const tasks = await waitUntil(async () => {
        const res = await api<{ tasks: Array<{ status: string; port?: number }> }>(`/api/sessions/${session.id}/background`);
        return res.tasks.some((task) => task.status === "running" && task.port === DEMO_PORT) ? res.tasks : undefined;
      }, 5_000, "tracked preview process");
      expect(tasks.some((task) => task.status === "running" && task.port === DEMO_PORT)).toBe(true);

      const proxy = await waitUntil(async () => {
        const res = await fetch(`${BASE}/api/preview/proxy/${DEMO_PORT}/`).catch(() => null);
        return res?.ok ? res : undefined;
      }, 15_000, "preview proxy");
      const html = await proxy.text();
      expect(html).toContain("Chorux preview connected");
      expect(html).toContain("Revenue pulse");

      const suggestionEvents = stream.events.filter((e) => e.type === "suggestions") as Array<Extract<ChoruxEvent, { type: "suggestions" }>>;
      expect(suggestionEvents.at(-1)?.suggestions).toEqual([]);
      const view = await api<{ work: { state: string }; messages: ChatMessage[] }>(`/api/sessions/${session.id}`);
      expect(view.work.state).toBe("verified");
      expect(JSON.stringify(view.messages.at(-1)?.parts)).toContain("Dashboard ready");
    } finally {
      stream.close();
    }
  }, 100_000);

  test("opens workspace-relative artifacts and serves seekable video byte ranges", async () => {
    const session = await api<{ id: string }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workspace, title: "Canvas media fixture" }),
    });
    const path = "Demo file.mp4";
    const bytes = Buffer.alloc(5 * 1024 * 1024, 42);
    writeFileSync(join(workspace, path), bytes);
    const query = new URLSearchParams({ path, session: session.id });
    expect(await api(`/api/file?${query}`)).toMatchObject({ size: bytes.length, mediaType: "video/mp4" });
    const raw = `${BASE}/api/file/raw?${query}`;
    const partial = await fetch(raw, { headers: { range: "bytes=100-119" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 100-119/${bytes.length}`);
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(new Uint8Array(bytes.subarray(100, 120)));
    const unsatisfiable = await fetch(raw, { headers: { range: `bytes=${bytes.length}-` } });
    expect(unsatisfiable.status).toBe(416);
    await unsatisfiable.body?.cancel();
  });

  test("runs a 16-worker ultracode fleet with a mandatory adversarial verifier", async () => {
    const settings = await api<{ settings: { providers: Array<{ id: string; protocol: string }> } }>("/api/settings");
    const mockProvider = settings.settings.providers.find((p) => p.protocol === "mock")!;
    await api("/api/routes", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        worker: { model: "mock-fast-worker", providerId: mockProvider.id },
        verifier: { model: "mock-adversarial-review", providerId: mockProvider.id, effort: "standard" },
      }),
    });
    const sessions = await api<Array<{ id: string }>>("/api/sessions");
    const session = sessions[0];
    const stream = await openStream(session.id);
    const script = `
      const fleet = Array.from({ length: 16 }, (_, i) => spawnAgent({
        role: "Explore",
        label: i < 2 ? "matching label" : "probe-" + i,
        prompt: "Read-only reconnaissance. Probe module " + i + " and report its shape.",
        writeScope: [],
      }));
      const results = await Promise.all(fleet);
      return { summary: results.length + " probes complete" };
    `;
    try {
      await api(`/api/sessions/${session.id}/ultracode`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "Survey every module for the acceptance test", script }),
      });

      const finished = await waitUntil(
        () => stream.events.find((e) => e.type === "swarm.run" && e.run.state === "done"),
        120_000,
        "swarm run done",
      ) as Extract<ChoruxEvent, { type: "swarm.run" }>;

      expect(finished.run.workers.length).toBeGreaterThanOrEqual(17);
      const verifier = finished.run.workers.find((w) => w.role === "Verifier");
      expect(verifier).toBeTruthy();
      expect(finished.run.workers.filter((w) => w.role === "Explore").length).toBe(16);
      expect(finished.run.workers.filter((w) => w.role === "Explore").every((w) => w.model === "mock-fast-worker")).toBe(true);
      expect(verifier?.model).toBe("mock-adversarial-review");
      expect(stream.events.some((event) => event.type === "run.routes" && event.routes.some((route) =>
        route.role === "verifier" && route.model === "mock-adversarial-review" && route.effort === "standard"))).toBe(true);
      expect(finished.run.workers.every((w) => w.state === "done")).toBe(true);

      const workerEvents = stream.events.filter((e) => e.type === "swarm.worker");
      expect(workerEvents.length).toBeGreaterThanOrEqual(48);
      const workerSessions = finished.run.workers.map((worker) => worker.sessionId);
      expect(workerSessions.every(Boolean)).toBe(true);
      expect(new Set(workerSessions).size).toBe(finished.run.workers.length);
      for (const worker of finished.run.workers) {
        expect(workerEvents.some((event) => event.type === "swarm.worker"
          && event.worker.id === worker.id && event.worker.state === "running" && event.worker.sessionId === worker.sessionId)).toBe(true);
      }
      const twins = finished.run.workers.filter((worker) => worker.label === "matching label");
      expect(twins).toHaveLength(2);
      for (const [index, worker] of twins.entries()) {
        const child = await api<{ session: { meta: { parentSessionId: string } }; messages: ChatMessage[] }>(
          `/api/sessions/${worker.sessionId}`,
        );
        expect(child.session.meta.parentSessionId).toBe(session.id);
        expect(child.messages.some((message) => message.role === "user"
          && message.parts.some((part) => part.type === "text" && part.text.includes(`Probe module ${index} `)))).toBe(true);
      }

      const finalMessage = await waitUntil(
        () => stream.events.find((e) => e.type === "message.end" && e.message.meta?.kind === "ultracode"),
        60_000,
        "ultracode assistant message",
      ) as Extract<ChoruxEvent, { type: "message.end" }>;
      const text = finalMessage.message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      expect(text).toContain("Adversarial verification");
      expect(text).toContain("PASS");
      expect(text).toContain("Workers: 17");

      await waitUntil(() => stream.events.find((e) => e.type === "suggestions"), 30_000, "post-swarm suggestions");
      const saved = await api<{ workers: Array<{ sessionId?: string }> }>(`/api/ultracode/${finished.run.id}`);
      expect(saved.workers.map((worker) => worker.sessionId)).toEqual(workerSessions);
    } finally {
      await api("/api/routes", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ worker: { model: "" }, verifier: { model: "" } }),
      }).catch(() => undefined);
      stream.close();
    }
  }, 180_000);

  test("ultracode is one-shot and needs an explicit per-message flag", async () => {
    const created = await api<{ id: string }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "one-shot ultracode test" }),
    });
    const stream = await openStream(created.id);
    try {
      await api(`/api/sessions/${created.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "just a question about the idea", effort: "ultracode" }),
      });
      await waitUntil(
        () => stream.events.find((e) => e.type === "turn.end" && e.reason === "done"),
        20_000,
        "normal turn end",
      );
      expect(stream.events.some((e) => e.type === "swarm.run")).toBe(false);

      const startedAt = stream.events.length;
      const response = await api<{ started?: boolean; ultracode?: boolean; mode?: string }>(`/api/sessions/${created.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "survey the workspace", effort: "high", ultracode: true }),
      });
      expect(response).toEqual({ started: true, ultracode: true, mode: "solo" });
      await waitUntil(
        () => stream.events.slice(startedAt).find((event) => event.type === "turn.end" && event.reason === "done"),
        20_000,
        "focused Ultracode turn end",
      );
      expect(stream.events.slice(startedAt).some((event) => event.type === "swarm.run")).toBe(false);
    } finally {
      stream.close();
    }
  }, 60_000);
});

describe("Acceptance: responsive chat history", () => {
  test("paginates equal timestamps, omits hidden messages, and loads tool logs on demand", async () => {
    const database = new Storage(join(dataDir, "chorux.db"));
    const session = database.createSession({ cwd: workspace, title: "History fixture" });
    const fullOutput = "large tool result\n".repeat(20_000);
    try {
      for (let index = 0; index < 62; index++) {
        database.appendMessage({
          id: `${session.id}_${index}`, sessionId: session.id, role: "user",
          parts: [{ type: "text", text: index === 0 ? "Редкое Слово" : `History line ${index}` }],
          createdAt: index < 31 ? 1000 : 2000, meta: { hidden: index === 12 },
        });
      }
      database.appendMessage({
        id: `${session.id}_tool`, sessionId: session.id, role: "user", createdAt: 2000,
        meta: { kind: "tool_results" },
        parts: [{ type: "tool_result", name: "Bash", id: "long_output", content: fullOutput,
          attachments: [{ kind: "video", path: "https://example.test/media", label: "Launch.mp4", mediaType: "video/mp4" }] }],
      });
    } finally { database.close(); }

    const route = `/api/sessions/${session.id}`;
    const recent = await api<{ messages: ChatMessage[]; before?: string }>(`${route}?view=recent`);
    expect(recent.messages).toHaveLength(30);
    const part = recent.messages.at(-1)?.parts[0];
    expect(part?.type).toBe("tool_result");
    expect(part?.type === "tool_result" && part.content.length).toBeLessThan(500);
    expect(part).toMatchObject({ attachments: [{ kind: "video", label: "Launch.mp4", mediaType: "video/mp4" }] });
    const older = await api<typeof recent>(`${route}/history?before=${recent.before}`);
    const oldest = await api<typeof recent>(`${route}/history?before=${older.before}`);
    const ids = [...oldest.messages, ...older.messages, ...recent.messages].map((item) => item.id);
    expect(new Set(ids).size).toBe(62);
    expect(ids[0]).toBe(`${session.id}_0`);
    expect(ids).not.toContain(`${session.id}_12`);
    expect(oldest.before).toBeUndefined();
    const results = await api<Array<{ messageId: string }>>("/api/chat-search?q=" + encodeURIComponent("РЕДКОЕ слово"));
    expect(results.some((result) => result.messageId === ids[0])).toBe(true);
    const found = await api<typeof recent>(`${route}/history?through=${ids[0]}`);
    expect(found.messages.at(-1)?.id).toBe(ids[0]);
    const around = await api<typeof recent>(`${route}/history?around=${session.id}_29`);
    expect(around.messages.map(({ id }) => id)).toEqual(ids.slice(13, 43));
    expect(around.before).toBe(ids[13]);
    expect((await fetch(`${BASE}${route}/history?around=${session.id}_12`)).status).toBe(404);
    expect((await fetch(`${BASE}${route}/history?around=${session.id}_29&before=${ids[0]}`)).status).toBe(400);
    const tool = await api<{ content: string }>(`${route}/tool-output/${session.id}_tool/long_output`);
    expect(tool.content).toBe(fullOutput);
    const meta = await api<typeof recent>(`${route}?view=meta`);
    expect(meta.messages).toEqual([]);
    const foreignSession = await api<Array<{ id: string }>>("/api/sessions");
    const unrelated = foreignSession.find((item) => item.id !== session.id)!;
    const foreign = await fetch(`${BASE}/api/sessions/${unrelated.id}/tool-output/${session.id}_tool/long_output`);
    expect(foreign.status).toBe(404);
  });

  test("recent view and history pagination deliver multiple visible turns across heavy tool activity", async () => {
    const database = new Storage(join(dataDir, "chorux.db"));
    const session = database.createSession({ cwd: workspace, title: "Dense tool turns" });
    try {
      for (let t = 1; t <= 6; t++) {
        const base = t * 10_000;
        database.appendMessage({
          id: `${session.id}_u${t}`, sessionId: session.id, role: "user", createdAt: base,
          parts: [{ type: "text", text: `Prompt ${t}` }],
        });
        for (let step = 0; step < 18; step++) {
          database.appendMessage({
            id: `${session.id}_tc_${t}_${step}`, sessionId: session.id, role: "assistant",
            createdAt: base + step * 2 + 1, turn: step + 1,
            parts: [
              { type: "thinking", text: `Thinking ${t}.${step}` },
              { type: "tool_call", id: `call_${t}_${step}`, name: "Read", input: { file_path: "README.md" } },
            ],
          });
          database.appendMessage({
            id: `${session.id}_tr_${t}_${step}`, sessionId: session.id, role: "user",
            createdAt: base + step * 2 + 2, turn: step + 1, meta: { kind: "tool_results" },
            parts: [{ type: "tool_result", id: `call_${t}_${step}`, name: "Read", content: "ok" }],
          });
        }
        database.appendMessage({
          id: `${session.id}_a${t}`, sessionId: session.id, role: "assistant",
          createdAt: base + 100, parts: [{ type: "text", text: `Reply ${t}` }],
        });
      }
    } finally { database.close(); }

    const route = `/api/sessions/${session.id}`;
    const recent = await api<{ messages: ChatMessage[]; before?: string }>(`${route}?view=recent`);
    const visibleUserInRecent = recent.messages.filter((m) => m.role === "user" && m.meta?.kind !== "tool_results");
    expect(visibleUserInRecent.length).toBeGreaterThanOrEqual(3);
    expect(recent.messages[0]?.id).toBe(`${session.id}_u4`);

    const older = await api<typeof recent>(`${route}/history?before=${recent.before}`);
    const visibleUserInOlder = older.messages.filter((m) => m.role === "user" && m.meta?.kind !== "tool_results");
    expect(visibleUserInOlder.length).toBeGreaterThanOrEqual(3);
    expect(older.messages.some((m) => m.id === `${session.id}_u1`)).toBe(true);
    expect(older.before).toBeUndefined();
  });

  test("streams phase events and retains a measured completion summary", async () => {
    const session = await api<{ id: string }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workspace }),
    });
    const stream = await openStream(session.id);
    try {
      await api(`/api/sessions/${session.id}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "https://example.invalid/notes Please, map the directory and report observations." }),
      });
      const summary = await waitUntil(() => {
        const event = stream.events.find((entry) => entry.type === "run.summary");
        return event?.type === "run.summary" ? event.summary : undefined;
      }, 6_000, "run summary");
      expect(summary.reason).toBe("done");
      expect(summary.firstTokenMs).toBeGreaterThanOrEqual(0);
      expect(stream.events.some((event) => event.type === "run.progress" && event.progress.phase === "provider")).toBe(true);
      const restored = await api<{ summary: RunSummary; session: { title: string } }>(`/api/sessions/${session.id}?view=recent`);
      expect(restored.summary).toEqual(summary);
      expect(restored.session.title).toBe("map the directory and report observations");
    } finally { stream.close(); }
  });
});


test("the run CLI uses the desktop session, stream and privacy-preserving export", async () => {
  async function cli(...args: string[]): Promise<unknown[]> {
    const child = Bun.spawn(["bun", "scripts/chorux.ts", "--url", BASE, "--timeout", "10", ...args], {
      cwd: REPO, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(stderr || stdout);
    return stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }
  const prompt = "Fixture private prompt for the CLI export";
  const started = (await cli("start", "--cwd", workspace, "--detach", prompt))[0] as { sessionId: string };
  const id = started.sessionId;
  await waitUntil(async () => {
    const status = (await cli("status", id))[0] as { running: boolean; result?: { reason: string } };
    return !status.running && status.result?.reason === "done" ? status : undefined;
  }, 8000, "CLI run completion");
  expect(await cli("stream", id, "--json")).toMatchObject([{ sessionId: id, running: false }]);
  const privateExport = (await cli("export", id))[0] as { events: Array<{ type: string }> };
  expect(privateExport.events.some((event) => event.type === "turn.end")).toBe(true);
  expect(JSON.stringify(privateExport)).not.toContain(prompt);
  expect(JSON.stringify(await cli("export", id, "--transcript"))).toContain(prompt);
  expect(await cli("cancel", id)).toMatchObject([{ sessionId: id, running: false }]);
}, 18_000);

test("a recipe uses the chat API and stays blocked without required evidence", async () => {
  const cwd = join(workspace, "qa-recipe");
  mkdirSync(cwd, { recursive: true });
  const session = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const path = "/api/sessions/" + session.id;
  const send = (text: string) => api<{ started: boolean }>(path + "/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
  });
  expect((await send("/recipe")).started).toBe(false);
  expect((await send("/recipe qa Confirm the empty project report")).started).toBe(true);
  const finished = await waitUntil(async () => {
    const info = await api<{ running: boolean; work?: WorkRun; summary?: RunSummary }>(path + "?view=meta");
    return info.running || !info.summary?.recipe ? undefined : info;
  }, 10_000, "QA recipe finished");
  expect(finished.summary?.recipe).toEqual({ id: "qa", version: 1, owner: "Chorux" });
  expect(finished.work).toMatchObject({ state: "blocked", detail: "This recipe requires a passing local project check." });
});

test("headless CI exports a redacted run and cancels its isolated provider request", async () => {
  const cwd = join(workspace, "ci-job");
  mkdirSync(cwd, { recursive: true });
  const artifact = join(dataDir, "isolated-ci-result.json");
  const command = [process.execPath, join(REPO, "scripts", "chorux-ci.ts"),
    "--cwd", cwd, "--artifact", artifact, "--timeout", "20"];
  const runner = Bun.spawn([...command, "Explain the private-fixture-task marker."], {
    env: { ...process.env, CHORUX_PROVIDER: "mock" }, stdout: "pipe", stderr: "pipe",
  });
  const [code, output] = await Promise.all([runner.exited, new Response(runner.stderr).text()]);
  expect({ code, output }).toEqual({ code: 0, output: "" });
  const report = readFileSync(artifact, "utf8");
  expect(JSON.parse(report)).toMatchObject({ state: "passed", workState: "done",
    trace: { version: 1, events: expect.any(Array) } });
  expect(report).not.toContain("private-fixture-task");
  expect(JSON.parse(report).trace).not.toHaveProperty("messages");

  const arrived = Promise.withResolvers<void>();
  const model = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      arrived.resolve();
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) { stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const active = Bun.spawn([...command, "Wait for the temporary provider stream."], {
    env: { ...process.env, CHORUX_PROVIDER: "custom", CUSTOM_API_KEY: "fixture", CHORUX_MODEL: "ci-fixture",
      CHORUX_PROVIDER_BASE_URL: model.url.href },
    stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  try {
    await Promise.race([arrived.promise, active.exited.then(async () => { throw new Error(await new Response(active.stderr).text()); })]);
    active.kill("SIGTERM");
    expect(await active.exited).toBe(130);
    expect(JSON.parse(readFileSync(artifact, "utf8"))).toMatchObject({
      state: "cancelled", reason: "aborted", workState: "stopped",
      trace: { events: expect.arrayContaining([expect.objectContaining({ type: "turn.end", state: "aborted" })]) },
    });
  } finally {
    model.stop(true);
    if (active.exitCode === null) { active.kill("SIGKILL"); await active.exited; }
  }
}, 20_000);

test("CI rejects a stale checkout even when the model finishes successfully", async () => {
  const cwd = join(workspace, "ci-checkout");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Chorux CI", "-c", "user.email=ci@example.test", ...args],
    { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(cwd, "main.txt"), "fixture");
  git("add", "main.txt");
  git("commit", "-qm", "first");
  const expected = git("rev-parse", "HEAD");

  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    started.resolve();
    await response.promise;
    const chunk = { choices: [{ finish_reason: "stop", delta: { content: "Local fixture inspected." } }],
      usage: { prompt_tokens: 120, completion_tokens: 30 } };
    return new Response("data: " + JSON.stringify(chunk) + "\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const artifact = join(dataDir, "isolated-ci-checkout.json");
  const child = Bun.spawn([process.execPath, join(REPO, "scripts","chorux-ci.ts"), "--cwd", cwd, "--artifact", artifact,
    "--timeout", "20", "--token-limit", "20000", "--expected-sha", expected, "Inspect the current checkout."], {
    env: { ...process.env, CHORUX_PROVIDER: "custom", CUSTOM_API_KEY: "fixture", CHORUX_MODEL: "ci-fixture",
      CHORUX_PROVIDER_BASE_URL: model.url.href }, stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  try {
    await Promise.race([started.promise, child.exited.then(async () => { throw new Error(await new Response(child.stderr).text()); })]);
    git("commit", "--allow-empty", "-qm", "moved during check");
    const changed = git("rev-parse", "HEAD");
    response.resolve();
    expect(await child.exited).toBe(1);
    expect(JSON.parse(readFileSync(artifact, "utf8"))).toMatchObject({
      state: "failed", reason: "done",
      trace: { result: { usage: { tokenLimit: 20_000 } } },
      checkout: { expected, before: { sha: expected, dirty: false }, after: { sha: changed, dirty: false } },
    });
  } finally {
    response.resolve();
    model.stop(true);
    if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
  }
}, 20_000);

test("repository rules apply inside subprojects and can only narrow local settings", async () => {
  const root = join(workspace, "repository-policy");
  const cwd = join(root, "apps", "client");
  const directory = join(root, ".chorux");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  const file = join(directory, "project-policy.json");
  writeFileSync(file, JSON.stringify({ version: 1, deniedTools: ["Browser"], externalTools: false,
    modelConnections: ["mock", "reviewer"], runTokenLimit: 10_000 }));
  const session = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const path = "/api/sessions/" + session.id;
  const local = { ...DEFAULT_PROJECT_POLICY, deniedTools: ["WebFetch"], runTokenLimit: 30_000, modelConnections: ["mock", "other"] };
  const response = await api(path + "/project-policy", {
    method: "PUT", headers: { "content-type": "application/json", "x-chorux-project-policy": "1" }, body: JSON.stringify(local),
  });
  expect(response).toMatchObject({ policy: local, effective: { deniedTools: ["Browser", "WebFetch"], externalTools: false,
    modelConnections: ["mock"], runTokenLimit: 10_000 }, repository: { path: expect.stringContaining("/repository-policy/.chorux/project-policy.json") } });
  await api(path + "/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "/doctor browser" }) });
  const transcript = await api<{ messages: ChatMessage[] }>(path + "?view=recent");
  expect(transcript.messages.at(-1)?.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("Project rule blocks Browser") });
  writeFileSync(file, "{malformed");
  const failed = await api(path + "/project-policy");
  expect(failed).toMatchObject({ effective: { modelConnections: [], externalTools: false }, repository: { error: expect.stringContaining("invalid") } });
  rmSync(file);
  expect(await api(path + "/project-policy")).toMatchObject({ policy: local, effective: local });
});

test("diagnoses a model or integration from chat without starting a model run", async () => {
  const cwd = join(workspace, "doctor-fixture");
  mkdirSync(cwd, { recursive: true });
  const session = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, title: "Doctor fixture" }),
  });
  const path = "/api/sessions/" + session.id;
  const submit = (text: string) => api<{ handled: boolean; started: boolean }>(path + "/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
  });
  const reply = async () => (await api<{ messages: ChatMessage[] }>(path + "?view=recent")).messages.at(-1);
  expect(await submit("/doctor model")).toEqual({ handled: true, started: false });
  expect((await reply())?.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("offline demo") });
  expect(await submit("/doctor supabase")).toMatchObject({ started: false });
  expect((await reply())?.meta?.integrationPanel).toBe("supabase");
  await api(path + "/project-policy", {
    method: "PUT", headers: { "content-type": "application/json", "x-chorux-project-policy": "1" },
    body: JSON.stringify({ ...DEFAULT_PROJECT_POLICY, deniedTools: ["Browser"] }),
  });
  expect(await submit("/doctor browser")).toMatchObject({ started: false });
  expect((await reply())?.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("Project rule blocks Browser") });
  await api(path + "/project-policy", {
    method: "PUT", headers: { "content-type": "application/json", "x-chorux-project-policy": "1" },
    body: JSON.stringify(DEFAULT_PROJECT_POLICY),
  });
});

test("resolves integration conflicts without applying an unverified commit", async () => {
  const cwd = join(workspace, "integration-conflicts");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const file = "conflict.txt";
  writeFileSync(join(cwd, file), "base\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const manager = new WorktreeManager(cwd);
  const candidate = await manager.createAsync("conflict-integration");
  const ours = await manager.createAsync("conflict-ours");
  const incoming = await manager.createAsync("conflict-incoming");
  writeFileSync(join(ours.path, file), "ours\n");
  writeFileSync(join(incoming.path, file), "incoming\n");
  expect(manager.commitAndMerge(ours, "ours", { into: candidate, scope: [file] }).merged).toBe(true);
  expect(manager.commitAndMerge(incoming, "incoming", { into: candidate, scope: [file] }).merged).toBe(false);
  const { id } = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const database = new Storage(join(dataDir, "chorux.db"));
  try {
    database.setKV("swarm:conflict-fixture", {
      id: "conflict-fixture", sessionId: id, startedAt: Date.now(), state: "failed", workers: [], stats: {},
      scriptName: "fixture", verified: false, integration: { ...candidate, targetBranch: manager.projectBranch(), state: "conflicted" },
    });
  } finally { database.close(); }
  const route = "/api/ultracode/conflict-fixture/integration";
  const data = await api<{ conflicts: { head: string; mergeHead: string }; versions: unknown }>(route + "?path=" + file);
  expect(data.versions).toMatchObject({ path: file, text: { base: "base\n", ours: "ours\n", theirs: "incoming\n" } });
  const headers = { "content-type": "application/json", "x-chorux-integration-apply": "1" };
  const revision = { head: data.conflicts.head, mergeHead: data.conflicts.mergeHead };
  expect((await fetch(BASE + route + "/resolve", {
    method: "POST", headers, body: JSON.stringify({ ...revision, head: "stale", path: file, choose: "base" }),
  })).status).toBe(409);
  await api(route + "/resolve", { method: "POST", headers, body: JSON.stringify({ ...revision, path: file, choose: "base" }) });
  expect(readFileSync(join(candidate.path, file), "utf8")).toBe("base\n");
  const finished = await api<{ integration: { state: string; commit: string } }>(route + "/resolve", {
    method: "POST", headers, body: JSON.stringify({ ...revision, finish: true }),
  });
  expect(finished.integration.state).toBe("unverified");
  expect((await fetch(BASE + route + "/apply", {
    method: "POST", headers, body: JSON.stringify({ commit: finished.integration.commit }),
  })).status).toBe(409);
  expect(git("rev-parse", "HEAD")).toBe(base);
}, 25_000);

test("exports a local PR draft and findings tied to the verified integration commit", async () => {
  const cwd = join(workspace, "pr-draft");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args],
    { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(cwd, "module.ts"), "export const value = 1;\n");
  git("add", "module.ts");
  git("commit", "-qm", "base");
  const manager = new WorktreeManager(cwd);
  const targetBranch = manager.projectBranch();
  const integration = await manager.createAsync("pr-draft-integration");
  const file = join(integration.path, "module.ts");
  writeFileSync(file, "export const value = 2;\n");
  git("-C", integration.path, "add", "module.ts");
  git("-C", integration.path, "commit", "-qm", "candidate");
  const headSha = git("-C", integration.path, "rev-parse", "HEAD");
  const basis = await captureEvidenceBasis(integration.path);
  expect(basis?.revision).toBe(headSha);
  const { id } = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const finding = { file: "module.ts", line: 1, severity: "important", title: "Review the updated default", detail: "A caller expects a smaller value." };
  const db = new Storage(join(dataDir, "chorux.db"));
  try {
    db.setKV("swarm:pr-fixture", { id: "pr-fixture", sessionId: id, state: "done", workers: [], startedAt: Date.now(),
      scriptName: "fixture", stats: {}, task: "Change the default", verified: true,
      integration: { ...integration, targetBranch, commit: headSha, state: "ready" },
    });
    db.appendMessage({ id: "pr-review", sessionId: id, role: "user", createdAt: Date.now(),
      parts: [{ type: "tool_result", id: "pr-finding", name: "Workflow", content: "Review output",
        metadata: { independentReview: { findings: [finding] } } }] });
    const work = beginWork(db, id, "review", "Check the commit");
    changeWork(db, id, work.id, { evidenceBasis: basis, evidence: [{
      id: "independent-review", label: "Review", status: "captured", reviewVerdict: "findings", revision: work.revision, at: Date.now(),
      messageId: "pr-review", toolCallId: "pr-finding", check: { cwd: ".", durationMs: 10, basis },
    }] });
  } finally { db.close(); }
  const route = "/api/ultracode/pr-fixture/integration/pr-draft";
  const draft = await api<{ key: string; headSha: string; body: string }>(route);
  expect(draft).toMatchObject({ title: "Change the default", draft: true, headSha, baseSha: integration.base, base: targetBranch, findings: [finding] });
  expect(draft.body).toContain("module.ts:1");
  expect((await api<typeof draft>(route)).key).toBe(draft.key);
  writeFileSync(file, "export const value = 999;\n");
  expect((await fetch(BASE + route)).status).toBe(409);
});

test("exports local latency percentiles with an allowlisted sample shape", async () => {
  const headers = { "content-type": "application/json", "x-chorux-performance": "1" };
  const record = (data: unknown) => fetch(BASE + "/api/performance", { method: "POST", headers, body: JSON.stringify(data) });
  expect((await fetch(BASE + "/api/performance")).status).toBe(403);
  expect((await record({ metric: "unrecognized", ms: 17 })).status).toBe(400);
  for (const ms of [10, 25, 180, 500]) {
    const response = await record({ metric: "chat_stream_reconnect", ms, transcript: "discarded input" });
    expect(response.status).toBe(204);
  }
  const metrics = await api<{ summary: Array<Record<string, unknown>>; samples: Array<Record<string, unknown>> }>("/api/performance", { headers });
  expect(metrics.summary.find((entry) => entry.metric === "chat_stream_reconnect")).toMatchObject({ count: 4, p50Ms: 25, p95Ms: 500 });
  expect(metrics.summary.some((entry) => entry.metric === "provider_first_token")).toBe(true);
  expect(metrics.samples.every((entry) => Object.keys(entry).sort().join(",") === "at,metric,ms")).toBe(true);
}, 12_000);

test("saves rules to a project and blocks a model connection before streaming", async () => {
  const cwd = join(workspace, "project-policy");
  mkdirSync(cwd);
  const create = () => api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const first = await create();
  const second = await create();
  const policy = { ...DEFAULT_PROJECT_POLICY, modelConnections: [], deniedTools: ["Browser"] };
  const request = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(policy) };
  const settings = `/api/sessions/${first.id}/project-policy`;
  expect((await fetch(BASE + settings, request)).status).toBe(403);
  await api(settings, { ...request, headers: { ...request.headers, "x-chorux-project-policy": "1" } });
  expect(await api(`/api/sessions/${second.id}/project-policy`)).toMatchObject({ policy });
  const feed = await openStream(second.id);
  try {
    await api(`/api/sessions/${second.id}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Hello" }),
    });
    const failure = await waitUntil(() => feed.events.find((event) => event.type === "run.summary"), 8000, "blocked model connection");
    expect(failure).toMatchObject({ summary: { reason: "error", failure: { code: "policy_blocked" } } });
    expect(feed.events.some((event) => event.type === "message.delta")).toBe(false);
  } finally { feed.close(); }
}, 12_000);

test("opening an idle chat publishes stale proof when source changed outside Chorux", async () => {
  const cwd = join(workspace, "evidence-project");
  mkdirSync(cwd);
  const file = join(cwd, "main.ts");
  writeFileSync(file, "const x = 1;");
  const basis = await captureEvidenceBasis(cwd);
  expect(basis?.digest).toHaveLength(64);
  const { id } = await api<{ id: string }>("/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd }),
  });
  const database = new Storage(join(dataDir, "chorux.db"));
  try {
    const work = beginWork(database, id, "chat", "Check the project");
    changeWork(database, id, work.id, {
      state: "verified", evidenceBasis: basis, files: ["main.ts"],
      evidence: [{ id: "check", label: "test", status: "passed", at: Date.now(), revision: 0,
        check: { cwd: ".", durationMs: 35, exitCode: 0, basis } }],
    });
  } finally { database.close(); }
  const stream = await openStream(id);
  try {
    writeFileSync(file, "const x = 2;");
    await api(`/api/sessions/${id}?view=recent`);
    const stale = await waitUntil(() => stream.events.find((event) => event.type === "work.updated" && event.work.state === "blocked"),
      8000, "stale verification");
    if (stale.type !== "work.updated") throw new Error("Expected work update");
    expect(stale.work.evidenceBasis?.digest).not.toBe(basis?.digest);
    const detail = await api<{ work: WorkRun }>(`/api/sessions/${id}?view=meta`);
    expect(detail.work.state).toBe("blocked");
    expect(detail.work.evidence[0]?.check?.basis?.digest).toBe(basis?.digest);
  } finally { stream.close(); }
}, 12_000);

describe("Acceptance: session event recovery", () => {
  test("replays missed frames in order and journals the completed run", async () => {
    const create = () => api<{ id: string }>("/api/sessions", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: workspace }),
    });
    const { id } = await create();
    const path = `/api/sessions/${id}`;
    const send = (target: string, text: string) => api(target + "/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
    });
    const first = await openStream(id);
    let after: number;
    try {
      await send(path, "First query");
      await waitUntil(() => first.events.find((event) => event.type === "turn.end"), 8000, "first turn");
      expect(first.mode).toBe("snapshot");
      after = first.sequences.at(-1)!;
    } finally { first.close(); }

    const other = (await create()).id;
    await send(`/api/sessions/${other}`, "A separate chat");
    await send(path, "Second query");
    const second = await openStream(id, after);
    try {
      await waitUntil(() => second.events.find((event) => event.type === "turn.end"), 8000, "replayed turn");
      expect(second.mode).toBe("replay");
      expect(second.sequences.every((sequence, index, all) => sequence > (all[index - 1] ?? after))).toBe(true);
      expect(second.events.filter((event) => event.type === "turn.start")).toHaveLength(1);
      expect(second.events.some((event) => "sessionId" in event && event.sessionId === other)).toBe(false);
      const journal = await api<{ cursor: number; events: Array<{ type: string; sequence: number; runId?: string }> }>(path + "/run-events?after=" + after);
      expect(journal.events.filter((event) => event.type === "turn.start")).toHaveLength(1);
      expect(journal.events.some((event) => event.type === "turn.end" && event.runId?.startsWith("work_"))).toBe(true);
      expect(journal.events.at(-1)?.sequence).toBe(journal.cursor);
    } finally { second.close(); }
  }, 20_000);
});
