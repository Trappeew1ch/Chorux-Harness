import { describe, expect, test } from "bun:test";
import { estimateModelCost } from "../src";

describe("estimateModelCost", () => {
  test("estimates costs across DeepSeek, Moonshot/Kimi, Anthropic, OpenAI, and Gemini models", () => {
    expect(estimateModelCost("deepseek-chat", 1_000_000, 1_000_000, 0)).toBeCloseTo(0.27 + 1.1, 4);
    expect(estimateModelCost("deepseek-reasoner", 1_000_000, 1_000_000, 500_000)).toBeGreaterThan(2);
    expect(estimateModelCost("kimi-k2-0905-preview", 1_000_000, 1_000_000, 0)).toBeCloseTo(3.1, 4);
    expect(estimateModelCost("claude-sonnet-4-5", 1_000_000, 0, 0)).toBeCloseTo(3, 4);
    expect(estimateModelCost("gpt-4o", 1_000_000, 1_000_000, 0)).toBeCloseTo(12.5, 4);
    expect(estimateModelCost("gemini-2.5-pro", 1_000_000, 1_000_000, 0)).toBeCloseTo(11.25, 4);
    expect(estimateModelCost("custom-local-unknown", 1000, 500, 0)).toBeUndefined();
  });
});
