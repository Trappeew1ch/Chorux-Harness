import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { ProjectPolicy } from "@chorux/core";
import type { PublicProvider } from "./types";
import { api, type ProjectPolicyView } from "./api";

export function ProjectPolicySettings({ sessionId, providers }: {
  sessionId: string;
  providers: PublicProvider[];
}) {
  const [state, setState] = useState<ProjectPolicyView>();
  const [patterns, setPatterns] = useState("");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api.projectPolicy(sessionId, controller.signal).then((result) => {
      setState(result);
      setPatterns(result.policy.deniedTools.join(", "));
      setLimit(result.policy.runTokenLimit?.toString() ?? "");
    }).catch((err) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    });
    return () => controller.abort();
  }, [sessionId]);

  function update(patch: Partial<ProjectPolicy>) {
    setState((current) => current ? { ...current, policy: { ...current.policy, ...patch } } : current);
  }

  async function save() {
    if (!state || busy) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const saved = await api.saveProjectPolicy(sessionId, {
        ...state.policy,
        deniedTools: patterns.split(",").map((value) => value.trim()).filter(Boolean),
        runTokenLimit: limit.trim() ? Number(limit) : null,
      });
      setState(saved);
      setPatterns(saved.policy.deniedTools.join(", "));
      setLimit(saved.policy.runTokenLimit?.toString() ?? "");
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  if (!state) return <div className="settings-group"><div className="settings-row">
    {error ? <span role="alert">{error}</span> : <Loader2 size={15} className="spin" aria-label="Loading project rules" />}
  </div></div>;

  const { policy, workspace, effective, repository } = state;
  return (
    <div style={{ marginTop: 26 }}>
      <h2 className="settings-group-title">Workspace policy · <span style={{ color: "var(--dim)", fontWeight: 400 }}>{workspace}</span></h2>
      {repository && <details className="settings-group">
        <summary>Repository rules</summary>
        <div className="settings-row"><code>{repository.path}</code></div>
        {repository.error ? <div className="settings-row" role="alert">{repository.error}</div> : <div className="settings-row">
          <span>
            {effective.externalTools ? "External tools allowed" : "External tools blocked"}
            {effective.workspaceWritesOnly && " · Workspace-only writes"}
            {effective.runTokenLimit !== null && ` · ${effective.runTokenLimit.toLocaleString()} tokens per run`}
            {effective.modelConnections !== null && ` · ${effective.modelConnections.length} allowed connections`}
            {effective.deniedTools.length > 0 && ` · Blocked tools ${effective.deniedTools.join(", ")}`}
          </span>
        </div>}
      </details>}
      <form className="settings-group project-policy" onChange={() => setSaved(false)} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="settings-row">
          <div><b>External tools & shell</b><span>Allow connected MCP tools and shell execution in this folder</span></div>
          <input type="checkbox" checked={policy.externalTools} onChange={(event) => update({ externalTools: event.target.checked })} />
        </label>
        <label className="settings-row">
          <div><b>Restrict writes to workspace</b><span>Prevent edits outside the current project directory</span></div>
          <input type="checkbox" checked={policy.workspaceWritesOnly} onChange={(event) => update({ workspaceWritesOnly: event.target.checked })} />
        </label>
        <label className="settings-row">
          <div><b>Blocked tools</b><span>Comma-separated tool names or patterns to deny</span></div>
          <input value={patterns} onChange={(event) => setPatterns(event.target.value)} placeholder="Browser, mcp__example__*" />
        </label>
        <label className="settings-row">
          <div><b>Token limit per run</b><span>Hard cap for a single agent turn sequence</span></div>
          <input type="number" min={1024} max={100000000} step={1} value={limit}
            onChange={(event) => setLimit(event.target.value)} placeholder="Unlimited" />
        </label>
        <label className="settings-row">
          <div><b>Restrict model connections</b><span>Allow only selected providers for this workspace</span></div>
          <input type="checkbox" checked={policy.modelConnections !== null}
            onChange={(event) => update({ modelConnections: event.target.checked ? providers.filter((provider) => provider.enabled).map((provider) => provider.id) : null })} />
        </label>
        {policy.modelConnections !== null && providers.map((provider) => (
          <label key={provider.id} className="settings-row project-policy-connection">
            <span>{provider.label}</span>
            <input type="checkbox" checked={policy.modelConnections?.includes(provider.id) ?? false} onChange={(event) => {
              const previous = policy.modelConnections ?? [];
              update({ modelConnections: event.target.checked ? [...previous, provider.id] : previous.filter((id) => id !== provider.id) });
            }} />
          </label>
        ))}
        <div className="settings-row">
          {error && <span role="alert" style={{ color: "var(--red)" }}>{error}</span>}
          {saved && <span role="status" style={{ color: "var(--green)" }}>Project rules saved</span>}
          <button type="submit" className="primary-mini" disabled={busy} style={{ marginLeft: "auto" }}>{busy ? "Saving…" : "Save project rules"}</button>
        </div>
      </form>
    </div>
  );
}
