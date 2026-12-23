import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@chorux/core";
import type { QueryEngine } from "@chorux/engine";
import type { LlmProvider } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { BOTS_KV_KEY, listFromKv, seedBots, type BotProfile } from "../src/bots";
import { BotTeamService } from "../src/bot-team-service";
import type { BotConnectorsManager } from "../src/connectors";
import {
  DotVoiceHub,
  VoiceTopicGuard,
  buildDotVoiceSystemPrompt,
  buildDotVoiceToolDeclarations,
  buildChoruxVoiceSystemPrompt,
  buildChoruxVoiceToolDeclarations,
  buildSkyDiveVoiceToolDeclarations,
  buildGeminiLiveSetupFrame,
  buildOpenAiRealtimeSessionUpdate,
  type VoiceServerEvent,
} from "../src/dot-voice";
import { VoiceClauseChunker } from "../src/voice-clause-chunker";
import { LocalLiveAdapter } from "../src/dot-voice-local-live";
import { VoicePackClient } from "../src/voice-pack-client";
import { VoicePackManager } from "../src/voice-pack-manager";

describe("Dot Voice protocol builders", () => {
  test("buildGeminiLiveSetupFrame enables barge-in and NON_BLOCKING async tools", () => {
    const tools = buildDotVoiceToolDeclarations();
    const frame = buildGeminiLiveSetupFrame({
      systemPrompt: buildDotVoiceSystemPrompt("Dot"),
      tools,
    });
    expect(frame.setup.model).toBe("models/gemini-live-1");
    expect(frame.setup.realtimeInputConfig.activityHandling).toBe("START_OF_ACTIVITY_INTERRUPTS");
    const decls = frame.setup.tools[0].functionDeclarations as Array<{ name: string; behavior?: string }>;
    expect(decls.find((d) => d.name === "SpawnBackgroundWork")?.behavior).toBe("NON_BLOCKING");
    expect(decls.find((d) => d.name === "DelegateWork")?.behavior).toBe("NON_BLOCKING");
    expect(decls.find((d) => d.name === "ListBots")?.behavior).toBeUndefined();
  });

  test("buildOpenAiRealtimeSessionUpdate sets fixed instructions and interruptible server VAD", () => {
    const tools = buildDotVoiceToolDeclarations();
    const frame = buildOpenAiRealtimeSessionUpdate({
      systemPrompt: buildDotVoiceSystemPrompt("Dot"),
      tools,
    });
    expect(frame.type).toBe("session.update");
    expect(frame.session.turn_detection.interrupt_response).toBe(true);
    expect(frame.session.instructions).toContain("full-duplex");
    expect(frame.session.tools.some((t) => t.name === "SpawnBackgroundWork")).toBe(true);
  });

  test("VoiceTopicGuard suppresses stale versions and duplicate tool calls", () => {
    const guard = new VoiceTopicGuard();
    const v1 = guard.register("work:W1");
    const v2 = guard.register("work:W1");
    expect(guard.isLatest("work:W1", v1)).toBe(false);
    expect(guard.isLatest("work:W1", v2)).toBe(true);

    expect(guard.claimDedupe("SpawnBackgroundWork", { title: "A" })).toBe(true);
    expect(guard.claimDedupe("SpawnBackgroundWork", { title: "A" })).toBe(false);
    expect(guard.claimDedupe("SpawnBackgroundWork", { title: "B" })).toBe(true);
  });

  test("Chorux harness and Glide tool declarations expose expected non-blocking tools", () => {
    const skydive = buildSkyDiveVoiceToolDeclarations();
    expect(skydive.find((t) => t.name === "GlideRunGoal")?.nonBlocking).toBe(true);
    expect(skydive.find((t) => t.name === "GlideAct")?.nonBlocking).toBe(true);
    expect(skydive.map((t) => t.name)).toContain("GlideStop");

    const harness = buildChoruxVoiceToolDeclarations();
    expect(harness.find((t) => t.name === "RunChoruxTask")?.nonBlocking).toBe(true);
    expect(harness.map((t) => t.name)).toContain("GlideRunGoal");
    expect(harness.map((t) => t.name)).toContain("GlideAct");
    expect(harness.map((t) => t.name)).toContain("CheckWorkspaceStatus");
    expect(harness.map((t) => t.name)).toContain("StopChoruxRun");
    expect(harness.map((t) => t.name)).toContain("EndCall");

    const prompt = buildChoruxVoiceSystemPrompt("My App", "/tmp/my-app");
    expect(prompt).toContain("RunChoruxTask");
    expect(prompt).toContain("GlideRunGoal");
  });
});

describe("DotVoiceHub harness scope + SkyDive wiring", () => {
  test("opens harness call, runs task, notifies settled run, and toggles SkyDive + video.frame", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-harness-voice-"));
    const storage = new Storage(join(dir, "hv.db"));
    const session = storage.createSession({ cwd: dir, title: "Landing Page", meta: { permissions: "auto" } });
    const botStore = {
      listBots: () => listFromKv(storage),
      getBot: (botId: string) => listFromKv(storage).find((b) => b.id === botId) ?? null,
      saveBot: (bot: BotProfile) => {
        const next = listFromKv(storage).filter((b) => b.id !== bot.id);
        next.push(bot);
        storage.setKV(BOTS_KV_KEY, next);
      },
      deleteBot: () => false,
      getSession: (sid: string) => storage.getSession(sid),
    };
    const mockEngine = { run: async () => ({ reason: "done" }), abort: () => {} } as unknown as QueryEngine;
    const mockConnectors = { grantedForBot: () => [] } as unknown as BotConnectorsManager;
    const mockProvider = { id: "mock", model: "mock-voice", supportsVision: false, async *stream() {} } as unknown as LlmProvider;
    const team = new BotTeamService({
      storage,
      engine: mockEngine,
      botStore,
      botConnectors: mockConnectors,
      memoryDir: join(dir, "memory"),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      botConversation: (_b, cwd) => storage.createSession({ cwd, title: "bot", meta: { kind: "bot" } }),
      syncBotSession: () => {},
      sessionRunning: () => false,
      listProvidersPublic: () => [],
      broadcast: () => {},
      markFinished: () => {},
    });

    const adapterSent: Array<{ type: string }> = [];
    const socketEvents: VoiceServerEvent[] = [];
    const taskRuns: Array<{ sessionId: string; instruction: string; title: string }> = [];
    let emitTranscript: ((ev: VoiceServerEvent) => void) | undefined;
    let execGlideGoal: (() => Promise<{ output: string; queued?: boolean }>) | undefined;

    const hub = new DotVoiceHub({
      storage,
      botStore,
      botTeamService: team,
      botConversation: (_b, cwd) => storage.createSession({ cwd, title: "bot", meta: { kind: "bot" } }),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      resolveCloudKey: () => null,
      broadcast: () => {},
      hasLocalStt: () => false,
      runHarnessTask: async (sid, instruction, title) => {
        taskRuns.push({ sessionId: sid, instruction, title });
        return { ok: true, queued: true, message: `Started "${title}"` };
      },
      checkHarnessStatus: async () => "RUNNING",
      createSkyDiveSession: (deps) => {
        const { SkyDiveLiveSession } = require("../src/skydive-live") as typeof import("../src/skydive-live");
        return new SkyDiveLiveSession({
          ...deps,
          resolveVisionPlanner: () => ({
            decide: async () => ({ action: "done", answer: "Открыл письмо от ChatGPT: код 777." }),
          }),
          captureFrame: async () => Buffer.from("fake-jpeg"),
          getDisplayBounds: async () => ({ widthPt: 1710, heightPt: 1112 }),
          axClient: {
            capabilities: async () => ({ accessibilityTrusted: true, screenRecordingAllowed: true, displays: 1, frontmostApp: "Safari" }),
            observe: async () => ({ pid: 1, startSec: 0, startUsec: 0, appName: "Safari", generation: 1, truncated: false, elements: [] }),
            perform: async () => ({ via: "ax" }),
            overlay: async () => ({ ok: true, action: "clear", headless: true }),
            cancel: async () => ({ epoch: 2, released: [] }),
          },
          cadenceMs: 60_000,
        });
      },
      adapterFactory: () => ({
        provider: "local",
        model: "mock-harness",
        connect: async (cfg) => {
          expect(cfg.tools.some((t) => t.name === "RunChoruxTask")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "GlideRunGoal")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "GlideAct")).toBe(true);
          const runRes = await cfg.executeTool("RunChoruxTask", { title: "Hero polish", instruction: "Tighten hero spacing" });
          expect(runRes.queued).toBe(true);
          execGlideGoal = () => cfg.executeTool("GlideRunGoal", { goal: "Открой письмо ChatGPT", targetText: "ChatGPT" });
        },
        send: async (ev) => { adapterSent.push({ type: ev.type }); },
        onEvent: (h) => { emitTranscript = h; return () => {}; },
        close: async () => {},
      }),
    });

    try {
      const rec = await hub.openCall(
        { scope: "harness", sessionId: session.id, greetFirst: false },
        { sendJson: (ev) => socketEvents.push(ev), close: () => {} },
      );
      expect(rec).not.toBeNull();
      expect(taskRuns).toEqual([{ sessionId: session.id, instruction: "Tighten hero spacing", title: "Hero polish" }]);
      expect(socketEvents.some((e) => e.type === "call.ready" && e.scope === "harness")).toBe(true);

      await hub.handleClientEvent(rec!.callKey, { type: "skydive.toggle", enabled: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(adapterSent.some((e) => e.type === "video.frame")).toBe(true);
      expect(socketEvents.some((e) => e.type === "skydive.state" && e.state.enabled)).toBe(true);

      emitTranscript?.({ type: "transcript", role: "user", text: "зайди в", final: true });
      emitTranscript?.({ type: "transcript", role: "user", text: "браузер", final: true });
      await new Promise((r) => setTimeout(r, 25));
      expect(socketEvents.some((e) => e.type === "tool.event" && e.name === "GlideInstant")).toBe(true);

      // Anti-stall watchdog: explicit screen request with no GlideAct triggers ONE urgent nudge on audio.done.
      const beforeInjects = adapterSent.filter((e) => e.type === "text.inject").length;
      emitTranscript?.({ type: "transcript", role: "user", text: "кликни по кнопке войти справа", final: true });
      emitTranscript?.({ type: "audio.done" });
      await new Promise((r) => setTimeout(r, 15));
      expect(adapterSent.filter((e) => e.type === "text.inject").length).toBe(beforeInjects + 1);
      // Must NOT spam nudge twice for the same utterance.
      emitTranscript?.({ type: "audio.done" });
      await new Promise((r) => setTimeout(r, 15));
      expect(adapterSent.filter((e) => e.type === "text.inject").length).toBe(beforeInjects + 1);

      const notified = await hub.notifyHarnessRunSettled(session.id, { summary: "Updated hero padding" });
      expect(notified).toBe(true);
      expect(adapterSent.some((e) => e.type === "tool.result")).toBe(true);

      // Verify GlideRunGoal runs async and sends verified tool.result back into voice call.
      const beforeResults = adapterSent.filter((e) => e.type === "tool.result").length;
      const goalRes = await execGlideGoal?.();
      expect(goalRes?.queued).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(adapterSent.filter((e) => e.type === "tool.result").length).toBeGreaterThan(beforeResults);
      expect(socketEvents.some((e) => e.type === "tool.event" && e.name === "GlideRunGoal" && e.status === "done")).toBe(true);

      await hub.endCall(rec!.callKey, rec!.callId);
      const summaryMsg = storage.listMessages(session.id).find((m) => m.meta?.kind === "dot_call_summary");
      expect(summaryMsg).toBeDefined();
      expect((summaryMsg?.meta as { scope?: string; launchedWorks?: Array<{ title: string }> })?.scope).toBe("harness");
    } finally {
      await hub.closeAll();
      await team.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DotVoiceHub local cascade end-to-end", () => {
  test("opens local call, processes parallel text, notifies settled work, and logs call summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-dot-voice-"));
    const storage = new Storage(join(dir, "voice.db"));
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
    const chief = botStore.listBots().find((b) => b.isChief)!;
    const botConversation = (bot: BotProfile, cwd: string): Session => {
      if (bot.sessionId) {
        const existing = storage.getSession(bot.sessionId);
        if (existing) return existing;
      }
      const sess = storage.createSession({
        cwd,
        title: `bot: ${bot.name}`,
        meta: { kind: "bot", botId: bot.id, permissions: "auto" },
      });
      botStore.saveBot({ ...bot, sessionId: sess.id, updatedAt: Date.now() });
      return sess;
    };
    const mockEngine = {
      run: async () => ({ reason: "done" }),
      abort: () => {},
    } as unknown as QueryEngine;
    const mockConnectors = { grantedForBot: () => [] } as unknown as BotConnectorsManager;
    const mockProvider = {
      id: "mock",
      model: "mock-voice",
      supportsVision: false,
      async *stream() {},
    } as unknown as LlmProvider;

    const team = new BotTeamService({
      storage,
      engine: mockEngine,
      botStore,
      botConnectors: mockConnectors,
      memoryDir: join(dir, "memory"),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      botConversation,
      syncBotSession: () => {},
      sessionRunning: () => false,
      listProvidersPublic: () => [],
      broadcast: () => {},
      markFinished: () => {},
    });

    const hub = new DotVoiceHub({
      storage,
      botStore,
      botTeamService: team,
      botConversation,
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      resolveCloudKey: () => null,
      broadcast: () => {},
      hasLocalStt: () => false,
      synthesizeTts: async () => null,
    });

    const sent: VoiceServerEvent[] = [];
    let closed = false;
    try {
      const status = hub.getStatus();
      expect(status.defaultProvider).toBe("local");
      expect(status.providers.find((p) => p.id === "local")?.available).toBe(true);
      expect(status.providers.find((p) => p.id === "gemini-live")?.available).toBe(false);

      const rec = await hub.openCall(
        { botId: chief.id },
        { sendJson: (ev) => sent.push(ev), close: () => { closed = true; } },
      );
      expect(rec).not.toBeNull();
      expect(sent.some((e) => e.type === "call.ready" && e.provider === "local")).toBe(true);

      const injected = await hub.injectText(chief.id, "Привет, как дела?", true);
      expect(injected).toBe(true);
      expect(sent.some((e) => e.type === "transcript" && e.role === "assistant")).toBe(true);
      expect(sent.some((e) => e.type === "tts.fallback")).toBe(true);

      const beforeWorkCount = team.coord.listWorks({ limit: 50 }).length;
      const beforeUserMsgs = storage.listMessages(rec!.sessionId).filter((m) => m.role === "user").length;
      const notified = await hub.notifyWorkSettled(chief.id, {
        workRef: "W12",
        goal: "Audit pricing",
        summary: "Everything looks clean.",
      });
      expect(notified).toBe(true);
      // Settled background updates MUST speak as assistant notes without creating fake user bubbles or recursing into new #W tasks
      expect(storage.listMessages(rec!.sessionId).filter((m) => m.role === "user").length).toBe(beforeUserMsgs);
      expect(team.coord.listWorks({ limit: 50 }).length).toBe(beforeWorkCount);

      await hub.endCall(chief.id);
      expect(closed).toBe(true);

      const msgs = storage.listMessages(rec!.sessionId);
      // Spoken turns stay inside the collapsible call summary card instead of cluttering the main chat.
      expect(msgs.some((m) => m.meta?.kind === "dot_voice")).toBe(false);
      const summaryMsg = msgs.find((m) => m.meta?.kind === "dot_call_summary");
      expect(summaryMsg).toBeDefined();
      const summaryMeta = summaryMsg?.meta as { summary?: string; transcript?: Array<{ role: string; text: string }> };
      expect(Array.isArray(summaryMeta.transcript)).toBe(true);
      expect(summaryMeta.transcript!.length).toBeGreaterThanOrEqual(2);
      expect(summaryMeta.summary?.length).toBeGreaterThan(0);

      // Context injection + voice forwarding: seed a prior report, pass voice="Puck", and check cloud voice lists.
      const voiceStatus = hub.getStatus();
      expect(voiceStatus.providers.find((p) => p.id === "gemini-live")?.voices?.some((v) => v.id === "Puck")).toBe(true);
      expect(voiceStatus.providers.find((p) => p.id === "openai-realtime")?.voices?.some((v) => v.id === "alloy")).toBe(true);
      expect(voiceStatus.providers.find((p) => p.id === "local")?.voices).toBeUndefined();
      expect(voiceStatus.providers.find((p) => p.id === "local-live")?.voices).toBeUndefined();

      storage.appendMessage({
        id: "msg_prior_report",
        sessionId: rec!.sessionId,
        role: "assistant",
        createdAt: Date.now(),
        parts: [{ type: "text", text: "Квартальный отчёт: выручка выросла на 42%." }],
        meta: { kind: "dot_report" },
      });
      let capturedPrompt = "";
      let capturedVoice = "";
      const ctxHub = new DotVoiceHub({
        storage,
        botStore,
        botTeamService: team,
        botConversation,
        defaultCwd: () => dir,
        sessionProvider: () => mockProvider,
        resolveCloudKey: () => null,
        broadcast: () => {},
        hasLocalStt: () => false,
        adapterFactory: () => ({
          provider: "local",
          model: "capture-ctx",
          connect: async (cfg) => {
            capturedPrompt = cfg.systemPrompt;
            capturedVoice = cfg.voice ?? "";
          },
          send: async () => {},
          onEvent: () => () => {},
          close: async () => {},
        }),
      });
      const recCtx = await ctxHub.openCall({ botId: chief.id, voice: "Puck" }, { sendJson: () => {}, close: () => {} });
      expect(capturedPrompt).toContain("выручка выросла на 42%");
      expect(capturedVoice).toBe("Puck");
      if (recCtx) await ctxHub.endCall(chief.id, recCtx.callId);

      // Failed connect must NOT log a fake call summary.
      const beforeFailSummaries = storage.listMessages(rec!.sessionId).filter((m) => m.meta?.kind === "dot_call_summary").length;
      const failHub = new DotVoiceHub({
        storage,
        botStore,
        botTeamService: team,
        botConversation,
        defaultCwd: () => dir,
        sessionProvider: () => mockProvider,
        resolveCloudKey: () => null,
        broadcast: () => {},
        hasLocalStt: () => false,
        adapterFactory: () => ({
          provider: "local",
          model: "fail-conn",
          connect: async () => { throw new Error("boom"); },
          send: async () => {},
          onEvent: () => () => {},
          close: async () => {},
        }),
      });
      expect(await failHub.openCall({ botId: chief.id }, { sendJson: () => {}, close: () => {} })).toBeNull();
      expect(storage.listMessages(rec!.sessionId).filter((m) => m.meta?.kind === "dot_call_summary").length).toBe(beforeFailSummaries);
      await failHub.closeAll();
      await ctxHub.closeAll();

      // callId race protection: delayed close from an older socket must NOT terminate a newer call.
      const sent2: VoiceServerEvent[] = [];
      const rec2 = await hub.openCall(
        { botId: chief.id },
        { sendJson: (ev) => sent2.push(ev), close: () => {} },
      );
      expect(rec2).not.toBeNull();
      await hub.endCall(chief.id, rec!.callId);
      expect(hub.getStatus().activeCall?.callId).toBe(rec2!.callId);
      await hub.endCall(chief.id, rec2!.callId);
      expect(hub.getStatus().activeCall).toBeNull();
    } finally {
      await hub.closeAll();
      await team.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VoiceClauseChunker (Russian + English streaming)", () => {
  test("splits early on Russian soft boundaries, preserves abbreviations/decimals, strips markdown", () => {
    const chunker = new VoiceClauseChunker();
    const out = [
      ...chunker.push("Да, я уже всё **проверил**, т.е. "),
      ...chunker.push("версия v2.1 стоит 3.14 — давай запустим тест!"),
      ...chunker.flush(),
    ];
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[0]).not.toContain("**");
    expect(out.join(" ")).toContain("т.е.");
    expect(out.join(" ")).toContain("3.14");
    expect(out.join(" ")).toContain("запустим тест!");
  });

  test("strips fenced code blocks and avoids splitting on dangling prepositions", () => {
    const chunker = new VoiceClauseChunker();
    const out = [
      ...chunker.push("Вот решение: ```ts\nconst x = 1;\n``` "),
      ...chunker.push("Теперь можно спокойно проверить все остальные компоненты системы без лишних пауз и ошибок."),
      ...chunker.flush(),
    ];
    const joined = out.join(" ");
    expect(joined).not.toContain("const x");
    expect(joined).toContain("Вот решение:");
    expect(out.every((c) => !/\s(и|в|на|с|к|по)$/.test(c.trim()))).toBe(true);
  });
});

describe("LocalLiveAdapter streaming, cues, barge-in & when_idle queue", () => {
  test("streams LLM clauses to TTS with generationId, cancels sidecar on barge-in, and handles when_idle", async () => {
    const cancelledGens: number[] = [];
    const ttsCalls: Array<{ text: string; gen: number }> = [];
    let llmAborted = false;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/backchannels")) {
        return new Response(JSON.stringify({
          profile: "dot-warm",
          speaker: "Vivian",
          sampleRate: 24000,
          cues: { ru: { listening: [{ id: "l1", text: "Угу.", durationMs: 180, pcm16Base64: "AAAA" }], thinking: [] } },
        }), { status: 200 });
      }
      if (url.endsWith("/v1/cancel")) {
        const body = JSON.parse(String(init?.body || "{}")) as { generationId?: number };
        if (body.generationId !== undefined) cancelledGens.push(body.generationId);
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
      }
      if (url.endsWith("/v1/tts/stream")) {
        const body = JSON.parse(String(init?.body || "{}")) as { text: string; generationId: number };
        ttsCalls.push({ text: body.text, gen: body.generationId });
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(new Uint8Array(640).fill(1));
            await new Promise((r) => setTimeout(r, 30));
            if (!init?.signal?.aborted) {
              controller.enqueue(new Uint8Array(640).fill(2));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = new VoicePackClient("http://127.0.0.1:4328", () => "tok", fakeFetch);
    const adapter = new LocalLiveAdapter({ client, thinkingFillerDelayMs: 60, idleFlushDelayMs: 40 });
    const events: VoiceServerEvent[] = [];
    adapter.onEvent((ev) => events.push(ev));

    await adapter.connect({
      botName: "Meridian",
      systemPrompt: "Voice test",
      tools: [],
      executeTool: async () => ({ output: "ok", queued: true, workRef: "W1" }),
      streamTextTurn: async function* (_text, signal) {
        signal.addEventListener("abort", () => { llmAborted = true; });
        yield { type: "text_delta", text: "Да, всё отлично, сейчас гляну." };
        yield { type: "done", stopReason: "end_turn" };
      },
    });

    await adapter.send({ type: "speech.transcript", text: "Привет!" });
    expect(ttsCalls.length).toBeGreaterThanOrEqual(1);
    expect(events.some((e) => e.type === "audio.delta" && (e.generationId ?? 0) > 0)).toBe(true);
    expect(events.some((e) => e.type === "audio.done")).toBe(true);

    // Real barge-in aborts streaming LLM and invokes sidecar /v1/cancel.
    const slowAdapter = new LocalLiveAdapter({ client, thinkingFillerDelayMs: 30, idleFlushDelayMs: 40 });
    const slowEvents: VoiceServerEvent[] = [];
    slowAdapter.onEvent((ev) => slowEvents.push(ev));
    await slowAdapter.connect({
      botName: "Meridian",
      systemPrompt: "Voice test",
      tools: [],
      executeTool: async () => ({ output: "ok" }),
      streamTextTurn: async function* (_text, signal) {
        signal.addEventListener("abort", () => { llmAborted = true; });
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          signal.addEventListener("abort", () => { clearTimeout(t); resolve(); });
        });
        yield { type: "text_delta", text: "Не должно прозвучать." };
      },
    });
    const turnPromise = slowAdapter.send({ type: "speech.transcript", text: "Длинный ответ" });
    await new Promise((r) => setTimeout(r, 45));
    expect(slowEvents.some((e) => e.type === "cue.play" && e.category === "thinking")).toBe(true);
    await slowAdapter.send({ type: "response.cancel", playedMs: 120 });
    await turnPromise;
    expect(llmAborted).toBe(true);
    expect(cancelledGens.length).toBeGreaterThanOrEqual(1);
    expect(slowEvents.some((e) => e.type === "barge_in")).toBe(true);

    // when_idle queues announcement and flushes smoothly after idle delay.
    await slowAdapter.send({
      type: "tool.result",
      callId: "W9",
      name: "W9",
      output: { summary: "Фоновая задача W9 готова!" },
      scheduling: "when_idle",
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(slowEvents.some((e) => e.type === "transcript" && e.role === "assistant" && e.text.includes("W9"))).toBe(true);

    await adapter.close();
    await slowAdapter.close();
  });
});

describe("VoicePackManager local discovery", () => {
  test("reports not_installed without spawning Python when pack is absent", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "chorux-vp-missing-"));
    try {
      const mgr = new VoicePackManager({
        packDir: emptyDir,
        port: 49999,
        fetchImpl: (async () => { throw new Error("unreachable"); }) as unknown as typeof fetch,
      });
      const st = await mgr.getStatus();
      expect(st.running).toBe(false);
      expect(st.ready).toBe(false);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe("Dot Voice proactive greeting, EndCall, SendChatMessage & honest work tracking", () => {
  test("greetFirst speaks without fake user transcript; EndCall waits for playback.drained; SendChatMessage & SpawnBackgroundWork log visibly; STOPPED context is explicit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-dot-voice-ext-"));
    const storage = new Storage(join(dir, "voice.db"));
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
    const chief = botStore.listBots().find((b) => b.isChief)!;
    const botConversation = (bot: BotProfile, cwd: string): Session => {
      if (bot.sessionId) {
        const existing = storage.getSession(bot.sessionId);
        if (existing) return existing;
      }
      const sess = storage.createSession({
        cwd,
        title: `bot: ${bot.name}`,
        meta: { kind: "bot", botId: bot.id, permissions: "auto" },
      });
      botStore.saveBot({ ...bot, sessionId: sess.id, updatedAt: Date.now() });
      return sess;
    };
    const mockEngine = {
      run: async () => ({ reason: "done" }),
      abort: () => {},
    } as unknown as QueryEngine;
    const mockConnectors = { grantedForBot: () => [] } as unknown as BotConnectorsManager;
    const mockProvider = {
      id: "mock",
      model: "mock-voice",
      supportsVision: false,
      async *stream() {},
    } as unknown as LlmProvider;

    const team = new BotTeamService({
      storage,
      engine: mockEngine,
      botStore,
      botConnectors: mockConnectors,
      memoryDir: join(dir, "memory"),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      botConversation,
      syncBotSession: () => {},
      sessionRunning: () => false,
      listProvidersPublic: () => [],
      broadcast: () => {},
      markFinished: () => {},
    });

    // Seed a stopped work and verify buildRecentCallContext explicitly labels it STOPPED — NOT RUNNING.
    const stoppedWork = team.coord.openSelfTask({ botId: chief.id, goal: "Old report task" });
    team.coord.settleWork(stoppedWork.workId, "stopped", { error: "Chorux restarted." });

    let execToolRef: ((name: string, args: Record<string, unknown>) => Promise<{ output: string; isError?: boolean; workRef?: string; queued?: boolean }>) | null = null;
    let capturedPrompt = "";
    const injectedEvents: Array<{ type: string; role?: string; text?: string }> = [];
    const sentEvents: VoiceServerEvent[] = [];
    let closed = false;

    const hub = new DotVoiceHub({
      storage,
      botStore,
      botTeamService: team,
      botConversation,
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      resolveCloudKey: () => null,
      broadcast: () => {},
      hasLocalStt: () => false,
      adapterFactory: () => ({
        provider: "local",
        model: "test-ext",
        connect: async (cfg) => {
          execToolRef = cfg.executeTool;
          capturedPrompt = cfg.systemPrompt;
        },
        send: async (ev) => {
          if (ev.type === "text.inject") {
            injectedEvents.push({ type: ev.type, role: ev.role, text: ev.text });
          }
        },
        onEvent: () => () => {},
        close: async () => {},
      }),
    });

    try {
      const rec = await hub.openCall(
        { botId: chief.id, greetFirst: true },
        { sendJson: (ev) => sentEvents.push(ev), close: () => { closed = true; } },
      );
      expect(rec).not.toBeNull();
      expect(capturedPrompt).toContain("STOPPED — NOT RUNNING");
      expect(capturedPrompt).toContain("STRICT HONESTY & EXECUTION RULE");
      expect(capturedPrompt).toContain("EndCall");

      // Wait for the 320ms proactive greeting injection.
      await new Promise((r) => setTimeout(r, 420));
      expect(injectedEvents.length).toBe(1);
      expect(injectedEvents[0].role).toBe("system");
      expect(storage.listMessages(rec!.sessionId).filter((m) => m.role === "user").length).toBe(0);

      // SendChatMessage posts immediately into Dot's chat.
      const msgRes = await execToolRef!("SendChatMessage", { title: "Сводка", text: "Всё проверено." });
      expect(msgRes.isError).toBeUndefined();
      const noteMsg = storage.listMessages(rec!.sessionId).find((m) => m.meta?.kind === "dot_voice_note");
      expect(noteMsg).toBeDefined();

      // SpawnBackgroundWork posts dot_voice_work_launched marker & records launchedWorks on summary.
      const workRes = await execToolRef!("SpawnBackgroundWork", { title: "Свежий отчёт", goal: "Собрать статистику", routing_mode: "economy" });
      expect(workRes.isError).toBeUndefined();
      expect(workRes.workRef).toBeTruthy();
      const launchMsg = storage.listMessages(rec!.sessionId).find((m) => m.meta?.kind === "dot_voice_work_launched");
      expect(launchMsg).toBeDefined();

      // EndCall emits call.ending, stays open until playback.drained, then closes & logs summary.
      const endRes = await execToolRef!("EndCall", { reason: "user_goodbye" });
      expect(endRes.isError).toBeUndefined();
      expect(sentEvents.some((e) => e.type === "call.ending")).toBe(true);
      expect(closed).toBe(false);

      await hub.handleClientEvent(chief.id, { type: "playback.drained" });
      expect(closed).toBe(true);

      const summaryMsg = storage.listMessages(rec!.sessionId).find((m) => m.meta?.kind === "dot_call_summary");
      expect(summaryMsg).toBeDefined();
      const sMeta = summaryMsg?.meta as { launchedWorks?: Array<{ workRef: string; title: string }> };
      expect(sMeta.launchedWorks?.length).toBe(1);
      expect(sMeta.launchedWorks?.[0].workRef).toBe(workRes.workRef);

      await hub.closeAll();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DotVoiceHub v4: unified tools, screenshot, muted walkaway & floating pill", () => {
  test("GlideSendScreenshot saves real image, GlideAct redirects raw click, NavigateChoruxUI broadcasts, muted mission calls out and delivers report on unmute", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-dot-v4-"));
    const storage = new Storage(join(dir, "v4.db"));
    const session = storage.createSession({ cwd: dir, title: "UMA Site", meta: { permissions: "auto" } });
    const botStore = {
      listBots: () => listFromKv(storage),
      getBot: (botId: string) => listFromKv(storage).find((b) => b.id === botId) ?? null,
      saveBot: (bot: BotProfile) => {
        const next = listFromKv(storage).filter((b) => b.id !== bot.id);
        next.push(bot);
        storage.setKV(BOTS_KV_KEY, next);
      },
      deleteBot: () => false,
      getSession: (sid: string) => storage.getSession(sid),
    };
    seedBots(botStore);
    const mockEngine = { run: async () => ({ reason: "done" }), abort: () => {} } as unknown as QueryEngine;
    const mockConnectors = { grantedForBot: () => [] } as unknown as BotConnectorsManager;
    const mockProvider = { id: "mock", model: "mock-voice", supportsVision: false, async *stream() {} } as unknown as LlmProvider;
    const team = new BotTeamService({
      storage,
      engine: mockEngine,
      botStore,
      botConnectors: mockConnectors,
      memoryDir: join(dir, "memory"),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      botConversation: (b, cwd) => {
        if (b.sessionId) {
          const ex = storage.getSession(b.sessionId);
          if (ex) return ex;
        }
        const s = storage.createSession({ cwd, title: `bot: ${b.name}`, meta: { kind: "bot", botId: b.id } });
        botStore.saveBot({ ...b, sessionId: s.id, updatedAt: Date.now() });
        return s;
      },
      syncBotSession: () => {},
      sessionRunning: () => false,
      listProvidersPublic: () => [],
      broadcast: () => {},
      markFinished: () => {},
    });

    const broadcasts: Array<Record<string, unknown>> = [];
    const adapterSent: Array<{ type: string; text?: string; scheduling?: string }> = [];
    const pillUpdates: Array<Record<string, unknown>> = [];
    let emitPillAction: ((ev: Record<string, unknown>) => void) | undefined;
    let execToolRef: ((name: string, args: Record<string, unknown>) => Promise<{ output: string; isError?: boolean; queued?: boolean }>) | undefined;
    const socketEvents: VoiceServerEvent[] = [];

    const hub = new DotVoiceHub({
      storage,
      botStore,
      botTeamService: team,
      botConversation: (b, cwd) => {
        if (b.sessionId) {
          const ex = storage.getSession(b.sessionId);
          if (ex) return ex;
        }
        const s = storage.createSession({ cwd, title: `bot: ${b.name}`, meta: { kind: "bot", botId: b.id } });
        botStore.saveBot({ ...b, sessionId: s.id, updatedAt: Date.now() });
        return s;
      },
      defaultCwd: () => dir,
      attachmentsDir: join(dir, "attachments"),
      logsDir: join(dir, "logs"),
      sessionProvider: () => mockProvider,
      resolveCloudKey: () => null,
      broadcast: (ev) => broadcasts.push(ev as unknown as Record<string, unknown>),
      hasLocalStt: () => false,
      listHarnessSessions: () => [{ id: session.id, title: session.title, cwd: dir, running: false }],
      createSkyDiveSession: (deps) => {
        const { SkyDiveLiveSession } = require("../src/skydive-live") as typeof import("../src/skydive-live");
        return new SkyDiveLiveSession({
          ...deps,
          resolveVisionPlanner: () => ({
            decide: async () => ({ action: "done", answer: "В X вышли релизы Model Alpha и Beta." }),
          }),
          captureFrame: async () => Buffer.from("fake-shot-bytes"),
          getDisplayBounds: async () => ({ widthPt: 1710, heightPt: 1112 }),
          axClient: {
            capabilities: async () => ({ accessibilityTrusted: true, screenRecordingAllowed: true, displays: 1, frontmostApp: "Google Chrome" }),
            capture: async () => ({
              jpegBase64: Buffer.from("real-jpeg-data").toString("base64"),
              widthPt: 1710,
              heightPt: 1112,
              widthPx: 1600,
              heightPx: 1040,
              frontmostApp: "Google Chrome",
              frontmostUrl: "https://x.com",
            }),
            observe: async () => ({ pid: 1, startSec: 0, startUsec: 0, appName: "Google Chrome", generation: 1, truncated: false, elements: [] }),
            perform: async () => ({ via: "ax" }),
            overlay: async () => ({ ok: true, action: "done", headless: true }),
            callPill: async (p) => { pillUpdates.push(p as Record<string, unknown>); return { ok: true, headless: true }; },
            onEvent: (h) => { emitPillAction = h; return () => {}; },
            cancel: async () => ({ epoch: 2, released: [] }),
          },
          cadenceMs: 60_000,
        });
      },
      adapterFactory: () => ({
        provider: "local",
        model: "mock-v4",
        connect: async (cfg) => {
          execToolRef = cfg.executeTool;
          expect(cfg.tools.some((t) => t.name === "GlideSendScreenshot")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "NavigateChoruxUI")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "SendToDot")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "ListChoruxSessions")).toBe(true);
        },
        send: async (ev) => {
          adapterSent.push({
            type: ev.type,
            text: "text" in ev ? ev.text : undefined,
            scheduling: "scheduling" in ev ? ev.scheduling : undefined,
          });
        },
        onEvent: () => () => {},
        close: async () => {},
      }),
    });

    try {
      const rec = await hub.openCall(
        { scope: "harness", sessionId: session.id, greetFirst: false, skydive: true },
        { sendJson: (ev) => socketEvents.push(ev), close: () => {} },
      );
      expect(rec).not.toBeNull();
      await new Promise((r) => setTimeout(r, 20));

      // Floating pill action relays toggleMute remotely to client
      emitPillAction?.({ event: "callPill.action", action: "toggleMute" });
      expect(socketEvents.some((e) => e.type === "call.remote_action" && e.action === "toggleMute")).toBe(true);

      // GlideSendScreenshot saves a REAL image attachment part
      const shotRes = await execToolRef!("GlideSendScreenshot", { title: "X.com", caption: "Свежий экран" });
      expect(shotRes.isError).toBeUndefined();
      const shotMsg = storage.listMessages(session.id).find((m) => m.parts.some((p) => p.type === "attachment"));
      expect(shotMsg).toBeDefined();

      // ListChoruxSessions & NavigateChoruxUI
      const listRes = await execToolRef!("ListChoruxSessions", { query: "UMA" });
      expect(listRes.output).toContain("UMA Site");
      await execToolRef!("NavigateChoruxUI", { workspaceMode: "dot", panel: "browser" });
      expect(broadcasts.some((b) => b.type === "ui.navigate" && b.workspaceMode === "dot" && b.panel === "browser")).toBe(true);

      // Raw click in GlideAct is redirected to verified GlideRunGoal
      const guardRes = await execToolRef!("GlideAct", { commands: ["click 500 500 left"], label: "Первая ссылка" });
      expect(guardRes.output).toContain("redirected to verified GlideRunGoal");
      await new Promise((r) => setTimeout(r, 40));

      // Mute walkaway mission: silent report + short callout, then full summary on unmute!
      await hub.handleClientEvent(rec!.callKey, { type: "call.ui_sync", muted: true, callState: "listening", elapsedSec: 12 });
      const beforeInject = adapterSent.filter((e) => e.type === "text.inject").length;
      await execToolRef!("GlideRunGoal", { goal: "Посмотри, что вышло в Твиттере", mode: "mission" });
      await new Promise((r) => setTimeout(r, 60));

      expect(pillUpdates.some((p) => p.attention === "ready")).toBe(true);
      expect(adapterSent.some((e) => e.type === "tool.result" && e.scheduling === "silent")).toBe(true);
      expect(adapterSent.filter((e) => e.type === "text.inject").length).toBeGreaterThan(beforeInject);

      // Unmute delivers the full spoken summary!
      const beforeUnmute = adapterSent.filter((e) => e.type === "text.inject").length;
      await hub.handleClientEvent(rec!.callKey, { type: "call.ui_sync", muted: false, callState: "listening", elapsedSec: 32 });
      await new Promise((r) => setTimeout(r, 1_550));
      expect(adapterSent.filter((e) => e.type === "text.inject").length).toBeGreaterThan(beforeUnmute);

      // ReadSessionContext reads another session's recent messages
      storage.appendMessage({
        id: "m_ctx_1",
        sessionId: session.id,
        role: "assistant",
        createdAt: Date.now(),
        parts: [{ type: "text", text: "Аудит завершён: нашли 3 ключевых отличия Higgsfield." }],
      });
      const ctxRes = await execToolRef!("ReadSessionContext", { sessionTitle: "UMA Site", limit: 4 });
      expect(ctxRes.output).toContain("3 ключевых отличия Higgsfield");

      await hub.endCall(rec!.callKey, rec!.callId);
      expect(pillUpdates.at(-1)?.active).toBe(false);
    } finally {
      await hub.closeAll();
      await team.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles voice ResolveApproval, AnswerAgentQuestion, notifyPendingPrompt, and multi-bot Notch status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-voice-approval-"));
    const storage = new Storage(join(dir, "chorux.db"));
    const botsMap = new Map<string, BotProfile>();
    const botStore = {
      listBots: () => [...botsMap.values()],
      getBot: (botId: string) => botsMap.get(botId) ?? null,
      saveBot: (b: BotProfile) => { botsMap.set(b.id, b); },
      deleteBot: () => false,
      getSession: (sid: string) => storage.getSession(sid),
    };
    const session = storage.createSession({ cwd: dir, title: "Release App" });
    const mockEngine = { run: async () => ({ reason: "done" }), abort: () => {} } as unknown as QueryEngine;
    const mockConnectors = { grantedForBot: () => [] } as unknown as BotConnectorsManager;
    const mockProvider = { id: "mock", model: "mock-voice", supportsVision: false, async *stream() {} } as unknown as LlmProvider;
    const team = new BotTeamService({
      storage,
      engine: mockEngine,
      botStore,
      botConnectors: mockConnectors,
      memoryDir: join(dir, "memory"),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      botConversation: (_b, cwd) => storage.createSession({ cwd, title: "bot", meta: { kind: "bot" } }),
      syncBotSession: () => {},
      sessionRunning: () => false,
      listProvidersPublic: () => [],
      broadcast: () => {},
      markFinished: () => {},
    });

    const pillUpdates: Array<{ statusText?: string; attention?: string; active?: boolean }> = [];
    const adapterSent: Array<{ type: string; text?: string }> = [];
    let execToolRef: ((name: string, args: Record<string, unknown>) => Promise<{ output: string; isError?: boolean }>) | undefined;
    let pending: { sessionId: string; sessionTitle: string; kind: "approval" | "ask"; requestId: string; summary: string; options?: string[] } | null = null;
    const decisions: Array<{ kind: string; requestId: string; val: unknown }> = [];

    const hub = new DotVoiceHub({
      storage,
      botStore,
      botTeamService: team,
      botConversation: (_b, cwd) => storage.createSession({ cwd, title: "bot", meta: { kind: "bot" } }),
      defaultCwd: () => dir,
      sessionProvider: () => mockProvider,
      resolveCloudKey: () => null,
      broadcast: () => {},
      hasLocalStt: () => false,
      getPendingPrompt: () => pending,
      resolveApproval: (_sid, requestId, decision) => {
        decisions.push({ kind: "approval", requestId, val: decision });
        pending = null;
        return true;
      },
      answerQuestion: (_sid, requestId, answers) => {
        decisions.push({ kind: "ask", requestId, val: answers });
        pending = null;
        return true;
      },
      activeBackgroundSummary: () => ({ runningWorks: 2, waitingWorks: 0, runningHarness: 0, label: "В фоне · 2 задачи" }),
      createSkyDiveSession: (deps) => {
        const { SkyDiveLiveSession } = require("../src/skydive-live") as typeof import("../src/skydive-live");
        return new SkyDiveLiveSession({
          ...deps,
          cadenceMs: 60_000,
          axClient: {
            capabilities: async () => ({ accessibilityTrusted: true, screenRecordingAllowed: true, displays: 1 }),
            observe: async () => ({ pid: 1, startSec: 0, startUsec: 0, appName: "Safari", generation: 1, truncated: false, elements: [] }),
            perform: async () => ({ via: "ax" }),
            overlay: async () => ({ ok: true, action: "done", headless: true }),
            callPill: async (p) => { pillUpdates.push(p as { statusText?: string; attention?: string; active?: boolean }); return { ok: true, headless: true }; },
            cancel: async () => ({ epoch: 2, released: [] }),
          },
        });
      },
      adapterFactory: () => ({
        provider: "local",
        model: "mock-voice-approval",
        connect: async (cfg) => {
          expect(cfg.tools.some((t) => t.name === "ResolveApproval")).toBe(true);
          expect(cfg.tools.some((t) => t.name === "AnswerAgentQuestion")).toBe(true);
          execToolRef = cfg.executeTool;
        },
        send: async (ev) => { adapterSent.push({ type: ev.type, text: "text" in ev ? ev.text : undefined }); },
        onEvent: () => () => {},
        close: async () => {},
      }),
    });

    try {
      const rec = await hub.openCall(
        { scope: "harness", sessionId: session.id, greetFirst: false },
        { sendJson: () => {}, close: () => {} },
      );
      expect(rec).not.toBeNull();
      // Multi-bot background work status shows on the Notch Island automatically
      expect(pillUpdates.some((p) => p.attention === "working" && p.statusText === "В фоне · 2 задачи")).toBe(true);

      // Pending approval notifies voice call + Notch Island -> ResolveApproval clears it
      pending = { sessionId: session.id, sessionTitle: "Release App", kind: "approval", requestId: "apr_1", summary: "Run bun test" };
      await hub.notifyPendingPrompt(session.id, { kind: "approval", requestId: "apr_1", title: "Shell command", summary: "Run bun test" });
      expect(pillUpdates.at(-1)?.attention).toBe("need_user");
      expect(adapterSent.some((e) => e.type === "text.inject" && e.text?.includes("ResolveApproval"))).toBe(true);
      const aprRes = await execToolRef!("ResolveApproval", { decision: "once" });
      expect(aprRes.isError).toBeFalsy();
      expect(decisions[0]).toEqual({ kind: "approval", requestId: "apr_1", val: "once" });

      // Pending question notifies voice call -> AnswerAgentQuestion resolves it
      pending = { sessionId: session.id, sessionTitle: "Release App", kind: "ask", requestId: "ask_1", summary: "Which branch?", options: ["main", "dev"] };
      await hub.notifyPendingPrompt(session.id, { kind: "ask", requestId: "ask_1", title: "Branch", summary: "Which branch?", options: ["main", "dev"] });
      expect(adapterSent.some((e) => e.type === "text.inject" && e.text?.includes("AnswerAgentQuestion"))).toBe(true);
      const askRes = await execToolRef!("AnswerAgentQuestion", { answers: ["main"] });
      expect(askRes.isError).toBeFalsy();
      expect(decisions[1]).toEqual({ kind: "ask", requestId: "ask_1", val: ["main"] });

      await hub.endCall(rec!.callKey, rec!.callId);
    } finally {
      await hub.closeAll();
      await team.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
