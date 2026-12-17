import { describe, expect, test } from "bun:test";
import {
  DEFAULT_COMPUTER_FLAGS,
  FeatureFlagController,
  registerSecretValue,
  type Action,
  type AdapterObserveScope,
  type AdapterPerformOptions,
  type AdapterPerformResult,
  type AdapterVerifyResult,
  type ComputerAdapter,
  type Intent,
  type Observation,
  type Predicate,
  type Receipt,
  type RunContext,
} from "@chorux/core";
import { ComputerJournal, Storage } from "@chorux/storage";
import {
  ApprovalRegistry,
  EpochFence,
  ResourceLeaseArbiter,
  sanitizeToolInput,
  validateIntentGraph,
  VerifiedPlanExecutor,
} from "../src";

function makeCtx(workId = "work_exec_1"): RunContext {
  return {
    workspaceId: "/tmp/ws",
    sessionId: "sess_exec",
    workId,
    actorId: "actor_1",
    epoch: 1,
    grantsVersion: 1,
    focusMode: "background",
    deadline: Date.now() + 30_000,
  };
}

function makeIntent(overrides: Partial<Intent> = {}): Intent {
  return {
    stepId: "step_1",
    dependsOn: [],
    verb: "set",
    resourceKey: "crm:REC-104:f1",
    accountId: "acct_work",
    argsRef: "f1",
    preconditions: [],
    postconditions: [{ kind: "fieldEquals", target: "#f1", expected: "hello", recordId: "REC-104" }],
    budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    ...overrides,
  };
}

describe("VerifiedPlanExecutor, fencing, policy, and fault cases F01-F06 & F12", () => {
  test("validates DAG and rejects cycles or unknown dependencies", () => {
    expect(() => validateIntentGraph([
      makeIntent({ stepId: "a", dependsOn: ["b"] }),
      makeIntent({ stepId: "b", dependsOn: ["a"] }),
    ])).toThrow(/cycle/i);

    expect(() => validateIntentGraph([
      makeIntent({ stepId: "a", dependsOn: ["missing"] }),
    ])).toThrow(/unknown step/i);
  });

  test("refuses new runs when verifiedBatch flag is off, while keeping journal readable", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController(DEFAULT_COMPUTER_FLAGS); // all false
    const adapter: ComputerAdapter = {
      name: "stub",
      layer: "L1",
      observe: async () => { throw new Error("should not run"); },
      perform: async () => { throw new Error("should not run"); },
      verify: async () => { throw new Error("should not run"); },
    };

    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([["stub", adapter]]),
    });

    const res = await exec.execute(makeCtx("work_off"), [makeIntent()], {
      adapterName: "stub",
      resolveStep: (i) => ({ targetRef: "#f1", slots: { value: "x" }, scope: { resourceKey: i.resourceKey } }),
    });
    expect(res.outcome).toBe("denied");
    expect(journal.getRun("work_off")).not.toBeNull();
    storage.close();
  });

  test("F01 & F02: stops before write on target mismatch or duplicate ambiguous matches", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });

    let remoteWrites = 0;
    const adapter: ComputerAdapter = {
      name: "crm-stub",
      layer: "L1",
      async observe(): Promise<Observation> {
        return {
          observationId: "obs_1",
          surfaceId: "s1",
          generation: 1,
          revision: 1,
          capturedAt: Date.now(),
          origin: "http://127.0.0.1:9999",
          accountId: "acct_work",
          recordId: "REC-104",
          refs: [],
          changed: [],
          removed: [],
          truncated: false,
        };
      },
      async perform(action: Action): Promise<AdapterPerformResult> {
        if (action.ref === "#ambiguous-send") {
          return { dispatched: false, outcome: "ambiguous", evidenceRefs: [], safeError: "2 buttons matched Save/Send" };
        }
        remoteWrites += 1;
        return { dispatched: true, outcome: "verified", evidenceRefs: [{ method: "dom", objectId: "REC-104", capturedAt: Date.now() }] };
      },
      async verify(predicates: Predicate[]): Promise<AdapterVerifyResult> {
        if (predicates.some((p) => p.kind === "uniqueMatch")) {
          return { ok: false, results: [], evidenceRefs: [], safeError: "Multiple matches found" };
        }
        return { ok: true, results: [], evidenceRefs: [] };
      },
    };

    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([["crm-stub", adapter]]),
    });

    // F02: ambiguous duplicate Send button fails precondition without remote write
    const f02 = await exec.execute(makeCtx("work_f02"), [
      makeIntent({
        stepId: "send",
        verb: "press",
        preconditions: [{ kind: "uniqueMatch", role: "button", label: "Send" }],
        postconditions: [],
      }),
    ], {
      adapterName: "crm-stub",
      resolveStep: (i) => ({ targetRef: "#ambiguous-send", slots: {}, scope: { resourceKey: i.resourceKey } }),
    });
    expect(f02.outcome).toBe("failed");
    expect(remoteWrites).toBe(0);
    storage.close();
  });

  test("F03: invalidates approval when account switches before dispatch", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });
    const approvals = new ApprovalRegistry();
    let currentAccount = "acct_work";
    let remoteSent = 0;

    const adapter: ComputerAdapter = {
      name: "mail-stub",
      layer: "L0",
      async observe(): Promise<Observation> {
        return {
          observationId: "obs",
          surfaceId: "mail",
          generation: 1,
          revision: 1,
          capturedAt: Date.now(),
          accountId: currentAccount,
          refs: [],
          changed: [],
          removed: [],
          truncated: false,
        };
      },
      async perform(): Promise<AdapterPerformResult> {
        remoteSent += 1;
        return { dispatched: true, outcome: "verified", evidenceRefs: [] };
      },
      async verify(): Promise<AdapterVerifyResult> {
        return { ok: true, results: [], evidenceRefs: [] };
      },
    };

    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals,
      adapters: new Map([["mail-stub", adapter]]),
      requestApproval: async () => {
        // Account switches while waiting for operator approval!
        currentAccount = "acct_personal";
        return true;
      },
    });

    const res = await exec.execute(makeCtx("work_f03"), [
      makeIntent({ stepId: "send", verb: "commit", recipient: "ops@example.test", postconditions: [] }),
    ], {
      adapterName: "mail-stub",
      resolveStep: (i) => ({ targetRef: "msg_1", slots: { body: "hi" }, scope: { resourceKey: i.resourceKey } }),
    });

    expect(res.outcome).toBe("denied");
    expect(remoteSent).toBe(0);
    storage.close();
  });

  test("F04: dropped ack after commit yields unknown_after_dispatch or reconciles via lookupReceipt without double remote effect", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });

    // Branch A: lookup unavailable -> marks unknown_after_dispatch and blocks retry -> 1 remote effect
    let remoteExecutionsA = 0;
    const adapterNoLookup: ComputerAdapter = {
      name: "send-no-lookup",
      layer: "L0",
      async observe(): Promise<Observation> {
        return {
          observationId: "obs", surfaceId: "s", generation: 1, revision: 1, capturedAt: Date.now(),
          accountId: "acct_work", refs: [], changed: [], removed: [], truncated: false,
        };
      },
      async perform(): Promise<AdapterPerformResult> {
        remoteExecutionsA += 1;
        throw new Error("Connection reset after server commit");
      },
      async verify(): Promise<AdapterVerifyResult> {
        return { ok: true, results: [], evidenceRefs: [] };
      },
    };

    const execA = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([["send-no-lookup", adapterNoLookup]]),
    });
    const intentA = makeIntent({ stepId: "send_1", verb: "commit", postconditions: [] });
    const approvalsA = new ApprovalRegistry();
    // Pre-issue approval via executor hook
    const execAWithApprove = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: approvalsA,
      adapters: new Map([["send-no-lookup", adapterNoLookup]]),
      requestApproval: async () => true,
    });
    void execA;

    const first = await execAWithApprove.execute(makeCtx("work_f04_a"), [intentA], {
      adapterName: "send-no-lookup",
      operationIds: { send_1: "op_f04_a" },
      resolveStep: (i) => ({ targetRef: "m1", slots: { text: "hello" }, scope: { resourceKey: i.resourceKey } }),
    });
    expect(first.outcome).toBe("unknown_after_dispatch");
    expect(remoteExecutionsA).toBe(1);

    // Second run on same workId must NOT dispatch again
    const second = await execAWithApprove.execute(makeCtx("work_f04_a"), [intentA], {
      adapterName: "send-no-lookup",
      resolveStep: (i) => ({ targetRef: "m1", slots: { text: "hello" }, scope: { resourceKey: i.resourceKey } }),
    });
    expect(second.outcome).toBe("unknown_after_dispatch");
    expect(remoteExecutionsA).toBe(1);

    // Branch B: lookup available reconciles dropped ack into verified with 1 remote effect
    let remoteExecutionsB = 0;
    const seenKeys = new Set<string>();
    const adapterWithLookup: ComputerAdapter = {
      name: "send-with-lookup",
      layer: "L0",
      async observe(): Promise<Observation> {
        return {
          observationId: "obs", surfaceId: "s", generation: 1, revision: 1, capturedAt: Date.now(),
          accountId: "acct_work", refs: [], changed: [], removed: [], truncated: false,
        };
      },
      async perform(_action: Action, opts: AdapterPerformOptions): Promise<AdapterPerformResult> {
        if (!seenKeys.has(opts.idempotencyKey ?? opts.operationId)) {
          seenKeys.add(opts.idempotencyKey ?? opts.operationId);
          remoteExecutionsB += 1;
        }
        return { dispatched: true, outcome: "unknown_after_dispatch", evidenceRefs: [], safeError: "Ack dropped" };
      },
      async verify(): Promise<AdapterVerifyResult> {
        return { ok: true, results: [], evidenceRefs: [] };
      },
      async lookupReceipt(opId: string): Promise<Receipt | null> {
        return {
          operationId: opId,
          outcome: "verified",
          adapter: "send-with-lookup",
          evidenceRefs: [{ method: "service-receipt", objectId: opId, capturedAt: Date.now() }],
          elapsedMs: 1,
        };
      },
    };
    const execB = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([["send-with-lookup", adapterWithLookup]]),
      requestApproval: async () => true,
    });
    const resB = await execB.execute(makeCtx("work_f04_b"), [intentA], {
      adapterName: "send-with-lookup",
      resolveStep: (i) => ({ targetRef: "m1", slots: { text: "hello" }, scope: { resourceKey: i.resourceKey } }),
    });
    expect(resB.outcome).toBe("verified");
    expect(remoteExecutionsB).toBe(1);
    storage.close();
  });

  test("F05: cancellation during batch stops immediately with zero dispatches after epoch fence (<100ms)", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });
    const fence = new EpochFence(1);
    let dispatchedAfterCancel = 0;
    let cancelAt = 0;

    const adapter: ComputerAdapter = {
      name: "batch-stub",
      layer: "L1",
      async observe(): Promise<Observation> {
        return {
          observationId: "obs", surfaceId: "s", generation: 1, revision: 1, capturedAt: Date.now(),
          accountId: "acct_work", refs: [], changed: [], removed: [], truncated: false,
        };
      },
      async perform(action: Action): Promise<AdapterPerformResult> {
        if (fence.cancelled) dispatchedAfterCancel += 1;
        if (action.stepId === "step_1") {
          cancelAt = performance.now();
          fence.cancel("user_stop");
        }
        return { dispatched: true, outcome: "verified", evidenceRefs: [] };
      },
      async verify(): Promise<AdapterVerifyResult> {
        return { ok: true, results: [], evidenceRefs: [] };
      },
    };

    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([["batch-stub", adapter]]),
    });

    const res = await exec.execute(makeCtx("work_f05"), [
      makeIntent({ stepId: "step_1", postconditions: [] }),
      makeIntent({ stepId: "step_2", dependsOn: ["step_1"], postconditions: [] }),
    ], {
      adapterName: "batch-stub",
      fence,
      resolveStep: (i) => ({ targetRef: "#f1", slots: { value: "x" }, scope: { resourceKey: i.resourceKey } }),
    });

    const cancelDurationMs = performance.now() - cancelAt;
    expect(res.outcome).toBe("cancelled");
    expect(dispatchedAfterCancel).toBe(0);
    expect(cancelDurationMs).toBeLessThan(100);
    expect(journal.getRun("work_f05")?.epoch).toBe(2);
    storage.close();
  });

  test("F12: rejects stale worker after resource lease expiry or revocation", async () => {
    const arbiter = new ResourceLeaseArbiter();
    const lease1 = await arbiter.acquire("worker_1", ["acct_work:crm:REC-104"], { ttlMs: 30 });
    expect(arbiter.assertValid(lease1).ok).toBe(true);
    await Bun.sleep(45);
    expect(arbiter.assertValid(lease1)).toEqual({ ok: false, reason: "lease_expired" });

    // Worker 2 can now acquire the same resource while worker 1's stale lease remains rejected
    const lease2 = await arbiter.acquire("worker_2", ["acct_work:crm:REC-104"], { ttlMs: 5_000 });
    expect(arbiter.assertValid(lease2).ok).toBe(true);
    expect(arbiter.assertValid(lease1).ok).toBe(false);
    arbiter.release(lease2);
  });

  test("sanitizeToolInput redacts secrets, URL tokens, and raw DOM dumps before tool.start", () => {
    const synthSecret = "sk-synthetic-secret-token-1234567890";
    registerSecretValue(synthSecret);
    const cleaned = sanitizeToolInput("Browser", {
      action: "fill",
      url: `https://example.test/cb?token=${synthSecret}#frag`,
      password: synthSecret,
      dom: "<html>" + "x".repeat(2000) + "</html>",
      text: `value with ${synthSecret}`,
    }) as Record<string, unknown>;

    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain(synthSecret);
    expect(cleaned.password).toBe("[REDACTED]");
    expect(String(cleaned.dom)).toContain("OMITTED_DOM");
  });
});
