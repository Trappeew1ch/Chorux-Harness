import { describe, expect, test } from "bun:test";
import {
  AUTOMATION_REUSE_CONTEXT_LIMIT, type AutomationInput, type AutomationRow, type AutomationStatePatch,
  AutomationRunner, type AutomationStore, parseCron, nextDue, shouldRun,
} from "../src/automations";

/* January 2026: the 4th is a Sunday, the 5th a Monday, the 9th a Friday. */
const T = (day: number, hour = 0, minute = 0): number => new Date(2026, 0, day, hour, minute, 0, 0).getTime();

function automation(overrides: Partial<AutomationRow> = {}): AutomationRow {
  return {
    id: "aut_test",
    name: "nightly check",
    cwd: "/tmp",
    prompt: "check the build",
    scheduleKind: "daily",
    scheduleTime: "09:00",
    cron: null,
    enabled: true,
    precheck: null,
    reuseSession: true,
    model: null,
    effort: null,
    pinnedSessionId: null,
    lastRunAt: 0,
    lastOutcome: null,
    lastError: null,
    createdAt: T(1),
    updatedAt: T(1),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* parseCron                                                            */
/* ------------------------------------------------------------------ */

describe("parseCron", () => {
  test("wildcards expand to full ranges", () => {
    const fields = parseCron("* * * * *");
    expect(fields).not.toBeNull();
    expect(fields!.minutes).toHaveLength(60);
    expect(fields!.hours).toHaveLength(24);
    expect(fields!.dows).toHaveLength(7);
  });

  test("steps, ranges, comma lists and single values", () => {
    expect(parseCron("*/15 * * * *")?.minutes).toEqual([0, 15, 30, 45]);
    expect(parseCron("30 9 * * 1-5")).toEqual({ minutes: [30], hours: [9], dows: [1, 2, 3, 4, 5] });
    expect(parseCron("5,35 12 * * 0,6")).toEqual({ minutes: [5, 35], hours: [12], dows: [0, 6] });
    expect(parseCron("7 7 * * *")).toEqual({ minutes: [7], hours: [7], dows: [0, 1, 2, 3, 4, 5, 6] });
    expect(parseCron("0-30/30 * * * *")?.minutes).toEqual([0, 30]);
  });

  test("dow 7 is Sunday", () => {
    expect(parseCron("0 12 * * 7")?.dows).toEqual([0]);
  });

  test("rejects malformed or unsupported expressions", () => {
    expect(parseCron("* * * *")).toBeNull();           // 4 fields
    expect(parseCron("* * * * * *")).toBeNull();      // 6 fields
    expect(parseCron("")).toBeNull();
    expect(parseCron("* * 1 * *")).toBeNull();        // dom must be *
    expect(parseCron("* * * 2 *")).toBeNull();        // month must be *
    expect(parseCron("60 * * * *")).toBeNull();       // minute out of range
    expect(parseCron("* 24 * * *")).toBeNull();       // hour out of range
    expect(parseCron("* * * * 8")).toBeNull();        // dow out of range
    expect(parseCron("a * * * *")).toBeNull();        // not numeric
    expect(parseCron("*/0 * * * *")).toBeNull();      // zero step
    expect(parseCron("5-1 * * * *")).toBeNull();      // inverted range
    expect(parseCron("1,,2 * * * *")).toBeNull();     // empty list item
    expect(parseCron("1/ * * * *")).toBeNull();      // empty step
  });
});

/* ------------------------------------------------------------------ */
/* nextDue                                                              */
/* ------------------------------------------------------------------ */

describe("nextDue", () => {
  test("hourly fires at the next top of the hour", () => {
    const a = automation({ scheduleKind: "hourly" });
    expect(nextDue(a, T(15, 10, 30))).toBe(T(15, 11));
    expect(nextDue(a, T(15, 11, 0))).toBe(T(15, 12));
    expect(nextDue(a, T(15, 23, 59))).toBe(T(16, 0));
  });

  test("daily fires at the next schedule_time", () => {
    const a = automation({ scheduleKind: "daily", scheduleTime: "09:00" });
    expect(nextDue(a, T(15, 8, 0))).toBe(T(15, 9, 0));   // later today
    expect(nextDue(a, T(15, 9, 0))).toBe(T(16, 9, 0));   // just ran → tomorrow
    expect(nextDue(a, T(15, 10, 0))).toBe(T(16, 9, 0));  // already past → tomorrow
  });

  test("weekdays skips Saturday and Sunday", () => {
    const a = automation({ scheduleKind: "weekdays", scheduleTime: "09:30" });
    expect(nextDue(a, T(5, 10, 0))).toBe(T(6, 9, 30));   // Monday afternoon → Tuesday
    expect(nextDue(a, T(4, 12, 0))).toBe(T(5, 9, 30));   // Sunday → Monday
    expect(nextDue(a, T(9, 8, 0))).toBe(T(9, 9, 30));    // Friday morning → same day
    expect(nextDue(a, T(9, 10, 0))).toBe(T(12, 9, 30));  // Friday afternoon → Monday
    expect(nextDue(a, T(10, 8, 0))).toBe(T(12, 9, 30));  // Saturday → Monday
  });

  test("weekly fires on Monday", () => {
    const a = automation({ scheduleKind: "weekly", scheduleTime: "09:00" });
    expect(nextDue(a, T(6, 12, 0))).toBe(T(12, 9, 0));  // Tuesday → next Monday
    expect(nextDue(a, T(5, 8, 0))).toBe(T(5, 9, 0));    // Monday morning → same day
    expect(nextDue(a, T(5, 9, 0))).toBe(T(12, 9, 0));   // Monday at the dot → next week
  });

  test("cron scans forward minute-by-minute in local time", () => {
    const a = automation({ scheduleKind: "cron", cron: "30 9 * * 1-5" });
    expect(nextDue(a, T(5, 10, 0))).toBe(T(6, 9, 30));  // Monday after the slot → Tuesday
    expect(nextDue(a, T(5, 9, 0))).toBe(T(5, 9, 30));   // Monday before the slot → same day
    const every30 = automation({ scheduleKind: "cron", cron: "*/30 * * * *" });
    expect(nextDue(every30, T(15, 10, 5))).toBe(T(15, 10, 30));
    expect(nextDue(every30, T(15, 10, 30))).toBe(T(15, 11, 0));
  });

  test("unparsable cron never fires", () => {
    expect(nextDue(automation({ scheduleKind: "cron", cron: "oops" }), T(5))).toBe(Infinity);
    expect(nextDue(automation({ scheduleKind: "cron", cron: null }), T(5))).toBe(Infinity);
    const unknownKind = automation();
    Object.assign(unknownKind, { scheduleKind: "monthly" });
    expect(nextDue(unknownKind, T(5))).toBe(Infinity);
  });
});

/* ------------------------------------------------------------------ */
/* shouldRun                                                            */
/* ------------------------------------------------------------------ */

describe("shouldRun", () => {
  test("disabled automations never run", () => {
    const a = automation({ enabled: false });
    expect(shouldRun(a, T(15, 10, 0))).toEqual({ run: false, reason: "disabled" });
  });

  test("a fresh run within 30 minutes marks the automation busy", () => {
    const now = T(15, 10, 2);
    // Without the running flag this automation would be due (10:00 slot, 2 minutes late).
    const busy = automation({ scheduleKind: "hourly", lastOutcome: "running", lastRunAt: now - 5 * 60_000 });
    expect(shouldRun(busy, now)).toEqual({ run: false, reason: "busy" });
    // The busy flag expires after half an hour and the schedule takes over again.
    const stale = automation({ scheduleKind: "hourly", lastOutcome: "running", lastRunAt: now - 31 * 60_000 });
    expect(shouldRun(stale, now)).toEqual({ run: true, reason: "due" });
  });

  test("due, idle and missed windows around a hourly schedule", () => {
    const a = automation({ scheduleKind: "hourly", createdAt: T(15, 10), lastRunAt: 0 });
    expect(shouldRun(a, T(15, 10, 30))).toEqual({ run: false, reason: "idle" }); // due at 11:00
    expect(shouldRun(a, T(15, 11, 1))).toEqual({ run: true, reason: "due" });
    expect(shouldRun(a, T(15, 11, 29))).toEqual({ run: true, reason: "due" });
    expect(shouldRun(a, T(15, 11, 31))).toEqual({ run: false, reason: "missed" }); // grace is 30 min
    expect(shouldRun(a, T(15, 11, 31), 60 * 60_000)).toEqual({ run: true, reason: "due" }); // wider grace
  });

  test("the anchor is the last run, falling back to creation", () => {
    const ran = automation({ scheduleKind: "daily", scheduleTime: "09:00", createdAt: T(1), lastRunAt: T(15, 9) });
    expect(shouldRun(ran, T(15, 10)).reason).toBe("idle"); // next due tomorrow 09:00
    const fresh = automation({ scheduleKind: "daily", scheduleTime: "09:00", createdAt: T(15, 8), lastRunAt: 0 });
    expect(shouldRun(fresh, T(15, 9, 1))).toEqual({ run: true, reason: "due" });
  });
});

/* ------------------------------------------------------------------ */
/* AutomationRunner                                                     */
/* ------------------------------------------------------------------ */

function fakeStorage(rows: AutomationRow[]): AutomationStore & { rows: Map<string, AutomationRow> } {
  const state = new Map(rows.map((r) => [r.id, { ...r }]));
  return {
    rows: state,
    listAutomations: () => [...state.values()],
    getAutomation: (id: string) => state.get(id) ?? null,
    saveAutomation: (input: AutomationInput): AutomationRow => {
      throw new Error(`saveAutomation not expected in this test (got ${JSON.stringify(input.name)})`);
    },
    deleteAutomation: (id: string) => { state.delete(id); },
    updateAutomationState: (id: string, patch: AutomationStatePatch) => {
      const row = state.get(id);
      if (!row) return;
      if (patch.pinnedSessionId !== undefined) row.pinnedSessionId = patch.pinnedSessionId;
      if (patch.lastRunAt !== undefined) row.lastRunAt = patch.lastRunAt;
      if (patch.lastOutcome !== undefined) row.lastOutcome = patch.lastOutcome;
      if (patch.lastError !== undefined) row.lastError = patch.lastError;
    },
  };
}

interface RunnerHarness {
  store: ReturnType<typeof fakeStorage>;
  calls: Array<{ automationId: string; sessionId: string }>;
  created: Array<{ cwd: string; title: string; id: string }>;
  compacted: string[];
  runner: AutomationRunner;
}

function makeRunner(
  rows: AutomationRow[],
  opts: {
    preflight?: () => Promise<{exit:number}>;
    now?: () => number;
    isBusy?: (sessionId: string) => boolean;
    contextTokens?: (sessionId: string) => number;
    compactSession?: (sessionId: string) => Promise<boolean>;
    canRun?: (a: AutomationRow) => { allowed: boolean; reason?: string };
    run?: (a: AutomationRow, sessionId: string) => Promise<{ ok: boolean; skipped?: boolean; error?: string }>;
  } = {},
): RunnerHarness {
  const store = fakeStorage(rows);
  const calls: RunnerHarness["calls"] = [];
  const created: RunnerHarness["created"] = [];
  const compacted: string[] = [];
  const runner = new AutomationRunner({
    storage: store,
    preflight: opts.preflight,
    now: opts.now ?? (() => T(15, 10, 0)),
    isBusy: opts.isBusy ?? (() => false),
    contextTokens: opts.contextTokens ?? (() => 1_000),
    createSession: (cwd, title) => {
      const id = `ses_new_${created.length}`;
      created.push({ cwd, title, id });
      return id;
    },
    ...(opts.compactSession ? {
      compactSession: async (sessionId: string) => {
        compacted.push(sessionId);
        return opts.compactSession!(sessionId);
      },
    } : {}),
    ...(opts.canRun ? { canRun: opts.canRun } : {}),
    run: async (a, sessionId) => {
      calls.push({ automationId: a.id, sessionId });
      if (opts.run) return opts.run(a, sessionId);
      return { ok: true };
    },
  });
  return { store, calls, created, compacted, runner };
}

describe("AutomationRunner", () => {
  test("reuses an idle pinned session under the context limit", async () => {
    const a = automation({ id: "aut_a", pinnedSessionId: "ses_pinned", scheduleKind: "hourly" });
    const h = makeRunner([a]);
    const result = await h.runner.runOnce("aut_a");
    expect(result).toEqual({ started: true, ok: true });
    expect(h.calls).toEqual([{ automationId: "aut_a", sessionId: "ses_pinned" }]);
    expect(h.created).toEqual([]);
    const row = h.store.getAutomation("aut_a")!;
    expect(row.pinnedSessionId).toBe("ses_pinned");
    expect(row.lastOutcome).toBe("succeeded");
    expect(row.lastError).toBeNull();
    expect(row.lastRunAt).toBe(T(15, 10, 0));
  });

  test("skips overlapping run when the pinned session is busy instead of spawning duplicates", async () => {
    const a = automation({ id: "aut_a", pinnedSessionId: "ses_pinned", scheduleKind: "hourly" });
    const h = makeRunner([a], { isBusy: (sessionId) => sessionId === "ses_pinned" });
    const result = await h.runner.runOnce("aut_a");
    expect(result).toEqual({ started: true, ok: false, skipped: true, error: "Previous run still in progress" });
    expect(h.calls).toEqual([]);
    expect(h.created).toEqual([]);
    expect(h.store.getAutomation("aut_a")!.pinnedSessionId).toBe("ses_pinned");
  });

  test("creates a fresh session when the pinned context is full", async () => {
    const a = automation({ id: "aut_a", pinnedSessionId: "ses_pinned", scheduleKind: "hourly" });
    const h = makeRunner([a], { contextTokens: () => AUTOMATION_REUSE_CONTEXT_LIMIT });
    await h.runner.runOnce("aut_a");
    expect(h.calls.map((c) => c.sessionId)).toEqual(["ses_new_0"]);
    expect(h.store.getAutomation("aut_a")!.pinnedSessionId).toBe("ses_new_0");
  });

  test("compacts a full pinned session and reuses it when under limit, else creates fresh session", async () => {
    const a = automation({ id: "aut_a", pinnedSessionId: "ses_pinned", scheduleKind: "hourly" });
    let tokens = AUTOMATION_REUSE_CONTEXT_LIMIT;
    const h = makeRunner([a], {
      contextTokens: () => tokens,
      compactSession: async (sessionId) => {
        if (sessionId === "ses_pinned") {
          tokens = 20_000;
          return true;
        }
        return false;
      },
    });
    await h.runner.runOnce("aut_a");
    expect(h.compacted).toEqual(["ses_pinned"]);
    expect(h.calls.map((c) => c.sessionId)).toEqual(["ses_pinned"]);
    expect(h.created).toEqual([]);
    expect(h.store.getAutomation("aut_a")!.pinnedSessionId).toBe("ses_pinned");
  });

  test("reuse_session=false and a missing pin both start new sessions", async () => {
    const noReuse = automation({ id: "aut_noreuse", pinnedSessionId: "ses_pinned", reuseSession: false });
    const unpinned = automation({ id: "aut_unpinned", pinnedSessionId: null });
    const h = makeRunner([noReuse, unpinned]);
    await h.runner.runOnce("aut_noreuse");
    await h.runner.runOnce("aut_unpinned");
    expect(h.calls.map((c) => c.sessionId)).toEqual(["ses_new_0", "ses_new_1"]);
    expect(h.store.getAutomation("aut_unpinned")!.pinnedSessionId).toBe("ses_new_1");
  });

  test("marks the run as running before executing and records success after", async () => {
    const a = automation({ id: "aut_a", pinnedSessionId: "ses_pinned", lastError: "old failure" });
    const seen: Array<string | null> = [];
    const h = makeRunner([a], {
      run: async (row) => {
        seen.push(h.store.getAutomation(row.id)!.lastOutcome);
        return { ok: true };
      },
    });
    await h.runner.runOnce("aut_a");
    expect(seen).toEqual(["running"]);
    const row = h.store.getAutomation("aut_a")!;
    expect(row.lastOutcome).toBe("succeeded");
    expect(row.lastError).toBeNull();
  });

  test("records failures with their error, including thrown ones", async () => {
    const throws = automation({ id: "aut_throw", pinnedSessionId: null });
    const rejects = automation({ id: "aut_reject", pinnedSessionId: null });
    const h = makeRunner([throws, rejects], {
      run: async (row) => {
        if (row.id === "aut_throw") throw new Error("engine exploded");
        return { ok: false, error: "provider down" };
      },
    });
    expect(await h.runner.runOnce("aut_throw")).toEqual({ started: true, ok: false, error: "engine exploded" });
    expect(await h.runner.runOnce("aut_reject")).toEqual({ started: true, ok: false, error: "provider down" });
    expect(h.store.getAutomation("aut_throw")!).toMatchObject({ lastOutcome: "failed", lastError: "engine exploded" });
    expect(h.store.getAutomation("aut_reject")!).toMatchObject({ lastOutcome: "failed", lastError: "provider down" });
  });

  test("a skipped run (precheck) is recorded without counting as failure", async () => {
    const a = automation({ id: "aut_skip", pinnedSessionId: null });
    const h = makeRunner([a], {
      run: async () => ({ ok: false, skipped: true, error: "precheck failed: 1" }),
    });
    expect(await h.runner.runOnce("aut_skip")).toEqual({ started: true, ok: false, skipped: true, error: "precheck failed: 1" });
    expect(h.store.getAutomation("aut_skip")!).toMatchObject({ lastOutcome: "skipped", lastError: "precheck failed: 1" });
  });

  test("runOnce reports unknown automations", async () => {
    const h = makeRunner([]);
    expect(await h.runner.runOnce("aut_missing")).toEqual({ started: false, ok: false, error: "Automation not found" });
  });

  test("tick runs what is due, reschedules misses and ignores the rest", async () => {
    const due = automation({ id: "aut_due", scheduleKind: "hourly", lastRunAt: T(15, 9) });
    const missed = automation({ id: "aut_missed", scheduleKind: "hourly", lastRunAt: T(15, 8) });
    const idle = automation({ id: "aut_idle", scheduleKind: "hourly", lastRunAt: T(15, 10) });
    const disabled = automation({ id: "aut_disabled", enabled: false, lastRunAt: 0 });
    const busy = automation({ id: "aut_busy", scheduleKind: "hourly", lastRunAt: T(15, 9, 55), lastOutcome: "running" });
    const h = makeRunner([due, missed, idle, disabled, busy], { now: () => T(15, 10, 2) });
    await h.runner.tick();

    expect(h.calls.map((c) => c.automationId)).toEqual(["aut_due"]);
    // 10:00 slot sat unclaimed for 2 hours → skipped and rescheduled from now.
    expect(h.store.getAutomation("aut_missed")!).toMatchObject({
      lastOutcome: "skipped",
      lastError: "missed schedule window",
      lastRunAt: T(15, 10, 2),
    });
    expect(h.store.getAutomation("aut_idle")!.lastOutcome).toBeNull();
    expect(h.store.getAutomation("aut_disabled")!.lastOutcome).toBeNull();
    expect(h.store.getAutomation("aut_busy")!.lastOutcome).toBe("running");
  });

  test("tick keeps sweeping when one automation explodes", async () => {
    const broken = automation({ id: "aut_broken", scheduleKind: "hourly", lastRunAt: T(15, 9) });
    const healthy = automation({ id: "aut_healthy", scheduleKind: "hourly", lastRunAt: T(15, 9) });
    const h = makeRunner([broken, healthy], {
      run: async (row) => {
        if (row.id === "aut_broken") throw new Error("boom");
        return { ok: true };
      },
    });
    await h.runner.tick();
    expect(h.calls.map((c) => c.automationId)).toEqual(["aut_broken", "aut_healthy"]);
    expect(h.store.getAutomation("aut_healthy")!.lastOutcome).toBe("succeeded");
    expect(h.store.getAutomation("aut_broken")!.lastOutcome).toBe("failed");
  });

  test("backs off for 60 minutes after 3 consecutive non-skipped failures", async () => {
    const a = automation({ id: "aut_flaky", scheduleKind: "hourly", pinnedSessionId: null });
    let nowMs = T(15, 10, 5);
    let skipNext = false;
    const h = makeRunner([a], {
      now: () => nowMs,
      run: async () => {
        if (skipNext) {
          skipNext = false;
          return { ok: false, skipped: true, error: "precheck failed: 1" };
        }
        return { ok: false, error: "provider down" };
      },
    });

    // Three real failures, with a precheck skip in between that counts for nothing.
    await h.runner.runOnce("aut_flaky");
    await h.runner.runOnce("aut_flaky");
    skipNext = true;
    expect(await h.runner.runOnce("aut_flaky")).toMatchObject({ ok: false, skipped: true });
    await h.runner.runOnce("aut_flaky");
    expect(h.calls).toHaveLength(4);
    expect(h.store.getAutomation("aut_flaky")!).toMatchObject({ lastOutcome: "failed", lastRunAt: T(15, 10, 5) });

    // The 11:00 slot is due 57 minutes after the last failure, but the guard holds it back.
    nowMs = T(15, 11, 2);
    await h.runner.tick();
    expect(h.calls).toHaveLength(4);
    expect(h.store.getAutomation("aut_flaky")!).toMatchObject({ lastOutcome: "failed", lastRunAt: T(15, 10, 5) });

    // One minute past the 60-minute backoff the same due slot runs again.
    nowMs = T(15, 11, 6);
    await h.runner.tick();
    expect(h.calls).toHaveLength(5);
    expect(h.store.getAutomation("aut_flaky")!).toMatchObject({ lastOutcome: "failed", lastRunAt: T(15, 11, 6) });
  });

  test("runOnce ignores the schedule entirely", async () => {
    // Just ran a minute ago — the scheduler would say idle, a manual rerun fires.
    const a = automation({ id: "aut_a", scheduleKind: "hourly", lastRunAt: T(15, 10, 0), lastOutcome: "succeeded" });
    const h = makeRunner([a], { now: () => T(15, 10, 1) });
    expect(shouldRun(h.store.getAutomation("aut_a")!, T(15, 10, 1)).reason).toBe("idle");
    const result = await h.runner.runOnce("aut_a");
    expect(result.started).toBe(true);
    expect(h.calls).toHaveLength(1);
  });
});

test("a skipped precheck never spends a compaction request or creates a session",async()=>{
  const h=makeRunner([automation({precheck:"false",pinnedSessionId:"large"})],{
    preflight:async()=>({exit:1}),contextTokens:()=>999999,compactSession:async()=>true,
  });
  expect(await h.runner.runOnce("aut_test")).toMatchObject({skipped:true});
  expect([h.created,h.calls,h.compacted]).toEqual([[],[],[]]);
});

test("two schedules sharing a pinned bot cannot claim work concurrently",async()=>{
  let checks=0;
  const h=makeRunner(["a","b"].map(id=>automation({id,precheck:"slot",pinnedSessionId:"same"})),{
    preflight:async()=>{checks++;return {exit:0};},
  });
  const result=await Promise.all([h.runner.runOnce("a"),h.runner.runOnce("b")]);
  expect(checks).toBe(1);
  expect(result[1].skipped).toBe(true);
  expect((await h.runner.runOnce("b")).ok).toBe(true);
});

test("a manual hold survives scheduler ticks and clears after explicit resume", async () => {
  let runs = 0;
  const row = automation({scheduleKind:"hourly",createdAt:T(12)});
  const h = makeRunner([row],{run:async () => ++runs === 1
    ? {ok:false, skipped:true, outcome:"needs_login" as const} : {ok:true}});
  await h.runner.runOnce(row.id);
  expect(h.store.getAutomation(row.id)?.lastOutcome).toBe("needs_login");
  h.store.updateAutomationState(row.id,{lastRunAt:T(15,9)});
  await h.runner.tick({wokeFromSleep:true});
  expect(runs).toBe(1);
  await h.runner.runOnce(row.id);
  expect(h.store.getAutomation(row.id)?.lastOutcome).toBe("succeeded");
});

test("isolated slot holds allow a distinct claimed slot only, never login or generic holds",async()=>{
  for (const [hold,slot,optIn,count] of [
    ["unverified","2026-01-05-10",true,1],
    ["unverified","2026-01-04-10",true,0],
    ["unverified",undefined,true,0],
    ["unverified","2026-01-05-10",false,0],
    ["needs_login","2026-01-05-10",true,0],
    ["needs_verification","2026-01-05-10",true,0],
  ] as const) {
    const row=automation({lastOutcome:hold,lastError:"Нет подтверждения слота 2026-01-04-10.",lastRunAt:T(4,10),
      precheck:optIn?"check # isolated-slots-v1":"check"});
    const h=makeRunner([row],{now:()=>T(5,9),preflight:async()=>({exit:0,slot})});
    await h.runner.tick();
    expect(h.calls.length).toBe(count);
  }
});
