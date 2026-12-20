import { routineStatus } from "./routine-status";
import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, CalendarClock, Clock, Pause, Play, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { api } from "./api";
import { BotFace } from "./BotFace";
import { CustomSelect } from "./CustomSelect";
import type { Automation, AutomationScheduleKind, BotProfile } from "./types";
import type { BotAppearance } from "../../../packages/core/src/bot-identity";
import { formatDateTime } from "./util";

type BotAutomationItem = Automation & {
  botId: string;
  botName: string;
  botRole: string;
  botAppearance: BotAppearance;
};

type ProactiveItem = {
  botId: string;
  botName: string;
  botRole: string;
  botAppearance: BotAppearance;
  enabled: boolean;
  intervalMinutes: number;
  focus?: string;
  lastCheckedAt?: number;
  lastProactiveAt?: number;
  lastOutcome?: string;
};

const SCHEDULES: Array<{ value: AutomationScheduleKind; label: string }> = [
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "cron", label: "Custom cron" },
];

function scheduleSummary(item: Automation): string {
  if (item.scheduleKind === "hourly") return "Every hour";
  if (item.scheduleKind === "daily") return `Daily · ${item.scheduleTime}`;
  if (item.scheduleKind === "weekdays") return `Weekdays · ${item.scheduleTime}`;
  if (item.scheduleKind === "weekly") return `Weekly · ${item.scheduleTime}`;
  return item.cron ? `Cron · ${item.cron}` : "Custom cron";
}

function intervalLabel(minutes: number): string {
  if (minutes < 60) return `Every ${minutes}m`;
  return `Every ${minutes / 60}h`;
}

export function BotsAutomationsView({
  bots,
  onOpenBot,
  onCountChange,
}: {
  bots: BotProfile[];
  onOpenBot: (botId: string) => void;
  onCountChange?: (count: number) => void;
}) {
  const [automations, setAutomations] = useState<BotAutomationItem[]>([]);
  const [proactive, setProactive] = useState<ProactiveItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [proactiveFeedback, setProactiveFeedback] = useState<Record<string, { outcome: string; summary: string }>>({});
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);

  const [botId, setBotId] = useState(bots[0]?.id ?? "");
  const [name, setName] = useState("");
  const [missionKind, setMissionKind] = useState<"scheduled" | "goal" | "monitor">("scheduled");
  const [kind, setKind] = useState<AutomationScheduleKind>("daily");
  const [time, setTime] = useState("09:00");
  const [cron, setCron] = useState("0 */3 * * *");
  const [prompt, setPrompt] = useState("");

  useEffect(() => {
    if (!botId && bots[0]?.id) setBotId(bots[0].id);
  }, [bots, botId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError("");
    try {
      const res = await api.botAutomations(signal);
      setAutomations(res.automations);
      setProactive(res.proactive);
      onCountChange?.(res.automations.filter((a) => a.enabled).length);
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "Could not load bot automations.");
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer = window.setInterval(() => void load(controller.signal), 8_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [load]);

  async function createRoutine(event: React.FormEvent) {
    event.preventDefault();
    if (!botId || !name.trim() || !prompt.trim()) return;
    setBusyId("create");
    setError("");
    try {
      await api.createBotRoutine(botId, {
        name: name.trim(),
        missionKind: missionKind === "scheduled" ? undefined : missionKind,
        prompt: prompt.trim(),
        scheduleKind: kind,
        scheduleTime: time.trim() || "09:00",
        ...(kind === "cron" ? { cron: cron.trim() } : {}),
        enabled: true,
      });
      setName("");
      setPrompt("");
      setCreating(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create routine.");
    } finally {
      setBusyId(null);
    }
  }

  async function toggleEnabled(item: BotAutomationItem) {
    setBusyId(item.id);
    setError("");
    try {
      await api.patchBotRoutine(item.botId, item.id, { enabled: !item.enabled });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update routine.");
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(item: BotAutomationItem) {
    setBusyId(item.id);
    setError("");
    try {
      await api.runBotRoutine(item.botId, item.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start routine.");
    } finally {
      setBusyId(null);
    }
  }

  async function removeRoutine(item: BotAutomationItem) {
    setBusyId(item.id);
    setError("");
    try {
      await api.deleteBotRoutine(item.botId, item.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete routine.");
    } finally {
      setBusyId(null);
    }
  }

  async function runProactiveCheck(targetBotId: string) {
    setBusyId(`proactive:${targetBotId}`);
    setError("");
    try {
      const res = await api.checkBotProactive(targetBotId);
      setProactiveFeedback((prev) => ({
        ...prev,
        [targetBotId]: { outcome: res.outcome, summary: res.summary },
      }));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not run proactive check.");
    } finally {
      setBusyId(null);
    }
  }

  const enabledProactive = proactive.filter((p) => p.enabled);

  return (
    <div className="bots-automations-view">
      <header className="bots-automations-head">
        <div>
          <div className="bots-automations-title-row">
            <CalendarClock size={18} />
            <h1>Automations</h1>
          </div>
          <p>Track goals, ongoing monitoring and scheduled work across your team.</p>
        </div>
        <div className="bots-automations-head-actions">
          <button
            type="button"
            className="ghost-mini"
            onClick={() => void load()}
            disabled={loading}
            title="Refresh automations"
          >
            <RefreshCw size={13} /> Refresh
          </button>
          {bots.length > 0 && (
            <button
              type="button"
              className="primary-mini"
              onClick={() => setCreating((v) => !v)}
            >
              <Plus size={13} /> {creating ? "Close" : "New routine"}
            </button>
          )}
        </div>
      </header>

      {error && <p className="bot-error" role="alert">{error}</p>}

      {creating && bots.length > 0 && (
        <form className="bots-automations-form" onSubmit={(e) => void createRoutine(e)}>
          <div className="bots-automations-form-grid">
            <div className="bot-field">
              <span>Bot</span>
              <CustomSelect
                ariaLabel="Bot"
                value={botId}
                options={bots.map((b) => ({ value: b.id, label: `${b.name} (${b.role})` }))}
                onChange={(val) => setBotId(val)}
              />
            </div>
            <div className="bot-field">
              <span>Work type</span>
              <CustomSelect ariaLabel="Work type" value={missionKind}
                options={[
                  { value: "scheduled", label: "Scheduled only" },
                  { value: "monitor", label: "Start now · Monitor" },
                  { value: "goal", label: "Start now · Until complete" },
                ]}
                onChange={value => {
                  setMissionKind(value as typeof missionKind);
                  if (value !== "scheduled") setKind("hourly");
                }}
              />
            </div>
            <label>
              <span>Name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Weekly project check"
                required
              />
            </label>
            <div className="bot-field">
              <span>Schedule</span>
              <CustomSelect
                ariaLabel="Schedule"
                value={kind}
                options={SCHEDULES.map((s) => ({ value: s.value, label: s.label }))}
                onChange={(val) => setKind(val as AutomationScheduleKind)}
              />
            </div>
            {kind === "cron" ? (
              <label>
                <span>Cron expression</span>
                <input
                  type="text"
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  placeholder="0 */3 * * *"
                  required
                />
              </label>
            ) : kind !== "hourly" ? (
              <label>
                <span>Time (24h)</span>
                <input
                  type="time"
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                  required
                />
              </label>
            ) : null}
          </div>
          <label className="bots-automations-prompt-label">
            <span>What should the bot do?</span>
            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the goal, what counts as success and when you want to hear from the bot…"
              required
            />
          </label>
          <div className="bots-automations-form-foot">
            <button type="button" className="ghost-mini" onClick={() => setCreating(false)}>Cancel</button>
            <button type="submit" className="primary-mini" disabled={busyId === "create"}>
              {busyId === "create" ? "Creating…" : "Create routine"}
            </button>
          </div>
        </form>
      )}

      <section className="bots-automations-section">
        <div className="bots-automations-section-head">
          <h2>Missions and routines</h2>
          <span>{automations.filter((a) => a.enabled).length} active · {automations.length} total</span>
        </div>

        {loading ? (
          <div className="bots-automations-empty">Loading routines…</div>
        ) : automations.length === 0 ? (
          <div className="bots-automations-empty">
            <Clock size={20} />
            <strong>No scheduled routines yet</strong>
            <p>Ask Chief or any bot to set up recurring work (posting, commenting, monitoring), or click New routine above.</p>
          </div>
        ) : (
          <div className="bots-automations-list">
            {automations.map((item) => {
              const isBusy = busyId === item.id;
              return (
                <article key={item.id} className={`bots-automation-card ${item.enabled ? "" : "paused"}`}>
                  <div className="bots-automation-main">
                    <BotFace appearance={item.botAppearance} size={30} />
                    <div className="bots-automation-body">
                      <div className="bots-automation-top">
                        <strong>{item.name}</strong>
                        <span className="bots-automation-pill">{item.botName}</span>
                        <span className="bots-automation-pill muted">{scheduleSummary(item)}</span>
                        {item.mission && <span className="bots-automation-pill">
                          {!item.enabled ? item.mission.completed ? "Completed" : "Paused" :
                            item.lastOutcome === "running" ? "Working" :
                            item.mission.waitingForBrowser ? "Continue in Live Browser" :
                            item.mission.history.at(-1)?.status === "BLOCKED" ? "Needs attention" :
                            item.mission.kind === "goal" ? "Goal" : "Monitoring"}
                        </span>}
                        {!item.enabled && !item.mission && <span className="bots-automation-pill paused">Paused</span>}
                      </div>
                      <p className="bots-automation-prompt" title={item.prompt}>{item.mission?.checkpoint || item.prompt}</p>
                      <div className="bots-automation-meta">
                        <span>
                          {item.lastRunAt ? `Last run: ${formatDateTime(item.lastRunAt)}` : "Not run yet"}
                        </span>
                        {item.mission?.next && item.lastOutcome !== "running" ? <span>Next · {formatDateTime(item.mission.next)}</span> : null}
                        {item.lastOutcome && <span>Outcome: {routineStatus(item.lastOutcome)}</span>}
                        {item.lastError && <span className="bots-automation-err">{item.lastError}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="bots-automation-actions">
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={isBusy}
                      onClick={() => void runNow(item)}
                      title="Run now"
                    >
                      <Play size={12} /> Run
                    </button>
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={isBusy}
                      onClick={() => void toggleEnabled(item)}
                      title={item.enabled ? "Pause routine" : "Resume routine"}
                    >
                      {item.enabled ? <><Pause size={12} /> Pause</> : <><Play size={12} /> Resume</>}
                    </button>
                    <button
                      type="button"
                      className="ghost-mini"
                      onClick={() => onOpenBot(item.botId)}
                      title={`Open ${item.botName}`}
                    >
                      Open <ArrowUpRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="ghost-mini danger"
                      disabled={isBusy}
                      onClick={() => void removeRoutine(item)}
                      aria-label={`Delete ${item.name}`}
                      title="Delete routine"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {enabledProactive.length > 0 && (
        <section className="bots-automations-section">
          <div className="bots-automations-section-head">
            <h2><Sparkles size={14} /> Proactive autopilot</h2>
            <span>{enabledProactive.length} enabled</span>
          </div>
          <div className="bots-proactive-grid">
            {enabledProactive.map((p) => {
              const fb = proactiveFeedback[p.botId];
              const checking = busyId === `proactive:${p.botId}`;
              return (
                <div key={p.botId} className="bots-proactive-card">
                  <div className="bots-proactive-top">
                    <button
                      type="button"
                      className="bots-proactive-open"
                      onClick={() => onOpenBot(p.botId)}
                    >
                      <BotFace appearance={p.botAppearance} size={26} />
                      <div className="bots-proactive-info">
                        <div className="bots-proactive-head">
                          <strong>{p.botName}</strong>
                          <span>{intervalLabel(p.intervalMinutes)}</span>
                        </div>
                        <p>{p.focus || "Proactive workspace & account sweep"}</p>
                        <small>
                          {p.lastCheckedAt ? `Checked ${formatDateTime(p.lastCheckedAt)}` : "Scheduled"}
                          {p.lastOutcome ? ` · ${p.lastOutcome}` : ""}
                        </small>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={checking}
                      onClick={() => void runProactiveCheck(p.botId)}
                      title="Run proactive check now"
                    >
                      <Play size={11} /> {checking ? "Checking…" : "Check now"}
                    </button>
                  </div>
                  {fb && (
                    <div className="bots-proactive-result">
                      <strong>{fb.outcome}:</strong> {fb.summary}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
