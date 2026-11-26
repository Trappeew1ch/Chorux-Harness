import { useEffect, useId, useRef, useState } from "react";
import type { ContextInfo, UsageWindow } from "./types";
import { classNames, fmtCountdown, fmtDuration, fmtTokens } from "./util";

function fmtReset(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "";
  return `resets in ${fmtCountdown(ms)}`;
}

export function ContextMeter(props: {
  context: ContextInfo;
  running: boolean;
  onCompact: () => void;
  usageWindow?: UsageWindow | null;
  accounts?: Array<{ id: string; label: string; model: string; default: boolean; todayTokens?: number; todayCostUsd?: number; resetInMs?: number | null }>;
  onSwitchAccount?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const { tokens, window: limit, percent, autoCompactAt } = props.context;
  const fill = Math.min(1, tokens / Math.max(1, limit));
  const near = fill >= 0.9;
  const free = Math.max(0, limit - tokens);
  const autoAt = autoCompactAt ?? Math.round(limit * 0.9);
  const percentLabel = tokens > 0 && percent === 0 ? "<1" : String(percent);
  const five = props.usageWindow?.fiveHour;
  const week = props.usageWindow?.week;

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const esc = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (rootRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
      setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <div className="context-meter" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={classNames("ctx-summary", near && "near")}
        onClick={() => setOpen((v) => !v)}
        aria-label={`Context window, ${percentLabel}% used`}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={`Context window · ${percentLabel}% used`}
      >
        <svg width="19" height="19" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="7.5" />
          <circle className="ctx-ring-fill" cx="10" cy="10" r="7.5" pathLength="1"
            strokeDasharray="1" strokeDashoffset={1 - fill} visibility={fill ? undefined : "hidden"} />
        </svg>
      </button>

      {open && (
        <div className="ctx-pop" id={popoverId} role="region" aria-labelledby={`${popoverId}-heading`}>
          <div className="ctx-pop-head">
            <span id={`${popoverId}-heading`}>Context window</span>
            <span className="ctx-pop-model">{props.context.model ?? "model"}</span>
          </div>
          <div className={classNames("ctx-big", near && "near")}>
            <b>{percentLabel}%</b>
            <span>{fmtTokens(tokens)} tokens used · {fmtTokens(free)} free</span>
          </div>
          <p className="ctx-description">Context is the chat history and other input the model can use for its next reply.</p>
          <div className="ctx-grid">
            <div><span>Window</span><b>{limit.toLocaleString()}</b></div>
            <div><span>Auto-compact at</span><b>{autoAt.toLocaleString()}</b></div>
            <div><span>Cached</span><b>{fmtTokens(props.context.cachedTokens)}</b></div>
            <div><span>Cache rate</span><b>{props.context.cacheRate}%</b></div>
          </div>
          {props.usageWindow && (props.usageWindow.fiveHour.limit || props.usageWindow.week.limit) && (
            <div className="ctx-grid">
              <div><span>5h plan</span><b>{five?.limit ? `${fmtTokens(five.tokens)} / ${fmtTokens(five.limit)}` : "—"}</b></div>
              <div><span>5h cost</span><b>${(five?.costUsd ?? 0).toFixed(3)}</b></div>
              <div><span>5h reset</span><b>{fmtReset(five?.resetInMs) || "—"}</b></div>
              <div><span>Week plan</span><b>{week?.limit ? `${fmtTokens(week.tokens)} / ${fmtTokens(week.limit)}` : "—"}</b></div>
              <div><span>Week cost</span><b>${(week?.costUsd ?? 0).toFixed(3)}</b></div>
              <div><span>Week reset</span><b>{fmtReset(week?.resetInMs) || "—"}</b></div>
            </div>
          )}
          {(props.accounts?.length ?? 0) > 1 && props.onSwitchAccount && (
            <div className="ctx-accounts">
              <span>Account</span>
              <div className="ctx-account-list">
                {props.accounts!.map((a) => (
                  <button
                    key={a.id}
                    className={classNames("ctx-account", a.default && "active")}
                    title={`${a.label} · ${a.model}${a.default ? " — active" : " — switch new sessions to this account"}${a.resetInMs ? ` · ${fmtReset(a.resetInMs)}` : ""}`}
                    onClick={() => { if (!a.default) props.onSwitchAccount!(a.id); }}
                  >
                    {a.label}
                    <small>{fmtTokens(a.todayTokens ?? 0)} today{a.resetInMs ? ` · ${fmtCountdown(a.resetInMs)}` : ""}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="ctx-note">
            At {Math.round((autoAt / Math.max(1, limit)) * 100)}% (~{fmtTokens(autoAt)} tokens), Chorux automatically summarizes older messages to free up space and keep the conversation going.
          </p>
          <button className="ctx-compact" disabled={props.running || tokens === 0} onClick={() => { setOpen(false); props.onCompact(); }}>
            {props.running ? "Stop the run before compacting" : "Compact context"}
          </button>
        </div>
      )}
    </div>
  );
}
