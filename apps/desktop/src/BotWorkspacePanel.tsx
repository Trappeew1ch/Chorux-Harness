import { useEffect, useRef, type ReactNode } from "react";
import { Activity, FolderTree, Globe2, Terminal } from "lucide-react";
import { FilesPanel } from "./FilesPanel";
import { LiveBrowserPanel, type BrowserLiveState } from "./LiveBrowserPanel";
import { TerminalPanel } from "./TerminalPanel";
import { classNames } from "./util";

export type BotWorkspaceTab = "browser" | "files" | "terminal" | "runs";

export function BotInspectorResize({
  width,
  onWidthChange,
  defaultWidth = 420,
}: {
  width: number;
  onWidthChange: (next: number) => void;
  defaultWidth?: number;
}) {
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  return (
    <div
      className="bot-inspector-resize"
      title="Drag to resize · double-click to reset"
      onDoubleClick={() => onWidthChange(defaultWidth)}
      onPointerDown={(e) => {
        dragRef.current = { startX: e.clientX, startW: width };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current;
        if (!drag) return;
        const next = Math.round(drag.startW - (e.clientX - drag.startX));
        onWidthChange(Math.max(320, Math.min(760, next)));
      }}
      onPointerUp={(e) => {
        dragRef.current = null;
        try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
      }}
    />
  );
}

interface Props {
  sessionId?: string;
  cwd?: string;
  browserState?: BrowserLiveState;
  working?: boolean;
  tab: BotWorkspaceTab;
  onTabChange: (tab: BotWorkspaceTab) => void;
  onEnsureSession: () => Promise<string | undefined>;
  onBrowserStateChange?: (state: BrowserLiveState) => void;
  onContinueBrowser?: () => void;
  onSnapBrowserToChat?: (path: string, url?: string) => void;
  onExpandBrowser?: () => void;
  runsCount?: number;
  hideBrowserTab?: boolean;
  renderRuns?: () => ReactNode;
}

/** Right-side live Workspace drawer shared by single Bots and Group rooms (Files, Terminal, Runs, or Browser). */
export function BotWorkspacePanel({
  sessionId,
  cwd,
  browserState,
  working,
  tab,
  onTabChange,
  onEnsureSession,
  onBrowserStateChange,
  onContinueBrowser,
  onSnapBrowserToChat,
  onExpandBrowser,
  runsCount = 0,
  hideBrowserTab = false,
  renderRuns,
}: Props) {
  const ensuringRef = useRef(false);
  let effectiveTab: BotWorkspaceTab = tab === "runs" && runsCount === 0 ? "files" : tab;
  if (hideBrowserTab && effectiveTab === "browser") effectiveTab = "files";

  useEffect(() => {
    if (sessionId || ensuringRef.current) return;
    if (effectiveTab !== "files" && effectiveTab !== "terminal") return;
    ensuringRef.current = true;
    void onEnsureSession()
      .catch(() => undefined)
      .finally(() => { ensuringRef.current = false; });
  }, [sessionId, effectiveTab, onEnsureSession]);

  return (
    <div className="bot-workspace-panel">
      <div className="bot-workspace-bar" role="tablist" aria-label="Workspace tools">
        {!hideBrowserTab && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "browser"}
            className={classNames("bot-workspace-tab", effectiveTab === "browser" && "active")}
            onClick={() => onTabChange("browser")}
          >
            <Globe2 size={12} />
            <span>Browser</span>
            {browserState?.open && <span className="browser-live-dot" aria-label="Browser active" />}
          </button>
        )}

        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === "files"}
          className={classNames("bot-workspace-tab", effectiveTab === "files" && "active")}
          onClick={() => onTabChange("files")}
        >
          <FolderTree size={12} />
          <span>Files</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={effectiveTab === "terminal"}
          className={classNames("bot-workspace-tab", effectiveTab === "terminal" && "active")}
          onClick={() => onTabChange("terminal")}
        >
          <Terminal size={12} />
          <span>Terminal</span>
        </button>

        {runsCount > 0 && renderRuns && (
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "runs"}
            className={classNames("bot-workspace-tab", effectiveTab === "runs" && "active")}
            onClick={() => onTabChange("runs")}
          >
            <Activity size={12} />
            <span>Runs</span>
            <em>{runsCount}</em>
          </button>
        )}
      </div>

      <div className="bot-workspace-stage">
        {effectiveTab === "browser" && (
          <LiveBrowserPanel
            sessionId={sessionId}
            state={browserState}
            running={working}
            onEnsureSession={onEnsureSession}
            onStateChange={onBrowserStateChange}
            onExpand={onExpandBrowser}
            onContinueInChat={onContinueBrowser}
            onSnapToChat={onSnapBrowserToChat}
          />
        )}

        {effectiveTab === "files" && (
          <FilesPanel
            sessionId={sessionId}
            cwd={cwd}
          />
        )}

        {effectiveTab === "terminal" && (
          sessionId
            ? <TerminalPanel sessionId={sessionId} cwd={cwd} />
            : <p className="canvas-empty" role="status">Starting terminal…</p>
        )}

        {effectiveTab === "runs" && runsCount > 0 && renderRuns && (
          <div className="bot-inspector-content">
            {renderRuns()}
          </div>
        )}
      </div>
    </div>
  );
}
