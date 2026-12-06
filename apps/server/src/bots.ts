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
  managerBotId?: string;
  notes?: string;
  sessionId?: string;
  appearance?: BotAppearance;
  proactive?: BotProactiveConfig;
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
    ...teamTools,
    ...(opts.includeRead ? ["Read"] : []),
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
  proactive?: BotProactiveConfig;
};
export type CleanBotResult = { error: string } | CleanBotInput;

export function cleanBotInput(input: {
  name?: unknown; role?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; cwd?: unknown;
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; notes?: unknown; sessionId?: unknown;
  proactive?: unknown;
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
    ...(proactive ? { proactive } : role === "chief" ? { proactive: { enabled: true, intervalMinutes: 180 } } : {}),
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
  proactive?: unknown; managerBotId?: string;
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
    ...(managerBotId ? { managerBotId } : {}),
    ...(cleaned.proactive ? { proactive: cleaned.proactive } : {}),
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
  capabilities?: unknown; approvalPolicy?: unknown; isolated?: unknown; isChief?: unknown; notes?: unknown; sessionId?: unknown;
  proactive?: unknown;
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
    "- Long 24/7 history & Wait: use ReadOwnChat / ReadGroupChat to inspect earlier turns or full tool outputs after compaction. Whenever waiting on a timer, deploy, URL, file, or shell condition, ALWAYS use Wait — never burn tokens polling.",
    "- Response style (critical): be concise by default. For routine replies, status updates, confirmations, or direct questions, answer in 1–4 short sentences without bloated headings or tables. Write a detailed structured plan or report ONLY when the task genuinely calls for depth (strategy, audit, multi-part research, or explicit request). Never narrate every tool call — execute silently and reply once with the outcome.",
    "- Browser & social automation (agent-browser model): when automating websites or accounts without an API connector, use Browser with the snapshot-and-ref loop (open -> snapshot -> act with @eN refs / find -> snapshot(delta:true)). @eN refs capture buttons, links, contenteditable composers (Threads, X, Instagram, LinkedIn), and icon hints cleanly without needing vision. Use tab_new (with labels like 'threads', 'ig', 'x'), tab_switch, and tab_close to drive multiple sites concurrently and close finished tabs to save memory. Use screenshot(annotate:true) only when you must inspect images or layout; if blocked by sign-in or 2FA, call Browser request_user so the user sees the Live Browser and takes over cleanly.",
    "- Scheduled routines (Automations tool): whenever the operator asks for recurring or ongoing work (e.g. managing an account, posting daily/hourly, commenting, monitoring updates), you MUST create persistent scheduled routines using Automations(action: 'create', schedule_kind, schedule_time/cron, prompt, bot?). Never just write a markdown plan when a real schedule is needed — create the actual Automations entries so they run on schedule and appear in Bots -> Automations.",
    "- If operating in a Group Chat and nothing needs saying from your role, reply with exactly `[PASS]` to stay silent cleanly.",
    "- Proactive companion & async hand-off (Dots standard): act autonomously instead of waiting passively. Think ahead, notice blockers or overdue tasks, store durable context with BotRemember, create needed routines with Automations, and only ask the operator for missing external access (such as calling OfferChromeSocialTab or asking for an API token).",
    "Proactive & reliability standard: verify primary evidence with timestamps/URLs, suggest 1-2 concrete next steps only when helpful, and NEVER fill reports with stale data — if a page blocks automation, returns a login wall, layout changed, or credentials expired, state the exact failure clearly.",
  ];
  if (bot.proactive?.enabled) {
    lines.push(
      `Proactive autopilot: enabled (every ${bot.proactive.intervalMinutes ?? 180}m).${bot.proactive.focus ? ` Focus: ${bot.proactive.focus}` : ""}`,
    );
  }
  if (bot.isChief) {
    lines.push(
      "## Main Bot (Chief of Staff) powers",
      "- You orchestrate the team end-to-end: when given a multi-track or ongoing goal (e.g. running accounts, content + research + engagement), check ListBots and ListBotModels first, spin up focused specialist bots with CreateBot, schedule their recurring tasks with Automations(action: 'create', bot: '<BotName>', ...), and kick off immediate execution with DelegateWork.",
      "- Browser session sharing across non-isolated crew bots: when you create a specialist bot with CreateBot, any signed-in Chrome sessions you hold (e.g. Threads, X) are copied automatically into the new bot's Live Browser. You can also call ShareBrowserSession(to, from?, site?) anytime to copy signed-in browser sessions between non-isolated bots — NEVER tell the operator a specialist bot has no session when you or another crew bot already holds it; call ShareBrowserSession first.",
      "- Organize the team and routines autonomously without asking permission for internal setup. Ask the operator ONLY for missing external credentials or signed-in tabs (call OfferChromeSocialTab when a website needs their Chrome session).",
      "- You manage multi-bot Group Chats with CreateGroup, UpdateGroup, DeleteGroup, PostToGroup, and shared GroupTodo.",
      "- Assign models or thinking levels only from ListBotModels (or when explicitly named by the operator).",
    );
  }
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
