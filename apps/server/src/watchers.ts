import {
  buildWatcherPrompt,
  evaluateGithubSnapshot,
  evaluateRssSnapshot,
  evaluateUrlSnapshot,
  now,
  type InboxItemRecord,
  type WatcherEvalResult,
  type WatcherRecord,
} from "@chorux/core";
import type { Storage } from "@chorux/storage";

export interface WatcherRunnerDeps {
  storage: Storage;
  fetchImpl?: typeof fetch;
  powerAllowsBackground?: () => Promise<boolean> | boolean;
  onWatcherUpdated?: (watcher: WatcherRecord) => void;
  onInboxCreated?: (item: InboxItemRecord, watcher: WatcherRecord) => void;
  runBot?: (
    botId: string,
    prompt: string,
    opts?: { source?: string },
  ) => Promise<{ ok: boolean; sessionId?: string; skipped?: boolean; error?: string }>;
}

function githubApiUrl(target: string): string {
  const clean = target.trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`GitHub watcher target must be "owner/repo" (got "${target}").`);
  }
  return `https://api.github.com/repos/${parts[0]}/${parts[1]}/events?per_page=15`;
}

export class WatcherRunner {
  private checking = new Set<string>();
  private tickActive = false;

  constructor(private readonly deps: WatcherRunnerDeps) {}

  private get fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  private async evaluateRemote(watcher: WatcherRecord): Promise<WatcherEvalResult> {
    if (watcher.kind === "webhook") {
      return { changed: false };
    }
    if (watcher.kind === "url_change") {
      const res = await this.fetchFn(watcher.target, {
        headers: { "user-agent": "Chorux-Watcher/1.0" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${watcher.target}`);
      const body = await res.text();
      return evaluateUrlSnapshot(watcher.lastHash, body, watcher.target);
    }
    if (watcher.kind === "rss_feed") {
      const res = await this.fetchFn(watcher.target, {
        headers: { "user-agent": "Chorux-Watcher/1.0", accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching feed ${watcher.target}`);
      const xml = await res.text();
      return evaluateRssSnapshot(watcher.lastSeenId, xml, watcher.target);
    }
    if (watcher.kind === "github_repo") {
      const url = githubApiUrl(watcher.target);
      const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
      const headers: Record<string, string> = {
        "user-agent": "Chorux-Watcher/1.0",
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      };
      const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} for ${watcher.target}`);
      const data = await res.json();
      const events = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      return evaluateGithubSnapshot(watcher.lastSeenId, events, watcher.target);
    }
    return { changed: false };
  }

  private async dispatchInboxEvent(
    watcher: WatcherRecord,
    event: { title: string; summary: string; url?: string; payload?: Record<string, unknown> },
  ): Promise<InboxItemRecord> {
    let item = this.deps.storage.createInboxItem({
      source: watcher.kind === "webhook" ? "webhook" : `watcher:${watcher.kind}`,
      watcherId: watcher.id,
      botId: watcher.botId,
      title: event.title,
      summary: event.summary,
      url: event.url,
      status: "unread",
      payload: event.payload,
    });

    this.deps.onInboxCreated?.(item, watcher);

    if (watcher.autoRun && watcher.botId && this.deps.runBot) {
      try {
        const prompt = buildWatcherPrompt(watcher, event);
        const runRes = await this.deps.runBot(watcher.botId, prompt, { source: `watcher:${watcher.id}` });
        if (runRes.ok && runRes.sessionId && !runRes.skipped) {
          item = this.deps.storage.updateInboxItem(item.id, { status: "acted", sessionId: runRes.sessionId }) ?? item;
        }
      } catch {
        // Inbox item still remains unread for manual review.
      }
    }

    return item;
  }

  async checkWatcher(watcherId: string, opts?: { force?: boolean }): Promise<{
    ok: boolean;
    changed?: boolean;
    inboxItem?: InboxItemRecord;
    error?: string;
  }> {
    const watcher = this.deps.storage.getWatcher(watcherId);
    if (!watcher) return { ok: false, error: "Watcher not found." };
    if (!opts?.force && !watcher.enabled) return { ok: true, changed: false };
    if (watcher.kind === "webhook") return { ok: true, changed: false };
    if (this.checking.has(watcherId)) return { ok: true, changed: false };

    this.checking.add(watcherId);
    const checkedAt = now();
    try {
      const evalRes = await this.evaluateRemote(watcher);
      const updated = this.deps.storage.updateWatcherState(watcherId, {
        lastCheckedAt: checkedAt,
        lastHash: evalRes.nextHash ?? watcher.lastHash,
        lastSeenId: evalRes.nextSeenId ?? watcher.lastSeenId,
        lastError: null,
      }) ?? watcher;
      this.deps.onWatcherUpdated?.(updated);

      if (!evalRes.changed) {
        return { ok: true, changed: false };
      }

      const event = {
        title: evalRes.title ?? `${watcher.name}: update`,
        summary: evalRes.summary ?? `Detected change on ${watcher.target}.`,
        url: evalRes.url ?? watcher.target,
        payload: evalRes.items ? { items: evalRes.items } : undefined,
      };
      const inboxItem = await this.dispatchInboxEvent(updated, event);
      return { ok: true, changed: true, inboxItem };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const updated = this.deps.storage.updateWatcherState(watcherId, {
        lastCheckedAt: checkedAt,
        lastError: message,
      });
      if (updated) this.deps.onWatcherUpdated?.(updated);
      return { ok: false, error: message };
    } finally {
      this.checking.delete(watcherId);
    }
  }

  async triggerWebhook(
    watcherId: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; inboxItem?: InboxItemRecord; error?: string }> {
    const watcher = this.deps.storage.getWatcher(watcherId);
    if (!watcher) return { ok: false, error: "Watcher not found." };
    if (!watcher.enabled) return { ok: false, error: "Watcher is paused." };

    const title = typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim().slice(0, 200)
      : `${watcher.name} event`;
    const summary = typeof payload.summary === "string" && payload.summary.trim()
      ? payload.summary.trim().slice(0, 1200)
      : typeof payload.text === "string" && payload.text.trim()
        ? payload.text.trim().slice(0, 1200)
        : JSON.stringify(payload).slice(0, 500);
    const url = typeof payload.url === "string" && payload.url.trim() ? payload.url.trim() : undefined;

    const updated = this.deps.storage.updateWatcherState(watcherId, {
      lastCheckedAt: now(),
      lastError: null,
    }) ?? watcher;
    this.deps.onWatcherUpdated?.(updated);

    const inboxItem = await this.dispatchInboxEvent(updated, { title, summary, url, payload });
    return { ok: true, inboxItem };
  }

  async tick(): Promise<void> {
    if (this.tickActive) return;
    if (this.deps.powerAllowsBackground) {
      const allowed = await Promise.resolve(this.deps.powerAllowsBackground()).catch(() => true);
      if (!allowed) return;
    }

    this.tickActive = true;
    try {
      const current = now();
      for (const watcher of this.deps.storage.listWatchers()) {
        if (!watcher.enabled || watcher.kind === "webhook") continue;
        const dueAt = (watcher.lastCheckedAt ?? 0) + watcher.intervalSec * 1000;
        if (watcher.lastCheckedAt && current < dueAt) continue;
        await this.checkWatcher(watcher.id).catch(() => undefined);
      }
    } finally {
      this.tickActive = false;
    }
  }
}
