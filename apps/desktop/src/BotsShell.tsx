import { useEffect, useState } from "react";
import { PanelLeft } from "lucide-react";
import { api } from "./api";
import type { BotProfile, Session } from "./types";
import { classNames, timeAgo } from "./util";

/* ------------------------------------------------------------------ */
/* Bots shell: original round SVG bots with eyes, profile list, runs    */
/* ------------------------------------------------------------------ */

interface Props {
  sessions: Session[];
  activeSessionId?: string;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  /** Notifies the app that a bot run started, so the draft can be kept warm. */
  onRunResult?: (botId: string, sessionId: string) => void;
  onError?: (message: string) => void;
}

/**
 * Deterministic per-bot face. The palette, shapes and composition are
 * original Chorux artwork: a soft round body with a gradient hull, two eyes
 * that can look, blink or sleep, a mouth for the "working" mood, plus a role
 * badge that doubles as an antenna.
 */
const BOT_PALETTE: Record<string, { hull: [string, string]; glow: string; badge: string }> = {
  research: { hull: ["#5b8bd6", "#31548f"], glow: "rgba(91,139,214,.45)", badge: "#8fd0ff" },
  custom: { hull: ["#8f7bd6", "#53418f"], glow: "rgba(143,123,214,.45)", badge: "#c0a9ff" },
};
const FALLBACK_PALETTE = BOT_PALETTE.custom;

function paletteFor(role: string) {
  return BOT_PALETTE[role] ?? FALLBACK_PALETTE;
}

function BotFace({ bot, mood = "idle", size = 34 }: { bot: BotProfile; mood?: "idle" | "working" | "sleep"; size?: number }) {
  const palette = paletteFor(bot.role);
  const sleeping = mood === "sleep";
  const working = mood === "working";
  const eyeR = 3.1;
  const eyeGap = 8.2;
  const eyeY = -1.5;
  const eyes = sleeping
    ? [
      <path key="l" d={`M ${-eyeGap - eyeR} ${eyeY} q ${eyeR} ${-eyeR * 0.9} ${eyeR * 2} 0`} />,
      <path key="r" d={`M ${eyeGap - eyeR} ${eyeY} q ${eyeR} ${-eyeR * 0.9} ${eyeR * 2} 0`} />,
    ]
    : [
      <circle key="l" cx={-eyeGap} cy={eyeY} r={eyeR} />,
      <circle key="r" cx={eyeGap} cy={eyeY} r={eyeR} />,
    ];
  const mouth = working
    ? <path d="M -4.6 6.4 q 4.6 3.4 9.2 0" />
    : <path d="M -3.4 6.6 q 3.4 2.2 6.8 0" />;
  return (
    <svg
      className={classNames("bot-face", working && "working", sleeping && "sleeping")}
      viewBox="-20 -20 40 40"
      width={size}
      height={size}
      role="img"
      aria-label={`${bot.name} bot`}
    >
      <defs>
        <radialGradient id={`hull-${bot.id}`} cx="38%" cy="30%" r="80%">
          <stop offset="0%" stopColor={palette.hull[0]} />
          <stop offset="100%" stopColor={palette.hull[1]} />
        </radialGradient>
      </defs>
      <circle cx="0" cy="0" r="15.5" fill={`url(#hull-${bot.id})`} stroke="rgba(255,255,255,.28)" strokeWidth="1.1" />
      <ellipse cx="-5" cy="-7.5" rx="5.4" ry="3" fill="rgba(255,255,255,.20)" transform="rotate(-18 -5 -7.5)" />
      <g className="bot-face-eyes" fill="#101418" stroke="none">{eyes}</g>
      <g className="bot-face-mouth" fill="none" stroke="#101418" strokeWidth="1.4" strokeLinecap="round">{mouth}</g>
      <g transform={`translate(0 -15.5) rotate(${working ? -14 : -6})`}>
        <line x1="0" y1="0" x2="0" y2="-4.6" stroke={palette.badge} strokeWidth="1.3" strokeLinecap="round" />
        <circle cx="0" cy="-6.2" r="2.1" fill={palette.badge} className="bot-face-antenna" />
      </g>
    </svg>
  );
}

function botStatus(session: Session | undefined): { label: string; tone: "working" | "attention" | "done" | "idle" } {
  const status = session?.status ?? "idle";
  if (status === "working") return { label: "Working", tone: "working" };
  if (status === "attention") return { label: "Needs input", tone: "attention" };
  if (status === "done") return { label: "Has new output", tone: "done" };
  return { label: session ? "Idle" : "Not started", tone: "idle" };
}

export function BotsShell(props: Props) {
  const [bots, setBots] = useState<BotProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [question, setQuestion] = useState("");
  const [running, setRunning] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState("research");
  const [notesDraft, setNotesDraft] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState(false);

  async function refreshBots() {
    try {
      setBots(await api.bots());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => { void refreshBots(); }, []);

  const active = bots?.find((bot) => bot.id === selected) ?? bots?.find((bot) => bot.role === "research") ?? null;
  const activeSession = active?.sessionId ? props.sessions.find((session) => session.id === active.sessionId) : undefined;
  const status = botStatus(activeSession);

  async function run() {
    if (!active || !url.trim()) return;
    setRunning(active.id);
    try {
      const { sessionId } = await api.runBot(active.id, { url: url.trim(), question: question.trim() || undefined });
      await refreshBots();
      setUrl("");
      setQuestion("");
      props.onRunResult?.(active.id, sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      props.onError?.(message);
    } finally {
      setRunning(null);
    }
  }

  async function saveNotes() {
    if (!active || notesDraft === null) return;
    const trimmed = notesDraft.trim();
    if (trimmed === (active.notes ?? "").trim()) { setNotesDraft(null); return; }
    setSavingNotes(true);
    try {
      const bot = await api.patchBot(active.id, { notes: trimmed || null });
      setBots((prev) => (prev ?? []).map((item) => item.id === bot.id ? bot : item));
      setNotesDraft(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      props.onError?.(message);
    } finally {
      setSavingNotes(false);
    }
  }

  async function createBot() {
    if (!newName.trim()) return;
    setCreating(true);
    try {
      const bot = await api.createBot({ name: newName.trim(), role: newRole.trim() || "research" });
      setBots(await api.bots());
      setSelected(bot.id);
      setNewName("");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      props.onError?.(message);
    } finally {
      setCreating(false);
    }
  }

  async function removeBot(bot: BotProfile) {
    try {
      await api.deleteBot(bot.id);
      if (selected === bot.id) setSelected(null);
      await refreshBots();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      props.onError?.(message);
    }
  }

  return (
    <section className="bots-shell" aria-label="Bots">
      <header className="bots-head">
        {props.onShowSidebar && (
          <button type="button" className="icon-btn" title="Show sessions" aria-label="Show sessions" onClick={props.onShowSidebar}>
            <PanelLeft size={15} />
          </button>
        )}
        <div className="bots-head-copy">
          <div className="bots-eyebrow">Bots</div>
          <h2>Your bot crew</h2>
          <p>Long-lived profiles with one continuous chat each. Runs, statuses and results live in the ordinary Chorux chat.</p>
        </div>
      </header>

      {error && <div className="bots-error" role="alert">{error}</div>}

      <div className="bots-layout">
        <ul className="bots-list">
          {(bots ?? []).map((bot) => {
            const session = bot.sessionId ? props.sessions.find((s) => s.id === bot.sessionId) : undefined;
            const info = botStatus(session);
            const mood = info.tone === "working" ? "working" : info.tone === "idle" ? "sleep" : "idle";
            return (
              <li key={bot.id}>
                <button
                  className={classNames("bots-row", active?.id === bot.id && "active")}
                  onClick={() => setSelected(bot.id)}
                >
                  <BotFace bot={bot} mood={mood} />
                  <span className="bots-row-copy">
                    <span className="bots-row-name">{bot.name}</span>
                    <span className="bots-row-role">
                      {bot.role}
                      {session ? ` · ${timeAgo(session.updatedAt)}` : ""}
                    </span>
                  </span>
                  <span className={classNames("bots-row-status", info.tone)}>{info.label}</span>
                </button>
                {active?.id === bot.id && bot.role !== "research" && (
                  <button className="bots-row-remove" title="Delete bot" onClick={() => void removeBot(bot)}>Delete</button>
                )}
              </li>
            );
          })}
          {!bots && <li className="bots-empty">Loading bots…</li>}
          {bots && !bots.length && <li className="bots-empty">No bots yet. Create one below.</li>}
        </ul>

        {active && (
          <div className="bots-detail">
            <div className="bots-detail-head">
              <BotFace bot={active} mood={status.tone === "working" ? "working" : "idle"} size={56} />
              <div>
                <h3>{active.name}</h3>
                <span className="bots-detail-role">{active.role}{active.model ? ` · ${active.model}` : ""}</span>
              </div>
              <span className={classNames("bots-row-status", status.tone)}>{status.label}</span>
            </div>

            <label className="bots-notes">
              <span className="bots-notes-label">Notes</span>
              <textarea
                value={notesDraft ?? active.notes ?? ""}
                placeholder="What this bot should keep in mind across runs."
                rows={3}
                onChange={(e) => setNotesDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void saveNotes(); }}
              />
              {notesDraft !== null && (
                <span className="bots-notes-actions">
                  <button className="bots-notes-save" disabled={savingNotes} onClick={() => void saveNotes()}>
                    {savingNotes ? "Saving…" : "Save notes"}
                  </button>
                  <button className="bots-notes-cancel" onClick={() => setNotesDraft(null)}>Cancel</button>
                </span>
              )}
            </label>

            <div className="bots-run">
              <label className="bots-run-field">
                <span>Public source URL</span>
                <input
                  value={url}
                  placeholder="https://example.com"
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !running) void run(); }}
                />
              </label>
              <label className="bots-run-field">
                <span>Question (optional)</span>
                <input
                  value={question}
                  placeholder="What should this bot find out?"
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !running) void run(); }}
                />
              </label>
              <div className="bots-run-actions">
                <button
                  className="bots-run-primary"
                  aria-label={`Run ${active.name} bot`}
                  disabled={!url.trim() || running === active.id}
                  onClick={() => void run()}
                >
                  {running === active.id ? "Running…" : "Run bot"}
                </button>
                {activeSession && (
                  <button className="bots-run-open" onClick={() => props.onOpenChat(activeSession.id)}>
                    Open chat
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      <form
        className="bots-new"
        onSubmit={(e) => { e.preventDefault(); void createBot(); }}
      >
        <div className="bots-eyebrow">New bot</div>
        <div className="bots-new-row">
          <input
            value={newName}
            placeholder="Name"
            onChange={(e) => setNewName(e.target.value)}
            aria-label="Bot name"
          />
          <input
            value={newRole}
            placeholder="Role (research, ops…)"
            onChange={(e) => setNewRole(e.target.value)}
            aria-label="Bot role"
          />
          <button type="submit" disabled={!newName.trim() || creating}>{creating ? "Adding…" : "Add bot"}</button>
        </div>
      </form>
    </section>
  );
}

export { BotFace };
