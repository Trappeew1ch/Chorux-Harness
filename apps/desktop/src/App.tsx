import { workCompleted, type WorkEvidence, type WorkRun } from "../../../packages/core/src/work";
import { WorkProgress } from "./WorkProgress";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity, AlertTriangle, ArrowLeftRight, Bot, Diff, Eye, EyeOff, GitBranch, Network, PanelLeft, PanelRight, Pause, Play, Plus, RotateCw, Target, X,
} from "lucide-react";
import type {
  ChoruxEvent, ApprovalRequest, AskRequest, ChatGptReasoning, ChatMessage, Checkpoint, Config, Effort, Extensions, Goal,
  Attachment, BackgroundTask, FileView, LiveTool, PermissionMode, RelatedSession, Session, SessionDetail, Stats,
  Suggestion, SwarmRun, SwarmWorker, UiPrefs, UsageWindow, ModelRouteUse, RunProgress, RunSummary,
} from "./types";
import { api, eventSource, attachmentUrl, fetchText, fileRawUrl } from "./api";
import { AgentStatus, RunResult, ModelRoutes, type RunSection } from "./AgentStatus";
import { ChatSearch, type PaletteAction } from "./ChatSearch";
import { Sidebar } from "./Sidebar";
import { Chat } from "./Chat";
import { Composer } from "./Composer";
import { QueueTray, type QueuedMessage } from "./QueueTray";
import { ChatViews, rememberChat, rememberedChat } from "./chat-view";
import { Settings, NAV_ITEMS, type SettingsSection } from "./Settings";
import { Preview, type PreviewEntry } from "./Preview";
import { Swarm } from "./Swarm";
import { Diffs } from "./Diffs";
import { ContextMeter } from "./ContextMeter";
import { PixelMark } from "./PixelMark";
import { Markdown } from "./Markdown";
import { failureLabel } from "./failures";
import { baseName, classNames, timeAgo } from "./util";

type RightTab = "run" | "preview" | "swarm" | "agents" | "diff" | "background" | "file" | "overview";

const TAB_TITLES: Record<RightTab, string> = {
  run: "Run", preview: "Preview", swarm: "Swarm", agents: "Agents",
  diff: "Diffs", background: "Background", file: "File", overview: "Overview",
};
const CANVAS_TABS: RightTab[] = ["run", "preview", "swarm", "agents", "diff", "file", "background"];
const IMAGE_IN_CANVAS = /\.(png|jpe?g|webp|gif|bmp|avif|ico|svg)$/i;
const MARKDOWN_IN_CANVAS = /(^https?:\/\/)|\.(md|markdown)$/i;

interface CanvasView {
  open: boolean;
  tab: RightTab;
  file: FileView | null;
  previewUrl?: string;
}


const GOAL_LABEL: Record<Goal["state"], string> = {
  pursuing: "active",
  paused: "paused",
  achieved: "achieved",
  budget_limited: "limit",
  stopped: "stopped",
};
type ToastKind = "info" | "error" | "success";

interface CachedChat {
  detail: SessionDetail;
  messages: ChatMessage[];
  before?: string;
  liveTools: Record<string, LiveTool>;
  suggestions: Suggestion[];
  checkpoints: Checkpoint[];
  goal: Goal | null;
  swarm: SwarmRun | null;
  previewUrl?: string;
  running: boolean;
  asks: AskRequest[];
  approval: ApprovalRequest | null;
  background: BackgroundTask[];
  related: RelatedSession[];
  progress: RunProgress | null;
  summary: RunSummary | null;
}

const UI_PREFS_KEY = "chorux:ui:v1";
const TRANSCRIPT_DEFAULT_V2 = "chorux:ui:transcript-v2";

function loadUiPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    const next = raw ? JSON.parse(raw) as Partial<UiPrefs> : {};
    let transcript: UiPrefs["transcript"] = next.transcript === "detailed" ? "detailed" : "casual";
    if (!localStorage.getItem(TRANSCRIPT_DEFAULT_V2)) {
      localStorage.setItem(TRANSCRIPT_DEFAULT_V2, "1");
      transcript = "casual";
    }
    return {
      density: next.density === "compact" ? "compact" : "comfortable",
      motion: next.motion === "reduced" ? "reduced" : "full",
      sidebar: next.sidebar === "open" || next.sidebar === "closed"
        ? next.sidebar
        : window.innerWidth > 1080 ? "open" : "closed",
      transcript,
      agentName: typeof next.agentName === "string" && next.agentName.trim() ? next.agentName.trim().slice(0, 32) : "Chorux",
      agentAvatar: next.agentAvatar === "orb" || next.agentAvatar === "initial" ? next.agentAvatar : "pixel",
      agentAccent: typeof next.agentAccent === "string" && /^#[0-9a-f]{6}$/i.test(next.agentAccent) && next.agentAccent.toLowerCase() !== "#c8a978" ? next.agentAccent : "#b9bec8",
    };
  } catch {
    return {
      density: "comfortable", motion: "full",
      sidebar: window.innerWidth > 1080 ? "open" : "closed",
      transcript: "casual",
      agentName: "Chorux", agentAvatar: "pixel", agentAccent: "#b9bec8",
    };
  }
}

function appendPartText(message: ChatMessage, text: string): ChatMessage {
  const parts = [...message.parts];
  const last = parts[parts.length - 1];
  if (last?.type === "text") parts[parts.length - 1] = { type: "text", text: last.text + text };
  else parts.push({ type: "text", text });
  return { ...message, parts };
}

function appendThinking(message: ChatMessage, text: string): ChatMessage {
  const parts = [...message.parts];
  const last = parts.filter((p) => p.type === "thinking").at(-1);
  if (last?.type === "thinking") {
    const index = parts.lastIndexOf(last);
    parts[index] = { type: "thinking", text: last.text + text };
  } else parts.push({ type: "thinking", text });
  return { ...message, parts };
}

function upsertWorker(workers: SwarmWorker[], worker: SwarmWorker): SwarmWorker[] {
  const index = workers.findIndex((w) => w.id === worker.id);
  if (index === -1) return [...workers, worker];
  const next = [...workers];
  next[index] = worker;
  return next;
}

function CheckOutputContent({ text, image, title, browser }: { text: string; image?: string; title: string; browser?: boolean }) {
  let report: { expectedSelector: string; visible: boolean; consoleErrors: string[] } | undefined;
  if (browser) {
    try {
      const result = JSON.parse(text) as { expectedSelector?: unknown; visible?: unknown; consoleErrors?: unknown };
      if (typeof result.expectedSelector === "string" && typeof result.visible === "boolean"
          && Array.isArray(result.consoleErrors) && result.consoleErrors.every((error) => typeof error === "string")) {
        report = { expectedSelector: result.expectedSelector, visible: result.visible, consoleErrors: result.consoleErrors };
      }
    } catch { /* Show saved unstructured output below. */ }
  }
  return <div className="work-log-output">
    {report && <dl className="work-log-report">
      <div><dt>Expected element</dt><dd><code>{report.expectedSelector}</code></dd></div>
      <div><dt>Visibility</dt><dd>{report.visible ? "Visible" : "Element missing or hidden"}</dd></div>
      <div><dt>Console errors</dt><dd>{report.consoleErrors.length ? report.consoleErrors.join(", ") : "None"}</dd></div>
    </dl>}
    {image && <img src={attachmentUrl(image)} alt={title} />}
    {report ? <details><summary>Technical output</summary><pre>{text}</pre></details> : <pre>{text}</pre>}
  </div>;
}

export default function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [related, setRelated] = useState<RelatedSession[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [extensions, setExtensions] = useState<{ sessionId: string; value: Extensions }>();
  const activeExtensions = extensions?.sessionId === activeId ? extensions?.value : undefined;
  const pluginThemes = activeId ? activeExtensions?.pluginThemes : config?.pluginThemes;
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const pinnedConnectionId = detail?.session.meta?.providerId;
  const connectionId = typeof pinnedConnectionId === "string" ? pinnedConnectionId : config?.defaultProviderId;
  const connection = config?.connections?.find((entry) => entry.id === connectionId);
  const composerModel = detail?.session.model ?? connection?.model ?? config?.model;
  const isChatGpt = connection?.protocol === "chatgpt" || Boolean(connectionId && /^chatgpt(?:_|$)/.test(connectionId));
  const modelReasoning = composerModel ? connection?.reasoningByModel?.[composerModel]
    ?? connection?.catalog?.find((entry) => entry.id === composerModel)?.reasoning : undefined;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatViews] = useState(() => new ChatViews());
  const chatCache = useRef(new Map<string, CachedChat>());
  const navigationMeasurement = useRef<{ id: string; start: number; cached?: boolean; measured: boolean } | undefined>(undefined);
  const [olderCursor, setOlderCursor] = useState<string>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<{ sessionId: string; messageId: string }>();
  const [historical, setHistorical] = useState(false);
  const historicalRef = useRef(false);
  function showHistorical(value: boolean) {
    historicalRef.current = value;
    setHistorical(value);
  }
  const eventSequence = useRef(0);
  const sessionViewGeneration = useRef(0);
  const olderExhausted = useRef(false);
  const refreshTranscript = useRef<() => void>(() => {});
  const [liveTools, setLiveTools] = useState<Record<string, LiveTool>>({});
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [goal, setGoal] = useState<Goal | null>(null);
  const [swarm, setSwarm] = useState<SwarmRun | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | undefined>();
  const [consoleEntries, setConsoleEntries] = useState<PreviewEntry[]>([]);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [attentionSession, setAttentionSession] = useState<string>();
  const [loadingSession, setLoadingSession] = useState(true);
  const readySession = useRef<string | undefined>(undefined);
  const [syncingSession, setSyncingSession] = useState(true);
  const [chatLoadError, setChatLoadError] = useState(false);
  const [effort, setEffort] = useState<Effort>("auto");
  const [armedUltracode, setArmedUltracode] = useState<string>();
  const composerEffort = armedUltracode && armedUltracode === activeId ? "ultracode" : effort;
  const [askQueue, setAskQueue] = useState<AskRequest[]>([]);
  const ask = askQueue[0] ?? null;
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  useLayoutEffect(() => {
    if (!attentionSession || attentionSession !== activeId || (!ask && !approval)) return;
    const card = document.querySelector<HTMLElement>(".ask-card, .approval-card");
    card?.scrollIntoView({ block: "nearest" });
    card?.querySelector<HTMLElement>("button, input, textarea")?.focus({ preventScroll: true });
    setAttentionSession(undefined);
  }, [attentionSession, activeId, ask, approval]);
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>("preview");
  const [runSection, setRunSection] = useState<RunSection>();
  const [rightOpen, setRightOpen] = useState(false);
  const canvasViews = useRef(new Map<string, CanvasView>());
  const canvasOwner = useRef<string | undefined>(undefined);
  const restoredCanvas = useRef<boolean>(false);
  const [inspectContext, setInspectContext] = useState<{ selector: string; text: string; color: string } | null>(null);
  const [diffToken, setDiffToken] = useState(0);
  const [prefs, setPrefs] = useState<UiPrefs>(loadUiPrefs);
  const [sidebarOpen, setSidebarOpen] = useState(() => prefs.sidebar === "open");
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", open);
    return () => window.removeEventListener("keydown", open);
  }, []);
  const [tabVisible, setTabVisible] = useState(true);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [background, setBackground] = useState<BackgroundTask[]>([]);
  const [usageWindow, setUsageWindow] = useState<UsageWindow | null>(null);
  const [accounts, setAccounts] = useState<Array<{ id: string; label: string; model: string; default: boolean; todayTokens?: number; todayCostUsd?: number; resetInMs?: number | null }>>([]);
  const [checkOutput, setCheckOutput] = useState<{
    title: string; text: string; image?: string;
    replay?: { sessionId: string; messageId: string; toolId: string };
  } | null>(null);
  const [checkingBrowser, setCheckingBrowser] = useState(false);
  const [work, setWork] = useState<WorkRun | null>(null);
  const [modelRoutes, setModelRoutes] = useState<ModelRouteUse[]>([]);
  const [providerWait, setProviderWait] = useState<{ attempt: number; attempts: number; waitMs: number; status?: number } | null>(null);
  const [providerDegraded, setProviderDegraded] = useState<{ from: string; to: string; message: string } | null>(null);
  const [stalledIdleMs, setStalledIdleMs] = useState<number | null>(null);
  const [worktreeProgress, setWorktreeProgress] = useState<{ jobId: string; message: string; phase: string } | null>(null);
  const [fileView, setFileView] = useState<FileView | null>(null);
  const [messageQueue, setMessageQueue] = useState<QueuedMessage[]>([]);
  const dispatching = useRef(new Set<string>());
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [selectorSignal, setSelectorSignal] = useState(0);
  const [canvasWidth, setCanvasWidth] = useState(() => {
    const saved = Number(localStorage.getItem("chorux:canvas-width"));
    return saved >= 320 && saved <= 1000 ? saved : 480;
  });
  const canvasDrag = useRef<{ startX: number; startW: number } | null>(null);
  const appliedPluginThemes = useRef<string[]>([]);

  useEffect(() => {
    for (const name of appliedPluginThemes.current) document.documentElement.style.removeProperty(name);
    const names: string[] = [];
    for (const theme of pluginThemes ?? []) {
      for (const [name, value] of Object.entries(theme.variables)) {
        document.documentElement.style.setProperty(name, value);
        names.push(name);
      }
    }
    appliedPluginThemes.current = names;
    return () => {
      for (const name of names) document.documentElement.style.removeProperty(name);
    };
  }, [pluginThemes]);

  useEffect(() => {
    try { localStorage.setItem("chorux:canvas-width", String(canvasWidth)); } catch { /* private mode */ }
  }, [canvasWidth]);

  // Sections pinned next to the main one: preview + changes + agents in one
  // window, the way a long run is actually watched.
  const [splitTabs, setSplitTabs] = useState<RightTab[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("chorux:canvas-panes") ?? "[]") as RightTab[];
      return Array.isArray(saved) ? saved.filter((tab) => CANVAS_TABS.includes(tab)).slice(0, 2) : [];
    } catch { return []; }
  });
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  useEffect(() => {
    try { localStorage.setItem("chorux:canvas-panes", JSON.stringify(splitTabs)); } catch { /* private mode */ }
  }, [splitTabs]);

  // Inline, non-floating failure note above the composer. Success/info chatter is gone.
  const noticeTimer = useRef<number | null>(null);
  const toast = useCallback((text: string, kind: ToastKind = "error") => {
    if (kind !== "error") return;
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setNotice({ id: Date.now(), text });
    noticeTimer.current = window.setTimeout(() => setNotice(null), 7000);
  }, []);
  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
  }, []);

  const activeIdRef = useRef<string | undefined>(activeId);
  activeIdRef.current = activeId;
  const previewRef = useRef<string | undefined>(undefined);
  const errorBuffer = useRef<string[]>([]);
  const errorTimer = useRef<number | null>(null);

  const addConsole = useCallback((level: "error" | "warn" | "log", text: string, autoQueue = false) => {
    setConsoleEntries((prev) => [...prev.slice(-300), { id: Math.random().toString(36).slice(2), level, text, at: Date.now() }]);
    if (!autoQueue || level !== "error") return;
    const session = activeIdRef.current;
    if (!session) return;
    errorBuffer.current.push(text);
    if (errorTimer.current !== null) return;
    errorTimer.current = window.setTimeout(() => {
      const errors = errorBuffer.current.splice(0, 12);
      errorTimer.current = null;
      if (!errors.length) return;
      void api.previewErrors(session, errors).catch(() => undefined);
    }, 3200);
  }, []);

  const refreshConfig = useCallback(async () => {
    try { setConfig(await api.config()); } catch { /* ignore */ }
  }, []);

  const extensionsGeneration = useRef(0);
  const refreshExtensions = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    const request = ++extensionsGeneration.current;
    try {
      const value = await api.extensions(id);
      if (activeIdRef.current === id && extensionsGeneration.current === request) {
        setExtensions({ sessionId: id, value });
      }
    } catch { /* keep the last successful catalog */ }
  }, []);

  useEffect(() => { void refreshExtensions(); }, [activeId, refreshExtensions]);

  const loadStats = useCallback(async () => {
    try { setStats(await api.stats()); } catch { /* stats are decorative */ }
    try { setUsageWindow(await api.usageWindow()); } catch { /* plan is optional */ }
    try { const roster = await api.accounts(); setAccounts(roster.accounts); } catch { /* roster is optional */ }
  }, []);

  const refreshSessions = useCallback(async () => {
    try { setSessions(await api.sessions()); } catch { /* server may be restarting */ }
  }, []);

  function patchSessionLocal(id: string | undefined, patch: Partial<Session>) {
    if (!id) return;
    setSessions((prev) => prev.map((s) => s.id === id ? { ...s, ...patch } : s));
  }

  const refreshDetail = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    const generation = sessionViewGeneration.current;
    try {
      const next = await api.session(id, "meta");
      if (activeIdRef.current !== id || sessionViewGeneration.current !== generation) return;
      setDetail(next);
      setCheckpoints(next.checkpoints);
      setGoal(next.goal);
      if (next.swarm) setSwarm(next.swarm);
      setSuggestions(next.suggestions ?? []);
      setRelated(next.children);
    } catch { /* session may have been deleted */ }
  }, []);

  // The queue is explicit: items stay until you send or cancel them.
  // Ordered top -> bottom so the bottom-most row sits closest to the composer and sends next.
  function queueMessage(payload: { text: string; attachments: Attachment[]; effort: Effort }) {
    if (!activeId) return;
    setMessageQueue((prev) => [{
      id: Math.random().toString(36).slice(2),
      sessionId: activeId,
      text: payload.text,
      attachments: payload.attachments,
      effort: payload.effort,
    }, ...prev]);
  }

  function reorderQueued(fromId: string, toId: string) {
    if (fromId === toId) return;
    setMessageQueue((prev) => {
      const fromIndex = prev.findIndex((m) => m.id === fromId);
      const toIndex = prev.findIndex((m) => m.id === toId);
      if (fromIndex < 0 || toIndex < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }

  function stepQueued(id: string, delta: -1 | 1) {
    const idx = queued.findIndex((m) => m.id === id);
    const neighbor = queued[idx + delta];
    if (idx < 0 || !neighbor) return;
    reorderQueued(id, neighbor.id);
  }

  function queuedCommand(text: string): boolean {
    const name = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text.trim())?.[1]?.toLowerCase();
    return Boolean(name && (activeExtensions?.commands ?? config?.commands)?.some((command) => command.name === name));
  }

  async function sendQueued(id: string) {
    const item = messageQueue.find((m) => m.id === id);
    if (!item || item.sessionId !== activeId || dispatching.current.has(id)) return;
    if (readySession.current !== item.sessionId) return;
    if (running && queuedCommand(item.text)) return;
    dispatching.current.add(id);
    setMessageQueue((prev) => prev.filter((m) => m.id !== id));
    try {
      if (running) {
        await api.steer(item.sessionId, item.text, item.attachments);
      } else {
        await send({ text: item.text, attachments: item.attachments, effort: item.effort }, item.sessionId);
      }
    } catch (err) {
      setMessageQueue((prev) => [...prev, item]);
      if (activeIdRef.current === item.sessionId) toast(err instanceof Error ? err.message : String(err), "error");
    } finally { dispatching.current.delete(id); }
  }

  useEffect(() => {
    if (!activeId || !running) return;
    let stopped = false;
    let pending = false;
    const tick = window.setInterval(async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const live = await api.live(activeId);
        if (stopped || activeIdRef.current !== activeId || live.sequence < eventSequence.current) return;
        setAskQueue(live.ask ? [live.ask] : []);
        setApproval(live.approval);
        setBackground(live.background);
        setProgress(live.progress ?? null);
        setSwarm((prev) => live.swarm ?? prev);
        setLiveTools(Object.fromEntries(live.activeTools.map((tool) => [tool.id, tool])));
        if (!live.running) refreshTranscript.current();
      } catch { /* EventSource will reconnect independently. */ }
      finally { pending = false; }
    }, 7_000);
    return () => { stopped = true; window.clearInterval(tick); };
  }, [activeId, running]);

  useEffect(() => {
    void refreshConfig();
    void loadStats();
    void api.sessions().then((list) => {
      setSessions(list);
      const saved = rememberedChat();
      setActiveId((id) => id ?? list.find((session) => session.id === saved)?.id ?? list[0]?.id);
    }).catch((err) => toast(`Cannot reach Chorux server: ${err instanceof Error ? err.message : String(err)}`, "error"));
    const feed = new EventSource("/api/session-events");
    feed.addEventListener("chorux", (raw) => {
      const event = JSON.parse((raw as MessageEvent).data) as ChoruxEvent;
      if (event.type !== "session.updated" || event.session.meta?.hidden) return;
      setSessions((previous) => event.session.archived
        ? previous.filter((session) => session.id !== event.session.id)
        : previous.some((session) => session.id === event.session.id)
          ? previous.map((session) => session.id === event.session.id ? event.session : session)
          : [...previous, event.session]);
    });
    feed.addEventListener("open", () => void refreshSessions());
    return () => feed.close();
  }, [refreshConfig, refreshSessions, loadStats, toast]);

  useEffect(() => {
    if (activeId) rememberChat(activeId);
    chatViews.flush();
  }, [activeId, chatViews]);

  useEffect(() => {
    const flushWhenHidden = () => { if (document.hidden) chatViews.flush(); };
    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("pagehide", chatViews.flush);
    return () => {
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("pagehide", chatViews.flush);
      chatViews.flush();
    };
  }, [chatViews]);

  useEffect(() => {
    try { localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
  }, [prefs]);

  useEffect(() => {
    const onVis = () => {
      setTabVisible(!document.hidden);
      if (!document.hidden) void refreshDetail();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refreshDetail]);

  useLayoutEffect(() => {
    const cached = activeId ? chatCache.current.get(activeId) : undefined;
    if (activeId) {
      const start = navigationMeasurement.current?.id === activeId ? navigationMeasurement.current.start : performance.now();
      navigationMeasurement.current = { id: activeId, start, cached: Boolean(cached), measured: false };
    } else {
      navigationMeasurement.current = undefined;
    }
    const owner = canvasOwner.current;
    if (owner) {
      canvasViews.current.delete(owner);
      canvasViews.current.set(owner, { open: rightOpen, tab: rightTab, file: fileView, previewUrl });
      if (canvasViews.current.size > 32) canvasViews.current.delete(canvasViews.current.keys().next().value!);
    }
    const canvas = activeId ? canvasViews.current.get(activeId) : undefined;
    restoredCanvas.current = Boolean(canvas);
    canvasOwner.current = activeId;
    setRightOpen(canvas?.open ?? false);
    setRightTab(canvas?.tab ?? "preview");
    setDetail(cached?.detail ?? null);
    setMessages(cached?.messages ?? []);
    setOlderCursor(cached?.before);
    olderExhausted.current = Boolean(cached && !cached.before);
    sessionViewGeneration.current++;
    setLiveTools(cached?.liveTools ?? {});
    setSuggestions(cached?.suggestions ?? []);
    setCheckpoints(cached?.checkpoints ?? []);
    setGoal(cached?.goal ?? null);
    setSwarm(cached?.swarm ?? null);
    setPreviewUrl(canvas?.previewUrl ?? cached?.previewUrl);
    previewRef.current = cached?.previewUrl;
    setConsoleEntries([]);
    setAskQueue([]);
    setApproval(null);
    setRunning(cached?.running ?? false);
    setProgress(cached?.progress ?? null);
    setSummary(cached?.summary ?? null);
    setModelRoutes(cached?.detail.modelRoutes ?? []);
    setWork(cached?.detail.work ?? null);
    setCheckOutput(null);
    setArmedUltracode(undefined);
    setEffort(cached?.detail.session.effort === "ultracode" ? "high" : cached?.detail.session.effort ?? "auto");
    setInspectContext(null);
    setBackground(cached?.background ?? []);
    setRelated(cached?.related ?? []);
    setProviderWait(null);
    setProviderDegraded(null);
    setStalledIdleMs(null);
    setLoadingOlder(false);
    showHistorical(false);
    setFileView(canvas?.file ?? null);
    setWorktreeProgress(null);
    setChaptersOpen(false);
    setLoadingSession(Boolean(activeId && !cached));
    readySession.current = undefined;
    setSyncingSession(Boolean(activeId));
    setChatLoadError(false);
    eventSequence.current = 0;
  }, [activeId]);

  useLayoutEffect(() => {
    if (!activeId || detail?.session.id !== activeId || historical) return;
    const cache = chatCache.current;
    cache.delete(activeId);
    cache.set(activeId, {
      detail, messages, before: olderCursor, liveTools, suggestions, checkpoints, goal, swarm, previewUrl,
      running, asks: askQueue, approval, background, related, progress, summary,
    });
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }, [activeId, detail, messages, olderCursor, liveTools, suggestions, checkpoints, goal, swarm, previewUrl, running, askQueue, approval, background, related, progress, summary, historical]);

  useEffect(() => {
    const measurement = navigationMeasurement.current;
    if (!measurement || measurement.measured || measurement.id !== activeId || loadingSession
        || chatLoadError || detail?.session.id !== activeId || !messages.length || document.hidden) return;
    let paint = 0;
    const frame = requestAnimationFrame(() => {
      paint = requestAnimationFrame(() => {
        if (document.hidden || navigationMeasurement.current !== measurement || measurement.measured) return;
        measurement.measured = true;
        api.recordPerformance(measurement.cached ? "chat_first_content_cached" : "chat_first_content_cold",
          performance.now() - measurement.start);
      });
    });
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(paint); };
  }, [activeId, detail?.session.id, loadingSession, chatLoadError, messages.length]);

  useEffect(() => {
    if (!activeId) return;
    const abort = new AbortController();
    const id = activeId;
    const source = eventSource(id);
    let started = false;
    let hasSnapshot = false;
    let streamOpened = false;
    let reconnectStarted: number | undefined;
    let buffered: Array<{ sequence: number; event: ChoruxEvent }> | undefined = [];
    let generation = 0;
    let frame = 0;
    let deltas: Array<Extract<ChoruxEvent, { type: "message.delta" | "message.thinking" }>> = [];
    function flush() {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      const batch = deltas;
      deltas = [];
      if (!batch.length || historicalRef.current) return;
      const byMessage = new Map<string, typeof batch>();
      for (const delta of batch) {
        const message = byMessage.get(delta.messageId);
        if (message) message.push(delta);
        else byMessage.set(delta.messageId, [delta]);
      }
      setMessages((previous) => previous.map((message) => {
        let next = message;
        for (const delta of byMessage.get(message.id) ?? []) {
          next = delta.type === "message.delta" ? appendPartText(next, delta.text) : appendThinking(next, delta.text);
        }
        return next;
      }));
    }
    function apply(event: ChoruxEvent) {
      if (event.type === "extensions.updated") {
        void refreshExtensions();
        window.dispatchEvent(new Event("chorux:integrations-changed"));
        return;
      }
      if (event.type === "message.delta" || event.type === "message.thinking") {
        if (event.type === "message.delta" || event.type === "message.thinking") { setProviderWait(null); setStalledIdleMs(null); }
        deltas.push(event);
        if (!frame) frame = window.requestAnimationFrame(flush);
        return;
      }
      flush();
      handleEvent(event);
    }
    function applyAfterCursor(sequence: number, event: ChoruxEvent) {
      if (!Number.isSafeInteger(sequence) || sequence <= eventSequence.current) return;
      eventSequence.current = sequence;
      apply(event);
    }
    async function load() {
      started = true;
      setChatLoadError(false);
      buffered ??= [];
      const request = ++generation;
      try {
        const next = await api.session(id, "recent", abort.signal);
        if (abort.signal.aborted || activeIdRef.current !== id || generation !== request) return;
        const latest = next.inFlight ? [...next.messages, next.inFlight] : next.messages;
        const anchor = !hasSnapshot && !historicalRef.current ? chatViews.scroll(id)?.anchor : undefined;
        const cached = chatCache.current.get(id)?.messages;
        const needsHistory = anchor && !latest.some((message) => message.id === anchor.id)
          && !(cached?.some((message) => message.id === anchor.id) && cached.some((message) => message.id === latest[0]?.id));
        const restorePage = needsHistory
          ? await api.history(id, { around: anchor.id }, abort.signal).catch(() => undefined)
          : undefined;
        if (abort.signal.aborted || activeIdRef.current !== id || generation !== request) return;
        hasSnapshot = true;
        const currentBuffer = buffered;
        buffered = undefined;
        flush();
        eventSequence.current = next.sequence ?? 0;
        setDetail(next);
        if (!historicalRef.current && restorePage?.messages.some((message) => message.id === anchor?.id)) {
          showHistorical(true);
          sessionViewGeneration.current++;
          olderExhausted.current = !restorePage.before;
          setMessages(restorePage.messages);
          setOlderCursor(restorePage.before);
        } else if (!historicalRef.current) {
          setMessages((previous) => {
            const first = previous.findIndex((m) => m.id === latest[0]?.id);
            return first > 0 ? [...previous.slice(0, first), ...latest] : latest;
          });
          if (!olderExhausted.current) setOlderCursor((previous) => previous ?? next.before);
        }
        setSuggestions(next.suggestions ?? []);
        setCheckpoints(next.checkpoints);
        setGoal(next.goal);
        if (!restoredCanvas.current || !canvasViews.current.get(id)?.previewUrl) setPreviewUrl(next.previewUrl);
        // Only a running session pulls the canvas open for its preview: reopening
        // a parked session must not pop a dead localhost frame over the chat.
        if (next.previewUrl && previewRef.current !== next.previewUrl && !restoredCanvas.current && next.running) {
          setRightTab("preview");
          setRightOpen(true);
        }
        previewRef.current = next.previewUrl;
        restoredCanvas.current = false;
        setRunning(next.running);
        setProgress(next.progress ?? null);
        setSummary(next.summary ?? null);
        setModelRoutes(next.modelRoutes ?? []);
        setWork(next.work ?? null);
        setLiveTools(Object.fromEntries((next.activeTools ?? []).map((tool) => [tool.id, tool])));
        setSwarm(next.swarm ?? null);
        setAskQueue(next.ask ? [next.ask] : []);
        setApproval(next.approval ?? null);
        setBackground(next.background ?? []);
        setEffort(next.session.effort === "ultracode" ? "high" : next.session.effort);
        setRelated(next.children);
        readySession.current = id;
        setSyncingSession(false);
        setLoadingSession(false);
        if (reconnectStarted !== undefined) {
          api.recordPerformance("chat_stream_reconnect", performance.now() - reconnectStarted);
          reconnectStarted = undefined;
        }
        if (!next.context) void refreshDetail();
        const parentId = next.session.meta?.parentSessionId;
        if (typeof parentId === "string") void api.children(parentId).then((list) => {
          if (!abort.signal.aborted && activeIdRef.current === id) setRelated(list);
        }).catch(() => undefined);
        for (const item of currentBuffer ?? []) applyAfterCursor(item.sequence, item.event);
      } catch (error) {
        if (abort.signal.aborted || activeIdRef.current !== id || generation !== request) return;
        const waiting = buffered;
        buffered = undefined;
        for (const item of waiting ?? []) applyAfterCursor(item.sequence, item.event);
        setLoadingSession(false);
        setChatLoadError(true);
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    }
    refreshTranscript.current = () => void load();
    const fallback = window.setTimeout(() => { if (!started) void load(); }, 150);
    source.addEventListener("error", () => {
      if (streamOpened && !abort.signal.aborted) reconnectStarted ??= performance.now();
    });
    source.addEventListener("open", () => {
      streamOpened = true;
      if (started) void refreshExtensions();
      void load();
    });
    source.addEventListener("chorux", (raw) => {
      if (activeIdRef.current !== id) return;
      try {
        const message = raw as MessageEvent;
        const event = JSON.parse(message.data) as ChoruxEvent;
        const sequence = Number(message.lastEventId);
        if (buffered) buffered.push({ sequence, event });
        else applyAfterCursor(sequence, event);
      } catch { /* ignore malformed frames */ }
    });
    return () => {
      abort.abort();
      source.close();
      window.clearTimeout(fallback);
      if (frame) window.cancelAnimationFrame(frame);
    };
    // The session identity owns its event subscription and pending requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  async function loadOlder() {
    if (!activeId || !olderCursor || loadingOlder) return;
    const id = activeId;
    const cursor = olderCursor;
    const generation = sessionViewGeneration.current;
    setLoadingOlder(true);
    try {
      const page = await api.history(id, { before: cursor });
      if (activeIdRef.current !== id || sessionViewGeneration.current !== generation) return;
      setMessages((current) => {
        const ids = new Set(current.map((message) => message.id));
        return [...page.messages.filter((message) => !ids.has(message.id)), ...current];
      });
      olderExhausted.current = !page.before;
      setOlderCursor(page.before);
    } catch (error) {
      if (activeIdRef.current === id && sessionViewGeneration.current === generation) toast(String(error), "error");
    } finally {
      if (activeIdRef.current === id && sessionViewGeneration.current === generation) setLoadingOlder(false);
    }
  }

  useEffect(() => {
    if (!jumpTarget || jumpTarget.sessionId !== activeId || loadingSession) return;
    const abort = new AbortController();
    const { sessionId, messageId } = jumpTarget;
    const existing = document.getElementById(`msg-${messageId}`);
    if (existing) {
      existing.scrollIntoView({ block: "center" });
      setJumpTarget(undefined);
      return;
    }
    void api.history(sessionId, { through: messageId }, abort.signal).then((page) => {
      if (abort.signal.aborted || activeIdRef.current !== sessionId) return;
      showHistorical(true);
      sessionViewGeneration.current++;
      olderExhausted.current = !page.before;
      setLoadingOlder(false);
      setMessages(page.messages);
      setOlderCursor(page.before);
    }).catch((error) => {
      if (!abort.signal.aborted) { toast(String(error), "error"); setJumpTarget(undefined); }
    });
    return () => abort.abort();
  }, [activeId, jumpTarget, loadingSession, historical, toast]);

  useLayoutEffect(() => {
    if (!jumpTarget || jumpTarget.sessionId !== activeId || !historical) return;
    const target = document.getElementById(`msg-${jumpTarget.messageId}`);
    if (target) { target.scrollIntoView({ block: "center" }); setJumpTarget(undefined); }
  }, [jumpTarget, activeId, historical, messages]);

  function handleEvent(event: ChoruxEvent) {
    switch (event.type) {
      case "run.progress":
        setProgress(event.progress);
        if (event.progress.phase !== "retrying") setProviderWait(null);
        break;
      case "work.updated":
        setWork(event.work);
        setDetail((previous) => previous?.session.id === event.sessionId ? { ...previous, work: event.work } : previous);
        break;
      case "run.routes":
        setModelRoutes(event.routes);
        setDetail((previous) => previous?.session.id === event.sessionId ? { ...previous, modelRoutes: event.routes } : previous);
        break;
      case "run.summary":
        setSummary(event.summary);
        break;
      case "session.updated":
        setSessions((prev) => event.session.archived
          ? prev.filter((s) => s.id !== event.session.id)
          : prev.map((s) => s.id === event.session.id ? { ...s, ...event.session } : s));
        setDetail((prev) => prev && prev.session.id === event.session.id ? { ...prev, session: event.session } : prev);
        if (event.session.id === activeIdRef.current) setEffort(event.session.effort === "ultracode" ? "high" : event.session.effort);
        break;
      case "provider.retry":
        if (event.sessionId !== activeIdRef.current) break;
        setProviderWait({ attempt: event.attempt, attempts: event.attempts, waitMs: event.waitMs, status: event.status });
        break;
      case "provider.activity":
        if (event.sessionId === activeIdRef.current) { setProviderWait(null); setStalledIdleMs(null); }
        break;
      case "provider.rateLimit":
        if (event.sessionId === activeIdRef.current) void api.usageWindow().then(setUsageWindow).catch(() => undefined);
        break;
      case "provider.degraded":
        if (event.sessionId === activeIdRef.current) setProviderDegraded({ from: event.from, to: event.to, message: event.message });
        break;
      case "session.stalled":
        if (event.sessionId === activeIdRef.current) setStalledIdleMs(event.idleMs);
        break;
      case "turn.start":
        setRunning(true); setAskQueue([]); setApproval(null); setProviderDegraded(null); setStalledIdleMs(null);
        patchSessionLocal(activeIdRef.current, { status: "working", unread: false });
        break;
      case "turn.end":
        setRunning(false);
        setProgress(null);
        setProviderWait(null);
        setProviderDegraded(null);
        setStalledIdleMs(null);
        setLiveTools({});
        setAskQueue([]);
        setApproval(null);
        patchSessionLocal(activeIdRef.current, { status: "done", unread: true });
        setDiffToken((n) => n + 1);
        void refreshDetail();
        void loadStats();
        break;
      case "message.start":
        if (historicalRef.current) break;
        setMessages((prev) => {
          const cleaned = event.message.role === "user"
            ? prev.filter((m) => m.meta?.kind !== "optimistic")
            : prev;
          return cleaned.some((m) => m.id === event.message.id)
            ? cleaned.map((m) => m.id === event.message.id ? event.message : m)
            : [...cleaned, event.message];
        });
        break;
      case "message.delta":
        if (event.sessionId === activeIdRef.current) { setProviderWait(null); setStalledIdleMs(null); }
        setMessages((prev) => prev.map((m) => m.id === event.messageId ? appendPartText(m, event.text) : m));
        break;
      case "message.thinking":
        if (event.sessionId === activeIdRef.current) { setProviderWait(null); setStalledIdleMs(null); }
        setMessages((prev) => prev.map((m) => m.id === event.messageId ? appendThinking(m, event.text) : m));
        break;
      case "message.end": {
        if (!historicalRef.current) setMessages((prev) => prev.some((m) => m.id === event.message.id)
          ? prev.map((m) => m.id === event.message.id ? event.message : m)
          : [...prev, event.message]);
        if (event.message.meta?.kind === "tool_results") {
          const ids = new Set(event.message.parts.filter((p) => p.type === "tool_result").map((p) => p.id));
          setLiveTools((prev) => {
            const next = { ...prev };
            for (const id of ids) delete next[id];
            return next;
          });
        }
        break;
      }
      case "tool.start":
        if (event.sessionId === activeIdRef.current) { setProviderWait(null); setStalledIdleMs(null); }
        setLiveTools((prev) => ({ ...prev, [event.callId]: { id: event.callId, name: event.name, input: event.input, risk: event.risk, startedAt: Date.now() } }));
        break;
      case "tool.end":
        setLiveTools((prev) => prev[event.callId]
          ? { ...prev, [event.callId]: { ...prev[event.callId], result: event.result, durationMs: event.durationMs, endedAt: Date.now() } }
          : prev);
        if (["Bash", "Write", "Edit", "NotebookEdit"].includes(event.name)) setDiffToken((n) => n + 1);
        if (!event.result.isError && ["Write", "Edit", "NotebookEdit"].includes(event.name)) setPreviewNonce((n) => n + 1);
        break;
      case "checkpoint":
        setCheckpoints((prev) => [{
          id: event.checkpointId, sessionId: event.sessionId, turn: event.turn ?? 0,
          label: event.label, commit: event.commit, patch: "", createdAt: Date.now(),
        }, ...prev]);
        setDiffToken((n) => n + 1);
        break;
      case "worktree.progress":
        if (event.sessionId === activeIdRef.current) setWorktreeProgress({ jobId: event.jobId, message: event.message, phase: event.phase });
        break;
      case "worktree.conflicts":
        if (event.sessionId === activeIdRef.current) {
          setRightTab("swarm");
          setRightOpen(true);
        }
        break;
      case "preview.open":
        if (previewRef.current !== event.url) {
          previewRef.current = event.url;
                  }
        setPreviewUrl(event.url);
        setRightTab("preview");
        setRightOpen(true);
        setPreviewNonce((n) => n + 1);
        break;
      case "preview.close":
        setPreviewUrl(undefined);
        previewRef.current = undefined;
        break;
      case "preview.console":
        addConsole(event.level, event.text);
        break;
      case "suggestions":
        setSuggestions(event.suggestions);
        break;
      case "goal.updated":
        if (event.goal.sessionId !== activeIdRef.current) break;
        setGoal(event.goal);
        break;
      case "swarm.run":
        if (event.run.sessionId !== activeIdRef.current) break;
        setSwarm(event.run);
        if (event.run.state === "running") {
          patchSessionLocal(activeIdRef.current, { status: "working", unread: false });
        }
        if (event.run.state === "done") {
          patchSessionLocal(activeIdRef.current, { status: "done", unread: true });
                  }
        if (event.run.state === "failed") patchSessionLocal(activeIdRef.current, { status: "done", unread: true });
        break;
      case "swarm.worker":
        setSwarm((prev) => prev && prev.id === event.runId ? { ...prev, workers: upsertWorker(prev.workers, event.worker) } : prev);
        break;
      case "compaction":
                window.setTimeout(() => void refreshDetail(), 200);
        break;
      case "steering.queued":
                break;
      case "ask.request": {
        const request: AskRequest = { requestId: event.requestId, question: event.question, header: event.header, options: event.options, multiple: event.multiple };
        setAskQueue((prev) => prev.some((q) => q.requestId === request.requestId) ? prev : [...prev, request]);
        setRunning(true);
        patchSessionLocal(activeIdRef.current, { status: "attention", unread: false });
        break;
      }
      case "approval.request":
        setApproval({ requestId: event.requestId, title: event.title, detail: event.detail, integration: event.integration });
        patchSessionLocal(activeIdRef.current, { status: "attention", unread: false });
        break;
      case "error":
        toast(event.message, "error");
        break;
    }
  }

  async function send(payload: { text: string; attachments: Attachment[]; effort: Effort }, sessionId = activeId) {
    if (!sessionId || sessionId !== activeIdRef.current || readySession.current !== sessionId) throw new Error("Wait for the chat to connect.");
    // Ultracode is a one-shot action for this message only. The session's
    // reasoning level stays normal, so a follow-up like "не понял" is a chat
    // message instead of another fleet.
    const wantsUltra = payload.effort === "ultracode";
    const optimistic: ChatMessage = {
      id: `local_${Date.now().toString(36)}`,
      sessionId,
      role: "user",
      createdAt: Date.now(),
      parts: [
        ...(payload.text ? [{ type: "text" as const, text: payload.text }] : []),
        ...payload.attachments.map((a) => ({ type: "attachment" as const, attachment: a })),
      ],
      meta: { kind: "optimistic" },
    };
    if (historical) {
      showHistorical(false);
      chatViews.setScroll(sessionId, { top: 0, atBottom: true });
      olderExhausted.current = false;
      setOlderCursor(undefined);
      refreshTranscript.current();
    }
    setMessages((prev) => historical ? [optimistic] : [...prev, optimistic]);
    setRunning(true);
    setSuggestions([]);
    try {
      const response = await api.send(sessionId, {
        text: payload.text,
        attachments: payload.attachments,
        effort: wantsUltra ? "high" : payload.effort,
        ...(wantsUltra ? { ultracode: true } : {}),
      });
      if (activeIdRef.current === sessionId && response.started === false && !running) {
        setRunning(false);
        setProgress(null);
        setMessages((previous) => previous.filter((message) => message.id !== optimistic.id));
      }
      if (wantsUltra) setArmedUltracode((armed) => armed === sessionId ? undefined : armed);
    } catch (err) {
      if (activeIdRef.current === sessionId) {
        setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
        setRunning(false);
        toast(err instanceof Error ? err.message : String(err), "error");
      } else {
        chatCache.current.delete(sessionId);
      }
      throw err;
    }
  }

  async function onSuggestion(s: Suggestion) {
    await send({ text: s.prompt, attachments: [], effort: composerEffort });
  }

  function selectSession(id: string) {
    if (id !== activeIdRef.current) navigationMeasurement.current = { id, start: performance.now(), measured: false };
    setJumpTarget(undefined);
    setAttentionSession(undefined);
    if (activeIdRef.current !== id) {
      readySession.current = undefined;
      activeIdRef.current = id;
    }
    setActiveId(id);
    const target = sessions.find((s) => s.id === id);
    if (!target?.unread) return;
    setSessions((prev) => prev.map((s) => s.id === id ? {
      ...s, unread: false, status: s.status === "done" ? "idle" : s.status,
    } : s));
    void api.patchSession(id, { unread: false }).catch(() => undefined);
  }

  async function renameSession(id: string, title: string) {
    try {
      const updated = await api.patchSession(id, { title });
      setSessions((prev) => prev.map((s) => s.id === id ? { ...s, ...updated } : s));
      setDetail((prev) => prev && prev.session.id === id ? { ...prev, session: updated } : prev);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function archiveSession(id: string) {
    try {
      await api.patchSession(id, { archived: true });
      const remaining = sessions.filter((s) => s.id !== id);
      setSessions(remaining);
      if (activeId === id) setActiveId(remaining[0]?.id);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function setSessionUnread(id: string, unread: boolean) {
    try {
      const updated = await api.patchSession(id, { unread });
      setSessions((prev) => prev.map((s) => s.id === id ? { ...s, ...updated } : s));
      if (activeId === id) setDetail((prev) => prev ? { ...prev, session: { ...prev.session, ...updated } } : prev);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function createSession(cwd?: string, title?: string) {
    try {
      const session = await api.createSession({ cwd: cwd ?? stats?.lastProject ?? config?.defaultCwd, title });
      const [list, activity] = await Promise.all([api.sessions(), api.stats()]);
      setSessions(list);
      setStats(activity);
      setActiveId(session.id);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
      throw err;
    }
  }

  async function changePermissions(mode: PermissionMode) {
    if (!activeId) return;
    const previous = (detail?.session.meta?.permissions as PermissionMode | undefined) ?? "auto";
    setDetail((prev) => prev ? { ...prev, session: { ...prev.session, meta: { ...prev.session.meta, permissions: mode } } } : prev);
    try {
      await api.patchSession(activeId, { permissions: mode });
    } catch (err) {
      setDetail((prev) => prev?.session.id === activeId ? { ...prev, session: { ...prev.session, meta: { ...prev.session.meta, permissions: previous } } } : prev);
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function updateModelChoice(patch: { model?: string; providerId?: string; chatGptReasoning?: ChatGptReasoning | null }) {
    if (!activeId) return;
    try {
      const updated = await api.patchSession(activeId, patch);
      setSessions((prev) => prev.map((session) => session.id === updated.id ? updated : session));
      setDetail((prev) => prev?.session.id === updated.id ? { ...prev, session: updated } : prev);
      if (activeIdRef.current === updated.id && (patch.model !== undefined || patch.providerId !== undefined)) {
        void refreshDetail();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function refreshModels() {
    try {
      if (isChatGpt && connection) await api.chatGptModels(connection.id);
      await refreshConfig();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function newSessionInFolder(cwd: string) {
    await createSession(cwd);
  }

  async function forkAtMessage(messageId: string) {
    if (!activeId) return;
    try {
      const fork = await api.forkAtMessage(activeId, messageId);
      const [list, activity] = await Promise.all([api.sessions(), api.stats()]);
      setSessions(list);
      setStats(activity);
      setActiveId(fork.id);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function editUserMessage(messageId: string, text: string) {
    if (!activeId) return;
    try {
      await api.editMessage(activeId, messageId, text);
      if (activeIdRef.current === activeId) {
        showHistorical(false);
        refreshTranscript.current();
      }
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function refreshBackground() {
    const id = activeIdRef.current;
    if (!id) return;
    try { setBackground((await api.backgroundTasks(id)).tasks); } catch { /* ignore */ }
  }

  async function restartBackground(command: string) {
    const id = activeIdRef.current;
    if (!id) return;
    try {
      await api.backgroundStart(id, command);
      await refreshBackground();
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function openFileInCanvas(path: string) {
    const sessionId = activeIdRef.current;
    try {
      const view = await api.file(path, sessionId);
      if (activeIdRef.current !== sessionId) return;
      setFileView(view);
      setRightTab("file");
      setRightOpen(true);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  /**
   * A fetched markdown link (GitHub raw and friends) is shown as a document:
   * in a preview frame those sites refuse embedding and the canvas stays blank.
   */
  async function openRemoteInCanvas(url: string) {
    try {
      const doc = await fetchText(url);
      setFileView({ path: doc.url, size: doc.content.length, content: doc.content, truncated: doc.truncated });
      setRightTab("file");
      setRightOpen(true);
    } catch {
      setPreviewUrl(url);
      setPreviewNonce((n) => n + 1);
      setRightTab("preview");
      setRightOpen(true);
    }
  }

  const openLinkInCanvas = useCallback((href: string) => {
    // A link the agent wrote to a workspace file must open as a file. Routed
    // through the web preview it becomes a localhost frame that reports
    // "nothing available", which is exactly how opened files broke.
    const cleaned = href.replace(/^file:\/\//, "");
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(cleaned);
    if (/^https?:\/\//i.test(cleaned)) {
      if (/\.(md|markdown|txt|log)(\?|#|$)/i.test(cleaned) || /^raw\.githubusercontent\.com$/i.test(new URL(cleaned).hostname)) {
        void openRemoteInCanvas(cleaned);
        return;
      }
      setPreviewUrl(cleaned);
      setPreviewNonce((n) => n + 1);
      setRightTab("preview");
      setRightOpen(true);
      return;
    }
    if (hasScheme) {
      window.open(cleaned, "_blank", "noopener");
      return;
    }
    void openFileInCanvas(cleaned.replace(/^\.\/(\s|$)/, "").replace(/^\//, ""));
  }, []);

  async function stopBackgroundTask(taskId: string) {
    if (!activeId) return;
    try {
      await api.backgroundStop(activeId, taskId);
      const res = await api.backgroundTasks(activeId);
      setBackground(res.tasks);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function pinMessage(messageId: string, pinned: boolean) {
    if (!activeId) return;
    setMessages((prev) => prev.map((m) => m.id === messageId ? { ...m, meta: { ...(m.meta ?? {}), pinned } } : m));
    try {
      await api.pinMessage(activeId, messageId, pinned);
      if (activeIdRef.current === activeId) void refreshDetail();
    } catch (err) {
      if (activeIdRef.current === activeId) {
        setMessages((prev) => prev.map((m) => m.id === messageId ? { ...m, meta: { ...(m.meta ?? {}), pinned: !pinned } } : m));
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    }
  }

  async function forkSessionFromMenu(id: string) {
    if (running) { toast("Stop the run before forking.", "error"); return; }
    try {
      const fork = await api.forkSession(id);
      const [list, activity] = await Promise.all([api.sessions(), api.stats()]);
      setSessions(list);
      setStats(activity);
      setActiveId(fork.id);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function forkActive() {
    if (!activeId) return;
    try {
      const fork = await api.forkSession(activeId);
      const [list, activity] = await Promise.all([api.sessions(), api.stats()]);
      setSessions(list);
      setStats(activity);
      setActiveId(fork.id);
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function deleteSession(id: string) {
    if (!window.confirm("Delete this session and its history? Files on disk are untouched.")) return;
    try {
      await api.deleteSession(id);
      const remaining = sessions.filter((s) => s.id !== id);
      chatCache.current.delete(id);
      chatViews.forget(id);
      if (rememberedChat() === id) rememberChat(undefined);
      canvasViews.current.delete(id);
      setMessageQueue((previous) => previous.filter((item) => item.sessionId !== id));
      setSessions(remaining);
      void loadStats();
      if (activeId === id) setActiveId(remaining[0]?.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function answer(request: AskRequest, answers: string[]) {
    if (!activeId) return;
    setAskQueue((prev) => prev.filter((q) => q.requestId !== request.requestId));
    setRunning(true);
    patchSessionLocal(activeId, { status: "working", unread: false });
    try { await api.answer(activeId, request, answers); }
    catch (err) { toast(err instanceof Error ? err.message : String(err), "error"); }
  }

  async function decideApproval(request: ApprovalRequest, approved: boolean) {
    if (!activeId) return;
    setApproval(null);
    try {
      await api.approve(activeId, request.requestId, approved);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function sendReviewNotes(items: Array<{ file: string; lineLabel: string; quote: string; comment: string }>) {
    if (!items.length) return;
    if (readySession.current !== activeId) throw new Error("Wait for the chat to connect.");
    const body = items.map((n) => `- **${n.file}:${n.lineLabel}**\n\`\`\`\n${n.quote}\n\`\`\`\n${n.comment}`).join("\n\n");
    const payload = {
      text: `Review notes on the current diff — fix every point, then summarize briefly what you changed:\n\n${body}`,
      attachments: [],
      effort,
    };
    if (running) queueMessage(payload);
    else await send(payload);
  }

  async function restore(checkpoint: Checkpoint) {
    if (!window.confirm(`Restore "${checkpoint.label}"? Files changed after this snapshot will be rolled back.`)) return;
    try {
      await api.restore(checkpoint.id);
      setDiffToken((n) => n + 1);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function goalAction(action: "pause" | "resume" | "stop") {
    if (!goal) return;
    try { setGoal(await api.goalAction(goal.id, action)); }
    catch (err) { toast(err instanceof Error ? err.message : String(err), "error"); }
  }

  async function sendPreviewErrors() {
    if (!activeId) return;
    const errors = consoleEntries.filter((e) => e.level === "error").map((e) => e.text);
    if (!errors.length) return;
    try {
      await api.previewErrors(activeId, errors.slice(-20));
          } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const selectedSession = detail?.session.id === activeId ? detail?.session : sessions.find((session) => session.id === activeId);
  const untitledSession = !selectedSession || selectedSession.title === "Welcome to Chorux" || selectedSession.title === "New session";
  const projectName = selectedSession?.cwd ? baseName(selectedSession.cwd) : "Chorux";
  const sessionTitle = untitledSession ? "New session" : selectedSession.title;
  const isSubagent = Boolean(detail?.session.meta?.hidden);
  // Child sessions accumulate across runs. Show the latest transcript per
  // subagent label instead of stacking dozens of identical worker sessions.
  const relatedUnique = related.filter((child, i, all) => all.findIndex((x) => x.title === child.title) === i);
  const queued = messageQueue.filter((m) => m.sessionId === activeId);
  const pinnedChapters = detail?.pinned ?? [];
  const showStarters = Boolean(activeId) && !loadingSession && !running && !messages.length && !isSubagent;
  const parentSessionId = typeof detail?.session.meta?.parentSessionId === "string"
    ? detail.session.meta.parentSessionId : undefined;

  async function resumeWork() {
    if (!activeId) return;
    try { await api.resumeWork(activeId); }
    catch (err) { toast(err instanceof Error ? err.message : String(err), "error"); }
  }

  async function showEvidence(entry: WorkEvidence) {
    if (!activeId || !entry.messageId || !entry.toolCallId) return;
    try {
      const result = await api.toolOutput(activeId, entry.messageId, entry.toolCallId);
      if (activeIdRef.current !== activeId) return;
      setCheckOutput({
        title: entry.label, text: result.content, image: result.attachments?.find((item) => item.kind === "image")?.path,
        ...(result.name === "Browser" && result.metadata?.browserSmoke
          ? { replay: { sessionId: activeId, messageId: entry.messageId, toolId: entry.toolCallId } } : {}),
      });
    } catch (err) { toast(err instanceof Error ? err.message : String(err), "error"); }
  }

  async function replayCheckOutput() {
    const previous = checkOutput;
    const replay = previous?.replay;
    if (!replay || checkingBrowser) return;
    setCheckingBrowser(true);
    try {
      const result = await api.replayBrowserCheck(replay.sessionId, replay.messageId, replay.toolId);
      setCheckOutput((open) => open === previous ? {
        ...open, title: "Browser smoke replay · " + (result.isError ? "failed" : "passed"), text: result.content,
        image: result.attachments?.find((item) => item.kind === "image")?.path,
      } : open);
    } catch (error) {
      if (activeIdRef.current === replay.sessionId) toast(error instanceof Error ? error.message : String(error), "error");
    } finally { setCheckingBrowser(false); }
  }

  function openSettings(section: SettingsSection = "general") {
    setSettingsSection(section);
    setSettingsOpen(true);
  }

  /** Whether a canvas section has anything to show right now. */
  function tabHasContent(tab: RightTab): boolean {
    switch (tab) {
      case "run": return Boolean(work || summary);
      case "preview": return Boolean(previewUrl || consoleEntries.length);
      case "swarm": return Boolean(swarm);
      case "agents": return relatedUnique.length > 0;
      case "file": return Boolean(fileView);
      case "diff":
      case "background":
      case "overview": return true;
    }
  }

  /**
   * A tab with nothing in it must never open: the canvas would be a blank room.
   * Fall back to the richest section that has content, and to the overview when
   * nothing else does — an opened canvas always carries information.
   */
  function informativeTab(tab: RightTab): RightTab {
    if (tabHasContent(tab)) return tab;
    const fallback: RightTab[] = ["run", "file", "diff", "background", "agents", "swarm", "preview"];
    return fallback.find((candidate) => tabHasContent(candidate)) ?? "overview";
  }

  function selectTab(tab: RightTab) {
    setRightTab(tab);
    setRightOpen(true);
  }

  /** Always informational: what the opened canvas falls back to. */
  function renderOverview(emptyTab: RightTab | null): ReactNode {
    const session = detail?.session;
    return (
      <div className="canvas-overview">
        {emptyTab && emptyTab !== "overview" && (
          <p className="ov-note">Nothing in {TAB_TITLES[emptyTab]} yet — showing the session overview.</p>
        )}
        <div className="ov-grid">
          <span>State</span><b>{running ? "working" : session ? (session.status ?? "idle") : "—"}</b>
          <span>Model</span><b className="ov-url">{session?.model ?? "—"}</b>
          <span>Messages</span><b>{messages.length}</b>
          <span>Checkpoints</span><b>{checkpoints.length}</b>
          <span>Subagents</span><b>{relatedUnique.length}</b>
          <span>Background</span><b>{background.length}</b>
          {goal && (<><span>Goal</span><b>{goal.state}</b></>)}
          {previewUrl && (<><span>Preview</span><b className="ov-url">{previewUrl}</b></>)}
          {fileView && (<><span>File</span><b className="ov-url">{fileView.path}</b></>)}
        </div>
        <div className="ov-actions">
          {CANVAS_TABS.filter((tab) => tab !== emptyTab && tabHasContent(tab)).map((tab) => (
            <button key={tab} className="ghost-mini" onClick={() => selectTab(tab)}>Open {TAB_TITLES[tab]}</button>
          ))}
        </div>
      </div>
    );
  }

  /** The content of one canvas section, or null when it has nothing. */
  function renderTabBody(tab: RightTab): ReactNode {
    switch (tab) {
      case "run": {
        if (!work && !summary) return null;
        // The review shows everything at once: result, live work, model routes.
        return (
          <div className="canvas-run" aria-label="Run details">
            {summary && (
              <RunResult result={summary} workState={work?.state} hasEvidence={Boolean(work?.evidence.length)}
                action={failureAction} available={runSections} inspect={inspectRun}
                checksExpanded={runSection === "checks"} openDiff={() => openCanvas("diff")} />
            )}
            {work && (
              <WorkProgress work={work} running={running} evidenceExpanded={runSection === "checks"}
                onResume={() => void resumeWork()} onEvidence={(entry) => void showEvidence(entry)} />
            )}
            {modelRoutes.length > 0 && <ModelRoutes routes={modelRoutes} expanded={runSection === "models"} />}
          </div>
        );
      }
      case "preview":
        return (
          <Preview
            url={previewUrl}
            previewOrigin={config?.previewOrigin}
            reloadToken={previewNonce}
            entries={consoleEntries}
            onConsole={(level, text) => addConsole(level, text, true)}
            onClear={() => setConsoleEntries([])}
            onInspect={(ctx) => setInspectContext(ctx)}
            onSendErrors={() => void sendPreviewErrors()}
            onClose={() => setRightOpen(false)}
          />
        );
      case "swarm":
        return swarm
          ? <Swarm run={swarm} sessionId={activeId} onChanged={() => void refreshDetail()} onClose={() => setRightOpen(false)} />
          : null;
      case "agents":
        return relatedUnique.length ? (
          <div className="bg-panel">
            {relatedUnique.map((child) => (
              <button key={child.id} className="bg-panel-row canvas-agent-row" onClick={() => setActiveId(child.id)} title={child.title}>
                <span className="canvas-agent-name">{child.title.replace(/^worker:\s*/i, "") || child.role}</span>
                <span className="canvas-agent-meta">{child.role} · {timeAgo(child.updatedAt)}</span>
              </button>
            ))}
          </div>
        ) : null;
      case "file":
        return fileView ? (
          <div className="file-panel">
            <div className="file-head">
              <span className="file-path" title={fileView.path}>{fileView.path}</span>
              <button className="ghost-mini" onClick={() => { void navigator.clipboard.writeText(fileView.path).catch(() => undefined); }}>Copy path</button>
              <button
                className="ghost-mini"
                disabled={Boolean(fileView.tooLarge)}
                onClick={async () => {
                  try { await navigator.clipboard.writeText(fileView.content ?? ""); }
                  catch { toast("Nothing to copy.", "error"); }
                }}
              >
                Copy content
              </button>
              <button className="ghost-mini" onClick={() => { void api.reveal(fileView.path).catch((err) => toast(err instanceof Error ? err.message : String(err), "error")); }}>
                Finder
              </button>
              <button className="canvas-close" onClick={() => { setFileView(null); setRightOpen(false); }} title="Close file"><X size={13} /></button>
            </div>
            {fileView.tooLarge ? (
              <p className="canvas-empty">File is too large to preview (over 4 MB). Use Copy path / Finder to open it in an editor.</p>
            ) : IMAGE_IN_CANVAS.test(fileView.path) ? (
              <div className="file-image-wrap">
                <img className="file-image" src={fileRawUrl(fileView.path, activeId)} alt={fileView.path} />
              </div>
            ) : MARKDOWN_IN_CANVAS.test(fileView.path) ? (
              <div className="file-doc">
                <Markdown text={fileView.content ?? ""} onLink={openLinkInCanvas} />
                {fileView.truncated && <p className="canvas-empty">[document truncated — open the source for the rest]</p>}
              </div>
            ) : (
              <pre className="file-body">
                {fileView.isBinary ? "Binary file — nothing to preview as text." : fileView.content}
                {fileView.truncated ? "\n\n[preview truncated at 200K chars — use Finder to open the full file]" : ""}
              </pre>
            )}
          </div>
        ) : null;
      case "background":
        return (
          <div className="bg-panel">
            {background.length === 0 ? (
              <p className="canvas-empty">No background processes in this session.</p>
            ) : background.map((task) => (
              <div className="bg-panel-row" key={task.id}>
                <div className="bg-panel-main">
                  <span className={classNames("background-dot", task.status)} />
                  <div>
                    <b>{task.command}</b>
                    <span>{task.status}{task.port ? ` · :${task.port}` : ""} · {timeAgo(task.startedAt)}</span>
                  </div>
                </div>
                <div className="bg-panel-actions">
                  {task.status === "running" && (
                    <button className="ghost-mini" onClick={() => void stopBackgroundTask(task.id)}>Stop</button>
                  )}
                  {task.status !== "running" && (
                    <button className="ghost-mini" onClick={() => void restartBackground(task.command)}>Restart</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        );
      case "diff":
        return (
          <Diffs
            key={activeId}
            sessionId={activeId}
            checkpoints={checkpoints}
            refreshToken={diffToken}
            onClose={() => setRightOpen(false)}
            onRestore={(c) => void restore(c)}
            onSendReviewNotes={(notes) => sendReviewNotes(notes)}
            onToast={toast}
          />
        );
      case "overview":
        return renderOverview(rightTab);
    }
  }

  const effectiveTab: RightTab = tabHasContent(rightTab) ? rightTab : "overview";
  const splitCandidates = CANVAS_TABS.filter((tab) => tabHasContent(tab) && tab !== effectiveTab && !splitTabs.includes(tab));

  function openCanvas(tab: RightTab) {
    setSettingsOpen(false);
    setRightTab(informativeTab(tab));
    setRightOpen(true);
  }

  function stopActiveRun() {
    if (goal && (goal.state === "pursuing" || goal.state === "paused")) void goalAction("stop");
    else if (activeId) void api.abort(activeId).catch((error) => toast(String(error), "error"));
  }

  const paletteActions: PaletteAction[] = searchOpen ? [
    { id: "new", title: "New chat", description: "Start a new session", kind: "action", run: () => {
      setSettingsOpen(false); void createSession();
    } },
    { id: "preview", title: "Open Canvas", description: "Live preview", kind: "action", run: () => openCanvas("preview") },
    { id: "diff", title: "Open changes", description: "Canvas diff", kind: "action", run: () => openCanvas("diff") },
    ...(running ? [{ id: "stop", title: "Stop agent", description: "Stop the active run", kind: "action" as const, run: stopActiveRun }] : []),
    ...(work && !running && !workCompleted(work.state) ? [{ id: "resume", title: "Resume work", description: "Continue the saved plan",
      kind: "action" as const, run: () => { setSettingsOpen(false); void resumeWork(); } }] : []),
    ...[...new Map([...sessions].sort((a, b) => a.updatedAt - b.updatedAt).map((session) => [session.cwd, session])).values()]
      .map((session): PaletteAction => ({
        id: "project-" + session.cwd, title: baseName(session.cwd), description: "Open project", kind: "action",
        run: () => { setSettingsOpen(false); selectSession(session.id); },
      })),
    ...NAV_ITEMS.map((item): PaletteAction => ({
      id: "settings-" + item.id, title: item.label, description: "Settings", kind: "action", run: () => openSettings(item.id),
    })),
    ...(activeId && detail?.session.id === activeId ? (config?.connections ?? []).flatMap((entry) => entry.models.map((model): PaletteAction => ({
      id: entry.id + ":" + model, title: entry.catalog?.find((item) => item.id === model)?.label ?? model,
      description: entry.label, kind: "model",
      run: () => { setSettingsOpen(false); void updateModelChoice({ model, providerId: entry.id }); },
    }))) : []),
  ] : [];

  const connectionFailure = summary?.failure?.origin === "provider" && summary.failure.recovery === "connection"
    ? summary.failure : undefined;
  const failedConnection = config?.connections?.find((entry) => entry.id === (connectionFailure?.connectionId ?? connectionId));
  const canSignInAgain = connectionFailure?.code === "authorization_expired" && failedConnection?.protocol === "chatgpt";

  async function recoverConnection() {
    if (canSignInAgain && failedConnection) {
      try { await api.chatGptSignIn(failedConnection.id); }
      catch (error) { toast(error instanceof Error ? error.message : String(error), "error"); }
    }
    openSettings("providers");
  }

  const reviewProjectRules = summary?.failure?.code === "policy_blocked" || summary?.failure?.code === "budget_exhausted";
  const failureAction = connectionFailure ? {
    label: canSignInAgain ? "Sign in again" : "Connection settings",
    run: () => void recoverConnection(),
  } : reviewProjectRules ? { label: "Project rules", run: () => openSettings("permissions") } : undefined;
  const runSections: RunSection[] = [];
  if (work?.steps.length) runSections.push("plan");
  if (work?.evidence.length || summary?.checks.length) runSections.push("checks");
  if (modelRoutes.length) runSections.push("models");
  function inspectRun(section?: RunSection) {
    setRunSection(section);
    openCanvas("run");
  }

  const isCasual = prefs.transcript === "casual";
  const isRunError = Boolean(!running && !loadingSession && !historical && summary && messages.length > 0 && summary.reason === "error");
  const showInlineRunResult = Boolean(
    !running && !loadingSession && !historical && summary && messages.length > 0
    && ((!isCasual && !isRunError) || (isCasual && !isRunError && summary.checks.some((c) => !c.passed))),
  );
  const transcriptEnd = (
    <>
      {!isCasual && !loadingSession && !historical && work && <WorkProgress work={work} running={running}
        onResume={() => void resumeWork()} onEvidence={(entry) => void showEvidence(entry)} />}
      {!isCasual && !loadingSession && !historical && modelRoutes.length > 0 && <ModelRoutes routes={modelRoutes} />}
      {isRunError && summary && (
        <div className="run-error-recovery" role="alert">
          <div className="run-error-head">
            <AlertTriangle size={14} />
            <div>
              <b>{summary.failure ? failureLabel(summary.failure) : "Provider error"}</b>
              <span>
                {summary.retryCount > 0
                  ? `Failed after ${summary.retryCount} ${summary.retryCount === 1 ? "retry" : "retries"}`
                  : "The model request could not complete"}
              </span>
            </div>
          </div>
          <div className="run-error-actions">
            <button
              type="button"
              className="primary-mini"
              disabled={syncingSession}
              onClick={() => void send({ text: "continue", attachments: [], effort: composerEffort })}
            >
              <RotateCw size={12} /> Continue
            </button>
            <button
              type="button"
              className="ghost-mini"
              onClick={() => setSelectorSignal((n) => n + 1)}
            >
              <ArrowLeftRight size={12} /> Switch provider
            </button>
            {failureAction && (
              <button type="button" className="ghost-mini" onClick={failureAction.run}>
                {failureAction.label}
              </button>
            )}
          </div>
        </div>
      )}
      {showInlineRunResult && summary && (
        <RunResult result={summary} workState={work?.state} hasEvidence={Boolean(work?.evidence.length)}
          action={failureAction} available={runSections} inspect={inspectRun}
          openDiff={() => openCanvas("diff")} />
      )}
      {notice && (
        <div className="inline-notice" role="status" key={notice.id}>
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)} title="Dismiss"><X size={11} /></button>
        </div>
      )}
      {isSubagent && (
        <div className="subagent-banner">
          <Bot size={14} />
          <span>This is a subagent session. It has its own context window and runs under a parent chat.</span>
          {parentSessionId && <button onClick={() => setActiveId(parentSessionId)}>Open parent</button>}
        </div>
      )}
    </>
  );
  const chatComposer = isSubagent ? null : (
    <div className={classNames("composer-dock", queued.length > 0 && "has-queue")}>
      <QueueTray
        items={queued}
        running={running}
        syncing={syncingSession}
        isCommand={queuedCommand}
        onSendNow={(id) => void sendQueued(id)}
        onRemove={(id) => setMessageQueue((prev) => prev.filter((x) => x.id !== id))}
        onReorder={reorderQueued}
        onStep={stepQueued}
      />
      <Composer
        key={activeId}
        chatViews={chatViews}
        disabled={syncingSession}
        sessionId={activeId}
        agentName={prefs.agentName}
        running={running}
        effort={composerEffort}
        commands={activeExtensions?.commands ?? config?.commands.filter((command) => !command.pluginId) ?? []}
        skills={activeExtensions?.skills ?? []}
        onExtensionsRequested={refreshExtensions}
        workspace={detail?.session.cwd}
        workspaces={stats?.projectList ?? []}
        model={composerModel}
        models={connection?.models ?? (connectionId ? [] : config?.models ?? [])}
        modelContexts={connection?.modelContexts ?? (connectionId === config?.defaultProviderId ? config?.modelContexts : undefined)}
        connections={config?.connections}
        connectionId={connectionId}
        onConnection={(id) => void updateModelChoice({ providerId: id })}
        isChatGpt={isChatGpt}
        modelReasoning={isChatGpt || modelReasoning?.length ? {
          levels: modelReasoning ?? [],
          selected: detail?.session.meta?.chatGptReasoning as ChatGptReasoning | undefined,
        } : undefined}
        onModelReasoning={(level) => {
          setArmedUltracode(undefined);
          if ((detail?.session.meta?.chatGptReasoning ?? null) !== level) {
            void updateModelChoice({ chatGptReasoning: level });
          }
        }}
        permissions={(detail?.session.meta?.permissions as PermissionMode | undefined) ?? "auto"}
        onPermissions={(mode) => void changePermissions(mode)}
        providerLabel={connection?.label ?? (connectionId ? "Connection unavailable" : config?.providerLabel)}
        maxWorkers={config?.maxConcurrent}
        onNewSessionInFolder={newSessionInFolder}
        onModel={(model) => void updateModelChoice({ model, ...(connection ? { providerId: connection.id } : {}) })}
        onRefreshModels={() => void refreshModels()}
        onEffort={(next) => {
          setArmedUltracode(next === "ultracode" ? activeId : undefined);
          if (next === "ultracode" || next === effort) return;
          setEffort(next);
          if (activeId) void api.patchSession(activeId, { effort: next }).catch(() => undefined);
        }}
        onSend={(payload) => send(payload)}
        onQueue={queueMessage}
        onStop={stopActiveRun}
        onToast={toast}
        pendingContext={inspectContext}
        onClearContext={() => setInspectContext(null)}
        openSelectorSignal={selectorSignal}
      />
    </div>
  );

  return (
    <div className={classNames(
      "app",
      prefs.density === "compact" && "ui-compact",
      prefs.motion === "reduced" && "ui-reduced-motion",
      !sidebarOpen && "sidebar-hidden",
    )}
      style={{ "--agent-accent": prefs.agentAccent } as CSSProperties}
    >
      {searchOpen && <ChatSearch sessions={sessions} actions={paletteActions} activeId={activeId}
        onFile={(path) => { setSettingsOpen(false); void openFileInCanvas(path); }}
        onClose={() => setSearchOpen(false)} onSelect={(id, messageId) => {
        setSearchOpen(false);
        setSettingsOpen(false);
        selectSession(id);
        if (messageId) setJumpTarget({ sessionId: id, messageId });
        else if (sessions.find((session) => session.id === id)?.status === "attention") setAttentionSession(id);
      }} />}
      {settingsOpen ? (
        <Settings key={settingsSection}
          initialSection={settingsSection}
          prefs={prefs}
          onPrefs={(patch) => setPrefs((prev) => ({ ...prev, ...patch }))}
          onSessionsChanged={() => void refreshSessions()}
          onClose={() => setSettingsOpen(false)}
          onToast={toast}
          defaultCwd={detail?.session.cwd ?? stats?.lastProject ?? config?.defaultCwd}
          activeId={activeId}
          extensions={activeExtensions}
          onConfigChanged={() => { void refreshConfig(); void refreshExtensions(); }}
          onSaved={(patch, settings) => {
            setConfig((prev) => prev ? { ...prev, ...patch, maxConcurrent: settings.maxConcurrent } : prev);
            void refreshConfig();
                      }}
        />
      ) : (
      <>
      {checkOutput && (
        <div className="work-log-backdrop" onClick={() => setCheckOutput(null)}>
          <section className="work-log" role="dialog" aria-modal="true" aria-label="Check output"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => { if (event.key === "Escape") setCheckOutput(null); }}>
            <header>
              <b>{checkOutput.title}</b>
              <div className="work-log-actions">
                {checkOutput.replay && <button className="ghost-mini" disabled={checkingBrowser || running}
                  onClick={() => void replayCheckOutput()}>{checkingBrowser ? "Checking…" : "Replay check"}</button>}
                <button autoFocus onClick={() => setCheckOutput(null)} aria-label="Close output"><X size={16} /></button>
              </div>
            </header>
            <CheckOutputContent title={checkOutput.title} text={checkOutput.text} image={checkOutput.image} browser={Boolean(checkOutput.replay)} />
          </section>
        </div>
      )}
      <div className="workspace">
        {sidebarOpen && (
          <Sidebar
            sessions={sessions}
            activeId={activeId}
            activeCwd={detail?.session.cwd}
            config={config}
            stats={stats}
            onSelect={selectSession}
            onCreate={createSession}
            onDelete={(id) => void deleteSession(id)}
            onRename={renameSession}
            onArchive={archiveSession}
            onUnread={setSessionUnread}
            onOpenSettings={() => openSettings()}
            onOpenSearch={() => setSearchOpen(true)}
            onToggle={() => setSidebarOpen(false)}
            onFork={forkSessionFromMenu}
            worktreeProgress={worktreeProgress}
          />
        )}

        <main className={classNames("chat-pane", showStarters && "new-chat")}>
          <>
          <div className="chat-head" title={detail?.session.cwd}>
            {!sidebarOpen && (
              <button className="icon-btn" title="Show sessions" onClick={() => setSidebarOpen(true)}><PanelLeft size={15} /></button>
            )}
            <span className="crumb-project">{projectName}</span>
            <span className="crumb-sep">/</span>
            <span className="crumb-session">{sessionTitle}</span>
            <div className="chat-head-right">
              {goal && (
                <span className={classNames("goal-pill", goal.state)} title={goal.condition}>
                  <Target size={12} />
                  <span>{GOAL_LABEL[goal.state]} · {goal.turns}/{goal.maxTurns}</span>
                  {goal.state === "pursuing" && <button onClick={() => void goalAction("pause")} title="Pause goal"><Pause size={10} /></button>}
                  {goal.state === "paused" && <button onClick={() => void goalAction("resume")} title="Resume goal"><Play size={10} /></button>}
                  <button onClick={() => void goalAction("stop")} title="Stop goal"><X size={10} /></button>
                </span>
              )}
              {pinnedChapters.length > 0 && (
                <div className="chapters-wrap">
                  <button className={classNames("ghost-mini", chaptersOpen && "active")} onClick={() => setChaptersOpen((v) => !v)}>
                    Chapters {pinnedChapters.length}
                  </button>
                  {chaptersOpen && (
                    <div className="chapters-menu" onMouseLeave={() => setChaptersOpen(false)}>
                      {pinnedChapters.map((m) => (
                        <button key={m.id} onClick={() => {
                          setChaptersOpen(false);
                          if (activeId) setJumpTarget({ sessionId: activeId, messageId: m.id });
                        }}>
                          <span>{m.role === "user" ? "You" : "Agent"}</span>
                          <em>{m.title ?? "Chapter"}</em>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <button
                className={classNames("transcript-btn", prefs.transcript === "casual" && "active")}
                aria-label="Toggle compact transcript"
                aria-pressed={prefs.transcript === "casual"}
                title={prefs.transcript === "casual" ? "Summary mode — click to show all agent actions" : "Detailed mode — click to collapse actions"}
                onClick={() => setPrefs((prev) => ({ ...prev, transcript: prev.transcript === "casual" ? "detailed" : "casual" }))}
              >
                {prefs.transcript === "casual" ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
              {!isSubagent && detail?.context && (
                <ContextMeter
                  key={activeId}
                  context={detail.context}
                  running={running}
                  usageWindow={usageWindow}
                  accounts={accounts}
                  onSwitchAccount={(id) => {
                    void (async () => {
                      try {
                        await api.saveSettings({ defaultProviderId: id });
                        await refreshConfig();
                        const roster = await api.accounts();
                        setAccounts(roster.accounts);
                        const usage = await api.usageWindow();
                        setUsageWindow(usage);
                      } catch (err) {
                        toast(err instanceof Error ? err.message : String(err), "error");
                      }
                    })();
                  }}
                  onCompact={() => void send({ text: "/compact", attachments: [], effort })}
                />
              )}
              <button className={classNames("canvas-btn", rightOpen && "active")} onClick={() => setRightOpen((v) => !v)}>
                <PanelRight size={14} /> Canvas
              </button>
            </div>
          </div>
          {chatLoadError && <button className="ghost-mini history-more" onClick={() => refreshTranscript.current()}>Retry loading chat</button>}
          {worktreeProgress && (
            <div className="worktree-live-progress"><GitBranch size={13} /><span>{worktreeProgress.message}</span><em>{worktreeProgress.jobId}</em></div>
          )}
          {running && (prefs.transcript !== "casual" || Boolean(ask || approval) || swarm?.state === "running") && (
            <AgentStatus progress={progress} tools={Object.values(liveTools)} waiting={Boolean(ask || approval)} swarm={swarm?.state === "running"} />
          )}
          <Chat
            key={activeId}
            sessionId={activeId}
            chatViews={chatViews}
            olderCursor={olderCursor}
            loadingOlder={loadingOlder}
            onLoadOlder={() => void loadOlder()}
            onReturnToLatest={historical ? () => {
              showHistorical(false);
              if (activeId) chatViews.setScroll(activeId, { top: 0, atBottom: true });
              sessionViewGeneration.current++;
              olderExhausted.current = false;
              setLoadingOlder(false);
              setMessages([]);
              setOlderCursor(undefined);
              refreshTranscript.current();
            } : undefined}
            messages={messages}
            liveTools={Object.values(liveTools)}
            suggestions={suggestions}
            checkpoints={checkpoints}
            running={running}
            loading={loadingSession || detail?.session.id !== activeId}
            stats={stats}
            ask={ask}
            approval={approval}
            background={background}
            fleet={swarm}
            work={!loadingSession && !historical ? work : null}
            progress={progress}
            summary={!running && !loadingSession && !historical ? summary : null}
            onResumeWork={() => void resumeWork()}
            onShowEvidence={(entry) => void showEvidence(entry)}
            transcript={prefs.transcript}
            agentName={prefs.agentName}
            agentAvatar={prefs.agentAvatar}
            agentAccent={prefs.agentAccent}
            providerWait={providerWait}
            providerDegraded={providerDegraded}
            stalledIdleMs={stalledIdleMs}
            onOpenSwarm={() => { setRightTab("swarm"); setRightOpen(true); }}
            onBackgroundLog={(taskId) => api.backgroundLog(activeId ?? "", taskId).then((r) => r.log)}
            onBackgroundStop={(taskId) => stopBackgroundTask(taskId)}
            onAnswer={(request, answers) => void answer(request, answers)}
            onApproval={(request, approved) => void decideApproval(request, approved)}
            onSuggestion={(s) => { if (!syncingSession) void onSuggestion(s).catch(() => undefined); }}
            onRestore={(c) => void restore(c)}
            onOpenFile={(path) => { void openFileInCanvas(path); }}
            onOpenLink={openLinkInCanvas}
            onEditUserMessage={(messageId, text) => void editUserMessage(messageId, text)}
            onForkAt={(messageId) => void forkAtMessage(messageId)}
            onPin={(messageId, pinned) => void pinMessage(messageId, pinned)}
            transcriptEnd={transcriptEnd}
            composer={chatComposer}
          />
          </>
        </main>

        {rightOpen && (
          <aside
            className="canvas"
            style={{ width: canvasWidth, flex: `0 0 ${canvasWidth}px` }}
          >
            <div
              className="canvas-resize"
              title="Drag to resize · double-click to reset"
              onDoubleClick={() => setCanvasWidth(480)}
              onPointerDown={(e) => {
                canvasDrag.current = { startX: e.clientX, startW: canvasWidth };
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const drag = canvasDrag.current;
                if (!drag) return;
                const next = Math.round(drag.startW - (e.clientX - drag.startX));
                setCanvasWidth(Math.max(340, Math.min(1000, next)));
              }}
              onPointerUp={(e) => {
                canvasDrag.current = null;
                try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
              }}
            />
<div className="canvas-tabs">
              <nav className="canvas-tab-list" aria-label="Canvas views">
                {(work || summary) && (
                  <button className={classNames(effectiveTab === "run" && "active")} aria-pressed={effectiveTab === "run"} onClick={() => inspectRun()}>
                    <Target size={13} /> Run
                  </button>
                )}
                <button className={classNames(effectiveTab === "preview" && "active")} aria-pressed={effectiveTab === "preview"} onClick={() => selectTab("preview")}>
                  <Activity size={13} /> Preview
                </button>
                {swarm && (
                  <button className={classNames(effectiveTab === "swarm" && "active")} aria-pressed={effectiveTab === "swarm"} onClick={() => selectTab("swarm")}>
                    <Network size={13} /> Swarm <span className="tab-count">{swarm.workers.length}</span>
                  </button>
                )}
                {relatedUnique.length > 0 && (
                  <button className={classNames(effectiveTab === "agents" && "active")} aria-pressed={effectiveTab === "agents"} onClick={() => selectTab("agents")}>
                    <Bot size={13} /> Agents <span className="tab-count">{relatedUnique.length}</span>
                    {swarm?.workers.some((worker) => worker.unread) && <span className="agents-unread-dot" title="Worker status needs review" />}
                  </button>
                )}
                <button className={classNames(effectiveTab === "diff" && "active")} aria-pressed={effectiveTab === "diff"} onClick={() => selectTab("diff")}>
                  <Diff size={13} /> Diffs
                </button>
                {fileView && (
                  <button className={classNames(effectiveTab === "file" && "active")} aria-pressed={effectiveTab === "file"} onClick={() => selectTab("file")}>
                    File
                  </button>
                )}
                <button className={classNames(effectiveTab === "background" && "active")} aria-pressed={effectiveTab === "background"} onClick={() => { void refreshBackground(); selectTab("background"); }}>
                  Background {background.filter((t) => t.status === "running").length ? <span className="tab-count">{background.filter((t) => t.status === "running").length}</span> : null}
                </button>
              </nav>
              {splitCandidates.length > 0 && splitTabs.length < 2 && (
                <div className="canvas-split">
                  <button className="icon-btn" title="Add a section to this window" aria-label="Add section" onClick={() => setSplitMenuOpen((v) => !v)}><Plus size={13} /></button>
                  {splitMenuOpen && (
                    <div className="split-menu-pop" role="menu">
                      {splitCandidates.map((tab) => (
                        <button key={tab} role="menuitem" onClick={() => { setSplitTabs((prev) => [...prev, tab].slice(0, 2)); setSplitMenuOpen(false); }}>
                          Add {TAB_TITLES[tab]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <button className="canvas-close" onClick={() => setRightOpen(false)} title="Close canvas"><X size={13} /></button>
            </div>
            <div className={classNames("canvas-body", splitTabs.length > 0 && "split")}>
              <section className="canvas-pane" aria-label={TAB_TITLES[effectiveTab]}>
                {splitTabs.length > 0 && <div className="pane-head"><span>{TAB_TITLES[effectiveTab]}</span></div>}
                {renderTabBody(effectiveTab) ?? renderOverview(effectiveTab)}
              </section>
              {splitTabs.map((tab) => (
                <section className="canvas-pane" key={tab} aria-label={TAB_TITLES[tab]}>
                  <div className="pane-head">
                    <span>{TAB_TITLES[tab]}</span>
                    <button className="ghost-mini" title="Remove section" onClick={() => setSplitTabs((prev) => prev.filter((x) => x !== tab))}><X size={11} /></button>
                  </div>
                  {renderTabBody(tab) ?? renderOverview(tab)}
                </section>
              ))}
            </div>
          </aside>
        )}
      </div>
      </>
      )}

      {!tabVisible && <div className="hidden-note">Chorux keeps working while this tab is hidden.</div>}
    </div>
  );
}
