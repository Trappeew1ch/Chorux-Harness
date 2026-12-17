import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight, Bell, Check, ChevronDown, ChevronUp, Clock, PanelLeft,
  Play, RefreshCw, SlidersHorizontal, Sparkles, ThumbsDown, ThumbsUp, X,
} from "lucide-react";
import type {
  ChiefBriefRecord,
  ChiefItemKind,
  ChiefItemRecord,
  ChiefOfStaffSettings,
  GroupedChiefItems,
} from "@chorux/core";
import type { BotProfile, InboxItemRecord } from "./types";
import { api } from "./api";
import { classNames, formatDateTime, timeAgo } from "./util";

interface Props {
  nonce: number;
  bots: BotProfile[];
  onShowSidebar?: () => void;
  onOpenSession: (sessionId: string) => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
  onCountChanged: (needsYou: number) => void;
}

type CosTab = "needs_you" | "being_handled" | "snoozed" | "done" | "alerts";

const KIND_LABELS: Record<ChiefItemKind, string> = {
  open_loop: "Open loop",
  approval: "Approval",
  question: "Question",
  bot_finding: "Bot finding",
  paused_run: "Paused run",
  digest: "Digest",
};

const EMPTY_GROUPED: GroupedChiefItems = {
  needsYou: [],
  beingHandled: [],
  done: [],
  snoozed: [],
};

export function ChiefOfStaffBoard({
  nonce,
  bots,
  onShowSidebar,
  onOpenSession,
  onToast,
  onCountChanged,
}: Props) {
  const [tab, setTab] = useState<CosTab>("needs_you");
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState<"manual" | "evening" | null>(null);
  const [settings, setSettings] = useState<ChiefOfStaffSettings | null>(null);
  const [draft, setDraft] = useState<ChiefOfStaffSettings | null>(null);
  const [items, setItems] = useState<GroupedChiefItems>(EMPTY_GROUPED);
  const [briefs, setBriefs] = useState<ChiefBriefRecord[]>([]);
  const [inbox, setInbox] = useState<InboxItemRecord[]>([]);
  const [unreadAlerts, setUnreadAlerts] = useState(0);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [snap, inboxRes] = await Promise.all([
        api.chiefSnapshot(),
        api.inbox().catch(() => ({ items: [] as InboxItemRecord[], unreadCount: 0 })),
      ]);
      setSettings(snap.settings);
      setDraft((prev) => prev ?? snap.settings);
      setItems(snap.items);
      setBriefs(snap.briefs);
      setInbox(inboxRes.items);
      setUnreadAlerts(inboxRes.unreadCount);
      onCountChanged(snap.needsYouCount);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onCountChanged, onToast]);

  useEffect(() => {
    void load();
  }, [load, nonce]);

  async function runLook(kind: "manual" | "evening") {
    setScanning(kind);
    try {
      const res = await api.chiefLookNow(kind);
      setSettings(res.settings);
      setDraft(res.settings);
      setItems(res.items);
      if (res.brief) setBriefs((prev) => [res.brief!, ...prev.filter((b) => b.id !== res.brief!.id)]);
      onCountChanged(res.needsYouCount);
      onToast(
        res.newItemsCount > 0
          ? `Найдено ${res.newItemsCount} открытых задач из диалогов`
          : "Скан завершён — новых незакрытых задач нет",
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setScanning(null);
    }
  }

  async function saveSchedule() {
    if (!draft) return;
    try {
      const { settings: saved } = await api.chiefSaveSettings(draft);
      setSettings(saved);
      setDraft(saved);
      setScheduleOpen(false);
      onToast("Настройки сохранены", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function removeRule(index: number) {
    const base = draft ?? settings;
    if (!base) return;
    const nextRules = base.learnedRules.filter((_, i) => i !== index);
    try {
      const { settings: saved } = await api.chiefSaveSettings({ learnedRules: nextRules });
      setSettings(saved);
      setDraft(saved);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function handleWork(item: ChiefItemRecord) {
    setBusyId(item.id);
    try {
      const res = await api.chiefWorkOnItem(item.id);
      const targetSid = res.sessionId ?? res.item.workSessionId;
      if (targetSid) onOpenSession(targetSid);
      else onToast("Передано боту в работу", "success");
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function updateStatus(item: ChiefItemRecord, status: ChiefItemRecord["status"], snoozeUntil?: number) {
    setBusyId(item.id);
    try {
      await api.chiefUpdateItem(item.id, { status, ...(snoozeUntil !== undefined ? { snoozeUntil } : {}) });
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function sendFeedback(item: ChiefItemRecord, feedback: "useful" | "not_useful") {
    setBusyId(item.id);
    try {
      const res = await api.chiefFeedback(item.id, feedback);
      setSettings(res.settings);
      setDraft(res.settings);
      await load();
      onToast(
        feedback === "not_useful"
          ? "Скрыто — похожее больше не будет подниматься"
          : "Отмечено полезным",
        "info",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAlertAction(alert: InboxItemRecord, action: "act" | "read" | "dismiss") {
    try {
      if (action === "act") {
        const res = await api.actInbox(alert.id);
        if (res.sessionId) onOpenSession(res.sessionId);
        else onToast("Бот запущен по сигналу", "success");
      } else {
        await api.updateInbox(alert.id, { status: action === "read" ? "read" : "dismissed" });
      }
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const botName = (id?: string) => (id ? bots.find((b) => b.id === id)?.name ?? id : undefined);
  const nowItems = items.needsYou.filter((i) => i.priority === "now");
  const todayItems = items.needsYou.filter((i) => i.priority !== "now");
  const needsYouTotal = items.needsYou.length;
  const latestBrief = briefs[0] ?? null;

  function renderItemCard(item: ChiefItemRecord, mode: "needs_you" | "handling" | "snoozed" | "done") {
    const busy = busyId === item.id;
    const assigned = botName(item.assignedBotId ?? item.sourceBotId);
    return (
      <article className="hub-card" key={item.id}>
        <div className="hub-card-meta">
          {item.priority === "now" && mode === "needs_you" && <span className="hub-dot-now" title="Срочно" />}
          <span className="hub-meta-label">{KIND_LABELS[item.kind]}</span>
          {assigned && <span className="hub-meta-sep">·</span>}
          {assigned && <span>{assigned}</span>}
          {item.sourceSessionId && (
            <>
              <span className="hub-meta-sep">·</span>
              <button
                type="button"
                className="hub-link-inline"
                onClick={() => onOpenSession(item.sourceSessionId!)}
              >
                {item.sourceSessionTitle ?? "Диалог"} <ArrowUpRight size={11} />
              </button>
            </>
          )}
          <span className="hub-meta-time">{timeAgo(item.updatedAt)}</span>
        </div>

        <h3 className="hub-card-title">{item.title}</h3>
        {item.summary && item.summary !== item.title && <p className="hub-card-summary">{item.summary}</p>}

        {item.proposedAction && (
          <div className="hub-inset-note">
            <span>Предложение</span>
            <p>{item.proposedAction}</p>
          </div>
        )}

        <div className="hub-card-actions">
          {mode === "needs_you" && (
            <>
              <button
                type="button"
                className="primary-mini"
                disabled={busy}
                onClick={() => void handleWork(item)}
              >
                <Play size={11} /> Пусть бот сделает
              </button>
              <button
                type="button"
                className="ghost-mini"
                disabled={busy}
                onClick={() => void updateStatus(item, "done")}
              >
                <Check size={12} /> Готово
              </button>
              <button
                type="button"
                className="ghost-mini"
                disabled={busy}
                onClick={() => void updateStatus(item, "snoozed", Date.now() + 4 * 3_600_000)}
              >
                <Clock size={12} /> Через 4ч
              </button>
              <div className="hub-feedback">
                <button
                  type="button"
                  className={classNames("ghost-mini", item.feedback === "useful" && "is-active")}
                  disabled={busy}
                  title="Полезно"
                  onClick={() => void sendFeedback(item, "useful")}
                >
                  <ThumbsUp size={12} />
                </button>
                <button
                  type="button"
                  className={classNames("ghost-mini", item.feedback === "not_useful" && "is-active")}
                  disabled={busy}
                  title="Не нужно (больше не поднимать)"
                  onClick={() => void sendFeedback(item, "not_useful")}
                >
                  <ThumbsDown size={12} />
                </button>
              </div>
            </>
          )}

          {mode === "handling" && (
            <>
              {item.workSessionId && (
                <button type="button" className="primary-mini" onClick={() => onOpenSession(item.workSessionId!)}>
                  <ArrowUpRight size={12} /> Открыть сессию
                </button>
              )}
              <button type="button" className="ghost-mini" disabled={busy} onClick={() => void updateStatus(item, "done")}>
                <Check size={12} /> Готово
              </button>
              <button type="button" className="ghost-mini" disabled={busy} onClick={() => void updateStatus(item, "needs_you")}>
                Вернуть
              </button>
            </>
          )}

          {mode === "snoozed" && (
            <>
              {item.snoozeUntil && <span className="hub-meta-time">Разбудит {formatDateTime(item.snoozeUntil)}</span>}
              <button type="button" className="primary-mini" disabled={busy} onClick={() => void updateStatus(item, "needs_you")}>
                Вернуть сейчас
              </button>
              <button type="button" className="ghost-mini" disabled={busy} onClick={() => void updateStatus(item, "done")}>
                <Check size={12} /> Готово
              </button>
            </>
          )}

          {mode === "done" && (
            <button type="button" className="ghost-mini" disabled={busy} onClick={() => void updateStatus(item, "needs_you")}>
              Переоткрыть
            </button>
          )}
        </div>
      </article>
    );
  }

  return (
    <div className="bots-automations-view">
      <header className="bots-automations-head">
        <div>
          <div className="bots-automations-title-row">
            {onShowSidebar && (
              <button type="button" className="ghost-mini" title="Show sidebar" onClick={onShowSidebar}>
                <PanelLeft size={14} />
              </button>
            )}
            <Sparkles size={18} />
            <h1>Chief of Staff</h1>
          </div>
          <p>Анализирует недавние диалоги и работу ботов, находит незакрытые обещания и предлагает что взять в работу.</p>
        </div>
        <div className="bots-automations-head-actions">
          <button
            type="button"
            className="ghost-mini"
            disabled={scanning !== null}
            onClick={() => void runLook("evening")}
          >
            <Sparkles size={13} />
            {scanning === "evening" ? "Собираю…" : "Вечерний разбор"}
          </button>
          <button
            type="button"
            className="ghost-mini"
            onClick={() => setScheduleOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} /> Расписание
            {scheduleOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          <button
            type="button"
            className="primary-mini"
            disabled={scanning !== null}
            onClick={() => void runLook("manual")}
          >
            <RefreshCw size={13} className={scanning === "manual" ? "spin" : undefined} />
            {scanning === "manual" ? "Сканирую…" : "Look now"}
          </button>
        </div>
      </header>

      {scheduleOpen && draft && (
        <section className="bots-automations-form">
          <div className="cos-schedule-grid">
            <label className="cos-check">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              <span>Включить фоновый Chief of Staff</span>
            </label>
            <label className="cos-check">
              <input
                type="checkbox"
                checked={draft.morningBriefEnabled}
                onChange={(e) => setDraft({ ...draft, morningBriefEnabled: e.target.checked })}
              />
              <span>Утром</span>
              <input
                type="time"
                value={draft.morningBriefTime}
                onChange={(e) => setDraft({ ...draft, morningBriefTime: e.target.value })}
              />
            </label>
            <label className="cos-check">
              <input
                type="checkbox"
                checked={draft.eveningCheckInEnabled}
                onChange={(e) => setDraft({ ...draft, eveningCheckInEnabled: e.target.checked })}
              />
              <span>Вечером</span>
              <input
                type="time"
                value={draft.eveningCheckInTime}
                onChange={(e) => setDraft({ ...draft, eveningCheckInTime: e.target.value })}
              />
            </label>
            <label className="cos-check">
              <span>Глубина (ч)</span>
              <input
                type="number"
                min={1}
                max={168}
                style={{ width: 68 }}
                value={draft.lookbackHours}
                onChange={(e) => setDraft({ ...draft, lookbackHours: Number(e.target.value) || 24 })}
              />
            </label>
          </div>

          {draft.learnedRules.length > 0 && (
            <div className="cos-rules">
              <span className="hub-meta-label">Выученные фильтры</span>
              <div className="cos-rules-list">
                {draft.learnedRules.map((rule, idx) => (
                  <span className="cos-rule-chip" key={`${rule}-${idx}`}>
                    <span>{rule}</span>
                    <button type="button" className="ghost-mini" onClick={() => void removeRule(idx)} title="Удалить">
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="bots-automations-form-foot">
            <button type="button" className="ghost-mini" onClick={() => setScheduleOpen(false)}>Отмена</button>
            <button type="button" className="primary-mini" onClick={() => void saveSchedule()}>Сохранить</button>
          </div>
        </section>
      )}

      {latestBrief && (
        <section className="hub-card">
          <div className="hub-card-meta">
            <span className="hub-meta-label">
              {latestBrief.kind === "evening" ? "Вечерний разбор" : latestBrief.kind === "morning" ? "Утренний бриф" : "Сводка"}
            </span>
            <span className="hub-meta-time">{formatDateTime(latestBrief.createdAt)}</span>
          </div>
          <h3 className="hub-card-title">{latestBrief.headline}</h3>
          <pre className="cos-brief-body">{latestBrief.bodyMarkdown}</pre>
        </section>
      )}

      <div className="hub-tabs" role="tablist">
        <button type="button" className={classNames("hub-tab", tab === "needs_you" && "is-active")} onClick={() => setTab("needs_you")}>
          Needs you {needsYouTotal > 0 && <span className="hub-tab-count">{needsYouTotal}</span>}
        </button>
        <button type="button" className={classNames("hub-tab", tab === "being_handled" && "is-active")} onClick={() => setTab("being_handled")}>
          Being handled {items.beingHandled.length > 0 && <span className="hub-tab-count">{items.beingHandled.length}</span>}
        </button>
        <button type="button" className={classNames("hub-tab", tab === "snoozed" && "is-active")} onClick={() => setTab("snoozed")}>
          Snoozed {items.snoozed.length > 0 && <span className="hub-tab-count">{items.snoozed.length}</span>}
        </button>
        <button type="button" className={classNames("hub-tab", tab === "done" && "is-active")} onClick={() => setTab("done")}>
          Done {items.done.length > 0 && <span className="hub-tab-count">{items.done.length}</span>}
        </button>
        <button type="button" className={classNames("hub-tab", tab === "alerts" && "is-active")} onClick={() => setTab("alerts")}>
          <Bell size={12} /> Alerts {unreadAlerts > 0 && <span className="hub-tab-count">{unreadAlerts}</span>}
        </button>
      </div>

      {loading ? (
        <div className="hub-empty">Загрузка…</div>
      ) : tab === "needs_you" ? (
        needsYouTotal === 0 ? (
          <div className="hub-empty">
            Пока нет незакрытых задач из диалогов. Нажмите <strong>Look now</strong>, чтобы просканировать чаты.
          </div>
        ) : (
          <div className="cos-sections">
            {nowItems.length > 0 && (
              <section className="cos-group">
                <h2 className="cos-group-title">Срочно · {nowItems.length}</h2>
                <div className="cos-cards">{nowItems.map((item) => renderItemCard(item, "needs_you"))}</div>
              </section>
            )}
            {todayItems.length > 0 && (
              <section className="cos-group">
                <h2 className="cos-group-title">Сегодня · {todayItems.length}</h2>
                <div className="cos-cards">{todayItems.map((item) => renderItemCard(item, "needs_you"))}</div>
              </section>
            )}
          </div>
        )
      ) : tab === "being_handled" ? (
        items.beingHandled.length === 0 ? (
          <div className="hub-empty">Сейчас нет задач в работе.</div>
        ) : (
          <div className="cos-cards">{items.beingHandled.map((item) => renderItemCard(item, "handling"))}</div>
        )
      ) : tab === "snoozed" ? (
        items.snoozed.length === 0 ? (
          <div className="hub-empty">Нет отложенных задач.</div>
        ) : (
          <div className="cos-cards">{items.snoozed.map((item) => renderItemCard(item, "snoozed"))}</div>
        )
      ) : tab === "done" ? (
        items.done.length === 0 ? (
          <div className="hub-empty">Завершённых задач за сутки нет.</div>
        ) : (
          <div className="cos-cards">{items.done.map((item) => renderItemCard(item, "done"))}</div>
        )
      ) : inbox.length === 0 ? (
        <div className="hub-empty">Сигналов от наблюдателей пока нет.</div>
      ) : (
        <div className="cos-cards">
          {inbox.map((alert) => (
            <article className="hub-card" key={alert.id}>
              <div className="hub-card-meta">
                {alert.status === "unread" && <span className="hub-dot-now" />}
                <span className="hub-meta-label">{alert.source}</span>
                <span className="hub-meta-sep">·</span>
                <span>{alert.status}</span>
                <span className="hub-meta-time">{timeAgo(alert.createdAt)}</span>
              </div>
              <h3 className="hub-card-title">{alert.title}</h3>
              {alert.summary && <p className="hub-card-summary">{alert.summary}</p>}
              <div className="hub-card-actions">
                <button type="button" className="primary-mini" onClick={() => void handleAlertAction(alert, "act")}>
                  <Play size={11} /> Запустить бота
                </button>
                {alert.sessionId && (
                  <button type="button" className="ghost-mini" onClick={() => onOpenSession(alert.sessionId!)}>
                    <ArrowUpRight size={12} /> Открыть чат
                  </button>
                )}
                {alert.status === "unread" && (
                  <button type="button" className="ghost-mini" onClick={() => void handleAlertAction(alert, "read")}>
                    <Check size={12} /> Прочитано
                  </button>
                )}
                {alert.status !== "dismissed" && (
                  <button type="button" className="ghost-mini" onClick={() => void handleAlertAction(alert, "dismiss")}>
                    Скрыть
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
