import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { UltracodeRuntime } from "../src/runtime";
import type { AgentRunResult, AgentSpec, ChoruxEvent } from "@chorux/core";

function harness(opts: { maxConcurrent?: number; maxTotal?: number; delay?: number; reviews?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chorux-swarm-"));
  const storage = new Storage(":memory:");
  const sessionId = storage.createSession({ cwd: dir }).id;
  const events: ChoruxEvent[] = [];
  let active = 0;
  let maxActive = 0;
  let writers = 0;
  let maxWriters = 0;
  const calls: AgentSpec[] = [];

  const runtime = new UltracodeRuntime({
    storage, cwd: dir, maxConcurrent: opts.maxConcurrent ?? 4,
    maxTotal: opts.maxTotal ?? 1000,
    emit: (e) => events.push(e),
    diff: () => "diff --git a/x b/x\n+hello",
    runAgent: async (spec): Promise<AgentRunResult> => {
      calls.push(spec);
      active++; maxActive = Math.max(maxActive, active);
      const writes = Boolean(spec.writeScope?.length);
      if (writes) { writers++; maxWriters = Math.max(maxWriters, writers); }
      await new Promise((r) => setTimeout(r, opts.delay ?? 25));
      if (writes) writers--;
      active--;
      if (spec.role === "Verifier") {
        return { ok: true, summary: opts.reviews?.shift() ?? "VERDICT: PASS. No blockers.", filesTouched: [], tokensIn: 100, tokensOut: 20 };
      }
      return { ok: true, summary: `${spec.label ?? spec.role} completed`, filesTouched: writes ? ["src/x.ts"] : [], tokensIn: 50, tokensOut: 10 };
    },
  });

  return {
    dir, storage, sessionId, events, runtime, calls,
    stats: () => ({ maxActive, maxWriters }),
    cleanup: () => { runtime.getRun; storage.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("Ultracode orchestration runtime", () => {
  test("runs a parallel fleet under the concurrency cap", async () => {
    const h = harness({ maxConcurrent: 4, delay: 40 });
    const script = `
      const fleet = Array.from({ length: 8 }, (_, i) => spawnAgent({
        role: "Explore", label: "probe-" + i, prompt: "probe", writeScope: []
      }));
      const rs = await Promise.all(fleet);
      return { summary: rs.length + " probes done" };
    `;
    const res = await h.runtime.run(h.sessionId, "survey the repo", { script });
    expect(res.run.state).toBe("done");
    expect(res.run.workers.filter((w) => w.role === "Explore").length).toBe(8);
    expect(h.stats().maxActive).toBeLessThanOrEqual(4);
    expect(h.stats().maxActive).toBeGreaterThan(1);
    h.cleanup();
  });

  test("marks completed workers unread and persists human status checkpoints", async () => {
    const h = harness();
    const res = await h.runtime.run(h.sessionId, "one worker", {
      script: `await spawnAgent({ role: "general", label: "implement", prompt: "do it" }); return { summary: "done" };`,
      requireVerification: false,
    });
    const worker = res.run.workers[0];
    expect(worker.status).toBe("todo");
    expect(worker.unread).toBe(true);
    const updated = h.runtime.updateWorkerStatus(res.run.id, worker.id, "in-review", "Checking the diff");
    expect(updated?.status).toBe("in-review");
    expect(updated?.statusNote).toBe("Checking the diff");
    expect(updated?.unread).toBe(false);
    expect(h.events.some((event) => event.type === "swarm.worker" && event.worker.status === "in-review")).toBe(true);
    h.cleanup();
  });

  test("serializes overlapping write scopes and allows disjoint ones", async () => {
    const h = harness({ maxConcurrent: 4, delay: 40 });
    const overlap = `
      await Promise.all([
        spawnAgent({ role: "frontend", label: "a", prompt: "a", writeScope: ["src/app/**"] }),
        spawnAgent({ role: "backend", label: "b", prompt: "b", writeScope: ["src/app/api/**"] }),
      ]);
      return {};
    `;
    await h.runtime.run(h.sessionId, "overlap", { script: overlap });
    expect(h.stats().maxWriters).toBe(1);

    const h2 = harness({ maxConcurrent: 4, delay: 40 });
    const disjoint = `
      await Promise.all([
        spawnAgent({ role: "frontend", label: "a", prompt: "a", writeScope: ["src/web/**"] }),
        spawnAgent({ role: "backend", label: "b", prompt: "b", writeScope: ["src/api/**"] }),
      ]);
      return {};
    `;
    await h2.runtime.run(h2.sessionId, "disjoint", { script: disjoint });
    expect(h2.stats().maxWriters).toBe(2);
    h.cleanup(); h2.cleanup();
  });

  test("forces an adversarial verifier even when the script forgets it", async () => {
    const h = harness();
    const res = await h.runtime.run(h.sessionId, "build a thing", { script: `await spawnAgent({role:"general",prompt:"do it"}); return { summary: "done" };` });
    expect(res.verified).toBe(true);
    expect(res.verifierReport).toContain("PASS");
    expect(h.calls.some((c) => c.role === "Verifier")).toBe(true);
    expect(res.summary).toContain("Adversarial verification");
    h.cleanup();
  });

  test("a completed verifier returning FAIL triggers one repair and one fresh review", async () => {
    const h = harness({ reviews: ["src/x.ts misses a caller.\nVERDICT: FAIL", "VERDICT: PASS"] });
    try {
      const result = await h.runtime.run(h.sessionId, "Review local changes", {
        script: 'return { summary: "Review" };', repairVerification: true,
      });
      expect(result.verified).toBe(true);
      expect(h.calls.map((spec) => spec.role)).toEqual(["Verifier", "Repair", "Verifier"]);
      expect(result.summary).toContain("Fixes after review");
    } finally { h.cleanup(); }
  });

  test("a missing verdict and a second failure leave the run unverified", async () => {
    for (const [reviews, expected] of [
      [["Review completed."], ["Verifier"]],
      [["VERDICT: FAIL", "VERDICT: FAIL"], ["Verifier", "Repair", "Verifier"]],
    ] as const) {
      const h = harness({ reviews: [...reviews] });
      try {
        const result = await h.runtime.run(h.sessionId, "Review local changes", {
          script: "return {};", repairVerification: true,
        });
        expect(result.run.state).toBe("failed");
        expect(result.verified).toBe(false);
        expect(h.calls.map((spec) => spec.role)).toEqual([...expected]);
      } finally { h.cleanup(); }
    }
  });

  test("enforces the hard total-worker cap", async () => {
    const h = harness({ maxConcurrent: 2, maxTotal: 2 });
    const res = await h.runtime.run(h.sessionId, "too many", {
      script: `await Promise.all([1,2,3].map(i => spawnAgent({role:"w",label:"w"+i,prompt:"x"}))); return {};`,
    });
    expect(res.run.state).toBe("failed");
    expect(res.run.error).toContain("cap");
    h.cleanup();
  });

  test("cancel stops scheduling new workers after the current one", async () => {
    const h = harness({ maxConcurrent: 2, delay: 60 });
    const running = h.runtime.run(h.sessionId, "cancel me", {
      script: `
        await spawnAgent({ role: "Explore", label: "one", prompt: "one" });
        await spawnAgent({ role: "Explore", label: "two", prompt: "two" });
        return { summary: "should not reach" };
      `,
      requireVerification: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.runtime.cancel(h.sessionId)).toBe(true);
    const res = await running;
    expect(res.run.state).toBe("failed");
    expect(res.run.error).toBe("Aborted by user");
    expect(res.summary).toBe("Stopped by user.");
    expect(h.events.some((event) => event.type === "error")).toBe(false);
    expect(h.calls.length).toBe(1);
    h.cleanup();
  });

  test("terminal timeout cancels live worker records even if a provider settles later", async () => {
    const h = harness({ delay: 70 });
    try {
      const res = await h.runtime.run(h.sessionId, "timeout a worker", {
        script: `await spawnAgent({role:"Research",prompt:"read"}); return {};`,
        requireVerification: false,
        timeoutMs: 15,
      });
      expect(res.run.state).toBe("failed");
      expect(res.run.error).toContain("timed out");
      expect(res.run.workers[0].state).toBe("cancelled");
      expect(res.run.workers[0].endedAt).toBe(res.run.endedAt);
      const events = h.events.length;
      await Bun.sleep(90);
      expect(res.run.workers[0].state).toBe("cancelled");
      expect(h.events).toHaveLength(events);
    } finally { h.cleanup(); }
  });

  test("sandbox exposes orchestration APIs but not process/require/fetch", async () => {
    const h = harness();
    await h.runtime.run(h.sessionId, "probe sandbox", {
      script: `log(JSON.stringify({ process: typeof process, require: typeof require, fetch: typeof fetch, spawn: typeof spawnAgent })); return {};`,
      requireVerification: false,
    });
    const logEvent = h.events.find((e) => e.type === "preview.console");
    expect(logEvent && logEvent.type === "preview.console" ? logEvent.text : "").toContain('"spawn":"function"');
    expect(logEvent && logEvent.type === "preview.console" ? logEvent.text : "").toContain('"process":"undefined"');
    h.cleanup();
  });

  test("emits swarm worker lifecycle events for the DAG", async () => {
    const h = harness({ maxConcurrent: 2 });
    await h.runtime.run(h.sessionId, "emit", {
      script: `await spawnAgent({role:"Explore",label:"one",prompt:"x"}); return {};`,
      requireVerification: false,
    });
    const workerEvents = h.events.filter((e) => e.type === "swarm.worker");
    expect(workerEvents.length).toBeGreaterThanOrEqual(3); // queued → running → done
    expect(h.events.some((e) => e.type === "swarm.run")).toBe(true);
    h.cleanup();
  });
});

describe("Scope locks", () => {
  test("prefix overlap detection", async () => {
    const { scopesOverlap } = await import("../src/locks");
    expect(scopesOverlap("src/app/**", "src/app/api/**")).toBe(true);
    expect(scopesOverlap("src/web/**", "src/api/**")).toBe(false);
    expect(scopesOverlap("**/*", "src/x.ts")).toBe(true);
  });
});

/** Default-script harness: real workspace dirs, deterministic agent replies. */
function triageHarness(
  responder: (spec: AgentSpec, opts: { signal?: AbortSignal }) => Promise<AgentRunResult>,
  opts: { maxTeam?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "chorux-triage-"));
  for (const name of ["game", "notes", "video", "music", "docs", "ref", "lab", "vice"]) {
    mkdirSync(join(dir, name));
  }
  const storage = new Storage(":memory:");
  const sessionId = storage.createSession({ cwd: dir }).id;
  const calls: AgentSpec[] = [];
  const events: ChoruxEvent[] = [];
  const runtime = new UltracodeRuntime({
    storage, cwd: dir, maxConcurrent: 4, maxTotal: 24, maxTeam: opts.maxTeam,
    emit: (e) => events.push(e),
    diff: () => "diff --git a/game/x.ts b/game/x.ts\n+built",
    runAgent: async (spec, runOpts) => {
      calls.push(spec);
      return responder(spec, runOpts);
    },
  });
  return {
    dir, storage, sessionId, calls, events, runtime,
    cleanup: () => { storage.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("Ultracode default orchestration triage", () => {
  const ok = (summary: string, filesTouched: string[] = []): AgentRunResult => ({
    ok: true, summary, filesTouched, tokensIn: 10, tokensOut: 5,
  });

  test("an idea/question gets one planner answer, not a survey fleet", async () => {
    const h = triageHarness(async (spec) => {
      if (spec.role !== "Planner") throw new Error(`unexpected worker ${spec.role}`);
      return ok('{"mode":"answer","dirs":[],"answer":"A pizza-logistics tycoon with a night-shift economy."}');
    });
    const res = await h.runtime.run(h.sessionId, "придумай идею игры про тайкун");
    expect(res.run.state).toBe("done");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].role).toBe("Planner");
    expect(res.run.workers[0].state).toBe("done");
    expect(res.summary).toContain("pizza-logistics tycoon");
    expect(res.summary).not.toContain("NOT COMPLETED");
    expect(res.verified).toBe(false);
    h.cleanup();
  });

  test("build work surveys only the directories the planner names", async () => {
    const h = triageHarness(async (spec) => {
      if (spec.role === "Planner") return ok('{"mode":"build","dirs":["game"],"plan":"Add the resource loop."}');
      if (spec.role === "Explore") return ok("game: index.html + src/game.ts");
      if (spec.role === "Verifier") return ok("VERDICT: PASS");
      return ok("Implemented the resource loop.", ["game/src/game.ts"]);
    });
    const res = await h.runtime.run(h.sessionId, "implement the tycoon resource loop in game/");
    expect(res.run.state).toBe("done");
    expect(res.verified).toBe(true);
    const surveys = h.calls.filter((c) => c.role === "Explore");
    expect(surveys).toHaveLength(1);
    expect(surveys[0].label).toBe("survey game");
    expect(surveys.some((s) => /notes|video|music|ref/.test(s.label ?? ""))).toBe(false);
    expect(h.calls.some((c) => c.role === "general")).toBe(true);
    expect(h.calls.some((c) => c.role === "Verifier")).toBe(true);
    h.cleanup();
  });

  test("runTeam is capped so a bad script cannot spawn a hundred workers", async () => {
    const h = triageHarness(async () => ok("probe done"), { maxTeam: 5 });
    const script = `
      const rs = await runTeam(Array.from({ length: 40 }, (_, i) => ({
        role: "Explore", label: "probe-" + i, prompt: "probe", writeScope: []
      })));
      return { summary: rs.length + " probes done" };
    `;
    const res = await h.runtime.run(h.sessionId, "probe", { script, requireVerification: false });
    expect(res.run.state).toBe("done");
    expect(h.calls).toHaveLength(5);
    expect(res.summary).toContain("5 probes done");
    const warning = h.events.find((e) => e.type === "preview.console" && /capped/.test(e.text));
    expect(warning).toBeTruthy();
    h.cleanup();
  });

  test("a provider-failed worker is failed, not counted as done", async () => {
    const h = triageHarness(async (spec) => {
      if (spec.role === "Planner") return ok('{"mode":"build","dirs":[],"plan":"Edit it."}');
      if (spec.role === "Verifier") return ok("VERDICT: PASS");
      return { ok: false, summary: "**Provider error**\n\nLLM 429: Rate limit exceeded.", filesTouched: [], tokensIn: 0, tokensOut: 0, error: "LLM 429: Rate limit exceeded" };
    });
    const res = await h.runtime.run(h.sessionId, "implement the fix");
    expect(res.run.state).toBe("failed");
    expect(res.run.workers.find((w) => w.role === "general")?.state).toBe("failed");
    expect(res.run.workers.find((w) => w.role === "general")?.error).toContain("429");
    expect(res.summary).toContain("1 failed");
    expect(res.summary).not.toContain("Latest worker report");
    h.cleanup();
  });

  test("cancel aborts an in-flight worker instead of leaving it running", async () => {
    let signal: AbortSignal | undefined;
    const h = triageHarness(async (spec, runOpts) => {
      signal = runOpts.signal;
      return await new Promise<AgentRunResult>((resolve, reject) => {
        const timer = setTimeout(() => resolve(ok("late result", ["x.ts"])), 5_000);
        runOpts.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted by test"));
        }, { once: true });
      });
    });
    const script = `
      await spawnAgent({ role: "general", label: "slow", prompt: "slow", writeScope: ["**/*"] });
      return { summary: "finished" };
    `;
    const running = h.runtime.run(h.sessionId, "do work", { script, requireVerification: false, timeoutMs: 10_000 });
    setTimeout(() => h.runtime.cancel(h.sessionId), 20);
    const res = await running;
    expect(signal?.aborted).toBe(true);
    expect(res.run.state).toBe("failed");
    expect(res.run.workers[0].state).toBe("cancelled");
    h.cleanup();
  });
});
