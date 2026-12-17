import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSecretValue, type Receipt, type RunContext } from "@chorux/core";
import { ComputerJournal, readWork, Storage } from "../src";

function sampleCtx(overrides: Partial<RunContext> = {}): RunContext {
  return {
    workspaceId: "/tmp/ws",
    sessionId: "sess_1",
    workId: "work_1",
    actorId: "user_1",
    epoch: 1,
    grantsVersion: 1,
    focusMode: "background",
    deadline: Date.now() + 60_000,
    ...overrides,
  };
}

describe("ComputerJournal SQLite migrations, transactions, and recovery", () => {
  test("migrates an old SQLite database cleanly without losing data", () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-old-db-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const legacy = new Database(dbPath, { create: true });
      legacy.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          effort TEXT NOT NULL DEFAULT 'auto', model TEXT, meta TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO sessions(id, title, cwd, created_at, updated_at) VALUES ('old_sess', 'Legacy', '/tmp', 1, 1);
      `);
      legacy.close();

      // Re-open with Storage (runs idempotent migrations)
      const storage = new Storage(dbPath);
      expect(storage.getSession("old_sess")?.title).toBe("Legacy");
      const journal = new ComputerJournal(storage);
      journal.createRun(sampleCtx({ sessionId: "old_sess", workId: "work_mig" }));
      expect(journal.getRun("work_mig")?.epoch).toBe(1);
      storage.close();

      // Re-open again to verify repeated startup & rollback safety
      const reopened = new Storage(dbPath);
      const journal2 = new ComputerJournal(reopened);
      expect(journal2.getRun("work_mig")?.sessionId).toBe("old_sess");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces unique active effect per logical key, monotonic seq, and KV WorkRun projection", () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const ctx = sampleCtx();
    journal.createRun(ctx, { objective: "Update REC-104" });

    const kvWork = readWork(storage, ctx.sessionId);
    expect(kvWork?.id).toBe(ctx.workId);
    expect(kvWork?.kind).toBe("office");
    expect(kvWork?.state).toBe("running");

    const prep1 = journal.prepareEffect({
      operationId: "op_1",
      workId: ctx.workId,
      stepId: "step_1",
      logicalKey: "step_1:crm:acct_work",
      intentDigest: "dig_1",
      expectedEpoch: 1,
      accountId: "acct_work",
    });
    expect(prep1.ok).toBe(true);

    // Second active effect for same logical key must be rejected
    const prepDup = journal.prepareEffect({
      operationId: "op_2",
      workId: ctx.workId,
      stepId: "step_1",
      logicalKey: "step_1:crm:acct_work",
      intentDigest: "dig_1",
      expectedEpoch: 1,
      accountId: "acct_work",
    });
    expect(prepDup).toEqual({ ok: false, reason: "active_effect_exists" });

    expect(journal.markDispatching("op_1", 1)).toEqual({ ok: true });
    const receipt: Receipt = {
      operationId: "op_1",
      outcome: "verified",
      adapter: "browser",
      observedVersion: 2,
      evidenceRefs: [{ method: "dom", objectId: "REC-104", version: 2, capturedAt: Date.now() }],
      elapsedMs: 42,
    };
    journal.completeEffect("op_1", "verified", receipt);
    expect(journal.getRun(ctx.workId)?.revision).toBe(1);

    const events = journal.listEvents(ctx.workId);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    storage.close();
  });

  test("crash recovery marks dispatching effects unknown_after_dispatch and forbids auto-retry", () => {
    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const ctx = sampleCtx();
    journal.createRun(ctx);
    journal.prepareEffect({
      operationId: "op_crash",
      workId: ctx.workId,
      stepId: "send_mail",
      logicalKey: "send_mail:msg1:acct_work",
      intentDigest: "dig_mail",
      expectedEpoch: 1,
      accountId: "acct_work",
      idempotencyKey: "idemp_1",
    });
    journal.markDispatching("op_crash", 1);

    // Simulate process restart recovery
    const recovered = journal.recoverAfterRestart();
    expect(recovered.length).toBe(1);
    expect(recovered[0].state).toBe("unknown_after_dispatch");
    expect(journal.hasUnknownEffect(ctx.workId, "send_mail:msg1:acct_work")).toBe(true);

    // Preparing another effect for same logical key is blocked
    const retryPrep = journal.prepareEffect({
      operationId: "op_retry",
      workId: ctx.workId,
      stepId: "send_mail",
      logicalKey: "send_mail:msg1:acct_work",
      intentDigest: "dig_mail",
      expectedEpoch: 1,
      accountId: "acct_work",
    });
    expect(retryPrep).toEqual({ ok: false, reason: "unknown_after_dispatch" });
    storage.close();
  });

  test("cancelRun bumps epoch and cancels prepared effects while redacting secrets in events", () => {
    const secret = "sk-test-super-secret-value-987654321";
    registerSecretValue(secret);

    const storage = new Storage(":memory:");
    const journal = new ComputerJournal(storage);
    const ctx = sampleCtx();
    journal.createRun(ctx);
    journal.prepareEffect({
      operationId: "op_p",
      workId: ctx.workId,
      stepId: "step_p",
      logicalKey: "step_p:crm:acct_work",
      intentDigest: "dig",
      expectedEpoch: 1,
      accountId: "acct_work",
    });

    const cancelled = journal.cancelRun(ctx.workId, `Stopped with secret ${secret}`);
    expect(cancelled?.epoch).toBe(2);
    expect(cancelled?.state).toBe("stopped");
    expect(journal.findEffectByOperationId("op_p")?.state).toBe("cancelled");

    const events = journal.listEvents(ctx.workId);
    const rawEvents = JSON.stringify(events);
    expect(rawEvents).not.toContain(secret);
    storage.close();
  });
});
