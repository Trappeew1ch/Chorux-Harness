import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ChatMessage } from "./types";
import { IconVoiceBars } from "./ChoruxIcons";
import { classNames } from "./util";

function formatCallTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const hhmm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return hhmm;
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${hhmm}`;
}

function pluralizeTasks(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} задача`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} задачи`;
  return `${n} задач`;
}

export function CallSummaryCard({
  message,
  fallbackText,
  assistantLabel = "Dot",
}: {
  message: ChatMessage;
  fallbackText: string;
  assistantLabel?: "Dot" | "Chorux";
}) {
  const [expanded, setExpanded] = useState(false);
  const meta = (message.meta ?? {}) as {
    durationSec?: number;
    provider?: string;
    summary?: string;
    turnCount?: number;
    launchedWorks?: Array<{ workRef: string; title: string }>;
    transcript?: Array<{ role: "user" | "assistant"; text: string; at?: number }>;
  };
  const transcript = Array.isArray(meta.transcript) ? meta.transcript : [];
  const launchedWorks = Array.isArray(meta.launchedWorks) ? meta.launchedWorks : [];
  const summary = typeof meta.summary === "string" && meta.summary.trim() ? meta.summary.trim() : "";
  const dur = typeof meta.durationSec === "number" && meta.durationSec > 0 ? meta.durationSec : 0;
  const m = Math.floor(dur / 60);
  const s = String(dur % 60).padStart(2, "0");
  const provLabel = meta.provider === "gemini-live"
    ? "Gemini Live"
    : meta.provider === "openai-realtime"
      ? "OpenAI Live"
      : meta.provider === "local-live"
        ? "Local Live"
        : "Local";
  const headline = dur > 0 ? `Звонок · ${m}:${s} · ${provLabel}` : fallbackText.replace(/^Голосовой звонок завершён/, "Звонок");
  const hasDetails = Boolean(summary || transcript.length > 0 || launchedWorks.length > 0);

  const firstWorkTitle = launchedWorks[0]?.title?.trim();
  const shortFirstTitle = firstWorkTitle
    ? (firstWorkTitle.length > 26 ? `${firstWorkTitle.slice(0, 26).trim()}…` : firstWorkTitle)
    : "";
  const worksBadgeLabel = launchedWorks.length === 1
    ? (shortFirstTitle ? `Задача · ${shortFirstTitle}` : "Задача запущена")
    : pluralizeTasks(launchedWorks.length);
  const worksTooltip = launchedWorks
    .map((w) => (w.title ? `${w.title} (#${w.workRef})` : `#${w.workRef}`))
    .join(" · ");

  return (
    <div className={classNames("dot-call-summary-disclosure", expanded && "is-open")}>
      <button
        type="button"
        className="dot-call-summary-row"
        onClick={() => hasDetails && setExpanded((v) => !v)}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
      >
        <IconVoiceBars size={13} className="dot-call-summary-ico" />
        <span className="dot-call-summary-title">{headline}</span>
        {launchedWorks.length > 0 && (
          <span className="dot-call-summary-works" title={worksTooltip}>
            {worksBadgeLabel}
          </span>
        )}
        {summary && !expanded && (
          <span className="dot-call-summary-preview">· {summary}</span>
        )}
        <time>{formatCallTime(message.createdAt)}</time>
        {hasDetails && (
          <ChevronRight size={13} className={classNames("dot-call-summary-chev", expanded && "rotated")} />
        )}
      </button>
      {expanded && hasDetails && (
        <div className="dot-call-summary-body">
          {summary && <p className="dot-call-summary-text">{summary}</p>}
          {launchedWorks.length > 0 && (
            <div className="dot-call-summary-task-list">
              {launchedWorks.map((w, idx) => (
                <span key={`${w.workRef}-${idx}`} className="dot-call-summary-task-item" title={`#${w.workRef}`}>
                  Задача · {w.title || "Запущена"}
                </span>
              ))}
            </div>
          )}
          {transcript.length > 0 && (
            <div className="dot-call-transcript-list">
              {transcript.map((item, i) => (
                <div key={`${item.role}-${i}`} className={classNames("dot-call-tr-row", item.role)}>
                  <span className="dot-call-tr-speaker">{item.role === "user" ? "Вы" : assistantLabel}</span>
                  <p>{item.text}</p>
                </div>
              ))}
            </div>
          )}
          <button
            type="button"
            className="dot-call-collapse-btn"
            onClick={() => setExpanded(false)}
          >
            Свернуть
          </button>
        </div>
      )}
    </div>
  );
}
