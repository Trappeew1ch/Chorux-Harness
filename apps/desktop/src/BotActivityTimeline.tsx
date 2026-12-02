import { botAppearance } from "../../../packages/core/src/bot-identity";
import { useEffect, useState } from "react";
import {
  ArrowRight, Check, ChevronRight, CircleAlert, Clock3, Cpu, LoaderCircle, Minus,
  PlayCircle, Users, Wrench,
} from "lucide-react";
import { api } from "./api";
import { BotFace, portraitColor } from "./BotsShell";
import { Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";
import type { AttachmentRef, ToolResultLike } from "./tool-types";
import type { BotGroup, BotProfile, BotSessionTrace, BotWorkItem, Session } from "./types";
import { classNames, fmtDuration } from "./util";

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
            <span className="bot-top-group-mosaic">
              {memberFaces.length > 0 ? (
                memberFaces.map((m) => (
                  <BotFace key={m.id} appearance={botAppearance(m)} working={busy} size={12} />
                ))
              ) : (
                <Users size={15} />
              )}
            </span>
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
        <LoaderCircle size={12} className="spin" /> <span>Loading execution log…</span>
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
        <span><Clock3 size={11} /> {fmtDuration(trace.durationMs)}</span>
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

      {finalAssistant?.text && !/^\[PASS\]$/i.test(finalAssistant.text.trim()) && (
        <div className="bot-trace-reply">
          <div className="bot-trace-reply-label">Output returned</div>
          <Markdown text={finalAssistant.text} />
        </div>
      )}
    </div>
  );
}

/** Inline activity strip rendered between a user message and the bot's answer. */
export function BotTurnActivityCard({
  sessionId,
  summaryTitle,
  tools,
  subagents = [],
  running = false,
  defaultToolsOpen = false,
  onOpenFile,
  onOpenThread,
}: {
  sessionId?: string;
  summaryTitle?: string;
  tools: BotTraceStep[];
  subagents?: BotSubagentEntry[];
  running?: boolean;
  defaultToolsOpen?: boolean;
  onOpenFile?: (path: string, mediaType?: string) => void;
  onOpenThread?: (sessionId: string) => void;
}) {
  const [toolsOpen, setToolsOpen] = useState(defaultToolsOpen || tools.some((t) => t.isError));
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const [openTraceIds, setOpenTraceIds] = useState<Set<string>>(() => new Set());

  if (!tools.length && !subagents.length) return null;

  const doneTools = tools.filter((t) => !t.live).length;
  const errTools = tools.filter((t) => t.isError).length;
  const uniqueNames = Array.from(new Set(tools.map((t) => t.name)));
  const toolsTitle = summaryTitle?.trim()
    ? summaryTitle.trim().slice(0, 62) + (summaryTitle.trim().length > 62 ? "…" : "")
    : `${uniqueNames.slice(0, 3).join(", ")}${uniqueNames.length > 3 ? ` +${uniqueNames.length - 3}` : ""}`;

  const doneSubs = subagents.filter((s) => s.status === "done").length;
  const activeSubs = subagents.filter((s) => s.status === "running" || s.status === "queued" || s.status === "waiting").length;
  const errSubs = subagents.filter((s) => s.status === "failed" || s.status === "error").length;
  const totalSubDur = subagents.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);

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
      {tools.length > 0 && (
        <div className="bot-activity-block">
          <button
            type="button"
            className={classNames("bot-activity-bar", toolsOpen && "open", errTools > 0 && "has-error")}
            onClick={() => setToolsOpen((v) => !v)}
            aria-expanded={toolsOpen}
          >
            <span className={classNames("bot-activity-icon", running && doneTools < tools.length && "live", errTools > 0 && "error", !running && errTools === 0 && "ok")}>
              {running && doneTools < tools.length ? (
                <LoaderCircle size={12} className="spin" />
              ) : errTools > 0 ? (
                <CircleAlert size={12} />
              ) : (
                <Check size={12} />
              )}
            </span>
            <span className="bot-activity-title">
              <strong>{toolsTitle}</strong>
              {!summaryTitle && <em>· {uniqueNames.length} {uniqueNames.length === 1 ? "tool" : "tools"}</em>}
            </span>
            <span className="bot-activity-meta">
              <span className="bot-activity-ratio">{doneTools}/{tools.length}</span>
              <ChevronRight size={13} className="bot-activity-chevron" />
            </span>
          </button>

          {toolsOpen && (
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

      {subagents.length > 0 && (
        <div className="bot-activity-block">
          <button
            type="button"
            className={classNames("bot-subagent-bar", subagentsOpen && "open")}
            onClick={() => setSubagentsOpen((v) => !v)}
            aria-expanded={subagentsOpen}
          >
            <Cpu size={13} className="bot-subagent-lead-icon" />
            <span className="bot-subagent-label">
              Launched {subagents.length} {subagents.length === 1 ? "subagent" : "subagents"}
            </span>
            <span className={classNames("bot-subagent-pill", activeSubs > 0 && "running", errSubs > 0 && "error")}>
              {activeSubs > 0
                ? `${activeSubs} running`
                : errSubs > 0
                  ? `${doneSubs} done · ${errSubs} err`
                  : `${doneSubs} done`}
            </span>
            {totalSubDur > 0 && <span className="bot-subagent-dur">{fmtDuration(totalSubDur)}</span>}
            <ChevronRight size={13} className="bot-activity-chevron" />
          </button>

          {subagentsOpen && (
            <div className="bot-subagent-drawer">
              {subagents.map((sub) => {
                const traceOpen = openTraceIds.has(sub.id);
                const app = sub.bot ? botAppearance(sub.bot) : undefined;
                return (
                  <div key={sub.id} className={classNames("bot-subagent-card", `status-${sub.status}`)}>
                    <div className="bot-subagent-card-head">
                      <div className="bot-subagent-who">
                        {app ? <BotFace appearance={app} working={sub.status === "running"} size={20} /> : <PlayCircle size={14} />}
                        <strong>{sub.label}</strong>
                        {sub.workRef && <span className="bot-work-ref">#{sub.workRef}</span>}
                        {sub.role && <span className="bot-subagent-role">{sub.role}</span>}
                      </div>
                      <div className="bot-subagent-right">
                        {sub.toolCount != null && sub.toolCount > 0 && (
                          <span className="bot-subagent-stat">{sub.toolCount} tools</span>
                        )}
                        {sub.durationMs != null && sub.durationMs > 0 && (
                          <span className="bot-subagent-stat">{fmtDuration(sub.durationMs)}</span>
                        )}
                        <span className={classNames("bot-work-status", sub.status)}>{sub.status}</span>
                      </div>
                    </div>
                    {sub.goal && <p className="bot-subagent-goal">{sub.goal}</p>}
                    {sub.question && <p className="bot-work-question">Asked: {sub.question}</p>}
                    {sub.summary && !traceOpen && (
                      <p className="bot-subagent-summary">{sub.summary.slice(0, 220)}{sub.summary.length > 220 ? "…" : ""}</p>
                    )}
                    {sub.sessionId && (
                      <button
                        type="button"
                        className="bot-subagent-inspect-btn"
                        onClick={() => toggleTrace(sub.id)}
                      >
                        <Wrench size={11} />
                        <span>{traceOpen ? "Hide detailed steps" : "Inspect tools & steps"}</span>
                        <ChevronRight size={12} className={classNames(traceOpen && "rotated")} />
                      </button>
                    )}
                    {traceOpen && sub.sessionId && (
                      <WorkerTraceInspector sessionId={sub.sessionId} onOpenThread={onOpenThread} />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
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
