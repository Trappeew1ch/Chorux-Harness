import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity, ArrowLeft, ArrowRight, Camera, Check, Circle, ExternalLink, Globe2, Lock, Maximize2, Play, Plus, RefreshCw, ShieldAlert, Square, X,
} from "lucide-react";
import { api, browserStreamUrl } from "./api";
import { openResilientEventSource } from "./resilience";
import type { BrowserActionInfo, BrowserLiveState, BrowserTabInfo, TeachRecording } from "./types";
import { classNames } from "./util";

export type { BrowserLiveState };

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

interface LiveFrame {
  data: string;
  width: number;
  height: number;
  browserId: string;
  tabId: string;
}

interface FramePoint {
  x: number;
  y: number;
  browserId: string;
  tabId: string;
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

function tabDisplayName(tab: BrowserTabInfo): string {
  if (tab.label) return tab.label;
  if (tab.title?.trim()) return tab.title.trim();
  if (tab.url) {
    try {
      return new URL(tab.url).hostname.replace(/^www\./, "");
    } catch {
      return tab.url;
    }
  }
  return tab.tabId || "New tab";
}

function formatActionTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
  const [frame, setFrame] = useState<LiveFrame | null>(null);
  const [address, setAddress] = useState(state?.url ?? "");
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const [snapped, setSnapped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actions, setActions] = useState<BrowserActionInfo[]>(() => state?.recentActions ?? []);
  const [overlayAction, setOverlayAction] = useState<BrowserActionInfo | null>(null);
  const [showActivity, setShowActivity] = useState(false);
  const [recordingActive, setRecordingActive] = useState(false);
  const [recording, setRecording] = useState<TeachRecording | null>(null);
  const [teachName, setTeachName] = useState("");
  const [teachSaving, setTeachSaving] = useState(false);
  const [teachSavedLabel, setTeachSavedLabel] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId || !liveState.open) {
      setRecordingActive(false);
      return;
    }
    void api.browserRecording(sessionId).then((res) => {
      setRecordingActive(res.active);
      setRecording(res.recording);
    }).catch(() => undefined);
  }, [sessionId, liveState.open]);

  async function toggleTeachRecording() {
    if (!sessionId) return;
    if (recordingActive) {
      const res = await api.browserRecordingStop(sessionId).catch(() => null);
      setRecordingActive(false);
      if (res?.recording) setRecording(res.recording);
      return;
    }
    setTeachSavedLabel(null);
    const res = await api.browserRecordingStart(sessionId, teachName.trim() || undefined).catch(() => null);
    if (res) {
      setRecordingActive(res.active);
      setRecording(res.recording);
    }
  }

  async function saveTaughtSkill() {
    if (!sessionId || teachSaving) return;
    setTeachSaving(true);
    try {
      const compiled = await api.browserRecordingCompile(sessionId, { name: teachName.trim() || undefined });
      setRecordingActive(false);
      setRecording(null);
      setTeachName("");
      setTeachSavedLabel(`Saved skill "${compiled.name}" (${compiled.slug})`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save skill.");
    } finally {
      setTeachSaving(false);
    }
  }

  const imgRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const lastMoveAt = useRef(0);
  const inputQueue = useRef<Promise<unknown>>(Promise.resolve());
  const pendingInputs = useRef(0);
  const pressedButtons = useRef(new Map<number, { point: FramePoint; clickCount: number }>());
  const overlayTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stateRef = useRef(onStateChange);
  stateRef.current = onStateChange;

  useEffect(() => () => {
    if (overlayTimer.current) clearTimeout(overlayTimer.current);
  }, []);

  useEffect(() => {
    if (!state) return;
    setLiveState(state);
    if (state.url) setAddress(state.url);
    if (state.recentActions?.length) setActions(state.recentActions);
    if (!state.open) {
      setFrame(null);
      setOverlayAction(null);
    }
  }, [state]);

  const showLiveAction = useCallback((act: BrowserActionInfo) => {
    if (act.status !== "running") {
      setActions((prev) => {
        const next = prev[prev.length - 1]?.at === act.at && prev[prev.length - 1]?.action === act.action
          ? [...prev.slice(0, -1), act]
          : [...prev, act];
        return next.slice(-12);
      });
    }
    if (act.x !== undefined && act.y !== undefined) {
      setOverlayAction(act);
      if (overlayTimer.current) clearTimeout(overlayTimer.current);
      overlayTimer.current = setTimeout(() => setOverlayAction(null), 2200);
    }
  }, []);

  useEffect(() => {
    if (!sessionId || !liveState.open) return;
    const source = openResilientEventSource(browserStreamUrl(sessionId, "live"), {
      staleTimeoutMs: 50_000,
      trackHealth: false,
      onMessage: (event) => {
        try {
          const msg = JSON.parse(event.data) as
            | ({ type: "frame" } & LiveFrame)
            | { type: "thumb"; data: string }
            | { type: "action"; action: BrowserActionInfo }
            | ({ type: "state" } & BrowserLiveState);
          if (msg.type === "frame") {
            if (msg.width > 0 && msg.height > 0) setFrame(msg);
            return;
          }
          if (msg.type === "action") {
            showLiveAction(msg.action);
            return;
          }
          if (msg.type === "state") {
            const next: BrowserLiveState = {
              open: msg.open,
              url: msg.url,
              title: msg.title,
              profileLabel: msg.profileLabel,
              tabs: msg.tabs,
              activeTabId: msg.activeTabId,
              activeBrowserId: msg.activeBrowserId,
              browserCount: msg.browserCount,
              lastAction: msg.lastAction,
              recentActions: msg.recentActions,
              thumbAt: msg.thumbAt,
              attentionReason: msg.attentionReason,
            };
            setLiveState(next);
            if (msg.url !== undefined) setAddress(msg.url ?? "");
            if (msg.recentActions) setActions(msg.recentActions);
            if (msg.lastAction) showLiveAction(msg.lastAction);
            if (!msg.open) {
              setFrame(null);
              setOverlayAction(null);
            }
            stateRef.current?.(next);
          }
        } catch { /* ignore malformed SSE */ }
      },
    });
    return () => {
      source.close();
    };
  }, [sessionId, liveState.open, liveState.activeBrowserId, showLiveAction]);

  const visibleFrame = frame?.tabId === liveState.activeTabId && frame?.browserId === liveState.activeBrowserId
    ? frame : null;

  function viewportCoords(clientX: number, clientY: number): FramePoint | null {
    const img = imgRef.current;
    if (!visibleFrame || !img?.naturalWidth) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const { width, height, browserId, tabId } = visibleFrame;
    return {
      x: Math.max(0, Math.min(width - 1, (clientX - rect.left) / rect.width * width)),
      y: Math.max(0, Math.min(height - 1, (clientY - rect.top) / rect.height * height)),
      browserId, tabId,
    };
  }

  const sendInput = useCallback((command: Record<string, unknown>, targetSessionId = sessionId) => {
    if (!targetSessionId) return Promise.resolve(undefined);
    const hover = command.type === "mouse" && command.eventType === "mouseMoved";
    if (hover && !command.buttons && pendingInputs.current) return Promise.resolve(undefined);
    pendingInputs.current++;
    const request = inputQueue.current.then(async () => {
      try {
        const res = await api.browserInput(targetSessionId, command);
        if (hover) return res;
        if (res.state) {
          setLiveState(res.state);
          if (res.state.url !== undefined && document.activeElement !== urlInputRef.current) setAddress(res.state.url);
          if (!res.state.open) setFrame(null);
          stateRef.current?.(res.state);
        }
        setError(null);
        return res;
      } catch (err) {
        if (!hover) setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        pendingInputs.current--;
      }
    });
    inputQueue.current = request;
    return request;
  }, [sessionId]);

  function releaseButton(event: React.MouseEvent<HTMLImageElement>, button = event.button, cancelled = false) {
    const pressed = pressedButtons.current.get(button);
    if (!pressed) return;
    pressedButtons.current.delete(button);
    const point = viewportCoords(event.clientX, event.clientY);
    const sameTab = point && point.tabId === pressed.point.tabId && point.browserId === pressed.point.browserId;
    void sendInput({
      type: "mouse",
      eventType: "mouseReleased",
      ...(sameTab ? point : pressed.point),
      button: mouseButtonName(button),
      buttons: cancelled ? 0 : event.buttons,
      clickCount: cancelled ? 0 : pressed.clickCount,
      modifiers: modifierMask(event),
    });
  }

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

  async function handleNewTab() {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      await sendInput({ type: "tab_new" });
      setAddress("");
      window.setTimeout(() => urlInputRef.current?.focus(), 40);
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

  async function handleContinue() {
    await sendInput({ type: "clear_attention" });
    onContinueInChat?.();
  }

  const tabs = liveState.tabs ?? [];
  const activeAct = liveState.lastAction;

  return (
    <div className={classNames("live-browser", compact && "compact")}>
      {liveState.open && !compact && (
        <div className="live-browser-tabs" role="tablist" aria-label="Browser tabs">
          <div className="live-browser-tabs-scroll">
            {(tabs.length > 0 ? tabs : [{ tabId: "t1", url: liveState.url, title: liveState.title, active: true }]).map((tab) => (
              <div
                key={`${tab.browserId ?? "default"}:${tab.tabId}`}
                role="tab"
                aria-selected={tab.active}
                className={classNames("live-browser-tab", tab.active && "active", tab.working && "working")}
              >
                <button
                  type="button"
                  className="live-browser-tab-btn"
                  title={tab.url || tabDisplayName(tab)}
                  onClick={() => void sendInput({ type: "tab_switch", tabId: tab.tabId, browserId: tab.browserId })}
                >
                  {tab.working && <span className="browser-live-dot" />}
                  <span className="live-browser-tab-label">{tabDisplayName(tab)}</span>
                </button>
                <button
                  type="button"
                  className="live-browser-tab-close"
                  title="Close tab"
                  aria-label={`Close ${tabDisplayName(tab)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void sendInput({ type: "tab_close", tabId: tab.tabId, browserId: tab.browserId });
                  }}
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="live-browser-tab-add"
            title="New browser tab"
            aria-label="New browser tab"
            disabled={busy}
            onClick={() => void handleNewTab()}
          >
            <Plus size={12} />
          </button>
        </div>
      )}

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
            ref={urlInputRef}
            type="text"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="Open URL in Chorux browser (e.g. threads.com)"
            aria-label="Built-in browser URL"
          />
        </form>

        <div className="live-browser-actions">
          {liveState.profileLabel && (
            <span className="live-browser-badge" title={`Using profile: ${liveState.profileLabel}`}>
              {liveState.profileLabel}
            </span>
          )}
          {liveState.open && !compact && (
            <button
              type="button"
              className={classNames("ghost-mini live-activity-btn", showActivity && "active")}
              title="Toggle live browser activity feed"
              onClick={() => setShowActivity((v) => !v)}
            >
              <Activity size={11} />
              {actions.length > 0 && <span>{actions.length}</span>}
            </button>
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
          {sessionId && liveState.open && !compact && (
            <button
              type="button"
              className={classNames("ghost-mini teach-rec-btn", recordingActive && "recording")}
              title={recordingActive ? "Stop recording steps (Teach-a-Task)" : "Record actions to create a reusable Skill"}
              onClick={() => void toggleTeachRecording()}
            >
              {recordingActive ? <Square size={10} /> : <Circle size={10} />}
              <span>{recordingActive ? "Stop" : "Teach"}</span>
            </button>
          )}
          {onContinueInChat && liveState.open && !running && !liveState.attentionReason && (
            <button
              type="button"
              className="primary-mini live-browser-continue"
              title="Done signing in or viewing page? Tell Chorux to check and continue"
              onClick={() => void handleContinue()}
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

      {liveState.open && !recordingActive && recording && recording.steps.length > 0 && (
        <div className="computer-teach-bar">
          <span>Recorded {recording.steps.length} steps</span>
          <input
            value={teachName}
            placeholder="Skill name (e.g. post-update)"
            onChange={(e) => setTeachName(e.target.value)}
          />
          <button type="button" className="primary-mini" disabled={teachSaving} onClick={() => void saveTaughtSkill()}>
            {teachSaving ? "Saving…" : "Save as Skill"}
          </button>
          <button type="button" className="ghost-mini" onClick={() => setRecording(null)}>Discard</button>
        </div>
      )}

      {teachSavedLabel && <div className="computer-teach-saved">{teachSavedLabel}</div>}

      {liveState.attentionReason && (
        <div className="live-browser-attention" role="status">
          <ShieldAlert size={13} />
          <span>{liveState.attentionReason}</span>
          {onContinueInChat && !running && (
            <button type="button" className="primary-mini" onClick={() => void handleContinue()}>
              Done · Resume
            </button>
          )}
        </div>
      )}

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
          if ((mod & (2 | 4)) && event.key.toLowerCase() === "v") return;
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
          visibleFrame ? (
            <div
              className="live-browser-canvas-wrap"
              style={{
                aspectRatio: visibleFrame.width / visibleFrame.height,
                maxWidth: `calc(100cqh * ${visibleFrame.width / visibleFrame.height})`,
              }}
            >
              <img
                key={`${visibleFrame.browserId}:${visibleFrame.tabId}`}
                ref={imgRef}
                src={`data:image/jpeg;base64,${visibleFrame.data}`}
                alt={liveState.title || liveState.url || "Live browser"}
                draggable={false}
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerCancel={(event) => {
                  for (const button of pressedButtons.current.keys()) {
                    releaseButton(event, button, true);
                  }
                }}
                onMouseMove={(event) => {
                  const now = Date.now();
                  if (now - lastMoveAt.current < 45) return;
                  lastMoveAt.current = now;
                  const pt = viewportCoords(event.clientX, event.clientY);
                  if (pt) void sendInput({ type: "mouse", eventType: "mouseMoved", ...pt, buttons: event.buttons, modifiers: modifierMask(event) });
                }}
                onMouseDown={(event) => {
                  stageRef.current?.focus({ preventScroll: true });
                  const pt = viewportCoords(event.clientX, event.clientY);
                  if (pt) {
                    const clickCount = Math.max(1, event.detail);
                    pressedButtons.current.set(event.button, { point: pt, clickCount });
                    void sendInput({
                      type: "mouse",
                      eventType: "mousePressed",
                      ...pt,
                      button: mouseButtonName(event.button),
                      buttons: event.buttons,
                      clickCount,
                      modifiers: modifierMask(event),
                    });
                  }
                }}
                onMouseUp={(event) => releaseButton(event)}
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
              {overlayAction && overlayAction.x !== undefined && overlayAction.y !== undefined && (
                <div
                  className="live-browser-target-box"
                  style={{
                    left: `${Math.max(0, Math.min(98, (overlayAction.x / visibleFrame.width) * 100))}%`,
                    top: `${Math.max(0, Math.min(98, (overlayAction.y / visibleFrame.height) * 100))}%`,
                    width: overlayAction.width ? `${Math.max(1.5, Math.min(96, (overlayAction.width / visibleFrame.width) * 100))}%` : "24px",
                    height: overlayAction.height ? `${Math.max(2, Math.min(96, (overlayAction.height / visibleFrame.height) * 100))}%` : "24px",
                  }}
                >
                  <span className="live-browser-target-tag">
                    {overlayAction.action}{overlayAction.target ? ` ${overlayAction.target}` : ""}
                  </span>
                </div>
              )}
              {running && activeAct && (
                <div className="live-browser-hud">
                  <span className="browser-live-dot" />
                  <span>Agent live · {activeAct.action}{activeAct.target ? ` ${activeAct.target}` : ""}</span>
                </div>
              )}
            </div>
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
            <span>Open any website to browse or sign in locally with session state persisted per bot.</span>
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

      {showActivity && liveState.open && !compact && (
        <div className="live-browser-activity" aria-label="Browser action history">
          {actions.length === 0 ? (
            <div className="live-browser-activity-empty">No actions recorded yet.</div>
          ) : (
            actions.slice().reverse().map((act, i) => (
              <div key={`${act.at}-${i}`} className={classNames("live-browser-act-row", act.status === "error" && "error")}>
                <time>{formatActionTime(act.at)}</time>
                <b>{act.action}</b>
                <span>{act.target || act.detail || act.url || ""}</span>
              </div>
            ))
          )}
        </div>
      )}

      {liveState.open && (
        <div className="live-browser-foot">
          <span>
            {tabs.length > 1 ? `${tabs.length} tabs · ` : ""}
            {liveState.title || liveState.url || "Live Chromium session"}
          </span>
          <em>{focused ? "Interactive · typing & clicks active" : "Click page to interact or sign in"}</em>
        </div>
      )}
    </div>
  );
}
