/**
 * Lightweight OS sleep/wake detector using wall-clock jump detection on an
 * unref'd interval so sleeping a laptop across minutes or hours is detected
 * cleanly across Chorux engine runs, streams, loops, and connectors without
 * keeping test or CLI processes alive.
 */

const listeners = new Set<(gapMs: number) => void>();
let started = false;
let lastTickAt = Date.now();
let lastWakeAt = 0;

function ensureStarted(): void {
  if (started) return;
  started = true;
  lastTickAt = Date.now();
  const timer = setInterval(() => {
    const nowMs = Date.now();
    const gap = nowMs - lastTickAt;
    lastTickAt = nowMs;
    if (gap > 15_000) {
      notifySystemWake(gap);
    }
  }, 2_000);
  timer.unref?.();
}

/** Timestamp (epoch ms) of the latest detected OS wake or manual wake signal. */
export function lastSystemWakeAt(): number {
  return lastWakeAt;
}

/** Notify all subscribers that the system woke after an idle/sleep gap. */
export function notifySystemWake(gapMs = 60_000): void {
  lastWakeAt = Date.now();
  lastTickAt = lastWakeAt;
  for (const fn of [...listeners]) {
    try {
      fn(gapMs);
    } catch {
      /* isolate listener errors */
    }
  }
}

/** Subscribe to OS sleep/wake recovery notifications. Returns an unsubscribe callback. */
export function onSystemWake(listener: (gapMs: number) => void): () => void {
  ensureStarted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
