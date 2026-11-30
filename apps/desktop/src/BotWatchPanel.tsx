import { useEffect, useState } from "react";
import { Pause, Play, RefreshCw } from "lucide-react";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const url = draft?.url ?? watch?.url ?? "";
  const intervalMinutes = draft?.intervalMinutes ?? watch?.intervalMinutes ?? 60;
  const changed = !watch || url.trim() !== watch.url || intervalMinutes !== watch.intervalMinutes;

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api.botWatch(botId, controller.signal);
        if (!controller.signal.aborted) setWatch(result);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 12_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [botId]);

  async function act(operation: () => Promise<BotWatch | null>, saved = false) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setWatch(await operation());
      if (saved) setDraft(undefined);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  function save(enabled: boolean) {
    return act(() => api.saveBotWatch(botId, { url, intervalMinutes, enabled }), true);
  }

  return (
    <div className="bot-inspector-content">
      <p className="bot-watch-intro">Watch a public page for changes. Updates appear here in the conversation while Chorux is running.</p>
      <form className="bot-watch-form" onSubmit={(event) => { event.preventDefault(); void save(watch?.enabled ?? true); }}>
        <label>Source URL<input type="text" inputMode="url" value={url} placeholder="https://…"
          disabled={busy} maxLength={2048} onChange={(event) => setDraft({ url: event.target.value, intervalMinutes })} /></label>
        <label>Check frequency<select value={intervalMinutes} disabled={busy}
          onChange={(event) => setDraft({ url, intervalMinutes: Number(event.target.value) })}>
          {INTERVALS.map(({ minutes, label }) => <option key={minutes} value={minutes}>{label}</option>)}
        </select></label>
        {changed && <button className="bot-button" type="submit" disabled={busy || !url.trim() || watch === undefined}>
          {watch ? "Save watch" : "Start watching"}
        </button>}
      </form>
      {watch && (
        <div className="bot-watch-status">
          <strong role="status">{watch.enabled ? "Watching" : "Paused"}</strong>
          {watch.enabled && <p>Next check {formatDateTime(watch.nextCheckAt)}</p>}
          {watch.lastCheckedAt && <p>Last check {formatDateTime(watch.lastCheckedAt)}{watch.outcome ? " · " + OUTCOMES[watch.outcome] : ""}</p>}
          {watch.error && <p className="bot-error">{watch.error}</p>}
          <div className="bot-watch-actions">
            <button className="bot-text-action" type="button" disabled={busy || changed}
              onClick={() => void save(!watch.enabled)}>{watch.enabled ? <Pause size={13} /> : <Play size={13} />}{watch.enabled ? "Pause" : "Resume"}</button>
            <button className="bot-text-action" type="button" disabled={busy || changed}
              onClick={() => void act(() => api.checkBotWatch(botId))}><RefreshCw size={13} />Check now</button>
          </div>
        </div>
      )}
      {error && <p className="bot-error" role="alert">{error}</p>}
    </div>
  );
}
