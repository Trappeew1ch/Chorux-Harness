import { describe, expect, test } from "bun:test";
import {
  ActionSchema,
  ComputerFeatureFlagsSchema,
  ComputerUseConfigPatchSchema,
  ComputerUseConfigSchema,
  DEFAULT_COMPUTER_EXCLUDED_APPS,
  DEFAULT_COMPUTER_FLAGS,
  DEFAULT_COMPUTER_USE_CONFIG,
  DecisionSchema,
  FeatureFlagController,
  IntentSchema,
  MonotonicTracer,
  ObservationSchema,
  PredicateSchema,
  ReceiptSchema,
  RunContextSchema,
  mergeComputerUseConfig,
  normalizeComputerUseConfig,
} from "../src";

describe("computer contract v1 strict schemas and flags", () => {
  test("feature flags default to false and enforce graceful disable semantics", () => {
    expect(DEFAULT_COMPUTER_FLAGS).toEqual({
      workMode: false,
      verifiedBatch: false,
      nativeAX: false,
      skillReplay: false,
      localVision: false,
    });

    const flags = new FeatureFlagController();
    expect(flags.canStart("verifiedBatch")).toBe(false);

    flags.update({ verifiedBatch: true });
    expect(flags.canStart("verifiedBatch")).toBe(true);
    expect(flags.beginEffect("op_1", "verifiedBatch")).toBe(true);

    // Disable flag while op_1 is in flight
    flags.update({ verifiedBatch: false });
    expect(flags.canStart("verifiedBatch")).toBe(false);
    expect(flags.beginEffect("op_2", "verifiedBatch")).toBe(false);
    // In-flight op_1 can still finish verification
    expect(flags.canVerifyInFlight("op_1")).toBe(true);
    flags.endEffect("op_1");
    expect(flags.canVerifyInFlight("op_1")).toBe(false);
  });

  test("rejects unknown fields across all strict v1 contract schemas", () => {
    expect(() => ComputerFeatureFlagsSchema.parse({ ...DEFAULT_COMPUTER_FLAGS, extra: true })).toThrow();
    expect(() => RunContextSchema.parse({
      workspaceId: "/tmp/ws",
      sessionId: "s1",
      workId: "w1",
      actorId: "u1",
      epoch: 1,
      grantsVersion: 0,
      focusMode: "background",
      deadline: Date.now() + 1000,
      unexpected: "nope",
    })).toThrow();

    expect(() => IntentSchema.parse({
      stepId: "s1",
      dependsOn: [],
      verb: "set",
      resourceKey: "crm:1",
      accountId: "acct_work",
      argsRef: "f1",
      preconditions: [],
      postconditions: [],
      budget: { timeoutMs: 1000, maxRetries: 0, maxSteps: 10 },
      extraField: 123,
    })).toThrow();

    expect(() => ObservationSchema.parse({
      observationId: "obs1",
      surfaceId: "surf1",
      generation: 1,
      revision: 1,
      capturedAt: Date.now(),
      refs: [],
      changed: [],
      removed: [],
      truncated: false,
      extra: 1,
    })).toThrow();

    expect(() => ActionSchema.parse({
      stepId: "s1",
      observationId: "obs1",
      verb: "press",
      slotIds: [],
      timeoutMs: 1000,
      // Missing both ref and resourceId
    })).toThrow();

    expect(() => DecisionSchema.parse({
      verdict: "allow",
      reason: "ok",
      computedEffect: "set:f1",
      scope: "crm:1",
      expiresAt: Date.now() + 1000,
      digest: "abc",
      bogus: true,
    })).toThrow();

    expect(() => ReceiptSchema.parse({
      operationId: "op1",
      outcome: "verified",
      adapter: "browser",
      evidenceRefs: [],
      elapsedMs: 12,
      unknownProp: 1,
    })).toThrow();
  });

  test("rejects arbitrary JS or invalid predicate kinds in closed predicates", () => {
    expect(() => PredicateSchema.parse({
      kind: "evalJs",
      code: "window.hack()",
    })).toThrow();

    expect(() => PredicateSchema.parse({
      kind: "fieldEquals",
      target: "#f1",
      expected: "ok",
      arbitraryFn: "() => true",
    })).toThrow();

    const valid = PredicateSchema.parse({
      kind: "objectVersionIs",
      objectId: "REC-104",
      expectedVersion: 2,
    });
    expect(valid.kind).toBe("objectVersionIs");
  });

  test("monotonic tracer measures phases using performance.now()", () => {
    const tracer = new MonotonicTracer();
    const stopObs = tracer.start("observe");
    stopObs();
    tracer.record("verify", 4.5);
    tracer.addBrowserBreakdown({ transportMs: 12, sleepMs: 0 });
    const trace = tracer.finish("step_1");
    expect(trace.stepId).toBe("step_1");
    expect(trace.phases.observe).toBeGreaterThanOrEqual(0);
    expect(trace.phases.verify).toBe(4.5);
    expect(trace.browser?.transportMs).toBe(12);
    expect(trace.totalMs).toBeGreaterThanOrEqual(0);
  });

  test("ComputerUseConfig defaults, strict validation, and drive opt-in invariants", () => {
    expect(DEFAULT_COMPUTER_USE_CONFIG.inputMode).toBe("background");
    expect(DEFAULT_COMPUTER_USE_CONFIG.allowDrive).toBe(false);
    expect(DEFAULT_COMPUTER_USE_CONFIG.decisionModel).toEqual({
      backend: "local",
      riskThreshold: 0.6,
      timeoutMs: 2500,
    });
    expect(DEFAULT_COMPUTER_USE_CONFIG.excludedApps.length).toBe(DEFAULT_COMPUTER_EXCLUDED_APPS.length);

    expect(() => ComputerUseConfigSchema.parse({ ...DEFAULT_COMPUTER_USE_CONFIG, unknownKey: 1 })).toThrow();
    expect(() => ComputerUseConfigPatchSchema.parse({ decisionModel: { extra: true } })).toThrow();

    // Turning on drive mode without allowDrive falls back to background
    const deniedDrive = mergeComputerUseConfig(DEFAULT_COMPUTER_USE_CONFIG, { inputMode: "drive" });
    expect(deniedDrive.inputMode).toBe("background");

    // Enabling allowDrive + drive works, and disabling allowDrive demotes drive -> background
    const withDrive = mergeComputerUseConfig(DEFAULT_COMPUTER_USE_CONFIG, {
      allowDrive: true,
      inputMode: "drive",
      decisionModel: { backend: "provider", providerId: "openai", model: "gpt-4.1-mini", riskThreshold: 0.45 },
      excludedApps: [" 1Password ", "Terminal", "terminal", "  "],
    });
    expect(withDrive.allowDrive).toBe(true);
    expect(withDrive.inputMode).toBe("drive");
    expect(withDrive.decisionModel).toEqual({
      backend: "provider",
      providerId: "openai",
      model: "gpt-4.1-mini",
      riskThreshold: 0.45,
      timeoutMs: 2500,
    });
    expect(withDrive.excludedApps).toEqual(["1Password", "Terminal"]);

    const demoted = mergeComputerUseConfig(withDrive, {
      allowDrive: false,
      decisionModel: { backend: "local", providerId: null, model: "" },
    });
    expect(demoted.allowDrive).toBe(false);
    expect(demoted.inputMode).toBe("background");
    expect(demoted.decisionModel.providerId).toBeUndefined();
    expect(demoted.decisionModel.model).toBeUndefined();

    // normalizeComputerUseConfig safely recovers from legacy/partial KV
    const recovered = normalizeComputerUseConfig({
      inputMode: "drive",
      allowDrive: false,
      decisionModel: { riskThreshold: 5, timeoutMs: 10 },
    });
    expect(recovered.inputMode).toBe("background");
    expect(recovered.decisionModel.riskThreshold).toBe(1);
    expect(recovered.decisionModel.timeoutMs).toBe(200);
  });
});
