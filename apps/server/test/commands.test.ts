import { describe, expect, test } from "bun:test";
import { parseCommand, parseGoalArgs, parseLoopArgs, helpText } from "../src/commands";

describe("slash command parser", () => {
  test("parses a command and args", () => {
    expect(parseCommand("/goal ship the feature")).toEqual({ name: "goal", args: "ship the feature", raw: "/goal ship the feature" });
    expect(parseCommand("  /help  ")).toEqual({ name: "help", args: "", raw: "/help" });
    expect(parseCommand("hello /goal")).toBeNull();
    expect(parseCommand("/")).toBeNull();
  });
});

describe("goal args", () => {
  test("plain condition gets defaults", () => {
    const g = parseGoalArgs("all tests pass and the build exits 0");
    expect(g.condition).toBe("all tests pass and the build exits 0");
    expect(g.maxTurns).toBe(30);
    expect(g.maxBudgetUsd).toBe(5);
  });

  test("actions", () => {
    expect(parseGoalArgs("stop")).toEqual({ action: "stop" });
    expect(parseGoalArgs("PAUSE")).toEqual({ action: "pause" });
    expect(parseGoalArgs("resume")).toEqual({ action: "resume" });
  });

  test("flags are extracted and removed from the condition", () => {
    const g = parseGoalArgs('ship it --verify "npm test && npm run typecheck" --turns 12 --budget 2.5');
    expect(g.condition).toBe("ship it");
    expect(g.verifyCommand).toBe("npm test && npm run typecheck");
    expect(g.maxTurns).toBe(12);
    expect(g.maxBudgetUsd).toBe(2.5);
  });

  test("colon syntax", () => {
    const g = parseGoalArgs('make the page responsive verify:"npm run build" turns:8 budget:$3');
    expect(g.condition).toBe("make the page responsive");
    expect(g.verifyCommand).toBe("npm run build");
    expect(g.maxTurns).toBe(8);
    expect(g.maxBudgetUsd).toBe(3);
  });

  test("empty condition is an error", () => {
    expect(parseGoalArgs("").error).toContain("Usage");
    expect(parseGoalArgs('--turns 5').error).toBeTruthy();
  });
});

describe("help", () => {
  test("lists commands and skills", () => {
    const text = helpText([{ name: "ui-taste", description: "Better UI" }]);
    expect(text).toContain("/goal");
    expect(text).toContain("/skill ui-taste");
    expect(text).toContain("/compact");
  });
});

describe("loop args", () => {
  test("has finite defaults, supports --forever, and validates interval and run bounds", () => {
    expect(parseLoopArgs("check deploy")).toEqual({ task: "check deploy", intervalMs: 300_000, runs: 3 });
    expect(parseLoopArgs("30s --runs 2 check deploy")).toEqual({ task: "check deploy", intervalMs: 30_000, runs: 2 });
    expect(parseLoopArgs("15m --forever monitor logs")).toEqual({ task: "monitor logs", intervalMs: 900_000, runs: 1, forever: true });
    expect(parseLoopArgs("24h --runs 500 nightly check")).toEqual({ task: "nightly check", intervalMs: 86_400_000, runs: 500 });
    expect(parseLoopArgs("stop")).toEqual({ action: "stop" });
  });

  test("rejects invalid intervals, out-of-range run counts, or task-less loops", () => {
    for (const input of ["", "5m", "1s deploy", "25h deploy", "--runs 0 deploy", "--runs 1001 deploy", "5m --runs 3"]) {
      expect(parseLoopArgs(input)).toHaveProperty("error");
    }
  });
});
