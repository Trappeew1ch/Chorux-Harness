import { useEffect, useState } from "react";
import { Bell, Eye, Play, RefreshCw } from "lucide-react";
import type { BotProfile, InboxItemRecord, WatcherKind, WatcherRecord } from "./types";
import { api } from "./api";
import { classNames, formatDateTime } from "./util";

interface Props {
  bots: BotProfile[];
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
  onOpenSession?: (sessionId: string) => void;
  onInboxChanged?: (unreadCount: number) => void;
}

const KIND_LABELS: Record<WatcherKind, string> = {
  url_change: "Web page diff",
  rss_feed: "RSS / Atom feed",
  github_repo: "GitHub repo events",
  webhook: "Webhook trigger",
};

interface DraftWatcher {
  name: string;
  kind: WatcherKind;
  target: string;
  botId: string;
  intervalSec: number;
  autoRun: boolean;
  promptTemplate: string;
}

const EMPTY_DRAFT: DraftWatcher = {
  name: "",
  kind: "url_change",
  target: "",
  botId: "",
  intervalSec: 300,
  autoRun: false,
  promptTemplate: "",
};

export function WatchersSettings({ bots, onToast, onOpenSession, onInboxChanged }: Props) {
  const [tab, setTab] = useState<"inbox" | "watchers">("inbox");
  const [watchers, setWatchers] = useState<WatcherRecord[]>([]);
  const [inbox, setInbox] = useState<InboxItemRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [draft, setDraft] = useState<DraftWatcher | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [wRes, iRes] = await Promise.all([api.watchers(), api.inbox()]);
      setWatchers(wRes.watchers);
      setInbox(iRes.items);
      setUnreadCount(iRes.unreadCount);
      onInboxChanged?.(iRes.unreadCount);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load Watchers & Inbox.", "error");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function createWatcher() {
    if (!draft) return;
    if (!draft.name.trim()) {
      onToast("Watcher name is required.", "error");
      return;
    }
    if (draft.kind !== "webhook" && !draft.target.trim()) {
      onToast("Target URL or owner/repo is required.", "error");
      return;
    }
    setBusy(true);
    try {
      await api.createWatcher({
        name: draft.name.trim(),
        kind: draft.kind,
        target: draft.target.trim(),
        botId: draft.botId || null,
        intervalSec: Math.max(30, Number(draft.intervalSec) || 300),
        autoRun: draft.autoRun,
        promptTemplate: draft.promptTemplate.trim() || null,
      });
      setDraft(null);
      await refresh();
      onToast("Watcher created.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save watcher.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function runCheck(watcher: WatcherRecord) {
    setBusy(true);
    try {
      const res = await api.checkWatcher(watcher.id);
      await refresh();
      if (!res.ok) onToast(res.error ?? "Check failed.", "error");
      else if (res.changed) onToast(`New change found on ${watcher.name}.`, "success");
      else onToast(`${watcher.name}: no new changes.`, "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Watcher check failed.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function actOnItem(item: InboxItemRecord) {
    setBusy(true);
    try {
      const res = await api.actInbox(item.id);
      await refresh();
      if (res.sessionId && onOpenSession) {
        onOpenSession(res.sessionId);
      }
      onToast("Bot started on inbox item.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to act on item.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-panel">
      <div className="settings-group-head">
        <div>
          <h2 className="settings-group-title">Watchers &amp; Inbox</h2>
          <p className="settings-desc">
            Passive monitors watch web pages, RSS feeds, GitHub repos, or webhooks and queue proactive triggers into your Inbox.
          </p>
        </div>
        <div className="watcher-subtabs" role="tablist">
          <button
            type="button"
            className={classNames("ghost-mini", tab === "inbox" && "active-pill")}
            onClick={() => setTab("inbox")}
          >
            <Bell size={11} /> Inbox {unreadCount > 0 ? `(${unreadCount})` : ""}
          </button>
          <button
            type="button"
            className={classNames("ghost-mini", tab === "watchers" && "active-pill")}
            onClick={() => setTab("watchers")}
          >
            <Eye size={11} /> Watchers ({watchers.length})
          </button>
          {tab === "watchers" && (
            <button type="button" className="primary-mini" onClick={() => setDraft({ ...EMPTY_DRAFT })}>
              New watcher
            </button>
          )}
        </div>
      </div>

      {tab === "inbox" && (
        <div className="settings-group">
          {inbox.length === 0 ? (
            <p className="automations-empty">
              Your proactive Inbox is empty. Enable a Watcher (or send a webhook trigger) to receive updates here.
            </p>
          ) : (
            inbox.map((item) => (
              <div key={item.id} className={classNames("vault-row inbox-row", item.status === "unread" && "unread")}>
                <span className={classNames("status-dot", item.status === "unread" ? "attention" : item.status === "acted" ? "done" : "idle")} />
                <div className="archive-main">
                  <b>{item.title}</b>
                  <span className="inbox-summary">{item.summary}</span>
                  <div className="vault-meta-row">
                    <span className="vault-chip">{item.source}</span>
                    <span className="vault-chip">{item.status}</span>
                    <span className="vault-chip">{formatDateTime(item.createdAt)}</span>
                  </div>
                </div>
                <div className="automation-actions-row">
                  {item.sessionId && onOpenSession && (
                    <button type="button" className="ghost-mini" onClick={() => onOpenSession(item.sessionId!)}>Open chat</button>
                  )}
                  <button type="button" className="primary-mini" disabled={busy} onClick={() => void actOnItem(item)}>
                    <Play size={10} /> Act
                  </button>
                  {item.status === "unread" && (
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={busy}
                      onClick={() => void api.updateInbox(item.id, { status: "read" }).then(refresh)}
                    >
                      Mark read
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost-mini danger"
                    disabled={busy}
                    onClick={() => void api.deleteInbox(item.id).then(refresh)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === "watchers" && (
        <div className="settings-group">
          {draft && (
            <div className="automation-form">
              <div className="field-row">
                <div className="field">
                  <span>Name</span>
                  <input value={draft.name} placeholder="Competitor pricing" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </div>
                <div className="field">
                  <span>Source type</span>
                  <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as WatcherKind })}>
                    {Object.entries(KIND_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>{label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="field-row">
                <div className="field">
                  <span>{draft.kind === "github_repo" ? "Repository (owner/repo)" : draft.kind === "webhook" ? "Label / slug (optional)" : "URL"}</span>
                  <input
                    value={draft.target}
                    placeholder={draft.kind === "github_repo" ? "vercel/next.js" : "https://example.com/pricing"}
                    onChange={(e) => setDraft({ ...draft, target: e.target.value })}
                  />
                </div>
                <div className="field">
                  <span>Interval (sec)</span>
                  <input
                    type="number"
                    min={30}
                    value={draft.intervalSec}
                    onChange={(e) => setDraft({ ...draft, intervalSec: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div className="field-row">
                <div className="field">
                  <span>Assigned bot (optional)</span>
                  <select value={draft.botId} onChange={(e) => setDraft({ ...draft, botId: e.target.value })}>
                    <option value="">None (queue in Inbox only)</option>
                    {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </div>
                <label className="automation-reuse">
                  <input
                    type="checkbox"
                    checked={draft.autoRun}
                    onChange={(e) => setDraft({ ...draft, autoRun: e.target.checked })}
                  />
                  <span>Auto-run assigned bot when triggered</span>
                </label>
              </div>
              <div className="field">
                <span>Prompt template (optional · supports {"{{title}}"}, {"{{summary}}"}, {"{{url}}"})</span>
                <textarea
                  rows={2}
                  value={draft.promptTemplate}
                  placeholder="Review {{title}} at {{url}} and prepare a brief summary."
                  onChange={(e) => setDraft({ ...draft, promptTemplate: e.target.value })}
                />
              </div>
              <div className="automation-form-actions">
                <button type="button" className="ghost-mini" onClick={() => setDraft(null)}>Cancel</button>
                <button type="button" className="primary-mini" disabled={busy} onClick={() => void createWatcher()}>Create</button>
              </div>
            </div>
          )}

          {watchers.length === 0 && !draft ? (
            <p className="automations-empty">
              No watchers yet. Create one to monitor a page, RSS feed, GitHub repository, or incoming webhook.
            </p>
          ) : (
            watchers.map((w) => {
              const botName = w.botId ? bots.find((b) => b.id === w.botId)?.name : undefined;
              return (
                <div key={w.id} className={classNames("vault-row", !w.enabled && "off")}>
                  <span className={classNames("status-dot", w.lastError ? "failed" : w.enabled ? "done" : "idle")} title={w.lastError || undefined} />
                  <div className="archive-main">
                    <b>{w.name}</b>
                    <span>{KIND_LABELS[w.kind]} · {w.target}</span>
                    <div className="vault-meta-row">
                      <span className="vault-chip">every {w.intervalSec}s</span>
                      {botName && <span className="vault-chip is-accent">bot: {botName}</span>}
                      {w.autoRun && <span className="vault-chip">auto-run</span>}
                      {w.lastCheckedAt && <span className="vault-chip">checked {formatDateTime(w.lastCheckedAt)}</span>}
                    </div>
                  </div>
                  <div className="automation-actions-row">
                    {w.kind !== "webhook" && (
                      <button type="button" className="ghost-mini" disabled={busy} onClick={() => void runCheck(w)}>
                        <RefreshCw size={10} /> Check
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={busy}
                      onClick={() => void api.updateWatcher(w.id, { enabled: !w.enabled }).then(refresh)}
                    >
                      {w.enabled ? "Pause" : "Resume"}
                    </button>
                    <button
                      type="button"
                      className="ghost-mini danger"
                      disabled={busy}
                      onClick={() => void api.deleteWatcher(w.id).then(refresh)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
