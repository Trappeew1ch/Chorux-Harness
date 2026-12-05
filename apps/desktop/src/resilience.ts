import { useEffect, useState } from "react";

export type ResumeReason = "wake" | "online" | "visible" | "focus";

const resumeListeners = new Set<(reason: ResumeReason) => void>();
const healthListeners = new Set<() => void>();
const brokenStreams = new Set<symbol>();

let monitorStarted = false;
let lastResumeEmitAt = 0;
let lastHeartbeatAt = Date.now();
let offlineNow = typeof navigator !== "undefined" ? navigator.onLine === false : false;

function notifyHealth(): void {
  for (const fn of [...healthListeners]) {
    try { fn(); } catch { /* ignore */ }
  }
}

function emitResume(reason: ResumeReason, force = false): void {
  const t = Date.now();
  if (!force && reason !== "online" && reason !== "wake" && t - lastResumeEmitAt < 1_500) {
    return;
  }
  lastResumeEmitAt = t;
  for (const fn of [...resumeListeners]) {
    try { fn(reason); } catch { /* ignore */ }
  }
}

function ensureMonitorStarted(): void {
  if (monitorStarted || typeof window === "undefined") return;
  monitorStarted = true;
  lastHeartbeatAt = Date.now();

  window.addEventListener("online", () => {
    offlineNow = false;
    notifyHealth();
    emitResume("online", true);
  });
  window.addEventListener("offline", () => {
    offlineNow = true;
    notifyHealth();
  });
  window.addEventListener("focus", () => {
    if (!document.hidden) emitResume("focus");
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) emitResume("visible");
  });

  // Wall-clock sleep jump detector (~4s cadence). If the laptop slept >20s, immediately wake SSE streams.
  window.setInterval(() => {
    const t = Date.now();
    const gap = t - lastHeartbeatAt;
    lastHeartbeatAt = t;
    if (gap > 20_000) {
      emitResume("wake", true);
    }
  }, 4_000);
}

/** Subscribe to MacBook wake, network recovery, tab foreground, or focus resume events. */
export function onClientResume(listener: (reason: ResumeReason) => void): () => void {
  ensureMonitorStarted();
  resumeListeners.add(listener);
  return () => {
    resumeListeners.delete(listener);
  };
}

/** Live online / local-SSE reconnection health for quiet header/banner pills. */
export function useConnectionHealth(): { online: boolean; reconnecting: boolean } {
  const [snap, setSnap] = useState(() => ({
    online: !offlineNow,
    reconnecting: brokenStreams.size > 0,
  }));

  useEffect(() => {
    ensureMonitorStarted();
    const update = () => {
      setSnap({
        online: !offlineNow,
        reconnecting: brokenStreams.size > 0,
      });
    };
    healthListeners.add(update);
    update();
    return () => {
      healthListeners.delete(update);
    };
  }, []);

  return snap;
}

export interface ResilientSseOptions {
  /** Called whenever a fresh connection opens (both initial connect and reconnects). */
  onOpen?: (reconnected: boolean) => void;
  /** Default unnamed SSE `message` events. */
  onMessage?: (ev: MessageEvent) => void;
  /** Named SSE event listeners (e.g. `chorux`, `ready`, `caught-up`). */
  events?: Record<string, (ev: MessageEvent) => void>;
  /** Optional cursor extractor fallback when server SSE frames omit `id:`. */
  cursorOf?: (ev: MessageEvent) => string | undefined;
  /** Called on transient SSE error. */
  onError?: () => void;
  /** Heartbeat staleness threshold (ms). 0 disables heartbeat staleness check (for streams without `ping`). */
  staleTimeoutMs?: number;
  /** Report disconnected stream to global connection-health badge (default true). */
  trackHealth?: boolean;
}

export function appendAfterCursor(url: string, cursor: string): string {
  const sep = url.includes("?") ? "&" : "?";
  const cleaned = url.replace(/([?&])after=[^&]*(&|$)/, (_, prefix: string, trailing: string) => (trailing ? prefix : ""));
  const joiner = cleaned.includes("?") ? "&" : sep === "?" && !cleaned.includes("?") ? "?" : "&";
  return `${cleaned}${cleaned.endsWith("?") || cleaned.endsWith("&") ? "" : joiner}after=${encodeURIComponent(cursor)}`;
}

/**
 * Self-healing wrapper around EventSource designed for MacBook lid sleep/wake and Wi-Fi roaming:
 * - Resets & reconnects stalled/half-open WKWebView EventSources on wake, online restore, or missed heartbeats
 * - Retries cleanly with capped backoff if EventSource drops with CLOSED state
 */
export function openResilientEventSource(
  url: string,
  opts: ResilientSseOptions,
): { close: () => void } {
  ensureMonitorStarted();
  const streamToken = Symbol(url);
  let closed = false;
  let source: EventSource | null = null;
  let retryTimer: number | null = null;
  let wakeVerifyTimer: number | null = null;
  let staleTimer: number | null = null;
  let openedOnce = false;
  let lastActivityAt = Date.now();
  let errCount = 0;
  let lastCursor: string | undefined;

  const trackHealth = opts.trackHealth !== false;
  const staleMs = opts.staleTimeoutMs ?? 45_000;

  const markBroken = (broken: boolean) => {
    if (!trackHealth) return;
    const had = brokenStreams.has(streamToken);
    if (broken && !had) {
      brokenStreams.add(streamToken);
      notifyHealth();
    } else if (!broken && had) {
      brokenStreams.delete(streamToken);
      notifyHealth();
    }
  };

  const clearTimers = () => {
    if (retryTimer !== null) { window.clearTimeout(retryTimer); retryTimer = null; }
    if (wakeVerifyTimer !== null) { window.clearTimeout(wakeVerifyTimer); wakeVerifyTimer = null; }
    if (staleTimer !== null) { window.clearInterval(staleTimer); staleTimer = null; }
  };

  const detachSource = () => {
    if (!source) return;
    try { source.close(); } catch { /* ignore */ }
    source = null;
  };

  const scheduleReconnect = (immediate = false) => {
    if (closed || retryTimer !== null) return;
    const base = offlineNow
      ? 30_000
      : immediate
        ? 220
        : Math.min(12_000, 600 * 2 ** Math.min(errCount, 4));
    // Randomized jitter prevents simultaneous wake storms across open streams.
    const jitter = immediate ? 0.55 + Math.random() * 1.45 : 0.7 + Math.random() * 0.6;
    const delay = Math.max(100, Math.round(base * jitter));
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (!closed) connect();
    }, delay);
  };

  const recordCursor = (ev: MessageEvent) => {
    if (typeof ev.lastEventId === "string" && ev.lastEventId) {
      lastCursor = ev.lastEventId;
      return;
    }
    const extracted = opts.cursorOf?.(ev);
    if (extracted) lastCursor = extracted;
  };

  const touch = () => {
    lastActivityAt = Date.now();
  };

  const connect = () => {
    if (closed) return;
    detachSource();
    if (retryTimer !== null) { window.clearTimeout(retryTimer); retryTimer = null; }
    touch();
    const targetUrl = openedOnce && lastCursor ? appendAfterCursor(url, lastCursor) : url;
    const es = new EventSource(targetUrl);
    source = es;

    es.addEventListener("open", () => {
      if (closed || source !== es) return;
      const reconnected = openedOnce;
      openedOnce = true;
      errCount = 0;
      touch();
      markBroken(false);
      opts.onOpen?.(reconnected);
    });

    es.addEventListener("ping", () => touch());
    es.addEventListener("ready", () => touch());
    es.addEventListener("caught-up", () => touch());

    if (opts.onMessage) {
      const fn = opts.onMessage;
      es.onmessage = (ev) => {
        if (closed || source !== es) return;
        touch();
        recordCursor(ev);
        fn(ev);
      };
    }

    if (opts.events) {
      for (const [name, fn] of Object.entries(opts.events)) {
        es.addEventListener(name, (raw) => {
          if (closed || source !== es) return;
          touch();
          const me = raw as MessageEvent;
          recordCursor(me);
          fn(me);
        });
      }
    }

    es.addEventListener("error", () => {
      if (closed || source !== es) return;
      errCount++;
      if (errCount >= 2 || offlineNow) markBroken(true);
      opts.onError?.();
      if (es.readyState === EventSource.CLOSED) {
        detachSource();
        scheduleReconnect(false);
      }
    });
  };

  const unsubResume = onClientResume((reason) => {
    if (closed) return;
    if (reason === "online" || !source || source.readyState === EventSource.CLOSED) {
      errCount = 0;
      scheduleReconnect(true);
      return;
    }
    if (reason === "wake") {
      // Only after an actual sleep gap: if no ping/event arrived recently, reset the half-open socket cleanly.
      const before = lastActivityAt;
      if (wakeVerifyTimer !== null) window.clearTimeout(wakeVerifyTimer);
      wakeVerifyTimer = window.setTimeout(() => {
        wakeVerifyTimer = null;
        if (closed) return;
        const stalled = Date.now() - Math.max(before, lastActivityAt) >= 18_000;
        if (!source || source.readyState !== EventSource.OPEN || stalled) {
          errCount = 0;
          scheduleReconnect(true);
        }
      }, 2_500);
    }
  });

  if (staleMs > 0) {
    staleTimer = window.setInterval(() => {
      if (closed || !source) return;
      if (source.readyState === EventSource.CLOSED || Date.now() - lastActivityAt > staleMs) {
        markBroken(true);
        scheduleReconnect(true);
      }
    }, 10_000);
  }

  connect();

  return {
    close: () => {
      closed = true;
      unsubResume();
      clearTimers();
      detachSource();
      markBroken(false);
    },
  };
}
