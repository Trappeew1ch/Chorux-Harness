import { routineStatus } from "./routine-status";
import { useEffect, useRef, useState } from "react";
import {
  BellRing, ChevronDown, Clock, Link2, Pause, Play, Plus, RefreshCw, Sparkles, Terminal, Trash2,
} from "lucide-react";
import { api } from "./api";
import type { Automation, AutomationScheduleKind, BotWatch } from "./types";
import { formatDateTime } from "./util";
import { CustomSelect } from "./CustomSelect";

const INTERVALS = [
  { minutes: 5, label: "Every 5 minutes" },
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

const SCHEDULES: Array<{ value: AutomationScheduleKind; label: string }> = [
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "cron", label: "Custom cron" },
];

const ROUTINE_PRESETS = [
  {
    label: "Morning brief",
    name: "Morning research brief",
    scheduleKind: "daily" as AutomationScheduleKind,
    scheduleTime: "09:00",
    precheck: "",
    prompt: "Check primary sources in my tracked domain, summarize key updates overnight, and suggest 2 concrete next actions.",
  },
  {
    label: "Silent patrol",
    name: "Silent change patrol",
    scheduleKind: "hourly" as AutomationScheduleKind,
    scheduleTime: "09:00",
    precheck: "git status --porcelain | grep -q .",
    prompt: "Review uncommitted changes or recent logs cleanly as a draft brief without modifying files.",
  },
  {
    label: "GitHub triage",
    name: "GitHub notifications & PRs",
    scheduleKind: "weekdays" as AutomationScheduleKind,
    scheduleTime: "09:30",
    precheck: "",
    prompt: "Use the Connector tool (github: notifications & my_prs) to summarize unread notifications, review requests, and priority open issues, then suggest 2 concrete next actions.",
  },
  {
    label: "Inbox brief",
    name: "Daily inbox triage",
    scheduleKind: "daily" as AutomationScheduleKind,
    scheduleTime: "09:00",
    precheck: "",
    prompt: "Check unread messages via the connected Mail account (Apple Mail or Gmail Web), group urgent items vs newsletters, and offer to create draft replies.",
  },
  {
    label: "Social mentions",
    name: "Social mentions & feed",
    scheduleKind: "daily" as AutomationScheduleKind,
    scheduleTime: "18:00",
    precheck: "",
    prompt: "Inspect connected social accounts (X / LinkedIn / Reddit) via Browser Vault for unread replies, bookmarks, or high-signal mentions and draft 2 reply ideas.",
  },
];

interface Props {
  botId: string;
  initialPrompt?: string;
  onRunSkill?: (skillName: string) => void;
  onChanged?: () => void;
}

export function BotWatchPanel({ botId, initialPrompt, onRunSkill, onChanged }: Props) {
  const [tab, setTab] = useState<"watch" | "routines">("routines");
  const [watch, setWatch] = useState<BotWatch | null>();
  const [draft, setDraft] = useState<{
    url: string;
    intervalMinutes: number;
    instruction: string;
    autoAnalyze: boolean;
  }>();
  const [pending, setPending] = useState<"save" | "check" | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const requestVersion = useRef(0);

  const [routines, setRoutines] = useState<Automation[]>([]);
  const [skills, setSkills] = useState<Array<{ name: string; description: string }>>([]);
  const [routinesLoading, setRoutinesLoading] = useState(true);
  const [routineError, setRoutineError] = useState("");
  const [creatingRoutine, setCreatingRoutine] = useState(Boolean(initialPrompt));
  const [routineBusy, setRoutineBusy] = useState<string | null>(null);
  const [rName, setRName] = useState("");
  const [rPrompt, setRPrompt] = useState(initialPrompt ?? "");
  const [rKind, setRKind] = useState<AutomationScheduleKind>("daily");
  const [rTime, setRTime] = useState("09:00");
  const [rCron, setRCron] = useState("0 9 * * *");
  const [rPrecheck, setRPrecheck] = useState("");

  useEffect(() => {
    if (!initialPrompt) return;
    setTab("routines");
    setCreatingRoutine(true);
    setRPrompt(initialPrompt);
    if (!rName.trim()) setRName("Scheduled brief");
  }, [initialPrompt]);

  const busy = pending !== null;
  const url = draft?.url ?? watch?.url ?? "";
  const intervalMinutes = draft?.intervalMinutes ?? watch?.intervalMinutes ?? 60;
  const instruction = draft?.instruction ?? watch?.instruction ?? "";
  const autoAnalyze = draft?.autoAnalyze ?? watch?.autoAnalyze ?? true;
  const changed = !watch
    || url.trim() !== watch.url
    || intervalMinutes !== watch.intervalMinutes
    || (instruction.trim() || "") !== (watch.instruction ?? "")
    || autoAnalyze !== (watch.autoAnalyze ?? true);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const load = async () => {
      const version = requestVersion.current;
      try {
        const [watchRes, routinesRes, skillsRes] = await Promise.all([
          api.botWatch(botId, controller.signal),
          api.botRoutines(botId, controller.signal),
          api.botSkills(botId, controller.signal).catch(() => []),
        ]);
        if (controller.signal.aborted || version !== requestVersion.current) return;
        setWatch(watchRes);
        setRoutines(routinesRes);
        setSkills(skillsRes);
        setLoadError("");
        setRoutinesLoading(false);
      } catch (err) {
        if (!controller.signal.aborted && version === requestVersion.current) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setRoutinesLoading(false);
        }
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 12_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [botId, busy]);

  async function actWatch(operation: () => Promise<BotWatch | null>, saved = false) {
    if (busy) return;
    requestVersion.current += 1;
    setPending(saved ? "save" : "check");
    setError("");
    try {
      setWatch(await operation());
      if (saved) setDraft(undefined);
      onChanged?.();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(null); }
  }

  function saveWatch(enabled: boolean) {
    return actWatch(
      () => api.saveBotWatch(botId, {
        url,
        intervalMinutes,
        enabled,
        ...(instruction.trim() ? { instruction: instruction.trim() } : { instruction: undefined }),
        autoAnalyze,
      }),
      true,
    );
  }

  async function submitRoutine(event: React.FormEvent) {
    event.preventDefault();
    if (!rName.trim() || !rPrompt.trim() || routineBusy) return;
    setRoutineBusy("create");
    setRoutineError("");
    try {
      const created = await api.createBotRoutine(botId, {
        name: rName.trim(),
        prompt: rPrompt.trim(),
        scheduleKind: rKind,
        scheduleTime: rTime,
        cron: rKind === "cron" ? rCron.trim() : null,
        precheck: rPrecheck.trim() || null,
        enabled: true,
      });
      setRoutines((prev) => [...prev, created]);
      setRName("");
      setRPrompt("");
      setRPrecheck("");
      setCreatingRoutine(false);
      onChanged?.();
    } catch (err) {
      setRoutineError(err instanceof Error ? err.message : String(err));
    } finally {
      setRoutineBusy(null);
    }
  }

  async function toggleRoutine(routine: Automation) {
    setRoutineBusy(routine.id);
    setRoutineError("");
    try {
      const updated = await api.patchBotRoutine(botId, routine.id, { enabled: !routine.enabled });
      setRoutines((prev) => prev.map((item) => item.id === updated.id ? updated : item));
      onChanged?.();
    } catch (err) { setRoutineError(err instanceof Error ? err.message : String(err)); }
    finally { setRoutineBusy(null); }
  }

  async function runRoutineNow(routineId: string) {
    setRoutineBusy(routineId);
    setRoutineError("");
    try {
      await api.runBotRoutine(botId, routineId);
      onChanged?.();
    } catch (err) { setRoutineError(err instanceof Error ? err.message : String(err)); }
    finally { setRoutineBusy(null); }
  }

  async function removeRoutine(routineId: string) {
    setRoutineBusy(routineId);
    setRoutineError("");
    try {
      await api.deleteBotRoutine(botId, routineId);
      setRoutines((prev) => prev.filter((item) => item.id !== routineId));
      onChanged?.();
    } catch (err) { setRoutineError(err instanceof Error ? err.message : String(err)); }
    finally { setRoutineBusy(null); }
  }

  const activeRoutineCount = routines.filter((r) => r.enabled).length;

  return (
    <div className="bot-inspector-content">
      <div className="bot-subtabs" role="tablist" aria-label="Proactive monitor modes">
        <button type="button" role="tab" aria-selected={tab === "watch"} onClick={() => setTab("watch")}>
          <BellRing size={13} />
          <span>Page watch</span>
          {watch?.enabled && <i className="bot-subtab-dot" aria-hidden="true" />}
        </button>
        <button type="button" role="tab" aria-selected={tab === "routines"} onClick={() => setTab("routines")}>
          <Clock size={13} />
          <span>Routines</span>
          {activeRoutineCount > 0 && <em className="bot-subtab-count">{activeRoutineCount}</em>}
        </button>
      </div>

      {tab === "watch" ? (
        <>
          <p className="bot-watch-intro">
            Polls a public page for zero tokens until text changes, then wakes this bot to brief you proactively.
          </p>
          {watch === undefined && !loadError && <p className="bot-watch-intro" role="status">Loading watch…</p>}
          <form className="bot-watch-form" onSubmit={(event) => { event.preventDefault(); void saveWatch(watch?.enabled ?? true); }}>
            <label>Source URL<span className="bot-watch-field">
              <Link2 size={14} aria-hidden="true" />
              <input type="text" inputMode="url" value={url} placeholder="https://…"
                disabled={busy} maxLength={2048} onChange={(event) => setDraft({ url: event.target.value, intervalMinutes, instruction, autoAnalyze })} />
            </span></label>
            <div className="bot-field">
              <span>Check frequency</span>
              <CustomSelect
                ariaLabel="Check frequency"
                value={String(intervalMinutes)}
                disabled={busy}
                options={INTERVALS.map(({ minutes, label }) => ({ value: String(minutes), label }))}
                onChange={(val) => setDraft({ url, intervalMinutes: Number(val), instruction, autoAnalyze })}
              />
            </div>
            <label>AI focus when changed <span className="bot-optional">Optional</span>
              <textarea rows={2} maxLength={500} value={instruction} disabled={busy}
                placeholder="e.g. Highlight pricing updates, changelog items, or breaking news and suggest next steps."
                onChange={(event) => setDraft({ url, intervalMinutes, instruction: event.target.value, autoAnalyze })} />
            </label>
            <label className="bot-toggle-row">
              <input type="checkbox" checked={autoAnalyze} disabled={busy}
                onChange={(event) => setDraft({ url, intervalMinutes, instruction, autoAnalyze: event.target.checked })} />
              <span>
                <strong>AI analysis on change</strong>
                <small>Wake the bot for a cited takeaway instead of posting raw diff only</small>
              </span>
            </label>
            {changed && <button className="bot-button" type="submit" disabled={busy || !url.trim() || watch === undefined}>
              {pending === "save" ? "Saving…" : watch ? "Save watch" : "Start watching"}
            </button>}
          </form>
          {watch && (
            <div className="bot-watch-status">
              <strong role="status">
                <span className={watch.enabled ? "bot-presence done pulse" : "bot-presence"} />
                {watch.enabled ? "Watching" : "Paused"}
              </strong>
              <dl>
                {watch.enabled && <><dt>Next check</dt><dd>{formatDateTime(watch.nextCheckAt)}</dd></>}
                {watch.lastCheckedAt && <><dt>Last check</dt><dd>{formatDateTime(watch.lastCheckedAt)}</dd></>}
                {watch.outcome && <><dt>Result</dt><dd>{OUTCOMES[watch.outcome]}</dd></>}
              </dl>
              {watch.error && <p className="bot-error">{watch.error}</p>}
              <div className="bot-watch-actions">
                <button className="bot-text-action" type="button" disabled={busy || changed}
                  onClick={() => void saveWatch(!watch.enabled)}>{watch.enabled ? <Pause size={13} /> : <Play size={13} />}{watch.enabled ? "Pause" : "Resume"}</button>
                <button className="bot-text-action" type="button" disabled={busy || changed}
                  onClick={() => void actWatch(() => api.checkBotWatch(botId))}><RefreshCw size={13} />{pending === "check" ? "Checking…" : "Check now"}</button>
              </div>
            </div>
          )}
          {error && <p className="bot-error" role="alert">{error}</p>}
        </>
      ) : (
        <div className="bot-routines">
          <p className="bot-watch-intro">
            Autonomous schedules pinned to this bot. Optional prechecks skip the model (0 tokens) until something changes.
          </p>

          {!creatingRoutine ? (
            <div className="bot-routine-create-bar">
              <button type="button" className="bot-button" onClick={() => setCreatingRoutine(true)}>
                <Plus size={14} /> New routine
              </button>
              <div className="bot-routine-presets">
                {ROUTINE_PRESETS.map((preset) => (
                  <button key={preset.label} type="button" className="bot-preset-chip"
                    onClick={() => {
                      setRName(preset.name);
                      setRPrompt(preset.prompt);
                      setRKind(preset.scheduleKind);
                      setRTime(preset.scheduleTime);
                      setRPrecheck(preset.precheck);
                      setCreatingRoutine(true);
                    }}>
                    <Sparkles size={11} /> {preset.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <form className="bot-watch-form bot-routine-form" onSubmit={(event) => void submitRoutine(event)}>
              <label>Routine name
                <input value={rName} onChange={(e) => setRName(e.target.value)} placeholder="Daily AI & X release digest" maxLength={80} required />
              </label>
              <label>Prompt for {botId ? "this bot" : "bot"}
                <textarea rows={3} value={rPrompt} onChange={(e) => setRPrompt(e.target.value)}
                  placeholder="What should the bot check, draft, or report proactively?" maxLength={4000} required />
              </label>
              <div className="bot-routine-row-2">
                <div className="bot-field">
                  <span>Schedule</span>
                  <CustomSelect
                    ariaLabel="Schedule"
                    value={rKind}
                    options={SCHEDULES.map((item) => ({ value: item.value, label: item.label }))}
                    onChange={(val) => setRKind(val as AutomationScheduleKind)}
                  />
                </div>
                {rKind === "cron" ? (
                  <label>Cron
                    <input value={rCron} onChange={(e) => setRCron(e.target.value)} placeholder="0 9 * * *" />
                  </label>
                ) : rKind !== "hourly" ? (
                  <label>Local time
                    <input type="time" value={rTime} onChange={(e) => setRTime(e.target.value)} />
                  </label>
                ) : <span />}
              </div>
              <label>Zero-token shell precheck <span className="bot-optional">Optional</span>
                <span className="bot-watch-field">
                  <Terminal size={13} aria-hidden="true" />
                  <input value={rPrecheck} onChange={(e) => setRPrecheck(e.target.value)}
                    placeholder="Exit 0 to run LLM; non-zero skips silently" />
                </span>
              </label>
              <div className="bot-profile-actions">
                <button type="submit" className="bot-button" disabled={Boolean(routineBusy) || !rName.trim() || !rPrompt.trim()}>
                  {routineBusy === "create" ? "Saving…" : "Save routine"}
                </button>
                <button type="button" className="bot-text-action" onClick={() => setCreatingRoutine(false)}>Cancel</button>
              </div>
            </form>
          )}

          {routineError && <p className="bot-error" role="alert">{routineError}</p>}

          {routinesLoading ? (
            <p className="bot-panel-empty">Loading routines…</p>
          ) : routines.length ? (
            <ul className="bot-routine-list">
              {routines.map((routine) => (
                <li key={routine.id} className="bot-routine-card">
                  <div className="bot-routine-head">
                    <span className={classNamesDot(routine.enabled, routine.lastOutcome)} />
                    <strong>{routine.name}</strong>
                    <small>{routine.scheduleKind === "cron" ? routine.cron : routine.scheduleKind === "hourly" ? "Hourly" : `${routine.scheduleKind} · ${routine.scheduleTime}`}</small>
                  </div>
                  {routine.mission ? (
                    <>
                      <div className="bot-routine-meta">
                        <span className="bot-tag">{routine.mission.completed && !routine.enabled ? "Completed" :
                          routine.lastOutcome === "running" ? "Working" : !routine.enabled ? "Paused" :
                          routine.mission.waitingForBrowser ? "Continue in Live Browser" :
                          routine.mission.history.at(-1)?.status === "BLOCKED" ? "Needs attention" :
                          routine.mission.kind === "goal" ? "Goal" : "Monitoring"}</span>
                        {routine.mission.strategy === "alternative" && <small>Checking alternatives</small>}
                        {routine.enabled && !routine.mission.waitingForBrowser && routine.lastOutcome !== "running" &&
                          <small>{routine.mission.next ? "Next · " + formatDateTime(routine.mission.next) : "Queued"}</small>}
                      </div>
                      <p className="bot-routine-prompt">{routine.mission.checkpoint || routine.prompt}</p>
                      <details>
                        <summary>Mission and recent checks</summary>
                        <p>{routine.prompt}</p>
                        {routine.mission.history.slice().reverse().map(h => (
                          <p key={h.at}><small>{formatDateTime(h.at)} · {h.status}</small><br />{h.note}</p>
                        ))}
                      </details>
                    </>
                  ) : <p className="bot-routine-prompt">{routine.prompt}</p>}
                  <div className="bot-routine-meta">
                    {routine.precheck && <span className="bot-tag">0-token precheck</span>}
                    {routine.lastOutcome && <span className={`bot-tag outcome-${routine.lastOutcome}`}>{routineStatus(routine.lastOutcome)}</span>}
                    {routine.lastRunAt > 0 && <time>{formatDateTime(routine.lastRunAt)}</time>}
                  </div>
                  {routine.lastError && <p className="bot-error">{routine.lastError}</p>}
                  <div className="bot-watch-actions">
                    <button type="button" className="bot-text-action" disabled={Boolean(routineBusy)} onClick={() => void toggleRoutine(routine)}>
                      {routine.enabled ? <Pause size={12} /> : <Play size={12} />}
                      {routine.enabled ? "Pause" : "Resume"}
                    </button>
                    <button type="button" className="bot-text-action" disabled={Boolean(routineBusy)} onClick={() => void runRoutineNow(routine.id)}>
                      <RefreshCw size={12} /> {routine.lastOutcome?.startsWith("needs_") ? "Resume after sign-in or verification" : "Run now"}
                    </button>
                    <button type="button" className="bot-danger" disabled={Boolean(routineBusy)} onClick={() => void removeRoutine(routine.id)}>
                      <Trash2 size={12} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : !creatingRoutine && (
            <p className="bot-panel-empty">No scheduled routines yet. Add a morning brief or silent monitor above.</p>
          )}

          {skills.length > 0 && (
            <div className="bot-skills-section">
              <div className="bot-section-head">
                <span>Saved Skills & Playbooks</span>
                <em>{skills.length}</em>
              </div>
              <ul className="bot-skill-list">
                {skills.slice(0, 8).map((skill) => (
                  <li key={skill.name} className="bot-skill-item">
                    <div>
                      <strong>/{skill.name}</strong>
                      <span>{skill.description}</span>
                    </div>
                    {onRunSkill && (
                      <button type="button" className="bot-text-action" onClick={() => onRunSkill(skill.name)}>
                        Use
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {loadError && <p className="bot-error" role="alert">{loadError}</p>}
    </div>
  );
}

function classNamesDot(enabled: boolean, outcome: string | null) {
  if (!enabled) return "bot-presence";
  if (outcome === "failed") return "bot-presence attention";
  if (outcome === "running") return "bot-presence working";
  return "bot-presence done";
}
