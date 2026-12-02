import { useEffect, useState } from "react";
import { ChevronDown, Globe2, Maximize2, Play, ShieldAlert, X } from "lucide-react";
import { api, browserStreamUrl, browserThumbUrl } from "./api";
import { openResilientEventSource } from "./resilience";
import type { BrowserActionInfo, BrowserLiveState } from "./types";
import { classNames } from "./util";

interface Props {
  sessionId?: string;
  state?: BrowserLiveState;
  running?: boolean;
  label?: string;
  onOpenLive: () => void;
  onStateChange?: (state: BrowserLiveState) => void;
  onContinue?: () => void;
}

function hostFromUrl(raw?: string): string {
  if (!raw) return "Browser session";
  try {
    return new URL(raw).hostname.replace(/^www\./, "") || raw;
  } catch {
    return raw;
  }
}

function formatActionTicker(act?: BrowserActionInfo): string {
  if (!act) return "Ready";
  const doneMap: Record<string, string> = {
    open: "Opened",
    snapshot: "Scanned page",
    inspect: "Inspected",
    read: "Read page",
    tab_new: "New tab",
    tab_switch: "Switched tab",
    tab_close: "Closed tab",
    find: "Located",
    click: "Clicked",
    fill: "Filled",
    type: "Typed",
    upload: "Uploaded",
    scroll: "Scrolled",
    press_key: "Pressed key",
    wait_for: "Waited",
    request_user: "Needs your input",
    screenshot: "Screenshot",
  };
  const liveMap: Record<string, string> = {
    open: "Opening",
    snapshot: "Scanning page",
    inspect: "Inspecting",
    read: "Reading page",
    tab_new: "Opening tab",
    tab_switch: "Switching tab",
    tab_close: "Closing tab",
    find: "Locating",
    click: "Clicking",
    fill: "Filling",
    type: "Typing",
    upload: "Uploading",
    scroll: "Scrolling",
    press_key: "Key",
    wait_for: "Waiting",
    request_user: "Needs your input",
    screenshot: "Capturing",
  };
  const label = (act.status === "running" ? liveMap : doneMap)[act.action] ?? act.action;
  const suffix = act.target ? ` ${act.target}` : act.detail ? ` ${act.detail}` : "";
  return `${label}${suffix}`.slice(0, 64);
}

/**
 * Compact live browser miniature card anchored above the composer when the bot/agent
 * is browsing so the operator always sees live activity and can jump in with one click.
 */
export function LiveBrowserMiniCard({
  sessionId,
  state,
  running,
  label,
  onOpenLive,
  onStateChange,
  onContinue,
}: Props) {
  const [minimized, setMinimized] = useState(false);
  const [thumbSrc, setThumbSrc] = useState<string | null>(null);
  const [liveAction, setLiveAction] = useState<BrowserActionInfo | undefined>(state?.lastAction);

  useEffect(() => {
    setLiveAction(state?.lastAction);
  }, [state?.lastAction]);

  useEffect(() => {
    if (!sessionId || !state?.open) {
      setThumbSrc(null);
      return;
    }
    setThumbSrc(browserThumbUrl(sessionId, state.thumbAt ?? Date.now()));
    const source = openResilientEventSource(browserStreamUrl(sessionId, "thumb"), {
      staleTimeoutMs: 50_000,
      trackHealth: false,
      onMessage: (event) => {
        try {
          const msg = JSON.parse(event.data) as
            | { type: "thumb"; data: string; at: number }
            | { type: "action"; action: BrowserActionInfo }
            | ({ type: "state" } & BrowserLiveState);
          if (msg.type === "thumb") {
            setThumbSrc(`data:image/jpeg;base64,${msg.data}`);
          } else if (msg.type === "action") {
            setLiveAction(msg.action);
          } else if (msg.type === "state") {
            if (msg.lastAction) setLiveAction(msg.lastAction);
            onStateChange?.(msg);
          }
        } catch {
          /* ignore malformed SSE */
        }
      },
    });
    return () => {
      source.close();
    };
  }, [sessionId, state?.open]);

  useEffect(() => {
    if (sessionId && state?.open && state.thumbAt && !thumbSrc?.startsWith("data:")) {
      setThumbSrc(browserThumbUrl(sessionId, state.thumbAt));
    }
  }, [sessionId, state?.open, state?.thumbAt, thumbSrc]);

  if (!sessionId || !state?.open) return null;

  const tabsCount = state.tabs?.length ?? 1;
  const host = hostFromUrl(state.url);
  const activeTab = state.tabs?.find((t) => t.active);
  const tabTag = activeTab?.label || activeTab?.tabId;
  const hasPointer = Boolean(
    liveAction && liveAction.x !== undefined && liveAction.y !== undefined && Date.now() - liveAction.at < 3500,
  );
  const needsHuman = Boolean(state.attentionReason);

  async function handleCloseBrowser(event: React.MouseEvent) {
    event.stopPropagation();
    if (!sessionId) return;
    await api.browserInput(sessionId, { type: "close" }).catch(() => undefined);
    onStateChange?.({ open: false });
  }

  if (minimized) {
    return (
      <div className={classNames("live-mini-pill", needsHuman && "attention")}>
        <button type="button" className="live-mini-pill-main" onClick={onOpenLive}>
          <span className={classNames("live-mini-dot", running && "working", needsHuman && "attention")} />
          <Globe2 size={12} />
          <span className="live-mini-host">{host}</span>
          {tabsCount > 1 && <span className="live-mini-tabs-badge">{tabsCount} tabs</span>}
          <span className="live-mini-step">{formatActionTicker(liveAction)}</span>
        </button>
        <button
          type="button"
          className="live-mini-icon-btn"
          onClick={() => setMinimized(false)}
          title="Show browser thumbnail"
          aria-label="Show browser thumbnail"
        >
          <Maximize2 size={11} />
        </button>
      </div>
    );
  }

  return (
    <div
      className={classNames("live-mini-card", running && "working", needsHuman && "attention")}
      role="region"
      aria-label="Live browser preview"
    >
      <button
        type="button"
        className="live-mini-thumb"
        onClick={onOpenLive}
        title="Click to watch live in full view"
      >
        {thumbSrc ? (
          <img
            src={thumbSrc}
            alt={state.title || host}
            onError={() => setThumbSrc((prev) => (prev?.startsWith("data:") ? prev : null))}
          />
        ) : (
          <div className="live-mini-thumb-placeholder">
            <Globe2 size={18} />
          </div>
        )}
        {hasPointer && liveAction && (
          <span
            className="live-mini-beacon"
            style={{
              left: `${Math.max(4, Math.min(96, (liveAction.x! / 1440) * 100))}%`,
              top: `${Math.max(6, Math.min(94, (liveAction.y! / 1000) * 100))}%`,
            }}
          />
        )}
        <span className="live-mini-scrim">
          <Maximize2 size={11} />
          <span>Watch live</span>
        </span>
      </button>

      <div className="live-mini-meta" onClick={onOpenLive}>
        <div className="live-mini-head">
          <span className={classNames("live-mini-dot", running && "working", needsHuman && "attention")} />
          <strong className="live-mini-title">{label ? `${label} · ${host}` : host}</strong>
          {tabTag && tabsCount > 1 && <span className="live-mini-tabs-badge">{tabTag} · {tabsCount}</span>}
          {tabsCount <= 1 && state.profileLabel && <span className="live-mini-tabs-badge">{state.profileLabel}</span>}
        </div>
        <div className="live-mini-sub">
          {needsHuman ? (
            <span className="live-mini-alert"><ShieldAlert size={11} /> {state.attentionReason}</span>
          ) : (
            <span>{state.title && !liveAction ? state.title : formatActionTicker(liveAction)}</span>
          )}
        </div>
      </div>

      <div className="live-mini-actions">
        {needsHuman && onContinue && !running && (
          <button
            type="button"
            className="live-mini-continue"
            onClick={(e) => {
              e.stopPropagation();
              onContinue();
            }}
          >
            <Play size={10} />
            <span>Continue</span>
          </button>
        )}
        <button
          type="button"
          className="live-mini-icon-btn"
          onClick={() => setMinimized(true)}
          title="Collapse to compact pill"
          aria-label="Minimize preview"
        >
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className="live-mini-icon-btn"
          onClick={(e) => void handleCloseBrowser(e)}
          title="Close browser"
          aria-label="Close browser"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
