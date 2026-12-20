import type { Effort } from "./index";

/* ------------------------------------------------------------------ */
/* Automations: scheduled agent runs                                   */
/* ------------------------------------------------------------------ */

export type AutomationScheduleKind = "hourly" | "daily" | "weekdays" | "weekly" | "cron";
export type RoutineHold = "needs_login" | "needs_verification" | "needs_user" | "unverified";
export type AutomationOutcome = RoutineHold | "waiting_service" | "succeeded" | "failed" | "skipped" | "running";

export const AUTOMATION_SCHEDULE_KINDS = ["hourly", "daily", "weekdays", "weekly", "cron"] as const;

/** One scheduled agent run, as stored in the automations table. */
export interface AutomationRow {
  id: string;
  name: string;
  /** Workspace the automation's session runs in. */
  cwd: string;
  /** Prompt sent to the agent on every run. */
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  /** HH:MM local time; used by daily/weekdays/weekly, ignored otherwise. */
  scheduleTime: string;
  /** Five-field cron expression; only scheduleKind "cron" reads it. */
  cron: string | null;
  enabled: boolean;
  /** Shell guard: a non-zero exit skips the run without spending tokens. */
  precheck: string | null;
  /** Keep appending to one pinned session instead of starting fresh. */
  reuseSession: boolean;
  model: string | null;
  providerId?: string | null;
  effort: Effort | null;
  webhookSecret?: string | null;
  pinnedSessionId: string | null;
  lastRunAt: number;
  lastOutcome: AutomationOutcome | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Config payload for saveAutomation; state fields belong to the runner. */
export interface AutomationInput {
  id?: string;
  name: string;
  cwd: string;
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  scheduleTime: string;
  cron?: string | null;
  enabled?: boolean;
  precheck?: string | null;
  reuseSession?: boolean;
  model?: string | null;
  providerId?: string | null;
  effort?: Effort | null;
  webhookSecret?: string | null;
}

/** Runner-owned state patch; config edits go through saveAutomation. */
export interface AutomationStatePatch {
  pinnedSessionId?: string | null;
  lastRunAt?: number;
  lastOutcome?: AutomationOutcome | null;
  lastError?: string | null;
}

/** Storage surface the runner needs; satisfied by @chorux/storage. */
export interface AutomationStore {
  listAutomations(): AutomationRow[];
  getAutomation(id: string): AutomationRow | null;
  saveAutomation(input: AutomationInput): AutomationRow;
  deleteAutomation(id: string): void;
  updateAutomationState(id: string, patch: AutomationStatePatch): void;
}

/* ------------------------------------------------------------------ */
/* Cron (v1: minute hour * * dow)                                      */
/* ------------------------------------------------------------------ */

export interface CronFields {
  minutes: number[];
  hours: number[];
  dows: number[];
}

function parseCronField(field: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepRaw] = part.split("/");
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (/^\d+$/.test(range)) {
      lo = hi = Number(range);
    } else if (/^\d+-\d+$/.test(range)) {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = Number(b);
    } else {
      return null;
    }
    if (lo < min || hi > max || lo > hi) return null;
    const step = stepRaw === undefined ? 1 : /^\d+$/.test(stepRaw) ? Number(stepRaw) : Number.NaN;
    if (!Number.isFinite(step) || step < 1) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * Parse a five-field cron expression (minute hour dom month dow).
 * v1 supports `*`, step values (star-slash-n), `a-b` ranges, comma lists and
 * single values; dom and month must be `*`. Anything else returns null.
 */
export function parseCron(expr: string): CronFields | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, domField, monthField, dowField] = fields;
  if (domField !== "*" || monthField !== "*") return null;
  const minutes = parseCronField(minuteField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const dows = parseCronField(dowField, 0, 7);
  if (!minutes?.length || !hours?.length || !dows?.length) return null;
  return {
    minutes,
    hours,
    // 7 is Sunday, same as 0.
    dows: [...new Set(dows.map((d) => (d === 7 ? 0 : d)))].sort((a, b) => a - b),
  };
}

/* ------------------------------------------------------------------ */
/* Scheduling math (local time)                                        */
/* ------------------------------------------------------------------ */

const AUTOMATION_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = AUTOMATION_TIME.exec(value.trim());
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

export type AutomationScheduleValidation =
  | { ok: true; scheduleKind: AutomationScheduleKind; scheduleTime: string; cron: string | null }
  | { ok: false; error: string };

/** Validate and normalize automation schedule fields shared across HTTP API and agent tools. */
export function validateAutomationSchedule(
  rawKind: unknown,
  rawTime: unknown,
  rawCron: unknown,
): AutomationScheduleValidation {
  const kind = typeof rawKind === "string" ? rawKind.trim() : "";
  if (!AUTOMATION_SCHEDULE_KINDS.includes(kind as AutomationScheduleKind)) {
    return { ok: false, error: `scheduleKind must be one of ${AUTOMATION_SCHEDULE_KINDS.join(", ")}` };
  }
  const scheduleKind = kind as AutomationScheduleKind;
  const cron = typeof rawCron === "string" && rawCron.trim() ? rawCron.trim() : null;
  if (scheduleKind === "cron") {
    if (!cron) return { ok: false, error: "cron expression required for scheduleKind 'cron'" };
    if (!parseCron(cron)) {
      return { ok: false, error: "invalid cron expression: use 5 fields (minute hour * * dow) — day-of-month and month must be *" };
    }
  }
  let scheduleTime = typeof rawTime === "string" ? rawTime.trim() : "";
  if (scheduleKind === "daily" || scheduleKind === "weekdays" || scheduleKind === "weekly") {
    if (!AUTOMATION_TIME.test(scheduleTime)) {
      return { ok: false, error: "scheduleTime must be a valid HH:MM (24h local time)" };
    }
  } else if (!AUTOMATION_TIME.test(scheduleTime)) {
    scheduleTime = "09:00";
  }
  return { ok: true, scheduleKind, scheduleTime, cron };
}

function matchesScheduleDay(day: Date, kind: AutomationScheduleKind): boolean {
  const dow = day.getDay();
  if (kind === "weekdays") return dow >= 1 && dow <= 5;
  if (kind === "weekly") return dow === 1;
  return true;
}

/** Next local-time run strictly after fromMs; Infinity when none is possible. */
export function nextDue(a: AutomationRow, fromMs: number): number {
  if (a.scheduleKind === "hourly") {
    const from = new Date(fromMs);
    // Top of the next hour; the schedule_time offset is ignored.
    return new Date(from.getFullYear(), from.getMonth(), from.getDate(), from.getHours() + 1, 0, 0, 0).getTime();
  }

  if (a.scheduleKind === "daily" || a.scheduleKind === "weekdays" || a.scheduleKind === "weekly") {
    const time = parseTimeOfDay(a.scheduleTime) ?? { hour: 0, minute: 0 };
    const from = new Date(fromMs);
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate(), time.hour, time.minute, 0, 0);
    for (let i = 0; i < 400; i++) {
      if (day.getTime() > fromMs && matchesScheduleDay(day, a.scheduleKind)) return day.getTime();
      day.setDate(day.getDate() + 1);
    }
    return Infinity;
  }

  if (a.scheduleKind === "cron") {
    const fields = a.cron ? parseCron(a.cron) : null;
    if (!fields) return Infinity;
    // Scan minute-by-minute, capped at 366 days of local time.
    const cursor = new Date(fromMs);
    cursor.setSeconds(0, 0);
    cursor.setMinutes(cursor.getMinutes() + 1);
    for (let i = 0, limit = 366 * 24 * 60; i < limit; i++) {
      if (
        fields.hours.includes(cursor.getHours())
        && fields.minutes.includes(cursor.getMinutes())
        && fields.dows.includes(cursor.getDay())
      ) {
        return cursor.getTime();
      }
      cursor.setMinutes(cursor.getMinutes() + 1);
    }
    return Infinity;
  }

  return Infinity;
}

/* ------------------------------------------------------------------ */
/* Should-run decision                                                 */
/* ------------------------------------------------------------------ */

/** A run still marked running for longer than this is considered crashed. */
const BUSY_WINDOW_MS = 30 * 60_000;

export interface AutomationDecision {
  run: boolean;
  reason: "idle" | "due" | "missed" | "disabled" | "busy";
}

/**
 * Whether an automation should fire at nowMs. A due moment that sat
 * unclaimed past graceMs is "missed": the scheduler records a skip so the
 * schedule resynchronizes from now instead of replaying stale runs.
 */
export function shouldRun(a: AutomationRow, nowMs: number, graceMs = 30 * 60_000): AutomationDecision {
  if (!a.enabled) return { run: false, reason: "disabled" };
  if (a.lastOutcome === "running" && nowMs - a.lastRunAt < BUSY_WINDOW_MS) return { run: false, reason: "busy" };
  const due = nextDue(a, a.lastRunAt || a.createdAt);
  if (nowMs < due) return { run: false, reason: "idle" };
  if (nowMs - due > graceMs) return { run: false, reason: "missed" };
  return { run: true, reason: "due" };
}

/* ------------------------------------------------------------------ */
/* Runner                                                              */
/* ------------------------------------------------------------------ */

export interface AutomationRunResult {
  ok: boolean;
  outcome?: RoutineHold | "waiting_service";
  /** No automatic failure retries for precheck or manual intervention. */
  skipped?: boolean;
  error?: string;
}

export interface AutomationRunnerDeps {
  storage: AutomationStore;
  defer?: (row: AutomationRow) => boolean;
  startPending?: (row: AutomationRow) => boolean;
  now?: () => number;
  /** Execute one automation turn against an existing session. */
  run: (a: AutomationRow, sessionId: string, slot?: string) => Promise<AutomationRunResult>;
  preflight?: (row: AutomationRow) => Promise<{ exit: number; slot?: string }>;
  /** Create a fresh session for an automation; returns its id. */
  createSession: (cwd: string, title: string, automation?: AutomationRow) => string;
  /** Carry history into a fresh session when a reused context is full. */
  forkSession?: (sessionId: string, title: string) => string | null;
  /** Compact a reused session when its context approaches the limit. */
  compactSession?: (sessionId: string) => Promise<boolean>;
  /** Optional spend/rate guardrail checked before starting an automation run. */
  canRun?: (a: AutomationRow) => { allowed: boolean; reason?: string };
  /** True when a session must not be appended to right now. */
  isBusy: (sessionId: string) => boolean;
  /** True when a pinned session still exists. */
  hasSession?: (sessionId: string) => boolean;
  /** Tokens currently held by a session's context. */
  contextTokens: (sessionId: string) => number;
}

/** Above this many context tokens a reused session is compacted or rotated to a fresh session. */
export const AUTOMATION_REUSE_CONTEXT_LIMIT = 35_000;

const TRANSIENT_OFFLINE_ERROR_RE =
  /\b(ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|socket hang up|fetch failed|network connection lost|lost connection|offline|timed out|unavailable)\b/i;

function isTransientOfflineError(error: string | null | undefined): boolean {
  return Boolean(error && TRANSIENT_OFFLINE_ERROR_RE.test(error));
}

function sameLocalDay(aMs: number, bMs: number): boolean {
  if (!aMs || !bMs) return false;
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Drives scheduled runs. The class owns no timers: the server calls
 * tick() on an interval, and every state change goes through storage.
 */
export class AutomationRunner {
  private readonly deps: AutomationRunnerDeps;
  private readonly activeIds = new Set<string>();
  private readonly activePins = new Set<string>();
  private readonly retryCounts = new Map<string, number>();
  private readonly consecutiveErrors = new Map<string, number>();

  constructor(deps: AutomationRunnerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** One scheduler sweep: run every enabled automation whose moment has come. */
  async tick(opts: { wokeFromSleep?: boolean } = {}): Promise<void> {
    const nowMs = this.now();
    for (const snapshot of this.deps.storage.listAutomations()) {
      // A prior cycle may have taken minutes. Respect intervening edits and pauses.
      const a = this.deps.storage.getAutomation(snapshot.id);
      if (!a?.enabled || this.activeIds.has(a.id)) continue;
      try {
        if (a.lastOutcome && ["needs_login", "needs_verification", "needs_user"].includes(a.lastOutcome)) continue;
        // An opt-in scheduler owns durable per-slot claims. A missing receipt
        // quarantines that slot, not tomorrow's independent work.
        if (a.lastOutcome === "unverified" && !a.precheck?.endsWith("# isolated-slots-v1")) continue;
        if (a.lastOutcome === "waiting_service" && nowMs - a.lastRunAt < 15 * 60_000) continue;
        if (this.deps.defer?.(a)) continue;
        if (this.deps.startPending?.(a)) {
          await this.execute(a);
          continue;
        }
        // Recover failed runs whose error was pure offline/network loss after sleep, capped with backoff (2m -> 4m).
        const priorRetries = this.retryCounts.get(a.id) ?? 0;
        const backoffMs = 2 * 60_000 * 2 ** priorRetries;
        if (
          a.lastOutcome === "failed"
          && isTransientOfflineError(a.lastError)
          && priorRetries < 2
          && (opts.wokeFromSleep || nowMs - a.lastRunAt >= backoffMs)
          && nowMs - a.lastRunAt >= 60_000
          && nowMs - a.lastRunAt <= 2 * 60 * 60_000
        ) {
          this.retryCounts.set(a.id, priorRetries + 1);
          await this.execute(a);
          continue;
        }
        const decision = shouldRun(a, nowMs);
        const isDailyOrWeekly = a.scheduleKind === "daily" || a.scheduleKind === "weekdays" || a.scheduleKind === "weekly";
        if (decision.reason === "missed") {
          // If MacBook slept past a daily/weekdays/weekly routine and woke the same day (<12h late), catch up cleanly once.
          const due = nextDue(a, a.lastRunAt || a.createdAt);
          const canCatchUp = opts.wokeFromSleep
            && isDailyOrWeekly
            && sameLocalDay(due, nowMs)
            && !sameLocalDay(a.lastRunAt, nowMs)
            && nowMs - due <= 12 * 60 * 60_000;
          if (canCatchUp) {
            await this.execute(a);
            continue;
          }
          // The window elapsed unclaimed — record the skip so the next due
          // time is computed from now instead of lingering in the past.
          this.deps.storage.updateAutomationState(a.id, {
            lastRunAt: nowMs,
            lastOutcome: "skipped",
            lastError: "missed schedule window",
          });
          continue;
        }
        if (
          opts.wokeFromSleep
          && isDailyOrWeekly
          && decision.reason === "idle"
          && a.lastOutcome === "skipped"
          && a.lastError === "missed schedule window"
          && sameLocalDay(a.lastRunAt, nowMs)
        ) {
          const dayStartAnchor = new Date(nowMs);
          dayStartAnchor.setHours(0, 0, 0, 0);
          const todayDue = nextDue(a, dayStartAnchor.getTime() - 1);
          if (sameLocalDay(todayDue, nowMs) && todayDue <= nowMs && nowMs - todayDue <= 12 * 60 * 60_000) {
            await this.execute(a);
            continue;
          }
        }
        if (!decision.run) continue;
        // High-frequency crons that fail 3+ times consecutively back off for 60m to prevent runaway token burn.
        const errStreak = this.consecutiveErrors.get(a.id) ?? 0;
        if (errStreak >= 3 && a.lastOutcome === "failed" && nowMs - a.lastRunAt < 60 * 60_000) {
          continue;
        }
        await this.execute(a);
      } catch {
        /* one broken automation must not stall the whole sweep */
      }
    }
  }

  /** Manual rerun: same execution path, schedule ignored. Optionally overrides prompt (e.g. webhook event). */
  async runOnce(
    automation: string | AutomationRow,
    opts?: { promptOverride?: string },
  ): Promise<{ started: boolean } & AutomationRunResult> {
    const a = typeof automation === "string" ? this.deps.storage.getAutomation(automation) : automation;
    if (!a) return { started: false, ok: false, error: "Automation not found" };
    const effective = opts?.promptOverride
      ? { ...a, prompt: `${a.prompt}\n\n${opts.promptOverride}` }
      : a;
    const result = await this.execute(effective);
    return { started: true, ...result };
  }

  private async execute(a: AutomationRow): Promise<AutomationRunResult> {
    if (this.activeIds.has(a.id) || (a.pinnedSessionId && (this.activePins.has(a.pinnedSessionId) || this.deps.isBusy(a.pinnedSessionId)))) {
      return { ok: false, skipped: true, error: "Previous run still in progress" };
    }
    if (this.deps.canRun) {
      const gate = this.deps.canRun(a);
      if (!gate.allowed) {
        this.deps.storage.updateAutomationState(a.id, {
          lastRunAt: this.now(),
          lastOutcome: "skipped",
          lastError: gate.reason ?? "Budget limit reached",
        });
        return { ok: false, skipped: true, error: gate.reason ?? "Budget limit reached" };
      }
    }
    this.activeIds.add(a.id);
    // Different cron entries can share one chat. Reserve it across async preflight.
    if (a.pinnedSessionId) this.activePins.add(a.pinnedSessionId);
    try {
      // A rejected precheck must cost zero model requests, even for a full session.
      let slot: string | undefined;
      if (a.precheck?.trim() && this.deps.preflight) {
        const gate = await this.deps.preflight(a).catch(() => ({ exit: 1, slot: undefined }));
        if (gate.exit !== 0) {
          const error = "precheck failed: " + gate.exit;
          this.deps.storage.updateAutomationState(a.id, {lastRunAt: this.now(), lastOutcome: "skipped", lastError: error});
          return {ok:false, skipped:true, error};
        }
        slot = gate.slot;
      }
      if (a.precheck?.endsWith("# isolated-slots-v1") &&
          (!slot || (a.lastOutcome === "unverified" && a.lastError?.includes(slot)))) {
        return {ok:false, skipped:true, error:"Missing or unresolved isolated slot"};
      }
      const pinned = a.pinnedSessionId;
      const pinnedExists = pinned !== null && (!this.deps.hasSession || this.deps.hasSession(pinned));
      let pinnedTokens = pinnedExists ? this.deps.contextTokens(pinned) : 0;
      let reusable = pinnedExists
        && a.reuseSession
        && !this.deps.isBusy(pinned)
        && pinnedTokens < AUTOMATION_REUSE_CONTEXT_LIMIT;
      if (!slot && !reusable && pinnedExists && a.reuseSession && !this.deps.isBusy(pinned) && pinnedTokens >= AUTOMATION_REUSE_CONTEXT_LIMIT && this.deps.compactSession) {
        try {
          if (await this.deps.compactSession(pinned)) {
            pinnedTokens = this.deps.contextTokens(pinned);
            reusable = pinnedTokens < AUTOMATION_REUSE_CONTEXT_LIMIT;
          }
        } catch {
          /* fall through to fresh session */
        }
      }
      const sessionId = reusable
        ? pinned!
        : this.deps.createSession(a.cwd, `automation: ${a.name}`, a);
      if (!reusable) {
        this.deps.storage.updateAutomationState(a.id, { pinnedSessionId: sessionId });
      }
      this.deps.storage.updateAutomationState(a.id, {
        lastRunAt: this.now(),
        lastOutcome: "running",
        lastError: null,
      });
      let result: AutomationRunResult;
      try {
        result = await this.deps.run(a, sessionId, slot);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (result.ok) {
        this.retryCounts.delete(a.id);
        this.consecutiveErrors.delete(a.id);
      } else if (!result.skipped) {
        this.consecutiveErrors.set(a.id, (this.consecutiveErrors.get(a.id) ?? 0) + 1);
      }
      this.deps.storage.updateAutomationState(a.id, {
        lastRunAt: this.now(),
        lastOutcome: result.ok ? "succeeded" : result.outcome ?? (result.skipped ? "skipped" : "failed"),
        lastError: result.error ?? null,
      });
      return result;
    } finally {
      this.activeIds.delete(a.id);
      if (a.pinnedSessionId) this.activePins.delete(a.pinnedSessionId);
    }
  }
}
