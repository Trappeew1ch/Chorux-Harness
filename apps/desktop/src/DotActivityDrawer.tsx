import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight, CalendarClock, Check, CheckCircle2, CircleAlert,
  Loader2, Play, Radar, RefreshCw, Send, Square, X, XCircle,
} from "lucide-react";
import { IconActivityPulse } from "./ChoruxIcons";
import { botAppearance } from "../../../packages/core/src/bot-identity";
import type { ChiefItemRecord } from "@chorux/core";
import type { BotProfile, DotActivitySnapshot, DotWorkEntry } from "./types";
import { api } from "./api";
import { BotFace } from "./BotFace";
import { classNames, timeAgo } from "./util";

interface Props {
  dot: BotProfile;
  refreshNonce: number;
  onClose: () => void;
  onInspectTrace: (sessionId: string, label?: string) => void;
  onOpenBotInCrew?: (botId: string) => void;
  onOpenUsage?: () => void;
  onOpenAccounts?: () => void;
  onRunProactiveCheck?: () => Promise<void> | void;
  onWorkChanged?: (activeCount: number, waitingCount: number) => void;
}

function fmtDuration(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function fmtCost(usd?: number): string {
  if (!usd || usd <= 0) return "";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function fmtTokens(tokens?: number): string {
  if (!tokens || tokens <= 0) return "0";
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function trimGoal(goal: string): string {
  const line = goal.replace(/\s+/g, " ").trim();
  return line.length > 130 ? `${line.slice(0, 127)}…` : line;
}

export function DotActivityDrawer({
  dot,
  refreshNonce,
  onClose,
  onInspectTrace,
  onOpenBotInCrew,
  onOpenUsage,
  onOpenAccounts,
  onRunProactiveCheck,
  onWorkChanged,
}: Props) {
  const [snap, setSnap] = useState<DotActivitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [stoppingRef, setStoppingRef] = useState<string | null>(null);
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({});
  const [answeringRef, setAnsweringRef] = useState<string | null>(null);
  const [busyLoopId, setBusyLoopId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api.dotActivity(signal);
      if (signal?.aborted) return;
      setSnap(next);
      setError(undefined);
      const active = next.works.filter((w) => w.status === "running" || w.status === "queued").length;
      const waiting = next.works.filter((w) => w.status === "waiting").length;
      onWorkChanged?.(active + waiting, waiting);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [onWorkChanged]);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, refreshNonce]);

  async function handleStop(work: DotWorkEntry) {
    setStoppingRef(work.workRef);
    try {
      await api.stopBotWork(work.workRef);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStoppingRef(null);
    }
  }

  async function handleAnswer(work: DotWorkEntry) {
    const text = (answerDrafts[work.workRef] ?? "").trim();
    if (!text) return;
    setAnsweringRef(work.workRef);
    try {
      await api.answerBotWork(work.workRef, text);
      setAnswerDrafts((prev) => {
        const next = { ...prev };
        delete next[work.workRef];
        return next;
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAnsweringRef(null);
    }
  }

  async function handleLoopAction(item: ChiefItemRecord, action: "work" | "done" | "dismiss") {
    setBusyLoopId(item.id);
    try {
      if (action === "work") {
        await api.chiefWorkOnItem(item.id, dot.id);
      } else {
        await api.chiefUpdateItem(item.id, { status: action === "done" ? "done" : "dismissed" });
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyLoopId(null);
    }
  }

  async function handleScanNow() {
    setScanning(true);
    try {
      await onRunProactiveCheck?.();
      await load();
    } finally {
      setScanning(false);
    }
  }

  const activeWorks = (snap?.works ?? []).filter(
    (w) => w.status === "running" || w.status === "queued" || w.status === "waiting",
  );
  const recentWorks = (snap?.works ?? [])
    .filter((w) => w.status === "done" || w.status === "failed" || w.status === "stopped")
    .slice(0, 8);
  const openLoops = snap?.chiefItems ?? [];
  const routines = snap?.routines ?? [];
  const budget = snap?.budget;
  const routingMode = dot.routing?.mode ?? "balanced";
  const pct5h = budget?.fiveHour.limit ? Math.min(100, Math.round((budget.fiveHour.tokens / budget.fiveHour.limit) * 100)) : null;

  return (
    <div className="dot-activity-drawer">
      <div className="dot-activity-head">
        <div className="dot-activity-head-title">
          <IconActivityPulse size={16} />
          <strong>Activity</strong>
          {activeWorks.length > 0 && <span className="dot-activity-count">{activeWorks.length}</span>}
        </div>
        <div className="dot-activity-head-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => void load()}
            aria-label="Refresh activity"
            title="Обновить"
          >
            <RefreshCw size={13} className={loading ? "spin" : undefined} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close activity"
            title="Закрыть"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="dot-activity-scroll">
        {error && (
          <div className="dot-activity-error" role="alert">
            <CircleAlert size={13} />
            <span>{error}</span>
          </div>
        )}

        <section className="dot-activity-section">
          <div className="dot-activity-section-head">
            <span>В работе</span>
            {activeWorks.length > 0 && <small>{activeWorks.length}</small>}
          </div>

          {loading && !snap ? (
            <div className="dot-activity-calm"><Loader2 size={13} className="spin" /> Загружаю…</div>
          ) : activeWorks.length === 0 ? (
            <div className="dot-activity-calm">
              Сейчас в фоне задач нет — напиши {dot.name}, и он распределит работу сам.
            </div>
          ) : (
            <div className="dot-activity-list">
              {activeWorks.map((work) => {
                const faceApp = work.botAppearance ?? botAppearance({ id: work.botId, name: work.botName ?? dot.name, role: "custom" });
                const isSelf = work.botId === dot.id;
                const isWaiting = work.status === "waiting";
                return (
                  <article key={work.workId} className={classNames("dot-work-card", isWaiting && "is-waiting")}>
                    <div className="dot-work-top">
                      <BotFace appearance={faceApp} working={!isWaiting} size={22} />
                      <div className="dot-work-meta">
                        <div className="dot-work-title-row">
                          <span className="dot-work-ref">#{work.workRef}</span>
                          <strong>{isSelf ? "Фоновая задача" : (work.botName ?? "Бот")}</strong>
                          <span className={classNames("dot-work-pill", work.status)}>
                            {isWaiting ? "Ждёт ответа" : "В работе"}
                          </span>
                        </div>
                        <p className="dot-work-goal">{trimGoal(work.goal)}</p>
                      </div>
                    </div>

                    <div className="dot-work-stats">
                      <span>{timeAgo(work.createdAt)}</span>
                      {work.toolCount ? <span>{work.toolCount} действ.</span> : null}
                      {work.costUsd ? <span>{fmtCost(work.costUsd)}</span> : null}
                    </div>

                    {isWaiting && work.question && (
                      <div className="dot-work-ask">
                        <p>{work.question}</p>
                        <div className="dot-work-ask-row">
                          <input
                            type="text"
                            placeholder="Ответить и продолжить…"
                            value={answerDrafts[work.workRef] ?? ""}
                            onChange={(e) => setAnswerDrafts((prev) => ({ ...prev, [work.workRef]: e.target.value }))}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleAnswer(work);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="primary-mini"
                            disabled={answeringRef === work.workRef || !(answerDrafts[work.workRef] ?? "").trim()}
                            onClick={() => void handleAnswer(work)}
                          >
                            <Send size={11} />
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="dot-work-actions">
                      {work.workerSessionId && (
                        <button
                          type="button"
                          className="ghost-mini"
                          onClick={() => onInspectTrace(work.workerSessionId!, `#${work.workRef} · ${work.botName ?? dot.name}`)}
                        >
                          Детали
                        </button>
                      )}
                      {!isSelf && onOpenBotInCrew && (
                        <button
                          type="button"
                          className="ghost-mini"
                          onClick={() => onOpenBotInCrew(work.botId)}
                        >
                          <ArrowUpRight size={11} /> Бот
                        </button>
                      )}
                      <button
                        type="button"
                        className="ghost-mini dot-work-stop"
                        disabled={stoppingRef === work.workRef}
                        onClick={() => void handleStop(work)}
                        title="Остановить задачу и все её дочерние потоки"
                      >
                        <Square size={10} /> {stoppingRef === work.workRef ? "Стоп…" : "Стоп"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {openLoops.length > 0 && (
          <section className="dot-activity-section">
            <div className="dot-activity-section-head">
              <span>Найдено в диалогах</span>
              <small>{openLoops.length}</small>
            </div>
            <div className="dot-activity-list">
              {openLoops.slice(0, 6).map((item) => (
                <article key={item.id} className="dot-loop-row">
                  <div className="dot-loop-copy">
                    <strong>{item.title}</strong>
                    {item.sourceSessionTitle && <span>{item.sourceSessionTitle} · {timeAgo(item.updatedAt)}</span>}
                  </div>
                  <div className="dot-loop-actions">
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={busyLoopId === item.id}
                      onClick={() => void handleLoopAction(item, "work")}
                      title="Передать в работу Dot"
                    >
                      <Play size={11} />
                    </button>
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={busyLoopId === item.id}
                      onClick={() => void handleLoopAction(item, "done")}
                      title="Отметить готовым"
                    >
                      <Check size={11} />
                    </button>
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={busyLoopId === item.id}
                      onClick={() => void handleLoopAction(item, "dismiss")}
                      title="Скрыть"
                    >
                      <X size={11} />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>
        )}

        <section className="dot-activity-section">
          <div className="dot-activity-section-head">
            <span>Проактивность и расписание</span>
            <button
              type="button"
              className="dot-inline-link"
              disabled={scanning}
              onClick={() => void handleScanNow()}
            >
              <Radar size={11} /> {scanning ? "Сканирую…" : "Проверить"}
            </button>
          </div>
          {routines.length === 0 ? (
            <div className="dot-activity-calm small">
              <CalendarClock size={12} />
              <span>Активных расписаний пока нет</span>
            </div>
          ) : (
            <div className="dot-routine-mini-list">
              {routines.slice(0, 5).map((r) => (
                <div key={r.id} className="dot-routine-mini">
                  <span>{r.name}</span>
                  <small>{r.botName ?? "Dot"}</small>
                </div>
              ))}
            </div>
          )}
        </section>

        {recentWorks.length > 0 && (
          <section className="dot-activity-section">
            <div className="dot-activity-section-head">
              <span>Недавние</span>
            </div>
            <div className="dot-recent-list">
              {recentWorks.map((work) => {
                const Icon = work.status === "done" ? CheckCircle2 : work.status === "failed" ? XCircle : Square;
                return (
                  <button
                    key={work.workId}
                    type="button"
                    className={classNames("dot-recent-row", work.status)}
                    onClick={() => work.workerSessionId && onInspectTrace(work.workerSessionId, `#${work.workRef} · ${work.botName ?? dot.name}`)}
                    disabled={!work.workerSessionId}
                  >
                    <Icon size={12} className="dot-recent-icon" />
                    <span className="dot-recent-ref">#{work.workRef}</span>
                    <span className="dot-recent-goal">{trimGoal(work.goal)}</span>
                    <small>
                      {[fmtDuration(work.durationMs), fmtCost(work.costUsd)].filter(Boolean).join(" · ") || timeAgo(work.finishedAt ?? work.updatedAt)}
                    </small>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>

      <footer className="dot-activity-footer">
        <div className="dot-budget-row">
          <div className="dot-budget-copy">
            <span>Сегодня</span>
            <strong>{fmtCost(budget?.today.costUsd) || "$0.00"} · {fmtTokens(budget?.today.tokens)} tok</strong>
          </div>
          <span className="dot-routing-badge">{routingMode}</span>
        </div>
        {pct5h !== null && (
          <div className="dot-budget-bar" title={`5h window: ${pct5h}%`}>
            <i style={{ width: `${pct5h}%` }} className={pct5h >= 80 ? "warn" : undefined} />
          </div>
        )}
        <div className="dot-footer-links">
          <button
            type="button"
            className={classNames("dot-channel-chip", snap?.telegram.linked && "connected")}
            onClick={onOpenAccounts}
          >
            <i />
            <span>{snap?.telegram.linked ? "Telegram связан" : "Telegram"}</span>
          </button>
          {onOpenUsage && (
            <button type="button" className="dot-inline-link" onClick={onOpenUsage}>
              Лимиты <ArrowUpRight size={11} />
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
