import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  killProcessGroup,
  redact,
  redactUserPaths,
  registerProcessGroupCleanup,
  sha256,
  type CommandHookMatcher,
  type HookExecutionRecord,
  type LifecycleHookEvent,
  type LifecycleHooksConfig,
  type RunHookResult,
  type WorkRun,
} from "@chorux/core";
import { currentCheckEvidence } from "./evidence";

const SOURCE = ".chorux/hooks.json";
const MAX_BYTES = 32 * 1024;
const TIME_MS = 500;
const PHASES = ["pre", "post", "cancel"] as const;
type Phase = typeof PHASES[number];
type Rule = { id: string } & (
  | { check: "file_exists" | "file_absent"; path: string }
  | { check: "record" | "verified_changes" }
);
interface Workflow {
  root: string;
  revision: string;
  rules: Partial<Record<Phase, Rule[]>>;
}

const LIFECYCLE_EVENTS: readonly LifecycleHookEvent[] = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "Notification",
];
const LIFECYCLE_EVENT_SET = new Set<string>(LIFECYCLE_EVENTS);
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MAX_HOOK_OUTPUT_CHARS = 64 * 1024;
const MAX_PLAIN_CONTEXT_CHARS = 4000;

export class RunHookBlocked extends Error {}

function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function map(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseRule(value: unknown, phase: Phase): Rule {
  if (!map(value) || typeof value.id !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(value.id)) {
    throw new RunHookBlocked("Each workflow hook needs a short identifier.");
  }
  const { id, check, path } = value;
  if (Object.keys(value).some((key) => !["id", "check", "path"].includes(key))) {
    throw new RunHookBlocked("A workflow hook has an unsupported property.");
  }
  if (check === "record" || (check === "verified_changes" && phase === "post")) {
    if (path !== undefined) throw new RunHookBlocked("This workflow hook does not take a file path.");
    return { id, check };
  }
  if ((check === "file_exists" || check === "file_absent") && typeof path === "string" && path.length <= 240
      && !isAbsolute(path) && !/[\\\x00-\x1f]/.test(path)
      && path.split("/").every((segment) => segment && segment !== "." && segment !== "..")) return { id, check, path };
  throw new RunHookBlocked("A workflow hook has an unsupported check or workspace path.");
}

function isPureLifecycleHooksDocument(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every((item) => map(item) && typeof item.event === "string" && LIFECYCLE_EVENT_SET.has(item.event));
  }
  if (!map(value)) return false;
  if (value.version !== undefined && value.version !== 2) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return true;
  return keys.every((key) => key === "version" || key === "hooks" || LIFECYCLE_EVENT_SET.has(key));
}

function parseWorkflow(root: string, data: Buffer): Workflow | undefined {
  let value: unknown;
  try { value = JSON.parse(data.toString("utf8")); }
  catch { throw new RunHookBlocked("The workspace workflow file is not valid JSON."); }
  if (isPureLifecycleHooksDocument(value)) {
    return undefined;
  }
  if (!map(value) || value.version !== 1 || Object.keys(value).some((key) => key !== "version" && key !== "hooks" && !PHASES.includes(key as Phase))) {
    throw new RunHookBlocked("The workspace workflow file must use version 1 and known phases.");
  }
  const rules: Workflow["rules"] = {};
  for (const phase of PHASES) {
    const entries = value[phase];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length > 8) throw new RunHookBlocked("A workflow phase can have up to eight checks.");
    const parsed = entries.map((rule) => parseRule(rule, phase));
    if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) throw new RunHookBlocked("Workflow hook IDs must be unique within a phase.");
    rules[phase] = parsed;
  }
  return { root, revision: sha256(data), rules };
}

async function bounded<T>(task: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(TIME_MS);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  signal.throwIfAborted();
  let abort!: () => void;
  const expired = new Promise<never>((_, reject) => {
    abort = () => reject(new RunHookBlocked("The workspace workflow check was interrupted or timed out."));
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([task(signal), expired]); }
  finally { signal.removeEventListener("abort", abort); }
}

export async function loadRunHooks(cwd: string, cancel: AbortSignal): Promise<Workflow | undefined> {
  return bounded(async (signal) => {
    const root = await realpath(cwd).catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!root) return undefined;
    const directory = await lstat(join(root, ".chorux")).catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!directory?.isDirectory()) return undefined;
    const config = join(root, SOURCE);
    const entry = await lstat(config).catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!entry) return undefined;
    const actual = await realpath(config);
    if (!within(root, actual) || !entry.isFile()) throw new RunHookBlocked("Keep the workflow file inside the workspace as a regular file.");
    signal.throwIfAborted();
    const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new RunHookBlocked("The workspace workflow file exceeds 32 KiB.");
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let count = 0;
      while (count < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
        if (!bytesRead) break;
        count += bytesRead;
      }
      if (count > MAX_BYTES) throw new RunHookBlocked("The workspace workflow file exceeds 32 KiB.");
      return parseWorkflow(root, buffer.subarray(0, count));
    } finally { await file.close(); }
  }, cancel);
}

async function filePresent(root: string, path: string, signal: AbortSignal): Promise<boolean> {
  let current = root;
  for (const component of path.split("/")) {
    signal.throwIfAborted();
    const location = join(current, component);
    const entry = await lstat(location).catch((error) => {
      if (missing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!entry) return false;
    current = entry.isSymbolicLink() ? await realpath(location) : location;
    if (!within(root, current)) throw new RunHookBlocked("The workflow check points outside the workspace.");
  }
  return (await stat(current)).isFile();
}

export async function evaluateRunHooks(
  workflow: Workflow, phase: Phase, work?: WorkRun | null, cancel?: AbortSignal,
): Promise<RunHookResult[]> {
  const hooks = workflow.rules[phase] ?? [];
  if (!hooks.length) return [];
  const results: RunHookResult[] = [];
  const result = (rule: Rule, outcome: RunHookResult["outcome"], detail: string) => ({
    id: rule.id, phase, outcome, detail, version: 1 as const, revision: workflow.revision,
  });
  try {
    await bounded(async (signal) => {
      for (const rule of hooks) {
        signal.throwIfAborted();
        if (rule.check === "record") {
          results.push(result(rule, "passed", "Run lifecycle recorded."));
        } else if (rule.check === "verified_changes") {
          const changed = Boolean(work && (work.files.length || work.workspaceChanged));
          const verified = Boolean(work && currentCheckEvidence(work).some((item) => item.status === "passed"));
          results.push(result(rule, !changed || verified ? "passed" : "blocked", changed
            ? verified ? "Changes have a current passing check." : "Run a project check for the current changes."
            : "No workspace changes to verify."));
        } else if ("path" in rule) {
          try {
            const present = await filePresent(workflow.root, rule.path, signal);
            signal.throwIfAborted();
            results.push(result(rule, present === (rule.check === "file_exists") ? "passed" : "blocked",
              present ? `File exists: ${rule.path}` : `File is absent: ${rule.path}`));
          } catch (error) {
            signal.throwIfAborted();
            results.push(result(rule, "failed", error instanceof RunHookBlocked ? error.message : "Could not check the workspace file."));
          }
        }
      }
    }, cancel);
  } catch {
    for (const rule of hooks.slice(results.length)) results.push(result(rule, "failed", "The workflow phase was interrupted or timed out."));
  }
  return results;
}

export const evaluateHooks = evaluateRunHooks;

/* ------------------------------------------------------------------ */
/* Lifecycle Shell Hooks (Claude-Code-style event hooks)              */
/* ------------------------------------------------------------------ */

export interface LifecycleHookRunOptions {
  cwd: string;
  event: LifecycleHookEvent;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: { content: string; isError?: boolean };
  prompt?: string;
  sessionId: string;
  signal?: AbortSignal;
  config?: LifecycleHooksConfig;
}

export interface LifecycleHookRunResult {
  blocked: boolean;
  reason?: string;
  additionalContext?: string[];
  records: HookExecutionRecord[];
}

function getHomeDir(): string {
  return process.env.HOME || homedir();
}

function parseMatcherItem(entry: unknown, fallbackMatcher?: string): CommandHookMatcher[] {
  if (!map(entry)) return [];
  const matcher = typeof entry.matcher === "string" ? entry.matcher : fallbackMatcher;

  if (Array.isArray(entry.hooks)) {
    const out: CommandHookMatcher[] = [];
    for (const nested of entry.hooks) {
      out.push(...parseMatcherItem(nested, matcher));
    }
    return out;
  }

  if (typeof entry.type === "string" && entry.type !== "command") return [];
  if (typeof entry.command !== "string" || !entry.command.trim()) return [];

  const timeoutMs = typeof entry.timeoutMs === "number" && entry.timeoutMs > 0
    ? entry.timeoutMs
    : typeof entry.timeout === "number" && entry.timeout > 0
      ? entry.timeout * 1000
      : undefined;

  return [{
    ...(matcher !== undefined ? { matcher } : {}),
    command: entry.command,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
    ...(typeof entry.description === "string" ? { description: entry.description } : {}),
  }];
}

function collectLifecycleBlock(source: unknown, target: LifecycleHooksConfig): void {
  if (!source) return;
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!map(item) || typeof item.event !== "string" || !LIFECYCLE_EVENT_SET.has(item.event)) continue;
      const event = item.event as LifecycleHookEvent;
      const parsed = parseMatcherItem(item);
      if (parsed.length > 0) {
        target[event] = [...(target[event] ?? []), ...parsed];
      }
    }
    return;
  }

  if (!map(source)) return;
  for (const event of LIFECYCLE_EVENTS) {
    const entries = source[event];
    if (!Array.isArray(entries)) continue;
    const parsed: CommandHookMatcher[] = [];
    for (const entry of entries) parsed.push(...parseMatcherItem(entry));
    if (parsed.length > 0) {
      target[event] = [...(target[event] ?? []), ...parsed];
    }
  }
}

function readLifecycleHooksFile(filePath: string, allowTopLevelEvents: boolean): LifecycleHooksConfig {
  const out: LifecycleHooksConfig = {};
  if (!existsSync(filePath)) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return out;
  }

  if (Array.isArray(parsed)) {
    if (allowTopLevelEvents) collectLifecycleBlock(parsed, out);
    return out;
  }
  if (!map(parsed)) return out;
  if (parsed.hooks !== undefined) {
    collectLifecycleBlock(parsed.hooks, out);
  }
  if (allowTopLevelEvents) {
    collectLifecycleBlock(parsed, out);
  }
  return out;
}

function mergeLifecycleConfigs(target: LifecycleHooksConfig, addition: LifecycleHooksConfig): void {
  for (const event of LIFECYCLE_EVENTS) {
    const list = addition[event];
    if (!list || list.length === 0) continue;
    target[event] = [...(target[event] ?? []), ...list];
  }
}

/**
 * Load lifecycle shell hooks from global (`~/.chorux/settings.json`, `~/.chorux/hooks.json`)
 * and project (`.chorux/settings.json`, `.chorux/hooks.json`) configs.
 */
export function loadLifecycleHooks(cwd: string): LifecycleHooksConfig {
  const home = resolve(getHomeDir());
  const project = resolve(cwd);
  const candidates: Array<{ path: string; allowTopLevel: boolean }> = [
    { path: join(home, ".chorux", "settings.json"), allowTopLevel: false },
    { path: join(home, ".chorux", "hooks.json"), allowTopLevel: true },
    { path: join(project, ".chorux", "settings.json"), allowTopLevel: false },
    { path: join(project, ".chorux", "hooks.json"), allowTopLevel: true },
  ];

  const seen = new Set<string>();
  const merged: LifecycleHooksConfig = {};
  for (const { path, allowTopLevel } of candidates) {
    const normalized = resolve(path);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    mergeLifecycleConfigs(merged, readLifecycleHooksFile(normalized, allowTopLevel));
  }
  return merged;
}

function sanitizeLifecycleConfig(config: LifecycleHooksConfig): LifecycleHooksConfig {
  const cleaned: LifecycleHooksConfig = {};
  for (const event of LIFECYCLE_EVENTS) {
    const entries = config[event];
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const valid = entries
      .filter((item) => item && typeof item.command === "string" && item.command.trim().length > 0)
      .map((item) => ({
        ...(item.matcher !== undefined ? { matcher: item.matcher } : {}),
        command: item.command,
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
        ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        ...(item.description !== undefined ? { description: item.description } : {}),
      }));
    if (valid.length > 0) cleaned[event] = valid;
  }
  return cleaned;
}

/**
 * Persist lifecycle shell hooks to `.chorux/hooks.json` in either `"project"` or `"global"` scope.
 * Preserves existing v1 workflow rules when writing to a project `.chorux/hooks.json`.
 */
export function saveLifecycleHooks(
  cwd: string,
  config: LifecycleHooksConfig,
  scope: "project" | "global" = "project",
): void {
  const baseDir = scope === "global" ? resolve(getHomeDir()) : resolve(cwd);
  const filePath = join(baseDir, ".chorux", "hooks.json");
  mkdirSync(dirname(filePath), { recursive: true });

  const cleaned = sanitizeLifecycleConfig(config);
  let existing: Record<string, unknown> | null = null;
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (map(parsed)) existing = parsed;
    } catch {
      existing = null;
    }
  }

  let output: Record<string, unknown>;
  if (existing && (existing.version === 1 || PHASES.some((p) => p in existing!))) {
    output = { ...existing };
    if (Object.keys(cleaned).length > 0) {
      output.hooks = cleaned;
    } else {
      delete output.hooks;
    }
  } else if (existing && "hooks" in existing && !LIFECYCLE_EVENTS.some((ev) => ev in existing!)) {
    output = { ...existing, hooks: cleaned };
  } else {
    output = { ...cleaned };
  }

  writeFileSync(filePath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchSinglePattern(pattern: string, target: string): boolean {
  if (pattern === "*") return true;

  if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
    const lastSlash = pattern.lastIndexOf("/");
    const source = pattern.slice(1, lastSlash);
    const flags = pattern.slice(lastSlash + 1);
    if (/^[dgimsuvy]*$/.test(flags)) {
      try {
        return new RegExp(source, flags).test(target);
      } catch {
        return false;
      }
    }
  }

  if (pattern.endsWith("(*)") && pattern.length > 3) {
    const prefix = pattern.slice(0, -3);
    if (target === prefix) return true;
  }

  let regexSource = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") regexSource += ".*";
    else if (ch === "?") regexSource += ".";
    else regexSource += escapeRegExp(ch);
  }
  regexSource += "$";
  try {
    return new RegExp(regexSource).test(target);
  } catch {
    return false;
  }
}

/**
 * Match a hook pattern against a target string (e.g. tool name or `Tool(arg)`).
 * Supports empty/`"*"` (match all), `/regex/`, pipe-separated alternatives (`"Edit|Write"`),
 * and glob syntax (`"Bash(*)"`).
 */
export function matchesHookPattern(matcher: string | undefined, target: string | undefined): boolean {
  const trimmed = matcher?.trim();
  if (!trimmed || trimmed === "*") return true;
  if (target === undefined) return false;

  if (trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
    return matchSinglePattern(trimmed, target);
  }

  const alternatives = trimmed.split("|").map((part) => part.trim()).filter(Boolean);
  if (alternatives.length === 0) return false;
  return alternatives.some((alt) => matchSinglePattern(alt, target));
}

function candidateTargets(opts: LifecycleHookRunOptions): string[] {
  const targets: string[] = [];
  if (opts.toolName) {
    targets.push(opts.toolName);
    if (map(opts.toolInput)) {
      if (opts.toolName === "Bash" && typeof opts.toolInput.command === "string") {
        targets.push(`Bash(${opts.toolInput.command})`);
      } else if (typeof opts.toolInput.file_path === "string") {
        targets.push(`${opts.toolName}(${opts.toolInput.file_path})`);
      } else if (typeof opts.toolInput.path === "string") {
        targets.push(`${opts.toolName}(${opts.toolInput.path})`);
      }
    }
  } else if (opts.prompt !== undefined) {
    targets.push(opts.prompt);
  }
  return targets;
}

function hookMatches(matcher: string | undefined, targets: string[]): boolean {
  const trimmed = matcher?.trim();
  if (!trimmed || trimmed === "*") return true;
  if (targets.length === 0) return false;
  return targets.some((target) => matchesHookPattern(trimmed, target));
}

async function readStreamBounded(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
  if (!stream) return "";
  try {
    const text = await new Response(stream).text();
    return text.length > MAX_HOOK_OUTPUT_CHARS ? text.slice(0, MAX_HOOK_OUTPUT_CHARS) : text;
  } catch {
    return "";
  }
}

function extractJsonHookOutcome(stdout: string, stderr: string): {
  blocked: boolean;
  reason?: string;
  additionalContext: string[];
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { blocked: false, additionalContext: [] };

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (map(parsed)) {
        const additionalContext: string[] = [];
        const pushCtx = (val: unknown) => {
          if (typeof val === "string" && val.trim()) additionalContext.push(val.trim());
          else if (Array.isArray(val)) {
            for (const item of val) {
              if (typeof item === "string" && item.trim()) additionalContext.push(item.trim());
            }
          }
        };
        pushCtx(parsed.additionalContext);
        if (map(parsed.hookSpecificOutput)) {
          pushCtx(parsed.hookSpecificOutput.additionalContext);
        }

        const decision = typeof parsed.decision === "string"
          ? parsed.decision.toLowerCase()
          : map(parsed.hookSpecificOutput) && typeof parsed.hookSpecificOutput.permissionDecision === "string"
            ? parsed.hookSpecificOutput.permissionDecision.toLowerCase()
            : undefined;
        const blocked = decision === "deny" || decision === "block" || parsed.continue === false;
        const reason = blocked
          ? (typeof parsed.reason === "string" && parsed.reason.trim())
            || (typeof parsed.stopReason === "string" && parsed.stopReason.trim())
            || stderr.trim()
            || "Blocked by hook"
          : undefined;
        return { blocked, reason, additionalContext };
      }
    } catch {
      // fall back to plain-text stdout handling
    }
  }

  return {
    blocked: false,
    additionalContext: trimmed.length <= MAX_PLAIN_CONTEXT_CHARS ? [trimmed] : [],
  };
}

async function executeHookCommand(
  hook: CommandHookMatcher,
  opts: LifecycleHookRunOptions,
  payloadJson: string,
): Promise<{
  record: HookExecutionRecord;
  blocked: boolean;
  reason?: string;
  additionalContext: string[];
}> {
  const started = Date.now();
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
  const timeoutMs = Math.max(50, hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.CHORUX_HOOK_EVENT = opts.event;
  env.CHORUX_SESSION_ID = opts.sessionId;
  env.CHORUX_CWD = opts.cwd;
  if (opts.toolName) env.CHORUX_TOOL_NAME = opts.toolName;

  const safeCommand = redact(redactUserPaths(hook.command));
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn([shell, "-lc", hook.command], {
      cwd: existsSync(opts.cwd) ? opts.cwd : process.cwd(),
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
  } catch (error) {
    const errMsg = redact(redactUserPaths(error instanceof Error ? error.message : String(error)));
    return {
      record: {
        event: opts.event,
        ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
        command: safeCommand,
        ...(opts.toolName !== undefined ? { toolName: opts.toolName } : {}),
        blocked: false,
        exitCode: -1,
        stderr: errMsg,
        durationMs: Date.now() - started,
        createdAt: started,
      },
      blocked: false,
      additionalContext: [],
    };
  }

  const unregisterCleanup = registerProcessGroupCleanup(proc.pid);

  try {
    proc.stdin.write(payloadJson);
    await proc.stdin.flush();
    await proc.stdin.end();
  } catch {
    // hook may have exited before reading stdin
  }

  let timedOut = false;
  let aborted = false;
  const killChild = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      killProcessGroup(proc.pid, "SIGTERM", 200);
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    killChild();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    readStreamBounded(proc.stdout),
    readStreamBounded(proc.stderr),
  ]).finally(() => {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    unregisterCleanup();
  });

  const durationMs = Date.now() - started;
  const effectiveStderr = timedOut
    ? `${stderr.trim()}\nHook timed out after ${timeoutMs}ms`.trim()
    : aborted
      ? `${stderr.trim()}\nHook aborted`.trim()
      : stderr;

  let blocked = false;
  let reason: string | undefined;
  let additionalContext: string[] = [];

  if (!timedOut && !aborted) {
    if (exitCode === 0) {
      const outcome = extractJsonHookOutcome(stdout, effectiveStderr);
      blocked = outcome.blocked;
      reason = outcome.reason ? redact(redactUserPaths(outcome.reason)) : undefined;
      additionalContext = outcome.additionalContext.map((item) => redact(redactUserPaths(item)));
    } else if (exitCode === 2) {
      blocked = true;
      reason = redact(redactUserPaths(effectiveStderr.trim() || stdout.trim() || "Blocked by hook"));
    }
  }

  const safeStdout = redact(redactUserPaths(stdout.trim()));
  const safeStderr = redact(redactUserPaths(effectiveStderr.trim()));

  const record: HookExecutionRecord = {
    event: opts.event,
    ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
    command: safeCommand,
    ...(opts.toolName !== undefined ? { toolName: opts.toolName } : {}),
    blocked,
    exitCode: timedOut || aborted ? -1 : exitCode,
    ...(safeStdout ? { stdout: safeStdout } : {}),
    ...(safeStderr ? { stderr: safeStderr } : {}),
    durationMs,
    createdAt: started,
  };

  return { record, blocked, reason, additionalContext };
}

/**
 * Execute matching Claude-Code-style lifecycle shell hooks for an engine event.
 * - Exit `0`: optionally injects `additionalContext` or honors JSON `decision: "deny" | "block"`.
 * - Exit `2`: blocks execution with `reason` from stderr/stdout.
 * - Other non-zero exits: recorded as hook failures without crashing the engine.
 */
export async function runLifecycleHooks(opts: LifecycleHookRunOptions): Promise<LifecycleHookRunResult> {
  if (opts.signal?.aborted) {
    return { blocked: false, records: [] };
  }

  const config = opts.config ?? loadLifecycleHooks(opts.cwd);
  const hooks = config[opts.event] ?? [];
  if (hooks.length === 0) {
    return { blocked: false, records: [] };
  }

  const targets = candidateTargets(opts);
  const matching = hooks.filter((h) => h.enabled !== false && hookMatches(h.matcher, targets));
  if (matching.length === 0) {
    return { blocked: false, records: [] };
  }

  const payloadJson = JSON.stringify({
    hook_event_name: opts.event,
    event: opts.event,
    session_id: opts.sessionId,
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    ...(opts.toolName !== undefined ? { tool_name: opts.toolName, toolName: opts.toolName } : {}),
    ...(opts.toolInput !== undefined ? { tool_input: opts.toolInput, toolInput: opts.toolInput } : {}),
    ...(opts.toolResult !== undefined ? { tool_result: opts.toolResult, toolResponse: opts.toolResult } : {}),
    ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
  });

  const records: HookExecutionRecord[] = [];
  const additionalContext: string[] = [];
  let blocked = false;
  let reason: string | undefined;

  for (const hook of matching) {
    if (opts.signal?.aborted) break;
    const outcome = await executeHookCommand(hook, opts, payloadJson);
    records.push(outcome.record);
    additionalContext.push(...outcome.additionalContext);
    if (outcome.blocked) {
      blocked = true;
      reason = outcome.reason ?? "Blocked by hook";
      break;
    }
  }

  return {
    blocked,
    ...(blocked && reason ? { reason } : {}),
    ...(additionalContext.length > 0 ? { additionalContext } : {}),
    records,
  };
}
