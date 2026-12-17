import { Check, Circle, CircleAlert, Clock3, Image as ImageIcon, ListChecks, RotateCcw } from "lucide-react";
import { evidenceFreshness, type WorkEvidence, type WorkRun } from "../../../packages/core/src/work";
import { fmtTokens } from "./util";

const stateLabel: Record<WorkRun["state"], string> = {
  running: "In progress",
  interrupted: "Interrupted",
  needs_attention: "Needs attention",
  blocked: "Blocked",
  verified: "Verified",
  stopped: "Stopped",
  done: "Complete",
};

const outcomeLabel: Record<WorkEvidence["status"], string> = {
  passed: "Passed", failed: "Failed", captured: "Captured", blocked: "Blocked", flaky: "Flaky",
};

const reasonLabel: Record<NonNullable<NonNullable<WorkEvidence["check"]>["reason"]>, string> = {
  timeout: "Timed out", runner_unavailable: "Runner unavailable", interrupted: "Interrupted",
  workspace_changed: "Files changed during the check", scope_unavailable: "Snapshot unavailable", denied: "Run unavailable",
};

export function WorkProgress({ work, running, onResume, onEvidence, evidenceExpanded, compact }: {
  work: WorkRun;
  running: boolean;
  onResume: () => void;
  onEvidence: (entry: WorkEvidence) => void;
  evidenceExpanded?: boolean;
  compact?: boolean;
}) {
  const done = work.steps.filter((step) => step.status === "completed").length;
  const entries = work.evidence.map((entry) => ({ entry, freshness: evidenceFreshness(entry, work) })).reverse();
  const current = entries.filter(({ freshness }) => freshness === "current");
  const passed = current.filter(({ entry }) => entry.status === "passed").length;
  const stale = entries.filter(({ freshness }) => freshness === "stale").length;
  const unbound = entries.filter(({ freshness }) => freshness === "unbound").length;
  const issues = current.filter(({ entry }) => ["failed", "blocked", "flaky"].includes(entry.status)).length;
  const canResume = !running && ["interrupted", "needs_attention", "blocked", "stopped"].includes(work.state);
  if (!work.steps.length && !work.evidence.length && !canResume) return null;
  const ru = /[а-яё]/i.test(work.objective);
  const detail = ru && work.detail ? ({
    "Project changes still need a passing check.": "Изменения ещё не прошли проверку.",
    "Review the recorded check results.": "Есть замечания по результатам проверки.",
    "The plan has unfinished steps.": "В плане остались незавершённые шаги.",
    "The run reached its step limit.": "Достигнут лимит шагов.",
  } as Record<string, string>)[work.detail] ?? work.detail : work.detail;
  // Compact view never renders evidence, so with no steps there is nothing to put in a card:
  // show either nothing or a single quiet inline "Resume work" row.
  if (compact && !work.steps.length && !canResume) return null;
  if (!work.steps.length && canResume && (compact || !work.evidence.length)) {
    return (
      <div className="work-resume-inline" role="status" aria-label="Interrupted work">
        <span className="work-resume-state">{work.state === "blocked" && detail ? detail : stateLabel[work.state]}</span>
        <button type="button" className="work-resume-btn" onClick={onResume}>
          <RotateCcw size={12} /> {ru ? "Продолжить" : "Resume work"}
        </button>
      </div>
    );
  }
  return (
    <section className={compact ? "work-progress work-progress-compact" : "work-progress"} aria-label="Work plan">
      {!compact && (
        <header>
          <ListChecks size={15} aria-hidden="true" />
          <b>{work.steps.length ? "Plan" : "Work progress"}</b>
          {work.steps.length > 0 && <span>{done}/{work.steps.length} done</span>}
          <small className={work.state}>{stateLabel[work.state]}</small>
        </header>
      )}
      {work.steps.length > 0 && (
        <ol>
          {work.steps.map((step) => (
            <li key={step.id} className={step.status}>
              {step.status === "completed" ? <span className="work-step-done"><Check size={11} /></span>
                : step.status === "blocked" ? <CircleAlert size={14} />
                : step.status === "in_progress" ? <span className="work-active-grid" aria-hidden="true"><i /><i /><i /><i /></span>
                : <Circle size={13} />}
              <div>
                <span>{step.title}</span>
                {!compact && (step.note || step.criterion) && <small>{step.note || step.criterion}</small>}
              </div>
            </li>
          ))}
        </ol>
      )}
      {!compact && work.evidence.length > 0 && (
        <details className="work-evidence" open={evidenceExpanded}>
          <summary>
            {[
              passed ? `${passed} passed` : "",
              issues ? `${issues} ${issues === 1 ? "check needs" : "checks need"} attention` : "",
              stale ? `${stale} stale` : "",
              unbound ? `${unbound} saved` : "",
              current.some(({ entry }) => entry.status === "captured") ? "Artifacts" : "",
            ].filter(Boolean).join(" · ") || "Checks"}
          </summary>
          <ul>
            {entries.map(({ entry, freshness }) => {
              const status = freshness === "stale" ? "Stale" : freshness === "unbound" ? "Saved result"
                : entry.existedBeforeEdit ? "Also failed before edits" : outcomeLabel[entry.status];
              const reason = entry.check?.reason ? reasonLabel[entry.check.reason] : undefined;
              const basis = entry.check?.basis;
              const title = [reason, basis?.digest && `Snapshot ${basis.digest.slice(0, 12)}`,
                entry.check?.cwd && `Folder ${entry.check.cwd}`].filter(Boolean).join("\n");
              return <li key={entry.id + ":" + (entry.toolCallId ?? entry.at) + ":" + entry.revision} title={title}>
                <span className={freshness === "current" ? entry.status : freshness}>
                  {freshness !== "current" ? <Clock3 size={13} /> : entry.status === "passed" ? <Check size={13} />
                    : entry.status === "captured" ? <ImageIcon size={13} /> : <CircleAlert size={13} />}
                </span>
                <span>{entry.label}</span>
                <small>{status}{freshness === "current" && reason ? ` · ${reason}` : ""}</small>
                {entry.messageId && entry.toolCallId && <button onClick={() => onEvidence(entry)}>Output</button>}
              </li>;
            })}
          </ul>
        </details>
      )}
      {(canResume || (!compact && (work.detail || work.tokens))) && (
        <footer>
          {!compact && work.detail && <span>{work.detail}</span>}
          {!compact && !!work.tokens && <small>{fmtTokens(work.tokens)} tokens{work.costUsd ? ` · $${work.costUsd.toFixed(3)}` : ""}</small>}
          {canResume && <button className="ghost-mini" onClick={onResume}><RotateCcw size={13} /> Resume work</button>}
        </footer>
      )}
    </section>
  );
}
