import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  BotCoordinationDb,
  BotMemoryRepo,
  TelegramLongPollBridge,
  mentionSpans,
  querySessionArchive,
  resolveUserInvite,
  type BotWorkRecord,
  type RoomReplyMode,
} from "@chorux/bots";
import {
  botAppearance,
  EFFORTS,
  id,
  now,
  type Attachment,
  type ChoruxEvent,
  type ChatMessage,
  type Effort,
  type Session,
  type ToolResult,
} from "@chorux/core";
import type { QueryEngine } from "@chorux/engine";
import type { LlmProvider } from "@chorux/llm";
import type { Storage } from "@chorux/storage";
import { CHIEF_ONLY_BOT_TOOL_NAMES, DS_BOT_TOOL_NAMES, closeBrowsers, type BotToolRuntime } from "@chorux/tools";
import type { BotConnectorsManager } from "./connectors";
import {
  BOT_ROUTING_MODES,
  botCapabilities,
  botSystemContext,
  botTurnContext,
  createBotProfile,
  eagerBotTools,
  effectiveBotTools,
  patchBotProfile,
  readBotRoutingInput,
  type BotCapability,
  type BotProfile,
  type BotRoutingConfig,
  type BotRoutingMode,
  type BotStore,
} from "./bots";
import { fuzzyMatchModel, type ProviderCatalogEntry } from "./bot-routing";

export const BOT_GROUPS_KV_KEY = "chorux:bot-groups:v1";
export const BOT_GROUPS_SEEDED_KEY = "chorux:bot-groups:seeded:v1";
export const TELEGRAM_BRIDGE_KV_KEY = "chorux:bot-telegram-bridge:v1";

export interface BotGroupTodo {
  id: string;
  text: string;
  done: boolean;
  createdAt: number;
}

export interface BotGroup {
  id: string;
  name: string;
  notice?: string;
  mode: RoomReplyMode;
  members: string[];
  adminId?: string;
  cwd?: string;
  sessionId?: string;
  todos: BotGroupTodo[];
  createdAt: number;
  updatedAt: number;
}

export interface TelegramBridgeConfig {
  enabled: boolean;
  targetKind: "bot" | "group";
  targetId: string;
  chatId?: string;
  offset?: number;
  lastError?: string;
}

export interface BotTeamServiceDeps {
  storage: Storage;
  engine: QueryEngine;
  botStore: BotStore;
  botConnectors: BotConnectorsManager;
  memoryDir: string;
  defaultCwd: () => string;
  sessionProvider: (session: Session) => LlmProvider;
  botConversation: (bot: BotProfile, cwd: string) => Session;
  syncBotSession: (bot: BotProfile) => void;
  sessionRunning: (sessionId: string) => boolean;
  listProvidersPublic: () => Array<{ id: string; label: string; enabled: boolean; model: string; models: string[] }>;
  defaultModelBinding?: () => { providerId?: string; model?: string } | null;
  broadcast: (event: ChoruxEvent) => void;
  markFinished: (sessionId: string, status?: string) => void;
  importedSessionsForBot?: (botId: string) => Array<{ site: string; host: string; url: string; cookieCount: number }>;
  copyBrowserSessions?: (fromBotId: string, toBot: BotProfile, site?: string) => Promise<{ copiedSites: string[]; cookieCount: number; error?: string }>;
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
  getGlobalBotRouting?: () => BotRoutingConfig | undefined;
  setGlobalBotRouting?: (cfg: BotRoutingConfig) => BotRoutingConfig;
  listProviderCatalog?: () => ProviderCatalogEntry[];
  getBudgetStatus?: () => string;
  onWorkChanged?: (payload: { botId: string; work: BotWorkRecord }) => void;
  onAsyncWorkSettled?: (payload: {
    callerBot: BotProfile;
    targetBot: BotProfile;
    work: BotWorkRecord;
    reply?: string;
    error?: string;
    question?: string;
  }) => Promise<void>;
}

function resolveOptionalDir(raw?: string): { cwd?: string } | { error: string } {
  if (raw === undefined) return {};
  const trimmed = raw.trim();
  if (!trimmed) return { cwd: "" };
  const expanded = resolve(trimmed.replace(/^~(?=\/|$)/, homedir()));
  if (!isAbsolute(expanded) || !existsSync(expanded)) return { error: `Directory does not exist: ${trimmed}` };
  try {
    if (!statSync(expanded).isDirectory()) return { error: `Path is not a directory: ${trimmed}` };
  } catch {
    return { error: `Directory unavailable: ${trimmed}` };
  }
  return { cwd: expanded };
}

function extractAssistantReplyText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || m.meta?.hidden) continue;
    const text = m.parts
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
      .join("\n\n")
      .trim();
    if (text) return text;
  }
  return "";
}

export class BotTeamService {
  readonly coord: BotCoordinationDb;
  readonly memory: BotMemoryRepo;
  private readonly activeGroupRuns = new Map<string, { abort: AbortController; workingBotIds: Set<string> }>();
  private readonly activeWorkIdsBySession = new Map<string, string>();
  private readonly activeWorkAborts = new Map<string, AbortController>();
  private telegramBridge?: TelegramLongPollBridge;

  constructor(private readonly deps: BotTeamServiceDeps) {
    this.coord = new BotCoordinationDb(deps.storage.db);
    this.memory = new BotMemoryRepo(deps.memoryDir);
  }

  /* ---------------------------------------------------------------- */
  /* Starter team & group storage                                      */
  /* ---------------------------------------------------------------- */

  listGroups(): BotGroup[] {
    const raw = this.deps.storage.getKV<unknown>(BOT_GROUPS_KV_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((g): g is BotGroup => Boolean(g && typeof g.id === "string" && typeof g.name === "string"));
  }

  getGroup(groupIdOrName: string): BotGroup | undefined {
    const key = groupIdOrName.trim();
    const groups = this.listGroups();
    return groups.find((g) => g.id === key)
      ?? groups.find((g) => g.name.toLowerCase() === key.toLowerCase());
  }

  private emitWork(work: BotWorkRecord | undefined): void {
    if (!work || !this.deps.onWorkChanged) return;
    this.deps.onWorkChanged({ botId: work.botId, work });
    if (work.callerBotId && work.callerBotId !== work.botId) {
      this.deps.onWorkChanged({ botId: work.callerBotId, work });
    }
  }

  /**
   * Cascade-stop a #W work and all descendant child works, aborting their live
   * worker sessions and closing any attached browser instances cleanly.
   */
  stopWorkTree(workIdOrRef: string, reason = "Stopped by operator", byName = "Operator"): BotWorkRecord[] {
    const cancelled = this.coord.cancelWorkTree(workIdOrRef, reason, byName);
    for (const work of cancelled) {
      const ctrl = this.activeWorkAborts.get(work.workId);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
        this.activeWorkAborts.delete(work.workId);
      }
      if (work.workerSessionId) {
        this.deps.engine.abort(work.workerSessionId);
        closeBrowsers(work.workerSessionId);
      }
      this.emitWork(work);
    }
    return cancelled;
  }

  /**
   * Resume a paused AskBack #W work asynchronously in the background and report
   * its verified result back through `onAsyncWorkSettled`.
   */
  resumeWaitingWorkAsync(workIdOrRef: string, answer: string): BotWorkRecord | { error: string } {
    const updated = this.coord.answerWork(workIdOrRef, answer.trim());
    if (!updated) return { error: `Work "${workIdOrRef}" is not waiting for an answer.` };
    const target = this.deps.botStore.getBot(updated.botId);
    if (!target) {
      const failed = this.coord.settleWork(updated.workId, "failed", { error: "Target bot no longer exists." });
      this.emitWork(failed);
      return { error: "Target bot no longer exists." };
    }
    const callerBot = (updated.callerBotId ? this.deps.botStore.getBot(updated.callerBotId) : undefined) ?? target;
    const workspace = target.cwd && existsSync(target.cwd) ? target.cwd : this.deps.defaultCwd();
    const targetMain = this.deps.botConversation(target, workspace);
    const conns = this.deps.botConnectors.grantedForBot(target.id);
    const resumeEffort = target.effort && target.effort !== "ultracode" ? target.effort : "standard";
    const workerSess = this.deps.storage.createSession({
      cwd: workspace,
      title: `work #${updated.workRef} resume: ${target.name}`,
      effort: resumeEffort,
      model: target.model,
      meta: {
        hidden: true,
        botId: target.id,
        parentSessionId: targetMain.id,
        workRef: updated.workRef,
        permissions: targetMain.meta?.permissions ?? "auto",
        ...(target.providerId ? { providerId: target.providerId } : {}),
      },
    });
    this.coord.attachWorkerSession(updated.workId, workerSess.id);
    this.activeWorkIdsBySession.set(workerSess.id, updated.workId);
    const detachedAbort = new AbortController();
    this.activeWorkAborts.set(updated.workId, detachedAbort);
    this.emitWork(this.coord.getWork(updated.workId));

    const startedAt = Date.now();
    void (async () => {
      try {
        const prompt = `[Work #${updated.workRef} answered by operator]\nOriginal goal: ${updated.goal}\nAnswer: ${answer.trim()}\nContinue and complete #${updated.workRef}.`;
        const resumeCtx = this.splitContextForBot(target, answer);
        const turnResolver = this.deps.resolveBotTurnProvider?.(target, workerSess, answer);
        const outcome = await this.deps.engine.run(workerSess.id, prompt, {
          provider: this.deps.sessionProvider(targetMain),
          ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
          effort: resumeEffort,
          systemContext: resumeCtx.systemContext,
          turnContext: resumeCtx.turnContext,
          allowedTools: effectiveBotTools(target, conns).filter((t) => t !== "SpawnBackgroundWork" && t !== "CreateBot"),
          eagerTools: eagerBotTools(target, conns, { mode: "chat" }).filter((t) => t !== "SpawnBackgroundWork" && t !== "CreateBot"),
          hiddenPrompt: true,
          suppressSuggestions: true,
          finalizeOnBudget: true,
          signal: detachedAbort.signal,
        });
        const reply = extractAssistantReplyText(this.deps.storage.listRecentMessages(workerSess.id, 20, { includeHidden: true }));
        const toolCount = this.deps.storage.listToolCalls(workerSess.id).length;
        const durationMs = Math.max(1, Date.now() - startedAt);
        const latest = this.coord.getWork(updated.workId);
        if (latest?.status === "waiting" && latest.question) {
          this.emitWork(latest);
          await this.deps.onAsyncWorkSettled?.({ callerBot, targetBot: target, work: latest, question: latest.question }).catch(() => undefined);
          return;
        }
        if (outcome.reason === "done" && reply) {
          const settled = this.coord.settleWork(updated.workId, "done", { summary: reply.slice(0, 4000), durationMs, toolCount });
          this.emitWork(settled);
          if (settled) {
            await this.deps.onAsyncWorkSettled?.({ callerBot, targetBot: target, work: settled, reply }).catch(() => undefined);
          }
          return;
        }
        const err = outcome.error ?? outcome.reason;
        const settled = this.coord.settleWork(updated.workId, outcome.reason === "aborted" ? "stopped" : "failed", { error: err, durationMs, toolCount });
        this.emitWork(settled);
        if (settled && settled.status !== "stopped") {
          await this.deps.onAsyncWorkSettled?.({ callerBot, targetBot: target, work: settled, error: err }).catch(() => undefined);
        }
      } catch {
        const settled = this.coord.settleWork(updated.workId, "failed", { error: "Worker interrupted on resume." });
        this.emitWork(settled);
        if (settled) {
          await this.deps.onAsyncWorkSettled?.({ callerBot, targetBot: target, work: settled, error: "Worker interrupted on resume." }).catch(() => undefined);
        }
      } finally {
        this.activeWorkIdsBySession.delete(workerSess.id);
        this.activeWorkAborts.delete(updated.workId);
        closeBrowsers(workerSess.id);
      }
    })();

    return this.coord.getWork(updated.workId) ?? updated;
  }

  private postWorkerActivity(targetMain: Session, target: BotProfile, text: string, meta: Record<string, unknown>): void {
    const msg: ChatMessage = {
      id: id("msg"),
      sessionId: targetMain.id,
      role: "assistant",
      createdAt: now(),
      parts: [{ type: "text", text }],
      meta: { botId: target.id, ...meta },
    };
    this.deps.storage.appendMessage(msg);
    this.deps.broadcast({ type: "message.start", sessionId: targetMain.id, message: msg });
    this.deps.broadcast({ type: "message.end", sessionId: targetMain.id, message: msg });
    this.deps.markFinished(targetMain.id, "watch_update");
  }

  private saveGroups(groups: BotGroup[]): void {
    this.deps.storage.setKV(BOT_GROUPS_KV_KEY, groups);
  }

  ensureStarterGroup(): void {
    if (this.deps.storage.getKV<boolean>(BOT_GROUPS_SEEDED_KEY, false)) return;
    if (this.listGroups().length > 0) {
      this.deps.storage.setKV(BOT_GROUPS_SEEDED_KEY, true);
      return;
    }
    const bots = this.deps.botStore.listBots().filter((b) => !b.isolated);
    if (bots.length < 2) return;
    const chief = bots.find((b) => b.isChief) ?? bots[0];
    this.createGroup({
      name: "Team Room",
      members: bots.map((b) => b.id),
      adminId: chief.id,
      mode: "admin",
      notice: "Shared workspace group chat. Chief triages open questions, or mention @Name / @all to invite specific bots.",
    });
    this.deps.storage.setKV(BOT_GROUPS_SEEDED_KEY, true);
  }

  /** Create or promote a Chief Bot (DS-Bot team manager) on operator request without disturbing existing bots. */
  ensureChief(): BotProfile {
    const existing = this.deps.botStore.listBots();
    const existingChief = existing.find((b) => b.isChief);
    if (existingChief) return existingChief;

    const byName = existing.find((b) => b.name.toLowerCase() === "chief");
    if (byName) {
      const promoted = patchBotProfile(this.deps.botStore, byName.id, {
        isChief: true,
        capabilities: [...new Set([...(byName.capabilities ?? []), "web", "files", "delegate"])],
      });
      if (!("error" in promoted)) {
        this.deps.syncBotSession(promoted);
        return promoted;
      }
    }

    const created = createBotProfile(this.deps.botStore, {
      name: "Chief",
      role: "team-lead",
      isChief: true,
      effort: "high",
      capabilities: ["web", "files", "delegate"],
      notes: [
        "Team Coordinator. Coordinates multi-step goals across specialist bots using DelegateWork, NoteBot, and PostToGroup.",
        "Creates specialist bots or topic groups when recurring responsibilities emerge, and curates durable facts into team/bot memory.",
      ].join("\n"),
    });
    if ("error" in created) {
      throw new Error(created.error);
    }
    const teamRoom = this.getGroup("Team Room");
    if (teamRoom && !teamRoom.members.includes(created.id)) {
      this.patchGroup(teamRoom.id, { addMembers: [created.id], adminId: created.id });
    }
    return created;
  }

  /**
   * Ensure ONE dedicated personal Dot orchestrator (`isDot: true`) exists,
   * completely separate from project-level `isChief` bots (like Meridian, Vesper, etc.).
   */
  ensureDot(): BotProfile {
    const existing = this.deps.botStore.listBots();
    const binding = this.deps.defaultModelBinding?.() ?? null;
    const existingDot = existing.find((b) => b.isDot);
    if (existingDot) {
      const needsModel = !existingDot.providerId && !existingDot.model && Boolean(binding?.providerId && binding?.model);
      const hasStaleError = Boolean(existingDot.proactive?.lastError || existingDot.proactive?.lastOutcome === "error");
      if (needsModel || hasStaleError) {
        const nextProactive = existingDot.proactive
          ? {
              enabled: existingDot.proactive.enabled,
              intervalMinutes: existingDot.proactive.intervalMinutes,
              ...(existingDot.proactive.focus ? { focus: existingDot.proactive.focus } : {}),
              ...(existingDot.proactive.onboardingDoneAt ? { onboardingDoneAt: existingDot.proactive.onboardingDoneAt } : {}),
            }
          : undefined;
        const next: BotProfile = {
          ...existingDot,
          ...(needsModel ? {
            providerId: binding!.providerId,
            model: binding!.model,
            routing: { mode: "single" as const },
          } : {}),
          ...(hasStaleError && nextProactive ? { proactive: nextProactive } : {}),
          updatedAt: now(),
        };
        this.deps.botStore.saveBot(next);
        this.deps.syncBotSession(next);
        return next;
      }
      return existingDot;
    }

    const created = createBotProfile(this.deps.botStore, {
      name: "Dot",
      role: "dot",
      isDot: true,
      isChief: true,
      effort: "high",
      ...(binding?.providerId ? { providerId: binding.providerId } : {}),
      ...(binding?.model ? { model: binding.model, routing: { mode: "single" as const } } : {}),
      capabilities: ["web", "browser", "files", "terminal", "delegate"],
      approvalPolicy: "auto",
      appearance: { hue: 158, shape: "orb", gaze: "center" },
      proactive: { enabled: true, intervalMinutes: 180 },
      notes: [
        "Личный оркестратор пользователя в формате спокойного Telegram-чата.",
        "Отвечай коротко и по делу: только суть, вывод или готовый результат — без команд, логов и внутреннего мусора.",
        "Тяжёлую работу делегируй фоновым ботам или ephemeral #W воркерам, сам следи за экономией API-лимитов и прикладывай скриншоты, когда нужен визуальный результат.",
      ].join("\n"),
    });
    if ("error" in created) {
      throw new Error(created.error);
    }
    this.deps.syncBotSession(created);
    return created;
  }

  groupSession(group: BotGroup): Session {
    const existing = group.sessionId ? this.deps.storage.getSession(group.sessionId) : null;
    if (existing && !existing.meta?.archived) return existing;
    const workspace = group.cwd && existsSync(group.cwd) ? group.cwd : this.deps.defaultCwd();
    const session = this.deps.storage.createSession({
      cwd: workspace,
      title: `group: ${group.name}`,
      meta: { kind: "bot-group", groupId: group.id, groupName: group.name, permissions: "auto" },
    });
    const next = this.listGroups().map((g) => (g.id === group.id ? { ...g, sessionId: session.id, updatedAt: now() } : g));
    this.saveGroups(next);
    this.deps.broadcast({ type: "session.updated", session });
    return session;
  }

  createGroup(input: {
    name?: string;
    members: string[];
    adminId?: string;
    notice?: string;
    mode?: RoomReplyMode;
    cwd?: string;
  }): BotGroup | { error: string } {
    const bots = this.deps.botStore.listBots();
    const resolvedIds = [...new Set(
      input.members
        .map((ref) => bots.find((b) => b.id === ref || b.name.toLowerCase() === ref.trim().toLowerCase()))
        .filter((b): b is BotProfile => Boolean(b && !b.isolated))
        .map((b) => b.id),
    )];
    if (resolvedIds.length === 0) return { error: "Select at least one non-private bot for the group." };

    const dir = resolveOptionalDir(input.cwd);
    if ("error" in dir) return { error: dir.error };

    let adminId: string | undefined;
    if (input.adminId?.trim()) {
      const admin = bots.find((b) => b.id === input.adminId || b.name.toLowerCase() === input.adminId!.trim().toLowerCase());
      if (admin && resolvedIds.includes(admin.id)) adminId = admin.id;
    } else {
      adminId = resolvedIds.find((bid) => bots.find((b) => b.id === bid)?.isChief) ?? resolvedIds[0];
    }

    const memberNames = resolvedIds.map((bid) => bots.find((b) => b.id === bid)?.name).filter(Boolean);
    const name = input.name?.trim().slice(0, 80) || memberNames.slice(0, 3).join(", ") || "Team Group";
    const group: BotGroup = {
      id: id("grp"),
      name,
      ...(input.notice?.trim() ? { notice: input.notice.trim().slice(0, 2000) } : {}),
      mode: input.mode === "everyone" ? "everyone" : "admin",
      members: resolvedIds,
      ...(adminId ? { adminId } : {}),
      ...(dir.cwd ? { cwd: dir.cwd } : {}),
      todos: [],
      createdAt: now(),
      updatedAt: now(),
    };
    this.saveGroups([...this.listGroups(), group]);
    this.groupSession(group);
    return this.getGroup(group.id)!;
  }

  patchGroup(groupId: string, patch: {
    name?: string;
    notice?: string | null;
    mode?: RoomReplyMode;
    members?: string[];
    addMembers?: string[];
    removeMembers?: string[];
    adminId?: string | null;
    cwd?: string | null;
  }): BotGroup | { error: string } {
    const groups = this.listGroups();
    const idx = groups.findIndex((g) => g.id === groupId || g.name.toLowerCase() === groupId.trim().toLowerCase());
    if (idx === -1) return { error: "Group not found." };
    const cur = { ...groups[idx] };
    const bots = this.deps.botStore.listBots();
    const resolveMember = (ref: string) =>
      bots.find((b) => !b.isolated && (b.id === ref || b.name.toLowerCase() === ref.trim().toLowerCase()))?.id;

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim().slice(0, 80);
      if (!trimmed) return { error: "Group name cannot be empty." };
      cur.name = trimmed;
    }
    if (patch.notice !== undefined) {
      cur.notice = patch.notice?.trim() ? patch.notice.trim().slice(0, 2000) : undefined;
    }
    if (patch.mode === "admin" || patch.mode === "everyone") cur.mode = patch.mode;
    if (patch.members) {
      const nextMembers = [...new Set(patch.members.map(resolveMember).filter((x): x is string => Boolean(x)))];
      if (!nextMembers.length) return { error: "Group must keep at least one member." };
      cur.members = nextMembers;
    }
    if (patch.addMembers?.length) {
      const added = patch.addMembers.map(resolveMember).filter((x): x is string => Boolean(x));
      cur.members = [...new Set([...cur.members, ...added])];
    }
    if (patch.removeMembers?.length) {
      const drop = new Set(patch.removeMembers.map(resolveMember).filter((x): x is string => Boolean(x)));
      const remaining = cur.members.filter((m) => !drop.has(m));
      if (!remaining.length) return { error: "Group must keep at least one member." };
      cur.members = remaining;
    }
    if (patch.adminId !== undefined) {
      if (patch.adminId === null || patch.adminId === "") cur.adminId = undefined;
      else {
        const aid = resolveMember(patch.adminId);
        if (!aid || !cur.members.includes(aid)) return { error: "Group admin must be a member of the group." };
        cur.adminId = aid;
      }
    }
    if (cur.adminId && !cur.members.includes(cur.adminId)) {
      cur.adminId = cur.members[0];
    }
    if (patch.cwd !== undefined) {
      if (patch.cwd === null || patch.cwd.trim() === "") cur.cwd = undefined;
      else {
        const dir = resolveOptionalDir(patch.cwd);
        if ("error" in dir) return { error: dir.error };
        cur.cwd = dir.cwd || undefined;
      }
    }
    cur.updatedAt = now();
    groups[idx] = cur;
    this.saveGroups(groups);
    if (cur.sessionId) {
      const sess = this.deps.storage.getSession(cur.sessionId);
      if (sess) {
        const updated = this.deps.storage.updateSession(sess.id, {
          title: `group: ${cur.name}`,
          ...(cur.cwd && existsSync(cur.cwd) ? { cwd: cur.cwd } : {}),
          meta: { ...sess.meta, groupName: cur.name },
        });
        if (updated) this.deps.broadcast({ type: "session.updated", session: updated });
      }
    }
    return cur;
  }

  deleteGroup(groupId: string): boolean {
    const groups = this.listGroups();
    const target = groups.find((g) => g.id === groupId || g.name.toLowerCase() === groupId.trim().toLowerCase());
    if (!target) return false;
    this.stopGroupRun(target.id);
    if (target.sessionId) {
      this.deps.storage.updateSession(target.sessionId, { meta: { archived: true } });
    }
    this.saveGroups(groups.filter((g) => g.id !== target.id));
    return true;
  }

  onBotDeleted(botId: string): void {
    this.coord.cancelBotWorks(botId, "Bot was deleted.", "System");
    const groups = this.listGroups().map((g) => {
      if (!g.members.includes(botId)) return g;
      const members = g.members.filter((m) => m !== botId);
      return {
        ...g,
        members,
        adminId: g.adminId === botId ? members[0] : g.adminId,
        updatedAt: now(),
      };
    });
    this.saveGroups(groups);
  }

  groupWorkingBots(groupId: string): string[] {
    return [...(this.activeGroupRuns.get(groupId)?.workingBotIds ?? [])];
  }

  stopGroupRun(groupId: string): boolean {
    const run = this.activeGroupRuns.get(groupId);
    if (!run) return false;
    try { run.abort.abort(); } catch { /* ignore */ }
    return true;
  }

  groupTodosSummary(group: BotGroup): string {
    if (!group.todos.length) return "(empty)";
    return group.todos
      .map((t) => `- [${t.done ? "x" : " "}] ${t.text} (id: ${t.id.slice(0, 8)})`)
      .join("\n");
  }

  private mutateGroupTodo(
    group: BotGroup,
    input: { action: "list" | "add" | "check" | "remove" | "clear"; text?: string; id?: string; done?: boolean },
  ): ToolResult {
    const groups = this.listGroups();
    const idx = groups.findIndex((g) => g.id === group.id);
    if (idx === -1) return { content: "Group not found.", isError: true };
    const cur = { ...groups[idx], todos: [...groups[idx].todos] };

    if (input.action === "list") {
      return { content: cur.todos.length ? `Group todos for "${cur.name}":\n${this.groupTodosSummary(cur)}` : `Shared checklist of "${cur.name}" is empty.` };
    }
    if (input.action === "add") {
      const text = input.text?.trim().slice(0, 500);
      if (!text) return { content: "Provide `text` for the todo item.", isError: true };
      if (cur.todos.length >= 100) return { content: "Shared checklist holds at most 100 items; clear completed ones first.", isError: true };
      const todo: BotGroupTodo = { id: id("todo"), text, done: false, createdAt: now() };
      cur.todos.push(todo);
      cur.updatedAt = now();
      groups[idx] = cur;
      this.saveGroups(groups);
      return { content: `Added todo ${todo.id.slice(0, 8)}: ${text}` };
    }
    if (input.action === "clear") {
      const before = cur.todos.length;
      cur.todos = cur.todos.filter((t) => !t.done);
      cur.updatedAt = now();
      groups[idx] = cur;
      this.saveGroups(groups);
      return { content: `Cleared ${before - cur.todos.length} completed todo item(s).` };
    }
    const targetRef = input.id?.trim() ?? "";
    const todoIdx = cur.todos.findIndex((t) => t.id === targetRef || t.id.startsWith(targetRef));
    if (todoIdx === -1) return { content: `Todo "${targetRef}" not found in "${cur.name}".`, isError: true };
    if (input.action === "check") {
      cur.todos[todoIdx] = { ...cur.todos[todoIdx], done: input.done !== false };
      cur.updatedAt = now();
      groups[idx] = cur;
      this.saveGroups(groups);
      return { content: `Marked "${cur.todos[todoIdx].text}" as ${cur.todos[todoIdx].done ? "done" : "open"}.` };
    }
    const [removed] = cur.todos.splice(todoIdx, 1);
    cur.updatedAt = now();
    groups[idx] = cur;
    this.saveGroups(groups);
    return { content: `Removed todo: ${removed.text}` };
  }

  /** Public helper for REST todo mutations from the Desktop Group Inspector. */
  updateGroupTodos(
    groupId: string,
    input: { action: "list" | "add" | "check" | "remove" | "clear"; text?: string; id?: string; done?: boolean },
  ): { group: BotGroup; result: ToolResult } | { error: string } {
    const group = this.getGroup(groupId);
    if (!group) return { error: "Group not found." };
    const result = this.mutateGroupTodo(group, input);
    if (result.isError) return { error: result.content };
    return { group: this.getGroup(group.id) ?? group, result };
  }

  /* ---------------------------------------------------------------- */
  /* Prompt helpers + Group Chat relay                                 */
  /* ---------------------------------------------------------------- */

  /** Split bot prompt context into a prefix-cacheable system block + ephemeral per-turn context. */
  splitContextForBot(
    bot: BotProfile,
    query?: string,
    group?: BotGroup,
    backgroundMission = false,
  ): { systemContext: string; turnContext?: string } {
    const allBots = this.deps.botStore.listBots();
    const conns = this.deps.botConnectors.grantedForBot(bot.id);
    const memorySection = this.memory.renderStableForPrompt({
      botId: bot.id,
      groupId: group?.id,
      isolated: bot.isolated,
    });
    const recalledMemory = this.memory.renderRecallForPrompt({
      botId: bot.id,
      groupId: group?.id,
      query,
    });
    const inboxNotes = backgroundMission ? [] : this.coord.consumeUnreadNotes(bot.id);
    const memberNames = group
      ? group.members.map((mid) => allBots.find((b) => b.id === mid)?.name).filter((x): x is string => Boolean(x))
      : [];
    const systemContext = botSystemContext(bot, allBots, conns, {
      memorySection,
      ...(group
        ? {
            groupContext: {
              name: group.name,
              notice: group.notice,
              mode: group.mode,
              members: memberNames,
              todosSummary: group.todos.length ? this.groupTodosSummary(group) : undefined,
            },
          }
        : {}),
    });
    const turnContext = botTurnContext({ recalledMemory, inboxNotes });
    return { systemContext, ...(turnContext ? { turnContext } : {}) };
  }

  systemContextForBot(
    bot: BotProfile,
    query?: string,
    group?: BotGroup,
  ): string {
    const split = this.splitContextForBot(bot, query, group);
    return split.turnContext ? `${split.systemContext}\n\n${split.turnContext}` : split.systemContext;
  }

  private recentGroupTranscript(groupSessionId: string, limit = 14): string {
    const messages = this.deps.storage.listRecentMessages(groupSessionId, limit);
    return messages.map((m) => {
      const speaker = typeof m.meta?.botName === "string"
        ? String(m.meta.botName)
        : m.role === "user" ? "User" : "Assistant";
      const text = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n").trim();
      return `${speaker}: ${text.slice(0, 1800)}`;
    }).join("\n\n");
  }

  async runGroupTurn(
    groupId: string,
    messageText: string,
    opts: { attachments?: Attachment[]; fromBotName?: string; externalSignal?: AbortSignal; appendUserMessage?: boolean } = {},
  ): Promise<{ group: BotGroup; replies: Array<{ botId: string; botName: string; text: string }> }> {
    const group = this.getGroup(groupId);
    if (!group) throw new Error("Group not found.");
    const groupSession = this.groupSession(group);
    const allBots = this.deps.botStore.listBots();
    const memberBots = group.members
      .map((mid) => allBots.find((b) => b.id === mid && !b.isolated))
      .filter((b): b is BotProfile => Boolean(b));
    if (!memberBots.length) throw new Error("This group has no active non-isolated bots.");

    if (opts.appendUserMessage !== false) {
      const userMsg: ChatMessage = {
        id: id("msg"),
        sessionId: groupSession.id,
        role: "user",
        createdAt: now(),
        parts: [
          { type: "text", text: messageText },
          ...(opts.attachments ?? []).map((attachment) => ({ type: "attachment" as const, attachment })),
        ],
        meta: {
          kind: "user",
          groupId: group.id,
          ...(opts.fromBotName ? { fromBotName: opts.fromBotName } : {}),
        },
      };
      this.deps.storage.appendMessage(userMsg);
      this.deps.broadcast({ type: "message.start", sessionId: groupSession.id, message: userMsg });
      this.deps.broadcast({ type: "message.end", sessionId: groupSession.id, message: userMsg });
    }

    const spans = mentionSpans(messageText, memberBots);
    const mentionedAll = spans.some((s) => s.all);
    const mentionedBots = [...new Map(spans.filter((s) => s.bot).map((s) => [s.bot!.id, s.bot as BotProfile])).values()];
    const invite = resolveUserInvite({
      members: memberBots,
      adminId: group.adminId,
      mode: group.mode,
      mentions: { all: mentionedAll, found: mentionedBots },
    });

    const targets = invite.to
      .map((tid) => memberBots.find((b) => b.id === tid))
      .filter((b): b is BotProfile => Boolean(b));
    const ctrl = new AbortController();
    const abort = opts.externalSignal ? AbortSignal.any([opts.externalSignal, ctrl.signal]) : ctrl.signal;
    const runState = { abort: ctrl, workingBotIds: new Set<string>(targets.map((t) => t.id)) };
    this.activeGroupRuns.set(group.id, runState);

    this.deps.broadcast({ type: "turn.start", sessionId: groupSession.id, turn: 1 });
    this.deps.broadcast({
      type: "run.progress",
      sessionId: groupSession.id,
      progress: {
        phase: "thinking",
        since: now(),
        startedAt: now(),
        detail: `${targets.map((t) => t.name).join(", ")} responding`,
      },
    });

    const replies: Array<{ botId: string; botName: string; text: string }> = [];
    const turnId = id("gturn");
    try {
      const executeMemberTurn = async (bot: BotProfile) => {
        if (abort.aborted) return null;
        const startedAt = Date.now();
        const transcript = this.recentGroupTranscript(groupSession.id, 14);
        const workspace = group.cwd && existsSync(group.cwd)
          ? group.cwd
          : bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
        const botSession = this.deps.botConversation(bot, workspace);
        const resolvedEffort = bot.effort && bot.effort !== "ultracode" ? bot.effort : "standard";
        const worker = this.deps.storage.createSession({
          cwd: workspace,
          title: `group-turn: ${bot.name} in ${group.name}`,
          effort: resolvedEffort,
          model: bot.model,
          meta: {
            hidden: true,
            botId: bot.id,
            groupId: group.id,
            parentSessionId: groupSession.id,
            permissions: botSession.meta?.permissions ?? "auto",
            ...(bot.providerId ? { providerId: bot.providerId } : {}),
          },
        });
        const prompt = [
          `[Group Chat "${group.name}"] New message${opts.fromBotName ? ` from @${opts.fromBotName}` : " from the user"}.`,
          transcript ? `Recent group messages:\n\n${transcript}` : `Latest message:\n${messageText}`,
          "Respond cleanly to the group as yourself (short conversational turns; mention @Teammate or use DelegateWork only when needed, or reply `[PASS]` if nothing needs your contribution).",
        ].join("\n\n");
        const conns = this.deps.botConnectors.grantedForBot(bot.id);
        const botCtx = this.splitContextForBot(bot, messageText, group);
        const turnResolver = this.deps.resolveBotTurnProvider?.(bot, worker, messageText);
        const outcome = await this.deps.engine.run(worker.id, prompt, {
          provider: this.deps.sessionProvider(botSession),
          ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
          effort: resolvedEffort,
          systemContext: botCtx.systemContext,
          turnContext: botCtx.turnContext,
          allowedTools: effectiveBotTools(bot, conns, { includeRead: Boolean(opts.attachments?.length) }),
          eagerTools: eagerBotTools(bot, conns, { mode: "chat", inGroup: true, includeRead: Boolean(opts.attachments?.length) }),
          attachments: opts.attachments,
          hiddenPrompt: true,
          suppressSuggestions: true,
          finalizeOnBudget: true,
          signal: abort,
        });
        const text = extractAssistantReplyText(this.deps.storage.listRecentMessages(worker.id, 20, { includeHidden: true }));
        const toolCalls = this.deps.storage.listToolCalls(worker.id);
        const usage = this.deps.storage.sessionUsage(worker.id);
        const durationMs = Math.max(1, Date.now() - startedAt);
        runState.workingBotIds.delete(bot.id);
        const remainingNames = [...runState.workingBotIds]
          .map((bid) => memberBots.find((b) => b.id === bid)?.name)
          .filter(Boolean);
        this.deps.broadcast({
          type: "run.progress",
          sessionId: groupSession.id,
          progress: {
            phase: "thinking",
            since: now(),
            startedAt,
            detail: remainingNames.length > 0
              ? `${remainingNames.join(", ")} responding (${bot.name} finished)`
              : `${bot.name} finished`,
          },
        });
        const toolsDigest = toolCalls.slice(-24).map((tc) => ({
          id: tc.id,
          name: tc.name,
          input: tc.input,
          status: tc.status,
          isError: tc.status === "error" || tc.status === "denied",
          durationMs: tc.endedAt && tc.startedAt ? Math.max(0, tc.endedAt - tc.startedAt) : undefined,
        }));
        const skipped = !text || /^\[PASS\]$/i.test(text.trim());
        const failed = skipped && outcome.reason === "error";
        return {
          bot,
          text,
          status: failed ? ("error" as const) : skipped ? ("skipped" as const) : ("replied" as const),
          workerSessionId: worker.id,
          durationMs,
          toolCount: toolCalls.length,
          tools: toolsDigest,
          usage,
          ...(failed && outcome.error ? { error: outcome.error } : {}),
        };
      };

      const appendMemberOutcome = (out: NonNullable<Awaited<ReturnType<typeof executeMemberTurn>>>) => {
        if (out.status === "replied") {
          replies.push({ botId: out.bot.id, botName: out.bot.name, text: out.text });
        }
        const msg: ChatMessage = {
          id: id("msg"),
          sessionId: groupSession.id,
          role: "assistant",
          createdAt: now(),
          parts: [{ type: "text", text: out.status === "replied" ? out.text : (out.error || "[PASS]") }],
          meta: {
            kind: out.status === "replied" ? "group-bot" : "group-skip",
            turnId,
            groupId: group.id,
            botId: out.bot.id,
            botName: out.bot.name,
            botRole: out.bot.role,
            appearance: out.bot.appearance,
            workerSessionId: out.workerSessionId,
            durationMs: out.durationMs,
            toolCount: out.toolCount,
            tools: out.tools,
            usage: out.usage,
            status: out.status,
          },
        };
        this.deps.storage.appendMessage(msg);
        this.deps.broadcast({ type: "message.start", sessionId: groupSession.id, message: msg });
        this.deps.broadcast({ type: "message.end", sessionId: groupSession.id, message: msg });
      };

      if (invite.ordered && targets.length > 1) {
        for (const bot of targets) {
          const out = await executeMemberTurn(bot);
          if (out) appendMemberOutcome(out);
        }
      } else {
        const results = await Promise.all(targets.map((bot) => executeMemberTurn(bot)));
        for (const out of results) {
          if (out) appendMemberOutcome(out);
        }
      }

      this.deps.broadcast({ type: "turn.end", sessionId: groupSession.id, turn: 1, reason: abort.aborted ? "aborted" : "done" });
      this.deps.markFinished(groupSession.id, abort.aborted ? "aborted" : "done");
      return { group, replies };
    } finally {
      this.activeGroupRuns.delete(group.id);
    }
  }

  /* ---------------------------------------------------------------- */
  /* DS-Bot ToolContext factory (Chief, Delegation, Groups, Memory)    */
  /* ---------------------------------------------------------------- */

  toolRuntimeForSession(session: Session, signal?: AbortSignal): BotToolRuntime | undefined {
    const botId = typeof session.meta?.botId === "string" ? session.meta.botId : undefined;
    const listBotsAndGroups = () => {
      const bots = this.deps.botStore.listBots();
      const groups = this.listGroups();
      const activeWorks = this.coord.listWorks({ activeOnly: true, limit: 50 });
      const lines: string[] = ["### Bots"];
      for (const b of bots) {
        const botSess = b.sessionId ? this.deps.storage.getSession(b.sessionId) : null;
        const busy = botSess ? this.deps.sessionRunning(botSess.id) : false;
        const open = activeWorks.filter((w) => w.botId === b.id).map((w) => `#${w.workRef}`);
        const sessions = this.deps.importedSessionsForBot?.(b.id) ?? [];
        lines.push(
          `- **${b.name}** (${b.role}${b.isChief ? ", Chief" : ""}${b.isolated ? ", private" : ""}) · ${busy ? "working" : "idle"} · model: ${b.model || "default"}${b.cwd ? ` · cwd: ${b.cwd}` : ""}${sessions.length ? ` · previous imports: ${sessions.map((s) => s.site).join(", ")}` : ""}${open.length ? ` · open works: ${open.join(", ")}` : ""}`,
        );
      }
      if (groups.length) {
        lines.push("", "### Group Chats");
        for (const g of groups) {
          const members = g.members.map((mid) => bots.find((b) => b.id === mid)?.name ?? mid).join(", ");
          const adminName = bots.find((b) => b.id === g.adminId)?.name ?? "none";
          lines.push(`- **${g.name}** (id: ${g.id}, mode: ${g.mode}, admin: ${adminName}) · members: [${members}]${g.todos.length ? ` · todos: ${g.todos.filter((t) => !t.done).length} open` : ""}`);
        }
      } else {
        lines.push("", "### Group Chats", "(none created yet — Chief can call CreateGroup)");
      }
      return lines.join("\n");
    };

    const listBotModels = () => {
      const providers = this.deps.listProvidersPublic().filter((p) => p.enabled);
      if (!providers.length) return "No enabled model providers configured in Settings.";
      return providers.map((p) => `- ${p.label} (providerId: ${p.id}): default=${p.model}${p.models?.length ? ` · models=[${p.models.join(", ")}]` : ""}`).join("\n");
    };

    const configureBotRouting = async (
      callerBot: BotProfile | null,
      input: {
        scope?: "bot" | "global";
        bot?: string;
        mode?: string;
        mechanical_model?: string;
        creative_model?: string;
        orchestrator_model?: string;
        effort?: "auto" | "standard" | "high" | "xhigh";
      },
    ): Promise<ToolResult> => {
      const catalog: ProviderCatalogEntry[] = this.deps.listProviderCatalog
        ? this.deps.listProviderCatalog()
        : this.deps.listProvidersPublic()
            .filter((p) => p.enabled)
            .map((p) => ({
              providerId: p.id,
              providerName: p.label,
              models: p.models?.length ? p.models : p.model ? [p.model] : [],
            }));

      const rawMode = input.mode?.trim().toLowerCase();
      const normalizedMode = rawMode === "auto" ? "balanced" : rawMode;
      if (normalizedMode && !(BOT_ROUTING_MODES as readonly string[]).includes(normalizedMode)) {
        return {
          content: `Invalid routing mode "${input.mode}". Choose one of: single, economy, balanced, quality, custom.`,
          isError: true,
        };
      }

      const resolveQuery = (label: string, query?: string) => {
        if (!query?.trim()) return { ok: true as const, binding: undefined };
        const matched = fuzzyMatchModel(query, catalog);
        if (!matched) {
          return {
            ok: false as const,
            error: `Could not match "${query}" for ${label} among enabled models.\n\nAvailable:\n${listBotModels()}`,
          };
        }
        return { ok: true as const, binding: matched };
      };

      const mech = resolveQuery("mechanical", input.mechanical_model);
      if (!mech.ok) return { content: mech.error, isError: true };
      const creative = resolveQuery("creative", input.creative_model);
      if (!creative.ok) return { content: creative.error, isError: true };
      const orch = resolveQuery("orchestrator", input.orchestrator_model);
      if (!orch.ok) return { content: orch.error, isError: true };

      const formatSummary = (cfg: BotRoutingConfig) => [
        `mode=${cfg.mode}`,
        cfg.mechanical ? `mechanical=${cfg.mechanical.model}` : undefined,
        cfg.creative ? `creative=${cfg.creative.model}` : undefined,
        cfg.orchestrator ? `orchestrator=${cfg.orchestrator.model}` : undefined,
      ].filter(Boolean).join(", ");

      if (input.scope === "global") {
        if (callerBot && !callerBot.isChief) {
          return { content: "Only Chief or Chorux can change global multi-model routing for all bots.", isError: true };
        }
        if (!this.deps.setGlobalBotRouting) {
          return { content: "Global bot routing configuration is unavailable.", isError: true };
        }
        const current = this.deps.getGlobalBotRouting?.() ?? { mode: "balanced" as const };
        const nextMode: BotRoutingMode = (normalizedMode as BotRoutingMode | undefined)
          ?? ((mech.binding || creative.binding || orch.binding) && current.mode === "single" ? "custom" : current.mode);
        const saved = this.deps.setGlobalBotRouting({
          mode: nextMode,
          ...(mech.binding ?? current.mechanical ? { mechanical: mech.binding ?? current.mechanical } : {}),
          ...(creative.binding ?? current.creative ? { creative: creative.binding ?? current.creative } : {}),
          ...(orch.binding ?? current.orchestrator ? { orchestrator: orch.binding ?? current.orchestrator } : {}),
        });
        return {
          content: `Updated global multi-model routing for all bots (${formatSummary(saved)}).`,
        };
      }

      const target = input.bot?.trim()
        ? this.deps.botStore.listBots().find((b) => b.id === input.bot || b.name.toLowerCase() === input.bot!.trim().toLowerCase())
        : callerBot;
      if (!target) {
        return { content: input.bot ? `No bot named "${input.bot}". Call ListBots first.` : "Specify `bot` or `scope: \"global\"`.", isError: true };
      }
      if (callerBot && target.id !== callerBot.id && !callerBot.isChief) {
        return { content: `Only Chief can edit "${target.name}"'s routing. Omit \`bot\` to configure yourself.`, isError: true };
      }

      const current: BotRoutingConfig = target.routing ?? this.deps.getGlobalBotRouting?.() ?? { mode: "balanced" };
      const hasNewBindings = Boolean(mech.binding || creative.binding || orch.binding);
      const nextMode: BotRoutingMode = (normalizedMode as BotRoutingMode | undefined)
        ?? (hasNewBindings && current.mode === "single" ? "custom" : current.mode);
      const nextRouting = readBotRoutingInput({
        mode: nextMode,
        mechanical: mech.binding ?? current.mechanical,
        creative: creative.binding ?? current.creative,
        orchestrator: orch.binding ?? current.orchestrator,
      });
      if (!nextRouting || "error" in nextRouting) {
        return { content: nextRouting?.error ?? "Invalid routing configuration.", isError: true };
      }
      const updated = patchBotProfile(this.deps.botStore, target.id, {
        routing: nextRouting,
        ...(input.effort ? { effort: input.effort } : {}),
      });
      if ("error" in updated) return { content: `Could not update routing: ${updated.error}`, isError: true };
      this.deps.syncBotSession(updated);
      return {
        content: `Updated routing for ${updated.name} (${formatSummary(nextRouting)}${updated.effort ? `, effort=${updated.effort}` : ""}).`,
      };
    };

    if (!botId) {
      const operatorOnlyErr = { content: "This internal bot-team tool is only available inside Bots sessions.", isError: true };
      return {
        listBotsAndGroups,
        listBotModels,
        getBudgetStatus: () => this.deps.getBudgetStatus?.() ?? "Budget telemetry is unavailable in this runtime.",
        requestIntegration: async (input) => ({
          content: `Requested ${input.kind} access for "${input.target}" (${input.access ?? "read"}): ${input.reason}`,
          metadata: {
            integrationRequest: {
              kind: input.kind,
              target: input.target,
              reason: input.reason,
              access: input.access ?? "read",
              ...(input.url ? { url: input.url } : {}),
            },
          },
        }),
        createBot: async (input) => {
          const bots = this.deps.botStore.listBots();
          if (bots.some((b) => b.name.toLowerCase() === input.name.trim().toLowerCase())) {
            return { content: `A bot named "${input.name}" already exists.`, isError: true };
          }
          const created = createBotProfile(this.deps.botStore, {
            name: input.name,
            role: input.role,
            notes: input.instructions,
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.capabilities?.length ? { capabilities: input.capabilities } : {}),
          });
          if ("error" in created) return { content: `Could not create bot: ${created.error}`, isError: true };
          const sess = this.deps.botConversation(created, created.cwd ?? this.deps.defaultCwd());
          if (input.brief?.trim()) {
            this.coord.appendNote({
              botId: created.id,
              fromBotId: "chorux",
              fromName: "Chorux",
              kind: "note",
              text: `Initial kickoff brief from Chorux: ${input.brief.trim()}`,
            });
          }
          this.deps.broadcast({ type: "session.updated", session: sess });
          let sessionNote = "";
          if (!created.isolated && input.inherit_sessions === true && input.inherit_sessions_from?.trim() && this.deps.copyBrowserSessions) {
            const source = this.deps.botStore.listBots().find(
              (b) => b.id === input.inherit_sessions_from || b.name.toLowerCase() === input.inherit_sessions_from!.trim().toLowerCase(),
            );
            if (source && !source.isolated) {
              const copied = await this.deps.copyBrowserSessions(source.id, created).catch(() => ({ copiedSites: [], cookieCount: 0 }));
              if (copied.cookieCount > 0 || copied.copiedSites.length > 0) {
                sessionNote = ` Inherited browser sessions from ${source.name}: ${copied.copiedSites.join(", ") || "cookies"} (${copied.cookieCount} cookies).`;
              }
            }
          }
          const caps = botCapabilities(created);
          return {
            content: `Created bot "${created.name}" (${created.role}, id: ${created.id}, caps: ${caps.join(", ")}). It is now in Bots.${sessionNote}`,
            metadata: {
              createdBot: {
                id: created.id,
                name: created.name,
                role: created.role,
                appearance: created.appearance ?? botAppearance(created),
                capabilities: caps,
              },
            },
          };
        },
        shareBrowserSession: async (input) => {
          const allBots = this.deps.botStore.listBots();
          const target = allBots.find((b) => b.id === input.to || b.name.toLowerCase() === input.to.trim().toLowerCase());
          if (!target) return { content: `No bot named "${input.to}".`, isError: true };
          if (target.isolated) return { content: `${target.name} is Private/isolated and cannot receive shared browser sessions.`, isError: true };
          const source = input.from?.trim()
            ? allBots.find((b) => b.id === input.from || b.name.toLowerCase() === input.from!.trim().toLowerCase())
            : allBots.find((b) => !b.isolated && (this.deps.importedSessionsForBot?.(b.id)?.length ?? 0) > 0)
              ?? allBots.find((b) => b.isChief && !b.isolated);
          if (!source) return { content: "Specify `from` bot name or id with an active browser session.", isError: true };
          if (source.isolated) return { content: `${source.name} is Private/isolated and cannot share browser sessions.`, isError: true };
          if (source.id === target.id) return { content: `${target.name} already owns its own browser session.`, isError: true };
          if (!this.deps.copyBrowserSessions) return { content: "Browser session sharing is unavailable.", isError: true };
          const res = await this.deps.copyBrowserSessions(source.id, target, input.site);
          if (res.error) return { content: res.error, isError: true };
          if (res.cookieCount === 0 && res.copiedSites.length === 0) {
            return { content: `No signed-in browser cookies found on ${source.name}${input.site ? ` for ${input.site}` : ""}.`, isError: true };
          }
          return {
            content: `Copied browser session (${res.copiedSites.join(", ") || "cookies"}, ${res.cookieCount} cookies) from ${source.name} into ${target.name}'s Live Browser.`,
          };
        },
        updateBot: async (input) => {
          if (!input.bot?.trim()) return { content: "Specify `bot` name when updating a bot from Chorux.", isError: true };
          const target = this.deps.botStore.listBots().find((b) => b.id === input.bot || b.name.toLowerCase() === input.bot!.trim().toLowerCase());
          if (!target) return { content: `No bot named "${input.bot}".`, isError: true };
          const modeNormalized = input.routing_mode === "auto" ? "balanced" : input.routing_mode;
          const updated = patchBotProfile(this.deps.botStore, target.id, {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.instructions !== undefined ? { notes: input.instructions } : {}),
            ...(input.model !== undefined ? { model: input.model || null } : {}),
            ...(input.effort !== undefined ? { effort: input.effort || null } : {}),
            ...(modeNormalized ? { routing: { ...(target.routing ?? {}), mode: modeNormalized as BotRoutingMode } } : {}),
            ...(input.cwd !== undefined ? { cwd: input.cwd || null } : {}),
            ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
          });
          if ("error" in updated) return { content: `Could not update bot: ${updated.error}`, isError: true };
          this.deps.syncBotSession(updated);
          return { content: `Updated bot "${updated.name}" (${updated.role}).` };
        },
        configureBotRouting: async (input) => configureBotRouting(null, input),
        stopBot: async (input) => {
          const target = this.deps.botStore.listBots().find((b) => b.id === input.bot || b.name.toLowerCase() === input.bot.trim().toLowerCase());
          if (!target) return { content: `No bot named "${input.bot}".`, isError: true };
          const reason = input.reason?.trim() || "Stopped from Chorux.";
          this.coord.cancelBotWorks(target.id, reason, "Chorux");
          if (target.sessionId && this.deps.sessionRunning(target.sessionId)) {
            this.deps.engine.abort(target.sessionId);
          }
          return { content: `Stopped ${target.name} cleanly.` };
        },
        delegateWork: async (input) => {
          const target = this.deps.botStore.listBots().find((b) => b.id === input.to || b.name.toLowerCase() === input.to.trim().toLowerCase());
          if (!target) return { content: `No bot named "${input.to}". Call ListBots first.`, isError: true };
          const workspace = target.cwd && existsSync(target.cwd) ? target.cwd : this.deps.defaultCwd();
          const targetMain = this.deps.botConversation(target, workspace);
          const conns = this.deps.botConnectors.grantedForBot(target.id);
          if (this.deps.sessionRunning(targetMain.id)) {
            this.deps.engine.steer(targetMain.id, input.goal);
            return { content: `Steered active run for ${target.name} with the new task.` };
          }
          const userMsg: ChatMessage = {
            id: id("msg"),
            sessionId: targetMain.id,
            role: "user",
            createdAt: now(),
            parts: [{ type: "text", text: input.goal }],
            meta: { kind: "work-handoff", fromBotId: "chorux", fromName: "Chorux" },
          };
          this.deps.storage.appendMessage(userMsg);
          this.deps.broadcast({ type: "message.start", sessionId: targetMain.id, message: userMsg });
          this.deps.broadcast({ type: "message.end", sessionId: targetMain.id, message: userMsg });
          const delegationCtx = this.splitContextForBot(target, input.goal);
          const turnResolver = this.deps.resolveBotTurnProvider?.(target, targetMain, input.goal);
          void this.deps.engine.run(targetMain.id, input.goal, {
            effort: target.effort && target.effort !== "ultracode" ? target.effort : "standard",
            ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
            systemContext: delegationCtx.systemContext,
            turnContext: delegationCtx.turnContext,
            allowedTools: effectiveBotTools(target, conns),
            eagerTools: eagerBotTools(target, conns, { mode: "chat" }),
            hiddenPrompt: true,
            maxTurns: 40,
            finalizeOnBudget: true,
          }).catch(() => undefined);
          return { content: `Started ${target.name} on this task in its Bots thread.` };
        },
        askBack: async () => operatorOnlyErr,
        answerWork: async () => operatorOnlyErr,
        cancelWork: async () => operatorOnlyErr,
        noteBot: async () => operatorOnlyErr,
        createGroup: async () => operatorOnlyErr,
        updateGroup: async () => operatorOnlyErr,
        deleteGroup: async () => operatorOnlyErr,
        postToGroup: async () => operatorOnlyErr,
        groupTodo: async () => operatorOnlyErr,
        remember: async () => operatorOnlyErr,
        forget: async () => operatorOnlyErr,
        recall: async () => operatorOnlyErr,
        readOwnChat: async () => operatorOnlyErr,
        readGroupChat: async () => operatorOnlyErr,
      };
    }

    const caller = () => this.deps.botStore.getBot(botId);
    const parentWorkId = this.activeWorkIdsBySession.get(session.id);

    return {
      listBotsAndGroups,
      listBotModels,
      getBudgetStatus: () => this.deps.getBudgetStatus?.() ?? "Budget telemetry is unavailable in this runtime.",
      requestIntegration: async (input) => ({
        content: `Requested ${input.kind} access for "${input.target}" (${input.access ?? "read"}): ${input.reason}`,
        metadata: {
          integrationRequest: {
            kind: input.kind,
            target: input.target,
            reason: input.reason,
            access: input.access ?? "read",
            ...(input.url ? { url: input.url } : {}),
          },
        },
      }),

      spawnBackgroundWork: async (input) => {
        const me = caller();
        if (!me?.isChief) return { content: "Only the primary orchestrator (Dot / Chief) can spawn detached background workers.", isError: true };
        const reqId = input.request_id?.trim();
        const fp = `self|${input.title.trim()}|${input.goal.trim()}`;
        if (reqId) {
          const admitted = this.coord.admitRequest(me.id, reqId, fp);
          if (admitted.status === "replay") return { content: admitted.receipt, isError: false };
          if (admitted.status === "conflict") {
            return { content: `Refused: request_id "${reqId}" was already used with a different goal.`, isError: true };
          }
        }
        const work = this.coord.openSelfTask({
          botId: me.id,
          goal: `${input.title.trim()} — ${input.goal.trim()}`,
          parentWorkId,
        });
        const workspace = me.cwd && existsSync(me.cwd) ? me.cwd : this.deps.defaultCwd();
        const meMain = this.deps.botConversation(me, workspace);
        const conns = this.deps.botConnectors.grantedForBot(me.id);
        const workerEffort = input.routing_mode === "economy"
          ? "standard"
          : (me.effort && me.effort !== "ultracode" ? me.effort : "standard");
        const workerSess = this.deps.storage.createSession({
          cwd: workspace,
          title: `dot #${work.workRef}: ${input.title.trim().slice(0, 48)}`,
          effort: workerEffort,
          model: me.model,
          meta: {
            hidden: true,
            botId: me.id,
            parentSessionId: meMain.id,
            kind: "dot-worker",
            workRef: work.workRef,
            workerRole: input.title.trim().slice(0, 48),
            permissions: meMain.meta?.permissions ?? "auto",
            ...(me.providerId ? { providerId: me.providerId } : {}),
          },
        });
        this.coord.attachWorkerSession(work.workId, workerSess.id);
        this.activeWorkIdsBySession.set(workerSess.id, work.workId);
        const detachedAbort = new AbortController();
        this.activeWorkAborts.set(work.workId, detachedAbort);
        this.emitWork(this.coord.getWork(work.workId));

        const requestedCaps = input.capabilities?.length
          ? botCapabilities(me).filter((c) => input.capabilities!.includes(c))
          : botCapabilities(me).filter((c) => c !== "delegate");
        const workerProfile: BotProfile = {
          ...me,
          capabilities: requestedCaps.length ? requestedCaps : ["web", "browser"],
          ...(input.routing_mode ? { routing: { ...(me.routing ?? {}), mode: input.routing_mode } } : {}),
        };
        const disallowed = new Set(["SpawnBackgroundWork", "CreateBot", "StopBot", "CreateGroup", "DeleteGroup"]);
        const allowedTools = effectiveBotTools(workerProfile, conns).filter((t) => !disallowed.has(t));
        const eagerTools = eagerBotTools(workerProfile, conns, { mode: "chat" }).filter((t) => !disallowed.has(t));
        const prompt = `[Background Task #${work.workRef}: ${input.title.trim()}]\n\n${input.goal.trim()}\n\nWork thoroughly, verify outcomes with real tool evidence, and return a concise final summary. Call AskBack only if genuinely blocked on the operator.`;

        const startedAt = Date.now();
        void (async () => {
          try {
            const workerCtx = this.splitContextForBot(workerProfile, input.goal);
            const turnResolver = this.deps.resolveBotTurnProvider?.(workerProfile, workerSess, input.goal);
            const outcome = await this.deps.engine.run(workerSess.id, prompt, {
              provider: this.deps.sessionProvider(meMain),
              ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
              effort: workerEffort,
              systemContext: workerCtx.systemContext,
              turnContext: workerCtx.turnContext,
              allowedTools,
              eagerTools,
              hiddenPrompt: true,
              suppressSuggestions: true,
              finalizeOnBudget: true,
              maxTurns: 24,
              signal: detachedAbort.signal,
            });
            const reply = extractAssistantReplyText(this.deps.storage.listRecentMessages(workerSess.id, 20, { includeHidden: true }));
            const toolCount = this.deps.storage.listToolCalls(workerSess.id).length;
            const durationMs = Math.max(1, Date.now() - startedAt);
            const latestWork = this.coord.getWork(work.workId);
            if (latestWork?.status === "waiting" && latestWork.question) {
              this.emitWork(latestWork);
              await this.deps.onAsyncWorkSettled?.({ callerBot: me, targetBot: me, work: latestWork, question: latestWork.question }).catch(() => undefined);
              return;
            }
            if (outcome.reason === "done" && reply) {
              const settled = this.coord.settleWork(work.workId, "done", { summary: reply.slice(0, 4000), durationMs, toolCount });
              this.emitWork(settled);
              if (settled) {
                await this.deps.onAsyncWorkSettled?.({ callerBot: me, targetBot: me, work: settled, reply }).catch(() => undefined);
              }
              return;
            }
            const err = outcome.error || `Stopped (${outcome.reason})`;
            const settled = this.coord.settleWork(work.workId, outcome.reason === "aborted" ? "stopped" : "failed", { error: err, durationMs, toolCount });
            this.emitWork(settled);
            if (settled && settled.status !== "stopped") {
              await this.deps.onAsyncWorkSettled?.({ callerBot: me, targetBot: me, work: settled, error: err }).catch(() => undefined);
            }
          } catch {
            const settled = this.coord.settleWork(work.workId, "failed", { error: "Background worker interrupted. Check partial results before retrying." });
            this.emitWork(settled);
            if (settled) {
              await this.deps.onAsyncWorkSettled?.({ callerBot: me, targetBot: me, work: settled, error: "Background worker interrupted." }).catch(() => undefined);
            }
          } finally {
            this.activeWorkIdsBySession.delete(workerSess.id);
            this.activeWorkAborts.delete(work.workId);
            closeBrowsers(workerSess.id);
          }
        })();

        const receipt = `Launched background task #${work.workRef} ("${input.title.trim()}")${input.routing_mode ? ` on ${input.routing_mode} routing` : ""}. Confirm briefly to the user; you will receive the verified result automatically when it finishes.`;
        if (reqId) this.coord.recordRequest(me.id, reqId, fp, receipt);
        return { content: receipt };
      },

      createBot: async (input) => {
        const me = caller();
        if (!me?.isChief) return { content: "Only the Chief (Main Bot) can create new bots.", isError: true };
        const bots = this.deps.botStore.listBots();
        if (bots.some((b) => b.name.toLowerCase() === input.name.trim().toLowerCase())) {
          return { content: `A bot named "${input.name}" already exists.`, isError: true };
        }
        const created = createBotProfile(this.deps.botStore, {
          name: input.name,
          role: input.role,
          notes: input.instructions,
          managerBotId: me.id,
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.capabilities?.length ? { capabilities: input.capabilities } : {}),
        });
        if ("error" in created) return { content: `Could not create bot: ${created.error}`, isError: true };
        const sess = this.deps.botConversation(created, created.cwd ?? this.deps.defaultCwd());
        if (input.brief?.trim()) {
          this.coord.appendNote({
            botId: created.id,
            fromBotId: me.id,
            fromName: me.name,
            kind: "note",
            text: `Initial kickoff brief from ${me.name}: ${input.brief.trim()}`,
          });
        }
        this.deps.broadcast({ type: "session.updated", session: sess });
        let inheritedNote = "";
        if (!created.isolated && input.inherit_sessions === true && this.deps.copyBrowserSessions) {
          const sourceBot = input.inherit_sessions_from?.trim()
            ? this.deps.botStore.listBots().find(
                (b) => b.id === input.inherit_sessions_from || b.name.toLowerCase() === input.inherit_sessions_from!.trim().toLowerCase(),
              )
            : me;
          if (sourceBot && !sourceBot.isolated && sourceBot.id !== created.id) {
            const copied = await this.deps.copyBrowserSessions(sourceBot.id, created).catch(() => ({ copiedSites: [], cookieCount: 0 }));
            if (copied.cookieCount > 0 || copied.copiedSites.length > 0) {
              inheritedNote = ` Inherited browser sessions from ${sourceBot.name}: ${copied.copiedSites.join(", ") || "cookies"} (${copied.cookieCount} cookies). Verify the active account before acting.`;
            }
          }
        }
        const caps = botCapabilities(created);
        return {
          content: `Created bot "${created.name}" (${created.role}, id: ${created.id}, caps: ${caps.join(", ")}). It is now in the sidebar.${inheritedNote}`,
          metadata: {
            createdBot: {
              id: created.id,
              name: created.name,
              role: created.role,
              appearance: created.appearance ?? botAppearance(created),
              capabilities: caps,
            },
          },
        };
      },

      shareBrowserSession: async (input) => {
        const me = caller();
        if (!me) return { content: "Caller bot not found.", isError: true };
        const allBots = this.deps.botStore.listBots();
        const target = allBots.find((b) => b.id === input.to || b.name.toLowerCase() === input.to.trim().toLowerCase());
        if (!target) return { content: `No bot named "${input.to}". Call ListBots first.`, isError: true };
        if (target.isolated) return { content: `${target.name} is Private/isolated and cannot receive shared browser sessions.`, isError: true };
        const source = input.from?.trim()
          ? allBots.find((b) => b.id === input.from || b.name.toLowerCase() === input.from!.trim().toLowerCase())
          : me;
        if (!source) return { content: `No bot named "${input.from}".`, isError: true };
        if (source.isolated) return { content: `${source.name} is Private/isolated and cannot share browser sessions.`, isError: true };
        if (source.id === target.id) return { content: `${target.name} already owns its own browser session.`, isError: true };
        if (!me.isChief && source.id !== me.id) {
          return { content: "Only Chief can share another bot's browser session; omit `from` to share your own session.", isError: true };
        }
        if (!this.deps.copyBrowserSessions) return { content: "Browser session sharing is unavailable.", isError: true };
        const res = await this.deps.copyBrowserSessions(source.id, target, input.site);
        if (res.error) return { content: res.error, isError: true };
        if (res.cookieCount === 0 && res.copiedSites.length === 0) {
          return { content: `No signed-in browser cookies found on ${source.name}${input.site ? ` for ${input.site}` : ""}. Ask the user to hand off the Chrome tab via OfferChromeSocialTab first.`, isError: true };
        }
        return {
          content: `Copied browser session (${res.copiedSites.join(", ") || "cookies"}, ${res.cookieCount} cookies) from ${source.name} into ${target.name}'s Live Browser. Sign-in unverified. Check the active account in the default browser space before acting.`,
        };
      },

      updateBot: async (input) => {
        const me = caller();
        if (!me) return { content: "Caller bot not found.", isError: true };
        const target = input.bot?.trim()
          ? this.deps.botStore.listBots().find((b) => b.id === input.bot || b.name.toLowerCase() === input.bot!.trim().toLowerCase())
          : me;
        if (!target) return { content: `No bot named "${input.bot}".`, isError: true };
        if (target.id !== me.id && !me.isChief) {
          return { content: `Only Chief can edit "${target.name}". Ask Chief or omit \`bot\` to edit yourself.`, isError: true };
        }
        const modeNormalized = input.routing_mode === "auto" ? "balanced" : input.routing_mode;
        const updated = patchBotProfile(this.deps.botStore, target.id, {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.instructions !== undefined ? { notes: input.instructions } : {}),
          ...(input.model !== undefined ? { model: input.model || null } : {}),
          ...(input.effort !== undefined ? { effort: input.effort || null } : {}),
          ...(modeNormalized ? { routing: { ...(target.routing ?? {}), mode: modeNormalized as BotRoutingMode } } : {}),
          ...(input.cwd !== undefined ? { cwd: input.cwd || null } : {}),
          ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
        });
        if ("error" in updated) return { content: `Could not update bot: ${updated.error}`, isError: true };
        this.deps.syncBotSession(updated);
        return { content: `Updated bot "${updated.name}" (${updated.role}).` };
      },

      configureBotRouting: async (input) => configureBotRouting(caller() ?? null, input),

      stopBot: async (input) => {
        const me = caller();
        if (!me?.isChief) return { content: "Only Chief can stop other bots.", isError: true };
        const target = this.deps.botStore.listBots().find((b) => b.id === input.bot || b.name.toLowerCase() === input.bot.trim().toLowerCase());
        if (!target) return { content: `No bot named "${input.bot}".`, isError: true };
        if (target.id === me.id) return { content: "You cannot stop yourself.", isError: true };
        const reason = input.reason?.trim() || `Stopped by ${me.name}.`;
        this.coord.cancelBotWorks(target.id, reason, me.name);
        if (target.sessionId && this.deps.sessionRunning(target.sessionId)) {
          this.deps.engine.abort(target.sessionId);
        }
        return { content: `Stopped ${target.name} and cancelled its open works cleanly without waking it.` };
      },

      delegateWork: async (input) => {
        const me = caller();
        if (!me) return { content: "Caller bot not found.", isError: true };
        const target = this.deps.botStore.listBots().find((b) => b.id === input.to || b.name.toLowerCase() === input.to.trim().toLowerCase());
        if (!target) return { content: `No bot named "${input.to}". Call ListBots first.`, isError: true };
        if (target.id === me.id) return { content: "You cannot delegate work to yourself.", isError: true };
        if (target.isolated) return { content: `${target.name} is Private/isolated and cannot receive peer delegations.`, isError: true };

        const deliverTo = input.deliver_to === "user" ? "user" : "me";
        const reqId = input.request_id?.trim();
        const fp = `${target.id}|${deliverTo}|${input.goal.trim()}`;
        if (reqId) {
          const admitted = this.coord.admitRequest(me.id, reqId, fp);
          if (admitted.status === "replay") return { content: admitted.receipt, isError: /^\[Work #W\d+ failed /.test(admitted.receipt) };
          if (admitted.status === "conflict") {
            return { content: `Refused: request_id "${reqId}" was already used with a different goal.`, isError: true };
          }
        }
        const duplicate = this.coord.listWorks({botId: target.id, activeOnly:true,limit:200}).find(w =>
          w.callerBotId === me.id && w.deliverTo === deliverTo && w.goal.trim() === input.goal.trim());
        if (duplicate) return {content: "Already assigned: #" + duplicate.workRef + " (" + duplicate.status + "). Do not delegate it again."};
        if (deliverTo === "me" && this.coord.checkCycle(me.id, target.id)) {
          return { content: `Refused: ${target.name} is already waiting on your work (cycle prevented). Return your answer directly instead.`, isError: true };
        }

        const { work } = this.coord.openDelegation({
          callerBotId: me.id,
          targetBotId: target.id,
          goal: input.goal,
          deliverTo,
          parentWorkId,
        });
        this.emitWork(work);

        const isDetachedAsync = deliverTo === "user" || input.async === true;
        const detachedAbort = isDetachedAsync ? new AbortController() : undefined;
        if (detachedAbort) this.activeWorkAborts.set(work.workId, detachedAbort);
        const workerSignal = detachedAbort ? detachedAbort.signal : signal;

        const workspace = target.cwd && existsSync(target.cwd) ? target.cwd : this.deps.defaultCwd();
        const targetMain = this.deps.botConversation(target, workspace);
        const conns = this.deps.botConnectors.grantedForBot(target.id);
        const prompt = deliverTo === "user"
          ? `[Work #${work.workRef} from ${me.name} · deliver directly to user]\n\n${input.goal}`
          : `[Work #${work.workRef} from ${me.name} · reply closes work; call AskBack if blocked]\n\n${input.goal}`;

        const runWorker = async (): Promise<{ text: string; reply?: string; error?: string; question?: string }> => {
          const startedAt = Date.now();
          const workerEffort = target.effort && target.effort !== "ultracode" ? target.effort : "standard";
          const workerSess = deliverTo === "user"
            ? targetMain
            : this.deps.storage.createSession({
                cwd: workspace,
                title: `work #${work.workRef}: ${target.name}`,
                effort: workerEffort,
                model: target.model,
                meta: {
                  hidden: true,
                  botId: target.id,
                  parentSessionId: targetMain.id,
                  workRef: work.workRef,
                  permissions: targetMain.meta?.permissions ?? "auto",
                  ...(target.providerId ? { providerId: target.providerId } : {}),
                },
              });
          this.coord.attachWorkerSession(work.workId, workerSess.id);
          this.activeWorkIdsBySession.set(workerSess.id, work.workId);
          this.emitWork(this.coord.getWork(work.workId));
          try {
            if (deliverTo === "user") {
              const userNotice: ChatMessage = {
                id: id("msg"),
                sessionId: targetMain.id,
                role: "user",
                createdAt: now(),
                parts: [{ type: "text", text: prompt }],
                meta: { kind: "work-handoff", fromBotId: me.id, fromName: me.name, workRef: work.workRef },
              };
              this.deps.storage.appendMessage(userNotice);
              this.deps.broadcast({ type: "message.start", sessionId: targetMain.id, message: userNotice });
              this.deps.broadcast({ type: "message.end", sessionId: targetMain.id, message: userNotice });
            }
            const workerCtx = this.splitContextForBot(target, input.goal);
            const turnResolver = this.deps.resolveBotTurnProvider?.(target, workerSess, input.goal);
            const outcome = await this.deps.engine.run(workerSess.id, prompt, {
              provider: this.deps.sessionProvider(targetMain),
              ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
              effort: workerEffort,
              systemContext: workerCtx.systemContext,
              turnContext: workerCtx.turnContext,
              allowedTools: effectiveBotTools(target, conns),
              eagerTools: eagerBotTools(target, conns, { mode: "chat" }),
              hiddenPrompt: true,
              suppressSuggestions: true,
              finalizeOnBudget: true,
              signal: workerSignal,
            });
            const reply = extractAssistantReplyText(this.deps.storage.listRecentMessages(workerSess.id, 20, { includeHidden: true }));
            const toolCount = this.deps.storage.listToolCalls(workerSess.id).length;
            const durationMs = Math.max(1, Date.now() - startedAt);
            const latestWork = this.coord.getWork(work.workId);
            if (latestWork?.status === "waiting" && latestWork.question) {
              this.emitWork(latestWork);
              return {
                text: `[Work #${work.workRef} paused · ${target.name} asked via AskBack]: ${latestWork.question}\nCall AnswerWork(work_id: "${work.workRef}", answer: "...") to unblock or CancelWork(target: "${work.workRef}") to cancel.`,
                question: latestWork.question,
              };
            }
            if (outcome.reason === "done" && reply) {
              const settled = this.coord.settleWork(work.workId, "done", { summary: reply.slice(0, 4000), durationMs, toolCount });
              this.emitWork(settled);
              if (workerSess.id !== targetMain.id) {
                const ru = /[а-яА-ЯёЁ]{2,}/.test(`${input.goal}\n${reply}\n${target.notes ?? ""}`);
                const noticeText = ru
                  ? `**Выполнено #${work.workRef}** *(по задаче от ${me.name})*\n\n${reply}`
                  : `**Completed #${work.workRef}** *(from ${me.name})*\n\n${reply}`;
                this.postWorkerActivity(targetMain, target, noticeText, {
                  kind: "worker_activity",
                  workRef: work.workRef,
                  fromBotId: me.id,
                  fromName: me.name,
                });
              }
              return { text: `[Work #${work.workRef} completed by ${target.name}]\n\n${reply}`, reply };
            }
            const err = outcome.error || `Stopped (${outcome.reason})`;
            const settled = this.coord.settleWork(work.workId, outcome.reason === "aborted" ? "stopped" : "failed", { error: err, durationMs, toolCount });
            this.emitWork(settled);
            if (workerSess.id !== targetMain.id) {
              const ru = /[а-яА-ЯёЁ]{2,}/.test(`${input.goal}\n${target.notes ?? ""}`);
              const errNotice = ru
                ? `**Не удалось выполнить #${work.workRef}** *(от ${me.name})*: ${err}`
                : `**Failed #${work.workRef}** *(from ${me.name})*: ${err}`;
              this.postWorkerActivity(targetMain, target, errNotice, {
                kind: "worker_activity",
                workRef: work.workRef,
                fromBotId: me.id,
                fromName: me.name,
                isError: true,
              });
            }
            return { text: `[Work #${work.workRef} failed (${target.name})]: ${err}`, error: err };
          } finally {
            this.activeWorkIdsBySession.delete(workerSess.id);
            this.activeWorkAborts.delete(work.workId);
            if (workerSess.id !== targetMain.id) closeBrowsers(workerSess.id);
          }
        };

        const guardedWorker = async () => {
          try { return await runWorker(); }
          catch {
            const error = "Worker interrupted. Check partial results before retrying.";
            const settled = this.coord.settleWork(work.workId, "failed", { error });
            this.emitWork(settled);
            return { text: "[Work #" + work.workRef + " failed (" + target.name + ")]: " + error, error };
          }
        };
        if (deliverTo === "user") {
          void guardedWorker();
          const receipt = `Sent #${work.workRef} directly to ${target.name}'s own chat with the user.`;
          if (reqId) this.coord.recordRequest(me.id, reqId, fp, receipt);
          return { content: receipt };
        }
        if (input.async === true) {
          void guardedWorker().then(async (outcome) => {
            const latestWork = this.coord.getWork(work.workId);
            if (!latestWork || latestWork.status === "stopped") return;
            await this.deps.onAsyncWorkSettled?.({
              callerBot: me,
              targetBot: target,
              work: latestWork,
              reply: outcome.reply,
              error: outcome.error,
              question: outcome.question,
            }).catch(() => undefined);
          });
          const receipt = `Launched #${work.workRef} in background on @${target.name}. Confirm briefly to the user; verified results or questions will be delivered back automatically.`;
          if (reqId) this.coord.recordRequest(me.id, reqId, fp, receipt);
          return { content: receipt };
        }

        const result = await guardedWorker();
        if (reqId) this.coord.recordRequest(me.id, reqId, fp, result.text);
        return { content: result.text, isError: /^\[Work #W\d+ failed /.test(result.text) };
      },

      askBack: async (input) => {
        const ref = input.work_id?.trim() || parentWorkId;
        if (!ref) return { content: "AskBack requires an active delegated work (#W…) or work_id.", isError: true };
        const updated = this.coord.askBack(ref, input.question.trim());
        if (!updated) return { content: `Work "${ref}" not found.`, isError: true };
        return { content: `Recorded AskBack question on #${updated.workRef}. End your turn so the caller can answer via AnswerWork.` };
      },

      answerWork: async (input) => {
        const updated = this.coord.answerWork(input.work_id, input.answer.trim());
        if (!updated) return { content: `Work "${input.work_id}" not found.`, isError: true };
        const target = this.deps.botStore.getBot(updated.botId);
        if (!target) {
          this.coord.settleWork(updated.workId, "failed", {error:"Target bot no longer exists."});
          return { content: "Target bot no longer exists.", isError: true };
        }
        const workspace = target.cwd && existsSync(target.cwd) ? target.cwd : this.deps.defaultCwd();
        const targetMain = this.deps.botConversation(target, workspace);
        const conns = this.deps.botConnectors.grantedForBot(target.id);
        const resumeEffort = target.effort && target.effort !== "ultracode" ? target.effort : "standard";
        const workerSess = this.deps.storage.createSession({
          cwd: workspace,
          title: `work #${updated.workRef} resume: ${target.name}`,
          effort: resumeEffort,
          model: target.model,
          meta: {
            hidden: true,
            botId: target.id,
            parentSessionId: targetMain.id,
            permissions: targetMain.meta?.permissions ?? "auto",
            ...(target.providerId ? { providerId: target.providerId } : {}),
          },
        });
        const startedAt = Date.now();
        this.coord.attachWorkerSession(updated.workId, workerSess.id);
        this.activeWorkIdsBySession.set(workerSess.id, updated.workId);
        try {
          const prompt = `[Work #${updated.workRef} answered by caller]\nOriginal goal: ${updated.goal}\nAnswer: ${input.answer.trim()}\nContinue and complete #${updated.workRef}.`;
          const resumeCtx = this.splitContextForBot(target, input.answer);
          const turnResolver = this.deps.resolveBotTurnProvider?.(target, workerSess, input.answer);
          const outcome = await this.deps.engine.run(workerSess.id, prompt, {
            provider: this.deps.sessionProvider(targetMain),
            ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
            effort: resumeEffort,
            systemContext: resumeCtx.systemContext,
            turnContext: resumeCtx.turnContext,
            allowedTools: effectiveBotTools(target, conns),
            eagerTools: eagerBotTools(target, conns, { mode: "chat" }),
            hiddenPrompt: true,
            suppressSuggestions: true,
            finalizeOnBudget: true,
            signal,
          });
          const reply = extractAssistantReplyText(this.deps.storage.listRecentMessages(workerSess.id, 20, { includeHidden: true }));
          const toolCount = this.deps.storage.listToolCalls(workerSess.id).length;
          const durationMs = Math.max(1, Date.now() - startedAt);
          const latest = this.coord.getWork(updated.workId);
          if (latest?.status === "waiting") return {content:"Work #" + updated.workRef + " waiting: " + latest.question};
          if (outcome.reason === "done" && reply) {
            this.coord.settleWork(updated.workId, "done", { summary: reply.slice(0, 4000), durationMs, toolCount });
            const ru = /[а-яА-ЯёЁ]{2,}/.test(`${updated.goal}\n${reply}\n${target.notes ?? ""}`);
            const callerName = caller()?.name ?? "Chief";
            const noticeText = ru
              ? `**Выполнено #${updated.workRef}** *(по задаче от ${callerName})*\n\n${reply}`
              : `**Completed #${updated.workRef}** *(from ${callerName})*\n\n${reply}`;
            this.postWorkerActivity(targetMain, target, noticeText, {
              kind: "worker_activity",
              workRef: updated.workRef,
              fromName: callerName,
            });
            return { content: `[Work #${updated.workRef} completed by ${target.name}]\n\n${reply}` };
          }
          const err = outcome.error ?? outcome.reason;
          this.coord.settleWork(updated.workId, "failed", { error: err, durationMs, toolCount });
          const ru = /[а-яА-ЯёЁ]{2,}/.test(`${updated.goal}\n${target.notes ?? ""}`);
          const callerName = caller()?.name ?? "Chief";
          const errNotice = ru
            ? `**Не удалось выполнить #${updated.workRef}** *(от ${callerName})*: ${err}`
            : `**Failed #${updated.workRef}** *(from ${callerName})*: ${err}`;
          this.postWorkerActivity(targetMain, target, errNotice, {
            kind: "worker_activity",
            workRef: updated.workRef,
            fromName: callerName,
            isError: true,
          });
          return { content: `Work #${updated.workRef} ended with ${outcome.reason}`, isError: true };
        } catch {
          this.coord.settleWork(updated.workId, "failed", {error:"Worker interrupted on resume."});
          return {content:"Worker interrupted on resume. Check partial results.",isError:true};
        } finally {
          this.activeWorkIdsBySession.delete(workerSess.id);
          closeBrowsers(workerSess.id);
        }
      },

      cancelWork: async (input) => {
        const me = caller();
        const work = this.coord.getWork(input.target);
        if (work) {
          const stopped = this.stopWorkTree(work.workId, input.reason?.trim() || "Cancelled", me?.name ?? "Caller");
          const refs = stopped.length ? stopped.map((w) => `#${w.workRef}`).join(", ") : `#${work.workRef}`;
          return { content: `Cancelled ${refs} cleanly.` };
        }
        const target = this.deps.botStore.listBots().find((b) => b.name.toLowerCase() === input.target.trim().toLowerCase());
        if (!target) return { content: `No open work or bot matching "${input.target}".`, isError: true };
        const cancelled = this.coord.cancelBotWorks(target.id, input.reason?.trim() || "Cancelled by caller", me?.name ?? "Caller");
        for (const w of cancelled) {
          const ctrl = this.activeWorkAborts.get(w.workId);
          if (ctrl) { try { ctrl.abort(); } catch { /* ignore */ } this.activeWorkAborts.delete(w.workId); }
          if (w.workerSessionId) { this.deps.engine.abort(w.workerSessionId); closeBrowsers(w.workerSessionId); }
          this.emitWork(w);
        }
        return { content: cancelled.length ? `Cancelled ${cancelled.map((w) => `#${w.workRef}`).join(", ")} silently.` : `No open delegated works for ${target.name}.` };
      },

      noteBot: async (input) => {
        const me = caller();
        const target = this.deps.botStore.listBots().find((b) => b.id === input.to || b.name.toLowerCase() === input.to.trim().toLowerCase());
        if (!target) return { content: `No bot named "${input.to}".`, isError: true };
        if (me && target.id === me.id) return { content: "Cannot leave a note for yourself.", isError: true };
        this.coord.appendNote({
          botId: target.id,
          fromBotId: me?.id,
          fromName: me?.name ?? "Teammate",
          kind: "note",
          text: input.note.trim(),
        });
        return { content: `Left a silent note for ${target.name}. It will see this note on its next turn.` };
      },

      createGroup: async (input) => {
        const me = caller();
        if (!me?.isChief) return { content: "Only Chief can create Group Chats.", isError: true };
        const members = [...new Set([me.id, ...input.members])];
        const res = this.createGroup({
          name: input.name,
          members,
          adminId: input.admin ?? me.id,
          notice: input.notice,
          mode: input.mode,
          cwd: input.cwd,
        });
        if ("error" in res) return { content: res.error, isError: true };
        return { content: `Created Group Chat "${res.name}" (id: ${res.id}, mode: ${res.mode}) in sidebar.` };
      },

      updateGroup: async (input) => {
        const me = caller();
        const group = this.getGroup(input.group);
        if (!group) return { content: `Group "${input.group}" not found.`, isError: true };
        if (!me?.isChief && group.adminId !== me?.id) {
          return { content: "Only Chief or this group's admin can update group settings.", isError: true };
        }
        const res = this.patchGroup(group.id, {
          name: input.name,
          notice: input.notice,
          addMembers: input.add_members,
          removeMembers: input.remove_members,
          adminId: input.admin,
          mode: input.mode,
          cwd: input.cwd,
        });
        if ("error" in res) return { content: res.error, isError: true };
        return { content: `Updated group "${res.name}" (mode: ${res.mode}, members: ${res.members.length}).` };
      },

      deleteGroup: async (input) => {
        const me = caller();
        if (!me?.isChief) return { content: "Only Chief can archive Group Chats.", isError: true };
        return this.deleteGroup(input.group)
          ? { content: `Archived group "${input.group}".` }
          : { content: `Group "${input.group}" not found.`, isError: true };
      },

      postToGroup: async (input) => {
        const me = caller();
        const group = this.getGroup(input.group);
        if (!group) return { content: `Group "${input.group}" not found.`, isError: true };
        if (input.intent === "notice") {
          const groupSession = this.groupSession(group);
          const msg: ChatMessage = {
            id: id("msg"),
            sessionId: groupSession.id,
            role: "assistant",
            createdAt: now(),
            parts: [{ type: "text", text: input.message.trim() }],
            meta: { kind: "group-bot", groupId: group.id, botId: me?.id, botName: me?.name ?? "Bot", botRole: me?.role, appearance: me?.appearance },
          };
          this.deps.storage.appendMessage(msg);
          this.deps.broadcast({ type: "message.start", sessionId: groupSession.id, message: msg });
          this.deps.broadcast({ type: "message.end", sessionId: groupSession.id, message: msg });
          return { content: `Posted silent notice to "${group.name}".` };
        }
        const res = await this.runGroupTurn(group.id, input.message.trim(), { fromBotName: me?.name, externalSignal: signal });
        if (!res.replies.length) return { content: `Posted to "${group.name}"; members passed silently.` };
        return {
          content: res.replies.map((r) => `**${r.botName}**: ${r.text}`).join("\n\n---\n\n"),
        };
      },

      groupTodo: async (input) => {
        const group = this.getGroup(input.group);
        if (!group) return { content: `Group "${input.group}" not found.`, isError: true };
        return this.mutateGroupTodo(group, input);
      },

      remember: async (input) => {
        const me = caller();
        if (!me) return { content: "Bot not found.", isError: true };
        if (input.scope === "team" && me.isolated) {
          return { content: "Isolated bots cannot write to shared team memory.", isError: true };
        }
        const group = input.scope === "group" ? (input.group ? this.getGroup(input.group) : this.listGroups().find((g) => g.sessionId === session.id || session.meta?.groupId === g.id)) : undefined;
        if (input.scope === "group" && !group) return { content: "Specify a valid group name for group memory.", isError: true };
        const scope = input.scope === "team"
          ? { kind: "team" as const }
          : input.scope === "group" && group
            ? { kind: "group" as const, groupId: group.id }
            : { kind: "bot" as const, botId: me.id };
        const res = this.memory.remember(scope, input.text, {
          topic: input.topic,
          by: me.name,
          isolated: me.isolated,
          pinned: input.pinned,
        });
        if (!res.ok) return { content: res.error, isError: true };
        return { content: `Saved [${res.id}]${res.topic ? ` in [[${res.topic}]]` : ""}: ${res.text}` };
      },

      forget: async (input) => {
        const me = caller();
        if (!me) return { content: "Bot not found.", isError: true };
        const group = input.scope === "group" && input.group ? this.getGroup(input.group) : undefined;
        const scope = input.scope === "team"
          ? { kind: "team" as const }
          : input.scope === "group" && group
            ? { kind: "group" as const, groupId: group.id }
            : { kind: "bot" as const, botId: me.id };
        const res = this.memory.forget(scope, input.query, { topic: input.topic, isolated: me.isolated });
        if (!res.ok) return { content: res.error, isError: true };
        return { content: `Removed ${res.removed.map((r) => `[${r.id}] ${r.text}`).join("; ")}` };
      },

      recall: async (input) => {
        const me = caller();
        if (!me) return { content: "Bot not found.", isError: true };
        const group = input.group ? this.getGroup(input.group) : undefined;
        const scopes = input.scope === "team"
          ? (me.isolated ? [] : [{ kind: "team" as const }])
          : input.scope === "group" && group
            ? [{ kind: "group" as const, groupId: group.id }]
            : input.scope === "bot"
              ? [{ kind: "bot" as const, botId: me.id }]
              : [
                  { kind: "bot" as const, botId: me.id },
                  ...(me.isolated ? [] : [{ kind: "team" as const }]),
                  ...(group ? [{ kind: "group" as const, groupId: group.id }] : []),
                ];
        const hits = this.memory.recall(scopes, input.query, input.limit ?? 12);
        if (!hits.length) return { content: input.query ? `No memory entries matched "${input.query}".` : "Memory is empty." };
        return {
          content: hits.map((h) => `- [${h.id} · ${h.scope}${h.topic ? ` · [[${h.topic}]]` : ""}] ${h.text}`).join("\n"),
        };
      },

      readOwnChat: async (input) => {
        const me = caller();
        if (!me) return { content: "Bot not found.", isError: true };
        if (input.group) {
          const g = this.getGroup(input.group);
          if (!g || !g.members.includes(me.id)) return { content: `Not a member of group "${input.group}".`, isError: true };
          const sess = this.groupSession(g);
          return {
            content: querySessionArchive(this.deps.storage, sess.id, `group: ${g.name}`, {
              view: input.view, query: input.query, scope: input.scope, callId: input.call_id, offset: input.offset, limit: input.limit,
            }),
          };
        }
        const sess = this.deps.botConversation(me, me.cwd ?? this.deps.defaultCwd());
        return {
          content: querySessionArchive(this.deps.storage, sess.id, me.name, {
            view: input.view, query: input.query, scope: input.scope, tool: input.tool, onlyErrors: input.only_errors, callId: input.call_id, offset: input.offset, limit: input.limit,
          }),
        };
      },

      readGroupChat: async (input) => {
        const g = this.getGroup(input.group);
        if (!g) return { content: `Group "${input.group}" not found.`, isError: true };
        const sess = this.groupSession(g);
        return {
          content: querySessionArchive(this.deps.storage, sess.id, `group: ${g.name}`, {
            view: input.view, query: input.query, scope: input.scope, callId: input.call_id, offset: input.offset, limit: input.limit,
          }),
        };
      },
    };
  }

  /* ---------------------------------------------------------------- */
  /* 2-way Telegram Bridge                                             */
  /* ---------------------------------------------------------------- */

  getTelegramConfig(): TelegramBridgeConfig {
    return this.deps.storage.getKV<TelegramBridgeConfig>(TELEGRAM_BRIDGE_KV_KEY, {
      enabled: false,
      targetKind: "bot",
      targetId: "",
    });
  }

  async configureTelegramBridge(patch: Partial<TelegramBridgeConfig>): Promise<TelegramBridgeConfig> {
    const cur = this.getTelegramConfig();
    const next: TelegramBridgeConfig = { ...cur, ...patch };
    if (!next.targetId) {
      const chief = this.deps.botStore.listBots().find((b) => b.isChief) ?? this.deps.botStore.listBots()[0];
      if (chief) {
        next.targetKind = "bot";
        next.targetId = chief.id;
      }
    }
    this.deps.storage.setKV(TELEGRAM_BRIDGE_KV_KEY, next);
    await this.restartTelegramBridge();
    return this.getTelegramConfig();
  }

  async deliverMission(botId: string, text: string) {
    const cfg = this.getTelegramConfig();
    const account = this.deps.botConnectors.getRecord("telegram");
    if (!cfg.enabled || cfg.targetKind !== "bot" || cfg.targetId !== botId ||
        !account?.telegramChatId || account.telegramChatId !== cfg.chatId ||
        account.botGrants[botId] !== "act" || !this.telegramBridge) return false;
    await this.telegramBridge.sendMessage(account.telegramChatId, text);
    return true;
  }

  /** Proactively mirror Dot updates & briefs to the linked Telegram chat without requiring a mission record. */
  async deliverToDotTelegram(botId: string, text: string): Promise<boolean> {
    const cfg = this.getTelegramConfig();
    if (!cfg.enabled || cfg.targetKind !== "bot" || cfg.targetId !== botId || !cfg.chatId || !this.telegramBridge) {
      return false;
    }
    const clean = text.trim();
    if (!clean) return false;
    try {
      await this.telegramBridge.sendMessage(cfg.chatId, clean.slice(0, 3900));
      return true;
    } catch {
      return false;
    }
  }

  async restartTelegramBridge(): Promise<void> {
    if (this.telegramBridge) {
      await this.telegramBridge.stop();
      this.telegramBridge = undefined;
    }
    const cfg = this.getTelegramConfig();
    if (!cfg.enabled || !cfg.targetId) return;
    const token = await this.deps.botConnectors.telegramBotToken?.();
    if (!token) return;

    const bridge = new TelegramLongPollBridge(
      token,
      async (msg) => {
        const latest = this.getTelegramConfig();
        if (latest.chatId !== msg.chatId || latest.offset !== bridge.currentOffset()) {
          this.deps.storage.setKV(TELEGRAM_BRIDGE_KV_KEY, {
            ...latest,
            chatId: msg.chatId,
            offset: bridge.currentOffset(),
            lastError: undefined,
          });
        }
        if (latest.targetKind === "group") {
          try {
            const { group, replies } = await this.runGroupTurn(latest.targetId, `[Telegram · ${msg.fromName}]: ${msg.text}`);
            for (const r of replies) {
              await bridge.sendMessage(msg.chatId, `**${r.botName}** _(${group.name})_\n\n${r.text}`);
            }
          } catch (err) {
            await bridge.sendMessage(msg.chatId, `Error: ${err instanceof Error ? err.message : String(err)}`);
          }
          return;
        }
        const bot = this.deps.botStore.getBot(latest.targetId);
        if (!bot) return;
        const workspace = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
        const session = this.deps.botConversation(bot, workspace);
        const prompt = `[Telegram · ${msg.fromName}]: ${msg.text}`;
        if (this.deps.sessionRunning(session.id)) {
          this.deps.engine.steer(session.id, prompt);
          await bridge.sendMessage(msg.chatId, "Принял — передал в текущий поток работы.");
          return;
        }
        const userMsg: ChatMessage = {
          id: id("msg"),
          sessionId: session.id,
          role: "user",
          createdAt: now(),
          parts: [{ type: "text", text: prompt }],
          meta: { kind: "telegram", from: msg.fromName, chatId: msg.chatId },
        };
        this.deps.storage.appendMessage(userMsg);
        this.deps.broadcast({ type: "message.start", sessionId: session.id, message: userMsg });
        this.deps.broadcast({ type: "message.end", sessionId: session.id, message: userMsg });
        const conns = this.deps.botConnectors.grantedForBot(bot.id);
        const tgCtx = this.splitContextForBot(bot, msg.text);
        const turnResolver = this.deps.resolveBotTurnProvider?.(bot, session, msg.text);
        await this.deps.engine.run(session.id, prompt, {
          effort: bot.effort && bot.effort !== "ultracode" ? bot.effort : "standard",
          ...(turnResolver ? { resolveTurnProvider: turnResolver } : {}),
          systemContext: tgCtx.systemContext,
          turnContext: tgCtx.turnContext,
          allowedTools: effectiveBotTools(bot, conns),
          eagerTools: eagerBotTools(bot, conns, { mode: "chat" }),
          hiddenPrompt: true,
          maxTurns: 40,
          finalizeOnBudget: true,
        });
        const reply = extractAssistantReplyText(this.deps.storage.listRecentMessages(session.id, 20, { includeHidden: true }));
        if (reply) await bridge.sendMessage(msg.chatId, reply);
      },
      (err) => {
        const latest = this.getTelegramConfig();
        this.deps.storage.setKV(TELEGRAM_BRIDGE_KV_KEY, { ...latest, lastError: err.message.slice(0, 300) });
      },
      cfg.offset ?? 0,
      (nextOffset) => {
        const latest = this.getTelegramConfig();
        if (latest.offset !== nextOffset) {
          this.deps.storage.setKV(TELEGRAM_BRIDGE_KV_KEY, { ...latest, offset: nextOffset });
        }
      },
    );
    this.telegramBridge = bridge;
    bridge.start();
  }

  async close(): Promise<void> {
    for (const run of this.activeGroupRuns.values()) {
      try { run.abort.abort(); } catch { /* ignore */ }
    }
    this.activeGroupRuns.clear();
    for (const ctrl of this.activeWorkAborts.values()) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    this.activeWorkAborts.clear();
    await this.telegramBridge?.stop();
    this.telegramBridge = undefined;
  }
}

export { DS_BOT_TOOL_NAMES, CHIEF_ONLY_BOT_TOOL_NAMES };
