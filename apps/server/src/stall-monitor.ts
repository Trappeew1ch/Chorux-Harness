import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

declare const CHORUX_COMPILED_SIDECAR: boolean | undefined;

const BEAT_INTERVAL_MS = 250;
const GIB = 1024 ** 3;
const STACKS_FILE = "main-stall-stacks.ndjson";

const workerEntry = typeof CHORUX_COMPILED_SIDECAR !== "undefined" && CHORUX_COMPILED_SIDECAR
  ? new URL("./apps/server/src/stall-monitor-worker.js", import.meta.url)
  : new URL("./stall-monitor-worker.ts", import.meta.url);

export interface StallMonitorThresholds {
  stallMs: number;
  stalledRssBytes: number;
  runawayRssBytes: number;
  samples: number;
  sampleGapMs: number;
  episodeGapMs: number;
  maxEpisodes: number;
  maxBytes: number;
}

export const STALL_MONITOR_DEFAULTS: StallMonitorThresholds = {
  stallMs: 3_000,
  stalledRssBytes: 1.5 * GIB,
  runawayRssBytes: 3 * GIB,
  samples: 5,
  sampleGapMs: 1_000,
  episodeGapMs: 10 * 60_000,
  maxEpisodes: 3,
  maxBytes: 256 * 1024,
};

export function mainStallStacksPath(logsDirectory: string): string {
  return join(logsDirectory, STACKS_FILE);
}

/** Append one stall/memory episode record with atomic size rotation and 0600 permissions. */
export function appendStallRecord(
  filePath: string,
  record: Record<string, unknown>,
  maxBytes = STALL_MONITOR_DEFAULTS.maxBytes,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  let size = 0;
  try { size = statSync(filePath).size; } catch { /* file does not exist yet */ }
  if (size >= maxBytes) {
    try { renameSync(filePath, `${filePath}.1`); } catch { /* ignore rotation race */ }
  }
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch { /* ignore on non-POSIX */ }
}

export class MainStallStackMonitor {
  private constructor(
    private readonly worker: Worker | null,
    private readonly timer: ReturnType<typeof setInterval> | null,
  ) {}

  static start(options: {
    logsDirectory: string;
    activeRuns?: () => number;
    thresholds?: Partial<StallMonitorThresholds>;
  }): MainStallStackMonitor {
    if (process.env.CHORUX_DISABLE_STALL_MONITOR === "1" || process.env.NODE_ENV === "test") {
      return new MainStallStackMonitor(null, null);
    }
    const beat = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
    Atomics.store(beat, 1, Math.round(process.memoryUsage().rss / (1024 * 1024)));
    let worker: Worker;
    try {
      worker = new Worker(workerEntry, {
        workerData: {
          ...STALL_MONITOR_DEFAULTS,
          ...options.thresholds,
          beat,
          path: mainStallStacksPath(options.logsDirectory),
        },
      });
      worker.unref();
      worker.once("error", (err) => {
        console.warn("[chorux] stall monitor stopped:", err instanceof Error ? err.message : String(err));
      });
    } catch {
      return new MainStallStackMonitor(null, null);
    }
    const timer = setInterval(() => {
      Atomics.add(beat, 0, 1);
      Atomics.store(beat, 1, Math.round(process.memoryUsage().rss / (1024 * 1024)));
      if (options.activeRuns) Atomics.store(beat, 2, options.activeRuns());
    }, BEAT_INTERVAL_MS);
    timer.unref?.();
    return new MainStallStackMonitor(worker, timer);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.worker) void this.worker.terminate().catch(() => undefined);
  }
}
