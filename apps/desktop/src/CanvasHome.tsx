import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight, Columns2, FileDiff, FileText, Globe, MessageSquarePlus, MoreVertical,
  Play, Puzzle, Search, Send, Settings2, SquareTerminal, Terminal, X,
} from "lucide-react";
import { api } from "./api";
import type { BackgroundTask, CommandInfo, AvailableSkill } from "./types";
import { baseName, classNames, timeAgo } from "./util";

export interface CanvasHomeProps {
  sessionId?: string;
  cwd?: string;
  background: BackgroundTask[];
  recentFiles: string[];
  skills?: AvailableSkill[];
  commands?: CommandInfo[];
  hasRun?: boolean;
  hasSwarm?: boolean;
  hasAgents?: boolean;
  canSplit?: boolean;
  onOpenUrl: (url: string) => void;
  onOpenFile: (path: string) => void;
  onOpenReview: () => void;
  onOpenBackground: () => void;
  onOpenRun?: () => void;
  onOpenSwarm?: () => void;
  onOpenAgents?: () => void;
  onStartCommand: (command: string) => Promise<void>;
  onAskSideQuestion?: (question: string) => Promise<void>;
  onOpenPlugins: () => void;
  onOpenSettings: () => void;
  onAddSplit?: () => void;
}

type InlineDrawer = "file" | "terminal" | "side-question" | "plugins" | null;

function looksLikeUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(?:[/?#].*)?$/i.test(s)) return `http://${s}`;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#].*)?$/i.test(s)
    && !/\.(tsx?|jsx?|py|rs|go|md|json|css|html|svg|png|jpe?g|yaml|yml|toml|txt|sh)$/i.test(s)) {
    return `https://${s}`;
  }
  return null;
}

export function CanvasHome(props: CanvasHomeProps) {
  const [query, setQuery] = useState("");
  const [drawer, setDrawer] = useState<InlineDrawer>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [cmdInput, setCmdInput] = useState("");
  const [cmdBusy, setCmdBusy] = useState(false);
  const [sideInput, setSideInput] = useState("");
  const [sideBusy, setSideBusy] = useState(false);
  const [fileMatches, setFileMatches] = useState<Array<{ name: string; path: string }>>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);

  const omnibarRef = useRef<HTMLInputElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);

  const trimmed = query.trim();
  const urlCandidate = useMemo(() => looksLikeUrl(trimmed), [trimmed]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  useEffect(() => {
    const searchTerm = drawer === "file" ? trimmed : trimmed;
    if (!props.sessionId || searchTerm.length < 2 || urlCandidate) {
      setFileMatches([]);
      setSearchingFiles(false);
      return;
    }
    const abort = new AbortController();
    setSearchingFiles(true);
    const timer = window.setTimeout(() => {
      void api.workspaceFiles(props.sessionId!, searchTerm, abort.signal)
        .then((files) => {
          if (!abort.signal.aborted) {
            setFileMatches(files.slice(0, 8));
            setSearchingFiles(false);
          }
        })
        .catch(() => {
          if (!abort.signal.aborted) {
            setFileMatches([]);
            setSearchingFiles(false);
          }
        });
    }, 140);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [drawer, props.sessionId, trimmed, urlCandidate]);

  const orderedTasks = useMemo(() => {
    return [...props.background].sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (a.status !== "running" && b.status === "running") return 1;
      return b.startedAt - a.startedAt;
    });
  }, [props.background]);

  const visibleTasks = orderedTasks.slice(0, 4);

  const pluginEntries = useMemo(() => {
    const byPlugin = new Map<string, { id: string; skills: number; commands: number }>();
    for (const s of props.skills ?? []) {
      if (!s.pluginId) continue;
      const cur = byPlugin.get(s.pluginId) ?? { id: s.pluginId, skills: 0, commands: 0 };
      cur.skills++;
      byPlugin.set(s.pluginId, cur);
    }
    for (const c of props.commands ?? []) {
      if (!c.pluginId) continue;
      const cur = byPlugin.get(c.pluginId) ?? { id: c.pluginId, skills: 0, commands: 0 };
      cur.commands++;
      byPlugin.set(c.pluginId, cur);
    }
    return [...byPlugin.values()];
  }, [props.commands, props.skills]);

  function toggleDrawer(next: Exclude<InlineDrawer, null>) {
    setDrawer((current) => (current === next ? null : next));
  }

  function handleOmnibarSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!trimmed) return;
    if (urlCandidate) {
      props.onOpenUrl(urlCandidate);
      setQuery("");
      return;
    }
    if (fileMatches.length > 0) {
      props.onOpenFile(fileMatches[0].path);
      setQuery("");
      return;
    }
    const lower = trimmed.toLowerCase();
    if ("review".includes(lower) || "diff".includes(lower)) { props.onOpenReview(); setQuery(""); return; }
    if ("background".includes(lower) || "terminal".includes(lower)) { props.onOpenBackground(); setQuery(""); return; }
    if ("open file".includes(lower) || "file".includes(lower)) { setDrawer("file"); setQuery(""); return; }
    if ("plugins".includes(lower)) { props.onOpenPlugins(); setQuery(""); return; }
    if (trimmed.includes("/") || trimmed.includes(".")) {
      props.onOpenFile(trimmed);
      setQuery("");
    }
  }

  async function submitCommand(event: React.FormEvent) {
    event.preventDefault();
    const cmd = cmdInput.trim();
    if (!cmd || cmdBusy) return;
    setCmdBusy(true);
    try {
      await props.onStartCommand(cmd);
      setCmdInput("");
      setDrawer(null);
      props.onOpenBackground();
    } finally {
      setCmdBusy(false);
    }
  }

  async function submitSideQuestion(event: React.FormEvent) {
    event.preventDefault();
    const question = sideInput.trim();
    if (!question || sideBusy || !props.onAskSideQuestion) return;
    setSideBusy(true);
    try {
      await props.onAskSideQuestion(question);
      setSideInput("");
      setDrawer(null);
    } finally {
      setSideBusy(false);
    }
  }

  const quickActions = [
    {
      id: "review",
      label: "Review",
      Icon: FileDiff,
      matchKeys: "review diffs changes checkpoints",
      onClick: props.onOpenReview,
    },
    {
      id: "file",
      label: "Open File",
      Icon: FileText,
      matchKeys: "open file workspace code",
      active: drawer === "file",
      onClick: () => toggleDrawer("file"),
    },
    {
      id: "terminal",
      label: "Terminal",
      Icon: SquareTerminal,
      matchKeys: "terminal bash shell command run background",
      active: drawer === "terminal",
      onClick: () => toggleDrawer("terminal"),
    },
    {
      id: "browser",
      label: "Browser",
      Icon: Globe,
      matchKeys: "browser web url preview localhost",
      onClick: () => {
        setDrawer(null);
        omnibarRef.current?.focus();
      },
    },
    {
      id: "side-question",
      label: "Side Question",
      Icon: MessageSquarePlus,
      matchKeys: "side question advisor ask btw",
      active: drawer === "side-question",
      onClick: () => toggleDrawer("side-question"),
    },
    {
      id: "plugins",
      label: "Plugins",
      Icon: Puzzle,
      chevron: true,
      matchKeys: "plugins extensions skills integrations",
      active: drawer === "plugins",
      onClick: () => toggleDrawer("plugins"),
    },
  ];

  const filteredActions = trimmed && !urlCandidate
    ? quickActions.filter((item) => item.matchKeys.includes(trimmed.toLowerCase()))
    : quickActions;

  return (
    <div className="canvas-home">
      <div className="canvas-home-inner">
        <div className="canvas-omnibar-row">
          <form className="canvas-omnibar" onSubmit={handleOmnibarSubmit}>
            <Search size={15} className="canvas-omnibar-icon" aria-hidden="true" />
            <input
              ref={omnibarRef}
              type="text"
              value={query}
              placeholder="Search or enter a URL"
              aria-label="Search or enter a URL"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("");
                  setDrawer(null);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="canvas-omnibar-clear"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                <X size={13} />
              </button>
            )}
          </form>

          <div className="canvas-more-wrap" ref={moreRef}>
            <button
              type="button"
              className={classNames("canvas-more-btn", moreOpen && "active")}
              title="More options"
              aria-label="More options"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreVertical size={15} />
            </button>
            {moreOpen && (
              <div className="canvas-more-menu" role="menu">
                {props.hasRun && props.onOpenRun && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenRun!(); }}>
                    Run details
                  </button>
                )}
                {props.hasSwarm && props.onOpenSwarm && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenSwarm!(); }}>
                    Swarm status
                  </button>
                )}
                {props.hasAgents && props.onOpenAgents && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenAgents!(); }}>
                    Subagents
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenBackground(); }}>
                  All background tasks
                </button>
                {props.canSplit && props.onAddSplit && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onAddSplit!(); }}>
                    <Columns2 size={13} /> Split view
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenSettings(); }}>
                  <Settings2 size={13} /> Settings
                </button>
              </div>
            )}
          </div>
        </div>

        {urlCandidate && (
          <div className="canvas-home-results">
            <button
              type="button"
              className="canvas-action-item highlight"
              onClick={() => { props.onOpenUrl(urlCandidate); setQuery(""); }}
            >
              <Globe size={15} />
              <span className="canvas-action-label">Open {urlCandidate}</span>
              <span className="canvas-action-meta">Browser</span>
            </button>
          </div>
        )}

        {trimmed && !urlCandidate && (searchingFiles || fileMatches.length > 0) && (
          <div className="canvas-home-results">
            {searchingFiles && fileMatches.length === 0 && (
              <div className="canvas-home-hint">Searching workspace files…</div>
            )}
            {fileMatches.map((file) => (
              <button
                key={file.path}
                type="button"
                className="canvas-action-item"
                onClick={() => { props.onOpenFile(file.path); setQuery(""); }}
                title={file.path}
              >
                <FileText size={15} />
                <span className="canvas-action-label">{baseName(file.name)}</span>
                <span className="canvas-action-meta">{file.name}</span>
              </button>
            ))}
          </div>
        )}

        <div className="canvas-action-list" role="list">
          {filteredActions.map((item) => {
            const Icon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={classNames("canvas-action-item", item.active && "active")}
                onClick={item.onClick}
              >
                <Icon size={15} />
                <span className="canvas-action-label">{item.label}</span>
                {item.chevron && <ChevronRight size={14} className="canvas-action-chevron" />}
              </button>
            );
          })}
        </div>

        {drawer === "file" && (
          <div className="canvas-inline-panel">
            <div className="canvas-inline-head">
              <span>{props.recentFiles.length ? "Recent & workspace files" : "Open a workspace file"}</span>
              <button type="button" onClick={() => setDrawer(null)} aria-label="Close"><X size={13} /></button>
            </div>
            {props.recentFiles.length > 0 ? (
              <div className="canvas-inline-list">
                {props.recentFiles.slice(0, 8).map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    className="canvas-action-item compact"
                    title={filePath}
                    onClick={() => { props.onOpenFile(filePath); setDrawer(null); }}
                  >
                    <FileText size={14} />
                    <span className="canvas-action-label">{baseName(filePath)}</span>
                    <span className="canvas-action-meta">{filePath}</span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="canvas-home-hint">
                Type 2+ letters in “Search or enter a URL” above to find any workspace file.
              </p>
            )}
          </div>
        )}

        {drawer === "terminal" && (
          <form className="canvas-inline-panel" onSubmit={(e) => void submitCommand(e)}>
            <div className="canvas-inline-head">
              <span>Run background command{props.cwd ? ` · ${baseName(props.cwd)}` : ""}</span>
              <button type="button" onClick={() => setDrawer(null)} aria-label="Close"><X size={13} /></button>
            </div>
            <div className="canvas-inline-form">
              <Terminal size={13} />
              <input
                autoFocus
                type="text"
                value={cmdInput}
                placeholder="e.g. npm run dev or bun test"
                onChange={(event) => setCmdInput(event.target.value)}
                disabled={!props.sessionId || cmdBusy}
              />
              <button type="submit" className="canvas-inline-submit" disabled={!cmdInput.trim() || !props.sessionId || cmdBusy}>
                <Play size={12} /> Run
              </button>
            </div>
          </form>
        )}

        {drawer === "side-question" && (
          <form className="canvas-inline-panel" onSubmit={(e) => void submitSideQuestion(e)}>
            <div className="canvas-inline-head">
              <span>Ask Advisor (/advisor)</span>
              <button type="button" onClick={() => setDrawer(null)} aria-label="Close"><X size={13} /></button>
            </div>
            <div className="canvas-inline-form">
              <MessageSquarePlus size={13} />
              <input
                autoFocus
                type="text"
                value={sideInput}
                placeholder="Ask a quick question…"
                onChange={(event) => setSideInput(event.target.value)}
                disabled={!props.sessionId || sideBusy || !props.onAskSideQuestion}
              />
              <button
                type="submit"
                className="canvas-inline-submit"
                disabled={!sideInput.trim() || !props.sessionId || sideBusy || !props.onAskSideQuestion}
              >
                <Send size={12} /> Ask
              </button>
            </div>
          </form>
        )}

        {drawer === "plugins" && (
          <div className="canvas-inline-panel">
            <div className="canvas-inline-head">
              <span>Plugins</span>
              <button type="button" onClick={() => setDrawer(null)} aria-label="Close"><X size={13} /></button>
            </div>
            {pluginEntries.length > 0 ? (
              <div className="canvas-inline-list">
                {pluginEntries.map((plugin) => (
                  <div key={plugin.id} className="canvas-action-item compact static">
                    <Puzzle size={14} />
                    <span className="canvas-action-label">{plugin.id}</span>
                    <span className="canvas-action-meta">
                      {[plugin.skills ? `${plugin.skills} skills` : "", plugin.commands ? `${plugin.commands} cmds` : ""]
                        .filter(Boolean).join(" · ")}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="canvas-home-hint">No active session plugins loaded.</p>
            )}
            <button type="button" className="canvas-see-all" onClick={() => { setDrawer(null); props.onOpenPlugins(); }}>
              Manage plugins in Settings →
            </button>
          </div>
        )}

        <section className="canvas-bg-section" aria-label="Background Tasks">
          <div className="canvas-bg-head">
            <span>Background Tasks</span>
            <span className="canvas-bg-count">{orderedTasks.length}</span>
          </div>
          {visibleTasks.length > 0 ? (
            <div className="canvas-bg-list">
              {visibleTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className="canvas-bg-row"
                  onClick={props.onOpenBackground}
                  title={`${task.command} · ${timeAgo(task.startedAt)}`}
                >
                  <SquareTerminal size={14} className={classNames(task.status === "running" && "running")} />
                  <span className="canvas-bg-label">{task.description || task.command}</span>
                  {task.port && <span className="canvas-bg-port">:{task.port}</span>}
                </button>
              ))}
            </div>
          ) : (
            <p className="canvas-home-hint muted">No background tasks in this chat yet.</p>
          )}
          {orderedTasks.length > 0 && (
            <button type="button" className="canvas-see-all" onClick={props.onOpenBackground}>
              See all
            </button>
          )}
        </section>
      </div>
    </div>
  );
}
