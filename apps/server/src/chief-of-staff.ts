import {
  buildDialogMiningPrompt,
  chiefDedupeKey,
  extractHeuristicOpenLoops,
  formatChiefBriefMarkdown,
  groupAndRankChiefItems,
  normalizeChiefSettings,
  parseDialogMiningResponse,
  type ChiefBriefRecord,
  type ChiefFeedback,
  type ChiefItemRecord,
  type ChiefOfStaffSettings,
  type GroupedChiefItems,
} from "@chorux/core";
import type { LlmProvider } from "@chorux/llm";
import type { Storage } from "@chorux/storage";
import type { BotProfile } from "./bots";
import { completeText } from "./llm-once";

const CHIEF_SETTINGS_KV = "chief:settings";

export interface ChiefOfStaffDeps {
  storage: Storage;
  listBots: () => BotProfile[];
  getProvider: () => LlmProvider;
  runBot: (botId: string, prompt: string) => Promise<{
    ok: boolean;
    sessionId?: string;
    reply?: string;
    error?: string;
  }>;
  runSessionPrompt: (prompt: string, title?: string) => Promise<{
    ok: boolean;
    sessionId?: string;
    reply?: string;
    error?: string;
  }>;
  onUpdated: (payload: { needsYouCount: number; item?: ChiefItemRecord; brief?: ChiefBriefRecord }) => void;
  onNotifyBrief?: (brief: ChiefBriefRecord, needsYou: ChiefItemRecord[]) => Promise<void>;
}

function localDayAndHHMM(ts: number): { day: string; hhmm: string } {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return { day: `${y}-${m}-${day}`, hhmm: `${hh}:${mm}` };
}

export class ChiefOfStaffService {
  private scanning = false;

  constructor(private readonly deps: ChiefOfStaffDeps) {}

  getSettings(): ChiefOfStaffSettings {
    const raw = this.deps.storage.getKV<unknown>(CHIEF_SETTINGS_KV, null);
    return normalizeChiefSettings(raw);
  }

  saveSettings(patch: Partial<ChiefOfStaffSettings>): ChiefOfStaffSettings {
    const current = this.getSettings();
    const next = normalizeChiefSettings({ ...current, ...patch });
    this.deps.storage.setKV(CHIEF_SETTINGS_KV, next);
    this.deps.onUpdated({ needsYouCount: this.deps.storage.needsYouCount() });
    return next;
  }

  snapshot(): {
    settings: ChiefOfStaffSettings;
    needsYouCount: number;
    items: GroupedChiefItems;
    briefs: ChiefBriefRecord[];
  } {
    this.deps.storage.wakeSnoozedChiefItems();
    const all = this.deps.storage.listChiefItems({ limit: 200 });
    return {
      settings: this.getSettings(),
      needsYouCount: this.deps.storage.needsYouCount(),
      items: groupAndRankChiefItems(all),
      briefs: this.deps.storage.listChiefBriefs(15),
    };
  }

  async lookNow(
    kind: "morning" | "evening" | "manual" = "manual",
    opts: { saveBrief?: boolean; nowMs?: number } = {},
  ): Promise<{
    settings: ChiefOfStaffSettings;
    needsYouCount: number;
    items: GroupedChiefItems;
    brief: ChiefBriefRecord | null;
    newItemsCount: number;
  }> {
    if (this.scanning) {
      const snap = this.snapshot();
      return { ...snap, brief: snap.briefs[0] ?? null, newItemsCount: 0 };
    }
    this.scanning = true;
    const nowMs = opts.nowMs ?? Date.now();
    try {
      this.deps.storage.wakeSnoozedChiefItems(nowMs);
      const settings = this.getSettings();
      const excluded = new Set(settings.excludedBotIds);
      let newItemsCount = 0;
      let raisedNow = false;

      // 1. Unread watcher / proactive inbox findings
      for (const inbox of this.deps.storage.listInboxItems({ status: "unread", limit: 20 })) {
        if (inbox.botId && excluded.has(inbox.botId)) continue;
        const res = this.deps.storage.upsertChiefItem({
          kind: "bot_finding",
          priority: "today",
          status: "needs_you",
          title: inbox.title,
          summary: inbox.summary,
          proposedAction: `Проверь событие «${inbox.title}» (${inbox.summary}) и подготовь конкретные следующие шаги.${inbox.url ? ` Источник: ${inbox.url}` : ""}`,
          ...(inbox.sessionId ? { sourceSessionId: inbox.sessionId } : {}),
          ...(inbox.botId ? { sourceBotId: inbox.botId } : {}),
          dedupeKey: chiefDedupeKey("bot_finding", inbox.id, inbox.title),
        });
        if (res.created) newItemsCount++;
      }

      // 2. Dialog & Open-Loop Miner across recent sessions
      const sinceMs = nowMs - settings.lookbackHours * 3_600_000;
      const digests = this.deps.storage
        .listRecentSessionDigests(sinceMs, 15)
        .filter((d) => !d.botId || !excluded.has(d.botId));

      if (digests.length) {
        const existingTitles = this.deps.storage
          .listChiefItems({ limit: 80 })
          .filter((i) => i.status !== "dismissed")
          .map((i) => i.title);

        let mined: ReturnType<typeof parseDialogMiningResponse> = [];
        const provider = this.deps.getProvider();
        if (provider.id !== "mock") {
          try {
            const prompt = buildDialogMiningPrompt(digests, {
              learnedRules: settings.learnedRules,
              existingTitles,
              kind,
            });
            const raw = await completeText(
              provider,
              [{ role: "user", content: [{ type: "text", text: prompt }] }],
              {
                effort: "standard",
                maxTokens: 1600,
                signal: AbortSignal.timeout(45_000),
                systemStatic: "You are a proactive Chief of Staff analyzing user conversations for forgotten tasks and open loops. Return ONLY valid JSON.",
              },
            );
            mined = parseDialogMiningResponse(raw, digests);
          } catch {
            mined = [];
          }
        }
        if (!mined.length) {
          mined = extractHeuristicOpenLoops(digests, settings.learnedRules);
        }

        for (const cand of mined) {
          const res = this.deps.storage.upsertChiefItem({
            kind: cand.kind,
            priority: cand.priority,
            status: "needs_you",
            title: cand.title,
            summary: cand.summary,
            proposedAction: cand.proposedAction,
            sourceSessionId: cand.sourceSessionId,
            sourceSessionTitle: cand.sourceSessionTitle,
            ...(cand.sourceBotId ? { sourceBotId: cand.sourceBotId } : {}),
            dedupeKey: cand.dedupeKey,
          });
          if (res.created) {
            newItemsCount++;
            if (cand.priority === "now") raisedNow = true;
          }
        }
      }

      const grouped = groupAndRankChiefItems(this.deps.storage.listChiefItems({ limit: 200 }), nowMs);
      const shouldSaveBrief = kind === "morning"
        || kind === "evening"
        || (kind === "manual" && (opts.saveBrief !== false || newItemsCount > 0));

      let brief: ChiefBriefRecord | null = null;
      if (shouldSaveBrief) {
        const formatted = formatChiefBriefMarkdown(kind, grouped);
        brief = this.deps.storage.saveChiefBrief({
          kind,
          headline: formatted.headline,
          bodyMarkdown: formatted.bodyMarkdown,
          itemIds: grouped.needsYou.slice(0, 10).map((i) => i.id),
        });
      }

      const { day } = localDayAndHHMM(nowMs);
      const nextSettings = this.saveSettings({
        lastLookedAt: nowMs,
        ...(kind === "morning" ? { lastMorningBriefDay: day } : {}),
        ...(kind === "evening" ? { lastEveningBriefDay: day } : {}),
      });

      const needsYouCount = this.deps.storage.needsYouCount();
      this.deps.onUpdated({ needsYouCount, ...(brief ? { brief } : {}) });

      if (brief && (kind === "morning" || kind === "evening" || raisedNow)) {
        await this.deps.onNotifyBrief?.(brief, grouped.needsYou).catch(() => undefined);
      }

      return { settings: nextSettings, needsYouCount, items: grouped, brief, newItemsCount };
    } finally {
      this.scanning = false;
    }
  }

  async workOnItem(
    itemId: string,
    opts: { botId?: string } = {},
  ): Promise<{ ok: boolean; item?: ChiefItemRecord; sessionId?: string; error?: string }> {
    const existing = this.deps.storage.getChiefItem(itemId);
    if (!existing) return { ok: false, error: "Chief item not found." };

    const bots = this.deps.listBots();
    const targetBotId = opts.botId
      ?? existing.assignedBotId
      ?? existing.sourceBotId
      ?? bots.find((b) => b.isChief)?.id
      ?? bots[0]?.id;
    const targetBot = targetBotId ? bots.find((b) => b.id === targetBotId) : undefined;

    const updated = this.deps.storage.updateChiefItem(itemId, {
      status: "being_handled",
      ...(targetBot ? { assignedBotId: targetBot.id } : {}),
    }) ?? existing;
    this.deps.onUpdated({ needsYouCount: this.deps.storage.needsYouCount(), item: updated });

    const prompt = [
      existing.proposedAction || `Take action on: ${existing.title}`,
      "",
      `Context: ${existing.summary}`,
      existing.sourceSessionTitle ? `Origin conversation: ${existing.sourceSessionTitle}` : "",
      "Execute what can be prepared safely (drafts, checks, research, local artifacts) and report clearly what you did so the user can review and mark it done.",
    ].filter(Boolean).join("\n");

    const res = targetBot
      ? await this.deps.runBot(targetBot.id, prompt)
      : await this.deps.runSessionPrompt(prompt, `Chief: ${existing.title.slice(0, 40)}`);

    const finalSummary = res.ok && res.reply
      ? `${existing.summary}\n\nЗапущено: ${res.reply.slice(0, 320)}`
      : !res.ok && res.error
        ? `${existing.summary}\n\nОшибка запуска: ${res.error}`
        : existing.summary;

    const finished = this.deps.storage.updateChiefItem(itemId, {
      status: res.ok ? "being_handled" : "needs_you",
      summary: finalSummary,
      ...(res.sessionId ? { workSessionId: res.sessionId } : {}),
    }) ?? updated;

    this.deps.onUpdated({ needsYouCount: this.deps.storage.needsYouCount(), item: finished });
    return {
      ok: res.ok,
      item: finished,
      sessionId: res.sessionId,
      error: res.error,
    };
  }

  recordFeedback(itemId: string, feedback: Exclude<ChiefFeedback, null>): ChiefItemRecord | null {
    const existing = this.deps.storage.getChiefItem(itemId);
    if (!existing) return null;

    const updated = this.deps.storage.updateChiefItem(itemId, {
      feedback,
      ...(feedback === "not_useful" ? { status: "dismissed", resolvedAt: Date.now() } : {}),
    });

    if (feedback === "not_useful") {
      const settings = this.getSettings();
      const rule = `Avoid raising items like: ${existing.title.slice(0, 90)}`;
      if (!settings.learnedRules.includes(rule)) {
        this.saveSettings({
          learnedRules: [rule, ...settings.learnedRules].slice(0, 40),
        });
      }
    }

    if (updated) {
      this.deps.onUpdated({ needsYouCount: this.deps.storage.needsYouCount(), item: updated });
    }
    return updated;
  }

  async tick(nowMs = Date.now()): Promise<void> {
    const woken = this.deps.storage.wakeSnoozedChiefItems(nowMs);
    if (woken > 0) {
      this.deps.onUpdated({ needsYouCount: this.deps.storage.needsYouCount() });
    }
    const settings = this.getSettings();
    if (!settings.enabled || this.scanning) return;

    const { day, hhmm } = localDayAndHHMM(nowMs);
    if (settings.morningBriefEnabled && hhmm >= settings.morningBriefTime && settings.lastMorningBriefDay !== day) {
      await this.lookNow("morning", { nowMs });
      return;
    }
    if (settings.eveningCheckInEnabled && hhmm >= settings.eveningCheckInTime && settings.lastEveningBriefDay !== day) {
      await this.lookNow("evening", { nowMs });
      return;
    }
    const intervalMs = settings.scanIntervalHours * 3_600_000;
    if (settings.lastLookedAt === 0 || nowMs - settings.lastLookedAt >= intervalMs) {
      await this.lookNow("manual", { saveBrief: false, nowMs });
    }
  }
}
