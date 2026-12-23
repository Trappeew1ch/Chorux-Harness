import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage, Session } from "@chorux/core";
import type { QueryEngine } from "@chorux/engine";
import type { LlmProvider } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { BOTS_KV_KEY, createBotProfile, listFromKv, seedBots, type BotProfile } from "../src/bots";
import { BotTeamService } from "../src/bot-team-service";
import type { BotConnectorsManager } from "../src/connectors";

import type { BotTeamServiceDeps } from "../src/bot-team-service";

function setupTeamEnv(
  onEngineRun?: (sessionId: string, prompt: string, storage: Storage) => Promise<void> | void,
  extraDeps?: Partial<Pick<BotTeamServiceDeps, "getBudgetStatus" | "onWorkChanged" | "onAsyncWorkSettled" | "defaultModelBinding">>,
) {
  const dir = mkdtempSync(join(tmpdir(), "chorux-team-"));
  const storage = new Storage(join(dir, "team.db"));
  const botStore = {
    listBots: () => listFromKv(storage),
    getBot: (botId: string) => listFromKv(storage).find((b) => b.id === botId) ?? null,
    saveBot: (bot: BotProfile) => {
      const next = listFromKv(storage).filter((b) => b.id !== bot.id);
      next.push(bot);
      storage.setKV(BOTS_KV_KEY, next);
    },
    deleteBot: (botId: string) => {
      const before = listFromKv(storage);
      storage.setKV(BOTS_KV_KEY, before.filter((b) => b.id !== botId));
      return before.length !== listFromKv(storage).length;
    },
    getSession: (id: string) => storage.getSession(id),
  };

  seedBots(botStore);

  const botConversation = (bot: BotProfile, cwd: string): Session => {
    if (bot.sessionId) {
      const existing = storage.getSession(bot.sessionId);
      if (existing) return existing;
    }
    const sess = storage.createSession({
      cwd,
      title: `bot: ${bot.name}`,
      model: bot.model,
      meta: { kind: "bot", botId: bot.id, botName: bot.name, permissions: "auto" },
    });
    botStore.saveBot({ ...bot, sessionId: sess.id, updatedAt: Date.now() });
    return sess;
  };

  const mockEngine = {
    run: async (sessionId: string, prompt: string) => {
      if (onEngineRun) await onEngineRun(sessionId, prompt, storage);
      return { reason: "done" };
    },
    abort: () => {},
  } as unknown as QueryEngine;

  const mockConnectors = {
    grantedForBot: () => [],
  } as unknown as BotConnectorsManager;

  const mockProvider = {
    id: "mock",
    model: "mock-model",
    supportsVision: false,
    async *stream() {},
  } as unknown as LlmProvider;

  const events: unknown[] = [];
  const service = new BotTeamService({
    storage,
    engine: mockEngine,
    botStore,
    botConnectors: mockConnectors,
    memoryDir: join(dir, "bot-memory"),
    defaultCwd: () => dir,
    sessionProvider: () => mockProvider,
    botConversation,
    syncBotSession: () => {},
    sessionRunning: () => false,
    listProvidersPublic: () => [{ id: "mock", label: "Mock", enabled: true, model: "mock-model", models: ["mock-model"] }],
    broadcast: (ev) => events.push(ev),
    markFinished: () => {},
    ...extraDeps,
  });

  const cleanup = () => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, storage, botStore, botConversation, service, events, cleanup };
}

describe("BotTeamService (DS-Bot integration)", () => {
  test("seeds starter Team Room, manages group CRUD & todos cleanly", () => {
    const { service, cleanup } = setupTeamEnv();
    try {
      service.ensureStarterGroup();
      service.ensureStarterGroup();
      const groups = service.listGroups();
      expect(groups).toHaveLength(1);
      expect(groups[0].name).toBe("Team Room");
      expect(groups[0].mode).toBe("admin");
      expect(groups[0].members).toHaveLength(2);

      const todoAdd = service.updateGroupTodos(groups[0].id, { action: "add", text: "Ship v0.2.5" });
      expect("error" in todoAdd).toBe(false);
      if (!("error" in todoAdd)) {
        const todoId = todoAdd.group.todos[0].id;
        const checked = service.updateGroupTodos(groups[0].id, { action: "check", id: todoId, done: true });
        expect("error" in checked).toBe(false);
        const cleared = service.updateGroupTodos(groups[0].id, { action: "clear" });
        expect("error" in cleared).toBe(false);
        if (!("error" in cleared)) expect(cleared.group.todos).toHaveLength(0);
      }

      const extra = service.createGroup({ name: "War Room", members: groups[0].members, mode: "everyone" });
      expect("error" in extra).toBe(false);
      if (!("error" in extra)) {
        const patched = service.patchGroup(extra.id, { notice: "Daily standup room", mode: "admin" });
        expect("error" in patched).toBe(false);
        if (!("error" in patched)) expect(patched.notice).toBe("Daily standup room");
        expect(service.deleteGroup(extra.id)).toBe(true);
      }
    } finally {
      cleanup();
    }
  });

  test("enforces Chief-only bot creation, shared memory, notes, Call & Return delegation, and idempotency", async () => {
    const runs: Array<{ sessionId: string; prompt: string }> = [];
    const { dir, storage, botStore, botConversation, service, cleanup } = setupTeamEnv((sid, prompt, s) => {
      runs.push({ sessionId: sid, prompt });
      const reply: ChatMessage = {
        id: `msg_${runs.length}`,
        sessionId: sid,
        role: "assistant",
        createdAt: Date.now(),
        parts: [{ type: "text", text: "Research summary: SQLite WAL is enabled." }],
      };
      s.appendMessage(reply);
    });

    try {
      const bots = botStore.listBots();
      const chief = bots.find((b) => b.isChief)!;
      const research = bots.find((b) => !b.isChief)!;
      const chiefSess = botConversation(chief, dir);
      const researchSess = botConversation(research, dir);

      const resRuntime = service.toolRuntimeForSession(researchSess)!;
      const denied = await resRuntime.createBot({ name: "Rogue", role: "ops", instructions: "noop" });
      expect(denied.isError).toBe(true);

      const chiefRuntime = service.toolRuntimeForSession(chiefSess)!;
      const created = await chiefRuntime.createBot({
        name: "Builder",
        role: "ops",
        instructions: "Build and run tests cleanly.",
        capabilities: ["files", "terminal"],
      });
      expect(created.isError).toBeFalsy();
      expect(botStore.listBots().some((b) => b.name === "Builder")).toBe(true);

      const noted = await chiefRuntime.noteBot({ to: "Research", note: "Prioritize 2026 benchmarks" });
      expect(noted.isError).toBeFalsy();
      expect(service.systemContextForBot(research, "benchmarks")).toContain("Prioritize 2026 benchmarks");

      const memSaved = await chiefRuntime.remember({ text: "Always verify builds locally first", topic: "release", scope: "team" });
      expect(memSaved.isError).toBeFalsy();
      const memRecall = await resRuntime.recall({ query: "verify builds", scope: "team" });
      expect(memRecall.content).toContain("Always verify builds locally first");

      const delegated = await chiefRuntime.delegateWork({
        to: "Research",
        goal: "Check WAL settings",
        deliver_to: "me",
        request_id: "req-wal-1",
      });
      expect(delegated.isError).toBeFalsy();
      expect(delegated.content).toContain("SQLite WAL is enabled");
      const chiefWorks = service.coord.listWorks({ botId: chief.id, includeCaller: true });
      expect(chiefWorks).toHaveLength(1);
      expect(chiefWorks[0].workerSessionId).toBeTruthy();
      expect(typeof chiefWorks[0].durationMs).toBe("number");

      const replay = await chiefRuntime.delegateWork({
        to: "Research",
        goal: "Check WAL settings",
        deliver_to: "me",
        request_id: "req-wal-1",
      });
      expect(replay.content).toBe(delegated.content);
      expect(runs).toHaveLength(1);

      const conflict = await chiefRuntime.delegateWork({
        to: "Research",
        goal: "Different goal",
        deliver_to: "me",
        request_id: "req-wal-1",
      });
      expect(conflict.isError).toBe(true);
      expect(storage.listSessions().length).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
  });

  test("runGroupTurn routes admin-only, @Name, and @all with [PASS] suppression", async () => {
    const speakers: string[] = [];
    const { service, botStore, storage, cleanup } = setupTeamEnv((sid, _prompt, s) => {
      const sess = s.getSession(sid);
      const botId = String(sess?.meta?.botId ?? "");
      const bot = botStore.getBot(botId);
      speakers.push(bot?.name ?? botId);
      const text = bot?.name === "Research" ? "[PASS]" : `Reply from ${bot?.name}`;
      s.appendMessage({
        id: `msg_${Date.now()}_${Math.random()}`,
        sessionId: sid,
        role: "assistant",
        createdAt: Date.now(),
        parts: [{ type: "text", text }],
      });
    });

    try {
      service.ensureStarterGroup();
      const group = service.listGroups()[0];

      const r1 = await service.runGroupTurn(group.id, "Status check?");
      expect(speakers).toEqual(["Chief"]);
      expect(r1.replies.map((r) => r.botName)).toEqual(["Chief"]);

      speakers.length = 0;
      const r2 = await service.runGroupTurn(group.id, "@all share status");
      expect(speakers).toHaveLength(2);
      expect(r2.replies.map((r) => r.botName)).toEqual(["Chief"]); // Research returned [PASS] and was filtered from text replies

      const groupSess = service.groupSession(group);
      const recordedSkip = storage.listMessages(groupSess.id)
        .find((m) => m.meta?.kind === "group-skip" && m.meta?.botName === "Research");
      expect(recordedSkip).toBeDefined();
      expect(typeof recordedSkip?.meta?.workerSessionId).toBe("string");
      expect(typeof recordedSkip?.meta?.durationMs).toBe("number");
    } finally {
      cleanup();
    }
  });

  test("ensureChief adds Chief coordinator cleanly without overwriting existing bots", () => {
    const { botStore, service, cleanup } = setupTeamEnv();
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      botStore.deleteBot(chief.id);
      createBotProfile(botStore, { name: "Лор", role: "research" });
      expect(botStore.listBots().some((b) => b.isChief)).toBe(false);

      const ensured = service.ensureChief();
      expect(ensured.isChief).toBe(true);
      expect(ensured.name).toBe("Chief");
      expect(botStore.listBots().some((b) => b.name === "Лор")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("Dot async delegation, spawnBackgroundWork, stopWorkTree, budget and integration tools", async () => {
    const settledEvents: Array<{ workRef: string; status: string; reply?: string }> = [];
    const workUpdates: Array<{ botId: string; status: string }> = [];
    const env = setupTeamEnv(
      (sessionId, _prompt, st) => {
        st.appendMessage({
          id: `msg_${Math.random().toString(36).slice(2, 10)}`,
          sessionId,
          role: "assistant",
          createdAt: Date.now(),
          parts: [{ type: "text", text: "Verified result from worker." }],
        });
      },
      {
        getBudgetStatus: () => "Today: $0.12 · 45k tok",
        onWorkChanged: ({ botId, work }) => {
          workUpdates.push({ botId, status: work.status });
        },
        onAsyncWorkSettled: async ({ work, reply }) => {
          settledEvents.push({ workRef: work.workRef, status: work.status, reply });
        },
      },
    );
    const { botStore, service, storage, cleanup } = env;
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      const research = botStore.listBots().find((b) => b.name === "Research")!;
      expect(chief && research).toBeTruthy();
      const chiefSess = storage.createSession({
        cwd: env.dir,
        title: "bot: Chief",
        meta: { kind: "bot", botId: chief.id },
      });
      const rt = service.toolRuntimeForSession(chiefSess)!;

      // getBudgetStatus & requestIntegration
      expect(await rt.getBudgetStatus!()).toContain("$0.12");
      const reqRes = await rt.requestIntegration!({
        kind: "connector",
        target: "Gmail",
        reason: "Check urgent emails",
        access: "read",
      });
      expect(reqRes.isError).toBeUndefined();
      expect((reqRes.metadata as any)?.integrationRequest?.target).toBe("Gmail");

      // delegateWork({ async: true }) returns immediately without blocking
      const asyncRes = await rt.delegateWork({
        to: "Research",
        goal: "Check top 3 release notes",
        async: true,
      });
      expect(asyncRes.isError).toBeUndefined();
      expect(asyncRes.content).toContain("in background");

      // spawnBackgroundWork launches an ephemeral #W task
      const bgRes = await rt.spawnBackgroundWork!({
        title: "Quick audit",
        goal: "Summarize workspace status",
        routing_mode: "economy",
      });
      expect(bgRes.isError).toBeUndefined();
      expect(bgRes.content).toContain("Launched background task #W");

      // Wait briefly for detached mock runs to settle
      await new Promise((r) => setTimeout(r, 80));
      expect(settledEvents.length).toBeGreaterThanOrEqual(2);
      expect(workUpdates.length).toBeGreaterThanOrEqual(2);

      // stopWorkTree cancels an open work cleanly
      const manual = service.coord.openSelfTask({ botId: chief.id, goal: "Long running task" });
      const stopped = service.stopWorkTree(manual.workRef, "Cancelled in test", "Operator");
      expect(stopped.map((w) => w.workRef)).toContain(manual.workRef);
      expect(service.coord.getWork(manual.workId)?.status).toBe("stopped");
    } finally {
      await service.close();
      cleanup();
    }
  });

  test("ensureDot creates a dedicated personal Dot separate from existing isChief project bots and auto-binds default model", async () => {
    const env = setupTeamEnv(undefined, {
      defaultModelBinding: () => ({ providerId: "prov_go", model: "deepseek-v4.1-flash" }),
    } as Partial<BotTeamServiceDeps>);
    const { botStore, service, cleanup } = env;
    try {
      const existingChief = botStore.listBots().find((b) => b.isChief)!;
      expect(existingChief.isDot).toBeUndefined();

      const dot = service.ensureDot();
      expect(dot.name).toBe("Dot");
      expect(dot.role).toBe("dot");
      expect(dot.isDot).toBe(true);
      expect(dot.isChief).toBe(true);
      expect(dot.id).not.toBe(existingChief.id);
      expect(dot.providerId).toBe("prov_go");
      expect(dot.model).toBe("deepseek-v4.1-flash");
      expect(dot.routing?.mode).toBe("single");

      // Simulate an older unconfigured Dot with a stale 403 error and verify auto-migration.
      botStore.saveBot({
        ...dot,
        providerId: undefined,
        model: undefined,
        routing: undefined,
        proactive: { enabled: true, intervalMinutes: 180, lastOutcome: "error", lastError: "HTTP 403" },
      });
      const migrated = service.ensureDot();
      expect(migrated.id).toBe(dot.id);
      expect(migrated.providerId).toBe("prov_go");
      expect(migrated.model).toBe("deepseek-v4.1-flash");
      expect(migrated.routing?.mode).toBe("single");
      expect(migrated.proactive?.lastError).toBeUndefined();

      expect(botStore.getBot(existingChief.id)?.isDot).toBeUndefined();
      expect(botStore.getBot(existingChief.id)?.name).toBe(existingChief.name);
    } finally {
      await service.close();
      cleanup();
    }
  });
});
