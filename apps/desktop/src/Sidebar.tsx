import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Archive, Bot, ChevronDown, ChevronRight, GitBranch, Terminal, MoreHorizontal, PanelLeft, Plus, Search, Settings, SquarePen, Users,
} from "lucide-react";
import type { Config, Session, SessionStatus, Stats } from "./types";
import { api } from "./api";
import { baseName, classNames, formatDateTime } from "./util";

interface Props {
  sessions: Session[];
  activeId?: string;
  activeCwd?: string;
  config: Config | null;
  stats: Stats | null;
  workspaceMode: WorkspaceMode;
  botRoster?: ReactNode;
  onModeChange: (mode: WorkspaceMode) => void;
  onSelect: (id: string) => void;
  onCreate: (cwd?: string, title?: string) => Promise<void>;
  onNewBot?: () => void;
  onNewGroup?: () => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onArchive: (id: string) => Promise<void>;
  onUnread: (id: string, unread: boolean) => Promise<void>;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onToggle: () => void;
  onFork: (id: string) => Promise<void>;
  worktreeProgress?: { jobId: string; message: string } | null;
  width?: number;
  onChangeWidth?: (width: number) => void;
  onResetWidth?: () => void;
}

interface TreeNode { session: Session; depth: number }

/** Two ways to run Chorux: the ordinary agent chat, or the bot crew. */
export type WorkspaceMode = "harness" | "bots";

interface MenuState {
  session: Session;
  x: number;
  y: number;
}

interface RenameState {
  id: string;
  value: string;
  original: string;
}

function statusOf(session: Session): SessionStatus {
  return session.status ?? (session.unread ? "done" : "idle");
}

function statusLabel(status: SessionStatus): string {
  if (status === "working") return "Agent is working";
  if (status === "attention") return "Waiting for your input";
  if (status === "done") return "Finished · unread";
  return "Idle";
}

function buildTree(list: Session[]): TreeNode[] {
  const ids = new Set(list.map((s) => s.id));
  const byParent = new Map<string | undefined, Session[]>();
  for (const session of list) {
    const parent = typeof session.meta?.parentSessionId === "string" ? session.meta.parentSessionId : undefined;
    const key = parent && ids.has(parent) && session.meta?.kind === "fork" ? parent : undefined;
    byParent.set(key, [...(byParent.get(key) ?? []), session]);
  }
  for (const group of byParent.values()) group.sort((a, b) => b.updatedAt - a.updatedAt);
  const out: TreeNode[] = [];
  const walk = (session: Session, depth: number) => {
    out.push({ session, depth });
    for (const child of byParent.get(session.id) ?? []) walk(child, depth + 1);
  };
  for (const root of byParent.get(undefined) ?? []) walk(root, 0);
  return out;
}

export function Sidebar(props: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem("chorux:collapsed-projects");
      return new Set(raw ? JSON.parse(raw) as string[] : []);
    } catch { return new Set(); }
  });
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const [info, setInfo] = useState<Session | null>(null);
  const [archiving, setArchiving] = useState<string | null>(null);
  const [draggingWidth, setDraggingWidth] = useState(false);
  const renameCancelled = useRef(false);
  const stopWidthDrag = useRef<(() => void) | null>(null);

  useEffect(() => () => stopWidthDrag.current?.(), []);

  const groups = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const session of props.sessions) {
      const list = map.get(session.cwd) ?? [];
      list.push(session);
      map.set(session.cwd, list);
    }
    return [...map.entries()]
      .map(([cwd, list]) => ({
        cwd,
        list,
        updatedAt: Math.max(...list.map((s) => s.updatedAt)),
        tree: buildTree(list),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [props.sessions]);

  const activeSession = props.sessions.find((s) => s.id === props.activeId);
  const activeProject = props.activeCwd ?? activeSession?.cwd;

  useEffect(() => {
    if (!activeProject) return;
    setCollapsed((prev) => {
      if (!prev.has(activeProject)) return prev;
      const next = new Set(prev);
      next.delete(activeProject);
      localStorage.setItem("chorux:collapsed-projects", JSON.stringify([...next]));
      return next;
    });
  }, [activeProject]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const esc = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", close);
      document.addEventListener("keydown", esc);
      window.addEventListener("resize", close);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  function toggleProject(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      localStorage.setItem("chorux:collapsed-projects", JSON.stringify([...next]));
      return next;
    });
  }

  async function create(target?: string, sessionTitle?: string) {
    setBusy(true);
    try { await props.onCreate(target, sessionTitle); }
    finally { setBusy(false); }
  }

  function openRowMenu(event: React.MouseEvent, session: Session) {
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = 194;
    const height = 236;
    setMenu({
      session,
      x: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8)),
    });
  }

  async function archive(session: Session) {
    setArchiving(session.id);
    try { await props.onArchive(session.id); }
    finally { setArchiving(null); }
  }

  async function commitRename() {
    const current = renaming;
    setRenaming(null);
    const next = current?.value.trim();
    if (!current || !next || next === current.original) return;
    await props.onRename(current.id, next);
  }

  const lastProject = props.stats?.lastProject ?? props.config?.defaultCwd;

  return (
    <aside
      className={classNames("sidebar", Boolean(props.botRoster) && "bots-sidebar")}
      style={props.width ? { width: props.width, flex: `0 0 ${props.width}px` } : undefined}
    >
      {props.onChangeWidth && (
        <div
          className={classNames("sidebar-resize", draggingWidth && "dragging")}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={210}
          aria-valuemax={460}
          aria-valuenow={props.width ?? 252}
          title="Drag to resize sidebar · double-click to reset"
          onDoubleClick={() => props.onResetWidth?.()}
          onKeyDown={(event) => {
            const currentW = props.width ?? 252;
            const maxW = Math.min(460, Math.floor(window.innerWidth * 0.45));
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              props.onChangeWidth?.(Math.max(210, currentW - 12));
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              props.onChangeWidth?.(Math.min(Math.max(240, maxW), currentW + 12));
            } else if (event.key === "Home") {
              event.preventDefault();
              props.onResetWidth?.();
            }
          }}
          onPointerDown={(event) => {
            event.preventDefault();
            stopWidthDrag.current?.();
            const el = event.currentTarget as HTMLElement;
            const aside = el.parentElement;
            const startX = event.clientX;
            const startW = props.width ?? aside?.getBoundingClientRect().width ?? 252;
            const pointerId = event.pointerId;
            setDraggingWidth(true);
            try { el.setPointerCapture(pointerId); } catch { /* synthetic/unsupported */ }
            const onMove = (moveEvent: PointerEvent) => {
              const maxW = Math.min(460, Math.floor(window.innerWidth * 0.45));
              const next = Math.round(startW + (moveEvent.clientX - startX));
              props.onChangeWidth?.(Math.max(210, Math.min(Math.max(240, maxW), next)));
            };
            const finish = () => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", finish);
              window.removeEventListener("pointercancel", finish);
              try { el.releasePointerCapture(pointerId); } catch { /* noop */ }
              stopWidthDrag.current = null;
              setDraggingWidth(false);
            };
            stopWidthDrag.current = finish;
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", finish);
            window.addEventListener("pointercancel", finish);
          }}
        />
      )}
      <div className="sidebar-top">
        <div className="workspace-mode" role="group" aria-label="Workspace mode">
          {(["harness", "bots"] as const).map((mode) => (
            <button
              key={mode}
              className={classNames("workspace-mode-btn", props.workspaceMode === mode && "active")}
              onClick={() => props.onModeChange(mode)}
              aria-pressed={props.workspaceMode === mode}
              title={mode === "harness" ? "Harness: your ordinary Chorux chats" : "Bots: your bot crew"}
            >
              {mode === "harness" ? <><Terminal size={14} /> Chorux</> : <><Bot size={14} /> Bots</>}
            </button>
          ))}
        </div>
        <button className="side-hide" onClick={props.onToggle} title="Hide sessions">
          <PanelLeft size={15} />
        </button>
      </div>

      <div className="sidebar-actions">
        {props.workspaceMode === "bots" ? (
          <>
            <div className="sidebar-bots-cta-row">
              <button
                className="side-action sidebar-new-session"
                onClick={() => props.onNewBot?.()}
                disabled={busy}
                title="New bot"
              >
                <SquarePen size={14} />
                <span>New chat</span>
              </button>
              {props.onNewGroup && (
                <button
                  type="button"
                  className="side-action sidebar-new-group"
                  onClick={props.onNewGroup}
                  disabled={busy}
                  title="New group chat"
                  aria-label="New group chat"
                >
                  <Users size={14} />
                </button>
              )}
            </div>
            <button
              className="side-action"
              onClick={props.onOpenSearch}
              title="Search chats (⌘K)"
            >
              <Search size={14} /> <span>Search chats</span>
            </button>
          </>
        ) : (
          <>
            <button
              className="side-action sidebar-new-session"
              onClick={() => void create(lastProject)}
              disabled={busy}
              title="New session"
            >
              <SquarePen size={15} />
              <span>New session</span>
            </button>
            <button
              className="side-action"
              onClick={props.onOpenSearch}
              title="Command palette (⌘K)"
            >
              <Search size={15} /> <span>Search or run a command</span>
            </button>
            <button className="side-action" onClick={props.onOpenSettings} title="Settings">
              <Settings size={15} /> <span>Settings</span>
            </button>
          </>
        )}
      </div>

      {!props.botRoster && props.worktreeProgress && (
        <div className="sidebar-worktree-progress"><GitBranch size={12} /><span>{props.worktreeProgress.message}</span></div>
      )}

      {props.botRoster ?? <div className="session-list">
        {groups.map((group) => {
          const isCollapsed = collapsed.has(group.cwd);
          const isActive = group.cwd === activeProject;
          return (
            <div className="project-group" key={group.cwd}>
              <button className={classNames("project-head", isActive && "active")} onClick={() => toggleProject(group.cwd)} title={group.cwd}>
                {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                <span className="project-name">{baseName(group.cwd)}</span>
                <span
                  className="project-plus"
                  role="button"
                  title="New session in this project"
                  onClick={(e) => { e.stopPropagation(); void create(group.cwd); }}
                >
                  <Plus size={13} />
                </span>
              </button>
              {!isCollapsed && (
                <div className="project-sessions">
                  {group.tree.map(({ session, depth }) => {
                    const status = statusOf(session);
                    const isRenaming = renaming?.id === session.id;
                    return (
                      <div
                        key={session.id}
                        className={classNames("session-row", session.id === props.activeId && "active")}
                        style={{ paddingLeft: 7 + depth * 16 }}
                      >
                        {isRenaming ? (
                          <div className="session-main">
                            <span className={classNames("session-status", status)} />
                            <input
                              className="session-rename"
                              value={renaming.value}
                              autoFocus
                              onChange={(e) => setRenaming({ ...renaming, value: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void commitRename();
                                if (e.key === "Escape") {
                                  renameCancelled.current = true;
                                  setRenaming(null);
                                }
                              }}
                              onBlur={() => {
                                if (renameCancelled.current) renameCancelled.current = false;
                                else void commitRename();
                              }}
                            />
                          </div>
                        ) : (
                          <button
                            className="session-main"
                            onClick={() => props.onSelect(session.id)}
                            title={session.title}
                          >
                            <span className={classNames("session-status", status)} title={statusLabel(status)} />
                            <span className="session-title">{session.title}</span>
                          </button>
                        )}
                        <div className="session-actions">
                          <button
                            className="session-action"
                            title="Archive session"
                            disabled={archiving === session.id}
                            onClick={(e) => { e.stopPropagation(); void archive(session); }}
                          >
                            <Archive size={13} />
                          </button>
                          <button
                            className="session-action"
                            title="More"
                            onClick={(e) => openRowMenu(e, session)}
                          >
                            <MoreHorizontal size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}

                </div>
              )}
            </div>
          );
        })}
        {!groups.length && (
          <div className="sidebar-empty">No sessions yet.</div>
        )}
      </div>}

      {!props.botRoster && menu && (
        <div
          className="session-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button onClick={() => {
            setMenu(null);
            renameCancelled.current = false;
            setRenaming({ id: menu.session.id, value: menu.session.title, original: menu.session.title });
          }}>Rename</button>
          <button onClick={() => {
            const session = menu.session;
            setMenu(null);
            void props.onUnread(session.id, !session.unread);
          }}>{menu.session.unread ? "Mark as read" : "Mark as unread"}</button>
          <button onClick={() => { setInfo(menu.session); setMenu(null); }}>Info</button>
          <div className="session-menu-divider" />
          <button onClick={() => { const session = menu.session; setMenu(null); void props.onFork(session.id); }}>Fork this chat</button>
          <button onClick={() => { const session = menu.session; setMenu(null); void archive(session); }}>Archive</button>
          <button className="danger" onClick={() => { const session = menu.session; setMenu(null); props.onDelete(session.id); }}>Delete session</button>
        </div>
      )}

      {!props.botRoster && info && (
        <div className="session-info-backdrop" onMouseDown={() => setInfo(null)}>
          <div className="session-info" onMouseDown={(e) => e.stopPropagation()}>
            <div className="session-info-head">
              <div>
                <div className="session-info-eyebrow">Session</div>
                <h3>{info.title}</h3>
              </div>
              <button className="session-info-close" onClick={() => setInfo(null)}>Close</button>
            </div>
            <div className="session-info-rows">
              <div><span>Created</span><b>{formatDateTime(info.createdAt)}</b></div>
              <div><span>Last activity</span><b>{formatDateTime(info.updatedAt)}</b></div>
              <div><span>Status</span><b>{statusLabel(statusOf(info))}</b></div>
              <div><span>Model</span><b>{info.model ?? props.config?.model ?? "default"}</b></div>
              <div><span>Reasoning</span><b>{info.effort}</b></div>
              <div><span>Workspace</span><b className="path">{info.cwd}</b></div>
              <div><span>ID</span><b className="path">{info.id}</b></div>
            </div>
            <div className="session-info-actions">
              <button className="ghost" onClick={() => {
                const next = !info.unread;
                void props.onUnread(info.id, next);
                setInfo({ ...info, unread: next, status: next ? "done" : "idle" });
              }}>{info.unread ? "Mark as read" : "Mark as unread"}</button>
              <button className="primary-mini" onClick={() => setInfo(null)}>Done</button>
            </div>
          </div>
        </div>
      )}
      {props.workspaceMode === "bots" && (
        <div className="sidebar-footer">
          <button className="side-action" onClick={props.onOpenSettings} title="Settings">
            <Settings size={14} /> <span>Settings</span>
          </button>
        </div>
      )}
    </aside>
  );
}
