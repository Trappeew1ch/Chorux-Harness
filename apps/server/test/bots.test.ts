import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { BOT_SHAPES, availableBotAppearance } from "@chorux/core";
import { AutomationsTool, ShareBrowserSessionTool, type ToolContext } from "@chorux/tools";
import {
  BOTS_KV_KEY, allowedToolsForBot, botConversationHistory, botRunPrompt, botSystemContext, cleanBotInput,
  createBotProfile, eagerBotTools, effectiveBotTools, listFromKv, mentionedTeammates, parseBotRunInput, patchBotProfile, resolveRunWorkspace, seedBots,
} from "../src/bots";
import { BotTeamService } from "../src/bot-team-service";
import { buildProactivePrompt, prefersRussian, recentVisibleChatSummary } from "../src/bot-proactive";

function tempStorage() {
  const folder = mkdtempSync(join(tmpdir(), "chorux-bots-"));
  const storage = new Storage(join(folder, "test.db"));
  return { folder, storage };
}

function adapter(storage: Storage) {
  return {
    listBots: () => listFromKv(storage),
    getBot: (botId: string) => listFromKv(storage).find((bot) => bot.id === botId) ?? null,
    saveBot: (bot: ReturnType<(typeof listFromKv)>[number]) => {
      const bots = listFromKv(storage).filter((item) => item.id !== bot.id);
      bots.push(bot);
      storage.setKV(BOTS_KV_KEY, bots);
    },
    deleteBot: (botId: string) => {
      const before = listFromKv(storage);
      storage.setKV(BOTS_KV_KEY, before.filter((item) => item.id !== botId));
      return before.length !== listFromKv(storage).length;
    },
    getSession: (sessionId: string) => storage.getSession(sessionId),
  };
}

describe("bot profiles", () => {
  test("seeds the Research profile once", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const first = seedBots(store);
      expect(first.some((bot) => bot.role === "research" && bot.name === "Research")).toBe(true);
      const second = seedBots(store);
      expect(second.filter((bot) => bot.role === "research")).toHaveLength(1);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("create/patch/delete flow validates input and keeps the linked session", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const session = storage.createSession({ cwd: folder });
      const created = createBotProfile(store, { name: "  Scout ", role: "research", notes: "looks around" });
      expect("error" in created).toBe(false);
      if ("error" in created) return;
      expect(created.name).toBe("Scout");
      expect(created.role).toBe("research");
      expect(created.sessionId).toBeUndefined();

      const patched = patchBotProfile(store, created.id, { sessionId: session.id });
      expect("error" in patched).toBe(false);
      if ("error" in patched) return;
      expect(patched.sessionId).toBe(session.id);

      const badSession = patchBotProfile(store, created.id, { sessionId: "ses_missing" });
      expect("error" in badSession).toBe(true);

      const renamed = patchBotProfile(store, created.id, { name: "Scout II", notes: "" });
      expect("error" in renamed).toBe(false);
      if ("error" in renamed) return;
      expect(renamed.name).toBe("Scout II");
      expect(renamed.notes).toBeUndefined();

      const missing = patchBotProfile(store, "bot_nope", { name: "x" });
      expect("error" in missing).toBe(true);

      expect(store.deleteBot(created.id)).toBe(true);
      expect(store.deleteBot(created.id)).toBe(false);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("persists template instructions and keeps repeated template colors distinct", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const first = createBotProfile(store, {
        name: "Verify", role: "fact-check", notes: "Give a verdict with sources.",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      const second = createBotProfile(store, {
        name: "Second Verify", role: "fact-check",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      if ("error" in first || "error" in second) throw new Error("Profile creation failed");
      expect(store.getBot(first.id)).toMatchObject({
        notes: "Give a verdict with sources.",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      expect(second.appearance?.hue).not.toBe(first.appearance?.hue);
      expect(second.appearance?.shape).toBe("square");
      expect(second.appearance?.gaze).toBe("focused");
      expect(botSystemContext(first)).toContain("Give a verdict with sources.");
      expect(store.getBot(second.id)?.appearance).toEqual(second.appearance);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("input cleaning enforces a name and caps length", () => {
    const missingName = cleanBotInput({});
    expect("error" in missingName && missingName.error).toBe("Name is required.");
    const blankName = cleanBotInput({ name: "   " });
    expect("error" in blankName && blankName.error).toBe("Name is required.");
    const cleaned = cleanBotInput({ name: "A".repeat(200), role: "  ops  ", model: " gpt-x ", notes: " note " });
    if ("error" in cleaned) throw new Error("unexpected error");
    expect(cleaned.name.length).toBe(60);
    expect(cleaned.role).toBe("ops");
    expect(cleaned.model).toBe("gpt-x");
    expect(cleaned.notes).toBe("note");
  });
});

describe("bot runs", () => {
  test("workspace resolution accepts URLs and existing absolute dirs", () => {
    const { folder, storage } = tempStorage();
    try {
      const url = resolveRunWorkspace("https://example.com/docs", folder);
      expect("error" in url).toBe(false);
      if (!("error" in url)) expect(url.cwd).toBe(folder);
      const dir = resolveRunWorkspace(folder, folder);
      expect("error" in dir).toBe(false);
      const missing = resolveRunWorkspace("/definitely/not/here", folder);
      expect("error" in missing).toBe(true);
      const empty = resolveRunWorkspace("   ", folder);
      expect("error" in empty).toBe(true);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("finds a source inside a message while preserving the full text", () => {
    const url = "https://example.com/Read_(article)?edition=2#sources";
    for (const message of [
      `${url} Summarize the main points.`,
      `Read [this article](${url}) and check the methodology.`,
      `Compare the claims in this article:\n<${url}>\nSummarize any gaps.`,
      `Find the primary sources in (${url}).`,
    ]) {
      expect(parseBotRunInput({ message })).toEqual({ url, message, question: message });
    }
    expect(parseBotRunInput({ message: url })).toEqual({ url, message: url, question: undefined });
  });

  test("accepts research questions without a link and keeps the legacy request format", () => {
    const message = "Which primary sources explain the history of public libraries?";
    expect(parseBotRunInput({ message })).toEqual({ message, url: undefined, question: message });
    const longMessage = "Подробный контекст. ".repeat(310) + "Сохрани последнюю строку.";
    expect(parseBotRunInput({ message: longMessage })).toMatchObject({ message: longMessage, question: longMessage });
    expect(parseBotRunInput({ url: "https://example.com", question: longMessage })).toMatchObject({ question: longMessage });
    expect(parseBotRunInput({ message: " " })).toEqual({ error: "Enter a message to start research." });
    expect(parseBotRunInput({ url: "https://example.com", question: " pricing? " }))
      .toEqual({ url: "https://example.com", question: "pricing?" });
    expect(parseBotRunInput({ url: "file:///etc" })).toHaveProperty("error");

    const mediaOnly = parseBotRunInput({
      message: " ",
      attachments: [{ id: "att_1", kind: "image", name: "screen.png", path: "/tmp/screen.png" }],
    });
    expect("error" in mediaOnly).toBe(false);
    if (!("error" in mediaOnly)) {
      expect(mediaOnly.message).toBe("Inspect the attached files and respond.");
      expect(mediaOnly.attachments).toHaveLength(1);
      expect(mediaOnly.attachments?.[0]?.name).toBe("screen.png");
    }
  });

  test("run prompt carries the bot identity, target and question", () => {
    const bot = { id: "bot_1", name: "Research", role: "research", createdAt: 0, updatedAt: 0 };
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Target: https://example.com");
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Research");
    expect(botRunPrompt(bot, { url: "https://example.com", question: "pricing?" })).toContain("Question: pricing?");
    expect(botSystemContext(bot)).toContain('"Research"');
  });

  test("conversation history carries prior turns while skipping raw error dumps", () => {
    const history = botConversationHistory([
      { role: "user", parts: [{ type: "text", text: "Check Grok Bot repo" }] },
      { role: "assistant", parts: [{ type: "text", text: "Found Grok Bot on GitHub." }] },
      { role: "assistant", parts: [{ type: "text", text: "**Provider error**\n\nModel endpoint returned HTTP 429" }] },
      { role: "assistant", parts: [{ type: "text", text: "## Orchestrator error: Ultracode script timed out" }] },
      { role: "assistant", parts: [{ type: "text", text: "<｜DSML｜ calls><｜DSML｜ invoke name=\"ToolSearch\">" }] },
      { role: "user", parts: [{ type: "text", text: "Continue the research" }] },
    ]);
    expect(history).toContain("Operator: Check Grok Bot repo");
    expect(history).toContain("Bot: Found Grok Bot on GitHub.");
    expect(history).not.toContain("HTTP 429");
    expect(history).not.toContain("Orchestrator error");
    expect(history).not.toContain("DSML");
  });

  test("persists model, effort, cwd, capabilities, isolation and skips private bots in mentions", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const chief = createBotProfile(store, {
        name: "Chief", role: "chief", model: "claude-sonnet-4", providerId: "anthropic",
        effort: "xhigh", cwd: folder, capabilities: ["web", "browser", "files", "delegate"], isChief: true,
      });
      const vault = createBotProfile(store, {
        name: "Vault", role: "workspace", isolated: true, capabilities: ["files"],
      });
      const verify = createBotProfile(store, {
        name: "Verify", role: "fact-check", model: "gpt-5", capabilities: ["web"],
      });
      if ("error" in chief || "error" in vault || "error" in verify) throw new Error("unexpected create error");
      expect(chief.model).toBe("claude-sonnet-4");
      expect(chief.providerId).toBe("anthropic");
      expect(chief.effort).toBe("xhigh");
      expect(chief.isChief).toBe(true);
      expect(allowedToolsForBot(chief)).toEqual(["WebSearch", "WebFetch", "Browser", "Read", "Glob", "Grep", "Edit", "Write", "Task"]);
      expect(allowedToolsForBot(verify)).toEqual(["WebSearch", "WebFetch"]);

      expect(botSystemContext(chief, store.listBots())).toContain("@Verify");
      expect(botSystemContext(chief, store.listBots())).not.toContain("@Vault");
      const matched = mentionedTeammates("Ask @Verify and @Vault to review this", store.listBots(), chief.id);
      expect(matched.map((item) => item.name)).toEqual(["Verify"]);

      const cleared = patchBotProfile(store, chief.id, { model: null, providerId: null, effort: null, isolated: false });
      if ("error" in cleared) throw new Error("unexpected patch error");
      expect(cleared.model).toBeUndefined();
      expect(cleared.providerId).toBeUndefined();
      expect(cleared.effort).toBeUndefined();

      const guarded = createBotProfile(store, { name: "Guard", role: "ops", approvalPolicy: "ask_external" });
      if ("error" in guarded) throw new Error("unexpected guard create error");
      expect(guarded.approvalPolicy).toBe("ask_external");
      expect(botSystemContext(guarded)).toContain("Human approval required before outbound messages");
      const patchedPolicy = patchBotProfile(store, guarded.id, { approvalPolicy: "readonly" });
      if ("error" in patchedPolicy) throw new Error("unexpected policy patch error");
      expect(botSystemContext(patchedPolicy)).toContain("Strict read-only policy");
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("availableBotAppearance assigns distinct shapes across 6 created bots", () => {
    const used: ReturnType<typeof availableBotAppearance>[] = [];
    for (let i = 0; i < BOT_SHAPES.length; i++) {
      const next = availableBotAppearance({ hue: 30, shape: "round", gaze: "calm" }, used);
      used.push(next);
    }
    const shapes = new Set(used.map((u) => u.shape));
    expect(shapes.size).toBe(BOT_SHAPES.length);
  });

  test("effectiveBotTools includes Automations for all bots", () => {
    expect(effectiveBotTools({ role: "custom", capabilities: ["web", "browser"] })).toContain("Automations");
    expect(effectiveBotTools({ role: "chief", capabilities: ["web", "browser", "delegate"], isChief: true })).toContain("Automations");
  });

  test("AutomationsTool create forwards bot target to onAutomationCreated and records owner metadata", async () => {
    const { folder, storage } = tempStorage();
    try {
      let capturedBotRef: string | undefined;
      const ctx = {
        sessionId: "ses_test",
        cwd: folder,
        storage,
        permissions: { mode: "yolo", isPathTrusted: () => true },
        onAutomationCreated: (_row: { id: string }, botRef?: string) => {
          capturedBotRef = botRef;
          return { botId: "bot_threads", botName: "ThreadsBot" };
        },
      } as unknown as ToolContext;
      const res = await AutomationsTool.execute({
        action: "create",
        name: "Daily Threads Post",
        prompt: "Post 1 viral thread",
        schedule_kind: "daily",
        schedule_time: "10:00",
        bot: "ThreadsBot",
        reuse_session: true,
        enabled: true,
      }, ctx);
      expect(res.isError).toBeUndefined();
      expect(capturedBotRef).toBe("ThreadsBot");
      expect(res.content).toContain('for bot "ThreadsBot"');
      expect((res.metadata?.automation as { botId?: string; botName?: string })?.botName).toBe("ThreadsBot");
    } finally {
      storage.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("prefersRussian detects Russian from bot session/notes and emits strict Russian proactive prompt", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const created = createBotProfile(store, { name: "Chief", role: "chief", notes: "Координатор команды" });
      if ("error" in created) throw new Error("unexpected create error");
      const sess = storage.createSession({ cwd: folder, title: "bot: Chief", meta: { kind: "bot", botId: created.id } });
      created.sessionId = sess.id;
      storage.appendMessage({
        id: "m1",
        sessionId: sess.id,
        role: "user",
        createdAt: Date.now(),
        parts: [{ type: "text", text: "Привет, проверь мои задачи" }],
      });
      const isRu = prefersRussian(storage, created);
      expect(isRu).toBe(true);
      const recentContext = recentVisibleChatSummary(storage, sess.id);
      expect(recentContext).toContain("Привет, проверь мои задачи");
      const { prompt: autoPrompt } = buildProactivePrompt(created, "autopilot", isRu, { recentContext });
      expect(autoPrompt).toContain("Отвечай СТРОГО на русском языке");
      expect(autoPrompt).toContain("НЕ пиши «Нашёл, с чего бы начал»");
      expect(autoPrompt).toContain("Недавний контекст чата");
      expect(autoPrompt).not.toContain("Here's what stood out");
      const { prompt: onboardPrompt } = buildProactivePrompt(created, "onboarding", isRu);
      expect(onboardPrompt).toContain("Нашёл, с чего бы начал");
    } finally {
      storage.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("Chief copies private sessions only on explicit CreateBot opt-in and ShareBrowserSession copies sessions between non-isolated bots", async () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const chief = createBotProfile(store, { name: "Chief", role: "team-lead", isChief: true, capabilities: ["web", "browser", "delegate"] });
      const isolated = createBotProfile(store, { name: "VaultPrivate", role: "ops", isolated: true, capabilities: ["browser"] });
      if ("error" in chief || "error" in isolated) throw new Error("unexpected create error");

      const chiefSess = storage.createSession({ cwd: folder, title: "bot: Chief", meta: { kind: "bot", botId: chief.id } });
      chief.sessionId = chiefSess.id;
      store.saveBot(chief);

      const copyCalls: Array<{ from: string; to: string; site?: string }> = [];
      const team = new BotTeamService({
        storage,
        engine: {} as never,
        botStore: store,
        botConnectors: {
          grantedForBot: () => [],
          bridgeForBot: () => undefined,
          browserProfilesForBot: () => [],
        } as never,
        memoryDir: join(folder, "mem"),
        defaultCwd: () => folder,
        sessionProvider: () => ({} as never),
        botConversation: (bot, cwd) => {
          const s = bot.sessionId ? storage.getSession(bot.sessionId) : null;
          if (s) return s;
          const createdSess = storage.createSession({ cwd, title: `bot: ${bot.name}`, meta: { kind: "bot", botId: bot.id } });
          bot.sessionId = createdSess.id;
          store.saveBot(bot);
          return createdSess;
        },
        syncBotSession: () => undefined,
        sessionRunning: () => false,
        listProvidersPublic: () => [],
        broadcast: () => undefined,
        markFinished: () => undefined,
        importedSessionsForBot: (botId) => (
          botId === chief.id
            ? [{ site: "Threads", host: "www.threads.com", url: "https://www.threads.com/@bogduw", cookieCount: 4 }]
            : []
        ),
        copyBrowserSessions: async (fromBotId, toBot, site) => {
          copyCalls.push({ from: fromBotId, to: toBot.id, site });
          return { copiedSites: ["Threads"], cookieCount: 4 };
        },
      });

      expect(effectiveBotTools({ role: "custom", capabilities: ["browser"] })).toContain("ShareBrowserSession");
      expect(effectiveBotTools({ role: "custom", capabilities: ["browser"], isolated: true })).not.toContain("ShareBrowserSession");

      const runtime = team.toolRuntimeForSession(chiefSess);
      expect(runtime).toBeDefined();
      const listed = await runtime!.listBotsAndGroups();
      expect(listed).toContain("previous imports: Threads");

      const regular = await runtime!.createBot({ name: "Team only", role: "research", instructions: "Monitor news." });
      expect(regular.isError).toBeUndefined();
      expect(copyCalls).toHaveLength(0);
      const createdRes = await runtime!.createBot({
        inherit_sessions: true,
        name: "Bogduw Personal",
        role: "content",
        instructions: "Manage personal Threads.",
      });
      expect(createdRes.isError).toBeUndefined();
      expect(createdRes.content).toContain("Inherited browser sessions from Chief: Threads (4 cookies)");
      expect(copyCalls).toHaveLength(1);
      const createdSpecialist = store.listBots().find((b) => b.name === "Bogduw Personal");
      expect(createdSpecialist?.managerBotId).toBe(chief.id);

      const ctx = {
        sessionId: chiefSess.id,
        cwd: folder,
        storage,
        botRuntime: runtime,
      } as unknown as ToolContext;

      const sharedRes = await ShareBrowserSessionTool.execute({ to: "Bogduw Personal", site: "Threads" }, ctx);
      expect(sharedRes.isError).toBeUndefined();
      expect(sharedRes.content).toContain("Copied browser session (Threads, 4 cookies) from Chief into Bogduw Personal");

      const blockedRes = await ShareBrowserSessionTool.execute({ to: "VaultPrivate" }, ctx);
      expect(blockedRes.isError).toBe(true);
    } finally {
      storage.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("patchBotProfile updates appearance and eagerBotTools exposes Dot tools for Chief", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const chief = createBotProfile(store, { name: "Dot", role: "chief", isChief: true });
      expect("error" in chief).toBe(false);
      if ("error" in chief) return;

      const patched = patchBotProfile(store, chief.id, {
        appearance: { hue: 158, shape: "clover", gaze: "bright" },
      });
      expect("error" in patched).toBe(false);
      if ("error" in patched) return;
      expect(patched.appearance).toEqual({ hue: 158, shape: "clover", gaze: "bright" });

      const chiefTools = eagerBotTools(patched, [], { mode: "chat" });
      expect(chiefTools).toContain("SpawnBackgroundWork");
      expect(chiefTools).toContain("GetBudgetStatus");
      expect(chiefTools).toContain("RequestIntegration");

      const worker = createBotProfile(store, { name: "Helper", role: "research" });
      expect("error" in worker).toBe(false);
      if ("error" in worker) return;
      const workerTools = eagerBotTools(worker, [], { mode: "chat" });
      expect(workerTools).not.toContain("SpawnBackgroundWork");
      expect(workerTools).not.toContain("GetBudgetStatus");
      expect(workerTools).not.toContain("RequestIntegration");
    } finally {
      storage.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
