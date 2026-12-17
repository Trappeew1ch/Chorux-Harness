import { sha256 } from "./index";
import { looksLikeSecret } from "./memory";

export type ChiefItemPriority = "now" | "today";
export type ChiefItemKind = "open_loop" | "approval" | "question" | "bot_finding" | "paused_run" | "digest";
export type ChiefItemStatus = "needs_you" | "being_handled" | "done" | "snoozed" | "dismissed";
export type ChiefFeedback = "useful" | "not_useful" | null;

export interface ChiefItemRecord {
  id: string;
  kind: ChiefItemKind;
  priority: ChiefItemPriority;
  status: ChiefItemStatus;
  title: string;
  summary: string;
  proposedAction?: string;
  sourceSessionId?: string;
  sourceSessionTitle?: string;
  sourceBotId?: string;
  assignedBotId?: string;
  workSessionId?: string;
  dedupeKey: string;
  feedback?: ChiefFeedback;
  snoozeUntil?: number;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
}

export interface ChiefBriefRecord {
  id: string;
  kind: "morning" | "evening" | "manual";
  headline: string;
  bodyMarkdown: string;
  itemIds: string[];
  createdAt: number;
}

export interface ChiefOfStaffSettings {
  enabled: boolean;
  morningBriefEnabled: boolean;
  morningBriefTime: string;
  eveningCheckInEnabled: boolean;
  eveningCheckInTime: string;
  scanIntervalHours: number;
  lookbackHours: number;
  notifyDesktop: boolean;
  notifyTelegram: boolean;
  excludedBotIds: string[];
  learnedRules: string[];
  lastLookedAt: number;
  lastMorningBriefDay?: string;
  lastEveningBriefDay?: string;
}

export interface SessionDialogDigest {
  sessionId: string;
  title: string;
  cwd: string;
  botId?: string;
  updatedAt: number;
  messages: Array<{
    role: "user" | "assistant";
    text: string;
    createdAt: number;
  }>;
}

export const DEFAULT_CHIEF_SETTINGS: ChiefOfStaffSettings = {
  enabled: true,
  morningBriefEnabled: true,
  morningBriefTime: "09:00",
  eveningCheckInEnabled: true,
  eveningCheckInTime: "20:00",
  scanIntervalHours: 4,
  lookbackHours: 24,
  notifyDesktop: true,
  notifyTelegram: true,
  excludedBotIds: [],
  learnedRules: [],
  lastLookedAt: 0,
};

function validHHMM(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return /^\d{2}:\d{2}$/.test(trimmed) ? trimmed : fallback;
}

export function normalizeChiefSettings(raw: unknown): ChiefOfStaffSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<ChiefOfStaffSettings>;
  const interval = typeof s.scanIntervalHours === "number" && Number.isFinite(s.scanIntervalHours)
    ? Math.max(1, Math.min(24, Math.round(s.scanIntervalHours)))
    : DEFAULT_CHIEF_SETTINGS.scanIntervalHours;
  const lookback = typeof s.lookbackHours === "number" && Number.isFinite(s.lookbackHours)
    ? Math.max(2, Math.min(168, Math.round(s.lookbackHours)))
    : DEFAULT_CHIEF_SETTINGS.lookbackHours;
  return {
    enabled: s.enabled !== false,
    morningBriefEnabled: s.morningBriefEnabled !== false,
    morningBriefTime: validHHMM(s.morningBriefTime, DEFAULT_CHIEF_SETTINGS.morningBriefTime),
    eveningCheckInEnabled: s.eveningCheckInEnabled !== false,
    eveningCheckInTime: validHHMM(s.eveningCheckInTime, DEFAULT_CHIEF_SETTINGS.eveningCheckInTime),
    scanIntervalHours: interval,
    lookbackHours: lookback,
    notifyDesktop: s.notifyDesktop !== false,
    notifyTelegram: s.notifyTelegram !== false,
    excludedBotIds: Array.isArray(s.excludedBotIds) ? s.excludedBotIds.filter((x): x is string => typeof x === "string") : [],
    learnedRules: Array.isArray(s.learnedRules) ? s.learnedRules.filter((x): x is string => typeof x === "string").slice(0, 50) : [],
    lastLookedAt: typeof s.lastLookedAt === "number" ? s.lastLookedAt : 0,
    ...(typeof s.lastMorningBriefDay === "string" ? { lastMorningBriefDay: s.lastMorningBriefDay } : {}),
    ...(typeof s.lastEveningBriefDay === "string" ? { lastEveningBriefDay: s.lastEveningBriefDay } : {}),
  };
}

export function chiefDedupeKey(kind: ChiefItemKind, sourceId: string, normalizedTitle: string): string {
  const norm = normalizedTitle.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 120);
  return sha256(`${kind}:${sourceId}:${norm}`).slice(0, 32);
}

/* ------------------------------------------------------------------ */
/* Heuristic Open-Loop Extractor (Zero-token / Fallback)               */
/* ------------------------------------------------------------------ */

export interface MinedCandidate {
  kind: "open_loop" | "bot_finding";
  priority: ChiefItemPriority;
  title: string;
  summary: string;
  proposedAction: string;
  sourceSessionId: string;
  sourceSessionTitle: string;
  sourceBotId?: string;
  dedupeKey: string;
}

const RU_OPEN_LOOP_RE = /(?:надо(?:\s+будет|\s+бы)?(?:\s+\S+){0,2}\s+(?:сделать|доделать|проверить|написать|отправить|настроить|поправить|посмотреть|разобрать|подготовить|обновить|запустить)|хочу(?:\s+\S+){0,2}\s+(?:сделать|добавить|проверить|запустить|настроить|доделать|отправить|написать)|нужно(?:\s+будет|\s+бы)?(?:\s+\S+){0,2}\s+(?:сделать|проверить|доделать|обновить|отправить|настроить|подготовить)|потом\s+сделаю|давай(?:те)?\s+(?:завтра|вечером|позже)|не\s+забыть|напомни(?:те)?|осталось(?:\s+\S+){0,2}\s+(?:сделать|проверить|доделать|отправить)|стоит(?:\s+\S+){0,2}\s+(?:сделать|добавить|поправить|проверить))/iu;
const EN_OPEN_LOOP_RE = /(?:\bi\s+need\s+to\b|\bi\s+want\s+to\b|\bwe\s+should\b|\bdon'?t\s+forget\b|\bremind\s+me\b|\bfollow\s+up\b|\bnext\s+step\b|\btodo\s*:|\blet'?s\s+do\b.*\blater\b)/i;
const HAS_CYRILLIC_RE = /[\u0400-\u04FF]/;

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, "\n").replace(/`([^`\n]*)`/g, "$1");
}

function excludedMatcher(excludedPatterns: string[]): Array<(text: string) => boolean> {
  const matchers: Array<(text: string) => boolean> = [];
  for (const raw of excludedPatterns) {
    const cleaned = raw.replace(/^Avoid raising items like:\s*/i, "").trim().toLowerCase();
    if (cleaned.length >= 4) {
      matchers.push((t) => t.toLowerCase().includes(cleaned));
    }
  }
  return matchers;
}

function cleanTitle(sentence: string): string {
  const oneLine = sentence.replace(/\s+/g, " ").replace(/^[-*•\d.)\s]+/, "").trim();
  return oneLine.length <= 96 ? oneLine : `${oneLine.slice(0, 93).trimEnd()}…`;
}

export function extractHeuristicOpenLoops(
  digests: SessionDialogDigest[],
  excludedPatterns: string[] = [],
): MinedCandidate[] {
  const out: MinedCandidate[] = [];
  const seen = new Set<string>();
  const skipChecks = excludedMatcher(excludedPatterns);

  for (const digest of digests) {
    const userMessages = digest.messages.filter((m) => m.role === "user");
    for (const msg of userMessages) {
      const cleaned = stripCodeBlocks(msg.text);
      const pieces = cleaned.split(/\r?\n|(?<=[.!?])\s+/);
      for (const rawPiece of pieces) {
        const sentence = rawPiece.replace(/\s+/g, " ").trim();
        if (sentence.length < 12 || sentence.length > 360) continue;
        if (looksLikeSecret(sentence)) continue;
        if (skipChecks.some((fn) => fn(sentence))) continue;
        if (!RU_OPEN_LOOP_RE.test(sentence) && !EN_OPEN_LOOP_RE.test(sentence)) continue;

        const title = cleanTitle(sentence);
        const dedupeKey = chiefDedupeKey("open_loop", digest.sessionId, title);
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const isRu = HAS_CYRILLIC_RE.test(sentence);
        const summary = isRu
          ? `Из диалога «${digest.title}»: «${sentence}»`
          : `From "${digest.title}": "${sentence}"`;
        const proposedAction = isRu
          ? `Продолжи задачу из диалога «${digest.title}»: ${sentence}. Проверь текущий контекст и подготовь готовый черновик или результат.`
          : `Follow up on the open item from "${digest.title}": ${sentence}. Inspect the current state and prepare a concrete draft or result.`;

        out.push({
          kind: "open_loop",
          priority: "today",
          title,
          summary,
          proposedAction,
          sourceSessionId: digest.sessionId,
          sourceSessionTitle: digest.title,
          ...(digest.botId ? { sourceBotId: digest.botId } : {}),
          dedupeKey,
        });
        if (out.length >= 12) return out;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* LLM Dialog Miner Prompt & Response Parser                           */
/* ------------------------------------------------------------------ */

export function buildDialogMiningPrompt(
  digests: SessionDialogDigest[],
  opts: { learnedRules: string[]; existingTitles: string[]; kind: "morning" | "evening" | "manual" },
): string {
  const modeNote = opts.kind === "evening"
    ? "Evening check-in: highlight what the user wanted or planned to do today in their chats, unfinished threads, and concrete next steps you can take over or remind them about."
    : opts.kind === "morning"
      ? "Morning brief: surface open tasks and pending follow-ups from recent chats that deserve attention today."
      : "On-demand scan: extract genuine open loops, forgotten commitments, and actionable follow-ups from recent dialogs.";

  const lines: string[] = [
    modeNote,
    "",
    "Review the recent conversations below and extract ONLY genuine unresolved tasks, promises, or intentions the user has NOT clearly completed yet.",
    "Rules:",
    "- Match the user's language (Russian if the dialogs are in Russian).",
    "- Skip small talk, already-completed tasks, and anything matching Existing Items or Learned Rules.",
    "- For each item, propose a concrete action (`proposedAction`) that an assistant/bot could execute or draft right now.",
    "- Mark `priority` as \"now\" only if urgent/blocking, otherwise \"today\".",
    "- Return STRICTLY a JSON array (no markdown outside the JSON array, empty `[]` if nothing needs attention):",
    `[{"title":"short actionable title","summary":"why it matters & which dialog","proposedAction":"specific task prompt for a bot","priority":"now"|"today","sourceSessionId":"ses_...","kind":"open_loop"|"bot_finding"}]`,
  ];

  if (opts.learnedRules.length) {
    lines.push("", "Learned user preferences / noise filters (MUST respect):");
    for (const rule of opts.learnedRules.slice(0, 25)) lines.push(`- ${rule}`);
  }

  if (opts.existingTitles.length) {
    lines.push("", "Existing items (do NOT duplicate):");
    for (const t of opts.existingTitles.slice(0, 30)) lines.push(`- ${t}`);
  }

  lines.push("", "Recent conversations:");
  for (const d of digests.slice(0, 15)) {
    lines.push(`\n### Session ${d.sessionId}: ${d.title}`);
    for (const m of d.messages.slice(-8)) {
      const clean = m.text.replace(/\s+/g, " ").trim().slice(0, 420);
      if (clean && !looksLikeSecret(clean)) {
        lines.push(`- ${m.role}: ${clean}`);
      }
    }
  }

  return lines.join("\n");
}

export function parseDialogMiningResponse(
  raw: string,
  digests: SessionDialogDigest[],
): MinedCandidate[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = unwrapped.indexOf("[");
  const end = unwrapped.lastIndexOf("]");
  if (start === -1 || end <= start) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const bySession = new Map(digests.map((d) => [d.sessionId, d]));
  const out: MinedCandidate[] = [];
  const seen = new Set<string>();

  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.replace(/\s+/g, " ").trim().slice(0, 140) : "";
    const summary = typeof obj.summary === "string" ? obj.summary.replace(/\s+/g, " ").trim().slice(0, 600) : "";
    if (!title || !summary || looksLikeSecret(title) || looksLikeSecret(summary)) continue;

    const proposedAction = typeof obj.proposedAction === "string" && obj.proposedAction.trim()
      ? obj.proposedAction.trim().slice(0, 1000)
      : `Follow up on: ${title}\n\nContext: ${summary}`;
    const priority: ChiefItemPriority = obj.priority === "now" ? "now" : "today";
    const kind: "open_loop" | "bot_finding" = obj.kind === "bot_finding" ? "bot_finding" : "open_loop";
    const sourceSessionId = typeof obj.sourceSessionId === "string" && bySession.has(obj.sourceSessionId)
      ? obj.sourceSessionId
      : (digests[0]?.sessionId ?? "");
    const digest = bySession.get(sourceSessionId);
    const dedupeKey = chiefDedupeKey(kind, sourceSessionId || "global", title);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    out.push({
      kind,
      priority,
      title,
      summary,
      proposedAction,
      sourceSessionId,
      sourceSessionTitle: digest?.title ?? "Recent session",
      ...(digest?.botId ? { sourceBotId: digest.botId } : {}),
      dedupeKey,
    });
    if (out.length >= 10) break;
  }

  return out;
}

/* ------------------------------------------------------------------ */
/* Grouping, Ranking & Brief Formatting                                */
/* ------------------------------------------------------------------ */

export interface GroupedChiefItems {
  needsYou: ChiefItemRecord[];
  beingHandled: ChiefItemRecord[];
  done: ChiefItemRecord[];
  snoozed: ChiefItemRecord[];
}

export function groupAndRankChiefItems(
  items: ChiefItemRecord[],
  nowMs = Date.now(),
): GroupedChiefItems {
  const needsYou: ChiefItemRecord[] = [];
  const beingHandled: ChiefItemRecord[] = [];
  const done: ChiefItemRecord[] = [];
  const snoozed: ChiefItemRecord[] = [];
  const dayAgo = nowMs - 24 * 60 * 60 * 1000;

  for (const item of items) {
    if (item.status === "dismissed") continue;
    if (item.status === "needs_you") needsYou.push(item);
    else if (item.status === "being_handled") beingHandled.push(item);
    else if (item.status === "snoozed") snoozed.push(item);
    else if (item.status === "done" && (item.resolvedAt ?? item.updatedAt) >= dayAgo) done.push(item);
  }

  needsYou.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority === "now" ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  beingHandled.sort((a, b) => b.updatedAt - a.updatedAt);
  done.sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt));
  snoozed.sort((a, b) => (a.snoozeUntil ?? 0) - (b.snoozeUntil ?? 0));

  return { needsYou, beingHandled, done, snoozed };
}

export function formatChiefBriefMarkdown(
  kind: "morning" | "evening" | "manual",
  grouped: { needsYou: ChiefItemRecord[]; beingHandled: ChiefItemRecord[]; done: ChiefItemRecord[] },
): { headline: string; bodyMarkdown: string } {
  const headline = kind === "evening"
    ? "Вечерний разбор: что ты хотел сделать в диалогах и чем помочь"
    : kind === "morning"
      ? "Утренний бриф Chief of Staff"
      : "Сводка Chief of Staff";

  const lines: string[] = [`### ${headline}`];

  if (!grouped.needsYou.length && !grouped.beingHandled.length) {
    lines.push("", "Все открытые задачи и диалоги закрыты — ничего срочного сейчас не ждёт.");
    return { headline, bodyMarkdown: lines.join("\n") };
  }

  if (grouped.needsYou.length) {
    lines.push("", `**Ждут тебя (${grouped.needsYou.length}):**`);
    for (const item of grouped.needsYou.slice(0, 8)) {
      const badge = item.priority === "now" ? "[NOW] " : "";
      const src = item.sourceSessionTitle ? ` _(${item.sourceSessionTitle})_` : "";
      lines.push(`- ${badge}**${item.title}**${src} — ${item.summary}`);
      if (item.proposedAction) {
        lines.push(`  - _Могу сделать сам:_ ${item.proposedAction.slice(0, 180)}`);
      }
    }
  }

  if (grouped.beingHandled.length) {
    lines.push("", `**Сейчас в работе у ботов (${grouped.beingHandled.length}):**`);
    for (const item of grouped.beingHandled.slice(0, 5)) {
      lines.push(`- **${item.title}** — ${item.summary}`);
    }
  }

  if (grouped.done.length) {
    lines.push("", `**Закрыто за сутки (${grouped.done.length}):**`);
    for (const item of grouped.done.slice(0, 5)) {
      lines.push(`- ✓ ${item.title}`);
    }
  }

  return { headline, bodyMarkdown: lines.join("\n") };
}
