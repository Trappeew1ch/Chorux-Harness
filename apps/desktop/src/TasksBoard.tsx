import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight, Check, Clock, LayoutGrid, List, PanelLeft, Play, Plus, RefreshCw, X,
} from "lucide-react";
import type { ChiefItemPriority, ChiefItemRecord } from "@chorux/core";
import type { BoardTaskRecord, BotProfile } from "./types";
import { api } from "./api";
import { classNames, timeAgo } from "./util";

interface Props {
  nonce: number;
  bots: BotProfile[];
  onShowSidebar?: () => void;
  onOpenSession: (sessionId: string) => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

type ColumnKey = "needs_you" | "being_handled" | "snoozed" | "done";
type SourceFilter = "all" | "open_loops" | "agent_tasks" | "alerts";

const COLUMNS: Array<{ key: ColumnKey; title: string }> = [
  { key: "needs_you", title: "Needs you" },
  { key: "being_handled", title: "Being handled" },
  { key: "snoozed", title: "Snoozed / Blocked" },
  { key: "done", title: "Done" },
];

type UnifiedEntry =
  | { kind: "chief"; column: ColumnKey; updatedAt: number; chief: ChiefItemRecord }
  | { kind: "task"; column: ColumnKey; updatedAt: number; task: BoardTaskRecord };

function chiefColumn(status: ChiefItemRecord["status"]): ColumnKey | null {
  if (status === "needs_you") return "needs_you";
  if (status === "being_handled") return "being_handled";
  if (status === "snoozed") return "snoozed";
  if (status === "done") return "done";
  return null;
}

function taskColumn(status: BoardTaskRecord["status"]): ColumnKey {
  if (status === "in_progress") return "being_handled";
  if (status === "blocked") return "snoozed";
  if (status === "completed") return "done";
  return "needs_you";
}

export function TasksBoard({
  nonce,
  bots,
  onShowSidebar,
  onOpenSession,
  onToast,
}: Props) {
  const [viewMode, setViewMode] = useState<"board" | "list">("board");
  const [filter, setFilter] = useState<SourceFilter>("all");
  const [chiefItems, setChiefItems] = useState<ChiefItemRecord[]>([]);
  const [tasks, setTasks] = useState<BoardTaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newPriority, setNewPriority] = useState<ChiefItemPriority>("today");
  const [newBotId, setNewBotId] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await api.boardTasks();
      setChiefItems(res.chiefItems);
      setTasks(res.tasks);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void load();
  }, [load, nonce]);

  async function submitNewTask(event: React.FormEvent) {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    try {
      await api.createBoardTask({
        title,
        priority: newPriority,
        ...(newBotId ? { botId: newBotId } : {}),
      });
      setNewTitle("");
      setCreating(false);
      await load();
      onToast("Задача добавлена", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function moveChief(id: string, status: ChiefItemRecord["status"]) {
    try {
      await api.chiefUpdateItem(id, {
        status,
        ...(status === "snoozed" ? { snoozeUntil: Date.now() + 4 * 3_600_000 } : {}),
      });
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function workOnChief(id: string) {
    try {
      const res = await api.chiefWorkOnItem(id);
      const targetSid = res.sessionId ?? res.item.workSessionId;
      if (targetSid) onOpenSession(targetSid);
      else onToast("Передано боту", "success");
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const entries = useMemo(() => {
    const out: UnifiedEntry[] = [];
    if (filter !== "agent_tasks") {
      for (const c of chiefItems) {
        if (filter === "open_loops" && c.kind !== "open_loop") continue;
        if (filter === "alerts" && c.kind === "open_loop") continue;
        const col = chiefColumn(c.status);
        if (!col) continue;
        out.push({ kind: "chief", column: col, updatedAt: c.updatedAt, chief: c });
      }
    }
    if (filter === "all" || filter === "agent_tasks") {
      for (const t of tasks) {
        out.push({ kind: "task", column: taskColumn(t.status), updatedAt: t.updatedAt, task: t });
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }, [chiefItems, tasks, filter]);

  const byCol = useMemo(() => {
    const map: Record<ColumnKey, UnifiedEntry[]> = {
      needs_you: [],
      being_handled: [],
      snoozed: [],
      done: [],
    };
    for (const entry of entries) map[entry.column].push(entry);
    map.done = map.done.slice(0, 25);
    return map;
  }, [entries]);

  const botName = (id?: string) => (id ? bots.find((b) => b.id === id)?.name ?? id : undefined);

  function renderEntry(entry: UnifiedEntry) {
    if (entry.kind === "chief") {
      const c = entry.chief;
      const assigned = botName(c.assignedBotId ?? c.sourceBotId);
      return (
        <article className="kanban-card" key={`chief:${c.id}`}>
          <div className="hub-card-meta">
            {c.priority === "now" && <span className="hub-dot-now" title="Срочно" />}
            <span className="hub-meta-label">{c.kind === "open_loop" ? "Open loop" : c.kind}</span>
            {assigned && <><span className="hub-meta-sep">·</span><span>{assigned}</span></>}
            <span className="hub-meta-time">{timeAgo(c.updatedAt)}</span>
          </div>
          <h4 className="kanban-card-title">{c.title}</h4>
          {c.summary && c.summary !== c.title && <p className="kanban-card-desc">{c.summary}</p>}
          {c.sourceSessionId && (
            <button type="button" className="hub-link-inline" onClick={() => onOpenSession(c.sourceSessionId!)}>
              {c.sourceSessionTitle ?? "Диалог"} <ArrowUpRight size={10} />
            </button>
          )}
          <div className="kanban-card-actions">
            {entry.column !== "being_handled" && entry.column !== "done" && (
              <button type="button" className="primary-mini" onClick={() => void workOnChief(c.id)}>
                <Play size={10} /> В работу
              </button>
            )}
            {c.workSessionId && (
              <button type="button" className="ghost-mini" onClick={() => onOpenSession(c.workSessionId!)}>
                <ArrowUpRight size={10} /> Сессия
              </button>
            )}
            {entry.column !== "done" && (
              <button type="button" className="ghost-mini" onClick={() => void moveChief(c.id, "done")}>
                <Check size={10} /> Готово
              </button>
            )}
            {entry.column === "needs_you" && (
              <button type="button" className="ghost-mini" onClick={() => void moveChief(c.id, "snoozed")}>
                <Clock size={10} /> 4ч
              </button>
            )}
          </div>
        </article>
      );
    }

    const t = entry.task;
    return (
      <article className="kanban-card" key={`task:${t.id}`}>
        <div className="hub-card-meta">
          <span className="hub-meta-label">Agent task</span>
          {t.assignedAgent && <><span className="hub-meta-sep">·</span><span>{t.assignedAgent}</span></>}
          <span className="hub-meta-time">{timeAgo(t.updatedAt)}</span>
        </div>
        <h4 className="kanban-card-title">{t.title}</h4>
        {t.description && <p className="kanban-card-desc">{t.description}</p>}
        <div className="kanban-card-meta">
          {t.files.length > 0 && <span className="hub-meta-time">{t.files.length} files</span>}
          <button type="button" className="hub-link-inline" onClick={() => onOpenSession(t.sessionId)}>
            {t.sessionTitle} <ArrowUpRight size={10} />
          </button>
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
            <LayoutGrid size={18} />
            <h1>Tasks Board</h1>
          </div>
          <p>Все открытые задачи из диалогов, ручные поручения и шаги выполнения ботов.</p>
        </div>
        <div className="bots-automations-head-actions">
          <button
            type="button"
            className={classNames("ghost-mini", viewMode === "board" && "is-active")}
            onClick={() => setViewMode("board")}
          >
            <LayoutGrid size={12} /> Board
          </button>
          <button
            type="button"
            className={classNames("ghost-mini", viewMode === "list" && "is-active")}
            onClick={() => setViewMode("list")}
          >
            <List size={12} /> List
          </button>
          <button type="button" className="ghost-mini" title="Обновить" onClick={() => void load()}>
            <RefreshCw size={13} /> Refresh
          </button>
          <button type="button" className="primary-mini" onClick={() => setCreating((v) => !v)}>
            <Plus size={13} /> {creating ? "Close" : "New task"}
          </button>
        </div>
      </header>

      {creating && (
        <form className="bots-automations-form" onSubmit={(e) => void submitNewTask(e)}>
          <div className="bots-automations-form-grid">
            <label style={{ gridColumn: "1 / -1" }}>
              <span>Задача</span>
              <input
                type="text"
                placeholder="Что нужно сделать или отследить…"
                value={newTitle}
                autoFocus
                onChange={(e) => setNewTitle(e.target.value)}
              />
            </label>
            <label>
              <span>Приоритет</span>
              <select value={newPriority} onChange={(e) => setNewPriority(e.target.value as ChiefItemPriority)}>
                <option value="today">Today</option>
                <option value="now">Now (urgent)</option>
              </select>
            </label>
            <label>
              <span>Бот</span>
              <select value={newBotId} onChange={(e) => setNewBotId(e.target.value)}>
                <option value="">Chief / Auto</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="bots-automations-form-foot">
            <button type="button" className="ghost-mini" onClick={() => setCreating(false)}>
              <X size={12} /> Отмена
            </button>
            <button type="submit" className="primary-mini">Добавить</button>
          </div>
        </form>
      )}

      <div className="hub-tabs">
        {(
          [
            ["all", "All"],
            ["open_loops", "Open loops"],
            ["agent_tasks", "Agent tasks"],
            ["alerts", "Alerts & Findings"],
          ] as Array<[SourceFilter, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={classNames("hub-tab", filter === key && "is-active")}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="hub-empty">Загрузка задач…</div>
      ) : viewMode === "board" ? (
        <div className="kanban-grid">
          {COLUMNS.map((col) => (
            <section className="kanban-col" key={col.key}>
              <header className="kanban-col-head">
                <h3>{col.title}</h3>
                <span className="kanban-col-count">{byCol[col.key].length}</span>
              </header>
              <div className="kanban-col-list">
                {byCol[col.key].length === 0 ? (
                  <div className="kanban-empty">Пусто</div>
                ) : (
                  byCol[col.key].map(renderEntry)
                )}
              </div>
            </section>
          ))}
        </div>
      ) : entries.length === 0 ? (
        <div className="hub-empty">Задач по выбранному фильтру пока нет.</div>
      ) : (
        <div className="cos-cards">{entries.map(renderEntry)}</div>
      )}
    </div>
  );
}
