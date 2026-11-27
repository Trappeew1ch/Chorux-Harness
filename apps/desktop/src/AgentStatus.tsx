import { useEffect, useState } from "react";
import { Diff, Route } from "lucide-react";
import type { LiveTool, ModelRouteUse, RunProgress, RunSummary, WorkRun } from "./types";
import { failureLabel } from "./failures";
import { fmtDuration, fmtTokens, toolVerb } from "./util";

const phases: Record<RunProgress["phase"], string> = {
  preparing: "Preparing context",
  provider: "Waiting for the model",
  thinking: "Reasoning",
  responding: "Writing a response",
  retrying: "Retrying the provider",
  tools: "Running tools",
  checkpoint: "Saving a checkpoint",
};

export function AgentStatus({ progress, tools, waiting, swarm }: {
  progress: RunProgress | null;
  tools: LiveTool[];
  waiting: boolean;
  swarm: boolean;
}) {
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const tool = tools.find((item) => !item.endedAt);
  const label = waiting ? "Needs your input"
    : swarm ? "Agents are working"
    : progress && progress.phase !== "tools" ? phases[progress.phase]
    : tool ? toolVerb(tool.name, true) : "Working";
  return (
    <div className={`agent-status${waiting ? " attention" : ""}`}>
      <span className="agent-status-dot" />
      <span role="status">{label}</span>
      {progress && <time>{fmtDuration(Math.max(0, clock - progress.since))}</time>}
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
      {result.usage && <span title={result.usage.missingReceipts
        ? `${result.usage.missingReceipts} responses without usage${result.usage.reservedTokens ? ` · ${fmtTokens(result.usage.reservedTokens)} tokens reserved` : ""}`
        : undefined}>
        {fmtTokens(result.usage.tokens)}{result.usage.tokenLimit ? ` / ${fmtTokens(result.usage.tokenLimit)}` : ""} tokens
        {result.usage.pricing === "unavailable" ? " · Price unavailable" : result.usage.pricing === "subscription" ? " · Plan usage" : ""}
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
