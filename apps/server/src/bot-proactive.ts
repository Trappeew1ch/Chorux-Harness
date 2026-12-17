import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Effort } from "@chorux/core";
import { id, now, sha256, stripLeakedToolMarkup, type ChoruxEvent, type Session, type Suggestion } from "@chorux/core";
import type { QueryEngine } from "@chorux/engine";
import type { LlmProvider } from "@chorux/llm";
import type { Storage } from "@chorux/storage";
import { botCapabilities, eagerBotTools, type BotProfile, type BotStore, type GrantedBotConnector } from "./bots";
import type { BotTeamService } from "./bot-team-service";
import type { BotConnectorsManager } from "./connectors";

export type ProactiveRunTrigger = "onboarding" | "connector" | "autopilot" | "manual";

export interface BotProactiveDeps {
  storage: Storage;
  botStore: BotStore;
  botConnectors: BotConnectorsManager;
  botTeamService: BotTeamService;
  engine: QueryEngine;
  defaultCwd: () => string;
  sessionProvider: (session: Session) => LlmProvider;
  botConversation: (bot: BotProfile, cwd: string) => Session;
  allowedToolsForBot: (bot: BotProfile, connectors: GrantedBotConnector[]) => string[];
  sessionRunning: (sessionId: string) => boolean;
  isOfflineDemo: () => boolean;
  emitAssistant: (sessionId: string, text: string, meta?: Record<string, unknown>) => void;
  markFinished: (sessionId: string, status: string) => void;
  broadcast: (event: ChoruxEvent) => void;
  now?: () => number;
  disableBackgroundLlm?: () => boolean;
  canRun?: () => { allowed: boolean; reason?: string };
  resolveBotTurnProvider?: (
    bot: BotProfile,
    session: Session,
    userPrompt: string,
    opts?: { isRoutine?: boolean; isProactive?: boolean },
  ) => ((ctx: { iteration: number; lastTools: string[] }) => {
    provider: LlmProvider;
    effort?: Effort;
    connection?: string;
    connectionId?: string;
  } | undefined) | undefined;
}

const READ_SAFE_PROACTIVE_TOOLS = new Set([
  "WebSearch",
  "WebFetch",
  "Browser",
  "Read",
  "Glob",
  "Grep",
  "Connector",
  "ListBots",
  "BotRecall",
  "BotRemember",
  "ReadOwnChat",
  "ReadGroupChat",
  "Wait",
]);

export function prefersRussian(storage: Storage, bot: BotProfile): boolean {
  const hasCyrillic = (text: string) => /[а-яА-ЯёЁ]{2,}/.test(text);
  const messageText = (m: ReturnType<Storage["listRecentMessages"]>[number]) =>
    m.parts.filter((p) => p.type === "text").map((p) => (p as { text?: string }).text ?? "").join(" ");

  if (bot.sessionId) {
    const ownMsgs = storage.listRecentMessages(bot.sessionId, 12, { includeHidden: false });
    const ownUserTexts = ownMsgs.filter((m) => m.role === "user").map(messageText);
    if (ownUserTexts.some(hasCyrillic)) return true;
  }
  if (bot.notes && hasCyrillic(bot.notes)) return true;
  if (bot.proactive?.focus && hasCyrillic(bot.proactive.focus)) return true;

  const recent = storage.listSessions(15);
  for (const s of recent) {
    const msgs = storage.listRecentMessages(s.id, 6, { includeHidden: false });
    for (const m of msgs) {
      if (m.role === "user" && hasCyrillic(messageText(m))) return true;
    }
  }
  for (const s of recent) {
    const msgs = storage.listRecentMessages(s.id, 4, { includeHidden: true });
    for (const m of msgs) {
      if (hasCyrillic(messageText(m))) return true;
    }
  }
  const locale = (process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || "").toLowerCase();
  return locale.startsWith("ru");
}

export function recentVisibleChatSummary(storage: Storage, sessionId: string): string {
  const recent = storage.listRecentMessages(sessionId, 6, { includeHidden: false });
  if (!recent.length) return "";
  const snippets: string[] = [];
  let total = 0;
  for (const m of recent) {
    const text = stripLeakedToolMarkup(
      m.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text?: string }).text ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!text) continue;
    const roleLabel = m.role === "user" ? "User" : "Bot";
    const line = `- ${roleLabel}: ${text.slice(0, 240)}${text.length > 240 ? "…" : ""}`;
    if (total + line.length > 1200) break;
    snippets.push(line);
    total += line.length;
  }
  return snippets.join("\n");
}

export function buildProactivePrompt(
  bot: BotProfile,
  trigger: ProactiveRunTrigger,
  russian: boolean,
  extra: { connectorLabel?: string; recentContext?: string } = {},
): { taskInstruction: string; prompt: string } {
  if (russian) {
    const isOnboarding = trigger === "onboarding";
    const isManual = trigger === "manual";
    const taskInstruction = trigger === "connector" && extra.connectorLabel
      ? `Только что подключён аккаунт «${extra.connectorLabel}». Аккуратно проверь его в режиме только чтения (через Connector или Browser) и выдели самые срочные или важные пункты.`
      : isOnboarding
        ? "Ты только что поприветствовал пользователя при первом запуске. Тихо проверь подключённые аккаунты (если есть), BotMemory, рабочую папку или открытые задачи #W в режиме только чтения и предложи 1–3 конкретных шага, с которых стоит начать."
        : bot.isChief
          ? `Фоновая ${isManual ? "ручная " : "24/7 "}проверка координатора.${bot.proactive?.focus ? ` Фокус: ${bot.proactive.focus}.` : ""} Проверь в режиме только чтения: появились ли реально НОВЫЕ отчёты/результаты от специалистов (выполненные работы #W, вышедшие посты, ошибки, блокеры) или свежие обновления в рабочей папке. Если всё уже обсуждалось в чате ниже и ничего нового не произошло — НЕ повторяй старое!`
          : `Фоновая ${isManual ? "ручная " : "24/7 "}проверка.${bot.proactive?.focus ? ` Фокус: ${bot.proactive.focus}.` : ""} Тихо проверь в режиме только чтения подключённые аккаунты, входящие заметки/задачи #W или свежие изменения в рабочей папке. Пиши только если есть что-то реально НОВОЕ относительно недавнего чата.`;
    const parts = [
      "ЯЗЫК: Отвечай СТРОГО на русском языке. Не используй английский язык даже для вводных или служебных фраз.",
      `[Проактивная проверка: ${trigger}]`,
      taskInstruction,
      ...(extra.recentContext?.trim() ? [`Недавний контекст чата (НЕ повторяй то, что уже обсуждалось или сообщалось выше):\n${extra.recentContext.trim()}`] : []),
      "Тон и краткость: пиши живо и по делу (от первого лица, без воды — максимум 3–4 коротких пункта).",
      "Безопасность: НЕ отправляй письма, НЕ публикуй посты, НЕ меняй файлы и НЕ запускай деструктивные команды — только чтение и анализ.",
      "Правило анти-спама:",
      "- Если с момента последних сообщений в чате нет ничего реально нового, срочного или изменившегося (и не нужно ничего нового делать), верни РОВНО `[NOTHING_NEW]` и ничего больше.",
      isOnboarding
        ? "- Иначе начни с живой фразы «Нашёл, с чего бы начал…» + 3–4 коротких пункта + 1 конкретное предложение следующего шага."
        : "- НЕ пиши «Нашёл, с чего бы начал» и не делай вид, что задача только начинается — работа уже идёт. Начни сразу с короткой сути обновления (что именно изменилось, что сделали боты/что упало/что требует решения).",
      "- При желании добавь в самом конце строку в формате: `SUGGESTIONS: Короткая кнопка 1 | точный промпт 1 ;; Короткая кнопка 2 | точный промпт 2` (до 3 кнопок).",
    ];
    return { taskInstruction, prompt: parts.join("\n\n") };
  }

  const isOnboarding = trigger === "onboarding";
  const isManual = trigger === "manual";
  const taskInstruction = trigger === "connector" && extra.connectorLabel
    ? `Newly connected/granted account: "${extra.connectorLabel}". Inspect it safely in read-only mode (via Connector or Browser) to spot the most urgent or high-value items (unread emails, mentions, tasks, or open PRs/posts).`
    : isOnboarding
      ? "You just greeted a user on first run. Inspect their connected accounts (if any), BotMemory/workspace recent files, git status, or open #W works in read-only mode so you can proactively propose 1-3 concrete, valuable things to start with."
      : bot.isChief
        ? `Autonomous coordinator ${isManual ? "manual " : "24/7 "}pulse.${bot.proactive?.focus ? ` Focus area: ${bot.proactive.focus}.` : ""} Check in read-only mode whether specialist bots produced genuinely NEW completed works, published outputs, failures, or blockers since the recent chat. Do NOT repeat anything already reported.`
        : `Autonomous ${isManual ? "manual " : "24/7 "}proactive pulse.${bot.proactive?.focus ? ` Focus area: ${bot.proactive.focus}.` : ""} Check connected accounts, open works/inbox notes, or workspace changes quietly in read-only mode. Only surface something genuinely NEW compared to the recent chat.`;

  const parts = [
    `[Proactive ${trigger.toUpperCase()} Scan]`,
    taskInstruction,
    ...(extra.recentContext?.trim() ? [`Recent chat context (DO NOT repeat what was already discussed or reported):\n${extra.recentContext.trim()}`] : []),
    "Language & tone: Write in crisp, warm English (first person, concise companion tone, 3-4 tight bullets max).",
    "Safety: DO NOT send emails, post publicly, modify repo files, or run destructive commands. Read/inspect only.",
    "Anti-spam contract:",
    "- If nothing genuinely new, urgent, or changed has happened since the recent messages below, respond with EXACTLY `[NOTHING_NEW]` and nothing else.",
    isOnboarding
      ? "- Otherwise write a short, natural message leading with what you found ('Here's what stood out...') + concise bullet points + 1 short closing offer."
      : "- NEVER say 'Here's what stood out' or act as if work is just starting — jump straight to what specifically changed, finished, or needs a decision now.",
    "- Optionally add one final line in exact format: `SUGGESTIONS: Short label 1 | exact prompt 1 ;; Short label 2 | exact prompt 2` (max 3 chips).",
  ];
  return { taskInstruction, prompt: parts.join("\n\n") };
}

function workspaceActivityFingerprint(cwd: string): string {
  try {
    if (!cwd || !existsSync(cwd)) return "missing";
    const entries = readdirSync(cwd, { withFileTypes: true }).slice(0, 24);
    let newest = 0;
    let count = 0;
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "target" || e.name === "dist") continue;
      count++;
      try {
        const st = statSync(join(cwd, e.name));
        if (st.mtimeMs > newest) newest = Math.floor(st.mtimeMs / 1000);
      } catch { /* ignore */ }
    }
    return `${count}:${newest}`;
  } catch {
    return "err";
  }
}

function extractWorkerFinalText(storage: Storage, workerSessionId: string): string {
  const messages = storage.listMessages(workerSessionId);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || m.meta?.hidden) continue;
    const text = stripLeakedToolMarkup(
      m.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text?: string }).text ?? "")
        .join("\n\n"),
    ).trim();
    if (text) return text;
  }
  return "";
}

function parseProactiveOutput(
  sessionId: string,
  rawText: string,
  russian: boolean,
): { skip: boolean; body: string; suggestions: Suggestion[] } {
  const trimmed = stripLeakedToolMarkup(rawText).trim();
  const hasSkipMarker = (text: string) =>
    /(?:^|\r?\n)\s*\[(?:NOTHING_NEW|PASS)\]\s*(?:\r?\n|$)/i.test(text);
  if (!trimmed || hasSkipMarker(trimmed)) {
    return { skip: true, body: "", suggestions: [] };
  }
  const lines = trimmed.split("\n");
  const suggestions: Suggestion[] = [];
  const bodyLines: string[] = [];
  for (const line of lines) {
    const match = /^\s*SUGGESTIONS?\s*:\s*(.+)$/i.exec(line);
    if (match) {
      const items = match[1].split(";;").map((part) => part.trim()).filter(Boolean);
      for (const item of items.slice(0, 3)) {
        const [labelRaw, promptRaw] = item.split("|").map((s) => s.trim());
        const label = (labelRaw || item).slice(0, 48);
        const prompt = (promptRaw || labelRaw || item).slice(0, 400);
        if (label) {
          suggestions.push({
            id: id("sug"),
            label,
            prompt,
            kind: "custom",
          });
        }
      }
      continue;
    }
    bodyLines.push(line);
  }
  const body = bodyLines.join("\n").trim();
  if (!body || hasSkipMarker(body)) {
    return { skip: true, body: "", suggestions: [] };
  }
  if (
    (body.length < 160 && /^(?:i'll|i will|let me)\s+(?:run|do|check|perform|scan)\b/i.test(body))
    || (body.length < 120 && /^(?:сейчас\s+)?(?:проверю|запущу\s+проверку|посмотрю)\b/i.test(body))
  ) {
    return { skip: true, body: "", suggestions: [] };
  }
  if (suggestions.length === 0) {
    suggestions.push(
      russian
        ? { id: id("sug"), label: "Начать с первого пункта", prompt: "Отлично, начни с первого пункта и сделай всё аккуратно.", kind: "custom" }
        : { id: id("sug"), label: "Start with #1", prompt: "Go ahead and start with the top priority item.", kind: "custom" },
      russian
        ? { id: id("sug"), label: "Следить 24/7", prompt: "Настрой регулярную проверку этих источников и пиши только при важных обновлениях.", kind: "custom" }
        : { id: id("sug"), label: "Monitor 24/7", prompt: "Set up a recurring check on these sources and ping me only when something important changes.", kind: "custom" },
    );
  }
  return { skip: false, body, suggestions };
}

/**
 * Coordinates Dots-style proactive bot behavior:
 * 1. Immediate greeting + context discovery on first bot open
 * 2. Instant read-only triage when an account (Gmail/GitHub/X/Apple Mail/Web) is attached
 * 3. Low-noise 24/7 autopilot sweeps with zero-spam [NOTHING_NEW] filtering
 */
export class BotProactiveCoordinator {
  private readonly busyBots = new Set<string>();
  private readonly activeAbortByBot = new Map<string, AbortController>();
  private readonly recentConnectorTriage = new Map<string, number>();
  private ticking = false;

  constructor(private readonly deps: BotProactiveDeps) {}

  private clock(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private backgroundAllowed(): boolean {
    if (this.deps.disableBackgroundLlm?.()) return false;
    if (process.env.CHORUX_DISABLE_PROACTIVE === "1") return false;
    return !this.deps.isOfflineDemo();
  }

  private saveBotProactive(botId: string, patch: Partial<NonNullable<BotProfile["proactive"]>>): BotProfile | null {
    const bot = this.deps.botStore.getBot(botId);
    if (!bot) return null;
    const prev = bot.proactive ?? { enabled: Boolean(bot.isChief), intervalMinutes: 180 };
    const updated: BotProfile = {
      ...bot,
      proactive: { ...prev, ...patch },
      updatedAt: this.clock(),
    };
    this.deps.botStore.saveBot(updated);
    return updated;
  }

  private publishSuggestions(sessionId: string, suggestions: Suggestion[]): void {
    this.deps.storage.setKV(`suggestions:${sessionId}`, suggestions);
    this.deps.broadcast({ type: "suggestions", sessionId, suggestions });
  }

  abortForBot(botId: string): boolean {
    const ctrl = this.activeAbortByBot.get(botId);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeAbortByBot.delete(botId);
    return true;
  }

  isBusy(botId: string): boolean {
    return this.busyBots.has(botId);
  }

  computeSignalDigest(bot: BotProfile, granted: GrantedBotConnector[]): string {
    const cwd = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
    const works = this.deps.botTeamService.coord.listWorks({ botId: bot.id, includeCaller: true, limit: 12 })
      .filter((w) => w.status === "queued" || w.status === "waiting" || w.status === "running")
      .map((w) => `${w.workId}:${w.status}`);
    const notes = this.deps.botTeamService.coord.peekUnreadNotes(bot.id).map((n) => n.id);
    const connSig = granted.map((g) => `${g.connector.id}:${g.access}:${g.connector.status}:${g.connector.accountLabel ?? ""}`);
    const wsSig = workspaceActivityFingerprint(cwd);
    return sha256(JSON.stringify({
      connSig,
      works,
      notes,
      wsSig,
      focus: bot.proactive?.focus ?? "",
    })).slice(0, 16);
  }

  /**
   * Called when a human opens a bot chat for the first time (empty thread):
   * immediately posts an introductory companion greeting + starter chips, then
   * launches non-blocking discovery across any attached accounts & workspace.
   */
  triggerOnboarding(botId: string, opts: { force?: boolean; skipLlm?: boolean } = {}): {
    started: boolean;
    greeted: boolean;
    sessionId?: string;
  } {
    const bot = this.deps.botStore.getBot(botId);
    if (!bot) return { started: false, greeted: false };
    if (bot.proactive?.onboardingDoneAt && !opts.force) {
      return { started: false, greeted: false, sessionId: bot.sessionId };
    }

    const cwd = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
    const session = this.deps.botConversation(bot, cwd);
    const visibleMessages = this.deps.storage.listRecentMessages(session.id, 6);

    const russian = prefersRussian(this.deps.storage, bot);
    const granted = this.deps.botConnectors.grantedForBot(bot.id);
    const caps = botCapabilities(bot);
    const connLabels = granted.map((g) => g.connector.label);

    this.saveBotProactive(bot.id, {
      onboardingDoneAt: this.clock(),
      lastSignalHash: this.computeSignalDigest(bot, granted),
    });

    let greeted = false;
    if (visibleMessages.length === 0) {
      const hasWorkspace = Boolean(bot.cwd || caps.includes("files"));
      const roleShort = bot.isChief
        ? (russian ? "главный координатор и проактивный ассистент" : "Chief of Staff & proactive assistant")
        : bot.role;

      const scopeBits = russian
        ? [
            connLabels.length ? `вижу подключённые аккаунты (${connLabels.join(", ")})` : "можем подключить Gmail, Apple Mail, GitHub, X или любой сайт в Accounts",
            hasWorkspace ? `есть доступ к рабочей папке (${cwd.split("/").pop() || cwd})` : "",
          ].filter(Boolean).join(" и ")
        : [
            connLabels.length ? `connected accounts (${connLabels.join(", ")})` : "you can attach Gmail, Apple Mail, GitHub, X, or any website under Accounts",
            hasWorkspace ? `workspace access (${cwd.split("/").pop() || cwd})` : "",
          ].filter(Boolean).join(" and ");

      const willScan = !opts.skipLlm && this.backgroundAllowed() && (connLabels.length > 0 || hasWorkspace || bot.isChief);
      const introText = russian
        ? [
            `Привет! Я **${bot.name}** — ваш ${roleShort}.`,
            willScan
              ? `Уже начал смотреть, чем могу помочь прямо сейчас (${scopeBits}). Напишу, как только найду что-то важное — а если есть что-то особенно срочное, просто скажите или надиктуйте голосом.`
              : `Готов помогать и работать в фоне (${scopeBits}). Расскажите, что сейчас в приоритете или с чего начнём?`,
          ].join("\n\n")
        : [
            `Hi! I'm **${bot.name}** — your ${roleShort}.`,
            willScan
              ? `I'm already scanning what's connected (${scopeBits}) to see where I can help first. I'll send a brief as soon as I spot something worth your attention — or tell me what's urgent right now.`
              : `Ready to help and work asynchronously (${scopeBits}). What should we focus on first?`,
          ].join("\n\n");

      this.deps.emitAssistant(session.id, introText, { kind: "proactive_intro", botId: bot.id });
      const starterChips: Suggestion[] = russian
        ? [
            ...(connLabels.length
              ? [{ id: id("sug"), label: "Проверь входящие и задачи", prompt: `Просмотри ${connLabels.join(", ")} и выдели 3 самых важных пункта на сейчас.`, kind: "custom" as const }]
              : [{ id: id("sug"), label: "Проверь проекты и TODO", prompt: "Изучи текущую рабочую папку, недавние изменения и предложи 3 конкретных шага, с которых лучше начать.", kind: "custom" as const }]),
            { id: id("sug"), label: "Веди утренний брифинг 24/7", prompt: "Каждый день утром проверяй мои проекты, почту и важные обновления и присылай короткую сводку только по делу.", kind: "custom" as const },
            ...(bot.isChief
              ? [{ id: id("sug"), label: "Собери команду ботов", prompt: "Посмотри доступные модели через ListBotModels и предложи, каких профильных ботов стоит подключить под мои задачи.", kind: "custom" as const }]
              : []),
          ]
        : [
            ...(connLabels.length
              ? [{ id: id("sug"), label: "Triage connected accounts", prompt: `Inspect ${connLabels.join(", ")} in read-only mode and highlight top 3 priorities right now.`, kind: "custom" as const }]
              : [{ id: id("sug"), label: "Scan workspace priorities", prompt: "Inspect the active workspace, recent changes, and open TODOs, then recommend the top 3 concrete next steps.", kind: "custom" as const }]),
            { id: id("sug"), label: "Start daily proactive brief", prompt: "Run a daily morning briefing across connected accounts and workspace and message me only when actionable items appear.", kind: "custom" as const },
          ];
      this.publishSuggestions(session.id, starterChips.slice(0, 3));
      greeted = true;

      if (willScan) {
        void this.runDiscoveryTurn(bot.id, "onboarding");
        return { started: true, greeted, sessionId: session.id };
      }
    }
    return { started: false, greeted, sessionId: session.id };
  }

  /**
   * Called automatically when a connector completes auth or gets granted to bots:
   * immediately acknowledges the connection in granted bots and launches read-only triage.
   */
  onConnectorReady(connectorId: string, opts: { newlyConnected?: boolean; grantedBotIds?: string[] } = {}): void {
    const list = this.deps.botStore.listBots();
    const candidates = list.filter((bot) => {
      const granted = this.deps.botConnectors.grantedForBot(bot.id);
      const hasThis = granted.some((g) => g.connector.id === connectorId);
      if (!hasThis) return false;
      if (opts.grantedBotIds?.length) return opts.grantedBotIds.includes(bot.id);
      return Boolean(bot.proactive?.enabled ?? bot.isChief);
    });

    const nowMs = this.clock();
    for (const bot of candidates) {
      const dedupeKey = `${bot.id}:${connectorId}`;
      if (nowMs - (this.recentConnectorTriage.get(dedupeKey) ?? 0) < 90_000) continue;
      this.recentConnectorTriage.set(dedupeKey, nowMs);

      const grant = this.deps.botConnectors.grantedForBot(bot.id).find((g) => g.connector.id === connectorId);
      if (!grant) continue;
      const cwd = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
      const session = this.deps.botConversation(bot, cwd);
      const russian = prefersRussian(this.deps.storage, bot);
      const modeText = grant.access === "act" ? "Read & Act" : "Read-only";

      const ack = russian
        ? `Вижу подключённый аккаунт **${grant.connector.label}** (${modeText}). Уже просматриваю его — как только найду что-то срочное или полезное, сразу напишу с чего начать.`
        : `**${grant.connector.label}** (${modeText}) is connected. I'm checking it now and will share key priorities or suggested next steps as soon as I'm done.`;

      this.deps.emitAssistant(session.id, ack, {
        kind: "proactive_intro",
        botId: bot.id,
        connectorId,
      });

      if (this.backgroundAllowed()) {
        void this.runDiscoveryTurn(bot.id, "connector", { connectorLabel: grant.connector.label });
      }
    }
  }

  /** Periodic 24/7 autopilot sweep across proactive-enabled bots. */
  async tick(opts: { wokeFromSleep?: boolean } = {}): Promise<void> {
    if (!this.backgroundAllowed() || this.ticking) return;
    this.ticking = true;
    try {
      const nowMs = this.clock();
      for (const bot of this.deps.botStore.listBots()) {
        const cfg = bot.proactive;
        if (!cfg?.enabled) continue;
        const intervalMs = Math.max(15, cfg.intervalMinutes ?? 180) * 60_000;
        const lastTry = cfg.lastCheckedAt ?? 0;
        if (!opts.wokeFromSleep && nowMs - lastTry < intervalMs) continue;
        if (opts.wokeFromSleep && nowMs - lastTry < Math.min(intervalMs, 15 * 60_000)) continue;
        if (this.busyBots.has(bot.id)) continue;

        const granted = this.deps.botConnectors.grantedForBot(bot.id);
        const signalHash = this.computeSignalDigest(bot, granted);
        const hasConnectedData = granted.length > 0 || Boolean(cfg.focus);
        const signalChanged = signalHash !== cfg.lastSignalHash;
        // Avoid waking the LLM if nothing in workspace/connectors changed AND we ran within 2x interval without external connectors
        if (!signalChanged && !hasConnectedData && nowMs - (cfg.lastProactiveAt ?? 0) < intervalMs * 2) {
          this.saveBotProactive(bot.id, { lastCheckedAt: nowMs, lastOutcome: "skipped" });
          continue;
        }

        await this.runDiscoveryTurn(bot.id, "autopilot", { expectedSignalHash: signalHash });
      }
    } finally {
      this.ticking = false;
    }
  }

  async runManualCheck(botId: string): Promise<{ outcome: "updated" | "nothing_new" | "skipped" | "error"; summary: string }> {
    const bot = this.deps.botStore.getBot(botId);
    if (!bot) return { outcome: "error", summary: "Bot not found." };
    if (this.deps.isOfflineDemo()) {
      return { outcome: "skipped", summary: "Configure an enabled model provider in Settings to run live proactive checks." };
    }
    return this.runDiscoveryTurn(bot.id, "manual");
  }

  private async runDiscoveryTurn(
    botId: string,
    trigger: ProactiveRunTrigger,
    extra: { connectorLabel?: string; expectedSignalHash?: string } = {},
  ): Promise<{ outcome: "updated" | "nothing_new" | "skipped" | "error"; summary: string }> {
    if (this.busyBots.has(botId)) {
      return { outcome: "skipped", summary: "Proactive check already running." };
    }
    const gate = this.deps.canRun?.();
    if (gate && !gate.allowed) {
      return { outcome: "skipped", summary: gate.reason ?? "Budget limit reached." };
    }
    const bot = this.deps.botStore.getBot(botId);
    if (!bot) return { outcome: "error", summary: "Bot not found." };
    const cwd = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
    const botSession = this.deps.botConversation(bot, cwd);
    if (this.deps.sessionRunning(botSession.id)) {
      return { outcome: "skipped", summary: "Bot is currently replying to a direct message." };
    }

    this.busyBots.add(botId);
    const ctrl = new AbortController();
    this.activeAbortByBot.set(botId, ctrl);
    const checkedAt = this.clock();
    this.saveBotProactive(bot.id, { lastCheckedAt: checkedAt });

    try {
      const granted = this.deps.botConnectors.grantedForBot(bot.id);
      const russian = prefersRussian(this.deps.storage, bot);
      const allowed = this.deps.allowedToolsForBot(bot, granted).filter((name) => READ_SAFE_PROACTIVE_TOOLS.has(name));
      const recentContext = recentVisibleChatSummary(this.deps.storage, botSession.id);
      const { taskInstruction, prompt } = buildProactivePrompt(bot, trigger, russian, {
        ...extra,
        recentContext,
      });

      const providerId = bot.providerId ?? (typeof botSession.meta?.providerId === "string" ? botSession.meta.providerId : undefined);
      const proactiveKvKey = `bot-proactive-session:${bot.id}`;
      const existingId = this.deps.storage.getKV<string | null>(proactiveKvKey, null);
      const existingSess = existingId ? this.deps.storage.getSession(existingId) : null;
      const existingCtxTokens = existingSess ? (this.deps.engine.contextReport?.(existingSess.id)?.tokens ?? 0) : 0;
      const worker = existingSess && existingCtxTokens < 20_000
        ? existingSess
        : this.deps.storage.createSession({
            cwd,
            title: `proactive: ${bot.name}`,
            effort: "standard",
            model: bot.model ?? botSession.model,
            meta: {
              hidden: true,
              proactive: true,
              botId: bot.id,
              botRole: bot.role,
              parentSessionId: botSession.id,
              permissions: "readonly",
              ...(providerId ? { providerId } : {}),
            },
          });
      if (worker.id !== existingId) this.deps.storage.setKV(proactiveKvKey, worker.id);

      const proactiveTools = allowed.length ? [...allowed, "ToolSearch"] : ["ListBots", "BotRecall", "ReadOwnChat", "ToolSearch"];
      const eagerProactive = eagerBotTools(bot, granted, { mode: "proactive" });
      const proactiveCtx = this.deps.botTeamService.splitContextForBot(bot, taskInstruction);
      const turnResolver = this.deps.resolveBotTurnProvider?.(bot, worker, taskInstruction, { isProactive: true });
      const outcome = await this.deps.engine.run(worker.id, prompt, {
        effort: "standard",
        ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
        systemContext: proactiveCtx.systemContext,
        turnContext: proactiveCtx.turnContext,
        allowedTools: proactiveTools,
        eagerTools: eagerProactive,
        maxTurns: 3,
        costBudget: 0.05,
        tokenBudget: 60_000,
        hiddenPrompt: true,
        suppressSuggestions: true,
        finalizeOnBudget: true,
        signal: ctrl.signal,
      });

      if (ctrl.signal.aborted || outcome.reason === "aborted") {
        this.saveBotProactive(bot.id, { lastCheckedAt: checkedAt, lastOutcome: "skipped" });
        return { outcome: "skipped", summary: "Cancelled because a direct user run started." };
      }

      if (outcome.reason === "error") {
        const errText = outcome.error ?? "Proactive check could not reach provider.";
        this.saveBotProactive(bot.id, { lastCheckedAt: checkedAt, lastOutcome: "error", lastError: errText.slice(0, 300) });
        return { outcome: "error", summary: errText };
      }

      const rawText = extractWorkerFinalText(this.deps.storage, worker.id);
      const parsed = parseProactiveOutput(botSession.id, rawText, russian);
      const nextHash = extra.expectedSignalHash ?? this.computeSignalDigest(bot, granted);
      const bodyHash = parsed.skip
        ? undefined
        : sha256(parsed.body.toLowerCase().replace(/\s+/g, " ").slice(0, 260)).slice(0, 16);
      if (parsed.skip || (trigger === "autopilot" && bodyHash && bodyHash === bot.proactive?.lastProactiveBodyHash)) {
        this.saveBotProactive(bot.id, {
          lastCheckedAt: checkedAt,
          lastOutcome: "nothing_new",
          lastSignalHash: nextHash,
          lastError: undefined,
        });
        return { outcome: "nothing_new", summary: "No new actionable items found." };
      }

      this.deps.emitAssistant(botSession.id, parsed.body, {
        kind: "proactive_update",
        botId: bot.id,
        trigger,
      });
      this.publishSuggestions(botSession.id, parsed.suggestions);
      this.deps.markFinished(botSession.id, "watch_update");
      this.saveBotProactive(bot.id, {
        lastCheckedAt: checkedAt,
        lastProactiveAt: checkedAt,
        lastOutcome: "updated",
        lastSignalHash: nextHash,
        lastProactiveBodyHash: bodyHash,
        lastError: undefined,
      });
      return { outcome: "updated", summary: parsed.body.slice(0, 200) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.saveBotProactive(bot.id, { lastCheckedAt: checkedAt, lastOutcome: "error", lastError: msg.slice(0, 300) });
      return { outcome: "error", summary: msg };
    } finally {
      this.activeAbortByBot.delete(botId);
      this.busyBots.delete(botId);
    }
  }
}
