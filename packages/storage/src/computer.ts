import {
  now,
  redactValue,
  workCompleted,
  type Receipt,
  type ReceiptOutcome,
  type RunContext,
  type WorkEvidence,
  type WorkKind,
  type WorkRun,
  type WorkState,
} from "@chorux/core";
import type { Storage } from "./index";
import { readWork } from "./work";

export type ComputerRunState = WorkState;
export type ComputerNodeStatus = "pending" | "running" | "verified" | "failed" | "cancelled" | "blocked";
export type ComputerEffectState =
  | "prepared"
  | "dispatching"
  | "verified"
  | "failed_before_dispatch"
  | "ambiguous"
  | "unknown_after_dispatch"
  | "denied"
  | "cancelled";

export interface ComputerRunRecord {
  workId: string;
  sessionId: string;
  epoch: number;
  revision: number;
  state: ComputerRunState;
  context: RunContext;
  createdAt: number;
  updatedAt: number;
}

export interface ComputerNodeRecord {
  workId: string;
  stepId: string;
  inputDigest: string;
  status: ComputerNodeStatus;
  outputRef?: string | null;
  updatedAt: number;
}

export interface ComputerEffectRecord {
  operationId: string;
  workId: string;
  stepId: string;
  logicalKey: string;
  intentDigest: string;
  state: ComputerEffectState;
  receipt?: Receipt | null;
  accountId?: string | null;
  idempotencyKey?: string | null;
  updatedAt: number;
}

export interface ComputerEventRecord {
  workId: string;
  seq: number;
  kind: string;
  safePayload: Record<string, unknown>;
  at: number;
}

export interface ComputerArtifactRecord {
  id: string;
  version: number;
  baseVersion?: number | null;
  digest: string;
  location: string;
  author: string;
  createdAt: number;
}

const SAFE_EVENT_KEYS = new Set([
  "workId",
  "sessionId",
  "stepId",
  "operationId",
  "logicalKey",
  "intentDigest",
  "epoch",
  "revision",
  "state",
  "status",
  "outcome",
  "adapter",
  "accountId",
  "reason",
  "version",
  "baseVersion",
  "digest",
  "location",
  "author",
  "artifactId",
  "outputRef",
  "idempotencyKey",
  "elapsedMs",
  "safeError",
  "recovery",
  "observedVersion",
  "evidenceCount",
]);

function sanitizeEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!SAFE_EVENT_KEYS.has(k) || v === undefined) continue;
    out[k] = redactValue(v);
  }
  return out;
}

function sanitizeReceipt(receipt: Receipt): Receipt {
  const safeError = receipt.safeError ? String(redactValue(receipt.safeError)) : undefined;
  const recovery = receipt.recovery ? String(redactValue(receipt.recovery)) : undefined;
  return {
    ...receipt,
    ...(safeError !== undefined ? { safeError } : {}),
    ...(recovery !== undefined ? { recovery } : {}),
    evidenceRefs: receipt.evidenceRefs.map((ref) => ({
      ...ref,
      ...(ref.safeLink ? { safeLink: String(redactValue(ref.safeLink)) } : {}),
    })),
  };
}

export class ComputerJournal {
  constructor(private readonly storage: Storage) {}

  private appendEventTx(workId: string, kind: string, payload: Record<string, unknown>): number {
    const row = this.storage.db.query<{ nextSeq: number }, [string]>(
      `SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM events WHERE work_id = ?`,
    ).get(workId);
    const seq = Number(row?.nextSeq ?? 1);
    const safePayload = JSON.stringify(sanitizeEventPayload(payload));
    this.storage.db.query(
      `INSERT INTO events(work_id, seq, kind, safe_payload, at) VALUES (?, ?, ?, ?, ?)`,
    ).run(workId, seq, kind, safePayload, now());
    return seq;
  }

  private projectWorkRunTx(
    ctx: RunContext,
    state: WorkState,
    revision: number,
    options: { objective?: string; kind?: WorkKind; detail?: string; evidence?: WorkEvidence; file?: string } = {},
  ): void {
    const key = "work:" + ctx.sessionId;
    const existing = readWork(this.storage, ctx.sessionId);
    const t = now();
    if (!existing || existing.id !== ctx.workId) {
      if (existing && (existing.steps.length || existing.evidence.length || !workCompleted(existing.state))) {
        this.storage.setKV("work-history:" + existing.id, existing);
      }
      const initial: WorkRun = {
        id: ctx.workId,
        sessionId: ctx.sessionId,
        kind: options.kind ?? "office",
        objective: (options.objective ?? `Computer run ${ctx.workId}`).slice(0, 8000),
        state,
        startedAt: t,
        updatedAt: t,
        revision,
        steps: [],
        evidence: options.evidence ? [options.evidence] : [],
        files: options.file ? [options.file] : [],
        ...(options.detail ? { detail: options.detail } : {}),
      };
      this.storage.setKV(key, initial);
      return;
    }
    const evidence = options.evidence
      ? [...existing.evidence, options.evidence]
      : existing.evidence;
    const files = options.file && !existing.files.includes(options.file)
      ? [...existing.files, options.file]
      : existing.files;
    const next: WorkRun = {
      ...existing,
      state,
      revision,
      updatedAt: t,
      evidence,
      files,
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
    };
    this.storage.setKV(key, next);
  }

  createRun(
    ctx: RunContext,
    options: { initialState?: ComputerRunState; objective?: string; kind?: WorkKind } = {},
  ): ComputerRunRecord {
    const state = options.initialState ?? "running";
    const t = now();
    const safeCtx = redactValue(ctx) as RunContext;
    this.storage.db.transaction(() => {
      this.storage.db.query(
        `INSERT INTO runs(work_id, session_id, epoch, revision, state, context_json, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
      ).run(ctx.workId, ctx.sessionId, ctx.epoch, state, JSON.stringify(safeCtx), t, t);
      this.appendEventTx(ctx.workId, "run.created", {
        workId: ctx.workId,
        sessionId: ctx.sessionId,
        epoch: ctx.epoch,
        revision: 0,
        state,
      });
      this.projectWorkRunTx(ctx, state, 0, {
        objective: options.objective,
        kind: options.kind ?? "office",
      });
    })();
    return this.getRun(ctx.workId)!;
  }

  getRun(workId: string): ComputerRunRecord | null {
    const row = this.storage.db.query<{
      work_id: string;
      session_id: string;
      epoch: number;
      revision: number;
      state: ComputerRunState;
      context_json: string;
      created_at: number;
      updated_at: number;
    }, [string]>(
      `SELECT work_id, session_id, epoch, revision, state, context_json, created_at, updated_at FROM runs WHERE work_id = ?`,
    ).get(workId);
    if (!row) return null;
    return {
      workId: row.work_id,
      sessionId: row.session_id,
      epoch: row.epoch,
      revision: row.revision,
      state: row.state,
      context: JSON.parse(row.context_json) as RunContext,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertNode(
    workId: string,
    stepId: string,
    inputDigest: string,
    status: ComputerNodeStatus,
    outputRef?: string,
  ): ComputerNodeRecord {
    const t = now();
    this.storage.db.transaction(() => {
      this.storage.db.query(
        `INSERT INTO nodes(work_id, step_id, input_digest, status, output_ref, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(work_id, step_id) DO UPDATE SET
           input_digest = excluded.input_digest,
           status = excluded.status,
           output_ref = COALESCE(excluded.output_ref, nodes.output_ref),
           updated_at = excluded.updated_at`,
      ).run(workId, stepId, inputDigest, status, outputRef ?? null, t);
      this.appendEventTx(workId, "node.updated", {
        workId,
        stepId,
        status,
        ...(outputRef ? { outputRef } : {}),
      });
    })();
    return this.getNodes(workId).find((n) => n.stepId === stepId)!;
  }

  getNodes(workId: string): ComputerNodeRecord[] {
    const rows = this.storage.db.query<{
      work_id: string;
      step_id: string;
      input_digest: string;
      status: ComputerNodeStatus;
      output_ref: string | null;
      updated_at: number;
    }, [string]>(
      `SELECT work_id, step_id, input_digest, status, output_ref, updated_at FROM nodes WHERE work_id = ? ORDER BY rowid`,
    ).all(workId);
    return rows.map((r) => ({
      workId: r.work_id,
      stepId: r.step_id,
      inputDigest: r.input_digest,
      status: r.status,
      outputRef: r.output_ref,
      updatedAt: r.updated_at,
    }));
  }

  hasUnknownEffect(workId: string, logicalKey: string): boolean {
    const row = this.storage.db.query<{ hit: number }, [string, string]>(
      `SELECT 1 AS hit FROM effects WHERE work_id = ? AND logical_key = ? AND state = 'unknown_after_dispatch' LIMIT 1`,
    ).get(workId, logicalKey);
    return Boolean(row?.hit);
  }

  findEffectByOperationId(operationId: string): ComputerEffectRecord | null {
    const row = this.storage.db.query<{
      operation_id: string;
      work_id: string;
      step_id: string;
      logical_key: string;
      intent_digest: string;
      state: ComputerEffectState;
      receipt_ref: string | null;
      account_id: string | null;
      idempotency_key: string | null;
      updated_at: number;
    }, [string]>(
      `SELECT operation_id, work_id, step_id, logical_key, intent_digest, state, receipt_ref, account_id, idempotency_key, updated_at
       FROM effects WHERE operation_id = ?`,
    ).get(operationId);
    if (!row) return null;
    return {
      operationId: row.operation_id,
      workId: row.work_id,
      stepId: row.step_id,
      logicalKey: row.logical_key,
      intentDigest: row.intent_digest,
      state: row.state,
      receipt: row.receipt_ref ? (JSON.parse(row.receipt_ref) as Receipt) : null,
      accountId: row.account_id,
      idempotencyKey: row.idempotency_key,
      updatedAt: row.updated_at,
    };
  }

  getEffects(workId: string): ComputerEffectRecord[] {
    const rows = this.storage.db.query<{
      operation_id: string;
      work_id: string;
      step_id: string;
      logical_key: string;
      intent_digest: string;
      state: ComputerEffectState;
      receipt_ref: string | null;
      account_id: string | null;
      idempotency_key: string | null;
      updated_at: number;
    }, [string]>(
      `SELECT operation_id, work_id, step_id, logical_key, intent_digest, state, receipt_ref, account_id, idempotency_key, updated_at
       FROM effects WHERE work_id = ? ORDER BY rowid`,
    ).all(workId);
    return rows.map((row) => ({
      operationId: row.operation_id,
      workId: row.work_id,
      stepId: row.step_id,
      logicalKey: row.logical_key,
      intentDigest: row.intent_digest,
      state: row.state,
      receipt: row.receipt_ref ? (JSON.parse(row.receipt_ref) as Receipt) : null,
      accountId: row.account_id,
      idempotencyKey: row.idempotency_key,
      updatedAt: row.updated_at,
    }));
  }

  prepareEffect(params: {
    operationId: string;
    workId: string;
    stepId: string;
    logicalKey: string;
    intentDigest: string;
    expectedEpoch: number;
    accountId: string;
    idempotencyKey?: string;
  }): { ok: true; effect: ComputerEffectRecord } | { ok: false; reason: "run_not_found" | "epoch_mismatch" | "run_not_running" | "unknown_after_dispatch" | "active_effect_exists" } {
    let rejection: "run_not_found" | "epoch_mismatch" | "run_not_running" | "unknown_after_dispatch" | "active_effect_exists" | null = null;
    this.storage.db.transaction(() => {
      const run = this.storage.db.query<{ epoch: number; state: string }, [string]>(
        `SELECT epoch, state FROM runs WHERE work_id = ?`,
      ).get(params.workId);
      if (!run) {
        rejection = "run_not_found";
        return;
      }
      if (run.epoch !== params.expectedEpoch) {
        rejection = "epoch_mismatch";
        return;
      }
      if (run.state !== "running") {
        rejection = "run_not_running";
        return;
      }
      const unknown = this.storage.db.query<{ hit: number }, [string, string]>(
        `SELECT 1 AS hit FROM effects WHERE work_id = ? AND logical_key = ? AND state = 'unknown_after_dispatch' LIMIT 1`,
      ).get(params.workId, params.logicalKey);
      if (unknown?.hit) {
        rejection = "unknown_after_dispatch";
        return;
      }
      const active = this.storage.db.query<{ hit: number }, [string, string]>(
        `SELECT 1 AS hit FROM effects WHERE work_id = ? AND logical_key = ? AND state IN ('prepared', 'dispatching') LIMIT 1`,
      ).get(params.workId, params.logicalKey);
      if (active?.hit) {
        rejection = "active_effect_exists";
        return;
      }
      this.storage.db.query(
        `INSERT INTO effects(operation_id, work_id, step_id, logical_key, intent_digest, state, receipt_ref, account_id, idempotency_key, updated_at)
         VALUES (?, ?, ?, ?, ?, 'prepared', NULL, ?, ?, ?)`,
      ).run(
        params.operationId,
        params.workId,
        params.stepId,
        params.logicalKey,
        params.intentDigest,
        params.accountId,
        params.idempotencyKey ?? null,
        now(),
      );
      this.appendEventTx(params.workId, "effect.prepared", {
        workId: params.workId,
        stepId: params.stepId,
        operationId: params.operationId,
        logicalKey: params.logicalKey,
        intentDigest: params.intentDigest,
        epoch: params.expectedEpoch,
        accountId: params.accountId,
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    })();
    if (rejection) return { ok: false, reason: rejection };
    return { ok: true, effect: this.findEffectByOperationId(params.operationId)! };
  }

  markDispatching(
    operationId: string,
    expectedEpoch: number,
  ): { ok: true } | { ok: false; reason: "effect_not_found" | "epoch_mismatch" | "run_not_running" | "invalid_state" } {
    let rejection: "effect_not_found" | "epoch_mismatch" | "run_not_running" | "invalid_state" | null = null;
    this.storage.db.transaction(() => {
      const eff = this.storage.db.query<{ work_id: string; step_id: string; state: string }, [string]>(
        `SELECT work_id, step_id, state FROM effects WHERE operation_id = ?`,
      ).get(operationId);
      if (!eff) {
        rejection = "effect_not_found";
        return;
      }
      if (eff.state !== "prepared") {
        rejection = "invalid_state";
        return;
      }
      const run = this.storage.db.query<{ epoch: number; state: string }, [string]>(
        `SELECT epoch, state FROM runs WHERE work_id = ?`,
      ).get(eff.work_id);
      if (!run || run.epoch !== expectedEpoch) {
        rejection = "epoch_mismatch";
        return;
      }
      if (run.state !== "running") {
        rejection = "run_not_running";
        return;
      }
      const res = this.storage.db.query(
        `UPDATE effects SET state = 'dispatching', updated_at = ? WHERE operation_id = ? AND state = 'prepared'`,
      ).run(now(), operationId);
      if (res.changes !== 1) {
        rejection = "invalid_state";
        return;
      }
      this.appendEventTx(eff.work_id, "effect.dispatching", {
        workId: eff.work_id,
        stepId: eff.step_id,
        operationId,
        epoch: expectedEpoch,
      });
    })();
    return rejection ? { ok: false, reason: rejection } : { ok: true };
  }

  completeEffect(
    operationId: string,
    outcome: ReceiptOutcome,
    receipt: Receipt,
    options: { bumpRevision?: boolean; evidence?: WorkEvidence } = {},
  ): ComputerEffectRecord | null {
    const safeReceipt = sanitizeReceipt(receipt);
    this.storage.db.transaction(() => {
      const eff = this.storage.db.query<{ work_id: string; step_id: string }, [string]>(
        `SELECT work_id, step_id FROM effects WHERE operation_id = ?`,
      ).get(operationId);
      if (!eff) return;
      const t = now();
      this.storage.db.query(
        `UPDATE effects SET state = ?, receipt_ref = ?, updated_at = ? WHERE operation_id = ?`,
      ).run(outcome, JSON.stringify(safeReceipt), t, operationId);
      const run = this.getRun(eff.work_id);
      if (run) {
        const nextRevision = outcome === "verified" && options.bumpRevision !== false
          ? run.revision + 1
          : run.revision;
        if (nextRevision !== run.revision) {
          this.storage.db.query(`UPDATE runs SET revision = ?, updated_at = ? WHERE work_id = ?`)
            .run(nextRevision, t, eff.work_id);
        }
        this.projectWorkRunTx(run.context, run.state, nextRevision, {
          ...(options.evidence ? { evidence: options.evidence } : {}),
        });
      }
      this.appendEventTx(eff.work_id, `effect.${outcome}`, {
        workId: eff.work_id,
        stepId: eff.step_id,
        operationId,
        outcome,
        adapter: safeReceipt.adapter,
        elapsedMs: Math.round(safeReceipt.elapsedMs),
        evidenceCount: safeReceipt.evidenceRefs.length,
        ...(safeReceipt.observedVersion !== undefined ? { observedVersion: safeReceipt.observedVersion } : {}),
        ...(safeReceipt.safeError ? { safeError: safeReceipt.safeError } : {}),
        ...(safeReceipt.recovery ? { recovery: safeReceipt.recovery } : {}),
      });
    })();
    return this.findEffectByOperationId(operationId);
  }

  setRunState(workId: string, state: ComputerRunState, detail?: string): ComputerRunRecord | null {
    const t = now();
    this.storage.db.transaction(() => {
      const run = this.getRun(workId);
      if (!run) return;
      this.storage.db.query(`UPDATE runs SET state = ?, updated_at = ? WHERE work_id = ?`).run(state, t, workId);
      this.appendEventTx(workId, "run.state", {
        workId,
        state,
        revision: run.revision,
        epoch: run.epoch,
        ...(detail ? { reason: detail } : {}),
      });
      this.projectWorkRunTx(run.context, state, run.revision, { detail });
    })();
    return this.getRun(workId);
  }

  cancelRun(workId: string, reason: string): ComputerRunRecord | null {
    const t = now();
    this.storage.db.transaction(() => {
      const run = this.getRun(workId);
      if (!run) return;
      const nextEpoch = run.epoch + 1;
      const nextCtx: RunContext = { ...run.context, epoch: nextEpoch };
      this.storage.db.query(
        `UPDATE runs SET epoch = ?, state = 'stopped', context_json = ?, updated_at = ? WHERE work_id = ?`,
      ).run(nextEpoch, JSON.stringify(redactValue(nextCtx)), t, workId);
      this.storage.db.query(
        `UPDATE effects SET state = 'cancelled', updated_at = ? WHERE work_id = ? AND state = 'prepared'`,
      ).run(t, workId);
      this.storage.db.query(
        `UPDATE nodes SET status = 'cancelled', updated_at = ? WHERE work_id = ? AND status IN ('pending', 'running')`,
      ).run(t, workId);
      this.appendEventTx(workId, "run.cancelled", {
        workId,
        epoch: nextEpoch,
        state: "stopped",
        reason,
      });
      this.projectWorkRunTx(nextCtx, "stopped", run.revision, { detail: String(redactValue(reason)) });
    })();
    return this.getRun(workId);
  }

  recoverAfterRestart(workId?: string): ComputerEffectRecord[] {
    const query = workId
      ? this.storage.db.query<{ operation_id: string; work_id: string; step_id: string; account_id: string | null }, [string]>(
          `SELECT operation_id, work_id, step_id, account_id FROM effects WHERE work_id = ? AND state = 'dispatching'`,
        ).all(workId)
      : this.storage.db.query<{ operation_id: string; work_id: string; step_id: string; account_id: string | null }, []>(
          `SELECT operation_id, work_id, step_id, account_id FROM effects WHERE state = 'dispatching'`,
        ).all();
    const updated: ComputerEffectRecord[] = [];
    this.storage.db.transaction(() => {
      const t = now();
      for (const row of query) {
        const receipt: Receipt = {
          operationId: row.operation_id,
          outcome: "unknown_after_dispatch",
          adapter: "recovery",
          evidenceRefs: [],
          elapsedMs: 0,
          safeError: "Interrupted while dispatching",
          recovery: "Возможно, уже отправлено — проверьте источник перед повтором",
        };
        this.storage.db.query(
          `UPDATE effects SET state = 'unknown_after_dispatch', receipt_ref = ?, updated_at = ? WHERE operation_id = ? AND state = 'dispatching'`,
        ).run(JSON.stringify(receipt), t, row.operation_id);
        this.appendEventTx(row.work_id, "effect.unknown_after_dispatch", {
          workId: row.work_id,
          stepId: row.step_id,
          operationId: row.operation_id,
          outcome: "unknown_after_dispatch",
          recovery: receipt.recovery,
        });
      }
    })();
    for (const row of query) {
      const rec = this.findEffectByOperationId(row.operation_id);
      if (rec) updated.push(rec);
    }
    return updated;
  }

  listEvents(workId: string, afterSeq = 0): ComputerEventRecord[] {
    const rows = this.storage.db.query<{
      work_id: string;
      seq: number;
      kind: string;
      safe_payload: string;
      at: number;
    }, [string, number]>(
      `SELECT work_id, seq, kind, safe_payload, at FROM events WHERE work_id = ? AND seq > ? ORDER BY seq ASC`,
    ).all(workId, afterSeq);
    return rows.map((r) => ({
      workId: r.work_id,
      seq: r.seq,
      kind: r.kind,
      safePayload: JSON.parse(r.safe_payload) as Record<string, unknown>,
      at: r.at,
    }));
  }

  saveArtifact(params: {
    id: string;
    version: number;
    baseVersion?: number | null;
    digest: string;
    location: string;
    author: string;
    workId?: string;
    sessionId?: string;
  }): ComputerArtifactRecord {
    const t = now();
    const safeLocation = String(redactValue(params.location));
    this.storage.db.transaction(() => {
      this.storage.db.query(
        `INSERT INTO artifacts(id, version, base_version, digest, location, author, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(params.id, params.version, params.baseVersion ?? null, params.digest, safeLocation, params.author, t);
      if (params.workId) {
        this.appendEventTx(params.workId, "artifact.saved", {
          workId: params.workId,
          artifactId: params.id,
          version: params.version,
          ...(params.baseVersion !== undefined && params.baseVersion !== null ? { baseVersion: params.baseVersion } : {}),
          digest: params.digest,
          location: safeLocation,
          author: params.author,
        });
        const run = this.getRun(params.workId);
        if (run) {
          this.projectWorkRunTx(run.context, run.state, run.revision, { file: safeLocation });
        }
      }
    })();
    return this.getArtifact(params.id, params.version)!;
  }

  getArtifact(artifactId: string, version?: number): ComputerArtifactRecord | null {
    const row = version !== undefined
      ? this.storage.db.query<{
          id: string;
          version: number;
          base_version: number | null;
          digest: string;
          location: string;
          author: string;
          created_at: number;
        }, [string, number]>(
          `SELECT id, version, base_version, digest, location, author, created_at FROM artifacts WHERE id = ? AND version = ?`,
        ).get(artifactId, version)
      : this.storage.db.query<{
          id: string;
          version: number;
          base_version: number | null;
          digest: string;
          location: string;
          author: string;
          created_at: number;
        }, [string]>(
          `SELECT id, version, base_version, digest, location, author, created_at FROM artifacts WHERE id = ? ORDER BY version DESC LIMIT 1`,
        ).get(artifactId);
    if (!row) return null;
    return {
      id: row.id,
      version: row.version,
      baseVersion: row.base_version,
      digest: row.digest,
      location: row.location,
      author: row.author,
      createdAt: row.created_at,
    };
  }
}
