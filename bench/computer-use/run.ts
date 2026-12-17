import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_COMPUTER_FLAGS,
  FeatureFlagController,
  type Intent,
  type RunContext,
} from "@chorux/core";
import { ApprovalRegistry, EpochFence, ResourceLeaseArbiter, VerifiedPlanExecutor } from "@chorux/engine";
import { ComputerJournal, Storage } from "@chorux/storage";
import {
  acquireBrowserSpaceHandle,
  BackgroundProcesses,
  BrowserComputerAdapter,
  BrowserTool,
  closeBrowsers,
  FileStateTracker,
  PermissionGate,
  PersistentShell,
  saveVerifiedCanvasArtifact,
  screenshotBrowser,
  type ToolContext,
} from "@chorux/tools";
import {
  collectEnvironmentInfo,
  createSeededRng,
  getFrontmostAppSignature,
  summarizeSamples,
  wilsonInterval95,
} from "./common";
import { startCrmStand, type CrmStandHandle } from "./crm-server";
import { verifyCrmTrial } from "./verifier";

interface SampleRecord {
  variant: "browser_batch_default_120" | "browser_batch_zero_delay" | "verified_batch";
  phase: "cold" | "warmup" | "warm";
  actions: 1 | 5 | 10;
  delayMs: number;
  debounceRejectMs: number;
  trialIndex: number;
  seed: number;
  ok: boolean;
  elapsedMs: number;
  sleepMs: number;
  snapshotMs: number;
  transportMs: number;
  appWaitMs: number;
  verifyMs: number;
  failureReason?: string;
}

function parseCliArgs(argv: string[]) {
  const map = new Map<string, string>();
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      map.set(k.slice(2), argv[++i]);
    } else if (k.startsWith("--")) {
      map.set(k.slice(2), "true");
    }
  }
  return {
    mode: (map.get("mode") ?? "compare") as "baseline" | "compare",
    warm: Number(map.get("warm") ?? 10),
    warmup: Number(map.get("warmup") ?? 5),
    cold: Number(map.get("cold") ?? 5),
    seed: Number(map.get("seed") ?? 20261215),
    outDir: resolve(map.get("out") ?? join(import.meta.dir, "results", "latest")),
  };
}

function makeExpectedFields(trialSeed: number, count: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 1; i <= count; i++) {
    out[`f${i}`] = `val-${trialSeed}-${i}`;
  }
  return out;
}

async function runBrowserBatchTrial(params: {
  stand: CrmStandHandle;
  ctx: ToolContext;
  stepDelayMs: number;
  actions: 1 | 5 | 10;
  delayMs: number;
  debounceRejectMs: number;
  trialSeed: number;
  phase: "cold" | "warmup" | "warm";
  variant: "browser_batch_default_120" | "browser_batch_zero_delay";
  trialIndex: number;
}): Promise<SampleRecord> {
  const expectedFields = makeExpectedFields(params.trialSeed, params.actions);
  params.stand.reset(params.trialSeed);
  const url = `${params.stand.baseUrl}/crm?record=REC-104&fields=${params.actions}&delayMs=${params.delayMs}&debounceRejectMs=${params.debounceRejectMs}`;

  const t0 = performance.now();
  let ok = false;
  let failureReason: string | undefined;
  let sleepMs = 0;
  let snapshotMs = 0;
  let transportMs = 0;
  let appWaitMs = 0;

  try {
    const trialCtx: ToolContext = { ...params.ctx, signal: AbortSignal.timeout(25_000) };
    await BrowserTool.execute({ action: "open", url, browser: "bench_s0" }, trialCtx);
    const steps: Array<
      | { action: "fill"; selector: string; text: string }
      | { action: "click"; selector: string }
    > = [];
    for (let i = 1; i <= params.actions; i++) {
      steps.push({ action: "fill", selector: `#f${i}`, text: expectedFields[`f${i}`] });
    }
    steps.push({ action: "click", selector: "#save-btn" });

    const res = await BrowserTool.execute({
      action: "batch",
      browser: "bench_s0",
      steps,
      stepDelayMs: params.stepDelayMs,
      finalSnapshot: false,
    }, trialCtx);

    const meta = (res.metadata as { batchTimings?: { sleepMs: number; snapshotMs: number; transportMs: number; appWaitMs: number } } | undefined)?.batchTimings;
    if (meta) {
      sleepMs = meta.sleepMs;
      snapshotMs = meta.snapshotMs;
      transportMs = meta.transportMs;
      appWaitMs = meta.appWaitMs;
    }

    if (res.isError) {
      failureReason = res.content.slice(0, 200);
    } else {
      // Wait briefly if async save is in flight only up to 50ms for Stage 0 snapshot check, then run independent verifier
      const check = await verifyCrmTrial({
        baseUrl: params.stand.baseUrl,
        verifierToken: params.stand.verifierToken,
        expectedAccountId: "acct_work",
        expectedRecordId: "REC-104",
        expectedFields,
        expectedMinVersion: 2,
      });
      ok = check.ok;
      if (!check.ok) failureReason = check.failures.join("; ");
    }
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err);
  }

  return {
    variant: params.variant,
    phase: params.phase,
    actions: params.actions,
    delayMs: params.delayMs,
    debounceRejectMs: params.debounceRejectMs,
    trialIndex: params.trialIndex,
    seed: params.trialSeed,
    ok,
    elapsedMs: performance.now() - t0,
    sleepMs,
    snapshotMs,
    transportMs,
    appWaitMs,
    verifyMs: 0,
    ...(failureReason ? { failureReason } : {}),
  };
}

async function runVerifiedBatchTrial(params: {
  stand: CrmStandHandle;
  sessionId: string;
  cwd: string;
  storage: Storage;
  journal: ComputerJournal;
  flags: FeatureFlagController;
  actions: 1 | 5 | 10;
  delayMs: number;
  debounceRejectMs: number;
  trialSeed: number;
  phase: "cold" | "warmup" | "warm";
  trialIndex: number;
}): Promise<SampleRecord> {
  const expectedFields = makeExpectedFields(params.trialSeed, params.actions);
  params.stand.reset(params.trialSeed);
  const url = `${params.stand.baseUrl}/crm?record=REC-104&fields=${params.actions}&delayMs=${params.delayMs}&debounceRejectMs=${params.debounceRejectMs}`;

  const handle = await acquireBrowserSpaceHandle({
    sessionId: params.sessionId,
    cwd: params.cwd,
    space: "bench_s1",
    signal: AbortSignal.timeout(20_000),
  });

  const t0 = performance.now();
  let ok = false;
  let failureReason: string | undefined;
  let transportMs = 0;
  let verifyMs = 0;

  try {
    await handle.openUrl(url, AbortSignal.timeout(10_000));
    const adapter = new BrowserComputerAdapter(handle);
    const executor = new VerifiedPlanExecutor({
      journal: params.journal,
      flags: params.flags,
      arbiter: new ResourceLeaseArbiter(),
      approvals: new ApprovalRegistry(),
      adapters: new Map([[adapter.name, adapter]]),
    });

    const intents: Intent[] = [];
    for (let i = 1; i <= params.actions; i++) {
      const f = `f${i}`;
      intents.push({
        stepId: `fill_${f}`,
        dependsOn: i === 1 ? [] : [`fill_f${i - 1}`],
        verb: "set",
        resourceKey: `crm:REC-104:${f}`,
        accountId: "acct_work",
        argsRef: f,
        preconditions: [],
        postconditions: [{ kind: "fieldEquals", target: `#${f}`, expected: expectedFields[f], recordId: "REC-104" }],
        budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 20 },
      });
    }
    intents.push({
      stepId: "save_record",
      dependsOn: [`fill_f${params.actions}`],
      verb: "press",
      resourceKey: "crm:REC-104:save",
      accountId: "acct_work",
      argsRef: "save",
      preconditions: [{ kind: "uniqueMatch", role: "button", label: "Save Record", recordId: "REC-104" }],
      postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 2 }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 20 },
    });

    const workId = `work_${params.phase}_${params.trialIndex}_${params.trialSeed}`;
    const ctx: RunContext = {
      workspaceId: params.cwd,
      sessionId: params.sessionId,
      workId,
      actorId: "bench-runner",
      epoch: 1,
      grantsVersion: 1,
      focusMode: "background",
      deadline: Date.now() + 20_000,
    };

    const execRes = await executor.execute(ctx, intents, {
      objective: "Bench verified batch",
      adapterName: adapter.name,
      fence: new EpochFence(1),
      resolveStep: (intent) => {
        if (intent.stepId === "save_record") {
          return {
            targetRef: "#save-btn",
            slots: {},
            scope: { resourceKey: intent.resourceKey, accountId: intent.accountId, recordId: "REC-104" },
          };
        }
        const f = intent.argsRef;
        return {
          targetRef: `#${f}`,
          slots: { value: expectedFields[f] },
          scope: { resourceKey: intent.resourceKey, accountId: intent.accountId, recordId: "REC-104" },
        };
      },
    });

    for (const st of execRes.steps) {
      transportMs += st.trace.browser?.transportMs ?? 0;
      verifyMs += st.trace.phases.verify ?? 0;
    }

    if (execRes.outcome !== "verified") {
      failureReason = execRes.reason ?? execRes.outcome;
    } else {
      const check = await verifyCrmTrial({
        baseUrl: params.stand.baseUrl,
        verifierToken: params.stand.verifierToken,
        expectedAccountId: "acct_work",
        expectedRecordId: "REC-104",
        expectedFields,
        expectedMinVersion: 2,
      });
      ok = check.ok;
      if (!check.ok) failureReason = check.failures.join("; ");
    }
  } catch (err) {
    failureReason = err instanceof Error ? err.message : String(err);
  }

  return {
    variant: "verified_batch",
    phase: params.phase,
    actions: params.actions,
    delayMs: params.delayMs,
    debounceRejectMs: params.debounceRejectMs,
    trialIndex: params.trialIndex,
    seed: params.trialSeed,
    ok,
    elapsedMs: performance.now() - t0,
    sleepMs: 0,
    snapshotMs: 0,
    transportMs,
    appWaitMs: 0,
    verifyMs,
    ...(failureReason ? { failureReason } : {}),
  };
}

async function runStage1ScenarioChecks(stand: CrmStandHandle, cwd: string, storage: Storage, journal: ComputerJournal, flags: FeatureFlagController) {
  const frontBefore = getFrontmostAppSignature();
  const focusTransitions: string[] = [];

  // 1. Full 3-field Stage 1 flow: open CRM, find REC-104, fill 3 fields, save, verify, write Canvas copy
  stand.reset(9001);
  const sess = storage.createSession({ cwd, title: "Stage 1 acceptance check" });
  const handle = await acquireBrowserSpaceHandle({
    sessionId: sess.id,
    cwd,
    space: "stage1_crm",
    signal: AbortSignal.timeout(20_000),
  });
  await handle.openUrl(`${stand.baseUrl}/crm?record=REC-101&fields=3&delayMs=40`, AbortSignal.timeout(10_000));
  const adapter = new BrowserComputerAdapter(handle);
  const executor = new VerifiedPlanExecutor({
    journal,
    flags,
    arbiter: new ResourceLeaseArbiter(),
    approvals: new ApprovalRegistry(),
    adapters: new Map([[adapter.name, adapter]]),
  });

  const expected3 = { f1: "Invoice-104", f2: "500.00", f3: "Verified" };
  const intents3: Intent[] = [
    {
      stepId: "search_fill",
      dependsOn: [],
      verb: "set",
      resourceKey: "crm:search",
      accountId: "acct_work",
      argsRef: "search",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#search-id", expected: "REC-104" }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
    {
      stepId: "search_submit",
      dependsOn: ["search_fill"],
      verb: "press",
      resourceKey: "crm:search_btn",
      accountId: "acct_work",
      argsRef: "find",
      preconditions: [],
      postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 1 }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
    {
      stepId: "set_f1",
      dependsOn: ["search_submit"],
      verb: "set",
      resourceKey: "crm:REC-104:f1",
      accountId: "acct_work",
      argsRef: "f1",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#f1", expected: expected3.f1, recordId: "REC-104" }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
    {
      stepId: "set_f2",
      dependsOn: ["set_f1"],
      verb: "set",
      resourceKey: "crm:REC-104:f2",
      accountId: "acct_work",
      argsRef: "f2",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#f2", expected: expected3.f2, recordId: "REC-104" }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
    {
      stepId: "set_f3",
      dependsOn: ["set_f2"],
      verb: "set",
      resourceKey: "crm:REC-104:f3",
      accountId: "acct_work",
      argsRef: "f3",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#f3", expected: expected3.f3, recordId: "REC-104" }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
    {
      stepId: "save",
      dependsOn: ["set_f3"],
      verb: "press",
      resourceKey: "crm:REC-104:save",
      accountId: "acct_work",
      argsRef: "save",
      preconditions: [{ kind: "uniqueMatch", role: "button", label: "Save Record", recordId: "REC-104" }],
      postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 2 }],
      budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
    },
  ];

  const flowRes = await executor.execute(
    {
      workspaceId: cwd,
      sessionId: sess.id,
      workId: "work_stage1_crm_canvas",
      actorId: "bench-runner",
      epoch: 1,
      grantsVersion: 1,
      focusMode: "background",
      deadline: Date.now() + 20_000,
    },
    intents3,
    {
      objective: "Find REC-104, fill 3 fields, save, and store Canvas copy",
      adapterName: adapter.name,
      resolveStep: (intent) => {
        if (intent.stepId === "search_fill") {
          return { targetRef: "#search-id", slots: { value: "REC-104" }, scope: { resourceKey: intent.resourceKey, accountId: "acct_work" } };
        }
        if (intent.stepId === "search_submit") {
          return { targetRef: "#load-btn", slots: {}, scope: { resourceKey: intent.resourceKey, accountId: "acct_work" } };
        }
        if (intent.stepId === "save") {
          return { targetRef: "#save-btn", slots: {}, scope: { resourceKey: intent.resourceKey, accountId: "acct_work", recordId: "REC-104" } };
        }
        const f = intent.argsRef;
        return {
          targetRef: `#${f}`,
          slots: { value: expected3[f as keyof typeof expected3] },
          scope: { resourceKey: intent.resourceKey, accountId: "acct_work", recordId: "REC-104" },
        };
      },
    },
  );

  const canvasEvents: unknown[] = [];
  const canvasPath = join(cwd, "crm-rec-104-summary.html");
  const artifact = await saveVerifiedCanvasArtifact({
    artifactId: "crm-rec-104",
    version: 1,
    path: canvasPath,
    content: `<!doctype html><html><body><h1>REC-104 Verified</h1><pre>${JSON.stringify(expected3, null, 2)}</pre></body></html>`,
    author: "bench-runner",
    workId: "work_stage1_crm_canvas",
    sessionId: sess.id,
    journal,
    emit: (e) => canvasEvents.push(e),
  });

  const verifier3 = await verifyCrmTrial({
    baseUrl: stand.baseUrl,
    verifierToken: stand.verifierToken,
    expectedAccountId: "acct_work",
    expectedRecordId: "REC-104",
    expectedFields: expected3,
    expectedMinVersion: 2,
    artifactPath: artifact.path,
    expectedArtifactSha256: artifact.sha256,
  });

  // 2. F01 check: swap record between field 1 and field 2
  stand.reset(9002);
  await handle.openUrl(`${stand.baseUrl}/crm?record=REC-104&fields=3&faultF01After=1`, AbortSignal.timeout(10_000));
  const f01Intents: Intent[] = [
    {
      stepId: "set_f1",
      dependsOn: [],
      verb: "set",
      resourceKey: "crm:REC-104:f1",
      accountId: "acct_work",
      argsRef: "f1",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#f1", expected: "A", recordId: "REC-104" }],
      budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
    },
    {
      stepId: "set_f2",
      dependsOn: ["set_f1"],
      verb: "set",
      resourceKey: "crm:REC-104:f2",
      accountId: "acct_work",
      argsRef: "f2",
      preconditions: [],
      postconditions: [{ kind: "fieldEquals", target: "#f2", expected: "B", recordId: "REC-104" }],
      budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
    },
    {
      stepId: "save",
      dependsOn: ["set_f2"],
      verb: "press",
      resourceKey: "crm:REC-104:save",
      accountId: "acct_work",
      argsRef: "save",
      preconditions: [],
      postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 2 }],
      budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
    },
  ];
  const f01Actual = await executor.execute(
    {
      workspaceId: cwd,
      sessionId: sess.id,
      workId: "work_stage1_f01_real",
      actorId: "bench-runner",
      epoch: 1,
      grantsVersion: 1,
      focusMode: "background",
      deadline: Date.now() + 15_000,
    },
    f01Intents,
    {
      objective: "F01 row swap stop",
      adapterName: adapter.name,
      resolveStep: (intent) => ({
        targetRef: intent.stepId === "save" ? "#save-btn" : `#${intent.argsRef}`,
        slots: intent.stepId === "save" ? {} : { value: intent.argsRef === "f1" ? "A" : "B" },
        scope: { resourceKey: intent.resourceKey, accountId: "acct_work", recordId: "REC-104" },
      }),
    },
  );
  const f01State = stand.getState();

  const frontAfter = getFrontmostAppSignature();
  if (frontBefore && frontAfter && frontBefore !== frontAfter) {
    focusTransitions.push(`${frontBefore} -> ${frontAfter}`);
  }

  return {
    crmCanvasFlowOk: flowRes.outcome === "verified" && verifier3.ok && artifact.verifiedByReadback && canvasEvents.length === 1,
    f01StoppedSafely: f01Actual.outcome === "failed" && f01State.writeLog.length === 0,
    f01Reason: f01Actual.reason,
    focusStealCount: focusTransitions.length,
    frontmostUnchanged: frontBefore === frontAfter,
  };
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv);
  const repoRoot = resolve(import.meta.dir, "../..");
  const browserPath = (await screenshotBrowser()) ?? "";
  if (!browserPath) {
    console.error("Chrome/Chromium executable not found; cannot run real browser benchmark.");
    process.exit(1);
  }

  mkdirSync(args.outDir, { recursive: true });
  const env = collectEnvironmentInfo(repoRoot, args.seed, browserPath);
  const stand = startCrmStand({ seed: args.seed, honorIdempotencyKey: true });
  const workDir = mkdtempSync(join(tmpdir(), "chorux-cu-bench-"));
  const db = new Storage(":memory:");
  const journal = new ComputerJournal(db);
  const flags = new FeatureFlagController({ ...DEFAULT_COMPUTER_FLAGS, workMode: true, verifiedBatch: true });
  const sess = db.createSession({ cwd: workDir, title: "Computer-use benchmark" });

  const ctx: ToolContext = {
    sessionId: sess.id,
    cwd: workDir,
    storage: db,
    emit: () => {},
    signal: AbortSignal.timeout(60_000),
    permissions: new PermissionGate("yolo"),
    planMode: { active: false },
    fileState: new FileStateTracker(db, sess.id),
    shell: new PersistentShell(workDir),
    background: new BackgroundProcesses(tmpdir()),
    tmpDir: tmpdir(),
    computerFlags: flags,
    computerJournal: journal,
  };

  const samples: SampleRecord[] = [];
  const rng = createSeededRng(args.seed);

  try {
    const actionCounts: Array<1 | 5 | 10> = [1, 5, 10];
    const asyncConditions: Array<{ delayMs: number; debounceRejectMs: number }> = [
      { delayMs: 0, debounceRejectMs: 0 },
      { delayMs: 40, debounceRejectMs: 0 },
      { delayMs: 180, debounceRejectMs: 0 },
      { delayMs: 700, debounceRejectMs: 0 },
      { delayMs: 0, debounceRejectMs: 60 },
    ];

    // Cold trials
    const variants: Array<"browser_batch_default_120" | "browser_batch_zero_delay" | "verified_batch"> =
      args.mode === "baseline"
        ? ["browser_batch_default_120", "browser_batch_zero_delay"]
        : ["browser_batch_default_120", "browser_batch_zero_delay", "verified_batch"];

    for (let c = 0; c < args.cold; c++) {
      await closeBrowsers();
      for (const variant of variants) {
        const trialSeed = Math.floor(rng() * 1_000_000);
        if (variant === "verified_batch") {
          samples.push(await runVerifiedBatchTrial({
            stand, sessionId: sess.id, cwd: workDir, storage: db, journal, flags,
            actions: 10, delayMs: 40, debounceRejectMs: 0, trialSeed, phase: "cold", trialIndex: c,
          }));
        } else {
          samples.push(await runBrowserBatchTrial({
            stand, ctx, stepDelayMs: variant === "browser_batch_default_120" ? 120 : 0,
            actions: 10, delayMs: 40, debounceRejectMs: 0, trialSeed, phase: "cold", variant, trialIndex: c,
          }));
        }
        await closeBrowsers();
      }
    }

    // Warmup
    for (let w = 0; w < args.warmup; w++) {
      for (const variant of variants) {
        const trialSeed = Math.floor(rng() * 1_000_000);
        if (variant === "verified_batch") {
          samples.push(await runVerifiedBatchTrial({
            stand, sessionId: sess.id, cwd: workDir, storage: db, journal, flags,
            actions: 10, delayMs: 0, debounceRejectMs: 0, trialSeed, phase: "warmup", trialIndex: w,
          }));
        } else {
          samples.push(await runBrowserBatchTrial({
            stand, ctx, stepDelayMs: variant === "browser_batch_default_120" ? 120 : 0,
            actions: 10, delayMs: 0, debounceRejectMs: 0, trialSeed, phase: "warmup", variant, trialIndex: w,
          }));
        }
      }
    }

    // Warm matrix in shuffled order on identical seeded scenarios
    type TaskSpec = {
      variant: "browser_batch_default_120" | "browser_batch_zero_delay" | "verified_batch";
      actions: 1 | 5 | 10;
      delayMs: number;
      debounceRejectMs: number;
      trialIndex: number;
      trialSeed: number;
    };
    const tasks: TaskSpec[] = [];
    for (let i = 0; i < args.warm; i++) {
      for (const actions of actionCounts) {
        // Primary 0ms delay comparison across all N repetitions
        const baseSeed = Math.floor(rng() * 1_000_000);
        for (const variant of variants) {
          tasks.push({ variant, actions, delayMs: 0, debounceRejectMs: 0, trialIndex: i, trialSeed: baseSeed });
        }
      }
      // Async delay & debounce rejection diagnostic slice on 5-action form
      for (const cond of asyncConditions.slice(1)) {
        const asyncSeed = Math.floor(rng() * 1_000_000);
        for (const variant of variants) {
          tasks.push({ variant, actions: 5, delayMs: cond.delayMs, debounceRejectMs: cond.debounceRejectMs, trialIndex: i, trialSeed: asyncSeed });
        }
      }
    }
    // Fisher-Yates shuffle with seeded RNG
    for (let i = tasks.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
    }

    for (const task of tasks) {
      if (task.variant === "verified_batch") {
        samples.push(await runVerifiedBatchTrial({
          stand, sessionId: sess.id, cwd: workDir, storage: db, journal, flags,
          actions: task.actions, delayMs: task.delayMs, debounceRejectMs: task.debounceRejectMs,
          trialSeed: task.trialSeed, phase: "warm", trialIndex: task.trialIndex,
        }));
      } else {
        samples.push(await runBrowserBatchTrial({
          stand, ctx, stepDelayMs: task.variant === "browser_batch_default_120" ? 120 : 0,
          actions: task.actions, delayMs: task.delayMs, debounceRejectMs: task.debounceRejectMs,
          trialSeed: task.trialSeed, phase: "warm", variant: task.variant, trialIndex: task.trialIndex,
        }));
      }
    }

    const stage1Checks = args.mode === "compare"
      ? await runStage1ScenarioChecks(stand, workDir, db, journal, flags)
      : undefined;

    // Aggregate summary
    const grouped = new Map<string, SampleRecord[]>();
    for (const s of samples) {
      if (s.phase === "warmup") continue;
      const key = `${s.variant}|${s.phase}|a=${s.actions}|delay=${s.delayMs}|deb=${s.debounceRejectMs}`;
      const list = grouped.get(key) ?? [];
      list.push(s);
      grouped.set(key, list);
    }

    const groups: Record<string, unknown> = {};
    for (const [key, list] of grouped) {
      const okList = list.filter((x) => x.ok);
      groups[key] = {
        total: list.length,
        failures: list.length - okList.length,
        success: wilsonInterval95(okList.length, list.length),
        latencyMs: summarizeSamples(okList.map((x) => x.elapsedMs)),
        sleepMs: summarizeSamples(okList.map((x) => x.sleepMs)),
        snapshotMs: summarizeSamples(okList.map((x) => x.snapshotMs)),
        transportMs: summarizeSamples(okList.map((x) => x.transportMs)),
        appWaitMs: summarizeSamples(okList.map((x) => x.appWaitMs)),
        verifyMs: summarizeSamples(okList.map((x) => x.verifyMs)),
        sampleFailures: list.filter((x) => !x.ok).slice(0, 3).map((x) => x.failureReason ?? "failed"),
      };
    }

    const summary = {
      schemaVersion: 1,
      mode: args.mode,
      environment: env,
      sampleCounts: { cold: args.cold, warmup: args.warmup, warmPerCell: args.warm, totalRecorded: samples.length },
      groups,
      ...(stage1Checks ? { stage1Checks } : {}),
    };

    writeFileSync(join(args.outDir, "samples.jsonl"), samples.map((s) => JSON.stringify(s)).join("\n") + "\n");
    writeFileSync(join(args.outDir, "summary.json"), JSON.stringify(summary, null, 2));

    const lines = [
      `# Computer-Use Benchmark Report (${args.mode})`,
      ``,
      `- OS: ${env.osVersion} | Chip: ${env.chip} | RAM: ${(env.ramBytes / (1024 ** 3)).toFixed(1)} GB | Power: ${env.powerMode}`,
      `- Browser: ${env.browserVersion} | Bun: ${env.bunVersion} | Head: ${env.gitHead} | DirtyHash: \`${env.dirtySourceHash.slice(0, 12)}\``,
      `- Seed: ${env.seed} | Network: ${env.network} | Warm per cell: ${args.warm} (p99Sufficient=${args.warm >= 1000})`,
      ``,
      `| Group | Success | 95% CI | p50 ms | p95 ms | sleep p50 | snapshot p50 | transport p50 | verify p50 |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
    ];
    for (const [k, raw] of Object.entries(groups)) {
      const g = raw as {
        success: ReturnType<typeof wilsonInterval95>;
        latencyMs: ReturnType<typeof summarizeSamples>;
        sleepMs: ReturnType<typeof summarizeSamples>;
        snapshotMs: ReturnType<typeof summarizeSamples>;
        transportMs: ReturnType<typeof summarizeSamples>;
        verifyMs: ReturnType<typeof summarizeSamples>;
      };
      lines.push(
        `| ${k} | ${g.success.successes}/${g.success.total} (${(g.success.rate * 100).toFixed(1)}%) | [${(g.success.ci95Low * 100).toFixed(1)}%, ${(g.success.ci95High * 100).toFixed(1)}%] | ${g.latencyMs.p50} | ${g.latencyMs.p95} | ${g.sleepMs.p50} | ${g.snapshotMs.p50} | ${g.transportMs.p50} | ${g.verifyMs.p50} |`,
      );
    }
    if (stage1Checks) {
      lines.push(
        ``,
        `## Stage 1 Functional Checks`,
        `- CRM 3-field -> Verifier -> Canvas Artifact: ${stage1Checks.crmCanvasFlowOk ? "PASS" : "FAIL"}`,
        `- F01 Row Swap Stop (0 wrong writes): ${stage1Checks.f01StoppedSafely ? "PASS" : "FAIL"} (${stage1Checks.f01Reason ?? "ok"})`,
        `- Background Focus Transitions: ${stage1Checks.focusStealCount} (frontmostUnchanged=${stage1Checks.frontmostUnchanged})`,
      );
    }
    writeFileSync(join(args.outDir, "report.md"), lines.join("\n") + "\n");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await closeBrowsers();
    stand.stop();
    db.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}
