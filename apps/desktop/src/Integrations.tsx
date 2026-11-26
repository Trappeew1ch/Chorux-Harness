import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Braces, Check, Database, Globe2, KeyRound, Loader2, Terminal, X } from "lucide-react";
import type { IntegrationId } from "@chorux/core";
import type { IntegrationStatus, IntegrationsView } from "./types";
import { api } from "./api";
import { classNames } from "./util";

const details = {
  fal: {
    name: "fal", Icon: Braces, description: "Models, API schemas and media generation",
    doc: "https://fal.ai/docs/documentation/setting-up/mcp",
  },
  supabase: {
    name: "Supabase", Icon: Database, description: "Project schema, queries and docs · read-only",
    doc: "https://supabase.com/docs/guides/ai-tools/mcp",
  },
  "cli-hub": {
    name: "CLI-Anything", Icon: Terminal, description: "CLI-Hub skill · individual tools on demand",
    doc: "https://clianything.cc",
  },
};

interface Props {
  sessionId: string;
  only?: IntegrationId;
  compact?: boolean;
  onReady?: () => void;
  onSkip?: () => void;
}

export function IntegrationsPanel({ sessionId, only, compact, onReady, onSkip }: Props) {
  const [view, setView] = useState<IntegrationsView>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<IntegrationId>();
  const [project, setProject] = useState<string>();
  const [key, setKey] = useState("");
  const [useKey, setUseKey] = useState(false);
  const responded = useRef(false);
  const generation = useRef(0);
  const started = view?.integrations.some((item) => item.status === "connecting");

  async function load() {
    const request = ++generation.current;
    try {
      const data = await api.integrations(sessionId);
      if (request === generation.current) setView(data);
    } catch (err) {
      if (request === generation.current) setError(err instanceof Error ? err.message : String(err));
    }
  }
  const refresh = useCallback(load, [sessionId]);

  useEffect(() => {
    setView(undefined);
    setError("");
    responded.current = false;
    void refresh();
    window.addEventListener("chorux:integrations-changed", refresh);
    return () => {
      generation.current++;
      window.removeEventListener("chorux:integrations-changed", refresh);
    };
  }, [refresh]);

  useEffect(() => {
    if (!started) return;
    const timer = window.setInterval(() => void refresh(), 1200);
    return () => window.clearInterval(timer);
  }, [started, refresh]);

  useEffect(() => {
    if (!only || !onReady || responded.current) return;
    if (view?.integrations.some((item) => item.id === only && item.status === "connected")) {
      responded.current = true;
      onReady();
    }
  }, [view, onReady, only]);

  async function change(id: IntegrationId, disconnect = false) {
    const request = ++generation.current;
    setBusy(id);
    setError("");
    try {
      const data = disconnect ? await api.disconnectIntegration(sessionId, id)
        : await api.connectIntegration(sessionId, id, {
            ...(id === "supabase" ? { project: project?.trim() ?? view?.integrations.find((item) => item.id === id)?.project } : {}),
            ...(id === "fal" && useKey ? { key: key.trim() } : {}),
          });
      if (id === "fal" && !disconnect) setKey("");
      if (request === generation.current) setView(data);
    } catch (err) {
      if (request === generation.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(undefined);
    }
  }

  function itemCard(item: IntegrationStatus) {
    const { id, status } = item;
    const { name, Icon, description, doc } = details[id];
    const connected = status === "connected";
    const connecting = status === "connecting";
    const remote = id !== "cli-hub";
    const form = !connected && !connecting && (id === "supabase" || id === "fal" && useKey);
    const label = id === "cli-hub" ? "Add skill" : id === "fal" && useKey ? "Save key" : status === "error" ? "Retry sign-in" : "Sign in";
    return (
      <div className="integration-item" key={id}>
        <div className="integration-row">
          <span className="integration-icon"><Icon size={18} strokeWidth={1.8} /></span>
          <div className="integration-copy">
            <div className="integration-title"><b>{name}</b><a href={doc} target="_blank" rel="noreferrer" title={`Open ${name} documentation`} aria-label={`${name} documentation`}><ArrowUpRight size={13} /></a></div>
            <span>{description}</span>
          </div>
          {connected ? <span className="integration-state"><Check size={14} />{remote ? "Connected" : "Added"}</span>
            : connecting ? <span className="integration-state"><Loader2 size={14} className="spin" />{id === "cli-hub" ? "Adding…" : "Connecting…"}</span>
            : !form && <button className="ghost-mini integration-button" disabled={Boolean(busy)} onClick={() => void change(id)}>{label}</button>}
          {connected && remote && !compact && <button className="icon-btn integration-clear" title={`Disconnect ${name}`} aria-label={`Disconnect ${name}`} disabled={Boolean(busy)} onClick={() => void change(id, true)}><X size={15} /></button>}
        </div>
        {form && <form className="integration-form" onSubmit={(event) => { event.preventDefault(); if (!busy) void change(id); }}>
          {id === "supabase" ? <input aria-label="Supabase project reference" placeholder="Project reference or URL" value={project ?? item.project ?? ""} onChange={(event) => setProject(event.target.value)} autoComplete="off" maxLength={500} required />
            : <input type="password" aria-label="fal API key" placeholder="key_id:key_secret" value={key} onChange={(event) => setKey(event.target.value)} autoComplete="off" spellCheck={false} required />}
          <button className="primary-mini" disabled={Boolean(busy)}>{label}</button>
        </form>}
        {id === "fal" && !connected && !connecting && <button className="integration-link" type="button" onClick={() => { setUseKey((on) => !on); setKey(""); }}><KeyRound size={12} />{useKey ? "Use browser sign-in" : "Use API key"}</button>}
        {connecting && remote && <p className="integration-note">{id === "fal" && useKey ? "Checking the key…" : "Complete sign-in in your browser. You can return here when it’s done."}</p>}
        {connected && item.project && <p className="integration-note">Project <code>{item.project}</code></p>}
        {item.error && <p role="alert" className="integration-error">{item.error}</p>}
      </div>
    );
  }

  return (
    <section className={classNames("integration-panel", compact && "integration-compact")} aria-label="Integrations">
      {compact && <div className="integration-heading"><b>{only ? `Connect ${details[only].name}` : "Integrations"}</b>
        {onSkip && <button className="ghost-mini" onClick={onSkip}>Skip</button>}</div>}
      {!view && !error && <div className="settings-loading"><Loader2 size={15} className="spin" /> Loading connections…</div>}
      {view && <div className="integration-items">
        {!only && <div className="integration-item"><div className="integration-row">
          <span className="integration-icon"><Globe2 size={18} strokeWidth={1.8} /></span>
          <div className="integration-copy"><b>Browser</b><span>Pages, scraping and screenshots</span></div>
          <span className="integration-state">{view.browser ? <><Check size={14} />Installed</> : "Needs Chrome, Edge or Chromium"}</span>
        </div></div>}
        {view.integrations.filter((item) => !only || item.id === only).map(itemCard)}
      </div>}
      {error && <div className="integration-error" role="alert">{error} {!view && <button className="ghost-mini" onClick={() => { setError(""); void refresh(); }}>Retry</button>}</div>}
    </section>
  );
}
