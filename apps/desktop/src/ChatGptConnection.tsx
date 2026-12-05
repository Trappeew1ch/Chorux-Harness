import { useEffect, useRef, useState } from "react";
import { Loader2, LogIn, LogOut, RefreshCw, Trash2 } from "lucide-react";
import { api } from "./api";
import type { ChatGptReasoning, ChatGptStatus, PublicProvider } from "./types";
import { CustomSelect } from "./CustomSelect";

export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

export const REASONING_LABELS: Record<ChatGptReasoning, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Ultra", max: "Maximum",
};

interface Props {
  provider: PublicProvider;
  isDefault: boolean;
  onDefault: () => void;
  onUpdate: (patch: Partial<PublicProvider>) => void;
  onCatalog: (provider: PublicProvider) => void;
  onRemove?: () => void;
}

export function ChatGptConnection({ provider, isDefault, onDefault, onUpdate, onCatalog, onRemove }: Props) {
  const [status, setStatus] = useState<ChatGptStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [welcome, setWelcome] = useState(false);
  const seen = useRef<boolean | undefined>(undefined);
  const mounted = useRef(true);
  const latest = useRef({ provider, onCatalog });
  latest.current = { provider, onCatalog };
  const { id } = provider;

  async function refresh() {
    const { settings } = await api.chatGptModels(id);
    const updated = settings.providers.find((entry) => entry.id === id);
    if (!updated || !mounted.current) return;
    latest.current.onCatalog(updated);
    if (!updated.catalog?.length) setError("No models are currently available to this ChatGPT account.");
  }

  function showFirstSignIn() {
    try {
      if (localStorage.getItem("chorux:chatgpt-welcome")) return;
      localStorage.setItem("chorux:chatgpt-welcome", "1");
    } catch { /* browser storage is optional */ }
    setWelcome(true);
  }

  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await api.chatGptStatus(id);
        if (stopped) return;
        setStatus(next);
        if (next.pending) {
          seen.current = false;
          timer = setTimeout(() => void check(), 1000);
        } else if (next.connected && (seen.current === false || (seen.current === undefined && !latest.current.provider.catalog?.length))) {
          if (seen.current === false || latest.current.provider.catalog === undefined) showFirstSignIn();
          seen.current = true;
          await perform(refresh);
        }
      } catch (err) {
        if (!stopped) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void check();
    return () => { stopped = true; mounted.current = false; clearTimeout(timer); };
    // The connection component is keyed by ID. Recheck after the browser opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, status?.pending]);

  async function perform(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try { await action(); }
    catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : String(err)); }
    finally { if (mounted.current) setBusy(false); }
  }

  const models = provider.catalog ?? [];
  const model = models.find((entry) => entry.id === provider.model);
  return (
    <div className="provider-form">
      <div className="chatgpt-connection">
        {status?.pending ? (
          <p className="chatgpt-account" role="status">Finish sign-in in your browser</p>
        ) : status?.connected && (
          <p className="chatgpt-account">{status.email ?? "Signed in"}</p>
        )}
        {status?.connected && (
          <>
            <div className="mini-field">
              <span>Default model</span>
              <CustomSelect
                size="sm"
                ariaLabel="Default model"
                value={provider.model}
                disabled={busy || !models.length}
                placeholder="No models loaded"
                options={models.map((entry) => ({ value: entry.id, label: entry.label }))}
                onChange={(val) => {
                  const selected = models.find((entry) => entry.id === val);
                  if (selected) onUpdate({ model: selected.id, modelLabel: selected.label });
                }}
              />
            </div>
            {model && <div className="chatgpt-reasoning-hint">Reasoning in chat · {["Auto", ...model.reasoning.map((level) => REASONING_LABELS[level])].join(" / ")}</div>}
          </>
        )}
        <div className="chatgpt-actions">
          {status?.connected ? (
            <>
              <button className="ghost-mini" disabled={busy || status.pending} onClick={() => void perform(refresh)}>
                {busy ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Refresh models
              </button>
              <button className="ghost-mini" disabled={busy || status.pending} onClick={() => void perform(async () => {
                const next = await api.chatGptSignOut(id);
                if (!mounted.current) return;
                setStatus(next);
                if (!next.revoked) setError("Signed out locally. To revoke access, disconnect Chorux in ChatGPT settings.");
              })}><LogOut size={13} /> Sign out</button>
              <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">Manage usage</a>
            </>
          ) : (
            <button className="ghost-mini chatgpt-signin" disabled={!status || busy || status.pending} onClick={() => void perform(async () => {
              const next = await api.chatGptSignIn(id);
              if (mounted.current) setStatus(next);
            })}>{status?.pending || busy || !status ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />} Continue with ChatGPT</button>
          )}
        </div>
        {status && !status.connected && !status.pending && onRemove && (
          <button className="ghost-mini danger" onClick={onRemove}><Trash2 size={12} /> Remove connection</button>
        )}
        {status?.connected && models.length > 0 && (
          <div className="provider-toggles">
            <label className="toggle">
              <input type="checkbox" checked={provider.enabled} onChange={(event) => onUpdate({ enabled: event.target.checked })} />
              <span>Enabled</span>
            </label>
            <label className="toggle">
              <input type="checkbox" checked={isDefault} disabled={!provider.enabled} onChange={onDefault} />
              <span>Use as default</span>
            </label>
          </div>
        )}
        {(error || status?.error) && <p className="chatgpt-error" role="status">{error || status?.error}</p>}
      </div>
      {welcome && (
        <div className="ultra-modal-backdrop">
          <section className="ultra-modal" role="dialog" aria-modal="true" aria-labelledby="chatgpt-welcome-title">
            <h3 id="chatgpt-welcome-title">You’re using your ChatGPT plan</h3>
            <p>Requests through this connection use your ChatGPT plan. You can review limits in ChatGPT settings.</p>
            <div className="ultra-modal-actions">
              <a className="ghost" href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">Manage usage</a>
              <button className="ghost" autoFocus onClick={() => setWelcome(false)}>Got it</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
