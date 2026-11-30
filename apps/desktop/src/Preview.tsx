import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Camera, Check, Crosshair, ExternalLink, Globe, Maximize2,
  MessageSquarePlus, Monitor, Network, RefreshCw, Smartphone, Tablet, TerminalSquare, Trash2,
} from "lucide-react";
import { previewFrameUrl } from "./api";
import { classNames, copyText, timeAgo } from "./util";

export interface PreviewEntry {
  id: string;
  level: "error" | "warn" | "log";
  text: string;
  at: number;
}

export interface PreviewNetworkEntry {
  id: string;
  method: string;
  url: string;
  status: number;
  statusText?: string;
  text?: string;
  durationMs?: number;
  at: number;
}

export type PreviewViewport = "full" | "desktop" | "tablet" | "mobile";

export interface PreviewSnapPayload {
  url?: string;
  viewport: PreviewViewport;
  widthPx?: number;
  consoleErrors: PreviewEntry[];
  networkErrors: PreviewNetworkEntry[];
  screenshotDataUrl?: string;
  summary: string;
}

interface Props {
  url?: string;
  active: boolean;
  previewOrigin?: string;
  reloadToken?: number;
  entries: PreviewEntry[];
  networkEntries?: PreviewNetworkEntry[];
  onConsole: (level: "error" | "warn" | "log", text: string) => void;
  onNetworkError?: (entry: PreviewNetworkEntry) => void;
  onClear: () => void;
  onClearNetwork?: () => void;
  onInspect: (context: { selector: string; text: string; color: string }) => void;
  onSendErrors: () => void;
  onNavigate?: (url: string) => void;
  onSendToChat?: (payload: PreviewSnapPayload) => Promise<void> | void;
  onOpenInBrowser?: (url: string) => void;
}

const VIEWPORT_PRESETS: Array<{
  id: PreviewViewport;
  label: string;
  width?: number;
  title: string;
}> = [
  { id: "full", label: "Full", title: "Full width (100%)" },
  { id: "desktop", label: "Desktop", width: 1280, title: "Desktop (1280px)" },
  { id: "tablet", label: "Tablet", width: 768, title: "Tablet (768px)" },
  { id: "mobile", label: "Mobile", width: 390, title: "Mobile (390px)" },
];

function safeParseUrl(raw?: string): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isLocalAddress(raw?: string): boolean {
  const parsed = safeParseUrl(raw);
  return Boolean(parsed && /^(localhost|127\.0\.0\.1)$/.test(parsed.hostname));
}

function resolveAddressInput(raw: string, baseUrl?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("/")) {
    const base = safeParseUrl(baseUrl);
    if (base) {
      return new URL(trimmed, base.origin).href;
    }
    return `http://localhost:3000${trimmed}`;
  }

  const candidate = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$|\?|#)/i.test(trimmed)
    ? `http://${trimmed}`
    : trimmed;

  const parsed = safeParseUrl(candidate);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return null;
  }
  return parsed.href;
}

function makeNetworkId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function tryCaptureSameOriginScreenshot(iframe: HTMLIFrameElement | null): string | undefined {
  try {
    const doc = iframe?.contentDocument;
    const win = iframe?.contentWindow;
    if (!doc || !win || !doc.documentElement) return undefined;
    const width = Math.max(320, Math.min(1280, win.innerWidth || 800));
    const height = Math.max(240, Math.min(900, win.innerHeight || 600));
    const clone = doc.documentElement.cloneNode(true) as HTMLElement;
    clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
    const serialized = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${serialized}</foreignObject></svg>`;
    const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    return encoded.length <= 200_000 ? encoded : undefined;
  } catch {
    return undefined;
  }
}

export function Preview(props: Props) {
  const [reloadKey, setReloadKey] = useState(0);
  const [viewport, setViewport] = useState<PreviewViewport>("full");
  const [inspect, setInspect] = useState(false);
  const [showDrawer, setShowDrawer] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"console" | "network">("console");
  const [filter, setFilter] = useState<"problems" | "all">("problems");

  const [navUrl, setNavUrl] = useState<string | undefined>(props.url);
  const [addressDraft, setAddressDraft] = useState(props.url ?? "");
  const [addressError, setAddressError] = useState("");
  const [localNetwork, setLocalNetwork] = useState<PreviewNetworkEntry[]>([]);
  const [snappedState, setSnappedState] = useState<"" | "snapped" | "copied">("");

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const snapTimerRef = useRef<number | null>(null);
  const handlerRef = useRef(props.onConsole);
  handlerRef.current = props.onConsole;
  const networkHandlerRef = useRef(props.onNetworkError);
  networkHandlerRef.current = props.onNetworkError;
  const inspectRef = useRef(props.onInspect);
  inspectRef.current = props.onInspect;

  useEffect(() => {
    setNavUrl(props.url);
    setAddressDraft(props.url ?? "");
    setAddressError("");
  }, [props.url]);

  useEffect(() => () => {
    if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
  }, []);

  const currentUrl = navUrl ?? props.url;
  const frameUrl = previewFrameUrl(currentUrl, props.previewOrigin);
  const isLocal = isLocalAddress(currentUrl);
  const sameOrigin = Boolean(
    frameUrl && safeParseUrl(new URL(frameUrl, window.location.href).href)?.origin === window.location.origin,
  );

  const [dead, setDead] = useState(false);
  const loadedRef = useRef(false);
  const deadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markLoaded = useCallback(() => {
    loadedRef.current = true;
    if (deadTimer.current) clearTimeout(deadTimer.current);
    deadTimer.current = null;
    setDead(false);
  }, []);

  const recordNetworkError = useCallback((entry: Omit<PreviewNetworkEntry, "id" | "at"> & { at?: number }) => {
    const full: PreviewNetworkEntry = {
      id: makeNetworkId(),
      at: entry.at ?? Date.now(),
      method: entry.method || "GET",
      url: entry.url,
      status: entry.status,
      statusText: entry.statusText,
      text: entry.text,
      durationMs: entry.durationMs,
    };
    setLocalNetwork((prev) => [...prev.slice(-199), full]);
    networkHandlerRef.current?.(full);
  }, []);

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (!isLocal || event.source !== iframeRef.current?.contentWindow) return;
      if (props.previewOrigin && event.origin && event.origin !== props.previewOrigin) return;
      const data = event.data as {
        source?: string;
        level?: string;
        type?: string;
        kind?: string;
        text?: string;
        method?: string;
        url?: string;
        status?: number;
        statusText?: string;
        durationMs?: number;
      } | null;
      if (!data || data.source !== "chorux-preview") return;

      if (data.level === "network" || data.type === "network" || data.kind === "network") {
        const status = typeof data.status === "number" ? data.status : 0;
        if (status === 0 || status >= 400) {
          recordNetworkError({
            method: typeof data.method === "string" ? data.method.toUpperCase() : "FETCH",
            url: typeof data.url === "string" ? data.url : (currentUrl ?? ""),
            status,
            statusText: typeof data.statusText === "string" ? data.statusText : undefined,
            text: typeof data.text === "string" ? data.text : undefined,
            durationMs: typeof data.durationMs === "number" ? data.durationMs : undefined,
          });
        }
        return;
      }

      if (typeof data.text !== "string") return;
      if (data.text.includes("[Chorux preview connected]")) {
        markLoaded();
        return;
      }
      if (data.level === "inspect") {
        const [selector, ...rest] = data.text.split(" | ");
        const parts = rest.map((x) => x.trim());
        const color = parts.length > 1 && parts.at(-1)?.startsWith("#") ? parts.pop()! : "#7da9dc";
        if (props.active) inspectRef.current({ selector: selector ?? "", text: parts.join(" | ").trim(), color });
        return;
      }
      const level = data.level === "error" || data.level === "warn" ? data.level : "log";
      handlerRef.current(level, data.text);
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [currentUrl, isLocal, markLoaded, props.active, props.previewOrigin, recordNetworkError]);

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

  // Hook fetch / XMLHttpRequest on same-origin preview frames so 4xx/5xx failures appear in Network tab
  const attachNetworkHook = useCallback(() => {
    if (!sameOrigin) return;
    try {
      const win = iframeRef.current?.contentWindow as (Window & {
        __choruxNetHooked?: boolean;
        fetch: typeof window.fetch;
        XMLHttpRequest: typeof window.XMLHttpRequest;
      }) | null;
      if (!win || win.__choruxNetHooked) return;
      win.__choruxNetHooked = true;

      const origFetch = win.fetch.bind(win);
      const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const started = Date.now();
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const reqUrl = typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
        try {
          const res = await origFetch(input, init);
          if (res.status >= 400) {
            recordNetworkError({
              method,
              url: reqUrl,
              status: res.status,
              statusText: res.statusText,
              durationMs: Date.now() - started,
            });
          }
          return res;
        } catch (err) {
          recordNetworkError({
            method,
            url: reqUrl,
            status: 0,
            text: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - started,
          });
          throw err;
        }
      };
      win.fetch = Object.assign(wrappedFetch, origFetch) as typeof window.fetch;

      const OrigXHR = win.XMLHttpRequest;
      if (OrigXHR) {
        const openProto = OrigXHR.prototype.open;
        const sendProto = OrigXHR.prototype.send;
        OrigXHR.prototype.open = function (this: XMLHttpRequest & { __choruxMethod?: string; __choruxUrl?: string }, method: string, url: string | URL) {
          this.__choruxMethod = method.toUpperCase();
          this.__choruxUrl = String(url);
          return openProto.apply(this, arguments as unknown as Parameters<typeof openProto>);
        };
        OrigXHR.prototype.send = function (this: XMLHttpRequest & { __choruxMethod?: string; __choruxUrl?: string }) {
          const started = Date.now();
          this.addEventListener("loadend", () => {
            if (this.status === 0 || this.status >= 400) {
              recordNetworkError({
                method: this.__choruxMethod ?? "XHR",
                url: this.__choruxUrl ?? (currentUrl ?? ""),
                status: this.status,
                statusText: this.statusText,
                durationMs: Date.now() - started,
              });
            }
          });
          return sendProto.apply(this, arguments as unknown as Parameters<typeof sendProto>);
        };
      }
    } catch {
      // Cross-origin frame access is intentionally blocked by browser sandbox.
    }
  }, [currentUrl, recordNetworkError, sameOrigin]);

  const networkErrors = useMemo(() => {
    const merged = [...(props.networkEntries ?? []), ...localNetwork];
    return merged.slice(-200);
  }, [props.networkEntries, localNetwork]);

  const consoleErrorsList = useMemo(
    () => props.entries.filter((e) => e.level === "error"),
    [props.entries],
  );
  const errors = consoleErrorsList.length;
  const totalIssues = errors + networkErrors.length;
  const visible = (filter === "problems" ? props.entries.filter((e) => e.level !== "log") : props.entries).slice(-120);
  const activePreset = VIEWPORT_PRESETS.find((p) => p.id === viewport) ?? VIEWPORT_PRESETS[0];

  function startInspect() {
    setInspect(true);
    iframeRef.current?.contentWindow?.postMessage("chorux:inspect", "*");
  }

  function handleNavigateSubmit(e: React.FormEvent) {
    e.preventDefault();
    const resolved = resolveAddressInput(addressDraft, currentUrl);
    if (!resolved) {
      setAddressError("Enter a /route or http(s):// URL");
      return;
    }
    setAddressError("");
    setNavUrl(resolved);
    setAddressDraft(resolved);
    props.onNavigate?.(resolved);
  }

  async function handleSnapToChat() {
    const screenshotDataUrl = tryCaptureSameOriginScreenshot(iframeRef.current);
    const lines: string[] = [
      `Preview snapshot (${activePreset.label}${activePreset.width ? ` · ${activePreset.width}px` : ""}): ${currentUrl ?? "no URL"}`,
    ];
    if (consoleErrorsList.length > 0) {
      lines.push("", "Console errors:");
      for (const err of consoleErrorsList.slice(-10)) {
        lines.push(`- ${err.text.slice(0, 400)}`);
      }
    }
    if (networkErrors.length > 0) {
      lines.push("", "Failed network requests:");
      for (const req of networkErrors.slice(-10)) {
        lines.push(`- ${req.method} ${req.url} -> ${req.status || "ERR"}${req.statusText ? ` ${req.statusText}` : ""}`);
      }
    }
    const payload: PreviewSnapPayload = {
      url: currentUrl,
      viewport,
      widthPx: activePreset.width,
      consoleErrors: consoleErrorsList,
      networkErrors,
      screenshotDataUrl,
      summary: lines.join("\n"),
    };

    if (props.onSendToChat) {
      await props.onSendToChat(payload);
      setSnappedState("snapped");
    } else {
      const ok = await copyText(payload.summary);
      if (ok) setSnappedState("copied");
      else if (errors > 0) props.onSendErrors();
    }

    if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
    snapTimerRef.current = window.setTimeout(() => {
      setSnappedState("");
      snapTimerRef.current = null;
    }, 1500);
  }

  return (
    <div className="preview-pane">
      {(frameUrl || props.entries.length > 0 || networkErrors.length > 0 || props.url !== undefined) && (
        <div className="url-bar preview-toolbar">
          <span className={classNames("status-dot", frameUrl ? "ok" : "idle")} />

          <form className="preview-address-form" onSubmit={handleNavigateSubmit}>
            <Globe size={12} className="preview-address-icon" aria-hidden="true" />
            <input
              type="text"
              className={classNames("url-text preview-address-input", addressError && "invalid")}
              aria-label="Preview URL or route"
              placeholder="/route or http://localhost:3000"
              value={addressDraft}
              onChange={(e) => {
                setAddressDraft(e.target.value);
                if (addressError) setAddressError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setAddressDraft(currentUrl ?? "");
                  setAddressError("");
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
            />
          </form>

          {inspect && <span className="inspect-hint">click an element</span>}

          <div className="preview-viewport-group" role="group" aria-label="Viewport size presets">
            <button
              type="button"
              className={classNames("icon-btn", viewport === "full" && "active")}
              title="Full width (100%)"
              aria-pressed={viewport === "full"}
              onClick={() => setViewport("full")}
            >
              <Maximize2 size={12} />
            </button>
            <button
              type="button"
              className={classNames("icon-btn", viewport === "desktop" && "active")}
              title="Desktop viewport (1280px)"
              aria-pressed={viewport === "desktop"}
              onClick={() => setViewport("desktop")}
            >
              <Monitor size={12} />
            </button>
            <button
              type="button"
              className={classNames("icon-btn", viewport === "tablet" && "active")}
              title="Tablet viewport (768px)"
              aria-pressed={viewport === "tablet"}
              onClick={() => setViewport("tablet")}
            >
              <Tablet size={12} />
            </button>
            <button
              type="button"
              className={classNames("icon-btn", viewport === "mobile" && "active")}
              title="Mobile viewport (390px)"
              aria-pressed={viewport === "mobile"}
              onClick={() => setViewport("mobile")}
            >
              <Smartphone size={12} />
            </button>
            <span className="preview-viewport-badge">
              {activePreset.width ? `${activePreset.width}px` : "100%"}
            </span>
          </div>

          <div className="pane-actions">
            <button
              type="button"
              className="icon-btn"
              title="Reload"
              onClick={() => setReloadKey((k) => k + 1)}
              disabled={!frameUrl}
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              className={classNames("icon-btn", inspect && "active")}
              title="Pick an element to prompt"
              onClick={startInspect}
              disabled={!frameUrl || !isLocal}
            >
              <Crosshair size={13} />
            </button>
            <button
              type="button"
              className={classNames("ghost-mini preview-snap-btn", snappedState && "active")}
              title="Snap viewport URL and console/network errors to chat"
              disabled={!frameUrl && totalIssues === 0}
              onClick={() => void handleSnapToChat()}
            >
              {snappedState ? <Check size={12} /> : <Camera size={12} />}
              <span>{snappedState === "snapped" ? "Snapped" : snappedState === "copied" ? "Copied" : "Snap to Chat"}</span>
            </button>
            <button
              type="button"
              className={classNames("icon-btn", showDrawer && "active")}
              title="Console & Network drawer"
              aria-expanded={showDrawer}
              onClick={() => setShowDrawer((v) => !v)}
            >
              <TerminalSquare size={13} />
              {totalIssues > 0 && <span className="err-badge">{totalIssues}</span>}
            </button>
            {!isLocal && currentUrl && props.onOpenInBrowser && (
              <button
                type="button"
                className="ghost-mini"
                title="Open in Chorux Built-in Browser (bypasses iframe blocks & keeps login state)"
                onClick={() => props.onOpenInBrowser!(currentUrl)}
              >
                <Globe size={12} /> <span>Live Browser</span>
              </button>
            )}
            {currentUrl && (
              <a className="icon-btn" href={currentUrl} target="_blank" rel="noreferrer" title="Open externally">
                <ExternalLink size={13} />
              </a>
            )}
          </div>
        </div>
      )}

      {addressError && <div className="preview-address-error" role="alert">{addressError}</div>}

      <div className={classNames("frame-wrap", frameUrl ? viewport : "empty")}>
        {frameUrl ? (
          <div
            className={classNames("frame-viewport-box", viewport !== "full" && "constrained")}
            style={activePreset.width ? { width: `${activePreset.width}px` } : undefined}
          >
            <iframe
              key={`${frameUrl}-${reloadKey}-${props.reloadToken ?? 0}`}
              ref={iframeRef}
              src={frameUrl}
              title="Live preview"
              sandbox={`allow-scripts allow-forms allow-popups allow-modals${sameOrigin ? "" : " allow-same-origin"}`}
              onLoad={() => {
                if (!isLocal) markLoaded();
                attachNetworkHook();
                if (inspect) setTimeout(() => iframeRef.current?.contentWindow?.postMessage("chorux:inspect", "*"), 200);
              }}
            />
            {dead && (
              <div className="preview-dead">
                <AlertTriangle size={16} />
                <b>Link unavailable</b>
                <span>{currentUrl}</span>
                <span>The page did not load — the server may be down or the site refuses embedding.</span>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                  {currentUrl && props.onOpenInBrowser && (
                    <button
                      type="button"
                      className="primary-mini"
                      onClick={() => props.onOpenInBrowser!(currentUrl)}
                    >
                      Open in Chorux Browser
                    </button>
                  )}
                  {currentUrl && <a className="ghost-mini" href={currentUrl} target="_blank" rel="noreferrer">Open externally</a>}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="canvas-empty">
            <p>No preview.</p>
            <span>Start a dev server, enter a URL above, or create an HTML file.</span>
          </div>
        )}
      </div>

      {showDrawer && (frameUrl || props.entries.length > 0 || networkErrors.length > 0) && (
        <div className="console-panel preview-devtools">
          <div className="console-head">
            <div className="console-tabs">
              <button
                type="button"
                className={classNames(drawerTab === "console" && "active")}
                onClick={() => setDrawerTab("console")}
              >
                <TerminalSquare size={11} /> Console {errors > 0 && <span className="err-badge">{errors}</span>}
              </button>
              <button
                type="button"
                className={classNames(drawerTab === "network" && "active")}
                onClick={() => setDrawerTab("network")}
              >
                <Network size={11} /> Network {networkErrors.length > 0 && <span className="err-badge">{networkErrors.length}</span>}
              </button>

              {drawerTab === "console" && (
                <div className="console-subfilter">
                  <button
                    type="button"
                    className={classNames(filter === "problems" && "active")}
                    onClick={() => setFilter("problems")}
                  >
                    Problems
                  </button>
                  <button
                    type="button"
                    className={classNames(filter === "all" && "active")}
                    onClick={() => setFilter("all")}
                  >
                    All output
                  </button>
                </div>
              )}
            </div>

            <div className="console-actions">
              {(errors > 0 || networkErrors.length > 0) && (
                <button
                  type="button"
                  className="ghost-mini"
                  onClick={() => (props.onSendToChat ? void handleSnapToChat() : props.onSendErrors())}
                >
                  <MessageSquarePlus size={11} /> Send to agent
                </button>
              )}
              <button
                type="button"
                className="ghost-mini"
                aria-label={drawerTab === "console" ? "Clear console" : "Clear network errors"}
                onClick={() => {
                  if (drawerTab === "console") {
                    props.onClear();
                  } else {
                    setLocalNetwork([]);
                    props.onClearNetwork?.();
                  }
                }}
              >
                <Trash2 size={11} />
              </button>
            </div>
          </div>

          {drawerTab === "console" ? (
            <div className="console-list">
              {visible.length === 0 && (
                <div className="console-empty">
                  <AlertTriangle size={12} /> {filter === "problems" ? "No problems reported." : "No output yet."}
                </div>
              )}
              {visible.map((entry) => (
                <div key={entry.id} className={classNames("console-line", entry.level)}>
                  <span className="console-level">{entry.level === "error" ? "ERR" : entry.level === "warn" ? "WRN" : "LOG"}</span>
                  <span className="console-text">{entry.text.slice(0, 700)}</span>
                  <span className="console-time">{timeAgo(entry.at)}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="console-list network-list">
              {networkErrors.length === 0 ? (
                <div className="console-empty">
                  <Network size={12} /> No failed network requests (4xx/5xx) recorded.
                </div>
              ) : (
                networkErrors.map((req) => (
                  <div key={req.id} className="console-line error network-line">
                    <span className="network-method">{req.method}</span>
                    <span className="network-status">{req.status || "ERR"}</span>
                    <span className="console-text network-url" title={req.url}>
                      {req.url}
                      {req.statusText ? ` · ${req.statusText}` : ""}
                      {req.text ? ` — ${req.text}` : ""}
                    </span>
                    {req.durationMs !== undefined && <span className="network-dur">{req.durationMs}ms</span>}
                    <span className="console-time">{timeAgo(req.at)}</span>
                  </div>
                ))
              )}
            </div>
          )}

          {!isLocal && currentUrl && (
            <div className="console-note">Console and network capture are proxied for localhost previews only.</div>
          )}
        </div>
      )}
    </div>
  );
}
