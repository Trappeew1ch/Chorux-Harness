import { useCallback, useEffect, useMemo, useState } from "react";
import { Bookmark, Brain, Pin, Plus, RefreshCw, Search, Trash2, Users } from "lucide-react";
import { api } from "./api";
import type { BotMemoryEntry, BotMemoryScopeView, BotMemorySnapshot } from "./types";
import { classNames } from "./util";

type Target =
  | { kind: "bot"; botId: string; botName: string; isolated?: boolean }
  | { kind: "group"; groupId: string; groupName: string };

export function BotMemoryPanel({ target, refreshToken = 0 }: { target: Target; refreshToken?: number }) {
  const [snap, setSnap] = useState<BotMemorySnapshot | null>(null);
  const [tab, setTab] = useState<"own" | "team">("own");
  const [topicFilter, setTopicFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const [newText, setNewText] = useState("");
  const [newTopic, setNewTopic] = useState("");
  const [pinned, setPinned] = useState(false);

  const isolated = target.kind === "bot" && Boolean(target.isolated);
  const targetId = target.kind === "bot" ? target.botId : target.groupId;

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(undefined);
    try {
      const next = target.kind === "bot"
        ? await api.botMemory(targetId, signal)
        : await api.groupMemory(targetId, signal);
      setSnap(next);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : "Could not load memory.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [target.kind, targetId]);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, refreshToken]);

  useEffect(() => {
    if (isolated && tab === "team") setTab("own");
    setTopicFilter("all");
  }, [isolated, tab, targetId]);

  const activeScopeView: BotMemoryScopeView | undefined = useMemo(() => {
    if (!snap) return undefined;
    return tab === "team" && snap.team ? snap.team : snap;
  }, [snap, tab]);

  const topicNames = useMemo(
    () => (activeScopeView?.topics ?? []).map((t) => t.name).sort(),
    [activeScopeView],
  );

  const visibleEntries = useMemo<Array<BotMemoryEntry & { section: string }>>(() => {
    if (!activeScopeView) return [];
    const list: Array<BotMemoryEntry & { section: string }> = [];
    for (const e of activeScopeView.entries) {
      const section = e.topic ? `[[${e.topic}]]` : "MEMORY.md";
      if (topicFilter === "all") {
        list.push({ ...e, section });
      } else if (topicFilter === "MEMORY.md" && !e.topic) {
        list.push({ ...e, section });
      } else if (e.topic === topicFilter) {
        list.push({ ...e, section });
      }
    }
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((e) =>
      e.text.toLowerCase().includes(q)
      || e.section.toLowerCase().includes(q)
      || (e.by ?? "").toLowerCase().includes(q),
    );
  }, [activeScopeView, topicFilter, search]);

  async function addMemory(event: React.FormEvent) {
    event.preventDefault();
    if (!newText.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const payload = {
        text: newText.trim(),
        topic: newTopic.trim() || undefined,
        pinned,
      };
      if (target.kind === "bot") {
        await api.rememberBotMemory(target.botId, {
          ...payload,
          scope: tab === "team" ? "team" : "bot",
        });
      } else {
        await api.rememberGroupMemory(target.groupId, {
          ...payload,
          scope: tab === "team" ? "team" : "group",
        });
      }
      setNewText("");
      setNewTopic("");
      setPinned(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save memory entry.");
    } finally {
      setBusy(false);
    }
  }

  async function removeEntry(entry: BotMemoryEntry & { section: string }) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const topic = entry.section.startsWith("[[") ? entry.section.slice(2, -2) : undefined;
      if (target.kind === "bot") {
        await api.forgetBotMemory(target.botId, {
          query: entry.id,
          topic,
          scope: tab === "team" ? "team" : "bot",
        });
      } else {
        await api.forgetGroupMemory(target.groupId, {
          query: entry.id,
          topic,
          scope: tab === "team" ? "team" : "group",
        });
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove memory entry.");
    } finally {
      setBusy(false);
    }
  }

  const totalOwn = snap?.entries.length ?? 0;
  const totalTeam = snap?.team?.entries.length ?? 0;

  return (
    <div className="bot-inspector-content">
      <div className="bot-mem-head-row">
        {!isolated ? (
          <div className="bot-mode-group" role="tablist" aria-label="Memory scope">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "own"}
              className={classNames("bot-mode-btn", tab === "own" && "active")}
              onClick={() => setTab("own")}
            >
              <Brain size={11} />
              <span>{target.kind === "bot" ? target.botName : "Group"} ({totalOwn})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "team"}
              className={classNames("bot-mode-btn", tab === "team" && "active")}
              onClick={() => setTab("team")}
            >
              <Users size={11} />
              <span>Team ({totalTeam})</span>
            </button>
          </div>
        ) : (
          <span className="bot-mem-isolated-note">Private isolated memory only</span>
        )}
        <button
          type="button"
          className="bot-text-action"
          onClick={() => void load()}
          disabled={loading}
          title="Refresh memory"
        >
          <RefreshCw size={11} className={loading ? "spin" : ""} /> Refresh
        </button>
      </div>

      {error && <p className="bot-error">{error}</p>}

      <form className="bot-mem-form" onSubmit={(e) => void addMemory(e)}>
        <textarea
          rows={2}
          value={newText}
          onChange={(e) => setNewText(e.target.value)}
          placeholder={tab === "team" ? "Add a shared team fact or rule…" : "Remember a durable preference, constraint, or finding…"}
          disabled={busy}
        />
        <div className="bot-mem-form-row">
          <input
            type="text"
            value={newTopic}
            onChange={(e) => setNewTopic(e.target.value)}
            placeholder="Topic (optional, e.g. pricing)"
            disabled={busy}
          />
          <label className="bot-mem-pin">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            <Pin size={11} /> Pin
          </label>
          <button type="submit" className="bot-button" disabled={busy || !newText.trim()}>
            <Plus size={12} /> Save
          </button>
        </div>
      </form>

      <div className="bot-mem-filter-row">
        <label className="bot-roster-search">
          <Search size={11} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search memory or [[topic]]…"
          />
        </label>
      </div>

      {topicNames.length > 0 && (
        <div className="bot-mem-topics">
          <button
            type="button"
            className={classNames("bot-mem-chip", topicFilter === "all" && "active")}
            onClick={() => setTopicFilter("all")}
          >
            All
          </button>
          <button
            type="button"
            className={classNames("bot-mem-chip", topicFilter === "MEMORY.md" && "active")}
            onClick={() => setTopicFilter("MEMORY.md")}
          >
            MEMORY.md
          </button>
          {topicNames.map((t) => (
            <button
              key={t}
              type="button"
              className={classNames("bot-mem-chip", topicFilter === t && "active")}
              onClick={() => setTopicFilter(t)}
            >
              [[{t}]]
            </button>
          ))}
        </div>
      )}

      {loading && !snap ? (
        <p className="bot-panel-empty">Loading structured memory…</p>
      ) : visibleEntries.length === 0 ? (
        <p className="bot-panel-empty">
          {search
            ? `No entries match “${search}”.`
            : "No structured Markdown memories saved yet. Bots also record durable facts here automatically via BotRemember."}
        </p>
      ) : (
        <ul className="bot-mem-list">
          {visibleEntries.map((entry) => (
            <li key={`${entry.section}:${entry.id}`} className="bot-mem-card">
              <div className="bot-mem-card-top">
                <span className="bot-mem-meta">
                  <Bookmark size={10} />
                  <strong>{entry.section}</strong>
                  {entry.added && <span>· {entry.added}</span>}
                  {entry.by && <span>· {entry.by}</span>}
                  {entry.pinned && <span className="bot-mem-pin-pill">pinned</span>}
                </span>
                <button
                  type="button"
                  className="bot-mem-forget"
                  disabled={busy}
                  onClick={() => void removeEntry(entry)}
                  title="Forget entry"
                  aria-label="Forget entry"
                >
                  <Trash2 size={11} />
                </button>
              </div>
              <p className="bot-mem-text">{entry.text}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
