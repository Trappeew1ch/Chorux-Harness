import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationRunner, notifySystemWake, onSystemWake,
  type AutomationInput, type AutomationRow, type AutomationStatePatch, type AutomationStore,
} from "@chorux/core";
import {
  ProviderFailure, isNetworkConnectivityFailure, sseEvents,
  type LlmProvider, type LlmRequest, type LlmStreamEvent,
} from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { QueryEngine } from "../src/engine";

function makeMemoryAutomationStore(initial: AutomationRow[]): {
  store: AutomationStore;
  rows: AutomationRow[];
} {
  const rows = initial.map((r) => ({ ...r }));
  const store: AutomationStore = {
    listAutomations: () => rows.map((r) => ({ ...r })),
    getAutomation: (id) => rows.find((r) => r.id === id) ?? null,
    saveAutomation: (_input: AutomationInput) => {
      throw new Error("unused");
    },
    deleteAutomation: () => {},
    updateAutomationState: (id: string, patch: AutomationStatePatch) => {
      const target = rows.find((r) => r.id === id);
      if (!target) return;
      if (patch.lastRunAt !== undefined) target.lastRunAt = patch.lastRunAt;
      if (patch.lastOutcome !== undefined) target.lastOutcome = patch.lastOutcome;
      if (patch.lastError !== undefined) target.lastError = patch.lastError;
      if (patch.pinnedSessionId !== undefined) target.pinnedSessionId = patch.pinnedSessionId;
    },
  };
  return { store, rows };
}

describe("sleep/wake & offline resilience", () => {
  test("onSystemWake notifies subscribers and unsubscribes cleanly", () => {
    const gaps: number[] = [];
    const off = onSystemWake((gapMs) => gaps.push(gapMs));
    notifySystemWake(125_000);
    expect(gaps).toEqual([125_000]);
    off();
    notifySystemWake(90_000);
    expect(gaps).toEqual([125_000]);
  });

  test("isNetworkConnectivityFailure recognizes DNS, socket, and sleep-timeout failures", () => {
    expect(isNetworkConnectivityFailure(new ProviderFailure("unavailable", "ENOTFOUND api.openai.com"))).toBe(true);
    expect(isNetworkConnectivityFailure(new ProviderFailure("timeout", "The model stream connection stalled (no data received; system sleep or network drop)."))).toBe(true);
    expect(isNetworkConnectivityFailure(new ProviderFailure("authorization", "Invalid API key"))).toBe(false);
    expect(isNetworkConnectivityFailure(new Error("fetch failed EAI_AGAIN"))).toBe(true);
  });

  test("sseEvents breaks a hung half-open stream quickly after OS wake", async () => {
    const prevGrace = process.env.CHORUX_WAKE_GRACE_MS;
    process.env.CHORUX_WAKE_GRACE_MS = "60";
    try {
      const hungStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: {\"ok\":true}\n\n"));
          // Deliberately stay silent afterwards to simulate half-open TCP socket across laptop sleep
        },
      });
      const res = new Response(hungStream, { status: 200, headers: { "content-type": "text/event-stream" } });
      const received: string[] = [];
      let caught: unknown;
      const startedAt = Date.now();

      try {
        for await (const frame of sseEvents(res, { idleTimeoutMs: 60_000 })) {
          received.push(frame.data);
          setTimeout(() => notifySystemWake(300_000), 25);
        }
      } catch (err) {
        caught = err;
      }

      const elapsed = Date.now() - startedAt;
      expect(received).toEqual(["{\"ok\":true}"]);
      expect(caught).toBeInstanceOf(ProviderFailure);
      expect((caught as ProviderFailure).code).toBe("timeout");
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      if (prevGrace === undefined) delete process.env.CHORUX_WAKE_GRACE_MS;
      else process.env.CHORUX_WAKE_GRACE_MS = prevGrace;
    }
  });

  test("QueryEngine breaks offline retry wait immediately on notifySystemWake and completes turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-wake-eng-"));
    const storage = new Storage(join(dir, "wake.db"));
    try {
      const session = storage.createSession({ cwd: dir, title: "wake engine test" });
      let attempt = 0;
      const provider: LlmProvider = {
        id: "wake-mock",
        model: "mock-wake",
        supportsVision: false,
        async *stream(_req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
          attempt++;
          if (attempt === 1) {
            setTimeout(() => notifySystemWake(600_000), 35);
            throw new ProviderFailure("unavailable", "ENOTFOUND api.openai.com");
          }
          yield { type: "text_delta", text: "Recovered cleanly after lid open." };
          yield { type: "usage", inputTokens: 12, outputTokens: 8 };
          yield { type: "done", stopReason: "end_turn" };
        },
      };

      const engine = new QueryEngine({ storage, provider, retryBaseMs: 8_000 });
      try {
        const startedAt = Date.now();
        const outcome = await engine.run(session.id, "Check status", { verifyCompletion: false });
        const elapsed = Date.now() - startedAt;

        expect(outcome.reason).toBe("done");
        expect(attempt).toBe(2);
        expect(elapsed).toBeLessThan(2_500);
        const msgs = storage.listMessages(session.id);
        const assistant = msgs.filter((m) => m.role === "assistant").pop();
        expect(assistant?.parts.some((p) => p.type === "text" && p.text.includes("Recovered cleanly after lid open."))).toBe(true);
      } finally {
        engine.dispose();
      }
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AutomationRunner wakes cleanly: catches up same-day missed run once and retries offline error", async () => {
    const t0 = new Date(2026, 2, 10, 14, 30, 0, 0).getTime(); // 14:30 same day (missed 09:00 while lid closed)
    let nowMs = t0;
    const baseRow: AutomationRow = {
      id: "aut_wake_daily",
      name: "Morning brief",
      cwd: "/tmp",
      prompt: "Summarize updates",
      scheduleKind: "daily",
      scheduleTime: "09:00",
      cron: null,
      enabled: true,
      precheck: null,
      reuseSession: false,
      model: null,
      effort: null,
      pinnedSessionId: null,
      lastRunAt: 0,
      lastOutcome: null,
      lastError: null,
      createdAt: t0 - 86_400_000,
      updatedAt: t0 - 86_400_000,
    };

    let mode: "fail_offline" | "succeed" = "fail_offline";
    let calls = 0;
    const { store, rows } = makeMemoryAutomationStore([baseRow]);
    const runner = new AutomationRunner({
      storage: store,
      now: () => nowMs,
      createSession: () => "ses_a",
      isBusy: () => false,
      contextTokens: () => 0,
      run: async () => {
        calls++;
        if (mode === "fail_offline") {
          return { ok: false, error: "ENETUNREACH offline across sleep" };
        }
        return { ok: true };
      },
    });

    // Normal tick outside 30m grace window skips missed 09:00
    await runner.tick();
    expect(calls).toBe(0);

    // Wake tick catches up same-day 09:00 -> hits transient offline error
    await runner.tick({ wokeFromSleep: true });
    expect(calls).toBe(1);
    expect(rows[0].lastOutcome).toBe("failed");

    // Advances 2 minutes later once Wi-Fi reconnects -> transient error retries automatically
    mode = "succeed";
    nowMs += 2 * 60_000;
    await runner.tick();
    expect(calls).toBe(2);
    expect(rows[0].lastOutcome).toBe("succeeded");

    // Subsequent wake tick same day must NOT duplicate an already completed daily run
    await runner.tick({ wokeFromSleep: true });
    expect(calls).toBe(2);
  });
});
