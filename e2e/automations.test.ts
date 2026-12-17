import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Storage } from "@chorux/storage";
import { missionKey, type Mission } from "../apps/server/src/missions";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
// Own port range so this suite never collides with e2e/acceptance.test.ts.
const PORT = 4900 + Math.floor(Math.random() * 200);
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

async function call(path: string, method: string, payload?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: payload === undefined ? undefined : { "content-type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${text.slice(0, 600)}`);
  return body as T;
}

const req = (method: string, payload?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload ?? {}),
});

interface AutomationView {
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  scheduleKind: string;
  scheduleTime: string;
  cron: string | null;
  enabled: boolean;
  precheck: string | null;
  reuseSession: boolean;
  model: string | null;
  providerId?: string | null;
  webhookConfigured?: boolean;
  webhookPath?: string;
  webhookSecret?: string;
  pinnedSessionId: string | null;
  lastRunAt: number;
  lastOutcome: string | null;
  lastError: string | null;
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-e2e-auto-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-e2e-auto-work-"));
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

describe("Automations: API validation", () => {
  test("rejects invalid kinds, crons, times and workspaces; accepts a valid cron", async () => {
    const base = { name: "invalid", prompt: "say hi", cwd: workspace };
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "sometimes" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "cron", cron: "61 * * * *" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "cron" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "daily" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "daily", scheduleTime: "25:00" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { ...base, scheduleKind: "hourly", effort: "turbo" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { name: "x", prompt: "y", cwd: "/definitely/not/here", scheduleKind: "hourly" })).status).toBe(400);
    expect((await call("/api/automations", "POST", { prompt: "y", cwd: workspace, scheduleKind: "hourly" })).status).toBe(400);
    expect((await call("/api/automations/nope/run", "POST")).status).toBe(404);
    expect((await call("/api/automations/nope", "PATCH", { enabled: false })).status).toBe(404);

    const ok = await call("/api/automations", "POST", {
      ...base, name: "valid cron", scheduleKind: "cron", cron: "*/15 9-17 * * 1-5",
    });
    expect(ok.status).toBe(201);
    expect(ok.body.scheduleKind).toBe("cron");
    expect(ok.body.cron).toBe("*/15 9-17 * * 1-5");
    expect(ok.body.enabled).toBe(true);
  });
});

describe("Automations: runs", () => {
  test("a failed precheck records a skipped run and never touches the model", async () => {
    // enabled:false keeps the 30s scheduler sweep out of the way — the run
    // below is manual, which ignores both schedule and enabled.
    const created = await api<AutomationView>("/api/automations", req("POST", {
      name: "guard fails", cwd: workspace, prompt: "Reply with a single word.",
      scheduleKind: "hourly", precheck: "exit 1", enabled: false,
    }));
    expect(created.id).toBeTruthy();

    const started = await call(`/api/automations/${created.id}/run`, "POST");
    expect(started.status).toBe(202);
    expect(started.body.started).toBe(true);

    const row = await waitUntil(async () => {
      const list = await api<AutomationView[]>("/api/automations");
      const found = list.find((a) => a.id === created.id);
      return found?.lastOutcome === "skipped" ? found : undefined;
    }, 20_000, "automation to be skipped");

    expect(row.lastError).toContain("precheck failed");

    // The automation's (empty) session exists, but no message was ever produced.
    const sessions = await api<Array<{ id: string; title: string }>>("/api/sessions");
    const automationSessions = sessions.filter((s) => s.title.startsWith("automation: "));
    expect(automationSessions.length).toBeGreaterThan(0);
    for (const s of automationSessions) {
      const detail = await api<{ messages: unknown[] }>(`/api/sessions/${s.id}`);
      expect(detail.messages.length).toBe(0);
    }
  });

  test("a passing precheck runs the agent in a pinned automation session", async () => {
    const created = await api<AutomationView>("/api/automations", req("POST", {
      name: "guard passes", cwd: workspace, prompt: "Reply with one short sentence.",
      scheduleKind: "hourly", precheck: "exit 0",
    }));
    expect(created.enabled).toBe(true);

    const started = await call(`/api/automations/${created.id}/run`, "POST");
    expect(started.status).toBe(202);

    const session = await waitUntil(async () => {
      const sessions = await api<Array<{ id: string; title: string }>>("/api/sessions");
      return sessions.find((s) => s.title === `automation: ${created.name}`);
    }, 30_000, "automation session to appear");

    await waitUntil(async () => {
      const detail = await api<{ messages: Array<{ role: string }> }>(`/api/sessions/${session.id}`);
      return detail.messages.some((m) => m.role === "assistant") ? detail : undefined;
    }, 60_000, "assistant message in the automation session");

    const done = await waitUntil(async () => {
      const list = await api<AutomationView[]>("/api/automations");
      const found = list.find((a) => a.id === created.id);
      return found?.lastOutcome === "succeeded" ? found : undefined;
    }, 30_000, "automation to succeed");
    expect(done.lastError).toBeNull();
    expect(done.pinnedSessionId).toBe(session.id);
  });

  test("signed webhooks trigger a run with the automation's pinned model", async () => {
    const settings = await api<{ settings: { providers: Array<{ id: string; protocol: string }> } }>("/api/settings");
    const mockProvider = settings.settings.providers.find((p) => p.protocol === "mock")!;
    const created = await api<AutomationView>("/api/automations", req("POST", {
      name: "webhook runner", cwd: workspace, prompt: "Reply with one short sentence.",
      scheduleKind: "hourly", enabled: false, webhook: true,
      model: "mock-webhook-model", providerId: mockProvider.id,
    }));
    expect(created.webhookConfigured).toBe(true);
    expect(created.webhookSecret).toBeTruthy();
    const list = await api<AutomationView[]>("/api/automations");
    expect(list.find((a) => a.id === created.id)?.webhookSecret).toBeUndefined();

    const path = created.webhookPath!;
    const body = JSON.stringify({ source: "test" });
    const timestamp = String(Date.now());
    const signature = createHmac("sha256", created.webhookSecret!).update(`${timestamp}.${body}`).digest("hex");
    const invalid = await fetch(`${BASE}${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-chorux-timestamp": timestamp, "x-chorux-signature": "bad" }, body,
    });
    expect(invalid.status).toBe(401);
    const valid = await fetch(`${BASE}${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-chorux-timestamp": timestamp, "x-chorux-signature": signature }, body,
    });
    expect(valid.status).toBe(202);

    const done = await waitUntil(async () => {
      const rows = await api<AutomationView[]>("/api/automations");
      const found = rows.find((a) => a.id === created.id);
      return found?.lastOutcome === "succeeded" ? found : undefined;
    }, 30_000, "webhook automation to succeed");
    expect(done.pinnedSessionId).toBeTruthy();
    const detail = await api<{ session: { model?: string; meta: Record<string, unknown> } }>(`/api/sessions/${done.pinnedSessionId}`);
    expect(detail.session.model).toBe("mock-webhook-model");
    expect(detail.session.meta.providerId).toBe(mockProvider.id);
  });

  test("PATCH disables, DELETE removes, and both are visible in the list", async () => {
    const list = await api<AutomationView[]>("/api/automations");
    const target = list.find((a) => a.name === "guard passes");
    expect(target).toBeTruthy();

    const patched = await call(`/api/automations/${target!.id}`, "PATCH", { enabled: false });
    expect(patched.status).toBe(200);
    expect(patched.body.enabled).toBe(false);
    const afterPatch = await api<AutomationView[]>("/api/automations");
    expect(afterPatch.find((a) => a.id === target!.id)?.enabled).toBe(false);

    const deleted = await call(`/api/automations/${target!.id}`, "DELETE");
    expect(deleted.status).toBe(200);
    expect(deleted.body.ok).toBe(true);
    const afterDelete = await api<AutomationView[]>("/api/automations");
    expect(afterDelete.some((a) => a.id === target!.id)).toBe(false);
    expect((await call(`/api/automations/${target!.id}/run`, "POST")).status).toBe(404);
    expect((await call(`/api/automations/${target!.id}`, "DELETE")).status).toBe(404);
  });
});

test("mission starts on its own, uses a private worker, and reports back to the bot", async () => {
  const { bots } = await api<{ bots: { id: string; isChief?: boolean }[] }>("/api/bots");
  const chief = bots.find(b => b.isChief)!;
  const path = "/api/bots/" + chief.id + "/routines";
  const { routine } = await api<{ routine: AutomationView }>(path, req("POST", {
    name: "Mission smoke test", missionKind: "monitor", prompt: "Say hello", cwd: workspace,
    scheduleKind: "hourly", scheduleTime: "00:00",
  }));
  try {
    expect(routine.pinnedSessionId).toBeNull();
    const row = await waitUntil(async () => {
      const { routines } = await api<{ routines: (AutomationView & { mission?: { history: unknown[] } })[] }>(path);
      return routines.find(r => r.id === routine.id && r.mission?.history.length);
    }, 42000, "first automatic mission check");
    expect(row.lastOutcome).toBe("succeeded");
    const { bots: current } = await api<{ bots: { id: string; sessionId: string }[] }>("/api/bots");
    const chat = current.find(b => b.id === chief.id)!.sessionId;
    expect(row.pinnedSessionId).not.toBe(chat);
    const detail = await api<{ messages: { id: string; meta?: { automationId?: string } }[] }>("/api/sessions/" + chat);
    const report = detail.messages.find(m => m.meta?.automationId === routine.id)!;
    expect(report).toBeDefined();
    const db = new Storage(join(dataDir, "chorux.db"));
    try {
      const key = missionKey(routine.id);
      const read = () => db.getKV<Mission | null>(key, null)!;
      const feedback = "/api/sessions/" + chat + "/messages/" + report.id + "/reaction";
      expect((await call(feedback, "POST", { reaction: "👎" })).status).toBe(200);
      expect(read().feedback?.[0]?.preference).toBe("less");
      await call(feedback, "POST", { reaction: "👎" });
      expect(read().feedback).toEqual([]);

      // Simulate the handoff saved after the browser requested operator input.
      db.setKV(key, { ...read(), waitingForBrowser: true });
      db.setKV("bot:waiting-browser:" + chief.id, routine.id);
      const resumed = await call("/api/bots/" + chief.id + "/browser/continue", "POST");
      expect(resumed.body.resumed).toBeTrue();
      await waitUntil(() => read().history.length === 2 ? true : undefined, 6000, "resumed mission");
      expect(read().waitingForBrowser).toBeFalse();
      expect(db.getAutomation(routine.id)?.pinnedSessionId).toBe(row.pinnedSessionId);
    } finally { db.close(); }
  } finally { await call(path + "/" + routine.id, "DELETE"); }
}, 50000);
