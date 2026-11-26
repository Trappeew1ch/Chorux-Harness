import { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import type { SwarmRun, SwarmWorker } from "./types";
import { api } from "./api";
import { DiffView } from "./ToolCard";

interface Props {
  run: SwarmRun | null;
  sessionId?: string;
  onChanged?: () => void;
  onClose: () => void;
}

const STATE_LABEL: Record<SwarmWorker["state"], string> = {
  queued: "queued", running: "working", done: "done", failed: "failed", cancelled: "cancelled",
};

const STATE_CLASS: Record<SwarmWorker["state"], string> = {
  queued: "queued", running: "running", done: "done", failed: "failed", cancelled: "idle",
};

function taskOf(w: SwarmWorker): string {
  return (w.label || w.role).replace(/^worker:\s*/i, "");
}

function titleOf(w: SwarmWorker): string {
  return `${w.role} · ${w.state}${w.model ? ` · ${w.model}` : ""}${w.error ? ` — ${w.error}` : ""}`;
}

function WorkerCard({ worker, sessionId, onChanged }: { worker: SwarmWorker; sessionId?: string; onChanged?: () => void }) {
  const [note, setNote] = useState(worker.statusNote ?? "");
  const [saving, setSaving] = useState(false);
  async function save(status: "todo" | "in-review" | "done") {
    if (!sessionId) return;
    setSaving(true);
    try { await api.updateWorkerStatus(sessionId, worker.id, status, note); onChanged?.(); }
    catch { /* the parent refresh will reconcile the visible state */ }
    finally { setSaving(false); }
  }
  return (
    <div className="subagent-pill wide worker-card" title={titleOf(worker)}>
      <span className={`subagent-dot ${STATE_CLASS[worker.state]}`} />
      {worker.unread && <span className="worker-unread" title="Needs review" />}
      <div className="worker-card-main">
        <div className="worker-card-head"><b>Subagent {worker.role}</b><em className="subagent-task">{taskOf(worker)}</em></div>
        <div className="worker-card-meta">
          <span>{worker.model ? `${worker.model} · ` : ""}{STATE_LABEL[worker.state]}</span>
          {worker.progress && <span>{worker.progress}</span>}
          {worker.worktreePath && <span>{worker.worktreePath}</span>}
        </div>
        <div className="worker-status-row">
          <select value={worker.status ?? "todo"} disabled={saving || !sessionId} onChange={(e) => void save(e.target.value as "todo" | "in-review" | "done")}>
            <option value="todo">Todo</option><option value="in-review">In review</option><option value="done">Done</option>
          </select>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Status note" />
          <button className="ghost-mini" disabled={saving || !sessionId} onClick={() => void save(worker.status ?? "todo")}>Save</button>
        </div>
      </div>
    </div>
  );
}

export function Swarm({ run, sessionId, onChanged }: Props) {
  if (!run) {
    return (
      <div className="swarm-pane">
        <div className="canvas-empty">
          <p>No swarm in this session.</p>
          <span>Choose Ultracode in the composer to start one.</span>
        </div>
      </div>
    );
  }

  const done = run.workers.filter((w) => w.state === "done").length;
  const failed = run.workers.filter((w) => w.state === "failed").length;
  const running = run.workers.filter((w) => w.state === "running").length;
  const shown = run.workers.slice(0, 200);

  return (
    <div className="swarm-pane">
      <div className="subagents-head">
        <b>{run.workers.length} subagent{run.workers.length === 1 ? "" : "s"}</b>
        <span>{running} running · {done} done{failed ? ` · ${failed} failed` : ""}</span>
      </div>

      {run.integration && <IntegrationCandidate key={run.id} run={run} integration={run.integration} onChanged={onChanged} />}

      {run.workers.length === 0 ? (
        <div className="subagents-empty">Waiting for subagents…</div>
      ) : (
        <div className="subagents-list">
          {shown.map((w) => (
            <WorkerCard key={w.id} worker={w} sessionId={sessionId} onChanged={onChanged} />
          ))}
          {run.workers.length > shown.length && (
            <div className="subagent-more">+{run.workers.length - shown.length} more</div>
          )}
        </div>
      )}

      {run.error && <div className="swarm-error"><AlertCircle size={12} /> {run.error}</div>}
    </div>
  );
}

function IntegrationCandidate({ run, integration, onChanged }: {
  run: SwarmRun;
  integration: NonNullable<SwarmRun["integration"]>;
  onChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [candidate, setCandidate] = useState<Awaited<ReturnType<typeof api.integrationCandidate>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [draftCopied, setDraftCopied] = useState(false);
  const [path, setPath] = useState<string>();
  const [resolution, setResolution] = useState("");
  const [edited, setEdited] = useState(false);
  const checking = candidate?.verifying ?? false;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    function read() {
      void api.integrationCandidate(run.id, path, controller.signal).then((result) => {
        if (!controller.signal.aborted) setCandidate(result);
      }).catch((failure) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
      });
    }
    read();
    const timer = checking ? window.setInterval(read, 1500) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [run.id, open, path, reload, checking, integration.commit, integration.state]);

  async function act(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await operation();
      setReload((value) => value + 1);
      onChanged?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }

  async function copyPrDraft() {
    setError("");
    setDraftCopied(false);
    try {
      const draft = await api.integrationPrDraft(run.id);
      await navigator.clipboard.writeText(`# ${draft.title}\n\n${draft.body}`);
      setDraftCopied(true);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  }

  const result = candidate?.integration ?? integration;
  const conflict = candidate?.conflicts.conflicts.find((entry) => entry.path === path);
  const stages = candidate?.versions?.path === path ? candidate?.versions?.text : undefined;
  const available = candidate && !candidate.verifying && candidate.clean && !candidate.conflicts.inMerge;
  const labels = { base: "Base", ours: "Integrated", theirs: "Incoming" } as const;
  function resolve(choice: { choose: keyof typeof labels } | { content: string } | { finish: true }) {
    if (!candidate) return;
    void act(() => api.resolveIntegrationConflict(run.id, { path, head: candidate.conflicts.head,
      mergeHead: candidate.conflicts.mergeHead, ...choice }));
  }

  return <section className="worker-details" aria-label="Integration branch">
    <div className="worker-status-row">
      <b>{checking ? "Verifying candidate" : {
        assembling: "Assembling", conflicted: "Merge conflict", unverified: "Needs verification",
        ready: "Verified candidate", applied: "Verified and applied",
      }[result.state]}</b>
    </div>
    <p title={result.path}>{result.branch}{result.commit && ` · ${result.commit.slice(0, 10)}`}</p>
    {result.detail && <small>{result.detail}</small>}
    {run.state !== "running" && <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Candidate changes</summary>
      {candidate ? <>
        {candidate.conflicts.inMerge ? <div className="worktree-conflict">
          {candidate.conflicts.conflicts.length > 0 ? <>
            <label>Conflicted file
              <select value={path ?? ""} onChange={(event) => {
                setPath(event.target.value || undefined); setResolution(""); setEdited(false);
              }}>
                <option value="">Select a file</option>
                {candidate.conflicts.conflicts.map((entry) => <option key={entry.path} value={entry.path}>{entry.path}</option>)}
              </select>
            </label>
            {conflict && <>
              <div className="candidate-versions">
                {(Object.keys(labels) as Array<keyof typeof labels>).map((version) => <section key={version}>
                  <b>{labels[version]}</b>
                  {stages?.[version] != null && <pre>{stages[version]}</pre>}
                  <button className="ghost-mini" disabled={busy || !conflict.stages[version]}
                    onClick={() => resolve({ choose: version })}>Use {labels[version].toLowerCase()}</button>
                </section>)}
              </div>
              {candidate.versions?.path === path && candidate.versions?.editable && <>
                <textarea aria-label="Resolved file" placeholder="Full resolved file" value={resolution}
                  onChange={(event) => { setEdited(true); setResolution(event.target.value); }} />
                <button className="ghost-mini" disabled={busy || !edited} onClick={() => resolve({ content: resolution })}>Stage edited file</button>
              </>}
            </>}
          </> : <button className="ghost-mini" disabled={busy} onClick={() => resolve({ finish: true })}>Commit resolutions</button>}
        </div> : <>
          <DiffView text={candidate.diff || "No tracked changes."} />
          {candidate.truncated && <small>Preview truncated</small>}
          {available && result.state === "ready" && candidate.commit === result.commit && (
            <button className="ghost-mini" disabled={busy} onClick={() => void act(() => api.applyIntegration(run.id, candidate.commit))}>Apply verified commit</button>
          )}
          {available && (result.state === "ready" || result.state === "applied") && candidate.commit === result.commit && result.targetBranch && (
            <button className="ghost-mini" disabled={busy} onClick={() => void copyPrDraft()}>{draftCopied ? "PR draft copied" : "Copy PR draft"}</button>
          )}
          {available && result.state === "unverified" && (
            <button className="ghost-mini" disabled={busy} onClick={() => void act(() => api.verifyIntegration(run.id, candidate.commit))}>Verify candidate</button>
          )}
        </>}
      </> : !error && <small>Loading changes…</small>}
    </details>}
    {error && <small role="alert">{error}</small>}
  </section>;
}
