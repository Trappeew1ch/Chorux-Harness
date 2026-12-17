import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { ConfigureBotRoutingTool, UpdateBotTool, type ToolContext } from "@chorux/tools";
import { BOTS_KV_KEY, createBotProfile, listFromKv, type BotRoutingConfig, type BotStore } from "../src/bots";
import type { ProviderCatalogEntry } from "../src/bot-routing";
import { BotTeamService } from "../src/bot-team-service";
import { evaluateSpendGuard, readGuardrailsFromPlan, type PlanKv, type SpendUsageSnapshot } from "../src/spend-guard";

function tempStorage() {
  const folder = mkdtempSync(join(tmpdir(), "chorux-spend-"));
  const storage = new Storage(join(folder, "test.db"));
  return { folder, storage };
}

function makeBotStore(storage: Storage): BotStore {
  return {
    listBots: () => listFromKv(storage),
    getBot: (botId) => listFromKv(storage).find((b) => b.id === botId) ?? null,
    saveBot: (bot) => {
      const bots = listFromKv(storage).filter((b) => b.id !== bot.id);
      bots.push(bot);
      storage.setKV(BOTS_KV_KEY, bots);
    },
    deleteBot: (botId) => {
      const before = listFromKv(storage);
      storage.setKV(BOTS_KV_KEY, before.filter((b) => b.id !== botId));
      return before.length !== listFromKv(storage).length;
    },
    getSession: (sessionId) => storage.getSession(sessionId),
  };
}

describe("spend-guard", () => {
  const overUsage: SpendUsageSnapshot = {
    today: { tokens: 50_000_000, costUsd: 12.5 },
    fiveHourTokens: 40_000_000,
    weekTokens: 200_000_000,
  };

  test("readGuardrailsFromPlan defaults to bots_only + downgrade even on legacy pauseBotsOnLimit plans", () => {
    const legacyPlan: PlanKv = { dailyUsdLimit: 5, pauseBotsOnLimit: true };
    const guard = readGuardrailsFromPlan(legacyPlan);
    expect(guard.limitScope).toBe("bots_only");
    expect(guard.limitAction).toBe("downgrade");
    expect(guard.pauseBotsOnLimit).toBe(false);
    expect(guard.enforceLimits).toBe(true);
  });

  test("limitScope=bots_only never blocks interactive Chorux chats even when limits are exceeded", () => {
    const plan: PlanKv = {
      dailyBotTokenLimit: 10_000_000,
      dailyUsdLimit: 5,
      limitScope: "bots_only",
      limitAction: "pause",
    };
    const interactive = { meta: { kind: "chat" } };
    expect(evaluateSpendGuard(plan, overUsage, interactive)).toEqual({ blocked: false });
  });

  test("limitAction=downgrade switches bots to economy mode without failing tasks", () => {
    const plan: PlanKv = {
      dailyBotTokenLimit: 10_000_000,
      limitScope: "bots_only",
      limitAction: "downgrade",
    };
    const botSession = { meta: { kind: "bot", botId: "bot_1" } };
    const routineSession = { meta: { automationId: "aut_1" } };
    const proactiveSession = { meta: { proactive: true, botId: "bot_1" } };

    for (const sess of [botSession, routineSession, proactiveSession]) {
      const res = evaluateSpendGuard(plan, overUsage, sess);
      expect(res.blocked).toBe(false);
      expect(res.downgrade).toBe(true);
      expect(res.warning).toContain("Daily bot token threshold");
    }
  });

  test("limitAction=warn surfaces warning without blocking or downgrading", () => {
    const plan: PlanKv = {
      dailyUsdLimit: 5,
      limitScope: "bots_only",
      limitAction: "warn",
    };
    const res = evaluateSpendGuard(plan, overUsage, { meta: { botId: "bot_1" } });
    expect(res.blocked).toBe(false);
    expect(res.downgrade).toBeUndefined();
    expect(res.warning).toContain("Daily estimated spend threshold");
  });

  test("limitAction=pause blocks bots under bots_only and blocks interactive sessions under all", () => {
    const planBotsOnly: PlanKv = { dailyUsdLimit: 5, limitScope: "bots_only", limitAction: "pause" };
    expect(evaluateSpendGuard(planBotsOnly, overUsage, { meta: { botId: "bot_1" } }).blocked).toBe(true);
    expect(evaluateSpendGuard(planBotsOnly, overUsage, { meta: { kind: "chat" } }).blocked).toBe(false);

    const planAll: PlanKv = { dailyUsdLimit: 5, limitScope: "all", limitAction: "pause" };
    expect(evaluateSpendGuard(planAll, overUsage, { meta: { kind: "chat" } }).blocked).toBe(true);
  });

  test("enforceLimits=false bypasses all guardrails", () => {
    const plan: PlanKv = {
      enforceLimits: false,
      dailyUsdLimit: 1,
      dailyBotTokenLimit: 100,
      limitScope: "all",
      limitAction: "pause",
    };
    expect(evaluateSpendGuard(plan, overUsage, { meta: { botId: "bot_1" } })).toEqual({ blocked: false });
  });
});

describe("ConfigureBotRouting and UpdateBot routing tools", () => {
  const CATALOG: ProviderCatalogEntry[] = [
    { providerId: "opencode_zen", providerName: "OpenCode", protocol: "openai", models: ["deepseek-v4.1-flash-free", "gpt-5-nano"] },
    { providerId: "new_cb9o6a", providerName: "OpenRouter", protocol: "openai", models: ["openai/gpt-5.4-mini", "anthropic/claude-sonnet-4.6"] },
    { providerId: "google_41b559", providerName: "Google Gemini", protocol: "gemini", models: ["gemini-4-flash", "gemini-4-hydrogen"] },
  ];

  function setupTeam(storage: Storage, folder: string) {
    const store = makeBotStore(storage);
    let globalRouting: BotRoutingConfig = { mode: "balanced" };
    const team = new BotTeamService({
      storage,
      engine: {} as never,
      botStore: store,
      botConnectors: { grantedForBot: () => [], bridgeForBot: () => undefined, browserProfilesForBot: () => [] } as never,
      memoryDir: join(folder, "mem"),
      defaultCwd: () => folder,
      sessionProvider: () => ({} as never),
      botConversation: (bot, cwd) => {
        const existing = bot.sessionId ? storage.getSession(bot.sessionId) : null;
        if (existing) return existing;
        const created = storage.createSession({ cwd, title: `bot: ${bot.name}`, meta: { kind: "bot", botId: bot.id } });
        bot.sessionId = created.id;
        store.saveBot(bot);
        return created;
      },
      syncBotSession: () => undefined,
      sessionRunning: () => false,
      listProvidersPublic: () => CATALOG.map((c) => ({ id: c.providerId, label: c.providerName ?? c.providerId, enabled: true, model: c.models[0], models: c.models })),
      listProviderCatalog: () => CATALOG,
      getGlobalBotRouting: () => globalRouting,
      setGlobalBotRouting: (cfg) => { globalRouting = cfg; return cfg; },
      broadcast: () => undefined,
      markFinished: () => undefined,
    });
    return { store, team, readGlobal: () => globalRouting };
  }

  test("Chief, specialist bots, and main Chorux can configure multi-model tiers using fuzzy queries", async () => {
    const { folder, storage } = tempStorage();
    try {
      const { store, team, readGlobal } = setupTeam(storage, folder);
      const chief = createBotProfile(store, { name: "Chief", role: "chief", isChief: true });
      const social = createBotProfile(store, { name: "Uma Threads", role: "social" });
      if ("error" in chief || "error" in social) throw new Error("bot create failed");

      const chiefSess = storage.createSession({ cwd: folder, meta: { kind: "bot", botId: chief.id } });
      const socialSess = storage.createSession({ cwd: folder, meta: { kind: "bot", botId: social.id } });
      const mainSess = storage.createSession({ cwd: folder, meta: { kind: "chat" } });

      const socialCtx = { sessionId: socialSess.id, cwd: folder, storage, botRuntime: team.toolRuntimeForSession(socialSess) } as unknown as ToolContext;
      const chiefCtx = { sessionId: chiefSess.id, cwd: folder, storage, botRuntime: team.toolRuntimeForSession(chiefSess) } as unknown as ToolContext;
      const mainCtx = { sessionId: mainSess.id, cwd: folder, storage, botRuntime: team.toolRuntimeForSession(mainSess) } as unknown as ToolContext;

      // Specialist configures self with Russian + model ID fuzzy match
      const selfRes = await ConfigureBotRoutingTool.execute({
        mechanical_model: "бесплатная",
        creative_model: "gpt-5.4-mini",
        effort: "high",
      }, socialCtx);
      expect(selfRes.isError).toBeUndefined();
      const updatedSocial = store.getBot(social.id)!;
      expect(updatedSocial.routing?.mechanical?.model).toBe("deepseek-v4.1-flash-free");
      expect(updatedSocial.routing?.creative?.model).toBe("openai/gpt-5.4-mini");
      expect(updatedSocial.effort).toBe("high");

      // Non-Chief cannot modify global routing or another bot
      const deniedGlobal = await ConfigureBotRoutingTool.execute({ scope: "global", mode: "economy" }, socialCtx);
      expect(deniedGlobal.isError).toBe(true);
      const deniedPeer = await ConfigureBotRoutingTool.execute({ bot: "Chief", mode: "economy" }, socialCtx);
      expect(deniedPeer.isError).toBe(true);

      // Chief updates global routing
      const globalRes = await ConfigureBotRoutingTool.execute({
        scope: "global",
        mode: "custom",
        mechanical_model: "free",
        orchestrator_model: "hydrogen",
      }, chiefCtx);
      expect(globalRes.isError).toBeUndefined();
      expect(readGlobal().mode).toBe("custom");
      expect(readGlobal().mechanical?.model).toBe("deepseek-v4.1-flash-free");
      expect(readGlobal().orchestrator?.model).toBe("gemini-4-hydrogen");

      // Main Chorux can update a bot via UpdateBot(routing_mode) or ConfigureBotRouting
      const mainRes = await UpdateBotTool.execute({ bot: "Uma Threads", routing_mode: "auto", effort: "standard" }, mainCtx);
      expect(mainRes.isError).toBeUndefined();
      expect(store.getBot(social.id)!.routing?.mode).toBe("balanced");
      expect(store.getBot(social.id)!.effort).toBe("standard");
    } finally {
      storage.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
