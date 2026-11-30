import { useEffect, useRef, useState } from "react";
import { ChevronDown, Link2, Pause, Play, RefreshCw } from "lucide-react";
import { api } from "./api";
import type { BotWatch } from "./types";
import { formatDateTime } from "./util";

const INTERVALS = [
  { minutes: 15, label: "Every 15 minutes" },
  { minutes: 60, label: "Hourly" },
  { minutes: 360, label: "Every 6 hours" },
  { minutes: 1440, label: "Daily" },
];
const OUTCOMES: Record<NonNullable<BotWatch["outcome"]>, string> = {
  baseline: "First snapshot saved",
  unchanged: "No change",
  changed: "Change posted to chat",
  error: "Check failed",
};

export function BotWatchPanel({ botId }: { botId: string }) {
  const [watch, setWatch] = useState<BotWatch | null>();
  const [draft, setDraft] = useState<{ url: string; intervalMinutes: number }>();
  const [pending, setPending] = useState<"save" | "check" | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const requestVersion = useRef(0);
  const busy = pending !== null;
  const url = draft?.url ?? watch?.url ?? "";
  const intervalMinutes = draft?.intervalMinutes ?? watch?.intervalMinutes ?? 60;
  const changed = !watch || url.trim() !== watch.url || intervalMinutes !== watch.intervalMinutes;

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const load = async () => {
      const version = requestVersion.current;
      try {
        const result = await api.botWatch(botId, controller.signal);
        if (controller.signal.aborted || version !== requestVersion.current) return;
        setWatch(result);
        setLoadError("");
      } catch (err) {
        if (!controller.signal.aborted && version === requestVersion.current) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 12_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [botId, busy]);

  async function act(operation: () => Promise<BotWatch | null>, saved = false) {
    if (busy) return;
    requestVersion.current += 1;
    setPending(saved ? "save" : "check");
    setError("");
    try {
      setWatch(await operation());
      if (saved) setDraft(undefined);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(null); }
  }

  function save(enabled: boolean) {
    return act(() => api.saveBotWatch(botId, { url, intervalMinutes, enabled }), true);
  }

  return (
    <div className="bot-inspector-content">
      <p className="bot-watch-intro">Chorux checks a public page while it’s running and posts changes in this conversation.</p>
      {watch === undefined && !loadError && <p className="bot-watch-intro" role="status">Loading watch…</p>}
      <form className="bot-watch-form" onSubmit={(event) => { event.preventDefault(); void save(watch?.enabled ?? true); }}>
        <label>Source URL<span className="bot-watch-field">
          <Link2 size={14} aria-hidden="true" />
          <input type="text" inputMode="url" value={url} placeholder="https://…"
            disabled={busy} maxLength={2048} onChange={(event) => setDraft({ url: event.target.value, intervalMinutes })} />
        </span></label>
        <label>Check frequency<span className="bot-watch-field bot-watch-select">
          <select value={intervalMinutes} disabled={busy}
            onChange={(event) => setDraft({ url, intervalMinutes: Number(event.target.value) })}>
            {INTERVALS.map(({ minutes, label }) => <option key={minutes} value={minutes}>{label}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span></label>
        {changed && <button className="bot-button" type="submit" disabled={busy || !url.trim() || watch === undefined}>
          {pending === "save" ? "Saving…" : watch ? "Save watch" : "Start watching"}
        </button>}
      </form>
      {watch && (
        <div className="bot-watch-status">
          <strong role="status"><span className={watch.enabled ? "bot-presence done" : "bot-presence"} />{watch.enabled ? "Watching" : "Paused"}</strong>
          <dl>
            {watch.enabled && <><dt>Next check</dt><dd>{formatDateTime(watch.nextCheckAt)}</dd></>}
            {watch.lastCheckedAt && <><dt>Last check</dt><dd>{formatDateTime(watch.lastCheckedAt)}</dd></>}
            {watch.outcome && <><dt>Result</dt><dd>{OUTCOMES[watch.outcome]}</dd></>}
          </dl>
          {watch.error && <p className="bot-error">{watch.error}</p>}
          <div className="bot-watch-actions">
            <button className="bot-text-action" type="button" disabled={busy || changed}
              onClick={() => void save(!watch.enabled)}>{watch.enabled ? <Pause size={13} /> : <Play size={13} />}{watch.enabled ? "Pause" : "Resume"}</button>
            <button className="bot-text-action" type="button" disabled={busy || changed}
              onClick={() => void act(() => api.checkBotWatch(botId))}><RefreshCw size={13} />{pending === "check" ? "Checking…" : "Check now"}</button>
          </div>
        </div>
      )}
      {error && <p className="bot-error" role="alert">{error}</p>}
      {loadError && <p className="bot-error" role="alert">{loadError}</p>}
    </div>
  );
}
