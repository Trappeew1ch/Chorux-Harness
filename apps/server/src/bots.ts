import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  BOT_GAZES, BOT_SHAPES, EFFORTS, availableBotAppearance, botAppearance, id, now,
  type Attachment, type BotAppearance, type BotConnectorAccess, type BotConnectorPublic, type Effort,
} from "@chorux/core";

/* ------------------------------------------------------------------ */
/* Bots: long-lived profiles that run inside ordinary Chorux sessions   */
/* ------------------------------------------------------------------ */

/**
 * Design reference: DS Bot (https://github.com/Fei-Craft/DS-Bot), Apache-2.0,
 * reviewed at commit 4a31316bb5c45aa7408c7157d09fd5ad26f7ee50 (2026-11-28).
 * No code was copied from that project. The one idea reused — a bot is a
 * long-lived profile with a pinned continuous conversation — is expressed
 * through Chorux's own session model: a BotProfile stores the bot identity and
 * a `sessionId` pointing at a regular Chorux session that holds the history,
 * statuses and the final result. Recorded in NOTICE.md.
 */

export const BOTS_KV_KEY = "chorux:bots:v1";
export const BOT_CAPABILITIES = ["web", "browser", "files", "terminal", "delegate"] as const;
export type BotCapability = typeof BOT_CAPABILITIES[number];
export const BOT_APPROVAL_POLICIES = ["ask_external", "auto", "readonly"] as const;
export type BotApprovalPolicy = typeof BOT_APPROVAL_POLICIES[number];

export interface BotProfile {
  id: string;
  name: string;
  role: string;
  model?: string;
  providerId?: string;
  effort?: Effort;
  cwd?: string;
  capabilities?: BotCapability[];
  approvalPolicy?: BotApprovalPolicy;
  isolated?: boolean;
  isChief?: boolean;
  notes?: string;
  sessionId?: string;
  appearance?: BotAppearance;
  createdAt: number;
  updatedAt: number;
}

export interface BotStore {
  listBots(): BotProfile[];
  getBot(botId: string): BotProfile | null;
  saveBot(bot: BotProfile): void;
  deleteBot(botId: string): boolean;
  getSession(sessionId: string): { id: string; meta: Record<string, unknown> } | null;
}

/** Seeds the shipped profiles on first use. Research is always present. */
export function seedBots(store: BotStore): BotProfile[] {
  const existing = store.listBots();
  if (existing.some((bot) => bot.role === "research")) return existing;
  const seeded: BotProfile = {
    id: id("bot"), name: "Research", role: "research",
    notes: "Read-only investigation across files and the web. Reports findings with sources before proposing changes.",
    createdAt: now(), updatedAt: now(),
  };
  store.saveBot(seeded);
  return store.listBots();
}

export function defaultCapabilitiesForRole(role: string): BotCapability[] {
  if (role === "chief") return ["web", "browser", "files", "delegate"];
  if (role === "workspace") return ["web", "browser", "files", "terminal"];
  return ["web", "browser"];
}

export function botCapabilities(bot: Pick<BotProfile, "role" | "capabilities">): BotCapability[] {
  return bot.capabilities?.length ? bot.capabilities : defaultCapabilitiesForRole(bot.role);
}

export type GrantedBotConnector = { connector: BotConnectorPublic; access: BotConnectorAccess };

export function allowedToolsForBot(
  bot: Pick<BotProfile, "role" | "capabilities">,
  connectors: GrantedBotConnector[] = [],
): string[] {
  const caps = new Set(botCapabilities(bot));
  const tools: string[] = [];
  if (caps.has("web")) tools.push("WebSearch", "WebFetch");
  if (caps.has("browser") || connectors.some((c) => c.connector.authType === "browser-vault")) tools.push("Browser");
  if (caps.has("files")) tools.push("Read", "Glob", "Grep", "Edit", "Write");
  if (caps.has("terminal")) tools.push("Bash");
  if (caps.has("delegate")) tools.push("Task");
  if (connectors.length > 0) tools.push("Connector");
  return [...new Set(tools)];
}

function readCapabilities(value: unknown): BotCapability[] | undefined | { error: string } {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return { error: "capabilities must be an array." };
  const valid = value.filter((item): item is BotCapability =>
    typeof item === "string" && (BOT_CAPABILITIES as readonly string[]).includes(item));
  return [...new Set(valid)];
}

function readEffort(value: unknown): Effort | undefined | null | { error: string } {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !(EFFORTS as readonly string[]).includes(value) || value === "ultracode") {
    return { error: "Choose a valid reasoning effort (standard, high, or xhigh)." };
  }
  return value as Effort;
}

function readBotCwd(value: unknown): string | undefined | null | { error: string } {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return { error: "Workspace folder must be a path." };
  const raw = value.trim();
  if (!raw) return null;
  const expanded = resolve(raw.replace(/^~(?=\/|$)/, homedir()));
  if (!isAbsolute(expanded) || !existsSync(expanded)) return { error: `Directory does not exist: ${raw}` };
  try {
    if (!statSync(expanded).isDirectory()) return { error: `Path is not a directory: ${raw}` };
  } catch {
    return { error: `Directory unavailable: ${raw}` };
  }
  return expanded;
}

function readApprovalPolicy(value: unknown): BotApprovalPolicy | undefined | null | { error: string } {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !(BOT_APPROVAL_POLICIES as readonly string[]).includes(value)) {
    return { error: "Choose a valid approval policy (ask_external, auto, or readonly)." };
  }
  return value as BotApprovalPolicy;
}

export type CleanBotInput = {
  name: string;
  role: string;
  model?: string;
  providerId?: string;
  effort?: Effort;
  cwd?: string;
  capabilities?: BotCapability[];
  approvalPolicy?: BotApprovalPolicy;
  isolated?: boolean;
  isChief?: boolean;
  notes?: string;
  sessionId?: string;
};
export type CleanBotResult = { error: string } | CleanBotInput;

export function cleanBotInput(input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; notes?: unknown; sessionId?: unknown;
}): CleanBotResult {
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 60) : "";
  if (!name) return { error: "Name is required." };
  const role = typeof input.role === "string" && input.role.trim() ? input.role.trim().slice(0, 40) : "custom";
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 120) : undefined;
  const providerId = typeof input.providerId === "string" && input.providerId.trim() ? input.providerId.trim().slice(0, 120) : undefined;
  const effort = readEffort(input.effort);
  if (effort && typeof effort === "object") return effort;
  const cwd = readBotCwd(input.cwd);
  if (cwd && typeof cwd === "object") return cwd;
  const capabilities = readCapabilities(input.capabilities);
  if (capabilities && !Array.isArray(capabilities)) return capabilities;
  const approvalPolicy = readApprovalPolicy(input.approvalPolicy);
  if (approvalPolicy && typeof approvalPolicy === "object") return approvalPolicy;
  const notes = typeof input.notes === "string" && input.notes.trim() ? input.notes.trim().slice(0, 2_000) : undefined;
  const sessionId = typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim().slice(0, 60) : undefined;
  return {
    name, role, model, providerId,
    ...(effort ? { effort } : {}),
    ...(cwd ? { cwd } : {}),
    capabilities: capabilities ?? defaultCapabilitiesForRole(role),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(input.isolated === true ? { isolated: true } : {}),
    ...(input.isChief === true || role === "chief" ? { isChief: true } : {}),
    notes, sessionId,
  };
}

function readAppearance(value: unknown): BotAppearance | undefined {
  if (!value || typeof value !== "object") return;
  const input = value as { hue?: unknown; shape?: unknown; gaze?: unknown };
  const shape = BOT_SHAPES.find((item) => item === input.shape);
  const gaze = BOT_GAZES.find((item) => item === input.gaze);
  if (typeof input.hue === "number" && input.hue >= 0 && input.hue < 360 && shape && gaze) {
    return { hue: input.hue, shape, gaze };
  }
}

export function createBotProfile(store: BotStore, input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; notes?: unknown; appearance?: unknown;
}): BotProfile | { error: string } {
  const cleaned = cleanBotInput(input);
  if ("error" in cleaned) return { error: cleaned.error };
  const bot: BotProfile = {
    id: id("bot"), name: cleaned.name, role: cleaned.role,
    ...(cleaned.model ? { model: cleaned.model } : {}),
    ...(cleaned.providerId ? { providerId: cleaned.providerId } : {}),
    ...(cleaned.effort ? { effort: cleaned.effort } : {}),
    ...(cleaned.cwd ? { cwd: cleaned.cwd } : {}),
    ...(cleaned.capabilities ? { capabilities: cleaned.capabilities } : {}),
    ...(cleaned.approvalPolicy ? { approvalPolicy: cleaned.approvalPolicy } : {}),
    ...(cleaned.isolated ? { isolated: true } : {}),
    ...(cleaned.isChief ? { isChief: true } : {}),
    ...(cleaned.notes ? { notes: cleaned.notes } : {}),
    createdAt: now(), updatedAt: now(),
  };
  const preferred = readAppearance(input.appearance) ?? botAppearance(bot);
  bot.appearance = availableBotAppearance(preferred, store.listBots().map(botAppearance));
  store.saveBot(bot);
  return bot;
}

export function patchBotProfile(store: BotStore, botId: string, input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; notes?: unknown; sessionId?: unknown;
}): BotProfile | { error: string } {
  const bot = store.getBot(botId);
  if (!bot) return { error: "Bot not found." };
  if (input.name !== undefined || input.role !== undefined) {
    const name = input.name !== undefined ? (typeof input.name === "string" ? input.name.trim().slice(0, 60) : "") : bot.name;
    if (!name) return { error: "Name is required." };
    const role = input.role !== undefined
      ? (typeof input.role === "string" && input.role.trim() ? input.role.trim().slice(0, 40) : "")
      : bot.role;
    if (!role) return { error: "Role is required." };
    bot.name = name;
    bot.role = role;
  }
  if (input.model !== undefined) bot.model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 120) : undefined;
  if (input.providerId !== undefined) bot.providerId = typeof input.providerId === "string" && input.providerId.trim() ? input.providerId.trim().slice(0, 120) : undefined;
  const effort = readEffort(input.effort);
  if (effort && typeof effort === "object") return effort;
  if (effort !== undefined) bot.effort = effort ?? undefined;
  const cwd = readBotCwd(input.cwd);
  if (cwd && typeof cwd === "object") return cwd;
  if (cwd !== undefined) bot.cwd = cwd ?? undefined;
  const capabilities = readCapabilities(input.capabilities);
  if (capabilities && !Array.isArray(capabilities)) return capabilities;
  if (capabilities !== undefined) bot.capabilities = capabilities;
  const approvalPolicy = readApprovalPolicy(input.approvalPolicy);
  if (approvalPolicy && typeof approvalPolicy === "object") return approvalPolicy;
  if (approvalPolicy !== undefined) bot.approvalPolicy = approvalPolicy ?? undefined;
  if (typeof input.isolated === "boolean") bot.isolated = input.isolated || undefined;
  if (typeof input.isChief === "boolean") bot.isChief = input.isChief || undefined;
  if (input.notes !== undefined) bot.notes = typeof input.notes === "string" && input.notes.trim() ? input.notes.trim().slice(0, 2_000) : undefined;
  if (input.sessionId !== undefined) {
    if (typeof input.sessionId !== "string" || !input.sessionId.trim()) bot.sessionId = undefined;
    else {
      const sessionId = input.sessionId.trim().slice(0, 60);
      if (!store.getSession(sessionId)) return { error: "Session not found." };
      bot.sessionId = sessionId;
    }
  }
  bot.updatedAt = now();
  store.saveBot(bot);
  return bot;
}

/** System context injected into the bot's session run: identity, role, capabilities, connectors & non-isolated crew. */
export function botSystemContext(
  bot: BotProfile,
  teammates: BotProfile[] = [],
  connectors: GrantedBotConnector[] = [],
): string {
  const caps = botCapabilities(bot);
  const boundaryNote = bot.isolated
    ? "Private isolated bot (separate @team scope; still verify account grants before sharing sensitive outputs)."
    : "Shared workspace computer: files, local tools, and browser sessions can be shared across non-isolated crew bots.";
  const approvalNote = bot.approvalPolicy === "readonly"
    ? "Strict read-only policy: never mutate files, send external messages, or post online; prepare recommendations only."
    : bot.approvalPolicy === "ask_external"
      ? "Human approval required before outbound messages, site/price changes, commits, or destructive writes."
      : "Auto Review policy: read and inspect autonomously, cite primary evidence, and confirm irreversible external side effects.";
  const lines = [
    "## Bot identity (trusted)",
    `You are operating as the bot "${bot.name}" (role: ${bot.role}${bot.isChief ? ", Chief of Staff" : ""}${bot.isolated ? ", Private isolated mode" : ""}).`,
    "Keep the persona consistent across the conversation; the operator addresses you by name.",
    `Enabled capabilities: ${caps.join(", ")}.`,
    `Environment & boundary: ${boundaryNote}`,
    `Approval & safety policy: ${approvalNote}`,
    "24/7 zero-token waiting: whenever you need to wait on a timer, deploy, URL/file update, or local check condition, call the Wait tool — never burn LLM tokens polling in a tight loop or sleeping in Bash.",
    "Proactive & reliability standard: verify primary evidence with timestamps/URLs, suggest 1-2 concrete next steps (Offer-First), and NEVER fill reports with stale data — if a page blocks automation, returns a login wall, layout changed, or credentials expired, state the exact failure clearly.",
  ];
  if (connectors.length > 0) {
    lines.push("## Connected personal accounts (authorized for this bot)");
    for (const { connector, access } of connectors) {
      const modeText = access === "act" ? "Read & Act (can post/send/comment/mark)" : "Read-only (triage, read, create drafts only)";
      const detail = connector.authType === "browser-vault"
        ? `use Browser tool (auto-authenticated for ${connector.domains?.join(", ")})`
        : `use Connector tool (${connector.kind})`;
      lines.push(`- ${connector.label}${connector.accountLabel ? ` [${connector.accountLabel}]` : ""}: ${modeText} — ${detail}.`);
    }
    lines.push("Respect each account's Read-only vs Read & Act boundary. Never ask the operator to paste passwords in chat.");
  }
  if (bot.notes) lines.push(`Persona notes & memory: ${bot.notes.slice(0, 4_000)}`);
  const publicPeers = !bot.isolated
    ? teammates.filter((peer) => peer.id !== bot.id && !peer.isolated)
    : [];
  if (publicPeers.length) {
    lines.push(
      "Team roster (shared non-private teammates; operator can @mention them to collaborate): "
      + publicPeers.map((peer) => `@${peer.name} (${peer.role})`).join(", "),
    );
  }
  return lines.join("\n");
}

/** Match non-isolated teammates addressed with @BotName in an operator message. */
export function mentionedTeammates(message: string, bots: BotProfile[], currentBotId: string): BotProfile[] {
  const peers = bots.filter((bot) => bot.id !== currentBotId && !bot.isolated);
  const found: BotProfile[] = [];
  const lower = message.toLowerCase();
  for (const peer of peers) {
    const token = `@${peer.name.toLowerCase()}`;
    let at = lower.indexOf(token);
    while (at !== -1) {
      const before = at === 0 ? " " : lower[at - 1];
      const after = lower[at + token.length] ?? " ";
      if (/[\s(["',.:;!?]/.test(before) && /[\s)\]"',.:;!?]/.test(after)) {
        found.push(peer);
        break;
      }
      at = lower.indexOf(token, at + token.length);
    }
  }
  return found.slice(0, 4);
}

/**
 * Resolve the workspace for a run: an absolute path or a URL site label the
 * agent can work from. URLs are passed through; paths must exist locally.
 */
export function resolveRunWorkspace(raw: string, fallbackCwd: string): { cwd: string } | { error: string } {
  const target = raw.trim();
  if (!target) return { error: "url required" };
  if (/^https?:\/\//i.test(target)) return { cwd: fallbackCwd };
  if (isAbsolute(target) && existsSync(target)) return { cwd: resolve(target) };
  return { error: `Directory does not exist: ${target}` };
}

interface BotRunInput {
  url?: string;
  question?: string;
  message?: string;
  mode?: "auto" | "research" | "agent";
  attachments?: Attachment[];
}

const VALID_ATTACHMENT_KINDS = new Set<Attachment["kind"]>(["image", "video", "folder", "text", "pdf", "audio"]);

function parseBotAttachments(value: unknown): Attachment[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const cleaned: Attachment[] = [];
  for (const raw of value.slice(0, 24)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const attId = typeof item.id === "string" ? item.id.trim().slice(0, 120) : "";
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 260) : "";
    const kind = typeof item.kind === "string" && VALID_ATTACHMENT_KINDS.has(item.kind as Attachment["kind"])
      ? (item.kind as Attachment["kind"]) : null;
    if (!attId || !name || !kind) continue;
    cleaned.push({
      id: attId,
      kind,
      name,
      ...(typeof item.path === "string" && item.path.trim() ? { path: item.path } : {}),
      ...(typeof item.size === "number" && Number.isFinite(item.size) ? { size: item.size } : {}),
      ...(typeof item.text === "string" ? { text: item.text } : {}),
      ...(item.meta && typeof item.meta === "object" && !Array.isArray(item.meta)
        ? { meta: item.meta as Record<string, unknown> } : {}),
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function sourceFromMessage(message: string): string | undefined {
  for (const [match] of message.matchAll(/https?:\/\/[^\s<>"'`«»“”]+/gi)) {
    let url = match.replace(/[.,!?;:…]+$/u, "");
    // Strip wrapping punctuation while keeping balanced brackets in URLs, such as Wikipedia titles.
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      const excess = url.split(close).length - url.split(open).length;
      for (let i = 0; i < excess && url.endsWith(close); i++) url = url.slice(0, -1);
    }
    try {
      if (new URL(url).hostname) return url;
    } catch { /* Other text may contain the actual link. */ }
  }
}

export function parseBotRunInput(value: unknown): BotRunInput | { error: string } {
  if (!value || typeof value !== "object") return { error: "Enter a message to start research." };
  const body = value as { message?: unknown; url?: unknown; question?: unknown; mode?: unknown; attachments?: unknown };
  const mode = body.mode === "research" || body.mode === "agent" ? body.mode : undefined;
  const attachments = parseBotAttachments(body.attachments);
  if ("message" in body) {
    const rawMsg = typeof body.message === "string" ? body.message.trim() : "";
    if (!rawMsg && !attachments?.length) return { error: "Enter a message to start research." };
    const message = rawMsg || "Inspect the attached files and respond.";
    if (message.length > 4_000) return { error: "Research messages can be up to 4,000 characters." };
    const url = sourceFromMessage(message);
    if (url && url.length > 2_000) return { error: "The source link is too long." };
    return {
      message,
      url,
      question: message === url ? undefined : message,
      ...(mode ? { mode } : {}),
      ...(attachments ? { attachments } : {}),
    };
  }
  if (attachments?.length) {
    const question = typeof body.question === "string" ? body.question.trim().slice(0, 4_000) : "";
    return {
      message: question || "Inspect the attached files and respond.",
      ...(question ? { question } : {}),
      ...(mode ? { mode } : {}),
      attachments,
    };
  }
  const url = typeof body.url === "string" ? body.url.trim().slice(0, 2_000) : "";
  if (!url) return { error: "url required" };
  if (!/^https?:\/\//i.test(url)) return { error: "A public http(s) URL is required." };
  const question = typeof body.question === "string" ? body.question.trim().slice(0, 4_000) : "";
  return { url, question: question || undefined, ...(mode ? { mode } : {}) };
}

/** Prompt handed to the engine for a bot run. */
export function botRunPrompt(bot: BotProfile, input: BotRunInput): string {
  const question = input.question?.trim();
  return [
    `Bot run for ${bot.name} (${bot.role}).`,
    ...(input.url ? [`Target: ${input.url.trim()}`] : []),
    question ? `Question: ${question}` : "Review the target and report what matters.",
    "Operate under your bot persona. Report findings concisely.",
  ].join("\n");
}

/**
 * Condensed conversation history for a bot run. A bot is a long-lived
 * companion: its runs must see what the operator and the bot said before,
 * so "продолжай работу" continues instead of starting from nothing.
 */
export function botConversationHistory(
  messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }>,
  limit = 6,
): string {
  const turns = messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      role: message.role,
      text: message.parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n\n").trim(),
    }))
    .filter((turn) =>
      turn.text && !(turn.role === "assistant" && /^(?:Run failed:|## Orchestrator error:|\*\*Provider error\*\*|<[｜|]DSML[｜|])/i.test(turn.text)));
  return turns.slice(-limit)
    .map((turn) => `${turn.role === "user" ? "Operator" : "Bot"}: ${turn.text.slice(0, 1500)}`)
    .join("\n\n")
    .slice(0, 6000);
}

/** Storage adapter used by the server: KV list with safe parsing. */
export function listFromKv(store: { getKV<T>(key: string, fallback: T): T }): BotProfile[] {
  const raw = store.getKV<unknown>(BOTS_KV_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is BotProfile =>
    Boolean(item) && typeof (item as BotProfile).id === "string"
    && typeof (item as BotProfile).name === "string" && typeof (item as BotProfile).role === "string");
}

export function normalizeHome(path: string): string {
  return path.replace(/^~(?=\/|$)/, homedir());
}
