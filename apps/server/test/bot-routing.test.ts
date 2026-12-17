import { describe, expect, test } from "bun:test";
import type { BotProfile, BotRoutingConfig } from "../src/bots";
import {
  autoPickTierBindings,
  classifyBotTurnTier,
  fuzzyMatchModel,
  resolveBotTurnRoute,
  type ProviderCatalogEntry,
} from "../src/bot-routing";

const CATALOG: ProviderCatalogEntry[] = [
  {
    providerId: "opencode_zen",
    providerName: "OpenCode",
    protocol: "openai",
    models: ["deepseek-v4.1-flash-free", "gpt-5-nano"],
  },
  {
    providerId: "new_h9kd2r",
    providerName: "OpenCode Go",
    protocol: "openai",
    models: ["deepseek-v4.1-flash", "muse-spark-1.3-contributor"],
  },
  {
    providerId: "new_cb9o6a",
    providerName: "OpenRouter",
    protocol: "openai",
    models: ["openai/gpt-5.4-mini", "anthropic/claude-sonnet-4.6"],
  },
  {
    providerId: "google_41b559",
    providerName: "Google Gemini",
    protocol: "gemini",
    models: ["gemini-4-flash", "gemini-4-hydrogen"],
  },
];

function bot(overrides: Partial<BotProfile> = {}): BotProfile {
  return {
    id: "bot_1",
    name: "Uma Threads",
    role: "social",
    providerId: "new_h9kd2r",
    model: "deepseek-v4.1-flash",
    effort: "standard",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("bot-routing", () => {
  test("autoPickTierBindings selects free mechanical, strong creative, and flagship orchestrator models", () => {
    const picked = autoPickTierBindings(CATALOG);
    expect(picked.mechanical).toEqual({
      providerId: "opencode_zen",
      model: "deepseek-v4.1-flash-free",
      effort: "standard",
    });
    expect(picked.creative?.model).toBe("gemini-4-flash");
    expect(picked.creative?.effort).toBe("standard");
    expect(picked.orchestrator).toEqual({
      providerId: "google_41b559",
      model: "gemini-4-hydrogen",
      effort: "high",
    });
  });

  test("classifyBotTurnTier separates mechanical, creative, and orchestrator turns", () => {
    expect(classifyBotTurnTier({
      turn: 1,
      userPrompt: "Проверь уведомления",
      lastTools: [],
      isProactive: true,
    })).toBe("mechanical");

    expect(classifyBotTurnTier({
      turn: 3,
      userPrompt: "Открой сайт и ответь",
      lastTools: ["Browser", "Read"],
    })).toBe("mechanical");

    expect(classifyBotTurnTier({
      turn: 1,
      userPrompt: "Кликни на кнопку Опубликовать во вкладке Threads",
      lastTools: [],
    })).toBe("mechanical");

    expect(classifyBotTurnTier({
      turn: 1,
      userPrompt: "Собери контент-план и стратегию роста на неделю",
      lastTools: [],
    })).toBe("orchestrator");

    expect(classifyBotTurnTier({
      turn: 1,
      userPrompt: "Привет",
      lastTools: [],
      isChief: true,
    })).toBe("orchestrator");

    expect(classifyBotTurnTier({
      turn: 1,
      userPrompt: "Напиши короткий пост в Threads про ИИ-браузеры",
      lastTools: [],
    })).toBe("creative");
  });

  test("analytical intent beats turn mechanics: audit, strategy and content plan stay orchestrator", () => {
    const intents = [
      "Открой сайт и проведи аудит архитектуры",
      "Открой сайт и проведи аудит архитектуры и пришли отчёт",
      "Open the site and run an architecture audit",
      "Audit the architecture and report back",
      "Составь контент-план на неделю",
      "Draft a content plan for next week",
      "Open a page and draft a content-plan",
      "Предложи стратегию запуска",
      "Сделай план контента на месяц",
      "Prepare the strategy for the launch",
    ];

    for (const userPrompt of intents) {
      // Turn 1, nothing visited yet.
      expect(classifyBotTurnTier({ turn: 1, userPrompt, lastTools: [] })).toBe("orchestrator");
      // Turn 2 after Browser — mechanical-only history must not downgrade the ask.
      expect(classifyBotTurnTier({ turn: 2, userPrompt, lastTools: ["Browser"] })).toBe("orchestrator");
      // Turn 3 after several mechanical tools.
      expect(classifyBotTurnTier({ turn: 3, userPrompt, lastTools: ["Browser", "Read"] })).toBe("orchestrator");
      // Scheduled run.
      expect(classifyBotTurnTier({ turn: 1, userPrompt, lastTools: [], isRoutine: true })).toBe("orchestrator");
      // Proactive run.
      expect(classifyBotTurnTier({ turn: 2, userPrompt, lastTools: ["Browser"], isProactive: true })).toBe("orchestrator");
    }
  });

  test("plain clicking and status checks stay mechanical, even when scheduled or after Browser", () => {
    const mechanicalPrompts = [
      "Кликни на кнопку Опубликовать во вкладке Threads",
      "Проверь статус деплоя",
      "Проверь статус аудитории",
      "Check the status of the publish job",
      "Открой вкладку и ответь",
    ];

    for (const userPrompt of mechanicalPrompts) {
      expect(classifyBotTurnTier({ turn: 1, userPrompt, lastTools: [] })).toBe("mechanical");
      expect(classifyBotTurnTier({ turn: 2, userPrompt, lastTools: ["Browser"] })).toBe("mechanical");
      expect(classifyBotTurnTier({ turn: 1, userPrompt, lastTools: [], isRoutine: true })).toBe("mechanical");
    }
  });

  test("resolveBotTurnRoute keeps modes and limits while routing an audited site turn to the orchestrator model", () => {
    const globalRouting: BotRoutingConfig = {
      mode: "balanced",
      mechanical: { providerId: "opencode_zen", model: "deepseek-v4.1-flash-free", effort: "standard" },
      creative: { providerId: "new_cb9o6a", model: "openai/gpt-5.4-mini", effort: "standard" },
      orchestrator: { providerId: "google_41b559", model: "gemini-4-hydrogen", effort: "high" },
    };

    const auditRoute = resolveBotTurnRoute({
      bot: bot(),
      globalRouting,
      catalog: CATALOG,
      turn: 2,
      userPrompt: "Открой сайт и проведи аудит архитектуры",
      lastTools: ["Browser"],
    });
    expect(auditRoute.tier).toBe("orchestrator");
    expect(auditRoute.model).toBe("gemini-4-hydrogen");

    const statusRoute = resolveBotTurnRoute({
      bot: bot(),
      globalRouting,
      catalog: CATALOG,
      turn: 2,
      userPrompt: "Проверь статус деплоя",
      lastTools: ["Browser"],
    });
    expect(statusRoute.tier).toBe("mechanical");
    expect(statusRoute.model).toBe("deepseek-v4.1-flash-free");
  });

  test("resolveBotTurnRoute handles single, economy, quality, balanced, and forceEconomy", () => {
    const globalRouting: BotRoutingConfig = {
      mode: "balanced",
      mechanical: { providerId: "opencode_zen", model: "deepseek-v4.1-flash-free", effort: "standard" },
      creative: { providerId: "new_cb9o6a", model: "openai/gpt-5.4-mini", effort: "standard" },
      orchestrator: { providerId: "google_41b559", model: "gemini-4-hydrogen", effort: "high" },
    };

    expect(resolveBotTurnRoute({
      bot: bot({ routing: { mode: "single" }, effort: "high" }),
      globalRouting,
      catalog: CATALOG,
      turn: 1,
      userPrompt: "Кликни на вкладку",
      lastTools: [],
    })).toEqual({
      tier: "mechanical",
      providerId: "new_h9kd2r",
      model: "deepseek-v4.1-flash",
      effort: "high",
    });

    expect(resolveBotTurnRoute({
      bot: bot({ routing: { mode: "balanced" } }),
      globalRouting,
      catalog: CATALOG,
      turn: 1,
      userPrompt: "Напиши сильный тред про нейросети",
      lastTools: [],
    })).toEqual({
      tier: "creative",
      providerId: "new_cb9o6a",
      model: "openai/gpt-5.4-mini",
      effort: "standard",
    });

    // After mechanical browser tools on turn > 1, automatically drops to free mechanical model
    expect(resolveBotTurnRoute({
      bot: bot({ routing: { mode: "balanced" } }),
      globalRouting,
      catalog: CATALOG,
      turn: 2,
      userPrompt: "Напиши пост и опубликуй",
      lastTools: ["Browser"],
    })).toEqual({
      tier: "mechanical",
      providerId: "opencode_zen",
      model: "deepseek-v4.1-flash-free",
      effort: "standard",
    });

    // forceEconomy (spend guardrail auto-downgrade) overrides even quality/orchestrator
    expect(resolveBotTurnRoute({
      bot: bot({ routing: { mode: "quality" }, effort: "xhigh" }),
      globalRouting,
      catalog: CATALOG,
      turn: 1,
      userPrompt: "Составь стратегию на месяц",
      lastTools: [],
      forceEconomy: true,
    })).toEqual({
      tier: "mechanical",
      providerId: "opencode_zen",
      model: "deepseek-v4.1-flash-free",
      effort: "standard",
    });
  });

  test("fuzzyMatchModel resolves Russian and English shorthand queries", () => {
    expect(fuzzyMatchModel("бесплатная модель", CATALOG)).toMatchObject({
      providerId: "opencode_zen",
      model: "deepseek-v4.1-flash-free",
    });
    expect(fuzzyMatchModel("free", CATALOG)).toMatchObject({
      providerId: "opencode_zen",
      model: "deepseek-v4.1-flash-free",
    });
    expect(fuzzyMatchModel("gpt-5.4-mini", CATALOG)).toMatchObject({
      providerId: "new_cb9o6a",
      model: "openai/gpt-5.4-mini",
    });
    expect(fuzzyMatchModel("hydrogen", CATALOG)).toMatchObject({
      providerId: "google_41b559",
      model: "gemini-4-hydrogen",
      effort: "high",
    });
    expect(fuzzyMatchModel("nonexistent-model-xyz", CATALOG)).toBeNull();
  });
});

test("single stays pinned even during a budget downgrade or routine", () => {
  const pinned = { providerId: "opencode_zen", model: "muse-ember-1.1-free" };
  expect(resolveBotTurnRoute({
    bot: bot({ ...pinned, routing: { mode: "single" } }),
    catalog: CATALOG, turn: 2, userPrompt: "audit", lastTools: ["Browser"],
    forceEconomy: true, isRoutine: true,
  })).toMatchObject(pinned);
  expect(fuzzyMatchModel("free", CATALOG.slice(1))).toBeNull();
});
