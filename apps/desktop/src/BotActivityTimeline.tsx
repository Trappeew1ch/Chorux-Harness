import { botAppearance } from "../../../packages/core/src/bot-identity";
import { stripLeakedToolMarkup } from "../../../packages/core/src/dsml";
import { useEffect, useState } from "react";
import {
  ArrowRight, Bot, Check, ChevronRight, CircleAlert, FileText, Globe2, Loader2, Minus,
  PlayCircle, Search, Sparkles, Terminal, Users, Wrench,
} from "lucide-react";
import { api } from "./api";
import { BotFace, GroupAvatarCluster, portraitColor } from "./BotsShell";
import { Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";
import type { AttachmentRef, ToolResultLike } from "./tool-types";
import type { BotGroup, BotProfile, BotSessionTrace, BotWorkItem, Session } from "./types";
import { baseName, classNames, fmtDuration, toolSubject, toolVerb } from "./util";

export type BubbleClusterPos = "solo" | "first" | "middle" | "last";

/** Computes Telegram-style cluster role (`solo`, `first`, `middle`, `last`) for adjacent same-sender bubbles. */
export function bubbleClusterPos(prevSame: boolean, nextSame: boolean): BubbleClusterPos {
  if (!prevSame && !nextSame) return "solo";
  if (!prevSame && nextSame) return "first";
  if (prevSame && nextSame) return "middle";
  return "last";
}

export interface BotTraceStep {
  id: string;
  messageId?: string;
  deferred?: boolean;
  name: string;
  input: unknown;
  content?: string;
  isError?: boolean;
  attachments?: AttachmentRef[];
  metadata?: Record<string, unknown>;
  live?: boolean;
  startedAt?: number;
  durationMs?: number;
}

export interface BotSubagentEntry {
  id: string;
  label: string;
  bot?: BotProfile;
  workRef?: string;
  role?: string;
  status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped" | "error";
  goal?: string;
  summary?: string;
  question?: string;
  durationMs?: number;
  toolCount?: number;
  sessionId?: string;
}

export interface BotProgressNote {
  id: string;
  text: string;
  createdAt?: number;
}

/** Compact colorful top switcher bar showing bots + group rooms with live/unread pills. */
export function BotTopAvatarStrip({
  bots,
  groups = [],
  sessions = [],
  activeBotId,
  activeGroupId,
  onSelectBot,
  onSelectGroup,
}: {
  bots: BotProfile[];
  groups?: BotGroup[];
  sessions?: Session[];
  activeBotId?: string;
  activeGroupId?: string;
  onSelectBot?: (id: string) => void;
  onSelectGroup?: (id: string) => void;
}) {
  if (bots.length <= 1 && groups.length === 0) return null;
  const sessionByBot = new Map<string, Session>();
  for (const s of sessions) {
    if (s.meta.kind === "bot" && typeof s.meta.botId === "string") {
      sessionByBot.set(s.meta.botId, s);
    }
  }

  return (
    <div className="bot-top-strip" role="navigation" aria-label="Quick switch bots and groups">
      {bots.map((b) => {
        const app = botAppearance(b);
        const sess = sessionByBot.get(b.id);
        const isWorking = sess?.status === "working";
        const isUnread = Boolean(sess?.unread);
        const active = !activeGroupId && activeBotId === b.id;
        return (
          <button
            key={b.id}
            type="button"
            className={classNames("bot-top-tile", active && "active", isWorking && "working")}
            style={portraitColor(app)}
            onClick={() => onSelectBot?.(b.id)}
            title={`${b.name} · ${b.role}${isWorking ? " (working)" : ""}`}
            aria-label={`Switch to ${b.name}`}
            aria-current={active ? "true" : undefined}
          >
            <BotFace appearance={app} working={isWorking} size={24} />
            {(isUnread || isWorking) && (
              <span className={classNames("bot-top-badge", isWorking && "live")}>
                {isWorking ? "•" : "1"}
              </span>
            )}
          </button>
        );
      })}

      {groups.map((g) => {
        const active = activeGroupId === g.id;
        const busy = Boolean(g.workingBotIds?.length);
        const memberFaces = g.members
          .map((id) => bots.find((b) => b.id === id))
          .filter((b): b is BotProfile => Boolean(b))
          .slice(0, 4);
        return (
          <button
            key={g.id}
            type="button"
            className={classNames("bot-top-tile group", active && "active", busy && "working")}
            onClick={() => onSelectGroup?.(g.id)}
            title={`Group: ${g.name} (${g.members.length} bots)`}
            aria-label={`Switch to group ${g.name}`}
            aria-current={active ? "true" : undefined}
          >
            <GroupAvatarCluster bots={memberFaces} size={22} working={busy} />
            {busy && <span className="bot-top-badge live">•</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Lazy-loaded step-by-step execution trace for any subagent, #W delegation, or group worker. */
export function WorkerTraceInspector({
  sessionId,
  onOpenThread,
}: {
  sessionId: string;
  onOpenThread?: (sessionId: string) => void;
}) {
  const [trace, setTrace] = useState<BotSessionTrace | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(undefined);
    void api.botSessionTrace(sessionId, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setTrace(res);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "Could not load trace.");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [sessionId]);

  if (loading) {
    return (
      <div className="bot-trace-box loading" role="status">
        <Loader2 size={12} className="spin" /> <span>Loading execution log…</span>
      </div>
    );
  }
  if (error) {
    return <p className="bot-error">{error}</p>;
  }
  if (!trace) return null;

  const totalTokens = (trace.usage.tokensIn ?? 0) + (trace.usage.tokensOut ?? 0);
  const finalAssistant = [...trace.messages].reverse().find((m) => m.role === "assistant");

  return (
    <div className="bot-trace-box">
      <div className="bot-trace-stats">
        <span>{fmtDuration(trace.durationMs)}</span>
        <span><Wrench size={11} /> {trace.toolCalls.length} {trace.toolCalls.length === 1 ? "tool" : "tools"}</span>
        {totalTokens > 0 && <span>{totalTokens.toLocaleString()} tok</span>}
        {onOpenThread && (
          <button
            type="button"
            className="bot-text-action bot-trace-open"
            onClick={() => onOpenThread(sessionId)}
          >
            Open log <ArrowRight size={11} />
          </button>
        )}
      </div>

      {trace.toolCalls.length > 0 ? (
        <div className="bot-trace-tools">
          {trace.toolCalls.map((call) => {
            const outText = typeof call.output === "string"
              ? call.output
              : call.output != null ? JSON.stringify(call.output, null, 2) : "";
            const resLike: ToolResultLike | undefined = call.status === "running"
              ? undefined
              : { content: outText, isError: call.status === "error" || call.status === "denied" };
            const dur = call.endedAt && call.startedAt ? Math.max(0, call.endedAt - call.startedAt) : undefined;
            return (
              <ToolCard
                key={call.id}
                name={call.name}
                input={call.input}
                result={resLike}
                durationMs={dur}
                live={call.status === "running"}
                startedAt={call.startedAt}
                defaultOpen={call.status === "error" || call.status === "denied"}
                sessionId={sessionId}
              />
            );
          })}
        </div>
      ) : (
        <p className="bot-panel-empty">No external tool calls in this sub-turn (direct reasoning response).</p>
      )}

      {(() => {
        const finalReplyText = finalAssistant?.text ? stripLeakedToolMarkup(finalAssistant.text) : "";
        return finalReplyText && !/^\[PASS\]$/i.test(finalReplyText.trim()) ? (
          <div className="bot-trace-reply">
            <div className="bot-trace-reply-label">Output returned</div>
            <Markdown text={finalReplyText} />
          </div>
        ) : null;
      })()}
    </div>
  );
}

function briefStepIcon(name: string) {
  const n = name.toLowerCase();
  if (n.includes("browser") || n === "webfetch") return <Globe2 size={12} />;
  if (n === "websearch" || n === "grep" || n === "glob" || n.includes("search")) return <Search size={12} />;
  if (n === "read" || n === "write" || n === "edit" || n === "notebookedit") return <FileText size={12} />;
  if (n === "bash") return <Terminal size={12} />;
  if (n === "task" || n === "sendmessage" || n.includes("team")) return <Bot size={12} />;
  return <Sparkles size={12} />;
}

function conciseStepSubject(name: string, input: unknown): string {
  const raw = toolSubject(name, input).trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return `${u.hostname.replace(/^www\./, "")}${u.pathname && u.pathname !== "/" ? u.pathname.slice(0, 26) : ""}`;
    } catch { /* fallback below */ }
  }
  if (raw.startsWith("/") && !raw.includes(" ")) return baseName(raw);
  return raw.length > 54 ? `${raw.slice(0, 54)}…` : raw;
}

function formatWorkedSpan(ms?: number): string {
  if (!ms || ms < 1000) return "";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function summarizeNotePreview(text: string): { headline: string; body: string; expandable: boolean } {
  const clean = stripLeakedToolMarkup(text).replace(/\r\n?/g, "\n").trim();
  const firstLine = clean.split("\n").find((l) => l.trim())?.replace(/^#+\s*|^\*\s*|^-\s*/, "").trim() || clean;
  const compact = firstLine.replace(/\s+/g, " ");
  if (compact.length <= 150 && !clean.includes("\n")) {
    return { headline: compact, body: clean, expandable: false };
  }
  const headline = compact.length > 150 ? `${compact.slice(0, 150)}…` : compact;
  return { headline, body: clean, expandable: clean.length > headline.length + 12 };
}

function summarizeWorkHeadline(
  tools: BotTraceStep[],
  subagents: BotSubagentEntry[],
  progressNotes: BotProgressNote[],
  running: boolean,
  durationMs?: number,
  summaryTitle?: string,
): string {
  if (running) {
    const liveTool = tools.find((t) => t.live);
    if (liveTool) {
      const subj = conciseStepSubject(liveTool.name, liveTool.input);
      return `Working · ${toolVerb(liveTool.name, true, liveTool.input)}${subj ? ` ${subj}` : ""}…`;
    }
    const activeSub = subagents.find((s) => s.status === "running" || s.status === "queued");
    if (activeSub) return `Working · @${activeSub.label}…`;
    if (progressNotes.length > 0) return `Working · ${progressNotes.length} update${progressNotes.length > 1 ? "s" : ""}…`;
    return "Working…";
  }

  const worked = formatWorkedSpan(durationMs);
  if (worked) return `Worked for ${worked}`;

  const webCount = tools.filter((t) => {
    const n = t.name.toLowerCase();
    return n === "webfetch" || n === "websearch" || n.includes("browser");
  }).length;
  const readCount = tools.filter((t) => t.name === "Read" || t.name === "Grep" || t.name === "Glob").length;
  const writeCount = tools.filter((t) => t.name === "Write" || t.name === "Edit" || t.name === "NotebookEdit").length;
  const otherCount = tools.length - webCount - readCount - writeCount;

  const parts: string[] = [];
  if (webCount > 0) parts.push(`Checked ${webCount} ${webCount === 1 ? "source" : "sources"}`);
  if (readCount > 0) parts.push(`Read ${readCount} ${readCount === 1 ? "file" : "files"}`);
  if (writeCount > 0) parts.push(`Updated ${writeCount} ${writeCount === 1 ? "file" : "files"}`);
  if (otherCount > 0 && parts.length === 0) parts.push(`${otherCount} ${otherCount === 1 ? "step" : "steps"}`);
  else if (otherCount > 0) parts.push(`+${otherCount} ${otherCount === 1 ? "action" : "actions"}`);

  if (subagents.length > 0) {
    parts.push(`${subagents.length} ${subagents.length === 1 ? "teammate" : "teammates"}`);
  }
  if (parts.length === 0 && progressNotes.length > 0) {
    parts.push(`${progressNotes.length} ${progressNotes.length === 1 ? "stage" : "stages"}`);
  }
  if (parts.length > 0) return parts.join(" · ");
  return summaryTitle?.trim().slice(0, 56) || "Completed work";
}

/** Single collapsed messenger summary capsule per turn (`Worked for 42s >`), expanding to stages + actions + raw log. */
export function BotTurnActivityCard({
  sessionId,
  summaryTitle,
  tools,
  subagents = [],
  progressNotes = [],
  durationMs,
  running = false,
  defaultToolsOpen = false,
  onOpenFile,
  onOpenThread,
}: {
  sessionId?: string;
  summaryTitle?: string;
  tools: BotTraceStep[];
  subagents?: BotSubagentEntry[];
  progressNotes?: BotProgressNote[];
  durationMs?: number;
  running?: boolean;
  defaultToolsOpen?: boolean;
  onOpenFile?: (path: string, mediaType?: string) => void;
  onOpenThread?: (sessionId: string) => void;
}) {
  const [open, setOpen] = useState(defaultToolsOpen);
  const [rawOpen, setRawOpen] = useState(false);
  const [expandedNotes, setExpandedNotes] = useState<Set<string>>(() => new Set());
  const [openTraceIds, setOpenTraceIds] = useState<Set<string>>(() => new Set());

  if (!tools.length && !subagents.length && !progressNotes.length) return null;

  const doneTools = tools.filter((t) => !t.live).length;
  const errTools = tools.filter((t) => t.isError).length;
  const errSubs = subagents.filter((s) => s.status === "failed" || s.status === "error").length;
  const totalErrors = errTools + errSubs;
  const isLive = running;
  const toolDur = tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0)
    || subagents.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
  const effectiveDur = durationMs && durationMs > 0 ? durationMs : toolDur;
  const headline = summarizeWorkHeadline(tools, subagents, progressNotes, isLive, effectiveDur, summaryTitle);
  const stepCount = tools.length + subagents.length;

  function toggleTrace(key: string) {
    setOpenTraceIds((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <div className="bot-turn-activity">
      <div className="bot-activity-block">
        <button
          type="button"
          className={classNames("bot-activity-capsule", open && "open", isLive && "live", totalErrors > 0 && "has-error")}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {isLive && (
            <span className="bot-activity-icon live">
              <Loader2 size={12} className="spin" />
            </span>
          )}
          <span className="bot-activity-headline">{headline}</span>
          <span className="bot-activity-meta">
            {totalErrors > 0 && <span className="bot-activity-err-pill">{totalErrors} issue{totalErrors > 1 ? "s" : ""}</span>}
            {!isLive && formatWorkedSpan(effectiveDur) && stepCount > 0 && (
              <span className="bot-activity-dur">· {stepCount} {stepCount === 1 ? "step" : "steps"}</span>
            )}
            <ChevronRight size={13} className="bot-activity-chevron" />
          </span>
        </button>

        {open && (
          <div className="bot-summary-drawer">
            {progressNotes.length > 0 && (
              <ul className="bot-summary-stages">
                {progressNotes.map((note, idx) => {
                  const preview = summarizeNotePreview(note.text);
                  const noteOpen = expandedNotes.has(note.id);
                  return (
                    <li key={note.id} className="bot-summary-stage">
                      <span className="bot-summary-stage-index">{idx + 1}</span>
                      <div className="bot-summary-stage-body">
                        {noteOpen ? (
                          <div className="bot-summary-stage-full">
                            <Markdown text={preview.body} />
                          </div>
                        ) : (
                          <span className="bot-summary-stage-line">{preview.headline}</span>
                        )}
                        {preview.expandable && (
                          <button
                            type="button"
                            className="bot-summary-stage-toggle"
                            onClick={() => setExpandedNotes((cur) => {
                              const next = new Set(cur);
                              if (next.has(note.id)) next.delete(note.id);
                              else next.add(note.id);
                              return next;
                            })}
                          >
                            {noteOpen ? "Collapse" : "Show full stage"}
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {(tools.length > 0 || subagents.length > 0) && (
              <ul className="bot-summary-list">
                {tools.map((step) => {
                  const subj = conciseStepSubject(step.name, step.input);
                  return (
                    <li key={`${step.messageId ?? "live"}:${step.id}`} className={classNames("bot-summary-item", step.isError && "error")}>
                      <span className="bot-summary-item-icon">
                        {step.live ? <Loader2 size={12} className="spin" /> : step.isError ? <CircleAlert size={12} /> : briefStepIcon(step.name)}
                      </span>
                      <span className="bot-summary-item-text">
                        <strong>{toolVerb(step.name, step.live, step.input)}</strong>
                        {subj && <span>{subj}</span>}
                      </span>
                      {step.durationMs != null && step.durationMs > 0 && (
                        <time className="bot-summary-item-dur">{fmtDuration(step.durationMs)}</time>
                      )}
                    </li>
                  );
                })}

                {subagents.map((sub) => {
                  const app = sub.bot ? botAppearance(sub.bot) : undefined;
                  const traceOpen = openTraceIds.has(sub.id);
                  return (
                    <li key={sub.id} className={classNames("bot-summary-item subagent", `status-${sub.status}`)}>
                      <span className="bot-summary-item-icon">
                        {app ? <BotFace appearance={app} working={sub.status === "running"} size={14} /> : <PlayCircle size={12} />}
                      </span>
                      <div className="bot-summary-sub-body">
                        <div className="bot-summary-sub-line">
                          <strong>@{sub.label}</strong>
                          <span>{sub.summary || sub.goal || sub.role || sub.status}</span>
                          {sub.durationMs != null && sub.durationMs > 0 && (
                            <time className="bot-summary-item-dur">{fmtDuration(sub.durationMs)}</time>
                          )}
                        </div>
                        {sub.sessionId && (rawOpen || subagents.length > 0) && (
                          <button
                            type="button"
                            className="bot-subagent-inspect-btn"
                            onClick={() => toggleTrace(sub.id)}
                          >
                            <Wrench size={11} />
                            <span>{traceOpen ? "Hide transcript" : "Transcript"}</span>
                            <ChevronRight size={11} className={classNames(traceOpen && "rotated")} />
                          </button>
                        )}
                        {traceOpen && sub.sessionId && (
                          <WorkerTraceInspector sessionId={sub.sessionId} onOpenThread={onOpenThread} />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {tools.length > 0 && (
              <div className="bot-summary-footer">
                <button type="button" className="bot-summary-raw-btn" onClick={() => setRawOpen((v) => !v)}>
                  <Wrench size={11} />
                  <span>{rawOpen ? "Hide technical log" : "Technical log"}</span>
                  <ChevronRight size={11} className={classNames(rawOpen && "rotated")} />
                </button>
              </div>
            )}

            {rawOpen && tools.length > 0 && (
              <div className="bot-activity-drawer">
                {tools.map((step) => {
                  const resLike: ToolResultLike | undefined = step.live
                    ? undefined
                    : {
                        content: step.content ?? "",
                        isError: step.isError,
                        attachments: step.attachments,
                        metadata: step.metadata,
                      };
                  const loadOutput = sessionId && step.deferred && step.messageId
                    ? (signal: AbortSignal) => api.toolOutput(sessionId, step.messageId!, step.id, signal)
                    : undefined;
                  return (
                    <ToolCard
                      key={`${step.messageId ?? "live"}:${step.id}`}
                      name={step.name}
                      input={step.input}
                      result={resLike}
                      durationMs={step.durationMs}
                      live={step.live}
                      startedAt={step.startedAt}
                      defaultOpen={Boolean(step.isError)}
                      loadOutput={loadOutput}
                      onOpenFile={onOpenFile}
                      sessionId={sessionId}
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Compact skipped ([PASS]) row matching screenshot's `[-] Пропущено` indicator with optional trace inspect. */
export function BotSkippedCard({
  botName,
  appearance,
  toolCount = 0,
  durationMs,
  workerSessionId,
  onOpenThread,
}: {
  botName: string;
  appearance: ReturnType<typeof botAppearance>;
  toolCount?: number;
  durationMs?: number;
  workerSessionId?: string;
  onOpenThread?: (sessionId: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="bot-skip-card" style={portraitColor(appearance)}>
      <div className="bot-skip-head">
        <div className="bot-skip-left">
          <BotFace appearance={appearance} size={18} />
          <strong>@{botName}</strong>
          <span className="bot-skip-badge">
            <Minus size={10} /> Skipped
          </span>
        </div>
        <div className="bot-skip-right">
          {toolCount > 0 && <span className="bot-subagent-stat">{toolCount} checked</span>}
          {durationMs != null && durationMs > 0 && <span className="bot-subagent-stat">{fmtDuration(durationMs)}</span>}
          {workerSessionId && (
            <button type="button" className="bot-text-action" onClick={() => setOpen((v) => !v)}>
              {open ? "Hide" : "Why"} <ChevronRight size={11} className={classNames(open && "rotated")} />
            </button>
          )}
        </div>
      </div>
      {open && workerSessionId && <WorkerTraceInspector sessionId={workerSessionId} onOpenThread={onOpenThread} />}
    </div>
  );
}

/** Converts BotWorkItem records into uniform subagent entries. */
export function workToSubagent(work: BotWorkItem, bots: BotProfile[]): BotSubagentEntry {
  const target = bots.find((b) => b.id === work.botId);
  return {
    id: work.workId,
    label: target?.name ?? work.botId,
    bot: target,
    workRef: work.workRef,
    role: target?.role,
    status: work.status,
    goal: work.goal,
    summary: work.resultSummary,
    question: work.question,
    durationMs: work.durationMs,
    toolCount: work.toolCount,
    sessionId: work.workerSessionId,
  };
}
