import { useEffect, useRef, useState, type ReactNode } from "react";
import { FileText, Globe2, Image, Plus, Table2, Video, X } from "lucide-react";
import { type CanvasPreviewTab, type PreviewTabs } from "./canvas-tabs";
import { baseName, classNames } from "./util";

function titleFor(tab: CanvasPreviewTab): string {
  if (tab.kind === "site") {
    const url = new URL(tab.url);
    return url.pathname === "/" ? url.host : url.host + url.pathname;
  }
  const filename = baseName(tab.path.split(/[?#]/, 1)[0]);
  try { return decodeURIComponent(filename); } catch { return filename; }
}

function iconFor(tab: CanvasPreviewTab) {
  if (tab.kind === "site") return Globe2;
  const path = tab.path.split(/[?#]/, 1)[0];
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(path)) return Image;
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(path)) return Video;
  if (/\.(csv|tsv|xlsx)$/i.test(path)) return Table2;
  return FileText;
}

export function PreviewWorkspace({ state, onActivate, onClose, onOpen, hideTabBar = false, render }: {
  state: PreviewTabs;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onOpen: (location: string) => void;
  hideTabBar?: boolean;
  render: (tab: CanvasPreviewTab, active: boolean) => ReactNode;
}) {
  const [adding, setAdding] = useState(false);
  const [location, setLocation] = useState("");
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  useEffect(() => {
    if (state.activeId) tabButtons.current.get(state.activeId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.activeId]);
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!location.trim()) return;
    onOpen(location.trim());
    setLocation("");
    setAdding(false);
  }

  return <div className="preview-workspace">
    {!hideTabBar && (
      <div className="preview-tab-bar">
        <div className="preview-tab-strip" role="tablist" aria-label="Open previews">
          {state.tabs.map((tab, index) => {
            const title = titleFor(tab);
            const Icon = iconFor(tab);
            const selected = tab.id === active?.id;
            return <div key={tab.id} role="presentation" className={classNames("preview-browser-tab", selected && "selected")}>
              <button type="button" role="tab" ref={(node) => { if (node) tabButtons.current.set(tab.id, node); else tabButtons.current.delete(tab.id); }}
                aria-selected={selected} tabIndex={selected ? 0 : -1} title={tab.kind === "site" ? tab.url : tab.path}
                onClick={() => onActivate(tab.id)} onKeyDown={(event) => {
                  if (event.key === "Delete") { event.preventDefault(); onClose(tab.id); return; }
                  const last = state.tabs.length - 1;
                  const next = event.key === "ArrowRight" ? (index === last ? 0 : index + 1)
                    : event.key === "ArrowLeft" ? (index === 0 ? last : index - 1)
                    : event.key === "Home" ? 0 : event.key === "End" ? last : index;
                  if (next === index) return;
                  event.preventDefault();
                  const id = state.tabs[next].id;
                  onActivate(id);
                  tabButtons.current.get(id)?.focus();
                }}>
                <Icon size={13} />
                <span>{title}</span>
              </button>
              <button className="preview-tab-close" type="button" title={`Close ${title}`} aria-label={`Close ${title}`} onClick={() => onClose(tab.id)}><X size={12} /></button>
            </div>;
          })}
        </div>
        <button className="icon-btn preview-tab-add" title="New preview tab" aria-label="New preview tab" aria-expanded={adding}
          onClick={() => setAdding((value) => !value)}><Plus size={16} /></button>
      </div>
    )}
    {(!hideTabBar && (adding || !active)) && <form className={classNames("preview-location", !active && "empty")} onSubmit={submit}>
      {!active && <Globe2 size={22} />}
      <label htmlFor="canvas-location">{active ? "Open in a new tab" : "Open a preview"}</label>
      <div>
        <input id="canvas-location" autoFocus={adding} placeholder="Website URL or file path" value={location} onChange={(event) => setLocation(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") setAdding(false); }} />
        <button type="submit" disabled={!location.trim()}>Open</button>
      </div>
    </form>}
    {state.tabs.map((tab) => {
      const selected = tab.id === active?.id;
      if (!selected && tab.kind === "file") return null;
      return <div
        key={tab.id}
        className={classNames("preview-tab-content", selected ? "is-active" : "is-hidden")}
        role="tabpanel"
        aria-label={titleFor(tab)}
        aria-hidden={!selected}
      >
        {render(tab, selected)}
      </div>;
    })}
  </div>;
}
