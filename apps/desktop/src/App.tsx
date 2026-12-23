import { workCompleted, type WorkEvidence, type WorkRun } from "../../../packages/core/src/work";
import { WorkProgress } from "./WorkProgress";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity, AlertTriangle, ArrowLeftRight, Bot, Columns2, Diff, Eye, EyeOff, FileDiff, FileText,
  FolderTree, GitBranch, Globe2, Image, Keyboard, Maximize2, Minimize2, Network, PanelLeft, PanelRight, PanelRightClose,
  Pause, Play, Plus, RotateCcw, RotateCw, SquareTerminal, Table2, Target, Terminal, Video, X,
} from "lucide-react";
import {
  IconCanvasSplit, IconShortcutsKey, IconSidebarPane, IconVisibilityEye, IconVisibilityEyeOff, IconVoiceBars,
} from "./ChoruxIcons";
import { DotCallBar } from "./DotCallBar";
import { useDotCall } from "./useDotCall";
import type {
  ChoruxEvent, ApprovalRequest, AskRequest, BotGroup, BotGroupReplyMode, BotProfile, NewBotProfile, ChatGptReasoning, ChatMessage, Checkpoint, Config, DeliverableRecord, Effort, Extensions, Goal,
  Attachment, BackgroundTask, LiveTool, PermissionMode, RelatedSession, Session, SessionDetail, Stats,
  Suggestion, SwarmRun, SwarmWorker, UiPrefs, UsageWindow, LiveRunUsage, ModelRouteUse, RunProgress, RunSummary,
} from "./types";
import { api, attachmentUrl, type UpdateStatus } from "./api";
import { onClientResume, openResilientEventSource, useConnectionHealth } from "./resilience";
import { AgentStatus, LiveUsageBadge, RunResult, ModelRoutes, type RunSection } from "./AgentStatus";
import { WelcomeSetupModal, ONBOARDING_DISMISSED_KEY } from "./WelcomeSetupModal";
import { ChatSearch, type PaletteAction } from "./ChatSearch";
import { Sidebar, type WorkspaceMode } from "./Sidebar";
import { WorkspaceModeSwitcher, type BotsSubMode } from "./WorkspaceModeSwitcher";
import { BotGroupRoom } from "./BotGroupRoom";
import { BotsAutomationsView } from "./BotsAutomationsView";
import { BotsRoster, BotsShell, type BotsHubView } from "./BotsShell";
import { TasksBoard } from "./TasksBoard";
import { MadeBoard } from "./MadeBoard";
import { UsageBoard } from "./UsageBoard";
import { Chat } from "./Chat";
import { Composer } from "./Composer";
import { SessionImport } from "./SessionImport";
import { storeDirector } from "./Orchestrator";
import { QueueTray, type QueuedMessage } from "./QueueTray";
import { ChatViews, rememberChat, rememberedChat } from "./chat-view";
import { Settings, NAV_ITEMS, type SettingsSection } from "./Settings";
import { Preview, type PreviewEntry, type PreviewSnapPayload } from "./Preview";
import { PreviewWorkspace } from "./PreviewWorkspace";
import { LiveBrowserMiniCard } from "./LiveBrowserMiniCard";
import { LiveBrowserPanel, type BrowserLiveState } from "./LiveBrowserPanel";
import { BackgroundPanel } from "./BackgroundPanel";
import { CanvasHome } from "./CanvasHome";
import { closePreviewTab, openPreviewTab, remoteMediaType, websiteTab, type CanvasPreviewTab, type PreviewTabs } from "./canvas-tabs";
import { Swarm } from "./Swarm";
import { Diffs } from "./Diffs";
import { ContextMeter } from "./ContextMeter";
import { FilesPanel } from "./FilesPanel";
import { TerminalPanel } from "./TerminalPanel";
import { ShortcutsModal } from "./ShortcutsModal";
import { SkillStudioModal } from "./SkillStudioModal";
import { ensureNotificationPermission, isWindowFocused, sendChoruxNotification } from "./notifications";
import { RewindModal } from "./RewindModal";
import type { BtwState } from "./BtwPopover";
import { PixelMark } from "./PixelMark";
import { failureLabel } from "./failures";
import { useSlidingPill } from "./MotionPrimitives";
import { baseName, classNames, isBotSession, timeAgo } from "./util";

type RightTab = "home" | "run" | "preview" | "browser" | "files" | "terminal" | "swarm" | "agents" | "diff" | "background" | "overview";

const TAB_TITLES: Record<RightTab, string> = {
  home: "New Tab", run: "Run", preview: "Preview", browser: "Browser", files: "Files", terminal: "Terminal",
  swarm: "Swarm", agents: "Agents", diff: "Review", background: "Background", overview: "New Tab",
};
const CANVAS_TABS: RightTab[] = ["home", "run", "preview", "browser", "files", "terminal", "swarm", "agents", "diff", "background"];

function previewTabTitle(tab: CanvasPreviewTab): string {
  if (tab.kind === "site") {
    try {
      const url = new URL(tab.url);
      return url.pathname === "/" ? url.host : url.host + url.pathname;
    } catch { return tab.url; }
  }
  const filename = baseName(tab.path.split(/[?#]/, 1)[0]);
  try { return decodeURIComponent(filename); } catch { return filename; }
}

function previewTabIcon(tab: CanvasPreviewTab) {
  if (tab.kind === "site") return Globe2;
  const path = tab.path.split(/[?#]/, 1)[0];
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(path)) return Image;
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(path)) return Video;
  if (/\.(csv|tsv|xlsx)$/i.test(path)) return Table2;
  return FileText;
}
const CanvasFile = lazy(() => import("./CanvasFile").then(({ CanvasFile }) => ({ default: CanvasFile })));

interface CanvasView {
  open: boolean;
  tab: RightTab;
  previews: PreviewTabs;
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
  deliverables: DeliverableRecord[];
  checkpoints: Checkpoint[];
  goal: Goal | null;
  swarm: SwarmRun | null;
  previewUrl?: string;
  browser?: BrowserLiveState;
  running: boolean;
  asks: AskRequest[];
  approval: ApprovalRequest | null;
  background: BackgroundTask[];
  related: RelatedSession[];
  progress: RunProgress | null;
  liveUsage?: LiveRunUsage | null;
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
      theme: next.theme === "midnight" || next.theme === "obsidian" || next.theme === "light" ? next.theme : "graphite",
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
      theme: "graphite",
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

type NewChatDraft = {
  key: string;
  cwd?: string;
  title?: string;
  backing?: Promise<Session>;
  sending?: boolean;
};

export default function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [related, setRelated] = useState<RelatedSession[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [newChat, setNewChat] = useState<NewChatDraft>(() => ({ key: "new-chat" }));
  const newChatRef = useRef(newChat);
  const [draftSession, setDraftSession] = useState<Session>();

  const [extensions, setExtensions] = useState<{ sessionId: string; value: Extensions }>();
  const activeExtensions = extensions?.sessionId === activeId ? extensions?.value : undefined;
  const pluginThemes = activeId ? activeExtensions?.pluginThemes : config?.pluginThemes;
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const composerSession = activeId ? detail?.session : draftSession;
  const pinnedConnectionId = composerSession?.meta?.providerId;
  const connectionId = typeof pinnedConnectionId === "string" ? pinnedConnectionId : config?.defaultProviderId;
  const connection = config?.connections?.find((entry) => entry.id === connectionId);
  const composerModel = composerSession?.model ?? connection?.model ?? config?.model;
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
  const [deliverables, setDeliverables] = useState<DeliverableRecord[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [goal, setGoal] = useState<Goal | null>(null);
  const [swarm, setSwarm] = useState<SwarmRun | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | undefined>();
  const [browserState, setBrowserState] = useState<BrowserLiveState | undefined>();
  const [previews, setPreviews] = useState<PreviewTabs>({ tabs: [] });
  const [previewConsoles, setPreviewConsoles] = useState<Record<string, PreviewEntry[]>>({});
  const activePreview = previews.tabs.find((tab) => tab.id === previews.activeId);
  const consoleEntries = activePreview?.kind === "site" ? previewConsoles[activePreview.url] ?? [] : [];
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [liveUsage, setLiveUsage] = useState<LiveRunUsage | null>(null);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [attentionSession, setAttentionSession] = useState<string>();
  const [loadingSession, setLoadingSession] = useState(true);
  const readySession = useRef<string | undefined>(undefined);
  const [syncingSession, setSyncingSession] = useState(true);
  const [chatLoadError, setChatLoadError] = useState(false);
  const [effort, setEffort] = useState<Effort>("auto");
  const [armedUltracode, setArmedUltracode] = useState<string>();
  const composerEffort = armedUltracode === (activeId ?? newChat.key) ? "ultracode" : effort;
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
  const [notice, setNotice] = useState<{ id: number; text: string; kind: ToastKind } | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>("files");
  const [runSection, setRunSection] = useState<RunSection>();
  const [rightOpen, setRightOpen] = useState(false);
  const canvasViews = useRef(new Map<string, CanvasView>());
  const canvasOwner = useRef<string | undefined>(undefined);
  const restoredCanvas = useRef<boolean>(false);
  const [inspectContext, setInspectContext] = useState<{ selector: string; text: string; color: string } | null>(null);
  const [diffToken, setDiffToken] = useState(0);
  const [prefs, setPrefs] = useState<UiPrefs>(loadUiPrefs);
  const lastDarkTheme = useRef<Exclude<UiPrefs["theme"], "light">>(prefs.theme === "light" ? "graphite" : prefs.theme);
  useEffect(() => {
    if (prefs.theme !== "light") lastDarkTheme.current = prefs.theme;
  }, [prefs.theme]);
  const [sidebarOpen, setSidebarOpen] = useState(() => prefs.sidebar === "open");
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("harness");
  const uiNavigateRef = useRef<(ev: Extract<ChoruxEvent, { type: "ui.navigate" }>) => void>(() => {});
  const [preferredBotMode, setPreferredBotMode] = useState<BotsSubMode>(() => {
    try {
      return localStorage.getItem("chorux:bots-submode") === "bots" ? "bots" : "dot";
    } catch {
      return "dot";
    }
  });
  const [activeDotJobsCount, setActiveDotJobsCount] = useState(0);
  const [harnessId, setHarnessId] = useState<string>();
  const [showBotChat, setShowBotChat] = useState(false);
  const [bots, setBots] = useState<BotProfile[] | null>(null);
  const liveDotBotId = bots?.find((b) => b.isDot)?.id;
  const liveCall = useDotCall({
    scope: workspaceMode === "dot" ? "dot" : "harness",
    botId: liveDotBotId,
    sessionId: activeId,
    enabled: true,
    onCallEnded: () => {
      refreshTranscript.current();
      void refreshBotsRef.current();
    },
  });
  const [botGroups, setBotGroups] = useState<BotGroup[]>([]);
  const [botBrowsers, setBotBrowsers] = useState<Record<string, BrowserLiveState>>({});
  const [botLoadError, setBotLoadError] = useState<string>();
  const [selectedBotId, setSelectedBotId] = useState<string>();
  const [selectedGroupId, setSelectedGroupId] = useState<string>();
  const [creatingBot, setCreatingBot] = useState(false);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [botsHubView, setBotsHubView] = useState<BotsHubView>("none");
  const [chiefNeedsYouCount, setChiefNeedsYouCount] = useState(0);
  const [chiefNonce, setChiefNonce] = useState(0);
  const [botAutomationsCount, setBotAutomationsCount] = useState(0);
  const [botRoutineCounts, setBotRoutineCounts] = useState<Record<string, number>>({});
  const selectedBot = bots?.find((bot) => bot.id === selectedBotId) ?? bots?.[0];
  const selectedGroup = botGroups.find((g) => g.id === selectedGroupId);

  const refreshBots = useCallback(async () => {
    try {
      const [nextBots, nextGroups, nextBrowsers, nextAuto, chiefSnap, dotSnap] = await Promise.all([
        api.bots(),
        api.botGroups().catch(() => [] as BotGroup[]),
        api.botBrowsers().catch(() => ({ browsers: {} as Record<string, BrowserLiveState> })),
        api.botAutomations().catch(() => ({ automations: [], proactive: [] })),
        api.chiefSnapshot().catch(() => null),
        api.dotActivity().catch(() => null),
      ]);
      setBots(nextBots);
      setBotGroups(nextGroups);
      setBotBrowsers(nextBrowsers.browsers ?? {});
      if (chiefSnap) setChiefNeedsYouCount(chiefSnap.needsYouCount);
      if (dotSnap) {
        setActiveDotJobsCount(dotSnap.works.filter((w) => w.status === "running" || w.status === "queued" || w.status === "waiting").length);
      }
      const counts: Record<string, number> = {};
      let activeTotal = 0;
      for (const item of nextAuto.automations) {
        if (!item.enabled) continue;
        activeTotal += 1;
        counts[item.botId] = (counts[item.botId] ?? 0) + 1;
      }
      setBotAutomationsCount(activeTotal);
      setBotRoutineCounts(counts);
      setBotLoadError(undefined);
    } catch (err) {
      setBotLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  const refreshBotsRef = useRef(refreshBots);
  refreshBotsRef.current = refreshBots;
  const connHealth = useConnectionHealth();

  useEffect(() => {
    if (workspaceMode === "bots" || workspaceMode === "dot") void refreshBots();
  }, [workspaceMode, refreshBots]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [welcomeOpen, setWelcomeOpen] = useState(() => {
    try { return new URLSearchParams(window.location.search).get("welcome") === "1"; } catch { return false; }
  });
  const welcomeCheckedRef = useRef(false);
  const [sessionImportOpen, setSessionImportOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [skillStudioOpen, setSkillStudioOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindTarget, setRewindTarget] = useState<Checkpoint | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [btwState, setBtwState] = useState<BtwState | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((value) => !value);
      } else if ((event.metaKey || event.ctrlKey) && event.key === "/") {
        event.preventDefault();
        setShortcutsOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", open);
    return () => window.removeEventListener("keydown", open);
  }, []);
  const [tabVisible, setTabVisible] = useState(true);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [background, setBackground] = useState<BackgroundTask[]>([]);
  const runningBackground = background.filter((task) => task.status === "running");
  const [backgroundHidden, setBackgroundHidden] = useState(() => {
    try { return localStorage.getItem("chorux:background:hidden") === "1"; } catch { return false; }
  });
  const [usageWindow, setUsageWindow] = useState<UsageWindow | null>(null);
  const [accounts, setAccounts] = useState<Array<{
    id: string;
    label: string;
    model: string;
    default: boolean;
    todayTokens?: number;
    todayCostUsd?: number;
    todayRequests?: number;
    resetInMs?: number | null;
    isGoogle?: boolean;
    dailyResetInMs?: number | null;
    usageUrl?: string;
    limitRequests?: number;
    remainingRequests?: number;
    limitTokens?: number;
    remainingTokens?: number;
  }>>([]);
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
  const [messageQueue, setMessageQueue] = useState<QueuedMessage[]>([]);
  const loadedQueuesRef = useRef(new Set<string>());
  const dispatching = useRef(new Set<string>());
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [selectorSignal, setSelectorSignal] = useState(0);
  const [canvasWidth, setCanvasWidth] = useState(() => {
    const saved = Number(localStorage.getItem("chorux:canvas-width"));
    return saved >= 320 && saved <= 1000 ? saved : 480;
  });
  const canvasDrag = useRef<{ startX: number; startW: number } | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem("chorux:sidebar-width"));
    return saved >= 210 && saved <= 460 ? saved : 252;
  });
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

  useEffect(() => {
    try { localStorage.setItem("chorux:sidebar-width", String(sidebarWidth)); } catch { /* private mode */ }
  }, [sidebarWidth]);

  // Sections pinned next to the main one: preview + changes + agents in one
  // window, the way a long run is actually watched.
  const [splitTabs, setSplitTabs] = useState<RightTab[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("chorux:canvas-panes") ?? "[]") as RightTab[];
      return Array.isArray(saved) ? saved.filter((tab) => CANVAS_TABS.includes(tab) && tab !== "home").slice(0, 2) : [];
    } catch { return []; }
  });
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  useEffect(() => {
    try { localStorage.setItem("chorux:canvas-panes", JSON.stringify(splitTabs)); } catch { /* private mode */ }
  }, [splitTabs]);

  // Inline, non-floating status note above the composer for errors, confirmations, and rule saves.
  const noticeTimer = useRef<number | null>(null);
  const toast = useCallback((text: string, kind: ToastKind = "error") => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setNotice({ id: Date.now(), text, kind });
    noticeTimer.current = window.setTimeout(() => setNotice(null), kind === "error" ? 7000 : 3800);
  }, []);
  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
  }, []);

  const activeIdRef = useRef<string | undefined>(activeId);
  activeIdRef.current = activeId;
  const workspaceModeRef = useRef<WorkspaceMode>(workspaceMode);
  workspaceModeRef.current = workspaceMode;
  const showBotChatRef = useRef<boolean>(showBotChat);
  showBotChatRef.current = showBotChat;
  const sessionStatesRef = useRef(new Map<string, { status?: Session["status"]; lastFinishedAt?: number }>());
  const previewRef = useRef<string | undefined>(undefined);
  const errorBuffer = useRef<string[]>([]);
  const errorTimer = useRef<number | null>(null);

  const addConsole = useCallback((level: "error" | "warn" | "log", text: string, autoQueue = false, url = previewRef.current) => {
    if (!url) return;
    const entry = { id: Math.random().toString(36).slice(2), level, text, at: Date.now() };
    const address = new URL(url).href;
    setPreviewConsoles((prev) => ({ ...prev, [address]: [...(prev[address] ?? []).slice(-300), entry] }));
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
    try {
      const upd = await api.updateStatus();
      setUpdateStatus(upd);
    } catch { /* update check is optional */ }
  }, []);

  const refreshUpdateStatus = useCallback(async () => {
    try {
      const upd = await api.updateStatus();
      setUpdateStatus(upd);
    } catch { /* update check is optional */ }
  }, []);

  const handleInstallUpdate = useCallback(async () => {
    try {
      const next = await api.installUpdate();
      setUpdateStatus(next);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, []);

  const handleCheckUpdates = useCallback(async () => {
    try {
      const next = await api.checkForUpdates();
      setUpdateStatus(next);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      void refreshUpdateStatus();
    }, 5 * 60_000);
    const unsubResume = onClientResume(() => {
      void refreshUpdateStatus();
    });
    return () => {
      clearInterval(timer);
      unsubResume();
    };
  }, [refreshUpdateStatus]);

  const updateInstallPhase = updateStatus?.install.phase;
  useEffect(() => {
    if (!updateInstallPhase || updateInstallPhase === "idle" || updateInstallPhase === "error") return;
    const timer = setInterval(() => {
      void refreshUpdateStatus();
    }, 600);
    return () => clearInterval(timer);
  }, [updateInstallPhase, refreshUpdateStatus]);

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
      setDeliverables(next.deliverables ?? []);
      setRelated(next.children);
    } catch { /* session may have been deleted */ }
  }, []);

  // The queue is explicit: items stay until you send or cancel them, persisted per sessionId.
  // Ordered top -> bottom so the bottom-most row sits closest to the composer and sends next.
  function updateSessionQueue(sessionId: string, updater: (cur: QueuedMessage[]) => QueuedMessage[]) {
    loadedQueuesRef.current.add(sessionId);
    setMessageQueue((prev) => {
      const others = prev.filter((m) => m.sessionId !== sessionId);
      const current = prev.filter((m) => m.sessionId === sessionId);
      const nextForSession = updater(current);
      chatViews.setQueue(sessionId, nextForSession);
      return [...others, ...nextForSession];
    });
  }

  function queueMessage(payload: { orchestration?: import("@chorux/core").Orchestration; text: string; attachments: Attachment[]; effort: Effort }) {
    if (!activeId) return;
    const item: QueuedMessage = {
      id: Math.random().toString(36).slice(2),
      sessionId: activeId,
      text: payload.text,
      attachments: payload.attachments,
      effort: payload.effort, orchestration: payload.orchestration,
    };
    updateSessionQueue(activeId, (cur) => [item, ...cur]);
    if (payload.effort === "ultracode") {
      setArmedUltracode((cur) => (cur === activeId ? undefined : cur));
      if (detail?.session.id === activeId && detail.session.meta?.ultracodeArmed) {
        void api.patchSession(activeId, { meta: { ultracodeArmed: false } }).catch(() => undefined);
      }
    }
  }

  function reorderQueued(fromId: string, toId: string) {
    if (fromId === toId || !activeId) return;
    updateSessionQueue(activeId, (prev) => {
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
    const previousIdx = messageQueue.filter((m) => m.sessionId === item.sessionId).findIndex((m) => m.id === id);
    updateSessionQueue(item.sessionId, (cur) => cur.filter((m) => m.id !== id));
    try {
      if (running) {
        await api.steer(item.sessionId, item.text, item.attachments);
      } else {
        await send(item, item.sessionId);
      }
    } catch (err) {
      updateSessionQueue(item.sessionId, (cur) => {
        if (cur.some((m) => m.id === item.id)) return cur;
        const copy = [...cur];
        const insertAt = previousIdx >= 0 ? Math.min(previousIdx, copy.length) : copy.length;
        copy.splice(insertAt, 0, item);
        return copy;
      });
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
        if (live.liveUsage !== undefined) setLiveUsage(live.liveUsage ?? null);
        setSwarm((prev) => live.swarm ?? prev);
        setLiveTools(Object.fromEntries(live.activeTools.map((tool) => [tool.id, tool])));
        if (!live.running) refreshTranscript.current();
      } catch { /* EventSource will reconnect independently. */ }
      finally { pending = false; }
    }, 7_000);
    return () => { stopped = true; window.clearInterval(tick); };
  }, [activeId, running]);

  useEffect(() => {
    if (!config || welcomeCheckedRef.current) return;
    welcomeCheckedRef.current = true;
    if (config.explicitMock) return;
    if (config.hasRealProvider === false) {
      let dismissed = false;
      try { dismissed = localStorage.getItem(ONBOARDING_DISMISSED_KEY) === "1"; } catch { /* ignore */ }
      if (!dismissed) setWelcomeOpen(true);
    }
  }, [config]);

  useEffect(() => {
    void refreshConfig();
    void loadStats();
    void ensureNotificationPermission().catch(() => undefined);
    void api.sessions().then((list) => {
      for (const session of list) {
        const lastFinishedAt = typeof session.meta?.lastFinishedAt === "number" ? session.meta.lastFinishedAt : undefined;
        sessionStatesRef.current.set(session.id, { status: session.status, lastFinishedAt });
      }
      setSessions(list);
      const saved = rememberedChat();
      const ordinary = list.filter((session) => !isBotSession(session) && !session.meta?.hidden);
      setActiveId((id) => id ?? (newChatRef.current.key === "new-chat"
        ? ordinary.find((session) => session.id === saved)?.id ?? ordinary[0]?.id
        : undefined));
    }).catch((err) => {
      if (typeof navigator === "undefined" || navigator.onLine) {
        toast(`Cannot reach Chorux server: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    });
    const feed = openResilientEventSource("/api/session-events", {
      staleTimeoutMs: 90_000,
      onOpen: () => {
        void refreshConfig();
        void refreshSessions();
        if (workspaceModeRef.current === "bots" || workspaceModeRef.current === "dot") void refreshBotsRef.current();
      },
      events: {
        chorux: (raw) => {
          const event = JSON.parse(raw.data) as ChoruxEvent;
          if (event.type === "desktop.notify") {
            void sendChoruxNotification({
              title: event.title,
              body: event.message,
              subtitle: event.subtitle,
              sound: event.sound,
              dedupeKey: `tool:${event.sessionId ?? "global"}:${event.title}:${event.message}`,
              allowWhenFocused: true,
            });
            return;
          }
          if (event.type === "chief.updated") {
            setChiefNeedsYouCount(event.needsYouCount);
            setChiefNonce((n) => n + 1);
            if (event.brief?.headline) toast(event.brief.headline, "info");
            return;
          }
          if (event.type === "bot.work.updated") {
            void api.dotActivity().then((snap) => {
              setActiveDotJobsCount(snap.works.filter((w) => w.status === "running" || w.status === "queued" || w.status === "waiting").length);
            }).catch(() => undefined);
            return;
          }
          if (event.type === "ui.navigate") {
            uiNavigateRef.current(event);
            return;
          }
          if (event.type !== "session.updated" || event.session.meta?.hidden || event.session.meta?.draft) return;
          const next = event.session;
          const prev = sessionStatesRef.current.get(next.id);
          const finishedAt = typeof next.meta?.lastFinishedAt === "number" ? next.meta.lastFinishedAt : undefined;
          sessionStatesRef.current.set(next.id, { status: next.status, lastFinishedAt: finishedAt });

          const isActiveFocused = isWindowFocused() && (
            isBotSession(next)
              ? workspaceModeRef.current === "bots" && showBotChatRef.current && next.id === activeIdRef.current
              : workspaceModeRef.current === "harness" && next.id === activeIdRef.current
          );
          const justFinished = next.unread && next.status === "done" && (
            prev?.status === "working"
            || (finishedAt !== undefined && finishedAt !== prev?.lastFinishedAt)
          );
          if (justFinished && (!isActiveFocused || next.meta?.lastStatus === "watch_update")) {
            const isWatch = next.meta?.lastStatus === "watch_update";
            const label = next.title?.trim() || (isBotSession(next) ? "Bot" : "Chat");
            void sendChoruxNotification({
              title: isBotSession(next) ? `Chorux · ${label}` : "Chorux · Turn finished",
              body: isBotSession(next)
                ? (isWatch ? "Proactive watch update is ready to review." : "Bot task completed.")
                : `${label} is ready for review.`,
              dedupeKey: `done:${next.id}`,
              allowWhenFocused: isWatch && !isActiveFocused,
            });
          } else if (next.status === "attention" && prev?.status !== "attention" && !isActiveFocused) {
            void sendChoruxNotification({
              title: "Chorux · Needs attention",
              body: next.title?.trim() || "Approval or answer requested.",
              dedupeKey: `attention:${next.id}`,
            });
          }

          setSessions((previous) => next.archived
            ? previous.filter((session) => session.id !== next.id)
            : previous.some((session) => session.id === next.id)
              ? previous.map((session) => session.id === next.id ? next : session)
              : [...previous, next]);
        },
      },
    });
    return () => feed.close();
  }, [refreshConfig, refreshSessions, loadStats, toast]);

  useEffect(() => {
    if (activeId && workspaceMode === "harness") rememberChat(activeId);
    chatViews.flush();
  }, [activeId, chatViews, workspaceMode]);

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

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
  }, [prefs.theme]);

  useEffect(() => {
    try { localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
  }, [prefs]);

  useEffect(() => {
    const onVis = () => {
      setTabVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", onVis);
    const offResume = onClientResume((reason) => {
      setTabVisible(!document.hidden);
      void refreshConfig();
      void refreshSessions();
      if (workspaceModeRef.current === "harness" || showBotChatRef.current) {
        void refreshDetail();
      }
      if (workspaceModeRef.current === "bots" || reason === "wake") {
        void refreshBotsRef.current();
      }
    });
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      offResume();
    };
  }, [refreshConfig, refreshDetail, refreshSessions]);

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
      canvasViews.current.set(owner, { open: rightOpen, tab: rightTab, previews });
      if (canvasViews.current.size > 32) canvasViews.current.delete(canvasViews.current.keys().next().value!);
    }
    const canvas = activeId ? canvasViews.current.get(activeId) : undefined;
    restoredCanvas.current = Boolean(canvas);
    canvasOwner.current = activeId;
    setRightOpen(canvas?.open ?? false);
    setRightTab(canvas?.tab ?? "files");
    setDetail(cached?.detail ?? null);
    setMessages(cached?.messages ?? []);
    setOlderCursor(cached?.before);
    olderExhausted.current = Boolean(cached && !cached.before);
    sessionViewGeneration.current++;
    setLiveTools(cached?.liveTools ?? {});
    setSuggestions(cached?.suggestions ?? []);
    setDeliverables(cached?.deliverables ?? []);
    setCheckpoints(cached?.checkpoints ?? []);
    setGoal(cached?.goal ?? null);
    setSwarm(cached?.swarm ?? null);
    setPreviewUrl(cached?.previewUrl);
    setBrowserState(cached?.browser);
    previewRef.current = canvas ? cached?.previewUrl : undefined;
    setPreviews(canvas?.previews ?? { tabs: [] });
    setPreviewConsoles({});
    if (errorTimer.current !== null) window.clearTimeout(errorTimer.current);
    errorTimer.current = null;
    errorBuffer.current = [];
    setAskQueue([]);
    setApproval(null);
    setRunning(cached?.running ?? false);
    setProgress(cached?.progress ?? null);
    setLiveUsage(cached?.liveUsage ?? null);
    setSummary(cached?.summary ?? null);
    setModelRoutes(cached?.detail.modelRoutes ?? []);
    setWork(cached?.detail.work ?? null);
    setCheckOutput(null);
    // Restore persisted queued messages for this session after reload/switch.
    if (activeId && !loadedQueuesRef.current.has(activeId)) {
      loadedQueuesRef.current.add(activeId);
      const savedQueue = chatViews.queue(activeId);
      if (savedQueue.length > 0) {
        setMessageQueue((prev) => {
          const others = prev.filter((m) => m.sessionId !== activeId);
          const existing = prev.filter((m) => m.sessionId === activeId);
          return existing.length ? prev : [...others, ...savedQueue];
        });
      }
    }
    setArmedUltracode((cur) => cur && cur === activeId ? cur : (cached?.detail.session.meta?.ultracodeArmed === true ? activeId : undefined));
    setEffort(cached?.detail.session.effort === "ultracode" ? "high" : cached?.detail.session.effort ?? "auto");
    setInspectContext(null);
    setBackground(cached?.background ?? []);
    setRelated(cached?.related ?? []);
    setProviderWait(null);
    setProviderDegraded(null);
    setStalledIdleMs(null);
    setLoadingOlder(false);
    showHistorical(false);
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
      detail, messages, before: olderCursor, liveTools, suggestions, deliverables, checkpoints, goal, swarm, previewUrl, browser: browserState,
      running, asks: askQueue, approval, background, related, progress, liveUsage, summary,
    });
    if (cache.size > 8) cache.delete(cache.keys().next().value!);
  }, [activeId, detail, messages, olderCursor, liveTools, suggestions, deliverables, checkpoints, goal, swarm, previewUrl, browserState, running, askQueue, approval, background, related, progress, liveUsage, summary, historical]);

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
    if (!activeId || (workspaceMode === "bots" && !showBotChat)) return;
    const abort = new AbortController();
    const id = activeId;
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
        setDeliverables(next.deliverables ?? []);
        setCheckpoints(next.checkpoints);
        setGoal(next.goal);
        setPreviewUrl(next.previewUrl);
        const liveUrls = new Set((next.background ?? []).filter((task) => task.status === "running" && task.port)
          .map((task) => new URL(`http://localhost:${task.port}`).href));
        if (next.previewUrl) liveUrls.add(new URL(next.previewUrl).href);
        const incoming = next.previewUrl;
        const isNew = incoming && previewRef.current !== incoming && !restoredCanvas.current;
        setPreviews((previous) => {
          let result = previous;
          for (const tab of previous.tabs) {
            if (tab.kind === "site" && tab.live && !liveUrls.has(tab.url)) result = closePreviewTab(result, tab.id);
          }
          return isNew && incoming ? openPreviewTab(result, websiteTab(incoming, true), next.running) : result;
        });
        if (isNew && next.running) {
          setRightTab("preview");
          setRightOpen(true);
        }
        previewRef.current = next.previewUrl;
        setBrowserState(next.browser);
        if (next.browser?.open && !restoredCanvas.current) {
          setRightTab("browser");
          setRightOpen(true);
        }
        restoredCanvas.current = false;
        setRunning(next.running);
        setProgress(next.progress ?? null);
        setLiveUsage(next.liveUsage ?? null);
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
    const source = openResilientEventSource(`/api/sessions/${encodeURIComponent(id)}/events`, {
      staleTimeoutMs: 75_000,
      onOpen: () => {
        streamOpened = true;
        if (started) void refreshExtensions();
        void load();
      },
      onError: () => {
        if (streamOpened && !abort.signal.aborted) reconnectStarted ??= performance.now();
      },
      events: {
        chorux: (raw) => {
          if (activeIdRef.current !== id) return;
          try {
            const event = JSON.parse(raw.data) as ChoruxEvent;
            const sequence = Number(raw.lastEventId);
            if (buffered) buffered.push({ sequence, event });
            else applyAfterCursor(sequence, event);
          } catch { /* ignore malformed frames */ }
        },
      },
    });
    return () => {
      abort.abort();
      source.close();
      window.clearTimeout(fallback);
      if (frame) window.cancelAnimationFrame(frame);
    };
    // The session identity & active workspace own this event subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, workspaceMode, showBotChat]);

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
      case "run.usage":
        setLiveUsage(event.usage);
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
        if (event.session.id === activeIdRef.current) {
          setEffort(event.session.effort === "ultracode" ? "high" : event.session.effort);
        }
        break;
      case "provider.retry":
        if (event.sessionId !== activeIdRef.current) break;
        setProviderWait({ attempt: event.attempt, attempts: event.attempts, waitMs: event.waitMs, status: event.status });
        break;
      case "provider.activity":
        if (event.sessionId === activeIdRef.current) { setProviderWait(null); setStalledIdleMs(null); }
        break;
      case "provider.rateLimit":
        if (event.sessionId === activeIdRef.current) {
          void api.usageWindow().then(setUsageWindow).catch(() => undefined);
          void api.accounts().then((roster) => setAccounts(roster.accounts)).catch(() => undefined);
        }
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
        setLiveUsage(null);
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
        void sendChoruxNotification({
          title: "Chorux · Turn finished",
          body: sessions.find((s) => s.id === activeIdRef.current)?.title || "Ready for review.",
          dedupeKey: `done:${event.sessionId}`,
        });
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
        if (event.live === false) { openLinkInCanvas(event.url); break; }
        if (previewRef.current !== event.url) showWebsite(event.url, true);
        previewRef.current = event.url;
        setPreviewUrl(event.url);
        break;
      case "preview.close": {
        const url = event.url ?? previewRef.current;
        if (url) setPreviews((previous) => {
          const tab = previous.tabs.find((item) => item.id === websiteTab(url).id);
          return tab?.kind === "site" && tab.live ? closePreviewTab(previous, tab.id) : previous;
        });
        if (url === previewRef.current) {
          setPreviewUrl(undefined);
          previewRef.current = undefined;
        }
        break;
      }
      case "preview.file":
        openFileInCanvas(event.path);
        break;
      case "browser.state": {
        const nextBrowser: BrowserLiveState = {
          open: event.open,
          url: event.url,
          title: event.title,
          profileLabel: event.profileLabel,
          tabs: event.tabs,
          activeTabId: event.activeTabId,
          activeBrowserId: event.activeBrowserId,
          browserCount: event.browserCount,
          lastAction: event.lastAction,
          recentActions: event.recentActions,
          thumbAt: event.thumbAt,
          attentionReason: event.attentionReason,
        };
        setBrowserState(nextBrowser);
        setBotBrowsers((prev) => {
          if (!event.open) {
            if (!(event.sessionId in prev)) return prev;
            const copy = { ...prev };
            delete copy[event.sessionId];
            return copy;
          }
          return { ...prev, [event.sessionId]: nextBrowser };
        });
        if (event.open && event.attentionReason) {
          setRightTab("browser");
          setRightOpen(true);
        }
        break;
      }
      case "preview.console":
        addConsole(event.level, event.text, false, event.url);
        break;
      case "background.changed":
        void refreshBackground();
        break;
      case "suggestions":
        setSuggestions(event.suggestions);
        break;
      case "deliverable.ready":
        if (event.sessionId !== activeIdRef.current) break;
        setDeliverables((prev) => [...prev.filter((d) => d.id !== event.deliverable.id), event.deliverable]);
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
        setApproval({
          requestId: event.requestId,
          title: event.title,
          detail: event.detail,
          integration: event.integration,
          toolName: event.toolName,
          actor: event.actor,
          account: event.account,
          summary: event.summary,
          command: event.command,
          filePath: event.filePath,
          pattern: event.pattern,
          suggestedPattern: event.suggestedPattern,
          diffPreview: event.diffPreview,
          riskLevel: event.riskLevel,
          riskReasons: event.riskReasons,
          categories: event.categories,
          outsideWorkspace: event.outsideWorkspace,
        });
        patchSessionLocal(activeIdRef.current, { status: "attention", unread: false });
        void sendChoruxNotification({
          title: "Chorux · Needs approval",
          body: event.title,
          dedupeKey: `approval:${event.requestId}`,
        });
        break;
      case "error":
        toast(event.message, "error");
        break;
    }
  }

  async function send(payload: { orchestration?: import("@chorux/core").Orchestration; text: string; attachments: Attachment[]; effort: Effort }, sessionId = activeId) {
    if (sessionId && (sessionId !== activeIdRef.current || readySession.current !== sessionId)) throw new Error("Wait for the chat to connect.");
    const trimmed = payload.text.trim();
    if (/^\/btw\s+([\s\S]+)$/i.test(trimmed)) {
      const question = trimmed.replace(/^\/btw\s+/i, "").trim();
      setBtwState({ loading: true, question });
      try {
        const res = await api.btw(sessionId ?? await composerSessionId(), question);
        setBtwState({ loading: false, question, answer: res.answer, model: res.model, durationMs: res.durationMs });
      } catch (err) {
        setBtwState({ loading: false, question, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    if (/^\/rewind$/i.test(trimmed)) {
      setRewindTarget(checkpoints[checkpoints.length - 1] ?? null);
      setRewindOpen(true);
      return;
    }
    if (/^\/mcp$/i.test(trimmed)) {
      setSettingsSection("mcp");
      setSettingsOpen(true);
      return;
    }
    if (/^\/hooks$/i.test(trimmed)) {
      setSettingsSection("hooks");
      setSettingsOpen(true);
      return;
    }
    if (/^\/insights(?:\s+\d+)?$/i.test(trimmed)) {
      const daysMatch = /^\/insights\s+(\d+)$/i.exec(trimmed);
      const report = await api.insights(daysMatch ? Number(daysMatch[1]) : 30);
      toast(`Insights ready (${report.sessionCount} sessions · $${report.costUsd.toFixed(2)})`, "success");
      if (report.htmlReportPath) {
        openFileInCanvas(report.htmlReportPath);
      }
      return;
    }
    void ensureNotificationPermission().catch(() => undefined);
    // Ultracode is a one-shot action for this message only. The session's
    // reasoning level stays normal, so a follow-up like "не понял" is a chat
    // message instead of another fleet.
    // Pure control commands (/chat, /build, /clear, /help, ...) finish synchronously on the server;
    // avoid flipping `running = true` so fast follow-up prompts don't get queued unnecessarily.
    const instantSlash = payload.attachments.length === 0 && (
      /^\/(?:chat|build|clear|help|usage|doctor|connect|compact|effort|route|harness)(?:\s|$)/i.test(trimmed)
      || /^\/plan\s*$/i.test(trimmed)
    );
    const wantsUltra = payload.effort === "ultracode";
    if (!sessionId) {
      const draft = newChatRef.current;
      if (draft.sending) throw new Error("Wait for the first message to send.");
      draft.sending = true;
      try {
        const id = await composerSessionId();
        storeDirector(id, payload.orchestration);
        const response = await api.send(id, {
          text: payload.text,
          attachments: payload.attachments,
          effort: wantsUltra ? "high" : payload.effort, orchestration: payload.orchestration,
          ...(wantsUltra ? { ultracode: true } : {}),
        });
        if (newChatRef.current === draft && !activeIdRef.current && workspaceModeRef.current === "harness") {
          selectSession(id);
        }
        if (response.started !== false) void loadStats();
      } catch (err) {
        if (newChatRef.current === draft && !activeIdRef.current) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
        throw err;
      } finally {
        draft.sending = false;
      }
      return;
    }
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
    if (!instantSlash) setRunning(true);
    setSuggestions([]);
    try {
      const response = await api.send(sessionId, {
        text: payload.text,
        attachments: payload.attachments,
        effort: wantsUltra ? "high" : payload.effort, orchestration: payload.orchestration,
        ...(wantsUltra ? { ultracode: true } : {}),
      });
      if (activeIdRef.current === sessionId && response.started === false && !running) {
        setRunning(false);
        setProgress(null);
        setMessages((previous) => previous.filter((message) => message.id !== optimistic.id));
      } else if (activeIdRef.current === sessionId && response.started === true) {
        setRunning(true);
      }
      // Ultracode applies to one message only: clear the toggle once accepted by the server.
      if (wantsUltra && response.started !== false) {
        setArmedUltracode((cur) => (cur === sessionId ? undefined : cur));
        if (detail?.session.id === sessionId && detail.session.meta?.ultracodeArmed) {
          void api.patchSession(sessionId, { meta: { ultracodeArmed: false } }).catch(() => undefined);
        }
      }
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
    setSessionImportOpen(false);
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

  /** Switch between the ordinary harness chat, Dot, and the bot crew, keeping the harness chat restorable. */
  function changeWorkspaceMode(mode: WorkspaceMode) {
    if (mode === workspaceMode) return;
    setSessionImportOpen(false);
    if (mode === "bots" || mode === "dot") {
      if (workspaceMode === "harness") setHarnessId(activeIdRef.current);
      setPreferredBotMode(mode);
      try { localStorage.setItem("chorux:bots-submode", mode); } catch { /* ignore */ }
      if (mode === "dot") {
        setBotsHubView("none");
        setSelectedGroupId(undefined);
        setCreatingGroup(false);
        void ensureDotBot().catch(() => undefined);
      }
    } else {
      const ordinary = sessions.filter((session) => !isBotSession(session) && !session.meta?.hidden);
      const saved = harnessId ?? rememberedChat();
      const previous = ordinary.find((session) => session.id === saved) ?? ordinary[0];
      if (harnessId && previous) selectSession(previous.id);
      else {
        readySession.current = undefined;
        activeIdRef.current = undefined;
        setActiveId(undefined);
      }
      setHarnessId(undefined);
    }
    setShowBotChat(false);
    setCreatingBot(false);
    setWorkspaceMode(mode);
  }

  /** Open a bot's chat inside Bots mode; the harness chat stays saved for the way back. */
  function openBotChat(id: string) {
    setShowBotChat(true);
    selectSession(id);
  }

  function backToBots() {
    setShowBotChat(false);
  }

  function openAnySession(sid: string) {
    setBotsHubView("none");
    const target = sessions.find((s) => s.id === sid);
    if (target && isBotSession(target)) {
      const bid = target.meta?.botId;
      if (typeof bid === "string") setSelectedBotId(bid);
      openBotChat(sid);
      return;
    }
    setShowBotChat(false);
    setWorkspaceMode("harness");
    selectSession(sid);
  }

  function selectBot(id: string) {
    setSelectedBotId(id);
    setSelectedGroupId(undefined);
    setShowBotChat(false);
    setCreatingBot(false);
    setCreatingGroup(false);
    setBotsHubView("none");
  }

  function openCreateBot() {
    setShowBotChat(false);
    setCreatingGroup(false);
    setSelectedGroupId(undefined);
    setBotsHubView("none");
    setCreatingBot(true);
  }

  function selectGroup(id: string) {
    setSelectedGroupId(id);
    setShowBotChat(false);
    setCreatingBot(false);
    setCreatingGroup(false);
    setBotsHubView("none");
  }

  function openCreateGroup() {
    setShowBotChat(false);
    setCreatingBot(false);
    setBotsHubView("none");
    setCreatingGroup(true);
  }

  async function ensureChiefBot() {
    const chief = await api.ensureChief();
    await refreshBots();
    setSelectedBotId(chief.id);
    setSelectedGroupId(undefined);
    setCreatingBot(false);
    setCreatingGroup(false);
  }

  async function ensureDotBot() {
    await api.ensureDot();
    await refreshBots();
  }

  async function createBotGroup(input: {
    name?: string; members: string[]; adminId?: string; notice?: string; mode: BotGroupReplyMode; cwd?: string;
  }) {
    const created = await api.createBotGroup(input);
    setBotGroups((prev) => [...prev, created]);
    setSelectedGroupId(created.id);
    setCreatingGroup(false);
    void refreshSessions();
  }

  async function patchBotGroup(
    groupId: string,
    patch: {
      name?: string; notice?: string | null; mode?: BotGroupReplyMode;
      members?: string[]; adminId?: string | null; cwd?: string | null;
    },
  ) {
    const updated = await api.patchBotGroup(groupId, patch);
    setBotGroups((prev) => prev.map((g) => (g.id === updated.id ? updated : g)));
    return updated;
  }

  async function removeBotGroup(groupId: string) {
    await api.deleteBotGroup(groupId);
    setBotGroups((prev) => prev.filter((g) => g.id !== groupId));
    setSelectedGroupId(undefined);
  }

  async function createBotProfile(profile: NewBotProfile) {
    const bot = await api.createBot(profile);
    setBots((previous) => [...(previous ?? []), bot]);
    setSelectedBotId(bot.id);
    setSelectedGroupId(undefined);
    setCreatingBot(false);
  }

  async function saveBotNotes(id: string, notes: string) {
    await patchBotProfile(id, { notes: notes || null });
  }

  async function patchBotProfile(
    id: string,
    patch: {
      name?: string; role?: string; model?: string | null; providerId?: string | null; effort?: string | null;
      cwd?: string | null; capabilities?: import("./types").BotCapability[]; isolated?: boolean; isChief?: boolean;
      notes?: string | null;
      proactive?: { enabled?: boolean; intervalMinutes?: import("./types").BotProactiveInterval; focus?: string | null };
      routing?: import("./types").BotRoutingConfig | null;
      appearance?: import("@chorux/core").BotAppearance;
    },
  ) {
    const updated = await api.patchBot(id, patch);
    setBots((previous) => previous?.map((bot) => bot.id === id ? updated : bot) ?? previous);
    void refreshSessions();
  }

  async function removeBotProfile(id: string) {
    await api.deleteBot(id);
    setBots((previous) => previous?.filter((bot) => bot.id !== id) ?? previous);
    setSelectedBotId((cur) => (cur === id ? undefined : cur));
    void refreshBots();
    void refreshSessions();
  }

  const botRosterProps = {
    bots,
    groups: botGroups,
    activeId: (creatingBot || creatingGroup || selectedGroupId || botsHubView !== "none") ? undefined : selectedBot?.id,
    activeGroupId: (creatingGroup || botsHubView !== "none") ? undefined : selectedGroupId,
    sessions,
    activeBrowsers: botBrowsers,
    routineCountsByBot: botRoutineCounts,
    loadError: botLoadError,
    defaultModel: config?.model,
    onSelect: selectBot,
    onCreate: openCreateBot,
    onRemove: removeBotProfile,
    onSelectGroup: selectGroup,
    onCreateGroup: openCreateGroup,
    onEnsureChief: ensureChiefBot,
    onRetry: () => void refreshBots(),
    hubView: botsHubView,
    chiefCount: chiefNeedsYouCount,
    onSelectHubView: (view: Exclude<BotsHubView, "none">) => {
      setShowBotChat(false);
      setCreatingBot(false);
      setCreatingGroup(false);
      setBotsHubView(view);
    },
    automationsActive: botsHubView === "routines",
    automationsCount: botAutomationsCount,
    onOpenAutomations: () => {
      setShowBotChat(false);
      setCreatingBot(false);
      setCreatingGroup(false);
      setBotsHubView("routines");
    },
  };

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
      if (activeId === id) setActiveId(remaining.find((s) => isBotSession(s) === (workspaceMode === "bots"))?.id);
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
    const draft: NewChatDraft = {
      key: crypto.randomUUID(),
      cwd: cwd ?? stats?.lastProject ?? config?.defaultCwd,
      title,
    };
    chatViews.forget(newChatRef.current.key);
    newChatRef.current = draft;
    setNewChat(draft);
    setDraftSession(undefined);
    setSessionImportOpen(false);
    setJumpTarget(undefined);
    setAttentionSession(undefined);
    setEffort("auto");
    setArmedUltracode(undefined);
    readySession.current = undefined;
    activeIdRef.current = undefined;
    setActiveId(undefined);
  }

  async function composerSessionId(): Promise<string> {
    if (activeId) return activeId;
    const draft = newChat;
    draft.backing ??= api.createSession({ cwd: draft.cwd ?? stats?.lastProject ?? config?.defaultCwd, title: draft.title, mode: "build", draft: true })
      .catch((error) => {
        draft.backing = undefined;
        throw error;
      });
    const session = await draft.backing;
    return session.id;
  }

  async function patchDraft(patch: Parameters<typeof api.patchSession>[1]) {
    const id = await composerSessionId();
    const updated = await api.patchSession(id, patch);
    if (newChatRef.current === newChat && !activeIdRef.current) setDraftSession(updated);
  }

  async function changePermissions(mode: PermissionMode) {
    if (!activeId) {
      try { await patchDraft({ permissions: mode }); }
      catch (err) { toast(err instanceof Error ? err.message : String(err), "error"); }
      return;
    }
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
    try {
      if (!activeId) {
        await patchDraft(patch);
        return;
      }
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
      const targetId = connection?.id ?? config?.defaultProviderId;
      if (isChatGpt && connection) {
        await api.chatGptModels(connection.id);
      } else if (targetId) {
        const res = await api.refreshProviderModels(targetId);
        toast(`Updated ${res.models.length} models`, "success");
      }
      await refreshConfig();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function newSessionInFolder(cwd: string) {
    await createSession(cwd);
  }

  function openSessionImport() {
    setSettingsOpen(false);
    setCreatingBot(false);
    setShowBotChat(false);
    setSessionImportOpen(true);
  }

  function openImportedSession(session: Session, importedMessages: number) {
    setSessions((previous) => [session, ...previous.filter((item) => item.id !== session.id)]);
    setHarnessId(undefined);
    setShowBotChat(false);
    setCreatingBot(false);
    setWorkspaceMode("harness");
    selectSession(session.id);
    void loadStats();
    toast(`${importedMessages} message${importedMessages === 1 ? "" : "s"} imported`, "success");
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

  const backgroundRequest = useRef(0);

  async function refreshBackground() {
    const id = activeIdRef.current;
    if (!id) return;
    const request = ++backgroundRequest.current;
    try {
      const { tasks } = await api.backgroundTasks(id);
      if (request === backgroundRequest.current && activeIdRef.current === id) setBackground(tasks);
    } catch { /* the session snapshot will reconcile the list */ }
  }

  async function restartBackground(command: string) {
    const id = activeIdRef.current;
    if (!id) return;
    try {
      await api.backgroundStart(id, command);
      if (activeIdRef.current === id) await refreshBackground();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }

  function showPreview(tab: CanvasPreviewTab) {
    setPreviews((previous) => openPreviewTab(previous, tab));
    setRightTab("preview");
    setSplitTabs((previous) => previous.filter((pane) => pane !== "preview"));
    setRightOpen(true);
  }

  function closeCanvasPreviewTab(tabId: string) {
    setPreviews((previous) => {
      const next = closePreviewTab(previous, tabId);
      if (next.tabs.length === 0 && rightTab === "preview") setRightTab("files");
      return next;
    });
  }

  function navigatePreviewTab(tabId: string, url: string) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return; }
    if (!["http:", "https:"].includes(parsed.protocol)) return;
    setPreviews((previous) => ({
      ...previous,
      tabs: previous.tabs.map((item) => item.id === tabId && item.kind === "site"
        ? { ...item, url: parsed.href, live: false }
        : item),
    }));
  }

  function showWebsite(url: string, live?: boolean) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return; }
    if (!["http:", "https:"].includes(parsed.protocol)) return;
    showPreview(websiteTab(parsed.href, live));
  }

  function openFileInCanvas(path: string, mediaType?: string) {
    const remote = /^https?:\/\//i.test(path);
    if (/^file:\/\//i.test(path)) {
      try {
        const file = new URL(path);
        if (file.hostname && file.hostname !== "localhost") return;
        path = decodeURIComponent(file.pathname);
      } catch { return; }
    }
    showPreview({ id: `file:${path}`, kind: "file", path, remote, mediaType });
  }

  const openLinkInCanvas = useCallback((href: string) => {
    const cleaned = href.trim();
    if (/^https?:\/\//i.test(cleaned)) {
      let url: URL;
      try { url = new URL(cleaned); } catch { return; }
      const rawHost = /^(raw\.githubusercontent\.com|gist\.githubusercontent\.com)$/.test(url.hostname);
      if (remoteMediaType(url.pathname) || /\.(docx|xlsx)$/i.test(url.pathname) || rawHost || (url.hostname === "github.com" && /\.(md|markdown|txt|log)$/i.test(url.pathname))) {
        openFileInCanvas(url.href);
      } else showWebsite(url.href);
      return;
    }
    if (/^(localhost|127\.0\.0\.1):\d+(?:[/?#]|$)/i.test(cleaned)) { showWebsite(`http://${cleaned}`); return; }
    if (/^file:\/\//i.test(cleaned)) {
      try {
        const file = new URL(cleaned);
        if (!file.hostname || file.hostname === "localhost") openFileInCanvas(decodeURIComponent(file.pathname));
      } catch { /* invalid file URL */ }
      return;
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(cleaned) && cleaned) {
      try { openFileInCanvas(decodeURIComponent(cleaned)); } catch { openFileInCanvas(cleaned); }
    }
  }, []);

  const readBackgroundLog = useCallback((taskId: string) => {
    const id = activeIdRef.current;
    return id ? api.backgroundLog(id, taskId).then((result) => result.log) : Promise.resolve("");
  }, []);

  async function stopBackgroundTask(taskId: string) {
    const id = activeIdRef.current;
    if (!id) return;
    try {
      await api.backgroundStop(id, taskId);
      if (activeIdRef.current === id) await refreshBackground();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  }

  function toggleBackgroundInChat() {
    const hidden = !backgroundHidden;
    setBackgroundHidden(hidden);
    try { localStorage.setItem("chorux:background:hidden", hidden ? "1" : "0"); } catch { /* optional persistence */ }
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

  async function reactToMessage(messageId: string, reaction: string) {
    if (!activeId) return;
    const prevMessages = messages;
    const { applyOptimisticReaction } = await import("./Chat");
    setMessages((cur) => applyOptimisticReaction(cur, messageId, reaction));
    try {
      await api.reactMessage(activeId, messageId, reaction);
    } catch (err) {
      if (activeIdRef.current === activeId) {
        setMessages(prevMessages);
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
    setConfirmDeleteId(id);
  }

  async function confirmDeleteSession(id: string) {
    setConfirmDeleteId(null);
    try {
      await api.deleteSession(id);
      const remaining = sessions.filter((s) => s.id !== id);
      chatCache.current.delete(id);
      chatViews.forget(id);
      loadedQueuesRef.current.delete(id);
      if (rememberedChat() === id) rememberChat(undefined);
      canvasViews.current.delete(id);
      setMessageQueue((previous) => previous.filter((item) => item.sessionId !== id));
      setSessions(remaining);
      void loadStats();
      if (activeId === id) setActiveId(remaining.find((s) => isBotSession(s) === (workspaceMode === "bots"))?.id);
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

  async function decideApprovalRich(
    request: ApprovalRequest,
    decision: "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) {
    if (!activeId) return;
    setApproval(null);
    try {
      await api.approve(activeId, request.requestId, decision, opts);
      if (decision === "session") toast(`Allowed for session${opts?.pattern ? `: ${opts.pattern}` : ""}`, "info");
      else if (decision === "always") toast(opts?.trustPath ? `Trusted folder: ${opts.trustPath}` : `Saved rule: ${opts?.pattern ?? request.title}`, "success");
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
    setRewindTarget(checkpoint);
    setRewindOpen(true);
  }

  async function executeRewind(checkpointId: string, scope: "both" | "code" | "chat") {
    if (!activeId) return;
    setRewindBusy(true);
    try {
      const res = await api.rewind(activeId, { checkpointId, scope });
      setRewindOpen(false);
      setDiffToken((n) => n + 1);
      refreshTranscript.current();
      void refreshDetail();
      toast(res.result || "Rewind complete", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRewindBusy(false);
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
  const untitledSession = !selectedSession || ["Welcome to Chorux", "New session", "New chat", "Новый разговор", "New conversation", "Новый чат"].includes(selectedSession.title);
  const composerWorkspace = activeId ? selectedSession?.cwd : newChat.cwd ?? stats?.lastProject ?? config?.defaultCwd;
  const projectName = composerWorkspace ? baseName(composerWorkspace) : "Chorux";
  const sessionTitle = untitledSession ? "New session" : selectedSession.title;
  const isSubagent = Boolean(detail?.session.meta?.hidden);
  const relatedAgents = new Map(related.map((child) => [child.id, child]));
  if (swarm) {
    for (const worker of swarm.workers) {
      if (worker.sessionId && !relatedAgents.has(worker.sessionId)) {
        relatedAgents.set(worker.sessionId, {
          id: worker.sessionId, title: worker.label, role: worker.role, hidden: true,
          updatedAt: worker.endedAt ?? worker.startedAt ?? swarm.startedAt,
        });
      }
    }
  }
  const queued = messageQueue.filter((m) => m.sessionId === activeId);
  const pinnedChapters = detail?.pinned ?? [];
  const showStarters = !loadingSession && !running && !messages.length && !isSubagent;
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
    setSessionImportOpen(false);
    setSettingsSection(section);
    setSettingsOpen(true);
  }

  const recentFiles = useMemo(() => {
    const seen = new Set<string>();
    const add = (p?: unknown) => {
      if (typeof p !== "string") return;
      const trimmed = p.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
    };
    for (const f of work?.files ?? []) add(f);
    for (let i = messages.length - 1; i >= 0 && seen.size < 12; i--) {
      for (const p of [...messages[i].parts].reverse()) {
        if (p.type !== "tool_call" || !p.input || typeof p.input !== "object") continue;
        const input = p.input as { file_path?: unknown; notebook_path?: unknown; path?: unknown };
        add(input.file_path ?? input.notebook_path ?? input.path);
      }
    }
    return [...seen];
  }, [work, messages]);

  /** Whether a canvas section has anything to show right now. */
  function tabHasContent(tab: RightTab): boolean {
    switch (tab) {
      case "home": return true;
      case "run": return Boolean(work || summary);
      case "preview": return previews.tabs.length > 0;
      case "browser": return Boolean(activeId);
      case "files": return Boolean(activeId);
      case "terminal": return Boolean(activeId);
      case "swarm": return Boolean(swarm);
      case "agents": return relatedAgents.size > 0;
      case "diff":
      case "background":
      case "overview": return true;
    }
  }

  /**
   * A tab with nothing in it must never open: the canvas would be a blank room.
   * Fall back to the launcher/home when nothing else is active.
   */
  function informativeTab(tab: RightTab): RightTab {
    if (tab === "overview") return "home";
    if (tabHasContent(tab)) return tab;
    const fallback: RightTab[] = ["home", "run", "diff", "background", "agents", "swarm", "preview"];
    return fallback.find((candidate) => tabHasContent(candidate)) ?? "home";
  }

  function selectTab(tab: RightTab) {
    setRightTab(tab);
    setRightOpen(true);
  }

  function renderCanvasHome(): ReactNode {
    return (
      <CanvasHome
        sessionId={activeId}
        cwd={detail?.session.cwd}
        background={background}
        recentFiles={recentFiles}
        skills={activeExtensions?.skills}
        commands={activeExtensions?.commands}
        hasRun={Boolean(work || summary)}
        hasSwarm={Boolean(swarm)}
        hasAgents={relatedAgents.size > 0}
        canSplit={splitCandidates.length > 0 && splitTabs.length < 2}
        onOpenUrl={(url) => openLinkInCanvas(url)}
        onOpenFile={(path) => openFileInCanvas(path)}
        onOpenReview={() => selectTab("diff")}
        onOpenBackground={() => { void refreshBackground(); selectTab("background"); }}
        onOpenRun={() => inspectRun()}
        onOpenSwarm={() => selectTab("swarm")}
        onOpenAgents={() => selectTab("agents")}
        onStartCommand={restartBackground}
        onAskSideQuestion={activeId ? async (question) => {
          await send({ text: `/advisor ${question}`, attachments: [], effort });
        } : undefined}
        onOpenPlugins={() => openSettings("plugins")}
        onOpenSettings={() => openSettings("general")}
        onAddSplit={() => {
          const next = splitCandidates[0];
          if (next) setSplitTabs((prev) => [...prev, next].slice(0, 2));
        }}
      />
    );
  }

  /** The content of one canvas section, or null when it has nothing. */
  function renderTabBody(tab: RightTab): ReactNode {
    switch (tab) {
      case "home":
      case "overview":
        return renderCanvasHome();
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
        if (!previews.tabs.length) return null;
        return <PreviewWorkspace key={activeId} state={previews} hideTabBar onOpen={openLinkInCanvas}
          onActivate={(id) => setPreviews((previous) => ({ ...previous, activeId: id }))}
          onClose={closeCanvasPreviewTab}
          render={(tab, selected) => tab.kind === "file"
            ? <Suspense fallback={<p className="canvas-empty">Loading preview…</p>}>
              <CanvasFile tab={tab} sessionId={activeId} onLink={openLinkInCanvas} />
            </Suspense>
            : <Preview
              url={tab.url}
              active={selected}
              previewOrigin={config?.previewOrigin}
              reloadToken={tab.live ? previewNonce : undefined}
              entries={previewConsoles[tab.url] ?? []}
              onConsole={(level, text) => addConsole(level, text, selected && tab.live, tab.url)}
              onClear={() => setPreviewConsoles((previous) => ({ ...previous, [tab.url]: [] }))}
              onInspect={setInspectContext}
              onSendErrors={() => void sendPreviewErrors()}
              onNavigate={(nextUrl) => navigatePreviewTab(tab.id, nextUrl)}
              onSendToChat={(snap: PreviewSnapPayload) => {
                if (!activeId) return;
                void send({ text: snap.summary, attachments: [], effort: composerEffort });
              }}
              onOpenInBrowser={(targetUrl) => {
                if (!activeId) return;
                setRightTab("browser");
                setRightOpen(true);
                void api.openBrowser(activeId, targetUrl)
                  .then((res) => setBrowserState(res.state))
                  .catch((err) => toast(err instanceof Error ? err.message : String(err), "error"));
              }}
            />} />;
      case "browser":
        return (
          <LiveBrowserPanel
            key={activeId}
            sessionId={activeId}
            state={browserState}
            running={running}
            onStateChange={setBrowserState}
            onContinueInChat={() => {
              if (!activeId || running) return;
              void send({
                text: browserState?.url
                  ? `I signed in / updated the page (${browserState.url}) in the built-in browser — inspect the current tab and continue.`
                  : "I'm ready in the built-in browser — inspect the current tab and continue.",
                attachments: [],
                effort: composerEffort,
              });
            }}
            onSnapToChat={(screenshotPath, snapUrl) => {
              if (!activeId) return;
              const name = baseName(screenshotPath);
              void send({
                text: snapUrl ? `Current browser view (${snapUrl}):` : "Current browser view:",
                attachments: [{ id: `snap-${Date.now()}`, kind: "image", name, path: screenshotPath }],
                effort: composerEffort,
              });
            }}
          />
        );
      case "files":
        return (
          <FilesPanel
            key={activeId}
            sessionId={activeId}
            cwd={detail?.session.cwd}
            onSelectFile={(path) => openFileInCanvas(path)}
          />
        );
      case "terminal":
        return <TerminalPanel key={activeId} sessionId={activeId} cwd={detail?.session.cwd} />;
      case "swarm":
        return swarm
          ? <Swarm run={swarm} sessionId={activeId} onChanged={() => void refreshDetail()}
              onOpenWorker={selectSession} onClose={() => setRightOpen(false)} />
          : null;
      case "agents":
        return relatedAgents.size ? (
          <div className="bg-panel">
            {[...relatedAgents.values()].map((child) => (
              <button key={child.id} className="bg-panel-row canvas-agent-row" onClick={() => selectSession(child.id)} title={child.title}>
                <span className="canvas-agent-name">{child.title.replace(/^worker:\s*/i, "") || child.role}</span>
                <span className="canvas-agent-meta">{child.role} · {timeAgo(child.updatedAt)}</span>
              </button>
            ))}
          </div>
        ) : null;
      case "background":
        return <BackgroundPanel key={activeId} tasks={background} hiddenInChat={backgroundHidden}
          onToggleChat={toggleBackgroundInChat} onLog={readBackgroundLog}
          onStop={stopBackgroundTask} onRestart={restartBackground} />;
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
    }
  }

  const effectiveTab: RightTab = tabHasContent(rightTab) ? rightTab : "home";
  const activePreviewTabId = previews.activeId ?? previews.tabs[0]?.id;
  const canvasStripKey = effectiveTab === "preview" && activePreviewTabId ? `preview:${activePreviewTabId}` : effectiveTab;
  const canvasPill = useSlidingPill<HTMLElement>(rightOpen ? canvasStripKey : undefined);
  const splitCandidates = CANVAS_TABS.filter((tab) => tab !== "home" && tabHasContent(tab) && tab !== effectiveTab && !splitTabs.includes(tab));

  function openCanvas(tab: RightTab) {
    setSettingsOpen(false);
    setRightTab(informativeTab(tab));
    setRightOpen(true);
  }

  function stopActiveRun() {
    if (goal && (goal.state === "pursuing" || goal.state === "paused")) void goalAction("stop");
    else if (activeId) void api.abort(activeId).catch((error) => toast(String(error), "error"));
  }

  const dotBot = bots?.find((bot) => bot.isDot);
  uiNavigateRef.current = (ev) => {
    if (ev.workspaceMode) changeWorkspaceMode(ev.workspaceMode);
    if (ev.sessionId) {
      void refreshSessions().then(() => openAnySession(ev.sessionId!));
    }
    if (ev.botId) {
      if (dotBot?.id === ev.botId) {
        changeWorkspaceMode("dot");
      } else {
        changeWorkspaceMode("bots");
        selectBot(ev.botId);
      }
    }
    if (ev.panel === "browser" || ev.panel === "files" || ev.panel === "terminal" || ev.panel === "diff") {
      setRightTab(ev.panel);
      setRightOpen(true);
    } else if (ev.panel === "none") {
      setRightOpen(false);
    } else if (ev.panel === "tasks") {
      setBotsHubView("board");
      changeWorkspaceMode("bots");
    } else if (ev.panel === "usage") {
      setBotsHubView("usage");
      changeWorkspaceMode("bots");
    } else if (ev.panel === "settings") {
      openSettings("general");
    }
  };
  useEffect(() => {
    if (workspaceMode === "dot" && bots && !dotBot) {
      void ensureDotBot().catch(() => undefined);
    }
  }, [workspaceMode, bots, dotBot]);
  const workspaceSessions = sessions.filter((session) => isBotSession(session) === (workspaceMode === "bots" || workspaceMode === "dot"));

  const paletteActions: PaletteAction[] = searchOpen ? [
    { id: "quick-setup", title: "Quick provider setup", description: "Connect Gemini, OpenCode, ChatGPT or another model", kind: "action" as const, run: () => {
      setSettingsOpen(false); setWelcomeOpen(true);
    } },
    { id: "switch-dot", title: "Switch to Dot", description: "Open single personal orchestrator chat", kind: "action" as const, run: () => {
      setSettingsOpen(false); changeWorkspaceMode("dot");
    } },
    { id: "switch-bots", title: "Switch to Bots", description: "Open full bot crew & boards", kind: "action" as const, run: () => {
      setSettingsOpen(false); changeWorkspaceMode("bots");
    } },
    ...(workspaceMode === "bots" || workspaceMode === "dot"
      ? [
          { id: "new-bot", title: "New chat", description: "Create a new bot", kind: "action" as const, run: () => {
            setSettingsOpen(false); openCreateBot();
          } },
          { id: "new-group", title: "New group chat", description: "Start a multi-bot group chat", kind: "action" as const, run: () => {
            setSettingsOpen(false); openCreateGroup();
          } },
          ...(bots ?? []).map((b): PaletteAction => ({
            id: `bot-${b.id}`, title: b.name, description: b.role, kind: "action",
            run: () => { setSettingsOpen(false); selectBot(b.id); },
          })),
          ...botGroups.map((g): PaletteAction => ({
            id: `group-${g.id}`, title: g.name, description: `Group · ${g.members.length} bots`, kind: "action",
            run: () => { setSettingsOpen(false); selectGroup(g.id); },
          })),
          ...NAV_ITEMS.map((item): PaletteAction => ({
            id: "settings-" + item.id, title: item.label, description: "Settings", kind: "action", run: () => openSettings(item.id),
          })),
        ]
      : [
          { id: "new", title: "New chat", description: "Start a new session", kind: "action" as const, run: () => {
            setSettingsOpen(false); void createSession();
          } },
          { id: "session-import", title: "Import a conversation",
            description: "Continue a Codex, Claude Code or OpenCode chat", kind: "action" as const, run: openSessionImport },
          ...(activeId ? [{ id: "skill-studio", title: "Save session as Skill",
            description: "Package this chat workflow into .chorux/skills", kind: "action" as const, run: () => {
              setSearchOpen(false); setSettingsOpen(false); setSkillStudioOpen(true);
            } }] : []),
          { id: "preview", title: "Open Canvas", description: "Launcher & preview", kind: "action" as const, run: () => openCanvas("home") },
          { id: "diff", title: "Open changes", description: "Canvas diff", kind: "action" as const, run: () => openCanvas("diff") },
          ...(running ? [{ id: "stop", title: "Stop agent", description: "Stop the active run", kind: "action" as const, run: stopActiveRun }] : []),
          ...(work && !running && !workCompleted(work.state) ? [{ id: "resume", title: "Resume work", description: "Continue the saved plan",
            kind: "action" as const, run: () => { setSettingsOpen(false); void resumeWork(); } }] : []),
          ...[...new Map([...workspaceSessions].sort((a, b) => a.updatedAt - b.updatedAt).map((session) => [session.cwd, session])).values()]
            .map((session): PaletteAction => ({
              id: "project-" + session.cwd, title: baseName(session.cwd), description: "Open project", kind: "action" as const,
              run: () => { setSettingsOpen(false); selectSession(session.id); },
            })),
          ...NAV_ITEMS.map((item): PaletteAction => ({
            id: "settings-" + item.id, title: item.label, description: "Settings", kind: "action" as const, run: () => openSettings(item.id),
          })),
          ...(activeId && detail?.session.id === activeId ? (config?.connections ?? []).flatMap((entry) => entry.models.map((model): PaletteAction => ({
            id: entry.id + ":" + model, title: entry.catalog?.find((item) => item.id === model)?.label ?? model,
            description: entry.label, kind: "model" as const,
            run: () => { setSettingsOpen(false); void updateModelChoice({ model, providerId: entry.id }); },
          }))) : []),
        ]),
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
  const loopPaused = summary?.failure?.code === "repeat_blocked";
  const loopRu = loopPaused && /[а-яё]/i.test(work?.objective ?? "");
  const showInlineRunResult = Boolean(
    !running && !loadingSession && !historical && summary && messages.length > 0
    && ((!isCasual && !isRunError) || (isCasual && !isRunError && summary.checks.some((c) => !c.passed))),
  );
  const showWorkProgress = Boolean(!isCasual && !loadingSession && !historical && work && (!isRunError || work.steps.length > 0 || work.evidence.length > 0));
  const transcriptEnd = (
    <>
      {showWorkProgress && work && <WorkProgress work={work} running={running}
        onResume={() => void resumeWork()} onEvidence={(entry) => void showEvidence(entry)} />}
      {!isCasual && !loadingSession && !historical && modelRoutes.length > 0 && <ModelRoutes routes={modelRoutes} />}
      {isRunError && summary && (
        <div className="run-error-recovery" role="alert">
          <div className="run-error-head">
            <AlertTriangle size={14} />
            <div>
              <b>{loopPaused ? (loopRu ? "Пауза из-за повторов" : "Repeated actions paused") : summary.failure ? failureLabel(summary.failure) : "Provider error"}</b>
              <span>
                {loopPaused ? (loopRu ? "Результат не подтверждён. Можно сменить подход или модель." : "Result unverified. Try another approach or switch models.")
                  : summary.failure?.code === "connection_refused" ? "Check the provider endpoint or local proxy."
                  : summary.retryCount > 0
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
              onClick={() => void send({ text: loopPaused
                ? (loopRu ? "Продолжи исходную задачу другим способом. Используй уже полученные результаты, не повторяй прежнюю диагностику. Проверь состояние перед любым повторным внешним действием."
                  : "Continue the original task using a different approach. Reuse existing evidence and avoid the previous diagnostic cycle. Check the actual state before repeating an external action.")
                : "continue", attachments: [], effort: composerEffort })}
            >
              <RotateCw size={12} /> {loopPaused ? (loopRu ? "Сменить подход" : "Try another approach") : "Continue"}
            </button>
            <button
              type="button"
              className="ghost-mini"
              onClick={() => setSelectorSignal((n) => n + 1)}
            >
              <ArrowLeftRight size={12} /> {loopRu ? "Сменить модель" : "Switch provider"}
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
        <div className={classNames("inline-notice", `is-${notice.kind}`)} role="status" key={notice.id}>
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)} title="Dismiss"><X size={11} /></button>
        </div>
      )}
      {isSubagent && (
        <div className="subagent-banner">
          <Bot size={14} />
          <span>This is a subagent session. It has its own context window and runs under a parent chat.</span>
          {parentSessionId && <button onClick={() => selectSession(parentSessionId)}>Open parent</button>}
        </div>
      )}
    </>
  );
  const chatComposer = isSubagent || workspaceMode === "bots" ? null : (
    <div className={classNames("composer-dock", queued.length > 0 && "has-queue")}>
      {browserState?.open && (!rightOpen || rightTab !== "browser") && (
        <LiveBrowserMiniCard
          sessionId={activeId}
          state={browserState}
          running={running}
          onOpenLive={() => {
            setRightTab("browser");
            setRightOpen(true);
          }}
          onStateChange={setBrowserState}
          onContinue={() => {
            if (!activeId || running) return;
            void send({
              text: browserState?.url
                ? `I finished in the built-in browser (${browserState.url}) — inspect the current tab and continue.`
                : "I'm ready in the built-in browser — inspect the current tab and continue.",
              attachments: [],
              effort: composerEffort,
            });
          }}
        />
      )}
      <QueueTray
        items={queued}
        running={running}
        syncing={syncingSession}
        isCommand={queuedCommand}
        onSendNow={(id) => void sendQueued(id)}
        onRemove={(id) => { if (activeId) updateSessionQueue(activeId, (cur) => cur.filter((x) => x.id !== id)); }}
        onReorder={reorderQueued}
        onStep={stepQueued}
      />
      <Composer
        key={activeId ?? newChat.key}
        chatViews={chatViews}
        disabled={Boolean(activeId && syncingSession)}
        sessionId={activeId}
        draftKey={newChat.key}
        resolveSessionId={composerSessionId}
        agentName={prefs.agentName}
        running={running}
        effort={composerEffort}
        commands={activeExtensions?.commands ?? config?.commands.filter((command) => !command.pluginId) ?? []}
        skills={activeExtensions?.skills ?? []}
        onExtensionsRequested={refreshExtensions}
        workspace={composerWorkspace}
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
          selected: composerSession?.meta?.chatGptReasoning as ChatGptReasoning | undefined,
        } : undefined}
        onModelReasoning={(level) => {
          setArmedUltracode(undefined);
          if ((composerSession?.meta?.chatGptReasoning ?? null) !== level) {
            void updateModelChoice({ chatGptReasoning: level });
          }
        }}
        permissions={(composerSession?.meta?.permissions as PermissionMode | undefined) ?? "auto"}
        onPermissions={(mode) => void changePermissions(mode)}
        providerLabel={connection?.label ?? (connectionId ? "Connection unavailable" : config?.providerLabel)}
        maxWorkers={config?.maxConcurrent}
        onNewSessionInFolder={newSessionInFolder}
        onOpenSessionImport={openSessionImport}
        onModel={(model) => void updateModelChoice({ model, ...(connection ? { providerId: connection.id } : {}) })}
        onRefreshModels={refreshModels}
        onEffort={(next) => {
          setArmedUltracode(next === "ultracode" ? activeId ?? newChat.key : undefined);
          if (activeId && next !== "ultracode" && detail?.session.meta?.ultracodeArmed) {
            void api.patchSession(activeId, { meta: { ultracodeArmed: false } }).catch(() => undefined);
          }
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
      {searchOpen && <ChatSearch sessions={workspaceSessions} actions={paletteActions} workspace={workspaceMode === "harness" ? "harness" : "bots"}
        activeId={workspaceMode === "bots" && !showBotChat ? undefined : activeId}
        onFile={(path) => { setSettingsOpen(false); void openFileInCanvas(path); }}
        onClose={() => setSearchOpen(false)} onSelect={(id, messageId) => {
        setSearchOpen(false);
        setSettingsOpen(false);
        if (workspaceMode === "bots") {
          const botId = sessions.find((session) => session.id === id)?.meta.botId;
          if (typeof botId === "string") setSelectedBotId(botId);
          setCreatingBot(false);
          openBotChat(id);
        } else selectSession(id);
        if (messageId) setJumpTarget({ sessionId: id, messageId });
        else if (sessions.find((session) => session.id === id)?.status === "attention") setAttentionSession(id);
      }} />}
      {welcomeOpen && (
        <WelcomeSetupModal
          hasOpenCodeAuth={config?.hasOpenCodeAuth}
          onClose={() => setWelcomeOpen(false)}
          onConnected={async () => {
            await refreshConfig();
            await loadStats();
          }}
          onOpenSettings={() => openSettings("providers")}
          onToast={toast}
        />
      )}
      {settingsOpen ? (
        <Settings key={settingsSection}
          workspaceMode={workspaceMode === "harness" ? "harness" : "bots"}
          initialSection={settingsSection}
          bots={bots ?? []}
          onOpenSession={(sid) => {
            setSettingsOpen(false);
            selectSession(sid);
          }}
          prefs={prefs}
          onPrefs={(patch) => setPrefs((prev) => ({ ...prev, ...patch }))}
          onSessionsChanged={() => void refreshSessions()}
          onClose={() => setSettingsOpen(false)}
          onToast={toast}
          defaultCwd={detail?.session.cwd ?? stats?.lastProject ?? config?.defaultCwd}
          activeId={activeId}
          extensions={activeExtensions}
          onConfigChanged={() => { void refreshConfig(); void refreshExtensions(); }}
          onOpenWelcome={() => { setSettingsOpen(false); setWelcomeOpen(true); }}
          onOpenSkillStudio={activeId ? () => setSkillStudioOpen(true) : undefined}
          onOpenInAppBrowserLogin={activeId ? async (connector) => {
            try {
              const sid = workspaceMode === "bots" && selectedBot?.sessionId ? selectedBot.sessionId : activeId;
              if (!sid) return false;
              const res = await api.openBrowser(sid, connector.loginUrl || "https://about:blank", {
                connector: connector.id,
                label: connector.id,
                attentionReason: `Sign in to ${connector.label} here, then save in Accounts.`,
              });
              setSettingsOpen(false);
              if (workspaceMode === "bots" && selectedBot?.sessionId === sid) {
                openBotChat(sid);
              } else {
                setWorkspaceMode("harness");
                selectSession(sid);
              }
              setBrowserState(res.state);
              setRightTab("browser");
              setRightOpen(true);
              return true;
            } catch (err) {
              toast(err instanceof Error ? err.message : "Could not open built-in browser.", "error");
              return false;
            }
          } : undefined}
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
        {(sidebarOpen || workspaceMode === "dot") && (
          <div className="workspace-mode-dock">
            <WorkspaceModeSwitcher
              mode={workspaceMode}
              preferredBotMode={preferredBotMode}
              activeJobsCount={activeDotJobsCount}
              onChange={changeWorkspaceMode}
            />
          </div>
        )}
        {sidebarOpen && workspaceMode !== "dot" && (
          <Sidebar
            sessions={workspaceSessions}
            activeId={activeId}
            activeCwd={composerWorkspace}
            config={config}
            stats={stats}
            workspaceMode={workspaceMode === "harness" ? "harness" : "bots"}
            preferredBotMode={preferredBotMode}
            activeDotJobsCount={activeDotJobsCount}
            onModeChange={changeWorkspaceMode}
            botRoster={workspaceMode === "bots" ? <BotsRoster {...botRosterProps} /> : undefined}
            onSelect={selectSession}
            onNewBot={() => {
              setSettingsOpen(false);
              openCreateBot();
            }}
            onNewGroup={() => {
              setSettingsOpen(false);
              openCreateGroup();
            }}
            onCreate={async (cwd, title) => {
              if (workspaceMode === "bots") {
                setHarnessId(undefined);
                setShowBotChat(false);
                setCreatingBot(false);
                setWorkspaceMode("harness");
              }
              await createSession(cwd, title);
            }}
            onDelete={(id) => void deleteSession(id)}
            onRename={renameSession}
            onArchive={archiveSession}
            onUnread={setSessionUnread}
            onOpenSettings={() => openSettings()}
            onOpenSearch={() => setSearchOpen(true)}
            onToggle={() => setSidebarOpen(false)}
            onFork={forkSessionFromMenu}
            worktreeProgress={worktreeProgress}
            updateStatus={updateStatus}
            onInstallUpdate={handleInstallUpdate}
            onCheckUpdates={handleCheckUpdates}
            width={sidebarWidth}
            onChangeWidth={setSidebarWidth}
            onResetWidth={() => setSidebarWidth(252)}
            theme={prefs.theme}
            onToggleTheme={() => setPrefs((prev) => ({
              ...prev,
              theme: prev.theme === "light" ? lastDarkTheme.current : "light",
            }))}
          />
        )}
        {workspaceMode === "dot" && (
          <div className={classNames("bot-workspace-host dot-workspace-host", showBotChat ? "is-hidden" : "morph-enter")} aria-hidden={showBotChat || undefined}>
            {!dotBot ? (
              <div className="bot-empty dot-empty" role="status">
                <p className="bot-loading-hint">Открываю твоего Dot…</p>
              </div>
            ) : (
            <BotsShell
              surface="dot"
              bot={dotBot}
              bots={bots ?? []}
              groups={botGroups}
              sessions={sessions}
              config={config}
              session={dotBot ? sessions.find((session) => session.id === dotBot.sessionId)
                ?? sessions.find((session) => session.meta.kind === "bot" && session.meta.botId === dotBot.id) : undefined}
              creating={false}
              onCreate={createBotProfile}
              onCloseCreate={() => setCreatingBot(false)}
              onSave={saveBotNotes}
              onPatch={patchBotProfile}
              onRemove={removeBotProfile}
              onSelectBot={selectBot}
              onSelectGroup={selectGroup}
              onOpenChat={openBotChat}
              onOpenSettings={() => openSettings("providers")}
              onOpenSettingsSection={(section) => openSettings(section as SettingsSection | undefined)}
              onOpenUsage={() => {
                setBotsHubView("usage");
                changeWorkspaceMode("bots");
              }}
              onSwitchToCrew={(targetBotId) => {
                if (targetBotId) setSelectedBotId(targetBotId);
                setBotsHubView("none");
                changeWorkspaceMode("bots");
              }}
              externalCall={liveCall}
              onRefreshBots={() => void refreshBots()}
              onRunResult={(id, sessionId) => {
                setBots((previous) => previous?.map((bot) => bot.id === id ? { ...bot, sessionId } : bot) ?? previous);
                void refreshSessions();
              }}
            />
            )}
          </div>
        )}
        {workspaceMode === "bots" && (
          <div className={classNames("bot-workspace-host", showBotChat ? "is-hidden" : "morph-enter")} aria-hidden={showBotChat || undefined}>
            {liveCall.callState !== "idle" && (
              <div className="harness-call-dock">
                <DotCallBar
                  botName={dotBot?.name ?? "Chorux"}
                  callState={liveCall.callState}
                  activeProvider={liveCall.activeProvider}
                  selectedVoices={liveCall.selectedVoices}
                  status={liveCall.status}
                  muted={liveCall.muted}
                  backchannelsEnabled={liveCall.backchannelsEnabled}
                  micAvailable={liveCall.micAvailable}
                  elapsedSec={liveCall.elapsedSec}
                  inputLevel={liveCall.inputLevel}
                  outputLevel={liveCall.outputLevel}
                  liveCaption={liveCall.liveCaption}
                  lastToolHint={liveCall.lastToolHint}
                  skydive={liveCall.skydiveState}
                  error={liveCall.error}
                  onToggleMute={liveCall.toggleMute}
                  onToggleBackchannels={liveCall.toggleBackchannels}
                  onToggleSkyDive={liveCall.toggleSkyDive}
                  onStopSkyDive={liveCall.stopSkyDive}
                  onInterrupt={liveCall.interrupt}
                  onHangup={liveCall.endCall}
                  onSwitchProvider={liveCall.switchProvider}
                  onSelectVoice={liveCall.selectVoice}
                  onRefreshStatus={() => void liveCall.refreshStatus()}
                />
              </div>
            )}
            {botsHubView === "board" ? (
              <TasksBoard
                nonce={chiefNonce}
                bots={bots ?? []}
                onShowSidebar={!sidebarOpen ? () => setSidebarOpen(true) : undefined}
                onOpenSession={openAnySession}
                onToast={toast}
              />
            ) : botsHubView === "routines" ? (
              <BotsAutomationsView
                bots={bots ?? []}
                onOpenBot={(id) => {
                  setBotsHubView("none");
                  selectBot(id);
                }}
                onCountChange={setBotAutomationsCount}
              />
            ) : botsHubView === "made" ? (
              <MadeBoard
                onShowSidebar={!sidebarOpen ? () => setSidebarOpen(true) : undefined}
                onOpenSession={openAnySession}
              />
            ) : botsHubView === "usage" ? (
              <UsageBoard
                onShowSidebar={!sidebarOpen ? () => setSidebarOpen(true) : undefined}
                onToast={toast}
              />
            ) : (creatingGroup || selectedGroup) ? (
              <BotGroupRoom
                group={selectedGroup}
                bots={bots ?? []}
                groups={botGroups}
                sessions={sessions}
                creating={creatingGroup}
                onCreate={createBotGroup}
                onCloseCreate={() => setCreatingGroup(false)}
                onPatch={patchBotGroup}
                onDelete={removeBotGroup}
                onGroupUpdated={(updated) => {
                  setBotGroups((prev) => prev.map((g) => (g.id === updated.id ? updated : g)));
                }}
                onSelectBot={selectBot}
                onSelectGroup={selectGroup}
                onShowSidebar={!sidebarOpen ? () => setSidebarOpen(true) : undefined}
                onOpenChat={openBotChat}
                onSessionChange={() => void refreshSessions()}
              />
            ) : (
              <BotsShell
                bot={selectedBot}
                bots={bots ?? []}
                groups={botGroups}
                sessions={sessions}
                config={config}
                session={selectedBot ? sessions.find((session) => session.id === selectedBot.sessionId)
                  ?? sessions.find((session) => session.meta.kind === "bot" && session.meta.botId === selectedBot.id) : undefined}
                compactRoster={<BotsRoster {...botRosterProps} compact />}
                creating={creatingBot}
                onCreate={createBotProfile}
                onCloseCreate={() => setCreatingBot(false)}
                onSave={saveBotNotes}
                onPatch={patchBotProfile}
                onRemove={removeBotProfile}
                onSelectBot={selectBot}
                onSelectGroup={selectGroup}
                onShowSidebar={!sidebarOpen ? () => setSidebarOpen(true) : undefined}
                onOpenChat={openBotChat}
                onOpenSettings={() => openSettings("providers")}
                onRefreshBots={() => void refreshBots()}
                onRunResult={(id, sessionId) => {
                  setBots((previous) => previous?.map((bot) => bot.id === id ? { ...bot, sessionId } : bot) ?? previous);
                  void refreshSessions();
                }}
              />
            )}
          </div>
        )}
        {(workspaceMode === "harness" || showBotChat) && (
          sessionImportOpen && workspaceMode === "harness" && !showBotChat ? (
            <SessionImport
              onBack={() => setSessionImportOpen(false)}
              onImported={openImportedSession}
              defaultWorkspace={detail?.session.cwd ?? stats?.lastProject ?? config?.defaultCwd}
            />
          ) : (
        <main className={classNames("chat-pane", "morph-enter", showStarters && "new-chat")}>
          <>
          <div className="chat-head" title={detail?.session.cwd}>
            {showBotChat ? (
              <button className="icon-btn" aria-label="Back to bots" title="Back to bots" onClick={backToBots}><IconSidebarPane size={16} /></button>
            ) : !sidebarOpen && (
              <button className="icon-btn" title="Show sessions" onClick={() => setSidebarOpen(true)}><IconSidebarPane size={16} /></button>
            )}
            <span className="crumb-project">{projectName}</span>
            <span className="crumb-sep">/</span>
            <span className="crumb-session">{sessionTitle}</span>
            <div className="chat-head-right">
              {running && (
                <AgentStatus
                  inline
                  progress={progress}
                  tools={Object.values(liveTools)}
                  waiting={Boolean(ask || approval)}
                  swarm={swarm?.state === "running"}
                />
              )}
              {((liveUsage?.run.totalTokens ?? 0) > 0 || (detail?.usage && (detail.usage.tokensIn + detail.usage.tokensOut) > 0)) && (
                <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} compact variant="ghost" />
              )}
              {(!connHealth.online || connHealth.reconnecting) && (
                <span className={classNames("conn-pill", !connHealth.online ? "offline" : "reconnecting")} role="status">
                  <span className="conn-dot" aria-hidden="true" />
                  <span>{!connHealth.online ? "Offline" : "Reconnecting…"}</span>
                </span>
              )}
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
                {prefs.transcript === "casual" ? <IconVisibilityEyeOff size={16} /> : <IconVisibilityEye size={16} />}
              </button>
              {!isSubagent && detail?.context && (
                <ContextMeter
                  key={activeId}
                  sessionId={activeId}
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
                  onPruneOutputs={async () => {
                    if (!activeId) return;
                    const res = await api.pruneContext(activeId);
                    toast(`Pruned ${res.pruned} bulky tool outputs`, "success");
                    void refreshDetail();
                  }}
                  onCompact={() => void send({ text: "/compact", attachments: [], effort })}
                />
              )}
              <button
                type="button"
                className={classNames("icon-btn", "harness-call-btn", liveCall.callState !== "idle" && "calling")}
                title={liveCall.callState !== "idle" ? "Завершить голосовой звонок" : "Позвонить Chorux (обсудить ТЗ и Glide)"}
                aria-label={liveCall.callState !== "idle" ? "End voice call" : "Start voice call with Chorux"}
                aria-pressed={liveCall.callState !== "idle"}
                disabled={!activeId}
                onClick={() => {
                  if (liveCall.callState !== "idle") liveCall.endCall();
                  else void liveCall.startCall();
                }}
              >
                <IconVoiceBars size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title="Keyboard shortcuts (⌘/)"
                aria-label="Keyboard shortcuts"
                onClick={() => setShortcutsOpen(true)}
              >
                <IconShortcutsKey size={16} />
              </button>
              <button className={classNames("canvas-btn", rightOpen && "active")} onClick={() => setRightOpen((v) => !v)}>
                <IconCanvasSplit size={15} /> Canvas
              </button>
            </div>
          </div>
          {liveCall.callState !== "idle" && (
            <div className="harness-call-dock">
              <DotCallBar
                botName={detail?.session.title ?? "Chorux"}
                callState={liveCall.callState}
                activeProvider={liveCall.activeProvider}
                selectedVoices={liveCall.selectedVoices}
                status={liveCall.status}
                muted={liveCall.muted}
                backchannelsEnabled={liveCall.backchannelsEnabled}
                micAvailable={liveCall.micAvailable}
                elapsedSec={liveCall.elapsedSec}
                inputLevel={liveCall.inputLevel}
                outputLevel={liveCall.outputLevel}
                liveCaption={liveCall.liveCaption}
                lastToolHint={liveCall.lastToolHint}
                skydive={liveCall.skydiveState}
                error={liveCall.error}
                onToggleMute={liveCall.toggleMute}
                onToggleBackchannels={liveCall.toggleBackchannels}
                onToggleSkyDive={liveCall.toggleSkyDive}
                onStopSkyDive={liveCall.stopSkyDive}
                onInterrupt={liveCall.interrupt}
                onHangup={liveCall.endCall}
                onSwitchProvider={liveCall.switchProvider}
                onSelectVoice={liveCall.selectVoice}
                onRefreshStatus={() => void liveCall.refreshStatus()}
              />
            </div>
          )}
          {chatLoadError && <button className="ghost-mini history-more" onClick={() => refreshTranscript.current()}>Retry loading chat</button>}
          {worktreeProgress && (
            <div className="worktree-live-progress"><GitBranch size={13} /><span>{worktreeProgress.message}</span><em>{worktreeProgress.jobId}</em></div>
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
            deliverables={deliverables}
            checkpoints={checkpoints}
            running={running}
            loading={Boolean(activeId && (loadingSession || detail?.session.id !== activeId))}
            stats={stats}
            ask={ask}
            approval={approval}
            backgroundCount={backgroundHidden ? 0 : runningBackground.length}
            onOpenBackground={() => { void refreshBackground(); selectTab("background"); }}
            onHideBackground={toggleBackgroundInChat}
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
            onOpenWorker={selectSession}
            onAnswer={(request, answers) => void answer(request, answers)}
            onApproval={(request, approved) => void decideApproval(request, approved)}
            onApprovalDecision={(request, decision, opts) => void decideApprovalRich(request, decision, opts)}
            plan={detail?.plan as { title?: string; steps?: Array<{ title?: string; content?: string; status?: "pending" | "in_progress" | "done" | "completed" | "skipped" | "failed" }>; approved?: boolean } | null | undefined}
            btw={btwState}
            onDismissBtw={() => setBtwState(null)}
            onSuggestion={(s) => { if (!syncingSession) void onSuggestion(s).catch(() => undefined); }}
            onRestore={(c) => void restore(c)}
            onOpenFile={openFileInCanvas}
            onOpenLink={openLinkInCanvas}
            onEditUserMessage={(messageId, text) => void editUserMessage(messageId, text)}
            onForkAt={(messageId) => void forkAtMessage(messageId)}
            onPin={(messageId, pinned) => void pinMessage(messageId, pinned)}
            onReact={(messageId, reaction) => void reactToMessage(messageId, reaction)}
            onGenerativeAction={(sub) => send({ text: sub.summaryText, attachments: [], effort: composerEffort })}
            onInspectChecks={() => inspectRun("checks")}
            offlineDemo={workspaceMode === "harness" && (connection?.protocol === "mock" || composerModel === "mock-chorux-1")}
            onConnectModel={() => openSettings("providers")}
            onTryDemo={(text) => void send({ text, attachments: [], effort: "standard" }).catch((error) =>
              toast(error instanceof Error ? error.message : String(error), "error"))}
            onOpenSessionImport={workspaceMode === "harness" ? openSessionImport : undefined}
            onOpenBot={(botId) => {
              changeWorkspaceMode("bots");
              setBotsHubView("none");
              setCreatingBot(false);
              setCreatingGroup(false);
              void refreshBots();
              selectBot(botId);
            }}
            transcriptEnd={transcriptEnd}
            composer={chatComposer}
          />
          </>
        </main>
          )
        )}

        {rightOpen && workspaceMode === "harness" && !sessionImportOpen && (
          <aside
            className="canvas morph-enter"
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
            <header className="canvas-header">
              <nav className="canvas-strip" aria-label="Canvas tabs" ref={canvasPill.containerRef}>
                <button
                  type="button"
                  ref={canvasPill.setItemRef("diff")}
                  className={classNames("canvas-strip-tab", effectiveTab === "diff" && "active")}
                  aria-pressed={effectiveTab === "diff"}
                  onClick={() => selectTab("diff")}
                >
                  <FileDiff size={13} />
                  <span>Review</span>
                </button>

                <button
                  type="button"
                  ref={canvasPill.setItemRef("files")}
                  className={classNames("canvas-strip-tab", effectiveTab === "files" && "active")}
                  aria-pressed={effectiveTab === "files"}
                  onClick={() => selectTab("files")}
                >
                  <FolderTree size={13} />
                  <span>Files</span>
                </button>

                <button
                  type="button"
                  ref={canvasPill.setItemRef("terminal")}
                  className={classNames("canvas-strip-tab", effectiveTab === "terminal" && "active")}
                  aria-pressed={effectiveTab === "terminal"}
                  onClick={() => selectTab("terminal")}
                >
                  <Terminal size={13} />
                  <span>Terminal</span>
                </button>

                <button
                  type="button"
                  ref={canvasPill.setItemRef("browser")}
                  className={classNames("canvas-strip-tab", effectiveTab === "browser" && "active")}
                  aria-pressed={effectiveTab === "browser"}
                  onClick={() => selectTab("browser")}
                  title={browserState?.url ? `Built-in Browser · ${browserState.url}` : "Built-in Live Browser"}
                >
                  <Globe2 size={13} />
                  <span>Browser</span>
                  {browserState?.open && <span className="browser-live-dot" aria-label="Browser active" />}
                </button>

                {previews.tabs.map((tab) => {
                  const title = previewTabTitle(tab);
                  const Icon = previewTabIcon(tab);
                  const selected = effectiveTab === "preview" && tab.id === previews.activeId;
                  return (
                    <div
                      key={tab.id}
                      ref={canvasPill.setItemRef(`preview:${tab.id}`)}
                      className={classNames("canvas-strip-tab", "closable", selected && "active")}
                      title={tab.kind === "site" ? tab.url : tab.path}
                    >
                      <button
                        type="button"
                        className="canvas-strip-tab-main"
                        aria-pressed={selected}
                        onClick={() => {
                          setPreviews((prev) => ({ ...prev, activeId: tab.id }));
                          selectTab("preview");
                        }}
                      >
                        <Icon size={13} />
                        <span>{title}</span>
                      </button>
                      <button
                        type="button"
                        className="canvas-strip-close"
                        title={`Close ${title}`}
                        aria-label={`Close ${title}`}
                        onClick={() => closeCanvasPreviewTab(tab.id)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  );
                })}

                {(background.length > 0 || effectiveTab === "background") && (
                  <button
                    type="button"
                    ref={canvasPill.setItemRef("background")}
                    className={classNames("canvas-strip-tab", effectiveTab === "background" && "active")}
                    aria-pressed={effectiveTab === "background"}
                    onClick={() => { void refreshBackground(); selectTab("background"); }}
                  >
                    <SquareTerminal size={13} />
                    <span>Background</span>
                    {runningBackground.length > 0 && <span className="tab-count">{runningBackground.length}</span>}
                  </button>
                )}

                {(work || summary) && (
                  <button
                    type="button"
                    ref={canvasPill.setItemRef("run")}
                    className={classNames("canvas-strip-tab", effectiveTab === "run" && "active")}
                    aria-pressed={effectiveTab === "run"}
                    onClick={() => inspectRun()}
                  >
                    <Target size={13} />
                    <span>Run</span>
                  </button>
                )}

                {swarm && (
                  <button
                    type="button"
                    ref={canvasPill.setItemRef("swarm")}
                    className={classNames("canvas-strip-tab", effectiveTab === "swarm" && "active")}
                    aria-pressed={effectiveTab === "swarm"}
                    onClick={() => selectTab("swarm")}
                  >
                    <Network size={13} />
                    <span>Swarm</span>
                    <span className="tab-count">{swarm.workers.length}</span>
                  </button>
                )}

                {relatedAgents.size > 0 && (
                  <button
                    type="button"
                    ref={canvasPill.setItemRef("agents")}
                    className={classNames("canvas-strip-tab", effectiveTab === "agents" && "active")}
                    aria-pressed={effectiveTab === "agents"}
                    onClick={() => selectTab("agents")}
                  >
                    <Bot size={13} />
                    <span>Agents</span>
                    <span className="tab-count">{relatedAgents.size}</span>
                    {swarm?.workers.some((worker) => worker.unread) && <span className="agents-unread-dot" title="Worker status needs review" />}
                  </button>
                )}

                <button
                  type="button"
                  ref={canvasPill.setItemRef("home")}
                  className={classNames("canvas-strip-add", effectiveTab === "home" && "active")}
                  title="New Canvas tab"
                  aria-label="New Canvas tab"
                  onClick={() => selectTab("home")}
                >
                  <Plus size={14} />
                </button>
                <span className="sliding-pill-indicator canvas-strip-indicator" style={canvasPill.pillStyle} aria-hidden="true" />
              </nav>

              <div className="canvas-header-actions">
                {splitCandidates.length > 0 && splitTabs.length < 2 && (
                  <div className="canvas-split">
                    <button
                      type="button"
                      className={classNames("icon-btn", splitMenuOpen && "active")}
                      title="Split pane"
                      aria-label="Add split pane"
                      onClick={() => setSplitMenuOpen((v) => !v)}
                    >
                      <Columns2 size={13} />
                    </button>
                    {splitMenuOpen && (
                      <div className="split-menu-pop" role="menu">
                        {splitCandidates.map((tab) => (
                          <button key={tab} role="menuitem" onClick={() => { setSplitTabs((prev) => [...prev, tab].slice(0, 2)); setSplitMenuOpen(false); }}>
                            Split {TAB_TITLES[tab]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title={canvasWidth >= 700 ? "Restore width" : "Expand Canvas"}
                  aria-label={canvasWidth >= 700 ? "Restore width" : "Expand Canvas"}
                  onClick={() => setCanvasWidth((w) => (w >= 700 ? 480 : Math.min(860, Math.round(window.innerWidth * 0.54))))}
                >
                  {canvasWidth >= 700 ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setRightOpen(false)}
                  title="Close canvas"
                  aria-label="Close canvas"
                >
                  <PanelRightClose size={14} />
                </button>
              </div>
            </header>
            <div className={classNames("canvas-body", splitTabs.length > 0 && "split")}>
              <section key={effectiveTab} className="canvas-pane morph-enter" aria-label={TAB_TITLES[effectiveTab]}>
                {splitTabs.length > 0 && effectiveTab !== "home" && <div className="pane-head"><span>{TAB_TITLES[effectiveTab]}</span></div>}
                {renderTabBody(effectiveTab) ?? renderCanvasHome()}
              </section>
              {splitTabs.map((tab) => (
                <section className="canvas-pane" key={tab} aria-label={TAB_TITLES[tab]}>
                  <div className="pane-head">
                    <span>{TAB_TITLES[tab]}</span>
                    <button className="ghost-mini" title="Remove section" onClick={() => setSplitTabs((prev) => prev.filter((x) => x !== tab))}><X size={11} /></button>
                  </div>
                  {renderTabBody(tab) ?? renderCanvasHome()}
                </section>
              ))}
            </div>
          </aside>
        )}
      </div>
      </>
      )}

      {!tabVisible && <div className="hidden-note">Chorux keeps working while this tab is hidden.</div>}
      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <SkillStudioModal
        open={skillStudioOpen}
        sessionId={activeId}
        onClose={() => setSkillStudioOpen(false)}
        onSaved={(name) => {
          void refreshExtensions();
          toast(`Saved skill /${name}`, "success");
        }}
        onToast={toast}
      />
      <RewindModal
        open={rewindOpen}
        checkpoints={checkpoints}
        initialCheckpoint={rewindTarget}
        busy={rewindBusy}
        onClose={() => setRewindOpen(false)}
        onRewind={executeRewind}
      />
      {confirmDeleteId && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Confirm session delete" onClick={() => setConfirmDeleteId(null)}>
          <div className="shortcuts-modal" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <div className="shortcuts-head">
              <span>Delete session?</span>
              <button type="button" className="icon-btn" onClick={() => setConfirmDeleteId(null)}><X size={14} /></button>
            </div>
            <p style={{ margin: "12px 0", fontSize: 12.5, color: "var(--muted)" }}>
              Delete this session and its chat history? Your files on disk remain untouched.
            </p>
            <div className="rewind-footer">
              <button type="button" className="ghost" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
              <button type="button" className="primary" onClick={() => void confirmDeleteSession(confirmDeleteId)}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
