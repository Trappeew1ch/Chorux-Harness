export type WorkKind = "chat" | "ultracode" | "goal" | "loop" | "review" | "ship" | "office";
export type WorkState = "running" | "interrupted" | "needs_attention" | "blocked" | "stopped" | "done" | "verified";
export type StepState = "pending" | "in_progress" | "completed" | "blocked";

export interface WorkStep {
  id: string;
  title: string;
  status: StepState;
  criterion?: string;
  note?: string;
}

export interface EvidenceBasis {
  digest: string;
  environment: string;
  scope: "git" | "directory";
  revision?: string;
}

export interface WorkEvidence {
  id: string;
  label: string;
  status: "passed" | "failed" | "captured" | "blocked" | "flaky";
  baseline?: boolean;
  fingerprint?: string;
  reviewVerdict?: "pass" | "findings" | "inconclusive";
  existedBeforeEdit?: boolean;
  revision: number;
  at: number;
  messageId?: string;
  toolCallId?: string;
  objectRef?: {
    kind: string;
    id: string;
    version?: string | number;
    method: string;
    capturedAt: number;
    safeLink?: string;
  };
  check?: {
    cwd: string;
    durationMs: number;
    exitCode?: number;
    basis?: EvidenceBasis;
    reason?: "timeout" | "runner_unavailable" | "interrupted" | "workspace_changed" | "scope_unavailable" | "denied";
  };
}

export interface WorkRun {
  id: string;
  sessionId: string;
  kind: WorkKind;
  recipe?: import("./recipes").ProjectRecipeRef;
  objective: string;
  state: WorkState;
  startedAt: number;
  updatedAt: number;
  revision: number;
  steps: WorkStep[];
  evidence: WorkEvidence[];
  files: string[];
  fileVersions?: Record<string, string>;
  evidenceBasis?: EvidenceBasis | null;
  workspaceChanged?: boolean;
  detail?: string;
  resumed?: number;
  usageAtStart?: { tokens: number; costUsd: number };
  tokens?: number;
  costUsd?: number;
  questions?: number;
}

export function workCompleted(state: WorkState): boolean {
  return state === "done" || state === "verified";
}

export function sameEvidenceBasis(a?: EvidenceBasis | null, b?: EvidenceBasis | null): boolean {
  return Boolean(a && b && a.digest === b.digest && a.environment === b.environment && a.scope === b.scope);
}

export function evidenceFreshness(evidence: WorkEvidence, work: WorkRun): "current" | "stale" | "unbound" {
  if (evidence.check?.basis) {
    if (!work.evidenceBasis) return evidence.revision !== work.revision ? "stale" : "unbound";
    return sameEvidenceBasis(evidence.check.basis, work.evidenceBasis) ? "current" : "stale";
  }
  if (evidence.revision !== work.revision) return "stale";
  return evidence.check || evidence.status === "captured" || evidence.objectRef ? "current" : "unbound";
}
