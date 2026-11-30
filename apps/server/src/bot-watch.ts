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
      try {
        const result = await this.deps.fetchSource(watch.url);
        const baseline = normalizedText(result.text);
        if (!baseline) throw new Error("The page returned no readable text.");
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
      const updated = {
        ...current, ...update, lastCheckedAt: checkedAt,
        nextCheckAt: checkedAt + current.intervalMinutes * 60_000,
      };
      this.deps.commit(updated, report, change);
      return updated;
    } finally {
      this.busy.delete(botId);
    }
  }
}
