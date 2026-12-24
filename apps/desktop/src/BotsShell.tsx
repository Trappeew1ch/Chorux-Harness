import { availableBotAppearance, BOT_GAZES, BOT_SHAPES, botAppearance, type BotAppearance } from "../../../packages/core/src/bot-identity";
import { stripLeakedToolMarkup } from "../../../packages/core/src/dsml";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { BotFace } from "./BotFace";
import { suggestBotNameOptions, suggestUniqueBotName } from "./bot-names";
import { CustomSelect } from "./CustomSelect";
export { BotFace } from "./BotFace";
import {
  Activity, AppWindow, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BarChart3, BookmarkCheck, BookmarkPlus,
  CalendarClock, Check, ChevronDown, ChevronRight, CircleAlert, Compass, Copy, Crown,
  FileAudio, FileText, Film, FolderOpen, FolderTree, Globe, Globe2, Image, ImageOff, Layers, LayoutGrid, Link2, Loader2,
  Lock, Mic, MicOff, PanelLeft, Paperclip, Phone, Pin, Plus, Radar, RotateCcw, Search,
  Settings2, ShieldCheck, Shuffle, SlidersHorizontal, Sparkles, Terminal, Trash2, Users, Wrench, X,
} from "lucide-react";
import {
  IconActivityPulse, IconArrowSend, IconBrowserGlobe, IconDotMark, IconMadeLayers,
  IconMicClean, IconMicMuted, IconPlusClean, IconRoutinesClock, IconSlidersMinimal,
  IconTasksBoard, IconUsageBars, IconVoiceBars,
} from "./ChoruxIcons";

export type BotsHubView = "none" | "board" | "routines" | "made" | "usage";
import { api, attachmentUrl, fileRawUrl } from "./api";
import { onClientResume, openResilientEventSource, useConnectionHealth } from "./resilience";
import { useVoiceRecorder } from "./useVoiceRecorder";
import { filesFromDataTransfer, type UploadCandidate } from "./attachments";
import {
  BotTopAvatarStrip, BotTurnActivityCard, WorkerTraceInspector, bubbleClusterPos, workToSubagent,
  type BotProgressNote, type BotSubagentEntry, type BotTraceStep, type BubbleClusterPos,
} from "./BotActivityTimeline";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotWatchPanel } from "./BotWatchPanel";
import { BotInspectorResize, BotWorkspacePanel, type BotWorkspaceTab } from "./BotWorkspacePanel";
import { DotActivityDrawer } from "./DotActivityDrawer";
import { CallSummaryCard } from "./CallSummaryCard";
import { STANDALONE_ASSISTANT_KINDS } from "./chat-grouping";
import { DotCallBar } from "./DotCallBar";
import { useDotCall } from "./useDotCall";
import { ConnectorBrandIcon, ProviderBrandIcon } from "./BrandIcons";
import { ApprovalCard as ThreadApprovalCard, AskCard, applyOptimisticReaction, ReactionChips } from "./Chat";
import { ConnectorsPanel } from "./ConnectorsPanel";
import { SocialTabOffer, SocialTabShare, type ImportedTabInfo } from "./SocialTabShare";
import { LiveBrowserMiniCard } from "./LiveBrowserMiniCard";
import { LiveBrowserPanel, type BrowserLiveState } from "./LiveBrowserPanel";
import { LiveUsageBadge } from "./AgentStatus";
import { Markdown } from "./Markdown";
import { AnimatedView, useSlidingPill } from "./MotionPrimitives";
import {
  computeBottomScrollTop,
  isScrollbarPointerDown,
  isUpwardScrollKey,
  readScrollMetrics,
  resolveScrollStick,
  type ScrollMetrics,
} from "./scroll-stick";
import type { AttachmentRef } from "./tool-types";
import type {
  ApprovalRequest, AskRequest, Attachment, Automation, BotApprovalPolicy, BotCapability, BotGroup, BotModelTier,
  BotProactiveInterval, BotProfile, BotRoutingConfig, BotRoutingMode, BotSubSessionSummary, BotTierBinding, BotWatch, BotWorkItem,
  ChatMessage, Checkpoint, Config, Effort, IntegrationRequestMeta, LiveRunUsage, ModelConnection, NewBotProfile, Part, RunProgress,
  Session, SessionDetail, Suggestion, SwarmWorker,
} from "./types";
import { baseName, classNames, copyText, EFFORT_INFO, fitTextareaHeight, smoothScrollBehavior, timeAgo, toolSubject, toolVerb } from "./util";
import { chooseWorkspaceFolder } from "./workspace-folder";

export type BotRunMode = "auto" | "research" | "agent";
type InspectorTab = "browser" | "details" | "activity";
type DetailsTab = "overview" | "memory" | "routines" | "accounts" | "workspace";

export interface BotPatchPayload {
  name?: string;
  role?: string;
  model?: string | null;
  providerId?: string | null;
  effort?: Effort | null;
  cwd?: string | null;
  capabilities?: BotCapability[];
  approvalPolicy?: BotApprovalPolicy | null;
  isolated?: boolean;
  isChief?: boolean;
  notes?: string | null;
  sessionId?: string | null;
  proactive?: { enabled?: boolean; intervalMinutes?: BotProactiveInterval; focus?: string | null };
  routing?: BotRoutingConfig | null;
  appearance?: BotAppearance;
}

const APPROVAL_META: Array<{ id: BotApprovalPolicy; label: string; hint: string }> = [
  { id: "ask_external", label: "Ask before external act", hint: "Confirm emails, outbound messages, edits, or site changes" },
  { id: "auto", label: "Auto Review", hint: "Execute autonomously with cited evidence & boundary checks" },
  { id: "readonly", label: "Read-only", hint: "Inspect sources & prepare drafts only — never modify files or send" },
];

const PROACTIVE_INTERVALS: Array<{ minutes: BotProactiveInterval; label: string }> = [
  { minutes: 15, label: "Every 15m" },
  { minutes: 30, label: "Every 30m" },
  { minutes: 60, label: "Every 1h" },
  { minutes: 180, label: "Every 3h" },
  { minutes: 360, label: "Every 6h" },
  { minutes: 720, label: "Every 12h" },
];

const ONBOARDING_TRIGGERED = new Set<string>();

function formatRosterTime(ts?: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const nowDate = new Date();
  const sameDay = d.toDateString() === nowDate.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(nowDate.getTime() - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function formatThreadTime(ts: number): string {
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  const clock = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? clock : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} · ${clock}`;
}

interface RosterProps {
  bots: BotProfile[] | null;
  groups?: BotGroup[];
  activeId?: string;
  activeGroupId?: string;
  sessions: Session[];
  loadError?: string;
  defaultModel?: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRemove?: (id: string) => Promise<void>;
  onSelectGroup?: (id: string) => void;
  onCreateGroup?: () => void;
  onEnsureChief?: () => Promise<void> | void;
  onRetry: () => void;
  compact?: boolean;
  activeBrowsers?: Record<string, BrowserLiveState>;
  routineCountsByBot?: Record<string, number>;
  hubView?: BotsHubView;
  chiefCount?: number;
  onSelectHubView?: (view: Exclude<BotsHubView, "none">) => void;
  automationsActive?: boolean;
  automationsCount?: number;
  onOpenAutomations?: () => void;
}

interface Props {
  bot?: BotProfile;
  bots: BotProfile[];
  groups?: BotGroup[];
  sessions?: Session[];
  config?: Config | null;
  session?: Session;
  compactRoster?: React.ReactNode;
  creating: boolean;
  onCreate: (profile: NewBotProfile) => Promise<void>;
  onCloseCreate: () => void;
  onSave: (id: string, notes: string) => Promise<void>;
  onPatch?: (id: string, patch: BotPatchPayload) => Promise<BotProfile | void>;
  onRemove: (id: string) => Promise<void>;
  onSelectBot?: (id: string) => void;
  onSelectGroup?: (id: string) => void;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  onOpenSettings?: () => void;
  onOpenSettingsSection?: (section?: string) => void;
  onOpenUsage?: () => void;
  onSwitchToCrew?: (botId?: string) => void;
  onRefreshBots?: () => void;
  onRunResult: (botId: string, sessionId: string) => void;
  surface?: "bots" | "dot";
  modeSwitcher?: React.ReactNode;
  externalCall?: ReturnType<typeof useDotCall>;
}

interface RoleTemplate {
  role: string;
  label: string;
  tagline: string;
  description: string;
  notes: string;
  capabilities: BotCapability[];
  effort: Effort;
  isChief?: boolean;
  appearance: BotAppearance;
  starters: Array<{ title: string; prompt: string; kind?: "routine" }>;
}

const TEMPLATES: RoleTemplate[] = [
  {
    role: "chief",
    label: "Chief",
    tagline: "Team orchestrator",
    description: "Delegates tasks to @teammates, steers multi-step workspace work, and merges findings.",
    notes: "Coordinate specialist bots via @mentions when tasks benefit from parallel verification or execution. Lead with executive takeaways, explicit risks, and actionable next options.",
    capabilities: ["web", "browser", "files", "terminal", "delegate"],
    effort: "high",
    isChief: true,
    appearance: { hue: 218, shape: "diamond", gaze: "focused" },
    starters: [
      { title: "Run cross-bot briefing", prompt: "Audit our highest-priority topic today, pull any helpful perspective from teammates with @mentions, and synthesize a decision brief." },
      { title: "Inspect local workspace", prompt: "Inspect the workspace status, recent changes, and open TODOs, then recommend the next 3 concrete improvements." },
      { title: "Monitor competitor launch", prompt: "Track competitor pricing and changelog updates weekly and brief only when meaningful product shifts happen.", kind: "routine" },
      { title: "Research + verify claim", prompt: "Investigate this topic in depth, cross-check disputed numbers across primary sources, and flag weak claims." },
    ],
  },
  {
    role: "research",
    label: "Research",
    tagline: "Deep web & citations",
    description: "Searches live sources, opens pages, compares primary evidence, and delivers cited briefs.",
    notes: "Synthesize live sources cleanly with inline citations, concrete dates, exact numbers, and competing viewpoints.",
    capabilities: ["web", "browser"],
    effort: "auto",
    appearance: { hue: 214, shape: "round", gaze: "calm" },
    starters: [
      { title: "Compare tools side-by-side", prompt: "Compare the top 4 options in this category across architecture, pricing, limits, and real user trade-offs." },
      { title: "Digest latest docs", prompt: "Summarize recent release notes and breaking changes from the official documentation." },
      { title: "Build reading watchlist", prompt: "Check key ecosystem updates every weekday morning at 09:00 and post a crisp summary only if something changed.", kind: "routine" },
      { title: "Market landscape scan", prompt: "Map emerging open-source alternatives gaining traction right now, with GitHub stars, licenses, and core differentiators." },
    ],
  },
  {
    role: "fact-check",
    label: "Fact check",
    tagline: "Primary-source audit",
    description: "Pressure-tests claims, verifies numbers and timestamps, and spots stale or biased sources.",
    notes: "Challenge assumptions ruthlessly. Trace every statistic and quote to its primary origin and separate verified facts from rumor.",
    capabilities: ["web", "browser"],
    effort: "high",
    appearance: { hue: 158, shape: "square", gaze: "focused" },
    starters: [
      { title: "Audit a product claim", prompt: "Check every benchmark, limitation, and fine-print caveat behind this announcement against independent sources." },
      { title: "Verify timeline & dates", prompt: "Reconstruct the exact chronology of events using primary announcements, commits, and official changelogs." },
      { title: "Find counter-evidence", prompt: "Collect strongest technical criticisms, known outages, and failure modes reported by real users." },
      { title: "Pricing & quota check", prompt: "Verify current pricing tiers, rate limits, and quota rules directly from official docs." },
    ],
  },
  {
    role: "ops",
    label: "Workspace Ops",
    tagline: "Files, builds & shell",
    description: "Reads, edits, writes, tests, and executes commands inside an assigned project folder.",
    notes: "Work directly inside the assigned workspace directory. Read existing patterns first, run targeted checks after edits, and keep reports concise with exact paths and outcomes.",
    capabilities: ["files", "terminal", "web"],
    effort: "high",
    appearance: { hue: 34, shape: "triangle", gaze: "bright" },
    starters: [
      { title: "Audit codebase health", prompt: "Inspect the assigned workspace structure, run health/test checks, and summarize failing areas or tech debt." },
      { title: "Pre-merge review", prompt: "Inspect git status and diff in this repository, identify edge cases or missing tests, and verify typecheck." },
      { title: "Silent CI / log watch", prompt: "Run a zero-token shell precheck hourly and alert in this room only if tests or disk/build health regress.", kind: "routine" },
      { title: "Scaffold or refactor module", prompt: "Propose a minimal clean plan to update the target module, wait for confirmation on big changes, then implement and test." },
    ],
  },
  {
    role: "monitor",
    label: "Monitor",
    tagline: "Zero-token sentinel",
    description: "Watches live URLs, releases, docs, or metrics quietly and triggers LLM analysis only on delta.",
    notes: "Stay signal-focused. Summarize only what actually changed compared to baseline, why it matters, and what action (if any) is recommended.",
    capabilities: ["web", "browser"],
    effort: "standard",
    appearance: { hue: 188, shape: "round", gaze: "side" },
    starters: [
      { title: "Watch a docs / status page", prompt: "https://docs.chorux.dev — monitor this page and brief me whenever new releases or breaking changes appear.", kind: "routine" },
      { title: "Daily morning brief", prompt: "Summarize major AI & developer tool announcements from the past 24 hours in 5 high-signal bullets.", kind: "routine" },
      { title: "Track pricing or quota changes", prompt: "Watch the target pricing page and report exact tier or rate-limit deltas immediately when text changes.", kind: "routine" },
      { title: "One-off baseline scan", prompt: "Fetch and capture a clean structured baseline summary of the page or service I want to track." },
    ],
  },
  {
    role: "custom",
    label: "Blank bot",
    tagline: "Custom setup",
    description: "Start clean with custom instructions, dedicated model choice, workspace binding, and privacy.",
    notes: "",
    capabilities: ["web", "browser", "files"],
    effort: "auto",
    appearance: { hue: 344, shape: "diamond", gaze: "calm" },
    starters: [
      { title: "Define operating persona", prompt: "Help me refine your permanent memory notes, goals, and preferred report format." },
      { title: "Set proactive routine", prompt: "Set up a recurring morning check or web page monitor for my workflow.", kind: "routine" },
      { title: "Analyze attached goal", prompt: "Break down this objective into concrete steps, unknowns, and quick wins." },
      { title: "Delegate or collaborate", prompt: "Show me which teammates you can collaborate with via @mentions." },
    ],
  },
];

const CAPABILITY_META: Array<{
  id: BotCapability;
  label: string;
  short: string;
  description: string;
  icon: typeof Globe;
}> = [
  { id: "web", label: "Web search", short: "Web", description: "Live search & HTTP page extraction", icon: Globe },
  { id: "browser", label: "Built-in browser", short: "Browser", description: "Interactive rendering, JS sites & login sessions", icon: Compass },
  { id: "files", label: "Workspace files", short: "Files", description: "Read, search, edit & write inside bot folder", icon: FolderOpen },
  { id: "terminal", label: "Terminal", short: "Shell", description: "Execute shell scripts, tests & builds in folder", icon: Terminal },
  { id: "delegate", label: "Delegate @team", short: "Team", description: "Hand off sub-tasks to other non-isolated bots", icon: Users },
];

const EFFORT_ORDER: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];

function templateForRole(role?: string): RoleTemplate {
  return TEMPLATES.find((entry) => entry.role === role) ?? TEMPLATES[TEMPLATES.length - 1];
}

function defaultCapsForRole(role?: string): BotCapability[] {
  return [...templateForRole(role).capabilities];
}

export function portraitColor(appearance: BotAppearance): CSSProperties {
  return { "--bot-portrait": `hsl(${appearance.hue.toFixed(1)} 74% 66%)` } as CSSProperties;
}

function openExternalLink(url: string) {
  if (isTauri()) {
    void invoke("open_external", { url }).catch(() => window.open(url, "_blank", "noopener"));
    return;
  }
  window.open(url, "_blank", "noopener");
}

export function messageText(message: ChatMessage): string {
  const joined = message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n\n");
  return message.role === "assistant" ? stripLeakedToolMarkup(joined) : joined;
}

function messageAttachments(message: ChatMessage): Attachment[] {
  return message.parts
    .filter((part): part is Extract<Part, { type: "attachment" }> => part.type === "attachment")
    .map((part) => part.attachment);
}

const ATTACHMENT_ICONS = {
  image: Image,
  video: Film,
  audio: FileAudio,
  folder: FolderTree,
  pdf: FileText,
  text: FileText,
} as const;

function formatAttachmentBytes(size?: number): string | undefined {
  if (!size || size <= 0) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function BotSegmentedSlider<T extends string>({
  label,
  options,
  value,
  onChange,
  accentColor,
  ultracodeEffect = false,
}: {
  label: string;
  options: Array<{ value: T; label: string; color?: string; title?: string }>;
  value: T;
  onChange: (next: T) => void;
  accentColor?: string;
  ultracodeEffect?: boolean;
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const pointsRef = useRef<HTMLDivElement>(null);
  const pointerId = useRef<number | null>(null);
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  const shownIdx = Math.min(dragIndex ?? idx, options.length - 1);
  const current = options[shownIdx] ?? options[0];
  const progress = `${(shownIdx / Math.max(1, options.length - 1)) * 100}%`;
  const fillWidth = shownIdx === options.length - 1 ? "calc(100% + var(--reasoning-rail-inset))" : progress;
  const fillColor = current?.color ?? accentColor ?? "linear-gradient(90deg, #63a4ff, #9cc4ff)";
  const isUltra = Boolean(ultracodeEffect && current?.value === "ultracode");

  const indexFromClientX = (clientX: number) => {
    const rect = pointsRef.current?.getBoundingClientRect();
    if (!rect?.width) return idx;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(ratio * (options.length - 1));
  };

  return (
    <div className={classNames("bot-slider-group", isUltra && "ultracode")}>
      <div className="bot-slider-head">
        <span>{label}</span>
        <strong>{current?.label}</strong>
      </div>
      <div
        className={classNames("reasoning-slider", dragIndex !== null && "dragging")}
        role="slider"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={options.length - 1}
        aria-valuenow={shownIdx}
        aria-valuetext={current?.label}
        tabIndex={0}
        style={{ "--reasoning-fill-color": fillColor } as CSSProperties}
        onKeyDown={(ev) => {
          const last = options.length - 1;
          const next = {
            ArrowLeft: Math.max(0, idx - 1), ArrowDown: Math.max(0, idx - 1),
            ArrowRight: Math.min(last, idx + 1), ArrowUp: Math.min(last, idx + 1),
            Home: 0, End: last,
          }[ev.key];
          if (next === undefined) return;
          ev.preventDefault();
          if (options[next]) onChange(options[next].value);
        }}
        onPointerDown={(ev) => {
          if (ev.button !== 0 || pointerId.current !== null) return;
          pointerId.current = ev.pointerId;
          ev.currentTarget.setPointerCapture(ev.pointerId);
          setDragIndex(indexFromClientX(ev.clientX));
        }}
        onPointerMove={(ev) => {
          if (ev.pointerId === pointerId.current) setDragIndex(indexFromClientX(ev.clientX));
        }}
        onPointerUp={(ev) => {
          if (ev.pointerId !== pointerId.current) return;
          const next = indexFromClientX(ev.clientX);
          pointerId.current = null;
          setDragIndex(null);
          if (options[next] && next !== idx) onChange(options[next].value);
        }}
        onLostPointerCapture={() => { pointerId.current = null; setDragIndex(null); }}
      >
        <div className="reasoning-track" aria-hidden="true">
          <div className="reasoning-rail">
            <div className="reasoning-points">
              <span className="reasoning-fill" style={{ width: fillWidth }} />
            </div>
          </div>
          <div className="reasoning-points" ref={pointsRef}>
            {options.map((opt, pos) => (
              <span
                key={opt.value}
                className={classNames("reasoning-notch", pos < shownIdx && "filled", pos === shownIdx && "selected")}
                style={{ left: `${(pos / Math.max(1, options.length - 1)) * 100}%` }}
              />
            ))}
            <span className="reasoning-thumb" style={{ left: progress }} />
          </div>
        </div>
      </div>
    </div>
  );
}

function FolderPackCard({
  files,
  title,
  sessionId,
  onOpenUrl,
}: {
  files: Attachment[];
  title: string;
  sessionId?: string;
  onOpenUrl: (url: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const totalBytes = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
  const totalLabel = formatAttachmentBytes(totalBytes);
  const exts = [...new Set(
    files
      .map((f) => {
        const dot = f.name.lastIndexOf(".");
        return dot >= 0 ? f.name.slice(dot + 1).toUpperCase().slice(0, 5) : f.kind.toUpperCase().slice(0, 5);
      })
      .filter(Boolean),
  )].slice(0, 4);

  return (
    <div className={classNames("dot-folder-pack", open && "is-open")}>
      <span className="dot-folder-tab" aria-hidden="true" />
      <button type="button" className="dot-folder-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="dot-folder-icon" aria-hidden="true">
          <FolderOpen size={18} />
        </span>
        <span className="dot-folder-info">
          <strong>{title}</strong>
          <small>
            {files.length === 1 && files[0].kind === "folder"
              ? [typeof files[0].meta?.note === "string" ? files[0].meta.note : "Папка материалов", totalLabel].filter(Boolean).join(" · ")
              : [`${files.length} файлов`, ...exts, totalLabel].filter(Boolean).join(" · ")}
          </small>
        </span>
        <ChevronRight size={14} className={classNames("dot-folder-chev", open && "rotated")} />
      </button>
      {open && (
        <div className="dot-folder-items">
          {files.map((att) => {
            const Icon = ATTACHMENT_ICONS[att.kind] ?? FileText;
            const mediaUrl = att.path
              ? (/^https?:\/\//i.test(att.path) || att.path.startsWith("data:") ? att.path : attachmentUrl(att.path))
              : null;
            const sizeLabel = formatAttachmentBytes(att.size);
            const fallbackUrl = att.path && !/^https?:\/\//i.test(att.path) && !att.path.startsWith("data:")
              ? fileRawUrl(att.path, sessionId)
              : null;
            const openTarget = mediaUrl
              ? new URL(mediaUrl, window.location.origin).toString()
              : fallbackUrl
                ? new URL(fallbackUrl, window.location.origin).toString()
                : null;
            return (
              <button
                key={att.id}
                type="button"
                className="dot-folder-item"
                disabled={!openTarget || att.kind === "folder"}
                onClick={() => openTarget && onOpenUrl(openTarget)}
                title={att.path ?? att.name}
              >
                <Icon size={13} />
                <span className="dot-folder-item-name">{att.name}</span>
                {sizeLabel && <em>{sizeLabel}</em>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function BotMessageAttachments({
  attachments,
  sessionId,
  onOpenUrl,
  onInspectImage,
}: {
  attachments: Attachment[];
  sessionId?: string;
  onOpenUrl: (url: string) => void;
  onInspectImage: (att: Attachment) => void;
}) {
  const [failedIds, setFailedIds] = useState<Set<string>>(() => new Set());
  if (!attachments.length) return null;
  const markFailed = (id: string) => {
    setFailedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };
  const inlineMedia = attachments.filter((att) => att.kind === "image" || att.kind === "video" || att.kind === "audio");
  const docFiles = attachments.filter((att) => att.kind !== "image" && att.kind !== "video" && att.kind !== "audio");
  const showFolderPack = docFiles.length >= 2 || docFiles.some((att) => att.kind === "folder");

  return (
    <div className="bot-msg-attachments">
      {inlineMedia.map((att) => {
        const Icon = ATTACHMENT_ICONS[att.kind] ?? FileText;
        const sizeLabel = formatAttachmentBytes(att.size);
        const mediaUrl = att.path
          ? (/^https?:\/\//i.test(att.path) || att.path.startsWith("data:") ? att.path : attachmentUrl(att.path))
          : null;
        const canFallback = Boolean(att.path && !/^https?:\/\//i.test(att.path) && !att.path.startsWith("data:"));
        if (att.kind === "image" && mediaUrl) {
          if (failedIds.has(att.id)) {
            return (
              <div
                key={att.id}
                className="bot-msg-doc-card kind-image"
                title={att.path ?? att.name}
              >
                <span className="bot-msg-doc-icon"><ImageOff size={15} /></span>
                <span className="bot-msg-doc-info">
                  <strong>{att.name}</strong>
                  <small>Image unavailable</small>
                </span>
              </div>
            );
          }
          return (
            <button
              key={att.id}
              type="button"
              className="bot-msg-img-card"
              onClick={() => onInspectImage(att)}
              title={`${att.name}${sizeLabel ? ` (${sizeLabel})` : ""} — Click to preview`}
            >
              <img
                src={mediaUrl}
                alt={att.name}
                loading="lazy"
                onError={(event) => {
                  const node = event.currentTarget;
                  if (!node.dataset.fallback && canFallback && att.path) {
                    node.dataset.fallback = "1";
                    node.src = fileRawUrl(att.path, sessionId);
                  } else {
                    markFailed(att.id);
                  }
                }}
              />
              <span className="bot-msg-media-meta">
                <Image size={11} />
                <span>{att.name}</span>
                {sizeLabel && <em>{sizeLabel}</em>}
              </span>
            </button>
          );
        }
        if (att.kind === "video" && mediaUrl) {
          return (
            <div key={att.id} className="bot-msg-video-card">
              <video
                src={mediaUrl}
                controls
                preload="metadata"
                playsInline
                onError={(event) => {
                  const node = event.currentTarget;
                  if (!node.dataset.fallback && canFallback && att.path) {
                    node.dataset.fallback = "1";
                    node.src = fileRawUrl(att.path, sessionId);
                  }
                }}
              />
              <div className="bot-msg-doc-meta">
                <Film size={12} />
                <span>{att.name}</span>
                {sizeLabel && <em>{sizeLabel}</em>}
              </div>
            </div>
          );
        }
        if (att.kind === "audio" && mediaUrl) {
          return (
            <div key={att.id} className="bot-msg-audio-card">
              <div className="bot-msg-doc-meta">
                <FileAudio size={13} />
                <span>{att.name}</span>
                {sizeLabel && <em>{sizeLabel}</em>}
              </div>
              <audio
                src={mediaUrl}
                controls
                preload="metadata"
                onError={(event) => {
                  const node = event.currentTarget;
                  if (!node.dataset.fallback && canFallback && att.path) {
                    node.dataset.fallback = "1";
                    node.src = fileRawUrl(att.path, sessionId);
                  }
                }}
              />
            </div>
          );
        }
        return null;
      })}
      {showFolderPack ? (
        <FolderPackCard
          files={docFiles}
          title={docFiles.length === 1 && docFiles[0].kind === "folder" ? docFiles[0].name : "Папка материалов"}
          sessionId={sessionId}
          onOpenUrl={onOpenUrl}
        />
      ) : docFiles.map((att) => {
        const Icon = ATTACHMENT_ICONS[att.kind] ?? FileText;
        const sizeLabel = formatAttachmentBytes(att.size);
        const mediaUrl = att.path
          ? (/^https?:\/\//i.test(att.path) || att.path.startsWith("data:") ? att.path : attachmentUrl(att.path))
          : null;
        const metaNote = typeof att.meta?.note === "string" ? att.meta.note : undefined;
        const lineCount = typeof att.meta?.lines === "number" ? `${att.meta.lines} lines` : undefined;
        const subtitle = [att.kind.toUpperCase(), lineCount, sizeLabel, metaNote].filter(Boolean).join(" · ");
        return mediaUrl ? (
          <button
            key={att.id}
            type="button"
            className={classNames("bot-msg-doc-card", `kind-${att.kind}`)}
            onClick={() => onOpenUrl(new URL(mediaUrl, window.location.origin).toString())}
            title={att.path ?? att.name}
          >
            <span className="bot-msg-doc-icon"><Icon size={15} /></span>
            <span className="bot-msg-doc-info">
              <strong>{att.name}</strong>
              {subtitle && <small>{subtitle}</small>}
            </span>
          </button>
        ) : (
          <div key={att.id} className={classNames("bot-msg-doc-card", `kind-${att.kind}`)} title={att.path ?? att.name}>
            <span className="bot-msg-doc-icon"><Icon size={15} /></span>
            <span className="bot-msg-doc-info">
              <strong>{att.name}</strong>
              {subtitle && <small>{subtitle}</small>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function messageTools(message: ChatMessage): Array<{ id: string; name: string; input: unknown; isError?: boolean }> {
  const resultErrors = new Map<string, boolean>();
  const tools: Array<{ id: string; name: string; input: unknown; isError?: boolean }> = [];
  for (const part of message.parts) {
    if (part.type === "tool_result") resultErrors.set(part.id, Boolean(part.isError));
  }
  for (const part of message.parts) {
    if (part.type === "tool_call") {
      tools.push({ id: part.id, name: part.name, input: part.input, isError: resultErrors.get(part.id) });
    }
  }
  return tools;
}

function detectProviderFailure(text: string): string | null {
  if (!text) return null;
  if (/^\s*(?:\*\*Provider error\*\*|##?\s*(?:Incomplete research|Orchestrator error)|(?:usage limit reached|HTTP 429|Rate limit))/i.test(text)) {
    const line = text.split("\n").find((entry) => entry.trim()) ?? text;
    return line.replace(/^[#*>\s]+|\*\*/g, "").trim();
  }
  return null;
}

function shortModelName(model?: string, connections?: ModelConnection[]): string {
  if (!model) return "Default model";
  for (const conn of connections ?? []) {
    const found = conn.catalog?.find((entry) => entry.id === model);
    if (found?.label) return found.label;
  }
  return model.length > 28 ? `${model.slice(0, 26)}…` : model;
}

function buildConnectionGroups(config?: Config | null): Array<{ id: string; label: string; models: Array<{ id: string; label: string }> }> {
  if (!config) return [];
  if (config.connections?.length) {
    return config.connections.map((conn) => {
      const seen = new Set<string>();
      const models: Array<{ id: string; label: string }> = [];
      for (const item of conn.catalog ?? []) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          models.push({ id: item.id, label: item.label || item.id });
        }
      }
      for (const id of [conn.model, ...(conn.models ?? [])]) {
        if (id && !seen.has(id)) {
          seen.add(id);
          models.push({ id, label: id });
        }
      }
      return { id: conn.id, label: conn.label, models };
    });
  }
  const list = Array.from(new Set([config.model, ...(config.models ?? [])].filter(Boolean)));
  return [{
    id: config.defaultProviderId ?? "default",
    label: config.providerLabel || config.provider || "Provider",
    models: list.map((id) => ({ id, label: id })),
  }];
}

function resolveActiveBinding(
  config: Config | null | undefined,
  providerId?: string | null,
  model?: string | null,
): { providerLabel: string; modelId: string; modelLabel: string; isOverride: boolean } {
  const connections = config?.connections ?? [];
  const conn = (providerId ? connections.find((c) => c.id === providerId) : undefined)
    ?? (config?.defaultProviderId ? connections.find((c) => c.id === config.defaultProviderId) : undefined)
    ?? connections[0];
  const effectiveModel = model || conn?.model || config?.model || "Not configured";
  return {
    providerLabel: conn?.label || config?.providerLabel || config?.provider || "Default",
    modelId: effectiveModel,
    modelLabel: shortModelName(effectiveModel, connections),
    isOverride: Boolean(model || providerId),
  };
}

const PHASE_LABELS: Record<string, string> = {
  preparing: "Preparing context",
  provider: "Connecting to model",
  thinking: "Thinking",
  responding: "Writing response",
  retrying: "Retrying provider",
  waiting: "Waiting (0 tokens)",
  tools: "Running tools",
  checkpoint: "Saving checkpoint",
};

function workerIcon(state: SwarmWorker["state"]) {
  if (state === "running" || state === "queued") return <Loader2 size={12} className="spin" />;
  if (state === "done") return <Check size={12} />;
  return <CircleAlert size={12} />;
}

export function formatMentionParts(text: string): React.ReactNode {
  const chunks = text.split(/(@(?:all|everyone|[\p{L}\p{N}_.-]+))/gu);
  if (chunks.length === 1) return text;
  return chunks.map((chunk, idx) =>
    chunk.startsWith("@") && chunk.length > 1
      ? <span key={idx} className="bot-mention-token">{chunk}</span>
      : <span key={idx}>{chunk}</span>,
  );
}

/** Messenger-style overlapping cluster of bot mini-avatars for group chats. */
export function GroupAvatarCluster({
  bots,
  size = 36,
  working = false,
}: {
  bots: BotProfile[];
  size?: number;
  working?: boolean;
}) {
  const shown = bots.slice(0, 3);
  if (shown.length === 0) {
    return (
      <span className="bot-group-orb" style={{ width: size, height: size }} aria-hidden="true">
        <Users size={Math.max(12, Math.round(size * 0.44))} />
      </span>
    );
  }
  if (shown.length === 1) {
    return <BotFace appearance={botAppearance(shown[0])} working={working} size={size} />;
  }
  const miniSize = Math.max(14, Math.round(size * (shown.length === 2 ? 0.62 : 0.56)));
  return (
    <span
      className={classNames("bot-group-cluster", shown.length >= 3 && "tri", working && "working")}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {shown.map((member, index) => (
        <span key={member.id} className={classNames("bot-group-cluster-item", `slot-${index}`)}>
          <BotFace appearance={botAppearance(member)} working={working} size={miniSize} />
        </span>
      ))}
    </span>
  );
}

const BOT_ROUTING_MODE_META: Array<{ id: BotRoutingMode; label: string; short: string }> = [
  { id: "balanced", label: "Balanced tiers", short: "Balanced" },
  { id: "economy", label: "Economy", short: "Eco" },
  { id: "quality", label: "Max quality", short: "Max" },
  { id: "single", label: "Single model", short: "1x" },
  { id: "custom", label: "Custom tiers", short: "Tiers" },
];

function BotModelPicker({
  config,
  providerId,
  model,
  effort = "auto",
  routing,
  globalRouting,
  onSelectModel,
  onSelectEffort,
  onSelectRoutingMode,
  onResetDefault,
  onOpenSettings,
  align = "bottom",
  compact = false,
  iconOnly = false,
  openSignal = 0,
}: {
  config?: Config | null;
  providerId?: string | null;
  model?: string | null;
  effort?: Effort | null;
  routing?: BotRoutingConfig | null;
  globalRouting?: BotRoutingConfig | null;
  onSelectModel: (providerId: string | undefined, model: string) => void;
  onSelectEffort?: (effort: Effort) => void;
  onSelectRoutingMode?: (mode: BotRoutingMode) => void;
  onResetDefault?: () => void;
  onOpenSettings?: () => void;
  align?: "top" | "bottom";
  compact?: boolean;
  iconOnly?: boolean;
  openSignal?: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (openSignal > 0) setOpen(true);
  }, [openSignal]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("[data-custom-select-menu]")) return;
      if (!rootRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const groups = useMemo(() => buildConnectionGroups(config), [config]);
  const totalModels = groups.reduce((sum, g) => sum + g.models.length, 0);
  const binding = resolveActiveBinding(config, providerId, model);
  const activeEffort = effort ?? "auto";
  const effortLabel = EFFORT_INFO[activeEffort]?.short ?? activeEffort;
  const activeRoutingMode: BotRoutingMode = routing?.mode ?? globalRouting?.mode ?? "balanced";
  const routingShort = activeRoutingMode !== "single"
    ? BOT_ROUTING_MODE_META.find((m) => m.id === activeRoutingMode)?.short
    : undefined;

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((group) => ({
        ...group,
        models: group.models.filter(
          (entry) => entry.id.toLowerCase().includes(q)
            || entry.label.toLowerCase().includes(q)
            || group.label.toLowerCase().includes(q),
        ),
      }))
      .filter((group) => group.models.length > 0);
  }, [groups, query]);

  return (
    <div className="bot-model-picker" ref={rootRef}>
      {iconOnly ? (
        <button
          type="button"
          className={classNames("bot-model-gear-btn", open && "open")}
          onClick={() => setOpen((was) => !was)}
          aria-expanded={open}
          aria-label="Model and reasoning settings"
          title={`${binding.modelLabel} · ${effortLabel}${routingShort ? ` · ${routingShort}` : ""}`}
        >
          <IconSlidersMinimal size={16} />
        </button>
      ) : (
        <button
          type="button"
          className={classNames("bot-model-pill", compact && "compact", open && "open", binding.isOverride && "custom")}
          onClick={() => setOpen((was) => !was)}
          aria-expanded={open}
          title={`${binding.modelId} · ${EFFORT_INFO[activeEffort]?.label ?? activeEffort}`}
        >
          <ProviderBrandIcon providerId={providerId ?? binding.providerLabel} model={binding.modelId} size={12} />
          <span className="bot-model-pill-name">{binding.modelLabel}</span>
          <span className="bot-model-pill-effort">{routingShort ? `${effortLabel} · ${routingShort}` : effortLabel}</span>
          <ChevronDown size={11} className="bot-model-pill-caret" />
        </button>
      )}

      {open && (
        <div className={classNames("bot-model-popover", align === "top" ? "up" : "down")} role="dialog" aria-label="Choose model and effort">
          <div className="bot-model-pop-head">
            <span>Модель и баланс</span>
            {binding.isOverride && onResetDefault && (
              <button
                type="button"
                className="bot-text-action"
                onClick={() => { onResetDefault(); setOpen(false); }}
              >
                Сбросить
              </button>
            )}
          </div>

          {onSelectEffort && (
            <BotSegmentedSlider<Effort>
              label="Рассуждения"
              value={activeEffort}
              onChange={onSelectEffort}
              ultracodeEffect
              options={[
                { value: "auto", label: "Auto", color: "#9ba3b0" },
                { value: "standard", label: "Standard", color: "#60a5fa" },
                { value: "high", label: "High", color: "#5b8cff" },
                { value: "xhigh", label: "Ultra", color: "#8b78ff" },
                { value: "ultracode", label: "Max", color: "linear-gradient(90deg, #3b82f6, #7cc4ff)" },
              ]}
            />
          )}

          {onSelectRoutingMode && (
            <BotSegmentedSlider<BotRoutingMode>
              label="Режим расхода"
              value={activeRoutingMode}
              onChange={onSelectRoutingMode}
              options={[
                { value: "single", label: "1x", color: "#9aa2ae" },
                { value: "economy", label: "Eco", color: "#4cc38a" },
                { value: "balanced", label: "Bal", color: "#5ea5ff" },
                { value: "quality", label: "Max", color: "#a78bfa" },
              ]}
            />
          )}

          {totalModels > 6 && (
            <input
              type="search"
              className="bot-model-search"
              placeholder="Filter models or providers..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoFocus
            />
          )}

          <div className="bot-model-list">
            {filteredGroups.length === 0 ? (
              <p className="bot-panel-empty">No models match “{query}”.</p>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.id} className="bot-model-group">
                  <div className="bot-model-group-label">{group.label}</div>
                  {group.models.map((entry) => {
                    const selected = entry.id === binding.modelId
                      && (!providerId || group.id === providerId || groups.length === 1);
                    return (
                      <button
                        key={`${group.id}:${entry.id}`}
                        type="button"
                        className={classNames("bot-model-option", selected && "selected")}
                        onClick={() => {
                          onSelectModel(group.id === "default" ? undefined : group.id, entry.id);
                          setOpen(false);
                        }}
                      >
                        <span className="bot-model-option-main">
                          <span className="bot-model-option-title">
                            <ProviderBrandIcon providerId={group.id} model={entry.id} size={13} />
                            <strong>{entry.label}</strong>
                          </span>
                          {entry.label !== entry.id && <small>{entry.id}</small>}
                        </span>
                        {selected && <Check size={13} />}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          {onOpenSettings && (
            <div className="bot-model-pop-foot">
              <button
                type="button"
                className="bot-text-action"
                onClick={() => { setOpen(false); onOpenSettings(); }}
              >
                <Settings2 size={12} /> Configure providers & API keys
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function formatRoutineCadence(item: Automation): string {
  if (item.scheduleKind === "hourly") return "Hourly";
  if (item.scheduleKind === "daily") return `Daily · ${item.scheduleTime}`;
  if (item.scheduleKind === "weekdays") return `Weekdays · ${item.scheduleTime}`;
  if (item.scheduleKind === "weekly") return `Weekly · ${item.scheduleTime}`;
  return item.cron ? `Cron · ${item.cron}` : "Cron";
}

export function BotsRoster({
  bots,
  groups = [],
  activeId,
  activeGroupId,
  sessions,
  loadError,
  onSelect,
  onCreate,
  onRemove,
  onSelectGroup,
  onEnsureChief,
  onRetry,
  compact = false,
  activeBrowsers,
  routineCountsByBot,
  hubView = "none",
  chiefCount = 0,
  onSelectHubView,
  automationsActive = false,
  automationsCount = 0,
  onOpenAutomations,
}: RosterProps) {
  const [addingChief, setAddingChief] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pinnedKeys, setPinnedKeys] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("chorux:pinned-bots");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const togglePinKey = (key: string) => {
    setPinnedKeys((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try { localStorage.setItem("chorux:pinned-bots", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };
  const statusByBot = new Map<string, Session["status"]>();
  const sessionByBot = new Map<string, Session>();
  const sessionById = new Map<string, Session>();
  for (const session of sessions) {
    sessionById.set(session.id, session);
    if (session.meta.kind === "bot" && typeof session.meta.botId === "string") {
      statusByBot.set(session.meta.botId, session.status);
      sessionByBot.set(session.meta.botId, session);
    }
  }
  const hasChief = Boolean(bots?.some((b) => b.isChief && !b.isDot));

  type RosterItem =
    | { kind: "bot"; bot: BotProfile; updatedAt: number; priority: number }
    | { kind: "group"; group: BotGroup; updatedAt: number; priority: number };

  const unifiedItems = useMemo<RosterItem[] | null>(() => {
    if (!bots) return null;
    const list: RosterItem[] = bots.filter((bot) => !bot.isDot).map((bot, idx) => {
      const sess = (bot.sessionId ? sessionById.get(bot.sessionId) : undefined) ?? sessionByBot.get(bot.id);
      return {
        kind: "bot",
        bot,
        updatedAt: sess?.updatedAt ?? 0,
        priority: bot.isChief ? 2 : 0 - idx * 0.001,
      };
    });
    if (onSelectGroup) {
      for (const group of groups) {
        const sess = group.sessionId ? sessionById.get(group.sessionId) : undefined;
        list.push({
          kind: "group",
          group,
          updatedAt: sess?.updatedAt ?? group.createdAt ?? 0,
          priority: 1,
        });
      }
    }
    const pinRank = new Map(pinnedKeys.map((k, idx) => [k, idx]));
    return list.sort((a, b) => {
      const aKey = a.kind === "group" ? `group:${a.group.id}` : `bot:${a.bot.id}`;
      const bKey = b.kind === "group" ? `group:${b.group.id}` : `bot:${b.bot.id}`;
      const aRank = pinRank.get(aKey);
      const bRank = pinRank.get(bKey);
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return b.priority - a.priority;
    });
  }, [bots, groups, onSelectGroup, sessions, pinnedKeys]);

  return (
    <div className={classNames("bot-roster", compact && "compact")}>
      {!compact && onSelectHubView && (
        <nav className="bot-hub-nav" aria-label="Bots hub">
          {(
            [
              { id: "board" as const, label: "Tasks Board", Icon: IconTasksBoard, count: chiefCount },
              { id: "routines" as const, label: "Routines", Icon: IconRoutinesClock, count: automationsCount },
              { id: "made" as const, label: "Made", Icon: IconMadeLayers, count: 0 },
              { id: "usage" as const, label: "Usage", Icon: IconUsageBars, count: 0 },
            ]
          ).map(({ id, label, Icon, count }) => (
            <button
              key={id}
              type="button"
              className={classNames("bot-hub-btn", hubView === id && "active")}
              onClick={() => onSelectHubView(id)}
              aria-current={hubView === id ? "page" : undefined}
            >
              <Icon size={14} />
              <span className="bot-hub-label">{label}</span>
              {count > 0 && <span className="bot-hub-count">{count}</span>}
            </button>
          ))}
        </nav>
      )}
      {!compact && !onSelectHubView && onOpenAutomations && (
        <button
          type="button"
          className={classNames("bot-roster-automations-btn", automationsActive && "active")}
          onClick={onOpenAutomations}
          aria-current={automationsActive ? "page" : undefined}
        >
          <span className="bot-roster-automations-left">
            <CalendarClock size={14} />
            <span>Automations</span>
          </span>
          {automationsCount > 0 && (
            <span className="bot-roster-automations-count">{automationsCount}</span>
          )}
        </button>
      )}
      {!compact && bots && !hasChief && onEnsureChief && (
        <div className="bot-roster-chief-row">
          <button
            type="button"
            className="bot-chief-cta"
            disabled={addingChief}
            onClick={() => {
              setAddingChief(true);
              void Promise.resolve(onEnsureChief()).finally(() => setAddingChief(false));
            }}
            title="Add Chief Coordinator bot"
          >
            <Crown size={11} />
            <span>{addingChief ? "Adding…" : "+ Chief"}</span>
          </button>
        </div>
      )}
      {bots === null && loadError ? (
        <div className="bot-roster-empty">
          <p>{loadError}</p>
          <button className="bot-retry" onClick={onRetry}>Retry</button>
        </div>
      ) : unifiedItems === null ? (
        <div className="bot-roster-empty" role="status">Loading chats…</div>
      ) : (
        <div className="bot-roster-list" role="list">
          {unifiedItems.length === 0 ? (
            <div className="bot-roster-empty">No conversations yet.</div>
          ) : (
            unifiedItems.map((item) => {
              if (item.kind === "group") {
                const { group } = item;
                const itemKey = `group:${group.id}`;
                const isPinned = pinnedKeys.includes(itemKey);
                const active = group.id === activeGroupId;
                const busy = Boolean(group.workingBotIds?.length);
                const memberBots = group.members
                  .map((id) => bots?.find((b) => b.id === id))
                  .filter((b): b is BotProfile => Boolean(b));
                const groupSess = group.sessionId ? sessionById.get(group.sessionId) : undefined;
                const stamp = formatRosterTime(groupSess?.updatedAt);
                const unread = Boolean(groupSess?.unread);
                const memberNames = memberBots.map((b) => b.name).join(", ");
                return (
                  <div key={itemKey} role="listitem" className={classNames("bot-card-row", isPinned && "pinned")}>
                    <button
                      type="button"
                      aria-label={`Open ${group.name}`}
                      aria-current={active ? "true" : undefined}
                      className={classNames("bot-card bot-group-card", active && "active")}
                      onClick={() => onSelectGroup?.(group.id)}
                    >
                      <span className="bot-card-orb-wrap">
                        <GroupAvatarCluster bots={memberBots} size={compact ? 26 : 36} working={busy} />
                        {busy && <span className="bot-card-dot working" aria-hidden="true" />}
                      </span>
                      <span className="bot-card-body">
                        <span className="bot-card-top">
                          <strong>{group.name}</strong>
                          {!compact && stamp && <time className="bot-card-time">{stamp}</time>}
                        </span>
                        {!compact && (
                          <span className="bot-card-meta">
                            <span className="bot-card-snippet">
                              {busy ? "Replying…" : memberNames || `${group.members.length} bots`}
                            </span>
                            {unread && <span className="bot-unread-pill" aria-label="Unread update" />}
                          </span>
                        )}
                      </span>
                    </button>
                    {!compact && (
                      <button
                        type="button"
                        className={classNames("bot-card-pin", isPinned && "pinned")}
                        onClick={(e) => { e.stopPropagation(); togglePinKey(itemKey); }}
                        title={isPinned ? "Unpin group" : "Pin group to top"}
                        aria-label={isPinned ? `Unpin ${group.name}` : `Pin ${group.name}`}
                      >
                        <Pin size={11} />
                      </button>
                    )}
                  </div>
                );
              }

              const { bot } = item;
              const itemKey = `bot:${bot.id}`;
              const isPinned = pinnedKeys.includes(itemKey);
              const appearance = botAppearance(bot);
              const session = (bot.sessionId ? sessionById.get(bot.sessionId) : undefined) ?? sessionByBot.get(bot.id);
              const status = statusByBot.get(bot.id);
              const unread = Boolean(session?.unread);
              const active = !activeGroupId && bot.id === activeId;
              const stamp = formatRosterTime(session?.updatedAt);
              const browserLive = session?.id ? activeBrowsers?.[session.id] : undefined;
              const isBrowsing = Boolean(browserLive?.open);
              const browserHost = browserLive?.url ? (() => { try { return new URL(browserLive.url).hostname.replace(/^www\./, ""); } catch { return ""; } })() : "";
              const enabledRoutines = routineCountsByBot?.[bot.id] ?? 0;
              const onDuty = enabledRoutines > 0 || Boolean(bot.proactive?.enabled);
              const subtitle = status === "working"
                ? (isBrowsing && browserHost ? `Browsing ${browserHost}…` : "Working…")
                : status === "attention"
                  ? "Needs your input"
                  : enabledRoutines > 0
                    ? `Active · ${enabledRoutines} ${enabledRoutines === 1 ? "routine" : "routines"}`
                    : bot.proactive?.enabled
                      ? "Active · 24/7 check-ins"
                      : isBrowsing && browserHost
                        ? `Browser · ${browserHost}`
                        : "Idle · Manual only";
              return (
                <div key={bot.id} role="listitem" className={classNames("bot-card-row", isPinned && "pinned")}>
                  <button
                    type="button"
                    aria-label={`Open ${bot.name}`}
                    aria-current={active ? "true" : undefined}
                    className={classNames("bot-card", active && "active")}
                    style={portraitColor(appearance)}
                    onClick={() => onSelect(bot.id)}
                  >
                    <span className="bot-card-orb-wrap">
                      <BotFace appearance={appearance} working={status === "working"} size={compact ? 26 : 36} />
                      {status === "working" ? (
                        <span className="bot-card-dot working" aria-hidden="true" />
                      ) : onDuty ? (
                        <span className="bot-card-dot on-duty" aria-hidden="true" title="Active on schedule" />
                      ) : null}
                    </span>
                    <span className="bot-card-body">
                      <span className="bot-card-top">
                        <strong>{bot.name}</strong>
                        {bot.isolated && <Lock size={10} className="bot-badge-icon private" aria-label="Private" />}
                        {isBrowsing && <Globe2 size={10} className="bot-badge-icon browser" aria-label="Browser active" />}
                        {!compact && stamp && <time className="bot-card-time">{stamp}</time>}
                      </span>
                      {!compact && (
                        <span className="bot-card-meta">
                          <span className="bot-card-snippet">{subtitle}</span>
                          {unread && <span className="bot-unread-pill" aria-label="Unread update" />}
                        </span>
                      )}
                    </span>
                  </button>
                  {!compact && (
                    <div className="bot-card-actions" onClick={(e) => e.stopPropagation()}>
                      {confirmDeleteId === bot.id && onRemove ? (
                        <span className="bot-card-delete-confirm">
                          <button
                            type="button"
                            className="bot-card-confirm-btn danger"
                            disabled={deletingId === bot.id}
                            onClick={async () => {
                              setDeletingId(bot.id);
                              try {
                                await onRemove(bot.id);
                              } finally {
                                setDeletingId(null);
                                setConfirmDeleteId(null);
                              }
                            }}
                          >
                            {deletingId === bot.id ? "…" : "Delete"}
                          </button>
                          <button
                            type="button"
                            className="bot-card-confirm-btn cancel"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <>
                          {onRemove && (
                            <button
                              type="button"
                              className="bot-card-delete"
                              onClick={() => setConfirmDeleteId(bot.id)}
                              title="Delete bot"
                              aria-label={`Delete ${bot.name}`}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            className={classNames("bot-card-pin", isPinned && "pinned")}
                            onClick={() => togglePinKey(itemKey)}
                            title={isPinned ? "Unpin bot" : "Pin bot to top"}
                            aria-label={isPinned ? `Unpin ${bot.name}` : `Pin ${bot.name}`}
                          >
                            <Pin size={11} />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
          {compact && (
            <button className="bot-card add-compact" onClick={onCreate} aria-label="New chat">
              <Plus size={14} /><span>New chat</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CreateBot({
  bots,
  config,
  onCreate,
  onCancel,
  onOpenSettings,
  canCancel,
}: {
  bots: BotProfile[];
  config?: Config | null;
  onCreate: (profile: NewBotProfile) => Promise<void>;
  onCancel: () => void;
  onOpenSettings?: () => void;
  canCancel: boolean;
}) {
  const existingNames = useMemo(() => bots.map((b) => b.name), [bots]);
  const [template, setTemplate] = useState<RoleTemplate>(TEMPLATES[0]);
  const [name, setName] = useState(() => suggestUniqueBotName(TEMPLATES[0].role, bots.map((b) => b.name)));
  const [nameEdited, setNameEdited] = useState(false);
  const [notes, setNotes] = useState(TEMPLATES[0].notes);
  const [notesEdited, setNotesEdited] = useState(false);
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<Effort>(TEMPLATES[0].effort);
  const [capabilities, setCapabilities] = useState<BotCapability[]>(TEMPLATES[0].capabilities);
  const [cwd, setCwd] = useState<string>("");
  const [isolated, setIsolated] = useState(false);
  const [approvalPolicy, setApprovalPolicy] = useState<BotApprovalPolicy>("auto");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [hueOffset, setHueOffset] = useState(0);
  const [shapeStep, setShapeStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const usedAppearances = useMemo(() => bots.map((entry) => botAppearance(entry)), [bots]);
  const baseAppearance = useMemo(
    () => availableBotAppearance(template.appearance, usedAppearances),
    [template, usedAppearances],
  );
  const appearance: BotAppearance = useMemo(() => {
    const baseShapeIdx = Math.max(0, BOT_SHAPES.indexOf(baseAppearance.shape));
    const baseGazeIdx = Math.max(0, BOT_GAZES.indexOf(baseAppearance.gaze));
    return {
      hue: (baseAppearance.hue + hueOffset) % 360,
      shape: BOT_SHAPES[(baseShapeIdx + shapeStep) % BOT_SHAPES.length],
      gaze: BOT_GAZES[(baseGazeIdx + shapeStep) % BOT_GAZES.length],
    };
  }, [baseAppearance, hueOffset, shapeStep]);

  const nameOptions = useMemo(
    () => suggestBotNameOptions(template.role, existingNames, name, 3),
    [template.role, existingNames, name],
  );

  const activeCaps = useMemo(
    () => (isolated ? capabilities.filter((c) => c !== "delegate") : capabilities),
    [capabilities, isolated],
  );

  const advancedSummary = useMemo(() => {
    const capLabels = CAPABILITY_META
      .filter((c) => activeCaps.includes(c.id))
      .map((c) => c.short);
    const approvalLabel = APPROVAL_META.find((a) => a.id === approvalPolicy)?.label ?? "Auto";
    const parts = [
      capLabels.length ? capLabels.join(" · ") : "Chat only",
      approvalLabel,
      ...(isolated ? ["Private"] : []),
    ];
    return parts.join("  •  ");
  }, [activeCaps, approvalPolicy, isolated]);

  function pickTemplate(next: RoleTemplate) {
    setTemplate(next);
    setEffort(next.effort);
    setCapabilities([...next.capabilities]);
    if (!notesEdited) setNotes(next.notes);
    if (!nameEdited) {
      setName(suggestUniqueBotName(next.role, existingNames));
    }
  }

  function shuffleName() {
    setName(suggestUniqueBotName(template.role, existingNames, [name]));
    setNameEdited(false);
  }

  function toggleCap(cap: BotCapability) {
    if (cap === "delegate" && isolated) return;
    setCapabilities((current) =>
      current.includes(cap) ? current.filter((item) => item !== cap) : [...current, cap],
    );
  }

  async function pickFolder() {
    const picked = await chooseWorkspaceFolder("Choose bot workspace folder");
    if (picked) setCwd(picked);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const cleanedCaps = isolated ? capabilities.filter((c) => c !== "delegate") : capabilities;
      await onCreate({
        name: name.trim() || suggestUniqueBotName(template.role, existingNames),
        role: template.role,
        model: model || undefined,
        providerId: providerId || undefined,
        effort,
        cwd: cwd.trim() || undefined,
        capabilities: cleanedCaps,
        approvalPolicy,
        isolated,
        isChief: Boolean(template.isChief && !isolated),
        notes: notes.trim() || undefined,
        appearance,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create bot");
      setSaving(false);
    }
  }

  const displayName = name.trim() || template.label;

  return (
    <div className="bot-create-scroll">
      <form className="bot-create" style={portraitColor(appearance)} onSubmit={(event) => void submit(event)}>
        <div className="bot-create-top">
          <button
            type="button"
            className="bot-orb-picker"
            onClick={() => {
              setHueOffset((offset) => (offset + 47) % 360);
              setShapeStep((step) => step + 1);
            }}
            title="Click to customize shape & hue"
            aria-label="Customize bot emblem"
          >
            <div className="bot-create-halo">
              <BotFace appearance={appearance} size={58} />
            </div>
          </button>

          <div className="bot-create-identity">
            <span className="bot-eyebrow">New bot · {template.label}</span>
            <div className="bot-create-name-row">
              <input
                className="bot-create-name-input"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameEdited(true);
                }}
                placeholder={template.label}
                aria-label="Bot name"
                autoFocus
              />
              <button
                type="button"
                className="bot-name-shuffle"
                onClick={shuffleName}
                title="Suggest another unique name"
                aria-label="Suggest another unique name"
              >
                <Shuffle size={14} />
              </button>
            </div>
            {nameOptions.length > 0 && (
              <div className="bot-name-picks" aria-label="Suggested unique names">
                {nameOptions.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="bot-name-chip"
                    onClick={() => {
                      setName(option);
                      setNameEdited(false);
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
            )}
          </div>

          {canCancel && (
            <button type="button" className="icon-btn" onClick={onCancel} aria-label="Close panel">
              <X size={16} />
            </button>
          )}
        </div>

        <div className="bot-template-wrap">
          <span className="bot-section-label">Role</span>
          <div className="bot-template-grid" role="radiogroup" aria-label="Bot role template">
            {TEMPLATES.map((entry) => {
              const active = entry.role === template.role;
              return (
                <button
                  key={entry.role}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={classNames("bot-template-card", active && "active")}
                  onClick={() => pickTemplate(entry)}
                >
                  <strong>{entry.label}</strong>
                  <span>{entry.tagline}</span>
                </button>
              );
            })}
          </div>
          <p className="bot-template-summary">{template.description}</p>
        </div>

        <div className="bot-create-fields">
          <label className="bot-field">
            <span>Instructions <em className="bot-optional">Optional</em></span>
            <textarea
              rows={3}
              value={notes}
              onChange={(event) => { setNotesEdited(true); setNotes(event.target.value); }}
              placeholder="Goals, tone, trusted sources, or folders this bot owns…"
            />
          </label>

          <div className="bot-create-row">
            <div className="bot-field">
              <span>Model &amp; reasoning</span>
              <BotModelPicker
                config={config}
                providerId={providerId}
                model={model}
                effort={effort}
                onSelectModel={(pid, nextModel) => { setProviderId(pid); setModel(nextModel); }}
                onSelectEffort={setEffort}
                onResetDefault={() => { setProviderId(undefined); setModel(undefined); }}
                onOpenSettings={onOpenSettings}
              />
            </div>

            <div className="bot-field">
              <span>Workspace folder <em className="bot-optional">Optional</em></span>
              <div className="bot-folder-row">
                <button type="button" className="bot-folder-btn" onClick={() => void pickFolder()}>
                  <FolderOpen size={13} />
                  <span>{cwd ? baseName(cwd) : (config?.defaultCwd ? `Default (${baseName(config.defaultCwd)})` : "Choose folder…")}</span>
                </button>
                {cwd && (
                  <button type="button" className="icon-btn" onClick={() => setCwd("")} aria-label="Clear workspace folder">
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="bot-create-advanced">
            <button
              type="button"
              className="bot-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              <span className="bot-advanced-title">Capabilities &amp; safety</span>
              <span className="bot-advanced-meta">
                <span>{advancedSummary}</span>
                {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
            </button>

            {advancedOpen && (
              <div className="bot-advanced-body">
                <div className="bot-field">
                  <span>Capabilities</span>
                  <div className="bot-cap-grid">
                    {CAPABILITY_META.map((cap) => {
                      const Icon = cap.icon;
                      const disabled = cap.id === "delegate" && isolated;
                      const active = !disabled && capabilities.includes(cap.id);
                      return (
                        <button
                          key={cap.id}
                          type="button"
                          disabled={disabled}
                          className={classNames("bot-cap-chip", active && "active")}
                          onClick={() => toggleCap(cap.id)}
                          title={cap.description}
                        >
                          <Icon size={12} />
                          <span>{cap.short}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="bot-field">
                  <span>Approvals &amp; boundaries</span>
                  <div className="bot-policy-grid">
                    {APPROVAL_META.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={classNames("bot-cap-chip", approvalPolicy === item.id && "active")}
                        onClick={() => setApprovalPolicy(item.id)}
                        title={item.hint}
                      >
                        <ShieldCheck size={12} /> <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="bot-toggle-card">
                  <span className="bot-toggle-copy">
                    <strong><Lock size={13} /> Private (isolated) bot</strong>
                    <small>Hidden from other bots’ @mentions and prevented from delegating tasks outward.</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={isolated}
                    onChange={(event) => setIsolated(event.target.checked)}
                  />
                </label>
              </div>
            )}
          </div>
        </div>

        {error && <p className="bot-error" role="alert">{error}</p>}

        <div className="bot-create-actions">
          {canCancel && <button type="button" className="bot-text-action" onClick={onCancel}>Cancel</button>}
          <button type="submit" className="bot-button primary" disabled={saving}>
            {saving ? "Creating bot…" : `Create ${displayName}`}
          </button>
        </div>
      </form>
    </div>
  );
}

type BotTimelineEntry =
  | {
      kind: "user";
      message: ChatMessage;
      attachments: Attachment[];
      text: string;
    }
  | {
      kind: "turn";
      key: string;
      promptSummary?: string;
      tools: BotTraceStep[];
      subagents: BotSubagentEntry[];
      progressNotes: BotProgressNote[];
      replies: Array<{
        message: ChatMessage;
        text: string;
        attachments: Attachment[];
      }>;
      durationMs?: number;
      autonomous?: boolean;
      createdAt: number;
      running?: boolean;
    };

function buildBotTimelineTurns(params: {
  messages: ChatMessage[];
  workers: SwarmWorker[];
  works: BotWorkItem[];
  subSessions: BotSubSessionSummary[];
  bots: BotProfile[];
  liveTools: Record<string, BotTraceStep>;
  working: boolean;
  toolAttachmentsByReply: Map<string, Attachment[]>;
}): BotTimelineEntry[] {
  const { messages, workers, works, subSessions, bots, liveTools, working, toolAttachmentsByReply } = params;
  const userIndices: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "user" && m.meta?.kind !== "tool_results" && !m.meta?.hidden) userIndices.push(i);
  });

  const timeline: BotTimelineEntry[] = [];
  const consumedWorkIds = new Set<string>();
  const consumedSubIds = new Set<string>();

  const buildTurnBetween = (
    startIdx: number,
    endIdx: number,
    promptCreatedAt: number,
    nextPromptAt: number,
    promptSummary: string | undefined,
    isLast: boolean,
    autonomous = false,
  ): Extract<BotTimelineEntry, { kind: "turn" }> | null => {
    const slice = messages.slice(startIdx, endIdx);
    const stepMap = new Map<string, BotTraceStep>();
    const stepOrder: string[] = [];
    const rawReplies: Array<{
      message: ChatMessage;
      text: string;
      attachments: Attachment[];
      hasToolCall: boolean;
    }> = [];

    const hasToolResultsSoon = (slicePos: number): boolean => {
      for (let j = slicePos + 1; j < slice.length; j++) {
        const nextMsg = slice[j];
        if (nextMsg.meta?.kind === "tool_results" || nextMsg.parts.some((p) => p.type === "tool_result")) return true;
        if (nextMsg.role === "assistant" && !nextMsg.meta?.hidden) return false;
      }
      return false;
    };

    for (let sIdx = 0; sIdx < slice.length; sIdx++) {
      const msg = slice[sIdx];
      if (msg.meta?.hidden && msg.meta?.kind !== "tool_results") continue;
      let msgHasToolCall = false;
      for (const part of msg.parts) {
        if (part.type === "tool_call") {
          msgHasToolCall = true;
          const existing = stepMap.get(part.id);
          if (existing) {
            existing.input = existing.input ?? part.input;
          } else {
            stepOrder.push(part.id);
            stepMap.set(part.id, {
              id: part.id,
              messageId: msg.id,
              name: part.name,
              input: part.input,
              live: isLast && working,
              startedAt: msg.createdAt,
            });
          }
        } else if (part.type === "tool_result") {
          const meta = (part.metadata ?? {}) as Record<string, unknown>;
          const existing = stepMap.get(part.id);
          if (existing) {
            existing.content = part.content;
            existing.isError = part.isError;
            existing.attachments = part.attachments as AttachmentRef[] | undefined;
            existing.metadata = meta;
            existing.deferred = Boolean(meta.deferred);
            existing.messageId = typeof meta.messageId === "string" ? meta.messageId : msg.id;
            existing.input = existing.input ?? meta.toolInput;
            existing.live = false;
          } else {
            stepOrder.push(part.id);
            stepMap.set(part.id, {
              id: part.id,
              messageId: typeof meta.messageId === "string" ? meta.messageId : msg.id,
              deferred: Boolean(meta.deferred),
              name: part.name,
              input: meta.toolInput,
              content: part.content,
              isError: part.isError,
              attachments: part.attachments as AttachmentRef[] | undefined,
              metadata: meta,
              live: false,
            });
          }
        }
      }

      if (msg.role === "assistant" && !msg.meta?.hidden) {
        const text = messageText(msg);
        const directAtts = messageAttachments(msg);
        const turnShots = toolAttachmentsByReply.get(msg.id) ?? [];
        const combinedAtts = [...directAtts, ...turnShots.filter((s) => !directAtts.some((m) => m.path === s.path))];
        if (text.trim() || combinedAtts.length > 0) {
          rawReplies.push({
            message: msg,
            text,
            attachments: combinedAtts,
            hasToolCall: msgHasToolCall || hasToolResultsSoon(sIdx),
          });
        }
      }
    }

    if (isLast && working) {
      for (const live of Object.values(liveTools)) {
        const existing = stepMap.get(live.id);
        if (existing) {
          existing.live = live.live;
          existing.startedAt = existing.startedAt ?? live.startedAt;
          if (!existing.content && live.content) existing.content = live.content;
          if (live.durationMs != null) existing.durationMs = live.durationMs;
          if (live.isError !== undefined) existing.isError = live.isError;
        } else {
          stepOrder.push(live.id);
          stepMap.set(live.id, live);
        }
      }
    }

    const tools = stepOrder.map((id) => stepMap.get(id)!);
    const subagents: BotSubagentEntry[] = [];

    // Match explicit #W works referenced in DelegateWork / AskBack outputs OR in time window
    const mentionedRefs = new Set<string>();
    for (const t of tools) {
      if (t.name === "DelegateWork" || t.name === "AskBack" || t.name === "AnswerWork") {
        const match = String(t.content ?? "").match(/#(W\d+)/g);
        if (match) match.forEach((m) => mentionedRefs.add(m.slice(1).toUpperCase()));
      }
    }
    for (const w of works) {
      const inWindow = w.createdAt >= promptCreatedAt - 2000 && w.createdAt < nextPromptAt;
      if ((mentionedRefs.has(w.workRef.toUpperCase()) || inWindow) && !consumedWorkIds.has(w.workId)) {
        consumedWorkIds.add(w.workId);
        if (w.workerSessionId) consumedSubIds.add(w.workerSessionId);
        subagents.push(workToSubagent(w, bots));
      }
    }

    // Match hidden sub-sessions (Agent / internal workers) created during this turn
    for (const sub of subSessions) {
      if (consumedSubIds.has(sub.id)) continue;
      if (sub.createdAt >= promptCreatedAt - 2000 && sub.createdAt < nextPromptAt) {
        consumedSubIds.add(sub.id);
        subagents.push({
          id: sub.id,
          label: sub.title.replace(/^(?:work #\w+:\s*|group-turn:\s*)/i, ""),
          role: sub.role,
          status: "done",
          toolCount: sub.toolCount,
          durationMs: Math.max(0, sub.updatedAt - sub.createdAt),
          sessionId: sub.id,
        });
      }
    }

    // Attach latest Crew/Swarm workers on the latest turn
    if (isLast && workers.length > 0) {
      for (const w of workers) {
        if (w.sessionId && consumedSubIds.has(w.sessionId)) continue;
        if (w.sessionId) consumedSubIds.add(w.sessionId);
        subagents.push({
          id: `swarm:${w.id}`,
          label: w.label,
          role: w.role,
          status: w.state === "running" || w.state === "queued" ? w.state : w.state === "done" ? "done" : "failed",
          goal: w.progress,
          sessionId: w.sessionId,
        });
      }
    }

    if (!tools.length && !subagents.length && !rawReplies.length) return null;

    // Collapse intermediate multi-step assistant prose inside a turn into `progressNotes`
    // so only the single final synthesized report stays in the main messenger thread.
    const turnRunning = isLast && working;
    const progressNotes: BotProgressNote[] = [];
    const replies: Array<{ message: ChatMessage; text: string; attachments: Attachment[] }> = [];

    if (rawReplies.length > 0) {
      const hasLiveSteps = turnRunning && tools.some((t) => t.live);
      const lastReply = rawReplies[rawReplies.length - 1];
      const holdBackLastAsStage = turnRunning && lastReply.hasToolCall && (tools.length > 0 || hasLiveSteps);
      const splitIndex = holdBackLastAsStage ? rawReplies.length : rawReplies.length - 1;

      const carriedAttachments: Attachment[] = [];
      for (let i = 0; i < splitIndex; i++) {
        const stepReply = rawReplies[i];
        const isStandalone = typeof stepReply.message.meta?.kind === "string"
          && STANDALONE_ASSISTANT_KINDS.has(stepReply.message.meta.kind);
        // Only collapse genuine pre-tool narration into progressNotes; never hide standalone reports or finished replies.
        if (stepReply.hasToolCall && !isStandalone) {
          if (stepReply.text.trim()) {
            progressNotes.push({
              id: stepReply.message.id,
              text: stepReply.text.trim(),
              createdAt: stepReply.message.createdAt,
            });
          }
          for (const att of stepReply.attachments) {
            if (!carriedAttachments.some((x) => (x.path ?? x.id) === (att.path ?? att.id))) {
              carriedAttachments.push(att);
            }
          }
        } else {
          const mergedStepAtts = [...carriedAttachments];
          for (const att of stepReply.attachments) {
            if (!mergedStepAtts.some((x) => (x.path ?? x.id) === (att.path ?? att.id))) {
              mergedStepAtts.push(att);
            }
          }
          carriedAttachments.length = 0;
          replies.push({ message: stepReply.message, text: stepReply.text, attachments: mergedStepAtts });
        }
      }

      if (!holdBackLastAsStage) {
        const mergedAtts = [...carriedAttachments];
        for (const att of lastReply.attachments) {
          if (!mergedAtts.some((x) => (x.path ?? x.id) === (att.path ?? att.id))) {
            mergedAtts.push(att);
          }
        }
        replies.push({ message: lastReply.message, text: lastReply.text, attachments: mergedAtts });
      }
    }

    const firstActivityTs = slice[0]?.createdAt ?? promptCreatedAt;
    const lastActivityTs = replies[replies.length - 1]?.message.createdAt
      ?? slice[slice.length - 1]?.createdAt
      ?? firstActivityTs;
    const spanMs = firstActivityTs > 0 && lastActivityTs >= firstActivityTs ? lastActivityTs - firstActivityTs : 0;

    return {
      kind: "turn",
      key: slice[0]?.id ?? `turn-${startIdx}`,
      promptSummary,
      tools,
      subagents,
      progressNotes,
      replies,
      durationMs: spanMs,
      autonomous,
      createdAt: replies[0]?.message.createdAt ?? slice[0]?.createdAt ?? promptCreatedAt,
      running: turnRunning,
    };
  };

  /** Splits autonomous runs (before the first user message or separate background routine wakes after a reply). */
  const pushAutonomousSegments = (
    startIdx: number,
    endIdx: number,
    windowStartTs: number,
    promptSummary: string | undefined,
    finalSegment: boolean,
    firstIsAutonomous: boolean,
  ) => {
    if (startIdx >= endIdx) return;
    const splitStarts: number[] = [startIdx];
    let sawTerminalReply = false;
    let splitOnNext = false;
    let lastTerminalTs = 0;

    const followsToolResults = (idx: number): boolean => {
      for (let j = idx + 1; j < endIdx; j++) {
        const nextMsg = messages[j];
        if (nextMsg.meta?.kind === "tool_results" || nextMsg.parts.some((p) => p.type === "tool_result")) return true;
        if (nextMsg.role === "assistant" && !nextMsg.meta?.hidden) return false;
      }
      return false;
    };

    for (let i = startIdx; i < endIdx; i++) {
      const m = messages[i];
      if (m.role === "user" && m.meta?.hidden && m.meta?.kind !== "tool_results") {
        if (sawTerminalReply) splitOnNext = true;
        continue;
      }
      if (m.meta?.hidden && m.meta?.kind !== "tool_results") continue;
      if (m.meta?.kind === "tool_results") continue;
      if (m.role === "assistant") {
        const isStandalone = typeof m.meta?.kind === "string" && STANDALONE_ASSISTANT_KINDS.has(m.meta.kind);
        const isTerminal = isStandalone || (!m.parts.some((p) => p.type === "tool_call") && !followsToolResults(i));
        const hasText = Boolean(messageText(m).trim());
        if (splitOnNext || (isStandalone && i > splitStarts[splitStarts.length - 1]) || (sawTerminalReply && m.createdAt - lastTerminalTs >= 45_000)) {
          splitStarts.push(i);
          sawTerminalReply = false;
          splitOnNext = false;
        }
        if (isTerminal && hasText) {
          sawTerminalReply = true;
          lastTerminalTs = m.createdAt;
        }
      }
    }

    for (let s = 0; s < splitStarts.length; s++) {
      const segStart = splitStarts[s];
      const segEnd = s + 1 < splitStarts.length ? splitStarts[s + 1] : endIdx;
      const segStartTs = s === 0 ? windowStartTs : (messages[segStart]?.createdAt ?? windowStartTs);
      const segNextTs = segEnd < messages.length ? messages[segEnd].createdAt : Infinity;
      const turn = buildTurnBetween(
        segStart,
        segEnd,
        segStartTs,
        segNextTs,
        s === 0 ? promptSummary : undefined,
        finalSegment && s === splitStarts.length - 1,
        s > 0 || firstIsAutonomous,
      );
      if (turn) timeline.push(turn);
    }
  };

  if (userIndices.length === 0) {
    pushAutonomousSegments(0, messages.length, 0, undefined, true, true);
    return timeline;
  }

  if (userIndices[0] > 0) {
    pushAutonomousSegments(0, userIndices[0], 0, undefined, false, true);
  }

  for (let u = 0; u < userIndices.length; u++) {
    const idx = userIndices[u];
    const userMsg = messages[idx];
    const uText = messageText(userMsg);
    timeline.push({
      kind: "user",
      message: userMsg,
      attachments: messageAttachments(userMsg),
      text: uText,
    });
    const nextIdx = u + 1 < userIndices.length ? userIndices[u + 1] : messages.length;
    pushAutonomousSegments(idx + 1, nextIdx, userMsg.createdAt, uText, u === userIndices.length - 1, false);
  }
  return timeline;
}

function BotConversation({
  bot,
  bots,
  groups = [],
  sessions = [],
  config,
  session,
  compactRoster,
  onSave,
  onPatch,
  onRemove,
  onSelectBot,
  onSelectGroup,
  onShowSidebar,
  onOpenChat,
  onOpenSettings,
  onOpenSettingsSection,
  onOpenUsage,
  onSwitchToCrew,
  onRefreshBots,
  onRunResult,
  surface = "bots",
  modeSwitcher,
  externalCall,
}: {
  bot: BotProfile;
  bots: BotProfile[];
  groups?: BotGroup[];
  sessions?: Session[];
  config?: Config | null;
  session?: Session;
  compactRoster?: React.ReactNode;
  onSave: (id: string, notes: string) => Promise<void>;
  onPatch?: (id: string, patch: BotPatchPayload) => Promise<BotProfile | void>;
  onRemove: (id: string) => Promise<void>;
  onSelectBot?: (id: string) => void;
  onSelectGroup?: (id: string) => void;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  onOpenSettings?: () => void;
  onOpenSettingsSection?: (section?: string) => void;
  onOpenUsage?: () => void;
  onSwitchToCrew?: (botId?: string) => void;
  onRefreshBots?: () => void;
  onRunResult: (botId: string, sessionId: string) => void;
  surface?: "bots" | "dot";
  modeSwitcher?: React.ReactNode;
  externalCall?: ReturnType<typeof useDotCall>;
}) {
  const isDot = surface === "dot";
  const connHealth = useConnectionHealth();
  const onRefreshBotsRef = useRef(onRefreshBots);
  onRefreshBotsRef.current = onRefreshBots;
  const appearance = botAppearance(bot);
  const template = templateForRole(bot.role);
  const botCapabilities = bot.capabilities ?? defaultCapsForRole(bot.role);
  const teammates = useMemo(
    () => (bot.isolated || !botCapabilities.includes("delegate"))
      ? []
      : bots.filter((other) => other.id !== bot.id && !other.isolated),
    [bots, bot.id, bot.isolated, botCapabilities],
  );

  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(Boolean(session?.id ?? bot.sessionId));
  const [detailError, setDetailError] = useState<string>();
  const [liveUsage, setLiveUsage] = useState<LiveRunUsage | null>(null);
  const [liveProgress, setLiveProgress] = useState<RunProgress | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const [lightboxFallback, setLightboxFallback] = useState(false);
  const [lightboxFailed, setLightboxFailed] = useState(false);
  const [browserExpanded, setBrowserExpanded] = useState(false);
  const [liveBrowser, setLiveBrowser] = useState<BrowserLiveState | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const [shareChromeTab, setShareChromeTab] = useState<"share" | "install">();
  const [useChromeTab, setUseChromeTab] = useState(false);
  const [importedBanner, setImportedBanner] = useState<ImportedTabInfo | null>(null);
  const [pendingOfferCount, setPendingOfferCount] = useState(0);
  const [statusNotice, setStatusNotice] = useState<string>();
  const [optimisticUsers, setOptimisticUsers] = useState<ChatMessage[]>([]);
  const [askQueue, setAskQueue] = useState<AskRequest[]>([]);
  const ask = askQueue[0] ?? null;
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [diffToken, setDiffToken] = useState(0);
  const [inspector, setInspector] = useState<InspectorTab | null>(null);
  const [dotActivityNonce, setDotActivityNonce] = useState(0);
  const [dotActiveWorks, setDotActiveWorks] = useState(0);
  const [dotWaitingWorks, setDotWaitingWorks] = useState(0);
  const [dotInspectTrace, setDotInspectTrace] = useState<{ sessionId: string; label?: string } | null>(null);
  const [detailsTab, setDetailsTab] = useState<DetailsTab>("overview");
  const internalDotCall = useDotCall({
    botId: bot.id,
    enabled: isDot && !externalCall,
    onCallEnded: () => {
      void loadSessionDetail();
      setDotActivityNonce((n) => n + 1);
    },
  });
  const dotCall = externalCall ?? internalDotCall;
  const detailsPill = useSlidingPill<HTMLDivElement>(inspector === "details" ? detailsTab : undefined);
  const [workspaceTab, setWorkspaceTab] = useState<BotWorkspaceTab>("files");
  const [inspectorWidth, setInspectorWidth] = useState(420);
  const [routineDraft, setRoutineDraft] = useState<string | undefined>(undefined);
  const [modelSignal, setModelSignal] = useState(0);
  const [watch, setWatch] = useState<BotWatch | null>(null);
  const [routines, setRoutines] = useState<Automation[]>([]);
  const [works, setWorks] = useState<BotWorkItem[]>([]);
  const [workNotes, setWorkNotes] = useState<Array<{ id: string; fromName: string; text: string; createdAt: number }>>([]);
  const [subSessions, setSubSessions] = useState<BotSubSessionSummary[]>([]);
  const [liveTools, setLiveTools] = useState<Record<string, BotTraceStep>>({});
  const [openWorkTraces, setOpenWorkTraces] = useState<Set<string>>(() => new Set());
  const [expandedOldReports, setExpandedOldReports] = useState<Set<string>>(() => new Set());
  const [memoryRefresh, setMemoryRefresh] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedSkillMsgId, setSavedSkillMsgId] = useState<string | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);

  // Profile editor state
  const [pName, setPName] = useState(bot.name);
  const [pRole, setPRole] = useState(bot.role);
  const [pNotes, setPNotes] = useState(bot.notes ?? "");
  const [pCaps, setPCaps] = useState<BotCapability[]>(botCapabilities);
  const [pApproval, setPApproval] = useState<BotApprovalPolicy>(bot.approvalPolicy ?? "auto");
  const [pCwd, setPCwd] = useState(bot.cwd ?? "");
  const [pIsolated, setPIsolated] = useState(Boolean(bot.isolated));
  const [pChief, setPChief] = useState(Boolean(bot.isChief));
  const [pProactiveEnabled, setPProactiveEnabled] = useState(Boolean(bot.proactive?.enabled));
  const [pProactiveInterval, setPProactiveInterval] = useState<BotProactiveInterval>(bot.proactive?.intervalMinutes ?? 180);
  const [pProactiveFocus, setPProactiveFocus] = useState(bot.proactive?.focus ?? "");
  const [checkingProactive, setCheckingProactive] = useState(false);
  const [proactiveFeedback, setProactiveFeedback] = useState<string>();
  const [savingProfile, setSavingProfile] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [globalRouting, setGlobalRouting] = useState<BotRoutingConfig | null>(null);
  const [autoDefaults, setAutoDefaults] = useState<Partial<Record<BotModelTier, BotTierBinding>>>({});

  useEffect(() => {
    let active = true;
    void api.fetchBotRouting().then((res) => {
      if (!active) return;
      setGlobalRouting(res.routing);
      setAutoDefaults(res.autoDefaults ?? {});
    }).catch(() => undefined);
    return () => { active = false; };
  }, [bot.id]);

  const voice = useVoiceRecorder({
    onTranscript: (spoken) => {
      setDraft((cur) => (cur.trimEnd() ? `${cur.trimEnd()} ${spoken}` : spoken));
      composerRef.current?.focus();
    },
    onError: (msg) => setSendError(msg),
  });

  const threadRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const attachFileRef = useRef<HTMLInputElement>(null);
  const attachMediaRef = useRef<HTMLInputElement>(null);
  const attachWrapRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const [followBottom, setFollowBottom] = useState(true);
  const followBottomRef = useRef(true);
  const botLastMetricsRef = useRef<ScrollMetrics | null>(null);
  const botProgrammaticUntilRef = useRef(0);
  const botUserUpUntilRef = useRef(0);
  const botTouchStartYRef = useRef<number | null>(null);
  const setBotFollow = useCallback((next: boolean) => {
    followBottomRef.current = next;
    setFollowBottom(next);
  }, []);
  const pinBotToBottom = useCallback((el: HTMLDivElement) => {
    botProgrammaticUntilRef.current = performance.now() + 140;
    el.scrollTop = computeBottomScrollTop(el);
    botLastMetricsRef.current = readScrollMetrics(el);
  }, []);
  const [olderMessages, setOlderMessages] = useState<ChatMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const botPrependRef = useRef<{ height: number; top: number } | undefined>(undefined);
  const botHistoryRequestedRef = useRef<string | undefined>(undefined);
  const botOlderExhaustedRef = useRef(false);
  const botUserBrowsedUpRef = useRef(false);

  const sessionId = session?.id ?? bot.sessionId;
  const working = sending || Boolean(detail?.running) || session?.status === "working";
  const binding = resolveActiveBinding(config, bot.providerId, bot.model);

  useEffect(() => {
    setPName(bot.name);
    setPRole(bot.role);
    setPNotes(bot.notes ?? "");
    setPCaps(bot.capabilities ?? defaultCapsForRole(bot.role));
    setPApproval(bot.approvalPolicy ?? "auto");
    setPCwd(bot.cwd ?? "");
    setPIsolated(Boolean(bot.isolated));
    setPChief(Boolean(bot.isChief));
    setPProactiveEnabled(Boolean(bot.proactive?.enabled));
    setPProactiveInterval(bot.proactive?.intervalMinutes ?? 180);
    setPProactiveFocus(bot.proactive?.focus ?? "");
    setProactiveFeedback(undefined);
    setConfirmRemove(false);
    setSavedNotice(false);
    setSavedSkillMsgId(null);
    setSendError(undefined);
    setRoutineDraft(undefined);
    setAttachments([]);
    setAttachOpen(false);
    setLightbox(null);
  }, [
    bot.id, bot.name, bot.role, bot.notes, bot.capabilities, bot.approvalPolicy, bot.cwd,
    bot.isolated, bot.isChief, bot.proactive?.enabled, bot.proactive?.intervalMinutes, bot.proactive?.focus,
  ]);

  useEffect(() => {
    setLightboxFallback(false);
    setLightboxFailed(false);
  }, [lightbox?.path, sessionId]);

  useEffect(() => {
    setImportedBanner(null);
    setPendingOfferCount(0);
    setUseChromeTab(false);
  }, [bot.id]);

  useEffect(() => {
    let active = true;
    const pollOffers = () => {
      if (document.visibilityState === "hidden") return;
      void api.socialTabStatus(bot.id)
        .then((res) => { if (active) setPendingOfferCount(res.offers.length); })
        .catch(() => undefined);
    };
    pollOffers();
    const timer = window.setInterval(pollOffers, 4_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [bot.id]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setLightbox(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [lightbox]);

  useEffect(() => {
    if (!attachOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!attachWrapRef.current?.contains(event.target as Node)) setAttachOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [attachOpen]);

  useEffect(() => {
    const pendingVideos = attachments.filter((a) => a.kind === "video" && a.meta?.processing);
    if (!pendingVideos.length) return;
    const timer = window.setInterval(() => {
      void Promise.all(pendingVideos.map((a) => api.attachmentStatus(a.id).catch(() => null))).then((results) => {
        const ready = results.filter((r): r is { pending: false; attachment: Attachment } => Boolean(r && !r.pending && r.attachment));
        if (!ready.length) return;
        const byId = new Map(ready.map((r) => [r.attachment.id, r.attachment]));
        setAttachments((prev) => prev.map((item) => byId.get(item.id) ?? item));
      });
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [attachments]);

  const loadMonitorMeta = useCallback(async () => {
    try {
      const [nextWatch, nextWorks, nextRoutines] = await Promise.all([
        api.botWatch(bot.id).catch(() => null),
        api.botWorks(bot.id).catch(() => ({ works: [], notes: [], subSessions: [] })),
        api.botRoutines(bot.id).catch(() => [] as Automation[]),
      ]);
      setWatch(nextWatch);
      setWorks(nextWorks.works);
      setWorkNotes(nextWorks.notes);
      setSubSessions(nextWorks.subSessions ?? []);
      setRoutines(nextRoutines);
    } catch { /* ignore */ }
  }, [bot.id]);

  useEffect(() => {
    void loadMonitorMeta();
    const timer = setInterval(() => {
      if (!document.hidden) void loadMonitorMeta();
    }, 20_000);
    return () => clearInterval(timer);
  }, [loadMonitorMeta]);

  useEffect(() => {
    if (session?.id && session.unread) {
      void api.patchSession(session.id, { unread: false }).catch(() => undefined);
    }
  }, [session?.id, session?.unread]);

  useEffect(() => {
    setDetail(null);
    setLoadingDetail(Boolean(sessionId));
    setDetailError(undefined);
    setOlderMessages([]);
    setOlderCursor(undefined);
    setLoadingOlder(false);
    botPrependRef.current = undefined;
    botHistoryRequestedRef.current = undefined;
    botOlderExhaustedRef.current = false;
    botUserBrowsedUpRef.current = false;
    setBrowserExpanded(false);
    setLiveBrowser(undefined);
    setLiveUsage(null);
    setLiveProgress(null);
    setLiveTools({});
    setOptimisticUsers([]);
    setAskQueue([]);
    setApproval(null);
    setStatusNotice(undefined);
    botLastMetricsRef.current = null;
    botProgrammaticUntilRef.current = 0;
    botUserUpUntilRef.current = 0;
    botTouchStartYRef.current = null;
    setBotFollow(true);
  }, [sessionId, bot.id, setBotFollow]);

  const loadSessionDetail = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) {
      setDetail(null);
      setLoadingDetail(false);
      setDetailError(undefined);
      return;
    }
    setDetailError(undefined);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const next = await api.session(sessionId, "recent", signal);
        if (signal?.aborted) return;
        setDetail(next);
        setLoadingDetail(false);
        setDetailError(undefined);
        setLiveUsage(next.liveUsage ?? null);
        setLiveProgress(next.progress ?? null);
        setAskQueue(next.ask ? [next.ask] : []);
        setApproval(next.approval ?? null);
        if (next.activeTools?.length) {
          setLiveTools((prev) => {
            const copy = { ...prev };
            for (const t of next.activeTools ?? []) {
              if (!copy[t.id]) {
                copy[t.id] = { id: t.id, name: t.name, input: t.input, live: true, startedAt: t.startedAt };
              }
            }
            return copy;
          });
        }
        if (next.browser) setLiveBrowser(next.browser);
        if (!botOlderExhaustedRef.current) {
          setOlderCursor((prev) => prev ?? next.before);
        }
        return;
      } catch (err) {
        if (signal?.aborted || (err as Error).name === "AbortError") return;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
          if (signal?.aborted) return;
          continue;
        }
        setLoadingDetail(false);
        setDetailError(err instanceof Error ? err.message : "Could not load conversation.");
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (bot.proactive?.onboardingDoneAt) return;
    if (ONBOARDING_TRIGGERED.has(bot.id)) return;
    if (sessionId && (!detail || detail.session.id !== sessionId)) return;
    if (detail && (detail.messages.length > 0 || detail.running)) return;
    ONBOARDING_TRIGGERED.add(bot.id);
    let cancelled = false;
    void api.triggerBotOnboarding(bot.id).then((res) => {
      if (cancelled) return;
      if (res.sessionId) onRunResult(bot.id, res.sessionId);
      onRefreshBotsRef.current?.();
      void loadSessionDetail();
    }).catch(() => {
      ONBOARDING_TRIGGERED.delete(bot.id);
    });
    return () => { cancelled = true; };
  }, [bot.id, bot.proactive?.onboardingDoneAt, sessionId, detail, onRunResult, loadSessionDetail]);

  const loadOlderBotMessages = useCallback(async () => {
    if (!sessionId || !olderCursor || loadingOlder) return;
    if (botHistoryRequestedRef.current === olderCursor) return;
    const cursor = olderCursor;
    botUserBrowsedUpRef.current = true;
    setFollowBottom(false);
    const el = threadRef.current;
    if (el) botPrependRef.current = { height: el.scrollHeight, top: el.scrollTop };
    botHistoryRequestedRef.current = cursor;
    setLoadingOlder(true);
    try {
      const page = await api.history(sessionId, { before: cursor });
      setOlderMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...page.messages.filter((m) => !seen.has(m.id)), ...prev];
      });
      botOlderExhaustedRef.current = !page.before;
      setOlderCursor(page.before);
    } catch {
      botHistoryRequestedRef.current = undefined;
    } finally {
      setLoadingOlder(false);
    }
  }, [sessionId, olderCursor, loadingOlder]);

  useEffect(() => {
    const controller = new AbortController();
    void loadSessionDetail(controller.signal);
    if (!sessionId) return () => controller.abort();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void loadSessionDetail(controller.signal);
      }, 280);
    };
    let lastSseActivityAt = Date.now();
    const handleFrame = (raw: MessageEvent) => {
      lastSseActivityAt = Date.now();
      let needsRefresh = true;
      try {
        const parsed = JSON.parse(raw.data) as Partial<BrowserLiveState> & {
          type?: string;
          usage?: LiveRunUsage;
          progress?: RunProgress;
          callId?: string;
          name?: string;
          input?: unknown;
          result?: { content: string; isError?: boolean };
          durationMs?: number;
        };
        if (parsed.type === "run.usage" && parsed.usage) {
          setLiveUsage(parsed.usage);
          needsRefresh = false;
        } else if (parsed.type === "run.progress" && parsed.progress) {
          setLiveProgress(parsed.progress);
          needsRefresh = false;
        } else if (parsed.type === "message.delta" || parsed.type === "message.thinking") {
          needsRefresh = false;
        } else if (parsed.type === "tool.start" && parsed.callId && parsed.name) {
          needsRefresh = false;
          setLiveTools((prev) => ({
            ...prev,
            [parsed.callId!]: {
              id: parsed.callId!,
              name: parsed.name!,
              input: parsed.input,
              live: true,
              startedAt: Date.now(),
            },
          }));
        } else if (parsed.type === "tool.end" && parsed.callId) {
          setLiveTools((prev) => {
            const cur = prev[parsed.callId!];
            return {
              ...prev,
              [parsed.callId!]: {
                id: parsed.callId!,
                name: cur?.name ?? parsed.name ?? "Tool",
                input: cur?.input,
                content: parsed.result?.content ?? "",
                isError: parsed.result?.isError,
                live: false,
                startedAt: cur?.startedAt,
                durationMs: parsed.durationMs,
              },
            };
          });
        } else if (parsed.type === "turn.end") {
          setLiveUsage(null);
          setLiveProgress(null);
          setLiveTools({});
          setOptimisticUsers([]);
          setAskQueue([]);
          setApproval(null);
          setDiffToken((n) => n + 1);
          setMemoryRefresh((n) => n + 1);
          void loadMonitorMeta();
          onRefreshBotsRef.current?.();
        } else if (parsed.type === "ask.request") {
          needsRefresh = false;
          const req = parsed as unknown as AskRequest;
          if (req.requestId) {
            setAskQueue((prev) => prev.some((q) => q.requestId === req.requestId) ? prev : [...prev, req]);
            setBotFollow(true);
          }
        } else if (parsed.type === "approval.request") {
          needsRefresh = false;
          const req = parsed as unknown as ApprovalRequest;
          if (req.requestId) {
            setApproval(req);
            setBotFollow(true);
          }
        } else if (parsed.type === "browser.state") {
          needsRefresh = false;
          setLiveBrowser({
            open: Boolean(parsed.open),
            url: parsed.url,
            title: parsed.title,
            profileLabel: parsed.profileLabel,
            tabs: parsed.tabs,
            activeTabId: parsed.activeTabId,
            activeBrowserId: parsed.activeBrowserId,
            browserCount: parsed.browserCount,
            lastAction: parsed.lastAction,
            recentActions: parsed.recentActions,
            thumbAt: parsed.thumbAt,
            attentionReason: parsed.attentionReason,
          });
          if (parsed.open && parsed.attentionReason) {
            setInspector("browser");
          }
        }
      } catch { /* ignore */ }
      if (needsRefresh) scheduleRefresh();
    };
    const source = openResilientEventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events`, {
      staleTimeoutMs: 75_000,
      onOpen: (reconnected) => {
        if (reconnected) {
          void loadSessionDetail(controller.signal);
          void loadMonitorMeta();
        }
      },
      onMessage: handleFrame,
      events: { chorux: handleFrame },
    });
    const offResume = onClientResume(() => {
      void loadSessionDetail(controller.signal);
      void loadMonitorMeta();
    });
    const poll = setInterval(() => {
      // SSE drives live updates; only poll as a slow safety net when visible and SSE has been quiet.
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() - lastSseActivityAt < 15_000) return;
      void loadSessionDetail(controller.signal);
    }, 20_000);

    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      offResume();
      source.close();
    };
  }, [sessionId, loadSessionDetail, loadMonitorMeta]);

  const messages = useMemo(() => {
    const recent = detail?.messages ?? [];
    const recentIds = new Set(recent.map((m) => m.id));
    const base = [...olderMessages.filter((m) => !recentIds.has(m.id)), ...recent];
    const withFlight = detail?.inFlight && !base.some((m) => m.id === detail.inFlight?.id)
      ? [...base, detail.inFlight]
      : base;
    const pendingOpt = optimisticUsers.filter((opt) => {
      const optText = messageText(opt).trim();
      return !withFlight.some((m) =>
        m.role === "user"
        && m.createdAt >= opt.createdAt - 10_000
        && messageText(m).trim() === optText,
      );
    });
    return pendingOpt.length ? [...withFlight, ...pendingOpt] : withFlight;
  }, [detail, olderMessages, optimisticUsers]);

  const toolAttachmentsByReply = useMemo(() => {
    const byReply = new Map<string, Attachment[]>();
    let lastReplyId: string | undefined;
    let bucket: Attachment[] = [];
    const flush = () => {
      if (lastReplyId && bucket.length) byReply.set(lastReplyId, bucket.slice(0, 16));
      lastReplyId = undefined;
      bucket = [];
    };
    for (const msg of messages) {
      if (msg.role === "user" && msg.meta?.kind !== "tool_results" && !msg.meta?.hidden) flush();
      if (msg.role === "assistant" && !msg.meta?.hidden
        && (Boolean(messageText(msg).trim()) || messageAttachments(msg).length > 0)) {
        lastReplyId = msg.id;
      }
      for (const part of msg.parts) {
        if (part.type !== "tool_result") continue;
        for (const ref of part.attachments ?? []) {
          if (ref.kind !== "image" && (part.name === "Read" || part.isError)) continue;
          if (!bucket.some((item) => item.path === ref.path)) {
            bucket.push({
              id: `tool-${part.id}-${bucket.length}`,
              kind: ref.kind === "image" || ref.kind === "video" || ref.kind === "audio" || ref.kind === "pdf" ? ref.kind : "text",
              name: ref.label ?? baseName(ref.path),
              path: ref.path,
            });
          }
        }
      }
    }
    flush();
    return byReply;
  }, [messages]);

  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el || !botPrependRef.current) return;
    botProgrammaticUntilRef.current = performance.now() + 140;
    el.scrollTop = botPrependRef.current.top + el.scrollHeight - botPrependRef.current.height;
    botLastMetricsRef.current = readScrollMetrics(el);
    botPrependRef.current = undefined;
    setBotFollow(false);
  }, [messages.length, olderCursor, setBotFollow]);

  useLayoutEffect(() => {
    fitTextareaHeight(composerRef.current);
  }, [draft]);

  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el || !followBottomRef.current || botPrependRef.current) return;
    pinBotToBottom(el);
  }, [messages, liveTools, working, works, workNotes, approval, ask, statusNotice, followBottom, pinBotToBottom]);

  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    let frame: number | undefined;
    const fit = () => {
      if (!followBottomRef.current || botPrependRef.current) return;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (followBottomRef.current && !botPrependRef.current && threadRef.current) {
          pinBotToBottom(threadRef.current);
        }
      });
    };
    const resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(el);
    const mutationObserver = new MutationObserver(fit);
    mutationObserver.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [sessionId, bot.id, messages.length, pinBotToBottom]);

  const filteredMentions = useMemo(() => {
    if (mentionQuery === null || teammates.length === 0) return [];
    const q = mentionQuery.toLowerCase();
    return teammates.filter((t) => !q || t.name.toLowerCase().includes(q) || t.role.toLowerCase().includes(q));
  }, [mentionQuery, teammates]);

  function updateDraft(next: string, cursorPos?: number) {
    setDraft(next);
    const pos = cursorPos ?? next.length;
    const slice = next.slice(0, pos);
    const match = slice.match(/(?:^|\s)@([A-Za-z0-9_.-]*)$/);
    if (match && teammates.length > 0) {
      setMentionQuery(match[1]);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }
  }

  function insertMention(name: string) {
    const el = composerRef.current;
    const pos = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    const after = draft.slice(pos);
    const replacedBefore = before.replace(/(^|\s)@[A-Za-z0-9_.-]*$/, `$1@${name} `);
    const updated = replacedBefore + after;
    setDraft(updated);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(replacedBefore.length, replacedBefore.length);
      }
    });
  }

  async function patchBot(patch: BotPatchPayload) {
    if (onPatch) {
      await onPatch(bot.id, patch);
      return;
    }
    await api.patchBot(bot.id, patch);
  }

  async function resolveUploadSessionId(): Promise<string> {
    if (sessionId) return sessionId;
    const createdId = await api.ensureBotSession(bot.id);
    onRunResult(bot.id, createdId);
    return createdId;
  }

  async function uploadBotFiles(files: UploadCandidate[]) {
    if (!files.length) return;
    setUploading(true);
    setSendError(undefined);
    try {
      const targetSessionId = await resolveUploadSessionId();
      const added = await api.upload(targetSessionId, files);
      setAttachments((prev) => [...prev, ...added]);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not attach files");
    } finally {
      setUploading(false);
    }
  }

  async function attachBotFolder() {
    setAttachOpen(false);
    const selected = await chooseWorkspaceFolder("Attach folder for bot");
    if (!selected) return;
    setUploading(true);
    setSendError(undefined);
    try {
      const targetSessionId = await resolveUploadSessionId();
      const attachment = await api.folderAttachment(targetSessionId, selected);
      setAttachments((prev) => [...prev, attachment]);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not attach folder");
    } finally {
      setUploading(false);
    }
  }

  async function continueBrowser() {
    if (working || sending) return;
    try {
      const result = await api.continueBotBrowser(bot.id);
      if (result.resumed) {
        setStatusNotice("Resuming mission…");
        void loadMonitorMeta();
      } else {
        await sendMessage("I finished in the built-in browser — please inspect the page and continue.");
      }
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "Unable to continue.");
    }
  }

  async function sendMessage(text?: string) {
    const content = (text ?? draft).trim();
    const attached = text ? [] : attachments;
    if ((!content && attached.length === 0) || sending || uploading) return;
    setSending(true);
    setSendError(undefined);
    setStatusNotice(undefined);
    botUserBrowsedUpRef.current = false;
    setBotFollow(true);
    if (threadRef.current) pinBotToBottom(threadRef.current);
    if (isDot && dotCall.isActive && content && attached.length === 0) {
      if (!text) {
        setDraft("");
        setMentionQuery(null);
      }
      dotCall.injectText(content, true);
      setSending(false);
      return;
    }
    const optimisticId = `local_bot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const optimisticMsg: ChatMessage = {
      id: optimisticId,
      sessionId: sessionId ?? bot.id,
      role: "user",
      createdAt: Date.now(),
      parts: [
        ...(content ? [{ type: "text" as const, text: content }] : []),
        ...attached.map((attachment) => ({ type: "attachment" as const, attachment })),
      ],
      meta: { kind: "optimistic" },
    };
    setOptimisticUsers((cur) => [...cur, optimisticMsg]);
    if (!text) {
      setDraft("");
      setAttachments([]);
      setMentionQuery(null);
    }
    try {
      const result = await api.runBot(bot.id, {
        ...(content ? { message: content } : {}),
        mode: "auto",
        ...(useChromeTab ? { useChromeTab: true } : {}),
        ...(attached.length ? { attachments: attached } : {}),
      });
      setUseChromeTab(false);
      onRunResult(bot.id, result.sessionId);
      await loadSessionDetail();
      if (!result.steered) {
        setOptimisticUsers((cur) => cur.filter((m) => m.id !== optimisticId));
      }
    } catch (err) {
      setOptimisticUsers((cur) => cur.filter((m) => m.id !== optimisticId));
      setSendError(err instanceof Error ? err.message : "Could not send message to bot");
      if (!text) {
        setDraft(content);
        if (attached.length) setAttachments((cur) => [...attached, ...cur]);
      }
    } finally {
      setSending(false);
    }
  }

  async function answerBotAsk(request: AskRequest, answers: string[]) {
    if (!sessionId) return;
    setAskQueue((prev) => prev.filter((q) => q.requestId !== request.requestId));
    try {
      await api.answer(sessionId, request, answers);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not submit answer");
    }
  }

  async function decideBotApproval(
    request: ApprovalRequest,
    decision: boolean | "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) {
    if (!sessionId) return;
    setApproval(null);
    try {
      await api.approve(sessionId, request.requestId, decision, opts);
      if (decision === "session") setStatusNotice(`Allowed for session${opts?.pattern ? `: ${opts.pattern}` : ""}`);
      else if (decision === "always") setStatusNotice(opts?.trustPath ? `Trusted folder: ${opts.trustPath}` : `Saved rule: ${opts?.pattern ?? request.title}`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Approval failed");
    }
  }

  async function handleCopy(id: string, text: string) {
    if (await copyText(text)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1400);
    }
  }

  function openDetails(tab: DetailsTab = "overview") {
    setDetailsTab(tab);
    setInspector("details");
  }

  function openRoutineFromPrompt(prompt?: string) {
    setRoutineDraft(prompt?.trim() || undefined);
    openDetails("routines");
  }

  async function handleBotReaction(messageId: string, reaction: string) {
    if (!sessionId) return;
    const prevDetail = detail;
    setDetail((cur) => cur ? { ...cur, messages: applyOptimisticReaction(cur.messages, messageId, reaction) } : cur);
    try {
      await api.reactMessage(sessionId, messageId, reaction);
    } catch (err) {
      setDetail(prevDetail);
      setSendError(err instanceof Error ? err.message : "Could not save reaction");
    }
  }

  async function saveMessageAsSkill(messageId: string, prompt: string) {
    const firstLine = prompt.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() || `${bot.name} workflow`;
    const skillName = `${bot.name}-${firstLine.slice(0, 28)}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || `${bot.role}-playbook`;
    try {
      await api.saveBotSkill(bot.id, {
        name: skillName,
        description: `Reusable workflow saved from ${bot.name}: ${firstLine.slice(0, 120)}`,
        prompt,
      });
      setSavedSkillMsgId(messageId);
      void loadMonitorMeta();
      setTimeout(() => setSavedSkillMsgId((cur) => (cur === messageId ? null : cur)), 2500);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not save workflow as skill");
    }
  }

  function retryLastPrompt(beforeMessageId: string) {
    const idx = messages.findIndex((m) => m.id === beforeMessageId);
    const prevUser = [...messages.slice(0, idx)].reverse().find((m) => m.role === "user");
    if (!prevUser) return;
    const text = messageText(prevUser);
    if (text) void sendMessage(text);
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (filteredMentions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIdx((idx) => (idx + 1) % filteredMentions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIdx((idx) => (idx - 1 + filteredMentions.length) % filteredMentions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertMention(filteredMentions[mentionIdx].name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  }

  async function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    setSavingProfile(true);
    setSavedNotice(false);
    try {
      if (onPatch) {
        await onPatch(bot.id, {
          name: pName.trim() || bot.name,
          role: pRole,
          cwd: pCwd.trim() || null,
          capabilities: pIsolated ? pCaps.filter((c) => c !== "delegate") : pCaps,
          approvalPolicy: pApproval,
          isolated: pIsolated,
          isChief: Boolean(pChief && !pIsolated),
          notes: pNotes,
          proactive: {
            enabled: pProactiveEnabled,
            intervalMinutes: pProactiveInterval,
            focus: pProactiveFocus.trim() || null,
          },
        });
      } else {
        await onSave(bot.id, pNotes);
      }
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    } finally {
      setSavingProfile(false);
    }
  }

  async function runProactiveCheckNow() {
    if (checkingProactive) return;
    setCheckingProactive(true);
    setProactiveFeedback(undefined);
    try {
      const res = await api.checkBotProactive(bot.id);
      if (res.outcome === "updated") {
        setProactiveFeedback("New update posted to thread.");
      } else if (res.outcome === "nothing_new") {
        setProactiveFeedback("Checked — nothing urgent right now.");
      } else if (res.outcome === "skipped") {
        setProactiveFeedback(res.summary || "Skipped while busy.");
      } else {
        setProactiveFeedback(res.summary || "Check failed.");
      }
      onRefreshBotsRef.current?.();
      await loadSessionDetail();
    } catch (err) {
      setProactiveFeedback(err instanceof Error ? err.message : "Proactive check failed.");
    } finally {
      setCheckingProactive(false);
    }
  }

  function toggleInspector(tab: InspectorTab) {
    setInspector((cur) => (cur === tab ? null : tab));
  }

  const workers = detail?.swarm?.workers ?? [];
  const timelineTurns = useMemo(
    () => buildBotTimelineTurns({
      messages,
      workers,
      works,
      subSessions,
      bots,
      liveTools,
      working,
      toolAttachmentsByReply,
    }),
    [messages, workers, works, subSessions, bots, liveTools, working, toolAttachmentsByReply],
  );
  const standaloneSubSessions = useMemo(
    () => subSessions.filter((s) => !works.some((w) => w.workerSessionId === s.id)),
    [subSessions, works],
  );
  const runsCount = workers.length + works.length + workNotes.length + standaloneSubSessions.length;
  const hasWorkspaceTools = runsCount > 0 || botCapabilities.includes("files") || botCapabilities.includes("terminal");
  const suggestions = (!working && detail?.suggestions?.length) ? detail.suggestions : [];
  const activeTool = detail?.activeTools?.[0];
  const latestUserPrompt = [...messages].reverse().find((m) => m.role === "user" && m.meta?.kind !== "tool_results" && !m.meta?.hidden);
  const statusSubtitle = working
    ? (activeTool
        ? `${toolVerb(activeTool.name, true, activeTool.input)}…`
        : `${PHASE_LABELS[liveProgress?.phase ?? ""] ?? "Working"}`)
    : template.label;

  const profileDirty =
    pName.trim() !== bot.name
    || pRole !== bot.role
    || pNotes !== (bot.notes ?? "")
    || pCwd.trim() !== (bot.cwd ?? "")
    || pApproval !== (bot.approvalPolicy ?? "auto")
    || pIsolated !== Boolean(bot.isolated)
    || pChief !== Boolean(bot.isChief)
    || pProactiveEnabled !== Boolean(bot.proactive?.enabled)
    || pProactiveInterval !== (bot.proactive?.intervalMinutes ?? 180)
    || pProactiveFocus.trim() !== (bot.proactive?.focus ?? "")
    || JSON.stringify([...pCaps].sort()) !== JSON.stringify([...botCapabilities].sort());

  const activeRoutines = routines.filter((r) => r.enabled);
  const activeMission = activeRoutines.find(r => r.mission && r.lastOutcome === "running");
  const dutyMode: "working" | "active" | "idle" = working || activeMission
    ? "working"
    : (activeRoutines.length > 0 || watch?.enabled || bot.proactive?.enabled)
      ? "active"
      : "idle";
  const compactDutyLabel = activeMission ? "Working · " + activeMission.name.slice(0, 32) : working
    ? "Working"
    : watch?.enabled && watch.outcome === "error"
      ? "Watch blocked"
      : activeRoutines.length > 0
        ? `${activeRoutines.length} ${activeRoutines.length === 1 ? "routine" : "routines"}`
        : watch?.enabled
          ? `Watch ${watch.intervalMinutes}m`
          : bot.proactive?.enabled
            ? ((bot.proactive.intervalMinutes ?? 180) < 60 ? `${bot.proactive.intervalMinutes}m` : `${(bot.proactive.intervalMinutes ?? 180) / 60}h`)
            : undefined;
  const stripRoutineTitle = (name: string) => {
    const escaped = bot.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return name.replace(new RegExp(`^${escaped}\\s*[·:\\-—]+\\s*`, "i"), "").trim() || name;
  };
  const hasUsageTelemetry = working || Boolean(liveUsage?.run?.totalTokens) || Boolean((detail?.usage?.tokensIn ?? 0) + (detail?.usage?.tokensOut ?? 0));

  useEffect(() => {
    if (!isDot) return;
    let active = true;
    void api.dotActivity().then((snap) => {
      if (!active) return;
      const runCnt = snap.works.filter((w) => w.status === "running" || w.status === "queued").length;
      const waitCnt = snap.works.filter((w) => w.status === "waiting").length;
      setDotActiveWorks(runCnt + waitCnt);
      setDotWaitingWorks(waitCnt);
    }).catch(() => undefined);
    const feed = openResilientEventSource("/api/session-events", {
      staleTimeoutMs: 90_000,
      events: {
        chorux: (raw) => {
          try {
            const ev = JSON.parse(raw.data) as { type?: string };
            if (ev.type === "bot.work.updated" || ev.type === "chief.updated") {
              setDotActivityNonce((n) => n + 1);
            }
          } catch { /* ignore */ }
        },
      },
    });
    return () => {
      active = false;
      feed.close();
    };
  }, [isDot]);

  return (
    <div className={classNames("bot-room", isDot && "surface-dot")} style={portraitColor(appearance)}>
      {isDot && <div className="dot-ambient-glow" aria-hidden="true" />}
      {!isDot && onShowSidebar && (
        <BotTopAvatarStrip
          bots={bots}
          groups={groups}
          sessions={sessions}
          activeBotId={bot.id}
          onSelectBot={onSelectBot}
          onSelectGroup={onSelectGroup}
        />
      )}

      {isDot ? (
        <header className="bot-head dot-head">
          <div className="bot-head-left dot-head-left">
            <button
              type="button"
              className="dot-identity-pill"
              onClick={() => openDetails("overview")}
              title={`${bot.name} · Персонализация и настройки`}
            >
              <span className="bot-head-avatar-wrap">
                <BotFace appearance={appearance} working={working || dotActiveWorks > 0} size={24} />
                <span
                  className={classNames("bot-head-status-dot", (working || dotActiveWorks > 0) ? "working" : dutyMode)}
                  aria-hidden="true"
                />
              </span>
              <strong>{bot.name}</strong>
              {(dotWaitingWorks > 0 || dotActiveWorks > 0 || working) && (
                <span className={classNames("dot-identity-status", (working || dotActiveWorks > 0) && "working")}>
                  {dotWaitingWorks > 0
                    ? `Ждёт ответа · ${dotWaitingWorks}`
                    : dotActiveWorks > 0
                      ? `В фоне · ${dotActiveWorks}`
                      : "Думает…"}
                </span>
              )}
            </button>
          </div>

          <div className="bot-head-actions">
            <button
              type="button"
              className={classNames("bot-head-icon-btn dot-call-btn", dotCall.isActive && "active calling")}
              onClick={() => {
                if (dotCall.isActive) dotCall.endCall();
                else void dotCall.startCall();
              }}
              aria-label={dotCall.isActive ? "End voice call" : `Call ${bot.name}`}
              title={dotCall.isActive ? "Завершить звонок" : `Позвонить ${bot.name}`}
              aria-pressed={dotCall.isActive}
            >
              <IconVoiceBars size={16} />
              {dotCall.isActive && <span className="dot-call-live-dot" aria-hidden="true" />}
            </button>
            <button
              type="button"
              className={classNames(
                "bot-head-icon-btn dot-activity-btn",
                inspector === "activity" && "active",
                dotActiveWorks > 0 && "has-active",
                dotWaitingWorks > 0 && "has-waiting",
              )}
              onClick={() => {
                setDotInspectTrace(null);
                setInspector((cur) => (cur === "activity" ? null : "activity"));
              }}
              aria-label={
                dotWaitingWorks > 0
                  ? `Активность: ждёт ответа (${dotWaitingWorks})`
                  : dotActiveWorks > 0
                    ? `Активность: в работе (${dotActiveWorks})`
                    : "Активность и фоновые задачи"
              }
              aria-pressed={inspector === "activity"}
              title={
                dotWaitingWorks > 0
                  ? `Ждёт ответа (${dotWaitingWorks}) · Фоновые задачи и бюджет`
                  : dotActiveWorks > 0
                    ? `В работе (${dotActiveWorks}) · Фоновые задачи и бюджет`
                    : "Фоновые задачи, расписание и бюджет"
              }
            >
              <IconActivityPulse size={16} />
              {(dotWaitingWorks > 0 || dotActiveWorks > 0) && (
                <span
                  className={classNames("dot-activity-live-dot", dotWaitingWorks > 0 && "waiting")}
                  aria-hidden="true"
                />
              )}
            </button>
            <button
              type="button"
              className={classNames(
                "bot-head-icon-btn",
                inspector === "browser" && "active",
                (liveBrowser?.open || detail?.browser?.open) && "live",
              )}
              onClick={() => toggleInspector("browser")}
              aria-label="Live browser"
              title="Живой браузер"
              aria-pressed={inspector === "browser"}
            >
              <IconBrowserGlobe size={16} />
              {(liveBrowser?.open || detail?.browser?.open) && <span className="browser-live-dot" aria-label="Browser active" />}
            </button>
            <button
              type="button"
              className={classNames("bot-head-icon-btn", inspector === "details" && "active")}
              onClick={() => toggleInspector("details")}
              aria-label="Dot settings & appearance"
              title="Внешность, память, расписание и аккаунты"
              aria-pressed={inspector === "details"}
            >
              <IconSlidersMinimal size={16} />
            </button>
          </div>
        </header>
      ) : (
      <header className="bot-head">
        <div className="bot-head-left">
          {onShowSidebar && (
            <button type="button" className="icon-btn" onClick={onShowSidebar} aria-label="Show sidebar">
              <PanelLeft size={16} />
            </button>
          )}
          <div className="bot-head-identity">
            <button
              type="button"
              className="bot-head-identity-btn"
              onClick={() => openDetails("overview")}
              title={`${bot.name} · Open details`}
            >
              <span className="bot-head-avatar-wrap">
                <BotFace appearance={appearance} working={working} size={30} />
                <span
                  className={classNames("bot-head-status-dot", dutyMode, watch?.outcome === "error" && "error")}
                  aria-hidden="true"
                />
              </span>
              <span className="bot-head-identity-text">
                <span className="bot-head-title-row">
                  <h2 className="bot-head-title">{bot.name}</h2>
                  {bot.isolated && <Lock size={11} className="bot-head-flag private" aria-label="Private isolated bot" />}
                  {compactDutyLabel && (
                    <span
                      className={classNames("bot-head-state", dutyMode, watch?.outcome === "error" && "error")}
                      title="Active background schedule"
                    >
                      {compactDutyLabel}
                    </span>
                  )}
                </span>
                <span className={classNames("bot-head-sub", working && "working")}>{statusSubtitle}</span>
              </span>
            </button>
          </div>
          {(!connHealth.online || connHealth.reconnecting) && (
            <span className={classNames("conn-pill", !connHealth.online ? "offline" : "reconnecting")} role="status">
              <span className="conn-dot" aria-hidden="true" />
              <span>{!connHealth.online ? "Offline" : "Reconnecting…"}</span>
            </span>
          )}
        </div>

        <div className="bot-head-actions">
          {hasUsageTelemetry && (
            <>
              <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} variant="ghost" />
              <span className="bot-head-sep" aria-hidden="true" />
            </>
          )}
          <button
            type="button"
            className={classNames("bot-head-icon-btn dot-call-btn", dotCall.isActive && "active calling")}
            onClick={() => {
              if (dotCall.isActive) dotCall.endCall();
              else void dotCall.startCall();
            }}
            aria-label={dotCall.isActive ? "End voice call" : `Call ${bot.name}`}
            title={dotCall.isActive ? "Завершить звонок" : `Позвонить ${bot.name} (голос + Glide)`}
            aria-pressed={dotCall.isActive}
          >
            <IconVoiceBars size={16} />
            {dotCall.isActive && <span className="dot-call-live-dot" aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={classNames("bot-head-icon-btn", useChromeTab && "active")}
            aria-label={useChromeTab ? "Stop sharing Chrome tab" : pendingOfferCount > 0 ? "Chrome tab ready to connect" : "Connect signed-in Chrome tab"}
            title={useChromeTab ? "Shared for next message · Click to stop" : pendingOfferCount > 0 ? "Chrome tab ready to connect" : "Connect signed-in Chrome tab"}
            aria-pressed={useChromeTab || Boolean(shareChromeTab)}
            disabled={sending}
            onClick={() => {
              if (!useChromeTab) setShareChromeTab("share");
              else {
                setUseChromeTab(false);
                void api.revokeSocialTab(bot.id).catch(() => undefined);
              }
            }}
          >
            <Link2 size={16} />
            {pendingOfferCount > 0 && !useChromeTab && (
              <span className="browser-live-dot" aria-label="Chrome tab ready" />
            )}
          </button>
          <button
            type="button"
            className={classNames(
              "bot-head-icon-btn",
              inspector === "browser" && "active",
              (liveBrowser?.open || detail?.browser?.open) && "live",
            )}
            onClick={() => toggleInspector("browser")}
            aria-label="Live browser"
            title="Live browser"
            aria-pressed={inspector === "browser"}
          >
            <IconBrowserGlobe size={16} />
            {(liveBrowser?.open || detail?.browser?.open) && <span className="browser-live-dot" aria-label="Browser active" />}
          </button>
          <button
            type="button"
            className={classNames("bot-head-icon-btn", inspector === "details" && "active")}
            onClick={() => toggleInspector("details")}
            aria-label="Bot details & settings"
            title="Details, memory & routines"
            aria-pressed={inspector === "details"}
          >
            <IconSlidersMinimal size={16} />
          </button>
          {!confirmRemove ? (
            <button
              type="button"
              className="bot-head-icon-btn"
              onClick={() => setConfirmRemove(true)}
              aria-label={`Delete ${bot.name}`}
              title="Delete bot"
            >
              <Trash2 size={16} />
            </button>
          ) : (
            <span className="bot-head-delete-confirm">
              <button type="button" className="bot-card-confirm-btn danger" onClick={() => void onRemove(bot.id)}>
                Delete
              </button>
              <button type="button" className="bot-card-confirm-btn cancel" onClick={() => setConfirmRemove(false)}>
                Cancel
              </button>
            </span>
          )}
        </div>
      </header>
      )}

      {shareChromeTab && (
        <SocialTabShare
          isolated={bot.isolated}
          botId={bot.id}
          botName={bot.name}
          installOnOpen={shareChromeTab === "install"}
          onClose={() => setShareChromeTab(undefined)}
          onReady={() => {
            setUseChromeTab(true);
            setShareChromeTab(undefined);
            composerRef.current?.focus();
          }}
          onImported={(info) => {
            setUseChromeTab(false);
            setPendingOfferCount(0);
            setImportedBanner(info);
            setShareChromeTab(undefined);
            setInspector("browser");
            void loadSessionDetail();
            composerRef.current?.focus();
          }}
        />
      )}
      <div className="bot-main">
        <section
          className={classNames("bot-chat", dragging && "dragging")}
          onDragEnter={(event) => {
            if (event.dataTransfer?.types.includes("Files")) {
              dragDepth.current += 1;
              setDragging(true);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer?.types.includes("Files")) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            if (!event.dataTransfer) return;
            void filesFromDataTransfer(event.dataTransfer).then(uploadBotFiles);
          }}
        >
          <div className="bot-stage-backdrop" aria-hidden="true" />
          {dotCall.callState !== "idle" && (
            <DotCallBar
              botName={bot.name}
              appearance={appearance}
              callState={dotCall.callState}
              activeProvider={dotCall.activeProvider}
              selectedVoices={dotCall.selectedVoices}
              status={dotCall.status}
              muted={dotCall.muted}
              backchannelsEnabled={dotCall.backchannelsEnabled}
              micAvailable={dotCall.micAvailable}
              elapsedSec={dotCall.elapsedSec}
              inputLevel={dotCall.inputLevel}
              outputLevel={dotCall.outputLevel}
              liveCaption={dotCall.liveCaption}
              lastToolHint={dotCall.lastToolHint}
              skydive={dotCall.skydiveState}
              error={dotCall.error}
              onToggleMute={dotCall.toggleMute}
              onToggleBackchannels={dotCall.toggleBackchannels}
              onToggleSkyDive={dotCall.toggleSkyDive}
              onStopSkyDive={dotCall.stopSkyDive}
              onInterrupt={dotCall.interrupt}
              onHangup={dotCall.endCall}
              onSwitchProvider={dotCall.switchProvider}
              onSelectVoice={dotCall.selectVoice}
              onRefreshStatus={() => void dotCall.refreshStatus()}
            />
          )}
          {dragging && (
            <div className="bot-drop-overlay" role="status">
              <Paperclip size={22} />
              <strong>Drop files, photos, video, PDF or folders for {bot.name}</strong>
            </div>
          )}

          {messages.length === 0 ? (
            sessionId && loadingDetail && !detail ? (
              <div className="bot-empty" role="status">
                <p className="bot-loading-hint"><Loader2 size={15} className="spin" /> Loading conversation…</p>
              </div>
            ) : sessionId && detailError && !detail ? (
              <div className="bot-empty" role="alert">
                <p className="bot-error">{detailError}</p>
                <button type="button" className="bot-button" onClick={() => { setLoadingDetail(true); void loadSessionDetail(); }}>
                  <RotateCcw size={13} /> Retry
                </button>
              </div>
            ) : (
            <div className={classNames("bot-empty", isDot && "dot-empty")}>
              <div className="bot-empty-stage">
                <div className="bot-empty-halo">
                  <BotFace appearance={appearance} working={working} size={isDot ? 78 : 64} />
                </div>
                <h3>{bot.name}</h3>
                <p>
                  {isDot
                    ? "Твой личный оркестратор. Накидывай задачи в одном диалоге — я сам сделаю, раздам ботам в фоне и сберегу API-лимиты."
                    : template.description}
                </p>
              </div>

              <div className="bot-starter-pills" aria-label="Starter suggestions">
                {(isDot
                  ? [
                      { title: "Разобрать задачи и приоритеты", prompt: "Проверь мои текущие задачи, открытые вопросы и команду ботов. Скажи, с чего лучше начать и что можешь забрать в фон.", kind: undefined },
                      { title: "Проверить расходы и модели", prompt: "Проверь текущий расход API и какие модели стоят у ботов. Если где-то можно сэкономить без потери качества — оптимизируй и кратко отчитайся.", kind: undefined },
                      { title: "Запустить мониторинг в фоне", prompt: "Помоги настроить тихий регулярный мониторинг на самой экономичной модели и пиши только когда реально что-то изменится.", kind: "routine" as const },
                    ]
                  : template.starters.slice(0, 3)
                ).map((starter) => (
                  <button
                    key={starter.title}
                    type="button"
                    className="bot-starter-pill"
                    onClick={() => {
                      if (starter.kind === "routine") {
                        openRoutineFromPrompt(starter.prompt);
                      } else {
                        setDraft(starter.prompt);
                        composerRef.current?.focus();
                      }
                    }}
                  >
                    {starter.kind === "routine" ? <IconRoutinesClock size={13} /> : <IconDotMark size={13} />}
                    <span>{starter.title}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="bot-proactive-scan-btn"
                disabled={checkingProactive || working}
                onClick={() => void runProactiveCheckNow()}
              >
                <Radar size={12} />
                <span>{checkingProactive ? "Scanning workspace & accounts…" : "Run proactive check"}</span>
              </button>
              {proactiveFeedback && <p className="bot-proactive-note">{proactiveFeedback}</p>}
            </div>
            )
          ) : (
            <div
              className="bot-thread"
              ref={threadRef}
              onLoadCapture={() => {
                const el = threadRef.current;
                if (el && followBottomRef.current && !botPrependRef.current) pinBotToBottom(el);
              }}
              onPointerDown={(event) => {
                if (isScrollbarPointerDown(event)) botUserUpUntilRef.current = performance.now() + 600;
              }}
              onTouchStart={(event) => {
                botTouchStartYRef.current = event.touches[0]?.clientY ?? null;
              }}
              onTouchMove={(event) => {
                const y = event.touches[0]?.clientY;
                if (y !== undefined && botTouchStartYRef.current !== null && y > botTouchStartYRef.current + 4) {
                  botUserUpUntilRef.current = performance.now() + 300;
                }
                if (y !== undefined) botTouchStartYRef.current = y;
              }}
              onKeyDown={(event) => {
                if (isUpwardScrollKey(event.key)) botUserUpUntilRef.current = performance.now() + 300;
              }}
              onScroll={(event) => {
                const el = event.currentTarget;
                const next = readScrollMetrics(el);
                const prev = botLastMetricsRef.current ?? next;
                botLastMetricsRef.current = next;
                const nowMs = performance.now();
                const resolved = resolveScrollStick({
                  wasStuck: followBottomRef.current,
                  prev,
                  next,
                  inProgrammatic: nowMs < botProgrammaticUntilRef.current,
                  recentUserUp: nowMs < botUserUpUntilRef.current,
                });
                if (resolved.rePin && !botPrependRef.current) {
                  setBotFollow(true);
                  pinBotToBottom(el);
                  return;
                }
                setBotFollow(resolved.stick);
                if (!resolved.stick && el.scrollTop < 180 && (resolved.scrolledUpByUser || botUserBrowsedUpRef.current)) {
                  botUserBrowsedUpRef.current = true;
                  void loadOlderBotMessages();
                } else if (resolved.stick && (el.scrollTop > 160 || el.scrollHeight <= el.clientHeight + 160)) {
                  botUserBrowsedUpRef.current = false;
                }
              }}
              onWheel={(event) => {
                const el = event.currentTarget;
                if (event.deltaY >= -2) return;
                botUserUpUntilRef.current = performance.now() + 300;
                botUserBrowsedUpRef.current = true;
                if (el.scrollTop < 180) {
                  setBotFollow(false);
                  void loadOlderBotMessages();
                }
              }}
            >
              {olderCursor && (
                <button
                  type="button"
                  className="bot-history-more"
                  disabled={loadingOlder}
                  onClick={() => {
                    botHistoryRequestedRef.current = undefined;
                    void loadOlderBotMessages();
                  }}
                >
                  {loadingOlder ? "Loading earlier messages…" : "Load earlier messages"}
                </button>
              )}
              {timelineTurns.map((entry, idx) => {
                const prev = idx > 0 ? timelineTurns[idx - 1] : undefined;
                const entryCreatedAt = entry.kind === "user" ? entry.message.createdAt : entry.createdAt;
                const prevCreatedAt = prev ? (prev.kind === "user" ? prev.message.createdAt : prev.createdAt) : 0;
                const prevDay = prev ? new Date(prevCreatedAt).toDateString() : "";
                const curDay = new Date(entryCreatedAt).toDateString();
                const showStamp = Boolean(!prev || prevDay !== curDay || (entryCreatedAt - prevCreatedAt) > 30 * 60_000);

                if (entry.kind === "user") {
                  const { message, attachments: msgAttachments, text } = entry;
                  // Keep live spoken turns inside the expandable call summary card instead of cluttering Dot history.
                  if (isDot && message.meta?.kind === "dot_voice") return null;
                  const next = idx + 1 < timelineTurns.length ? timelineTurns[idx + 1] : undefined;
                  const prevSameUser = Boolean(
                    !showStamp && prev?.kind === "user" && msgAttachments.length === 0 && prev.attachments.length === 0,
                  );
                  const nextSameUser = Boolean(
                    next?.kind === "user"
                    && (next.message.createdAt - message.createdAt) <= 5 * 60_000
                    && msgAttachments.length === 0
                    && next.attachments.length === 0,
                  );
                  const uPos = bubbleClusterPos(prevSameUser, nextSameUser);
                  const showUserTime = !showStamp && (uPos === "solo" || uPos === "last");
                  return (
                    <article
                      key={message.id}
                      className={classNames("bot-msg user", `cluster-${uPos}`, prevSameUser && "cluster-cont")}
                    >
                      {showStamp && (
                        <div className="bot-thread-stamp">
                          <span>{formatThreadTime(message.createdAt)}</span>
                        </div>
                      )}
                      <div className="bot-user-wrap">
                        {text && (
                          <div className="bot-msg-actions user top">
                            <button type="button" onClick={() => void handleCopy(message.id, text)} title="Copy prompt">
                              {copiedId === message.id ? <Check size={11} /> : <Copy size={11} />}
                            </button>
                            <button type="button" onClick={() => openRoutineFromPrompt(text)} title="Turn into routine">
                              <CalendarClock size={11} />
                            </button>
                          </div>
                        )}
                        {msgAttachments.length > 0 && (
                          <BotMessageAttachments
                            attachments={msgAttachments}
                            sessionId={sessionId}
                            onOpenUrl={openExternalLink}
                            onInspectImage={setLightbox}
                          />
                        )}
                        {text && (
                          <div className={classNames("bot-user-bubble", `cluster-${uPos}`)}>
                            <div className="bot-user-text">{formatMentionParts(text)}</div>
                            {isDot && (
                              <time className="bot-bubble-inline-time user">{formatThreadTime(message.createdAt)}</time>
                            )}
                          </div>
                        )}
                        {!isDot && showUserTime && (
                          <time className="bot-user-outer-time">{formatThreadTime(message.createdAt)}</time>
                        )}
                      </div>
                    </article>
                  );
                }

                const isLast = idx === timelineTurns.length - 1;
                const hasActivity = entry.tools.length > 0 || entry.subagents.length > 0;
                const socialSite = entry.tools.find((step) => step.name === "OfferChromeSocialTab" && !step.isError)?.metadata?.chromeSocialSite;
                const hasIntegrationCards = entry.tools.some((step) => step.name === "RequestIntegration" && !step.isError && step.metadata?.integrationRequest);

                // In Dot Telegram-style messenger mode, hide silent tool-only turns (the single status pill renders at the bottom while working).
                if (isDot && entry.replies.length === 0 && !hasIntegrationCards && !socialSite) {
                  return null;
                }

                const prevBareTurn = Boolean(
                  !showStamp
                  && !hasActivity
                  && prev?.kind === "turn"
                  && prev.replies.length > 0,
                );
                const nextEntry = idx + 1 < timelineTurns.length ? timelineTurns[idx + 1] : undefined;
                const nextBareTurn = Boolean(
                  nextEntry?.kind === "turn"
                  && nextEntry.tools.length === 0
                  && nextEntry.subagents.length === 0
                  && nextEntry.replies.length > 0
                  && (nextEntry.createdAt - entry.createdAt) <= 5 * 60_000,
                );
                return (
                  <article
                    key={entry.key}
                    className={classNames("bot-msg assistant turn-group", isLast && "latest", prevBareTurn && "cluster-cont")}
                  >
                    {showStamp && entry.replies.length === 0 && (
                      <div className="bot-thread-stamp">
                        <span>{formatThreadTime(entry.createdAt)}</span>
                      </div>
                    )}
                    <div className="bot-assistant-block">
                      {!isDot && (
                        <BotTurnActivityCard
                          sessionId={sessionId}
                          summaryTitle={entry.promptSummary}
                          tools={entry.tools}
                          subagents={entry.subagents}
                          progressNotes={entry.progressNotes}
                          durationMs={entry.durationMs}
                          running={entry.running}
                          onOpenFile={sessionId ? () => onOpenChat(sessionId) : undefined}
                          onOpenThread={onOpenChat}
                        />
                      )}

                      {typeof socialSite === "string" && socialSite.trim().length > 0 && (
                        <SocialTabOffer site={socialSite} onSetup={() => setShareChromeTab("install")} onShare={() => setShareChromeTab("share")} />
                      )}

                      {entry.tools
                        .filter((step) => step.name === "RequestIntegration" && !step.isError && step.metadata?.integrationRequest)
                        .map((step) => {
                          const req = step.metadata!.integrationRequest as IntegrationRequestMeta;
                          const ctaLabel = req.kind === "browser_login"
                            ? "Открыть браузер для входа"
                            : req.kind === "connector"
                              ? `Подключить (${req.access === "act" ? "чтение и действия" : "только чтение"})`
                              : req.kind === "mcp"
                                ? "Открыть настройки MCP"
                                : "Открыть скиллы";
                          return (
                            <div key={step.id} className="dot-integration-card">
                              <div className="dot-integration-icon">
                                {req.kind === "browser_login" ? <Globe size={15} /> : <Link2 size={15} />}
                              </div>
                              <div className="dot-integration-body">
                                <div className="dot-integration-title">
                                  <strong>{req.target}</strong>
                                  <span>{req.access === "act" ? "Read & Act" : "Read-only"}</span>
                                </div>
                                <p>{req.reason}</p>
                              </div>
                              <button
                                type="button"
                                className="primary-mini"
                                onClick={() => {
                                  if (req.kind === "browser_login") {
                                    setInspector("browser");
                                  } else if (req.kind === "connector") {
                                    openDetails("accounts");
                                  } else if (req.kind === "mcp") {
                                    onOpenSettingsSection?.("mcp");
                                  } else {
                                    onOpenSettingsSection?.("skills");
                                  }
                                }}
                              >
                                {ctaLabel}
                              </button>
                            </div>
                          );
                        })}

                      {(() => {
                        const isCollapsibleAutonomous = Boolean(
                          entry.autonomous
                          && !isLast
                          && nextEntry?.kind === "turn"
                          && entry.replies.length === 1
                          && entry.replies[0].text.trim().length > 260,
                        );
                        const isExpandedReport = isCollapsibleAutonomous && expandedOldReports.has(entry.key);
                        const collapseAutonomousReport = isCollapsibleAutonomous && !isExpandedReport;
                        if (collapseAutonomousReport) {
                          const r = entry.replies[0];
                          const rawPreview = r.text.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() || r.text;
                          const previewLine = rawPreview
                            .replace(/\*\*([^*]+)\*\*/g, "$1")
                            .replace(/__([^_]+)__/g, "$1")
                            .replace(/`([^`]+)`/g, "$1")
                            .trim();
                          return (
                            <button
                              type="button"
                              className="bot-archived-report"
                              onClick={() => setExpandedOldReports((cur) => new Set(cur).add(entry.key))}
                            >
                              <span className="bot-archived-report-tag">{formatThreadTime(r.message.createdAt)}</span>
                              <span className="bot-archived-report-text">{previewLine}</span>
                              <ChevronRight size={13} />
                            </button>
                          );
                        }
                        const collapseHeader = isExpandedReport ? (
                          <button
                            type="button"
                            className="bot-archived-report is-expanded"
                            onClick={() => setExpandedOldReports((cur) => {
                              const next = new Set(cur);
                              next.delete(entry.key);
                              return next;
                            })}
                          >
                            <span className="bot-archived-report-tag">{formatThreadTime(entry.replies[0].message.createdAt)}</span>
                            <span className="bot-archived-report-text">Свернуть отчёт</span>
                            <ChevronDown size={13} />
                          </button>
                        ) : null;
                        return (
                          <>
                            {collapseHeader}
                            {entry.replies.map(({ message, text, attachments: combinedAttachments }, rIdx) => {
                        if (isDot && message.meta?.kind === "dot_voice") return null;
                        if (message.meta?.kind === "dot_voice_work_launched") {
                          const wMeta = message.meta as { workRef?: string; title?: string };
                          const cleanTitle = wMeta.title?.trim() || "";
                          const label = cleanTitle
                            ? `Задача · ${cleanTitle}`
                            : "Задача запущена";
                          const tip = wMeta.workRef
                            ? `Открыть задачи (#${wMeta.workRef})`
                            : "Открыть задачи";
                          return (
                            <button
                              key={message.id}
                              type="button"
                              className="dot-voice-work-chip"
                              onClick={() => {
                                setDotInspectTrace(null);
                                setInspector("activity");
                              }}
                              title={tip}
                            >
                              <IconActivityPulse size={12} />
                              <span>{label}</span>
                              <ChevronRight size={12} className="dot-voice-work-chev" />
                            </button>
                          );
                        }
                        if (message.meta?.kind === "dot_call_summary") {
                          return <CallSummaryCard key={message.id} message={message} fallbackText={text} assistantLabel="Dot" />;
                        }
                        if (message.meta?.kind === "approval-decision") {
                          const approved = message.meta.approved !== false && message.meta.decision !== "deny";
                          return (
                            <div key={message.id} className={classNames("approval-decision-chip", approved ? "is-approved" : "is-denied")}>
                              {approved ? <Check size={12} /> : <X size={12} />}
                              <span>{text}</span>
                            </div>
                          );
                        }
                        const failure = detectProviderFailure(text);
                        const prevSameBot = rIdx > 0 || prevBareTurn;
                        const nextSameBot = rIdx < entry.replies.length - 1 || nextBareTurn;
                        const rPos: BubbleClusterPos = bubbleClusterPos(prevSameBot, nextSameBot);
                        const showHead = rPos === "solo" || rPos === "first";
                        const showFoot = rPos === "solo" || rPos === "last";
                        return (
                          <div key={message.id} className={classNames("bot-reply-item", `cluster-${rPos}`, prevSameBot && "cluster-tight")}>
                            {combinedAttachments.length > 0 && (
                              <BotMessageAttachments
                                attachments={combinedAttachments}
                                sessionId={sessionId}
                                onOpenUrl={openExternalLink}
                                onInspectImage={setLightbox}
                              />
                            )}
                            {text && (
                              <div className={classNames("bot-assistant-bubble", `cluster-${rPos}`)}>
                                {!isDot && showHead && (
                                  <div className="bot-reply-head">
                                    <BotFace appearance={appearance} size={18} />
                                    <strong>{bot.name}</strong>
                                    {(message.meta?.kind === "proactive_update" || message.meta?.kind === "proactive_intro") && (
                                      <span className="bot-proactive-badge">Proactive</span>
                                    )}
                                    <time>{formatThreadTime(message.createdAt)}</time>
                                  </div>
                                )}
                                {isDot && (message.meta?.kind === "proactive_update" || message.meta?.kind === "proactive_intro") && (
                                  <div className="dot-bubble-kicker">
                                    <span className="bot-proactive-badge">Proactive</span>
                                  </div>
                                )}
                                <div className="bot-assistant-body">
                                  <Markdown
                                    text={text}
                                    sessionId={sessionId}
                                    onLink={openExternalLink}
                                    onOpenFile={sessionId ? () => onOpenChat(sessionId) : undefined}
                                    onFormSubmit={(sub) => sendMessage(sub.summaryText)}
                                  />
                                </div>
                                {(isDot || (!showHead && showFoot)) && (
                                  <time className="bot-bubble-inline-time">{formatThreadTime(message.createdAt)}</time>
                                )}
                              </div>
                            )}
                            {failure && (
                              <div className="bot-recovery-card" role="alert">
                                <div className="bot-recovery-copy">
                                  <CircleAlert size={14} />
                                  <span>{failure}</span>
                                </div>
                                <div className="bot-recovery-actions">
                                  <button
                                    type="button"
                                    className="bot-recovery-btn"
                                    onClick={() => setModelSignal((n) => n + 1)}
                                  >
                                    Switch model
                                  </button>
                                  {latestUserPrompt && (
                                    <button
                                      type="button"
                                      className="bot-recovery-btn primary"
                                      onClick={() => retryLastPrompt(message.id)}
                                    >
                                      <RotateCcw size={12} /> Retry
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}
                            {text && (
                              <>
                                <ReactionChips
                                  reactions={message.meta?.reactions}
                                  onToggle={sessionId ? (r) => void handleBotReaction(message.id, r) : undefined}
                                />
                                <div className="bot-msg-actions assistant">
                                  <button type="button" onClick={() => void handleCopy(message.id, text)}>
                                    {copiedId === message.id ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
                                  </button>
                                  {!isDot && (
                                    <>
                                      <button type="button" onClick={() => openRoutineFromPrompt(`Continue & track: ${text.slice(0, 220)}`)}>
                                        <CalendarClock size={11} /> Routine
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void saveMessageAsSkill(message.id, latestUserPrompt ? `${messageText(latestUserPrompt)}\n\nExpected workflow & format:\n${text}` : text)}
                                      >
                                        {savedSkillMsgId === message.id
                                          ? <><BookmarkCheck size={11} /> Saved</>
                                          : <><BookmarkPlus size={11} /> Save</>}
                                      </button>
                                    </>
                                  )}
                                  {sessionId && (["👍", "👎", "❤️", "🔥"] as const).map((emoji) => (
                                    <button
                                      key={emoji}
                                      type="button"
                                      className={classNames("bot-react-btn", Boolean((message.meta?.reactions as Record<string, number> | undefined)?.[emoji]) && "active")}
                                      onClick={() => void handleBotReaction(message.id, emoji)}
                                      title={`React ${emoji}`}
                                    >
                                      {emoji}
                                    </button>
                                  ))}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                          </>
                        );
                      })()}
                    </div>
                  </article>
                );
              })}

              {suggestions.length > 0 && (
                <div className="bot-suggestions" aria-label="Suggested next actions">
                  {suggestions.map((suggestion: Suggestion) => (
                    <button
                      key={suggestion.id}
                      type="button"
                      className="bot-suggestion-chip"
                      onClick={() => void sendMessage(suggestion.prompt)}
                    >
                      <IconDotMark size={12} />
                      <span>{suggestion.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {working && (() => {
                const progressNow = liveProgress ?? detail?.progress;
                const isIdleWait = progressNow?.phase === "waiting";
                if (isDot) {
                  const dotHasBg = Boolean(activeTool)
                    || workers.some((w) => w.state === "running")
                    || timelineTurns.some((item) => item.kind === "turn" && item.running && (item.tools.length > 0 || item.subagents.length > 0));
                  const dotLabel = isIdleWait
                    ? "Ждёт ответа…"
                    : dotHasBg
                      ? "Делает в фоне…"
                      : "Думает…";
                  return (
                    <div className="dot-typing-row" role="status">
                      <button
                        type="button"
                        className="dot-typing-bubble"
                        onClick={() => setInspector("activity")}
                        title="Открыть задачи"
                      >
                        {!isIdleWait && (
                          <span className="dot-typing-dots" aria-hidden="true">
                            <i /><i /><i />
                          </span>
                        )}
                        <span>{dotLabel}</span>
                      </button>
                    </div>
                  );
                }
                const statusLabel = isIdleWait
                  ? (progressNow?.detail || PHASE_LABELS.waiting)
                  : activeTool
                    ? (() => {
                        const subj = toolSubject(activeTool.name, activeTool.input);
                        return `${toolVerb(activeTool.name, true, activeTool.input)}${subj ? ` · ${subj}` : ""}`;
                      })()
                    : workers.some((w) => w.state === "running")
                      ? `Collaborating with ${workers.filter((w) => w.state === "running").map((w) => w.label).join(", ")}`
                      : (PHASE_LABELS[progressNow?.phase ?? ""] ?? `${bot.name} is thinking`);
                return (
                  <div className={classNames("bot-typing-row", isIdleWait && "idle-wait")} role="status">
                    <BotFace appearance={appearance} working size={18} />
                    <div className="bot-typing-pill">
                      {!isIdleWait && (
                        <span className="bot-typing-dots" aria-hidden="true">
                          <i /><i /><i />
                        </span>
                      )}
                      <span className="bot-typing-label">{statusLabel}</span>
                    </div>
                  </div>
                );
              })()}

              {approval && (
                <ThreadApprovalCard
                  approval={approval}
                  onDecide={(decision, opts) => void decideBotApproval(approval, decision, opts)}
                />
              )}
              {ask && (
                <AskCard
                  ask={ask}
                  agentName={bot.name}
                  onSubmit={(answers) => void answerBotAsk(ask, answers)}
                />
              )}
              {statusNotice && !sendError && (
                <div className="inline-notice is-success" role="status">
                  <span>{statusNotice}</span>
                  <button type="button" onClick={() => setStatusNotice(undefined)} title="Dismiss"><X size={11} /></button>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          )}

          {!followBottom && messages.length > 0 && (
            <button
              type="button"
              className="bot-jump-bottom"
              onClick={() => {
                botUserBrowsedUpRef.current = false;
                setBotFollow(true);
                if (threadRef.current) pinBotToBottom(threadRef.current);
              }}
              aria-label="Jump to latest"
            >
              <ArrowDown size={14} />
            </button>
          )}

          <div className="bot-composer-wrap">
            {(liveBrowser?.open || detail?.browser?.open) && inspector !== "browser" && !browserExpanded && (
              <LiveBrowserMiniCard
                sessionId={sessionId}
                state={liveBrowser ?? detail?.browser}
                running={working}
                onOpenLive={() => setInspector("browser")}
                onStateChange={setLiveBrowser}
                onContinue={() => {
                  void continueBrowser();
                }}
              />
            )}
            {filteredMentions.length > 0 && (
              <div className="bot-mention-menu" role="listbox" aria-label="Mention teammate bot">
                {filteredMentions.map((mate, idx) => (
                  <button
                    key={mate.id}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionIdx}
                    className={classNames("bot-mention-item", idx === mentionIdx && "active")}
                    onMouseDown={(event) => { event.preventDefault(); insertMention(mate.name); }}
                  >
                    <BotFace appearance={botAppearance(mate)} size={18} />
                    <strong>@{mate.name}</strong>
                    <span>{templateForRole(mate.role).label}</span>
                    {mate.model && <em>{shortModelName(mate.model, config?.connections)}</em>}
                  </button>
                ))}
              </div>
            )}

            {importedBanner && (
              <div className="social-tab-imported-bar" role="status">
                <span>
                  <Check size={13} />
                  Connected <strong>{importedBanner.site}</strong> ({importedBanner.cookieCount} {importedBanner.cookieCount === 1 ? "cookie" : "cookies"}) in Live Browser · Verify account before posting
                </span>
                <button type="button" onClick={() => setImportedBanner(null)} aria-label="Dismiss connected notice">
                  <X size={12} />
                </button>
              </div>
            )}

            {sendError && <p className="bot-error composer-err" role="alert">{sendError}</p>}

            <form
              className="bot-composer"
              onSubmit={(event) => { event.preventDefault(); void sendMessage(); }}
            >
              {(attachments.length > 0 || uploading) && (
                <div className="bot-attach-chips" aria-label="Attached files">
                  {attachments.map((att) => {
                    const Icon = ATTACHMENT_ICONS[att.kind] ?? FileText;
                    const sizeLabel = formatAttachmentBytes(att.size);
                    return (
                      <span key={att.id} className="bot-attach-chip" title={att.path ?? att.name}>
                        {att.kind === "image" && att.path ? (
                          <>
                            <img
                              className="bot-attach-thumb"
                              src={attachmentUrl(att.path)}
                              alt=""
                              onError={(event) => {
                                const node = event.currentTarget;
                                if (!node.dataset.fallback && att.path && !/^https?:\/\//i.test(att.path) && !att.path.startsWith("data:")) {
                                  node.dataset.fallback = "1";
                                  node.src = fileRawUrl(att.path, sessionId);
                                }
                              }}
                            />
                            <img
                              className="bot-attach-full"
                              src={attachmentUrl(att.path)}
                              alt=""
                              onError={(event) => {
                                const node = event.currentTarget;
                                if (!node.dataset.fallback && att.path && !/^https?:\/\//i.test(att.path) && !att.path.startsWith("data:")) {
                                  node.dataset.fallback = "1";
                                  node.src = fileRawUrl(att.path, sessionId);
                                }
                              }}
                            />
                          </>
                        ) : (
                          <Icon size={12} />
                        )}
                        {att.kind === "video" && Boolean(att.meta?.processing) && (
                          <Loader2 size={11} className="spin" aria-label="Processing video frames" />
                        )}
                        <span className="bot-attach-name">{att.name}</span>
                        {sizeLabel && <em className="bot-attach-meta">{sizeLabel}</em>}
                        <button
                          type="button"
                          onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                          aria-label={`Remove ${att.name}`}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    );
                  })}
                  {uploading && (
                    <span className="bot-attach-uploading">
                      <Loader2 size={11} className="spin" /> Uploading…
                    </span>
                  )}
                </div>
              )}

              <textarea
                ref={composerRef}
                rows={1}
                value={draft}
                onChange={(event) => updateDraft(event.target.value, event.target.selectionStart)}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData?.files ?? []);
                  if (!files.length) return;
                  event.preventDefault();
                  void uploadBotFiles(files.map((file) => ({ file, path: file.name })));
                }}
                onKeyDown={onComposerKeyDown}
                placeholder={useChromeTab ? "Ask about the shared Chrome tab…" : working ? `Send a message or steer ${bot.name}…` : `Message ${bot.name}…`}
                aria-label="Message bot"
              />

              <div className="bot-composer-bar">
                <div className="bot-composer-tools">
                  <div className="bot-attach-wrap" ref={attachWrapRef}>
                    <button
                      type="button"
                      className={classNames("bot-attach-trigger", attachOpen && "active")}
                      onClick={() => setAttachOpen((open) => !open)}
                      disabled={uploading}
                      aria-expanded={attachOpen}
                      aria-label="Attach files, media, or folder"
                      title="Attach photos, video, audio, PDF, documents, or folders"
                    >
                      {uploading ? <Loader2 size={14} className="spin" /> : <IconPlusClean size={16} />}
                    </button>
                    {attachOpen && (
                      <div className="bot-attach-menu" role="menu" aria-label="Attach files or media">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { setAttachOpen(false); attachMediaRef.current?.click(); }}
                        >
                          <Image size={13} /> <span>Media (Photo, Video, Audio)</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { setAttachOpen(false); attachFileRef.current?.click(); }}
                        >
                          <FileText size={13} /> <span>Document or File</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => void attachBotFolder()}
                        >
                          <FolderOpen size={13} /> <span>Folder</span>
                        </button>
                      </div>
                    )}
                  </div>
                  <BotModelPicker
                    config={config}
                    providerId={bot.providerId}
                    model={bot.model}
                    effort={bot.effort ?? "auto"}
                    routing={bot.routing}
                    globalRouting={globalRouting}
                    align="top"
                    compact
                    iconOnly
                    openSignal={modelSignal}
                    onSelectModel={(pid, nextModel) => void patchBot({ providerId: pid ?? null, model: nextModel })}
                    onSelectEffort={(nextEffort) => void patchBot({ effort: nextEffort })}
                    onSelectRoutingMode={(nextMode) => void patchBot({ routing: { ...(bot.routing ?? {}), mode: nextMode } })}
                    onResetDefault={() => void patchBot({ providerId: null, model: null })}
                    onOpenSettings={onOpenSettings}
                  />
                </div>

                <div className="bot-composer-send">
                  <button
                    type="button"
                    className={classNames("bot-mic-btn", voice.recording && "recording")}
                    onClick={() => void voice.toggle()}
                    disabled={voice.transcribing || uploading}
                    aria-label={voice.recording ? "Stop dictation" : "Voice message"}
                    title={voice.recording ? "Stop dictation" : "Dictate message"}
                  >
                    {voice.transcribing ? <Loader2 size={14} className="spin" /> : voice.recording ? <IconMicMuted size={16} /> : <IconMicClean size={16} />}
                  </button>
                  <button
                    type="submit"
                    className="bot-send-btn"
                    disabled={(!draft.trim() && attachments.length === 0) || sending || uploading}
                    aria-label={working ? "Send message to running bot" : "Send message"}
                    title={working ? "Send & steer running bot" : "Send message"}
                  >
                    <IconArrowSend size={16} />
                  </button>
                </div>
              </div>
              <input
                ref={attachFileRef}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []).map((file) => ({ file, path: file.name }));
                  event.target.value = "";
                  void uploadBotFiles(files);
                }}
              />
              <input
                ref={attachMediaRef}
                type="file"
                accept="image/*,video/*,audio/*"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []).map((file) => ({ file, path: file.name }));
                  event.target.value = "";
                  void uploadBotFiles(files);
                }}
              />
            </form>
          </div>
          {browserExpanded && (
            <div
              className="bot-lightbox"
              role="dialog"
              aria-modal="true"
              aria-label={`${bot.name} live browser`}
              onClick={() => setBrowserExpanded(false)}
            >
              <div className="bot-lightbox-inner bot-browser-modal" onClick={(event) => event.stopPropagation()}>
                <div className="bot-lightbox-head">
                  <span>{bot.name} · Built-in Live Browser</span>
                  <div className="bot-lightbox-actions">
                    <button type="button" onClick={() => setBrowserExpanded(false)} aria-label="Close expanded browser">
                      <X size={15} />
                    </button>
                  </div>
                </div>
                <LiveBrowserPanel
                  sessionId={sessionId}
                  state={liveBrowser ?? detail?.browser}
                  running={working}
                  onEnsureSession={resolveUploadSessionId}
                  onStateChange={setLiveBrowser}
                  onSnapToChat={(screenshotPath) => {
                    setAttachments((prev) => [
                      ...prev,
                      { id: `snap-${Date.now()}`, kind: "image", name: baseName(screenshotPath), path: screenshotPath },
                    ]);
                    setBrowserExpanded(false);
                    composerRef.current?.focus();
                  }}
                  onContinueInChat={() => {
                    setBrowserExpanded(false);
                    void continueBrowser();
                  }}
                />
              </div>
            </div>
          )}
          {lightbox?.path && (() => {
            const rawPath = lightbox.path;
            const isRemote = /^https?:\/\//i.test(rawPath) || rawPath.startsWith("data:");
            const lightboxFallbackUrl = isRemote ? undefined : fileRawUrl(rawPath, sessionId);
            const lightboxSrc = isRemote
              ? rawPath
              : (lightboxFallback && lightboxFallbackUrl ? lightboxFallbackUrl : attachmentUrl(rawPath));
            return (
              <div
                className="bot-lightbox"
                role="dialog"
                aria-modal="true"
                aria-label={lightbox.name}
                onClick={() => setLightbox(null)}
              >
                <div className="bot-lightbox-inner" onClick={(event) => event.stopPropagation()}>
                  <div className="bot-lightbox-head">
                    <span>{lightbox.name}</span>
                    <div className="bot-lightbox-actions">
                      <button
                        type="button"
                        onClick={() => openExternalLink(new URL(lightboxSrc, window.location.origin).toString())}
                      >
                        Open
                      </button>
                      <button type="button" onClick={() => setLightbox(null)} aria-label="Close preview">
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                  {lightboxFailed ? (
                    <div className="lightbox-missing" style={{ padding: "48px 32px" }}>
                      <ImageOff size={28} />
                      <span>Image unavailable</span>
                      <small>{lightbox.name}</small>
                    </div>
                  ) : (
                    <img
                      src={lightboxSrc}
                      alt={lightbox.name}
                      onError={() => {
                        if (!lightboxFallback && lightboxFallbackUrl && lightboxFallbackUrl !== lightboxSrc) {
                          setLightboxFallback(true);
                        } else {
                          setLightboxFailed(true);
                        }
                      }}
                    />
                  )}
                </div>
              </div>
            );
          })()}
        </section>

        {inspector && (
          <aside
            className={classNames("bot-inspector morph-enter", inspector === "activity" && "is-activity")}
            aria-label={inspector === "browser" ? "Live browser" : inspector === "activity" ? "Activity" : "Bot details"}
            style={{ width: inspector === "activity" ? Math.min(inspectorWidth, 400) : inspectorWidth, flex: `0 0 ${inspector === "activity" ? Math.min(inspectorWidth, 400) : inspectorWidth}px` }}
          >
            <BotInspectorResize width={inspectorWidth} onWidthChange={setInspectorWidth} />
            {inspector !== "activity" && (
              <div className="bot-inspector-head">
                <strong>{inspector === "browser" ? `${bot.name} · Browser` : bot.name}</strong>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setInspector(null)}
                  aria-label="Close panel"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {inspector === "activity" && (
              dotInspectTrace ? (
                <div className="dot-activity-trace-wrap">
                  <div className="dot-activity-head">
                    <button
                      type="button"
                      className="ghost-mini"
                      onClick={() => setDotInspectTrace(null)}
                    >
                      <ArrowLeft size={12} /> Назад
                    </button>
                    <strong className="dot-trace-label">{dotInspectTrace.label ?? "Детали задачи"}</strong>
                    <button type="button" className="icon-btn" onClick={() => setInspector(null)} aria-label="Close panel">
                      <X size={14} />
                    </button>
                  </div>
                  <div className="dot-activity-trace-body">
                    <WorkerTraceInspector sessionId={dotInspectTrace.sessionId} onOpenThread={onOpenChat} />
                  </div>
                </div>
              ) : (
                <DotActivityDrawer
                  dot={bot}
                  refreshNonce={dotActivityNonce}
                  onClose={() => setInspector(null)}
                  onInspectTrace={(sid, label) => setDotInspectTrace({ sessionId: sid, label })}
                  onOpenBotInCrew={onSwitchToCrew}
                  onOpenUsage={onOpenUsage}
                  onOpenAccounts={() => openDetails("accounts")}
                  onRunProactiveCheck={runProactiveCheckNow}
                  onWorkChanged={(activeCount, waitingCount) => {
                    setDotActiveWorks(activeCount);
                    setDotWaitingWorks(waitingCount);
                  }}
                />
              )
            )}

            {inspector === "browser" && (
              <div className="bot-inspector-stage morph-enter">
                <LiveBrowserPanel
                  sessionId={sessionId}
                  state={liveBrowser ?? detail?.browser}
                  running={working}
                  onEnsureSession={resolveUploadSessionId}
                  onStateChange={setLiveBrowser}
                  onExpand={() => setBrowserExpanded(true)}
                  onContinueInChat={() => {
                    void continueBrowser();
                  }}
                  onSnapToChat={(screenshotPath) => {
                    setAttachments((prev) => [
                      ...prev,
                      { id: `snap-${Date.now()}`, kind: "image", name: baseName(screenshotPath), path: screenshotPath },
                    ]);
                    composerRef.current?.focus();
                  }}
                />
              </div>
            )}

            {inspector === "details" && (
              <>
                <div className="bot-details-tabs" role="tablist" aria-label="Bot details sections" ref={detailsPill.containerRef}>
                  {([
                    ["overview", "Overview"],
                    ["memory", "Memory"],
                    ["routines", "Routines"],
                    ["accounts", "Accounts"],
                    ...(hasWorkspaceTools ? [["workspace", "Workspace"] as const] : []),
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      ref={detailsPill.setItemRef(id)}
                      type="button"
                      role="tab"
                      aria-selected={detailsTab === id}
                      className={classNames("bot-details-tab", detailsTab === id && "active")}
                      onClick={() => setDetailsTab(id)}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="sliding-pill-indicator bot-details-indicator" style={detailsPill.pillStyle} aria-hidden="true" />
                </div>

                <AnimatedView viewKey={detailsTab} className="bot-inspector-stage">
                {detailsTab === "overview" && (
                  <form className="bot-inspector-content bot-profile-form" onSubmit={(event) => void saveProfile(event)}>
                    <div className="bot-overview-hero">
                      <BotFace appearance={appearance} working={working} size={42} />
                      <div className="bot-overview-copy">
                        <strong>{bot.name}</strong>
                        <span>{binding.providerLabel} · {binding.modelLabel}</span>
                      </div>
                      <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} compact />
                    </div>

                    <div className="bot-appearance-picker">
                      <span className="bot-field-label">Внешность</span>
                      <div className="bot-appearance-row">
                        <div className="bot-shape-strip" role="group" aria-label="Shape">
                          {BOT_SHAPES.map((shape) => (
                            <button
                              key={shape}
                              type="button"
                              className={classNames("bot-shape-btn", appearance.shape === shape && "active")}
                              onClick={() => void patchBot({ appearance: { ...appearance, shape } })}
                              title={shape}
                              aria-pressed={appearance.shape === shape}
                            >
                              <BotFace appearance={{ ...appearance, shape }} size={22} />
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="bot-appearance-row">
                        <div className="bot-gaze-strip" role="group" aria-label="Eyes">
                          {BOT_GAZES.map((gaze) => (
                            <button
                              key={gaze}
                              type="button"
                              className={classNames("bot-cap-chip", appearance.gaze === gaze && "active")}
                              onClick={() => void patchBot({ appearance: { ...appearance, gaze } })}
                              aria-pressed={appearance.gaze === gaze}
                            >
                              {gaze}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="bot-swatch-strip" role="group" aria-label="Color">
                        {[218, 188, 158, 130, 42, 24, 344, 276].map((hue) => (
                          <button
                            key={hue}
                            type="button"
                            className={classNames("bot-swatch", Math.abs(appearance.hue - hue) < 10 && "active")}
                            style={{ background: `hsl(${hue} 68% 62%)` }}
                            onClick={() => void patchBot({ appearance: { ...appearance, hue } })}
                            aria-label={`Color hue ${hue}`}
                          />
                        ))}
                        <input
                          type="range"
                          className="bot-hue-slider"
                          min={0}
                          max={359}
                          value={Math.round(appearance.hue)}
                          aria-label="Custom color hue"
                          onChange={(e) => void patchBot({ appearance: { ...appearance, hue: Number(e.target.value) } })}
                        />
                      </div>
                    </div>

                    <label>
                      <span>Display name</span>
                      <input value={pName} onChange={(event) => setPName(event.target.value)} />
                    </label>

                    <div className="bot-field">
                      <span>Role specialization</span>
                      <CustomSelect
                        ariaLabel="Role specialization"
                        value={pRole}
                        options={TEMPLATES.map((t) => ({ value: t.role, label: `${t.label} — ${t.tagline}` }))}
                        onChange={(val) => setPRole(val)}
                      />
                    </div>

                    <div className="bot-profile-field">
                      <span className="bot-field-label">Model & effort</span>
                      <BotModelPicker
                        config={config}
                        providerId={bot.providerId}
                        model={bot.model}
                        effort={bot.effort ?? "auto"}
                        routing={bot.routing}
                        globalRouting={globalRouting}
                        onSelectModel={(pid, nextModel) => void patchBot({ providerId: pid ?? null, model: nextModel })}
                        onSelectEffort={(nextEffort) => void patchBot({ effort: nextEffort })}
                        onSelectRoutingMode={(nextMode) => void patchBot({ routing: { ...(bot.routing ?? {}), mode: nextMode } })}
                        onResetDefault={() => void patchBot({ providerId: null, model: null })}
                        onOpenSettings={onOpenSettings}
                      />
                    </div>

                    <div className="bot-profile-field">
                      <span className="bot-field-label">Multi-model tier routing</span>
                      <div className="bot-routing-grid" role="group" aria-label="Bot routing mode">
                        {BOT_ROUTING_MODE_META.map((m) => {
                          const activeMode = bot.routing?.mode ?? globalRouting?.mode ?? "balanced";
                          return (
                            <button
                              key={m.id}
                              type="button"
                              className={classNames("bot-cap-chip", activeMode === m.id && "active")}
                              onClick={() => void patchBot({ routing: { ...(bot.routing ?? {}), mode: m.id } })}
                            >
                              <span>{m.label}</span>
                            </button>
                          );
                        })}
                      </div>
                      {(bot.routing?.mode ?? globalRouting?.mode ?? "balanced") !== "single" && (
                        <div className="bot-routing-tiers">
                          {([
                            { tier: "mechanical", label: "Browser & routines" },
                            { tier: "creative", label: "Writing & analysis" },
                            { tier: "orchestrator", label: "Strategy & planning" },
                          ] as Array<{ tier: BotModelTier; label: string }>).map(({ tier, label }) => {
                            const groups = buildConnectionGroups(config);
                            const autoModel = globalRouting?.[tier]?.model ?? autoDefaults[tier]?.model;
                            const opts: Array<{ value: string; label: string }> = [
                              { value: "", label: `Auto${autoModel ? ` (${autoModel})` : ""}` },
                            ];
                            for (const g of groups) {
                              for (const entry of g.models) {
                                opts.push({ value: `${g.id}::${entry.id}`, label: `${g.label} · ${entry.label}` });
                              }
                            }
                            const bound = bot.routing?.[tier];
                            const curVal = bound?.model
                              ? (opts.find((o) => o.value === `${bound.providerId ?? ""}::${bound.model}` || o.value.endsWith(`::${bound.model}`))?.value ?? "")
                              : "";
                            return (
                              <div key={tier} className="bot-routing-tier-row">
                                <span>{label}</span>
                                <CustomSelect
                                  size="sm"
                                  ariaLabel={label}
                                  value={curVal}
                                  options={opts}
                                  onChange={(val) => {
                                    const curCfg: BotRoutingConfig = bot.routing ?? { mode: globalRouting?.mode ?? "balanced" };
                                    if (!val) {
                                      const next = { ...curCfg };
                                      delete next[tier];
                                      void patchBot({ routing: next });
                                      return;
                                    }
                                    const sep = val.indexOf("::");
                                    const pid = sep > 0 && val.slice(0, sep) !== "default" ? val.slice(0, sep) : undefined;
                                    const mId = sep >= 0 ? val.slice(sep + 2) : val;
                                    void patchBot({
                                      routing: {
                                        ...curCfg,
                                        mode: curCfg.mode === "single" ? "custom" : curCfg.mode,
                                        [tier]: { providerId: pid, model: mId },
                                      },
                                    });
                                  }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <small className="bot-routing-hint">Or tell the bot in chat, e.g. “use free model for browser clicks”.</small>
                    </div>

                    <div className="bot-profile-field">
                      <span className="bot-field-label">Allowed capabilities</span>
                      <div className="bot-cap-grid compact">
                        {CAPABILITY_META.map((cap) => {
                          const Icon = cap.icon;
                          const disabled = cap.id === "delegate" && pIsolated;
                          const active = !disabled && pCaps.includes(cap.id);
                          return (
                            <button
                              key={cap.id}
                              type="button"
                              disabled={disabled}
                              className={classNames("bot-cap-chip", active && "active")}
                              onClick={() =>
                                setPCaps((cur) => cur.includes(cap.id) ? cur.filter((x) => x !== cap.id) : [...cur, cap.id])
                              }
                              title={cap.description}
                            >
                              <Icon size={12} /> <span>{cap.short}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="bot-profile-field">
                      <span className="bot-field-label">Approvals & Auto Review</span>
                      <div className="bot-policy-grid">
                        {APPROVAL_META.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={classNames("bot-cap-chip", pApproval === item.id && "active")}
                            onClick={() => setPApproval(item.id)}
                            title={item.hint}
                          >
                            <ShieldCheck size={12} /> <span>{item.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="bot-profile-field">
                      <span className="bot-field-label">Workspace folder</span>
                      <div className="bot-folder-row">
                        <button
                          type="button"
                          className="bot-folder-btn"
                          onClick={async () => {
                            const picked = await chooseWorkspaceFolder("Choose bot workspace folder");
                            if (picked) setPCwd(picked);
                          }}
                        >
                          <FolderOpen size={13} />
                          <span>{pCwd ? baseName(pCwd) : "Workspace default"}</span>
                        </button>
                        {pCwd && (
                          <button type="button" className="icon-btn" onClick={() => setPCwd("")} aria-label="Clear workspace folder">
                            <X size={13} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="bot-profile-toggles">
                      <label className="bot-toggle-row">
                        <span><Crown size={12} /> Chief coordinator</span>
                        <input
                          type="checkbox"
                          checked={pChief}
                          disabled={pIsolated}
                          onChange={(event) => setPChief(event.target.checked)}
                        />
                      </label>
                      <label className="bot-toggle-row">
                        <span><ShieldCheck size={12} /> Private (isolated from @team)</span>
                        <input
                          type="checkbox"
                          checked={pIsolated}
                          onChange={(event) => {
                            setPIsolated(event.target.checked);
                            if (event.target.checked) setPChief(false);
                          }}
                        />
                      </label>
                    </div>

                    <div className="bot-proactive-box">
                      <label className="bot-toggle-row">
                        <span><Radar size={12} /> Proactive check-ins (24/7)</span>
                        <input
                          type="checkbox"
                          checked={pProactiveEnabled}
                          onChange={(event) => setPProactiveEnabled(event.target.checked)}
                        />
                      </label>
                      <div className="bot-proactive-row">
                        <div className="bot-proactive-select">
                          <CustomSelect
                            size="sm"
                            ariaLabel="Proactive cadence"
                            value={String(pProactiveInterval)}
                            options={PROACTIVE_INTERVALS.map((opt) => ({ value: String(opt.minutes), label: opt.label }))}
                            onChange={(val) => setPProactiveInterval(Number(val) as BotProactiveInterval)}
                          />
                        </div>
                        <button
                          type="button"
                          className="bot-proactive-check-btn"
                          disabled={checkingProactive || working}
                          onClick={() => void runProactiveCheckNow()}
                        >
                          <Radar size={12} />
                          <span>{checkingProactive ? "Checking…" : "Check now"}</span>
                        </button>
                      </div>
                      <input
                        type="text"
                        aria-label="Proactive focus"
                        value={pProactiveFocus}
                        onChange={(event) => setPProactiveFocus(event.target.value)}
                        placeholder="What to watch proactively (inbox, deploys, mentions…)"
                      />
                      {(proactiveFeedback || bot.proactive?.lastCheckedAt) && (
                        <p className="bot-proactive-meta">
                          {proactiveFeedback ?? (
                            bot.proactive?.lastCheckedAt
                              ? `Last check: ${bot.proactive.lastOutcome === "updated" ? "Posted update" : bot.proactive.lastOutcome === "nothing_new" ? "Nothing urgent" : bot.proactive.lastOutcome ?? "Done"} · ${timeAgo(bot.proactive.lastCheckedAt)}`
                              : null
                          )}
                        </p>
                      )}
                    </div>

                    <label>
                      <span>Instructions</span>
                      <textarea
                        rows={4}
                        value={pNotes}
                        onChange={(event) => setPNotes(event.target.value)}
                        placeholder="Instructions, formatting rules, preferred output style…"
                      />
                    </label>

                    <div className="bot-profile-actions">
                      <button
                        type="submit"
                        className="bot-button"
                        disabled={savingProfile || !profileDirty}
                        aria-label="Save notes"
                      >
                        {savingProfile ? "Saving…" : savedNotice ? "Saved" : "Save profile"}
                      </button>
                      {!confirmRemove ? (
                        <button type="button" className="bot-danger" onClick={() => setConfirmRemove(true)}>
                          Remove bot
                        </button>
                      ) : (
                        <span className="bot-confirm-delete">
                          <button type="button" className="bot-danger solid" onClick={() => void onRemove(bot.id)}>
                            <Trash2 size={11} /> Confirm delete
                          </button>
                          <button type="button" className="bot-text-action" onClick={() => setConfirmRemove(false)}>
                            Cancel
                          </button>
                        </span>
                      )}
                    </div>
                  </form>
                )}

                {detailsTab === "memory" && (
                  <BotMemoryPanel
                    target={{ kind: "bot", botId: bot.id, botName: bot.name, isolated: bot.isolated }}
                    refreshToken={memoryRefresh}
                  />
                )}

                {detailsTab === "routines" && (
                  <BotWatchPanel
                    botId={bot.id}
                    initialPrompt={routineDraft}
                    onRunSkill={(skillName) => {
                      setDraft((cur) => cur ? `${cur.trimEnd()} /skill ${skillName} ` : `/skill ${skillName} `);
                      composerRef.current?.focus();
                    }}
                    onChanged={() => void loadMonitorMeta()}
                  />
                )}

                {detailsTab === "accounts" && (
                  <ConnectorsPanel
                    botId={bot.id}
                    botName={bot.name}
                    botIsolated={Boolean(bot.isolated)}
                    onChanged={() => {
                      void loadMonitorMeta();
                      void loadSessionDetail();
                    }}
                    onOpenInAppBrowserLogin={async (connector) => {
                      try {
                        const sid = await resolveUploadSessionId();
                        const res = await api.openBrowser(sid, connector.loginUrl || "https://about:blank", {
                          connector: connector.id,
                          label: connector.id,
                          attentionReason: `Sign in to ${connector.label} here, then open Accounts -> I signed in · Save session.`,
                        });
                        setLiveBrowser(res.state);
                        setInspector("browser");
                        return true;
                      } catch (err) {
                        setSendError(err instanceof Error ? err.message : "Could not open built-in browser.");
                        return false;
                      }
                    }}
                  />
                )}

                {detailsTab === "workspace" && (
                  <BotWorkspacePanel
                    sessionId={sessionId}
                    cwd={bot.cwd || config?.defaultCwd}
                    browserState={liveBrowser ?? detail?.browser}
                    working={working}
                    hideBrowserTab
                    tab={workspaceTab === "browser" ? "files" : workspaceTab}
                    onTabChange={setWorkspaceTab}
                    onEnsureSession={resolveUploadSessionId}
                    onBrowserStateChange={setLiveBrowser}
                    onExpandBrowser={() => setBrowserExpanded(true)}
                    onContinueBrowser={() => {
                      void continueBrowser();
                    }}
                    onSnapBrowserToChat={(screenshotPath) => {
                      setAttachments((prev) => [
                        ...prev,
                        { id: `snap-${Date.now()}`, kind: "image", name: baseName(screenshotPath), path: screenshotPath },
                      ]);
                      composerRef.current?.focus();
                    }}
                    runsCount={runsCount}
                    checkpoints={detail?.checkpoints}
                    diffRefreshToken={diffToken}
                    onSendReviewNotes={async (notes) => {
                      if (!notes.length) return;
                      const body = notes.map((n) => `- **${n.file}:${n.lineLabel}**\n\`\`\`\n${n.quote}\n\`\`\`\n${n.comment}`).join("\n\n");
                      await sendMessage(`Review notes on current diff:\n\n${body}`);
                    }}
                    onToast={(msg, kind) => {
                      if (kind === "error") setSendError(msg);
                      else setStatusNotice(msg);
                    }}
                    renderRuns={() => (
                      <>
                        {workers.length > 0 && (
                          <>
                            <div className="bot-section-head">
                              <span>Crew</span>
                              <em>{workers.length}</em>
                            </div>
                            <ul className="bot-workers">
                              {workers.map((worker) => (
                                <li key={worker.id} className="bot-worker">
                                  <button
                                    type="button"
                                    disabled={!worker.sessionId}
                                    onClick={() => worker.sessionId && onOpenChat(worker.sessionId)}
                                    aria-label={`Open ${worker.label} · ${worker.state}`}
                                  >
                                    {workerIcon(worker.state)}
                                    <span className="bot-worker-copy">
                                      <strong>{worker.label}</strong>
                                      <span>{worker.progress || worker.role || worker.state}</span>
                                    </span>
                                    <ArrowRight size={13} />
                                  </button>
                                </li>
                              ))}
                            </ul>
                          </>
                        )}

                        {(works.length > 0 || workNotes.length > 0 || standaloneSubSessions.length > 0) && (
                          <div className="bot-works-section">
                            <div className="bot-section-head">
                              <span>Delegations & Subagents</span>
                              <em>{works.length + standaloneSubSessions.length}</em>
                            </div>
                            {workNotes.length > 0 && (
                              <div className="bot-work-notes">
                                {workNotes.map((n) => (
                                  <div key={n.id} className="bot-work-note">
                                    <strong>@{n.fromName}:</strong> <span>{n.text}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            <ul className="bot-works-list">
                              {works.slice(0, 12).map((w) => {
                                const callerName = w.callerBotId ? bots.find((b) => b.id === w.callerBotId)?.name : undefined;
                                const targetName = bots.find((b) => b.id === w.botId)?.name;
                                const traceOpen = openWorkTraces.has(w.workId);
                                return (
                                  <li key={w.workId} className={classNames("bot-work-row", `status-${w.status}`)}>
                                    <div className="bot-work-row-top">
                                      <span className="bot-work-ref">#{w.workRef}</span>
                                      <span className={classNames("bot-work-status", w.status)}>{w.status}</span>
                                      <span className="bot-work-caller">
                                        {callerName ? `@${callerName} → ` : ""}{targetName ? `@${targetName}` : ""}
                                      </span>
                                      {w.toolCount != null && w.toolCount > 0 && (
                                        <span className="bot-subagent-stat">{w.toolCount} tools</span>
                                      )}
                                    </div>
                                    <p className="bot-work-goal">{w.goal}</p>
                                    {w.question && <p className="bot-work-question">Ask: {w.question}</p>}
                                    {w.resultSummary && !traceOpen && <p className="bot-work-summary">{w.resultSummary}</p>}
                                    {w.error && <p className="bot-work-question">Error: {w.error}</p>}
                                    {w.workerSessionId && (
                                      <button
                                        type="button"
                                        className="bot-subagent-inspect-btn"
                                        onClick={() => setOpenWorkTraces((cur) => {
                                          const next = new Set(cur);
                                          if (next.has(w.workId)) next.delete(w.workId);
                                          else next.add(w.workId);
                                          return next;
                                        })}
                                      >
                                        <Wrench size={11} />
                                        <span>{traceOpen ? "Hide execution log" : "Inspect tools & output"}</span>
                                        <ChevronRight size={11} className={classNames(traceOpen && "rotated")} />
                                      </button>
                                    )}
                                    {traceOpen && w.workerSessionId && (
                                      <WorkerTraceInspector sessionId={w.workerSessionId} onOpenThread={onOpenChat} />
                                    )}
                                  </li>
                                );
                              })}
                              {standaloneSubSessions.slice(0, 8).map((sub) => {
                                const traceOpen = openWorkTraces.has(sub.id);
                                return (
                                  <li key={sub.id} className="bot-work-row status-done">
                                    <div className="bot-work-row-top">
                                      <span className="bot-work-ref">{sub.role}</span>
                                      <span className="bot-work-status done">done</span>
                                      {sub.toolCount > 0 && <span className="bot-subagent-stat">{sub.toolCount} tools</span>}
                                    </div>
                                    <p className="bot-work-goal">{sub.title}</p>
                                    <button
                                      type="button"
                                      className="bot-subagent-inspect-btn"
                                      onClick={() => setOpenWorkTraces((cur) => {
                                        const next = new Set(cur);
                                        if (next.has(sub.id)) next.delete(sub.id);
                                        else next.add(sub.id);
                                        return next;
                                      })}
                                    >
                                      <Wrench size={11} />
                                      <span>{traceOpen ? "Hide execution log" : "Inspect tools & output"}</span>
                                      <ChevronRight size={11} className={classNames(traceOpen && "rotated")} />
                                    </button>
                                    {traceOpen && <WorkerTraceInspector sessionId={sub.id} onOpenThread={onOpenChat} />}
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        )}
                      </>
                    )}
                  />
                )}
                </AnimatedView>
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

export function BotsShell(props: Props) {
  return (
    <div className={classNames("bots", (props.onShowSidebar || props.surface === "dot") && "no-sidebar", props.surface === "dot" && "is-dot-surface")}>
      {props.creating ? (
        <CreateBot
          bots={props.bots}
          config={props.config}
          onCreate={props.onCreate}
          onCancel={props.onCloseCreate}
          onOpenSettings={props.onOpenSettings}
          canCancel={props.bots.length > 0}
        />
      ) : props.bot ? (
        <BotConversation
          key={props.bot.id}
          bot={props.bot}
          bots={props.bots}
          groups={props.groups}
          sessions={props.sessions}
          config={props.config}
          session={props.session}
          compactRoster={props.compactRoster}
          onSave={props.onSave}
          onPatch={props.onPatch}
          onRemove={props.onRemove}
          onSelectBot={props.onSelectBot}
          onSelectGroup={props.onSelectGroup}
          onShowSidebar={props.onShowSidebar}
          onOpenChat={props.onOpenChat}
          onOpenSettings={props.onOpenSettings}
          onOpenSettingsSection={props.onOpenSettingsSection}
          onOpenUsage={props.onOpenUsage}
          onSwitchToCrew={props.onSwitchToCrew}
          onRefreshBots={props.onRefreshBots}
          onRunResult={props.onRunResult}
          surface={props.surface}
          modeSwitcher={props.modeSwitcher}
          externalCall={props.externalCall}
        />
      ) : (
        <div className="bot-room-empty">
          <p>Select or create a bot from the roster to get started.</p>
          {props.onShowSidebar && (
            <button type="button" className="bot-button" onClick={props.onShowSidebar}>
              Show roster
            </button>
          )}
        </div>
      )}
    </div>
  );
}
