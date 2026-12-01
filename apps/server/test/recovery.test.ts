import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  clearInFlightLoop,
  clearInFlightRun,
  listInFlightLoops,
  listInFlightRuns,
  MAX_AUTO_RESUMES,
  recoverInterruptedRuns,
  resetInFlightResumeCount,
  saveInFlightLoop,
  saveInFlightRun,
  type InFlightLoopRecord,
  type InFlightRunRecord,
} from "../src/recovery";

let dir = "";
let storage: Storage;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-recovery-"));
  storage = new Storage(":memory:");
});

afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("restart recovery", () => {
  test("recovers interrupted engine, bot, swarm, pursuing goal, and /loop jobs across restart", () => {
    const chatSession = storage.createSession({ cwd: dir, title: "Chat task", meta: { mode: "build" } });
    const botSession = storage.createSession({ cwd: dir, title: "Лор", meta: { kind: "bot", botId: "bot_lor" } });
    const swarmSession = storage.createSession({ cwd: dir, title: "Swarm task" });
    const loopSession = storage.createSession({ cwd: dir, title: "Loop task" });
    const goalSession = storage.createSession({ cwd: dir, title: "Goal task" });

    saveInFlightRun(storage, {
      sessionId: chatSession.id,
      kind: "engine",
      prompt: "Build the billing service",
      startedAt: 1000,
      effort: "high",
      mode: "build",
    });
    saveInFlightRun(storage, {
      sessionId: botSession.id,
      kind: "bot-swarm",
      prompt: "Research primary docs",
      startedAt: 1100,
      botId: "bot_lor",
      swarmName: "bot-run",
      script: "return { summary: 'ok', answerOnly: true };",
    });
    saveInFlightRun(storage, {
      sessionId: swarmSession.id,
      kind: "swarm",
      prompt: "Refactor package graph",
      startedAt: 1200,
      requireVerification: true,
    });
    saveInFlightLoop(storage, {
      sessionId: loopSession.id,
      task: "Check CI status",
      intervalMs: 60_000,
      remaining: 4,
      nextAt: 20_000,
      deadline: 500_000,
    });
    const goal = storage.createGoal({
      id: "goal_recover_1",
      sessionId: goalSession.id,
      condition: "All tests pass",
      maxTurns: 10,
      maxBudgetUsd: 5,
      state: "pursuing",
      turns: 0,
      spentUsd: 0,
    });

    const resumedEngine: Array<{ record: InFlightRunRecord; prompt: string }> = [];
    const resumedSwarm: Array<{ record: InFlightRunRecord; task: string }> = [];
    const resumedGoals: string[] = [];
    const resumedLoops: Array<{ loop: InFlightLoopRecord; delay: number }> = [];

    const report = recoverInterruptedRuns({
      storage,
      isRunning: () => false,
      hasBot: (botId) => botId === "bot_lor",
      resumeEngineRun: (_s, record, prompt) => resumedEngine.push({ record, prompt }),
      resumeSwarmRun: (_s, record, task) => resumedSwarm.push({ record, task }),
      resumeGoalRun: (_s, g) => resumedGoals.push(g.id),
      resumeLoopRun: (_s, loop, delay) => resumedLoops.push({ loop, delay }),
      nowMs: () => 5_000,
    });

    expect(report).toEqual({ goals: 1, engineRuns: 1, swarms: 2, loops: 1, abandoned: 0 });
    expect(resumedGoals).toEqual([goal.id]);
    expect(resumedEngine).toHaveLength(1);
    expect(resumedEngine[0].record.resumeCount).toBe(1);
    expect(resumedEngine[0].prompt).toContain("Build the billing service");
    expect(resumedSwarm.map((x) => x.record.sessionId).sort()).toEqual([botSession.id, swarmSession.id].sort());
    expect(resumedLoops).toEqual([{
      loop: expect.objectContaining({ sessionId: loopSession.id, remaining: 4, task: "Check CI status" }),
      delay: 15_000,
    }]);
  });

  test("enforces crash-loop cap and resets resume count after healthy progress", () => {
    const session = storage.createSession({ cwd: dir, title: "Crash loop test" });
    saveInFlightRun(storage, {
      sessionId: session.id,
      kind: "engine",
      prompt: "Long overnight task",
      startedAt: 1000,
    });

    const notes: string[] = [];
    const invokeRecovery = () => recoverInterruptedRuns({
      storage,
      isRunning: () => false,
      resumeEngineRun: () => undefined,
      resumeSwarmRun: () => undefined,
      resumeGoalRun: () => undefined,
      resumeLoopRun: () => undefined,
      emitNote: (_sid, text) => notes.push(text),
    });

    // Simulate 3 restarts with no healthy progress in between.
    expect(invokeRecovery().engineRuns).toBe(1);
    expect(invokeRecovery().engineRuns).toBe(1);
    expect(resetInFlightResumeCount(storage, session.id)).toBe(true);
    // Healthy tool progress reset resumeCount to 0, so more restarts remain allowed.
    expect(invokeRecovery().engineRuns).toBe(1);
    expect(invokeRecovery().engineRuns).toBe(1);
    expect(invokeRecovery().engineRuns).toBe(1);

    // On attempt MAX_AUTO_RESUMES + 1 without health reset, stop cleanly.
    const finalReport = invokeRecovery();
    expect(finalReport.engineRuns).toBe(0);
    expect(finalReport.abandoned).toBe(1);
    expect(notes.at(-1)).toContain(`interrupted ${MAX_AUTO_RESUMES} times`);
    expect(listInFlightRuns(storage)).toEqual([]);
  });

  test("clears orphaned runs for deleted bots, archived sessions, and expired loops", () => {
    const active = storage.createSession({ cwd: dir, title: "Deleted bot" });
    const archived = storage.createSession({ cwd: dir, title: "Archived", meta: { archived: true } });
    const loopChat = storage.createSession({ cwd: dir, title: "Expired loop" });

    saveInFlightRun(storage, { sessionId: active.id, kind: "bot-agent", prompt: "x", startedAt: 100, botId: "missing_bot" });
    saveInFlightRun(storage, { sessionId: archived.id, kind: "engine", prompt: "y", startedAt: 100 });
    saveInFlightLoop(storage, { sessionId: loopChat.id, task: "tick", intervalMs: 5000, remaining: 2, nextAt: 100, deadline: 500 });

    const notes: string[] = [];
    const report = recoverInterruptedRuns({
      storage,
      isRunning: () => false,
      hasBot: () => false,
      resumeEngineRun: () => { throw new Error("should not resume"); },
      resumeSwarmRun: () => { throw new Error("should not resume"); },
      resumeGoalRun: () => { throw new Error("should not resume"); },
      resumeLoopRun: () => { throw new Error("should not resume"); },
      emitNote: (_sid, text) => notes.push(text),
      nowMs: () => 1_000,
    });

    expect(report).toEqual({ goals: 0, engineRuns: 0, swarms: 0, loops: 0, abandoned: 1 });
    expect(listInFlightRuns(storage)).toEqual([]);
    expect(listInFlightLoops(storage)).toEqual([]);
    expect(notes[0]).toContain("loop expired");

    saveInFlightRun(storage, { sessionId: active.id, kind: "engine", prompt: "done", startedAt: 1 });
    clearInFlightRun(storage, active.id);
    clearInFlightLoop(storage, loopChat.id);
    expect(listInFlightRuns(storage)).toEqual([]);

    const endlessChat = storage.createSession({ cwd: dir, title: "24/7 loop" });
    saveInFlightLoop(storage, { sessionId: endlessChat.id, task: "monitor", intervalMs: 60_000, remaining: 1, forever: true, nextAt: 100, deadline: null });
    const resumedLoops: string[] = [];
    const endlessReport = recoverInterruptedRuns({
      storage,
      isRunning: () => false,
      resumeEngineRun: () => {},
      resumeSwarmRun: () => {},
      resumeGoalRun: () => {},
      resumeLoopRun: (session, loop) => {
        if (loop.forever) resumedLoops.push(session.id);
      },
      nowMs: () => 10 * 86_400_000,
    });
    expect(endlessReport.loops).toBe(1);
    expect(resumedLoops).toEqual([endlessChat.id]);
    clearInFlightLoop(storage, endlessChat.id);
  });
});
