import { describe, expect, test } from "bun:test";
import { SESSION_MODES, detectBuildIntent, isQuestionPrompt, normalizeSessionMode, resolveEffort } from "../src/index";

describe("session modes", () => {
  test("defaults to build when no mode is stored and normalizes chat", () => {
    expect(normalizeSessionMode(undefined)).toBe("build");
    expect(normalizeSessionMode({})).toBe("build");
    expect(normalizeSessionMode({ mode: "chat" })).toBe("chat");
    expect(normalizeSessionMode({ mode: "nonsense" })).toBe("build");
    expect(SESSION_MODES).toEqual(["chat", "build"]);
  });

  test("chat resolves auto effort to standard so questions answer quickly", () => {
    expect(resolveEffort("auto", "design a migration strategy for the billing service", { mode: "chat" })).toBe("standard");
    expect(resolveEffort("auto", "how does the engine work?", { mode: "chat" })).toBe("standard");
  });

  test("questions in build mode also resolve auto effort to standard instead of xhigh", () => {
    expect(resolveEffort("auto", "how does the architecture work?", { mode: "build" })).toBe("standard");
    expect(resolveEffort("auto", "посоветуй, как построить маркетинговую стратегию", { mode: "build" })).toBe("standard");
    expect(isQuestionPrompt("how does the architecture work?")).toBe(true);
    expect(isQuestionPrompt("refactor the parser")).toBe(false);
  });

  test("explicit effort wins in both modes", () => {
    expect(resolveEffort("xhigh", "quick question", { mode: "chat" })).toBe("xhigh");
    expect(resolveEffort("standard", "refactor the engine", { mode: "build" })).toBe("standard");
  });

  test("build keeps the deeper auto ladder for actual build and strategy deliverables", () => {
    expect(resolveEffort("auto", "refactor the parser", { mode: "build" })).toBe("xhigh");
    expect(resolveEffort("auto", "implement pagination", { mode: "build" })).toBe("high");
    expect(resolveEffort("auto", "сделай motion видео про продукт", { mode: "build" })).toBe("high");
    expect(resolveEffort("auto", "hello", { mode: "build" })).toBe("standard");
    expect(resolveEffort("auto", "refactor the parser")).toBe("xhigh");
  });
});

describe("detectBuildIntent", () => {
  test("questions never escalate", () => {
    expect(detectBuildIntent("как устроен движок?")).toBe(false);
    expect(detectBuildIntent("How does the retry loop work?")).toBe(false);
    expect(detectBuildIntent("What would you change in the composer?")).toBe(false);
    expect(detectBuildIntent("explain the checkpoint design")).toBe(false);
    expect(detectBuildIntent("посоветуй, как построить маркетинговую стратегию")).toBe(false);
    expect(detectBuildIntent("давай продумаем стратегию запуска")).toBe(false);
    expect(detectBuildIntent("какие у нас есть автоматизации?")).toBe(false);
  });

  test("explicit workspace verbs escalate", () => {
    expect(detectBuildIntent("исправь тест в engine")).toBe(true);
    expect(detectBuildIntent("fix the failing parser test")).toBe(true);
    expect(detectBuildIntent("запусти билд")).toBe(true);
    expect(detectBuildIntent("refactor the composer into smaller pieces")).toBe(true);
    expect(detectBuildIntent("добавь кнопку в хедер")).toBe(true);
    expect(detectBuildIntent("Approved. Execute this plan:\n1. Create video")).toBe(true);
  });

  test("non-code deliverables (motion video, strategy files, automations) escalate when asked to create/save", () => {
    expect(detectBuildIntent("сделай motion видео про наш продукт")).toBe(true);
    expect(detectBuildIntent("render an intro video in renders/intro.mp4")).toBe(true);
    expect(detectBuildIntent("создай автоматизацию, которая каждый день проверяет метрики")).toBe(true);
    expect(detectBuildIntent("напиши маркетинговую стратегию в файл strategy.md")).toBe(true);
    expect(detectBuildIntent("сохрани контент-план")).toBe(true);
  });

  test("neutral create verbs need a concrete artifact", () => {
    expect(detectBuildIntent("сделай лендинг для продукта")).toBe(true);
    expect(detectBuildIntent("напиши пост в блог про запуск")).toBe(false);
    expect(detectBuildIntent("сделай мне кофе")).toBe(false);
    expect(detectBuildIntent("придумай слоган")).toBe(false);
  });

  test("plain conversation and empty input stay in chat", () => {
    expect(detectBuildIntent("")).toBe(false);
    expect(detectBuildIntent("давай подумаем, что дальше")).toBe(false);
    expect(detectBuildIntent("I think the pricing should be lower")).toBe(false);
  });

  test("a question that also mentions files still does not escalate", () => {
    expect(detectBuildIntent("стоит ли менять структуру файлов?")).toBe(false);
  });
});
