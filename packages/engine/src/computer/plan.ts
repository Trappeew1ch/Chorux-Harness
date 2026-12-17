import {
  id,
  IntentSchema,
  MonotonicTracer,
  type Action,
  type AdapterObserveScope,
  type AdapterVerifyResult,
  type ComputerAdapter,
  type ComputerFeatureFlags,
  type FeatureFlagController,
  type Intent,
  type Observation,
  type Predicate,
  type Receipt,
  type RunContext,
  type StepTimingTrace,
} from "@chorux/core";
import type { ComputerJournal } from "@chorux/storage";
import { EpochCancelledError, EpochFence, ResourceLeaseArbiter, type ResourceLease } from "./fencing";
import { ApprovalRegistry, computeIntentDigest } from "./policy";

export interface PlanValidationLimits {
  maxSteps: number;
  maxDepth: number;
}

export const DEFAULT_PLAN_LIMITS: PlanValidationLimits = {
  maxSteps: 40,
  maxDepth: 25,
};

export interface ValidatedPlan {
  intents: Intent[];
  order: Intent[];
  depth: number;
}

export function validateIntentGraph(
  rawIntents: readonly Intent[],
  limits: PlanValidationLimits = DEFAULT_PLAN_LIMITS,
): ValidatedPlan {
  if (rawIntents.length === 0) {
    throw new Error("Intent plan cannot be empty.");
  }
  if (rawIntents.length > limits.maxSteps) {
    throw new Error(`Intent plan exceeds maxSteps (${rawIntents.length} > ${limits.maxSteps}).`);
  }

  const intents = rawIntents.map((item) => IntentSchema.parse(item));
  const byId = new Map<string, Intent>();
  for (const intent of intents) {
    if (byId.has(intent.stepId)) {
      throw new Error(`Duplicate stepId in plan: ${intent.stepId}`);
    }
    byId.set(intent.stepId, intent);
  }

  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  const depthMap = new Map<string, number>();

  for (const intent of intents) {
    inDegree.set(intent.stepId, intent.dependsOn.length);
    children.set(intent.stepId, []);
    depthMap.set(intent.stepId, 1);
  }

  for (const intent of intents) {
    for (const dep of intent.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`Step ${intent.stepId} depends on unknown step ${dep}.`);
      }
      children.get(dep)!.push(intent.stepId);
    }
  }

  const queue: string[] = [];
  for (const [stepId, deg] of inDegree) {
    if (deg === 0) queue.push(stepId);
  }

  const order: Intent[] = [];
  let maxDepth = 0;
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const currIntent = byId.get(curr)!;
    order.push(currIntent);
    const currDepth = depthMap.get(curr) ?? 1;
    if (currDepth > maxDepth) maxDepth = currDepth;
    for (const childId of children.get(curr) ?? []) {
      const nextDepth = Math.max(depthMap.get(childId) ?? 1, currDepth + 1);
      depthMap.set(childId, nextDepth);
      const nextDeg = (inDegree.get(childId) ?? 0) - 1;
      inDegree.set(childId, nextDeg);
      if (nextDeg === 0) queue.push(childId);
    }
  }

  if (order.length !== intents.length) {
    throw new Error("Intent plan contains a dependency cycle.");
  }
  if (maxDepth > limits.maxDepth) {
    throw new Error(`Intent plan depth ${maxDepth} exceeds limit ${limits.maxDepth}.`);
  }

  return { intents, order, depth: maxDepth };
}

export interface StepSlotResolution {
  targetRef?: string;
  resourceId?: string;
  slots: Record<string, unknown>;
  scope: AdapterObserveScope;
  attachmentsHash?: string;
}

export interface StepExecutionRecord {
  stepId: string;
  operationId: string;
  receipt: Receipt;
  trace: StepTimingTrace;
}

export interface PlanExecutionResult {
  workId: string;
  outcome: "verified" | "failed" | "cancelled" | "denied" | "unknown_after_dispatch";
  steps: StepExecutionRecord[];
  reason?: string;
}

export interface VerifiedPlanExecutorDeps {
  journal: ComputerJournal;
  flags: FeatureFlagController;
  arbiter: ResourceLeaseArbiter;
  approvals: ApprovalRegistry;
  adapters: Map<string, ComputerAdapter>;
  flagName?: keyof ComputerFeatureFlags;
  requireGrantForLocalMutation?: boolean;
  onSteering?: (cb: () => void) => () => void;
  requestApproval?: (params: {
    intent: Intent;
    decisionDigest: string;
    accountId: string;
    reason: string;
  }) => Promise<boolean>;
}

export interface PlanExecuteOptions {
  objective?: string;
  adapterName: string;
  resolveStep: (intent: Intent, prevObs?: Observation) => Promise<StepSlotResolution> | StepSlotResolution;
  signal?: AbortSignal;
  fence?: EpochFence;
  operationIds?: Record<string, string>;
}

export class VerifiedPlanExecutor {
  constructor(private readonly deps: VerifiedPlanExecutorDeps) {}

  async execute(
    ctx: RunContext,
    rawIntents: readonly Intent[],
    options: PlanExecuteOptions,
  ): Promise<PlanExecutionResult> {
    const flagKey = this.deps.flagName ?? "verifiedBatch";
    const plan = validateIntentGraph(rawIntents);
    const existingRun = this.deps.journal.getRun(ctx.workId);
    if (!existingRun) {
      this.deps.journal.createRun(ctx, { objective: options.objective });
    }

    if (!this.deps.flags.canStart(flagKey)) {
      return {
        workId: ctx.workId,
        outcome: "denied",
        steps: [],
        reason: `Feature flag ${flagKey} is disabled.`,
      };
    }

    const adapter = this.deps.adapters.get(options.adapterName);
    if (!adapter) {
      throw new Error(`Unknown computer adapter: ${options.adapterName}`);
    }

    const fence = options.fence ?? new EpochFence(existingRun?.epoch ?? ctx.epoch, options.signal);
    const unsubSteering = this.deps.onSteering?.(() => {
      fence.cancel("steering");
      this.deps.journal.cancelRun(ctx.workId, "steering");
    });

    const unsubCancel = fence.onCancel((reason) => {
      this.deps.journal.cancelRun(ctx.workId, reason);
    });

    const records: StepExecutionRecord[] = [];
    let lastObs: Observation | undefined;

    try {
      for (const intent of plan.order) {
        const tracer = new MonotonicTracer();
        const opId = options.operationIds?.[intent.stepId] ?? id("op");
        const logicalKey = `${intent.stepId}:${intent.resourceKey}:${intent.accountId}`;

        const failStep = (
          outcome: Receipt["outcome"],
          safeError: string,
          recovery?: string,
          completeInJournal = true,
        ): PlanExecutionResult => {
          const trace = tracer.finish(intent.stepId);
          const receipt: Receipt = {
            operationId: opId,
            outcome,
            adapter: adapter.name,
            evidenceRefs: [],
            elapsedMs: trace.totalMs,
            safeError,
            ...(recovery ? { recovery } : {}),
            timings: trace,
          };
          if (completeInJournal && this.deps.journal.findEffectByOperationId(opId)) {
            this.deps.journal.completeEffect(opId, outcome, receipt, { bumpRevision: false });
          }
          this.deps.journal.upsertNode(
            ctx.workId,
            intent.stepId,
            opId,
            outcome === "cancelled" ? "cancelled" : "failed",
          );
          if (outcome === "cancelled") {
            this.deps.journal.setRunState(ctx.workId, "stopped", safeError);
          } else if (outcome === "unknown_after_dispatch") {
            this.deps.journal.setRunState(ctx.workId, "needs_attention", safeError);
          } else {
            this.deps.journal.setRunState(ctx.workId, "blocked", safeError);
          }
          records.push({ stepId: intent.stepId, operationId: opId, receipt, trace });
          return {
            workId: ctx.workId,
            outcome: outcome === "cancelled"
              ? "cancelled"
              : outcome === "denied"
                ? "denied"
                : outcome === "unknown_after_dispatch"
                  ? "unknown_after_dispatch"
                  : "failed",
            steps: records,
            reason: safeError,
          };
        };

        // Re-check feature flag for any *new* step before starting
        if (!this.deps.flags.canStart(flagKey)) {
          return failStep("denied", `Feature flag ${flagKey} disabled before step ${intent.stepId}.`, undefined, false);
        }

        if (Date.now() > ctx.deadline) {
          return failStep("cancelled", "Run deadline exceeded", undefined, false);
        }

        try {
          fence.assertActive();
        } catch (err) {
          return failStep("cancelled", err instanceof Error ? err.message : String(err), undefined, false);
        }

        const stopRoute = tracer.start("route");
        const resolved = await options.resolveStep(intent, lastObs);
        const intentDigest = computeIntentDigest(intent, resolved.slots);
        this.deps.journal.upsertNode(ctx.workId, intent.stepId, intentDigest, "running");
        stopRoute();

        // Unknown outcome guard (F04): never auto-retry an unknown_after_dispatch effect
        if (this.deps.journal.hasUnknownEffect(ctx.workId, logicalKey)) {
          if (adapter.lookupReceipt) {
            const found = await adapter.lookupReceipt(opId, intent.accountId, fence.signal).catch(() => null);
            if (found && found.outcome === "verified") {
              const trace = tracer.finish(intent.stepId);
              records.push({ stepId: intent.stepId, operationId: opId, receipt: { ...found, timings: trace }, trace });
              continue;
            }
          }
          return failStep(
            "unknown_after_dispatch",
            "Previous dispatch outcome is unknown; automatic retry is forbidden.",
            "Возможно, уже отправлено — проверьте источник перед повтором",
            false,
          );
        }

        // Acquire resource lease (sorted keys inside arbiter)
        const lockKey = `${intent.accountId}:${intent.resourceKey}`;
        let lease: ResourceLease | undefined;
        const stopQueue = tracer.start("queue");
        try {
          lease = await this.deps.arbiter.acquire(ctx.actorId, [lockKey], {
            ttlMs: Math.max(5_000, intent.budget.timeoutMs),
            timeoutMs: Math.min(10_000, intent.budget.timeoutMs),
            signal: fence.signal,
          });
        } catch (err) {
          stopQueue();
          if (fence.cancelled || err instanceof EpochCancelledError) {
            return failStep("cancelled", "Cancelled while waiting for resource lock", undefined, false);
          }
          return failStep("failed_before_dispatch", err instanceof Error ? err.message : String(err), undefined, false);
        }
        stopQueue();

        try {
          // Observe before policy/preconditions
          const stopObs = tracer.start("observe");
          let obs: Observation;
          try {
            obs = await adapter.observe(resolved.scope, fence.signal);
            lastObs = obs;
          } catch (err) {
            stopObs();
            this.deps.arbiter.release(lease);
            if (fence.cancelled) {
              return failStep("cancelled", "Cancelled during observation", undefined, false);
            }
            return failStep("failed_before_dispatch", err instanceof Error ? err.message : String(err), undefined, false);
          }
          stopObs();

          // Account consistency check (F03)
          if (obs.accountId && obs.accountId !== intent.accountId) {
            this.deps.arbiter.release(lease);
            return failStep(
              "denied",
              `Active account mismatch: expected ${intent.accountId}, observed ${obs.accountId}`,
              "Switch back to the approved account before continuing.",
              false,
            );
          }

          // Policy / Approval evaluation
          const stopDecide = tracer.start("decide");
          let decision = this.deps.approvals.evaluate({
            intent,
            actorId: ctx.actorId,
            epoch: fence.epoch,
            contentDigest: intentDigest,
            attachmentsHash: resolved.attachmentsHash,
            requireGrantForLocalMutation: this.deps.requireGrantForLocalMutation,
          });
          stopDecide();

          if (decision.verdict === "ask" && this.deps.requestApproval) {
            // Release lock before human approval wait, then re-acquire and re-observe!
            this.deps.arbiter.release(lease);
            lease = undefined;
            const stopPerm = tracer.start("permissionWait");
            const approved = await this.deps.requestApproval({
              intent,
              decisionDigest: decision.digest,
              accountId: intent.accountId,
              reason: decision.reason,
            });
            stopPerm();
            if (!approved) {
              return failStep("denied", "Approval rejected by operator", undefined, false);
            }
            fence.assertActive();
            this.deps.approvals.issue({
              actorId: ctx.actorId,
              accountId: intent.accountId,
              recipient: intent.recipient,
              verb: intent.verb,
              resourceKey: intent.resourceKey,
              contentDigest: intentDigest,
              attachmentsHash: resolved.attachmentsHash,
              scope: intent.resourceKey,
              expiresAt: Date.now() + 60_000,
              epoch: fence.epoch,
            });
            lease = await this.deps.arbiter.acquire(ctx.actorId, [lockKey], {
              ttlMs: Math.max(5_000, intent.budget.timeoutMs),
              signal: fence.signal,
            });
            obs = await adapter.observe(resolved.scope, fence.signal);
            lastObs = obs;
            if (obs.accountId && obs.accountId !== intent.accountId) {
              this.deps.arbiter.release(lease);
              return failStep("denied", `Account switched after approval (${obs.accountId})`, undefined, false);
            }
            decision = this.deps.approvals.evaluate({
              intent,
              actorId: ctx.actorId,
              epoch: fence.epoch,
              contentDigest: intentDigest,
              attachmentsHash: resolved.attachmentsHash,
              requireGrantForLocalMutation: this.deps.requireGrantForLocalMutation,
            });
          }

          if (decision.verdict !== "allow") {
            this.deps.arbiter.release(lease);
            return failStep("denied", decision.reason, undefined, false);
          }

          // Check preconditions
          if (intent.preconditions.length > 0) {
            const stopPre = tracer.start("verify");
            const preRes = await adapter.verify(
              intent.preconditions,
              Date.now() + Math.min(2_000, intent.budget.timeoutMs),
              fence.signal,
              resolved.scope,
            );
            stopPre();
            if (!preRes.ok) {
              this.deps.arbiter.release(lease);
              return failStep(
                "failed_before_dispatch",
                preRes.safeError ?? "Precondition check failed before dispatch",
                "Re-observe the target state before retrying.",
                false,
              );
            }
          }

          // Prepare effect in SQLite transaction
          const stopPersistPrep = tracer.start("persist");
          const prep = this.deps.journal.prepareEffect({
            operationId: opId,
            workId: ctx.workId,
            stepId: intent.stepId,
            logicalKey,
            intentDigest,
            expectedEpoch: fence.epoch,
            accountId: intent.accountId,
            idempotencyKey: intent.idempotencyKey,
          });
          stopPersistPrep();
          if (!prep.ok) {
            this.deps.arbiter.release(lease);
            return failStep(
              prep.reason === "unknown_after_dispatch" ? "unknown_after_dispatch" : "failed_before_dispatch",
              `Cannot prepare effect: ${prep.reason}`,
              undefined,
              false,
            );
          }

          // Idempotent skip check before dispatch:
          // For non-commit mutating actions, if postconditions already hold, return verified without re-writing.
          if (intent.verb !== "commit" && intent.verb !== "read" && intent.postconditions.length > 0) {
            const alreadyCheck = await adapter.verify(
              intent.postconditions,
              Date.now(),
              fence.signal,
              resolved.scope,
            ).catch((): AdapterVerifyResult => ({ ok: false, results: [], evidenceRefs: [] }));
            if (alreadyCheck.ok) {
              const trace = tracer.finish(intent.stepId);
              const receipt: Receipt = {
                operationId: opId,
                outcome: "verified",
                adapter: adapter.name,
                observedVersion: alreadyCheck.observedVersion,
                evidenceRefs: alreadyCheck.evidenceRefs,
                elapsedMs: trace.totalMs,
                timings: trace,
              };
              this.deps.journal.completeEffect(opId, "verified", receipt);
              this.deps.journal.upsertNode(ctx.workId, intent.stepId, intentDigest, "verified", opId);
              this.deps.arbiter.release(lease);
              records.push({ stepId: intent.stepId, operationId: opId, receipt, trace });
              continue;
            }
          }

          // Re-verify fence and lease right before marking dispatching (F05 & F12)
          fence.assertActive();
          const leaseStatus = this.deps.arbiter.assertValid(lease);
          if (!leaseStatus.ok) {
            this.deps.arbiter.release(lease);
            return failStep("denied", `Resource lease invalid before dispatch: ${leaseStatus.reason}`);
          }

          if (!this.deps.flags.beginEffect(opId, flagKey)) {
            this.deps.arbiter.release(lease);
            return failStep("denied", `Feature flag ${flagKey} disabled before dispatch`);
          }

          try {
            const markRes = this.deps.journal.markDispatching(opId, fence.epoch);
            if (!markRes.ok) {
              this.deps.arbiter.release(lease);
              return failStep(
                markRes.reason === "epoch_mismatch" || markRes.reason === "run_not_running" ? "cancelled" : "failed_before_dispatch",
                `Dispatch fenced: ${markRes.reason}`,
              );
            }

            const action: Action = {
              stepId: intent.stepId,
              observationId: obs.observationId,
              ...(resolved.targetRef ? { ref: resolved.targetRef } : {}),
              ...(resolved.resourceId ? { resourceId: resolved.resourceId } : {}),
              verb: intent.verb,
              slotIds: Object.keys(resolved.slots),
              timeoutMs: intent.budget.timeoutMs,
            };

            const stopDispatch = tracer.start("dispatch");
            let perfRes;
            try {
              perfRes = await adapter.perform(action, {
                signal: fence.signal,
                operationId: opId,
                idempotencyKey: intent.idempotencyKey ?? opId,
                expectedGeneration: obs.generation,
                expectedOrigin: obs.origin,
                expectedAccountId: intent.accountId,
                expectedRecordId: resolved.scope.recordId,
                slots: resolved.slots,
              });
            } catch (err) {
              stopDispatch();
              if (fence.cancelled) {
                return failStep("cancelled", "Cancelled during dispatch");
              }
              // Unknown outcome after marking dispatching: try lookupReceipt before concluding unknown
              if (adapter.lookupReceipt) {
                const looked = await adapter.lookupReceipt(opId, intent.accountId, AbortSignal.timeout(2_000)).catch(() => null);
                if (looked?.outcome === "verified") {
                  const trace = tracer.finish(intent.stepId);
                  const receipt: Receipt = { ...looked, elapsedMs: trace.totalMs, timings: trace };
                  this.deps.journal.completeEffect(opId, "verified", receipt);
                  this.deps.journal.upsertNode(ctx.workId, intent.stepId, intentDigest, "verified", opId);
                  records.push({ stepId: intent.stepId, operationId: opId, receipt, trace });
                  continue;
                }
              }
              return failStep(
                "unknown_after_dispatch",
                err instanceof Error ? err.message : String(err),
                "Возможно, уже отправлено — проверьте источник перед повтором",
              );
            }
            stopDispatch();

            if (perfRes.browserTimings) {
              tracer.addBrowserBreakdown(perfRes.browserTimings);
            }

            if (perfRes.outcome === "unknown_after_dispatch") {
              if (adapter.lookupReceipt) {
                const looked = await adapter.lookupReceipt(opId, intent.accountId, AbortSignal.timeout(2_000)).catch(() => null);
                if (looked?.outcome === "verified") {
                  const trace = tracer.finish(intent.stepId);
                  const receipt: Receipt = { ...looked, elapsedMs: trace.totalMs, timings: trace };
                  this.deps.journal.completeEffect(opId, "verified", receipt);
                  this.deps.journal.upsertNode(ctx.workId, intent.stepId, intentDigest, "verified", opId);
                  records.push({ stepId: intent.stepId, operationId: opId, receipt, trace });
                  continue;
                }
              }
              return failStep(
                "unknown_after_dispatch",
                perfRes.safeError ?? "Acknowledgement dropped after dispatch",
                perfRes.recovery ?? "Возможно, уже отправлено — проверьте источник перед повтором",
              );
            }

            if (perfRes.outcome !== "verified") {
              return failStep(
                perfRes.outcome,
                perfRes.safeError ?? `Action stopped with outcome ${perfRes.outcome}`,
                perfRes.recovery,
              );
            }

            // Even if feature flag was turned off during dispatch, allow verification of in-flight effect!
            if (!this.deps.flags.canVerifyInFlight(opId)) {
              return failStep("unknown_after_dispatch", "In-flight effect tracking missing");
            }

            let finalEvidence = [...perfRes.evidenceRefs];
            let observedVersion = perfRes.observedVersion;

            if (intent.postconditions.length > 0) {
              const stopVerify = tracer.start("verify");
              const verRes = await adapter.verify(
                intent.postconditions,
                Date.now() + intent.budget.timeoutMs,
                fence.signal,
                resolved.scope,
              );
              stopVerify();
              if (verRes.waitForStateMs) tracer.record("waitForState", verRes.waitForStateMs);
              if (!verRes.ok) {
                return failStep(
                  perfRes.dispatched ? "ambiguous" : "failed_before_dispatch",
                  verRes.safeError ?? "Postcondition verification failed",
                  "Inspect target state before retrying.",
                );
              }
              if (verRes.evidenceRefs.length > 0) {
                finalEvidence = [...finalEvidence, ...verRes.evidenceRefs];
              }
              if (verRes.observedVersion !== undefined) {
                observedVersion = verRes.observedVersion;
              }
            }

            const stopPersistDone = tracer.start("persist");
            const trace = tracer.finish(intent.stepId);
            const receipt: Receipt = {
              operationId: opId,
              outcome: "verified",
              adapter: adapter.name,
              ...(observedVersion !== undefined ? { observedVersion } : {}),
              evidenceRefs: finalEvidence,
              elapsedMs: trace.totalMs,
              timings: trace,
            };
            this.deps.journal.completeEffect(opId, "verified", receipt, {
              evidence: finalEvidence[0]
                ? {
                    id: opId,
                    label: `${intent.verb}:${intent.resourceKey}`,
                    status: "captured",
                    revision: this.deps.journal.getRun(ctx.workId)?.revision ?? 0,
                    at: Date.now(),
                    objectRef: {
                      kind: adapter.layer,
                      id: finalEvidence[0].objectId,
                      version: finalEvidence[0].version,
                      method: finalEvidence[0].method,
                      capturedAt: finalEvidence[0].capturedAt,
                      safeLink: finalEvidence[0].safeLink,
                    },
                  }
                : undefined,
            });
            this.deps.journal.upsertNode(ctx.workId, intent.stepId, intentDigest, "verified", opId);
            stopPersistDone();
            records.push({ stepId: intent.stepId, operationId: opId, receipt, trace });
          } finally {
            this.deps.flags.endEffect(opId);
          }
        } finally {
          if (lease) this.deps.arbiter.release(lease);
        }
      }

      this.deps.journal.setRunState(ctx.workId, "verified");
      return {
        workId: ctx.workId,
        outcome: "verified",
        steps: records,
      };
    } finally {
      unsubSteering?.();
      unsubCancel();
    }
  }
}

export function extractTargetPredicates(predicates: readonly Predicate[]): Predicate[] {
  return [...predicates];
}
