import { retryTransient } from "@chorux/llm";
import { assertPublicHostname, parsePublicTarget } from "./public-bot-source";

export const BOT_WATCH_INTERVALS = [5, 15, 60, 360, 1440] as const;
export type BotWatchInterval = typeof BOT_WATCH_INTERVALS[number];
type WatchOutcome = "baseline" | "unchanged" | "changed" | "error";

export interface BotWatch {
  botId: string;
  url: string;
  intervalMinutes: BotWatchInterval;
  enabled: boolean;
  instruction?: string;
  autoAnalyze?: boolean;
  revision: number;
  nextCheckAt: number;
  lastCheckedAt?: number;
  outcome?: WatchOutcome;
  error?: string;
  baseline?: string;
}

export interface WatchChangeContext {
  url: string;
  details: string;
  instruction?: string;
  autoAnalyze: boolean;
}

export function configureBotWatch(botId: string, value: unknown, previous?: BotWatch, now = Date.now()): BotWatch {
  if (!value || typeof value !== "object") throw new Error("Enter a source and an interval.");
  const input = value as { url?: unknown; intervalMinutes?: unknown; enabled?: unknown; instruction?: unknown; autoAnalyze?: unknown };
  const parsed = parsePublicTarget(input.url);
  assertPublicHostname(parsed.hostname);
  parsed.hash = "";
  const url = parsed.href;
  const interval = BOT_WATCH_INTERVALS.find((candidate) => candidate === input.intervalMinutes);
  if (!interval || typeof input.enabled !== "boolean") throw new Error("Choose a valid check interval.");
  const instruction = typeof input.instruction === "string"
    ? (input.instruction.trim().slice(0, 500) || undefined)
    : previous?.instruction;
  const autoAnalyze = typeof input.autoAnalyze === "boolean" ? input.autoAnalyze : (previous?.autoAnalyze ?? true);
  const sameSource = url === previous?.url;
  const keepSchedule = sameSource && interval === previous.intervalMinutes && input.enabled === previous.enabled;
  const retained = sameSource ? previous : undefined;
  return {
    ...retained,
    botId, url, intervalMinutes: interval, enabled: input.enabled,
    ...(instruction ? { instruction } : { instruction: undefined }),
    autoAnalyze,
    revision: (previous?.revision ?? 0) + 1,
    nextCheckAt: keepSchedule ? previous.nextCheckAt : now,
  };
}

export function publicBotWatch(watch: BotWatch | undefined) {
  if (!watch) return null;
  const { baseline, ...status } = watch;
  return { ...status, hasBaseline: baseline !== undefined };
}

function normalizedText(text: string) {
  return text.trim().split(/\n+/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, 12_000);
}

function visibleChanges(previous: string, current: string) {
  const before = previous.split("\n");
  const after = current.split("\n");
  const added = after.filter((line) => !before.includes(line)).slice(0, 3);
  const removed = before.filter((line) => !after.includes(line)).slice(0, 3);
  const excerpt = (line: string) => line.slice(0, 300).replace(/([<>\[\]`])/g, "\\$1");
  return [
    ...(added.length ? ["### Added or edited", ...added.map((line) => "- " + excerpt(line))] : []),
    ...(removed.length ? ["### Removed or replaced", ...removed.map((line) => "- " + excerpt(line))] : []),
  ].join("\n");
}

interface WatchDeps {
  get: (botId: string) => BotWatch | undefined;
  commit: (watch: BotWatch, report?: string, change?: WatchChangeContext) => void;
  fetchSource: (url: string) => Promise<{ url: string; text: string }>;
  now?: () => number;
  retryBaseMs?: number;
}

const TRANSIENT_FETCH_RE = /(ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|fetch failed|socket hang up|timed out|timeout|network|\bHTTP\s+(?:408|425|429|5\d\d)\b)/i;

function detectBlockedOrAuthGate(finalUrl: string, targetUrl: string, text: string): string | undefined {
  try {
    const finalPath = new URL(finalUrl).pathname.toLowerCase();
    const targetPath = new URL(targetUrl).pathname.toLowerCase();
    if (/\/(login|signin|sign-in|auth|sso|challenge)(?:\/|$)/.test(finalPath) && finalPath !== targetPath) {
      return `Source redirected to a sign-in or auth gate (${finalPath}). Refresh sign-in before relying on updates.`;
    }
  } catch { /* ignore invalid URL */ }
  const clean = text.trim();
  if (clean.length < 480 && /\b(sign in|log in|enable javascript and cookies|verify you are human|access denied|attention required)\b/i.test(clean)) {
    return "Source returned an authentication wall or anti-bot block instead of page content; retaining previous snapshot.";
  }
  return undefined;
}

export class BotWatchRunner {
  private busy = new Set<string>();
  constructor(private deps: WatchDeps) {}

  async check(botId: string, manual = false): Promise<BotWatch | undefined> {
    const watch = this.deps.get(botId);
    const time = () => this.deps.now?.() ?? Date.now();
    if (!watch || this.busy.has(botId) || (!manual && (!watch.enabled || watch.nextCheckAt > time()))) return watch;
    this.busy.add(botId);
    try {
      let update: Pick<BotWatch, "outcome" | "baseline" | "error">;
      let report: string | undefined;
      let change: WatchChangeContext | undefined;
      const envBase = Number(process.env.CHORUX_RETRY_BASE_MS);
      const retryBaseMs = this.deps.retryBaseMs ?? (Number.isFinite(envBase) && envBase >= 0 ? Math.min(envBase, 1_500) : 1_500);
      try {
        const result = await retryTransient(
          () => this.deps.fetchSource(watch.url),
          {
            attempts: 3,
            baseDelayMs: retryBaseMs,
            maxDelayMs: 15_000,
            isRetryable: (err) => TRANSIENT_FETCH_RE.test(err instanceof Error ? err.message : String(err)),
          },
        );
        const baseline = normalizedText(result.text);
        if (!baseline) throw new Error("The page returned no readable text.");
        const gateError = detectBlockedOrAuthGate(result.url, watch.url, baseline);
        if (gateError) throw new Error(gateError);
        const outcome = watch.baseline === undefined ? "baseline"
          : baseline === watch.baseline ? "unchanged" : "changed";
        update = { baseline, outcome, error: undefined };
        if (outcome === "changed" && watch.baseline !== undefined) {
          const details = visibleChanges(watch.baseline, baseline);
          report = [
            "## Watched source changed",
            "Source: " + result.url,
            details || "The order or repetition of text on the page changed.",
          ].join("\n\n");
          change = {
            url: result.url,
            details: details || "Text order or repetition changed.",
            instruction: watch.instruction,
            autoAnalyze: watch.autoAnalyze !== false,
          };
        }
      } catch (err) {
        const error = String(err instanceof Error ? err.message : err).slice(0, 400);
        update = { baseline: watch.baseline, outcome: "error", error };
        if (watch.outcome !== "error") {
          report = ["## Could not check the watched source", "Source: " + watch.url, error,
            "The watch will retry at its next scheduled check."].join("\n\n");
        }
      }

      const current = this.deps.get(botId);
      if (current?.revision !== watch.revision) return current;
      const checkedAt = time();
      const isOfflineErr = update.outcome === "error" && Boolean(update.error && TRANSIENT_FETCH_RE.test(update.error));
      const nextDelayMs = isOfflineErr
        ? Math.min(current.intervalMinutes * 60_000, 60_000)
        : current.intervalMinutes * 60_000;
      const updated = {
        ...current, ...update, lastCheckedAt: checkedAt,
        nextCheckAt: checkedAt + nextDelayMs,
      };
      this.deps.commit(updated, report, change);
      return updated;
    } finally {
      this.busy.delete(botId);
    }
  }
}
