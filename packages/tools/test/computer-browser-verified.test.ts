import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FeatureFlagController,
  type AdapterPerformResult,
  type AdapterVerifyResult,
  type ComputerAdapter,
  type Intent,
  type Observation,
} from "@chorux/core";
import { ApprovalRegistry, EpochFence, ResourceLeaseArbiter, VerifiedPlanExecutor } from "@chorux/engine";
import { ComputerJournal, Storage } from "@chorux/storage";
import {
  acquireBrowserSpaceHandle,
  BrowserComputerAdapter,
  BrowserTool,
  closeBrowsers,
  FileStateTracker,
  PermissionGate,
  PersistentShell,
  BackgroundProcesses,
  saveVerifiedCanvasArtifact,
  screenshotBrowser,
  type ToolContext,
} from "../src";
import { getFrontmostAppSignature } from "../../../bench/computer-use/common";
import { startCrmStand, type CrmStandHandle } from "../../../bench/computer-use/crm-server";
import { verifyCrmTrial } from "../../../bench/computer-use/verifier";

const hasChrome = Boolean(await screenshotBrowser());

describe("Real Chromium Stage 1 verified browser execution", () => {
  let stand: CrmStandHandle;

  beforeAll(() => {
    stand = startCrmStand({ seed: 4242, honorIdempotencyKey: true });
  });

  afterAll(async () => {
    await closeBrowsers();
    stand.stop();
  });

  test.skipIf(!hasChrome)("Stage 1 end-to-end: background CRM edit (3 fields), independent verifier, Canvas artifact, zero focus steal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "chorux-s1-e2e-"));
    const db = new Storage(":memory:");
    const journal = new ComputerJournal(db);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });
    const sess = db.createSession({ cwd, title: "Stage 1 CRM" });
    const events: unknown[] = [];

    try {
      const frontBefore = getFrontmostAppSignature();
      stand.reset(4242);
      const handle = await acquireBrowserSpaceHandle({
        sessionId: sess.id,
        cwd,
        space: "crm_space",
        signal: AbortSignal.timeout(20_000),
      });
      await handle.openUrl(`${stand.baseUrl}/crm?record=REC-101&fields=3&delayMs=40`, AbortSignal.timeout(10_000));

      const adapter = new BrowserComputerAdapter(handle);
      const exec = new VerifiedPlanExecutor({
        journal,
        flags,
        arbiter: new ResourceLeaseArbiter(),
        approvals: new ApprovalRegistry(),
        adapters: new Map([[adapter.name, adapter]]),
      });

      const expected = { f1: "Acme-104", f2: "1200.00", f3: "Reconciled" };
      const intents: Intent[] = [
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
          stepId: "search_click",
          dependsOn: ["search_fill"],
          verb: "press",
          resourceKey: "crm:load",
          accountId: "acct_work",
          argsRef: "load",
          preconditions: [],
          postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 1 }],
          budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
        },
        {
          stepId: "fill_f1",
          dependsOn: ["search_click"],
          verb: "set",
          resourceKey: "crm:REC-104:f1",
          accountId: "acct_work",
          argsRef: "f1",
          preconditions: [],
          postconditions: [{ kind: "fieldEquals", target: "#f1", expected: expected.f1, recordId: "REC-104" }],
          budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
        },
        {
          stepId: "fill_f2",
          dependsOn: ["fill_f1"],
          verb: "set",
          resourceKey: "crm:REC-104:f2",
          accountId: "acct_work",
          argsRef: "f2",
          preconditions: [],
          postconditions: [{ kind: "fieldEquals", target: "#f2", expected: expected.f2, recordId: "REC-104" }],
          budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
        },
        {
          stepId: "fill_f3",
          dependsOn: ["fill_f2"],
          verb: "set",
          resourceKey: "crm:REC-104:f3",
          accountId: "acct_work",
          argsRef: "f3",
          preconditions: [],
          postconditions: [{ kind: "fieldEquals", target: "#f3", expected: expected.f3, recordId: "REC-104" }],
          budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
        },
        {
          stepId: "save_rec",
          dependsOn: ["fill_f3"],
          verb: "press",
          resourceKey: "crm:REC-104:save",
          accountId: "acct_work",
          argsRef: "save",
          preconditions: [{ kind: "uniqueMatch", role: "button", label: "Save Record", recordId: "REC-104" }],
          postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 2 }],
          budget: { timeoutMs: 5_000, maxRetries: 0, maxSteps: 10 },
        },
      ];

      const res = await exec.execute(
        {
          workspaceId: cwd,
          sessionId: sess.id,
          workId: "work_s1_e2e",
          actorId: "tester",
          epoch: 1,
          grantsVersion: 1,
          focusMode: "background",
          deadline: Date.now() + 20_000,
        },
        intents,
        {
          objective: "Open CRM, find REC-104, fill 3 fields, save, export to Canvas",
          adapterName: adapter.name,
          resolveStep: (intent) => {
            if (intent.stepId === "search_fill") {
              return { targetRef: "#search-id", slots: { value: "REC-104" }, scope: { resourceKey: intent.resourceKey, accountId: "acct_work" } };
            }
            if (intent.stepId === "search_click") {
              return { targetRef: "#load-btn", slots: {}, scope: { resourceKey: intent.resourceKey, accountId: "acct_work" } };
            }
            if (intent.stepId === "save_rec") {
              return { targetRef: "#save-btn", slots: {}, scope: { resourceKey: intent.resourceKey, accountId: "acct_work", recordId: "REC-104" } };
            }
            return {
              targetRef: `#${intent.argsRef}`,
              slots: { value: expected[intent.argsRef as keyof typeof expected] },
              scope: { resourceKey: intent.resourceKey, accountId: "acct_work", recordId: "REC-104" },
            };
          },
        },
      );

      expect(res.outcome).toBe("verified");

      const artifact = await saveVerifiedCanvasArtifact({
        artifactId: "crm-rec-104",
        version: 1,
        path: join(cwd, "rec-104.html"),
        content: `<h1>REC-104</h1><p>${JSON.stringify(expected)}</p>`,
        author: "tester",
        workId: "work_s1_e2e",
        sessionId: sess.id,
        journal,
        emit: (ev) => events.push(ev),
      });
      expect(artifact.verifiedByReadback).toBe(true);
      expect(events.some((e) => (e as { type?: string }).type === "preview.file")).toBe(true);

      const verified = await verifyCrmTrial({
        baseUrl: stand.baseUrl,
        verifierToken: stand.verifierToken,
        expectedAccountId: "acct_work",
        expectedRecordId: "REC-104",
        expectedFields: expected,
        expectedMinVersion: 2,
        artifactPath: artifact.path,
        expectedArtifactSha256: artifact.sha256,
      });
      expect(verified.ok).toBe(true);

      const frontAfter = getFrontmostAppSignature();
      if (frontBefore && frontAfter) {
        expect(frontAfter).toBe(frontBefore);
      }
    } finally {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(!hasChrome)("Real Chromium F01, F06, stale generation, and delta baseline preservation", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "chorux-s1-faults-"));
    const db = new Storage(":memory:");
    const journal = new ComputerJournal(db);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });
    const sess = db.createSession({ cwd, title: "Faults" });

    try {
      const ctx: ToolContext = {
        sessionId: sess.id,
        cwd,
        storage: db,
        emit: () => {},
        signal: AbortSignal.timeout(30_000),
        permissions: new PermissionGate("yolo"),
        planMode: { active: false },
        fileState: new FileStateTracker(db, sess.id),
        shell: new PersistentShell(cwd),
        background: new BackgroundProcesses(tmpdir()),
        tmpDir: tmpdir(),
      };

      // 1. Verify explicit snapshot(delta:true) baseline is NOT corrupted by internal observe/verify
      await BrowserTool.execute({ action: "open", url: `${stand.baseUrl}/crm?record=REC-104&fields=2`, browser: "f_space" }, ctx);
      const snap1 = JSON.parse((await BrowserTool.execute({ action: "snapshot", compact: true, browser: "f_space" }, ctx)).content) as { mode: string };
      expect(snap1.mode).toBe("full");

      const handle = await acquireBrowserSpaceHandle({
        sessionId: sess.id,
        cwd,
        space: "f_space",
        signal: AbortSignal.timeout(15_000),
      });
      const adapter = new BrowserComputerAdapter(handle);
      const obs = await adapter.observe({ resourceKey: "crm", accountId: "acct_work", recordId: "REC-104" }, AbortSignal.timeout(5_000));
      expect(obs.generation).toBeGreaterThanOrEqual(1);

      const snapDelta = JSON.parse((await BrowserTool.execute({ action: "snapshot", compact: true, delta: true, browser: "f_space" }, ctx)).content) as { mode: string };
      expect(snapDelta.mode).toBe("unchanged");

      // 2. Real Chromium F01: swap record between field 1 and field 2 -> stops batch with 0 server writes
      stand.reset(555);
      await handle.openUrl(`${stand.baseUrl}/crm?record=REC-104&fields=3&faultF01After=1`, AbortSignal.timeout(10_000));
      const exec = new VerifiedPlanExecutor({
        journal,
        flags,
        arbiter: new ResourceLeaseArbiter(),
        approvals: new ApprovalRegistry(),
        adapters: new Map([[adapter.name, adapter]]),
      });
      const f01 = await exec.execute(
        {
          workspaceId: cwd,
          sessionId: sess.id,
          workId: "work_real_f01",
          actorId: "tester",
          epoch: 1,
          grantsVersion: 1,
          focusMode: "background",
          deadline: Date.now() + 15_000,
        },
        [
          {
            stepId: "s1",
            dependsOn: [],
            verb: "set",
            resourceKey: "crm:REC-104:f1",
            accountId: "acct_work",
            argsRef: "f1",
            preconditions: [],
            postconditions: [],
            budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
          },
          {
            stepId: "s2",
            dependsOn: ["s1"],
            verb: "set",
            resourceKey: "crm:REC-104:f2",
            accountId: "acct_work",
            argsRef: "f2",
            preconditions: [],
            postconditions: [],
            budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
          },
        ],
        {
          adapterName: adapter.name,
          resolveStep: (i) => ({
            targetRef: `#${i.argsRef}`,
            slots: { value: "X" },
            scope: { resourceKey: i.resourceKey, accountId: "acct_work", recordId: "REC-104" },
          }),
        },
      );
      expect(f01.outcome).toBe("failed");
      expect(stand.getState().writeLog.length).toBe(0);

      // 3. Real Chromium F06: dropped custom observer event still verifies via readback of data-record-version
      stand.reset(777);
      await handle.openUrl(`${stand.baseUrl}/crm?record=REC-104&fields=2&delayMs=40&faultF06=1`, AbortSignal.timeout(10_000));
      const f06 = await exec.execute(
        {
          workspaceId: cwd,
          sessionId: sess.id,
          workId: "work_real_f06",
          actorId: "tester",
          epoch: 1,
          grantsVersion: 1,
          focusMode: "background",
          deadline: Date.now() + 15_000,
        },
        [
          {
            stepId: "set1",
            dependsOn: [],
            verb: "set",
            resourceKey: "crm:REC-104:f1",
            accountId: "acct_work",
            argsRef: "f1",
            preconditions: [],
            postconditions: [{ kind: "fieldEquals", target: "#f1", expected: "readback-ok", recordId: "REC-104" }],
            budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
          },
          {
            stepId: "save1",
            dependsOn: ["set1"],
            verb: "press",
            resourceKey: "crm:REC-104:save",
            accountId: "acct_work",
            argsRef: "save",
            preconditions: [],
            postconditions: [{ kind: "objectVersionIs", objectId: "REC-104", expectedVersion: 2 }],
            budget: { timeoutMs: 4_000, maxRetries: 0, maxSteps: 5 },
          },
        ],
        {
          adapterName: adapter.name,
          resolveStep: (i) => ({
            targetRef: i.stepId === "save1" ? "#save-btn" : "#f1",
            slots: i.stepId === "save1" ? {} : { value: "readback-ok" },
            scope: { resourceKey: i.resourceKey, accountId: "acct_work", recordId: "REC-104" },
          }),
        },
      );
      expect(f06.outcome).toBe("verified");
    } finally {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("100-cycle open, cancel, and close stress test leaves zero active locks", async () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const flags = new FeatureFlagController({ workMode: true, verifiedBatch: true });
    const arbiter = new ResourceLeaseArbiter();

    const stubAdapter: ComputerAdapter = {
      name: "stress-stub",
      layer: "L1",
      async observe(): Promise<Observation> {
        return {
          observationId: "o", surfaceId: "s", generation: 1, revision: 1, capturedAt: Date.now(),
          accountId: "acct_work", refs: [], changed: [], removed: [], truncated: false,
        };
      },
      async perform(): Promise<AdapterPerformResult> {
        return { dispatched: true, outcome: "verified", evidenceRefs: [] };
      },
      async verify(): Promise<AdapterVerifyResult> {
        return { ok: true, results: [], evidenceRefs: [] };
      },
    };

    const exec = new VerifiedPlanExecutor({
      journal,
      flags,
      arbiter,
      approvals: new ApprovalRegistry(),
      adapters: new Map([["stress-stub", stubAdapter]]),
    });

    for (let i = 0; i < 100; i++) {
      const fence = new EpochFence(1);
      if (i % 2 === 0) fence.cancel("stress_cancel");
      await exec.execute(
        {
          workspaceId: "/tmp/stress",
          sessionId: "sess_stress",
          workId: `work_stress_${i}`,
          actorId: "stress",
          epoch: 1,
          grantsVersion: 1,
          focusMode: "background",
          deadline: Date.now() + 5_000,
        },
        [{
          stepId: "s1",
          dependsOn: [],
          verb: "set",
          resourceKey: "crm:REC-104:f1",
          accountId: "acct_work",
          argsRef: "f1",
          preconditions: [],
          postconditions: [],
          budget: { timeoutMs: 2_000, maxRetries: 0, maxSteps: 5 },
        }],
        {
          adapterName: "stress-stub",
          fence,
          resolveStep: (intent) => ({ targetRef: "#f1", slots: { value: String(i) }, scope: { resourceKey: intent.resourceKey } }),
        },
      );
    }

    expect(arbiter.activeLockCount()).toBe(0);
    expect(flags.inFlightCount()).toBe(0);
    storage.close();
  });
});
