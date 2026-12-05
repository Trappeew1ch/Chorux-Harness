import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Loader2, Scissors } from "lucide-react";
import type { ContextInfo, UsageWindow } from "./types";
import { classNames, fmtCountdown, fmtTokens } from "./util";

export interface ContextBreakdown {
  tokens: number;
  window: number;
  percent: number;
  autoCompactAt: number;
  model: string;
  cachedTokens: number;
  cacheRate: number;
  compacted: boolean;
  sections: {
    systemPrompt: number;
    memoryAndRules: number;
    toolsAndMcp: number;
    userMessages: number;
    assistantAndThinking: number;
    toolOutputs: number;
    attachments: number;
  };
  largestToolOutputs: Array<{
    messageId: string;
    toolId: string;
    name: string;
    tokens: number;
    preview: string;
  }>;
}

export interface ContextMeterProps {
  context: ContextInfo;
  running: boolean;
  onCompact?: () => Promise<void> | void;
  onPruneOutputs?: () => Promise<void> | void;
  sessionId?: string;
  breakdown?: ContextBreakdown | null;
  usageWindow?: UsageWindow | null;
  accounts?: Array<{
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
  }>;
  onSwitchAccount?: (id: string) => void;
}

const XRAY_SEGMENTS: Array<{
  key: keyof ContextBreakdown["sections"];
  label: string;
  color: string;
}> = [
  { key: "systemPrompt", label: "System Prompt", color: "#7f8da3" },
  { key: "memoryAndRules", label: "Memory & Rules", color: "#a48be0" },
  { key: "toolsAndMcp", label: "Tools & MCP", color: "#5cb3be" },
  { key: "userMessages", label: "User Messages", color: "#7da9dc" },
  { key: "assistantAndThinking", label: "Assistant/Thinking", color: "#6fbf8f" },
  { key: "toolOutputs", label: "Tool Outputs", color: "#d4a36a" },
  { key: "attachments", label: "Attachments", color: "#d97c88" },
];

function fmtReset(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "";
  return `resets in ${fmtCountdown(ms)}`;
}

export function ContextMeter(props: ContextMeterProps) {
  const [open, setOpen] = useState(false);
  const [fetchedBreakdown, setFetchedBreakdown] = useState<ContextBreakdown | null>(null);
  const [loadingBreakdown, setLoadingBreakdown] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [actionNote, setActionNote] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  const breakdown = props.breakdown ?? fetchedBreakdown;
  const tokens = breakdown?.tokens ?? props.context.tokens;
  const limit = breakdown?.window ?? props.context.window;
  const percent = breakdown?.percent ?? props.context.percent;
  const autoCompactAt = breakdown?.autoCompactAt ?? props.context.autoCompactAt;
  const cachedTokens = breakdown?.cachedTokens ?? props.context.cachedTokens;
  const cacheRate = breakdown?.cacheRate ?? props.context.cacheRate;
  const modelName = breakdown?.model ?? props.context.model ?? "model";

  const fill = Math.min(1, tokens / Math.max(1, limit));
  const near = fill >= 0.9;
  const free = Math.max(0, limit - tokens);
  const autoAt = autoCompactAt ?? Math.round(limit * 0.9);
  const percentLabel = tokens > 0 && percent === 0 ? "<1" : String(percent);
  const five = props.usageWindow?.fiveHour;
  const week = props.usageWindow?.week;

  const loadBreakdown = useCallback(async (signal?: AbortSignal) => {
    if (props.breakdown || !props.sessionId) return;
    setLoadingBreakdown(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/context`, { signal });
      if (!res.ok) return;
      const data = (await res.json()) as ContextBreakdown;
      if (!signal?.aborted && data && typeof data === "object" && data.sections) {
        setFetchedBreakdown(data);
      }
    } catch {
      // Fall back quietly to summary ContextInfo if context breakdown endpoint is unavailable.
    } finally {
      if (!signal?.aborted) setLoadingBreakdown(false);
    }
  }, [props.breakdown, props.sessionId]);

  useEffect(() => {
    if (!open) return;
    setActionNote("");
    const abort = new AbortController();
    void loadBreakdown(abort.signal);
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
      abort.abort();
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open, loadBreakdown]);

  const segmentItems = useMemo(() => {
    if (!breakdown) return [];
    const sectionTotal = XRAY_SEGMENTS.reduce((sum, seg) => sum + Math.max(0, breakdown.sections[seg.key] ?? 0), 0);
    const denom = Math.max(1, limit, sectionTotal);
    return XRAY_SEGMENTS.map((seg) => {
      const value = Math.max(0, breakdown.sections[seg.key] ?? 0);
      const pctOfWindow = (value / denom) * 100;
      return { ...seg, value, pctOfWindow };
    });
  }, [breakdown, limit]);

  const topOutputs = useMemo(
    () => (breakdown?.largestToolOutputs ?? []).slice(0, 5),
    [breakdown],
  );

  async function handlePrune() {
    if (pruning || props.running) return;
    setPruning(true);
    setActionNote("");
    try {
      if (props.onPruneOutputs) {
        await props.onPruneOutputs();
        setActionNote("Pruned old outputs.");
      } else if (props.sessionId) {
        const res = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/prune`, {
          method: "POST",
          headers: { "content-type": "application/json" },
        });
        const text = await res.text();
        let data: { pruned?: number; savedChars?: number; savedTokens?: number; error?: string } = {};
        try { data = text ? JSON.parse(text) as typeof data : {}; } catch { /* ignore */ }
        if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
        const pruned = data.pruned ?? 0;
        const savedTok = data.savedTokens ?? (data.savedChars ? Math.ceil(data.savedChars / 4) : 0);
        setActionNote(
          pruned > 0
            ? `Pruned ${pruned} output${pruned === 1 ? "" : "s"}${savedTok > 0 ? ` (~${fmtTokens(savedTok)} tok freed)` : ""}`
            : "No large old tool outputs to prune.",
        );
      }
      await loadBreakdown();
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : String(err));
    } finally {
      setPruning(false);
    }
  }

  async function handleCompact() {
    if (compacting || props.running || tokens === 0 || !props.onCompact) return;
    setCompacting(true);
    try {
      setOpen(false);
      await props.onCompact();
    } finally {
      setCompacting(false);
    }
  }

  const canPrune = Boolean(props.onPruneOutputs || props.sessionId);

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
          <circle
            className="ctx-ring-fill"
            cx="10"
            cy="10"
            r="7.5"
            pathLength="1"
            strokeDasharray="1"
            strokeDashoffset={1 - fill}
            visibility={fill ? undefined : "hidden"}
          />
        </svg>
      </button>

      {open && (
        <div className="ctx-pop ctx-pop-wide" id={popoverId} role="region" aria-labelledby={`${popoverId}-heading`}>
          <div className="ctx-pop-head">
            <span id={`${popoverId}-heading`}>Context window</span>
            <span className="ctx-pop-model">{modelName}</span>
          </div>
          <div className={classNames("ctx-big", near && "near")}>
            <b>{percentLabel}%</b>
            <span>{fmtTokens(tokens)} tokens used · {fmtTokens(free)} free</span>
          </div>
          <p className="ctx-description">Context is the chat history and other input the model can use for its next reply.</p>

          {loadingBreakdown && !breakdown && (
            <div className="ctx-xray-loading" role="status">
              <Loader2 size={12} className="spin" /> Loading context breakdown…
            </div>
          )}

          {breakdown && (
            <div className="ctx-xray" aria-label="Context X-Ray breakdown">
              <div className="ctx-xray-head">
                <span>Context X-Ray</span>
                <span>{fmtTokens(tokens)} / {fmtTokens(limit)}</span>
              </div>
              <div className="ctx-xray-bar" role="img" aria-label="Token usage breakdown by category">
                {segmentItems.map((seg) =>
                  seg.value > 0 ? (
                    <div
                      key={seg.key}
                      className="ctx-xray-seg"
                      style={{
                        width: `${Math.max(1.5, seg.pctOfWindow)}%`,
                        backgroundColor: seg.color,
                      }}
                      title={`${seg.label}: ${fmtTokens(seg.value)} tokens`}
                    />
                  ) : null,
                )}
              </div>
              <div className="ctx-xray-legend">
                {segmentItems.map((seg) => (
                  <div key={seg.key} className="ctx-xray-legend-item">
                    <span className="ctx-xray-dot" style={{ backgroundColor: seg.color }} aria-hidden="true" />
                    <span className="ctx-xray-label">{seg.label}</span>
                    <b>{fmtTokens(seg.value)}</b>
                  </div>
                ))}
              </div>

              <div className="ctx-outputs">
                <div className="ctx-outputs-head">
                  <span>Top tool outputs</span>
                  <span>{topOutputs.length ? `Top ${topOutputs.length}` : "None"}</span>
                </div>
                {topOutputs.length > 0 ? (
                  <div className="ctx-outputs-list">
                    {topOutputs.map((out) => (
                      <div key={`${out.messageId}:${out.toolId}`} className="ctx-output-row" title={out.preview}>
                        <div className="ctx-output-meta">
                          <b>{out.name}</b>
                          <span>{fmtTokens(out.tokens)} tok</span>
                        </div>
                        <div className="ctx-output-preview">{out.preview}</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="ctx-outputs-empty">No large tool outputs in context.</p>
                )}
              </div>
            </div>
          )}

          <div className="ctx-grid">
            <div><span>Window</span><b>{limit.toLocaleString()}</b></div>
            <div><span>Auto-compact at</span><b>{autoAt.toLocaleString()}</b></div>
            <div><span>Cached</span><b>{fmtTokens(cachedTokens)}</b></div>
            <div><span>Cache rate</span><b>{cacheRate}%</b></div>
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

          {(props.accounts?.length ?? 0) >= 1 && (
            <div className="ctx-accounts">
              <span>{props.accounts!.length > 1 ? "Accounts" : "Provider Quota"}</span>
              <div className="ctx-account-list">
                {props.accounts!.map((a) => {
                  const canSwitch = (props.accounts?.length ?? 0) > 1 && Boolean(props.onSwitchAccount);
                  const limitLabel = a.limitRequests ? ` / ${a.limitRequests} req` : "";
                  const resetLabel = a.resetInMs
                    ? `cooldown ${fmtCountdown(a.resetInMs)}`
                    : a.dailyResetInMs
                      ? `resets in ${fmtCountdown(a.dailyResetInMs)}`
                      : "";
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className={classNames("ctx-account", a.default && "active")}
                      disabled={!canSwitch && a.default}
                      title={`${a.label} · ${a.model}${a.default ? " — active" : canSwitch ? " — switch new sessions to this account" : ""}${resetLabel ? ` · ${resetLabel}` : ""}`}
                      onClick={() => { if (canSwitch && !a.default) props.onSwitchAccount!(a.id); }}
                    >
                      {a.label}
                      <small>
                        {fmtTokens(a.todayTokens ?? 0)} tok · {a.todayRequests ?? 0}{limitLabel} req today
                        {resetLabel ? ` · ${resetLabel}` : ""}
                      </small>
                    </button>
                  );
                })}
              </div>
              {props.accounts!.some((a) => a.isGoogle && a.usageUrl) && (
                <div className="ctx-account-quota-foot">
                  <span>Daily free-tier quota resets at 00:00 PT (local count + live 429 cooldown)</span>
                  <a
                    href={props.accounts!.find((a) => a.isGoogle && a.usageUrl)!.usageUrl}
                    target="_blank"
                    rel="noreferrer"
                  >AI Studio usage ↗</a>
                </div>
              )}
            </div>
          )}

          <p className="ctx-note">
            At {Math.round((autoAt / Math.max(1, limit)) * 100)}% (~{fmtTokens(autoAt)} tokens), Chorux automatically summarizes older messages to free up space and keep the conversation going.
          </p>

          {actionNote && <p className="ctx-action-note" role="status">{actionNote}</p>}

          <div className="ctx-actions">
            {canPrune && (
              <button
                type="button"
                className="ctx-prune"
                disabled={props.running || pruning || tokens === 0}
                onClick={() => void handlePrune()}
              >
                <Scissors size={12} /> {pruning ? "Pruning…" : "Prune old outputs"}
              </button>
            )}
            <button
              type="button"
              className="ctx-compact"
              disabled={props.running || compacting || tokens === 0 || !props.onCompact}
              onClick={() => void handleCompact()}
            >
              {props.running ? "Stop the run before compacting" : compacting ? "Compacting…" : "Compact context"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
