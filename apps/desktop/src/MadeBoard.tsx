import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Layers, PanelLeft, RefreshCw, Search } from "lucide-react";
import type { MadeItem } from "./types";
import { api } from "./api";
import { classNames, timeAgo } from "./util";

interface Props {
  onShowSidebar?: () => void;
  onOpenSession: (sessionId: string) => void;
}

type MadeFilter = "all" | "file" | "brief" | "report";

const KIND_LABEL: Record<MadeItem["kind"], string> = {
  file: "File",
  brief: "Brief",
  report: "Report",
};

export function MadeBoard({ onShowSidebar, onOpenSession }: Props) {
  const [items, setItems] = useState<MadeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<MadeFilter>("all");
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.madeItems(120);
      setItems(res.items);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== "all" && item.kind !== filter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        (item.path?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [items, filter, query]);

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
            <Layers size={18} />
            <h1>Made</h1>
          </div>
          <p>Результаты работы: созданные файлы, артефакты, сводки Chief of Staff и отчёты.</p>
        </div>
        <div className="bots-automations-head-actions">
          <div className="made-search">
            <Search size={13} />
            <input
              type="text"
              placeholder="Фильтр по названию или пути…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="button" className="ghost-mini" title="Обновить" onClick={() => void load()}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
      </header>

      <div className="hub-tabs">
        {(
          [
            ["all", "All"],
            ["file", "Files & Code"],
            ["brief", "Briefs"],
            ["report", "Reports"],
          ] as Array<[MadeFilter, string]>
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
        <div className="hub-empty">Собираем артефакты и сводки…</div>
      ) : filtered.length === 0 ? (
        <div className="hub-empty">Пока нет результатов под выбранный фильтр.</div>
      ) : (
        <div className="made-grid">
          {filtered.map((item) => (
            <article className="made-card" key={item.id}>
              <div className="hub-card-meta">
                <span className="hub-meta-label">{KIND_LABEL[item.kind]}</span>
                <span className="hub-meta-time">{timeAgo(item.createdAt)}</span>
              </div>
              <h3 className="made-card-title" title={item.title}>{item.title}</h3>
              <p className="made-card-sub">{item.subtitle}</p>
              {item.path && <div className="made-card-path" title={item.path}>{item.path}</div>}
              {item.sessionId && (
                <div className="made-card-foot">
                  <button type="button" className="ghost-mini" onClick={() => onOpenSession(item.sessionId!)}>
                    <ArrowUpRight size={12} /> Открыть чат
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
