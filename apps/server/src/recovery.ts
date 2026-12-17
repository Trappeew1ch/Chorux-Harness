import type { Effort, GoalContract, Session, SessionMode, WorkKind } from "@chorux/core";
import { now } from "@chorux/core";
import type { Storage } from "@chorux/storage";

export const INFLIGHT_RUN_PREFIX = "inflight-run:";
export const INFLIGHT_LOOP_PREFIX = "inflight-loop:";
export const GOAL_RESUME_PREFIX = "goal-resume:";
export const MAX_AUTO_RESUMES = 3;
export const MAX_STALE_INFLIGHT_MS = 2 * 60 * 60_000;

export type InFlightRunKind = "engine" | "bot-agent" | "swarm" | "bot-swarm";

export interface InFlightRunRecord {
  version: 1;
  sessionId: string;
  kind: InFlightRunKind;
  prompt: string;
  startedAt: number;
  updatedAt: number;
  resumeCount: number;
  effort?: Effort;
  mode?: SessionMode;
  workId?: string;
  workKind?: WorkKind;
  orchestration?: import("@chorux/core").Orchestration;
  allowedTools?: string[];
  eagerTools?: string[];
  verifyCompletion?: boolean;
  maxTurns?: number;
  systemContext?: string;
  turnContext?: string;
  hiddenPrompt?: boolean;
  botId?: string;
  sourceUrl?: string;
  swarmName?: string;
  script?: string;
  requireVerification?: boolean;
  reviewChecks?: boolean;
  repairVerification?: boolean;
  worktreeBaseRef?: string;
  timeoutMs?: number;
}

export interface InFlightLoopRecord {
  version: 1;
  sessionId: string;
  task: string;
  intervalMs: number;
  remaining: number;
  forever?: boolean;
  nextAt: number;
  deadline: number | null;
}

export function inFlightRunKey(sessionId: string): string {
  return `${INFLIGHT_RUN_PREFIX}${sessionId}`;
}

export function inFlightLoopKey(sessionId: string): string {
  return `${INFLIGHT_LOOP_PREFIX}${sessionId}`;
}

export function saveInFlightRun(
  storage: Storage,
  record: Omit<InFlightRunRecord, "version" | "updatedAt" | "resumeCount"> & { resumeCount?: number },
): InFlightRunRecord {
  const existing = storage.getKV<InFlightRunRecord | null>(inFlightRunKey(record.sessionId), null);
  const full: InFlightRunRecord = {
    version: 1,
    resumeCount: record.resumeCount ?? existing?.resumeCount ?? 0,
    updatedAt: now(),
    ...record,
  };
  storage.setKV(inFlightRunKey(record.sessionId), full);
  return full;
}

export function clearInFlightRun(storage: Storage, sessionId: string): void {
  storage.deleteKV(inFlightRunKey(sessionId));
}

export function resetInFlightResumeCount(storage: Storage, sessionId: string): boolean {
  const existing = storage.getKV<InFlightRunRecord | null>(inFlightRunKey(sessionId), null);
  if (!existing || existing.resumeCount === 0) return false;
  storage.setKV(inFlightRunKey(sessionId), { ...existing, resumeCount: 0, updatedAt: now() });
  return true;
}

export function listInFlightRuns(storage: Storage): InFlightRunRecord[] {
  return storage.listKVByPrefix<InFlightRunRecord>(INFLIGHT_RUN_PREFIX)
    .map((entry) => entry.value)
    .filter((item): item is InFlightRunRecord => Boolean(item && typeof item.sessionId === "string" && typeof item.prompt === "string"));
}

export function saveInFlightLoop(storage: Storage, loop: Omit<InFlightLoopRecord, "version">): InFlightLoopRecord {
  const full: InFlightLoopRecord = { version: 1, ...loop };
  storage.setKV(inFlightLoopKey(loop.sessionId), full);
  return full;
}

export function clearInFlightLoop(storage: Storage, sessionId: string): void {
  storage.deleteKV(inFlightLoopKey(sessionId));
}

export function listInFlightLoops(storage: Storage): InFlightLoopRecord[] {
  return storage.listKVByPrefix<InFlightLoopRecord>(INFLIGHT_LOOP_PREFIX)
    .map((entry) => entry.value)
    .filter((item): item is InFlightLoopRecord => Boolean(item && typeof item.sessionId === "string" && typeof item.task === "string"));
}

export function buildInterruptedResumePrompt(originalPrompt: string): string {
  return [
    "The Chorux server restarted while this run was still in progress.",
    "Inspect the prior messages, tool calls/results, and current workspace/external state before acting.",
    "Avoid repeating completed side effects, and continue the request to completion:",
    "",
    "Original request:",
    originalPrompt,
  ].join("\n");
}

export interface RecoveryDeps {
  storage: Storage;
  isRunning: (sessionId: string) => boolean;
  hasBot?: (botId: string) => boolean;
  resumeEngineRun: (session: Session, record: InFlightRunRecord, resumePrompt: string) => void;
  resumeSwarmRun: (session: Session, record: InFlightRunRecord, resumeTask: string) => void;
  resumeGoalRun: (session: Session, goal: GoalContract) => void;
  resumeLoopRun: (session: Session, loop: InFlightLoopRecord, initialDelayMs: number) => void;
  pauseGoal?: (goal: GoalContract, reason: string) => void;
  emitNote?: (sessionId: string, text: string) => void;
  markResumedSession?: (sessionId: string) => void;
  nowMs?: () => number;
}

export interface RecoveryReport {
  goals: number;
  engineRuns: number;
  swarms: number;
  loops: number;
  abandoned: number;
}

export function recoverInterruptedRuns(deps: RecoveryDeps): RecoveryReport {
  const report: RecoveryReport = { goals: 0, engineRuns: 0, swarms: 0, loops: 0, abandoned: 0 };
  const currentTime = deps.nowMs?.() ?? now();

  // 1. Recover active Goals first (goals table is authoritative for goal sessions).
  for (const goal of deps.storage.listGoalsByState("pursuing")) {
    const session = deps.storage.getSession(goal.sessionId);
    if (!session || session.meta?.archived) {
      deps.pauseGoal?.(goal, "Goal paused because its session is unavailable after restart.");
      deps.storage.deleteKV(`${GOAL_RESUME_PREFIX}${goal.id}`);
      report.abandoned++;
      continue;
    }
    clearInFlightRun(deps.storage, session.id);
    if (deps.isRunning(session.id)) continue;
    const resumeCount = deps.storage.getKV<number>(`${GOAL_RESUME_PREFIX}${goal.id}`, 0);
    if (resumeCount >= MAX_AUTO_RESUMES) {
      deps.pauseGoal?.(goal, `Paused after ${MAX_AUTO_RESUMES} consecutive restarts without completing a step.`);
      deps.storage.deleteKV(`${GOAL_RESUME_PREFIX}${goal.id}`);
      deps.emitNote?.(session.id, `Goal was interrupted ${MAX_AUTO_RESUMES} times across restarts and paused safely. Use \`/goal resume\` when ready.`);
      report.abandoned++;
      continue;
    }
    deps.storage.setKV(`${GOAL_RESUME_PREFIX}${goal.id}`, resumeCount + 1);
    deps.resumeGoalRun(session, goal);
    report.goals++;
  }

  // 2. Recover interrupted Engine, Bot, and Swarm runs.
  for (const record of listInFlightRuns(deps.storage)) {
    const session = deps.storage.getSession(record.sessionId);
    if (!session || session.meta?.archived || session.meta?.hidden) {
      clearInFlightRun(deps.storage, record.sessionId);
      continue;
    }
    if (record.botId && deps.hasBot && !deps.hasBot(record.botId)) {
      clearInFlightRun(deps.storage, record.sessionId);
      continue;
    }
    if (deps.storage.activeGoal(record.sessionId)?.state === "pursuing") {
      clearInFlightRun(deps.storage, record.sessionId);
      continue;
    }
    if (deps.isRunning(session.id)) continue;
    if (currentTime - record.updatedAt > MAX_STALE_INFLIGHT_MS) {
      clearInFlightRun(deps.storage, record.sessionId);
      report.abandoned++;
      continue;
    }
    if (record.resumeCount >= MAX_AUTO_RESUMES) {
      clearInFlightRun(deps.storage, session.id);
      deps.emitNote?.(
        session.id,
        `Run was interrupted ${MAX_AUTO_RESUMES} times across app restarts and stopped safely so it does not loop endlessly. Send a message or click **Resume work** to continue.`,
      );
      report.abandoned++;
      continue;
    }
    const updated: InFlightRunRecord = {
      ...record,
      resumeCount: record.resumeCount + 1,
      updatedAt: currentTime,
    };
    deps.storage.setKV(inFlightRunKey(session.id), updated);
    deps.markResumedSession?.(session.id);

    if (record.kind === "swarm" || record.kind === "bot-swarm") {
      deps.resumeSwarmRun(session, updated, buildInterruptedResumePrompt(record.prompt));
      report.swarms++;
    } else {
      deps.resumeEngineRun(session, updated, buildInterruptedResumePrompt(record.prompt));
      report.engineRuns++;
    }
  }

  // 3. Recover scheduled /loop jobs.
  for (const loop of listInFlightLoops(deps.storage)) {
    const session = deps.storage.getSession(loop.sessionId);
    if (!session || session.meta?.archived || (!loop.forever && loop.remaining <= 0)) {
      clearInFlightLoop(deps.storage, loop.sessionId);
      continue;
    }
    if (loop.deadline !== null && currentTime >= loop.deadline) {
      clearInFlightLoop(deps.storage, loop.sessionId);
      deps.emitNote?.(session.id, "The scheduled loop expired while Chorux was closed.");
      report.abandoned++;
      continue;
    }
    if (deps.isRunning(session.id)) continue;
    const initialDelayMs = Math.max(1_000, loop.nextAt - currentTime);
    deps.resumeLoopRun(session, loop, initialDelayMs);
    report.loops++;
  }

  return report;
}
