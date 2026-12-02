import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowRight, Camera, Check, ExternalLink, Globe2, Lock, Maximize2, Play, RefreshCw, X,
} from "lucide-react";
import { api, browserStreamUrl } from "./api";
import { classNames } from "./util";

export interface BrowserLiveState {
  open: boolean;
  url?: string;
  title?: string;
  profileLabel?: string;
}

interface Props {
  sessionId?: string;
  state?: BrowserLiveState;
  running?: boolean;
  compact?: boolean;
  onStateChange?: (state: BrowserLiveState) => void;
  onEnsureSession?: () => Promise<string | undefined>;
  onExpand?: () => void;
  onContinueInChat?: () => void;
  onSnapToChat?: (path: string, url?: string) => void;
}

const SPECIAL_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown",
]);

function modifierMask(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function mouseButtonName(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#]|$)/i.test(trimmed)) return `http://${trimmed}`;
  if (trimmed.includes(".") && !/\s/.test(trimmed)) return `https://${trimmed}`;
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

function openExternally(url: string) {
  if (isTauri()) {
    void invoke("open_external", { url }).catch(() => window.open(url, "_blank", "noopener"));
    return;
  }
  window.open(url, "_blank", "noopener");
}

export function LiveBrowserPanel({
  sessionId,
  state,
  running,
  compact,
  onStateChange,
  onEnsureSession,
  onExpand,
  onContinueInChat,
  onSnapToChat,
}: Props) {
  const [liveState, setLiveState] = useState<BrowserLiveState>(() => state ?? { open: false });
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [address, setAddress] = useState(state?.url ?? "");
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const [snapped, setSnapped] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const lastMoveAt = useRef(0);
  const stateRef = useRef(onStateChange);
  stateRef.current = onStateChange;

  useEffect(() => {
    if (!state) return;
    setLiveState(state);
    if (state.url) setAddress(state.url);
    if (!state.open) setFrameSrc(null);
  }, [state]);

  useEffect(() => {
    if (!sessionId || !liveState.open) return;
    const source = new EventSource(browserStreamUrl(sessionId));
    source.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as
          | { type: "frame"; data: string; width: number; height: number }
          | ({ type: "state" } & BrowserLiveState);
        if (msg.type === "frame") {
          setFrameSrc(`data:image/jpeg;base64,${msg.data}`);
          return;
        }
        if (msg.type === "state") {
          const next: BrowserLiveState = {
            open: msg.open,
            url: msg.url,
            title: msg.title,
            profileLabel: msg.profileLabel,
          };
          setLiveState(next);
          if (msg.url) setAddress(msg.url);
          if (!msg.open) setFrameSrc(null);
          stateRef.current?.(next);
        }
      } catch { /* ignore malformed SSE */ }
    };
    return () => {
      source.close();
    };
  }, [sessionId, liveState.open]);

  const viewportCoords = useCallback((clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: Math.max(0, Math.min(1440, Math.round(((clientX - rect.left) / rect.width) * 1440))),
      y: Math.max(0, Math.min(1000, Math.round(((clientY - rect.top) / rect.height) * 1000))),
    };
  }, []);

  const sendInput = useCallback(async (command: Record<string, unknown>, targetSessionId = sessionId) => {
    if (!targetSessionId) return;
    try {
      const res = await api.browserInput(targetSessionId, command);
      if (res.state) {
        setLiveState(res.state);
        if (res.state.url) setAddress(res.state.url);
        stateRef.current?.(res.state);
      }
      setError(null);
      return res;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }, [sessionId]);

  async function openAddress(raw: string) {
    const url = normalizeUrlInput(raw);
    if (!url) return;
    setBusy(true);
    setError(null);
    try {
      const targetSessionId = sessionId ?? await onEnsureSession?.();
      if (!targetSessionId) {
        setError("Could not start a browser session.");
        return;
      }
      if (liveState.open) {
        const res = await sendInput({ type: "navigate", url }, targetSessionId);
        if (res?.state?.url) setAddress(res.state.url);
      } else {
        const res = await api.openBrowser(targetSessionId, url);
        setLiveState(res.state);
        setAddress(res.state.url ?? url);
        stateRef.current?.(res.state);
      }
      stageRef.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSnap() {
    const res = await sendInput({ type: "snap" });
    if (res?.screenshotPath && onSnapToChat) {
      onSnapToChat(res.screenshotPath, liveState.url);
      setSnapped(true);
      window.setTimeout(() => setSnapped(false), 1800);
    }
  }

  return (
    <div className={classNames("live-browser", compact && "compact")}>
      <div className="live-browser-bar">
        <div className="live-browser-nav">
          <button
            type="button"
            className="icon-btn"
            title="Back"
            aria-label="Back"
            disabled={!liveState.open || busy}
            onClick={() => void sendInput({ type: "history", delta: -1 })}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Forward"
            aria-label="Forward"
            disabled={!liveState.open || busy}
            onClick={() => void sendInput({ type: "history", delta: 1 })}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Reload page"
            aria-label="Reload page"
            disabled={!liveState.open || busy}
            onClick={() => void sendInput({ type: "reload" })}
          >
            <RefreshCw size={12} className={busy ? "spin" : undefined} />
          </button>
        </div>

        <form
          className="live-browser-url"
          onSubmit={(event) => {
            event.preventDefault();
            void openAddress(address);
          }}
        >
          {liveState.url?.startsWith("https://") ? <Lock size={11} /> : <Globe2 size={11} />}
          <input
            type="text"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="Open URL in Chorux browser (e.g. threads.com)"
            aria-label="Built-in browser URL"
          />
        </form>

        <div className="live-browser-actions">
          {liveState.profileLabel && (
            <span className="live-browser-badge" title={`Using Vault profile: ${liveState.profileLabel}`}>
              {liveState.profileLabel}
            </span>
          )}
          {onSnapToChat && liveState.open && (
            <button
              type="button"
              className={classNames("ghost-mini", snapped && "active")}
              title="Send current browser screenshot to chat"
              onClick={() => void handleSnap()}
            >
              {snapped ? <Check size={12} /> : <Camera size={12} />}
            </button>
          )}
          {onContinueInChat && liveState.open && !running && (
            <button
              type="button"
              className="primary-mini live-browser-continue"
              title="Done signing in or viewing page? Tell Chorux to check and continue"
              onClick={onContinueInChat}
            >
              <Play size={11} />
              <span>Continue</span>
            </button>
          )}
          {liveState.url && (
            <button
              type="button"
              className="icon-btn"
              title="Open URL in system browser"
              onClick={() => openExternally(liveState.url!)}
            >
              <ExternalLink size={12} />
            </button>
          )}
          {onExpand && liveState.open && (
            <button
              type="button"
              className="icon-btn"
              title="Expand browser"
              aria-label="Expand browser"
              onClick={onExpand}
            >
              <Maximize2 size={12} />
            </button>
          )}
          {liveState.open && (
            <button
              type="button"
              className="icon-btn"
              title="Close built-in browser"
              aria-label="Close built-in browser"
              onClick={() => void sendInput({ type: "close" })}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {error && <div className="live-browser-error" role="alert">{error}</div>}

      <div
        ref={stageRef}
        className={classNames("live-browser-stage", focused && "focused", !liveState.open && "empty")}
        tabIndex={0}
        aria-label="Interactive Chorux browser viewport"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onContextMenu={(event) => event.preventDefault()}
        onPaste={(event) => {
          if (!liveState.open) return;
          const text = event.clipboardData?.getData("text");
          if (!text) return;
          event.preventDefault();
          void sendInput({ type: "text", text });
        }}
        onKeyDown={(event) => {
          if (!liveState.open) return;
          const mod = modifierMask(event);
          if ((mod & (2 | 4)) && event.key.toLowerCase() === "v") return; // let onPaste handle clipboard paste
          if (SPECIAL_KEYS.has(event.key) || (mod & (2 | 4))) {
            event.preventDefault();
            void sendInput({ type: "key", eventType: "keyDown", key: event.key, modifiers: mod });
            return;
          }
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            void sendInput({ type: "text", text: event.key });
          }
        }}
        onKeyUp={(event) => {
          if (!liveState.open) return;
          const mod = modifierMask(event);
          if (SPECIAL_KEYS.has(event.key) || (mod & (2 | 4))) {
            event.preventDefault();
            void sendInput({ type: "key", eventType: "keyUp", key: event.key, modifiers: mod });
          }
        }}
      >
        {liveState.open ? (
          frameSrc ? (
            <img
              ref={imgRef}
              src={frameSrc}
              alt={liveState.title || liveState.url || "Live browser"}
              draggable={false}
              onMouseMove={(event) => {
                const now = Date.now();
                if (now - lastMoveAt.current < 45) return;
                lastMoveAt.current = now;
                const pt = viewportCoords(event.clientX, event.clientY);
                if (pt) void sendInput({ type: "mouse", eventType: "mouseMoved", ...pt, modifiers: modifierMask(event) });
              }}
              onMouseDown={(event) => {
                stageRef.current?.focus();
                const pt = viewportCoords(event.clientX, event.clientY);
                if (pt) {
                  void sendInput({
                    type: "mouse",
                    eventType: "mousePressed",
                    ...pt,
                    button: mouseButtonName(event.button),
                    clickCount: Math.max(1, event.detail || 1),
                    modifiers: modifierMask(event),
                  });
                }
              }}
              onMouseUp={(event) => {
                const pt = viewportCoords(event.clientX, event.clientY);
                if (pt) {
                  void sendInput({
                    type: "mouse",
                    eventType: "mouseReleased",
                    ...pt,
                    button: mouseButtonName(event.button),
                    clickCount: 1,
                    modifiers: modifierMask(event),
                  });
                }
              }}
              onWheel={(event) => {
                const pt = viewportCoords(event.clientX, event.clientY);
                if (pt) {
                  void sendInput({
                    type: "wheel",
                    ...pt,
                    deltaX: Math.round(event.deltaX),
                    deltaY: Math.round(event.deltaY),
                  });
                }
              }}
            />
          ) : (
            <div className="live-browser-loading">
              <RefreshCw size={18} className="spin" />
              <span>Loading browser stream…</span>
              {liveState.url && <small>{liveState.url}</small>}
            </div>
          )
        ) : (
          <div className="live-browser-empty">
            <Globe2 size={24} />
            <strong>Built-in Browser</strong>
            <span>Open any website to browse or sign in locally with session state saved on your Mac.</span>
            <form
              className="live-browser-quick"
              onSubmit={(event) => {
                event.preventDefault();
                void openAddress(address);
              }}
            >
              <input
                type="text"
                value={address}
                onChange={(event) => setAddress(event.target.value)}
                placeholder="https://threads.com"
                aria-label="Open website URL"
              />
              <button type="submit" disabled={!address.trim() || busy}>Open</button>
            </form>
          </div>
        )}
      </div>
      {liveState.open && (
        <div className="live-browser-foot">
          <span>{liveState.title || liveState.url || "Live Chromium session"}</span>
          <em>{focused ? "Interactive · typing & clicks active" : "Click page to interact or sign in"}</em>
        </div>
      )}
    </div>
  );
}
