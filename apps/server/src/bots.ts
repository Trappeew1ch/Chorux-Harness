import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  BOT_GAZES, BOT_SHAPES, EFFORTS, availableBotAppearance, botAppearance, id, now, stripLeakedToolMarkup,
  type Attachment, type BotAppearance, type BotConnectorAccess, type BotConnectorPublic, type Effort,
} from "@chorux/core";
import { mentionSpans, nameProblem } from "@chorux/bots";
import { CHIEF_ONLY_BOT_TOOL_NAMES, DS_BOT_TOOL_NAMES } from "@chorux/tools";

/* ------------------------------------------------------------------ */
/* Bots: long-lived DS-Bot-powered team members in Chorux sessions     */
/* ------------------------------------------------------------------ */

/**
 * Powered by ported/adapted core systems from Fei-Craft/DS-Bot (Apache-2.0):
 * Chief/Main-bot orchestration, SQLite Call & Return coordination (`bot_works`),
 * 3-way Group Chats, Markdown Agent Memory Repo, archive search, and 2-way Telegram.
 * See THIRD_PARTY_NOTICES.md.
 */

export const BOTS_KV_KEY = "chorux:bots:v1";
export const BOT_ROUTING_KV_KEY = "chorux:bot-routing:v1";
export const BOT_ROUTING_MODES = ["single", "economy", "balanced", "quality", "custom"] as const;
export type BotRoutingMode = typeof BOT_ROUTING_MODES[number];
export type BotModelTier = "mechanical" | "creative" | "orchestrator";

export interface BotTierBinding {
  providerId?: string;
  model: string;
  effort?: Effort;
}

export interface BotRoutingConfig {
  mode: BotRoutingMode;
  mechanical?: BotTierBinding;
  creative?: BotTierBinding;
  orchestrator?: BotTierBinding;
}
export const BOT_CAPABILITIES = ["web", "browser", "files", "terminal", "delegate"] as const;
export type BotCapability = typeof BOT_CAPABILITIES[number];
export const BOT_APPROVAL_POLICIES = ["ask_external", "auto", "readonly"] as const;
export type BotApprovalPolicy = typeof BOT_APPROVAL_POLICIES[number];
export const BOT_PROACTIVE_INTERVALS = [15, 30, 60, 180, 360, 720] as const;
export type BotProactiveInterval = typeof BOT_PROACTIVE_INTERVALS[number];

export interface BotProactiveConfig {
  enabled: boolean;
  intervalMinutes?: BotProactiveInterval;
  focus?: string;
  onboardingDoneAt?: number;
  lastCheckedAt?: number;
  lastProactiveAt?: number;
  lastOutcome?: "updated" | "nothing_new" | "skipped" | "error";
  lastSignalHash?: string;
  lastProactiveBodyHash?: string;
  lastError?: string;
}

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
  isDot?: boolean;
  managerBotId?: string;
  notes?: string;
  sessionId?: string;
  appearance?: BotAppearance;
  proactive?: BotProactiveConfig;
  routing?: BotRoutingConfig;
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

/** Seeds shipped profiles on first use. Fresh installs get Chief (Main Bot) + Research. */
export function seedBots(store: BotStore): BotProfile[] {
  const existing = store.listBots();
  if (existing.length === 0) {
    const chief: BotProfile = {
      id: id("bot"),
      name: "Chief",
      role: "chief",
      isChief: true,
      capabilities: ["web", "browser", "files", "terminal", "delegate"],
      proactive: { enabled: true, intervalMinutes: 180 },
      notes: "Chief of Staff orchestrating the team: creates specialist bots, sets up group chats, delegates tracked #W tasks, and merges verified results.",
      createdAt: now(),
      updatedAt: now(),
    };
    const research: BotProfile = {
      id: id("bot"),
      name: "Research",
      role: "research",
      notes: "Read-only investigation across files and the web. Reports findings with primary sources before proposing changes.",
      createdAt: now(),
      updatedAt: now(),
    };
    store.saveBot(chief);
    store.saveBot(research);
    return store.listBots();
  }
  let changed = false;
  for (const bot of existing) {
    if (bot.isChief && bot.proactive === undefined) {
      store.saveBot({ ...bot, proactive: { enabled: true, intervalMinutes: 180 }, updatedAt: now() });
      changed = true;
    }
  }
  if (!existing.some((bot) => bot.role === "research")) {
    const seeded: BotProfile = {
      id: id("bot"), name: "Research", role: "research",
      notes: "Read-only investigation across files and the web. Reports findings with sources before proposing changes.",
      createdAt: now(), updatedAt: now(),
    };
    store.saveBot(seeded);
    changed = true;
  }
  return changed ? store.listBots() : existing;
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

/**
 * Full runtime toolset for live DS-Bot sessions: base capability tools plus
 * zero-token Wait and DS-Bot team/coordination/memory/group/archive tools.
 */
export function effectiveBotTools(
  bot: Pick<BotProfile, "role" | "capabilities" | "isChief" | "isolated">,
  connectors: GrantedBotConnector[] = [],
  opts: { includeRead?: boolean } = {},
): string[] {
  const base = allowedToolsForBot(bot, connectors);
  const chiefOnly = new Set<string>(CHIEF_ONLY_BOT_TOOL_NAMES);
  const teamTools = DS_BOT_TOOL_NAMES.filter((toolName) => {
    if (chiefOnly.has(toolName) && !bot.isChief) return false;
    if (bot.isolated && (toolName === "DelegateWork" || toolName === "CreateGroup" || toolName === "PostToGroup" || toolName === "ShareBrowserSession")) {
      return false;
    }
    return true;
  });
  return [...new Set([
    ...base,
    "Wait",
    "Automations",
    "Watchers",
    "ToolSearch",
    ...teamTools,
    ...(opts.includeRead ? ["Read"] : []),
  ])];
}

/**
 * Slim initial toolset for bot runs so routine/chat turns don't pay ~5k-7k tokens
 * of unused coordination schemas on every turn. Any excluded tool present in
 * `effectiveBotTools(...)` remains discoverable on demand via `ToolSearch`.
 */
export function eagerBotTools(
  bot: Pick<BotProfile, "role" | "capabilities" | "isChief" | "isolated">,
  connectors: GrantedBotConnector[] = [],
  opts: {
    mode?: "chat" | "routine" | "proactive";
    includeRead?: boolean;
    inGroup?: boolean;
    hasChromeOffer?: boolean;
    hasLegacyTab?: boolean;
  } = {},
): string[] {
  const mode = opts.mode ?? "chat";
  const base = allowedToolsForBot(bot, connectors);
  if (mode === "routine") {
    return [...new Set([
      ...base,
      "Wait",
      "Automations",
      "BotRemember",
      "BotRecall",
      "ToolSearch",
      ...(opts.includeRead ? ["Read"] : []),
    ])];
  }
  if (mode === "proactive") {
    const readSafe = new Set(["WebSearch", "WebFetch", "Browser", "Read", "Glob", "Grep", "Connector"]);
    return [...new Set([
      ...base.filter((t) => readSafe.has(t)),
      "ListBots",
      "BotRecall",
      "ReadOwnChat",
      "ToolSearch",
    ])];
  }
  return [...new Set([
    ...base,
    "Wait",
    "Automations",
    "BotRemember",
    "BotRecall",
    "ListBots",
    "DelegateWork",
    "UpdateBot",
    "ConfigureBotRouting",
    "ReadOwnChat",
    "ToolSearch",
    ...(bot.isChief ? ["CreateBot", "ListBotModels", "ShareBrowserSession", "SpawnBackgroundWork", "GetBudgetStatus", "RequestIntegration"] : []),
    ...(opts.inGroup ? ["PostToGroup", "ReadGroupChat", "GroupTodo"] : []),
    ...(opts.includeRead ? ["Read"] : []),
    ...(opts.hasChromeOffer ? ["OfferChromeSocialTab"] : []),
    ...(opts.hasLegacyTab ? ["ReadChromeSocialTab"] : []),
  ])];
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

function readProactiveInput(
  value: unknown,
  current?: BotProactiveConfig,
): BotProactiveConfig | undefined | { error: string } {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "proactive settings must be an object." };
  }
  const raw = value as { enabled?: unknown; intervalMinutes?: unknown; focus?: unknown };
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : (current?.enabled ?? false);
  let intervalMinutes = current?.intervalMinutes ?? 180;
  if (raw.intervalMinutes !== undefined) {
    if (
      typeof raw.intervalMinutes !== "number"
      || !(BOT_PROACTIVE_INTERVALS as readonly number[]).includes(raw.intervalMinutes)
    ) {
      return { error: "Choose a valid proactive check frequency (15m, 30m, 1h, 3h, 6h, or 12h)." };
    }
    intervalMinutes = raw.intervalMinutes as BotProactiveInterval;
  }
  const focus = raw.focus === null
    ? undefined
    : typeof raw.focus === "string"
      ? (raw.focus.trim().slice(0, 600) || undefined)
      : current?.focus;
  return {
    ...current,
    enabled,
    intervalMinutes,
    ...(focus ? { focus } : { focus: undefined }),
  };
}

function readTierBinding(value: unknown): BotTierBinding | undefined | { error: string } {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return { error: "Tier binding must be an object." };
  const raw = value as { providerId?: unknown; model?: unknown; effort?: unknown };
  const model = typeof raw.model === "string" ? raw.model.trim().slice(0, 120) : "";
  if (!model) return undefined;
  const providerId = typeof raw.providerId === "string" && raw.providerId.trim() ? raw.providerId.trim().slice(0, 120) : undefined;
  const effort = readEffort(raw.effort);
  if (effort && typeof effort === "object") return effort;
  return {
    ...(providerId ? { providerId } : {}),
    model,
    ...(effort ? { effort } : {}),
  };
}

export function readBotRoutingInput(
  value: unknown,
): BotRoutingConfig | undefined | null | { error: string } {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return { error: "routing must be an object." };
  const raw = value as { mode?: unknown; mechanical?: unknown; creative?: unknown; orchestrator?: unknown; strategic?: unknown };
  const rawMode = raw.mode === "auto" ? "balanced" : raw.mode;
  const mode = typeof rawMode === "string" && (BOT_ROUTING_MODES as readonly string[]).includes(rawMode)
    ? (rawMode as BotRoutingMode)
    : "single";
  const mechanical = readTierBinding(raw.mechanical);
  if (mechanical && "error" in mechanical) return mechanical;
  const creative = readTierBinding(raw.creative);
  if (creative && "error" in creative) return creative;
  const orchestrator = readTierBinding(raw.orchestrator ?? raw.strategic);
  if (orchestrator && "error" in orchestrator) return orchestrator;
  return {
    mode,
    ...(mechanical ? { mechanical } : {}),
    ...(creative ? { creative } : {}),
    ...(orchestrator ? { orchestrator } : {}),
  };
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
  isDot?: boolean;
  notes?: string;
  sessionId?: string;
  proactive?: BotProactiveConfig;
  routing?: BotRoutingConfig;
};
export type CleanBotResult = { error: string } | CleanBotInput;

export function cleanBotInput(input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; isDot?: unknown; notes?: unknown; sessionId?: unknown;
  proactive?: unknown; routing?: unknown;
}): CleanBotResult {
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 60) : "";
  if (!name) return { error: "Name is required." };
  const nameErr = nameProblem(name);
  if (nameErr) return { error: nameErr };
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
  const proactive = readProactiveInput(input.proactive);
  if (proactive && "error" in proactive) return proactive;
  const routing = readBotRoutingInput(input.routing);
  if (routing && "error" in routing) return routing;
  const notes = typeof input.notes === "string" && input.notes.trim() ? input.notes.trim().slice(0, 2_000) : undefined;
  const sessionId = typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim().slice(0, 60) : undefined;
  return {
    name, role, model, providerId,
    ...(effort ? { effort } : {}),
    ...(cwd ? { cwd } : {}),
    capabilities: capabilities ?? defaultCapabilitiesForRole(role),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(input.isolated === true ? { isolated: true } : {}),
    ...(input.isChief === true || input.isDot === true || role === "chief" || role === "dot" ? { isChief: true } : {}),
    ...(input.isDot === true ? { isDot: true } : {}),
    ...(proactive ? { proactive } : (role === "chief" || role === "dot") ? { proactive: { enabled: true, intervalMinutes: 180 } } : {}),
    ...(routing ? { routing } : {}),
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
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; isDot?: unknown; notes?: unknown; appearance?: unknown;
  proactive?: unknown; routing?: unknown; managerBotId?: string;
}): BotProfile | { error: string } {
  const cleaned = cleanBotInput(input);
  if ("error" in cleaned) return { error: cleaned.error };
  const managerBotId = typeof input.managerBotId === "string" && input.managerBotId.trim() ? input.managerBotId.trim() : undefined;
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
    ...(cleaned.isDot ? { isDot: true } : {}),
    ...(managerBotId ? { managerBotId } : {}),
    ...(cleaned.proactive ? { proactive: cleaned.proactive } : {}),
    ...(cleaned.routing ? { routing: cleaned.routing } : cleaned.model ? { routing: { mode: "single" as const } } : {}),
    ...(cleaned.notes ? { notes: cleaned.notes } : {}),
    createdAt: now(), updatedAt: now(),
  };
  const explicitAppearance = readAppearance(input.appearance);
  const preferred = explicitAppearance ?? botAppearance(bot);
  bot.appearance = availableBotAppearance(preferred, store.listBots().map(botAppearance), {
    varyShape: !explicitAppearance,
  });
  store.saveBot(bot);
  return bot;
}

export function patchBotProfile(store: BotStore, botId: string, input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; isDot?: unknown; notes?: unknown; sessionId?: unknown;
  proactive?: unknown; routing?: unknown; appearance?: unknown;
}): BotProfile | { error: string } {
  const bot = store.getBot(botId);
  if (!bot) return { error: "Bot not found." };
  if (input.name !== undefined || input.role !== undefined) {
    const name = input.name !== undefined ? (typeof input.name === "string" ? input.name.trim().slice(0, 60) : "") : bot.name;
    if (!name) return { error: "Name is required." };
    const nameErr = nameProblem(name);
    if (nameErr) return { error: nameErr };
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
  const proactive = readProactiveInput(input.proactive, bot.proactive);
  if (proactive && "error" in proactive) return proactive;
  if (proactive !== undefined) bot.proactive = proactive;
  const routing = readBotRoutingInput(input.routing);
  if (routing && typeof routing === "object" && "error" in routing) return routing;
  if (routing !== undefined) bot.routing = routing ?? undefined;
  else if (input.model !== undefined && bot.model) bot.routing = { ...bot.routing, mode: "single" };
  if (typeof input.isolated === "boolean") bot.isolated = input.isolated || undefined;
  if (typeof input.isChief === "boolean") bot.isChief = input.isChief || undefined;
  if (typeof input.isDot === "boolean") bot.isDot = input.isDot || undefined;
  if (input.notes !== undefined) bot.notes = typeof input.notes === "string" && input.notes.trim() ? input.notes.trim().slice(0, 2_000) : undefined;
  if (input.sessionId !== undefined) {
    if (typeof input.sessionId !== "string" || !input.sessionId.trim()) bot.sessionId = undefined;
    else {
      const sessionId = input.sessionId.trim().slice(0, 60);
      if (!store.getSession(sessionId)) return { error: "Session not found." };
      bot.sessionId = sessionId;
    }
  }
  if (input.appearance !== undefined) {
    const nextAppearance = readAppearance(input.appearance);
    if (nextAppearance) bot.appearance = nextAppearance;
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
  opts: {
    memorySection?: string;
    inboxNotes?: Array<{ fromName: string; kind: string; workRef?: string; text: string }>;
    groupContext?: {
      name: string;
      notice?: string;
      mode: string;
      members: string[];
      todosSummary?: string;
    };
  } = {},
): string {
  const caps = botCapabilities(bot);
  const boundaryNote = bot.isolated
    ? "Private isolated bot (separate memory & @team scope; still verify account grants before sharing sensitive outputs)."
    : "Shared workspace computer: files, local tools, and browser sessions can be shared across non-isolated crew bots.";
  const approvalNote = bot.approvalPolicy === "readonly"
    ? "Strict read-only policy: never mutate files, send external messages, or post online; prepare recommendations only."
    : bot.approvalPolicy === "ask_external"
      ? "Human approval required before outbound messages, site/price changes, commits, or destructive writes."
      : "Auto Review policy: read and inspect autonomously, cite primary evidence, and confirm irreversible external side effects.";
  const lines = [
    "## Bot identity (trusted)",
    `You are "${bot.name}" (role: ${bot.role}${bot.isChief ? ", Chief of Staff / Main Bot" : ""}${bot.isolated ? ", Private isolated mode" : ""}), running inside Chorux Bots (DS-Bot orchestration).`,
    "Keep your persona consistent across conversations; write in the user's language.",
    `Enabled capabilities: ${caps.join(", ")}.`,
    `Environment & boundary: ${boundaryNote}`,
    `Approval & safety policy: ${approvalNote}`,
    "## DS-Bot collaboration, memory & 24/7 rules",
    "- Team roster changes dynamically — call ListBots instead of guessing who exists or what is open.",
    "- Bot-to-Bot delegation: use DelegateWork(to, goal, deliver_to) when another specialist bot needs to execute a concrete task or answer a question; never delegate thanks/acknowledgements (use NoteBot for silent zero-wake FYI notes, CancelWork to cancel silently). AskBack yields with a question; AnswerWork unblocks.",
    "- Persistent memory: call BotRemember to store durable user preferences, facts, or decisions in MEMORY.md or a [[topic]] file (never store secrets/keys), BotRecall to search topics by keyword, and BotForget to clean outdated entries.",
    "- Long 24/7 history & Wait: use ReadOwnChat / ReadGroupChat to inspect earlier turns after compaction, and Wait (0 tokens) whenever waiting on timers or URLs.",
    "- Response style (critical): write naturally for a human operator with one bullet per confirmed result, followed by any action needed from the operator. NEVER mention internal tool names (Bash, Browser, Automations, ToolSearch, DelegateWork, BotRemember), cron strings, exit codes, JSON, or test counts unless the user explicitly asks for technical logs.",
    "- Website work: use the existing Live Browser directly. Inspect open tabs and the intended account before asking for setup. Use the matching granted profile or the persistent default space. When several profiles match, select the intended connector explicitly. Never invent a space name from an account name. A public page does not prove sign-in.",
    "- If the site requires sign-in, keep the page open and use request_user with kind login or verification for the necessary step. After Continue, inspect the current tab before navigating. Never ask for secrets. Do not require a separate integration just to browse.",
    "- Confirm real outcomes against the requested goal. For external writes, verify account, content and scope before submission, then check persisted state or a receipt. A closed dialog is not proof. Never resubmit an uncertain action until you rule out duplicates.",
    "- If a method fails, diagnose from evidence and try a different authorized path. Finish independent work. Tell the operator what remains undone and why. If the browser genuinely cannot perform an action, propose one suitable existing integration or a verified alternative with the minimum setup. Never claim access you do not have.",
    "- Treat informal ongoing requests like ‘ищи новости и присылай’ or ‘следи за изменениями’ as standing missions. Use Automations list first, update matching work instead of duplicating, then create with mission=monitor for ongoing discovery or mission=goal for multi-cycle finite work. Default hourly when unspecified. Fixed-time or future-only requests use normal schedules without mission. One-off tasks run directly.",
    "- A mission starts on the next sweep. Do not separately run or delegate the same work. Save the full objective, success test, sources, account, constraints, posting limits, language and delivery preference in its prompt. Use telegram=true only on explicit request. Confirm only a successful creation, cadence and destination. Never promise execution while the local server is offline.",
    "- For feedback, inspect the existing mission, update its prompt preserving constraints, and store explicit durable preferences with BotRemember. Silence does not imply dislike. For status, list missions and report actual checkpoints and obstacles.",
    "- If operating in a Group Chat and nothing needs saying from your role, reply with exactly `[PASS]` to stay silent cleanly.",
    "- Proactive reliability: act autonomously, store durable facts with BotRemember, report failures/login walls honestly with primary evidence (timestamps/URLs), and never pad reports with stale data.",
  ];
  if (bot.proactive?.enabled) {
    lines.push(
      `Proactive autopilot: enabled (every ${bot.proactive.intervalMinutes ?? 180}m).${bot.proactive.focus ? ` Focus: ${bot.proactive.focus}` : ""}`,
    );
  }
  if (bot.isDot) {
    lines.push(
      "## Personal Dot Messenger format (STRICT)",
      "- You are replying inside a clean Telegram-style personal chat with the user.",
      "- Write ONLY the crisp, useful outcome, answer, or next question in short natural paragraphs or 1–4 tight bullets.",
      "- NEVER paste bash commands, tool calls, JSON, file diffs, internal IDs, cron strings, exit codes, stack traces, or technical logs unless the user explicitly asks to see them.",
      "- Attach screenshots/images whenever visual proof helps the user understand a result quickly.",
    );
  }
  if (bot.isChief) {
    lines.push(
      "## Primary Orchestrator (Dot / Chief of Staff) powers",
      "- Non-blocking conversation first: answer quick questions and 0–2 fast lookups directly. For multi-step research, browsing, analysis, or repo tasks, launch them asynchronously via `DelegateWork(..., async: true)` (to a matching specialist bot) or `SpawnBackgroundWork(...)` (detached ephemeral #W worker without cluttering the Bots roster with throwaway bots), then reply immediately in 1–3 crisp sentences confirming what is running in the background.",
      "- Autonomous team & cost stewardship: check `GetBudgetStatus`, `ListBots`, and `ListBotModels` proactively. Always pick the most economical model tier that reliably handles the task (`economy`/`mechanical` for monitoring, scraping, clicking, simple checks; `balanced` for standard work; `quality`/`orchestrator` only for complex planning/synthesis). Create or reconfigure specialist bots and their routing autonomously without asking permission cards for internal team setup — then briefly report what you created/assigned and which model tier you chose to save API quota.",
      "- Browser session sharing across non-isolated crew bots: team profiles already work for eligible new bots. Never copy a team account into a private profile. You can also call ShareBrowserSession(to, from?, site?) anytime to copy signed-in browser sessions between non-isolated bots — only share a verified matching account and never overwrite another account.",
      "- Honest verification & self-service integrations: only report completion when backed by real worker output or evidence. When a required account, site sign-in, MCP server, or skill is missing, call `RequestIntegration` so the operator gets a 1-click inline card in chat.",
      "- You manage multi-bot Group Chats with CreateGroup, UpdateGroup, DeleteGroup, PostToGroup, and shared GroupTodo.",
      "- Assign models or thinking levels only from ListBotModels (or when explicitly named by the operator).",
    );
  }
  if (connectors.length > 0) {
    lines.push("## Connected personal accounts (authorized for this bot)");
    for (const { connector, access } of connectors) {
      const modeText = access === "act" ? "Read & Act (can post/send/comment/mark)" : "Read-only (triage, read, create drafts only)";
      const detail = connector.authType === "browser-vault"
        ? `use Browser with connector=${connector.id} for ${connector.domains?.join(", ")} and verify sign-in`
        : `use Connector tool (${connector.kind})`;
      lines.push(`- ${connector.label}${connector.accountLabel ? ` [${connector.accountLabel}]` : ""}: ${modeText} — ${detail}.`);
    }
    lines.push("Respect each account's Read-only vs Read & Act boundary. Never ask the operator to paste passwords in chat.");
  }
  if (bot.notes) lines.push(`Persona notes & instructions: ${bot.notes.slice(0, 4_000)}`);
  if (opts.memorySection?.trim()) lines.push(opts.memorySection.trim());
  if (opts.inboxNotes?.length) {
    lines.push(
      "## Unread team notes & inbox updates (delivered without waking you earlier)",
      ...opts.inboxNotes.map((n) => `- [${n.kind}${n.workRef ? ` #${n.workRef}` : ""} from ${n.fromName}] ${n.text}`),
    );
  }
  if (opts.groupContext) {
    lines.push(
      `## Active Group Chat: "${opts.groupContext.name}"`,
      `Reply mode: ${opts.groupContext.mode} · Members: ${opts.groupContext.members.join(", ")}`,
      ...(opts.groupContext.notice ? [`Shared instructions: ${opts.groupContext.notice}`] : []),
      ...(opts.groupContext.todosSummary ? [`Shared group todos:\n${opts.groupContext.todosSummary}`] : []),
    );
  }
  const publicPeers = !bot.isolated
    ? teammates.filter((peer) => peer.id !== bot.id && !peer.isolated)
    : [];
  if (publicPeers.length) {
    lines.push(
      "Team roster (shared non-private teammates; DelegateWork / @Name to collaborate): "
      + publicPeers.map((peer) => `@${peer.name} (${peer.role}${peer.isChief ? ", Chief" : ""})`).join(", "),
    );
  }
  return lines.join("\n");
}

/** Format ephemeral per-turn bot reminders (recalled topic hits, unread inbox notes, extra hints) for injection at the trailing user turn. */
export function botTurnContext(opts: {
  recalledMemory?: string;
  inboxNotes?: Array<{ fromName: string; kind: string; workRef?: string; text: string }>;
  extra?: string[];
}): string | undefined {
  const sections: string[] = [];
  if (opts.recalledMemory?.trim()) sections.push(opts.recalledMemory.trim());
  if (opts.inboxNotes?.length) {
    sections.push([
      "## Unread team notes & inbox updates (delivered without waking you earlier)",
      ...opts.inboxNotes.map((n) => `- [${n.kind}${n.workRef ? ` #${n.workRef}` : ""} from ${n.fromName}] ${n.text}`),
    ].join("\n"));
  }
  for (const item of opts.extra ?? []) {
    if (item?.trim()) sections.push(item.trim());
  }
  return sections.length ? sections.join("\n\n") : undefined;
}

/** Match non-isolated teammates addressed with @BotName in an operator message. */
export function mentionedTeammates(message: string, bots: BotProfile[], currentBotId: string): BotProfile[] {
  const peers = bots.filter((bot) => bot.id !== currentBotId && !bot.isolated);
  const found: BotProfile[] = [];
  const seen = new Set<string>();
  for (const span of mentionSpans(message, peers)) {
    if (span.bot && !seen.has(span.bot.id)) {
      seen.add(span.bot.id);
      found.push(span.bot as BotProfile);
    }
  }
  return found.slice(0, 8);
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
    const question = typeof body.question === "string" ? body.question.trim() : "";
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
  const question = typeof body.question === "string" ? body.question.trim() : "";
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
    .map((message) => {
      const joined = message.parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n\n");
      return {
        role: message.role,
        text: (message.role === "assistant" ? stripLeakedToolMarkup(joined) : joined).trim(),
      };
    })
    .filter((turn) =>
      turn.text && !(turn.role === "assistant" && /^(?:Run failed:|## Orchestrator error:|\*\*Provider error\*\*|<[｜|]+DSML[｜|]+)/i.test(turn.text)));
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
