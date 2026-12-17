import { z } from "zod";
import { PredicateSchema, type Predicate, type PredicateCheckResult } from "./predicates";
import type { StepTimingTrace } from "./trace";

export const FocusModeSchema = z.enum(["background", "visible"]);
export type FocusMode = z.infer<typeof FocusModeSchema>;

export const AdapterLayerSchema = z.enum(["L0", "L1", "L2", "L3"]);
export type AdapterLayer = z.infer<typeof AdapterLayerSchema>;

export const RunContextSchema = z.object({
  workspaceId: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(200),
  workId: z.string().min(1).max(200),
  actorId: z.string().min(1).max(200),
  epoch: z.number().int().positive(),
  grantsVersion: z.number().int().nonnegative(),
  focusMode: FocusModeSchema,
  deadline: z.number().int().positive(),
}).strict();
export type RunContext = z.infer<typeof RunContextSchema>;

export const IntentVerbSchema = z.enum([
  "read",
  "set",
  "select",
  "press",
  "wait",
  "extract",
  "stage",
  "commit",
]);
export type IntentVerb = z.infer<typeof IntentVerbSchema>;

export const IntentBudgetSchema = z.object({
  timeoutMs: z.number().int().positive().max(300_000),
  maxRetries: z.number().int().nonnegative().max(5),
  maxSteps: z.number().int().positive().max(100),
}).strict();

export const IntentSchema = z.object({
  stepId: z.string().min(1).max(120),
  dependsOn: z.array(z.string().min(1).max(120)).max(50),
  verb: IntentVerbSchema,
  resourceKey: z.string().min(1).max(300),
  accountId: z.string().min(1).max(200),
  argsRef: z.string().min(1).max(300),
  expectedVersion: z.union([z.string().min(1).max(120), z.number().int().nonnegative()]).optional(),
  preconditions: z.array(PredicateSchema).max(20),
  postconditions: z.array(PredicateSchema).max(20),
  budget: IntentBudgetSchema,
  mutating: z.boolean().optional(),
  recipient: z.string().min(1).max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();
export type Intent = z.infer<typeof IntentSchema>;

export const ObservationRefSchema = z.object({
  ref: z.string().min(1).max(120),
  role: z.string().min(1).max(100),
  label: z.string().max(400),
  parent: z.string().max(200).optional(),
  operations: z.array(IntentVerbSchema).max(12),
  state: z.string().max(200),
  fingerprint: z.string().min(1).max(128),
  containerId: z.string().max(200).optional(),
  recordId: z.string().max(200).optional(),
  value: z.union([z.string().max(12_000), z.number(), z.boolean()]).optional(),
  disabled: z.boolean().optional(),
  visible: z.boolean().optional(),
  occluded: z.boolean().optional(),
}).strict();
export type ObservationRef = z.infer<typeof ObservationRefSchema>;

export const ObservationSchema = z.object({
  observationId: z.string().min(1).max(120),
  surfaceId: z.string().min(1).max(200),
  spaceId: z.string().min(1).max(120).optional(),
  targetId: z.string().min(1).max(200).optional(),
  frameId: z.string().min(1).max(200).optional(),
  loaderId: z.string().min(1).max(200).optional(),
  generation: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  url: z.string().max(4096).optional(),
  origin: z.string().max(512).optional(),
  accountId: z.string().max(200).optional(),
  recordId: z.string().max(200).optional(),
  recordVersion: z.union([z.string().max(120), z.number().int().nonnegative()]).optional(),
  dialogOpen: z.boolean().optional(),
  refs: z.array(ObservationRefSchema).max(500),
  changed: z.array(z.string().max(120)).max(500),
  removed: z.array(z.string().max(120)).max(500),
  truncated: z.boolean(),
}).strict();
export type Observation = z.infer<typeof ObservationSchema>;

export const ActionSchema = z.object({
  stepId: z.string().min(1).max(120),
  observationId: z.string().min(1).max(120),
  ref: z.string().min(1).max(200).optional(),
  resourceId: z.string().min(1).max(300).optional(),
  verb: IntentVerbSchema,
  slotIds: z.array(z.string().min(1).max(200)).max(20),
  timeoutMs: z.number().int().positive().max(120_000),
}).strict().refine(
  (a) => Boolean(a.ref || a.resourceId),
  "Action requires either ref or resourceId",
);
export type Action = z.infer<typeof ActionSchema>;

export const DecisionVerdictSchema = z.enum(["allow", "ask", "deny", "handoff"]);
export type DecisionVerdict = z.infer<typeof DecisionVerdictSchema>;

export const DecisionSchema = z.object({
  verdict: DecisionVerdictSchema,
  reason: z.string().min(1).max(500),
  computedEffect: z.string().min(1).max(500),
  scope: z.string().min(1).max(300),
  expiresAt: z.number().int().nonnegative(),
  digest: z.string().min(1).max(128),
  accountId: z.string().min(1).max(200).optional(),
  actorId: z.string().min(1).max(200).optional(),
  epoch: z.number().int().positive().optional(),
}).strict();
export type Decision = z.infer<typeof DecisionSchema>;

export const ReceiptOutcomeSchema = z.enum([
  "verified",
  "failed_before_dispatch",
  "ambiguous",
  "unknown_after_dispatch",
  "denied",
  "cancelled",
]);
export type ReceiptOutcome = z.infer<typeof ReceiptOutcomeSchema>;

export const EvidenceRefSchema = z.object({
  method: z.string().min(1).max(120),
  objectId: z.string().min(1).max(300),
  version: z.union([z.string().max(120), z.number().int().nonnegative()]).optional(),
  capturedAt: z.number().int().nonnegative(),
  safeLink: z.string().max(1024).optional(),
  digest: z.string().max(128).optional(),
}).strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const ReceiptSchema = z.object({
  operationId: z.string().min(1).max(120),
  outcome: ReceiptOutcomeSchema,
  adapter: z.string().min(1).max(120),
  observedVersion: z.union([z.string().max(120), z.number().int().nonnegative()]).optional(),
  evidenceRefs: z.array(EvidenceRefSchema).max(50),
  elapsedMs: z.number().nonnegative(),
  safeError: z.string().max(1000).optional(),
  recovery: z.string().max(1000).optional(),
  timings: z.custom<StepTimingTrace>().optional(),
}).strict();
export type Receipt = z.infer<typeof ReceiptSchema>;

export interface AdapterObserveScope {
  resourceKey: string;
  accountId?: string;
  expectedOrigin?: string;
  recordId?: string;
  containerId?: string;
  spaceId?: string;
}

export interface AdapterPerformOptions {
  signal: AbortSignal;
  operationId: string;
  idempotencyKey?: string;
  expectedGeneration?: number;
  expectedOrigin?: string;
  expectedAccountId?: string;
  expectedRecordId?: string;
  slots: Record<string, unknown>;
}

export interface AdapterPerformResult {
  dispatched: boolean;
  outcome: ReceiptOutcome;
  observedVersion?: string | number;
  evidenceRefs: EvidenceRef[];
  safeError?: string;
  recovery?: string;
  browserTimings?: {
    sleepMs?: number;
    snapshotMs?: number;
    transportMs?: number;
    appWaitMs?: number;
  };
}

export interface AdapterVerifyResult {
  ok: boolean;
  results: PredicateCheckResult[];
  observedVersion?: string | number;
  evidenceRefs: EvidenceRef[];
  waitForStateMs?: number;
  verifyMs?: number;
  safeError?: string;
}

export interface ComputerAdapter {
  readonly name: string;
  readonly layer: AdapterLayer;
  observe(scope: AdapterObserveScope, signal: AbortSignal): Promise<Observation>;
  perform(action: Action, opts: AdapterPerformOptions): Promise<AdapterPerformResult>;
  verify(predicates: Predicate[], deadlineMs: number, signal: AbortSignal, scope?: AdapterObserveScope): Promise<AdapterVerifyResult>;
  lookupReceipt?(operationId: string, accountId: string, signal: AbortSignal): Promise<Receipt | null>;
  subscribe?(scope: AdapterObserveScope, onWake: () => void): () => void;
}
