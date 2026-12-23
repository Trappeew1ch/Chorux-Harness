import { describe, expect, test } from "bun:test";
import { DEFAULT_COMPUTER_USE_CONFIG } from "@chorux/core";
import type { NativeAXElementInfo } from "@chorux/tools";
import {
  GlideGoalAgent,
  box2dToDisplayPoint,
  buildCompactAxTable,
  createGeminiVisionPlanner,
  type GlideGoalStepDecision,
  type GlideGoalStepRecord,
} from "../src/glide-goal-agent";
import type { SkyDiveAxClient } from "../src/skydive-live";

function makeFakeAx(elements: NativeAXElementInfo[], frontmostApp = "Google Chrome") {
  const performed: Array<{ command?: string; label?: string }> = [];
  const overlays: Array<Record<string, unknown>> = [];
  let frameSeq = 0;
  let framePayloads: Buffer[] = [Buffer.from("inbox-v1")];

  const client: SkyDiveAxClient = {
    capabilities: async () => ({
      accessibilityTrusted: true,
      screenRecordingAllowed: true,
      displays: 1,
      frontmostApp,
    }),
    capture: async () => {
      const buf = framePayloads[Math.min(frameSeq, framePayloads.length - 1)]!;
      return {
        jpegBase64: buf.toString("base64"),
        widthPt: 1710,
        heightPt: 1112,
        widthPx: 1024,
        heightPx: 666,
        frontmostApp,
      };
    },
    observe: async () => ({
      pid: 42,
      startSec: 1,
      startUsec: 0,
      appName: frontmostApp,
      generation: 1,
      truncated: false,
      elements,
    }),
    perform: async (params) => {
      performed.push({ command: params.command, label: params.label });
      return { via: "hid-events" };
    },
    overlay: async (params) => {
      overlays.push(params as Record<string, unknown>);
      return { ok: true, action: params.action, headless: true };
    },
    cancel: async () => ({ epoch: 2, released: [] }),
  };

  return {
    client,
    performed,
    overlays,
    setFrames: (frames: Buffer[]) => { framePayloads = frames; frameSeq = 0; },
    advanceFrame: () => { frameSeq += 1; },
  };
}

describe("GlideGoalAgent geometry & AX compaction", () => {
  test("box2dToDisplayPoint converts [ymin, xmin, ymax, xmax] (Y first!) to exact Quartz display points", () => {
    const display = { widthPt: 1710, heightPt: 1112 };
    // ymin=200..400 (center Y=300 => 334), xmin=500..700 (center X=600 => 1026)
    expect(box2dToDisplayPoint([200, 500, 400, 700], display)).toEqual({ x: 1026, y: 334 });
    // Clamping outside 0..1000
    expect(box2dToDisplayPoint([-50, -50, 50, 50], display)).toEqual({ x: 43, y: 28 });
    expect(box2dToDisplayPoint([990, 990, 1100, 1100], display)).toEqual({ x: 1701, y: 1106 });
  });

  test("buildCompactAxTable filters noise and computes exact centers", () => {
    const display = { widthPt: 1710, heightPt: 1112 };
    const table = buildCompactAxTable([
      { handle: "h0", role: "AXGroup", title: "", label: "", identifier: "", enabled: true, actionable: false, frame: [0, 0, 1710, 1112] },
      { handle: "h1", role: "AXStaticText", title: "tiny", label: "", identifier: "", enabled: true, actionable: false, frame: [10, 10, 2, 2] },
      { handle: "h2", role: "AXStaticText", title: "ChatGPT — Новый код входа", label: "", identifier: "", enabled: true, actionable: true, frame: [300, 280, 420, 40] },
      { handle: "h3", role: "AXButton", title: "Поиск", label: "", identifier: "", enabled: true, actionable: true, frame: [2000, 50, 80, 30] },
    ], display);
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({
      index: 1,
      handle: "h2",
      text: "ChatGPT — Новый код входа",
      cx: 510,
      cy: 300,
    });
  });
});

describe("GlideGoalAgent autonomous verify-and-retry loop", () => {
  test("detects unchanged screen, retries via click_ax, verifies change, and finishes with Russian answer", async () => {
    const fake = makeFakeAx([
      { handle: "mail1", role: "AXLink", title: "ChatGPT — Новое сообщение", label: "", identifier: "", enabled: true, actionable: true, frame: [320, 300, 460, 40] },
    ]);
    // Frame 0: inbox, Frame 1 (after wrong click): STILL inbox, Frame 2 (after AX click): opened email!
    fake.setFrames([Buffer.from("inbox-frame"), Buffer.from("opened-email-frame")]);

    let callIdx = 0;
    const decisions: GlideGoalStepDecision[] = [
      { action: "click_box", box_2d: [80, 200, 120, 400], label: "Пробую клик" }, // misses!
      { action: "click_ax", axIndex: 1, label: "Открываю письмо" }, // hits email!
      { action: "done", answer: "В письме от ChatGPT указан код входа 842910." },
    ];
    const seenHistoryLengths: number[] = [];
    const seenFailedBuckets: string[][] = [];
    const steps: GlideGoalStepRecord[] = [];

    const agent = new GlideGoalAgent({
      axClient: {
        ...fake.client,
        perform: async (params) => {
          fake.performed.push({ command: params.command, label: params.label });
          if (params.command?.includes("421 320")) fake.advanceFrame(); // Left-aligned AXLink click hits!
          return { via: "hid-events" };
        },
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: {
        decide: async (inp) => {
          seenHistoryLengths.push(inp.history.length);
          seenFailedBuckets.push(inp.failedBuckets);
          return decisions[callIdx++]!;
        },
      },
      onStep: (s) => steps.push(s),
      sleepMs: async () => {},
      maxSteps: 6,
    });

    const result = await agent.run({
      goal: "Открой последнее письмо от ChatGPT и прочитай его",
      targetText: "ChatGPT",
    });

    expect(result.status).toBe("done");
    expect(result.answer).toContain("842910");
    expect(fake.performed).toHaveLength(2);
    expect(steps[0]?.changed).toBe(false);
    expect(steps[1]?.changed).toBe(true);
    expect(seenFailedBuckets[1]?.length).toBe(1);
    // Wide AXLink (frame x=320, w=460) clicks left-aligned title text (~320 + min(460*0.22, 110) = 421)
    expect(fake.performed[1]?.command).toBe("click 421 320 left");
    expect(fake.performed[1]?.label).toBe("Открываю письмо");
    expect(fake.overlays.some((o) => o.action === "done")).toBe(true);
  });

  test("aborts cleanly via AbortSignal and respects privacy-excluded apps", async () => {
    const fakePrivate = makeFakeAx([], "1Password");
    const privateAgent = new GlideGoalAgent({
      axClient: fakePrivate.client,
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: { decide: async () => ({ action: "click_box", box_2d: [100, 100, 200, 200], label: "Клик" }) },
      sleepMs: async () => {},
    });
    const privRes = await privateAgent.run({ goal: "Click something" });
    expect(privRes.status).toBe("privacy_excluded");
    expect(fakePrivate.performed).toHaveLength(0);

    const fake = makeFakeAx([]);
    const ac = new AbortController();
    ac.abort();
    const abortAgent = new GlideGoalAgent({
      axClient: fake.client,
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: { decide: async () => ({ action: "click_box", box_2d: [100, 100, 200, 200], label: "Клик" }) },
      sleepMs: async () => {},
    });
    const abortRes = await abortAgent.run({ goal: "Click", signal: ac.signal });
    expect(abortRes.status).toBe("aborted");
    expect(fake.performed).toHaveLength(0);
  });
});

describe("createGeminiVisionPlanner", () => {
  test("uses Gemini 4 default with thinkingLevel LOW, filters thought parts, and falls back on 404", async () => {
    const urls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      bodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      if (url.includes("gemini-4-hydrogen")) {
        return new Response("not found", { status: 404 });
      }
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "{broken thought text" },
                { text: '{"action":"click_ax","axIndex":1,"label":"Открываю письмо"}' },
              ],
            },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const planner = createGeminiVisionPlanner({ apiKey: "test-key", fetchFn: fakeFetch });
    const meta = await planner.decideWithMeta!({
      goal: "Открой письмо ChatGPT",
      jpegBase64: "AAAA",
      display: { widthPt: 1710, heightPt: 1112 },
      axItems: [{ index: 1, handle: "h1", role: "AXLink", text: "ChatGPT", cx: 500, cy: 300, w: 200, h: 32, actionable: true }],
      history: [],
      failedBuckets: [],
    });

    expect(urls[0]).toContain("v1beta/models/gemini-4-hydrogen:generateContent");
    expect(urls[1]).toContain("v1beta/models/gemini-3.1-flash-lite:generateContent");
    const genCfg = (bodies[0] as { generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingLevel?: string } } }).generationConfig;
    expect(genCfg?.thinkingConfig?.thinkingLevel).toBe("LOW");
    expect(genCfg?.maxOutputTokens).toBe(2048);
    expect(meta.modelUsed).toBe("gemini-3.1-flash-lite");
    expect(meta.decision).toEqual({ action: "click_ax", axIndex: 1, doubleClick: false, label: "Открываю письмо" });
  });

  test("forwards targetText as query to axClient.observe", async () => {
    const fake = makeFakeAx([]);
    let seenQuery: string | undefined;
    fake.client.observe = async (params) => {
      seenQuery = params.query;
      return { pid: 1, startSec: 0, startUsec: 0, appName: "Chrome", generation: 1, truncated: false, elements: [] };
    };
    const agent = new GlideGoalAgent({
      axClient: fake.client,
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: { decide: async () => ({ action: "done", answer: "Ок" }) },
      sleepMs: async () => {},
    });
    await agent.run({ goal: "Открой ChatGPT", targetText: "ChatGPT", dryRun: true });
    expect(seenQuery).toBe("ChatGPT");
  });
});

describe("GlideGoalAgent v4: role-aware click, input paste, mission notes & need_user", () => {
  test("type_ax clicks input, clears with cmd+a, pastes UTF-8 text, and submits with enter", async () => {
    const fake = makeFakeAx([
      { handle: "inp1", role: "AXTextField", title: "Поиск", label: "Поиск", identifier: "q", enabled: true, actionable: true, frame: [240, 140, 480, 40] },
    ]);
    fake.setFrames([Buffer.from("before-search"), Buffer.from("after-search")]);
    let callIdx = 0;
    const decisions: GlideGoalStepDecision[] = [
      { action: "type_ax", axIndex: 1, text: "Higgsfield AI релизы", clearFirst: true, pressEnter: true, label: "Ищу Higgsfield" },
      { action: "done", answer: "Готово, поиск выполнен." },
    ];
    const agent = new GlideGoalAgent({
      axClient: {
        ...fake.client,
        perform: async (params) => {
          fake.performed.push({ command: params.command, label: params.label });
          if (params.command === "press return") fake.advanceFrame();
          return { via: "clipboard-paste" };
        },
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: { decide: async () => decisions[callIdx++]! },
      sleepMs: async () => {},
    });
    const res = await agent.run({ goal: "Введи Higgsfield AI релизы в поиск" });
    expect(res.status).toBe("done");
    expect(fake.performed.map((p) => p.command)).toEqual([
      "click 480 160 left",
      "press cmd+a",
      'paste "Higgsfield AI релизы"',
      "press return",
    ]);
  });

  test("mission mode persists notes across steps and returns need_user on CAPTCHA blocker", async () => {
    const fake = makeFakeAx([]);
    fake.setFrames([Buffer.from("feed-1"), Buffer.from("captcha-screen")]);
    let callIdx = 0;
    let seenNotes: string[] = [];
    const decisions: GlideGoalStepDecision[] = [
      { action: "scroll", direction: "down", amount: 500, label: "Читаю ленту", note: "Вышла модель X v2" },
      { action: "need_user", reason: "Появилась капча на x.com, подойди пожалуйста.", label: "Жду тебя" },
    ];
    const agent = new GlideGoalAgent({
      axClient: {
        ...fake.client,
        perform: async (params) => {
          fake.performed.push({ command: params.command, label: params.label });
          fake.advanceFrame();
          return { via: "hid-events" };
        },
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: {
        decide: async (inp) => {
          seenNotes = inp.collectedNotes ?? [];
          return decisions[callIdx++]!;
        },
      },
      sleepMs: async () => {},
    });
    const res = await agent.run({ goal: "Посмотри, что нового в Твиттере", mode: "mission" });
    expect(res.status).toBe("need_user");
    expect(res.answer).toContain("капча");
    expect(res.notes).toEqual(["Вышла модель X v2"]);
    expect(seenNotes).toEqual(["Вышла модель X v2"]);
  });

  test("wide AXRow (Gmail) offsets right past checkbox, wide AXLink (Google) stays on left text", async () => {
    const { resolveAxClickPoint } = await import("../src/glide-goal-agent");
    const emailRow = resolveAxClickPoint({
      index: 1, handle: "r1", role: "AXRow", text: "OpenAI — Hello", cx: 800, cy: 300, w: 1200, h: 42, actionable: true,
    });
    expect(emailRow.x).toBe(460); // 200 + 260 (past checkbox/star onto subject!)
    const googleLink = resolveAxClickPoint({
      index: 2, handle: "l1", role: "AXLink", text: "Higgsfield AI", cx: 520, cy: 360, w: 680, h: 28, actionable: true,
    });
    expect(googleLink.x).toBe(290); // 180 + 110 (left-aligned blue link title, NOT empty right whitespace!)
  });

  test("Step-0 auto-activates occluded target app (Telegram), filters Dock strip, and flags repeated command loops", async () => {
    const fake = makeFakeAx([
      { handle: "dock1", role: "AXButton", title: "Telegram", label: "Telegram", identifier: "", enabled: true, actionable: true, frame: [250, 1050, 60, 60] },
      { handle: "chat1", role: "AXButton", title: "Чаты", label: "Чаты", identifier: "", enabled: true, actionable: true, frame: [220, 420, 100, 32] },
    ], "Google Chrome");
    let front = "Google Chrome";
    fake.client.capture = async () => ({
      jpegBase64: Buffer.from(`screen-${front}`).toString("base64"),
      widthPt: 1710,
      heightPt: 1112,
      widthPx: 1024,
      heightPx: 666,
      frontmostApp: front,
    });
    fake.client.perform = async (params) => {
      fake.performed.push({ command: params.command, label: params.label });
      if (params.command === 'open "Telegram"') front = "Telegram";
      return { via: "workspace" };
    };
    let seenDockCount = 0;
    let callIdx = 0;
    const decisions: GlideGoalStepDecision[] = [
      { action: "press", keys: "cmd+4", label: "Вкладка 4" },
      { action: "press", keys: "cmd+4", label: "Вкладка 4" },
      { action: "done", answer: "Telegram открыт." },
    ];
    const stepNotes: string[] = [];
    const agent = new GlideGoalAgent({
      axClient: fake.client,
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: {
        decide: async (inp) => {
          seenDockCount = inp.axItems.filter((i) => i.cy > 1112 - 78).length;
          return decisions[callIdx++]!;
        },
      },
      onStep: (s) => { if (s.note) stepNotes.push(s.note); },
      sleepMs: async () => {},
    });
    const res = await agent.run({ goal: "Открой Telegram", app: "tg" });
    expect(res.status).toBe("done");
    expect(fake.performed[0]?.command).toBe('open "Telegram"');
    expect(seenDockCount).toBe(0);
    expect(stepNotes.some((n) => n.includes("LOOP DETECTED"))).toBe(true);
  });

  test("records failed coordinate bucket when perform throws an error", async () => {
    const fake = makeFakeAx([
      { handle: "btn1", role: "AXButton", title: "Назад", label: "Назад", identifier: "", enabled: true, actionable: true, frame: [200, 200, 60, 30] },
    ]);
    let seenFailed: string[][] = [];
    let callIdx = 0;
    const decisions: GlideGoalStepDecision[] = [
      { action: "click_ax", axIndex: 1, label: "Назад" },
      { action: "done", answer: "Ок" },
    ];
    const agent = new GlideGoalAgent({
      axClient: {
        ...fake.client,
        perform: async () => { throw new Error("no_target_app"); },
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: {
        decide: async (inp) => {
          seenFailed.push(inp.failedBuckets);
          return decisions[callIdx++]!;
        },
      },
      sleepMs: async () => {},
    });
    await agent.run({ goal: "Назад" });
    expect(seenFailed[1]?.length).toBe(1);
  });

  test("mission mode runs past 22 steps cleanly with sliding history window and stops with need_user after 5 consecutive stalls", async () => {
    const fake = makeFakeAx([]);
    let frameIdx = 0;
    fake.client.capture = async () => ({
      jpegBase64: Buffer.from(`page-${frameIdx}`).toString("base64"),
      widthPt: 1710,
      heightPt: 1112,
      widthPx: 1024,
      heightPx: 666,
      frontmostApp: "Google Chrome",
      frontmostUrl: `https://x.com/feed?p=${frameIdx}`,
    });
    let maxHistorySeen = 0;
    let calls = 0;
    const agent = new GlideGoalAgent({
      axClient: {
        ...fake.client,
        perform: async (params) => {
          fake.performed.push({ command: params.command, label: params.label });
          // First 26 steps make real progress; then stall for 5 steps!
          if (calls <= 26) frameIdx += 1;
          return { via: "hid-events" };
        },
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      planner: {
        decide: async (inp) => {
          calls += 1;
          maxHistorySeen = Math.max(maxHistorySeen, inp.history.length);
          return { action: "scroll", direction: "down", amount: 420, label: `Скролл ${calls}`, note: `Note ${calls}` };
        },
      },
      sleepMs: async () => {},
    });
    const res = await agent.run({ goal: "Изучи ленту Twitter", mode: "mission" });
    expect(res.steps.length).toBe(31); // well past old 22-step cap!
    expect(res.status).toBe("need_user");
    expect(res.answer).toMatch(/5 шагов подряд|Застрял на повторе/);
    expect(res.notes?.length).toBeGreaterThanOrEqual(20);
  });
});
