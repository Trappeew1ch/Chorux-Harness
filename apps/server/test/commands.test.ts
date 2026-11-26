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
  test("has finite defaults and accepts an explicit interval and run count", () => {
    expect(parseLoopArgs("check deploy")).toEqual({ task: "check deploy", intervalMs: 300_000, runs: 3 });
    expect(parseLoopArgs("30s --runs 2 check deploy")).toEqual({ task: "check deploy", intervalMs: 30_000, runs: 2 });
    expect(parseLoopArgs("stop")).toEqual({ action: "stop" });
  });

  test("rejects unbounded, invalid, or task-less loops", () => {
    for (const input of ["", "5m", "1s deploy", "2h deploy", "--runs 11 deploy", "5m --runs 3"]) {
      expect(parseLoopArgs(input)).toHaveProperty("error");
    }
  });
});
