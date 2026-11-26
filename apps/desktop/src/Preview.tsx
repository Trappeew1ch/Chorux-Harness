import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle, Crosshair, ExternalLink, MessageSquarePlus, Monitor,
  RefreshCw, Smartphone, TerminalSquare, Trash2,
} from "lucide-react";
import { previewFrameUrl } from "./api";
import { classNames, timeAgo } from "./util";

export interface PreviewEntry {
  id: string;
  level: "error" | "warn" | "log";
  text: string;
  at: number;
}

interface Props {
  url?: string;
  previewOrigin?: string;
  reloadToken?: number;
  entries: PreviewEntry[];
  onConsole: (level: "error" | "warn" | "log", text: string) => void;
  onClear: () => void;
  onInspect: (context: { selector: string; text: string; color: string }) => void;
  onSendErrors: () => void;
  onClose: () => void;
}

export function Preview(props: Props) {
  const [reloadKey, setReloadKey] = useState(0);
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [inspect, setInspect] = useState(false);
  const [showConsole, setShowConsole] = useState(false);
  const [filter, setFilter] = useState<"problems" | "all">("problems");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const handlerRef = useRef(props.onConsole);
  handlerRef.current = props.onConsole;
  const inspectRef = useRef(props.onInspect);
  inspectRef.current = props.onInspect;
  const frameUrl = previewFrameUrl(props.url, props.previewOrigin);
  const isLocal = Boolean(props.url && /localhost|127\.0\.0\.1/.test(props.url));
  const [dead, setDead] = useState(false);
  const loadedRef = useRef(false);
  const deadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markLoaded = useCallback(() => {
    loadedRef.current = true;
    if (deadTimer.current) clearTimeout(deadTimer.current);
    deadTimer.current = null;
    setDead(false);
  }, []);

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (iframeRef.current?.contentWindow && event.source !== iframeRef.current.contentWindow) return;
      if (props.previewOrigin && event.origin && event.origin !== props.previewOrigin) return;
      const data = event.data as { source?: string; level?: string; text?: string } | null;
      if (!data || data.source !== "chorux-preview" || typeof data.text !== "string") return;
      if (data.text.includes("[Chorux preview connected]")) {
        markLoaded();
        return;
      }
      if (data.level === "inspect") {
        const [selector, ...rest] = data.text.split(" | ");
        const parts = rest.map((x) => x.trim());
        const color = parts.length > 1 && parts.at(-1)?.startsWith("#") ? parts.pop()! : "#7da9dc";
        inspectRef.current({ selector: selector ?? "", text: parts.join(" | ").trim(), color });
        return;
      }
      const level = data.level === "error" || data.level === "warn" ? data.level : "log";
      handlerRef.current(level, data.text);
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [markLoaded]);

  useEffect(() => {
    if (!frameUrl) { setDead(false); loadedRef.current = false; return; }
    setDead(false);
    loadedRef.current = false;
    if (deadTimer.current) clearTimeout(deadTimer.current);
    deadTimer.current = setTimeout(() => {
      if (!loadedRef.current) setDead(true);
    }, 8_000);
    return () => {
      if (deadTimer.current) clearTimeout(deadTimer.current);
      deadTimer.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameUrl, reloadKey, props.reloadToken]);
  const errors = props.entries.filter((e) => e.level === "error").length;
  const visible = (filter === "problems" ? props.entries.filter((e) => e.level !== "log") : props.entries).slice(-120);

  function startInspect() {
    setInspect(true);
    iframeRef.current?.contentWindow?.postMessage("chorux:inspect", "*");
  }

  return (
    <div className="preview-pane">
      {(frameUrl || props.entries.length > 0) && <div className="url-bar">
        <span className={classNames("status-dot", frameUrl ? "ok" : "idle")} />
        <span className="url-text">{props.url ?? "no preview yet"}</span>
        {inspect && <span className="inspect-hint">click an element</span>}
        <div className="pane-actions">
          <button className="icon-btn" title="Reload" onClick={() => setReloadKey((k) => k + 1)} disabled={!frameUrl}><RefreshCw size={13} /></button>
          <button className={classNames("icon-btn", viewport === "mobile" && "active")} title="Mobile viewport" onClick={() => setViewport((v) => v === "mobile" ? "desktop" : "mobile")}>
            {viewport === "mobile" ? <Smartphone size={13} /> : <Monitor size={13} />}
          </button>
          <button className={classNames("icon-btn", inspect && "active")} title="Pick an element to prompt" onClick={startInspect} disabled={!frameUrl}><Crosshair size={13} /></button>
          <button className={classNames("icon-btn", showConsole && "active")} title="Console" aria-expanded={showConsole} onClick={() => setShowConsole((v) => !v)}>
            <TerminalSquare size={13} />{errors > 0 && <span className="err-badge">{errors}</span>}
          </button>
          {props.url && <a className="icon-btn" href={props.url} target="_blank" rel="noreferrer" title="Open externally"><ExternalLink size={13} /></a>}
        </div>
      </div>}

      <div className={classNames("frame-wrap", frameUrl ? viewport === "mobile" && "mobile" : "empty")}>
        {frameUrl ? (
          <>
            <iframe
              key={`${frameUrl}-${reloadKey}-${props.reloadToken ?? 0}`}
              ref={iframeRef}
              src={frameUrl}
              title="Live preview"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
              onLoad={() => {
                if (!isLocal) markLoaded();
                if (inspect) setTimeout(() => iframeRef.current?.contentWindow?.postMessage("chorux:inspect", "*"), 200);
              }}
            />
            {dead && (
              <div className="preview-dead">
                <AlertTriangle size={16} />
                <b>Link unavailable</b>
                <span>{props.url}</span>
                <span>The page did not load — the server may be down or the site refuses embedding.</span>
                {props.url && <a className="ghost-mini" href={props.url} target="_blank" rel="noreferrer">Open in browser</a>}
              </div>
            )}
          </>
        ) : (
          <div className="canvas-empty">
            <p>No preview.</p>
            <span>Start a dev server or create an HTML file.</span>
          </div>
        )}
      </div>

      {showConsole && (frameUrl || props.entries.length > 0) && (
        <div className="console-panel">
          <div className="console-head">
            <div className="console-tabs">
              <button className={classNames(filter === "problems" && "active")} onClick={() => setFilter("problems")}>Problems {errors > 0 && <span className="err-badge">{errors}</span>}</button>
              <button className={classNames(filter === "all" && "active")} onClick={() => setFilter("all")}>All output</button>
            </div>
            <div className="console-actions">
              {errors > 0 && <button className="ghost-mini" onClick={props.onSendErrors}><MessageSquarePlus size={11} /> Send to agent</button>}
              <button className="ghost-mini" aria-label="Clear console" onClick={props.onClear}><Trash2 size={11} /></button>
            </div>
          </div>
          <div className="console-list">
            {visible.length === 0 && <div className="console-empty"><AlertTriangle size={12} /> {filter === "problems" ? "No problems reported." : "No output yet."}</div>}
            {visible.map((entry) => (
              <div key={entry.id} className={classNames("console-line", entry.level)}>
                <span className="console-level">{entry.level === "error" ? "ERR" : entry.level === "warn" ? "WRN" : "LOG"}</span>
                <span className="console-text">{entry.text.slice(0, 700)}</span>
                <span className="console-time">{timeAgo(entry.at)}</span>
              </div>
            ))}
          </div>
          {!isLocal && props.url && <div className="console-note">Console capture is proxied for localhost previews only.</div>}
        </div>
      )}
    </div>
  );
}
