import type {
  AgentRunResult, AgentSpec, ApprovalMetadata, ApprovalResponsePayload, AttachmentRef, AutomationRow, BrowserVaultProfile,
  ChoruxEvent, ComputerInputMode, ComputerUseConfig, ConnectorBridge, FeatureFlagController, IntegrationId, LspServerStatus,
  ProjectPolicy, Risk, Suggestion, ToolFailureCode, ToolResult, WorkStep,
} from "@chorux/core";
import { z } from "zod";
import { normalizeObjectToolSchema, redact, toolFailure } from "@chorux/core";
import { riskAssessmentForTool } from "@chorux/security";
import type { ComputerJournal, Storage } from "@chorux/storage";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { PersistentShell } from "./shell";
import type { BackgroundProcesses } from "./shell";
import { projectToolDenial } from "./project-policy";

/* ------------------------------------------------------------------ */
/* Context                                                             */
/* ------------------------------------------------------------------ */

export interface PlanModeState {
  active: boolean;
  plan?: string;
  approved?: boolean;
}

export interface McpStub {
  name: string;
  server: string;
  description: string;
  schema: unknown;
  managedRisk?: Risk;
}

export interface McpRegistry {
  stubs(): McpStub[];
  load(name: string): McpStub | undefined;
  call?(name: string, input: unknown, signal?: AbortSignal, attachmentsDir?: string): Promise<ToolResult>;
}

export interface AskUserPayload {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiple?: boolean;
}

export interface AdvisorPayload {
  question: string;
  context?: string[];
}

export interface ComputerDecisionRequest {
  command?: string;
  instant?: string;
  mode: ComputerInputMode;
  targetApp?: string;
  elementLabel?: string;
  goal?: string;
}

export interface ComputerDecisionResult {
  verdict: "allow" | "confirm" | "deny";
  riskScore: number;
  reason: string;
  backend: "local" | "provider" | "off" | "safety-gate";
  model?: string;
  resolvedCommand?: string;
}

export interface ToolContext {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  storage: Storage;
  emit: (event: ChoruxEvent) => void;
  fileState: FileStateTracker;
  permissions: PermissionGate;
  projectPolicy?: () => ProjectPolicy | undefined;
  planMode: PlanModeState;
  shell: PersistentShell;
  preserveCheckPipelineFailure?: boolean;
  background: BackgroundProcesses;
  tmpDir: string;
  trustedPaths?: string[];
  attachmentsDir?: string;
  deliverablesDir?: string;
  dataDir?: string;
  turn?: number;
  skillsDir?: string;
  listSkills?: () => Promise<import("./skills").SkillInfo[]>;
  installSkill?: (input: import("./skills").InstallSkillRequest, signal: AbortSignal) => Promise<ToolResult>;
  spawnAgent?: (spec: AgentSpec, opts?: { sessionId?: string }) => Promise<AgentRunResult>;
  askUser?: (payload: AskUserPayload) => Promise<string[]>;
  updatePlan?: (steps: WorkStep[]) => ToolResult;
  reviewChanges?: (focus: string) => Promise<ToolResult>;
  scheduleLoop?: (task: string, intervalMs: number, runs: number) => ToolResult;
  requestApproval?: (
    title: string,
    detail: string,
    integration?: IntegrationId,
    meta?: ApprovalMetadata,
  ) => Promise<boolean | ApprovalResponsePayload>;
  integrationReady?: (id: IntegrationId) => Promise<boolean>;
  /** Ask a stronger advisor model for help without leaving the run. */
  askAdvisor?: (payload: AdvisorPayload) => Promise<string>;
  advisorPending?: () => boolean;
  recipe?: import("@chorux/core").ProjectRecipeRef;
  mcp?: McpRegistry;
  /** Optional LSP bridge; returns diagnostics for a file after a write. */
  diagnostics?: (path: string, content: string) => Promise<string | null>;
  /** Rich LSP bridge for diagnostics, go-to-definition, references, hover, and symbols. */
  lsp?: {
    status(): LspServerStatus[];
    diagnostics(filePath: string, content?: string): Promise<Array<{ line: number; col: number; severity: string; message: string }>>;
    definition(filePath: string, line: number, character: number): Promise<unknown>;
    references(filePath: string, line: number, character: number): Promise<unknown>;
    hover(filePath: string, line: number, character: number): Promise<unknown>;
    symbols(query: string, filePath?: string): Promise<unknown>;
  };
  /** Optional interactive PTY input/resize/signal bridge. */
  ptyInput?: {
    write(taskId: string, data: string): boolean;
    resize?(taskId: string, cols: number, rows: number): boolean;
    signal?(taskId: string, signal: "SIGINT" | "SIGTERM" | "SIGKILL"): boolean;
  };
  /** Optional lifecycle hook telemetry callback. */
  onHookEvent?: (event: string, data?: unknown) => void;
  /** Open a URL or HTML document in the Live Preview pane. */
  openPreview?: (url: string, kind?: "url" | "html") => void;
  /** Deliver a notification through connected Chorux desktop clients; return true if handled. */
  desktopNotify?: (payload: { title: string; message: string; subtitle?: string; sound?: string }) => boolean | Promise<boolean>;
  /** Local bot connectors bridge (GitHub, Apple Mail, Telegram) and authorized browser vault profiles. */
  connectors?: ConnectorBridge;
  browserSessionId?: string;
  browserProfiles?: BrowserVaultProfile[];
  /** Persistent Chrome user-data base dir for this session/bot when no site vault connector overrides it. */
  defaultBrowserProfileDir?: string;
  /** Whether the active model (directly or via vision bridge) can inspect screenshot images. */
  browserVisionCapable?: boolean;
  /** Registry used by Task/ToolSearch (set by the harness). */
  registry?: ToolRegistry;
  /** Effective tool allowlist for this run; ToolSearch only offers these. */
  allowedToolNames?: readonly string[];
  /** The run only inspects: any tool that can write or execute is refused. */
  readOnlyRun?: boolean;
  /** Trigger a persistent scheduled automation immediately from chat. */
  runAutomation?: (automationId: string) => Promise<{ ok: boolean; error?: string }>;
  /** Link a newly created automation to a bot routine list when applicable. */
  onAutomationCreated?: (row: AutomationRow, botRef?: string, mission?: "goal" | "monitor", telegram?: boolean) => { botId: string; botName: string } | undefined;
  /** Resolve the owning bot for an automation ID if linked as a bot routine. */
  automationOwner?: (automationId: string) => { botId: string; botName: string } | undefined;
  /** Subscribe to operator steering messages so Wait/long tools can wake immediately. */
  onSteering?: (cb: () => void) => () => void;
  hasSteering?: () => boolean;
  /** Team coordination, memory, and group-chat bridge for Bots sessions. */
  botRuntime?: import("./bot-tools").BotToolRuntime;
  /** Zero-leak Credential Vault port for browser autofill & 2FA TOTP. */
  vault?: import("@chorux/core").CredentialVaultPort;
  /** Computer-use feature flags and transactional journal (passed by server/harness). */
  computerFlags?: FeatureFlagController;
  computerJournal?: ComputerJournal;
  getComputerConfig?: () => ComputerUseConfig;
  evaluateComputerCommand?: (req: ComputerDecisionRequest, signal: AbortSignal) => Promise<ComputerDecisionResult>;
  /** Bridge to manage proactive Watchers & Inbox directly from chat. */
  watcherManager?: {
    list(): Promise<import("@chorux/core").WatcherRecord[]>;
    inbox(status?: import("@chorux/core").InboxItemStatus): Promise<{ items: import("@chorux/core").InboxItemRecord[]; unreadCount: number }>;
    create(input: {
      name: string;
      kind: import("@chorux/core").WatcherKind;
      target: string;
      botId?: string | null;
      intervalSec?: number;
      autoRun?: boolean;
      promptTemplate?: string | null;
    }): Promise<import("@chorux/core").WatcherRecord>;
    update(id: string, patch: { enabled?: boolean; autoRun?: boolean; intervalSec?: number }): Promise<import("@chorux/core").WatcherRecord | null>;
    check(id: string): Promise<{ ok: boolean; changed?: boolean; inboxItemId?: string; error?: string }>;
    delete(id: string): Promise<boolean>;
  };
}

/* ------------------------------------------------------------------ */
/* Tool definition                                                     */
/* ------------------------------------------------------------------ */

export interface ToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  risk: Risk;
  riskFor?(input: unknown): Risk;
  concurrency: "parallel" | "serial";
  /** Tools in the golden seven are always sent to the model. */
  core?: boolean;
  maxResultChars?: number;
  execute(input: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
  preUse?(input: z.infer<S>, ctx: ToolContext): Promise<void>;
  postUse?(input: z.infer<S>, result: ToolResult, ctx: ToolContext): Promise<void>;
}

export type AnyTool = ToolDefinition<any>;

export function operationRisk(tool: AnyTool | undefined, input: unknown): Risk | undefined {
  return tool?.riskFor?.(input) ?? tool?.risk;
}

export interface LlmToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolExecution {
  result: ToolResult;
  risk: Risk;
  logPath?: string;
  spilled: boolean;
  durationMs: number;
}

/* ------------------------------------------------------------------ */
/* File state tracker (Read-before-Edit + staleness)                   */
/* ------------------------------------------------------------------ */

export class FileStateTracker {
  private memory = new Map<string, { sha: string; mtimeMs: number }>();

  constructor(private storage: Storage, private sessionId: string) {}

  key(path: string): string { return resolve(path); }

  async recordRead(path: string): Promise<{ sha: string; mtimeMs: number }> {
    const abs = this.key(path);
    const { readFileSync, statSync } = await import("node:fs");
    const buf = readFileSync(abs);
    const s = { sha: createHash("sha256").update(buf).digest("hex"), mtimeMs: statSync(abs).mtimeMs };
    this.memory.set(abs, s);
    this.storage.recordRead(this.sessionId, abs, s.sha, s.mtimeMs);
    return s;
  }

  recordWrite(path: string): void {
    const abs = this.key(path);
    try {
      const buf = readFileSync(abs);
      const s = { sha: createHash("sha256").update(buf).digest("hex"), mtimeMs: statSync(abs).mtimeMs };
      this.memory.set(abs, s);
      this.storage.recordRead(this.sessionId, abs, s.sha, s.mtimeMs);
    } catch { /* deleted */ }
  }

  /** Throws a descriptive error when Edit/Write must be refused. */
  assertFresh(path: string, requireRead = true): void {
    const abs = this.key(path);
    if (!existsSync(abs)) return;
    const known = this.memory.get(abs) ?? this.storage.getRead(this.sessionId, abs);
    if (!known) {
      if (requireRead) {
        throw new Error(`File has not been read in this session: ${path}. Call Read first.`);
      }
      return;
    }
    const buf = readFileSync(abs);
    const sha = createHash("sha256").update(buf).digest("hex");
    if (sha !== known.sha) {
      throw new Error(
        `File has been modified since last read: ${path}. Call Read again before editing (external change or another agent wrote it).`,
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Permission gate + OS sandbox policy                                 */
/* ------------------------------------------------------------------ */

export type PermissionMode = "readonly" | "ask" | "auto" | "yolo";

export interface PermissionDecision {
  allowed: boolean;
  reason?: string;
  code?: "policy_blocked" | "declined";
  meta?: ApprovalMetadata;
}

const DANGEROUS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+\/(?:\s|$)/i,
  /\bmkfs\./i, /\bdd\s+.*of=\/dev\//i, /\b(shutdown|reboot|halt)\b/i,
  /\bgit\s+push\s+.*--force\b/i, /\bgit\s+reset\s+--hard\b/i,
  /\bsudo\b/i, /\bcurl\b[^|]*\|\s*(?:ba)?sh/i, /\bchmod\s+-R\s+777\s+\//i,
];

function compileAnchoredGlob(pattern: string, singleStarMatchesSlash = false): RegExp {
  let p = pattern.replace(/\\/g, "/").trim();
  if (p.startsWith("./")) p = p.slice(2);
  let out = "^";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        i++;
        if (p[i + 1] === "/") { i++; out += "(?:.*/)?"; }
        else out += ".*";
      } else {
        out += singleStarMatchesSlash ? ".*" : "[^/]*";
      }
    } else if (c === "?") {
      out += singleStarMatchesSlash ? "." : "[^/]";
    } else if ("+^${}()|[]\\.".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out);
}

function resolveExistingAncestor(target: string): string {
  const abs = resolve(target);
  let cursor = abs;
  const tail: string[] = [];
  while (true) {
    try {
      return join(realpathSync(cursor), ...tail);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.unshift(cursor.slice(parent === "/" ? 1 : parent.length + 1));
      cursor = parent;
    }
  }
}

function resolvePatternAncestor(pattern: string): string {
  const normalized = pattern.replace(/\\/g, "/");
  const globIndex = normalized.search(/[*?]/);
  if (globIndex === -1) return resolveExistingAncestor(normalized);
  const slashBeforeGlob = normalized.lastIndexOf("/", globIndex);
  const prefix = slashBeforeGlob > 0 ? normalized.slice(0, slashBeforeGlob) : "/";
  const suffix = normalized.slice(slashBeforeGlob);
  const realPrefix = prefix === "/" ? "/" : resolveExistingAncestor(prefix).replace(/\\/g, "/");
  return (realPrefix === "/" ? "" : realPrefix) + suffix;
}

export function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rawRoot = resolve(rootDir);
  const rawCand = resolve(rawRoot, candidatePath);
  // Resolve symlinks on both root and candidate ancestor before containment check;
  // trusting lexical relative() alone lets workspace symlinks escape outside root.
  const realRoot = resolveExistingAncestor(rawRoot);
  const realCand = resolveExistingAncestor(rawCand);
  const realRel = relative(realRoot, realCand);
  return realRel === "" || (realRel !== ".." && !realRel.startsWith(`..${sep}`) && !isAbsolute(realRel));
}

function hasUnquotedShellControl(text: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') { quote = null; continue; }
      if (ch === "`" || (ch === "$" && text[i + 1] === "(")) return true;
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (";&|\n\r`".includes(ch) || (ch === "$" && text[i + 1] === "(")) return true;
  }
  return false;
}

function matchBashArg(argPattern: string, command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (argPattern.endsWith(":*")) {
    const prefix = argPattern.slice(0, -2).trim();
    if (!prefix) return false;
    if (prefix.includes("*") || prefix.includes("?")) {
      if (!compileAnchoredGlob(prefix, true).test(trimmed) && !compileAnchoredGlob(`${prefix}*`, true).test(trimmed)) {
        return false;
      }
      return hasUnquotedShellControl(prefix) || !hasUnquotedShellControl(trimmed);
    }
    if (trimmed === prefix) return true;
    if (!trimmed.startsWith(prefix)) return false;
    const nextChar = trimmed[prefix.length];
    const validBoundary = prefix.endsWith("/") || prefix.endsWith("=") || /[\s]/u.test(nextChar);
    if (!validBoundary) return false;
    const remainder = trimmed.slice(prefix.length);
    return hasUnquotedShellControl(prefix) || !hasUnquotedShellControl(remainder);
  }
  if (argPattern.includes("*") || argPattern.includes("?")) {
    if (!compileAnchoredGlob(argPattern, true).test(trimmed)) return false;
    return hasUnquotedShellControl(argPattern) || !hasUnquotedShellControl(trimmed);
  }
  return trimmed === argPattern;
}

function matchWebArg(argPattern: string, rawUrl: string): boolean {
  if (!rawUrl) return false;
  const pat = argPattern.replace(/^domain:/i, "").trim().toLowerCase();
  if (!pat) return false;
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
  } catch {
    return compileAnchoredGlob(pat, true).test(rawUrl.toLowerCase());
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return false;
  if (pat.includes("/")) {
    const patNoScheme = pat.replace(/^https?:\/\//i, "");
    const target = `${hostname}${parsed.pathname}${parsed.search}`.toLowerCase();
    return compileAnchoredGlob(patNoScheme, false).test(target);
  }
  if (pat.includes("*") || pat.includes("?")) {
    return compileAnchoredGlob(pat, false).test(hostname);
  }
  return hostname === pat || hostname.endsWith(`.${pat}`);
}

function matchPathArg(argPattern: string, rawPath: string, cwd: string): boolean {
  let pat = argPattern.replace(/\\/g, "/").trim();
  if (!pat) return false;
  if (pat === "~" || pat.startsWith("~/")) {
    pat = homedir().replace(/\\/g, "/") + pat.slice(1);
  }
  const base = resolve(cwd);
  const absPath = resolve(base, rawPath.trim()).replace(/\\/g, "/");
  if (pat.startsWith("/")) {
    const resolvedPat = posix.resolve(pat);
    if (compileAnchoredGlob(resolvedPat, false).test(absPath)) return true;
    const realAbs = resolveExistingAncestor(absPath).replace(/\\/g, "/");
    const realPat = resolvePatternAncestor(resolvedPat).replace(/\\/g, "/");
    return compileAnchoredGlob(realPat, false).test(realAbs);
  }
  const rel = relative(base, absPath).replace(/\\/g, "/");
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return false;
  const cleanRel = rel.replace(/^\.\//, "");
  if (!pat.includes("/")) {
    const name = cleanRel.split("/").pop() ?? cleanRel;
    const re = compileAnchoredGlob(pat, false);
    return re.test(cleanRel) || re.test(name);
  }
  if (compileAnchoredGlob(pat, false).test(cleanRel)) return true;
  if (pat.startsWith("**/")) {
    return compileAnchoredGlob(pat.slice(3), false).test(cleanRel);
  }
  return false;
}

const FILE_PATH_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "Read", "Glob", "Grep", "FileOps"]);

/**
 * Evaluate a permission allow/deny rule such as `"Bash"`, `"Bash(git status:*)"`,
 * `"WebFetch(github.com)"`, `"Edit(/dir/*)"`, or `"mcp__*"` against a tool invocation.
 */
export function matchPermissionRule(
  rule: string,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  const openIdx = trimmed.indexOf("(");
  const hasArgs = openIdx > 0 && trimmed.endsWith(")");
  const toolPattern = hasArgs ? trimmed.slice(0, openIdx).trim() : trimmed;
  const argPattern = hasArgs ? trimmed.slice(openIdx + 1, -1).trim() : undefined;

  if (!compileAnchoredGlob(toolPattern, false).test(toolName)) return false;
  if (argPattern === undefined) return true;
  if (!argPattern) return false;
  if (argPattern === "*" || argPattern === "**") return true;

  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    return matchBashArg(argPattern, command);
  }

  if (toolName === "WebFetch" || ((toolName === "Browser" || toolName === "Screenshot") && typeof input.url === "string")) {
    const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
    return matchWebArg(argPattern, rawUrl);
  }

  if (FILE_PATH_TOOLS.has(toolName)) {
    const rawPath = input.file_path ?? input.notebook_path ?? input.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return false;
    return matchPathArg(argPattern, rawPath, cwd);
  }

  const candidate = input.query ?? input.name ?? input.source ?? input.command ?? input.url ?? input.file_path ?? input.path;
  if (typeof candidate !== "string") return false;
  if (argPattern.endsWith(":*")) {
    const prefix = argPattern.slice(0, -2).trim();
    return Boolean(prefix) && (candidate === prefix || candidate.startsWith(`${prefix} `));
  }
  if (argPattern.includes("*") || argPattern.includes("?")) {
    return compileAnchoredGlob(argPattern, true).test(candidate);
  }
  return candidate === argPattern;
}

function buildApprovalMeta(tool: string, risk: Risk, argsObj: Record<string, unknown>, cwd: string): ApprovalMetadata {
  const meta = riskAssessmentForTool(tool, risk, argsObj, cwd);
  if (tool === "Edit" && typeof argsObj.old_string === "string" && typeof argsObj.new_string === "string") {
    const minus = argsObj.old_string.split("\n").slice(0, 30).map((line) => `- ${line}`);
    const plus = argsObj.new_string.split("\n").slice(0, 30).map((line) => `+ ${line}`);
    meta.diffPreview = [...minus, ...plus].join("\n").slice(0, 2_000);
  } else if (tool === "Write" && typeof argsObj.content === "string") {
    const plus = argsObj.content.split("\n").slice(0, 40).map((line) => `+ ${line}`);
    meta.diffPreview = plus.join("\n").slice(0, 2_000);
  }
  return meta;
}

export class PermissionGate {
  public sessionAllow: string[] = [];
  public trustedPaths: string[] = [];
  public onPersistAllowRule?: (rule: string) => void;
  public onPersistTrustedPath?: (dirPath: string) => void;

  constructor(
    public mode: PermissionMode = "auto",
    public allow: string[] = [],
    public deny: string[] = [],
    options?: {
      sessionAllow?: string[];
      trustedPaths?: string[];
      onPersistAllowRule?: (rule: string) => void;
      onPersistTrustedPath?: (dirPath: string) => void;
    },
  ) {
    if (options?.sessionAllow) this.sessionAllow = [...options.sessionAllow];
    if (options?.trustedPaths) this.trustedPaths = [...options.trustedPaths];
    this.onPersistAllowRule = options?.onPersistAllowRule;
    this.onPersistTrustedPath = options?.onPersistTrustedPath;
  }

  isPathTrusted(filePath: string, cwd: string, extraTrustedPaths: readonly string[] = [], extraTmpDir?: string): boolean {
    if (isWithinDirectory(cwd, filePath)) return true;
    for (const trusted of [...this.trustedPaths, ...extraTrustedPaths]) {
      if (trusted && isWithinDirectory(trusted, filePath)) return true;
    }
    if (extraTmpDir && isWithinDirectory(extraTmpDir, filePath)) return true;
    if (isWithinDirectory("/tmp", filePath) || isWithinDirectory("/private/tmp", filePath)) return true;
    return false;
  }

  async check(tool: string, risk: Risk, input: unknown, ctx?: ToolContext, mcp = false): Promise<PermissionDecision> {
    const argsObj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const cwd = ctx?.cwd ?? process.cwd();
    const meta = buildApprovalMeta(tool, risk, argsObj, cwd);

    const project = ctx?.projectPolicy?.();
    if (project && ctx) {
      const reason = await projectToolDenial(project, ctx.cwd, tool, risk, input, mcp);
      if (reason) return { allowed: false, code: "policy_blocked", reason, meta };
    }
    if (this.deny.some((p) => matchPermissionRule(p, tool, argsObj, cwd))) {
      return { allowed: false, code: "policy_blocked", reason: `Tool "${tool}" is denied by policy.`, meta };
    }

    const args = input as { action?: string; url?: string; target?: string } | undefined;
    const internet = tool === "Browser" || tool === "WebSearch" || tool === "WebFetch" || (tool === "Screenshot" && Boolean(args?.url));
    const screenCapture = tool === "Screenshot" && args?.target === "screen";
    const fileTool = tool === "Edit" || tool === "Write" || tool === "NotebookEdit";

    if (this.mode === "readonly") {
      if (risk !== "read-only" || internet || screenCapture) {
        return {
          allowed: false,
          code: "policy_blocked",
          reason: "Read-only mode is active. The agent can inspect files but cannot write, run commands, or use the internet.",
          meta,
        };
      }
      return { allowed: true, meta };
    }

    // Full access: nothing is ever confirmed.
    if (this.mode === "yolo") return { allowed: true, meta };

    const allowMatched =
      this.allow.some((p) => matchPermissionRule(p, tool, argsObj, cwd))
      || this.sessionAllow.some((p) => matchPermissionRule(p, tool, argsObj, cwd));

    if (allowMatched) return { allowed: true, meta };

    const dangerousCommand = tool === "Bash"
      ? DANGEROUS.find((re) => re.test(String((input as { command?: string })?.command ?? "")))
      : undefined;

    // Confirm edits: every write, command and web request needs approval.
    if (this.mode === "ask") {
      if (tool === "Bash") {
        const command = String((input as { command?: string })?.command ?? "");
        const title = dangerousCommand ? "Dangerous command" : "Run command";
        const ok = await this.approve(ctx, title, command, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied the command.", meta };
      }
      if (tool === "InstallSkill") {
        const source = String((input as { source?: string })?.source ?? "");
        const ok = await this.approve(ctx, "Install skill", source, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied skill installation.", meta };
      }
      if (fileTool) {
        const file = String((input as { file_path?: string; notebook_path?: string })?.file_path
          ?? (input as { notebook_path?: string })?.notebook_path ?? "");
        const ok = await this.approve(ctx, "Edit file", file, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied the file change.", meta };
      }
      if (screenCapture) {
        const ok = await this.approve(ctx, "Capture the screen", "Capture the main display as an image.", meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied screen capture.", meta };
      }
      if (internet) {
        const query = String((input as { query?: string; url?: string })?.query
          ?? (input as { url?: string })?.url ?? args?.action ?? "");
        const ok = await this.approve(ctx, "Web access", query, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied web access.", meta };
      }
      return { allowed: true, meta };
    }

    // Confirm risky (default): dangerous commands and writes outside the workspace.
    if (tool === "Bash") {
      const command = String((input as { command?: string })?.command ?? "");
      if (dangerousCommand) {
        if (!ctx?.requestApproval) {
          return { allowed: false, code: "policy_blocked", reason: `Command blocked by safety policy: ${command.slice(0, 200)}`, meta };
        }
        const ok = await this.approve(ctx, "Dangerous command", command, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied the dangerous command.", meta };
      }
      return { allowed: true, meta };
    }
    if (fileTool && ctx?.cwd) {
      const raw = String((input as { file_path?: string })?.file_path
        ?? (input as { notebook_path?: string })?.notebook_path ?? "");
      const file = resolve(ctx.cwd, raw);
      if (!this.isPathTrusted(file, ctx.cwd, ctx.trustedPaths, ctx.tmpDir)) {
        const ok = await this.approve(ctx, "Write outside workspace", file, meta, tool);
        return ok ? { allowed: true, meta } : { allowed: false, code: "declined", reason: "User denied the write outside the workspace.", meta };
      }
    }
    return { allowed: true, meta };
  }

  private async approve(
    ctx: ToolContext | undefined,
    title: string,
    detail: string,
    meta?: ApprovalMetadata,
    toolName?: string,
  ): Promise<boolean> {
    if (!ctx?.requestApproval) return false;
    const response = await ctx.requestApproval(title, detail.slice(0, 400), undefined, meta);
    if (typeof response === "boolean") return response;
    if (!response || !response.approved || response.decision === "deny") return false;

    const explicitPattern = response.pattern?.trim();
    const rule = explicitPattern || meta?.suggestedPattern || toolName;
    const trustPath = response.trustPath?.trim();

    if (response.decision === "session" && rule) {
      if (!this.sessionAllow.includes(rule)) this.sessionAllow.push(rule);
    } else if (response.decision === "always" && rule && (!trustPath || explicitPattern)) {
      if (!this.allow.includes(rule)) this.allow.push(rule);
      this.onPersistAllowRule?.(rule);
    }

    if (trustPath) {
      const resolvedDir = resolve(ctx.cwd, trustPath);
      if (!this.trustedPaths.includes(resolvedDir)) this.trustedPaths.push(resolvedDir);
      if (ctx.trustedPaths && !ctx.trustedPaths.includes(resolvedDir)) ctx.trustedPaths.push(resolvedDir);
      this.onPersistTrustedPath?.(resolvedDir);
    }
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* Spill-to-file                                                       */
/* ------------------------------------------------------------------ */

export const SPILL_THRESHOLD_CHARS = 100_000;
export const SPILL_LOG_LIMIT = 500_000;
const HEAD_LINES = 100;
const TAIL_LINES = 100;
const MAX_PREVIEW_CHARS = 8_000;
const TOOL_OUTPUT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
let lastToolOutputSweepAt = 0;

function sweepOldToolOutputs(dir: string) {
  const now = Date.now();
  if (now - lastToolOutputSweepAt < 60 * 60 * 1000) return;
  lastToolOutputSweepAt = now;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const full = join(dir, name);
      try {
        if (now - statSync(full).mtimeMs > TOOL_OUTPUT_TTL_MS) unlinkSync(full);
      } catch { /* ignore individual entries */ }
    }
  } catch { /* ignore sweep failures */ }
}

function boundSection(text: string, fromEnd: boolean): string {
  if (text.length <= MAX_PREVIEW_CHARS) return text;
  return fromEnd
    ? `… (truncated; showing last ${MAX_PREVIEW_CHARS.toLocaleString()} chars)\n` + text.slice(-MAX_PREVIEW_CHARS)
    : text.slice(0, MAX_PREVIEW_CHARS) + `\n… (truncated; showing first ${MAX_PREVIEW_CHARS.toLocaleString()} chars)`;
}

export function spillOutput(callId: string, name: string, content: string, tmpDir: string): { content: string; logPath?: string } {
  if (content.length <= SPILL_THRESHOLD_CHARS) return { content };
  const dir = join(tmpDir, "tool_outputs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = join(dir, `${callId}.log`);
  writeFileSync(logPath, content, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(logPath, 0o600); } catch { /* ignore on platforms without POSIX modes */ }
  sweepOldToolOutputs(dir);

  const lines = content.split("\n");
  const head = boundSection(lines.slice(0, HEAD_LINES).join("\n"), false);
  const tail = boundSection(lines.slice(-TAIL_LINES).join("\n"), true);
  const structure = summarizeStructure(content);
  const summary = [
    `[Output from ${name} exceeded ${SPILL_THRESHOLD_CHARS.toLocaleString()} chars and was spilled to disk — nothing was discarded from the log.]`,
    `Full output (${lines.length.toLocaleString()} lines, ${content.length.toLocaleString()} chars) saved to ${logPath}.`,
    structure,
    ``,
    `--- first ${HEAD_LINES} lines ---`,
    head,
    ``,
    `--- last ${TAIL_LINES} lines ---`,
    tail,
    ``,
    `Use Read with offset/limit or Grep on ${logPath} to inspect other sections.`,
  ].filter(Boolean).join("\n");
  return { content: summary, logPath };
}

function summarizeStructure(content: string): string {
  const lines = content.split("\n");
  const buckets = new Map<string, number>();
  for (const line of lines) {
    const m = line.match(/^(?:\s*)([A-Z][A-Za-z0-9 _-]{2,40}):/);
    if (m) buckets.set(m[1], (buckets.get(m[1]) ?? 0) + 1);
  }
  const top = [...buckets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (!top.length) return "";
  return `Structure map (recurring line prefixes): ${top.map(([k, v]) => `${k}×${v}`).join(", ")}`;
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const DEFAULT_TOOL_TIMEOUT_MS = Math.max(
  0,
  Number(process.env.CHORUX_TOOL_TIMEOUT_MS || 30 * 60_000) || 30 * 60_000,
);

export class ToolRegistry {
  private tools = new Map<string, AnyTool>();

  register(tool: AnyTool): this {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: AnyTool[]): this {
    for (const t of tools) this.register(t);
    return this;
  }

  get(name: string): AnyTool | undefined { return this.tools.get(name); }
  list(): AnyTool[] { return [...this.tools.values()]; }
  names(): string[] { return [...this.tools.keys()]; }

  core(): AnyTool[] { return this.list().filter((t) => t.core); }
  deferred(): AnyTool[] { return this.list().filter((t) => !t.core); }

  definitions(names?: string[]): LlmToolDef[] {
    const tools = names ? names.map((n) => this.tools.get(n)).filter(Boolean) as AnyTool[] : this.list();
    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: normalizeObjectToolSchema(z.toJSONSchema(t.schema, { io: "input", unrepresentable: "any" })),
    }));
  }

  /** One-line stubs for lazy loading. */
  stubs(): Array<{ name: string; description: string; risk: Risk }> {
    return this.list().map((t) => ({ name: t.name, description: t.description.split("\n")[0].slice(0, 200), risk: t.risk }));
  }

  async execute(
    name: string,
    rawInput: unknown,
    ctx: ToolContext,
    callId = `call_${Date.now().toString(36)}`,
    beforeDispatch?: () => void,
    timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  ): Promise<ToolExecution> {
    const started = Date.now();
    const tool = this.tools.get(name);
    const risk = operationRisk(tool, rawInput) ?? "read-only";
    const failed = (content: string, code: ToolFailureCode): ToolExecution => ({
      result: { content, isError: true, failure: toolFailure(code) },
      risk, spilled: false, durationMs: Date.now() - started,
    });
    if (!tool) return failed(`Unknown tool: ${name}. Available: ${this.names().join(", ")}`, "tool_missing");
    const parsed = tool.schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue: z.core.$ZodIssue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      return failed(`Invalid input for ${name}: ${issues.join("; ")}`, "invalid_input");
    }
    if (ctx.planMode.active && risk !== "read-only") {
      return failed(`Blocked: plan mode is read-only. Finish the plan and call ExitPlanMode before using ${name}.`, "policy_blocked");
    }
    // Chat mode guard: even if a schema slips through, nothing that can change
    // the workspace or the machine is dispatched. Task (read-only research) and
    // session-local planning tools (TaskCreate/TaskUpdate) remain allowed.
    if (ctx.readOnlyRun && risk !== "read-only") {
      const researchOnly = name === "Task"
        && !(Array.isArray((parsed.data as { write_scope?: unknown } | null)?.write_scope)
          && ((parsed.data as { write_scope: unknown[] }).write_scope.length > 0));
      const sessionPlanningOnly = name === "TaskCreate" || name === "TaskUpdate";
      if (!researchOnly && !sessionPlanningOnly) {
        return failed(`${name} changes the workspace, which Chat mode does not do. Switch to Build to apply it.`, "policy_blocked");
      }
    }
    const timeoutController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      ctx.signal.throwIfAborted();
      const permission = await ctx.permissions.check(name, risk, parsed.data, ctx);
      ctx.signal.throwIfAborted();
      if (!permission.allowed) return failed(`Denied: ${permission.reason}`, permission.code ?? "policy_blocked");
      const currentPolicy = ctx.projectPolicy?.();
      if (currentPolicy) {
        const reason = await projectToolDenial(currentPolicy, ctx.cwd, name, risk, parsed.data);
        if (reason) return failed(reason, "policy_blocked");
      }
      beforeDispatch?.();
      const execSignal = AbortSignal.any([ctx.signal, timeoutController.signal]);
      const toolCtx: ToolContext = { ...ctx, signal: execSignal };
      const timeoutPromise = timeoutMs > 0
        ? new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`Tool "${name}" timed out after ${Math.round(timeoutMs / 1000)}s`);
              timeoutController.abort(err);
              reject(err);
            }, timeoutMs);
            timer.unref?.();
          })
        : undefined;
      const runPromise = (async () => {
        await tool.preUse?.(parsed.data, toolCtx);
        const result = await tool.execute(parsed.data, toolCtx);
        await tool.postUse?.(parsed.data, result, toolCtx);
        return result;
      })();
      const result = timeoutPromise ? await Promise.race([runPromise, timeoutPromise]) : await runPromise;
      const spilled = spillOutput(callId, name, result.content, ctx.tmpDir);
      return {
        result: { ...result, content: spilled.content,
          failure: result.failure ?? (result.isError ? toolFailure("execution_failed") : undefined) },
        risk, logPath: spilled.logPath, spilled: Boolean(spilled.logPath),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const timedOut = timeoutController.signal.aborted && !ctx.signal.aborted;
      const message = redact(err instanceof Error ? err.message : String(err));
      const code: ToolFailureCode = timedOut ? "timeout" : ctx.signal.aborted ? "cancelled" : "execution_failed";
      return failed(`Error from ${name}: ${message}`, code);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Helpers shared by tools                                             */
/* ------------------------------------------------------------------ */

export function resolvePath(ctx: { cwd: string }, p: string): string {
  return isAbsolute(p) ? p : resolve(ctx.cwd, p);
}

export function relPath(ctx: { cwd: string }, p: string): string {
  return relative(ctx.cwd, p) || ".";
}

export function previewSuggestion(sessionId: string, items: Array<Omit<Suggestion, "id">>): Suggestion[] {
  return items.map((s, i) => ({ ...s, id: `${sessionId}_s${Date.now().toString(36)}_${i}` }));
}

export function saveVersion(tmpDir: string, path: string, content: string): string {
  const h = createHash("sha1").update(path + content).digest("hex").slice(0, 16);
  const dir = join(tmpDir, "file_versions", h.split("")[0]);
  mkdirSync(dir, { recursive: true });
  const out = join(dir, h + ".bak");
  if (!existsSync(out)) writeFileSync(out, content);
  return out;
}

export function logEvent(ctx: ToolContext, event: ChoruxEvent): void {
  try { ctx.emit(event); } catch { /* listeners are best-effort */ }
}

export function appendBgLog(path: string, chunk: string): void {
  try { appendFileSync(path, chunk); } catch { /* ignore */ }
}

export * from "./files";
export { FindSymbolTool, RepoMapTool, mapRepository, searchWorkspaceSymbols, type SymbolSearchHit } from "./repo-map";
export { invalidateSearchIndex, searchFiles } from "./file-search-client";
export * from "./shell";
export * from "./tasks";
export * from "./plan";
export * from "./collab";
export * from "./skills";
export {
  BrowserTool,
  acquireBrowserSpaceHandle,
  activeBrowserRun, releaseBrowserRun,
  browserSmoke,
  capSnapshotText,
  closeBrowserProfile,
  closeBrowsers,
  detectEgoLiteCdp,
  exportCookiesFromBrowserProfile,
  getBrowserRecording,
  getSessionBrowser,
  getSessionBrowserState,
  getSessionBrowserThumb,
  importSessionToBrowser,
  listActiveBrowserSessions,
  MAX_DEFAULT_SNAPSHOT_CHARS,
  MAX_TABS_PER_SPACE,
  normalizeImportedCookie,
  openSessionBrowser,
  probeBrowser,
  readBrowserSmoke,
  startBrowserRecording,
  stopBrowserRecording,
  switchSessionBrowserSlotOrTab,
  type BrowserInputCommand,
  type BrowserLiveState,
  type BrowserSpaceHandle,
  type BrowserStepTimings,
  type BrowserViewerEvent,
  type BrowserViewerMode,
  type EgoLiteStatus,
  type ImportedBrowserCookie,
} from "./browser";
export * from "./computer/index";
export * from "./watchers";
export { ConnectorTool } from "./connectors";
export * from "./search";
export * from "./frames";
export * from "./automations";
export * from "./wait";
export * from "./bot-tools";
export * from "./deliverables";
export * from "./registry";

export { screenshotBrowser, screenCaptureAllowed } from "./screenshots";

export { projectToolDenial } from "./project-policy";
