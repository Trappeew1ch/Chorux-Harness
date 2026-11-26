import { describe, expect, test } from "bun:test";
import { contextWindowFor } from "../src/context";
import { costForModel } from "../src/index";

describe("model context windows", () => {
  test("reads real catalogue values for common models", () => {
    expect(contextWindowFor("deepseek-v4.1-flash")).toBe(1_000_000);
    expect(contextWindowFor("claude-sonnet-5")).toBe(1_000_000);
    expect(contextWindowFor("glm-5.1")).toBe(204_800);
    expect(contextWindowFor("gpt-5-codex")).toBe(400_000);
  });

  test("understands vendor-prefixed and tagged ids", () => {
    expect(contextWindowFor("openai/gpt-5-codex")).toBe(400_000);
    expect(contextWindowFor("deepseek-v4-flash:free")).toBe(1_000_000);
  });

  test("falls back to families and then to the caller default", () => {
    expect(contextWindowFor("some-future-qwen-coder")).toBe(262_144);
    expect(contextWindowFor("totally-unknown-model", 123_456)).toBe(123_456);
    expect(contextWindowFor(undefined, 99_000)).toBe(99_000);
  });
});

describe("provider-priced cost accounting", () => {
  test("prices known models with cheaper cache reads", () => {
    const cold = costForModel("deepseek-v4.1-flash", 1_000_000, 500_000, 0);
    expect(Number(cold.toFixed(4))).toBeCloseTo(0.28 + 0.5 * 0.42, 4);
    const hot = costForModel("deepseek-v4.1-flash", 1_000_000, 0, 900_000);
    expect(Number(hot.toFixed(4))).toBeCloseTo(0.1 * 0.28 + 0.9 * 0.028, 4);
  });

  test("unknown models cost zero and say so", () => {
    expect(costForModel("mystery-model", 1_000_000, 1_000_000)).toBe(0);
  });
});
