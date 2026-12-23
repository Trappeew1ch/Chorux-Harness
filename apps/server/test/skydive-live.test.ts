import { describe, expect, test } from "bun:test";
import { DEFAULT_COMPUTER_USE_CONFIG } from "@chorux/core";
import { isVoiceStopCommand, matchInstantCommand, matchInstantFromSpeech } from "@chorux/engine";
import {
  SkyDiveLiveSession,
  normalizeGlideCommand,
  type SkyDiveAxClient,
  type SkyDiveCallState,
  type SkyDiveCapturedFrame,
} from "../src/skydive-live";

function createFakeAxClient(frontmostApp = "Safari") {
  const performed: string[] = [];
  const cancelled: string[] = [];
  const overlays: Array<Record<string, unknown>> = [];
  let app = frontmostApp;

  const client: SkyDiveAxClient = {
    capabilities: async () => ({
      accessibilityTrusted: true,
      screenRecordingAllowed: true,
      displays: 1,
      frontmostApp: app,
    }),
    observe: async () => ({
      pid: 123,
      startSec: 1,
      startUsec: 0,
      appName: app,
      generation: 1,
      truncated: false,
      elements: [
        {
          handle: "h1",
          role: "AXButton",
          title: "Search",
          label: "Search",
          identifier: "search-btn",
          enabled: true,
          actionable: true,
          frame: [805, 506, 100, 100],
        },
      ],
    }),
    perform: async (params) => {
      if (params.command) performed.push(params.command);
      return { via: "ax" };
    },
    overlay: async (params) => {
      overlays.push(params as Record<string, unknown>);
      return { ok: true, action: params.action, headless: true };
    },
    cancel: async (reason) => {
      cancelled.push(reason ?? "cancel");
      return { epoch: 2, released: [] };
    },
  };

  return {
    client,
    performed,
    cancelled,
    overlays,
    setFrontmost: (next: string) => { app = next; },
  };
}

describe("SkyDive voice reflex commands", () => {
  test("matches expanded RU/EN editing and browser shortcuts", () => {
    expect(matchInstantCommand("скопируй")).toEqual({ kind: "press", keys: ["cmd", "c"] });
    expect(matchInstantCommand("copy")).toEqual({ kind: "press", keys: ["cmd", "c"] });
    expect(matchInstantCommand("вставь")).toEqual({ kind: "press", keys: ["cmd", "v"] });
    expect(matchInstantCommand("отмени")).toEqual({ kind: "press", keys: ["cmd", "z"] });
    expect(matchInstantCommand("верни")).toEqual({ kind: "press", keys: ["cmd", "shift", "z"] });
    expect(matchInstantCommand("сохрани")).toEqual({ kind: "press", keys: ["cmd", "s"] });
    expect(matchInstantCommand("выдели всё")).toEqual({ kind: "press", keys: ["cmd", "a"] });
    expect(matchInstantCommand("назад")).toEqual({ kind: "press", keys: ["cmd", "["] });
    expect(matchInstantCommand("вперёд")).toEqual({ kind: "press", keys: ["cmd", "]"] });
    expect(matchInstantCommand("закрой вкладку")).toEqual({ kind: "press", keys: ["cmd", "w"] });
    expect(matchInstantCommand("новая вкладка")).toEqual({ kind: "press", keys: ["cmd", "t"] });
    expect(matchInstantCommand("обнови страницу")).toEqual({ kind: "press", keys: ["cmd", "r"] });
    expect(matchInstantCommand("адресная строка")).toEqual({ kind: "press", keys: ["cmd", "l"] });
    expect(matchInstantCommand("сверни")).toEqual({ kind: "press", keys: ["cmd", "m"] });
    expect(matchInstantCommand("переключись на Safari")).toEqual({ kind: "open", text: "Safari" });
    expect(matchInstantCommand("switch to Figma")).toEqual({ kind: "open", text: "Figma" });
    // Tab switch stays tab switch rather than app open.
    expect(matchInstantCommand("переключись на следующую вкладку")).toEqual({ kind: "press", keys: ["control", "tab"] });
  });

  test("isVoiceStopCommand detects RU/EN emergency stops cleanly", () => {
    for (const phrase of ["стоп", "Стоп!", "хватит", "остановись", "отмена", "stop", "halt", "cancel", "freeze", "стоп glide", "стоп skydive"]) {
      expect(isVoiceStopCommand(phrase)).toBe(true);
    }
    expect(isVoiceStopCommand("прокрути вниз")).toBe(false);
    expect(isVoiceStopCommand("расскажи, как остановить контейнер в docker")).toBe(false);
  });

  test("matchInstantFromSpeech extracts real Russian navigation/search intents from noisy speech", () => {
    expect(matchInstantFromSpeech("Я алё, запустил просмотр экрана, видишь? Зайди в браузер.")).toMatchObject({
      kind: "open",
      text: "__browser__",
      label: "Открываю браузер",
    });
    expect(matchInstantFromSpeech("Сейчас зайди на мою почту")).toMatchObject({
      kind: "open",
      text: "https://mail.google.com",
      label: "Открываю почту",
    });
    expect(matchInstantFromSpeech("погугли погоду в Москве")).toMatchObject({
      kind: "open",
      label: "Ищу в Google",
    });
    expect(matchInstantFromSpeech("погугли погоду в Москве")?.text).toContain("https://www.google.com/search?q=");
    expect(matchInstantFromSpeech("нажми энтер")).toMatchObject({
      kind: "press",
      keys: ["return"],
      label: "Подтверждаю",
    });
    // Conversational fillers + app switching + numbered pinned tab
    expect(matchInstantFromSpeech("Бля, кстати, мне там зайди в Telegram")).toMatchObject({
      kind: "open",
      text: "Telegram",
      label: "Открываю Telegram",
    });
    expect(matchInstantFromSpeech("открой сайт umaai.site")).toMatchObject({
      kind: "open",
      text: "https://umaai.site",
    });
    expect(matchInstantFromSpeech("четвёртая иконка")).toMatchObject({
      kind: "press",
      keys: ["cmd", "4"],
      label: "Вкладка 4",
    });
    expect(matchInstantFromSpeech("Слышь, похуй, зайди в Telegram прямо сейчас")).toMatchObject({
      kind: "open",
      text: "Telegram",
      label: "Открываю Telegram",
    });
    expect(matchInstantFromSpeech("зайди в Telegram на десктопе")).toMatchObject({
      kind: "open",
      text: "Telegram",
      label: "Открываю Telegram",
    });
  });

  test("uses fast in-process axClient.capture() when available", async () => {
    const fake = createFakeAxClient("Safari");
    let captureCalls = 0;
    let fallbackCalls = 0;
    fake.client.capture = async () => {
      captureCalls += 1;
      return {
        jpegBase64: Buffer.from("fast-sck-frame").toString("base64"),
        widthPt: 1710,
        heightPt: 1112,
        widthPx: 1024,
        heightPx: 666,
        frontmostApp: "Safari",
      };
    };
    const frames: SkyDiveCapturedFrame[] = [];
    const session = new SkyDiveLiveSession({
      axClient: fake.client,
      captureFrame: async () => {
        fallbackCalls += 1;
        return Buffer.from("fallback");
      },
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      onFrame: (f) => frames.push(f),
      onState: () => {},
      cadenceMs: 60_000,
    });
    await session.setEnabled(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(captureCalls).toBe(1);
    expect(fallbackCalls).toBe(0);
    expect(frames.length).toBe(1);
    session.dispose();
  });
});

describe("normalizeGlideCommand", () => {
  test("maps norm1000 coordinates to 1710x1112 Retina display points", () => {
    const display = { widthPt: 1710, heightPt: 1112 };
    expect(normalizeGlideCommand("click 500 500 left", "norm1000", display)).toBe("click 855 556 left");
    expect(normalizeGlideCommand("double 1000 0", "norm1000", display)).toBe("double 1710 0");
    expect(normalizeGlideCommand("drag 0 250 1000 750", "norm1000", display)).toBe("drag 0 278 1710 834");
    expect(normalizeGlideCommand("scroll 500 500 0 360", "norm1000", display)).toBe("scroll 855 556 0 360");
    expect(normalizeGlideCommand("click 400 300 left", "points", display)).toBe("click 400 300 left");
    expect(normalizeGlideCommand("press cmd+r", "norm1000", display)).toBe("press cmd+r");
  });
});

describe("SkyDiveLiveSession", () => {
  test("executes Tier-0 instant reflex with 1.5s deduplication", async () => {
    const fake = createFakeAxClient("Safari");
    let clock = 10_000;
    const states: SkyDiveCallState[] = [];
    const frames: SkyDiveCapturedFrame[] = [];

    const session = new SkyDiveLiveSession({
      axClient: fake.client,
      captureFrame: async () => Buffer.from("frame-1"),
      getDisplayBounds: async () => ({ widthPt: 1710, heightPt: 1112 }),
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      onFrame: (f) => frames.push(f),
      onState: (s) => states.push(s),
      nowMs: () => clock,
      cadenceMs: 60_000,
    });

    await session.setEnabled(true);
    const first = await session.tryInstantUtterance("скопируй");
    expect(first.matched).toBe(true);
    expect(first.executed).toBe(true);
    expect(fake.performed).toEqual(["press cmd+c"]);

    // Duplicate utterance inside 1.5s window is suppressed.
    clock += 600;
    const second = await session.tryInstantUtterance("copy");
    expect(second.matched).toBe(true);
    expect(second.executed).toBe(false);
    expect(second.reason).toBe("deduped");
    expect(fake.performed.length).toBe(1);

    // After dedupe window it executes again.
    clock += 1_200;
    const third = await session.tryInstantUtterance("скопируй");
    expect(third.executed).toBe(true);
    expect(fake.performed.length).toBe(2);

    // Voice stop cancels immediately and disables SkyDive.
    const stopRes = await session.tryInstantUtterance("стоп");
    expect(stopRes.stopped).toBe(true);
    expect(session.isEnabled).toBe(false);
    expect(fake.cancelled).toContain("voice_stop");
    expect(states.some((s) => s.status === "stopped")).toBe(true);

    session.dispose();
  });

  test("pauses capture and blocks actions on privacy-excluded apps like 1Password", async () => {
    const fake = createFakeAxClient("1Password");
    const frames: SkyDiveCapturedFrame[] = [];
    const states: SkyDiveCallState[] = [];

    const session = new SkyDiveLiveSession({
      axClient: fake.client,
      captureFrame: async () => Buffer.from("secret-frame"),
      getDisplayBounds: async () => ({ widthPt: 1710, heightPt: 1112 }),
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      onFrame: (f) => frames.push(f),
      onState: (s) => states.push(s),
      cadenceMs: 60_000,
    });

    await session.setEnabled(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(frames.length).toBe(0);
    expect(session.getState().status).toBe("paused_privacy");

    const batch = await session.runCommandBatch({
      commands: ["click 500 500 left"],
      app: "1Password",
    });
    expect(batch.ok).toBe(false);
    expect(batch.blocked[0]?.action).toBe("deny");
    expect(fake.performed.length).toBe(0);
    session.dispose();
  });

  test("runs norm1000 batch and inspects normalized AX elements", async () => {
    const fake = createFakeAxClient("Chrome");
    const session = new SkyDiveLiveSession({
      axClient: fake.client,
      captureFrame: async () => Buffer.from("frame-a"),
      getDisplayBounds: async () => ({ widthPt: 1710, heightPt: 1112 }),
      getConfig: () => ({ ...DEFAULT_COMPUTER_USE_CONFIG, allowDrive: true }),
      onFrame: () => {},
      onState: () => {},
      cadenceMs: 60_000,
    });

    await session.setEnabled(true);
    const res = await session.runCommandBatch({
      commands: ["click 500 500 left", 'type "hello"'],
      coordSpace: "norm1000",
    });
    expect(res.ok).toBe(true);
    expect(fake.performed).toEqual(["click 855 556 left", 'type "hello"']);

    const obs = await session.inspectScreen({ app: "Chrome" });
    expect(obs.ok).toBe(true);
    expect(obs.elements[0]?.centerNorm).toEqual([500, 500]);

    await session.annotate({ action: "circle", x: 500, y: 500, width: 100, height: 100 });
    expect(fake.overlays[0]).toMatchObject({ action: "status", text: "Glide активен" });
    expect(fake.overlays.find((o) => o.action === "circle")).toMatchObject({ action: "circle", x: 855, y: 556 });

    session.dispose();
  });
});
