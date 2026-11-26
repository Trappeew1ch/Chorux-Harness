import { id, now, workCompleted, type WorkKind, type WorkRun, type WorkState } from "@chorux/core";
import type { Storage } from "./index";

const workKey = (sessionId: string) => "work:" + sessionId;

export function readWork(storage: Storage, sessionId: string): WorkRun | null {
  return storage.getKV<WorkRun | null>(workKey(sessionId), null);
}

export function beginWork(storage: Storage, sessionId: string, kind: WorkKind, objective: string): WorkRun {
  const previous = readWork(storage, sessionId);
  if (previous && (previous.steps.length || previous.evidence.length || !workCompleted(previous.state))) storage.setKV("work-history:" + previous.id, previous);
  const usage = storage.sessionUsage(sessionId);
  const work: WorkRun = {
    usageAtStart: { tokens: usage.tokensIn + usage.tokensOut, costUsd: usage.costUsd },
    id: id("work"), sessionId, kind, objective: objective.slice(0, 8000), state: "running",
    startedAt: now(), updatedAt: now(), revision: 0, steps: [], evidence: [], files: [],
  };
  storage.setKV(workKey(sessionId), work);
  return work;
}

export function changeWork(storage: Storage, sessionId: string, workId: string, patch: Partial<WorkRun>): WorkRun | null {
  const work = readWork(storage, sessionId);
  if (!work || work.id !== workId) return null;
  const next = { ...work, ...patch, updatedAt: now() };
  storage.setKV(workKey(sessionId), next);
  return next;
}

export function viewWork(storage: Storage, sessionId: string, running: boolean): WorkRun | null {
  const work = readWork(storage, sessionId);
  if (work?.state === "running" && !running) {
    return { ...work, state: "interrupted", detail: "The run was interrupted. Resume from the saved work state." };
  }
  return work;
}

export function finishWork(storage: Storage, sessionId: string, workId: string, state: WorkState, detail?: string): WorkRun | null {
  return changeWork(storage, sessionId, workId, { state, detail });
}
