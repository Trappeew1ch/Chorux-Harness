import { describe, expect, test } from "bun:test";
import { suggestBotNameOptions, suggestUniqueBotName } from "../src/bot-names";

describe("bot name suggestions", () => {
  test("picks unused role-specific names and avoids existing bots case-insensitively", () => {
    const first = suggestUniqueBotName("chief", []);
    expect(first).toBe("Vesper");

    const second = suggestUniqueBotName("chief", ["vesper", "Meridian"]);
    expect(second).toBe("Atlas");
  });

  test("falls back cleanly across pools when a role pool is exhausted", () => {
    const exhausted = [
      "Beacon", "Pulse", "Argus", "Horizon", "Watchman", "Sonar", "Echo", "Siren", "Flare", "Radix",
    ];
    const next = suggestUniqueBotName("monitor", exhausted);
    expect(exhausted).not.toContain(next);
    expect(next.length).toBeGreaterThan(2);
  });

  test("suggestBotNameOptions returns distinct alternatives excluding current and existing names", () => {
    const options = suggestBotNameOptions("research", ["Lyra"], "Kepler", 3);
    expect(options).toHaveLength(3);
    expect(new Set(options).size).toBe(3);
    expect(options).not.toContain("Lyra");
    expect(options).not.toContain("Kepler");
  });
});
