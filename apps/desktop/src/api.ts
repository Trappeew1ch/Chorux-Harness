import type { ClientPerformanceMetric, ProjectPolicy, RouteSlot } from "@chorux/core";
import type {
  AskRequest, Attachment, BotProfile, ChatMessage, ChatGptReasoning, ChatGptStatus, Checkpoint, Config, Effort, Goal, PublicProvider,
  ProviderTestResult, Session, SessionDetail, SessionImportCatalog, SettingsResponse, Stats, Suggestion, SwarmRun, ToolInfo,
} from "./types";

async function json<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const err = body as { error?: string; detail?: string } | null;
    throw new Error(err?.error ?? err?.detail ?? `HTTP ${res.status}`);
  }
  return body as T;
}

function chatGptRequest<T>(id: string, action: string, method = "POST") {
  return fetch(`/api/settings/chatgpt/${encodeURIComponent(id)}/${action}`, {
    method, headers: { "x-chorux-chatgpt": "1" },
  }).then((response) => json<T>(response));
}

const integrationHeaders = { "x-chorux-integration": "1", "content-type": "application/json" };

export interface ProjectPolicyView {
  policy: ProjectPolicy;
  workspace: string;
  effective: ProjectPolicy;
  repository?: { path: string; policy?: ProjectPolicy; error?: string };
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseName: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  notes: string | null;
  assetName: string | null;
  assetSize: number | null;
  checkedAt: number | null;
  install: {
    phase: "idle" | "checking" | "downloading" | "verifying" | "installing" | "restarting" | "error";
    percent?: number;
    message?: string;
    error?: string;
  };
}

export const api = {
  updateStatus: () => fetch("/api/update/status").then((r) => json<UpdateStatus>(r)),
  checkForUpdates: () => fetch("/api/update/check", { method: "POST" }).then((r) => json<UpdateStatus>(r)),
  installUpdate: () => fetch("/api/update/install", { method: "POST" }).then((r) => json<UpdateStatus>(r)),
  integrations: (id: string) => fetch(`/api/sessions/${id}/integrations`, { headers: integrationHeaders }).then((r) => json<import("./types").IntegrationsView>(r)),
  connectIntegration: (id: string, service: import("@chorux/core").IntegrationId, input: { project?: string; key?: string }) =>
    fetch(`/api/sessions/${id}/integrations/${service}`, { method: "POST", headers: integrationHeaders, body: JSON.stringify(input) }).then((r) => json<import("./types").IntegrationsView>(r)),
  disconnectIntegration: (id: string, service: import("@chorux/core").IntegrationId) =>
    fetch(`/api/sessions/${id}/integrations/${service}`, { method: "DELETE", headers: integrationHeaders }).then((r) => json<import("./types").IntegrationsView>(r)),
  extensions: (id: string) =>
    fetch(`/api/sessions/${id}/extensions`).then((r) => json<import("./types").Extensions>(r)),
  importSkill: (id: string, input: { folder: string } | { content: string; filename: string }) =>
    fetch(`/api/sessions/${id}/skills/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<import("./types").AvailableSkill>(r)),
  health: () => fetch("/api/health").then((r) => json<{ ok: boolean; provider: string; model: string; mock: boolean; tools: number; cwd: string }>(r)),
  config: () => fetch("/api/config").then((r) => json<Config>(r)),
  tools: () => fetch("/api/tools").then((r) => json<ToolInfo[]>(r)),

  chatGptStatus: (id: string) => chatGptRequest<ChatGptStatus>(id, "status", "GET"),
  chatGptSignIn: (id: string) => chatGptRequest<ChatGptStatus>(id, "start"),
  chatGptModels: (id: string) => chatGptRequest<{ settings: SettingsResponse["settings"] }>(id, "models"),
  chatGptSignOut: (id: string) => chatGptRequest<ChatGptStatus & { revoked: boolean }>(id, "signout"),
  settings: () => fetch("/api/settings").then((r) => json<SettingsResponse>(r)),
  saveSettings: (payload: unknown) =>
    fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
      .then((r) => json<{ settings: SettingsResponse["settings"]; provider: string; providerLabel: string; model: string; mock: boolean }>(r)),
  testProvider: (provider: Partial<PublicProvider> & { apiKey?: string; clearKey?: boolean }) =>
    fetch("/api/settings/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider }) })
      .then((r) => json<ProviderTestResult>(r)),
  probeModel: (provider: Partial<PublicProvider> & { apiKey?: string }) =>
    fetch("/api/settings/probe-model", { method: "POST", headers: { "content-type": "application/json", "x-chorux-provider-probe": "1" }, body: JSON.stringify({ provider }) })
      .then((r) => json<{ profile: import("@chorux/llm").ModelProfile }>(r)),
  providerModels: (provider: Partial<PublicProvider> & { apiKey?: string; clearKey?: boolean }) =>
    fetch("/api/settings/models", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider }) })
      .then((r) => json<{ models: string[] }>(r)),
  refreshProviderModels: (providerId: string) =>
    fetch(`/api/settings/providers/${encodeURIComponent(providerId)}/models`, { method: "POST" })
      .then((r) => json<{ models: string[] }>(r)),
  importOpenCode: () =>
    fetch("/api/settings/import-opencode", { method: "POST" })
      .then((r) => json<{
        imported: string[]; skipped: string[]; path: string;
        settings: SettingsResponse["settings"];
        provider?: string; providerLabel?: string; model?: string; mock?: boolean;
      }>(r)),

  sessions: () => fetch("/api/sessions?started=1").then((r) => json<Session[]>(r)),
  archivedSessions: () => fetch("/api/sessions/archived").then((r) => json<Session[]>(r)),
  bots: () => fetch("/api/bots").then((r) => json<{ bots: BotProfile[] }>(r)).then((r) => r.bots),
  createBot: (input: { name: string } & Partial<Omit<import("./types").NewBotProfile, "name">>) =>
    fetch("/api/bots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<{ bot: BotProfile }>(r)).then((r) => r.bot),
  patchBot: (botId: string, patch: {
    name?: string; role?: string; model?: string | null; providerId?: string | null; effort?: string | null;
    cwd?: string | null; capabilities?: import("./types").BotCapability[]; isolated?: boolean; isChief?: boolean;
    notes?: string | null; sessionId?: string | null;
    proactive?: { enabled?: boolean; intervalMinutes?: import("./types").BotProactiveInterval; focus?: string | null };
    routing?: import("./types").BotRoutingConfig | null;
    appearance?: import("@chorux/core").BotAppearance;
  }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) })
      .then((r) => json<{ bot: BotProfile }>(r)).then((r) => r.bot),
  dotActivity: (signal?: AbortSignal) =>
    fetch("/api/dot/activity", { signal }).then((r) => json<import("./types").DotActivitySnapshot>(r)),
  stopBotWork: (workRef: string) =>
    fetch(`/api/bots/works/${encodeURIComponent(workRef)}/stop`, { method: "POST" })
      .then((r) => json<{ ok: boolean; stoppedCount: number; stoppedRefs: string[] }>(r)),
  answerBotWork: (workRef: string, answer: string) =>
    fetch(`/api/bots/works/${encodeURIComponent(workRef)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer }),
    }).then((r) => json<{ ok: boolean; workRef: string }>(r)),
  dotVoiceStatus: (signal?: AbortSignal) =>
    fetch("/api/dot/voice/status", { signal }).then((r) => json<import("./types").DotVoiceStatus>(r)),
  dotVoicePackStatus: (signal?: AbortSignal) =>
    fetch("/api/dot/voice-pack/status", { signal }).then((r) => json<import("./types").VoicePackStatus>(r)),
  dotVoicePackInstall: () =>
    fetch("/api/dot/voice-pack/install", { method: "POST" }).then((r) => json<import("./types").VoicePackStatus>(r)),
  dotVoicePackStart: (profile?: string) =>
    fetch("/api/dot/voice-pack/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(profile ? { profile } : {}),
    }).then((r) => json<import("./types").VoicePackStatus>(r)),
  dotVoicePackStop: () =>
    fetch("/api/dot/voice-pack/stop", { method: "POST" }).then((r) => json<import("./types").VoicePackStatus>(r)),
  dotVoiceInject: (input: { botId?: string; text: string; requestReply?: boolean }) =>
    fetch("/api/dot/voice/inject", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ injected: boolean }>(r)),
  triggerBotOnboarding: (botId: string, opts?: { force?: boolean; skipLlm?: boolean }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/proactive/onboarding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(opts ?? {}),
    }).then((r) => json<{ started: boolean; greeted: boolean; sessionId?: string; bot: BotProfile }>(r)),
  checkBotProactive: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/proactive/check`, { method: "POST" })
      .then((r) => json<{ outcome: "updated" | "nothing_new" | "skipped" | "error"; summary: string; bot: BotProfile }>(r)),
  deleteBot: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  ensureBotSession: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/session`, { method: "POST" })
      .then((r) => json<{ sessionId: string }>(r)).then((res) => res.sessionId),
  socialTabStatus: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/social-tab`, { headers: { "x-chorux-social-tab": "1" } })
      .then((r) => json<{
        connected: boolean;
        offers: Array<{ id: string; site: string; url?: string; title?: string; cookieCount?: number; mode?: "handoff" | "snapshot" }>;
        imported?: Array<{ site: string; host: string; url: string; title?: string; cookieCount: number; canShare?: boolean; importedAt: number }>;
      }>(r)),
  acceptSocialTab: (botId: string, offerId: string, teamAccess?: "read" | "act", shareUrl?: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/social-tab`, {
      method: "POST",
      headers: { "x-chorux-social-tab": "1", "content-type": "application/json" },
      body: JSON.stringify({ offerId, teamAccess, shareUrl }),
    }).then((r) => json<{
      connected: boolean;
      mode?: "browser_import" | "legacy_read_only";
      sessionId?: string;
      imported?: { site: string; url: string; title?: string; cookieCount: number };
    }>(r)),
  revokeSocialTab: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/social-tab`, { method: "DELETE", headers: { "x-chorux-social-tab": "1" } })
      .then((r) => json<{ ok: boolean }>(r)),
  runBot: (botId: string, input: { message?: string; useChromeTab?: boolean; mode?: "auto" | "research" | "agent"; attachments?: Attachment[] }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<{ sessionId: string; url?: string; mode?: string; steered?: boolean }>(r)),
  ensureChief: () =>
    fetch("/api/bots/ensure-chief", { method: "POST" })
      .then((r) => json<{ bot: BotProfile }>(r)).then((res) => res.bot),
  ensureDot: () =>
    fetch("/api/dot/ensure", { method: "POST" })
      .then((r) => json<{ bot: BotProfile }>(r)).then((res) => res.bot),
  botMemory: (botId: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/memory`, { signal })
      .then((r) => json<import("./types").BotMemorySnapshot>(r)),
  rememberBotMemory: (botId: string, input: { text: string; topic?: string; scope?: "bot" | "team"; pinned?: boolean }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/memory`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean; id?: string; text?: string; topic?: string }>(r)),
  forgetBotMemory: (botId: string, input: { query: string; topic?: string; scope?: "bot" | "team" }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/memory`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean }>(r)),
  botWorks: (botId: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/works`, { signal })
      .then((r) => json<{
        works: import("./types").BotWorkItem[];
        notes: Array<{ id: string; fromName: string; kind: string; workRef?: string; text: string; createdAt: number }>;
        subSessions?: import("./types").BotSubSessionSummary[];
      }>(r)),
  botSessionTrace: (sessionId: string, signal?: AbortSignal) =>
    fetch(`/api/bots/sessions/${encodeURIComponent(sessionId)}/trace`, { signal })
      .then((r) => json<import("./types").BotSessionTrace>(r)),
  botGroups: (signal?: AbortSignal) =>
    fetch("/api/bots/groups", { signal })
      .then((r) => json<{ groups: import("./types").BotGroup[] }>(r)).then((res) => res.groups),
  createBotGroup: (input: {
    name?: string; members: string[]; adminId?: string; notice?: string; mode?: import("./types").BotGroupReplyMode; cwd?: string;
  }) =>
    fetch("/api/bots/groups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<{ group: import("./types").BotGroup }>(r)).then((res) => res.group),
  patchBotGroup: (groupId: string, patch: {
    name?: string; notice?: string | null; mode?: import("./types").BotGroupReplyMode;
    members?: string[]; addMembers?: string[]; removeMembers?: string[]; adminId?: string | null; cwd?: string | null;
  }) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    }).then((r) => json<{ group: import("./types").BotGroup }>(r)).then((res) => res.group),
  deleteBotGroup: (groupId: string) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" })
      .then((r) => json<{ ok: boolean }>(r)),
  ensureGroupSession: (groupId: string) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/session`, { method: "POST" })
      .then((r) => json<{ sessionId: string; group: import("./types").BotGroup }>(r)),
  runBotGroup: (groupId: string, input: { message?: string; attachments?: Attachment[] }) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/run`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ started: boolean; sessionId: string }>(r)),
  stopBotGroup: (groupId: string) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/stop`, { method: "POST" })
      .then((r) => json<{ stopped: boolean }>(r)),
  updateGroupTodos: (groupId: string, input: {
    action: "list" | "add" | "check" | "remove" | "clear"; text?: string; id?: string; done?: boolean;
  }) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/todos`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ todos: import("./types").BotGroupTodo[]; group: import("./types").BotGroup }>(r)),
  groupMemory: (groupId: string, signal?: AbortSignal) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/memory`, { signal })
      .then((r) => json<import("./types").BotMemorySnapshot>(r)),
  rememberGroupMemory: (groupId: string, input: { text: string; topic?: string; scope?: "group" | "team"; pinned?: boolean }) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/memory`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean; id?: string; text?: string; topic?: string }>(r)),
  forgetGroupMemory: (groupId: string, input: { query: string; topic?: string; scope?: "group" | "team" }) =>
    fetch(`/api/bots/groups/${encodeURIComponent(groupId)}/memory`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean }>(r)),
  telegramBridge: (signal?: AbortSignal) =>
    fetch("/api/bots/connectors/telegram/bridge", { headers: integrationHeaders, signal })
      .then((r) => json<{ bridge: import("./types").TelegramBridgeConfig }>(r)).then((res) => res.bridge),
  configureTelegramBridge: (patch: Partial<import("./types").TelegramBridgeConfig>) =>
    fetch("/api/bots/connectors/telegram/bridge", {
      method: "POST", headers: integrationHeaders, body: JSON.stringify(patch),
    }).then((r) => json<{ bridge: import("./types").TelegramBridgeConfig }>(r)).then((res) => res.bridge),
  botWatch: (id: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/watch`, { signal })
      .then((r) => json<{ watch: import("./types").BotWatch | null }>(r)).then(({ watch }) => watch),
  saveBotWatch: (id: string, input: Pick<import("./types").BotWatch, "url" | "intervalMinutes" | "enabled" | "instruction" | "autoAnalyze">) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/watch`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<{ watch: import("./types").BotWatch }>(r)).then(({ watch }) => watch),
  checkBotWatch: (id: string) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/watch/check`, { method: "POST" })
      .then((r) => json<{ watch: import("./types").BotWatch | null }>(r)).then(({ watch }) => watch),
  botSummary: (id: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/summary`, { signal })
      .then((r) => json<import("./types").BotWeeklySummary>(r)),
  botSkills: (id: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/skills`, { signal })
      .then((r) => json<{ skills: Array<{ name: string; description: string; path: string; pluginId?: string }> }>(r))
      .then((res) => res.skills),
  saveBotSkill: (id: string, input: { name: string; description?: string; prompt: string }) =>
    fetch(`/api/bots/${encodeURIComponent(id)}/skills`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ skill: { name: string; description: string; path: string } }>(r)).then((res) => res.skill),
  botRoutines: (botId: string, signal?: AbortSignal) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/routines`, { signal })
      .then((r) => json<{ routines: import("./types").Automation[] }>(r)).then(({ routines }) => routines),
  botAutomations: (signal?: AbortSignal) =>
    fetch("/api/bots/automations", { signal })
      .then((r) => json<{
        automations: Array<import("./types").Automation & {
          botId: string;
          botName: string;
          botRole: string;
          botAppearance: import("../../../packages/core/src/bot-identity").BotAppearance;
        }>;
        proactive: Array<{
          botId: string;
          botName: string;
          botRole: string;
          botAppearance: import("../../../packages/core/src/bot-identity").BotAppearance;
          enabled: boolean;
          intervalMinutes: number;
          focus?: string;
          lastCheckedAt?: number;
          lastProactiveAt?: number;
          lastOutcome?: string;
        }>;
      }>(r)),
  createBotRoutine: (botId: string, input: {
    missionKind?: "goal" | "monitor";
    name: string; prompt: string; scheduleKind: import("./types").AutomationScheduleKind; scheduleTime: string;
    cron?: string | null; precheck?: string | null; enabled?: boolean;
  }) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/routines`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      .then((r) => json<{ routine: import("./types").Automation }>(r)).then(({ routine }) => routine),
  patchBotRoutine: (botId: string, routineId: string, patch: Partial<{
    name: string; prompt: string; scheduleKind: import("./types").AutomationScheduleKind; scheduleTime: string;
    cron: string | null; precheck: string | null; enabled: boolean;
  }>) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    }).then((r) => json<{ routine: import("./types").Automation }>(r)).then(({ routine }) => routine),
  deleteBotRoutine: (botId: string, routineId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}`, { method: "DELETE" })
      .then((r) => json<{ ok: boolean }>(r)),
  continueBotBrowser: (botId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/browser/continue`, { method: "POST" })
      .then(r => json<{ resumed: boolean }>(r)),
  runBotRoutine: (botId: string, routineId: string) =>
    fetch(`/api/bots/${encodeURIComponent(botId)}/routines/${encodeURIComponent(routineId)}/run`, { method: "POST" })
      .then((r) => json<{ started: boolean }>(r)),
  connectors: (signal?: AbortSignal) =>
    fetch("/api/connectors", { headers: integrationHeaders, signal })
      .then((r) => json<{ connectors: import("./types").BotConnectorPublic[]; browserAvailable: boolean; platform: string }>(r)),
  createCustomConnector: (input: { label: string; loginUrl: string; botId?: string }) =>
    fetch("/api/connectors/custom", {
      method: "POST", headers: integrationHeaders, body: JSON.stringify(input),
    }).then((r) => json<{ connector: import("./types").BotConnectorPublic }>(r)).then(({ connector }) => connector),
  connectConnector: (id: string, input: { mode?: string; token?: string; botId?: string; access?: import("./types").BotConnectorAccess }) =>
    fetch(`/api/connectors/${encodeURIComponent(id)}/connect`, {
      method: "POST", headers: integrationHeaders, body: JSON.stringify(input),
    }).then((r) => json<{ connector: import("./types").BotConnectorPublic }>(r)).then(({ connector }) => connector),
  patchConnector: (id: string, patch: { inheritTeam?: boolean; teamAccess?: "read" | "act" | null; botId?: string; access?: import("./types").BotConnectorAccess | null; defaultAccess?: import("./types").BotConnectorAccess }) =>
    fetch(`/api/connectors/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: integrationHeaders, body: JSON.stringify(patch),
    }).then((r) => json<{ connector: import("./types").BotConnectorPublic }>(r)).then(({ connector }) => connector),
  testConnector: (id: string) =>
    fetch(`/api/connectors/${encodeURIComponent(id)}/test`, { method: "POST", headers: integrationHeaders })
      .then((r) => json<{ ok: boolean; verified?: boolean; summary: string; connector: import("./types").BotConnectorPublic }>(r)),
  disconnectConnector: (id: string) =>
    fetch(`/api/connectors/${encodeURIComponent(id)}/disconnect`, { method: "POST", headers: integrationHeaders })
      .then((r) => json<{ connector: import("./types").BotConnectorPublic }>(r)).then(({ connector }) => connector),
  deleteConnector: (id: string) =>
    fetch(`/api/connectors/${encodeURIComponent(id)}`, { method: "DELETE", headers: integrationHeaders })
      .then((r) => json<{ ok: boolean }>(r)),
  stats: () => fetch("/api/stats").then((r) => json<Stats>(r)),
  session: (id: string, view: "recent" | "meta" = "recent", signal?: AbortSignal) =>
    fetch(`/api/sessions/${id}?view=${view}`, { signal }).then((r) => json<SessionDetail>(r)),
  history: (id: string, cursor: { before?: string; through?: string; around?: string }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (cursor.before) params.set("before", cursor.before);
    if (cursor.through) params.set("through", cursor.through);
    if (cursor.around) params.set("around", cursor.around);
    return fetch(`/api/sessions/${id}/history?${params}`, { signal }).then((r) => json<{ messages: ChatMessage[]; before?: string }>(r));
  },
  chatSearch: (query: string, signal: AbortSignal, workspace: "harness" | "bots") =>
    fetch(`/api/chat-search?q=${encodeURIComponent(query)}&workspace=${workspace}`, { signal }).then((r) => json<Array<{
      sessionId: string; messageId: string; title: string; cwd: string; snippet: string;
    }>>(r)),
  toolOutput: (sessionId: string, messageId: string, toolId: string, signal?: AbortSignal) =>
    fetch(`/api/sessions/${sessionId}/tool-output/${messageId}/${toolId}`, { signal })
      .then((r) => json<Extract<ChatMessage["parts"][number], { type: "tool_result" }>>(r)),
  replayBrowserCheck: (id: string, messageId: string, toolId: string) =>
    fetch(`/api/sessions/${id}/tool-output/${messageId}/${toolId}/replay`, {
      method: "POST", headers: { "x-chorux-browser-smoke": "1" },
    }).then((r) => json<Extract<ChatMessage["parts"][number], { type: "tool_result" }>>(r)),
  persona: (id: string) => fetch(`/api/sessions/${id}/persona`).then((r) => json<{ files: { agent: string; memory: string }; templates: Array<{ id: string; label: string; description: string; content: string }> }>(r)),
  savePersona: (id: string, payload: { agent?: string; memory?: string; template?: string }) =>
    fetch(`/api/sessions/${id}/persona`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
      .then((r) => json<{ files: { agent: string; memory: string } }>(r)),
  skillPacks: (id: string) => fetch(`/api/sessions/${id}/skillpacks`).then((r) => json<{
    catalog: import("./types").SkillPackCatalogEntry[];
    catalogSignature?: { keyId: string; revision: number };
    catalogError?: string;
    installed: import("./types").InstalledSkillPack[];
    guides: Array<{ topic: string; version: string; title?: string }>;
  }>(r)),
  previewSkillPack: (id: string, target: import("./types").SkillPackTarget) =>
    fetch(`/api/sessions/${id}/skillpacks/preview`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target }) })
      .then((r) => json<import("./types").SkillPackReview>(r)),
  installSkillPack: (id: string, target: import("./types").SkillPackTarget, reviewDigest: string) =>
    fetch(`/api/sessions/${id}/skillpacks/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target, reviewDigest }) })
      .then((r) => json<unknown>(r)),
  uninstallSkillPack: (id: string, target: import("./types").SkillPackTarget) =>
    fetch(`/api/sessions/${id}/skillpacks/uninstall`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target }) })
      .then((r) => json<unknown>(r)),
  shareSkillPack: (id: string, target: import("./types").SkillPackTarget) =>
    fetch(`/api/sessions/${id}/skillpacks/share`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target }) })
      .then((r) => json<import("./types").SkillPackShare>(r)),
  reviewSharedSkillPack: (id: string, token: string) =>
    fetch(`/api/sessions/${id}/skillpacks/shared/${encodeURIComponent(token)}`).then((r) => json<{ target: import("./types").SkillPackTarget; digest: string; expiresAt: string; review: import("./types").SkillPackReview }>(r)),
  installSharedSkillPack: (id: string, token: string, reviewDigest: string) =>
    fetch(`/api/sessions/${id}/skillpacks/shared/${encodeURIComponent(token)}/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reviewDigest }) })
      .then((r) => json<unknown>(r)),
  revokeSharedSkillPack: (id: string, token: string) =>
    fetch(`/api/sessions/${id}/skillpacks/shared/${encodeURIComponent(token)}/revoke`, { method: "POST" }).then((r) => json<{ revoked: boolean }>(r)),
  plugins: (id: string) => fetch(`/api/sessions/${id}/plugins`).then((r) => json<{
    installed: import("./types").InstalledPlugin[];
    catalog: Array<{ id: string; version: string; source: { url: string; commit: string }; contentHash: string }>;
    catalogSignature?: { keyId: string; revision: number };
    catalogError?: string;
    contributions: { themes: Array<{ pluginId: string; variables: Record<string, string> }>; commands: unknown[]; skills: unknown[] };
  }>(r)),
  preparePlugin: (id: string, source: unknown, catalogEntry?: unknown) =>
    fetch(`/api/sessions/${id}/plugins/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source, catalogEntry }) })
      .then((r) => json<import("./types").PluginReview>(r)),
  installPlugin: (id: string, source: unknown, catalogEntry?: unknown, reviewedContentHash?: string, reviewedHash?: string) =>
    fetch(`/api/sessions/${id}/plugins/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source, catalogEntry, reviewedContentHash, reviewedHash }) })
      .then((r) => json<import("./types").InstalledPlugin>(r)),
  enablePlugin: (id: string, pluginId: string, contentHash: string) =>
    fetch(`/api/sessions/${id}/plugins/enable`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: pluginId, contentHash }) })
      .then((r) => json<import("./types").InstalledPlugin>(r)),
  disablePlugin: (id: string, pluginId: string) =>
    fetch(`/api/sessions/${id}/plugins/disable`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: pluginId }) })
      .then((r) => json<import("./types").InstalledPlugin>(r)),
  updatePlugin: (id: string, pluginId: string, source: unknown, options: { catalogEntry?: unknown; reviewedHash?: string } = {}) =>
    fetch(`/api/sessions/${id}/plugins/update`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: pluginId, source, ...options, approve: Boolean(options.reviewedHash) }),
    })
      .then((r) => json<{ plugin: import("./types").InstalledPlugin; review: import("./types").PluginReview; reprompt: boolean; reasons: string[]; applied: boolean }>(r)),
  uninstallPlugin: (id: string, pluginId: string) =>
    fetch(`/api/sessions/${id}/plugins/uninstall`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: pluginId }) })
      .then((r) => json<{ ok: boolean }>(r)),
  worktrees: (id: string) => fetch(`/api/sessions/${id}/worktrees`).then((r) => json<{
    refs: string[];
    config?: { baseRef?: string; sharedDirectories: Array<{ path: string; mode: string }>; includePaths: string[]; setupHook?: { command: string; timeoutMs?: number } };
    baseRef: string | null;
    conflicts?: { inMerge: boolean; conflicts: Array<{ path: string; kind: string; binary: boolean; stages: { base?: string; ours?: string; theirs?: string } }> };
    jobs: Array<{ id: string; state: string; progress?: string; error?: string; result?: { path: string; branch: string } }>;
  }>(r)),
  saveWorktreeBaseRef: (id: string, baseRef: string) =>
    fetch(`/api/sessions/${id}/worktrees/base-ref`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseRef }) }).then((r) => json<{ ok: boolean }>(r)),
  createWorktree: (id: string, worktreeId: string, startFrom?: string) =>
    fetch(`/api/sessions/${id}/worktrees/create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: worktreeId, startFrom }) }).then((r) => json<unknown>(r)),
  resolveWorktreeConflict: (id: string, path: string, resolution: unknown) =>
    fetch(`/api/sessions/${id}/worktrees/resolve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, resolution }) }).then((r) => json<unknown>(r)),
  continueWorktreeMerge: (id: string, message?: string) =>
    fetch(`/api/sessions/${id}/worktrees/continue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) }).then((r) => json<unknown>(r)),
  updateWorkerStatus: (id: string, workerId: string, status: "todo" | "in-review" | "done", note: string) =>
    fetch(`/api/sessions/${id}/swarm/workers/${encodeURIComponent(workerId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status, note }) }).then((r) => json<{ worker: import("./types").SwarmWorker }>(r)),
  live: (id: string) => fetch(`/api/sessions/${id}/live`).then((r) => json<{
    sequence: number;
    progress?: import("./types").RunProgress;
    liveUsage?: import("./types").LiveRunUsage | null;
    usage?: import("./types").SessionUsage;
    running: boolean;
    activeTools: import("./types").LiveTool[];
    ask: import("./types").AskRequest | null;
    approval: import("./types").ApprovalRequest | null;
    background: import("./types").BackgroundTask[];
    swarm?: import("./types").SwarmRun | null;
  }>(r)),
  createSession: (input: { cwd?: string; title?: string; draft?: boolean; mode?: import("./types").SessionMode }) =>
    fetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) => json<Session>(r)),
  sessionImports: (signal?: AbortSignal) =>
    fetch("/api/session-imports", { signal, headers: { "x-chorux-session-import": "1" } })
      .then(json<SessionImportCatalog>),
  importSession: (input: { id: string; workspace?: string }) =>
    fetch("/api/session-imports", { method: "POST", headers: { "content-type": "application/json", "x-chorux-session-import": "1" }, body: JSON.stringify(input) })
      .then(json<{ session: Session; importedMessages: number }>),
  integrationCandidate: (runId: string, path?: string, signal?: AbortSignal) =>
    fetch(`/api/ultracode/${runId}/integration${path ? "?path=" + encodeURIComponent(path) : ""}`, { signal }).then(json<{
      integration: NonNullable<import("./types").SwarmRun["integration"]>; commit: string; diff: string; truncated: boolean; clean: boolean;
      verifying: boolean;
      conflicts: { inMerge: boolean; head?: string; mergeHead?: string; conflicts: Array<{
        path: string; kind: string; binary: boolean; stages: Partial<Record<"base" | "ours" | "theirs", string>>;
      }> };
      versions?: { path: string; editable: boolean; text: Record<"base" | "ours" | "theirs", string | null> };
    }>),
  integrationPrDraft: (runId: string) =>
    fetch(`/api/ultracode/${runId}/integration/pr-draft`).then(json<{ title: string; body: string }>),
  applyIntegration: (runId: string, commit: string) =>
    fetch(`/api/ultracode/${runId}/integration/apply`, {
      method: "POST", headers: { "content-type": "application/json", "x-chorux-integration-apply": "1" },
      body: JSON.stringify({ commit }),
    }).then(json<{ integration: import("./types").SwarmRun["integration"] }>),
  resolveIntegrationConflict: (runId: string, resolution: {
    head?: string; mergeHead?: string; path?: string; choose?: "base" | "ours" | "theirs"; content?: string; finish?: boolean;
  }) => fetch(`/api/ultracode/${runId}/integration/resolve`, {
    method: "POST", headers: { "content-type": "application/json", "x-chorux-integration-apply": "1" },
    body: JSON.stringify(resolution),
  }).then(json<unknown>),
  verifyIntegration: (runId: string, commit: string) =>
    fetch(`/api/ultracode/${runId}/integration/verify`, {
      method: "POST", headers: { "content-type": "application/json", "x-chorux-integration-apply": "1" },
      body: JSON.stringify({ commit }),
    }).then(json<{ started: boolean }>),
  recordPerformance: (metric: ClientPerformanceMetric, ms: number) => {
    void fetch("/api/performance", {
      method: "POST", headers: { "content-type": "application/json", "x-chorux-performance": "1" },
      body: JSON.stringify({ metric, ms }), keepalive: true,
    }).catch(() => undefined);
  },
  projectPolicy: (id: string, signal?: AbortSignal) =>
    fetch(`/api/sessions/${id}/project-policy`, { signal }).then(json<ProjectPolicyView>),
  saveProjectPolicy: (id: string, policy: ProjectPolicy) =>
    fetch(`/api/sessions/${id}/project-policy`, {
      method: "PUT", headers: { "content-type": "application/json", "x-chorux-project-policy": "1" }, body: JSON.stringify(policy),
    }).then(json<ProjectPolicyView>),
  patchSession: (id: string, patch: { title?: string; effort?: Effort; model?: string; providerId?: string; chatGptReasoning?: ChatGptReasoning | null; archived?: boolean; unread?: boolean; permissions?: import("./types").PermissionMode; mode?: import("./types").SessionMode; meta?: { ultracodeArmed?: boolean } }) =>
    fetch(`/api/sessions/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<Session>(r)),
  createWorkspace: (path: string) =>
    fetch("/api/workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).then((r) => json<{ cwd: string }>(r)),
  chooseFolder: (purpose?: "skill" | "plugin") =>
    fetch(purpose ? `/api/dialog/folder?purpose=${purpose}` : "/api/dialog/folder", { method: "POST" }).then((r) => json<{ cwd?: string; cancelled?: boolean }>(r)),
  deleteSession: (id: string) => fetch(`/api/sessions/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  forkSession: (id: string) => fetch(`/api/sessions/${id}/fork`, { method: "POST" }).then((r) => json<Session>(r)),
  forkAtMessage: (id: string, messageId: string) =>
    fetch(`/api/sessions/${id}/fork-at/${messageId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) }).then((r) => json<Session>(r)),
  editMessage: (id: string, messageId: string, text: string) =>
    fetch(`/api/sessions/${id}/messages/${messageId}/edit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).then((r) => json<{ ok: boolean }>(r)),
  pinMessage: (id: string, messageId: string, pinned: boolean) =>
    fetch(`/api/sessions/${id}/messages/${messageId}/pin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pinned }) }).then((r) => json<{ ok: boolean }>(r)),
  reactMessage: (id: string, messageId: string, reaction: string) =>
    fetch(`/api/sessions/${id}/messages/${messageId}/reaction`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reaction }) }).then((r) => json<{ ok: boolean; reactions: Record<string, number> }>(r)),
  backgroundStop: (id: string, taskId: string) =>
    fetch(`/api/sessions/${id}/background/${taskId}/stop`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  backgroundStart: (id: string, command: string) =>
    fetch(`/api/sessions/${id}/background/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command }) }).then((r) => json<{ task: { id: string; command: string } }>(r)),
  macPermissions: () => fetch("/api/permissions/macos").then((r) => json<{
    macOS: boolean;
    screenRecording: boolean;
    browser: boolean;
    items?: import("./types").MacOsPermissionItem[];
  }>(r)),
  openMacPermissions: (pane: string) => fetch("/api/permissions/macos", {
    method: "POST", headers: { "content-type": "application/json", "x-chorux-macos": "1" }, body: JSON.stringify({ pane }),
  }).then((r) => json<{ ok: boolean }>(r)),
  permissions: () => fetch("/api/permissions").then((r) => json<import("./types").PermissionsInfo>(r)),
  routes: () => fetch("/api/routes").then((r) => json<Record<string, Partial<RouteSlot>>>(r)),
  recentModels: () => fetch("/api/recent-models").then((r) => json<string[]>(r)),
  plan: () => fetch("/api/plan").then((r) => json<import("./types").PlanConfig>(r)),
  accounts: () => fetch("/api/accounts").then((r) => json<{
    active: string;
    accounts: Array<{
      id: string;
      label: string;
      model: string;
      default: boolean;
      todayTokens?: number;
      todayCostUsd?: number;
      todayRequests?: number;
      resetInMs?: number | null;
      isGoogle?: boolean;
      dailyResetInMs?: number | null;
      usageUrl?: string;
      limitRequests?: number;
      remainingRequests?: number;
      limitTokens?: number;
      remainingTokens?: number;
    }>;
  }>(r)),
  savePlan: (plan: import("./types").PlanConfig) =>
    fetch("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(plan) }).then((r) => json<import("./types").PlanConfig>(r)),
  fetchBotRouting: () =>
    fetch("/api/bot-routing").then((r) => json<{
      routing: import("./types").BotRoutingConfig;
      autoDefaults: Partial<Record<import("./types").BotModelTier, import("./types").BotTierBinding>>;
      catalog: Array<{ providerId: string; providerName?: string; protocol?: string; models: string[] }>;
    }>(r)),
  saveBotRouting: (cfg: import("./types").BotRoutingConfig) =>
    fetch("/api/bot-routing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cfg) }).then((r) => json<{
      routing: import("./types").BotRoutingConfig;
      autoDefaults: Partial<Record<import("./types").BotModelTier, import("./types").BotTierBinding>>;
    }>(r)),
  usageWindow: () => fetch("/api/usage-window").then((r) => json<import("./types").UsageWindow>(r)),
  workspaceFiles: (id: string, query: string, signal: AbortSignal) =>
    fetch(`/api/sessions/${id}/workspace-files?q=${encodeURIComponent(query)}`, { signal }).then((r) => json<Array<{ path: string; name: string }>>(r)),
  diagnostics: (id: string) =>
    fetch(`/api/sessions/${id}/diagnostics`).then((r) => json<{ errors: number; warnings: number; topFile?: string }>(r)),
  affectedTests: (id: string) =>
    fetch(`/api/sessions/${id}/affected-tests`).then((r) => json<{ changedFiles: string[]; testFiles: string[]; runner: string; suggestedCommand: string | null }>(r)),
  ecosystemScan: (id: string) =>
    fetch(`/api/sessions/${id}/ecosystem/scan`).then((r) => json<{
      rules: Array<{ path: string; label: string; bytes: number; imported: boolean }>;
      skills: Array<{ name: string; path: string; folder: string; source: string; alreadyInstalled: boolean }>;
      mcp: Array<{ path: string; name: string; status: string }>;
    }>(r)),
  ecosystemImport: (id: string, opts: { rules?: boolean; skills?: boolean; mcp?: boolean }) =>
    fetch(`/api/sessions/${id}/ecosystem/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts) })
      .then((r) => json<{ importedRules: string[]; importedSkills: string[]; importedMcp: string[]; skipped: string[] }>(r)),
  draftSkillFromSession: (id: string) =>
    fetch(`/api/sessions/${id}/skills/draft-from-session`, { method: "POST" })
      .then((r) => json<{ slug: string; name: string; description: string; content: string }>(r)),
  saveSkillFromStudio: (id: string, payload: { slug: string; content: string }) =>
    fetch(`/api/sessions/${id}/skills/save`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
      .then((r) => json<{ skill: { name: string; description: string; path: string } }>(r)),
  file: (path: string, sessionId?: string) => fetch(`/api/file?path=${encodeURIComponent(path)}${sessionId ? "&session=" + encodeURIComponent(sessionId) : ""}`).then((r) => json<import("./types").FileView>(r)),
  voiceStatus: () => fetch("/api/voice/status").then((r) => json<import("./types").VoiceStatus>(r)),
  voiceStart: () => fetch("/api/voice/start", { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  voiceDictationStart: () => fetch("/api/voice/dictation/start", { method: "POST" }).then((r) => json<{ ok?: boolean; error?: string }>(r)),
  voiceDictationStop: (language?: string) =>
    fetch("/api/voice/dictation/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ language }) })
      .then((r) => json<{ text?: string; error?: string }>(r)),
  voiceTranscribe: async (blob: Blob, language?: string) => {
    const form = new FormData();
    form.append("audio", blob, "recording.webm");
    if (language) form.append("language", language);
    return fetch("/api/voice/transcribe", { method: "POST", body: form }).then((r) => json<{ text: string }>(r));
  },
  reveal: (path: string) =>
    fetch("/api/reveal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).then((r) => json<{ ok: boolean }>(r)),
  automations: () => fetch("/api/automations").then((r) => json<import("./types").Automation[]>(r)),
  createAutomation: (input: Partial<import("./types").Automation> & { webhook?: boolean; rotateWebhook?: boolean; disableWebhook?: boolean }) =>
    fetch("/api/automations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) => json<import("./types").Automation>(r)),
  patchAutomation: (id: string, patch: Partial<import("./types").Automation> & { webhook?: boolean; rotateWebhook?: boolean; disableWebhook?: boolean }) =>
    fetch(`/api/automations/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<import("./types").Automation>(r)),
  deleteAutomation: (id: string) => fetch(`/api/automations/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  runAutomation: (id: string) => fetch(`/api/automations/${id}/run`, { method: "POST" }).then((r) => json<{ started: boolean }>(r)),
  saveRoutes: (routes: Record<string, Partial<RouteSlot>>) =>
    fetch("/api/routes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(routes) }).then((r) => json<Record<string, RouteSlot>>(r)),
  savePermissions: (mode: import("./types").PermissionMode) =>
    fetch("/api/permissions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ default: mode }) }).then((r) => json<import("./types").PermissionsInfo>(r)),
  attachmentStatus: (attachmentId: string) =>
    fetch(`/api/attachment-status/${attachmentId}`).then((r) => json<{ pending: boolean; attachment?: import("./types").Attachment }>(r)),
  children: (id: string) => fetch(`/api/sessions/${id}/children`).then((r) => json<SessionDetail["children"]>(r)),
  backgroundTasks: (id: string) => fetch(`/api/sessions/${id}/background`).then((r) => json<{ tasks: import("./types").BackgroundTask[] }>(r)),
  backgroundLog: (id: string, taskId: string) =>
    fetch(`/api/sessions/${id}/background/${taskId}/log?tail=120`).then((r) => json<{ log: string }>(r)),

  send: (id: string, payload: { text: string; attachments?: Attachment[]; effort?: Effort; orchestration?: import("@chorux/core").Orchestration; ultracode?: boolean }) =>
    fetch(`/api/sessions/${id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }).then((r) => json<{ started?: boolean; queued?: boolean }>(r)),
  steer: (id: string, text: string, attachments?: Attachment[]) =>
    fetch(`/api/sessions/${id}/steer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, attachments }) }).then((r) => json<{ queued: boolean }>(r)),
  resumeWork: (id: string) =>
    fetch(`/api/sessions/${id}/resume-work`, { method: "POST" }).then((r) => json<{ started: boolean }>(r)),
  openBrowser: (sessionId: string, url: string, opts?: { tab?: string; label?: string; connector?: string; attentionReason?: string }) =>
    fetch(`/api/sessions/${sessionId}/browser/open`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, ...opts }),
    }).then((r) => json<{ state: import("./types").BrowserLiveState }>(r)),
  browserInput: (sessionId: string, command: Record<string, unknown>) =>
    fetch(`/api/sessions/${sessionId}/browser/input`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
    }).then((r) => json<{ ok: boolean; state?: import("./types").BrowserLiveState; screenshotPath?: string }>(r)),
  botBrowsers: () =>
    fetch("/api/bots/browsers").then((r) => json<{ browsers: Record<string, import("./types").BrowserLiveState> }>(r)),
  abort: (id: string) => fetch(`/api/sessions/${id}/abort`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  answer: (id: string, request: AskRequest, answers: string[]) =>
    fetch(`/api/sessions/${id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: request.requestId, answers }) }).then((r) => json<{ ok: boolean }>(r)),
  approve: (
    id: string,
    requestId: string,
    decisionOrApproved: boolean | "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) => {
    const decision = typeof decisionOrApproved === "boolean"
      ? (decisionOrApproved ? "once" : "deny")
      : decisionOrApproved;
    const approved = decision !== "deny";
    return fetch(`/api/sessions/${id}/approval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, approved, decision, pattern: opts?.pattern, trustPath: opts?.trustPath }),
    }).then((r) => json<{ ok: boolean }>(r));
  },

  upload: async (sessionId: string, files: Array<{ file: File; path: string }>): Promise<Attachment[]> => {
    const form = new FormData();
    for (const item of files) form.append("file", item.file, item.file.name);
    form.append("paths", JSON.stringify(files.map((f) => f.path)));
    return fetch(`/api/sessions/${sessionId}/upload`, { method: "POST", body: form })
      .then((r) => json<{ attachments: Attachment[] }>(r))
      .then((r) => r.attachments);
  },
  textAttachment: (sessionId: string, text: string, name: string) =>
    fetch(`/api/sessions/${sessionId}/attachments/text`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, name }) })
      .then((r) => json<{ attachment: Attachment }>(r)).then((r) => r.attachment),
  folderAttachment: (sessionId: string, path: string) =>
    fetch(`/api/sessions/${sessionId}/attachments/folder`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) })
      .then((r) => json<{ attachment: Attachment }>(r)).then((r) => r.attachment),

  checkpoints: (id: string) => fetch(`/api/sessions/${id}/checkpoints`).then((r) => json<Checkpoint[]>(r)),
  restore: (checkpointId: string) => fetch(`/api/checkpoints/${checkpointId}/restore`, { method: "POST" }).then((r) => json<{ ok: boolean; result: string }>(r)),
  diff: (id: string) => fetch(`/api/sessions/${id}/diff`).then((r) => json<{ diff: string; files: string[] }>(r)),

  goals: (id: string) => fetch(`/api/sessions/${id}/goals`).then((r) => json<{ active: Goal | null }>(r)),
  startGoal: (id: string, input: { condition: string; verifyCommand?: string; maxTurns?: number; maxBudgetUsd?: number }) =>
    fetch(`/api/sessions/${id}/goals`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) => json<{ goal: Goal }>(r)),
  goalAction: (goalId: string, action: "pause" | "resume" | "stop") =>
    fetch(`/api/goals/${goalId}/${action}`, { method: "POST" }).then((r) => json<Goal>(r)),

  workflows: () => fetch("/api/workflows").then((r) => json<Array<{ name: string; description?: string }>>(r)),
  saveWorkflow: (input: { name: string; script: string; description?: string }) =>
    fetch("/api/workflows", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) => json<{ ok: boolean }>(r)),

  previewErrors: (id: string, errors: string[]) =>
    fetch(`/api/sessions/${id}/preview-errors`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ errors }) }).then((r) => json<{ ok: boolean }>(r)),

  runInlineBash: (sessionId: string, command: string) =>
    runInlineBash(sessionId, command),
  saveMemoryFact: (sessionId: string, fact: string) =>
    saveMemoryFact(sessionId, fact),
  rewind: (sessionId: string, opts: { checkpointId?: string; messageId?: string; scope: "both" | "code" | "chat" }) =>
    rewindSession(sessionId, opts),
  redoRewind: (sessionId: string) =>
    redoRewind(sessionId),
  btw: (sessionId: string, question: string) =>
    askBtw(sessionId, question),
  contextBreakdown: (sessionId: string) =>
    contextBreakdown(sessionId),
  pruneContext: (sessionId: string) =>
    pruneContextOutputs(sessionId),
  permissionRules: () => permissionRules(),
  addPermissionRule: (pattern: string, scope: "global" | "workspace" = "global", cwd?: string, note?: string) =>
    addPermissionRule(pattern, scope, cwd, note),
  removePermissionRule: (id: string) => removePermissionRule(id),
  addTrustedPath: (path: string) => addTrustedPath(path),
  removeTrustedPath: (path: string) => removeTrustedPath(path),
  insights: (days = 30) => fetchInsights(days),

  browserRecording: (id: string) =>
    fetch(`/api/sessions/${id}/browser/recording`).then((r) => json<{ active: boolean; recording: import("./types").TeachRecording | null }>(r)),
  browserRecordingStart: (id: string, title?: string) =>
    fetch(`/api/sessions/${id}/browser/recording/start`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(title ? { title } : {}),
    }).then((r) => json<{ active: boolean; recording: import("./types").TeachRecording }>(r)),
  browserRecordingStop: (id: string) =>
    fetch(`/api/sessions/${id}/browser/recording/stop`, { method: "POST" }).then((r) => json<{ active: boolean; recording: import("./types").TeachRecording | null }>(r)),
  browserRecordingCompile: (id: string, input: { name?: string; description?: string } = {}) =>
    fetch(`/api/sessions/${id}/browser/recording/compile`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }).then((r) => json<import("./types").CompiledSkill & { path: string }>(r)),

  vaultList: () => fetch("/api/vault/credentials").then((r) => json<import("./types").CredentialEntryPublic[]>(r)),
  vaultSave: (input: {
    id?: string;
    label: string;
    domains: string[];
    username: string;
    password?: string;
    clearPassword?: boolean;
    totpSecret?: string;
    clearTotp?: boolean;
    notes?: string;
  }) =>
    fetch("/api/vault/credentials", {
      method: "POST",
      headers: { "content-type": "application/json", "x-chorux-vault": "1" },
      body: JSON.stringify(input),
    }).then((r) => json<import("./types").CredentialEntryPublic>(r)),
  vaultDelete: (id: string) =>
    fetch(`/api/vault/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "x-chorux-vault": "1" },
    }).then((r) => json<{ ok: boolean }>(r)),
  vaultTotpPreview: (id: string) =>
    fetch(`/api/vault/credentials/${encodeURIComponent(id)}/totp-preview`, {
      method: "POST",
      headers: { "x-chorux-vault": "1" },
    }).then((r) => json<{ code: string; remainingSec: number }>(r)),

  power: () => fetch("/api/power").then((r) => json<{
    settings: import("./types").PowerSettings;
    status: import("./types").PowerStatus;
    wakeHistory: import("./types").WakeCatchUpRecord[];
    launchAgent: { supported: boolean; installed: boolean; plistPath: string };
  }>(r)),
  savePower: (patch: Partial<import("./types").PowerSettings>) =>
    fetch("/api/power", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<{
      settings: import("./types").PowerSettings;
      status: import("./types").PowerStatus;
      launchAgent: { supported: boolean; installed: boolean; plistPath: string };
    }>(r)),
  setLaunchAgent: (enabled: boolean) =>
    fetch("/api/runtime/launch-agent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-chorux-runtime": "1" },
      body: JSON.stringify({ enabled }),
    }).then((r) => json<{ installed: boolean; plistPath: string }>(r)),
  shutdownRuntime: () =>
    fetch("/api/runtime/shutdown", { method: "POST", headers: { "x-chorux-runtime": "1" } }).then((r) => json<{ shuttingDown: boolean }>(r)),

  computerConfig: () =>
    fetch("/api/computer/config").then((r) => json<{
      config: import("./types").ComputerUseConfig;
      nativeStatus: import("./types").ComputerNativeStatus;
    }>(r)),
  saveComputerConfig: (patch: import("./types").ComputerUseConfigPatch) =>
    fetch("/api/computer/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).then((r) => json<{ config: import("./types").ComputerUseConfig }>(r)),
  computerNativeStatus: (fresh = false) =>
    fetch(`/api/computer/native/status${fresh ? "?fresh=1" : ""}`).then((r) => json<import("./types").ComputerNativeStatus>(r)),
  computerRestartHelper: () =>
    fetch("/api/computer/native/restart-helper", { method: "POST" }).then((r) => json<import("./types").ComputerNativeStatus>(r)),
  computerNativeStop: () =>
    fetch("/api/computer/native/stop", { method: "POST" }).then((r) => json<{
      epoch: number;
      released: string[];
      error?: string;
    }>(r)),
  computerRequestPermissions: (payload: {
    accessibility?: boolean;
    screenRecording?: boolean;
    openPane?: "accessibility" | "screen";
  }) =>
    fetch("/api/computer/native/request-permissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).then((r) => json<{ ok: boolean; capabilities: import("./types").ComputerNativeStatus["capabilities"] }>(r)),
  computerOverlayDemo: (text?: string) =>
    fetch("/api/computer/native/overlay-demo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }).then((r) => json<{ ok: boolean; action: string; headless: boolean; error?: string }>(r)),
  computerInstantTest: (payload: { text: string; mode?: import("./types").ComputerInputMode; targetApp?: string }) =>
    fetch("/api/computer/instant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).then((r) => json<import("./types").ComputerInstantTestResult>(r)),

  watchers: () => fetch("/api/watchers").then((r) => json<{ watchers: import("./types").WatcherRecord[] }>(r)),
  createWatcher: (input: Record<string, unknown>) =>
    fetch("/api/watchers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) => json<import("./types").WatcherRecord>(r)),
  updateWatcher: (id: string, patch: Record<string, unknown>) =>
    fetch(`/api/watchers/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<import("./types").WatcherRecord>(r)),
  deleteWatcher: (id: string) =>
    fetch(`/api/watchers/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  checkWatcher: (id: string) =>
    fetch(`/api/watchers/${encodeURIComponent(id)}/check`, { method: "POST" }).then((r) => json<{ ok: boolean; changed?: boolean; inboxItem?: import("./types").InboxItemRecord; error?: string }>(r)),
  inbox: (status?: import("./types").InboxItemStatus) =>
    fetch(`/api/inbox${status ? `?status=${encodeURIComponent(status)}` : ""}`).then((r) => json<{ items: import("./types").InboxItemRecord[]; unreadCount: number }>(r)),
  updateInbox: (id: string, patch: { status: import("./types").InboxItemStatus }) =>
    fetch(`/api/inbox/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<import("./types").InboxItemRecord>(r)),
  deleteInbox: (id: string) =>
    fetch(`/api/inbox/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  actInbox: (id: string, botId?: string) =>
    fetch(`/api/inbox/${encodeURIComponent(id)}/act`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(botId ? { botId } : {}) }).then((r) => json<{ ok: boolean; sessionId?: string; item?: import("./types").InboxItemRecord }>(r)),
  chiefSnapshot: () =>
    fetch("/api/chief").then((r) => json<{
      settings: import("@chorux/core").ChiefOfStaffSettings;
      needsYouCount: number;
      items: import("@chorux/core").GroupedChiefItems;
      briefs: import("@chorux/core").ChiefBriefRecord[];
    }>(r)),
  chiefSaveSettings: (patch: Partial<import("@chorux/core").ChiefOfStaffSettings>) =>
    fetch("/api/chief/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<{ settings: import("@chorux/core").ChiefOfStaffSettings }>(r)),
  chiefLookNow: (kind: "morning" | "evening" | "manual" = "manual") =>
    fetch("/api/chief/look", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind }) }).then((r) => json<{
      settings: import("@chorux/core").ChiefOfStaffSettings;
      needsYouCount: number;
      items: import("@chorux/core").GroupedChiefItems;
      brief: import("@chorux/core").ChiefBriefRecord | null;
      newItemsCount: number;
    }>(r)),
  chiefWorkOnItem: (id: string, botId?: string) =>
    fetch(`/api/chief/items/${encodeURIComponent(id)}/work`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(botId ? { botId } : {}) }).then((r) => json<{ started: boolean; item: import("@chorux/core").ChiefItemRecord; sessionId?: string; error?: string }>(r)),
  chiefUpdateItem: (id: string, patch: { status?: import("@chorux/core").ChiefItemStatus; priority?: import("@chorux/core").ChiefItemPriority; snoozeUntil?: number }) =>
    fetch(`/api/chief/items/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }).then((r) => json<import("@chorux/core").ChiefItemRecord>(r)),
  chiefFeedback: (id: string, feedback: "useful" | "not_useful") =>
    fetch(`/api/chief/items/${encodeURIComponent(id)}/feedback`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ feedback }) }).then((r) => json<{ item: import("@chorux/core").ChiefItemRecord; settings: import("@chorux/core").ChiefOfStaffSettings }>(r)),
  boardTasks: () =>
    fetch("/api/board/tasks").then((r) => json<import("./types").BoardTasksResponse>(r)),
  createBoardTask: (input: {
    title: string;
    summary?: string;
    proposedAction?: string;
    priority?: "now" | "today";
    status?: "needs_you" | "being_handled" | "done" | "snoozed";
    botId?: string;
  }) =>
    fetch("/api/board/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ item: import("@chorux/core").ChiefItemRecord }>(r)),
  madeItems: (limit = 120) =>
    fetch(`/api/made?limit=${limit}`).then((r) => json<{ items: import("./types").MadeItem[] }>(r)),
  analytics: (days = 30) =>
    fetch(`/api/analytics?days=${days}`).then((r) => json<import("./types").AnalyticsReport>(r)),
  analyticsCsvUrl: (days = 30) => `/api/analytics/export.csv?days=${days}`,

  suggestions: (detail: SessionDetail): Suggestion[] => detail.suggestions ?? [],
  messages: (detail: SessionDetail): ChatMessage[] => detail.messages ?? [],
};

export function eventSource(sessionId: string): EventSource {
  return new EventSource(`/api/sessions/${sessionId}/events`);
}

export function browserStreamUrl(sessionId: string, mode: "live" | "thumb" = "live"): string {
  return `/api/sessions/${sessionId}/browser/stream${mode === "thumb" ? "?mode=thumb" : ""}`;
}

export function browserThumbUrl(sessionId: string, version?: number): string {
  return `/api/sessions/${sessionId}/browser/thumb${version ? `?v=${version}` : ""}`;
}

export function attachmentUrl(path: string): string {
  return `/api/attachment?path=${encodeURIComponent(path)}`;
}

export function fileRawUrl(path: string, sessionId?: string): string {
  const suffix = sessionId ? `&session=${encodeURIComponent(sessionId)}` : "";
  return `/api/file/raw?path=${encodeURIComponent(path)}${suffix}`;
}

export interface FetchedText {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
}

export async function fetchText(url: string): Promise<FetchedText> {
  const res = await fetch(`/api/fetch-text?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
  return (await res.json()) as FetchedText;
}

export function previewFrameUrl(previewUrl: string | undefined, previewOrigin?: string): string | undefined {
  if (!previewUrl) return undefined;
  try {
    const u = new URL(previewUrl);
    if (!/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) return previewUrl;
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const base = previewOrigin ? previewOrigin.replace(/\/+$/, "") : "";
    return `${base}/api/preview/proxy/${port}${u.pathname}${u.search}`;
  } catch {
    return previewUrl;
  }
}

export async function runUltracode(sessionId: string, task: string, script?: string): Promise<void> {
  await fetch(`/api/sessions/${sessionId}/ultracode`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ task, script }),
  });
}

export async function macosPermissions(): Promise<{
  macOS: boolean;
  screenRecording: boolean;
  browser: boolean;
  items?: import("./types").MacOsPermissionItem[];
}> {
  const r = await fetch("/api/permissions/macos");
  return json(r);
}

export async function openMacosPermission(pane: string): Promise<{ ok: boolean }> {
  const r = await fetch("/api/permissions/macos", {
    method: "POST",
    headers: { "content-type": "application/json", "x-chorux-macos": "1" },
    body: JSON.stringify({ pane }),
  });
  return json(r);
}

export async function permissionRules(): Promise<{
  rules: import("./types").PermissionAllowRule[];
  trustedPaths: string[];
}> {
  return json(await fetch("/api/permissions/rules"));
}

export async function addPermissionRule(pattern: string, scope: "global" | "workspace" = "global", cwd?: string, note?: string) {
  const r = await fetch("/api/permissions/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pattern, scope, cwd, note }),
  });
  return json<{ rules: import("./types").PermissionAllowRule[]; trustedPaths: string[] }>(r);
}

export async function removePermissionRule(id: string) {
  const r = await fetch(`/api/permissions/rules/${encodeURIComponent(id)}`, { method: "DELETE" });
  return json<{ rules: import("./types").PermissionAllowRule[]; trustedPaths: string[] }>(r);
}

export async function addTrustedPath(path: string) {
  const r = await fetch("/api/permissions/trusted-paths", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return json<{ rules: import("./types").PermissionAllowRule[]; trustedPaths: string[] }>(r);
}

export async function removeTrustedPath(path: string) {
  const r = await fetch("/api/permissions/trusted-paths", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return json<{ rules: import("./types").PermissionAllowRule[]; trustedPaths: string[] }>(r);
}

export async function rewindSession(
  sessionId: string,
  opts: { checkpointId?: string; messageId?: string; scope: "both" | "code" | "chat" },
) {
  const r = await fetch(`/api/sessions/${sessionId}/rewind`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });
  return json<{ ok: boolean; result: string; messagesTruncated: number }>(r);
}

export async function redoRewind(sessionId: string) {
  const r = await fetch(`/api/sessions/${sessionId}/redo`, { method: "POST" });
  return json<{ ok: boolean; result: string }>(r);
}

export async function askBtw(sessionId: string, question: string) {
  const r = await fetch(`/api/sessions/${sessionId}/btw`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question }),
  });
  return json<import("./types").BtwResponse>(r);
}

export async function contextBreakdown(sessionId: string) {
  return json<import("./types").ContextBreakdown>(await fetch(`/api/sessions/${sessionId}/context`));
}

export async function pruneContextOutputs(sessionId: string) {
  return json<{ pruned: number; savedChars: number; breakdown: import("./types").ContextBreakdown }>(
    await fetch(`/api/sessions/${sessionId}/prune`, { method: "POST" }),
  );
}

export async function runInlineBash(sessionId: string, command: string) {
  return json<{ stdout: string; stderr: string; exitCode: number; cwd: string; durationMs: number }>(
    await fetch(`/api/sessions/${sessionId}/bash`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command }),
    }),
  );
}

export async function saveMemoryFact(sessionId: string, fact: string) {
  return json<{ ok: boolean; path: string }>(
    await fetch(`/api/sessions/${sessionId}/memory`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fact }),
    }),
  );
}

export async function mcpStatus(cwd?: string) {
  const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  return json<{ servers: import("./types").McpServerRuntimeStatus[] }>(await fetch(`/api/mcp${q}`));
}

export async function mcpSaveServer(cwd: string, server: import("./types").McpServerConfigEntry) {
  return json<{ servers: import("./types").McpServerRuntimeStatus[] }>(
    await fetch("/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, server }),
    }),
  );
}

export async function mcpRemoveServer(cwd: string, name: string, scope: "global" | "project") {
  return json<{ servers: import("./types").McpServerRuntimeStatus[] }>(
    await fetch(`/api/mcp/${encodeURIComponent(name)}?cwd=${encodeURIComponent(cwd)}&scope=${scope}`, { method: "DELETE" }),
  );
}

export async function mcpReload(cwd?: string) {
  return json<{ servers: import("./types").McpServerRuntimeStatus[] }>(
    await fetch("/api/mcp/reload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    }),
  );
}

export async function mcpImportExternal(cwd: string, scope: "global" | "project" = "global") {
  return json<{ imported: string[]; skipped: string[]; servers: import("./types").McpServerRuntimeStatus[] }>(
    await fetch("/api/mcp/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, scope }),
    }),
  );
}

export async function hooksStatus(cwd: string) {
  return json<{
    project: import("./types").LifecycleHooksConfig;
    global: import("./types").LifecycleHooksConfig;
    merged: import("./types").LifecycleHooksConfig;
  }>(await fetch(`/api/hooks?cwd=${encodeURIComponent(cwd)}`));
}

export async function hooksSave(cwd: string, hooks: import("./types").LifecycleHooksConfig, scope: "project" | "global" = "project") {
  return json<{ ok: boolean }>(
    await fetch("/api/hooks", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, scope, hooks }),
    }),
  );
}

export async function lspStatus(cwd?: string) {
  const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  return json<{ servers: import("./types").LspServerStatus[] }>(await fetch(`/api/lsp/status${q}`));
}

export async function fetchInsights(days = 30) {
  return json<import("./types").InsightsReport>(await fetch(`/api/insights?days=${days}`));
}

export type { SwarmRun };
