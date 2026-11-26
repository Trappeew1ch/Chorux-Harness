import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { sha256, type RunHookResult, type WorkRun } from "@chorux/core";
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

function parseWorkflow(root: string, data: Buffer): Workflow {
  let value: unknown;
  try { value = JSON.parse(data.toString("utf8")); }
  catch { throw new RunHookBlocked("The workspace workflow file is not valid JSON."); }
  if (!map(value) || value.version !== 1 || Object.keys(value).some((key) => key !== "version" && !PHASES.includes(key as Phase))) {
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
