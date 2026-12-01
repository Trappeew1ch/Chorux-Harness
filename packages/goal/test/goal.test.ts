import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { GoalController, createLlmEvaluator } from "../src/index";
import { MockProvider, ProviderFailure } from "@chorux/llm";
import type { EvaluatorVerdict, GoalContract } from "@chorux/core";

let dir = "";
let storage: Storage;
let sessionId = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-goal-"));
  storage = new Storage(":memory:");
  sessionId = storage.createSession({ cwd: dir }).id;
});

afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

function controller(engine: { run: (s: string, t: string) => Promise<void> }, evaluator: (g: GoalContract, c: string) => Promise<EvaluatorVerdict>) {
  return new GoalController({
    storage, cwd: dir,
    engine: { run: async (s, t, o) => engine.run(s, t) },
    evaluator,
  });
}

describe("Goal mode", () => {
  test("achieves the contract after a deterministic verification", async () => {
    let runs = 0;
    const c = controller(
      { run: async () => { runs++; writeFileSync(join(dir, "done.txt"), "ok"); } },
      async () => ({ achieved: true, reason: "All requirements verified.", missing_requirements: [] }),
    );
    const goal = c.start(sessionId, {
      condition: "done.txt exists", verifyCommand: "test -f done.txt", maxTurns: 5,
    });
    const final = await c.pursue(goal.id);
    expect(final.state).toBe("achieved");
    expect(final.turns).toBe(1);
    expect(runs).toBe(1);
    expect(final.lastReason).toContain("verified");
  });

  test("feeds evaluator feedback back into the loop until achieved", async () => {
    const prompts: string[] = [];
    let attempt = 0;
    const c = controller(
      { run: async (_s, text) => { prompts.push(text); attempt++; } },
      async () => attempt < 3
        ? { achieved: false, reason: `Missing part ${attempt}`, missing_requirements: [`part ${attempt}`] }
        : { achieved: true, reason: "Complete now.", missing_requirements: [] },
    );
    const goal = c.start(sessionId, { condition: "ship the full feature", maxTurns: 10 });
    const final = await c.pursue(goal.id);
    expect(final.state).toBe("achieved");
    expect(final.turns).toBe(3);
    expect(prompts.length).toBe(3);
    expect(prompts[1]).toContain("WHY THE INDEPENDENT EVALUATOR REJECTED");
    expect(prompts[1]).toContain("Missing part 1");
  });

  test("stops at the turn budget", async () => {
    let runs = 0;
    const c = controller(
      { run: async () => { runs++; } },
      async () => ({ achieved: false, reason: "Still incomplete.", missing_requirements: ["x"] }),
    );
    const goal = c.start(sessionId, { condition: "impossible", maxTurns: 2 });
    const final = await c.pursue(goal.id);
    expect(final.state).toBe("budget_limited");
    expect(final.turns).toBe(2);
    expect(runs).toBe(2);
  });

  test("pause prevents any agent runs", async () => {
    let runs = 0;
    const c = controller({ run: async () => { runs++; } }, async () => ({ achieved: true, reason: "", missing_requirements: [] }));
    const goal = c.start(sessionId, { condition: "x", maxTurns: 3 });
    c.pause(goal.id);
    const final = await c.pursue(goal.id);
    expect(runs).toBe(0);
    expect(final.state).toBe("paused");
  });

  test("failed verification short-circuits the evaluator", async () => {
    let evaluatorCalls = 0;
    const c = controller(
      { run: async () => {} },
      async () => { evaluatorCalls++; return { achieved: true, reason: "trust me", missing_requirements: [] }; },
    );
    const goal = c.start(sessionId, { condition: "must pass", verifyCommand: "exit 7", maxTurns: 1 });
    const final = await c.pursue(goal.id);
    expect(evaluatorCalls).toBe(0);
    expect(final.state).toBe("budget_limited");
    expect(final.lastReason).toContain("Deterministic verification failed");
  });

  test("writes a Ralph-style goal state file", async () => {
    const c = controller({ run: async () => {} }, async () => ({ achieved: false, reason: "nope", missing_requirements: [] }));
    const goal = c.start(sessionId, { condition: "state file check", maxTurns: 1 });
    await c.pursue(goal.id);
    expect(existsSync(join(dir, ".chorux", "goals", "current_goal_state.md"))).toBe(true);
  });
});

describe("LLM evaluator", () => {
  test("parses strict JSON from the evaluator model", async () => {
    const provider = new MockProvider("eval", [
      { text: '{"achieved": true, "reason": "Tests pass.", "missing_requirements": []}' },
    ]);
    const evaluator = createLlmEvaluator(provider);
    const goal = {
      id: "g", sessionId, condition: "tests pass", maxTurns: 1, maxBudgetUsd: 1,
      state: "pursuing" as const, turns: 0, spentUsd: 0, createdAt: 0, updatedAt: 0,
    };
    const verdict = await evaluator(goal, "assistant: ran tests, all green");
    expect(verdict.achieved).toBe(true);
    expect(verdict.reason).toBe("Tests pass.");
  });

  test("unparseable output is treated as not achieved", async () => {
    const provider = new MockProvider("eval2", [{ text: "looks good to me!" }]);
    const evaluator = createLlmEvaluator(provider);
    const goal = {
      id: "g", sessionId, condition: "x", maxTurns: 1, maxBudgetUsd: 1,
      state: "pursuing" as const, turns: 0, spentUsd: 0, createdAt: 0, updatedAt: 0,
    };
    const verdict = await evaluator(goal, "");
    expect(verdict.achieved).toBe(false);
    expect(verdict.missing_requirements.length).toBeGreaterThan(0);
  });

  test("retries transient rate-limit failures before returning evaluator verdict", async () => {
    const prevBase = process.env.CHORUX_RETRY_BASE_MS;
    process.env.CHORUX_RETRY_BASE_MS = "0";
    try {
      let attempts = 0;
      const provider = {
        id: "flaky-eval",
        model: "eval-flaky",
        supportsVision: false,
        async *stream() {
          attempts++;
          if (attempts < 3) {
            throw new ProviderFailure("rate_limit", "busy", 429);
          }
          yield { type: "text_delta" as const, text: '{"achieved": true, "reason": "Recovered after retry.", "missing_requirements": []}' };
          yield { type: "done" as const, stopReason: "stop" };
        },
      };
      const evaluator = createLlmEvaluator(provider);
      const goal = {
        id: "g", sessionId, condition: "x", maxTurns: 1, maxBudgetUsd: 1,
        state: "pursuing" as const, turns: 0, spentUsd: 0, createdAt: 0, updatedAt: 0,
      };
      const verdict = await evaluator(goal, "assistant: all green");
      expect(attempts).toBe(3);
      expect(verdict.achieved).toBe(true);
      expect(verdict.reason).toBe("Recovered after retry.");
    } finally {
      if (prevBase === undefined) delete process.env.CHORUX_RETRY_BASE_MS;
      else process.env.CHORUX_RETRY_BASE_MS = prevBase;
    }
  });
});
