export type ApprovalDecision = "deny" | "once" | "session" | "always";

export type ApprovalRiskLevel = "read-only" | "reversible-write" | "destructive-exec" | "external";

export interface ApprovalMetadata {
  toolName?: string;
  actor?: string;
  account?: string;
  summary?: string;
  command?: string;
  filePath?: string;
  pattern?: string;
  suggestedPattern?: string;
  diffPreview?: string;
  riskLevel?: ApprovalRiskLevel;
  riskReasons?: string[];
  categories?: string[];
  outsideWorkspace?: boolean;
}

export interface ApprovalResponsePayload {
  requestId: string;
  approved: boolean;
  decision?: ApprovalDecision;
  pattern?: string;
  trustPath?: string;
}

export interface PermissionAllowRule {
  id: string;
  pattern: string;
  scope: "global" | "workspace";
  cwd?: string;
  createdAt: number;
  note?: string;
}

export interface MacOsPermissionItem {
  id: "accessibility" | "automation" | "fullDisk" | "screenRecording" | "microphone" | "notifications";
  label: string;
  status: "granted" | "denied" | "unknown" | "not-applicable";
  detail: string;
  settingsPane: string;
  critical?: boolean;
}

export type LifecycleHookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "Stop"
  | "Notification";

export interface CommandHookMatcher {
  /** Regex, pipe-separated tool names ("Bash|Edit"), glob, or "*" / omitted for all. */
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

export interface PtySessionInfo {
  id: string;
  sessionId?: string;
  cwd: string;
  command: string;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode?: number;
  createdAt: number;
}

export type RewindScope = "both" | "code" | "chat";

export interface RewindStackEntry {
  id: string;
  createdAt: number;
  label: string;
  gitRef?: string;
  patch?: string;
  scope: RewindScope;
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
