/*
 * Tool definitions following Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot, Apache-2.0)
 * for team orchestration, Chief Bot management, group chats, Call & Return delegation,
 * structured Markdown memory, and session archive recall.
 */
import type { ToolResult } from "@chorux/core";
import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./index";

export interface BotToolRuntime {
  listBotsAndGroups(): Promise<string> | string;
  listBotModels(): Promise<string> | string;
  createBot(input: {
    name: string;
    role: string;
    instructions: string;
    brief?: string;
    model?: string;
    effort?: string;
    cwd?: string;
    capabilities?: string[];
    inherit_sessions?: boolean;
    inherit_sessions_from?: string;
  }): Promise<ToolResult>;
  shareBrowserSession(input: {
    to: string;
    from?: string;
    site?: string;
  }): Promise<ToolResult>;
  updateBot(input: {
    bot?: string;
    name?: string;
    role?: string;
    instructions?: string;
    model?: string;
    effort?: string;
    routing_mode?: string;
    cwd?: string;
    capabilities?: string[];
  }): Promise<ToolResult>;
  configureBotRouting?(input: {
    scope?: "bot" | "global";
    bot?: string;
    mode?: string;
    mechanical_model?: string;
    creative_model?: string;
    orchestrator_model?: string;
    effort?: "auto" | "standard" | "high" | "xhigh";
  }): Promise<ToolResult>;
  stopBot(input: { bot: string; reason?: string }): Promise<ToolResult>;
  delegateWork(input: {
    to: string;
    goal: string;
    deliver_to?: "me" | "user";
    when?: "now" | "queue";
    async?: boolean;
    request_id?: string;
  }): Promise<ToolResult>;
  spawnBackgroundWork?(input: {
    title: string;
    goal: string;
    routing_mode?: "economy" | "balanced" | "quality";
    capabilities?: string[];
    request_id?: string;
  }): Promise<ToolResult>;
  getBudgetStatus?(): Promise<string> | string;
  requestIntegration?(input: {
    kind: "connector" | "browser_login" | "mcp" | "skill";
    target: string;
    reason: string;
    access?: "read" | "act";
    url?: string;
  }): Promise<ToolResult>;
  askBack(input: { question: string; work_id?: string }): Promise<ToolResult>;
  answerWork(input: { work_id: string; answer: string }): Promise<ToolResult>;
  cancelWork(input: { target: string; reason?: string }): Promise<ToolResult>;
  noteBot(input: { to: string; note: string }): Promise<ToolResult>;
  createGroup(input: {
    members: string[];
    name?: string;
    notice?: string;
    admin?: string;
    mode?: "admin" | "everyone";
    cwd?: string;
  }): Promise<ToolResult>;
  updateGroup(input: {
    group: string;
    name?: string;
    notice?: string;
    add_members?: string[];
    remove_members?: string[];
    admin?: string;
    mode?: "admin" | "everyone";
    cwd?: string;
  }): Promise<ToolResult>;
  deleteGroup(input: { group: string }): Promise<ToolResult>;
  postToGroup(input: { group: string; message: string; intent?: "request" | "notice" }): Promise<ToolResult>;
  groupTodo(input: {
    group: string;
    action: "list" | "add" | "check" | "remove" | "clear";
    text?: string;
    id?: string;
    done?: boolean;
  }): Promise<ToolResult>;
  remember(input: {
    text: string;
    topic?: string;
    scope?: "bot" | "team" | "group";
    group?: string;
    pinned?: boolean;
  }): Promise<ToolResult>;
  forget(input: {
    query: string;
    topic?: string;
    scope?: "bot" | "team" | "group";
    group?: string;
  }): Promise<ToolResult>;
  recall(input: {
    query: string;
    scope?: "bot" | "team" | "group" | "all";
    group?: string;
    limit?: number;
  }): Promise<ToolResult>;
  readOwnChat(input: {
    view?: "overview" | "browse" | "tools";
    query?: string;
    scope?: "messages" | "tools" | "all";
    tool?: string;
    only_errors?: boolean;
    call_id?: string;
    group?: string;
    offset?: number;
    limit?: number;
  }): Promise<ToolResult>;
  readGroupChat(input: {
    group: string;
    view?: "overview" | "browse" | "tools";
    query?: string;
    scope?: "messages" | "tools" | "all";
    call_id?: string;
    offset?: number;
    limit?: number;
  }): Promise<ToolResult>;
}

function needRuntime(ctx: ToolContext): BotToolRuntime | ToolResult {
  if (!ctx.botRuntime) {
    return { content: "Bot team coordination tools are only available inside Bots sessions.", isError: true };
  }
  return ctx.botRuntime;
}

const EmptyInput = z.object({});

export const ListBotsTool: ToolDefinition<typeof EmptyInput> = {
  name: "ListBots",
  description: "List every Bot on the team (name, role, model, working directory, status, open works #W) and every Group Chat.",
  schema: EmptyInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(_input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return { content: await rt.listBotsAndGroups() };
  },
};

export const ListBotModelsTool: ToolDefinition<typeof EmptyInput> = {
  name: "ListBotModels",
  description: "List enabled model providers and model IDs configured in Chorux Settings so Chief/CreateBot uses real models.",
  schema: EmptyInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(_input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return { content: await rt.listBotModels() };
  },
};

const CreateBotInput = z.object({
  name: z.string().min(1).max(60).describe("Short display name (cannot contain @ or 'all'/'user')"),
  role: z.string().min(1).max(40).describe("Short role label, e.g. research, fact-check, ops, monitor, marketer, chief"),
  instructions: z.string().min(1).max(4000).describe("Bot persona, responsibilities, and operating rules"),
  brief: z.string().max(4000).optional().describe("Optional initial kickoff context written into the new bot's thread"),
  model: z.string().max(120).optional().describe("Optional model id (check ListBotModels first)"),
  effort: z.enum(["standard", "high", "xhigh"]).optional().describe("Optional reasoning effort"),
  cwd: z.string().max(1000).optional().describe("Optional absolute workspace folder path"),
  capabilities: z.array(z.enum(["web", "browser", "files", "terminal", "delegate"])).optional(),
  inherit_sessions: z.boolean().optional().describe("Default false. Team accounts are inherited automatically. Only copy private sessions when explicitly requested."),
  inherit_sessions_from: z.string().max(80).optional().describe("Optional bot name or id to copy signed-in browser sessions from (defaults to Chief)"),
});

export const CreateBotTool: ToolDefinition<typeof CreateBotInput> = {
  name: "CreateBot",
  description: "Create a new specialist Bot on the team with its own persistent session, Live Browser, memory, and model (available to Chief and main Chorux).",
  schema: CreateBotInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.createBot(input);
  },
};

const UpdateBotInput = z.object({
  bot: z.string().max(80).optional().describe("Target bot name; omit to update yourself. Only Chief can update another bot."),
  name: z.string().max(60).optional(),
  role: z.string().max(40).optional(),
  instructions: z.string().max(4000).optional().describe("Replacement persona instructions/notes"),
  model: z.string().max(120).optional(),
  effort: z.enum(["auto", "standard", "high", "xhigh"]).optional(),
  routing_mode: z.enum(["single", "economy", "balanced", "quality", "custom", "auto"]).optional().describe("Optional tiered routing mode ('single', 'economy', 'balanced'/'auto', 'quality', or 'custom')"),
  cwd: z.string().max(1000).optional().describe("Absolute workspace path, or empty string to clear"),
  capabilities: z.array(z.enum(["web", "browser", "files", "terminal", "delegate"])).optional(),
});

export const UpdateBotTool: ToolDefinition<typeof UpdateBotInput> = {
  name: "UpdateBot",
  description: "Update your own profile (name, role, instructions, model, effort, routing_mode, cwd) or any teammate when you are Chief.",
  schema: UpdateBotInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.updateBot(input);
  },
};

const ConfigureBotRoutingInput = z.object({
  scope: z.enum(["bot", "global"]).optional().describe("'bot' (default): update this/specified bot; 'global': update default tiered routing for all bots"),
  bot: z.string().max(80).optional().describe("Target bot name/id when scope='bot'; omit inside a bot session to configure yourself"),
  mode: z.enum(["single", "economy", "balanced", "quality", "custom", "auto"]).optional().describe("Tiered orchestration mode: 'single' (one model), 'economy' (always cheap/free), 'balanced'/'auto' (auto tier per turn), 'quality' (flagship), 'custom'"),
  mechanical_model: z.string().max(120).optional().describe("Model or natural description (e.g. 'free', 'deepseek-v4.1-flash-free', 'mini') for mechanical turns (Browser clicks, shell, status checks)"),
  creative_model: z.string().max(120).optional().describe("Model or description (e.g. 'gemini', 'gpt-5.4-mini', 'sonnet') for writing posts, content synthesis, and analysis"),
  orchestrator_model: z.string().max(120).optional().describe("Model or description (e.g. 'hydrogen', 'opus', 'gpt-5') for strategy, Chief delegation, and planning (alias: strategic_model)"),
  strategic_model: z.string().max(120).optional().describe("Alias for orchestrator_model"),
  effort: z.enum(["auto", "standard", "high", "xhigh"]).optional().describe("Reasoning effort level for this bot (only when scope='bot')"),
});

export const ConfigureBotRoutingTool: ToolDefinition<typeof ConfigureBotRoutingInput> = {
  name: "ConfigureBotRouting",
  description: "Configure tiered multi-model orchestration and reasoning effort for yourself, a specific bot, or globally across all bots from natural-language chat requests (e.g. free model for browser clicks + stronger model for writing/strategy).",
  schema: ConfigureBotRoutingInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    if (!rt.configureBotRouting) {
      return { content: "ConfigureBotRouting is unavailable in this runtime.", isError: true };
    }
    return rt.configureBotRouting({
      scope: input.scope,
      bot: input.bot,
      mode: input.mode,
      mechanical_model: input.mechanical_model,
      creative_model: input.creative_model,
      orchestrator_model: input.orchestrator_model ?? input.strategic_model,
      effort: input.effort,
    });
  },
};

const ShareBrowserSessionInput = z.object({
  to: z.string().min(1).max(80).describe("Target bot name or id from ListBots"),
  from: z.string().max(80).optional().describe("Optional source bot name or id (defaults to caller bot, e.g. Chief)"),
  site: z.string().max(80).optional().describe("Optional site or domain filter (e.g. 'Threads', 'threads.com', 'X'); omit to share all signed-in sessions"),
});

export const ShareBrowserSessionTool: ToolDefinition<typeof ShareBrowserSessionInput> = {
  name: "ShareBrowserSession",
  description: "Copy signed-in browser session cookies/state from one non-isolated bot (e.g. Chief) into another non-isolated bot's Live Browser and verify sign-in separately before acting.",
  schema: ShareBrowserSessionInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.shareBrowserSession(input);
  },
};

const StopBotInput = z.object({
  bot: z.string().min(1).max(80).describe("Exact name of the bot to stop"),
  reason: z.string().max(400).optional().describe("Why it was stopped, recorded silently in its inbox"),
});

export const StopBotTool: ToolDefinition<typeof StopBotInput> = {
  name: "StopBot",
  description: "Chief only. Stop another bot's active run and cancel its open delegated works without waking it to reply.",
  schema: StopBotInput,
  risk: "destructive-exec",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.stopBot(input);
  },
};

const DelegateWorkInput = z.object({
  to: z.string().min(1).max(80).describe("Exact Bot name from ListBots"),
  goal: z.string().min(1).max(8000).describe("Self-contained task or specific question; the target bot cannot see your private thread"),
  deliver_to: z.enum(["me", "user"]).optional().describe("'me' (default): returns result directly to you; 'user': runs directly for the user in that bot's chat"),
  when: z.enum(["now", "queue"]).optional(),
  async: z.boolean().optional().describe("When true, run in background and return immediately so your main conversation stays non-blocking; verified results or AskBack questions will be delivered back to your thread automatically."),
  request_id: z.string().max(120).optional().describe("Optional idempotency key so retries never duplicate this delegation"),
});

export const DelegateWorkTool: ToolDefinition<typeof DelegateWorkInput> = {
  name: "DelegateWork",
  description: "Delegate a concrete task (#W…) to another Bot via DS-Bot Call & Return coordination with cycle checking and result settlement. Set async=true to keep the main chat non-blocking.",
  schema: DelegateWorkInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.delegateWork(input);
  },
};

const SpawnBackgroundWorkInput = z.object({
  title: z.string().min(1).max(80).describe("Short human-readable task label shown in Activity (e.g. 'Audit pricing page')"),
  goal: z.string().min(1).max(8000).describe("Self-contained task instructions for the detached background worker"),
  routing_mode: z.enum(["economy", "balanced", "quality"]).optional().describe("Model tier policy for this worker: prefer 'economy' for scraping/checks/monitoring, 'balanced' for normal work, 'quality' only for complex synthesis"),
  capabilities: z.array(z.enum(["web", "browser", "files", "terminal"])).optional().describe("Optional subset of capabilities this worker needs"),
  request_id: z.string().max(120).optional().describe("Optional idempotency key"),
});

export const SpawnBackgroundWorkTool: ToolDefinition<typeof SpawnBackgroundWorkInput> = {
  name: "SpawnBackgroundWork",
  description: "Chief / Dot only. Launch a detached ephemeral #W background worker session for a heavy one-off task without creating a permanent bot in the roster. Returns immediately so the main chat stays non-blocking; verified results arrive automatically.",
  schema: SpawnBackgroundWorkInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    if (!rt.spawnBackgroundWork) {
      return { content: "SpawnBackgroundWork is unavailable in this runtime.", isError: true };
    }
    return rt.spawnBackgroundWork(input);
  },
};

export const GetBudgetStatusTool: ToolDefinition<typeof EmptyInput> = {
  name: "GetBudgetStatus",
  description: "Inspect live API usage (today, 5h, 7d), spend guardrails, top-spending bots/sessions, and each bot's current model routing tier so you can choose economical models and conserve quota.",
  schema: EmptyInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(_input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    if (!rt.getBudgetStatus) {
      return { content: "Budget telemetry is unavailable in this runtime.", isError: true };
    }
    return { content: await rt.getBudgetStatus() };
  },
};

const RequestIntegrationInput = z.object({
  kind: z.enum(["connector", "browser_login", "mcp", "skill"]).describe("Type of integration or setup needed"),
  target: z.string().min(1).max(120).describe("Account, service, MCP server, or skill name (e.g. 'Gmail', 'GitHub', 'linear-mcp')"),
  reason: z.string().min(1).max(500).describe("Brief human explanation of why this access is needed and what you will do with it"),
  access: z.enum(["read", "act"]).optional().describe("Requested scope: 'read' (default) or 'act'"),
  url: z.string().max(1000).optional().describe("Optional login URL when kind='browser_login'"),
});

export const RequestIntegrationTool: ToolDefinition<typeof RequestIntegrationInput> = {
  name: "RequestIntegration",
  description: "Render an interactive 1-click card in chat asking the user to connect an account, sign into a site in Live Browser, or enable an MCP server/skill.",
  schema: RequestIntegrationInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    if (!rt.requestIntegration) {
      return { content: "RequestIntegration is unavailable in this runtime.", isError: true };
    }
    return rt.requestIntegration(input);
  },
};

const AskBackInput = z.object({
  question: z.string().min(1).max(2000).describe("Blocking question or decision needed from the calling Bot"),
  work_id: z.string().max(40).optional().describe("Work ref like W1; defaults to current delegated work"),
});

export const AskBackTool: ToolDefinition<typeof AskBackInput> = {
  name: "AskBack",
  description: "While handling a delegated work (#W…), ask the calling bot a blocking question and yield.",
  schema: AskBackInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.askBack(input);
  },
};

const AnswerWorkInput = z.object({
  work_id: z.string().min(1).max(40).describe("Work ref (e.g. W1) or workId waiting for your answer"),
  answer: z.string().min(1).max(4000),
});

export const AnswerWorkTool: ToolDefinition<typeof AnswerWorkInput> = {
  name: "AnswerWork",
  description: "Answer a child bot's AskBack question on a delegated work (#W…) so it continues.",
  schema: AnswerWorkInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.answerWork(input);
  },
};

const CancelWorkInput = z.object({
  target: z.string().min(1).max(80).describe("Work ref (e.g. W1) or Bot name"),
  reason: z.string().max(400).optional(),
});

export const CancelWorkTool: ToolDefinition<typeof CancelWorkInput> = {
  name: "CancelWork",
  description: "Silently cancel an open delegated work (#W…) without waking the target bot to reply.",
  schema: CancelWorkInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.cancelWork(input);
  },
};

const NoteBotInput = z.object({
  to: z.string().min(1).max(80).describe("Exact Bot name from ListBots"),
  note: z.string().min(1).max(4000).describe("One-way FYI note stored in the bot's inbox until its next turn (zero wakes)"),
});

export const NoteBotTool: ToolDefinition<typeof NoteBotInput> = {
  name: "NoteBot",
  description: "Leave a silent zero-wake FYI note for another Bot to read on its next turn.",
  schema: NoteBotInput,
  risk: "reversible-write",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.noteBot(input);
  },
};

const CreateGroupInput = z.object({
  members: z.array(z.string().min(1)).min(1).max(16).describe("Exact teammate Bot names to join the group chat"),
  name: z.string().max(80).optional().describe("Optional group title"),
  notice: z.string().max(2000).optional().describe("Shared instructions every member reads in this group"),
  admin: z.string().max(80).optional().describe("Member who coordinates when mode is 'admin' (defaults to Chief)"),
  mode: z.enum(["admin", "everyone"]).optional().describe("'admin': group admin triages replies; 'everyone': members reply in turn"),
  cwd: z.string().max(1000).optional().describe("Optional shared project workspace folder for the whole group"),
});

export const CreateGroupTool: ToolDefinition<typeof CreateGroupInput> = {
  name: "CreateGroup",
  description: "Chief only. Create a persistent multi-bot Group Chat room with shared folder, instructions, and @mention routing.",
  schema: CreateGroupInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.createGroup(input);
  },
};

const UpdateGroupInput = z.object({
  group: z.string().min(1).max(100).describe("Group name or id"),
  name: z.string().max(80).optional(),
  notice: z.string().max(2000).optional(),
  add_members: z.array(z.string()).optional(),
  remove_members: z.array(z.string()).optional(),
  admin: z.string().max(80).optional(),
  mode: z.enum(["admin", "everyone"]).optional(),
  cwd: z.string().max(1000).optional(),
});

export const UpdateGroupTool: ToolDefinition<typeof UpdateGroupInput> = {
  name: "UpdateGroup",
  description: "Update a Group Chat's name, shared instructions (notice), members, admin, reply mode, or shared folder.",
  schema: UpdateGroupInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.updateGroup(input);
  },
};

const DeleteGroupInput = z.object({
  group: z.string().min(1).max(100).describe("Group name or id to archive"),
});

export const DeleteGroupTool: ToolDefinition<typeof DeleteGroupInput> = {
  name: "DeleteGroup",
  description: "Chief only. Archive a Group Chat.",
  schema: DeleteGroupInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.deleteGroup(input);
  },
};

const PostToGroupInput = z.object({
  group: z.string().min(1).max(100).describe("Target Group Chat name or id"),
  message: z.string().min(1).max(6000).describe("Message to post into the group (use @Name to request specific members)"),
  intent: z.enum(["request", "notice"]).optional().describe("'request': runs the group relay and returns the members' answers; 'notice': posts visibly with 0 model wakes"),
});

export const PostToGroupTool: ToolDefinition<typeof PostToGroupInput> = {
  name: "PostToGroup",
  description: "Post a discussion prompt (intent='request') or zero-wake FYI update (intent='notice') into a Group Chat.",
  schema: PostToGroupInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.postToGroup(input);
  },
};

const GroupTodoInput = z.object({
  group: z.string().min(1).max(100).describe("Group Chat name or id"),
  action: z.enum(["list", "add", "check", "remove", "clear"]),
  text: z.string().max(500).optional(),
  id: z.string().max(40).optional(),
  done: z.boolean().optional(),
});

export const GroupTodoTool: ToolDefinition<typeof GroupTodoInput> = {
  name: "GroupTodo",
  description: "Read or update the shared to-do checklist of a Group Chat.",
  schema: GroupTodoInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.groupTodo(input);
  },
};

const BotRememberInput = z.object({
  text: z.string().min(1).max(300).describe("Single concise factual bullet (secrets/API keys are refused automatically)"),
  topic: z.string().max(48).optional().describe("Optional [[topic]] file name to organize detailed knowledge"),
  scope: z.enum(["bot", "team", "group"]).optional().describe("'bot' (default), 'team' (shared across non-private bots), or 'group'"),
  group: z.string().max(100).optional().describe("Group name/id when scope='group'"),
  pinned: z.boolean().optional(),
});

export const BotRememberTool: ToolDefinition<typeof BotRememberInput> = {
  name: "BotRemember",
  description: "Save a persistent Markdown memory fact into MEMORY.md or a [[topic]] file with duplicate & secret guards.",
  schema: BotRememberInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.remember(input);
  },
};

const BotForgetInput = z.object({
  query: z.string().min(1).max(200).describe("Exact entry text, 4-char id like 'a1b2', or unique substring"),
  topic: z.string().max(48).optional(),
  scope: z.enum(["bot", "team", "group"]).optional(),
  group: z.string().max(100).optional(),
});

export const BotForgetTool: ToolDefinition<typeof BotForgetInput> = {
  name: "BotForget",
  description: "Remove an outdated or incorrect entry from persistent Bot/Team/Group memory.",
  schema: BotForgetInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.forget(input);
  },
};

const BotRecallInput = z.object({
  query: z.string().max(300).describe("Keywords to search with BM25 across MEMORY.md and all [[topic]] files"),
  scope: z.enum(["bot", "team", "group", "all"]).optional(),
  group: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

export const BotRecallTool: ToolDefinition<typeof BotRecallInput> = {
  name: "BotRecall",
  description: "Search across persistent Bot, Team, and Group Markdown memories and [[topic]] files using BM25 ranking.",
  schema: BotRecallInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.recall(input);
  },
};

const ReadOwnChatInput = z.object({
  view: z.enum(["overview", "browse", "tools"]).optional(),
  query: z.string().max(160).optional(),
  scope: z.enum(["messages", "tools", "all"]).optional(),
  tool: z.string().max(80).optional(),
  only_errors: z.boolean().optional(),
  call_id: z.string().max(120).optional().describe("Recall full saved output of an earlier tool call by call_id"),
  group: z.string().max(100).optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ReadOwnChatTool: ToolDefinition<typeof ReadOwnChatInput> = {
  name: "ReadOwnChat",
  description: "Search or browse your earlier 24/7 messages and saved tool-call outputs even after context compaction.",
  schema: ReadOwnChatInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.readOwnChat(input);
  },
};

const ReadGroupChatInput = z.object({
  group: z.string().min(1).max(100).describe("Group name or id to inspect"),
  view: z.enum(["overview", "browse", "tools"]).optional(),
  query: z.string().max(160).optional(),
  scope: z.enum(["messages", "tools", "all"]).optional(),
  call_id: z.string().max(120).optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ReadGroupChatTool: ToolDefinition<typeof ReadGroupChatInput> = {
  name: "ReadGroupChat",
  description: "Read or search a Group Chat's transcript and tool activity from another conversation.",
  schema: ReadGroupChatInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const rt = needRuntime(ctx);
    if ("content" in rt) return rt;
    return rt.readGroupChat(input);
  },
};

export const DS_BOT_TOOLS = [
  ListBotsTool,
  ListBotModelsTool,
  CreateBotTool,
  ShareBrowserSessionTool,
  UpdateBotTool,
  ConfigureBotRoutingTool,
  StopBotTool,
  DelegateWorkTool,
  SpawnBackgroundWorkTool,
  GetBudgetStatusTool,
  RequestIntegrationTool,
  AskBackTool,
  AnswerWorkTool,
  CancelWorkTool,
  NoteBotTool,
  CreateGroupTool,
  UpdateGroupTool,
  DeleteGroupTool,
  PostToGroupTool,
  GroupTodoTool,
  BotRememberTool,
  BotForgetTool,
  BotRecallTool,
  ReadOwnChatTool,
  ReadGroupChatTool,
] as const;

export const DS_BOT_TOOL_NAMES = DS_BOT_TOOLS.map((t) => t.name);
export const CHIEF_ONLY_BOT_TOOL_NAMES = ["CreateBot", "StopBot", "CreateGroup", "DeleteGroup", "SpawnBackgroundWork"] as const;
