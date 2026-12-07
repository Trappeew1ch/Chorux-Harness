import { describe, expect, test } from "bun:test";
import {
  compactFallbackTitle,
  isUntitledSessionTitle,
  sanitizeGeneratedTitle,
} from "../src/session-title";

describe("isUntitledSessionTitle", () => {
  test("recognizes default and generic placeholder titles", () => {
    expect(isUntitledSessionTitle("")).toBe(true);
    expect(isUntitledSessionTitle(null)).toBe(true);
    expect(isUntitledSessionTitle("New session")).toBe(true);
    expect(isUntitledSessionTitle("New chat")).toBe(true);
    expect(isUntitledSessionTitle("new chat")).toBe(true);
    expect(isUntitledSessionTitle("Welcome to Chorux")).toBe(true);
    expect(isUntitledSessionTitle("Новый разговор")).toBe(true);
    expect(isUntitledSessionTitle("New conversation")).toBe(true);
  });

  test("rejects real topic titles", () => {
    expect(isUntitledSessionTitle("Fix auto-scroll in Chat")).toBe(false);
    expect(isUntitledSessionTitle("Настройка Threads бота")).toBe(false);
  });
});

describe("sanitizeGeneratedTitle", () => {
  test("cleans quotes, prefixes, think tags, markdown, and trailing punctuation", () => {
    expect(sanitizeGeneratedTitle('<think>reasoning</think>\nTitle: "Fix OAuth refresh flow."')).toBe("Fix OAuth refresh flow");
    expect(sanitizeGeneratedTitle("Название: «Редизайн экрана ботов»\nДополнительный текст")).toBe("Редизайн экрана ботов");
    expect(sanitizeGeneratedTitle("- **Update API routes**:\nsecond line")).toBe("Update API routes");
  });

  test("rejects generic placeholder responses and code fences", () => {
    expect(sanitizeGeneratedTitle("New chat")).toBeNull();
    expect(sanitizeGeneratedTitle("Новый разговор")).toBeNull();
    expect(sanitizeGeneratedTitle("```json\n{}\n```")).toBeNull();
    expect(sanitizeGeneratedTitle("<think>still thinking")).toBeNull();
  });

  test("truncates overly long titles on word boundaries", () => {
    const long = "Refactor authentication middleware and token rotation pipeline across all desktop endpoints";
    const cleaned = sanitizeGeneratedTitle(long);
    expect(cleaned).not.toBeNull();
    expect(cleaned!.length).toBeLessThanOrEqual(52);
    expect(cleaned!.endsWith("…")).toBe(true);
  });
});

describe("compactFallbackTitle", () => {
  test("strips greetings and keeps first 2-5 meaningful words", () => {
    expect(compactFallbackTitle("Привет! Слушай, помоги исправить баг со скроллом в боте")).toBe("Исправить баг со скроллом в");
    expect(compactFallbackTitle("Hey, please refactor sidebar button styling to match search")).toBe("Refactor sidebar button styling to");
  });

  test("falls back to URL hostname or attached file name when message has no text", () => {
    expect(compactFallbackTitle("https://threads.net/@bogduw/post/123")).toBe("Threads.net");
    expect(compactFallbackTitle("", ["pricing-audit.pdf"])).toBe("Pricing-audit.pdf");
    expect(compactFallbackTitle("   ")).toBe("New chat");
  });
});
