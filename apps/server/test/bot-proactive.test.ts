import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, type ChoruxEvent, type Session } from "@chorux/core";
import type { QueryEngine } from "@chorux/engine";
import type { LlmProvider } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import {
  BOTS_KV_KEY, createBotProfile, listFromKv, patchBotProfile, seedBots, type BotProfile,
} from "../src/bots";
import { BotProactiveCoordinator } from "../src/bot-proactive";
import { BotTeamService } from "../src/bot-team-service";
import type { BotConnectorsManager } from "../src/connectors";

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function setupProactiveEnv(opts: {
  workerResponse?: string | ((prompt: string, signal?: AbortSignal) => Promise<string> | string);
  grantedConnectors?: Array<{ id: string; label: string; provider: string; kind: "cli" | "browser"; access: "read" | "act" }>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chorux-proactive-"));
  writeFileSync(join(dir, "README.md"), "# Test Workspace\n- TODO: Ship proactive bots\n");
  const storage = new Storage(join(dir, "test.db"));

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
    getSession: (sid: string) => storage.getSession(sid),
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

  const events: ChoruxEvent[] = [];
  const finishedStatuses: Array<{ sessionId: string; status?: string }> = [];
  const workerPrompts: string[] = [];

  const mockConnectors = {
    grantedForBot: () =>
      (opts.grantedConnectors ?? []).map((c) => ({
        connector: {
          id: c.id,
          provider: c.provider as "gmail",
          kind: c.kind,
          label: c.label,
          status: "connected" as const,
          grantedBots: [],
          createdAt: 1000,
          updatedAt: 1000,
        },
        access: c.access,
      })),
  } as unknown as BotConnectorsManager;

  const mockProvider = {
    id: "mock",
    model: "mock-model",
    supportsVision: false,
    async *stream() {},
  } as unknown as LlmProvider;

  const engine = {
    run: async (workerSessionId: string, prompt: string, runOpts?: { signal?: AbortSignal }) => {
      workerPrompts.push(prompt);
      if (runOpts?.signal?.aborted) return { reason: "aborted" as const };
      const raw = typeof opts.workerResponse === "function"
        ? await opts.workerResponse(prompt, runOpts?.signal)
        : (opts.workerResponse ?? "Нашёл, с чего бы начал: 1 открытый TODO в README.\n\nSUGGESTIONS: Разобрать README | Разбери TODO в README.md ;; План на день | Составь план на сегодня");
      if (runOpts?.signal?.aborted) return { reason: "aborted" as const };
      storage.appendMessage({
        id: id("msg"),
        sessionId: workerSessionId,
        role: "assistant",
        parts: [{ type: "text", text: raw }],
        createdAt: Date.now(),
      });
      return { reason: "done" as const };
    },
  } as unknown as QueryEngine;

  const teamService = new BotTeamService({
    storage,
    engine,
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
    markFinished: (sessionId, status) => finishedStatuses.push({ sessionId, status }),
  });

  const emitAssistant = (sessionId: string, text: string, meta?: Record<string, unknown>) => {
    const message = {
      id: id("msg"),
      sessionId,
      role: "assistant" as const,
      parts: [{ type: "text" as const, text }],
      createdAt: Date.now(),
      ...(meta ? { meta } : {}),
    };
    storage.appendMessage(message);
    events.push({ type: "message.end", sessionId, message });
  };

  let clockMs = 1_700_000_000_000;
  const coordinator = new BotProactiveCoordinator({
    storage,
    botStore,
    botConnectors: mockConnectors,
    botTeamService: teamService,
    engine,
    defaultCwd: () => dir,
    sessionProvider: () => mockProvider,
    botConversation,
    allowedToolsForBot: () => ["Read", "Glob", "Grep", "Connector", "Browser", "Bash", "Write", "BotRecall"],
    sessionRunning: () => false,
    isOfflineDemo: () => false,
    emitAssistant,
    markFinished: (sessionId, status) => finishedStatuses.push({ sessionId, status }),
    broadcast: (ev) => events.push(ev),
    now: () => clockMs,
  });

  const advanceClock = (ms: number) => {
    clockMs += ms;
  };

  const cleanup = () => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, storage, botStore, coordinator, events, finishedStatuses, workerPrompts, advanceClock, cleanup };
}

describe("BotProactiveCoordinator (Dots-style proactive autopilot)", () => {
  test("seeds Chief with proactive 24/7 enabled and allows patching proactive config", () => {
    const { botStore, cleanup } = setupProactiveEnv();
    try {
      const bots = botStore.listBots();
      const chief = bots.find((b) => b.isChief);
      expect(chief).toBeDefined();
      expect(chief?.proactive?.enabled).toBe(true);
      expect(chief?.proactive?.intervalMinutes).toBe(180);

      const created = createBotProfile(botStore, {
        name: "Inbox scout",
        role: "research",
        proactive: { enabled: true, intervalMinutes: 30, focus: "urgent mail & deploys" },
      });
      expect("error" in created).toBe(false);
      if ("error" in created) return;
      expect(created.proactive).toEqual({ enabled: true, intervalMinutes: 30, focus: "urgent mail & deploys" });

      const patched = patchBotProfile(botStore, created.id, {
        proactive: { enabled: false, intervalMinutes: 60 },
      });
      expect("error" in patched).toBe(false);
      if (!("error" in patched)) {
        expect(patched.proactive?.enabled).toBe(false);
        expect(patched.proactive?.intervalMinutes).toBe(60);
      }

      // Existing legacy Chief without `proactive` gets upgraded, while explicit disabled Chief stays disabled
      const legacyChiefId = "bot_legacy_chief";
      const disabledChiefId = "bot_disabled_chief";
      botStore.saveBot({ id: legacyChiefId, name: "LegacyChief", role: "chief", isChief: true, createdAt: 10, updatedAt: 10 });
      botStore.saveBot({
        id: disabledChiefId, name: "MutedChief", role: "chief", isChief: true,
        proactive: { enabled: false, intervalMinutes: 60 }, createdAt: 10, updatedAt: 10,
      });
      seedBots(botStore);
      expect(botStore.getBot(legacyChiefId)?.proactive).toEqual({ enabled: true, intervalMinutes: 180 });
      expect(botStore.getBot(disabledChiefId)?.proactive).toEqual({ enabled: false, intervalMinutes: 60 });
    } finally {
      cleanup();
    }
  });

  test("triggerOnboarding immediately posts greeting + starter chips and streams background discovery once", async () => {
    const { storage, botStore, coordinator, finishedStatuses, cleanup } = setupProactiveEnv();
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      const res = coordinator.triggerOnboarding(chief.id);
      expect(res.started).toBe(true);
      expect(res.greeted).toBe(true);
      expect(res.sessionId).toBeDefined();

      // Immediate greeting must exist right away synchronously
      const initialMsgs = storage.listMessages(res.sessionId!).filter((m) => m.role === "assistant");
      expect(initialMsgs).toHaveLength(1);
      expect(initialMsgs[0].meta?.kind).toBe("proactive_intro");

      // Background discovery worker runs asynchronously and posts discovery + SUGGESTIONS
      await waitFor(() => storage.listMessages(res.sessionId!).filter((m) => m.role === "assistant").length >= 2);
      const msgs = storage.listMessages(res.sessionId!).filter((m) => m.role === "assistant");
      expect(msgs[1].meta?.kind).toBe("proactive_update");
      expect(msgs[1].parts.some((p) => p.type === "text" && p.text.includes("Нашёл, с чего бы начал"))).toBe(true);

      const suggestions = storage.getKV<Array<{ label: string; prompt: string }>>(`suggestions:${res.sessionId!}`, []);
      expect(suggestions?.some((s) => s.label === "Разобрать README")).toBe(true);
      expect(finishedStatuses.some((f) => f.sessionId === res.sessionId && f.status === "watch_update")).toBe(true);

      // Re-triggering without force is a no-op (never spams twice)
      const second = coordinator.triggerOnboarding(chief.id);
      expect(second.started).toBe(false);
      expect(second.greeted).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("onConnectorReady immediately acknowledges Gmail Web and triages in read-only mode", async () => {
    const { storage, botStore, coordinator, workerPrompts, cleanup } = setupProactiveEnv({
      grantedConnectors: [
        { id: "conn_gmail", label: "Gmail Web", provider: "gmail", kind: "browser", access: "read" },
      ],
      workerResponse: "Нашёл 2 срочных письма во входящих.\n\nSUGGESTIONS: Подготовить ответы | Подготовь черновики ответов на эти 2 письма",
    });
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      coordinator.onConnectorReady("conn_gmail", { newlyConnected: true, grantedBotIds: [chief.id] });

      const updatedChief = botStore.getBot(chief.id)!;
      expect(updatedChief.sessionId).toBeDefined();
      const firstMsgs = storage.listMessages(updatedChief.sessionId!).filter((m) => m.role === "assistant");
      expect(firstMsgs.some((m) => m.parts.some((p) => p.type === "text" && p.text.includes("Gmail Web")))).toBe(true);

      await waitFor(() => storage.listMessages(updatedChief.sessionId!).filter((m) => m.role === "assistant").length >= 2);
      expect(workerPrompts[0]).toContain("Gmail Web");
      expect(workerPrompts[0]).toContain("Read/inspect only");
    } finally {
      cleanup();
    }
  });

  test("suppresses [NOTHING_NEW] silently without polluting chat and aborts cleanly on human prompt", async () => {
    let abortObserved = false;
    const { storage, botStore, coordinator, advanceClock, cleanup } = setupProactiveEnv({
      workerResponse: async (_prompt, signal) => {
        // First wait briefly for abort signal in second check
        if (signal && !signal.aborted) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 400);
            signal.addEventListener("abort", () => {
              abortObserved = true;
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        }
        return "[NOTHING_NEW]";
      },
    });
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      const manual = await coordinator.runManualCheck(chief.id);
      expect(manual.outcome).toBe("nothing_new");
      const sessId = botStore.getBot(chief.id)!.sessionId!;
      // No assistant noise should be emitted for [NOTHING_NEW]
      expect(storage.listMessages(sessId).filter((m) => m.role === "assistant")).toHaveLength(0);

      // Simulate 24/7 tick started, then user interrupts immediately
      advanceClock(200 * 60_000);
      const tickPromise = coordinator.tick();
      await waitFor(() => coordinator.isBusy(chief.id));
      const aborted = coordinator.abortForBot(chief.id);
      expect(aborted).toBe(true);
      await tickPromise;
      expect(abortObserved).toBe(true);
      expect(botStore.getBot(chief.id)?.proactive?.lastOutcome).toBe("skipped");
      // Also suppress trailing [NOTHING_NEW] even if model wrote preamble explanation
      const { storage: st2, botStore: bs2, coordinator: coord2, cleanup: cleanup2 } = setupProactiveEnv({
        workerResponse: "Nothing needs your attention right now.\n\n[NOTHING_NEW]",
      });
      try {
        const c2 = bs2.listBots().find((b) => b.isChief)!;
        const m2 = await coord2.runManualCheck(c2.id);
        expect(m2.outcome).toBe("nothing_new");
        expect(st2.listMessages(bs2.getBot(c2.id)!.sessionId!).filter((m) => m.role === "assistant")).toHaveLength(0);
      } finally {
        cleanup2();
      }
    } finally {
      cleanup();
    }
  });

  test("drops leaked DSML pseudo tool calls from proactive workers instead of posting raw XML to Chief", async () => {
    const rawDsml = `<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="Read"> <｜｜DSML｜｜ parameter name="file_path" string="true">/Users/bogdandrukovskij/Documents/Chorux/public-chorux/CHANGELOG.md</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>`;
    const { storage, botStore, coordinator, cleanup } = setupProactiveEnv({
      workerResponse: rawDsml,
    });
    try {
      const chief = botStore.listBots().find((b) => b.isChief)!;
      const res = await coordinator.runManualCheck(chief.id);
      expect(res.outcome).toBe("nothing_new");
      const sessId = botStore.getBot(chief.id)!.sessionId!;
      expect(storage.listMessages(sessId).filter((m) => m.role === "assistant")).toHaveLength(0);
    } finally {
      cleanup();
    }
  });
});
