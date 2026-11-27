import { useState } from "react";
import { Check, ChevronDown, ChevronRight, ListChecks } from "lucide-react";

export interface PlanStepItem {
  title?: string;
  content?: string;
  status?: "pending" | "in_progress" | "done" | "completed" | "skipped" | "failed";
}

interface Props {
  title?: string;
  steps?: PlanStepItem[];
  approved?: boolean;
  onApprovePlan?: () => void;
}

export function PlanProgressBar({ title, steps, approved, onApprovePlan }: Props) {
  const [expanded, setExpanded] = useState(false);
  if (!steps || !steps.length) return null;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "completed" || s.status === "skipped").length;
  const active = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending");
  const pct = Math.round((doneCount / steps.length) * 100);

  return (
    <div className="plan-sticky-bar">
      <div className="plan-sticky-head">
        <button
          type="button"
          className="plan-sticky-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <ListChecks size={13} />
          <span className="plan-sticky-title">{title || "Plan"}</span>
          <span className="plan-sticky-count">{doneCount}/{steps.length}</span>
          {active && (
            <span className="plan-sticky-current">
              {active.title ?? active.content}
            </span>
          )}
        </button>
        {!approved && onApprovePlan && (
          <button type="button" className="primary-mini" onClick={onApprovePlan}>
            <Check size={12} />
            <span>Approve plan</span>
          </button>
        )}
      </div>
      <div className="plan-sticky-track" aria-hidden="true">
        <div className="plan-sticky-fill" style={{ width: `${pct}%` }} />
      </div>
      {expanded && (
        <div className="plan-sticky-list">
          {steps.map((s, idx) => {
            const done = s.status === "done" || s.status === "completed";
            const running = s.status === "in_progress";
            return (
              <div key={idx} className={`plan-sticky-item ${done ? "is-done" : running ? "is-active" : ""}`}>
                <span className="plan-step-dot" />
                <span>{s.title ?? s.content}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
