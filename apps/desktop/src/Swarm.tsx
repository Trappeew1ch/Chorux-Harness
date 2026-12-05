import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle, Check, Columns3, FileWarning, GitMerge, PanelTop,
} from "lucide-react";
import type { SwarmRun, SwarmWorker } from "./types";
import { api } from "./api";
import { renderHighlightedLine } from "./syntax";
import { DiffView } from "./ToolCard";
import { baseName, classNames } from "./util";
import { CustomSelect } from "./CustomSelect";

export interface IntegrationConflictEntry {
  path: string;
  kind: string;
  binary: boolean;
  stages: Partial<Record<"base" | "ours" | "theirs", string>>;
}

export interface IntegrationCandidateData {
  integration: NonNullable<SwarmRun["integration"]>;
  commit: string;
  diff: string;
  truncated: boolean;
  clean: boolean;
  verifying: boolean;
  conflicts: {
    inMerge: boolean;
    head?: string;
    mergeHead?: string;
    conflicts: IntegrationConflictEntry[];
  };
  versions?: {
    path: string;
    editable: boolean;
    text: Record<"base" | "ours" | "theirs", string | null> & { merged?: string | null };
  };
}

interface Props {
  run: SwarmRun | null;
  sessionId?: string;
  integrationData?: IntegrationCandidateData | null;
  onChanged?: () => void;
  onOpenWorker?: (sessionId: string) => void;
  onClose: () => void;
}

type WorkerFilter = "all" | "running" | "done" | "failed";
type ConflictLayout = "split" | "tabs";
type ConflictStageTab = "ours" | "theirs" | "base" | "merged";

const STATE_LABEL: Record<SwarmWorker["state"], string> = {
  queued: "queued", running: "working", done: "done", failed: "failed", cancelled: "cancelled",
};

const STATE_CLASS: Record<SwarmWorker["state"], string> = {
  queued: "queued", running: "running", done: "done", failed: "failed", cancelled: "idle",
};

const CONFLICT_KIND_LABEL: Record<string, string> = {
  "both-modified": "both modified",
  "both-added": "both added",
  "deleted-by-us": "deleted by us",
  "deleted-by-them": "deleted by them",
};

function taskOf(w: SwarmWorker): string {
  return (w.label || w.role).replace(/^worker:\s*/i, "");
}

function titleOf(w: SwarmWorker): string {
  return `${w.role} · ${w.state}${w.model ? ` · ${w.model}` : ""}${w.error ? ` — ${w.error}` : ""}`;
}

function buildMergedDraft(versions?: {
  base?: string | null;
  ours?: string | null;
  theirs?: string | null;
  merged?: string | null;
}): string {
  if (!versions) return "";
  if (typeof versions.merged === "string") return versions.merged;
  const { ours, theirs, base } = versions;
  if (ours != null && theirs != null) {
    if (ours === theirs) return ours;
    return [
      "<<<<<<< ours (integrated)",
      ours,
      "=======",
      theirs,
      ">>>>>>> theirs (incoming)",
    ].join("\n");
  }
  return ours ?? theirs ?? base ?? "";
}

function hasConflictMarkers(text: string): boolean {
  return /^(?:<<<<<<<|=======|>>>>>>>)/m.test(text);
}

function HighlightedVersionCode({ content, path }: { content: string | null | undefined; path: string }) {
  const lines = useMemo(() => (content ?? "").split("\n"), [content]);
  if (content == null) {
    return <div className="conflict-missing-stage">Not present in this stage</div>;
  }
  return (
    <pre className="conflict-code-pre">
      {lines.map((line, idx) => (
        <div key={idx} className="conflict-code-line">
          <span className="conflict-line-num" aria-hidden="true">{idx + 1}</span>
          <span className="conflict-line-text">{line ? renderHighlightedLine(line, path) : " "}</span>
        </div>
      ))}
    </pre>
  );
}

function WorkerCard({ worker, sessionId, onChanged, onOpenWorker }: {
  worker: SwarmWorker;
  sessionId?: string;
  onChanged?: () => void;
  onOpenWorker?: (sessionId: string) => void;
}) {
  const [note, setNote] = useState(worker.statusNote ?? "");
  const [saving, setSaving] = useState(false);
  const workerSessionId = worker.sessionId;

  useEffect(() => {
    setNote(worker.statusNote ?? "");
  }, [worker.statusNote]);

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
        {(worker.error || worker.resultPreview) && (
          <div className="worker-card-result">{worker.error || worker.resultPreview}</div>
        )}
        {workerSessionId && onOpenWorker && (
          <button type="button" className="ghost-mini worker-session-link" onClick={() => onOpenWorker(workerSessionId)}>
            Open session
          </button>
        )}
        <div className="worker-status-row">
          <div style={{ minWidth: 110 }}>
            <CustomSelect
              size="sm"
              ariaLabel="Worker status"
              value={worker.status ?? "todo"}
              disabled={saving || !sessionId}
              options={[
                { value: "todo", label: "Todo" },
                { value: "in-review", label: "In review" },
                { value: "done", label: "Done" },
              ]}
              onChange={(val) => void save(val as "todo" | "in-review" | "done")}
            />
          </div>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Status note" />
          <button type="button" className="ghost-mini" disabled={saving || !sessionId} onClick={() => void save(worker.status ?? "todo")}>Save</button>
        </div>
      </div>
    </div>
  );
}

export function Swarm({ run, sessionId, integrationData, onChanged, onOpenWorker }: Props) {
  const [workerFilter, setWorkerFilter] = useState<WorkerFilter>("all");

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
  const filteredWorkers = run.workers.filter((w) => {
    if (workerFilter === "running") return w.state === "running" || w.state === "queued";
    if (workerFilter === "done") return w.state === "done";
    if (workerFilter === "failed") return w.state === "failed" || w.state === "cancelled";
    return true;
  });
  const shown = filteredWorkers.slice(0, 200);
  const integration = run.integration ?? integrationData?.integration;

  return (
    <div className="swarm-pane">
      <div className="subagents-head">
        <b>{run.workers.length} subagent{run.workers.length === 1 ? "" : "s"}</b>
        <span>{running} running · {done} done{failed ? ` · ${failed} failed` : ""}</span>
      </div>

      {integration && (
        <IntegrationCandidate
          key={run.id}
          run={run}
          integration={integration}
          integrationData={integrationData}
          onChanged={onChanged}
        />
      )}

      {run.workers.length > 0 && (
        <div className="swarm-filter-tabs" role="tablist" aria-label="Filter subagents">
          {(["all", "running", "done", "failed"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={workerFilter === tab}
              className={classNames("ghost-mini", workerFilter === tab && "active")}
              onClick={() => setWorkerFilter(tab)}
            >
              {tab === "all" ? `All (${run.workers.length})`
                : tab === "running" ? `Active (${running})`
                : tab === "done" ? `Done (${done})`
                : `Failed (${failed})`}
            </button>
          ))}
        </div>
      )}

      {run.workers.length === 0 ? (
        <div className="subagents-empty">Waiting for subagents…</div>
      ) : shown.length === 0 ? (
        <div className="subagents-empty">No subagents in this state.</div>
      ) : (
        <div className="subagents-list">
          {shown.map((w) => (
            <WorkerCard key={w.id} worker={w} sessionId={sessionId} onChanged={onChanged} onOpenWorker={onOpenWorker} />
          ))}
          {filteredWorkers.length > shown.length && (
            <div className="subagent-more">+{filteredWorkers.length - shown.length} more</div>
          )}
        </div>
      )}

      {run.error && <div className="swarm-error"><AlertCircle size={12} /> {run.error}</div>}
    </div>
  );
}

function IntegrationCandidate({ run, integration, integrationData, onChanged }: {
  run: SwarmRun;
  integration: NonNullable<SwarmRun["integration"]>;
  integrationData?: IntegrationCandidateData | null;
  onChanged?: () => void;
}) {
  const initialConflict = integration.state === "conflicted"
    || Boolean(integrationData?.conflicts?.inMerge)
    || Boolean(integrationData?.conflicts?.conflicts.length);

  const [open, setOpen] = useState(initialConflict);
  const [fetchedCandidate, setFetchedCandidate] = useState<IntegrationCandidateData>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [reload, setReload] = useState(0);
  const [draftCopied, setDraftCopied] = useState(false);
  const [path, setPath] = useState<string>();
  const [resolution, setResolution] = useState("");
  const [edited, setEdited] = useState(false);
  const [layout, setLayout] = useState<ConflictLayout>("split");
  const [activeStageTab, setActiveStageTab] = useState<ConflictStageTab>("ours");

  const candidate = fetchedCandidate ?? integrationData ?? undefined;
  const checking = candidate?.verifying ?? false;

  useEffect(() => {
    if (integration.state === "conflicted" || integrationData?.conflicts?.inMerge || (integrationData?.conflicts?.conflicts.length ?? 0) > 0) {
      setOpen(true);
    }
  }, [integration.state, integrationData?.conflicts?.inMerge, integrationData?.conflicts?.conflicts.length]);

  useEffect(() => {
    if (!open || run.state === "running") return;
    const controller = new AbortController();
    function read() {
      void api.integrationCandidate(run.id, path, controller.signal).then((result) => {
        if (!controller.signal.aborted) {
          setFetchedCandidate(result as IntegrationCandidateData);
        }
      }).catch((failure) => {
        if (!controller.signal.aborted && !integrationData) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      });
    }
    read();
    const timer = checking ? window.setInterval(read, 1500) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [run.id, run.state, open, path, reload, checking, integration.commit, integration.state, integrationData]);

  // Auto-select the first conflicted file when entering merge conflict mode or after resolving one.
  const conflictsList = candidate?.conflicts?.conflicts ?? [];
  useEffect(() => {
    if (!candidate?.conflicts?.inMerge && conflictsList.length === 0) return;
    if (conflictsList.length === 0) {
      if (path !== undefined) setPath(undefined);
      return;
    }
    if (!path || !conflictsList.some((entry) => entry.path === path)) {
      setPath(conflictsList[0].path);
      setEdited(false);
      setResolution("");
    }
  }, [candidate?.conflicts?.inMerge, conflictsList, path]);

  const versionsForPath = candidate?.versions?.path === path ? candidate?.versions : undefined;
  useEffect(() => {
    if (!versionsForPath || edited) return;
    setResolution(buildMergedDraft(versionsForPath.text));
  }, [versionsForPath, edited]);

  async function act(operation: () => Promise<unknown>, successMessage?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      await operation();
      setEdited(false);
      setResolution("");
      if (successMessage) setStatusNote(successMessage);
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
  const conflict = conflictsList.find((entry) => entry.path === path);
  const stages = versionsForPath?.text;
  const hasConflicts = Boolean(candidate?.conflicts?.inMerge || conflictsList.length > 0);
  const available = candidate && !candidate.verifying && candidate.clean && !candidate.conflicts?.inMerge;
  const labels = { ours: "Ours", theirs: "Theirs", base: "Base" } as const;
  const stageDescriptions = { ours: "Ours (Integrated)", theirs: "Theirs (Incoming)", base: "Base (Common)" } as const;

  function resolve(choice: { choose: keyof typeof labels } | { content: string } | { finish: true }) {
    if (!candidate) return;
    const msg = "finish" in choice
      ? "Merge completed"
      : "choose" in choice
        ? `Staged ${labels[choice.choose]} for ${baseName(path ?? "")}`
        : `Saved merged resolution for ${baseName(path ?? "")}`;
    void act(
      () => api.resolveIntegrationConflict(run.id, {
        path,
        head: candidate.conflicts.head,
        mergeHead: candidate.conflicts.mergeHead,
        ...choice,
      }),
      msg,
    );
  }

  const markersPresent = hasConflictMarkers(resolution);

  return (
    <section className="worker-details" aria-label="Integration branch">
      <div className="worker-status-row">
        <b>{checking ? "Verifying candidate" : {
          assembling: "Assembling", conflicted: "Merge conflict", unverified: "Needs verification",
          ready: "Verified candidate", applied: "Verified and applied",
        }[result.state]}</b>
        {hasConflicts && (
          <span className="conflict-count-pill">
            <FileWarning size={11} /> {conflictsList.length} conflict{conflictsList.length === 1 ? "" : "s"}
          </span>
        )}
      </div>
      <p title={result.path}>{result.branch}{result.commit && ` · ${result.commit.slice(0, 10)}`}</p>
      {result.detail && <small>{result.detail}</small>}

      {run.state !== "running" && (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>
            {hasConflicts ? `Resolve conflicts (${conflictsList.length} remaining)` : "Candidate changes"}
          </summary>

          {candidate ? (
            hasConflicts ? (
              <div className="worktree-conflict conflict-resolver">
                {conflictsList.length > 0 ? (
                  <>
                    <div className="conflict-resolver-top">
                      <div className="conflict-file-list" role="listbox" aria-label="Conflicted files">
                        {conflictsList.map((entry) => {
                          const selected = entry.path === path;
                          return (
                            <button
                              key={entry.path}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={classNames("conflict-file-item", selected && "selected")}
                              onClick={() => {
                                setPath(entry.path);
                                setEdited(false);
                                setResolution("");
                              }}
                              title={entry.path}
                            >
                              <span className="conflict-file-name">{baseName(entry.path)}</span>
                              <span className="conflict-file-path">{entry.path}</span>
                              <span className="conflict-file-badges">
                                <span className="conflict-kind-badge">{CONFLICT_KIND_LABEL[entry.kind] ?? entry.kind}</span>
                                {entry.binary && <span className="conflict-binary-badge">binary</span>}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {conflict && (
                      <div className="conflict-workspace">
                        <div className="conflict-toolbar">
                          <div className="conflict-quick-actions">
                            <button
                              type="button"
                              className="ghost-mini"
                              disabled={busy || !conflict.stages.ours}
                              onClick={() => resolve({ choose: "ours" })}
                            >
                              Use Ours
                            </button>
                            <button
                              type="button"
                              className="ghost-mini"
                              disabled={busy || !conflict.stages.theirs}
                              onClick={() => resolve({ choose: "theirs" })}
                            >
                              Use Theirs
                            </button>
                            <button
                              type="button"
                              className="ghost-mini"
                              disabled={busy || !conflict.stages.base}
                              onClick={() => resolve({ choose: "base" })}
                            >
                              Use Base
                            </button>
                          </div>

                          <div className="conflict-layout-toggle" role="group" aria-label="Conflict viewer layout">
                            <button
                              type="button"
                              className={classNames("ghost-mini", layout === "split" && "active")}
                              aria-pressed={layout === "split"}
                              onClick={() => setLayout("split")}
                              title="3-way side-by-side"
                            >
                              <Columns3 size={11} /> 3-Way
                            </button>
                            <button
                              type="button"
                              className={classNames("ghost-mini", layout === "tabs" && "active")}
                              aria-pressed={layout === "tabs"}
                              onClick={() => setLayout("tabs")}
                              title="Tabbed viewer"
                            >
                              <PanelTop size={11} /> Tabs
                            </button>
                          </div>
                        </div>

                        {layout === "split" ? (
                          <div className="candidate-versions conflict-three-way">
                            {(["base", "ours", "theirs"] as const).map((version) => (
                              <section key={version} className="conflict-stage-pane">
                                <div className="conflict-stage-head">
                                  <b>{stageDescriptions[version]}</b>
                                  <button
                                    type="button"
                                    className="ghost-mini"
                                    disabled={busy || !conflict.stages[version]}
                                    onClick={() => resolve({ choose: version })}
                                  >
                                    Use {labels[version]}
                                  </button>
                                </div>
                                {versionsForPath ? (
                                  <HighlightedVersionCode content={stages?.[version]} path={conflict.path} />
                                ) : (
                                  <small className="conflict-loading">Loading {labels[version]}…</small>
                                )}
                              </section>
                            ))}
                          </div>
                        ) : (
                          <div className="conflict-tabbed">
                            <div className="conflict-stage-tabs" role="tablist">
                              {(["ours", "theirs", "base", "merged"] as const).map((tab) => (
                                <button
                                  key={tab}
                                  type="button"
                                  role="tab"
                                  aria-selected={activeStageTab === tab}
                                  className={classNames("ghost-mini", activeStageTab === tab && "active")}
                                  onClick={() => setActiveStageTab(tab)}
                                >
                                  {tab === "merged" ? "Merged" : stageDescriptions[tab]}
                                </button>
                              ))}
                            </div>
                            {activeStageTab !== "merged" && (
                              <div className="conflict-stage-pane">
                                {versionsForPath ? (
                                  <HighlightedVersionCode content={stages?.[activeStageTab]} path={conflict.path} />
                                ) : (
                                  <small className="conflict-loading">Loading stage…</small>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        {conflict.binary ? (
                          <p className="conflict-binary-note">
                            Binary file conflict — choose <b>Use Ours</b>, <b>Use Theirs</b>, or <b>Use Base</b> above.
                          </p>
                        ) : versionsForPath?.editable && (layout === "split" || activeStageTab === "merged") ? (
                          <div className="conflict-merged-editor">
                            <div className="conflict-merged-head">
                              <b>Merged output</b>
                              <div className="conflict-merged-fillers">
                                {stages?.ours != null && (
                                  <button
                                    type="button"
                                    className="ghost-mini"
                                    disabled={busy}
                                    onClick={() => { setResolution(stages.ours ?? ""); setEdited(true); }}
                                  >
                                    Load Ours
                                  </button>
                                )}
                                {stages?.theirs != null && (
                                  <button
                                    type="button"
                                    className="ghost-mini"
                                    disabled={busy}
                                    onClick={() => { setResolution(stages.theirs ?? ""); setEdited(true); }}
                                  >
                                    Load Theirs
                                  </button>
                                )}
                                {stages?.base != null && (
                                  <button
                                    type="button"
                                    className="ghost-mini"
                                    disabled={busy}
                                    onClick={() => { setResolution(stages.base ?? ""); setEdited(true); }}
                                  >
                                    Load Base
                                  </button>
                                )}
                              </div>
                            </div>
                            <textarea
                              aria-label="Resolved file"
                              placeholder="Edit resolved merged file content…"
                              value={resolution}
                              spellCheck={false}
                              onChange={(event) => {
                                setEdited(true);
                                setResolution(event.target.value);
                              }}
                            />
                            <div className="conflict-merged-foot">
                              {markersPresent && (
                                <span className="conflict-marker-warn">
                                  Remove conflict markers (&lt;&lt;&lt;&lt;&lt;&lt;&lt; / ======= / &gt;&gt;&gt;&gt;&gt;&gt;&gt;) before saving.
                                </span>
                              )}
                              <button
                                type="button"
                                className="primary-mini"
                                disabled={busy || !resolution.length || markersPresent}
                                onClick={() => resolve({ content: resolution })}
                              >
                                <Check size={11} /> Edit &amp; Save Merged
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="conflict-complete-banner">
                    <span>All conflicts are staged and ready to finish.</span>
                    <button
                      type="button"
                      className="primary-mini"
                      disabled={busy}
                      onClick={() => resolve({ finish: true })}
                    >
                      <GitMerge size={12} /> Complete Merge
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <>
                <DiffView text={candidate.diff || "No tracked changes."} />
                {candidate.truncated && <small>Preview truncated</small>}
                {available && result.state === "ready" && candidate.commit === result.commit && (
                  <button type="button" className="ghost-mini" disabled={busy} onClick={() => void act(() => api.applyIntegration(run.id, candidate.commit))}>
                    Apply verified commit
                  </button>
                )}
                {available && (result.state === "ready" || result.state === "applied") && candidate.commit === result.commit && result.targetBranch && (
                  <button type="button" className="ghost-mini" disabled={busy} onClick={() => void copyPrDraft()}>
                    {draftCopied ? "PR draft copied" : "Copy PR draft"}
                  </button>
                )}
                {available && result.state === "unverified" && (
                  <button type="button" className="ghost-mini" disabled={busy} onClick={() => void act(() => api.verifyIntegration(run.id, candidate.commit))}>
                    Verify candidate
                  </button>
                )}
              </>
            )
          ) : !error && <small>Loading changes…</small>}
        </details>
      )}
      {statusNote && <small role="status">{statusNote}</small>}
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
