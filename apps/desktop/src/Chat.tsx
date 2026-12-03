import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bookmark, Check, ChevronDown, ChevronRight, Copy, FileAudio, FileText, Film, FlaskConical, FolderTree,
  Activity, AlertTriangle, EyeOff,
  GitBranch, History, Image as ImageIcon, MessageCircleQuestion, PencilLine, Rocket, RotateCcw,
  ShieldCheck, Smartphone, Terminal, X,
} from "lucide-react";
import type {
  ApprovalRequest, AskRequest, AttachmentRef, ChatMessage, Checkpoint, LiveTool, RunProgress, RunSummary, Suggestion, Stats, WorkRun,
} from "./types";
import { stripLeakedToolMarkup } from "../../../packages/core/src/dsml";
import type { WorkEvidence } from "../../../packages/core/src/work";
import type { ToolResultLike } from "./tool-types";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import { IntegrationsPanel } from "./Integrations";
import { Markdown } from "./Markdown";
import { ArtifactLink } from "./ArtifactLink";
import { api, attachmentUrl, fileRawUrl } from "./api";
import { ToolCard } from "./ToolCard";
import { PixelMark } from "./PixelMark";
import { WorkProgress } from "./WorkProgress";
import { ApprovalCard as RichApprovalCard } from "./ApprovalCard";
import { PlanProgressBar, type PlanStepItem } from "./PlanProgressBar";
import { BtwPopover, type BtwState } from "./BtwPopover";
import { classNames, fmtDuration, fmtTokens, timeAgo } from "./util";
import type { ChatViews, ChatScrollPosition } from "./chat-view";

interface Props {
  sessionId?: string;
  chatViews: ChatViews;
  olderCursor?: string;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onReturnToLatest?: () => void;
  transcriptEnd?: ReactNode;
  composer?: ReactNode;
  messages: ChatMessage[];
  liveTools: LiveTool[];
  suggestions: Suggestion[];
  checkpoints: Checkpoint[];
  running: boolean;
  loading: boolean;
  stats: Stats | null;
  ask: AskRequest | null;
  approval: ApprovalRequest | null;
  backgroundCount: number;
  onOpenBackground: () => void;
  onHideBackground: () => void;
  fleet?: import("./types").SwarmRun | null;
  work?: WorkRun | null;
  progress?: RunProgress | null;
  summary?: RunSummary | null;
  onResumeWork?: () => void;
  onShowEvidence?: (entry: WorkEvidence) => void;
  transcript?: "detailed" | "casual";
  agentName?: string;
  agentAvatar?: "pixel" | "orb" | "initial";
  agentAccent?: string;
  providerWait?: { attempt: number; attempts: number; waitMs: number; status?: number } | null;
  providerDegraded?: { from: string; to: string; message: string } | null;
  stalledIdleMs?: number | null;
  onOpenSwarm: () => void;
  onOpenWorker: (sessionId: string) => void;
  onAnswer: (ask: AskRequest, answers: string[]) => void;
  onApproval: (approval: ApprovalRequest, approved: boolean) => void;
  onApprovalDecision?: (
    approval: ApprovalRequest,
    decision: "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) => void;
  plan?: { title?: string; steps?: PlanStepItem[]; approved?: boolean } | null;
  onApprovePlan?: () => void;
  btw?: BtwState | null;
  onDismissBtw?: () => void;
  onSuggestion: (s: Suggestion) => void;
  onRestore: (c: Checkpoint) => void;
  onOpenFile: (path: string, mediaType?: string) => void;
  onOpenLink: (href: string) => void;
  onEditUserMessage: (messageId: string, text: string) => void;
  onForkAt: (messageId: string) => void;
  onPin: (messageId: string, pinned: boolean) => void;
  onOpenSessionImport?: () => void;
}

type ToolResultPart = Extract<ChatMessage["parts"][number], { type: "tool_result" }>;

/* ------------------------------------------------------------------ */
/* Casual transcript: one collapsible live summary row + short steps  */
/* ------------------------------------------------------------------ */

const CASUAL_VERB: Record<string, string> = {
  Read: "Analyzed", Glob: "Listed", Grep: "Searched", Edit: "Edited", Write: "Wrote",
  NotebookEdit: "Edited", Bash: "Ran", Task: "Ran subagent", TaskCreate: "Created task",
  TaskUpdate: "Updated task", TaskSearch: "Searched tasks", TodoWrite: "Planned",
  WebSearch: "Searched web", WebFetch: "Fetched",
  Advisor: "Asked advisor", InspectVideoFrames: "Inspected video",
};

const CASUAL_VERB_LIVE: Record<string, string> = {
  Read: "Analyzing", Glob: "Listing", Grep: "Searching", Edit: "Editing", Write: "Writing",
  NotebookEdit: "Editing", Bash: "Running", Task: "Running subagent", TaskCreate: "Creating task",
  TaskUpdate: "Updating task", TaskSearch: "Searching tasks", TodoWrite: "Planning",
  WebSearch: "Searching web", WebFetch: "Fetching",
  Advisor: "Asking advisor", InspectVideoFrames: "Inspecting video",
};

function shortSubject(name: string, input: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  const pick = (value: unknown, max = 44): string => {
    const s = typeof value === "string" ? value.trim() : "";
    if (!s) return "";
    const cut = s.length > max ? s.slice(0, max - 1) + "…" : s;
    return cut.includes("/") && !cut.startsWith("http") && name !== "Bash" ? cut.split("/").pop() || cut : cut;
  };
  switch (name) {
    case "Read": case "Edit": case "Write": case "NotebookEdit":
      return pick(inp.file_path ?? inp.notebook_path);
    case "Bash":
      return pick(inp.command, 48);
    default:
      return pick(inp.file_path ?? inp.path ?? inp.pattern ?? inp.title ?? inp.prompt ?? inp.query ?? inp.url);
  }
}

function casualStepLabel(name: string, input: unknown, live: boolean): string {
  const verb = (live ? CASUAL_VERB_LIVE[name] : CASUAL_VERB[name]) ?? name.toLowerCase().replace(/[_/]/g, " ");
  const subject = shortSubject(name, input);
  return subject ? `${verb} ${subject}` : verb;
}

interface CasualStep {
  key: string;
  kind: "thinking" | "tool";
  name: string;
  input?: unknown;
  label: string;
  liveLabel?: string;
  isError?: boolean;
  live?: boolean;
  thinkingText?: string;
  toolResult?: ToolResultPart;
  liveTool?: LiveTool;
}

function summarizeSteps(steps: CasualStep[], live: boolean, progress?: RunProgress | null): string {
  if (live) {
    const activeTool = [...steps].reverse().find((s) => s.kind === "tool" && s.live);
    if (activeTool) return activeTool.liveLabel ?? activeTool.label;
    const lastTool = [...steps].reverse().find((s) => s.kind === "tool");
    if (progress?.phase === "responding") return "Writing response";
    if (progress?.phase === "retrying") return "Retrying provider";
    if (lastTool && progress?.phase === "tools") return lastTool.liveLabel ?? lastTool.label;
    return "Thinking";
  }

  let analyzed = 0;
  let edited = 0;
  let ran = 0;
  let errors = 0;
  let lastEdited = "";
  let lastAnalyzed = "";
  for (const s of steps) {
    if (s.kind !== "tool") continue;
    if (s.isError) errors++;
    if (s.name === "Read" || s.name === "Glob" || s.name === "Grep") {
      analyzed++;
      lastAnalyzed = s.label;
    } else if (s.name === "Edit" || s.name === "Write" || s.name === "NotebookEdit") {
      edited++;
      lastEdited = s.label;
    } else {
      ran++;
    }
  }
  const parts: string[] = [];
  if (analyzed > 0) parts.push(analyzed === 1 && !edited && !ran ? lastAnalyzed : `Analyzed ${analyzed}`);
  if (edited > 0) parts.push(edited === 1 ? lastEdited : `Edited ${edited} files`);
  if (ran > 0) parts.push(ran === 1 && !analyzed && !edited ? steps.find((s) => s.kind === "tool")!.label : `Ran ${ran}`);
  if (errors > 0) parts.push(`${errors} failed`);
  if (!parts.length) return "Thinking";
  return parts.join(" · ");
}

function CasualActivityGroup(props: {
  steps: CasualStep[];
  checkpoints: Checkpoint[];
  startAt: number;
  endAt?: number;
  live?: boolean;
  progress?: RunProgress | null;
  loadOutput: (r: ToolResultPart) => ((signal: AbortSignal) => Promise<ToolResultLike>) | undefined;
  onOpenFile: (path: string, mediaType?: string) => void;
  sessionId?: string;
  onRestore: (c: Checkpoint) => void;
  hasTrailingReply?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [expandedStep, setExpandedStep] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [shots, setShots] = useState<{ images: LightboxImage[]; index: number } | null>(null);

  useEffect(() => {
    if (!props.live) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [props.live]);

  const elapsedMs = props.live
    ? Math.max(0, nowMs - props.startAt)
    : Math.max(0, (props.endAt ?? props.startAt) - props.startAt);
  const elapsedLabel = elapsedMs >= 1000 ? fmtDuration(elapsedMs) : props.live ? "0s" : "";
  const title = summarizeSteps(props.steps, Boolean(props.live), props.progress);
  const checkpoint = [...props.checkpoints].sort((a, b) => b.createdAt - a.createdAt)[0];
  const stepScreenshots = useMemo(() => {
    const map = new Map<string, AttachmentRef>();
    for (const step of props.steps) {
      const list = step.toolResult?.attachments ?? step.liveTool?.result?.attachments ?? [];
      for (const item of list) {
        if (isImageArtifact(item) && item.path && !map.has(item.path)) map.set(item.path, item);
      }
    }
    return [...map.values()];
  }, [props.steps]);
  const viewShots = (images: LightboxImage[], index: number) => {
    if (images.length) setShots({ images, index: Math.min(Math.max(index, 0), images.length - 1) });
  };

  return (
    <div className={classNames("casual-activity", open && "open", props.live && "live")}>
      <button
        type="button"
        className="casual-activity-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={classNames("casual-activity-title", props.live && "shimmer")}>{title}</span>
        {elapsedLabel && <span className="casual-activity-time">{elapsedLabel}</span>}
        <ChevronRight size={13} className="casual-activity-chev" />
      </button>

      {stepScreenshots.length > 0 && !props.hasTrailingReply && (
        <div className="casual-activity-screenshots">
          <ChatScreenshotStrip
            images={stepScreenshots}
            sessionId={props.sessionId}
            onView={(idx) => viewShots(toLightboxImages(stepScreenshots), idx)}
          />
        </div>
      )}

      {open && (
        <div className="casual-activity-body">
          {props.steps.map((step) => {
            const stepOpen = expandedStep === step.key;
            const hasDetail = Boolean(step.thinkingText || step.toolResult || step.liveTool);
            return (
              <div key={step.key} className={classNames("casual-step", step.isError && "error", step.live && "live")}>
                <button
                  type="button"
                  className="casual-step-row"
                  onClick={() => hasDetail && setExpandedStep(stepOpen ? null : step.key)}
                >
                  <span className={classNames("casual-step-dot", step.live ? "live" : step.isError ? "error" : "done")} />
                  <span className="casual-step-label">{step.live ? (step.liveLabel ?? step.label) : step.label}</span>
                  {hasDetail && <span className="casual-step-peek">{stepOpen ? "hide" : "details"}</span>}
                </button>
                {stepOpen && step.thinkingText && <pre className="thinking-body">{step.thinkingText}</pre>}
                {stepOpen && step.toolResult && (
                  <ToolCard
                    name={step.toolResult.name}
                    input={(step.toolResult.metadata as Record<string, unknown> | undefined)?.toolInput}
                    result={{
                      content: step.toolResult.content,
                      isError: step.toolResult.isError,
                      failure: step.toolResult.failure,
                      attachments: step.toolResult.attachments,
                      metadata: step.toolResult.metadata,
                    }}
                    defaultOpen
                    loadOutput={props.loadOutput(step.toolResult)}
                    onOpenFile={props.onOpenFile}
                    sessionId={props.sessionId}
                    onViewShots={viewShots}
                  />
                )}
                {stepOpen && step.liveTool && (
                  <ToolCard
                    name={step.liveTool.name}
                    input={step.liveTool.input}
                    result={step.liveTool.result}
                    durationMs={step.liveTool.durationMs}
                    risk={step.liveTool.risk}
                    live={!step.liveTool.result}
                    startedAt={step.liveTool.startedAt}
                    defaultOpen
                    onOpenFile={props.onOpenFile}
                    sessionId={props.sessionId}
                    onViewShots={viewShots}
                  />
                )}
              </div>
            );
          })}
          {checkpoint && (
            <button type="button" className="checkpoint-chip" style={{ opacity: 1, marginTop: 4 }} onClick={() => props.onRestore(checkpoint)}>
              <RotateCcw size={12} /> Restore checkpoint · turn {checkpoint.turn} · {timeAgo(checkpoint.createdAt)}
            </button>
          )}
        </div>
      )}
      {shots && (
        <ImageLightbox images={shots.images} index={shots.index} onClose={() => setShots(null)} onOpenFile={props.onOpenFile} />
      )}
    </div>
  );
}

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button className="thinking-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Reasoning
        <span className="thinking-peek">{open ? "Hide" : "Show"}</span>
      </button>
      {open && <pre className="thinking-body">{text}</pre>}
    </div>
  );
}

function isImageArtifact(file: { kind?: string; path?: string; mediaType?: string }): boolean {
  if (!file.path) return false;
  if (file.kind === "image" || file.mediaType?.startsWith("image/")) return true;
  const clean = file.path.split(/[?#]/, 1)[0];
  return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(clean);
}

function resolveChatImageUrl(path: string): string {
  if (/^https?:\/\//i.test(path) || path.startsWith("data:")) return path;
  return attachmentUrl(path);
}

function toLightboxImages(files: Array<{ path: string; label?: string; mediaType?: string }>): LightboxImage[] {
  return files.map((file) => ({
    src: resolveChatImageUrl(file.path),
    label: file.label ?? file.path.split("/").at(-1) ?? "Screenshot",
    path: file.path,
    mediaType: file.mediaType,
  }));
}

function ChatScreenshotStrip({
  images,
  sessionId,
  onView,
}: {
  images: Array<{ path: string; label?: string; mediaType?: string }>;
  sessionId?: string;
  onView: (index: number) => void;
}) {
  if (!images.length) return null;
  return (
    <div className="chat-screenshot-grid" aria-label="Screenshots">
      {images.map((image, idx) => {
        const label = image.label ?? image.path.split("/").at(-1) ?? "Screenshot";
        return (
          <button
            key={image.path}
            type="button"
            className="chat-screenshot-card"
            onClick={() => onView(idx)}
            title={`${label} · click to inspect`}
          >
            <img
              src={resolveChatImageUrl(image.path)}
              alt={label}
              loading="lazy"
              onError={(event) => {
                const node = event.currentTarget;
                if (node.dataset.fallback || /^https?:\/\//i.test(image.path)) return;
                node.dataset.fallback = "1";
                node.src = fileRawUrl(image.path, sessionId);
              }}
            />
            <span className="chat-screenshot-label">
              <ImageIcon size={11} />
              <span>{label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function AttachmentChip({ name, kind, onOpen }: { name: string; kind: string; onOpen?: () => void }) {
  const Icon = kind === "video" ? Film : kind === "folder" ? FolderTree : kind === "image" ? ImageIcon : kind === "audio" ? FileAudio : FileText;
  const className = classNames("msg-attachment", `kind-${kind}`);
  return onOpen
    ? <button type="button" className={className} title="Open in Canvas" onClick={onOpen}><Icon size={11} /> {name}</button>
    : <span className={className}><Icon size={11} /> {name}</span>;
}

function suggestionIcon(kind?: string) {
  if (kind === "deploy") return Rocket;
  if (kind === "test") return FlaskConical;
  if (kind === "git") return GitBranch;
  if (kind === "polish") return Smartphone;
  if (kind === "custom") return ShieldCheck;
  return Rocket;
}

function groupStats(results: ToolResultPart[]) {
  let adds = 0;
  let dels = 0;
  let errors = 0;
  const files = new Set<string>();
  for (const r of results) {
    if (r.isError) errors++;
    const meta = r.metadata as { toolInput?: { file_path?: string; notebook_path?: string }; diffCounts?: { adds: number; dels: number } } | undefined;
    const file = meta?.toolInput?.file_path ?? meta?.toolInput?.notebook_path;
    if (file && ["Edit", "Write", "NotebookEdit"].includes(r.name)) files.add(file);
    if (meta?.diffCounts) {
      adds += meta.diffCounts.adds;
      dels += meta.diffCounts.dels;
      continue;
    }
    if (!["Edit", "Write", "NotebookEdit"].includes(r.name)) continue;
    for (const line of r.content.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) continue;
      if (line.startsWith("+")) adds++;
      else if (line.startsWith("-")) dels++;
    }
  }
  return { adds, dels, errors, files: files.size };
}

/* ------------------------------------------------------------------ */
/* Hover actions on every message                                      */
/* ------------------------------------------------------------------ */

function exactTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="msg-action"
      title="Copy"
      onClick={async (e) => {
        e.stopPropagation();
        try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1200); } catch { /* ignore */ }
      }}
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

function MessageActions(props: {
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  pinned?: boolean;
  onEdit?: () => void;
  onFork: () => void;
  onPin?: () => void;
}) {
  return (
    <div className="msg-actions" onClick={(e) => e.stopPropagation()}>
      <span className="msg-time" title={exactTime(props.createdAt)}>{timeAgo(props.createdAt)}</span>
      <span className="msg-actions-sep" />
      <CopyButton text={props.text} />
      {props.role === "user" && props.onEdit && (
        <button className="msg-action" title="Edit and rerun from here" onClick={props.onEdit}><PencilLine size={12} /></button>
      )}
      <button className="msg-action" title="Branch a fork from this message" onClick={props.onFork}><GitBranch size={12} /></button>
      {props.role === "assistant" && props.onPin && (
        <button
          className={classNames("msg-action", props.pinned && "pinned")}
          title={props.pinned ? "Unpin chapter" : "Pin as chapter"}
          onClick={props.onPin}
        >
          <Bookmark size={12} />
        </button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Live ultracode fleet                                                 */
/* ------------------------------------------------------------------ */

function FleetSection({ fleet, onOpen, onOpenWorker }: {
  fleet: import("./types").SwarmRun;
  onOpen: () => void;
  onOpenWorker: (sessionId: string) => void;
}) {
  const workers = fleet.workers;
  if (!workers.length) return null;

  const shown = workers.slice(0, 24);
  return (
    <div className="subagent-strip">
      {shown.map((w, i) => {
        const sessionId = w.sessionId;
        const stateClass = w.state === "running" || w.state === "queued" || w.state === "done" || w.state === "failed"
          ? w.state
          : "idle";
        const task = (w.label || w.role).replace(/^worker:\s*/i, "");
        return (
          <button
            key={w.id}
            type="button"
            className="subagent-pill"
            onClick={() => sessionId ? onOpenWorker(sessionId) : onOpen()}
            title={`${w.role} · ${w.state}${w.model ? ` · ${w.model}` : ""}${w.error ? ` — ${w.error}` : ""}`}
          >
            <span className={classNames("subagent-dot", stateClass)} />
            <b>Subagent {i + 1}</b>
            <em className="subagent-task">{task}</em>
          </button>
        );
      })}
      {workers.length > shown.length && (
        <span className="subagent-pill subagent-more">+{workers.length - shown.length}</span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Ask / approval cards                                                */
/* ------------------------------------------------------------------ */

export function AskCard({ ask, onSubmit, agentName }: { ask: AskRequest; onSubmit: (answers: string[]) => void; agentName?: string }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [free, setFree] = useState("");
  const toggle = (label: string) => {
    setSelected((prev) => ask.multiple
      ? prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label]
      : [label]);
  };
  const submit = () => {
    const answers = [...selected, ...(free.trim() ? [free.trim()] : [])];
    if (answers.length) onSubmit(answers);
  };
  return (
    <div className="ask-card">
      <div className="ask-head"><MessageCircleQuestion size={15} /> {ask.header ?? `${agentName ?? "Chorux"} needs a decision`}</div>
      <div className="ask-question">{ask.question}</div>
      <div className="ask-options">
        {ask.options.map((o) => (
          <button
            key={o.label}
            className={classNames("ask-option", selected.includes(o.label) && "selected")}
            onClick={() => toggle(o.label)}
          >
            <span className={classNames("ask-box", ask.multiple ? "checkbox" : "radio")}>
              {selected.includes(o.label) && <Check size={10} />}
            </span>
            <span>
              <span className="ask-option-label">{o.label}</span>
              {o.description && <span className="ask-option-desc">{o.description}</span>}
            </span>
          </button>
        ))}
      </div>
      <div className="ask-footer">
        <input value={free} onChange={(e) => setFree(e.target.value)} placeholder="Or type your own answer…" onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
        <button className="primary-mini" onClick={submit} disabled={!selected.length && !free.trim()}>Answer</button>
      </div>
    </div>
  );
}

export function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: ApprovalRequest;
  onDecide: (
    decision: boolean | "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) => void;
}) {
  return (
    <RichApprovalCard
      approval={{
        requestId: approval.requestId,
        title: approval.title,
        detail: approval.detail,
        integration: approval.integration,
        meta: {
          toolName: approval.toolName,
          pattern: approval.pattern,
          suggestedPattern: approval.suggestedPattern,
          diffPreview: approval.diffPreview,
          riskLevel: approval.riskLevel,
          riskReasons: approval.riskReasons,
          categories: approval.categories,
          outsideWorkspace: approval.outsideWorkspace,
        },
      }}
      onDecide={(_reqId, decision, opts) => onDecide(decision, opts)}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Chat                                                                */
/* ------------------------------------------------------------------ */

type ViewItem =
  | { kind: "message"; message: ChatMessage; index: number }
  | { kind: "tools"; key: string; results: ToolResultPart[]; checkpoints: Checkpoint[] };

type CasualViewItem =
  | { kind: "message"; message: ChatMessage; index: number; isLastUser?: boolean }
  | { kind: "activity"; key: string; steps: CasualStep[]; checkpoints: Checkpoint[]; startAt: number; endAt?: number; live?: boolean; hasTrailingReply?: boolean };

export function Chat(props: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const hasComposer = Boolean(props.composer);
  const stick = useRef(true);
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);
  const [msgLightbox, setMsgLightbox] = useState<{ images: LightboxImage[]; index: number } | null>(null);
  const casual = props.transcript === "casual";

  const restored = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      const root = scrollRef.current;
      const transcript = transcriptRef.current;
      if (!root || !transcript) return;
      const turns = Array.from(transcript.querySelectorAll<HTMLElement>(".message.user"));
      if (!turns.length) return;
      // Do not hijack Cmd+Up/Down if focus is inside an editor textarea with multiline content
      const active = document.activeElement;
      if (active?.tagName === "TEXTAREA" || active?.tagName === "INPUT") {
        if ((active as HTMLTextAreaElement).value.trim()) return;
      }
      e.preventDefault();
      const rootRect = root.getBoundingClientRect();
      if (e.key === "ArrowUp") {
        const prev = [...turns].reverse().find((el) => el.getBoundingClientRect().top < rootRect.top + 40);
        (prev ?? turns[0]).scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        const next = turns.find((el) => el.getBoundingClientRect().top > rootRect.top + 60);
        if (next) next.scrollIntoView({ behavior: "smooth", block: "start" });
        else {
          stick.current = true;
          root.scrollTo({ top: root.scrollHeight, behavior: "smooth" });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const previousScrollTop = useRef<number | undefined>(undefined);
  const prepend = useRef<{ height: number; top: number } | undefined>(undefined);
  const historyRequested = useRef<string | undefined>(undefined);
  const userBrowsedUp = useRef(false);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const positionFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => {
    if (positionFrame.current !== undefined) cancelAnimationFrame(positionFrame.current);
  }, []);

  function rememberPosition(el: HTMLDivElement, id: string) {
    if (positionFrame.current !== undefined) return;
    positionFrame.current = requestAnimationFrame(() => {
      positionFrame.current = undefined;
      const position: ChatScrollPosition = { top: el.scrollTop, atBottom: stick.current };
      if (!position.atBottom) {
        const bounds = el.getBoundingClientRect();
        const rows = el.querySelectorAll<HTMLElement>("[data-chat-message]");
        // Find the first message intersecting the visible area.
        let lower = 0;
        let upper = rows.length;
        while (lower < upper) {
          const index = (lower + upper) >>> 1;
          if (rows[index].getBoundingClientRect().bottom <= bounds.top) lower = index + 1;
          else upper = index;
        }
        const row = rows[lower] ?? rows[rows.length - 1];
        if (row?.dataset.chatMessage) position.anchor = {
          id: row.dataset.chatMessage,
          offset: row.getBoundingClientRect().top - bounds.top,
        };
      }
      props.chatViews.setScroll(id, position);
    });
  }

  const requestOlder = useCallback(() => {
    if (!props.olderCursor || props.loadingOlder) return;
    if (historyRequested.current === props.olderCursor) return;
    userBrowsedUp.current = true;
    stick.current = false;
    const el = scrollRef.current;
    if (el) prepend.current = { height: el.scrollHeight, top: el.scrollTop };
    historyRequested.current = props.olderCursor;
    props.onLoadOlder();
  }, [props.olderCursor, props.loadingOlder, props.onLoadOlder]);

  function handleManualLoadOlder() {
    historyRequested.current = undefined;
    requestOlder();
  }

  useEffect(() => {
    if (props.loadingOlder || !props.olderCursor || historyRequested.current !== props.olderCursor) return;
    const timer = window.setTimeout(() => {
      if (historyRequested.current === props.olderCursor) historyRequested.current = undefined;
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [props.loadingOlder, props.olderCursor]);

  useEffect(() => {
    const root = scrollRef.current;
    const target = topSentinelRef.current;
    if (!root || !target || !props.olderCursor || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!restored.current || !userBrowsedUp.current || props.loadingOlder) return;
        if (entries.some((entry) => entry.isIntersecting)) requestOlder();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [props.olderCursor, props.loadingOlder, requestOlder]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || props.loading || (!props.messages.length && !props.running)) return;
    if (prepend.current && props.olderCursor !== historyRequested.current) {
      el.scrollTop = prepend.current.top + el.scrollHeight - prepend.current.height;
      previousScrollTop.current = el.scrollTop;
      prepend.current = undefined;
      stick.current = false;
    } else if (!restored.current) {
      const saved = props.sessionId ? props.chatViews.scroll(props.sessionId) : undefined;
      if (!props.messages.length && saved && !saved.atBottom) return;
      stick.current = saved?.atBottom ?? true;
      const anchor = saved?.anchor && document.getElementById(`msg-${saved.anchor.id}`);
      const anchoredTop = anchor && el.contains(anchor) && saved?.anchor
        ? el.scrollTop + anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.anchor.offset
        : undefined;
      el.scrollTop = stick.current ? el.scrollHeight : anchoredTop ?? saved?.top ?? 0;
      previousScrollTop.current = el.scrollTop;
      if (!stick.current) userBrowsedUp.current = true;
      restored.current = true;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [props.sessionId, props.chatViews, props.loading, props.messages, props.olderCursor,
      props.liveTools, props.running, props.suggestions, props.ask, props.backgroundCount]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const transcript = transcriptRef.current;
    const composer = composerRef.current;
    if (!scroll || !transcript) return;

    let frame: number | undefined;
    const fit = () => {
      if (!restored.current || !stick.current || prepend.current) return;
      // Defer the scroll write: assigning scrollTop inside a ResizeObserver
      // callback schedules another layout pass and Chrome reports a resize loop.
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (restored.current && stick.current && !prepend.current) scroll.scrollTop = scroll.scrollHeight;
      });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(transcript);
    if (composer) observer.observe(composer);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [hasComposer]);

  function renderChat(content: ReactNode, placeholder = false) {
    return (
      <div
        className="chat-scroll"
        role="region"
        aria-label="Conversation history"
        tabIndex={0}
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (!restored.current) return;
          const previous = previousScrollTop.current ?? el.scrollTop;
          previousScrollTop.current = el.scrollTop;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          const scrolledUp = el.scrollTop < previous;
          if (scrolledUp) userBrowsedUp.current = true;
          const atBottom = distFromBottom < 48 && (!scrolledUp || el.scrollHeight - el.clientHeight <= 48);
          stick.current = el.scrollTop < 160 && userBrowsedUp.current ? false : atBottom;
          if (atBottom && el.scrollTop > 160) userBrowsedUp.current = false;
          if (props.sessionId && !(props.onReturnToLatest && stick.current)) rememberPosition(el, props.sessionId);
          if (el.scrollTop < 240 && (scrolledUp || userBrowsedUp.current)) requestOlder();
        }}
        onWheel={(event) => {
          const el = event.currentTarget;
          if (!restored.current || event.deltaY >= -2) return;
          userBrowsedUp.current = true;
          if (el.scrollTop < 240) {
            stick.current = false;
            requestOlder();
          }
        }}
      >
        <div className="chat-column">
          {props.plan?.steps && props.plan.steps.length > 0 && (
            <PlanProgressBar
              title={props.plan.title}
              steps={props.plan.steps}
              approved={props.plan.approved}
              onApprovePlan={props.onApprovePlan}
            />
          )}
          <div className={classNames("chat-inner", placeholder && "chat-placeholder")} ref={transcriptRef}>
            {content}
            <div className="chat-tail">{props.transcriptEnd}</div>
          </div>
          {(hasComposer || props.backgroundCount > 0 || props.btw) && <div className="chat-composer" ref={composerRef}>
            {props.btw && props.onDismissBtw && (
              <BtwPopover btw={props.btw} onClose={props.onDismissBtw} onOpenFile={props.onOpenFile} />
            )}
            {props.backgroundCount > 0 && <div className="process-indicator">
              <button className="process-indicator-open" onClick={props.onOpenBackground}>
                <Activity size={13} /> <strong>Background</strong> <span>{props.backgroundCount} running</span>
              </button>
              <button className="icon-btn" title="Hide background from chat" aria-label="Hide background from chat" onClick={props.onHideBackground}><EyeOff size={13} /></button>
            </div>}
            {props.composer}
          </div>}
        </div>
      </div>
    );
  }

  function loadOutput(result: ToolResultPart) {
    const messageId = result.metadata?.messageId;
    const sessionId = props.sessionId;
    if (!result.metadata?.deferred || typeof messageId !== "string" || !sessionId) return undefined;
    return (signal: AbortSignal) => api.toolOutput(sessionId, messageId, result.id, signal);
  }

  const lastAssistantIndex = useMemo(() => {
    for (let i = props.messages.length - 1; i >= 0; i--) {
      const m = props.messages[i];
      if (m.role === "assistant" && m.parts.some((p) => p.type === "text")) return i;
    }
    return -1;
  }, [props.messages]);

  // Merge consecutive tool batches into one collapsed burst of work.
  const view = useMemo<ViewItem[]>(() => {
    const out: ViewItem[] = [];
    props.messages.forEach((message, index) => {
      if (message.meta?.kind === "re-injected-context") return;
      if (
        message.role === "assistant"
        && !message.parts.some((p) => p.type === "text" || p.type === "thinking")
      ) return; // pure tool-call carrier: its results are merged below

      if (message.meta?.kind === "tool_results") {
        const results = message.parts.filter((p) => p.type === "tool_result" && p.name !== "UpdatePlan") as ToolResultPart[];
        if (!results.length) return;
        const cps = props.checkpoints.filter((c) => c.turn === message.turn);
        const last = out.at(-1);
        if (last?.kind === "tools") {
          last.results.push(...results);
          last.checkpoints.push(...cps);
        } else {
          out.push({ kind: "tools", key: message.id, results: [...results], checkpoints: [...cps] });
        }
        return;
      }
      out.push({ kind: "message", message, index });
    });
    return out;
  }, [props.messages, props.checkpoints]);

  const casualView = useMemo<CasualViewItem[]>(() => {
    if (!casual) return [];
    const out: CasualViewItem[] = [];

    // Group everything within one user-prompt turn into a single activity summary
    // followed by only the final assistant answer for that turn.
    type TurnBucket = {
      key: string;
      steps: CasualStep[];
      cps: Checkpoint[];
      startAt?: number;
      endAt?: number;
      trailingAssistant?: { message: ChatMessage; index: number; text: string };
    };
    let turn: TurnBucket | null = null;
    let lastUserAt: number | undefined;

    const ensureTurn = (key: string): TurnBucket => {
      if (!turn) turn = { key, steps: [], cps: [], startAt: lastUserAt };
      return turn;
    };
    const noteTime = (bucket: TurnBucket, ts?: number) => {
      if (!ts) return;
      if (bucket.startAt === undefined || ts < bucket.startAt) bucket.startAt = ts;
      if (bucket.endAt === undefined || ts > bucket.endAt) bucket.endAt = ts;
    };
    const demoteTrailingText = (bucket: TurnBucket) => {
      if (!bucket.trailingAssistant) return;
      const prev = bucket.trailingAssistant;
      bucket.trailingAssistant = undefined;
      const preview = prev.text.replace(/\s+/g, " ").trim().slice(0, 72);
      bucket.steps.push({
        key: `note-${prev.message.id}`,
        kind: "thinking",
        name: "Note",
        label: preview.length === 72 ? preview + "…" : preview,
        thinkingText: prev.text,
      });
    };
    const flushTurn = (live: boolean) => {
      if (!turn) return;
      const bucket = turn;
      turn = null;
      // While the run is still active and tools are running (or phase isn't responding yet),
      // fold any intermediate assistant text into the activity log instead of rendering multiple bubbles.
      if (live && bucket.trailingAssistant && (props.liveTools.some((t) => !t.result) || props.progress?.phase !== "responding")) {
        demoteTrailingText(bucket);
      }
      if (bucket.steps.length > 0 || live) {
        out.push({
          kind: "activity",
          key: bucket.key,
          steps: bucket.steps,
          checkpoints: bucket.cps,
          startAt: bucket.startAt ?? props.progress?.startedAt ?? Date.now(),
          endAt: live ? undefined : bucket.endAt ?? bucket.startAt,
          live,
          hasTrailingReply: Boolean(bucket.trailingAssistant),
        });
      }
      if (bucket.trailingAssistant) {
        out.push({ kind: "message", message: bucket.trailingAssistant.message, index: bucket.trailingAssistant.index });
      }
    };

    props.messages.forEach((message, index) => {
      if (message.meta?.kind === "re-injected-context") return;

      // IMPORTANT: tool_results messages have role === "user" in storage — handle BEFORE role === "user"!
      if (message.meta?.kind === "tool_results") {
        const results = message.parts.filter((p) => p.type === "tool_result" && p.name !== "UpdatePlan") as ToolResultPart[];
        if (!results.length) return;
        const bucket = ensureTurn(message.id);
        demoteTrailingText(bucket);
        noteTime(bucket, message.createdAt);
        bucket.cps.push(...props.checkpoints.filter((c) => c.turn === message.turn));
        for (const r of results) {
          const toolInput = (r.metadata as Record<string, unknown> | undefined)?.toolInput;
          bucket.steps.push({
            key: `res-${r.id}`,
            kind: "tool",
            name: r.name,
            input: toolInput,
            label: casualStepLabel(r.name, toolInput, false),
            liveLabel: casualStepLabel(r.name, toolInput, true),
            isError: Boolean(r.isError),
            toolResult: r,
          });
        }
        return;
      }

      if (message.meta?.kind === "compact-summary") {
        flushTurn(false);
        out.push({ kind: "message", message, index });
        return;
      }

      if (message.role === "user") {
        const text = message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("").trim();
        const hasAttachments = message.parts.some((p) => p.type === "attachment");
        if ((!text && !hasAttachments) || message.meta?.hidden) return;
        flushTurn(false);
        lastUserAt = message.createdAt;
        out.push({ kind: "message", message, index });
        return;
      }

      const bucket = ensureTurn(message.id);
      const thinking = message.parts.filter((p) => p.type === "thinking").map((p) => (p as { text: string }).text).join("\n").trim();
      const text = stripLeakedToolMarkup(
        message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n"),
      ).trim();
      if (thinking) {
        noteTime(bucket, message.createdAt);
        bucket.steps.push({
          key: `think-${message.id}`,
          kind: "thinking",
          name: "Thinking",
          label: "Thinking",
          thinkingText: thinking,
        });
      }
      if (text) {
        demoteTrailingText(bucket);
        noteTime(bucket, message.createdAt);
        bucket.trailingAssistant = { message, index, text };
      }
    });

    const visibleLiveTools = props.liveTools.filter((t) => t.name !== "UpdatePlan");
    if (visibleLiveTools.length > 0 || props.running) {
      const bucket = ensureTurn(visibleLiveTools[0] ? `live-${visibleLiveTools[0].id}` : `live-${props.progress?.startedAt ?? Date.now()}`);
      if (visibleLiveTools.length > 0) demoteTrailingText(bucket);
      for (const t of visibleLiveTools) {
        noteTime(bucket, t.startedAt);
        bucket.steps.push({
          key: `live-${t.id}`,
          kind: "tool",
          name: t.name,
          input: t.input,
          label: casualStepLabel(t.name, t.input, false),
          liveLabel: casualStepLabel(t.name, t.input, true),
          isError: Boolean(t.result?.isError),
          live: !t.result,
          liveTool: t,
        });
      }
      if (props.progress?.startedAt) noteTime(bucket, props.progress.startedAt);
    }
    flushTurn(props.running);

    for (let i = out.length - 1; i >= 0; i--) {
      const item = out[i];
      if (item.kind === "message" && item.message.role === "user") {
        item.isLastUser = true;
        break;
      }
    }
    return out;
  }, [casual, props.messages, props.checkpoints, props.liveTools, props.running, props.progress]);

  const artifactsByReply = useMemo(() => {
    const byReply = new Map<string, AttachmentRef[]>();
    let lastReply: string | undefined;
    let files = new Map<string, AttachmentRef>();
    const settle = () => {
      if (lastReply && files.size) byReply.set(lastReply, [...files.values()].slice(0, 24));
      lastReply = undefined;
      files = new Map();
    };
    for (const message of props.messages) {
      if (message.role === "user" && message.meta?.kind !== "tool_results" && !message.meta?.hidden) settle();
      if (message.role === "assistant" && !message.meta?.hidden && message.meta?.kind !== "compact-summary"
        && (Boolean(messageText(message).trim()) || message.parts.some((part) => part.type === "attachment" && part.attachment.path))) {
        lastReply = message.id;
      }
      for (const part of message.parts) {
        if (part.type === "tool_result") {
          for (const file of part.attachments ?? []) {
            if (!isImageArtifact(file) && (part.name === "Read" || part.isError)) continue;
            if (!files.has(file.path)) files.set(file.path, file);
          }
        }
      }
    }
    settle();
    return byReply;
  }, [props.messages]);

  if (props.loading) {
    return renderChat(
      <div className="chat-loading"><PixelMark size={30} /><span>Loading session…</span></div>,
      true,
    );
  }

  if (!props.messages.length && !props.running && !props.liveTools.length) {
    const maxDaily = Math.max(1, ...(props.stats?.daily.map((d) => d.tokens) ?? [1]));
    const cells = Array.from({ length: 182 }, (_, i) => {
      const date = new Date(Date.now() - (181 - i) * 86_400_000).toISOString().slice(0, 10);
      const day = props.stats?.daily.find((d) => d.day === date);
      const tokens = day?.tokens ?? 0;
      const level = tokens === 0 ? 0 : Math.min(4, 1 + Math.floor((tokens / maxDaily) * 3));
      return { date, tokens, level };
    });
    return renderChat(
      <div className="welcome">
        {props.agentAvatar === "orb" ? (
          <span className="agent-avatar orb" style={{ background: `radial-gradient(circle at 35% 30%, ${props.agentAccent ?? "#b9bec8"}, #3a3a38 72%)` }} />
        ) : props.agentAvatar === "initial" ? (
          <span className="agent-avatar initial" style={{ borderColor: props.agentAccent ?? "#b9bec8", color: props.agentAccent ?? "#b9bec8" }}>{(props.agentName ?? "Chorux").slice(0, 1).toUpperCase()}</span>
        ) : (
          <PixelMark size={42} title={props.agentName ?? "Chorux"} accent={props.agentAccent} />
        )}
        <span className="welcome-agent-name">{props.agentName ?? "Chorux"}</span>
        <h1>What are we building?</h1>
        <div className="welcome-activity">
          <div className="activity-top">
            <span>Last 6 months</span>
            <span>{fmtTokens((props.stats?.tokensIn ?? 0) + (props.stats?.tokensOut ?? 0))} tokens</span>
          </div>
          <div className="contribution-grid" aria-label="Recent activity">
            {cells.map((cell) => (
              <span key={cell.date} className={`contrib level-${cell.level}`} title={`${cell.date}: ${cell.tokens.toLocaleString()} tokens`} />
            ))}
          </div>
          <div className="activity-stats">
            <div><b>{props.stats?.sessions ?? 0}</b><span>sessions</span></div>
            <div><b>{props.stats?.messages ?? 0}</b><span>messages</span></div>
            <div><b>{props.stats?.toolCalls ?? 0}</b><span>tool calls</span></div>
            <div><b>{props.stats?.projects ?? 0}</b><span>projects</span></div>
            <div><b>{props.stats?.cachedTokens ? fmtTokens(props.stats.cachedTokens) : "0"}</b><span>cached</span></div>
          </div>
        </div>
        {props.onOpenSessionImport && (
          <button type="button" className="welcome-import-pill" onClick={props.onOpenSessionImport}>
            <History size={13} aria-hidden="true" />
            <span>Continue a Codex, Claude Code, or OpenCode chat</span>
            <ChevronRight size={13} className="welcome-import-arrow" aria-hidden="true" />
          </button>
        )}
      </div>,
      true,
    );
  }

  function messageText(message: ChatMessage): string {
    const joined = message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
    return message.role === "assistant" ? stripLeakedToolMarkup(joined) : joined;
  }

  function renderMessage(message: ChatMessage, index: number) {
    if (message.meta?.kind === "compact-summary") {
      const text = messageText(message);
      return (
        <div className="compact-banner" key={message.id}>
          <span>Context compacted · 9-section digest keeps the goal, verbatim user messages and current files</span>
          <details><summary>View digest</summary><pre>{text.slice(0, 12_000)}</pre></details>
        </div>
      );
    }

    if (message.role === "user") {
      if (message.meta?.kind === "tool_results" || message.meta?.hidden) return null;
      const text = messageText(message);
      const attachments = message.parts.filter((p) => p.type === "attachment") as Array<Extract<ChatMessage["parts"][number], { type: "attachment" }>>;
      if (!text.trim() && !attachments.length) return null;
      const steering = message.meta?.kind === "steering";
      const isEditing = editing?.id === message.id;
      return (
        <div className={classNames("message user", steering && "steering")} key={message.id} id={`msg-${message.id}`} data-chat-message={message.id}>
          <div className="msg-row">
            <div className="bubble user-bubble">
            {steering && <div className="steering-label">Steering injected mid-run</div>}
            {isEditing ? (
              <div className="msg-edit">
                <textarea
                  value={editing.value}
                  autoFocus
                  onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      const value = editing.value;
                      setEditing(null);
                      props.onEditUserMessage(message.id, value);
                    }
                    if (e.key === "Escape") setEditing(null);
                  }}
                />
                <div className="msg-edit-row">
                  <span>⌘↵ saves, reruns from here · Esc cancels</span>
                  <button className="ghost-mini" onClick={() => setEditing(null)}>Cancel</button>
                  <button className="primary-mini" onClick={() => {
                    const value = editing.value;
                    setEditing(null);
                    props.onEditUserMessage(message.id, value);
                  }}>Save & rerun</button>
                </div>
              </div>
            ) : (
              <>
                {attachments.length > 0 && (() => {
                  const userImages = attachments
                    .filter((item): item is typeof item & { attachment: { path: string } } =>
                      Boolean(item.attachment.path && isImageArtifact({ kind: item.attachment.kind, path: item.attachment.path })))
                    .map((item) => ({ path: item.attachment.path, label: item.attachment.name }));
                  const userFiles = attachments.filter((item) => !item.attachment.path || !isImageArtifact({ kind: item.attachment.kind, path: item.attachment.path }));
                  return (
                    <>
                      <ChatScreenshotStrip
                        images={userImages}
                        sessionId={props.sessionId}
                        onView={(idx) => setMsgLightbox({ images: toLightboxImages(userImages), index: idx })}
                      />
                      {userFiles.length > 0 && (
                        <div className="msg-attachments">
                          {userFiles.map(({ attachment }) => <AttachmentChip key={attachment.id} name={attachment.name} kind={attachment.kind}
                            onOpen={attachment.path && attachment.kind !== "folder" ? () => props.onOpenFile(attachment.path!) : undefined} />)}
                        </div>
                      )}
                    </>
                  );
                })()}
                {text && <div className="user-text">{text}</div>}
              </>
            )}
            </div>
          </div>
          {!isEditing && (
            <MessageActions
              role="user"
              text={text}
              createdAt={message.createdAt}
              onEdit={() => setEditing({ id: message.id, value: text })}
              onFork={() => props.onForkAt(message.id)}
            />
          )}
        </div>
      );
    }

    const text = messageText(message);
    const thinking = message.parts.filter((p) => p.type === "thinking").map((p) => (p as { text: string }).text).join("\n");

    const files = new Map((artifactsByReply.get(message.id) ?? []).map((file) => [file.path, file]));
    for (const part of message.parts) {
      if (part.type === "attachment" && part.attachment.path && part.attachment.kind !== "folder") {
        const { path, kind, name } = part.attachment;
        files.set(path, { path, kind, label: name });
      }
    }
    const openReplyLink = (path: string) => {
      const basename = path.toLowerCase();
      const known = [...files.values()].filter((file) => file.path === path || file.label?.toLowerCase() === basename
        || file.path.split(/[?#]/, 1)[0].split("/").at(-1)?.toLowerCase() === basename);
      if (known.length === 1) props.onOpenFile(known[0].path, known[0].mediaType);
      else props.onOpenLink(path);
    };
    const pinned = Boolean(message.meta?.pinned);
    const hadOnlyStrippedMarkup = !text.trim()
      && !thinking
      && files.size === 0
      && !message.meta?.integrationPanel
      && message.parts.some((part) => part.type === "text" && Boolean(part.text?.trim()));
    if (hadOnlyStrippedMarkup) return null;
    return (
      <div className={classNames("message assistant", pinned && "pinned")} key={message.id} id={`msg-${message.id}`} data-chat-message={message.id}>
        <div className="msg-row">
          <span className={classNames("chapter-rail", pinned && "on")} title={pinned ? "Chapter — open Chapters to jump here" : undefined} />
          <div className="bubble assistant-bubble">
          {!casual && thinking && <Thinking text={thinking} />}
          {text && <Markdown text={text} linkFiles onLink={files.size ? openReplyLink : props.onOpenLink} />}
          {files.size > 0 && (() => {
            const all = [...files.values()];
            const imageFiles = all.filter((file) => isImageArtifact(file));
            const otherFiles = all.filter((file) => !isImageArtifact(file));
            return (
              <>
                <ChatScreenshotStrip
                  images={imageFiles}
                  sessionId={props.sessionId}
                  onView={(idx) => setMsgLightbox({ images: toLightboxImages(imageFiles), index: idx })}
                />
                {otherFiles.length > 0 && (
                  <div className="msg-attachments" aria-label="Agent files">
                    {otherFiles.map((file) => <ArtifactLink key={file.path} {...file} onOpen={props.onOpenFile} />)}
                  </div>
                )}
              </>
            );
          })()}
          {props.sessionId && ["all", "fal", "supabase", "cli-hub"].includes(String(message.meta?.integrationPanel)) &&
            <IntegrationsPanel compact sessionId={props.sessionId} only={message.meta?.integrationPanel === "all" ? undefined : message.meta?.integrationPanel as import("@chorux/core").IntegrationId} />}
          {index === lastAssistantIndex && props.suggestions.length > 0 && !props.running && (
            <div className="suggestions">
              {props.suggestions.map((s) => {
                const Icon = suggestionIcon(s.kind);
                return (
                  <button key={s.id} className="suggestion-chip" onClick={() => props.onSuggestion(s)}>
                    <Icon size={12} /> {s.label}
                  </button>
                );
              })}
            </div>
          )}
          </div>
        </div>
        <MessageActions
          role="assistant"
          text={text}
          createdAt={message.createdAt}
          pinned={pinned}
          onFork={() => props.onForkAt(message.id)}
          onPin={() => props.onPin(message.id, !pinned)}
        />
      </div>
    );
  }

  return renderChat(
    <>
      {props.onReturnToLatest && <button className="ghost-mini history-more" onClick={() => { stick.current = true; userBrowsedUp.current = false; props.onReturnToLatest?.(); }}>Back to latest messages</button>}
      <div ref={topSentinelRef} className="history-top-sentinel">
        {props.olderCursor && <button className="ghost-mini history-more" disabled={props.loadingOlder} onClick={handleManualLoadOlder}>
          {props.loadingOlder ? "Loading earlier messages…" : "Load earlier messages"}
        </button>}
      </div>
      {casual ? (
        <>
          {!casualView.some((item) => item.kind === "message" && item.isLastUser) && props.work && props.onResumeWork && props.onShowEvidence && (
            <WorkProgress compact work={props.work} running={props.running} onResume={props.onResumeWork} onEvidence={props.onShowEvidence} />
          )}
          {casualView.map((item) => {
            if (item.kind === "activity") {
              return (
                <CasualActivityGroup
                  key={`act-${item.key}`}
                  steps={item.steps}
                  checkpoints={item.checkpoints}
                  startAt={item.startAt}
                  endAt={item.endAt}
                  live={item.live}
                  progress={item.live ? props.progress : undefined}
                  loadOutput={loadOutput}
                  onOpenFile={props.onOpenFile}
                  sessionId={props.sessionId}
                  onRestore={props.onRestore}
                  hasTrailingReply={item.hasTrailingReply}
                />
              );
            }
            return (
              <div key={item.message.id} className="casual-msg-slot">
                {renderMessage(item.message, item.index)}
                {item.isLastUser && props.work && props.onResumeWork && props.onShowEvidence && (
                  <WorkProgress compact work={props.work} running={props.running} onResume={props.onResumeWork} onEvidence={props.onShowEvidence} />
                )}
              </div>
            );
          })}
        </>
      ) : (
        <>
          {view.map((item) => {
            if (item.kind === "tools") {
              const checkpoint = [...item.checkpoints].sort((a, b) => b.createdAt - a.createdAt)[0];
              const stats = groupStats(item.results);
              return (
                <div className="tool-group" key={`tools-${item.key}`} id={`msg-${item.key}`} data-chat-message={item.key}>
                  <div className="tools-summary">
                    {item.results.length > 1 && <span>{item.results.length} actions</span>}
                    {stats.files > 0 && <span>{stats.files} file{stats.files > 1 ? "s" : ""}</span>}
                    {(stats.adds > 0 || stats.dels > 0) && (
                      <span className="tool-batch-diff">
                        <em className="add">+{stats.adds}</em>
                        <em className="del">−{stats.dels}</em>
                      </span>
                    )}
                    {stats.errors > 0 && <span className="tool-batch-errors">{stats.errors} error{stats.errors > 1 ? "s" : ""}</span>}
                  </div>
                  {item.results.map((r) => (
                    <ToolCard
                      key={r.id}
                      name={r.name}
                      input={(r.metadata as Record<string, unknown> | undefined)?.toolInput}
                      result={{ content: r.content, isError: r.isError, failure: r.failure, attachments: r.attachments, metadata: r.metadata }}
                      defaultOpen={Boolean(r.isError)}
                      loadOutput={loadOutput(r)}
                      onOpenFile={props.onOpenFile}
                      sessionId={props.sessionId}
                    />
                  ))}
                  {checkpoint && (
                    <button className="checkpoint-chip" onClick={() => props.onRestore(checkpoint)}>
                      <RotateCcw size={12} /> Restore checkpoint · turn {checkpoint.turn} · {timeAgo(checkpoint.createdAt)}
                    </button>
                  )}
                </div>
              );
            }
            return renderMessage(item.message, item.index);
          })}

          {props.liveTools.map((tool) => (
            <div className="tool-group live" key={tool.id}>
              <ToolCard
                name={tool.name}
                input={tool.input}
                result={tool.result}
                durationMs={tool.durationMs}
                risk={tool.risk}
                live={!tool.result}
                startedAt={tool.startedAt}
                onOpenFile={props.onOpenFile}
                sessionId={props.sessionId}
              />
            </div>
          ))}
        </>
      )}

      {props.providerWait && (
        <div className="provider-wait" title={props.providerWait.status ? `Provider returned ${props.providerWait.status}; backing off and retrying` : "Provider connection trouble; backing off and retrying"}>
          <span className="provider-wait-dot" />
          waiting for provider · retry {props.providerWait.attempt}/{props.providerWait.attempts}
          {props.providerWait.status ? ` · ${props.providerWait.status}` : ""} · in {fmtDuration(props.providerWait.waitMs)}
        </div>
      )}

      {props.providerDegraded && (
        <div className="provider-degraded" title={props.providerDegraded.message}>
          <AlertTriangle size={13} />
          {props.providerDegraded.from} is unavailable — continuing with {props.providerDegraded.to}.
        </div>
      )}

      {props.stalledIdleMs !== null && props.stalledIdleMs !== undefined && (
        <div className="provider-stalled">
          <AlertTriangle size={13} /> No provider activity for {fmtDuration(props.stalledIdleMs)}. The run may be stalled.
        </div>
      )}

      {props.fleet && (props.fleet.state === "running" || props.fleet.workers.some((w) => w.state === "running")) && (
        <FleetSection fleet={props.fleet} onOpen={props.onOpenSwarm} onOpenWorker={props.onOpenWorker} />
      )}

      {props.approval && (props.approval.integration && props.sessionId
        ? <div className="ask-card approval-card"><IntegrationsPanel compact sessionId={props.sessionId} only={props.approval.integration}
            key={props.approval.requestId} onReady={() => props.onApproval(props.approval!, true)} onSkip={() => props.onApproval(props.approval!, false)} /></div>
        : (
          <ApprovalCard
            approval={props.approval}
            onDecide={(decision, opts) => {
              if (typeof decision !== "boolean" && props.onApprovalDecision) {
                props.onApprovalDecision(props.approval!, decision, opts);
              } else {
                props.onApproval(props.approval!, typeof decision === "boolean" ? decision : decision !== "deny");
              }
            }}
          />
        ))}
      {props.ask && <AskCard ask={props.ask} agentName={props.agentName} onSubmit={(answers) => props.onAnswer(props.ask!, answers)} />}
      {msgLightbox && (
        <ImageLightbox
          images={msgLightbox.images}
          index={msgLightbox.index}
          onClose={() => setMsgLightbox(null)}
          onOpenFile={props.onOpenFile}
        />
      )}
    </>,
  );
}
