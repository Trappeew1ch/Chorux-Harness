import { z } from "zod";

export const FieldEqualsPredicateSchema = z.object({
  kind: z.literal("fieldEquals"),
  target: z.string().min(1).max(300),
  expected: z.union([z.string().max(12_000), z.number(), z.boolean()]),
  containerId: z.string().min(1).max(200).optional(),
  recordId: z.string().min(1).max(200).optional(),
}).strict();

export const ObjectVersionIsPredicateSchema = z.object({
  kind: z.literal("objectVersionIs"),
  objectId: z.string().min(1).max(200),
  expectedVersion: z.union([z.string().min(1).max(120), z.number().int().nonnegative()]),
}).strict();

export const UniqueMatchPredicateSchema = z.object({
  kind: z.literal("uniqueMatch"),
  role: z.string().min(1).max(100).optional(),
  label: z.string().min(1).max(300).optional(),
  containerId: z.string().min(1).max(200).optional(),
  recordId: z.string().min(1).max(200).optional(),
}).strict().refine(
  (p) => Boolean(p.role || p.label || p.containerId || p.recordId),
  "uniqueMatch requires at least one selector constraint",
);

export const VisibleEnabledPredicateSchema = z.object({
  kind: z.literal("visibleEnabled"),
  target: z.string().min(1).max(300),
  containerId: z.string().min(1).max(200).optional(),
  recordId: z.string().min(1).max(200).optional(),
}).strict();

export const ArtifactHashIsPredicateSchema = z.object({
  kind: z.literal("artifactHashIs"),
  path: z.string().min(1).max(1024),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/i),
}).strict();

export const ReceiptMatchesPredicateSchema = z.object({
  kind: z.literal("receiptMatches"),
  operationId: z.string().min(1).max(120),
  accountId: z.string().min(1).max(200),
  recipient: z.string().min(1).max(200).optional(),
  digest: z.string().min(1).max(200).optional(),
}).strict();

export const PredicateSchema = z.discriminatedUnion("kind", [
  FieldEqualsPredicateSchema,
  ObjectVersionIsPredicateSchema,
  UniqueMatchPredicateSchema,
  VisibleEnabledPredicateSchema,
  ArtifactHashIsPredicateSchema,
  ReceiptMatchesPredicateSchema,
]);

export type Predicate = z.infer<typeof PredicateSchema>;

export interface PredicateCheckResult {
  ok: boolean;
  predicate: Predicate;
  observed?: unknown;
  reason?: string;
}
