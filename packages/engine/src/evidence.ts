import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { release } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { evidenceFreshness, sha256, type EvidenceBasis, type WorkRun } from "@chorux/core";

const exec = promisify(execFile);
const MAX_FILES = 2400;
const MAX_BYTES = 48 * 1024 * 1024;
const IGNORED = new Set([".git", ".chorux", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".cache", ".next", ".turbo", "dist", "build", "coverage", "target", ".DS_Store"]);
const envKeys = ["PATH", "CI", "NODE_ENV", "VIRTUAL_ENV", "PYTHONPATH", "SHELL", "LANG", "LC_ALL"] as const;

export function evidenceEnvironment(): string {
  return sha256(JSON.stringify([
    Bun.version, process.platform, process.arch, release(), envKeys.map((key) => process.env[key] ?? null),
  ]));
}

function insideWorkspace(cwd: string, target: string): boolean {
  const path = relative(cwd, target);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

export async function evidenceFolder(cwd: string, target: string): Promise<string | undefined> {
  try {
    const [root, directory] = await Promise.all([realpath(cwd), realpath(target)]);
    if (insideWorkspace(root, directory)) return relative(root, directory) || ".";
  } catch { /* The check directory can disappear during a run. */ }
  return undefined;
}

function git(cwd: string, args: string[], signal?: AbortSignal) {
  return exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.trustctime=true", ...args], {
    cwd, timeout: 1800, maxBuffer: 512 * 1024, signal, env: { ...process.env, LC_ALL: "C" },
  }).then(({ stdout }) => stdout);
}

async function collectFiles(root: string, signal: AbortSignal): Promise<string[]> {
  const files = [];
  const dirs = [""];
  let visited = 0;
  while (dirs.length) {
    signal.throwIfAborted();
    const dir = dirs.pop()!;
    for await (const item of await opendir(join(root, dir))) {
      signal.throwIfAborted();
      if (IGNORED.has(item.name)) continue;
      const path = join(dir, item.name);
      if (++visited > MAX_FILES) throw new Error("Workspace exceeds the evidence scan limit.");
      if (item.isDirectory()) dirs.push(path);
      else files.push(path);
    }
  }
  return files.sort();
}

export async function captureEvidenceBasis(cwd: string, cancel?: AbortSignal): Promise<EvidenceBasis | undefined> {
  const timeout = AbortSignal.timeout(2500);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  try {
    let root = await realpath(cwd);
    let gitWorkingTree: string | undefined;
    try { gitWorkingTree = (await git(root, ["rev-parse", "--show-toplevel"], signal)).trim(); }
    catch (error) {
      if (!String((error as { stderr?: string }).stderr).includes("not a git repository")) return undefined;
    }

    let revision: string | undefined;
    let paths: string[];
    if (gitWorkingTree) {
      root = await realpath(gitWorkingTree);
      const status = await git(root, ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"], signal);
      const [branch, ...changes] = status.split("\0").filter(Boolean);
      if (!branch?.startsWith("## ")) return undefined;
      if (!branch.startsWith("## No commits yet on ") && !branch.startsWith("## Initial commit on ")) revision = (await git(root, ["rev-parse", "--verify", "HEAD"], signal)).trim();
      paths = [...new Set(changes.map((line) => line.slice(3)).filter((path) => path !== ".chorux" && !path.startsWith(".chorux/")))].sort();
    } else {
      paths = await collectFiles(root, signal);
    }

    if (paths.length > MAX_FILES) return undefined;
    const hash = createHash("sha256").update(JSON.stringify([1, revision ?? null, Boolean(gitWorkingTree)]));
    let bytes = 0;
    for (const path of paths) {
      const target = resolve(root, path);
      if (!insideWorkspace(root, target)) return undefined;
      signal.throwIfAborted();
      const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      hash.update(JSON.stringify([path, stat?.mode ?? null]));
      if (!stat) continue;
      if (!stat.isFile()) return undefined;
      bytes += stat.size;
      if (bytes > MAX_BYTES) return undefined;
      const data = await readFile(target, { signal });
      const after = await lstat(target);
      if (stat.ctimeMs !== after.ctimeMs || stat.size !== after.size) return undefined;
      hash.update(createHash("sha256").update(data).digest());
    }
    return { digest: hash.digest("hex"), scope: gitWorkingTree ? "git" : "directory", revision, environment: evidenceEnvironment() };
  } catch {
    return undefined;
  }
}

const PYTHON_CHECK = /^(?:python(?:3(?:\.\d+)?)?[ \t]+-m|uv[ \t]+run(?:[ \t]+--locked)?|poetry[ \t]+run)[ \t]+(pytest|ruff)(?:[ \t]+[\w./@=:+,-]+)*$/;
const NODE_TEST = /^node[ \t]+--test(?:[ \t]+[\w./@=:+,-]+)*$/;
const EXEC_RUNNER = /(?:[\w.~$/-]+\/)?(?:bun|npm|pnpm|yarn|uv|cargo|make)/;
const EXEC_WRAPPER = /(?:[\w.~$/-]+\/)?(?:bun[ \t]+x|bunx|npx|pnpm[ \t]+exec)/;
const DIRECT_BINARY = /(?:[\w.~$/-]+\/)?(pytest|vitest|jest|tsc|eslint|ruff)/;
const SIMPLE_CHECK = new RegExp(
  `^(?:${EXEC_RUNNER.source}[ \\t]+(?:run[ \\t]+)?(test[\\w:-]*|typecheck|lint|check|build|verify|bench(?:mark)?|e2e|smoke)|${EXEC_WRAPPER.source}[ \\t]+(tsc|vitest|jest|playwright|eslint|ruff)|go[ \\t]+(test|vet|build)|${DIRECT_BINARY.source})(?:[ \\t]+[\\w./@=:+,-]+)*$`,
  "i",
);

export function directCheck(input: unknown): { label: string; command: string; key: string } | undefined {
  const args = input as { command?: unknown; run_in_background?: unknown } | null;
  if (typeof args?.command !== "string" || args.run_in_background) return undefined;
  const command = args.command.trim();
  if (/^make[ \t]/.test(command) && /[ \t](?:--(?:just-print|recon|touch|question)|-[^- \t]*[ntq][^ \t]*)(?:[ \t]|$)/.test(command)) return undefined;
  if (/(?:^|[ \t])(?:--help|--version|--dry-run|--list(?:Tests|-tests)?|--collect-only|--no-run|--no-execute|-[nqVh])(?:[ \t]|$)/.test(command)) return undefined;
  const match = SIMPLE_CHECK.exec(command);
  const label = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4] ?? PYTHON_CHECK.exec(command)?.[1]
    ?? (NODE_TEST.test(command) ? "test" : undefined);
  return label ? { label, command, key: sha256(command) } : undefined;
}

// Evidence only. Keep the more restrictive recipe allowlist in directCheck.
export function directoryCheck(input: unknown) {
  const args = input as { command?: unknown; run_in_background?: unknown } | null;
  if (typeof args?.command !== "string" || args.run_in_background) return;
  const match = /^cd[ \t]+(?:'([\w./@ +:-]+)'|"([\w./@ +:-]+)"|([\w./@+:-]+))[ \t]*&&[ \t]*([^\r\n]+)$/.exec(args.command.trim());
  if (!match) return;
  const folder = match[1] ?? match[2] ?? match[3]!;
  if (folder.startsWith("-")) return;
  const check = directCheck({ command: match[4] });
  if (check) return { folder, check };
}

export function filteredCheck(input: unknown): ReturnType<typeof directCheck> {
  const args = input as { command?: unknown; run_in_background?: unknown } | null;
  if (typeof args?.command !== "string" || args.run_in_background) return undefined;
  // Support the common display-only tail filter. The caller must preserve the
  // check's failure through the pipeline before using its result as evidence.
  const check = /^([^\r\n]+?)(?:[ \t]+2>&1)?[ \t]*\|[ \t]*tail[ \t]+-(?:n[ \t]*)?\d+$/.exec(args.command.trim())?.[1];
  return check ? directCheck({ command: check }) : undefined;
}

export function currentCheckEvidence(work: WorkRun) {
  return work.evidence.filter((entry) => entry.status !== "captured" && evidenceFreshness(entry, work) === "current");
}

export function evidenceNeedsRefresh(work: WorkRun): boolean {
  return work.evidence.some((entry) => Boolean(entry.check?.basis)) || work.state === "verified";
}

const NON_CODE_ARTIFACT_EXT = new Set([
  ".md", ".mdx", ".rst", ".adoc",
  ".csv", ".tsv", ".pdf", ".docx", ".xlsx", ".pptx",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".avif",
  ".mp4", ".mov", ".webm", ".mkv", ".m4v",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg",
  ".srt", ".vtt",
]);

/** True for content, strategy, design, spreadsheet, or media files that do not have code test suites. */
export function isNonCodeArtifact(filePath: string): boolean {
  return NON_CODE_ARTIFACT_EXT.has(extname(filePath).toLowerCase());
}

export function needsPassingProjectCheck(work: WorkRun): boolean {
  if (work.workspaceChanged || work.state === "verified") return true;
  if (work.evidence.some((entry) => entry.status !== "captured" && entry.check?.basis)) return true;
  return work.files.some((file) => !isNonCodeArtifact(file));
}
