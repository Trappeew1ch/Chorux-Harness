import { globToRegExp } from "@chorux/core";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import {
  constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, closeSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { YAML } from "bun";

export interface WorktreeInfo {
  id: string;
  path: string;
  branch: string;
  /** Commit SHA, retained for compatibility with the original API. */
  base: string;
  /** The ref selected from config, the start-from override, or the fallback chain. */
  baseRef?: string;
  setup?: WorktreeSetupResult;
  copiedPaths?: string[];
  sharedDirectories?: SharedDirectoryResult[];
  warnings?: string[];
  /** Paths copied/linked for local use; commitAndMerge never stages these. */
  localOnlyPaths?: string[];
}

export type SharedDirectoryMode = "symlink" | "clone" | "auto";

export interface WorktreeSharedDirectory {
  path: string;
  mode: SharedDirectoryMode;
}

export interface WorktreeSetupHook {
  command: string;
  timeoutMs?: number;
}

export interface WorktreeConfig {
  /** chorux.yaml: worktree.baseRef (or top-level baseRef). */
  baseRef?: string;
  /** chorux.yaml: sharedDirectories: [node_modules, { path: .venv, mode: clone }]. */
  sharedDirectories: WorktreeSharedDirectory[];
  /** Exact project-relative entries from .worktreeinclude; comments start with #. */
  includePaths: string[];
  /** chorux.yaml: setupHook: pnpm install, or { command: pnpm install, timeoutMs: 120000 }. */
  setupHook?: WorktreeSetupHook;
}

export interface WorktreeManagerOptions {
  /** Per-project default. Overrides chorux.yaml's worktree.baseRef. */
  baseRef?: string;
  /** Default mode for string entries in sharedDirectories. */
  sharedDirectoryMode?: SharedDirectoryMode;
  /** Hard ceiling for the setup hook, including config/override values. */
  setupTimeoutMs?: number;
  /** Maximum captured characters per setup output stream. */
  setupOutputLimit?: number;
}

export type WorktreeCreationPhase =
  | "validating" | "resolving-base" | "creating" | "sharing-directories"
  | "copying-includes" | "running-setup" | "done" | "failed";

export interface WorktreeProgress {
  id: string;
  phase: WorktreeCreationPhase;
  message: string;
  path?: string;
  step?: number;
  totalSteps?: number;
  info?: WorktreeInfo;
  error?: string;
}

export interface WorktreeCreateOptions {
  /** Explicit start-from ref. Unlike the project default, a missing ref is an error. */
  startFrom?: string;
  onProgress?: (progress: WorktreeProgress) => void | Promise<void>;
  signal?: AbortSignal;
  setupTimeoutMs?: number;
}

export interface WorktreeSetupResult {
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}

export interface SharedDirectoryResult {
  path: string;
  mode: "symlink" | "clone" | "copy";
  /** Canonical project target, recorded so removal only unlinks our own symlinks. */
  source?: string;
}

export interface ResolvedBaseRef {
  requested: string;
  ref: string;
  commit: string;
  fallback: boolean;
}

export interface MergeConflict {
  path: string;
  stages: { base?: string; ours?: string; theirs?: string };
  kind: "both-modified" | "both-added" | "deleted-by-us" | "deleted-by-them" | "other";
  binary: boolean;
}

export interface MergeConflictReport {
  inMerge: boolean;
  head?: string;
  mergeHead?: string;
  conflicts: MergeConflict[];
}

export type ConflictResolution = "ours" | "theirs" | "base" | { content: string | Uint8Array };

export interface CommitAndMergeResult {
  merged: boolean;
  detail: string;
  commit?: string;
  conflicts?: MergeConflict[];
}

/** Setup/copy failures retain the created worktree and its captured diagnostics. */
export class WorktreeCreationError extends Error {
  constructor(message: string, readonly info: WorktreeInfo, readonly cause?: unknown) {
    super(message);
    this.name = "WorktreeCreationError";
  }
}

class GitCommandError extends Error {
  constructor(label: string, detail: string) {
    super(`git ${label} failed${detail ? `: ${detail}` : ""}`);
    this.name = "GitCommandError";
  }
}

const DEFAULT_BASE_REF = "origin/main";
const BASE_FALLBACKS = [DEFAULT_BASE_REF, "main", "master", "HEAD"];
const DEFAULT_SETUP_TIMEOUT_MS = 120_000;
const MAX_SETUP_TIMEOUT_MS = 600_000;
const DEFAULT_OUTPUT_LIMIT = 64 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_LIMIT = 10 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface CommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  outputLimit: number;
  signal?: AbortSignal;
  detached?: boolean;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputTruncated: boolean;
  error?: Error;
  timeoutMs: number;
}

interface PreparedSharedDirectory extends WorktreeSharedDirectory {
  source: string;
  destination: string;
}

interface PreparedInclude {
  path: string;
  source: string;
  destination: string;
  kind: "file" | "directory";
}

function own(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function validateId(id: string): void {
  if (typeof id !== "string" || !ID_PATTERN.test(id) || id === "." || id === "..") {
    throw new Error("Worktree id must be 1-128 letters, digits, dots, underscores, or hyphens");
  }
}

function validateRef(ref: unknown, label: string): string {
  if (typeof ref !== "string" || ref.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._/@+^~-]*$/.test(ref)
    || ref.includes("..") || ref.includes("@{")) {
    throw new Error(`${label} is not a valid git ref`);
  }
  return ref;
}

/** Config paths are exact, project-relative POSIX paths, never globs or escapes. */
function validateConfigPath(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value !== value.trim()
    || /[\0-\x1f\x7f\\*?\[\]{}]/.test(value) || isAbsolute(value)
    || /^[A-Za-z]:/.test(value)) {
    throw new Error(`${label} must be a project-relative path`);
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error(`${label} must not be empty, absolute, traverse parents, or target .git`);
  }
  return parts.join("/");
}

function validateConflictPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\0\\]/.test(value)
    || isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new Error("Conflict path must be repository-relative");
  }
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error("Conflict path must not traverse parents or target .git");
  }
  return parts.join("/");
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function parseTimeout(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_SETUP_TIMEOUT_MS) {
    throw new Error(`${label} must be an integer between 1 and ${MAX_SETUP_TIMEOUT_MS}`);
  }
  return value;
}

function parseOutputLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1024 || value > 1024 * 1024) {
    throw new Error("setupOutputLimit must be an integer between 1024 and 1048576");
  }
  return value;
}

function errorDetail(error: unknown, max = 1200): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, "").slice(0, max);
}

function runCommandSync(file: string, args: string[], options: CommandOptions): CommandResult {
  const spawnOptions: SpawnSyncOptionsWithStringEncoding = {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: options.outputLimit + 1,
  };
  if (options.detached) (spawnOptions as SpawnSyncOptionsWithStringEncoding & { detached: boolean }).detached = true;
  const result = spawnSync(file, args, spawnOptions);
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const timedOut = Boolean(result.error && "code" in result.error && result.error.code === "ETIMEDOUT");
  const outputTruncated = Boolean(result.error && "code" in result.error && result.error.code === "ENOBUFS");
  if (options.detached && result.pid && (timedOut || outputTruncated || result.signal)) {
    try { if (process.platform !== "win32") process.kill(-result.pid, "SIGKILL"); } catch { /* group already gone */ }
  }
  return {
    stdout: stdout.slice(0, options.outputLimit),
    stderr: stderr.slice(0, options.outputLimit),
    status: result.status,
    signal: result.signal,
    timedOut: Boolean(result.error && "code" in result.error && result.error.code === "ETIMEDOUT"),
    outputTruncated: Boolean(result.error && "code" in result.error && result.error.code === "ENOBUFS"),
    error: result.error,
    timeoutMs: options.timeoutMs,
  };
}

function killGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals = "SIGKILL"): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
}

function runCommand(file: string, args: string[], options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: options.detached,
    });
    let stdout = "";
    let stderr = "";
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;
    let spawnError: Error | undefined;

    const append = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
      const current = stream === "stdout" ? stdout : stderr;
      const remaining = options.outputLimit - current.length;
      if (remaining > 0) {
        const text = chunk.toString("utf8");
        if (stream === "stdout") stdout += text.slice(0, remaining);
        else stderr += text.slice(0, remaining);
      }
      if (chunk.length > remaining) {
        outputTruncated = true;
        killGroup(child);
      }
    };
    const finish = (status: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        stdout, stderr, status, signal, timedOut, outputTruncated,
        error: spawnError, timeoutMs: options.timeoutMs,
      });
    };
    const onAbort = (): void => { killGroup(child); };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.once("error", (error) => { spawnError = error; finish(null, null); });
    child.once("close", (status, signal) => finish(status, signal));
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseSharedDirectories(value: unknown, defaultMode: SharedDirectoryMode): WorktreeSharedDirectory[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("chorux.yaml sharedDirectories must be a list");
  const result: WorktreeSharedDirectory[] = [];
  for (const [index, entry] of value.entries()) {
    const label = `chorux.yaml sharedDirectories[${index}]`;
    if (typeof entry === "string") {
      result.push({ path: validateConfigPath(entry, label), mode: defaultMode });
      continue;
    }
    if (!record(entry)) throw new Error(`${label} must be a path or an object`);
    const path = validateConfigPath(entry.path, `${label}.path`);
    const mode = entry.mode ?? defaultMode;
    if (mode !== "symlink" && mode !== "clone" && mode !== "auto") {
      throw new Error(`${label}.mode must be symlink, clone, or auto`);
    }
    result.push({ path, mode });
  }
  for (let i = 0; i < result.length; i++) {
    for (let j = i + 1; j < result.length; j++) {
      if (pathsOverlap(result[i].path, result[j].path)) {
        throw new Error(`chorux.yaml sharedDirectories overlap: ${result[i].path}, ${result[j].path}`);
      }
    }
  }
  return result;
}

function parseSetupHook(value: unknown): WorktreeSetupHook | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (!value.trim() || value.length > 8192 || value.includes("\0")) throw new Error("chorux.yaml setupHook must be a non-empty command");
    return { command: value };
  }
  if (!record(value)) throw new Error("chorux.yaml setupHook must be a command string or object");
  if (typeof value.command !== "string" || !value.command.trim() || value.command.length > 8192 || value.command.includes("\0")) {
    throw new Error("chorux.yaml setupHook.command must be a non-empty command");
  }
  const timeoutMs = value.timeoutMs === undefined ? undefined : parseTimeout(value.timeoutMs, "chorux.yaml setupHook.timeoutMs");
  return { command: value.command, timeoutMs };
}

function parseConfig(text: string, projectRoot: string, worktreeRoot: string, defaultMode: SharedDirectoryMode): WorktreeConfig {
  let parsed: unknown;
  try { parsed = YAML.parse(text); }
  catch { throw new Error("Invalid chorux.yaml"); }
  if (parsed === null || parsed === undefined) parsed = {};
  if (!record(parsed)) throw new Error("chorux.yaml must contain a mapping");
  const section = parsed.worktree === undefined ? {} : parsed.worktree;
  if (!record(section)) throw new Error("chorux.yaml worktree must be a mapping");

  const rawBase = own(section, "baseRef") ? section.baseRef : parsed.baseRef;
  const baseRef = rawBase === undefined ? undefined : validateRef(rawBase, "chorux.yaml baseRef");
  const rawShared = own(parsed, "sharedDirectories") ? parsed.sharedDirectories : section.sharedDirectories;
  const sharedDirectories = parseSharedDirectories(rawShared, defaultMode);
  const rawSetup = own(parsed, "setupHook") ? parsed.setupHook : (own(parsed, "setup") ? parsed.setup : section.setupHook);
  const setupHook = parseSetupHook(rawSetup);

  const includePaths: string[] = [];
  for (const shared of sharedDirectories) {
    if (within(projectRoot, worktreeRoot) && pathsOverlap(shared.path, relative(projectRoot, worktreeRoot))) {
      throw new Error(`chorux.yaml sharedDirectories must not contain the worktree root: ${shared.path}`);
    }
  }
  return { baseRef, sharedDirectories, includePaths, setupHook };
}

function parseIncludeText(text: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  if (lines.length > 4096) throw new Error(".worktreeinclude has too many entries");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const path = validateConfigPath(line, `.worktreeinclude line ${index + 1}`);
    if (!seen.has(path)) { seen.add(path); paths.push(path); }
  }
  return paths;
}

function appendIncludes(config: WorktreeConfig, text: string | undefined, projectRoot: string, worktreeRoot: string): WorktreeConfig {
  const includePaths = text === undefined ? [] : parseIncludeText(text);
  for (const path of includePaths) {
    if (within(projectRoot, worktreeRoot) && pathsOverlap(path, relative(projectRoot, worktreeRoot))) {
      throw new Error(`.worktreeinclude must not contain the worktree root: ${path}`);
    }
    for (const shared of config.sharedDirectories) {
      if (pathsOverlap(path, shared.path)) throw new Error(`.worktreeinclude path overlaps sharedDirectories: ${path}`);
    }
  }
  return { ...config, includePaths };
}

function readProjectTextSync(projectRoot: string, name: string): string | undefined {
  const path = join(projectRoot, name);
  let entry;
  try { entry = lstatSync(path); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`${name} must be a regular file`);
  const real = realpathSync(path);
  if (!within(projectRoot, real)) throw new Error(`${name} must not symlink outside the project`);
  const stat = statSync(real);
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error(`${name} must be a regular file no larger than ${MAX_CONFIG_BYTES} bytes`);
  return readFileSync(real, "utf8");
}

async function readProjectText(projectRoot: string, name: string): Promise<string | undefined> {
  const path = join(projectRoot, name);
  let entry;
  try { entry = await fs.lstat(path); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`${name} must be a regular file`);
  const real = await fs.realpath(path);
  if (!within(projectRoot, real)) throw new Error(`${name} must not symlink outside the project`);
  const stat = await fs.stat(real);
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error(`${name} must be a regular file no larger than ${MAX_CONFIG_BYTES} bytes`);
  return fs.readFile(real, "utf8");
}

function missing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function assertSourceInProject(projectRoot: string, source: string, label: string): string {
  const real = realpathSync(source);
  if (!within(projectRoot, real)) throw new Error(`${label} must not symlink outside the project`);
  return real;
}

async function assertSourceInProjectAsync(projectRoot: string, source: string, label: string): Promise<string> {
  const real = await fs.realpath(source);
  if (!within(projectRoot, real)) throw new Error(`${label} must not symlink outside the project`);
  return real;
}

function ensureSafeParentSync(destination: string, worktreeRoot: string): void {
  const parent = dirname(destination);
  if (!within(worktreeRoot, parent)) throw new Error("Destination escapes the worktree");
  let current = worktreeRoot;
  for (const part of relative(worktreeRoot, parent).split(sep).filter(Boolean)) {
    current = join(current, part);
    let entry;
    try { entry = lstatSync(current); }
    catch (error) {
      if (!missing(error)) throw error;
      mkdirSync(current);
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`Refusing to follow destination symlink: ${relative(worktreeRoot, current)}`);
    if (!entry.isDirectory()) throw new Error(`Destination parent is not a directory: ${relative(worktreeRoot, current)}`);
  }
  const realParent = realpathSync(parent);
  if (!within(realpathSync(worktreeRoot), realParent)) throw new Error("Destination parent escapes the worktree");
}

async function ensureSafeParent(destination: string, worktreeRoot: string): Promise<void> {
  const parent = dirname(destination);
  if (!within(worktreeRoot, parent)) throw new Error("Destination escapes the worktree");
  let current = worktreeRoot;
  for (const part of relative(worktreeRoot, parent).split(sep).filter(Boolean)) {
    current = join(current, part);
    let entry;
    try { entry = await fs.lstat(current); }
    catch (error) {
      if (!missing(error)) throw error;
      await fs.mkdir(current);
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`Refusing to follow destination symlink: ${relative(worktreeRoot, current)}`);
    if (!entry.isDirectory()) throw new Error(`Destination parent is not a directory: ${relative(worktreeRoot, current)}`);
  }
  const realParent = await fs.realpath(parent);
  if (!within(await fs.realpath(worktreeRoot), realParent)) throw new Error("Destination parent escapes the worktree");
}

function destinationExistsSync(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

async function destinationExists(path: string): Promise<boolean> {
  try { await fs.lstat(path); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

/**
 * Git worktree isolation with project-local dependencies and safe merge recovery.
 * Existing create(id) / commitAndMerge(info, message) callers continue to work.
 */
export class WorktreeManager {
  private cwd: string;
  private root: string;
  private options: WorktreeManagerOptions;

  constructor(cwd: string, root = join(cwd, ".chorux", "worktrees"), options: WorktreeManagerOptions = {}) {
    this.cwd = resolve(cwd);
    this.root = resolve(root);
    this.options = options;
    if (options.baseRef !== undefined) validateRef(options.baseRef, "baseRef");
    if (options.sharedDirectoryMode !== undefined && !["symlink", "clone", "auto"].includes(options.sharedDirectoryMode)) {
      throw new Error("sharedDirectoryMode must be symlink, clone, or auto");
    }
    if (options.setupTimeoutMs !== undefined) parseTimeout(options.setupTimeoutMs, "setupTimeoutMs");
    if (options.setupOutputLimit !== undefined) parseOutputLimit(options.setupOutputLimit);
  }

  private git(args: string[], cwd = this.cwd): string {
    const result = runCommandSync("git", args, {
      cwd, timeoutMs: GIT_TIMEOUT_MS, outputLimit: GIT_OUTPUT_LIMIT,
    });
    const failure = result.error && "code" in result.error && result.error.code === "ENOBUFS" ? "output limit exceeded"
      : result.error ? errorDetail(result.error, 600)
        : result.timedOut ? `timed out after ${GIT_TIMEOUT_MS}ms`
          : result.outputTruncated ? "output limit exceeded"
            : result.signal ? `terminated by ${result.signal}`
              : result.status !== 0 ? result.stderr.trim().slice(0, 1200) || `exit ${result.status}` : undefined;
    if (failure) throw new GitCommandError(args[0] ?? "command", failure);
    return result.stdout;
  }

  private async gitAsync(args: string[], cwd = this.cwd, signal?: AbortSignal): Promise<string> {
    const result = await runCommand("git", args, {
      cwd, timeoutMs: GIT_TIMEOUT_MS, outputLimit: GIT_OUTPUT_LIMIT, signal,
    });
    const failure = result.error && "code" in result.error && result.error.code === "ENOBUFS" ? "output limit exceeded"
      : result.error ? errorDetail(result.error, 600)
        : result.timedOut ? `timed out after ${GIT_TIMEOUT_MS}ms`
          : result.outputTruncated ? "output limit exceeded"
            : result.signal ? `terminated by ${result.signal}`
              : result.status !== 0 ? result.stderr.trim().slice(0, 1200) || `exit ${result.status}` : undefined;
    if (signal?.aborted) throw new DOMException("Worktree creation aborted", "AbortError");
    if (failure) throw new GitCommandError(args[0] ?? "command", failure);
    return result.stdout;
  }

  private projectRootSync(): string {
    if (!this.isGitRepo()) throw new Error("Worktree isolation requires a git repository");
    return realpathSync(this.git(["rev-parse", "--show-toplevel"]).trim());
  }

  private async projectRoot(): Promise<string> {
    const inside = (await this.gitAsync(["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") throw new Error("Worktree isolation requires a git repository");
    return realpathSync((await this.gitAsync(["rev-parse", "--show-toplevel"])).trim());
  }

  private canonicalRootSync(): string {
    let current = this.root;
    const suffix: string[] = [];
    for (;;) {
      try { return resolve(realpathSync(current), ...suffix); }
      catch (error) {
        if (!missing(error)) throw error;
        const parent = dirname(current);
        if (parent === current) return this.root;
        suffix.unshift(current.slice(parent.length).replace(/^[/\\]/, ""));
        current = parent;
      }
    }
  }

  private configSync(projectRoot: string): WorktreeConfig {
    const mode = this.options.sharedDirectoryMode ?? "symlink";
    const config = parseConfig(readProjectTextSync(projectRoot, "chorux.yaml") ?? "", projectRoot, this.canonicalRootSync(), mode);
    return appendIncludes(config, readProjectTextSync(projectRoot, ".worktreeinclude"), projectRoot, this.canonicalRootSync());
  }

  private async config(projectRoot: string): Promise<WorktreeConfig> {
    const mode = this.options.sharedDirectoryMode ?? "symlink";
    const [yaml, include] = await Promise.all([
      readProjectText(projectRoot, "chorux.yaml"), readProjectText(projectRoot, ".worktreeinclude"),
    ]);
    const root = this.canonicalRootSync();
    const config = parseConfig(yaml ?? "", projectRoot, root, mode);
    return appendIncludes(config, include, projectRoot, root);
  }

  /** Read and validate the effective project config without creating anything. */
  loadConfig(): WorktreeConfig {
    return this.configSync(this.projectRootSync());
  }

  isGitRepo(): boolean {
    try { return this.git(["rev-parse", "--is-inside-work-tree"]).trim() === "true"; }
    catch { return false; }
  }

  private resolveBaseSync(config: WorktreeConfig, startFrom?: string): ResolvedBaseRef {
    const requested = startFrom === undefined ? (this.options.baseRef ?? config.baseRef ?? DEFAULT_BASE_REF) : validateRef(startFrom, "startFrom");
    const candidates = startFrom === undefined
      ? [...new Set([requested, ...BASE_FALLBACKS])]
      : [requested];
    for (const ref of candidates) {
      try {
        const commit = this.git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
        if (commit) return { requested, ref, commit, fallback: ref !== requested };
      } catch { /* try the next safe fallback */ }
    }
    if (startFrom !== undefined) throw new Error(`Unknown worktree start-from ref: ${startFrom}`);
    throw new Error(`No usable worktree base ref (tried ${candidates.join(", ")})`);
  }

  private async resolveBase(config: WorktreeConfig, startFrom?: string, signal?: AbortSignal): Promise<ResolvedBaseRef> {
    const requested = startFrom === undefined ? (this.options.baseRef ?? config.baseRef ?? DEFAULT_BASE_REF) : validateRef(startFrom, "startFrom");
    const candidates = startFrom === undefined
      ? [...new Set([requested, ...BASE_FALLBACKS])]
      : [requested];
    for (const ref of candidates) {
      try {
        const commit = (await this.gitAsync(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], this.cwd, signal)).trim();
        if (commit) return { requested, ref, commit, fallback: ref !== requested };
      } catch (error) {
        if (signal?.aborted) throw error;
        /* try the next safe fallback */
      }
    }
    if (startFrom !== undefined) throw new Error(`Unknown worktree start-from ref: ${startFrom}`);
    throw new Error(`No usable worktree base ref (tried ${candidates.join(", ")})`);
  }

  /** Resolve the configured/default base without creating a worktree. */
  resolveBaseRef(startFrom?: string): ResolvedBaseRef {
    return this.resolveBaseSync(this.configSync(this.projectRootSync()), startFrom);
  }

  /** Existing local/remote refs for a start-from picker, preferred ref first. */
  listBaseRefs(): string[] {
    const config = this.configSync(this.projectRootSync());
    const preferred = this.options.baseRef ?? config.baseRef ?? DEFAULT_BASE_REF;
    const refs = new Set<string>();
    const output = this.git(["for-each-ref", "--format=%(refname:short)%09%(symref)", "refs/heads", "refs/remotes"]);
    for (const line of output.split("\n")) {
      const [ref, symref] = line.split("\t");
      if (!ref || ref.endsWith("/HEAD") || symref) continue;
      refs.add(ref);
    }
    const ordered: string[] = [];
    for (const ref of [preferred, ...BASE_FALLBACKS, ...[...refs].sort()]) {
      if (refs.has(ref) || ref === "HEAD" || ref === preferred) {
        try { this.git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]); }
        catch { continue; }
        if (!ordered.includes(ref)) ordered.push(ref);
      }
    }
    return ordered.slice(0, 200);
  }

  private ensureRootSync(): void {
    if (existsSync(this.root)) {
      const entry = lstatSync(this.root);
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Worktree root must be a real directory, not a symlink or file");
    } else mkdirSync(this.root, { recursive: true });
    this.root = realpathSync(this.root);
  }

  private async ensureRoot(): Promise<void> {
    let entry;
    try { entry = await fs.lstat(this.root); }
    catch (error) { if (!missing(error)) throw error; }
    if (entry) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Worktree root must be a real directory, not a symlink or file");
    } else await fs.mkdir(this.root, { recursive: true });
    this.root = await fs.realpath(this.root);
  }

  private worktreePath(id: string): string {
    validateId(id);
    const path = join(this.root, id);
    if (!within(this.root, path) || dirname(path) !== this.root) throw new Error("Worktree path escapes the worktree root");
    return path;
  }

  private prepareSharedSync(config: WorktreeConfig, projectRoot: string, worktreeRoot: string, warnings: string[]): PreparedSharedDirectory[] {
    const prepared: PreparedSharedDirectory[] = [];
    for (const shared of config.sharedDirectories) {
      const source = resolve(projectRoot, shared.path);
      const destination = resolve(worktreeRoot, shared.path);
      if (!within(projectRoot, source) || !within(worktreeRoot, destination)) throw new Error(`Invalid shared directory: ${shared.path}`);
      let entry;
      try { entry = lstatSync(source); }
      catch (error) { if (missing(error)) { warnings.push(`Shared directory missing, skipped: ${shared.path}`); continue; } throw error; }
      const real = assertSourceInProject(projectRoot, source, `Shared directory ${shared.path}`);
      if (within(real, worktreeRoot)) throw new Error(`Shared directory must not contain the worktree root: ${shared.path}`);
      if (!statSync(real).isDirectory()) throw new Error(`Shared directory is not a directory: ${shared.path}`);
      if (entry.isSymbolicLink()) warnings.push(`Shared directory uses an in-project symlink: ${shared.path}`);
      prepared.push({ ...shared, source: real, destination });
    }
    return prepared;
  }

  private async prepareShared(config: WorktreeConfig, projectRoot: string, worktreeRoot: string, warnings: string[]): Promise<PreparedSharedDirectory[]> {
    const prepared: PreparedSharedDirectory[] = [];
    for (const shared of config.sharedDirectories) {
      const source = resolve(projectRoot, shared.path);
      const destination = resolve(worktreeRoot, shared.path);
      if (!within(projectRoot, source) || !within(worktreeRoot, destination)) throw new Error(`Invalid shared directory: ${shared.path}`);
      let entry;
      try { entry = await fs.lstat(source); }
      catch (error) { if (missing(error)) { warnings.push(`Shared directory missing, skipped: ${shared.path}`); continue; } throw error; }
      const real = await assertSourceInProjectAsync(projectRoot, source, `Shared directory ${shared.path}`);
      if (within(real, worktreeRoot)) throw new Error(`Shared directory must not contain the worktree root: ${shared.path}`);
      if (!(await fs.stat(real)).isDirectory()) throw new Error(`Shared directory is not a directory: ${shared.path}`);
      if (entry.isSymbolicLink()) warnings.push(`Shared directory uses an in-project symlink: ${shared.path}`);
      prepared.push({ ...shared, source: real, destination });
    }
    return prepared;
  }

  private prepareIncludesSync(config: WorktreeConfig, projectRoot: string, worktreeRoot: string, warnings: string[]): PreparedInclude[] {
    const prepared: PreparedInclude[] = [];
    for (const path of config.includePaths) {
      const source = resolve(projectRoot, path);
      const destination = resolve(worktreeRoot, path);
      if (!within(projectRoot, source) || !within(worktreeRoot, destination)) throw new Error(`Invalid .worktreeinclude path: ${path}`);
      let entry;
      try { entry = lstatSync(source); }
      catch (error) { if (missing(error)) { warnings.push(`Include missing, skipped: ${path}`); continue; } throw error; }
      const real = assertSourceInProject(projectRoot, source, `.worktreeinclude path ${path}`);
      const target = statSync(real);
      const kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
      if (!kind) throw new Error(`.worktreeinclude path is not a file or directory: ${path}`);
      prepared.push({ path, source: real, destination, kind });
    }
    return prepared;
  }

  private async prepareIncludes(config: WorktreeConfig, projectRoot: string, worktreeRoot: string, warnings: string[]): Promise<PreparedInclude[]> {
    const prepared: PreparedInclude[] = [];
    for (const path of config.includePaths) {
      const source = resolve(projectRoot, path);
      const destination = resolve(worktreeRoot, path);
      if (!within(projectRoot, source) || !within(worktreeRoot, destination)) throw new Error(`Invalid .worktreeinclude path: ${path}`);
      let entry;
      try { entry = await fs.lstat(source); }
      catch (error) { if (missing(error)) { warnings.push(`Include missing, skipped: ${path}`); continue; } throw error; }
      const real = await assertSourceInProjectAsync(projectRoot, source, `.worktreeinclude path ${path}`);
      const target = await fs.stat(real);
      const kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
      if (!kind) throw new Error(`.worktreeinclude path is not a file or directory: ${path}`);
      prepared.push({ path, source: real, destination, kind });
    }
    return prepared;
  }

  private cloneSync(entry: PreparedSharedDirectory, staging: string): void {
    const target = join(staging, "value");
    const args = process.platform === "darwin" ? ["-cR", "-P", entry.source, target] : ["-R", "-P", entry.source, target];
    const result = runCommandSync("/bin/cp", args, { cwd: this.cwd, timeoutMs: 300_000, outputLimit: GIT_OUTPUT_LIMIT });
    const failure = result.error ? errorDetail(result.error, 600)
      : result.timedOut ? "timed out" : result.outputTruncated ? "output limit exceeded"
        : result.status !== 0 ? result.stderr.trim().slice(0, 600) || `exit ${result.status}` : undefined;
    if (failure) throw new Error(`Could not clone shared directory ${entry.path}: ${failure}`);
    if (destinationExistsSync(entry.destination)) throw new Error(`Destination appeared during clone: ${entry.path}`);
    renameSync(target, entry.destination);
  }

  private async clone(entry: PreparedSharedDirectory, staging: string, signal?: AbortSignal): Promise<void> {
    const target = join(staging, "value");
    const args = process.platform === "darwin" ? ["-cR", "-P", entry.source, target] : ["-R", "-P", entry.source, target];
    const result = await runCommand("/bin/cp", args, { cwd: this.cwd, timeoutMs: 300_000, outputLimit: GIT_OUTPUT_LIMIT, signal });
    const failure = result.error ? errorDetail(result.error, 600)
      : result.timedOut ? "timed out" : result.outputTruncated ? "output limit exceeded"
        : result.signal ? `terminated by ${result.signal}`
          : result.status !== 0 ? result.stderr.trim().slice(0, 600) || `exit ${result.status}` : undefined;
    if (signal?.aborted) throw new DOMException("Worktree creation aborted", "AbortError");
    if (failure) throw new Error(`Could not clone shared directory ${entry.path}: ${failure}`);
    if (await destinationExists(entry.destination)) throw new Error(`Destination appeared during clone: ${entry.path}`);
    await fs.rename(target, entry.destination);
  }

  private shareSync(entry: PreparedSharedDirectory, worktreeRoot: string): SharedDirectoryResult | undefined {
    ensureSafeParentSync(entry.destination, worktreeRoot);
    if (destinationExistsSync(entry.destination)) return undefined;
    const useClone = entry.mode === "clone"
      || (entry.mode === "auto" && process.platform === "darwin" && statSync(entry.source).dev === statSync(dirname(entry.destination)).dev);
    if (!useClone) {
      symlinkSync(entry.source, entry.destination, "dir");
      return { path: entry.path, mode: "symlink", source: entry.source };
    }
    const staging = mkdtempSync(join(dirname(entry.destination), ".chorux-share-"));
    try { this.cloneSync(entry, staging); return { path: entry.path, mode: process.platform === "darwin" ? "clone" : "copy" }; }
    finally { rmSync(staging, { recursive: true, force: true }); }
  }

  private async share(entry: PreparedSharedDirectory, worktreeRoot: string, signal?: AbortSignal): Promise<SharedDirectoryResult | undefined> {
    await ensureSafeParent(entry.destination, worktreeRoot);
    if (await destinationExists(entry.destination)) return undefined;
    const useClone = entry.mode === "clone"
      || (entry.mode === "auto" && process.platform === "darwin" && (await fs.stat(entry.source)).dev === (await fs.stat(dirname(entry.destination))).dev);
    if (!useClone) {
      await fs.symlink(entry.source, entry.destination, "dir");
      return { path: entry.path, mode: "symlink", source: entry.source };
    }
    const staging = await fs.mkdtemp(join(dirname(entry.destination), ".chorux-share-"));
    try {
      await this.clone(entry, staging, signal);
      return { path: entry.path, mode: process.platform === "darwin" ? "clone" : "copy" };
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  }

  private copyIncludeSync(entry: PreparedInclude, worktreeRoot: string): boolean {
    ensureSafeParentSync(entry.destination, worktreeRoot);
    if (destinationExistsSync(entry.destination)) return false;
    if (entry.kind === "file") copyFileSync(entry.source, entry.destination, constants.COPYFILE_EXCL);
    else cpSync(entry.source, entry.destination, {
      recursive: true, dereference: false, verbatimSymlinks: true,
      force: false, errorOnExist: true, preserveTimestamps: true,
    });
    return true;
  }

  private async copyInclude(entry: PreparedInclude, worktreeRoot: string): Promise<boolean> {
    await ensureSafeParent(entry.destination, worktreeRoot);
    if (await destinationExists(entry.destination)) return false;
    if (entry.kind === "file") await fs.copyFile(entry.source, entry.destination, constants.COPYFILE_EXCL);
    else await fs.cp(entry.source, entry.destination, {
      recursive: true, dereference: false, verbatimSymlinks: true,
      force: false, errorOnExist: true, preserveTimestamps: true,
    });
    return true;
  }

  private setupTimeout(config: WorktreeConfig, override?: number): number {
    return override ?? this.options.setupTimeoutMs ?? config.setupHook?.timeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
  }

  private runSetupSync(info: WorktreeInfo, hook: WorktreeSetupHook, timeoutMs: number): WorktreeSetupResult {
    const started = Date.now();
    const result = runCommandSync("/bin/sh", ["-c", hook.command], {
      cwd: info.path,
      env: {
        ...process.env,
        CHORUX_WORKTREE_ID: info.id,
        CHORUX_WORKTREE_PATH: info.path,
        CHORUX_WORKTREE_BRANCH: info.branch,
        CHORUX_WORKTREE_BASE: info.base,
      },
      timeoutMs,
      outputLimit: this.options.setupOutputLimit ?? DEFAULT_OUTPUT_LIMIT,
      detached: process.platform !== "win32",
    });
    const setup: WorktreeSetupResult = {
      command: hook.command,
      exitCode: result.status,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: Date.now() - started,
      stdout: result.stdout,
      stderr: result.stderr,
      outputTruncated: result.outputTruncated,
    };
    info.setup = setup;
    const failure = result.error && "code" in result.error && result.error.code === "ENOBUFS" ? "output limit exceeded"
      : result.error ? errorDetail(result.error, 300)
        : result.timedOut ? `timed out after ${timeoutMs}ms`
          : result.outputTruncated ? "output limit exceeded"
            : result.signal ? `terminated by ${result.signal}`
              : result.status !== 0 ? `exit ${result.status}` : undefined;
    if (failure) throw new WorktreeCreationError(`Worktree setup ${failure}; worktree kept at ${info.path}; output captured in error.info.setup`, info);
    return setup;
  }

  private async runSetup(info: WorktreeInfo, hook: WorktreeSetupHook, timeoutMs: number, signal?: AbortSignal): Promise<WorktreeSetupResult> {
    const started = Date.now();
    const result = await runCommand("/bin/sh", ["-c", hook.command], {
      cwd: info.path,
      env: {
        ...process.env,
        CHORUX_WORKTREE_ID: info.id,
        CHORUX_WORKTREE_PATH: info.path,
        CHORUX_WORKTREE_BRANCH: info.branch,
        CHORUX_WORKTREE_BASE: info.base,
      },
      timeoutMs,
      outputLimit: this.options.setupOutputLimit ?? DEFAULT_OUTPUT_LIMIT,
      signal,
      detached: process.platform !== "win32",
    });
    const setup: WorktreeSetupResult = {
      command: hook.command,
      exitCode: result.status,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: Date.now() - started,
      stdout: result.stdout,
      stderr: result.stderr,
      outputTruncated: result.outputTruncated,
    };
    info.setup = setup;
    const failure = signal?.aborted ? "aborted"
      : result.error && "code" in result.error && result.error.code === "ENOBUFS" ? "output limit exceeded"
        : result.error ? errorDetail(result.error, 300)
          : result.timedOut ? `timed out after ${timeoutMs}ms`
            : result.outputTruncated ? "output limit exceeded"
              : result.signal ? `terminated by ${result.signal}`
                : result.status !== 0 ? `exit ${result.status}` : undefined;
    if (failure) throw new WorktreeCreationError(`Worktree setup ${failure}; worktree kept at ${info.path}; output captured in error.info.setup`, info);
    return setup;
  }

  private progressSync(options: WorktreeCreateOptions, event: WorktreeProgress): void {
    try {
      const pending = options.onProgress?.(event);
      if (pending && typeof pending.catch === "function") void pending.catch(() => {});
    } catch { /* progress observers cannot break creation */ }
  }

  private async progress(options: WorktreeCreateOptions, event: WorktreeProgress): Promise<void> {
    try { await options.onProgress?.(event); } catch { /* progress observers cannot break creation */ }
  }

  /** Synchronous compatibility API. Runs the configured setup hook before returning. */
  create(id: string, options: WorktreeCreateOptions = {}): WorktreeInfo {
    const totalSteps = 6;
    const report = (phase: WorktreeCreationPhase, step: number, message: string, extra: Partial<WorktreeProgress> = {}): void => {
      this.progressSync(options, { id, phase, message, step, totalSteps, ...extra });
    };
    let info: WorktreeInfo | undefined;
    try {
      report("validating", 1, "Validating project and worktree configuration");
      validateId(id);
      const projectRoot = this.projectRootSync();
      const config = this.configSync(projectRoot);
      const timeoutMs = this.setupTimeout(config, options.setupTimeoutMs);
      parseTimeout(timeoutMs, "setupTimeoutMs");
      this.ensureRootSync();
      const path = this.worktreePath(id);
      if (destinationExistsSync(path)) throw new Error(`Worktree path already exists; left untouched: ${path}`);

      report("resolving-base", 2, "Resolving worktree base ref");
      const base = this.resolveBaseSync(config, options.startFrom);
      const warnings: string[] = [];
      const shared = this.prepareSharedSync(config, projectRoot, path, warnings);
      const includes = this.prepareIncludesSync(config, projectRoot, path, warnings);
      const branch = `chorux/worker-${id}`;

      report("creating", 3, `Creating worktree from ${base.ref}`, { path });
      this.git(["worktree", "add", "-b", branch, path, base.commit]);
      info = { id, path, branch, base: base.commit, baseRef: base.ref, warnings };

      report("sharing-directories", 4, "Sharing project directories", { path });
      const sharedResults: SharedDirectoryResult[] = [];
      for (const entry of shared) {
        const result = this.shareSync(entry, path);
        if (result) sharedResults.push(result);
        else warnings.push(`Destination exists, left untouched: ${entry.path}`);
      }
      info.sharedDirectories = sharedResults;

      report("copying-includes", 5, "Copying .worktreeinclude files", { path });
      const copiedPaths: string[] = [];
      for (const entry of includes) {
        if (this.copyIncludeSync(entry, path)) copiedPaths.push(entry.path);
        else warnings.push(`Destination exists, left untouched: ${entry.path}`);
      }
      info.copiedPaths = copiedPaths;
      info.localOnlyPaths = [...sharedResults.map((entry) => entry.path), ...copiedPaths];

      report("running-setup", 6, config.setupHook ? "Running project setup hook" : "No project setup hook configured", { path });
      if (config.setupHook) this.runSetupSync(info, config.setupHook, timeoutMs);
      const completed = info.setup ? { ...info, setup: { ...info.setup, command: "[redacted]", stdout: "", stderr: "" } } : info;
      report("done", 6, "Worktree ready", { path, info: completed });
      return info;
    } catch (error) {
      const failure = error instanceof WorktreeCreationError ? error : new WorktreeCreationError(errorDetail(error), info ?? {
        id, path: join(this.root, id), branch: `chorux/worker-${id}`, base: "",
      }, error);
      report("failed", totalSteps, failure.message, { path: failure.info.path, error: failure.message });
      throw failure;
    }
  }

  /** Non-blocking creation for background/sidebar progress. Failures keep the worktree. */
  async createAsync(id: string, options: WorktreeCreateOptions = {}): Promise<WorktreeInfo> {
    const totalSteps = 6;
    const report = async (phase: WorktreeCreationPhase, step: number, message: string, extra: Partial<WorktreeProgress> = {}): Promise<void> => {
      await this.progress(options, { id, phase, message, step, totalSteps, ...extra });
    };
    let info: WorktreeInfo | undefined;
    try {
      options.signal?.throwIfAborted();
      await report("validating", 1, "Validating project and worktree configuration");
      validateId(id);
      const projectRoot = await this.projectRoot();
      const config = await this.config(projectRoot);
      const timeoutMs = this.setupTimeout(config, options.setupTimeoutMs);
      parseTimeout(timeoutMs, "setupTimeoutMs");
      await this.ensureRoot();
      const path = this.worktreePath(id);
      if (await destinationExists(path)) throw new Error(`Worktree path already exists; left untouched: ${path}`);

      await report("resolving-base", 2, "Resolving worktree base ref");
      const base = await this.resolveBase(config, options.startFrom, options.signal);
      const warnings: string[] = [];
      const shared = await this.prepareShared(config, projectRoot, path, warnings);
      const includes = await this.prepareIncludes(config, projectRoot, path, warnings);
      const branch = `chorux/worker-${id}`;

      await report("creating", 3, `Creating worktree from ${base.ref}`, { path });
      await this.gitAsync(["worktree", "add", "-b", branch, path, base.commit], this.cwd, options.signal);
      info = { id, path, branch, base: base.commit, baseRef: base.ref, warnings };

      await report("sharing-directories", 4, "Sharing project directories", { path });
      const sharedResults: SharedDirectoryResult[] = [];
      for (const entry of shared) {
        const result = await this.share(entry, path, options.signal);
        if (result) sharedResults.push(result);
        else warnings.push(`Destination exists, left untouched: ${entry.path}`);
      }
      info.sharedDirectories = sharedResults;

      await report("copying-includes", 5, "Copying .worktreeinclude files", { path });
      const copiedPaths: string[] = [];
      for (const entry of includes) {
        if (await this.copyInclude(entry, path)) copiedPaths.push(entry.path);
        else warnings.push(`Destination exists, left untouched: ${entry.path}`);
      }
      info.copiedPaths = copiedPaths;
      info.localOnlyPaths = [...sharedResults.map((entry) => entry.path), ...copiedPaths];

      await report("running-setup", 6, config.setupHook ? "Running project setup hook" : "No project setup hook configured", { path });
      if (config.setupHook) await this.runSetup(info, config.setupHook, timeoutMs, options.signal);
      options.signal?.throwIfAborted();
      const completed = info.setup ? { ...info, setup: { ...info.setup, command: "[redacted]", stdout: "", stderr: "" } } : info;
      await report("done", 6, "Worktree ready", { path, info: completed });
      return info;
    } catch (error) {
      const failure = error instanceof WorktreeCreationError ? error : new WorktreeCreationError(errorDetail(error), info ?? {
        id, path: join(this.root, id), branch: `chorux/worker-${id}`, base: "",
      }, error);
      await report("failed", totalSteps, failure.message, { path: failure.info.path, error: failure.message });
      throw failure;
    }
  }

  private managedWorktree(info: WorktreeInfo): string {
    validateId(info.id);
    this.root = this.canonicalRootSync();
    const expected = this.worktreePath(info.id);
    if (resolve(info.path) !== expected) throw new Error("Worktree path is not managed by this WorktreeManager");
    let entry;
    try { entry = lstatSync(expected); }
    catch (error) { if (missing(error)) throw new Error("Worktree no longer exists"); throw error; }
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("Managed worktree path must be a real directory");
    const top = realpathSync(this.git(["rev-parse", "--show-toplevel"], expected).trim());
    if (top !== realpathSync(expected)) throw new Error("Path is not the root of a managed git worktree");
    return expected;
  }

  /** Remove only a clean, registered worktree. Never force-remove or delete its branch. */
  remove(info: WorktreeInfo): void {
    const path = this.managedWorktree(info);
    const listed = this.git(["worktree", "list", "--porcelain"]).split("\n\n").some((block) => block.split("\n").includes(`worktree ${path}`));
    if (!listed) throw new Error("Refusing to remove a path that is not a registered git worktree");
    const verifiedLinks = new Map<string, string>();
    for (const entry of info.sharedDirectories ?? []) {
      if (entry.mode !== "symlink" || !entry.source) continue;
      const linkPath = join(path, entry.path);
      try {
        const link = lstatSync(linkPath);
        if (link.isSymbolicLink() && readlinkSync(linkPath) === entry.source
          && realpathSync(dirname(linkPath)) === realpathSync(path)) {
          verifiedLinks.set(entry.path, entry.source);
        }
      } catch { /* replaced or removed by the user; never touch it */ }
    }
    const untracked = this.git(["ls-files", "--others", "--exclude-standard", "-z", "--"], path).split("\0").filter(Boolean);
    const ignored = this.git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--"], path).split("\0").filter(Boolean);
    const unexpected = [...untracked, ...ignored].filter((entry) => !verifiedLinks.has(entry));
    if (unexpected.length) {
      throw new Error(`Refusing to remove a worktree with user files; files kept at ${path}`);
    }
    const trackedChanges = this.git(["status", "--porcelain", "--untracked-files=no"], path);
    if (trackedChanges) throw new Error(`Refusing to remove a dirty worktree; files kept at ${path}`);
    // These exact symlinks were created by us; unlink only the links, never targets.
    for (const entry of verifiedLinks.keys()) unlinkSync(join(path, entry));
    try { this.git(["worktree", "remove", path]); }
    catch (error) { throw new Error(`Refusing to remove a dirty worktree; files kept at ${path}: ${errorDetail(error)}`); }
  }

  /** Read unmerged index stages without altering files, the index, or the merge. */
  inspectConflicts(): MergeConflictReport {
    const projectRoot = realpathSync(this.git(["rev-parse", "--show-toplevel"]).trim());
    const head = this.git(["rev-parse", "--verify", "HEAD"], projectRoot).trim();
    let mergeHead: string | undefined;
    try { mergeHead = this.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], projectRoot).trim() || undefined; } catch { /* no merge */ }
    const output = this.git(["ls-files", "--unmerged", "-z"], projectRoot);
    const stages = new Map<string, { base?: string; ours?: string; theirs?: string }>();
    if (output) {
      for (const entry of output.split("\0")) {
        if (!entry) continue;
        const match = /^(\d+) ([0-9a-f]+) ([123])\t([\s\S]*)$/.exec(entry);
        if (!match) continue;
        const path = match[4];
        const value = stages.get(path) ?? {};
        if (match[3] === "1") value.base = match[2];
        if (match[3] === "2") value.ours = match[2];
        if (match[3] === "3") value.theirs = match[2];
        stages.set(path, value);
      }
    }
    const binary = new Set<string>();
    // The unmerged-index placeholder is 0/0 for both text and binary paths.
    // Comparing the two committed versions lets Git classify their blobs.
    const committedDiff = mergeHead ? [head, mergeHead] : [];
    const numstat = this.git(["diff", "--numstat", "--no-renames", "-z", ...committedDiff, "--"], projectRoot);
    for (const entry of numstat.split("\0")) {
      const match = /^(0|-)\t(0|-)\t([\s\S]*)$/.exec(entry);
      if (match && (match[1] === "-" || match[2] === "-")) binary.add(match[3]);
    }
    const conflicts: MergeConflict[] = [...stages.entries()].map(([path, value]) => ({
      path,
      stages: value,
      kind: value.base && value.ours && value.theirs ? "both-modified"
        : !value.base && value.ours && value.theirs ? "both-added"
          : value.base && !value.ours ? "deleted-by-us"
            : value.base && !value.theirs ? "deleted-by-them" : "other",
      binary: binary.has(path),
    }));
    return { inMerge: Boolean(mergeHead), head, mergeHead, conflicts };
  }

  conflictVersions(path: string): { text: Record<"base" | "ours" | "theirs", string | null>; editable: boolean } {
    const clean = validateConflictPath(path);
    const conflict = this.inspectConflicts().conflicts.find((entry) => entry.path === clean);
    if (!conflict) throw new Error(`Path is not conflicted: ${clean}`);
    const unavailable = { text: { base: null, ours: null, theirs: null }, editable: false };
    if (conflict.binary) return unavailable;
    try {
      const read = (stage: "base" | "ours" | "theirs") => {
        const blob = conflict.stages[stage];
        return blob ? this.git(["cat-file", "blob", blob]) : null;
      };
      const base = read("base"), ours = read("ours"), theirs = read("theirs");
      if ([base, ours, theirs].some((content) => content?.includes("\0"))) return unavailable;
      return { text: { base: base?.slice(0, 24_000) ?? null, ours: ours?.slice(0, 24_000) ?? null,
        theirs: theirs?.slice(0, 24_000) ?? null }, editable: true };
    } catch { return unavailable; }
  }

  /** Resolve and stage exactly one conflicted path. Never commits, aborts, or deletes files. */
  resolveConflict(path: string, resolution: ConflictResolution): { path: string; staged: true } {
    const cleanPath = validateConflictPath(path);
    const projectRoot = realpathSync(this.git(["rev-parse", "--show-toplevel"]).trim());
    const conflict = this.inspectConflicts().conflicts.find((entry) => entry.path === cleanPath);
    if (!conflict) throw new Error(`Path is not conflicted: ${cleanPath}`);
    if (typeof resolution === "string") {
      if (resolution !== "ours" && resolution !== "theirs" && resolution !== "base") throw new Error("Resolution must be ours, theirs, base, or explicit content");
      const stage = resolution === "ours" ? conflict.stages.ours : resolution === "theirs" ? conflict.stages.theirs : conflict.stages.base;
      if (!stage) throw new Error(`Cannot select ${resolution} for ${cleanPath} without deleting the file; provide content instead`);
      if (resolution === "base") this.git(["checkout-index", "--stage=1", "--force", "--", cleanPath], projectRoot);
      else this.git(["checkout", `--${resolution}`, "--", `:(literal)${cleanPath}`], projectRoot);
    } else {
      ensureSafeParentSync(resolve(projectRoot, cleanPath), projectRoot);
      const destination = resolve(projectRoot, cleanPath);
      let mode = 0o644;
      try {
        const entry = lstatSync(destination);
        if (entry.isFile()) mode = entry.mode & 0o777;
      } catch (error) { if (!missing(error)) throw error; }
      const temporary = join(dirname(destination), `.chorux-resolve-${randomUUID()}`);
      let created = false;
      try {
        const fd = openSync(temporary, "wx", mode);
        created = true;
        try { writeFileSync(fd, resolution.content); } finally { closeSync(fd); }
        renameSync(temporary, destination);
      } catch (error) {
        if (created) { try { unlinkSync(temporary); } catch { /* already renamed */ } }
        throw error;
      }
    }
    this.git(["add", "--", `:(literal)${cleanPath}`], projectRoot);
    return { path: cleanPath, staged: true };
  }

  /** Finish a merge after every conflict has been explicitly resolved and staged. */
  continueMerge(message?: string): { merged: true; commit: string; detail: string } {
    const projectRoot = realpathSync(this.git(["rev-parse", "--show-toplevel"]).trim());
    const report = this.inspectConflicts();
    if (!report.inMerge) throw new Error("No merge is in progress");
    if (report.conflicts.length) throw new Error(`Unresolved conflicts: ${report.conflicts.map((entry) => entry.path).join(", ")}`);
    const args = ["-c", "user.name=Chorux", "-c", "user.email=chorux@localhost", "commit", "--no-edit"];
    if (message !== undefined) {
      if (typeof message !== "string" || !message.trim() || message.includes("\0")) throw new Error("Merge message must be a non-empty string");
      args.push("-m", message.slice(0, 200));
    }
    this.git(args, projectRoot);
    const commit = this.git(["rev-parse", "HEAD"], projectRoot).trim();
    return { merged: true, commit, detail: `merge committed as ${commit}` };
  }

  projectBranch(): string | undefined {
    try { return this.git(["symbolic-ref", "--short", "HEAD"]).trim(); } catch { return undefined; }
  }

  readIntegration(info: WorktreeInfo): { commit: string; diff: string; clean: boolean } {
    const path = this.managedWorktree(info);
    const commit = this.git(["rev-parse", "HEAD"], path).trim();
    if (this.git(["symbolic-ref", "--short", "HEAD"], path).trim() !== info.branch) {
      throw new Error("Integration worktree is on a different branch.");
    }
    const dirty = this.git(["status", "--porcelain", "--untracked-files=no"], path).trim();
    const diff = this.git(["diff", "--no-ext-diff", "--no-color", info.base, commit], path);
    return { commit, diff, clean: !dirty };
  }

  applyIntegration(info: WorktreeInfo, expectedBranch: string | undefined, verifiedCommit: string): CommitAndMergeResult {
    try {
      const integrated = this.readIntegration(info);
      if (!integrated.clean || integrated.commit !== verifiedCommit) throw new Error("The integration branch changed after verification.");
      const current = this.git(["rev-parse", "HEAD"]).trim();
      if (!expectedBranch || this.projectBranch() !== expectedBranch) throw new Error("The project is on a different branch.");
      if (current === verifiedCommit) return { merged: true, commit: verifiedCommit, detail: "The verified commit is already applied." };
      if (current !== info.base) throw new Error("The project checkout moved since this run began.");
      if (this.git(["status", "--porcelain", "--untracked-files=no"]).trim()) {
        throw new Error("The project checkout has local changes.");
      }
      this.git(["merge", "--ff-only", verifiedCommit]);
      return { merged: true, commit: verifiedCommit, detail: "Applied the verified integration commit." };
    } catch (error) {
      return { merged: false, detail: errorDetail(error, 400) };
    }
  }

  /** Commit the worker and merge into the selected checkout, retaining conflicts for review. */
  commitAndMerge(info: WorktreeInfo, message: string, options: { into?: WorktreeInfo; scope?: string[] } = {}): CommitAndMergeResult {
    try {
      const path = this.managedWorktree(info);
      if (info.branch !== `chorux/worker-${info.id}`) throw new Error("Worktree branch does not match its managed id");
      const currentBranch = this.git(["symbolic-ref", "--short", "HEAD"], path).trim();
      if (currentBranch !== info.branch) throw new Error("Managed worktree is no longer on its worker branch");
      const localOnly = (info.localOnlyPaths ?? []).map((entry) => validateConfigPath(entry, "localOnlyPaths"));
      if (options.scope) localOnly.push(".chorux/tmp", ".chorux/shadow.git", ".chorux/worktrees");
      this.git(["add", "-A", "--", ".", ...localOnly.map((entry) => `:(top,literal,exclude)${entry}`)], path);
      if (localOnly.length) {
        this.git(["reset", "-q", "HEAD", "--", ...localOnly.map((entry) => `:(top,literal)${entry}`)], path);
      }
      const staged = this.git(["diff", "--cached", "--name-only", "--no-renames", "-z", "--"], path);
      if (options.scope) {
        const prior = this.git(["diff", "--name-only", "--no-renames", "-z", info.base, "HEAD"], path);
        const patterns = options.scope.map((pattern) => new RegExp(`^(?:${globToRegExp(pattern).source})$`));
        const outside = [...new Set((staged + prior).split("\0").filter(Boolean))]
          .filter((file) => !patterns.some((pattern) => pattern.test(file)));
        if (outside.length) throw new Error("Worker wrote outside its scope: " + outside.slice(0, 6).join(", "));
      }
      if (staged) {
        if (typeof message !== "string" || !message.trim() || message.includes("\0")) throw new Error("Commit message must be a non-empty string");
        this.git(["-c", "user.name=Chorux", "-c", "user.email=chorux@localhost", "commit", "-m", message.slice(0, 200)], path);
      }
      const child = this.git(["rev-parse", "HEAD"], path).trim();
      if (!staged && (!options.into || child === info.base)) return { merged: true, detail: "no changes" };
      const projectRoot = options.into ? this.managedWorktree(options.into) : realpathSync(this.git(["rev-parse", "--show-toplevel"]).trim());
      if (options.into && this.git(["symbolic-ref", "--short", "HEAD"], projectRoot).trim() !== options.into.branch) {
        throw new Error("Integration worktree is on a different branch.");
      }
      this.git(["-c", "user.name=Chorux", "-c", "user.email=chorux@localhost", "merge", "--no-ff", "-m", `Chorux merge ${info.id}`, child], projectRoot);
      return { merged: true, detail: `merged ${info.branch}` };
    } catch (error) {
      let conflicts: MergeConflict[] | undefined;
      try {
        conflicts = options.into ? new WorktreeManager(options.into.path).inspectConflicts().conflicts : this.inspectConflicts().conflicts;
      } catch { /* no readable merge state */ }
      return {
        merged: false,
        detail: `merge failed; worktree kept at ${info.path}: ${errorDetail(error, 400)}`,
        ...(conflicts?.length ? { conflicts } : {}),
      };
    }
  }
}
