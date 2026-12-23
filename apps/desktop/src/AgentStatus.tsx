import { useEffect, useState } from "react";
import { ChevronDown, Diff, Route } from "lucide-react";
import type { LiveRunUsage, LiveTool, ModelRouteUse, RunProgress, RunSummary, SessionUsage, WorkRun } from "./types";
import { failureLabel } from "./failures";
import { fmtCostUsd, fmtDuration, fmtTokens, toolVerb } from "./util";

const phases: Record<RunProgress["phase"], string> = {
  preparing: "Preparing context",
  provider: "Waiting for the model",
  thinking: "Reasoning",
  responding: "Writing a response",
  retrying: "Retrying the provider",
  waiting: "Waiting (0 tokens)",
  tools: "Running tools",
  checkpoint: "Saving a checkpoint",
};

/**
 * Shared clickable live token & spend telemetry pill with expandable breakdown.
 * Shows current-run tokens/cost first and reveals in/cached/out + thread totals on click.
 */
export function LiveUsageBadge({ liveUsage, sessionUsage, compact = false, variant = "pill" }: {
  liveUsage?: LiveRunUsage | null;
  sessionUsage?: SessionUsage | null;
  compact?: boolean;
  variant?: "pill" | "ghost";
}) {
  const [open, setOpen] = useState(false);
  const run = liveUsage?.run;
  const session = liveUsage?.session ?? (sessionUsage
    ? {
        tokensIn: sessionUsage.tokensIn,
        tokensOut: sessionUsage.tokensOut,
        cachedTokens: sessionUsage.cachedTokens,
        totalTokens: sessionUsage.tokensIn + sessionUsage.tokensOut,
        costUsd: sessionUsage.costUsd,
      }
    : undefined);

  const runTokens = run?.totalTokens ?? 0;
  const sessionTokens = session?.totalTokens ?? 0;
  if (!runTokens && !sessionTokens) return null;

  const activeTokens = runTokens > 0 ? runTokens : sessionTokens;
  const activeCost = runTokens > 0
    ? fmtCostUsd(run?.costUsd, run?.pricing)
    : fmtCostUsd(session?.costUsd, session?.costUsd ? "estimated" : "unavailable");
  const isGhost = variant === "ghost";
  const prefix = isGhost ? "" : runTokens > 0 ? (compact ? "" : "Run ") : (compact ? "" : "Total ");
  const cacheRate = (run?.tokensIn ?? session?.tokensIn ?? 0) > 0
    ? Math.min(100, Math.round(((run?.cachedTokens ?? session?.cachedTokens ?? 0) / Math.max(1, run?.tokensIn ?? session?.tokensIn ?? 1)) * 100))
    : 0;

  return (
    <div className={classJoin("live-usage-wrap", isGhost && "ghost", open && "open")}>
      <button
        type="button"
        className={classJoin("live-usage-pill", isGhost && "ghost")}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={runTokens > 0
          ? `This run: ${run!.tokensIn.toLocaleString()} in (${run!.cachedTokens.toLocaleString()} cached) · ${run!.tokensOut.toLocaleString()} out · ${activeCost} | Thread total: ${sessionTokens.toLocaleString()} tokens`
          : `Thread total: ${(session?.tokensIn ?? 0).toLocaleString()} in (${(session?.cachedTokens ?? 0).toLocaleString()} cached) · ${(session?.tokensOut ?? 0).toLocaleString()} out · ${activeCost}`}
      >
        <span>{isGhost ? `${fmtTokens(activeTokens)} · ${activeCost}` : `${prefix}${fmtTokens(activeTokens)} tok · ${activeCost}`}</span>
        {!isGhost && !compact && sessionTokens > runTokens && runTokens > 0 && (
          <small>· Σ {fmtTokens(sessionTokens)}</small>
        )}
        <ChevronDown size={11} className={classJoin("live-usage-chev", open && "open")} />
      </button>
      {open && (
        <div className="live-usage-popover" role="region" aria-label="Token and cost breakdown">
          {liveUsage?.model && (
            <div className="live-usage-head">
              <b>{liveUsage.model}</b>
              {run && <span>{run.turns} LLM {run.turns === 1 ? "call" : "calls"}</span>}
            </div>
          )}
          {run && run.totalTokens > 0 && (
            <div className="live-usage-section">
              <div className="live-usage-row">
                <span>This run</span>
                <b>{fmtTokens(run.totalTokens)} tok · {fmtCostUsd(run.costUsd, run.pricing)}</b>
              </div>
              <div className="live-usage-sub">
                <span>In {fmtTokens(run.tokensIn)}</span>
                <span>Cached {fmtTokens(run.cachedTokens)}{cacheRate > 0 ? ` (${cacheRate}%)` : ""}</span>
                <span>Out {fmtTokens(run.tokensOut)}</span>
              </div>
            </div>
          )}
          {liveUsage?.lastTurn && (
            <div className="live-usage-section">
              <div className="live-usage-row">
                <span>Last LLM call</span>
                <b>+{fmtTokens(liveUsage.lastTurn.tokensIn + liveUsage.lastTurn.tokensOut)} tok</b>
              </div>
              <div className="live-usage-sub">
                <span>In {fmtTokens(liveUsage.lastTurn.tokensIn)}</span>
                <span>Out {fmtTokens(liveUsage.lastTurn.tokensOut)}</span>
                <span>{fmtCostUsd(liveUsage.lastTurn.costUsd, run?.pricing)}</span>
              </div>
            </div>
          )}
          {session && session.totalTokens > 0 && (
            <div className="live-usage-section">
              <div className="live-usage-row">
                <span>Session total</span>
                <b>{fmtTokens(session.totalTokens)} tok · {fmtCostUsd(session.costUsd, session.costUsd > 0 ? "estimated" : run?.pricing)}</b>
              </div>
              <div className="live-usage-sub">
                <span>In {fmtTokens(session.tokensIn)}</span>
                <span>Cached {fmtTokens(session.cachedTokens)}</span>
                <span>Out {fmtTokens(session.tokensOut)}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function classJoin(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function AgentStatus({ progress, tools, waiting, swarm, liveUsage, sessionUsage, inline = false }: {
  progress: RunProgress | null;
  tools: LiveTool[];
  waiting: boolean;
  swarm: boolean;
  liveUsage?: LiveRunUsage | null;
  sessionUsage?: SessionUsage | null;
  inline?: boolean;
}) {
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const tool = tools.find((item) => !item.endedAt);
  const idleWait = progress?.phase === "waiting";
  const baseLabel = waiting ? "Needs your input"
    : swarm ? "Agents are working"
    : idleWait ? (progress?.detail || phases.waiting)
    : progress && progress.phase !== "tools" ? phases[progress.phase]
    : tool ? toolVerb(tool.name, true) : "Working";
  if (inline) {
    return (
      <span
        className={`chat-head-run-pill${waiting ? " attention" : ""}${idleWait ? " idle-wait" : ""}`}
        title={baseLabel}
      >
        <span className="agent-status-dot" aria-hidden="true" />
        <span role="status" className="agent-status-label">{baseLabel}</span>
        {progress && <time>{fmtDuration(Math.max(0, clock - progress.since))}</time>}
      </span>
    );
  }
  return (
    <div className={`agent-status${waiting ? " attention" : ""}${idleWait ? " idle-wait" : ""}`}>
      <span className="agent-status-dot" />
      <span role="status" className="agent-status-label">{baseLabel}</span>
      {progress && <time>{fmtDuration(Math.max(0, clock - progress.since))}</time>}
      <div className="agent-status-usage">
        <LiveUsageBadge liveUsage={liveUsage} sessionUsage={sessionUsage} />
      </div>
    </div>
  );
}

export type RunSection = "plan" | "checks" | "models";

export function RunResult({ result, workState, hasEvidence, openDiff, action, inspect, available, checksExpanded }: {
  result: RunSummary;
  workState?: WorkRun["state"];
  hasEvidence?: boolean;
  openDiff: () => void;
  action?: { label: string; run: () => void };
  inspect?: (section: RunSection) => void;
  available?: RunSection[];
  checksExpanded?: boolean;
}) {
  const passed = result.checks.filter((check) => check.passed).length;
  const failed = result.checks.length - passed;
  const completedLabel = workState === "verified" ? "Verified" : workState === "blocked" ? "Blocked"
    : workState === "needs_attention" || failed ? "Needs attention" : "Finished";
  const label = result.failure ? failureLabel(result.failure)
    : { done: completedLabel, error: "Run failed", aborted: "Stopped", max_turns: "Step limit reached" }[result.reason];
  return (
    <div className="run-result">
      <span>{label} · {fmtDuration(result.durationMs)}</span>
      {result.recipe && <span title={result.recipe.owner}>{result.recipe.id} · v{result.recipe.version}</span>}
      {action && <button className="ghost-mini" onClick={action.run}>{action.label}</button>}
      {inspect && available?.map((section) => (
        <button key={section} className="ghost-mini" onClick={() => inspect(section)}>
          {{ plan: "Plan", checks: "Checks", models: "Model routes" }[section]}
        </button>
      ))}
      {result.usage && <span title={[
        result.usage.tokensIn !== undefined ? `In ${fmtTokens(result.usage.tokensIn)}` : null,
        result.usage.cachedTokens ? `Cached ${fmtTokens(result.usage.cachedTokens)}` : null,
        result.usage.tokensOut !== undefined ? `Out ${fmtTokens(result.usage.tokensOut)}` : null,
        result.usage.missingReceipts
          ? `${result.usage.missingReceipts} responses without usage${result.usage.reservedTokens ? ` · ${fmtTokens(result.usage.reservedTokens)} tokens reserved` : ""}`
          : null,
      ].filter(Boolean).join(" · ") || undefined}>
        {fmtTokens(result.usage.tokens)}{result.usage.tokenLimit ? ` / ${fmtTokens(result.usage.tokenLimit)}` : ""} tok
        {result.usage.tokensIn !== undefined && result.usage.tokensOut !== undefined
          ? ` (${fmtTokens(result.usage.tokensIn)} in · ${fmtTokens(result.usage.tokensOut)} out${result.usage.cachedTokens ? ` · ${fmtTokens(result.usage.cachedTokens)} cached` : ""})`
          : ""}
        {result.usage.costUsd !== undefined && result.usage.costUsd > 0
          ? ` · ~${fmtCostUsd(result.usage.costUsd, result.usage.pricing)}`
          : result.usage.pricing === "unavailable"
            ? " · Price unavailable"
            : result.usage.pricing === "subscription"
              ? " · Plan usage"
              : result.usage.pricing === "offline"
                ? " · Local $0"
                : ""}
      </span>}
      {result.files.length > 0 && <span title={result.files.join("\n")}>{result.files.length} files edited</span>}
      {!hasEvidence && result.checks.length > 0 && <details className="run-checks" open={checksExpanded}>
        <summary className={failed ? "run-check-fail" : ""}>
          {passed} passed{failed > 0 && ` · ${failed} failed`}
        </summary>
        <div className="run-timing">
          {result.checks.map((check, index) => (
            <span key={index} className={check.passed ? "" : "run-check-fail"}>
              {check.kind} · {check.passed ? "passed" : "failed"}
            </span>
          ))}
        </div>
      </details>}
      {Boolean(result.hooks?.length) && <details>
        <summary>Workflow checks</summary>
        <div className="run-timing">
          {result.hooks?.map((hook) => (
            <span key={hook.phase + "/" + hook.id} className={hook.outcome === "passed" ? "" : "run-check-fail"}
              title={hook.revision ? "Workflow revision " + hook.revision : undefined}>
              {hook.id} · {hook.phase} · {hook.outcome} · {hook.detail}
            </span>
          ))}
        </div>
      </details>}
      <button className="ghost-mini" onClick={openDiff}><Diff size={13} /> View diff</button>
      {result.kind !== "swarm" && <details>
        <summary>Timing</summary>
        <div className="run-timing">
          <span>Context {fmtDuration(result.contextMs)}</span>
          {result.firstEventMs !== undefined && <span>First model event {fmtDuration(result.firstEventMs)}</span>}
          {result.firstTokenMs !== undefined && <span>First model token {fmtDuration(result.firstTokenMs)}</span>}
          {result.firstVisibleMs !== undefined && <span>First visible output {fmtDuration(result.firstVisibleMs)}</span>}
          <span>Checkpoints {fmtDuration(result.checkpointMs)}</span>
          {result.retryCount > 0 && <span>{result.retryCount} retries · {fmtDuration(result.retryWaitMs)} scheduled wait</span>}
          {Boolean(result.toolRepairCount) && <span>Retried a malformed tool request</span>}
        </div>
      </details>}
    </div>
  );
}

const roleLabels: Record<ModelRouteUse["role"], string> = {
  main: "Chat", triage: "Ultracode triage", architect: "Architect", worker: "Worker",
  verifier: "Verifier", evaluator: "Goal evaluator", advisor: "Advisor", recovery: "Recovery", vision: "Vision analysis",
};

export function ModelRoutes({ routes, expanded }: { routes: ModelRouteUse[]; expanded?: boolean }) {
  return (
    <details className="run-routes" open={expanded}>
      <summary><Route size={13} /> {routes.length === 1 ? routes[0].model : `Model routing · ${routes.length} routes`}</summary>
      <ul>
        {routes.map((route, index) => (
          <li key={index}>
            <span>{roleLabels[route.role]}</span>
            <b>{route.model}</b>
            <small>{route.connection} · {route.effort}{route.reasoning && ` · reasoning ${route.reasoning}`}{route.reason && ` · ${route.reason}`}</small>
          </li>
        ))}
      </ul>
    </details>
  );
}
