import { availableBotAppearance, botAppearance, type BotAppearance } from "../../../packages/core/src/bot-identity";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import {
  Activity, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BookOpen, Check, ChevronDown, CircleAlert,
  Clock3, LoaderCircle, PanelLeft, Plus, Radar, ScanSearch, Settings2, Square, X,
} from "lucide-react";
import { api } from "./api";
import { BotWatchPanel } from "./BotWatchPanel";
import { Markdown } from "./Markdown";
import type { BotProfile, ChatMessage, NewBotProfile, Session, SessionDetail, SwarmWorker } from "./types";
import { classNames, timeAgo } from "./util";

interface RosterProps {
  bots: BotProfile[] | null;
  activeId?: string;
  sessions: Session[];
  loadError?: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRetry: () => void;
  compact?: boolean;
}

interface Props {
  bot?: BotProfile;
  bots: BotProfile[];
  session?: Session;
  compactRoster?: React.ReactNode;
  creating: boolean;
  onCreate: (profile: NewBotProfile) => Promise<void>;
  onCloseCreate: () => void;
  onSave: (id: string, notes: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  onRunResult: (botId: string, sessionId: string) => void;
}

const SHAPES: Record<BotAppearance["shape"], string> = {
  round: "M48 6a42 42 0 1 1 0 84a42 42 0 1 1 0-84Z",
  square: "M48 8C79 8 88 17 88 48S79 88 48 88 8 79 8 48 17 8 48 8Z",
  triangle: "M36 13c5-10 19-10 24 0l27 46c8 14-2 26-15 26H24C11 85 1 73 9 59Z",
  diamond: "M35 12q13-11 26 0l23 22q14 14 0 28L61 84q-13 11-26 0L12 62q-14-14 0-28Z",
};

const FACES = {
  calm: { eyes: "M38 39v9m20-9v9", smile: "M45 58q3 3 6 0", y: 0 },
  side: { eyes: "M44 39v9m16-9v9", smile: "M49 57q3 3 6 0", y: 1 },
  bright: { eyes: "M38 41v6m20-7v9", smile: "M43 57q5 6 10 0", y: 6 },
  focused: { eyes: "M37 40l4 6m18-6-4 6", smile: "M46 58h4", y: 0 },
};

function portraitColor(appearance: BotAppearance): CSSProperties {
  return { "--bot-portrait": `hsl(${appearance.hue} 70% 68%)` } as CSSProperties;
}

function BotFace({ appearance, working = false, size = 36 }: { appearance: BotAppearance; working?: boolean; size?: number }) {
  const gradient = useId();
  const shine = useId();
  const { hue, shape, gaze } = appearance;
  const face = FACES[gaze];
  return (
    <svg className={classNames("bot-orb", working && "working")} viewBox="0 0 96 96"
      width={size} height={size} aria-hidden="true" data-shape={shape} data-gaze={gaze} data-hue={hue.toFixed(2)}>
      <defs>
        <radialGradient id={gradient} cx=".32" cy=".19" r=".86">
          <stop stopColor={`hsl(${hue} 80% 87%)`} />
          <stop offset=".53" stopColor={`hsl(${hue} 66% 66%)`} />
          <stop offset="1" stopColor={`hsl(${hue} 51% 45%)`} />
        </radialGradient>
        <linearGradient id={shine} x2=".7" y2="1">
          <stop stopColor="#fff" stopOpacity=".58" />
          <stop offset=".6" stopColor="#fff" stopOpacity=".06" />
          <stop offset="1" stopColor="#fff" stopOpacity=".22" />
        </linearGradient>
      </defs>
      <path d={SHAPES[shape]} fill={`url(#${gradient})`} stroke={`url(#${shine})`} strokeWidth="1.7" />
      <g transform={`translate(0 ${face.y})`} fill="none" stroke="#202537" strokeLinecap="round">
        <path className="bot-orb-eyes" d={face.eyes} strokeWidth="7" />
        <path d={face.smile} strokeWidth="2" />
      </g>
    </svg>
  );
}

function presence(session?: Session, detail?: SessionDetail | null) {
  if (session?.status === "attention") return { label: "Needs input", tone: "attention" };
  if (detail?.running || session?.status === "working") return { label: "Working", tone: "working" };
  if (session?.unread && session.meta.lastStatus === "watch_update") return { label: "Watch update", tone: "done" };
  if (detail?.swarm?.state === "cancelled" || detail?.swarm?.error === "Aborted by user")
    return { label: "Stopped", tone: "idle" };
  if (detail?.swarm?.state === "failed" || session?.meta.lastStatus === "error")
    return { label: "Run failed", tone: "attention" };
  if (session?.status === "done") return { label: "Result ready", tone: "done" };
  return { label: "Ready", tone: "idle" };
}

export function BotsRoster({ bots, activeId, sessions, loadError, onSelect, onCreate, onRetry, compact }: RosterProps) {
  return (
    <nav className={classNames("bot-roster", compact && "compact")} aria-label="Bots">
      {!compact && (
        <div className="bot-roster-head">
          <h2>Your bots</h2>
          <button type="button" aria-label="New bot" title="New bot" onClick={onCreate}><Plus size={15} /></button>
        </div>
      )}
      {loadError ? (
        <button type="button" className="bot-text-action" onClick={onRetry}>Retry loading bots</button>
      ) : !bots ? (
        <p className="bot-roster-empty" role="status">Loading bots…</p>
      ) : bots.length ? (
        <ul className="bot-roster-list">
          {bots.map((bot) => {
            const session = sessions.find((item) => item.id === bot.sessionId)
              ?? sessions.find((item) => item.meta.kind === "bot" && item.meta.botId === bot.id);
            const status = presence(session);
            const appearance = botAppearance(bot);
            return (
              <li key={bot.id}>
                <button type="button" className="bot-roster-row" style={portraitColor(appearance)}
                  aria-current={bot.id === activeId ? "true" : undefined} onClick={() => onSelect(bot.id)}>
                  <BotFace appearance={appearance} size={32} working={status.tone === "working"} />
                  <span className="bot-roster-name">
                    <strong>{bot.name}</strong>
                    <small>{status.label === "Ready" && bot.role.toLowerCase() !== bot.name.toLowerCase() ? botRoleLabel(bot.role) : status.label}</small>
                  </span>
                  <span className={classNames("bot-presence", status.tone)} title={status.label} />
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="bot-roster-empty">No bots yet.</p>}
      {compact && <button className="bot-icon" type="button" aria-label="New bot" title="New bot" onClick={onCreate}><Plus size={16} /></button>}
    </nav>
  );
}

const STARTERS = [
  { label: "Summarize an article", prompt: "Summarize the main points in this article: ", Icon: BookOpen },
  { label: "Check a claim", prompt: "Find primary sources that support or refute this claim: ", Icon: ScanSearch },
];

const WORKER_LABELS: Record<string, string> = {
  "source-reader": "Read the source",
  "research-planner": "Frame the question",
  corroborator: "Check other sources",
  "public-researcher": "Find public sources",
  "brief-writer": "Write the brief",
};

const WORKER_STATUS = {
  queued: { label: "Queued", Icon: Clock3 },
  running: { label: "Working", Icon: LoaderCircle },
  done: { label: "Done", Icon: Check },
  failed: { label: "Failed", Icon: CircleAlert },
  cancelled: { label: "Stopped", Icon: Square },
};

function WorkerRow({ worker, onOpen }: { worker: SwarmWorker; onOpen: (id: string) => void }) {
  const { label, Icon } = WORKER_STATUS[worker.state];
  const sessionId = worker.sessionId;
  const name = WORKER_LABELS[worker.role] ?? worker.label;
  const content = <>
    <span className={classNames("bot-worker-icon", worker.state)}><Icon size={15} /></span>
    <span className="bot-worker-label">
      <strong>{name}</strong>
      <small>{worker.error || worker.progress || label}</small>
    </span>
    {sessionId && <ArrowRight size={13} />}
  </>;
  return <li>{sessionId ? (
    <button type="button" className="bot-worker" onClick={() => onOpen(sessionId)} aria-label={`Open ${name} · ${label}`}>
      {content}
    </button>
  ) : <div className="bot-worker">{content}</div>}</li>;
}

function conversationText(message: ChatMessage) {
  return message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n\n").trim();
}

const BOT_TEMPLATES = [
  {
    id: "web-research", name: "Scout", title: "Research", description: "Trace a topic back to the best sources.",
    appearance: { hue: 177, shape: "round", gaze: "calm" },
    notes: "Find reliable primary sources, explain what each source supports, and flag what remains unknown.",
  },
  {
    id: "fact-check", name: "Verify", title: "Fact check", description: "Check claims one by one against the evidence.",
    appearance: { hue: 37, shape: "square", gaze: "focused" },
    notes: "Break the prompt into checkable claims. For each, give a verdict, cite the strongest evidence and explain any uncertainty.",
  },
  {
    id: "briefing", name: "Brief", title: "Briefing", description: "Turn the findings into a short, readable brief.",
    appearance: { hue: 278, shape: "triangle", gaze: "bright" },
    notes: "Start with the answer for a busy reader. Follow with the key findings and their sources. Keep background and uncertainty short and explicit.",
  },
  {
    id: "custom", name: "", title: "Blank bot", description: "Give your bot a name and your own instructions.",
    appearance: { hue: 344, shape: "diamond", gaze: "side" },
    notes: "",
  },
] as const satisfies readonly {
  id: string; name: string; title: string; description: string; appearance: BotAppearance; notes: string;
}[];

function botRoleLabel(role: string) {
  if (role === "custom") return "Custom";
  return BOT_TEMPLATES.find((template) => template.id === role)?.title ?? role;
}

function CreateBot({ bots, onCreate, onClose }: { bots: BotProfile[]; onCreate: Props["onCreate"]; onClose: () => void }) {
  const [template, setTemplate] = useState<(typeof BOT_TEMPLATES)[number]>(BOT_TEMPLATES[0]);
  const [name, setName] = useState("");
  const [notes, setNotes] = useState<string>(template.notes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const usedAppearances = bots.map(botAppearance);
  const appearance = availableBotAppearance(template.appearance, usedAppearances);
  const resultName = name.trim() || template.name;

  async function submit() {
    if (busy || !resultName) return;
    setBusy(true);
    setError("");
    try { await onCreate({ name: resultName, role: template.id, notes: notes.trim(), appearance }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return (
    <div className="bot-create-page" onKeyDown={(event) => {
      if (event.key === "Escape" && !busy) onClose();
    }}>
      <header className="bot-create-bar">
        <button type="button" className="bot-head-action" disabled={busy} onClick={onClose}><ArrowLeft size={15} /> Bots</button>
      </header>
      <form className="bot-create" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <header>
          <h1>Create a bot</h1>
        </header>
        <div className="bot-create-body">
          <section className="bot-create-templates" aria-label="Bot templates">
            <h2>Templates</h2>
            <div className="bot-template-grid">
              {BOT_TEMPLATES.map((option) => {
                const avatar = option.id === template.id ? appearance : availableBotAppearance(option.appearance, usedAppearances);
                return (
                  <button className="bot-template" key={option.id} type="button" aria-pressed={option.id === template.id}
                    style={portraitColor(avatar)} onClick={() => {
                      if (option.id === template.id) return;
                      setTemplate(option);
                      setNotes(option.notes);
                    }}>
                    <BotFace appearance={avatar} size={45} />
                    <span><strong>{option.title}</strong><small>{option.description}</small></span>
                    <span className="bot-template-check" aria-hidden="true">{option.id === template.id && <Check size={13} />}</span>
                  </button>
                );
              })}
            </div>
          </section>
          <section className="bot-create-fields" aria-label="Bot details" style={portraitColor(appearance)}>
            <header className="bot-create-preview">
              <BotFace appearance={appearance} size={48} />
              <div><h2>{resultName || "Your bot"}</h2><p>{template.title}</p></div>
            </header>
            <label>Name<input value={name} placeholder={template.name || "Give your bot a name"} maxLength={60}
              onChange={(event) => setName(event.target.value)} /></label>
            <label>Instructions <span className="bot-optional">Optional</span>
              <textarea rows={4} value={notes} maxLength={2000} placeholder="How should this bot approach its work?"
                onChange={(event) => setNotes(event.target.value)} />
            </label>
            {error && <p className="bot-error" role="alert">{error}</p>}
            <button className="bot-button" disabled={busy || !resultName} type="submit">
              {busy ? "Creating…" : "Create bot"}<ArrowRight size={15} />
            </button>
          </section>
        </div>
      </form>
    </div>
  );
}

function BotConversation({ bot, session, onSave, onRemove, onOpenChat, onRunResult }: Omit<Props, "bot" | "bots" | "creating" | "compactRoster" | "onShowSidebar" | "onCreate" | "onCloseCreate"> & { bot: BotProfile }) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [profileError, setProfileError] = useState("");
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [panel, setPanel] = useState<"activity" | "watch" | "profile" | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const inspectorId = useId();
  const timeline = useRef<HTMLDivElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const panelClose = useRef<HTMLButtonElement>(null);
  const panelTrigger = useRef<HTMLButtonElement | null>(null);
  const stickToEnd = useRef(true);
  const sessionId = session?.id ?? bot.sessionId;
  const sessionWorking = session?.status === "working";
  const status = presence(session, detail);
  const running = submitting || Boolean(detail?.running) || sessionWorking || session?.status === "attention";
  const workers = detail?.swarm?.workers ?? [];
  const messages = (detail?.messages ?? [])
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({ ...message, text: conversationText(message) }))
    .filter((message) => message.text);
  const lastMessage = messages.at(-1);
  const loadPending = Boolean(sessionId && !detail && !loadError);
  const isEmpty = !messages.length && !loadPending && !loadError && !running;

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(id: string) {
      try {
        const result = await api.session(id, "recent", controller.signal);
        if (controller.signal.aborted) return;
        setDetail(result);
        setLoadError("");
        if (result.running) timer = setTimeout(() => void load(id), 1200);
      } catch (err) {
        if (!controller.signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
      }
    }
    void load(sessionId);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, sessionWorking, session?.updatedAt, reload]);

  useLayoutEffect(() => {
    if (stickToEnd.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [lastMessage?.id, running, loadPending]);

  useLayoutEffect(() => {
    const input = messageInput.current;
    if (!input) return;
    const fit = () => {
      input.style.height = "0px";
      input.style.height = `${input.scrollHeight}px`;
    };
    fit();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fit();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [draft]);

  useLayoutEffect(() => {
    if (panel) panelClose.current?.focus({ preventScroll: true });
  }, [panel]);

  function closePanel() {
    setPanel(null);
    panelTrigger.current?.focus({ preventScroll: true });
    panelTrigger.current = null;
  }

  function togglePanel(next: NonNullable<typeof panel>, trigger: HTMLButtonElement) {
    if (panel === next) {
      closePanel();
      return;
    }
    panelTrigger.current = trigger;
    setPanel(next);
    setConfirmRemove(false);
    setProfileError("");
  }

  async function run() {
    const message = draft.trim();
    if (running || !message) return;
    setSubmitting(true);
    setError("");
    stickToEnd.current = true;
    try {
      const { sessionId: id } = await api.runBot(bot.id, { message });
      onRunResult(bot.id, id);
      setDraft((current) => current === draft ? "" : current);
      setReload((value) => value + 1);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSubmitting(false); }
  }

  async function stop() {
    if (!sessionId || stopping) return;
    setStopping(true);
    setError("");
    try { await api.abort(sessionId); setReload((value) => value + 1); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setStopping(false); }
  }

  async function save() {
    if (notes === null || saving) return;
    setSaving(true);
    setProfileError("");
    try {
      await onSave(bot.id, notes.trim());
      setNotes(null);
    } catch (err) { setProfileError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }

  async function remove() {
    setSaving(true);
    setProfileError("");
    try { await onRemove(bot.id); }
    catch (err) { setProfileError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  }

  function openSource(href: string) {
    if (!/^https?:\/\//i.test(href)) return;
    if (isTauri()) {
      void invoke("open_public_link", { href }).catch((reason) => setError(String(reason)));
    } else {
      window.open(href, "_blank", "noopener,noreferrer");
    }
  }

  const appearance = botAppearance(bot);
  const runStatus = detail?.swarm?.state === "done" ? "Brief ready" : status.label;
  const inspectorTitle = panel === "activity" ? "Activity" : panel === "watch" ? "Watch a source" : "Profile";
  const workerProgress = workers.length && `${workers.filter((worker) => worker.state === "done").length} of ${workers.length} finished`;
  return (
    <>
      <header className="bot-room-head">
        <BotFace appearance={appearance} size={38} working={running} />
        <div className="bot-room-identity">
          <h1>{bot.name}</h1>
          <span><i className={classNames("bot-presence", status.tone)} />{submitting ? "Starting…" : status.label}</span>
        </div>
        <div className="bot-room-actions" role="group" aria-label="Bot tools">
          <button type="button" className="bot-head-action" title="Activity" aria-label="Activity"
            aria-pressed={panel === "activity"} aria-controls={panel === "activity" ? inspectorId : undefined}
            onClick={(event) => togglePanel("activity", event.currentTarget)}>
            <Activity size={15} /><span>Activity</span>
          </button>
          <button type="button" className="bot-head-action" title="Watch a source" aria-label="Watch a source"
            aria-pressed={panel === "watch"} aria-controls={panel === "watch" ? inspectorId : undefined}
            onClick={(event) => togglePanel("watch", event.currentTarget)}>
            <Radar size={15} /><span>Watch</span>
          </button>
          <button type="button" className="bot-head-action" aria-label="Bot profile" title="Bot profile"
            aria-pressed={panel === "profile"} aria-controls={panel === "profile" ? inspectorId : undefined}
            onClick={(event) => togglePanel("profile", event.currentTarget)}><Settings2 size={16} /></button>
        </div>
      </header>

      <div className="bot-workspace">
        <div className={classNames("bot-chat", isEmpty && "empty")}>
          <div className="bot-timeline" ref={timeline} onScroll={(event) => {
            const element = event.currentTarget;
            const next = element.scrollHeight - element.scrollTop - element.clientHeight < 70;
            stickToEnd.current = next;
            setAtBottom(next);
          }}>
            <div className="bot-thread">
              {isEmpty && (
                <div className="bot-intro" style={portraitColor(appearance)}>
                  <div className="bot-intro-avatar"><BotFace appearance={appearance} size={80} /></div>
                  <h2>What are we researching?</h2>
                  <p>Ask a question or paste a link anywhere in your message.</p>
                </div>
              )}
              {loadPending && <p className="bot-load-status" role="status">Loading conversation…</p>}
              {loadError && <div className="bot-load-status" role="alert">
                <span>{loadError}</span><button className="bot-text-action" onClick={() => setReload((value) => value + 1)}>Retry</button>
              </div>}
              {detail?.before && sessionId && <button type="button" className="bot-older" onClick={() => onOpenChat(sessionId)}>
                Open full conversation
              </button>}
              {messages.map((message) => (
                <article key={message.id} className={classNames("bot-message", message.role)}>
                  <header>
                    {message.role === "assistant" && <BotFace appearance={appearance} size={28} />}
                    <strong>{message.role === "user" ? "You" : bot.name}</strong>
                    <time dateTime={new Date(message.createdAt).toISOString()}>{timeAgo(message.createdAt)}</time>
                  </header>
                  <Markdown text={message.text} onLink={openSource} />
                </article>
              ))}
              {running && <button type="button" className="bot-live" aria-pressed={panel === "activity"}
                aria-controls={panel === "activity" ? inspectorId : undefined} onClick={(event) => togglePanel("activity", event.currentTarget)}>
                <LoaderCircle size={15} />{submitting ? "Starting research…" : "Research in progress"}<ChevronDown size={14} />
              </button>}
            </div>
          </div>
          <div className="bot-composer-wrap">
            {!isEmpty && !atBottom && <button type="button" className="bot-to-end" aria-label="Jump to latest"
              onClick={() => timeline.current?.scrollTo({ top: timeline.current.scrollHeight })}><ArrowDown size={16} /></button>}
            <form className="bot-composer" onSubmit={(event) => { event.preventDefault(); void run(); }}>
              <textarea ref={messageInput} aria-label={`Message ${bot.name}`} placeholder={`Message ${bot.name}…`}
                value={draft} maxLength={4000} rows={1} onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }} />
              {running && !submitting && sessionId ? (
                <button type="button" className="bot-send" aria-label="Stop run" title="Stop run"
                  disabled={stopping} onClick={() => void stop()}><Square size={14} fill="currentColor" /></button>
              ) : (
                <button type="submit" className="bot-send" aria-label="Send message" title="Send message (Enter)"
                  disabled={running || !draft.trim()}>
                  {submitting ? <LoaderCircle className="bot-send-loading" size={16} /> : <ArrowUp size={19} strokeWidth={2.4} />}
                </button>
              )}
            </form>
            {error && <p className="bot-error" role="alert">{error}</p>}
            {isEmpty && (
              <div className="bot-starters">
                {STARTERS.map(({ label, prompt, Icon }) => (
                  <button type="button" key={label} onClick={() => {
                    if (!draft.trim()) setDraft(prompt);
                    messageInput.current?.focus();
                  }}><Icon size={15} />{label}<ArrowRight className="bot-starter-arrow" size={13} /></button>
                ))}
                <button type="button" aria-pressed={panel === "watch"} aria-controls={panel === "watch" ? inspectorId : undefined}
                  onClick={(event) => togglePanel("watch", event.currentTarget)}>
                  <Radar size={15} />Watch a source<ArrowRight className="bot-starter-arrow" size={13} />
                </button>
              </div>
            )}
          </div>
        </div>

        {panel && (
          <aside className="bot-inspector" id={inspectorId} aria-labelledby={`${inspectorId}-title`} onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.preventDefault();
            closePanel();
          }}>
            <header><h2 id={`${inspectorId}-title`}>{inspectorTitle}</h2>
              <button ref={panelClose} className="bot-icon" type="button" aria-label="Close panel" title="Close panel" onClick={closePanel}>
                <X size={16} />
              </button>
            </header>
            {panel === "activity" ? (
              <div className="bot-inspector-content">
                <div className="bot-inspector-status">
                  <span className={classNames("bot-presence", status.tone)} />{runStatus}
                  {workerProgress ? <small>{workerProgress}</small> : null}
                </div>
                {detail?.swarm?.error && status.label !== "Stopped" && <p className="bot-error">{detail.swarm.error}</p>}
                {workers.length ? <ul className="bot-workers">{workers.map((worker) => <WorkerRow key={worker.id} worker={worker} onOpen={onOpenChat} />)}</ul>
                  : <p className="bot-panel-empty">{running ? "Waiting for the research agents…" : "Research runs will appear here."}</p>}
                {sessionId && <button type="button" className="bot-text-action" onClick={() => onOpenChat(sessionId)}>Open full conversation <ArrowRight size={13} /></button>}
              </div>
            ) : panel === "watch" ? <BotWatchPanel botId={bot.id} /> : (
              <div className="bot-inspector-content">
                <div className="bot-profile-role"><span>Role</span><strong>{botRoleLabel(bot.role)}</strong></div>
                {bot.model && <div className="bot-profile-role"><span>Model</span><strong>{bot.model}</strong></div>}
                <label className="bot-notes">Notes<textarea rows={5} maxLength={2000}
                  value={notes ?? bot.notes ?? ""} placeholder="What should this bot remember?"
                  onChange={(event) => setNotes(event.target.value)} /></label>
                {notes !== null && <div className="bot-profile-actions">
                  <button className="bot-button" type="button" onClick={() => void save()} disabled={saving}>Save notes</button>
                  <button className="bot-text-action" type="button" onClick={() => setNotes(null)} disabled={saving}>Cancel</button>
                </div>}
                {profileError && <p className="bot-error" role="alert">{profileError}</p>}
                {bot.role !== "research" && (
                  <div className="bot-profile-remove">
                    {confirmRemove ? <>
                      <p>Remove this bot profile?</p>
                      <button className="bot-danger" type="button" onClick={() => void remove()} disabled={saving || running}>Remove</button>
                      <button className="bot-text-action" type="button" onClick={() => setConfirmRemove(false)} disabled={saving}>Cancel</button>
                    </> : <button type="button" className="bot-danger" onClick={() => setConfirmRemove(true)} disabled={running}>Remove bot</button>}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
      </div>
    </>
  );
}

export function BotsShell(props: Props) {
  return (
    <section className="bots-shell" aria-label="Bots workspace">
      {props.onShowSidebar && <div className="bot-compact-bar">
        <button type="button" className="bot-icon" title="Show sidebar" aria-label="Show sidebar"
          onClick={props.onShowSidebar}><PanelLeft size={16} /></button>{props.compactRoster}
      </div>}
      {props.bot && <div className="bot-conversation" hidden={props.creating}>
        <BotConversation key={props.bot.id} {...props} bot={props.bot} />
      </div>}
      {props.creating && <CreateBot bots={props.bots} onCreate={props.onCreate} onClose={props.onCloseCreate} />}
    </section>
  );
}
