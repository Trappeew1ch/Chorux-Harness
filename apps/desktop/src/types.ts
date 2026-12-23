import type {
  BotAppearance, BotConnectorAccess, BotConnectorAuthType, BotConnectorCategory, BotConnectorPublic,
  BotConnectorSessionState, BotConnectorStatus, DeliverableRecord, LiveRunUsage, RuntimeFailure, SwarmRunInfo, SwarmWorkerInfo, ModelRouteUse, RunProgress, RunSummary, WorkRun,
} from "@chorux/core";
import type { ChatGptModel, ChatGptReasoning } from "@chorux/llm";
export type { ChatGptModel, ChatGptReasoning } from "@chorux/llm";
export type {
  BotConnectorAccess, BotConnectorAuthType, BotConnectorCategory, BotConnectorPublic, BotConnectorSessionState, BotConnectorStatus,
  CompiledSkill, CredentialEntryPublic, DeliverableRecord, InboxItemRecord, InboxItemStatus,
  LiveRunUsage, ModelRouteUse, PowerMode, PowerSettings, PowerStatus,
  RunProgress, RunSummary, TeachRecording, WakeCatchUpRecord, WatcherKind, WatcherRecord, WorkRun,
} from "@chorux/core";

export type Effort = "auto" | "standard" | "high" | "xhigh" | "ultracode";
export type Risk = "read-only" | "reversible-write" | "destructive-exec";
export type SessionStatus = "working" | "attention" | "done" | "idle";
export type PermissionMode = "readonly" | "ask" | "auto" | "yolo";
export type SessionMode = "chat" | "build";

export interface Session {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  effort: Effort;
  model?: string;
  meta: Record<string, unknown>;
  status?: SessionStatus;
  unread?: boolean;
  archived?: boolean;
}

export type ExternalChatProvider = "codex" | "claude" | "opencode";

export interface ExternalChatSource {
  provider: ExternalChatProvider;
  label: string;
  available: boolean;
}

export interface ExternalConversation {
  id: string;
  provider: ExternalChatProvider;
  title: string;
  cwd?: string;
  updatedAt: number;
  messageCount?: number;
}

export interface SessionImportCatalog {
  sources: ExternalChatSource[];
  conversations: ExternalConversation[];
}

export interface Attachment {
  id: string;
  kind: "image" | "video" | "folder" | "text" | "pdf" | "audio";
  name: string;
  path?: string;
  size?: number;
  text?: string;
  meta?: Record<string, unknown>;
}

export interface AttachmentRef {
  kind: string;
  path: string;
  mediaType?: string;
  label?: string;
}

export type Part =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "attachment"; attachment: Attachment }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; content: string; isError?: boolean; failure?: RuntimeFailure; attachments?: AttachmentRef[]; compacted?: boolean; metadata?: Record<string, unknown> };

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  parts: Part[];
  createdAt: number;
  turn?: number;
  meta?: Record<string, unknown>;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  turn: number;
  label: string;
  commit: string;
  patch: string;
  createdAt: number;
}

export interface Goal {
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

export interface TaskRecord {
  id: string;
  title: string;
  status: string;
  assignedAgent?: string;
}

export interface Suggestion {
  id: string;
  label: string;
  icon?: string;
  prompt: string;
  kind?: string;
}

export type SwarmWorker = SwarmWorkerInfo;

export interface SwarmRun {
  plan?: SwarmRunInfo["plan"];
  integration?: SwarmRunInfo["integration"];
  id: string;
  sessionId: string;
  scriptName: string;
  state: "running" | "done" | "failed" | "cancelled";
  workers: SwarmWorker[];
  startedAt: number;
  endedAt?: number;
  error?: string;
  stats: Record<string, number>;
}

export interface SessionUsage {
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
}

export interface ContextInfo {
  tokens: number;
  window: number;
  percent: number;
  cachedTokens: number;
  cacheRate: number;
  model?: string;
  autoCompactAt?: number;
  compacted?: boolean;
  plan?: { label: string; used?: number; limit?: number };
}

export interface RelatedSession {
  id: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  effort?: Effort;
  hidden: boolean;
  role: string;
}

export interface BackgroundTask {
  id: string;
  command: string;
  description?: string;
  cwd: string;
  status: "running" | "exited" | "killed";
  startedAt: number;
  exitCode?: number;
  port?: number;
  logPath?: string;
}

export interface SessionDetail {
  session: Session;
  messages: ChatMessage[];
  before?: string;
  sequence?: number;
  inFlight?: ChatMessage;
  pinned?: Array<{ id: string; role: ChatMessage["role"]; title: string | null }>;
  progress?: RunProgress;
  liveUsage?: LiveRunUsage | null;
  summary?: RunSummary | null;
  modelRoutes?: ModelRouteUse[];
  work?: WorkRun | null;
  tasks: TaskRecord[];
  checkpoints: Checkpoint[];
  goal: Goal | null;
  usage: SessionUsage;
  context?: ContextInfo;
  children: RelatedSession[];
  suggestions: Suggestion[];
  deliverables?: DeliverableRecord[];
  previewUrl?: string;
  browser?: { open: boolean; url?: string; title?: string; profileLabel?: string };
  running: boolean;
  activeTools?: LiveTool[];
  swarm?: SwarmRun | null;
  ask?: AskRequest | null;
  approval?: ApprovalRequest | null;
  background?: BackgroundTask[];
  plan?: { plan: string; approved: boolean } | null;
}

export interface ProjectStat {
  cwd: string;
  sessions: number;
  updatedAt: number;
  tokens: number;
}

export interface DailyStat {
  day: string;
  tokens: number;
  cached: number;
}

export interface Stats {
  sessions: number;
  projects: number;
  messages: number;
  toolCalls: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  daily: DailyStat[];
  projectList: ProjectStat[];
  lastProject?: string;
  lastSessionId?: string;
  lastModel: string;
  provider: string;
  contextWindow: number;
}

export interface ToolInfo {
  name: string;
  risk: Risk;
  description: string;
  core: boolean;
}

export interface CommandInfo {
  pluginId?: string;
  name: string;
  usage: string;
  description: string;
}

export interface PermissionsInfo {
  default: PermissionMode;
}

export type BotCapability = "web" | "browser" | "files" | "terminal" | "delegate";
export type BotApprovalPolicy = "ask_external" | "auto" | "readonly";

export type BotProactiveInterval = 15 | 30 | 60 | 180 | 360 | 720;

export interface BotProactiveConfig {
  enabled: boolean;
  intervalMinutes?: BotProactiveInterval;
  focus?: string;
  onboardingDoneAt?: number;
  lastCheckedAt?: number;
  lastProactiveAt?: number;
  lastOutcome?: "updated" | "nothing_new" | "skipped" | "error";
  lastSignalHash?: string;
  lastError?: string;
}

export type BotRoutingMode = "single" | "economy" | "balanced" | "quality" | "custom";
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
  notes?: string;
  sessionId?: string;
  appearance?: BotAppearance;
  proactive?: BotProactiveConfig;
  routing?: BotRoutingConfig;
  createdAt: number;
  updatedAt: number;
}

export interface BotWeeklySummary {
  completedTurns7d: number;
  routineRuns7d: number;
  failedRuns7d: number;
  toolCallsTotal: number;
  tokensIn: number;
  tokensOut: number;
  sharedComputer: boolean;
  approvalPolicy: BotApprovalPolicy;
  watchOutcome: BotWatch["outcome"] | null;
  watchError: string | null;
  skillsCount: number;
}

export interface BotWatch {
  url: string;
  intervalMinutes: number;
  enabled: boolean;
  instruction?: string;
  autoAnalyze?: boolean;
  nextCheckAt: number;
  lastCheckedAt?: number;
  outcome?: "baseline" | "unchanged" | "changed" | "error";
  error?: string;
}

export type NewBotProfile = Pick<
  BotProfile,
  "name" | "role" | "notes" | "model" | "providerId" | "effort" | "cwd" | "capabilities" | "approvalPolicy" | "isolated" | "isChief" | "appearance"
>;

export type BotGroupReplyMode = "admin" | "everyone";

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
  mode: BotGroupReplyMode;
  members: string[];
  adminId?: string;
  cwd?: string;
  sessionId?: string;
  todos: BotGroupTodo[];
  workingBotIds?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface BotMemoryEntry {
  id: string;
  added?: string;
  by?: string;
  text: string;
  pinned?: boolean;
  topic?: string;
  links?: string[];
}

export interface BotMemoryScopeView {
  scope: { kind: string; botId?: string; groupId?: string } | string;
  main: string;
  entries: BotMemoryEntry[];
  topics: Array<{ name: string; entries: BotMemoryEntry[] }>;
}

export interface BotMemorySnapshot extends BotMemoryScopeView {
  team?: BotMemoryScopeView;
}

export interface BotWorkItem {
  workId: string;
  workRef: string;
  botId: string;
  kind: "foreground" | "room_work" | "task";
  status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
  callerBotId?: string;
  parentWorkId?: string;
  roomId?: string;
  deliverTo: "me" | "user";
  goal: string;
  resultSummary?: string;
  question?: string;
  error?: string;
  workerSessionId?: string;
  durationMs?: number;
  toolCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BotSubSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  role: string;
  toolCount: number;
}

export interface BotSessionTrace {
  session: Session;
  usage: { tokensIn: number; tokensOut: number; cachedTokens?: number; costUsd?: number };
  durationMs: number;
  toolCalls: Array<{
    id: string;
    name: string;
    input: unknown;
    status: "running" | "done" | "error" | "denied";
    output?: unknown;
    startedAt: number;
    endedAt?: number;
  }>;
  messages: Array<{
    id: string;
    role: string;
    createdAt: number;
    text: string;
  }>;
  works: BotWorkItem[];
}

export interface TelegramBridgeConfig {
  enabled: boolean;
  targetKind: "bot" | "group";
  targetId: string;
  chatId?: string;
  offset?: number;
  lastError?: string;
}


export interface UiPrefs {
  theme: "obsidian" | "graphite" | "midnight" | "light";
  density: "comfortable" | "compact";
  motion: "full" | "reduced";
  sidebar: "open" | "closed";
  transcript: "detailed" | "casual";
  agentName: string;
  agentAvatar: "pixel" | "orb" | "initial";
  agentAccent: string;
}

export type AutomationScheduleKind = "hourly" | "daily" | "weekdays" | "weekly" | "cron";

export interface Automation {
  mission?: {
    kind: "monitor" | "goal";
    strategy?: "normal" | "change" | "alternative";
    waitingForBrowser?: boolean;
    blockedRuns?: number;
    checkpoint?: string;
    completed?: boolean;
    next?: number | null;
    history: Array<{ at: number; status: string; note: string }>;
  };
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  scheduleTime: string;
  cron: string | null;
  enabled: boolean;
  precheck: string | null;
  reuseSession: boolean;
  model: string | null;
  providerId?: string | null;
  effort: string | null;
  webhookConfigured?: boolean;
  webhookPath?: string;
  webhookSecret?: string;
  pinnedSessionId: string | null;
  lastRunAt: number;
  lastOutcome: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AvailableSkill {
  name: string;
  description: string;
  path?: string;
  pluginId?: string;
}

export interface Extensions {
  skills: AvailableSkill[];
  commands: CommandInfo[];
  pluginThemes?: Array<{ pluginId: string; variables: Record<string, string> }>;
}

export interface Config extends Extensions {
  provider: string;
  providerLabel: string;
  model: string;
  mock: boolean;
  explicitMock?: boolean;
  hasRealProvider?: boolean;
  hasOpenCodeAuth?: boolean;
  efforts: Effort[];
  tools: ToolInfo[];
  pluginSkills?: Array<{ name: string; description: string; path: string; pluginId: string }>;
  models: string[];
  modelContexts?: Record<string, number>;
  defaultProviderId?: string;
  connections?: ModelConnection[];
  contextWindow?: number;
  defaultCwd: string;
  dataDir: string;
  debug: boolean;
  maxConcurrent: number;
  previewOrigin?: string;
}

export type ProviderProtocol = "anthropic" | "openai" | "gemini" | "chatgpt" | "mock";

export interface ModelConnection {
  id: string;
  label: string;
  protocol: ProviderProtocol;
  model: string;
  models: string[];
  catalog?: ChatGptModel[];
  directorLevels?: Record<string, ChatGptReasoning[]>;
  reasoningByModel?: Record<string, ChatGptReasoning[]>;
  modelContexts?: Record<string, number>;
}

export interface ChatGptStatus {
  connected: boolean;
  pending: boolean;
  email?: string;
  error?: string;
}

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl?: string;
  defaultModel: string;
  models: string[];
  envKeys: string[];
  requiresKey: boolean;
  local?: boolean;
  docs?: string;
}

export interface PublicProvider {
  id: string;
  presetId: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl?: string;
  model: string;
  modelLabel?: string;
  models: string[];
  enabled: boolean;
  hasKey: boolean;
  catalog?: ChatGptModel[];
  requiresKey: boolean;
  contextWindow?: number;
  apiMode?: "chat_completions" | "responses";
  wireOverride?: import("@chorux/llm").WireOverride;
  fallbackProviderIds?: string[];
  profile?: import("@chorux/llm").ModelProfile;
}

export interface PublicSettings {
  providers: PublicProvider[];
  defaultProviderId?: string;
  defaultEffort: Effort;
  maxConcurrent: number;
}

export interface SettingsResponse {
  settings: PublicSettings;
  presets: ProviderPreset[];
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}

export interface IntegrationStatus {
  id: import("@chorux/core").IntegrationId;
  status: "available" | "connecting" | "connected" | "error";
  project?: string;
  method?: "oauth" | "key";
  error?: string;
}
export interface IntegrationsView { integrations: IntegrationStatus[]; browser: boolean }

export interface ApprovalRequest {
  integration?: import("@chorux/core").IntegrationId;
  requestId: string;
  title: string;
  detail: string;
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

export interface AskRequest {
  requestId: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiple?: boolean;
}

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

export interface BrowserLiveState {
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

export type ChoruxEvent =
  | { type: "extensions.updated"; cwd: string }
  | { type: "run.progress"; sessionId: string; progress: RunProgress }
  | { type: "work.updated"; sessionId: string; work: WorkRun }
  | { type: "run.routes"; sessionId: string; routes: ModelRouteUse[] }
  | { type: "run.usage"; sessionId: string; usage: LiveRunUsage }
  | { type: "run.summary"; sessionId: string; summary: RunSummary }
  | { type: "session.updated"; session: Session }
  | { type: "turn.start"; sessionId: string; turn: number }
  | { type: "turn.end"; sessionId: string; turn: number; reason: string }
  | { type: "message.start"; sessionId: string; message: ChatMessage }
  | { type: "message.delta"; sessionId: string; messageId: string; text: string }
  | { type: "message.thinking"; sessionId: string; messageId: string; text: string }
  | { type: "message.end"; sessionId: string; message: ChatMessage }
  | { type: "tool.start"; sessionId: string; callId: string; name: string; input: unknown; risk: Risk }
  | { type: "tool.end"; sessionId: string; callId: string; name: string; result: { content: string; isError?: boolean; failure?: RuntimeFailure; attachments?: AttachmentRef[]; metadata?: Record<string, unknown> }; durationMs: number }
  | { type: "checkpoint"; sessionId: string; checkpointId: string; label: string; commit: string; turn?: number }
  | { type: "preview.open"; sessionId: string; url: string; kind: "url" | "html"; live?: false }
  | { type: "preview.close"; sessionId: string; url?: string }
  | { type: "preview.file"; sessionId: string; path: string }
  | ({ type: "browser.state"; sessionId: string } & BrowserLiveState)
  | { type: "background.changed"; sessionId: string }
  | { type: "preview.console"; sessionId: string; level: "error" | "warn" | "log"; text: string; url?: string }
  | { type: "provider.retry"; sessionId: string; attempt: number; attempts: number; waitMs: number; status?: number; reason?: string }
  | { type: "provider.activity"; sessionId: string }
  | { type: "provider.rateLimit"; sessionId: string; providerId?: string; info: unknown }
  | { type: "provider.degraded"; sessionId: string; from: string; to: string; message: string }
  | { type: "session.stalled"; sessionId: string; idleMs: number }
  | { type: "suggestions"; sessionId: string; suggestions: Suggestion[] }
  | { type: "deliverable.ready"; sessionId: string; deliverable: DeliverableRecord }
  | { type: "goal.updated"; goal: Goal }
  | { type: "swarm.run"; run: SwarmRun }
  | { type: "swarm.worker"; runId: string; worker: SwarmWorker }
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
      integration?: import("@chorux/core").IntegrationId;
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
  | { type: "hook.fired"; sessionId: string; record: HookExecutionRecord }
  | { type: "desktop.notify"; sessionId?: string; title: string; message: string; subtitle?: string; sound?: string }
  | {
      type: "ui.navigate";
      workspaceMode?: "harness" | "bots" | "dot";
      sessionId?: string;
      botId?: string;
      panel?: "chat" | "browser" | "files" | "terminal" | "diff" | "tasks" | "usage" | "activity" | "settings" | "none";
      focusApp?: boolean;
    }
  | { type: "chief.updated"; needsYouCount: number; item?: import("@chorux/core").ChiefItemRecord; brief?: import("@chorux/core").ChiefBriefRecord }
  | {
      type: "bot.work.updated";
      botId: string;
      work: DotWorkEntry;
    }
  | { type: "error"; sessionId?: string; message: string; failure?: RuntimeFailure };

export interface IntegrationRequestMeta {
  kind: "connector" | "browser_login" | "mcp" | "skill";
  target: string;
  reason: string;
  access: "read" | "act";
  url?: string;
}

export interface DotWorkEntry {
  workId: string;
  workRef: string;
  botId: string;
  callerBotId?: string;
  kind: string;
  status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped" | string;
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
  botName?: string;
  botAppearance?: import("@chorux/core").BotAppearance;
  callerName?: string;
  tokens?: number;
  costUsd?: number;
}

export interface DotActivitySnapshot {
  dot: BotProfile;
  bots: BotProfile[];
  works: DotWorkEntry[];
  routines: Array<{
    id: string;
    name: string;
    botId: string;
    botName?: string;
    lastOutcome?: string;
    nextRunAt?: number;
  }>;
  chiefItems: import("@chorux/core").ChiefItemRecord[];
  needsYouCount: number;
  budget: {
    today: { tokens: number; costUsd: number; requests: number; limitUsd: number | null };
    fiveHour: { tokens: number; costUsd: number; limit: number | null };
    week: { tokens: number; costUsd: number; limit: number | null };
    guardrails: {
      enforceLimits: boolean;
      limitAction: string;
      limitScope: string;
      botEconomyMode: boolean;
    };
  };
  telegram: {
    enabled: boolean;
    linked: boolean;
    targetId: string;
  };
}

export type VoiceProviderId = "gemini-live" | "openai-realtime" | "local" | "local-live";
export type DotCallState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

export interface SkyDiveCallState {
  enabled: boolean;
  status: "off" | "watching" | "acting" | "paused_privacy" | "stopped" | "error";
  frontmostApp?: string;
  lastAction?: string;
  lastActionMs?: number;
  fps?: number;
  error?: string;
}

export interface VoicePackStatus {
  state: "not_installed" | "installed" | "installing" | "starting" | "warming" | "ready" | "error";
  installed: boolean;
  running: boolean;
  ready: boolean;
  url: string;
  port: number;
  packDir: string | null;
  profile: string;
  version: string | null;
  downloadSizeMb: number;
  error: string | null;
  health?: {
    protocol: number;
    version: string;
    state: string;
    profile: string;
    cuesReady?: boolean;
    tts?: { engine: string; model: string; speaker: string; sampleRate: number; instruct: boolean; warm: boolean };
    stt?: { engine: string; model: string; warm: boolean };
  } | null;
}

export interface DotVoiceOption {
  id: string;
  label: string;
  tone?: string;
}

export interface DotVoiceProviderOption {
  id: VoiceProviderId;
  label: string;
  model: string;
  available: boolean;
  optIn?: boolean;
  voices?: DotVoiceOption[];
  hint: string;
}

export interface DotVoiceStatus {
  providers: DotVoiceProviderOption[];
  defaultProvider: VoiceProviderId;
  localSttAvailable: boolean;
  localTtsAvailable: boolean;
  voicePack?: VoicePackStatus | null;
  activeCall: { callId?: string; botId: string; provider: VoiceProviderId; model: string; startedAt: number } | null;
}

export interface LiveTool {
  id: string;
  name: string;
  input: unknown;
  risk: Risk;
  startedAt: number;
  endedAt?: number;
  result?: { content: string; isError?: boolean; failure?: RuntimeFailure; attachments?: AttachmentRef[]; metadata?: Record<string, unknown> };
  durationMs?: number;
}

export interface UsageBucket {
  tokens: number;
  costUsd: number;
  limit: number | null;
  resetInMs?: number | null;
}
export interface PlanConfig {
  tokens5h?: number;
  tokensWeek?: number;
  reset5hAt?: number;
  resetWeekAt?: number;
  dailyUsdLimit?: number | null;
  dailyBotTokenLimit?: number | null;
  botRunUsdLimit?: number;
  botRunTokenLimit?: number;
  botMaxTurns?: number;
  enforceLimits?: boolean;
  pauseBotsOnLimit?: boolean;
  botEconomyMode?: boolean;
  limitScope?: "bots_only" | "all";
  limitAction?: "downgrade" | "warn" | "pause";
}
export interface UsageWindow {
  fiveHour: UsageBucket;
  week: UsageBucket;
  today?: {
    tokens: number;
    costUsd: number;
    requests: number;
    limitUsd: number | null;
  };
  guardrails?: {
    dailyUsdLimit?: number;
    dailyBotTokenLimit?: number;
    botRunUsdLimit: number;
    botRunTokenLimit: number;
    botMaxTurns: number;
    enforceLimits: boolean;
    pauseBotsOnLimit: boolean;
    botEconomyMode: boolean;
    limitScope: "bots_only" | "all";
    limitAction: "downgrade" | "warn" | "pause";
  };
  topSpenders?: Array<{
    sessionId: string;
    title: string;
    tokens: number;
    costUsd: number;
    requests: number;
  }>;
}
export interface SkillPackTarget {
  kind: "skill" | "pack";
  id: string;
  version: string;
}

export interface SkillPackCatalogEntry {
  target: SkillPackTarget;
  digest: string;
  name: string;
  description: string;
  publisher: string;
  review: { status: "pending" | "approved" | "rejected"; reviewedBy?: string };
}

export interface SkillPackReview {
  target: SkillPackTarget;
  digest: string;
  reviewDigest: string;
  name: string;
  description: string;
  publisher: string;
  installable: boolean;
  blockers: string[];
  capabilities: string[];
  skills: Array<{ id: string; name: string; version: string; guideCommand: string }>;
  persona?: { path: string };
  text: string;
}

export interface InstalledSkillPack {
  target: SkillPackTarget;
  digest: string;
  name: string;
  description: string;
  publisher: string;
  installedAt: string;
  skills: Array<{ id: string; name: string }>;
}

export interface SkillPackShare {
  token: string;
  url: string;
  target: SkillPackTarget;
  digest: string;
  expiresAt: string;
}

export interface PluginReview {
  reviewHash?: string;
  id: string;
  version: string;
  publisher: string;
  trustTier: "unverified" | "catalog" | "official";
  contentHash: string;
  capabilities: string[];
  warnings: string[];
  contributions: {
    theme?: { file: string; tokens: Record<string, string> };
    commands: Array<{ id: string; title: string; description?: string; tools: string[] }>;
    skills: Array<{ path: string }>;
  };
}

export interface InstalledPlugin {
  id: string;
  version: string;
  publisher: string;
  trustTier: "unverified" | "catalog" | "official";
  enabled: boolean;
  contentHash: string;
  reviewHash: string;
  source: { kind: "local"; path: string } | { kind: "git"; url: string; ref?: string; commit?: string };
  review: PluginReview;
  installedAt: number;
  updatedAt: number;
}

export interface FileView {
  path: string;
  size: number;
  mediaType?: string;
  content?: string;
  truncated?: boolean;
  tooLarge?: boolean;
  isBinary?: boolean;
}

export interface VoiceModelInfo {
  id: string;
  languages: string[];
}
export interface VoiceStatus {
  installed: boolean;
  running?: boolean;
  version?: string;
  models?: VoiceModelInfo[];
  languages?: string[];
  fallbackAvailable?: boolean;
}

export interface ApprovalMetadataInfo {
  toolName?: string;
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

export interface MacOsPermissionItem {
  id: "accessibility" | "automation" | "fullDisk" | "screenRecording" | "microphone" | "notifications";
  label: string;
  status: "granted" | "denied" | "unknown" | "not-applicable";
  detail: string;
  settingsPane: string;
  critical?: boolean;
}

export interface PermissionAllowRule {
  id: string;
  pattern: string;
  scope: "global" | "workspace";
  cwd?: string;
  createdAt: number;
  note?: string;
}

export interface McpServerConfigEntry {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  scope: "global" | "project";
  source?: string;
}

export interface McpServerRuntimeStatus extends McpServerConfigEntry {
  connected: boolean;
  toolCount: number;
  tools: Array<{ name: string; fullName: string; description: string }>;
  envKeys?: string[];
  headerKeys?: string[];
  error?: string;
}

export type LifecycleHookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "Stop"
  | "Notification";

export interface CommandHookMatcher {
  matcher?: string;
  command: string;
  timeoutMs?: number;
  enabled?: boolean;
  description?: string;
}

export type LifecycleHooksConfig = Partial<Record<LifecycleHookEvent, CommandHookMatcher[]>>;

export interface HookExecutionRecord {
  event: LifecycleHookEvent;
  matcher?: string;
  command: string;
  toolName?: string;
  blocked: boolean;
  exitCode: number;
  stdout?: string;
  stderr?: string;
  durationMs: number;
  createdAt: number;
}

export interface LspServerStatus {
  language: string;
  command: string;
  available: boolean;
  running: boolean;
  root?: string;
  error?: string;
}

export interface ContextBreakdown {
  tokens: number;
  window: number;
  percent: number;
  autoCompactAt: number;
  model: string;
  cachedTokens: number;
  cacheRate: number;
  compacted: boolean;
  sections: {
    systemPrompt: number;
    memoryAndRules: number;
    toolsAndMcp: number;
    userMessages: number;
    assistantAndThinking: number;
    toolOutputs: number;
    attachments: number;
  };
  largestToolOutputs: Array<{
    messageId: string;
    toolId: string;
    name: string;
    tokens: number;
    preview: string;
  }>;
}

export interface BtwResponse {
  question: string;
  answer: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  durationMs: number;
}

export interface InsightsReport {
  generatedAt: number;
  sessionCount: number;
  messageCount: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
  cacheHitRate: number;
  topTools: Array<{ name: string; calls: number; errors: number; avgMs: number }>;
  topModels: Array<{ model: string; calls: number; costUsd: number }>;
  dailyActivity: Array<{ date: string; sessions: number; turns: number; costUsd: number }>;
  frictionPoints: Array<{ kind: string; detail: string; count: number }>;
  recommendations: string[];
  htmlReportPath?: string;
}

export type ComputerInputMode = "dry-run" | "background" | "drive" | "guide";
export type DecisionModelBackend = "local" | "provider" | "off";

export interface ComputerFeatureFlags {
  workMode: boolean;
  verifiedBatch: boolean;
  nativeAX: boolean;
  skillReplay: boolean;
  localVision: boolean;
}

export interface DecisionModelConfig {
  backend: DecisionModelBackend;
  providerId?: string;
  model?: string;
  riskThreshold: number;
  timeoutMs: number;
}

export interface ComputerUseConfig {
  flags: ComputerFeatureFlags;
  inputMode: ComputerInputMode;
  allowDrive: boolean;
  confirmations: boolean;
  instantCommands: boolean;
  escKillSwitch: boolean;
  decisionModel: DecisionModelConfig;
  excludedApps: string[];
}

export interface ComputerUseConfigPatch {
  flags?: Partial<ComputerFeatureFlags>;
  inputMode?: ComputerInputMode;
  allowDrive?: boolean;
  confirmations?: boolean;
  instantCommands?: boolean;
  escKillSwitch?: boolean;
  decisionModel?: Partial<Omit<DecisionModelConfig, "providerId" | "model">> & {
    providerId?: string | null;
    model?: string | null;
  };
  excludedApps?: string[];
}

export interface ComputerNativeStatus {
  helperAvailable: boolean;
  helperPath?: string;
  nativeAXEnabled: boolean;
  capabilities: {
    accessibilityTrusted: boolean;
    screenRecordingAllowed: boolean;
    displays: number;
    frontmostApp?: string;
    frontmostBundleId?: string;
  } | null;
}

export interface ComputerInstantTestResult {
  matched: boolean;
  disabled?: boolean;
  error?: string;
  intent?: {
    kind: string;
    target?: string;
    direction?: string;
    text?: string;
    keys?: string[];
  };
  commands?: string[];
  verdict?: {
    action: "allow" | "confirm" | "deny";
    reason: string;
  };
}

export interface BoardTaskRecord {
  id: string;
  sessionId: string;
  title: string;
  description: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  dependencies: string[];
  assignedAgent?: string;
  notes: string;
  files: string[];
  createdAt: number;
  updatedAt: number;
  sessionTitle: string;
  cwd: string;
}

export interface BoardTasksResponse {
  chiefItems: import("@chorux/core").ChiefItemRecord[];
  tasks: BoardTaskRecord[];
}

export interface MadeItem {
  id: string;
  kind: "brief" | "file" | "report";
  title: string;
  subtitle: string;
  path?: string;
  sessionId?: string;
  botId?: string;
  createdAt: number;
}

export interface AnalyticsReport {
  days: number;
  totals: {
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    costUsd: number;
    cacheHitRate: number;
    sessions: number;
    messages: number;
    toolCalls: number;
    toolErrors: number;
  };
  daily: Array<{
    date: string;
    sessions: number;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    costUsd: number;
  }>;
  byBot: Array<{
    botId: string;
    botName: string;
    sessions: number;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    costUsd: number;
  }>;
  byModel: Array<{
    model: string;
    calls: number;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    costUsd: number;
  }>;
  byAccount: Array<{
    providerId: string;
    tokensIn: number;
    tokensOut: number;
    cachedTokens: number;
    costUsd: number;
  }>;
  byTool: Array<{
    name: string;
    calls: number;
    errors: number;
    avgMs: number;
  }>;
}
