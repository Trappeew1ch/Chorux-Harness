export type TracePhase =
  | "queue"
  | "route"
  | "observe"
  | "decide"
  | "permissionWait"
  | "dispatch"
  | "waitForState"
  | "verify"
  | "persist"
  | "render";

export interface BrowserPhaseBreakdown {
  sleepMs: number;
  snapshotMs: number;
  transportMs: number;
  appWaitMs: number;
}

export interface StepTimingTrace {
  stepId: string;
  phases: Partial<Record<TracePhase, number>>;
  callerIpcMs?: number;
  executorInternalMs?: number;
  browser?: BrowserPhaseBreakdown;
  totalMs: number;
}

/**
 * Single-process monotonic timer using performance.now().
 * Never subtracts clocks across separate processes.
 */
export class MonotonicTracer {
  private readonly startedAt = performance.now();
  private readonly phases: Partial<Record<TracePhase, number>> = {};
  private readonly active = new Map<TracePhase, number>();
  private callerIpcMs: number | undefined;
  private executorInternalMs: number | undefined;
  private browser: BrowserPhaseBreakdown | undefined;

  start(phase: TracePhase): () => number {
    const t0 = performance.now();
    this.active.set(phase, t0);
    return () => this.stop(phase, t0);
  }

  stop(phase: TracePhase, t0Override?: number): number {
    const t0 = t0Override ?? this.active.get(phase);
    this.active.delete(phase);
    if (t0 === undefined) return 0;
    const elapsed = Math.max(0, performance.now() - t0);
    this.phases[phase] = (this.phases[phase] ?? 0) + elapsed;
    return elapsed;
  }

  record(phase: TracePhase, ms: number): void {
    this.phases[phase] = (this.phases[phase] ?? 0) + Math.max(0, ms);
  }

  setIpcBoundary(callerIpcMs: number, executorInternalMs?: number): void {
    this.callerIpcMs = Math.max(0, callerIpcMs);
    if (executorInternalMs !== undefined) {
      this.executorInternalMs = Math.max(0, executorInternalMs);
    }
  }

  addBrowserBreakdown(delta: Partial<BrowserPhaseBreakdown>): void {
    const cur = this.browser ?? { sleepMs: 0, snapshotMs: 0, transportMs: 0, appWaitMs: 0 };
    this.browser = {
      sleepMs: cur.sleepMs + Math.max(0, delta.sleepMs ?? 0),
      snapshotMs: cur.snapshotMs + Math.max(0, delta.snapshotMs ?? 0),
      transportMs: cur.transportMs + Math.max(0, delta.transportMs ?? 0),
      appWaitMs: cur.appWaitMs + Math.max(0, delta.appWaitMs ?? 0),
    };
  }

  finish(stepId: string): StepTimingTrace {
    for (const [phase, t0] of this.active) {
      this.phases[phase] = (this.phases[phase] ?? 0) + Math.max(0, performance.now() - t0);
    }
    this.active.clear();
    return {
      stepId,
      phases: { ...this.phases },
      ...(this.callerIpcMs !== undefined ? { callerIpcMs: this.callerIpcMs } : {}),
      ...(this.executorInternalMs !== undefined ? { executorInternalMs: this.executorInternalMs } : {}),
      ...(this.browser ? { browser: { ...this.browser } } : {}),
      totalMs: Math.max(0, performance.now() - this.startedAt),
    };
  }
}
