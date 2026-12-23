import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  Archive, ChevronDown, ChevronRight, ExternalLink, GitBranch, Loader2, MoreHorizontal, Pin, Plus,
} from "lucide-react";
import {
  IconCloseClean, IconDownloadUpdate, IconGroupCrew, IconNewChat, IconSearchLens, IconSettingsGear, IconSidebarPane, IconThemeMoon, IconThemeSun,
} from "./ChoruxIcons";
import type { UpdateStatus } from "./api";
import type { Config, Session, SessionStatus, Stats, UiPrefs } from "./types";
import { baseName, classNames, formatDateTime } from "./util";
import { type BotsSubMode, type WorkspaceMode } from "./WorkspaceModeSwitcher";

export type { WorkspaceMode, BotsSubMode };

interface Props {
  sessions: Session[];
  activeId?: string;
  activeCwd?: string;
  config: Config | null;
  stats: Stats | null;
  workspaceMode: WorkspaceMode;
  preferredBotMode?: BotsSubMode;
  activeDotJobsCount?: number;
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
  updateStatus?: UpdateStatus | null;
  onInstallUpdate?: () => Promise<void> | void;
  onCheckUpdates?: () => Promise<void> | void;
  width?: number;
  onChangeWidth?: (width: number) => void;
  onResetWidth?: () => void;
  theme?: UiPrefs["theme"];
  onToggleTheme?: () => void;
}

interface TreeNode { session: Session; depth: number }

/** Two ways to run Chorux: the ordinary agent chat, or the bot crew. */

interface MenuState {
  session: Session;
  x: number;
  y: number;
}

interface ProjectMenuState {
  cwd: string;
  x: number;
  y: number;
}

interface RenameState {
  id: string;
  value: string;
  original: string;
}

function readStoredList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeStoredList(key: string, items: Iterable<string>) {
  try {
    localStorage.setItem(key, JSON.stringify([...items]));
  } catch { /* ignore */ }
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

function buildTree(list: Session[], pinnedSessions: Set<string>): TreeNode[] {
  const ids = new Set(list.map((s) => s.id));
  const byParent = new Map<string | undefined, Session[]>();
  for (const session of list) {
    const parent = typeof session.meta?.parentSessionId === "string" ? session.meta.parentSessionId : undefined;
    const key = parent && ids.has(parent) && session.meta?.kind === "fork" ? parent : undefined;
    byParent.set(key, [...(byParent.get(key) ?? []), session]);
  }
  for (const group of byParent.values()) {
    group.sort((a, b) => {
      const aPinned = pinnedSessions.has(a.id) ? 1 : 0;
      const bPinned = pinnedSessions.has(b.id) ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return b.updatedAt - a.updatedAt;
    });
  }
  const out: TreeNode[] = [];
  const walk = (session: Session, depth: number) => {
    out.push({ session, depth });
    for (const child of byParent.get(session.id) ?? []) walk(child, depth + 1);
  };
  for (const root of byParent.get(undefined) ?? []) walk(root, 0);
  return out;
}

export function Sidebar(props: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readStoredList("chorux:collapsed-projects")));
  const [pinnedSessions, setPinnedSessions] = useState<Set<string>>(() => new Set(readStoredList("chorux:pinned-sessions")));
  const [pinnedProjects, setPinnedProjects] = useState<Set<string>>(() => new Set(readStoredList("chorux:pinned-projects")));
  const [projectOrder, setProjectOrder] = useState<string[]>(() => readStoredList("chorux:project-order"));
  const [draggedProject, setDraggedProject] = useState<string | null>(null);
  const [dragOverProject, setDragOverProject] = useState<{ cwd: string; position: "before" | "after" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [projectMenu, setProjectMenu] = useState<ProjectMenuState | null>(null);
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const [info, setInfo] = useState<Session | null>(null);
  const [archiving, setArchiving] = useState<string | null>(null);
  const [draggingWidth, setDraggingWidth] = useState(false);
  const renameCancelled = useRef(false);
  const stopWidthDrag = useRef<(() => void) | null>(null);
  const stopProjectDrag = useRef<(() => void) | null>(null);
  const suppressNextProjectClick = useRef(false);
  const projectRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => () => {
    stopWidthDrag.current?.();
    stopProjectDrag.current?.();
  }, []);

  useEffect(() => {
    if (!props.sessions.length) return;
    const latestByCwd = new Map<string, number>();
    for (const s of props.sessions) {
      latestByCwd.set(s.cwd, Math.max(latestByCwd.get(s.cwd) ?? 0, s.updatedAt));
    }
    setProjectOrder((prev) => {
      const seen = new Set(prev);
      const added = [...latestByCwd.keys()]
        .filter((cwd) => !seen.has(cwd))
        .sort((a, b) => (latestByCwd.get(b) ?? 0) - (latestByCwd.get(a) ?? 0));
      if (!added.length) return prev;
      const next = [...prev, ...added];
      writeStoredList("chorux:project-order", next);
      return next;
    });
  }, [props.sessions]);

  const groups = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const session of props.sessions) {
      const list = map.get(session.cwd) ?? [];
      list.push(session);
      map.set(session.cwd, list);
    }
    const orderIdx = new Map(projectOrder.map((cwd, idx) => [cwd, idx]));
    return [...map.entries()]
      .map(([cwd, list]) => ({
        cwd,
        list,
        updatedAt: Math.max(...list.map((s) => s.updatedAt)),
        tree: buildTree(list, pinnedSessions),
      }))
      .sort((a, b) => {
        const aPin = pinnedProjects.has(a.cwd) ? 1 : 0;
        const bPin = pinnedProjects.has(b.cwd) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        const aIdx = orderIdx.get(a.cwd);
        const bIdx = orderIdx.get(b.cwd);
        if (aIdx !== undefined && bIdx !== undefined) return aIdx - bIdx;
        if (aIdx !== undefined) return -1;
        if (bIdx !== undefined) return 1;
        return b.updatedAt - a.updatedAt;
      });
  }, [props.sessions, projectOrder, pinnedProjects, pinnedSessions]);

  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  const activeSession = props.sessions.find((s) => s.id === props.activeId);
  const activeProject = props.activeCwd ?? activeSession?.cwd;

  useEffect(() => {
    if (!activeProject) return;
    setCollapsed((prev) => {
      if (!prev.has(activeProject)) return prev;
      const next = new Set(prev);
      next.delete(activeProject);
      writeStoredList("chorux:collapsed-projects", next);
      return next;
    });
  }, [activeProject]);

  useEffect(() => {
    if (!menu && !projectMenu) return;
    const close = () => {
      setMenu(null);
      setProjectMenu(null);
    };
    const esc = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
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
  }, [menu, projectMenu]);

  function toggleProject(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      writeStoredList("chorux:collapsed-projects", next);
      return next;
    });
  }

  function togglePinSession(sessionId: string) {
    setPinnedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId); else next.add(sessionId);
      writeStoredList("chorux:pinned-sessions", next);
      return next;
    });
  }

  function togglePinProject(cwd: string) {
    setPinnedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd); else next.add(cwd);
      writeStoredList("chorux:pinned-projects", next);
      return next;
    });
  }

  function moveProject(cwd: string, direction: -1 | 1) {
    const isPinned = pinnedProjects.has(cwd);
    const sameGroup = groups.filter((g) => pinnedProjects.has(g.cwd) === isPinned).map((g) => g.cwd);
    const idx = sameGroup.indexOf(cwd);
    const swapIdx = idx + direction;
    if (idx === -1 || swapIdx < 0 || swapIdx >= sameGroup.length) return;
    const neighbor = sameGroup[swapIdx];
    const currentOrder = groups.map((g) => g.cwd);
    const a = currentOrder.indexOf(cwd);
    const b = currentOrder.indexOf(neighbor);
    if (a === -1 || b === -1) return;
    const nextOrder = [...currentOrder];
    [nextOrder[a], nextOrder[b]] = [nextOrder[b], nextOrder[a]];
    setProjectOrder(nextOrder);
    writeStoredList("chorux:project-order", nextOrder);
  }

  function reorderProjectDrop(fromCwd: string, toCwd: string, position: "before" | "after" = "before") {
    if (!fromCwd || !toCwd || fromCwd === toCwd) return;
    const targetPinned = pinnedProjects.has(toCwd);
    if (pinnedProjects.has(fromCwd) !== targetPinned) {
      setPinnedProjects((prev) => {
        const next = new Set(prev);
        if (targetPinned) next.add(fromCwd); else next.delete(fromCwd);
        writeStoredList("chorux:pinned-projects", next);
        return next;
      });
    }
    const currentOrder = groupsRef.current.map((g) => g.cwd).filter((c) => c !== fromCwd);
    const targetIdx = currentOrder.indexOf(toCwd);
    if (targetIdx === -1) return;
    const insertIdx = position === "after" ? targetIdx + 1 : targetIdx;
    currentOrder.splice(insertIdx, 0, fromCwd);
    setProjectOrder(currentOrder);
    writeStoredList("chorux:project-order", currentOrder);
  }

  function startProjectDrag(event: ReactPointerEvent<HTMLButtonElement>, cwd: string) {
    if (event.button !== 0 || groupsRef.current.length < 2) return;
    stopProjectDrag.current?.();
    const startY = event.clientY;
    let active = false;
    let latestTarget: { cwd: string; position: "before" | "after" } | null = null;

    const findTarget = (clientY: number): { cwd: string; position: "before" | "after" } | null => {
      const list = groupsRef.current;
      if (list.length < 2) return null;
      let chosen: { cwd: string; position: "before" | "after" } | null = null;
      for (const item of list) {
        const el = projectRefs.current.get(item.cwd);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (clientY >= rect.top && clientY <= rect.bottom) {
          chosen = { cwd: item.cwd, position: clientY >= rect.top + rect.height / 2 ? "after" : "before" };
          break;
        }
      }
      if (!chosen) {
        const first = list[0];
        const last = list[list.length - 1];
        const firstRect = projectRefs.current.get(first.cwd)?.getBoundingClientRect();
        const lastRect = projectRefs.current.get(last.cwd)?.getBoundingClientRect();
        if (firstRect && clientY < firstRect.top) {
          chosen = { cwd: first.cwd, position: "before" };
        } else if (lastRect && clientY > lastRect.bottom) {
          chosen = { cwd: last.cwd, position: "after" };
        }
      }
      if (!chosen || chosen.cwd === cwd) return null;
      return chosen;
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (!active) {
        if (Math.abs(moveEvent.clientY - startY) < 5) return;
        active = true;
        suppressNextProjectClick.current = true;
        setDraggedProject(cwd);
      }
      moveEvent.preventDefault();
      const target = findTarget(moveEvent.clientY);
      latestTarget = target;
      setDragOverProject((prev) => {
        if (!target && !prev) return prev;
        if (target && prev && target.cwd === prev.cwd && target.position === prev.position) return prev;
        return target;
      });
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      stopProjectDrag.current = null;
      if (active) {
        setDraggedProject(null);
        setDragOverProject(null);
        if (commit && latestTarget) {
          reorderProjectDrop(cwd, latestTarget.cwd, latestTarget.position);
        }
        setTimeout(() => { suppressNextProjectClick.current = false; }, 0);
      }
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    stopProjectDrag.current = () => finish(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  async function create(target?: string, sessionTitle?: string) {
    setBusy(true);
    try { await props.onCreate(target, sessionTitle); }
    finally { setBusy(false); }
  }

  function openRowMenu(event: React.MouseEvent, session: Session) {
    event.stopPropagation();
    setProjectMenu(null);
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = 194;
    const height = 272;
    setMenu({
      session,
      x: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8)),
    });
  }

  function openProjectMenu(event: React.MouseEvent, cwd: string) {
    event.preventDefault();
    event.stopPropagation();
    setMenu(null);
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = 194;
    const height = 180;
    const x = event.type === "contextmenu" ? event.clientX : rect.right - width;
    const y = event.type === "contextmenu" ? event.clientY : rect.bottom + 4;
    setProjectMenu({
      cwd,
      x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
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
        <div className="sidebar-mode-spacer" aria-hidden="true" />
        <button className="side-hide" onClick={props.onToggle} title="Hide sessions">
          <IconSidebarPane size={16} />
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
                <IconNewChat size={14} />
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
                  <IconGroupCrew size={16} />
                </button>
              )}
            </div>
            <button
              className="side-action"
              onClick={props.onOpenSearch}
              title="Search chats (⌘K)"
            >
              <IconSearchLens size={14} /> <span>Search chats</span>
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
              <IconNewChat size={15} />
              <span>New session</span>
            </button>
            <button
              className="side-action"
              onClick={props.onOpenSearch}
              title="Command palette (⌘K)"
            >
              <IconSearchLens size={15} /> <span>Search or run a command</span>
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
          const isPinned = pinnedProjects.has(group.cwd);
          const isDragging = draggedProject === group.cwd;
          const dragOverPos = dragOverProject?.cwd === group.cwd && draggedProject !== group.cwd ? dragOverProject.position : null;
          return (
            <div
              className={classNames(
                "project-group",
                isPinned && "pinned",
                isDragging && "dragging",
                dragOverPos === "before" && "drag-over-before",
                dragOverPos === "after" && "drag-over-after",
              )}
              key={group.cwd}
              ref={(el) => {
                if (el) projectRefs.current.set(group.cwd, el);
                else projectRefs.current.delete(group.cwd);
              }}
            >
              <div
                className={classNames("project-head", isActive && "active", isPinned && "pinned")}
                onContextMenu={(event) => openProjectMenu(event, group.cwd)}
              >
                <button
                  type="button"
                  className="project-head-toggle"
                  onPointerDown={(event) => startProjectDrag(event, group.cwd)}
                  onClick={() => {
                    if (suppressNextProjectClick.current) {
                      suppressNextProjectClick.current = false;
                      return;
                    }
                    toggleProject(group.cwd);
                  }}
                  title={`${group.cwd} · Drag up/down or click ⋯ to reorder / pin`}
                >
                  {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  {isPinned && <Pin size={10} className="project-pin-icon" aria-label="Pinned project" />}
                  <span className="project-name">{baseName(group.cwd)}</span>
                </button>
                <div className="project-head-actions">
                  <button
                    type="button"
                    className="project-plus"
                    title="Project options (Pin / Reorder)"
                    aria-label={`Project options for ${baseName(group.cwd)}`}
                    onClick={(e) => openProjectMenu(e, group.cwd)}
                  >
                    <MoreHorizontal size={12} />
                  </button>
                  <button
                    type="button"
                    className="project-plus"
                    title="New session in this project"
                    aria-label={`New session in ${baseName(group.cwd)}`}
                    onClick={(e) => { e.stopPropagation(); void create(group.cwd); }}
                  >
                    <Plus size={13} />
                  </button>
                </div>
              </div>
              {!isCollapsed && (
                <div className="project-sessions">
                  {group.tree.map(({ session, depth }) => {
                    const status = statusOf(session);
                    const isRenaming = renaming?.id === session.id;
                    const sessionPinned = pinnedSessions.has(session.id);
                    return (
                      <div
                        key={session.id}
                        className={classNames("session-row", session.id === props.activeId && "active", sessionPinned && "pinned")}
                        style={{ paddingLeft: 7 + depth * 16 }}
                      >
                        {isRenaming ? (
                          <div className="session-main session-main-editing">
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
                            {sessionPinned && <Pin size={10} className="session-pin-badge" aria-label="Pinned chat" />}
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
            const id = menu.session.id;
            setMenu(null);
            togglePinSession(id);
          }}>{pinnedSessions.has(menu.session.id) ? "Unpin chat" : "Pin chat"}</button>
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

      {!props.botRoster && projectMenu && (() => {
        const cwd = projectMenu.cwd;
        const isPinned = pinnedProjects.has(cwd);
        const sameGroup = groups.filter((g) => pinnedProjects.has(g.cwd) === isPinned).map((g) => g.cwd);
        const pos = sameGroup.indexOf(cwd);
        return (
          <div
            className="session-menu"
            style={{ left: projectMenu.x, top: projectMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button onClick={() => { setProjectMenu(null); togglePinProject(cwd); }}>
              {isPinned ? "Unpin project" : "Pin project to top"}
            </button>
            <button disabled={pos <= 0} onClick={() => { setProjectMenu(null); moveProject(cwd, -1); }}>
              Move up
            </button>
            <button disabled={pos === -1 || pos >= sameGroup.length - 1} onClick={() => { setProjectMenu(null); moveProject(cwd, 1); }}>
              Move down
            </button>
            <div className="session-menu-divider" />
            <button onClick={() => { setProjectMenu(null); void create(cwd); }}>
              New session
            </button>
          </div>
        );
      })()}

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
      <div className="sidebar-footer">
        <SidebarUpdateFooter
          updateStatus={props.updateStatus ?? null}
          onInstallUpdate={props.onInstallUpdate}
          onOpenSettings={props.onOpenSettings}
          theme={props.theme}
          onToggleTheme={props.onToggleTheme}
        />
      </div>
    </aside>
  );
}

function openExternalReleaseUrl(url: string) {
  if (isTauri()) {
    void invoke("open_external", { url }).catch(() => window.open(url, "_blank", "noopener"));
    return;
  }
  window.open(url, "_blank", "noopener");
}

function summarizeReleaseNotes(raw?: string | null): string[] {
  if (!raw) return ["Новая сборка готова к установке."];
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line
      .replace(/^#+\s*/, "")
      .replace(/^[-*•]\s+/, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim())
    .filter((line) => line && !/^(what'?s new|highlights|changelog)$/i.test(line))
    .slice(0, 4);
  if (lines.length === 0) return ["Новая сборка готова к установке."];
  return lines.map((l) => (l.length > 96 ? `${l.slice(0, 93).trim()}…` : l));
}

function SidebarUpdateFooter({
  updateStatus,
  onInstallUpdate,
  onOpenSettings,
  theme,
  onToggleTheme,
}: {
  updateStatus: UpdateStatus | null;
  onInstallUpdate?: () => Promise<void> | void;
  onOpenSettings: () => void;
  theme?: UiPrefs["theme"];
  onToggleTheme?: () => void;
}) {
  const [updateOpen, setUpdateOpen] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!updateOpen) return;
    const onDown = (ev: PointerEvent) => {
      if (popRef.current && !popRef.current.contains(ev.target as Node)) {
        setUpdateOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setUpdateOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [updateOpen]);

  const phase = updateStatus?.install.phase ?? "idle";
  const isBusy = phase === "downloading" || phase === "verifying" || phase === "installing" || phase === "restarting";
  const isError = phase === "error";
  const showUpdateBtn = Boolean(updateStatus?.updateAvailable) || isBusy || isError;
  const percent = updateStatus?.install.percent ?? 0;

  const shortVer = updateStatus?.latestVersion ? `v${updateStatus.latestVersion}` : "Обновить";
  const btnLabel = phase === "downloading"
    ? `${percent}%`
    : isBusy
      ? "…"
      : isError
        ? "Повтор"
        : shortVer;

  const releaseUrl = updateStatus?.releaseUrl || "https://github.com/Trappeew1ch/Chorux-Harness/releases";
  const sizeMb = updateStatus?.assetSize ? `${(updateStatus.assetSize / (1024 * 1024)).toFixed(1)} МБ` : null;

  return (
    <div className="sidebar-footer-anchor" ref={popRef}>
      {updateOpen && showUpdateBtn && updateStatus && (
        <div className="side-update-popover" role="dialog" aria-label="Доступно обновление Chorux">
          <div className="side-update-pop-head">
            <div className="side-update-pop-title">
              <strong>Chorux v{updateStatus.latestVersion ?? updateStatus.currentVersion}</strong>
              <span className="side-update-pop-badge">
                v{updateStatus.currentVersion} → v{updateStatus.latestVersion ?? updateStatus.currentVersion}
              </span>
            </div>
            <button
              type="button"
              className="side-update-pop-close"
              onClick={() => setUpdateOpen(false)}
              aria-label="Закрыть"
            >
              <IconCloseClean size={13} />
            </button>
          </div>

          <ul className="side-update-pop-notes-list">
            {summarizeReleaseNotes(updateStatus.notes).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>

          {sizeMb && !isBusy && !isError && (
            <div className="side-update-pop-meta">{sizeMb} · GitHub Releases</div>
          )}

          {(isBusy || isError) && (
            <div className={classNames("side-update-pop-status", isError && "is-error")}>
              <span>{updateStatus.install.error || updateStatus.install.message || (isBusy ? "Обновление…" : "")}</span>
              {phase === "downloading" && (
                <div className="side-update-pop-bar">
                  <div style={{ width: `${Math.max(4, Math.min(100, percent))}%` }} />
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className={classNames("side-update-install-btn", isBusy && "is-busy")}
            disabled={isBusy}
            onClick={() => {
              if (updateStatus.assetName && onInstallUpdate) {
                void onInstallUpdate();
              } else {
                openExternalReleaseUrl(releaseUrl);
              }
            }}
          >
            {isBusy ? (
              <Loader2 size={14} className="spin" />
            ) : (
              <IconDownloadUpdate size={14} />
            )}
            <span>
              {phase === "downloading"
                ? `Загрузка ${percent}%`
                : phase === "verifying"
                  ? "Проверка…"
                  : phase === "installing"
                    ? "Установка…"
                    : phase === "restarting"
                      ? "Перезапуск…"
                      : updateStatus.assetName
                        ? "Установить обновление"
                        : "Скачать с GitHub"}
            </span>
          </button>

          <div className="side-update-pop-links">
            <button type="button" onClick={() => openExternalReleaseUrl(releaseUrl)}>
              <span>Что нового</span>
              <ExternalLink size={11} />
            </button>
            <button
              type="button"
              onClick={() => {
                setUpdateOpen(false);
                onOpenSettings();
              }}
            >
              Настройки
            </button>
          </div>
        </div>
      )}

      <div className={classNames("sidebar-footer-row", showUpdateBtn && "has-update")}>
        <button className="side-action" onClick={onOpenSettings} title="Settings">
          <IconSettingsGear size={14} /> <span>Settings</span>
        </button>
        {showUpdateBtn && (
          <button
            type="button"
            className={classNames("side-update-btn", isBusy && "is-busy", isError && "is-error")}
            style={phase === "downloading" ? ({ "--update-progress": `${percent}%` } as CSSProperties) : undefined}
            onClick={() => setUpdateOpen((v) => !v)}
            title={
              updateStatus?.latestVersion
                ? `Доступно обновление Chorux v${updateStatus.latestVersion}`
                : "Обновление Chorux"
            }
            aria-label="Доступно обновление Chorux"
            aria-expanded={updateOpen}
          >
            {isBusy ? <Loader2 size={13} className="spin" /> : <IconDownloadUpdate size={14} />}
            <span>{btnLabel}</span>
          </button>
        )}
        {onToggleTheme && (
          <button
            type="button"
            className="side-theme-btn"
            onClick={onToggleTheme}
            title={theme === "light" ? "Переключить на тёмную тему" : "Переключить на светлую тему"}
            aria-label="Toggle theme"
          >
            {theme === "light" ? <IconThemeMoon size={16} /> : <IconThemeSun size={16} />}
          </button>
        )}
      </div>
    </div>
  );
}
