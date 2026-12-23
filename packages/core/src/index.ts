import type { WorkRun } from "./work";
export * from "./work";
export * from "./review";
export * from "./recipes";
export * from "./failures";
export * from "./project-policy";
export * from "./performance";
export * from "./memory";
export * from "./teach";
export * from "./watchers";
export * from "./power";
export type { CredentialEntryPublic, CredentialSecretField, CredentialVaultPort } from "./computer";
import type { RuntimeFailure } from "./failures";
import { createHash, randomUUID } from "node:crypto";

/* ------------------------------------------------------------------ */
/* Identity & primitives                                               */
/* ------------------------------------------------------------------ */

export const id = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
export const now = (): number => Date.now();
export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
}

/** Rough token estimate used by compaction. ~4 characters per token. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function truncate(text: string, max: number, tail = ""): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + (tail || `\n… [truncated ${text.length - max} chars]`);
}

export function safeJson(value: unknown, max = 4000): string {
  try {
    const s = JSON.stringify(value, null, 2);
    return s.length > max ? truncate(s, max) : s;
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ */
/* Effort ladder                                                       */
/* ------------------------------------------------------------------ */

export type Effort = "auto" | "standard" | "high" | "xhigh" | "ultracode";

/** Per-role model routing: architect plans, workers execute, advisor consults. */
export interface RouteSlot {
  model: string;
  providerId?: string;
  effort?: Effort;
}
export interface ChoruxRoutes {
  architect?: RouteSlot;
  worker?: RouteSlot;
  verifier?: RouteSlot;
  evaluator?: RouteSlot;
  advisor?: RouteSlot;
}
export const ROUTE_SLOTS = ["architect", "worker", "verifier", "evaluator", "advisor"] as const;
export type RouteSlotName = (typeof ROUTE_SLOTS)[number];

export const EFFORTS: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];

/** Thinking-token budgets per the Claude Code effort ladder. Auto is resolved by the harness. */
export const EFFORT_BUDGETS: Record<Exclude<Effort, "auto">, number> = {
  standard: 6_000,
  high: 24_000,
  xhigh: 64_000,
  ultracode: 64_000,
};

export const EFFORT_LABEL: Record<Effort, string> = {
  auto: "Auto",
  standard: "Standard",
  high: "High · ultrathink",
  xhigh: "xHigh · max reasoning",
  ultracode: "Ultracode · swarm",
};

/**
 * Deterministic auto-effort heuristic.
 *
 * Chat is a conversation surface: unless the user picked a level, a question
 * should answer now, not spend a minute thinking. Build keeps the deeper
 * ladder because edits need care.
 */
export function resolveEffort(
  requested: Effort,
  prompt: string,
  options: { mode?: SessionMode } = {},
): Exclude<Effort, "auto"> {
  if (requested !== "auto") return requested;
  if (options.mode === "chat") return "standard";
  if (isQuestionPrompt(prompt)) return "standard";
  const t = prompt.toLowerCase();
  if (/(architecture|refactor|migrate|design|security|race condition|performance|debug|plan|strateg|архитектур|рефактор|миграц|безопасност|производительност|стратег)/.test(t)) {
    return "xhigh";
  }
  if (/(implement|build|create|add|fix|test|review|multi|across|render|automate|schedule|реализ|создай|добавь|исправь|почини|настрой|сделай|отрендери|автоматиз)/.test(t)) return "high";
  return "standard";
}

/* ------------------------------------------------------------------ */
/* Session modes                                                       */
/* ------------------------------------------------------------------ */

/**
 * Chat is for talking, planning, research and advice; it reads the project but
 * never edits it. Build is the full coding agent. Sessions without a mode keep
 * the original behaviour so existing chats do not silently lose tools.
 */
export type SessionMode = "chat" | "build";

export const SESSION_MODES: SessionMode[] = ["chat", "build"];

export function normalizeSessionMode(meta: Record<string, unknown> | undefined | null): SessionMode {
  return meta?.mode === "chat" ? "chat" : "build";
}

const BUILD_TARGET = /(файл|код[аеу]?\b|компонент|функци|тест|баг|сборк|депло|коммит|репозитор|проект|страниц|сайт|приложени|вёрстк|верстк|интерфейс|экран|кнопк|форм|дашборд|лендинг|скрипт|конфиг|css|html|tsx?|jsx?|api|endpoint|modules?|repo|readme|документац|админк|бот[аеу]?\b|сервер|бэкенд|фронтенд|бд\b|базу данных|schema|схем|docker|npm|зависимост|package\.json|релиз|видео|ролик|рилс|анимац|моушн|рендер|раскадровк|презентац|слайд|баннер|обложк|логотип|стратег|маркетинг|контент[- ]?план|документ|отчет|отчёт|бриф|таблиц|диаграмм|график|roadmap|спецификац|тз\b|автоматизац|крон|cron|вебхук|webhook|триггер|мониторинг|парсер|парсинг|скрапер|воркфлоу|пайплайн|аккаунт|постинг|hyperframes|remotion|ffmpeg)/i;
const BUILD_TARGET_EN = /(file|codebase|code\b|component|function|test|bug|build|deploy|commit|repo|project|page|site|app\b|ui\b|screen|button|form|dashboard|landing|script|config|api\b|endpoint|module|readme|docs|server|backend|frontend|database|schema|styles?\b|layout|feature|dependency|package\.json|release|docker|motion|video|reel|clip|animation|render|storyboard|slides|deck|banner|cover|logo|strategy|campaign|report|document|spreadsheet|csv|xlsx|docx|pdf|markdown|automation|workflow|pipeline|scraper|monitor|account|webhook|cron|hyperframes|remotion|ffmpeg)/i;
/** Verbs that only make sense as an action on the workspace or the machine. */
const WORK_VERB = /(исправь|почини|переделай|обнови|удали|убери|запусти|перенеси|переименуй|внедри|настрой|отрефактор|задеплой|закоммить|запушь|установи|доработай|поправь|измени|отредактируй|сохрани|запиши|отрендери|экспортируй|выгрузи|автоматизируй|опубликуй|запости|\bfix(?:es)?\b|\brefactor|\brename|\bdelete\b|\bremove\b|\binstall|\bupgrade|\bdeploy\b|\bcommit\b|\bpush\b|\brevert\b|\bmigrate|\bimplement|\bscaffold|\bconfigure|\brestart\b|\boptimi[sz]e|\breplace\b|\bsplit\b|\bmerge\b|\bconvert\b|\bport\b|\bredesign|\brestyle|\bwire\b|\bhook up\b|\bset up\b|\brender\b|\bexport\b|\bsave\b|\bautomate\b|\bschedule\b|\bpublish\b|\bexecute\b)/i;
/** Neutral create verbs: they only mean work when a concrete artifact is named. */
const CREATE_VERB = /(сделай|добавь|создай|напиши|сгенерируй|сверстай|реализуй|собери|оформи|\bmake\b|\badd\b|\bcreate\b|\bwrite\b|\bbuild\b|\bgenerate\b|\bdesign\b|\bimplement\b|\bchange\b|\bedit\b|\bupdate\b)/i;
const QUESTION_OPEN = /^(как|что|почему|зачем|где\b|когда|какой|какая|какие|каком|кто\b|сколько|есть ли|нужно ли|можно ли|стоит ли|расскажи|объясни|посоветуй|подскажи|помоги понять|помоги разобраться|помоги продумать|давай обсудим|давай подумаем|давай продумаем|давай спланируем|что думаешь|what|how|why|when|where|which|who|should|could|would|is|are|do|does|did|can\b|tell me|explain|help me|advise|compare|summar|thoughts|let's discuss|let's brainstorm|let's think)/i;
const PLAN_EXECUTION = /^(?:ultracode\s+)?approved\.\s*execute\b|^(?:выполни|реализуй|запускай|делай)\s+(?:этот\s+)?план\b/i;

/**
 * True when the message asks Chorux to change the workspace or run something.
 * Conservative on purpose: a wrong "yes" hijacks a conversation, a wrong "no"
 * is visible and one click away.
 */
export function detectBuildIntent(prompt: string): boolean {
  const text = prompt.trim();
  if (!text) return false;
  if (PLAN_EXECUTION.test(text)) return true;
  // Questions and discussion openers never edit anything.
  if (/\?\s*$/.test(text) || QUESTION_OPEN.test(text)) return false;
  if (WORK_VERB.test(text)) return true;
  return CREATE_VERB.test(text) && (BUILD_TARGET.test(text) || BUILD_TARGET_EN.test(text));
}

/** True when the prompt is a question or discussion opener rather than a workspace action. */
export function isQuestionPrompt(prompt: string): boolean {
  const text = prompt.trim();
  if (!text || detectBuildIntent(text)) return false;
  return /\?\s*$/.test(text) || QUESTION_OPEN.test(text);
}

/** Extract `ultracode` keyword and strip it, so it acts as a modifier. */
export function parsePowerKeywords(prompt: string): { prompt: string; ultracode: boolean; goal: boolean } {
  const ultracode = /\bultracode\b/i.test(prompt);
  const goal = /\bgoal\s*:/i.test(prompt);
  return { prompt, ultracode, goal };
}

/* ------------------------------------------------------------------ */
/* Risk & tools                                                        */
/* ------------------------------------------------------------------ */

export type Risk = "read-only" | "reversible-write" | "destructive-exec";

export const RISK_ORDER: Record<Risk, number> = {
  "read-only": 0,
  "reversible-write": 1,
  "destructive-exec": 2,
};

export type Concurrency = "parallel" | "serial";

export interface ToolResult {
  failure?: RuntimeFailure;
  content: string;
  isError?: boolean;
  /** Multimodal attachments (absolute paths + media types) returned to the model. */
  attachments?: AttachmentRef[];
  metadata?: Record<string, unknown>;
}

export interface AttachmentRef {
  kind: "image" | "audio" | "pdf" | "text" | "video";
  path: string;
  mediaType?: string;
  label?: string;
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

export type Role = "user" | "assistant" | "system";

/** Opaque state belonging to a particular provider connection and model. */
export interface ProviderPartState {
  scope: string;
  signature?: string;
  callId?: string;
}

export interface TextPart { type: "text"; text: string; providerState?: ProviderPartState }

export interface AttachmentPart {
  type: "attachment";
  attachment: Attachment;
}

export interface ToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
  providerState?: ProviderPartState;
}

export interface ToolResultPart {
  failure?: RuntimeFailure;
  type: "tool_result";
  id: string;
  name: string;
  content: string;
  isError?: boolean;
  attachments?: AttachmentRef[];
  /** Set by MicroCompact. The full history remains in SQLite. */
  compacted?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ThinkingPart {
  type: "thinking";
  text: string;
  signature?: string;
  providerScope?: string;
  providerState?: ProviderPartState;
  redacted?: boolean;
}

export type Part = TextPart | AttachmentPart | ToolCallPart | ToolResultPart | ThinkingPart;

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: Role;
  parts: Part[];
  createdAt: number;
  turn?: number;
  meta?: Record<string, unknown>;
}

export interface Attachment {
  id: string;
  kind: "image" | "video" | "folder" | "text" | "pdf" | "audio";
  name: string;
  /** Absolute path on disk when materialized. */
  path?: string;
  size?: number;
  text?: string;
  meta?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Sessions & goals                                                    */
/* ------------------------------------------------------------------ */

export interface Session {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  effort: Effort;
  model?: string;
  meta: Record<string, unknown>;
}

export interface GoalContract {
  id: string;
  sessionId: string;
  condition: string;
  verifyCommand?: string;
  maxTurns: number;
  maxBudgetUsd: number;
  state: "pursuing" | "paused" | "achieved" | "budget_limited" | "stopped";
  turns: number;
  spentUsd: number;
  lastReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EvaluatorVerdict {
  achieved: boolean;
  reason: string;
  missing_requirements: string[];
}

/* ------------------------------------------------------------------ */
/* Tasks                                                               */
/* ------------------------------------------------------------------ */

export type TaskStatus = "pending" | "in_progress" | "blocked" | "completed" | "failed" | "stopped";

export interface TaskRecord {
  id: string;
  sessionId: string;
  title: string;
  description: string;
  status: TaskStatus;
  dependencies: string[];
  assignedAgent?: string;
  notes: string;
  files: string[];
  createdAt: number;
  updatedAt: number;
}

/* ------------------------------------------------------------------ */
/* Swarm / ultracode                                                   */
/* ------------------------------------------------------------------ */

export type SwarmWorkerState = "queued" | "running" | "done" | "failed" | "cancelled";

export interface SwarmWorkerInfo {
  id: string;
  runId: string;
  sessionId?: string;
  role: string;
  label: string;
  state: SwarmWorkerState;
  model?: string;
  currentFile?: string;
  tokensIn: number;
  tokensOut: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  resultPreview?: string;
  progress?: string;
  status?: "todo" | "in-review" | "done";
  statusNote?: string;
  unread?: boolean;
  worktreeId?: string;
  worktreePath?: string;
  planStepId?: string;
}

export interface SwarmRunInfo {
  id: string;
  sessionId: string;
  scriptName: string;
  plan?: Array<{ id: string; title: string; dependencies: string[]; writeScope: string[]; tokenBudget?: number }>;
  integration?: { id: string; path: string; branch: string; base: string; commit?: string; targetBranch?: string;
    state: "assembling" | "conflicted" | "unverified" | "ready" | "applied"; detail?: string };
  state: "running" | "done" | "failed" | "cancelled";
  workers: SwarmWorkerInfo[];
  startedAt: number;
  endedAt?: number;
  error?: string;
  stats: Record<string, number>;
}

export interface AgentSpec {
  role: string;
  prompt: string;
  label?: string;
  model?: string;
  effort?: Effort;
  /** Tools the worker may use. Defaults to read-only plus writes inside writeScope. */
  tools?: string[];
  /** Globs this worker is allowed to write. Disjoint scopes run in parallel, overlaps are serialized. */
  writeScope?: string[];
  /** Exact repo-relative files to pre-index and pass to the worker. */
  focusFiles?: string[];
  /** Key symbols to pre-locate for the worker before its first turn. */
  focusSymbols?: string[];
  /** Run in an isolated git worktree and merge back on success. */
  isolation?: "worktree" | "shared";
  maxTurns?: number;
  tokenBudget?: number;
}

export interface AgentRunResult {
  ok: boolean;
  summary: string;
  filesTouched: string[];
  tokensIn: number;
  tokensOut: number;
  model?: string;
  checks?: RunCheck[];
  error?: string;
}

/* ------------------------------------------------------------------ */
/* Events (SSE contract)                                               */
/* ------------------------------------------------------------------ */

export type RunPhase = "preparing" | "provider" | "thinking" | "responding" | "retrying" | "waiting" | "tools" | "checkpoint";
export interface RunProgress {
  phase: RunPhase;
  since: number;
  startedAt: number;
  detail?: string;
}

export interface UsageCounter {
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
}

export interface LiveRunUsage {
  /** Token and cost usage for the active run (since turn start). */
  run: UsageCounter & {
    totalTokens: number;
    turns: number;
    missingReceipts: number;
    pricing: "estimated" | "subscription" | "offline" | "unavailable";
    tokenLimit?: number;
    costBudgetUsd?: number;
  };
  /** Cumulative token and cost usage across the entire session thread. */
  session: UsageCounter & {
    totalTokens: number;
  };
  /** Usage delta from the most recent model response. */
  lastTurn?: {
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    contextTokens: number;
    costUsd?: number;
  };
  model?: string;
}
export interface ModelRouteUse {
  role: RouteSlotName | "main" | "triage" | "recovery" | "vision";
  reason?: string;
  model: string;
  connection: string;
  effort: Effort;
  reasoning?: string;
}

export interface RunCheck {
  kind: string;
  passed: boolean;
  key?: string;
}

export interface RunHookResult {
  id: string;
  phase: "pre" | "post" | "cancel";
  version: 1;
  revision?: string;
  outcome: "passed" | "blocked" | "failed";
  detail: string;
}

export interface RunSummary {
  recipe?: import("./recipes").ProjectRecipeRef;
  hooks?: RunHookResult[];
  toolRepairCount?: number;
  failure?: RuntimeFailure;
  usage?: {
    tokens: number;
    tokensIn?: number;
    tokensOut?: number;
    cachedTokens?: number;
    costUsd?: number;
    model?: string;
    tokenLimit?: number;
    missingReceipts?: number;
    reservedTokens?: number;
    pricing: "estimated" | "subscription" | "offline" | "unavailable";
  };
  kind?: "swarm";
  reason: "done" | "max_turns" | "aborted" | "error";
  finishedAt: number;
  durationMs: number;
  contextMs: number;
  firstEventMs?: number;
  firstTokenMs?: number;
  firstVisibleMs?: number;
  retryCount: number;
  retryWaitMs: number;
  checkpointMs: number;
  files: string[];
  checks: RunCheck[];
}

export const INTEGRATION_IDS = ["fal", "supabase", "cli-hub"] as const;
export type IntegrationId = typeof INTEGRATION_IDS[number];

export interface BrowserTabInfo {
  tabId: string;
  label?: string;
  url?: string;
  title?: string;
  active: boolean;
  browserId?: string;
  profileLabel?: string;
  working?: boolean;
}

export interface BrowserActionInfo {
  action: string;
  target?: string;
  detail?: string;
  url?: string;
  tabId?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  at: number;
  status?: "running" | "done" | "error";
}

export type ChoruxEvent =
  | { type: "extensions.updated"; cwd: string }
  | { type: "work.updated"; sessionId: string; work: WorkRun }
  | { type: "run.routes"; sessionId: string; routes: ModelRouteUse[] }
  | { type: "run.progress"; sessionId: string; progress: RunProgress }
  | { type: "run.usage"; sessionId: string; usage: LiveRunUsage }
  | { type: "run.summary"; sessionId: string; summary: RunSummary }
  | { type: "session.updated"; session: Session }
  | { type: "turn.start"; sessionId: string; turn: number }
  | { type: "turn.end"; sessionId: string; turn: number; reason: "done" | "max_turns" | "aborted" | "error" }
  | { type: "message.start"; sessionId: string; message: ChatMessage }
  | { type: "message.delta"; sessionId: string; messageId: string; text: string }
  | { type: "message.thinking"; sessionId: string; messageId: string; text: string }
  | { type: "message.end"; sessionId: string; message: ChatMessage }
  | { type: "tool.start"; sessionId: string; callId: string; name: string; input: unknown; risk: Risk }
  | { type: "tool.end"; sessionId: string; callId: string; name: string; result: ToolResult; durationMs: number }
  | { type: "checkpoint"; sessionId: string; checkpointId: string; label: string; commit: string; turn?: number }
  | { type: "preview.open"; sessionId: string; url: string; kind: "url" | "html"; live?: false }
  | { type: "preview.close"; sessionId: string; url?: string }
  | { type: "preview.file"; sessionId: string; path: string }
  | { type: "deliverable.ready"; sessionId: string; deliverable: import("./deliverables").DeliverableRecord }
  | {
      type: "browser.state";
      sessionId: string;
      open: boolean;
      url?: string;
      title?: string;
      profileLabel?: string;
      tabs?: BrowserTabInfo[];
      activeTabId?: string;
      activeBrowserId?: string;
      browserCount?: number;
      lastAction?: BrowserActionInfo;
      recentActions?: BrowserActionInfo[];
      thumbAt?: number;
      attentionReason?: string;
    }
  | { type: "background.changed"; sessionId: string }
  | { type: "preview.console"; sessionId: string; level: "error" | "warn" | "log"; text: string; url?: string }
  | { type: "provider.retry"; sessionId: string; attempt: number; attempts: number; waitMs: number; status?: number; reason?: string }
  | { type: "provider.activity"; sessionId: string }
  | { type: "provider.rateLimit"; sessionId: string; providerId?: string; info: unknown }
  | { type: "provider.degraded"; sessionId: string; from: string; to: string; message: string }
  | { type: "session.stalled"; sessionId: string; idleMs: number }
  | { type: "suggestions"; sessionId: string; suggestions: Suggestion[] }
  | { type: "goal.updated"; goal: GoalContract }
  | { type: "swarm.run"; run: SwarmRunInfo }
  | { type: "swarm.worker"; runId: string; worker: SwarmWorkerInfo; sessionId?: string }
  | { type: "worktree.progress"; sessionId: string; jobId: string; phase: string; message: string; path?: string; step?: number; totalSteps?: number; error?: string }
  | { type: "worktree.conflicts"; sessionId: string; worktreeId: string; conflicts: Array<{ path: string; kind: string; binary: boolean; stages: { base?: string; ours?: string; theirs?: string } }> }
  | { type: "compaction"; sessionId: string; layer: "micro" | "auto" | "full"; before: number; after: number }
  | { type: "steering.queued"; sessionId: string; text: string }
  | { type: "ask.request"; sessionId: string; requestId: string; question: string; header?: string; options: Array<{ label: string; description?: string }>; multiple?: boolean }
  | {
      type: "approval.request";
      sessionId: string;
      requestId: string;
      title: string;
      detail: string;
      integration?: IntegrationId;
      toolName?: string;
      actor?: string;
      account?: string;
      summary?: string;
      command?: string;
      filePath?: string;
      pattern?: string;
      suggestedPattern?: string;
      diffPreview?: string;
      riskLevel?: "read-only" | "reversible-write" | "destructive-exec" | "external";
      riskReasons?: string[];
      categories?: string[];
      outsideWorkspace?: boolean;
    }
  | { type: "hook.fired"; sessionId: string; record: import("./harness").HookExecutionRecord }
  | { type: "desktop.notify"; sessionId?: string; title: string; message: string; subtitle?: string; sound?: string }
  | {
      type: "ui.navigate";
      workspaceMode?: "harness" | "bots" | "dot";
      sessionId?: string;
      botId?: string;
      panel?: "chat" | "browser" | "files" | "terminal" | "diff" | "tasks" | "usage" | "activity" | "settings" | "none";
      focusApp?: boolean;
    }
  | { type: "power.updated"; settings: import("./power").PowerSettings; status: import("./power").PowerStatus }
  | { type: "watcher.updated"; watcher: import("./watchers").WatcherRecord }
  | { type: "inbox.updated"; item?: import("./watchers").InboxItemRecord; unreadCount?: number }
  | { type: "chief.updated"; needsYouCount: number; item?: import("./chief-of-staff").ChiefItemRecord; brief?: import("./chief-of-staff").ChiefBriefRecord }
  | {
      type: "bot.work.updated";
      botId: string;
      work: {
        workId: string;
        workRef: string;
        botId: string;
        callerBotId?: string;
        kind: string;
        status: string;
        goal: string;
        question?: string;
        resultSummary?: string;
        error?: string;
        workerSessionId?: string;
        durationMs?: number;
        toolCount?: number;
        createdAt: number;
        updatedAt: number;
        finishedAt?: number;
      };
    }
  | { type: "error"; sessionId?: string; message: string; failure?: RuntimeFailure };

export * from "./harness";

export interface Suggestion {
  id: string;
  label: string;
  icon?: string;
  prompt: string;
  kind?: "deploy" | "test" | "polish" | "git" | "custom";
}

/* ------------------------------------------------------------------ */
/* Prompt caching boundary                                             */
/* ------------------------------------------------------------------ */

export const STATIC_PROMPT_BOUNDARY = "<<<STATIC_PROMPT_BOUNDARY>>>";

/* ------------------------------------------------------------------ */
/* Semaphore                                                           */
/* ------------------------------------------------------------------ */

export class Semaphore {
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(public readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    return () => this.release();
  }

  private release(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) next();
  }

  get inFlight(): number { return this.active; }
  get queued(): number { return this.waiting.length; }
}

/* ------------------------------------------------------------------ */
/* Minimal glob matcher (gitignore-flavoured)                          */
/* ------------------------------------------------------------------ */

export function globToRegExp(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/").trim();
  if (p.startsWith("./")) p = p.slice(2);
  let out = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        i++;
        if (p[i + 1] === "/") { i++; out += "(?:.*/)?"; }
        else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if ("+^${}()|[]\\".includes(c)) out += "\\" + c;
    else out += c;
  }
  return new RegExp(out);
}

export function matchGlob(path: string, pattern: string): boolean {
  const p = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const pat = pattern.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!pat.includes("/")) {
    // bare name matches any segment
    return pat.split("/").some((seg) => globToRegExp(seg).test(p.split("/").pop() ?? p));
  }
  if (globToRegExp(pat).test(p)) return true;
  // `**/x` should also match top-level x
  if (pat.startsWith("**/")) return globToRegExp(pat.slice(3)).test(p);
  return false;
}

/* ------------------------------------------------------------------ */
/* Redaction for secrets, URLs, and home paths in logs                */
/* ------------------------------------------------------------------ */

const SECRET_RE = /((?:sk|pk|api|key|token|secret|password|authorization|cookie|set-cookie)[_-]?[A-Za-z0-9]*\s*[:=]\s*["']?)([A-Za-z0-9_.\-\/+=]{10,})/gi;
const BEARER_RE = /(Bearer\s+|Basic\s+)([A-Za-z0-9._\-+/=]{8,})/gi;
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pours]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;
const URL_CREDS_RE = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const URL_QUERY_SECRET_RE = /([?&#](?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|auth|code|session|sig|signature|credential)=)([^&#\s"']+)/gi;

const REGISTERED_SECRETS = new Set<string>();
const IGNORED_LITERALS = new Set(["true", "false", "null", "none", "undefined", "localhost", "127.0.0.1"]);

/** Register an actual secret token/header/env value so it is redacted anywhere in logs or tool outputs. */
export function registerSecretValue(value: string | undefined | null): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length < 8 || IGNORED_LITERALS.has(trimmed.toLowerCase())) return;
  if (typeof process !== "undefined" && process.env) {
    for (const k of ["HOME", "USER", "PATH", "TMPDIR", "SHELL", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
      if (process.env[k] === trimmed) return;
    }
  }
  REGISTERED_SECRETS.add(trimmed);
  const authMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
  if (authMatch?.[1]) {
    const inner = authMatch[1].trim();
    if (inner.length >= 8 && !IGNORED_LITERALS.has(inner.toLowerCase())) {
      REGISTERED_SECRETS.add(inner);
    }
  }
}

/** Mask secret keys, bearer headers, query tokens, registered secret values, and URL credentials. */
export function redact(text: string): string {
  if (!text) return text;
  let out = text
    .replace(URL_CREDS_RE, "$1[REDACTED]:[REDACTED]@")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_RE, "[REDACTED]")
    .replace(SECRET_RE, (_m, prefix) => `${prefix}[REDACTED]`)
    .replace(URL_QUERY_SECRET_RE, "$1[REDACTED]");
  if (REGISTERED_SECRETS.size > 0) {
    for (const secret of REGISTERED_SECRETS) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/** Replace local user home directory paths with `~` before exposing error text or logs. */
export function redactUserPaths(text: string, homeDir?: string): string {
  if (!text) return text;
  const home = homeDir ?? (typeof process !== "undefined" ? process.env?.HOME || process.env?.USERPROFILE : undefined);
  if (!home || home === "/" || home.length < 4) return text;
  const normalized = home.replace(/\\/g, "/").replace(/\/+$/, "");
  let out = text.split(home).join("~");
  if (normalized !== home) out = out.split(normalized).join("~");
  return out;
}

/** Strip fragments and mask sensitive query/credential components in browser or external URLs. */
export function redactUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
    }
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|auth|code|session|sig|signature|credential)$/i.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return parsed.toString();
  } catch {
    return redact(rawUrl.replace(/#.*$/, ""));
  }
}

/** Recursively sanitize plain JSON-like values before writing diagnostics or tool history. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:apiKey|api_key|token|accessToken|refreshToken|secret|password|authorization|cookie|webhookSecret)$/i.test(k) && typeof v === "string" && v.length > 0) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/** Truncate string cleanly without splitting a UTF-16 high surrogate at the boundary. */
export function sliceSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export { toggleReactionMap } from "./reactions";

export * from "./persona";
export * from "./automations";
export * from "./connectors";
export * from "./sleep-wake";
export * from "./session-kind";
export * from "./voice-guard";
export * from "./dsml";
export * from "./process-group";

export { BOT_SHAPES, BOT_GAZES, availableBotAppearance, botAppearance, identityHue } from "./bot-identity";
export type { BotAppearance } from "./bot-identity";
export { normalizeObjectToolSchema } from "./tool-schema";
export * from "./computer/index";
export * from "./chief-of-staff";
export * from "./deliverables";

export * from "./orchestration";
