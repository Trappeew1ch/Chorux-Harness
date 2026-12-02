import { availableBotAppearance, botAppearance, type BotAppearance } from "../../../packages/core/src/bot-identity";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  Activity, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, AtSign, BookOpen, BookmarkCheck, BookmarkPlus,
  Brain, CalendarClock, Check, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Clock3, Compass, Copy, Crown,
  FileAudio, FileText, Film, FolderOpen, FolderTree, Globe, Image, Link2, Loader2, LoaderCircle,
  Lock, Monitor, PanelLeft, Paperclip, PauseCircle, Plug, Plus, Radar, RotateCcw, Search,
  Settings2, ShieldCheck, Sparkles, Square, Terminal, Trash2, Users, Wrench, X,
} from "lucide-react";
import { api, attachmentUrl, eventSource } from "./api";
import { filesFromDataTransfer, type UploadCandidate } from "./attachments";
import {
  BotTopAvatarStrip, BotTurnActivityCard, WorkerTraceInspector, bubbleClusterPos, workToSubagent,
  type BotSubagentEntry, type BotTraceStep, type BubbleClusterPos,
} from "./BotActivityTimeline";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { BotWatchPanel } from "./BotWatchPanel";
import { ConnectorBrandIcon, ProviderBrandIcon } from "./BrandIcons";
import { ConnectorsPanel } from "./ConnectorsPanel";
import { LiveBrowserPanel, type BrowserLiveState } from "./LiveBrowserPanel";
import { LiveUsageBadge } from "./AgentStatus";
import { Markdown } from "./Markdown";
import type { AttachmentRef } from "./tool-types";
import type {
  Attachment, Automation, BotApprovalPolicy, BotCapability, BotConnectorPublic, BotGroup, BotProfile,
  BotSubSessionSummary, BotWatch, BotWeeklySummary, BotWorkItem, ChatMessage, Config, Effort, LiveRunUsage,
  ModelConnection, NewBotProfile, Part, RunProgress, Session, SessionDetail, Suggestion, SwarmWorker,
} from "./types";
import { baseName, classNames, copyText, EFFORT_INFO, timeAgo, toolSubject, toolVerb } from "./util";
import { chooseWorkspaceFolder } from "./workspace-folder";

export type BotRunMode = "auto" | "research" | "agent";
type InspectorTab = "activity" | "memory" | "routines" | "accounts" | "profile";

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
}

const APPROVAL_META: Array<{ id: BotApprovalPolicy; label: string; hint: string }> = [
  { id: "ask_external", label: "Ask before external act", hint: "Confirm emails, outbound messages, edits, or site changes" },
  { id: "auto", label: "Auto Review", hint: "Execute autonomously with cited evidence & boundary checks" },
  { id: "readonly", label: "Read-only", hint: "Inspect sources & prepare drafts only — never modify files or send" },
];

const MODE_TOOLTIPS: Record<BotRunMode, { title: string; desc: string }> = {
  auto: {
    title: "Auto",
    desc: "Smart routing: chooses direct answer, web crew, or full tool agent automatically.",
  },
  research: {
    title: "Crew",
    desc: "Parallel multi-source web research & @teammate delegation with cited verification.",
  },
  agent: {
    title: "Agent",
    desc: "Direct bot run with workspace files, terminal, browser & connected accounts.",
  },
};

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

function formatRoutineSchedule(r: Automation): string {
  if (!r.enabled) return "Paused";
  if (r.lastOutcome === "failed") return r.lastError ? `Blocked · ${r.lastError.slice(0, 48)}` : "Last run failed";
  if (r.scheduleKind === "hourly") return "Every hour";
  if (r.scheduleKind === "daily") return `Every day at ${r.scheduleTime}`;
  if (r.scheduleKind === "weekdays") return `Weekdays at ${r.scheduleTime}`;
  if (r.scheduleKind === "weekly") return `Weekly at ${r.scheduleTime}`;
  return r.cron || "Scheduled";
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
  onSelectGroup?: (id: string) => void;
  onCreateGroup?: () => void;
  onEnsureChief?: () => Promise<void> | void;
  onRetry: () => void;
  compact?: boolean;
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
  onRunResult: (botId: string, sessionId: string) => void;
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

const SHAPES: Record<BotAppearance["shape"], string> = {
  round: "M48 6a42 42 0 1 1 0 84a42 42 0 1 1 0-84Z",
  square: "M48 8C79 8 88 17 88 48S79 88 48 88 8 79 8 48 17 8 48 8Z",
  triangle: "M36 13c5-10 19-10 24 0l27 46c8 14-2 26-15 26H24C11 85 1 73 9 59Z",
  diamond: "M35 12q13-11 26 0l23 22q14 14 0 28L61 84q-13 11-26 0L12 62q-14-14 0-28Z",
};

const FACES = {
  calm: { eyes: "M38 39v9m20-9v9", smile: "M45 58q3 3 6 0", y: 0 },
  side: { eyes: "M44 39v9m16-9v9", smile: "M49 57q3 3 6 0", y: 1 },
  bright: { eyes: "M38 41v6m20-7v9", smile: "M43 57q5 6 10 0", y: 6 },
  focused: { eyes: "M37 40l4 6m18-6-4 6", smile: "M46 58h4", y: 0 },
};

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
  return message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n\n");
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

function BotMessageAttachments({
  attachments,
  onOpenUrl,
  onInspectImage,
}: {
  attachments: Attachment[];
  onOpenUrl: (url: string) => void;
  onInspectImage: (att: Attachment) => void;
}) {
  if (!attachments.length) return null;
  return (
    <div className="bot-msg-attachments">
      {attachments.map((att) => {
        const Icon = ATTACHMENT_ICONS[att.kind] ?? FileText;
        const sizeLabel = formatAttachmentBytes(att.size);
        const mediaUrl = att.path ? attachmentUrl(att.path) : null;
        if (att.kind === "image" && mediaUrl) {
          return (
            <button
              key={att.id}
              type="button"
              className="bot-msg-img-card"
              onClick={() => onInspectImage(att)}
              title={`${att.name}${sizeLabel ? ` (${sizeLabel})` : ""} — Click to preview`}
            >
              <img src={mediaUrl} alt={att.name} loading="lazy" />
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
              <video src={mediaUrl} controls preload="metadata" playsInline />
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
              <audio src={mediaUrl} controls preload="metadata" />
            </div>
          );
        }
        const metaNote = typeof att.meta?.note === "string" ? att.meta.note : undefined;
        const lineCount = typeof att.meta?.lines === "number" ? `${att.meta.lines} lines` : undefined;
        const subtitle = [att.kind.toUpperCase(), lineCount, sizeLabel, metaNote].filter(Boolean).join(" · ");
        return mediaUrl && att.kind !== "folder" ? (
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
  if (state === "running" || state === "queued") return <LoaderCircle size={12} className="spin" />;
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

export function BotFace({ appearance, working = false, size = 36 }: { appearance: BotAppearance; working?: boolean; size?: number }) {
  const gradient = useId();
  const shine = useId();
  const { hue, shape, gaze } = appearance;
  const face = FACES[gaze];
  return (
    <svg className={classNames("bot-orb", working && "working")} viewBox="0 0 96 96"
      width={size} height={size} aria-hidden="true" data-shape={shape} data-gaze={gaze} data-hue={hue.toFixed(2)}>
      <defs>
        <radialGradient id={gradient} cx=".32" cy=".19" r=".86">
          <stop stopColor={`hsl(${hue} 58% 82%)`} />
          <stop offset=".53" stopColor={`hsl(${hue} 48% 58%)`} />
          <stop offset="1" stopColor={`hsl(${hue} 40% 38%)`} />
        </radialGradient>
        <linearGradient id={shine} x2=".7" y2="1">
          <stop stopColor="#fff" stopOpacity=".6" />
          <stop offset=".6" stopColor="#fff" stopOpacity=".06" />
          <stop offset="1" stopColor="#fff" stopOpacity=".24" />
        </linearGradient>
      </defs>
      <path d={SHAPES[shape]} fill={`url(#${gradient})`} stroke={`url(#${shine})`} strokeWidth="1.7" />
      <g transform={`translate(0 ${face.y})`} fill="none" stroke="#181c2c" strokeLinecap="round">
        <path className="bot-orb-eyes" d={face.eyes} strokeWidth="7" />
        <path d={face.smile} strokeWidth="4.6" />
      </g>
    </svg>
  );
}

function BotModelPicker({
  config,
  providerId,
  model,
  effort = "auto",
  onSelectModel,
  onSelectEffort,
  onResetDefault,
  onOpenSettings,
  align = "bottom",
  compact = false,
  openSignal = 0,
}: {
  config?: Config | null;
  providerId?: string | null;
  model?: string | null;
  effort?: Effort | null;
  onSelectModel: (providerId: string | undefined, model: string) => void;
  onSelectEffort?: (effort: Effort) => void;
  onResetDefault?: () => void;
  onOpenSettings?: () => void;
  align?: "top" | "bottom";
  compact?: boolean;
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
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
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
      <button
        type="button"
        className={classNames("bot-model-pill", compact && "compact", open && "open", binding.isOverride && "custom")}
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        title={`${binding.modelId} · ${EFFORT_INFO[activeEffort]?.label ?? activeEffort}`}
      >
        <ProviderBrandIcon providerId={providerId ?? binding.providerLabel} model={binding.modelId} size={12} />
        <span className="bot-model-pill-name">{binding.modelLabel}</span>
        <span className="bot-model-pill-effort">{effortLabel}</span>
        <ChevronDown size={11} className="bot-model-pill-caret" />
      </button>

      {open && (
        <div className={classNames("bot-model-popover", align === "top" ? "up" : "down")} role="dialog" aria-label="Choose model and effort">
          <div className="bot-model-pop-head">
            <span>Model & Reasoning</span>
            {binding.isOverride && onResetDefault && (
              <button
                type="button"
                className="bot-text-action"
                onClick={() => { onResetDefault(); setOpen(false); }}
              >
                Use workspace default
              </button>
            )}
          </div>

          {onSelectEffort && (
            <div className="bot-effort-strip" role="group" aria-label="Reasoning effort">
              {EFFORT_ORDER.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={classNames("bot-effort-btn", activeEffort === item && "active")}
                  onClick={() => onSelectEffort(item)}
                  title={EFFORT_INFO[item].description}
                >
                  {EFFORT_INFO[item].short}
                </button>
              ))}
            </div>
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

export function BotsRoster({
  bots,
  groups = [],
  activeId,
  activeGroupId,
  sessions,
  loadError,
  onSelect,
  onCreate,
  onSelectGroup,
  onCreateGroup,
  onEnsureChief,
  onRetry,
  compact = false,
}: RosterProps) {
  const [search, setSearch] = useState("");
  const [addingChief, setAddingChief] = useState(false);
  const statusByBot = new Map<string, Session["status"]>();
  const sessionByBot = new Map<string, Session>();
  for (const session of sessions) {
    if (session.meta.kind === "bot" && typeof session.meta.botId === "string") {
      statusByBot.set(session.meta.botId, session.status);
      sessionByBot.set(session.meta.botId, session);
    }
  }
  const hasChief = Boolean(bots?.some((b) => b.isChief));
  const filteredBots = useMemo(() => {
    if (!bots) return null;
    const q = search.trim().toLowerCase();
    const list = q
      ? bots.filter((b) => b.name.toLowerCase().includes(q) || templateForRole(b.role).label.toLowerCase().includes(q))
      : [...bots];
    return list.sort((a, b) => Number(Boolean(b.isChief)) - Number(Boolean(a.isChief)));
  }, [bots, search]);
  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter((g) => g.name.toLowerCase().includes(q));
  }, [groups, search]);

  return (
    <div className={classNames("bot-roster", compact && "compact")}>
      {!compact && (
        <div className="bot-roster-controls">
          <div className="bot-roster-head">
            <div className="bot-roster-title">
              <span>Bots</span>
              {bots && <em className="bot-roster-count">{bots.length}</em>}
            </div>
            <div className="bot-roster-head-actions">
              {bots && !hasChief && onEnsureChief && (
                <button
                  type="button"
                  className="bot-chief-cta"
                  disabled={addingChief}
                  onClick={() => {
                    setAddingChief(true);
                    void Promise.resolve(onEnsureChief()).finally(() => setAddingChief(false));
                  }}
                  title="Add Chief Coordinator bot (delegates across your team)"
                >
                  <Crown size={11} />
                  <span>{addingChief ? "Adding…" : "+ Chief"}</span>
                </button>
              )}
              <button className="bot-new-btn" onClick={onCreate} aria-label="New bot" title="Create bot">
                <Plus size={14} />
              </button>
            </div>
          </div>
          {bots && (
            <label className="bot-roster-search">
              <Search size={12} aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search bots & groups"
                aria-label="Search bots and groups"
              />
            </label>
          )}
        </div>
      )}
      {bots === null && loadError ? (
        <div className="bot-roster-empty">
          <p>{loadError}</p>
          <button className="bot-retry" onClick={onRetry}>Retry</button>
        </div>
      ) : filteredBots === null ? (
        <div className="bot-roster-empty" role="status">Loading bots…</div>
      ) : (
        <div className="bot-roster-list" role="list">
          {filteredBots.length === 0 && filteredGroups.length === 0 ? (
            <div className="bot-roster-empty">No matching bots or groups.</div>
          ) : (
            <>
              {filteredBots.map((bot) => {
                const appearance = botAppearance(bot);
                const session = sessionByBot.get(bot.id);
                const status = statusByBot.get(bot.id);
                const unread = Boolean(session?.unread);
                const active = !activeGroupId && bot.id === activeId;
                const roleMeta = templateForRole(bot.role);
                const stamp = formatRosterTime(session?.updatedAt);
                const subtitle = status === "working"
                  ? "Working now…"
                  : status === "attention"
                    ? "Needs your approval"
                    : unread
                      ? "New update ready"
                      : roleMeta.tagline;
                return (
                  <button
                    key={bot.id}
                    role="listitem"
                    aria-label={`Open ${bot.name}`}
                    aria-current={active ? "true" : undefined}
                    className={classNames("bot-card", active && "active")}
                    style={portraitColor(appearance)}
                    onClick={() => onSelect(bot.id)}
                  >
                    <span className="bot-card-orb-wrap">
                      <BotFace appearance={appearance} working={status === "working"} size={compact ? 26 : 36} />
                      {status === "working" && <span className="bot-card-dot working" aria-hidden="true" />}
                    </span>
                    <span className="bot-card-body">
                      <span className="bot-card-top">
                        <strong>{bot.name}</strong>
                        {bot.isChief && <Crown size={11} className="bot-badge-icon chief" aria-label="Chief" />}
                        {bot.isolated && <Lock size={11} className="bot-badge-icon private" aria-label="Private" />}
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
                );
              })}

              {!compact && onSelectGroup && (
                <div className="bot-roster-groups-section">
                  <div className="bot-roster-subhead">
                    <span>Groups {groups.length > 0 ? `· ${groups.length}` : ""}</span>
                    {onCreateGroup && (
                      <button
                        type="button"
                        className="bot-text-action"
                        onClick={onCreateGroup}
                        title="Create group chat"
                      >
                        <Plus size={11} /> New group
                      </button>
                    )}
                  </div>
                  {filteredGroups.map((group) => {
                    const active = group.id === activeGroupId;
                    const busy = Boolean(group.workingBotIds?.length);
                    return (
                      <button
                        key={group.id}
                        type="button"
                        role="listitem"
                        className={classNames("bot-card bot-group-card", active && "active")}
                        onClick={() => onSelectGroup(group.id)}
                      >
                        <span className="bot-card-orb-wrap">
                          <span className="bot-group-orb" aria-hidden="true">
                            <Users size={15} />
                          </span>
                          {busy && <span className="bot-card-dot working" aria-hidden="true" />}
                        </span>
                        <span className="bot-card-body">
                          <span className="bot-card-top">
                            <strong>{group.name}</strong>
                            <span className="bot-group-count-pill">{group.members.length}</span>
                          </span>
                          <span className="bot-card-meta">
                            <span className="bot-card-snippet">
                              {busy ? "Bots replying…" : `${group.mode === "admin" ? "Admin triage" : "Everyone"} · ${group.todos.filter((t) => !t.done).length} open todos`}
                            </span>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {compact && (
            <button className="bot-card add-compact" onClick={onCreate} aria-label="New bot">
              <Plus size={14} /><span>New bot</span>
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
  const [template, setTemplate] = useState<RoleTemplate>(TEMPLATES[0]);
  const [name, setName] = useState("");
  const [notes, setNotes] = useState(TEMPLATES[0].notes);
  const [notesEdited, setNotesEdited] = useState(false);
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<Effort>(TEMPLATES[0].effort);
  const [capabilities, setCapabilities] = useState<BotCapability[]>(TEMPLATES[0].capabilities);
  const [cwd, setCwd] = useState<string>("");
  const [isolated, setIsolated] = useState(false);
  const [approvalPolicy, setApprovalPolicy] = useState<BotApprovalPolicy>("auto");
  const [hueOffset, setHueOffset] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const usedAppearances = useMemo(() => bots.map((entry) => botAppearance(entry)), [bots]);
  const baseAppearance = useMemo(
    () => availableBotAppearance(template.appearance, usedAppearances),
    [template, usedAppearances],
  );
  const appearance: BotAppearance = useMemo(() => ({
    ...baseAppearance,
    hue: (baseAppearance.hue + hueOffset) % 360,
  }), [baseAppearance, hueOffset]);

  function pickTemplate(next: RoleTemplate) {
    setTemplate(next);
    setEffort(next.effort);
    setCapabilities([...next.capabilities]);
    if (!notesEdited) setNotes(next.notes);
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
        name: name.trim() || template.label,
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

  return (
    <div className="bot-create-scroll">
      <form className="bot-create" style={portraitColor(appearance)} onSubmit={(event) => void submit(event)}>
        <div className="bot-create-top">
          <button
            type="button"
            className="bot-orb-picker"
            onClick={() => setHueOffset((offset) => (offset + 47) % 360)}
            title="Click to cycle bot aura color"
          >
            <div className="bot-create-halo">
              <BotFace appearance={appearance} size={64} />
            </div>
            <span className="bot-orb-hint">Click aura</span>
          </button>
          <div className="bot-create-head">
            <span className="bot-eyebrow">Create specialized agent</span>
            <h2>Give this bot a clear role, model & boundary</h2>
            <p>Each bot owns a persistent workspace room, model override, proactive routines, and tool permissions.</p>
          </div>
          {canCancel && (
            <button type="button" className="icon-btn" onClick={onCancel} aria-label="Close panel">
              <X size={16} />
            </button>
          )}
        </div>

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
                <div className="bot-template-head">
                  <strong>{entry.label}</strong>
                  <span>{entry.tagline}</span>
                </div>
                <p>{entry.description}</p>
              </button>
            );
          })}
        </div>

        <div className="bot-create-fields">
          <div className="bot-create-row">
            <label className="bot-field">
              <span>Name</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={template.label}
                autoFocus
              />
            </label>

            <div className="bot-field">
              <span>Model & reasoning</span>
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
          </div>

          <div className="bot-create-row">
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

          <div className="bot-field">
            <span>Approvals & boundaries</span>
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

          <label className="bot-field">
            <span>Standing instructions & memory <em className="bot-optional">Optional</em></span>
            <textarea
              rows={3}
              value={notes}
              onChange={(event) => { setNotesEdited(true); setNotes(event.target.value); }}
              placeholder="Sources to trust, formatting conventions, folders or deliverables it owns…"
            />
          </label>
        </div>

        {error && <p className="bot-error" role="alert">{error}</p>}

        <div className="bot-create-actions">
          {canCancel && <button type="button" className="bot-text-action" onClick={onCancel}>Cancel</button>}
          <button type="submit" className="bot-button primary" disabled={saving}>
            {saving ? "Creating bot…" : "Create bot"}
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
      replies: Array<{
        message: ChatMessage;
        text: string;
        attachments: Attachment[];
      }>;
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
  ): Extract<BotTimelineEntry, { kind: "turn" }> | null => {
    const slice = messages.slice(startIdx, endIdx);
    const stepMap = new Map<string, BotTraceStep>();
    const stepOrder: string[] = [];
    const replies: Array<{ message: ChatMessage; text: string; attachments: Attachment[] }> = [];

    for (const msg of slice) {
      if (msg.meta?.hidden && msg.meta?.kind !== "tool_results") continue;
      for (const part of msg.parts) {
        if (part.type === "tool_call") {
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
          replies.push({ message: msg, text, attachments: combinedAtts });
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

    if (!tools.length && !subagents.length && !replies.length) return null;
    return {
      kind: "turn",
      key: slice[0]?.id ?? `turn-${startIdx}`,
      promptSummary,
      tools,
      subagents,
      replies,
      createdAt: replies[0]?.message.createdAt ?? slice[0]?.createdAt ?? promptCreatedAt,
      running: isLast && working,
    };
  };

  if (userIndices.length === 0) {
    const headTurn = buildTurnBetween(0, messages.length, 0, Infinity, undefined, true);
    if (headTurn) timeline.push(headTurn);
    return timeline;
  }

  if (userIndices[0] > 0) {
    const pre = buildTurnBetween(0, userIndices[0], 0, messages[userIndices[0]].createdAt, undefined, false);
    if (pre) timeline.push(pre);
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
    const nextCreatedAt = u + 1 < userIndices.length ? messages[nextIdx].createdAt : Infinity;
    const turn = buildTurnBetween(
      idx + 1,
      nextIdx,
      userMsg.createdAt,
      nextCreatedAt,
      uText,
      u === userIndices.length - 1,
    );
    if (turn) timeline.push(turn);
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
  onRunResult,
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
  onRunResult: (botId: string, sessionId: string) => void;
}) {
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
  const [liveUsage, setLiveUsage] = useState<LiveRunUsage | null>(null);
  const [liveProgress, setLiveProgress] = useState<RunProgress | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lightbox, setLightbox] = useState<Attachment | null>(null);
  const [browserExpanded, setBrowserExpanded] = useState(false);
  const [liveBrowser, setLiveBrowser] = useState<BrowserLiveState | undefined>(undefined);
  const [runMode, setRunMode] = useState<BotRunMode>("auto");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const [inspector, setInspector] = useState<InspectorTab | null>("activity");
  const [routineDraft, setRoutineDraft] = useState<string | undefined>(undefined);
  const [modelSignal, setModelSignal] = useState(0);
  const [watch, setWatch] = useState<BotWatch | null>(null);
  const [routines, setRoutines] = useState<Automation[]>([]);
  const [connectors, setConnectors] = useState<BotConnectorPublic[]>([]);
  const [summary, setSummary] = useState<BotWeeklySummary | null>(null);
  const [works, setWorks] = useState<BotWorkItem[]>([]);
  const [workNotes, setWorkNotes] = useState<Array<{ id: string; fromName: string; text: string; createdAt: number }>>([]);
  const [subSessions, setSubSessions] = useState<BotSubSessionSummary[]>([]);
  const [liveTools, setLiveTools] = useState<Record<string, BotTraceStep>>({});
  const [openWorkTraces, setOpenWorkTraces] = useState<Set<string>>(() => new Set());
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
  const [savingProfile, setSavingProfile] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const threadRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const attachFileRef = useRef<HTMLInputElement>(null);
  const attachMediaRef = useRef<HTMLInputElement>(null);
  const attachWrapRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const [followBottom, setFollowBottom] = useState(true);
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
    setConfirmRemove(false);
    setSavedNotice(false);
    setSavedSkillMsgId(null);
    setSendError(undefined);
    setRoutineDraft(undefined);
    setAttachments([]);
    setAttachOpen(false);
    setLightbox(null);
  }, [bot.id, bot.name, bot.role, bot.notes, bot.capabilities, bot.approvalPolicy, bot.cwd, bot.isolated, bot.isChief]);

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
      const [nextWatch, nextRoutines, nextConns, nextSummary, nextWorks] = await Promise.all([
        api.botWatch(bot.id).catch(() => null),
        api.botRoutines(bot.id).catch(() => []),
        api.connectors().then((r) => r.connectors).catch(() => []),
        api.botSummary(bot.id).catch(() => null),
        api.botWorks(bot.id).catch(() => ({ works: [], notes: [], subSessions: [] })),
      ]);
      setWatch(nextWatch);
      setRoutines(nextRoutines);
      setConnectors(nextConns);
      setSummary(nextSummary);
      setWorks(nextWorks.works);
      setWorkNotes(nextWorks.notes);
      setSubSessions(nextWorks.subSessions ?? []);
    } catch { /* ignore */ }
  }, [bot.id]);

  useEffect(() => {
    void loadMonitorMeta();
  }, [loadMonitorMeta]);

  useEffect(() => {
    if (session?.id && session.unread) {
      void api.patchSession(session.id, { unread: false }).catch(() => undefined);
    }
  }, [session?.id, session?.unread]);

  useEffect(() => {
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
    setFollowBottom(true);
  }, [sessionId]);

  const loadSessionDetail = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) {
      setDetail(null);
      return;
    }
    try {
      const next = await api.session(sessionId, "recent", signal);
      if (!signal?.aborted) {
        setDetail(next);
        setLiveUsage(next.liveUsage ?? null);
        setLiveProgress(next.progress ?? null);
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
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") { /* ignore */ }
    }
  }, [sessionId]);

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

    const source = eventSource(sessionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void loadSessionDetail(controller.signal);
      }, 280);
    };
    source.onmessage = (raw) => {
      try {
        const parsed = JSON.parse(raw.data) as {
          type?: string;
          open?: boolean;
          url?: string;
          title?: string;
          profileLabel?: string;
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
        } else if (parsed.type === "run.progress" && parsed.progress) {
          setLiveProgress(parsed.progress);
        } else if (parsed.type === "tool.start" && parsed.callId && parsed.name) {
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
          setMemoryRefresh((n) => n + 1);
          void loadMonitorMeta();
        } else if (parsed.type === "browser.state") {
          setLiveBrowser({
            open: Boolean(parsed.open),
            url: parsed.url,
            title: parsed.title,
            profileLabel: parsed.profileLabel,
          });
          if (parsed.open) setInspector((cur) => cur ?? "activity");
        }
      } catch { /* ignore */ }
      scheduleRefresh();
    };
    const poll = setInterval(() => {
      void loadSessionDetail(controller.signal);
    }, 3000);

    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      source.close();
    };
  }, [sessionId, loadSessionDetail]);

  const messages = useMemo(() => {
    const recent = detail?.messages ?? [];
    const recentIds = new Set(recent.map((m) => m.id));
    const base = [...olderMessages.filter((m) => !recentIds.has(m.id)), ...recent];
    if (detail?.inFlight && !base.some((m) => m.id === detail.inFlight?.id)) {
      return [...base, detail.inFlight];
    }
    return base;
  }, [detail, olderMessages]);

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
        && msg.parts.some((p) => (p.type === "text" && p.text.trim()) || p.type === "attachment")) {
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
    el.scrollTop = botPrependRef.current.top + el.scrollHeight - botPrependRef.current.height;
    botPrependRef.current = undefined;
    setFollowBottom(false);
  }, [messages.length, olderCursor]);

  useEffect(() => {
    if (followBottom && !botPrependRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [messages.length, followBottom, working]);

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

  async function sendMessage(text?: string) {
    const content = (text ?? draft).trim();
    const attached = text ? [] : attachments;
    if ((!content && attached.length === 0) || sending || uploading) return;
    if (content === "/routine" || content.startsWith("/routine ")) {
      const stripped = content.replace(/^\/routine\s*/, "").trim();
      setRoutineDraft(stripped || undefined);
      setInspector("routines");
      if (!text) setDraft("");
      return;
    }
    setSending(true);
    setSendError(undefined);
    setFollowBottom(true);
    if (!text) {
      setDraft("");
      setAttachments([]);
      setMentionQuery(null);
    }
    try {
      const result = await api.runBot(bot.id, {
        ...(content ? { message: content } : {}),
        mode: runMode,
        ...(attached.length ? { attachments: attached } : {}),
      });
      onRunResult(bot.id, result.sessionId);
      await loadSessionDetail();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not send message to bot");
      if (!text) {
        setDraft(content);
        if (attached.length) setAttachments((cur) => [...attached, ...cur]);
      }
    } finally {
      setSending(false);
    }
  }

  async function stopRun() {
    if (!sessionId) return;
    try {
      await api.abort(sessionId);
      await loadSessionDetail();
    } catch { /* ignore */ }
  }

  async function handleCopy(id: string, text: string) {
    if (await copyText(text)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1400);
    }
  }

  function openRoutineFromPrompt(prompt?: string) {
    setRoutineDraft(prompt?.trim() || undefined);
    setInspector("routines");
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
  const activeRoutineCount = routines.filter((r) => r.enabled).length;
  const enabledProactiveCount = activeRoutineCount + (watch?.enabled ? 1 : 0);
  const grantedConnectors = useMemo(
    () => connectors.filter((c) => c.status === "connected" && Boolean(c.botGrants?.[bot.id])),
    [connectors, bot.id],
  );
  const suggestions = (!working && detail?.suggestions?.length) ? detail.suggestions : [];
  const activeTool = detail?.activeTools?.[0];
  const latestUserPrompt = [...messages].reverse().find((m) => m.role === "user" && m.meta?.kind !== "tool_results" && !m.meta?.hidden);

  const profileDirty =
    pName.trim() !== bot.name
    || pRole !== bot.role
    || pNotes !== (bot.notes ?? "")
    || pCwd.trim() !== (bot.cwd ?? "")
    || pApproval !== (bot.approvalPolicy ?? "auto")
    || pIsolated !== Boolean(bot.isolated)
    || pChief !== Boolean(bot.isChief)
    || JSON.stringify([...pCaps].sort()) !== JSON.stringify([...botCapabilities].sort());

  return (
    <div className="bot-room" style={portraitColor(appearance)}>
      {compactRoster}

      <BotTopAvatarStrip
        bots={bots}
        groups={groups}
        sessions={sessions}
        activeBotId={bot.id}
        onSelectBot={onSelectBot}
        onSelectGroup={onSelectGroup}
      />

      <header className="bot-head">
        <div className="bot-head-left">
          {onShowSidebar && (
            <button type="button" className="icon-btn" onClick={onShowSidebar} aria-label="Show sidebar">
              <PanelLeft size={16} />
            </button>
          )}
          <BotFace appearance={appearance} working={working} size={26} />
          <h2 className="bot-head-title">{bot.name}</h2>
          {bot.isChief && <Crown size={12} className="bot-head-flag chief" aria-label="Chief coordinator" />}
          {bot.isolated && <Lock size={12} className="bot-head-flag private" aria-label="Private isolated bot" />}
          {watch?.enabled && (
            <button
              type="button"
              className={classNames("bot-head-watch", watch.outcome === "error" && "error")}
              onClick={() => setInspector("routines")}
              title={watch.outcome === "error" ? (watch.error || "Watch error — click to inspect") : "Page watch active"}
            >
              <Radar size={11} />
              <span>{watch.outcome === "error" ? "Blocked" : "Watching"}</span>
            </button>
          )}
          <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} />
        </div>

        <div className="bot-head-actions">
          <div className="bot-segmented" role="tablist" aria-label="Bot inspector panels">
            <button
              type="button"
              role="tab"
              aria-selected={inspector === "activity"}
              className={classNames("bot-seg-btn icon-only", inspector === "activity" && "active")}
              onClick={() => toggleInspector("activity")}
              title={`${bot.name}'s screen & telemetry`}
              aria-label="Screen and telemetry"
            >
              <Monitor size={14} />
              {workers.length > 0 && <em className="bot-seg-count">{workers.length}</em>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspector === "memory"}
              className={classNames("bot-seg-btn", inspector === "memory" && "active")}
              onClick={() => toggleInspector("memory")}
            >
              <Brain size={13} />
              <span>Memory</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspector === "routines"}
              className={classNames("bot-seg-btn", inspector === "routines" && "active")}
              onClick={() => toggleInspector("routines")}
            >
              <CalendarClock size={13} />
              <span>Routines</span>
              {enabledProactiveCount > 0 && <em className="bot-seg-count pulse">{enabledProactiveCount}</em>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspector === "accounts"}
              className={classNames("bot-seg-btn", inspector === "accounts" && "active")}
              onClick={() => toggleInspector("accounts")}
            >
              <Plug size={13} />
              <span>Accounts</span>
              {grantedConnectors.length > 0 && <em className="bot-seg-count pulse">{grantedConnectors.length}</em>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspector === "profile"}
              className={classNames("bot-seg-btn", inspector === "profile" && "active")}
              onClick={() => toggleInspector("profile")}
            >
              <BookOpen size={13} />
              <span>Profile</span>
            </button>
          </div>

          {sessionId && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => onOpenChat(sessionId)}
              title="Open full workspace thread"
              aria-label="Open full thread"
            >
              <ArrowRight size={15} />
            </button>
          )}
        </div>
      </header>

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
          {dragging && (
            <div className="bot-drop-overlay" role="status">
              <Paperclip size={22} />
              <strong>Drop files, photos, video, PDF or folders for {bot.name}</strong>
            </div>
          )}

          {messages.length === 0 ? (
            <div className="bot-empty">
              <div className="bot-empty-stage">
                <div className="bot-empty-halo">
                  <BotFace appearance={appearance} working={working} size={74} />
                </div>
                <h3>{bot.name} is ready</h3>
                <p>{template.description}</p>

                <div className="bot-stage-pills">
                  {CAPABILITY_META.filter((c) => botCapabilities.includes(c.id)).map((cap) => {
                    const Icon = cap.icon;
                    return (
                      <span key={cap.id} className="bot-stage-pill" title={cap.description}>
                        <Icon size={11} /> {cap.short}
                      </span>
                    );
                  })}
                  {bot.isolated && (
                    <span className="bot-stage-pill private">
                      <Lock size={11} /> Isolated memory
                    </span>
                  )}
                  {grantedConnectors.map((conn) => (
                    <button
                      key={conn.id}
                      type="button"
                      className="bot-stage-pill account"
                      onClick={() => setInspector("accounts")}
                      title={`${conn.label}${conn.accountLabel ? ` (${conn.accountLabel})` : ""}`}
                    >
                      <ConnectorBrandIcon connector={conn} size={12} /> {conn.label}
                    </button>
                  ))}
                  {grantedConnectors.length === 0 && (
                    <button
                      type="button"
                      className="bot-stage-pill connect-cta"
                      onClick={() => setInspector("accounts")}
                    >
                      <Plus size={10} /> Connect GitHub / Mail / X
                    </button>
                  )}
                </div>

                {teammates.length > 0 && (
                  <div className="bot-team-line">
                    <Users size={12} />
                    <span>Can delegate to</span>
                    {teammates.slice(0, 4).map((mate) => (
                      <button
                        key={mate.id}
                        type="button"
                        className="bot-team-pill"
                        onClick={() => updateDraft(`${draft ? `${draft.trimEnd()} ` : ""}@${mate.name} `)}
                      >
                        @{mate.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="bot-starter-grid">
                {template.starters.map((starter) => (
                  <button
                    key={starter.title}
                    type="button"
                    className="bot-starter-card"
                    onClick={() => {
                      if (starter.kind === "routine") {
                        openRoutineFromPrompt(starter.prompt);
                      } else {
                        setDraft(starter.prompt);
                        composerRef.current?.focus();
                      }
                    }}
                  >
                    <div className="bot-starter-head">
                      <strong>{starter.title}</strong>
                      {starter.kind === "routine"
                        ? <span className="bot-starter-tag routine">Routine</span>
                        : <ArrowRight size={13} className="bot-starter-arrow" />}
                    </div>
                    <span>{starter.prompt}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              className="bot-thread"
              ref={threadRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                const atBottom = distFromBottom < 48;
                setFollowBottom(atBottom);
                if (!atBottom && el.scrollTop < 180) {
                  botUserBrowsedUpRef.current = true;
                  void loadOlderBotMessages();
                } else if (atBottom && el.scrollTop > 160) {
                  botUserBrowsedUpRef.current = false;
                }
              }}
              onWheel={(event) => {
                const el = event.currentTarget;
                if (event.deltaY >= -2) return;
                botUserBrowsedUpRef.current = true;
                if (el.scrollTop < 180) {
                  setFollowBottom(false);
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
                            onOpenUrl={openExternalLink}
                            onInspectImage={setLightbox}
                          />
                        )}
                        {text && (
                          <div className={classNames("bot-user-bubble", `cluster-${uPos}`)}>
                            <div className="bot-user-text">{formatMentionParts(text)}</div>
                          </div>
                        )}
                        {showUserTime && (
                          <time className="bot-user-outer-time">{formatThreadTime(message.createdAt)}</time>
                        )}
                      </div>
                    </article>
                  );
                }

                const isLast = idx === timelineTurns.length - 1;
                const hasActivity = entry.tools.length > 0 || entry.subagents.length > 0;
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
                      <BotTurnActivityCard
                        sessionId={sessionId}
                        summaryTitle={entry.promptSummary}
                        tools={entry.tools}
                        subagents={entry.subagents}
                        running={entry.running}
                        onOpenFile={sessionId ? () => onOpenChat(sessionId) : undefined}
                        onOpenThread={onOpenChat}
                      />

                      {entry.replies.map(({ message, text, attachments: combinedAttachments }, rIdx) => {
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
                                onOpenUrl={openExternalLink}
                                onInspectImage={setLightbox}
                              />
                            )}
                            {text && (
                              <div className={classNames("bot-assistant-bubble", `cluster-${rPos}`)}>
                                {showHead && (
                                  <div className="bot-reply-head">
                                    <BotFace appearance={appearance} size={18} />
                                    <strong>{bot.name}</strong>
                                    <span>{binding.modelLabel}</span>
                                    <time>{formatThreadTime(message.createdAt)}</time>
                                  </div>
                                )}
                                <div className="bot-assistant-body">
                                  <Markdown
                                    text={text}
                                    onLink={openExternalLink}
                                    onOpenFile={sessionId ? () => onOpenChat(sessionId) : undefined}
                                  />
                                </div>
                                {!showHead && showFoot && <time className="bot-bubble-inline-time">{formatThreadTime(message.createdAt)}</time>}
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
                              <div className="bot-msg-actions assistant">
                                <button type="button" onClick={() => void handleCopy(message.id, text)}>
                                  {copiedId === message.id ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
                                </button>
                                <button type="button" onClick={() => openRoutineFromPrompt(`Continue & track: ${text.slice(0, 220)}`)}>
                                  <CalendarClock size={11} /> Routine
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void saveMessageAsSkill(message.id, latestUserPrompt ? `${messageText(latestUserPrompt)}\n\nExpected workflow & format:\n${text}` : text)}
                                >
                                  {savedSkillMsgId === message.id
                                    ? <><BookmarkCheck size={11} /> Saved skill</>
                                    : <><BookmarkPlus size={11} /> Save skill</>}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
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
                      <Sparkles size={12} />
                      <span>{suggestion.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {working && (() => {
                const progressNow = liveProgress ?? detail?.progress;
                const isIdleWait = progressNow?.phase === "waiting";
                return (
                  <div className={classNames("bot-thinking", isIdleWait && "idle-wait")} role="status">
                    <div className="bot-thinking-status">
                      {isIdleWait ? <Clock3 size={13} /> : <LoaderCircle size={13} className="spin" />}
                      <span>
                        {isIdleWait
                          ? (progressNow?.detail || `${PHASE_LABELS.waiting}…`)
                          : activeTool
                            ? (() => {
                                const subj = toolSubject(activeTool.name, activeTool.input);
                                return `${toolVerb(activeTool.name, true)}${subj ? ` · ${subj}` : ""}…`;
                              })()
                            : workers.some((w) => w.state === "running")
                              ? `Crew active (${workers.filter((w) => w.state === "running").map((w) => w.label).join(", ")})…`
                              : `${PHASE_LABELS[progressNow?.phase ?? ""] ?? `${bot.name} is thinking`}…`}
                      </span>
                    </div>
                    <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} compact />
                  </div>
                );
              })()}

              <div ref={bottomRef} />
            </div>
          )}

          {!followBottom && messages.length > 0 && (
            <button
              type="button"
              className="bot-jump-bottom"
              onClick={() => { setFollowBottom(true); bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }}
              aria-label="Jump to latest"
            >
              <ArrowDown size={14} />
            </button>
          )}

          <div className="bot-composer-wrap">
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
                            <img className="bot-attach-thumb" src={attachmentUrl(att.path)} alt="" />
                            <img className="bot-attach-full" src={attachmentUrl(att.path)} alt="" />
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
                rows={2}
                value={draft}
                onChange={(event) => updateDraft(event.target.value, event.target.selectionStart)}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData?.files ?? []);
                  if (!files.length) return;
                  event.preventDefault();
                  void uploadBotFiles(files.map((file) => ({ file, path: file.name })));
                }}
                onKeyDown={onComposerKeyDown}
                placeholder={
                  teammates.length > 0
                    ? `Message ${bot.name}… Type @ to involve teammates, drop files, or /routine`
                    : `Message ${bot.name}… Drop media or docs, paste images, or type /routine`
                }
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
                      {uploading ? <Loader2 size={14} className="spin" /> : <Plus size={15} />}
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
                    align="top"
                    compact
                    openSignal={modelSignal}
                    onSelectModel={(pid, nextModel) => void patchBot({ providerId: pid ?? null, model: nextModel })}
                    onSelectEffort={(nextEffort) => void patchBot({ effort: nextEffort })}
                    onResetDefault={() => void patchBot({ providerId: null, model: null })}
                    onOpenSettings={onOpenSettings}
                  />

                  <div className="bot-mode-group" role="group" aria-label="Execution mode">
                    {([
                      ["auto", "Auto"],
                      ["research", "Crew"],
                      ["agent", "Agent"],
                    ] as const).map(([value, label]) => {
                      const tip = MODE_TOOLTIPS[value];
                      return (
                        <div key={value} className="bot-mode-item">
                          <button
                            type="button"
                            className={classNames("bot-mode-btn", runMode === value && "active")}
                            onClick={() => setRunMode(value)}
                            aria-label={`${tip.title}: ${tip.desc}`}
                          >
                            {label}
                          </button>
                          <div className="bot-tooltip" role="tooltip">
                            <strong>{tip.title}</strong>
                            <span>{tip.desc}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {teammates.length > 0 && (
                    <button
                      type="button"
                      className="bot-tool-btn"
                      onClick={() => updateDraft(`${draft}${draft && !draft.endsWith(" ") ? " " : ""}@`)}
                      title="Delegate to teammate bot"
                    >
                      <AtSign size={12} /> <span>Team</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="bot-tool-btn"
                    onClick={() => openRoutineFromPrompt(draft)}
                    title="Turn into scheduled routine or watch"
                  >
                    <CalendarClock size={12} /> <span>Routine</span>
                  </button>
                </div>

                <div className="bot-composer-send">
                  {working ? (
                    <button
                      type="button"
                      className="bot-stop-btn"
                      onClick={() => void stopRun()}
                      aria-label="Stop run"
                      title="Stop current run"
                    >
                      <Square size={12} /> <span>Stop</span>
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="bot-send-btn"
                      disabled={(!draft.trim() && attachments.length === 0) || sending || uploading}
                      aria-label="Send message"
                    >
                      <ArrowUp size={15} />
                    </button>
                  )}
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
          {browserExpanded && sessionId && (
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
                  onStateChange={setLiveBrowser}
                  onContinueInChat={() => {
                    setBrowserExpanded(false);
                    if (!working) void sendMessage("I finished in the built-in browser — please inspect the page and continue.");
                  }}
                />
              </div>
            </div>
          )}
          {lightbox?.path && (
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
                      onClick={() => openExternalLink(new URL(attachmentUrl(lightbox.path!), window.location.origin).toString())}
                    >
                      Open
                    </button>
                    <button type="button" onClick={() => setLightbox(null)} aria-label="Close preview">
                      <X size={15} />
                    </button>
                  </div>
                </div>
                <img src={attachmentUrl(lightbox.path)} alt={lightbox.name} />
              </div>
            </div>
          )}
        </section>

        {inspector && (
          <aside className="bot-inspector" aria-label="Bot inspector">
            <div className="bot-inspector-head">
              <strong>
                {inspector === "activity" && `${bot.name}'s workspace`}
                {inspector === "memory" && "Structured Memory"}
                {inspector === "routines" && "Routines & Skills"}
                {inspector === "accounts" && "Accounts & Vault"}
                {inspector === "profile" && "Bot Identity & Access"}
              </strong>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setInspector(null)}
                aria-label="Close panel"
              >
                <X size={14} />
              </button>
            </div>

            {inspector === "activity" && (
              <div className="bot-inspector-content">
                <div className="bot-screen-wrap">
                  {(liveBrowser?.open || detail?.browser?.open) && sessionId ? (
                    <div className="bot-live-screen">
                      <LiveBrowserPanel
                        compact
                        sessionId={sessionId}
                        state={liveBrowser ?? detail?.browser}
                        running={working}
                        onStateChange={setLiveBrowser}
                        onContinueInChat={() => {
                          if (!working) void sendMessage("I finished in the built-in browser — please inspect the page and continue.");
                        }}
                      />
                      <button
                        type="button"
                        className="bot-screen-expand"
                        onClick={() => setBrowserExpanded(true)}
                      >
                        Expand live browser
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={classNames("bot-screen-card", working && "live", watch?.outcome === "error" && "error")}
                      onClick={() => setInspector(watch?.url ? "routines" : grantedConnectors.length ? "accounts" : "profile")}
                      title="Inspect watch source, workspace & accounts"
                    >
                      <div className="bot-screen-bar">
                        <span className="bot-screen-dots"><i /><i /><i /></span>
                        <span className="bot-screen-url">
                          {activeTool
                            ? `${toolVerb(activeTool.name, true)}`
                            : watch?.url
                              ? watch.url.replace(/^https?:\/\//, "")
                              : bot.cwd ? baseName(bot.cwd) : "Shared computer"}
                        </span>
                        <span className={classNames("bot-screen-pill", working && "live", watch?.outcome === "error" && "error")}>
                          {working ? "Live" : watch?.outcome === "error" ? "Blocked" : bot.isolated ? "Isolated" : "Ready"}
                        </span>
                      </div>
                      <div className="bot-screen-body">
                        <div className="bot-screen-grid">
                          <div className="bot-screen-tile main">
                            <strong>
                              {activeTool
                                ? (toolSubject(activeTool.name, activeTool.input) || activeTool.name)
                                : watch?.url
                                  ? (watch.outcome === "error" ? (watch.error || "Sign-in or source failure") : "Monitoring page diff (0 tok)")
                                  : grantedConnectors.length > 0
                                    ? `${grantedConnectors.map((c) => c.label).join(" · ")}`
                                    : "Workspace & Chrome Vault"}
                            </strong>
                            <span>
                              {bot.isolated
                                ? "Isolated sandbox · separate @mentions"
                                : `Shared computer · ${baseName(bot.cwd || config?.defaultCwd || "Workspace")}`}
                            </span>
                          </div>
                          <div className="bot-screen-mini-row">
                            <span>{summary?.completedTurns7d ?? messages.filter((m) => m.role === "assistant").length} replies (7d)</span>
                            <span>{APPROVAL_META.find((a) => a.id === (bot.approvalPolicy ?? "auto"))?.label ?? "Auto Review"}</span>
                          </div>
                        </div>
                        <svg className="bot-screen-cursor" width="14" height="16" viewBox="0 0 14 16" aria-hidden="true">
                          <path d="M1 1l11 6.5-4.7 1.4-2.1 4.6z" fill="#f5f5f5" stroke="#111" strokeWidth="1.2" />
                        </svg>
                      </div>
                    </button>
                  )}
                  <div className="bot-screen-caption">{bot.name}'s screen</div>
                </div>

                <div className="bot-screen-routines">
                  <div className="bot-section-head">
                    <span>Routines</span>
                    <button type="button" className="bot-text-action" onClick={() => setInspector("routines")}>
                      {routines.length > 0 ? "Manage" : "+ Add"}
                    </button>
                  </div>
                  {routines.length === 0 ? (
                    <button type="button" className="bot-routine-empty-cta" onClick={() => setInspector("routines")}>
                      <CalendarClock size={13} />
                      <span>Schedule a daily brief or page watch</span>
                    </button>
                  ) : (
                    <ul className="bot-routine-flat-list">
                      {routines.slice(0, 5).map((r) => (
                        <li key={r.id}>
                          <button type="button" className="bot-routine-flat" onClick={() => setInspector("routines")}>
                            {!r.enabled ? (
                              <PauseCircle size={15} className="bot-r-icon paused" />
                            ) : r.lastOutcome === "failed" ? (
                              <CircleAlert size={15} className="bot-r-icon failed" />
                            ) : (
                              <CheckCircle2 size={15} className="bot-r-icon ok" />
                            )}
                            <span className="bot-r-copy">
                              <strong>{r.name}</strong>
                              <span>{formatRoutineSchedule(r)}</span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="bot-telemetry-card compact">
                  <div className="bot-telemetry-row">
                    <span>Boundary</span>
                    <strong>{bot.isolated ? "Private isolated" : "Shared workspace & browser"}</strong>
                  </div>
                  <div className="bot-telemetry-row">
                    <span>Approval rule</span>
                    <strong>{APPROVAL_META.find((a) => a.id === (bot.approvalPolicy ?? "auto"))?.label ?? "Auto Review"}</strong>
                  </div>
                  <div className="bot-telemetry-row">
                    <span>Weekly outcomes</span>
                    <strong>
                      {summary
                        ? `${summary.completedTurns7d} ok · ${summary.routineRuns7d} routines · ${summary.failedRuns7d} err`
                        : `${messages.filter((m) => m.role === "assistant").length} replies`}
                    </strong>
                  </div>
                  {(detail?.usage && (detail.usage.tokensIn > 0 || detail.usage.tokensOut > 0)) || (summary && (summary.tokensIn + summary.tokensOut) > 0) ? (
                    <div className="bot-telemetry-row">
                      <span>Tokens used</span>
                      <strong>
                        {(detail?.usage ? detail.usage.tokensIn + detail.usage.tokensOut : (summary ? summary.tokensIn + summary.tokensOut : 0)).toLocaleString()}
                      </strong>
                    </div>
                  ) : null}
                </div>

                <div className="bot-section-head">
                  <span>Crew & subagent activity</span>
                  {workers.length > 0 && <em>{workers.length}</em>}
                </div>
                {workers.length === 0 ? (
                  <p className="bot-panel-empty">
                    No parallel crew runs yet. Ask {bot.name} to research a topic or mention a @teammate.
                  </p>
                ) : (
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
                )}

                {(works.length > 0 || workNotes.length > 0 || subSessions.length > 0) && (
                  <div className="bot-works-section">
                    <div className="bot-section-head">
                      <span>Delegations & Subagents (#W)</span>
                      <em>{works.length + subSessions.filter((s) => !works.some((w) => w.workerSessionId === s.id)).length}</em>
                    </div>
                    {workNotes.length > 0 && (
                      <div className="bot-work-notes">
                        {workNotes.map((n) => (
                          <div key={n.id} className="bot-work-note">
                            <strong>Note from @{n.fromName}:</strong> <span>{n.text}</span>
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
                      {subSessions
                        .filter((s) => !works.some((w) => w.workerSessionId === s.id))
                        .slice(0, 8)
                        .map((sub) => {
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
              </div>
            )}

            {inspector === "memory" && (
              <BotMemoryPanel
                target={{ kind: "bot", botId: bot.id, botName: bot.name, isolated: bot.isolated }}
                refreshToken={memoryRefresh}
              />
            )}

            {inspector === "routines" && (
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

            {inspector === "accounts" && (
              <ConnectorsPanel
                botId={bot.id}
                botName={bot.name}
                botIsolated={Boolean(bot.isolated)}
                onChanged={() => void loadMonitorMeta()}
              />
            )}

            {inspector === "profile" && (
              <form className="bot-inspector-content bot-profile-form" onSubmit={(event) => void saveProfile(event)}>
                <label>
                  <span>Display name</span>
                  <input value={pName} onChange={(event) => setPName(event.target.value)} />
                </label>

                <label>
                  <span>Role specialization</span>
                  <span className="bot-watch-field bot-watch-select">
                    <select value={pRole} onChange={(event) => setPRole(event.target.value)}>
                      {TEMPLATES.map((t) => (
                        <option key={t.role} value={t.role}>{t.label} — {t.tagline}</option>
                      ))}
                    </select>
                    <ChevronDown size={13} />
                  </span>
                </label>

                <div className="bot-profile-field">
                  <span className="bot-field-label">Model & effort</span>
                  <BotModelPicker
                    config={config}
                    providerId={bot.providerId}
                    model={bot.model}
                    effort={bot.effort ?? "auto"}
                    onSelectModel={(pid, nextModel) => void patchBot({ providerId: pid ?? null, model: nextModel })}
                    onSelectEffort={(nextEffort) => void patchBot({ effort: nextEffort })}
                    onResetDefault={() => void patchBot({ providerId: null, model: null })}
                    onOpenSettings={onOpenSettings}
                  />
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

                <label>
                  <span>Memory & instructions</span>
                  <textarea
                    rows={5}
                    value={pNotes}
                    onChange={(event) => setPNotes(event.target.value)}
                    placeholder="Instructions, formatting rules, memory facts, preferred output style…"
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
          </aside>
        )}
      </div>
    </div>
  );
}

export function BotsShell(props: Props) {
  return (
    <div className={classNames("bots", props.onShowSidebar && "no-sidebar")}>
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
          onRunResult={props.onRunResult}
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
