import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { dirname } from "node:path";
import { workerData } from "node:worker_threads";

const CHECK_INTERVAL_MS = 250;
const STEP_TIMEOUT_MS = 2_000;
const PAUSE_TIMEOUT_MS = 2_000;
const MAX_FRAMES = 40;
const BYTES_PER_MB = 1024 * 1024;

interface WorkerSettings {
  beat: Int32Array;
  path: string;
  maxBytes: number;
  stallMs: number;
  stalledRssBytes: number;
  runawayRssBytes: number;
  samples: number;
  sampleGapMs: number;
  episodeGapMs: number;
  maxEpisodes: number;
}

interface StallSample {
  afterMs: number;
  heapUsedMb?: number | null;
  heapTotalMb?: number | null;
  frames?: string[];
  paused?: false;
}

interface StallRecord {
  at: string;
  trigger: "stall" | "memory";
  stalledMs: number;
  rssMb: number;
  rssAfterMb: number;
  activeRuns: number;
  samples?: StallSample[];
  recoveredAfterMs?: number;
}

const settings = workerData as WorkerSettings;
const { beat } = settings;

function appendRecord(record: StallRecord): void {
  mkdirSync(dirname(settings.path), { recursive: true, mode: 0o700 });
  let size = 0;
  try { size = statSync(settings.path).size; } catch { /* file does not exist yet */ }
  if (size >= settings.maxBytes) {
    try { renameSync(settings.path, `${settings.path}.1`); } catch { /* ignore rotation race */ }
  }
  appendFileSync(settings.path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(settings.path, 0o600); } catch { /* ignore on non-POSIX */ }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryInspectorSamples(startedAt: number): Promise<StallSample[] | undefined> {
  const session = new Session() as Session & { connectToMainThread?: () => void };
  if (typeof session.connectToMainThread !== "function") return undefined;

  const samples: StallSample[] = [];
  const scriptUrls = new Map<string, string>();
  session.on("Debugger.scriptParsed", (msg: { params?: { scriptId?: string; url?: string } }) => {
    if (msg.params?.scriptId && msg.params?.url) scriptUrls.set(msg.params.scriptId, msg.params.url);
  });

  type PausedFrame = { functionName?: string; url?: string; location: { scriptId: string; lineNumber: number } };
  let claim: ((frames: PausedFrame[]) => void) | null = null;
  session.on("Debugger.paused", (msg: { params?: { callFrames?: PausedFrame[] } }) => {
    const waiting = claim;
    claim = null;
    if (waiting) waiting(msg.params?.callFrames ?? []);
    else void session.post("Debugger.resume").catch(() => undefined);
  });

  const nextPause = () => new Promise<PausedFrame[] | null>((resolve) => {
    const timer = setTimeout(() => { claim = null; resolve(null); }, PAUSE_TIMEOUT_MS);
    claim = (frames) => { clearTimeout(timer); resolve(frames); };
  });

  const withTimeout = <T>(promise: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("inspector step timeout")), STEP_TIMEOUT_MS);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (err) => { clearTimeout(timer); reject(err); });
  });

  try {
    session.connectToMainThread();
    await withTimeout(session.post("Debugger.enable"));
    for (let i = 0; i < settings.samples; i++) {
      if (i > 0) await delay(settings.sampleGapMs);
      const paused = nextPause();
      session.post("Debugger.pause").catch(() => undefined);
      const frames = await paused;
      if (!frames) {
        samples.push({ afterMs: Date.now() - startedAt, paused: false });
        continue;
      }
      try {
        const heap = await withTimeout(session.post("Runtime.getHeapUsage")) as unknown as { usedSize?: number; totalSize?: number };
        samples.push({
          afterMs: Date.now() - startedAt,
          heapUsedMb: typeof heap.usedSize === "number" ? Math.round(heap.usedSize / BYTES_PER_MB) : null,
          heapTotalMb: typeof heap.totalSize === "number" ? Math.round(heap.totalSize / BYTES_PER_MB) : null,
          frames: frames.slice(0, MAX_FRAMES).map((f) => {
            const url = f.url || scriptUrls.get(f.location.scriptId) || "<unknown>";
            return `${f.functionName || "(anonymous)"} @ ${url}:${f.location.lineNumber + 1}`;
          }),
        });
      } finally {
        await withTimeout(session.post("Debugger.resume")).catch(() => undefined);
      }
    }
    return samples;
  } catch {
    return samples.length ? samples : undefined;
  } finally {
    await withTimeout(session.post("Debugger.disable")).catch(() => undefined);
    try { (session as Session & { disconnect?: () => void }).disconnect?.(); } catch { /* ignore */ }
  }
}

let lastBeat = Atomics.load(beat, 0);
let beatChangedAt = Date.now();
let episodeCount = 0;
let windowStartedAt = 0;
let lastEpisodeAt = 0;
let activeStallStart = 0;

function canRecordEpisode(now: number): boolean {
  if (now - windowStartedAt >= settings.episodeGapMs) {
    windowStartedAt = now;
    episodeCount = 0;
  }
  if (episodeCount >= settings.maxEpisodes) return false;
  if (lastEpisodeAt && now - lastEpisodeAt < Math.min(30_000, settings.episodeGapMs)) return false;
  return true;
}

async function monitorLoop(): Promise<void> {
  while (true) {
    await delay(CHECK_INTERVAL_MS);
    const now = Date.now();
    const curBeat = Atomics.load(beat, 0);
    const rssMb = Atomics.load(beat, 1);
    const activeRuns = Atomics.load(beat, 2);
    const rssBytes = rssMb * BYTES_PER_MB;

    if (curBeat !== lastBeat) {
      if (activeStallStart > 0 && now - activeStallStart >= settings.stallMs) {
        try {
          appendRecord({
            at: new Date(now).toISOString(),
            trigger: "stall",
            stalledMs: now - activeStallStart,
            rssMb,
            rssAfterMb: rssMb,
            activeRuns,
            recoveredAfterMs: now - activeStallStart,
          });
        } catch { /* ignore logging failure */ }
      }
      lastBeat = curBeat;
      beatChangedAt = now;
      activeStallStart = 0;
      if (rssBytes < settings.runawayRssBytes || !canRecordEpisode(now)) continue;
      episodeCount++;
      lastEpisodeAt = now;
      const samples = await tryInspectorSamples(now);
      const rssAfterMb = Atomics.load(beat, 1);
      try {
        appendRecord({
          at: new Date(now).toISOString(),
          trigger: "memory",
          stalledMs: 0,
          rssMb,
          rssAfterMb,
          activeRuns,
          ...(samples ? { samples } : {}),
        });
      } catch { /* ignore */ }
      continue;
    }

    const stalledMs = now - beatChangedAt;
    if (stalledMs < settings.stallMs) continue;
    if (activeStallStart === 0) activeStallStart = beatChangedAt;
    if (!canRecordEpisode(now)) continue;

    const trigger: "stall" | "memory" = rssBytes >= settings.stalledRssBytes ? "memory" : "stall";
    episodeCount++;
    lastEpisodeAt = now;
    const samples = await tryInspectorSamples(now);
    const rssAfterMb = Atomics.load(beat, 1);
    try {
      appendRecord({
        at: new Date(now).toISOString(),
        trigger,
        stalledMs: Date.now() - beatChangedAt,
        rssMb,
        rssAfterMb,
        activeRuns,
        ...(samples ? { samples } : {}),
      });
    } catch { /* ignore */ }
  }
}

void monitorLoop();
