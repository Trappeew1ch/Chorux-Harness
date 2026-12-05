import { CHATGPT_USAGE_URL, REASONING_LABELS } from "./ChatGptConnection";
import { CustomSelect } from "./CustomSelect";
import type { ChatGptReasoning, ModelConnection } from "./types";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, RotateCcw, Search } from "lucide-react";
import type { Effort } from "./types";
import { classNames, fmtTokens } from "./util";

const LEVELS: Array<{ value: Effort; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "standard", label: "Standard" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Ultra" },
  { value: "ultracode", label: "Ultracode" },
];

interface Props {
  sessionId?: string;
  model?: string;
  models: string[];
  modelContexts?: Record<string, number>;
  effort: Effort;
  providerLabel?: string;
  maxWorkers?: number;
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: Effort) => void;
  onRefreshModels?: () => Promise<void> | void;
  connections?: ModelConnection[];
  connectionId?: string;
  onChangeConnection: (id: string) => void;
  isChatGpt?: boolean;
  modelReasoning?: { levels: ChatGptReasoning[]; selected?: ChatGptReasoning };
  onModelReasoning: (level: ChatGptReasoning | null) => void;
  openSelectorSignal?: number;
}

export function ReasoningControl(props: Props) {
  const [open, setOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [confirmUltra, setConfirmUltra] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pointsRef = useRef<HTMLDivElement>(null);
  const pointerId = useRef<number | null>(null);

  useEffect(() => {
    if (!props.openSelectorSignal) return;
    setOpen(true);
    setModelOpen(true);
    setQuery("");
    triggerRef.current?.scrollIntoView({ block: "nearest" });
  }, [props.openSelectorSignal]);

  const reasoning = props.modelReasoning;
  const ultracode = props.effort === "ultracode";
  const ultracodeLevel = { value: "ultracode", label: "Ultracode", select: () => requestEffort("ultracode") };
  const levels = reasoning
    ? [
      { value: "auto", label: "Auto", select: () => props.onModelReasoning(null) },
      ...reasoning.levels.map((level) => ({
        value: level, label: REASONING_LABELS[level], select: () => props.onModelReasoning(level),
      })),
      ultracodeLevel,
    ]
    : LEVELS.map((level) => ({ ...level, select: () => requestEffort(level.value) }));
  const index = ultracode ? levels.length - 1 : reasoning
    ? (reasoning.selected === undefined ? 0 : reasoning.levels.indexOf(reasoning.selected) + 1)
    : Math.max(0, LEVELS.findIndex((level) => level.value === props.effort));
  const shownIndex = Math.min(dragIndex ?? index, levels.length - 1);
  const effortLabel = levels[shownIndex].label;
  const showUltracode = levels[shownIndex].value === "ultracode";
  const progress = `${(shownIndex / Math.max(1, levels.length - 1)) * 100}%`;
  const fillWidth = shownIndex === levels.length - 1 ? "calc(100% + var(--reasoning-rail-inset))" : progress;
  const catalog = props.connections?.find((entry) => entry.id === props.connectionId)?.catalog;
  const modelLabel = (id?: string) => catalog?.find((entry) => entry.id === id)?.label ?? id;
  const allModels = useMemo(() => {
    const list = [...props.models];
    if (props.model && !list.includes(props.model)) list.unshift(props.model);
    return list;
  }, [props.models, props.model]);
  const filtered = allModels.filter((m) => !query || `${m} ${modelLabel(m)}`.toLowerCase().includes(query.toLowerCase()));

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("[data-custom-select-menu]")) return;
      if (!rootRef.current?.contains(target)) {
        setOpen(false); setModelOpen(false);
      }
    };
    const closeOnCompose = (event: FocusEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(".composer textarea") && !rootRef.current?.contains(target)) {
        setOpen(false); setModelOpen(false);
      }
    };
    const timer = setTimeout(() => document.addEventListener("mousedown", close), 0);
    document.addEventListener("focusin", closeOnCompose);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", close);
      document.removeEventListener("focusin", closeOnCompose);
    };
  }, [open]);

  function closePicker() {
    setModelOpen(false);
    setQuery("");
  }

  function selectLevel(next: number) {
    if (next !== index) levels[next]?.select();
  }

  function ultraConfirmed(): boolean {
    try { return localStorage.getItem("chorux:ultra-consent-v1") === "1"; } catch { return false; }
  }

  function requestEffort(next: Effort) {
    if (next === props.effort) return;
    if (next === "ultracode" && !ultraConfirmed()) { setConfirmUltra(true); return; }
    if (next === "ultracode") {
      setOpen(false);
      closePicker();
    }
    props.onChangeEffort(next);
  }

  function indexFromClientX(clientX: number): number {
    const rect = pointsRef.current?.getBoundingClientRect();
    if (!rect?.width) return index;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(ratio * (levels.length - 1));
  }

  function contextLabel(model: string): string | undefined {
    const window = props.modelContexts?.[model];
    return window ? fmtTokens(window) : undefined;
  }

  return (
    <div className="reasoning-wrap" ref={rootRef} onKeyDown={(event) => {
      if (event.key !== "Escape" || !open || confirmUltra) return;
      event.preventDefault();
      if (modelOpen) closePicker();
      else {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }}>
      <button
        className={classNames("reasoning-trigger", open && "active", ultracode && "ultracode")}
        ref={triggerRef}
        aria-expanded={open}
        onClick={() => { setOpen((value) => !value); closePicker(); }}
        title="Model and reasoning"
      >
        <span className="reasoning-trigger-model">{modelLabel(props.model) || "Model"}</span>
        <span className="reasoning-trigger-effort">{levels[index].label}</span>
        <ChevronDown size={11} />
      </button>

      {open && (
        <div className={classNames("reasoning-card", showUltracode && "ultracode")}>
          <div className="reasoning-head">
            <span className="reasoning-title">{effortLabel}</span>
            <button
              className="reasoning-reset" type="button" title="Reset to Auto" aria-label="Reset reasoning to Auto"
              disabled={index === 0} onClick={() => selectLevel(0)}
            ><RotateCcw size={14} /></button>
          </div>

          <button
            className="reasoning-model-row" aria-expanded={modelOpen}
            onClick={() => { if (modelOpen) closePicker(); else setModelOpen(true); }}
          >
            <span>{modelLabel(props.model) || "Choose model"}</span>
            <ChevronRight size={13} className={classNames("model-chev", modelOpen && "open")} />
          </button>

          {levels.length > 1 && (
            <div
              className={classNames("reasoning-slider", dragIndex !== null && "dragging")}
              role="slider"
              aria-label="Reasoning level"
              aria-valuemin={0}
              aria-valuemax={levels.length - 1}
              aria-valuenow={shownIndex}
              aria-valuetext={effortLabel}
              tabIndex={0}
              onKeyDown={(event) => {
                const last = levels.length - 1;
                const next = {
                  ArrowLeft: Math.max(0, index - 1), ArrowDown: Math.max(0, index - 1),
                  ArrowRight: Math.min(last, index + 1), ArrowUp: Math.min(last, index + 1),
                  Home: 0, End: last,
                }[event.key];
                if (next === undefined) return;
                event.preventDefault();
                selectLevel(next);
              }}
              onPointerDown={(event) => {
                if (event.button !== 0 || pointerId.current !== null) return;
                pointerId.current = event.pointerId;
                event.currentTarget.setPointerCapture(event.pointerId);
                setDragIndex(indexFromClientX(event.clientX));
              }}
              onPointerMove={(event) => {
                if (event.pointerId === pointerId.current) setDragIndex(indexFromClientX(event.clientX));
              }}
              onPointerUp={(event) => {
                if (event.pointerId !== pointerId.current) return;
                const next = indexFromClientX(event.clientX);
                pointerId.current = null;
                setDragIndex(null);
                selectLevel(next);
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
                  {levels.map((level, position) => (
                    <span
                      key={level.value} className={classNames("reasoning-notch", position < shownIndex && "filled", position === shownIndex && "selected")}
                      style={{ left: `${(position / (levels.length - 1)) * 100}%` }}
                    />
                  ))}
                  <span className="reasoning-thumb" style={{ left: progress }} />
                </div>
              </div>
            </div>
          )}

          {modelOpen && (
            <div className="model-picker">
              {props.connections && props.connections.length > 1 && (
                <div className="reasoning-connection">
                  <span>Connection</span>
                  <CustomSelect
                    size="sm"
                    ariaLabel="Connection"
                    value={props.connectionId ?? ""}
                    placeholder="Choose connection"
                    options={props.connections.map((entry) => ({ value: entry.id, label: entry.label }))}
                    onChange={(nextId) => {
                      props.onChangeConnection(nextId);
                      setQuery("");
                    }}
                  />
                </div>
              )}
              <div className="model-search">
                <Search size={12} />
                <input aria-label="Search models" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search models" autoFocus />
                {props.onRefreshModels && (
                  <button
                    className="model-refresh"
                    type="button"
                    disabled={refreshing}
                    onClick={() => {
                      if (refreshing || !props.onRefreshModels) return;
                      setRefreshing(true);
                      void Promise.resolve(props.onRefreshModels()).finally(() => setRefreshing(false));
                    }}
                    title="Refresh model list"
                  >{refreshing ? "Refreshing…" : "Refresh"}</button>
                )}
              </div>
              <div className="model-list">
                {filtered.map((model) => (
                  <button
                    key={model}
                    className={classNames("model-item", model === props.model && "active")}
                    onClick={() => { props.onChangeModel(model); closePicker(); }}
                  >
                    <span>{modelLabel(model)}</span>
                    {contextLabel(model) && <em className="model-window">{contextLabel(model)}</em>}
                    {model === props.model && <Check size={12} />}
                  </button>
                ))}
                {!filtered.length && <div className="model-empty">No models found.</div>}
              </div>
              {props.isChatGpt && (
                <div className="chatgpt-model-meta">
                  <span>Using ChatGPT plan</span>
                  <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">Manage usage</a>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {confirmUltra && createPortal(
        <div className="ultra-modal-backdrop" onMouseDown={() => setConfirmUltra(false)}>
          <div className="ultra-modal" role="dialog" aria-modal="true" aria-labelledby="ultracode-confirm-title"
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              setConfirmUltra(false);
              triggerRef.current?.focus();
            }}>
            <div className="ultra-modal-glow" />
            <div className="ultra-modal-eyebrow">Ultracode</div>
            <h3 id="ultracode-confirm-title">Enable Ultracode for this task?</h3>
            <p>Focused tasks stay with one agent. Larger tasks can use a small team and independent review. This applies to your next message.</p>
            <div className="ultra-modal-actions">
              <button className="ghost" autoFocus onClick={() => { setConfirmUltra(false); triggerRef.current?.focus(); }}>Not now</button>
              <button
                className="ultra-modal-enable"
                onClick={() => {
                  try { localStorage.setItem("chorux:ultra-consent-v1", "1"); } catch { /* private mode */ }
                  setConfirmUltra(false);
                  setOpen(false);
                  closePicker();
                  props.onChangeEffort("ultracode");
                  triggerRef.current?.focus();
                }}
              >
                Enable Ultracode
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
