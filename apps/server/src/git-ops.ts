import { execFile } from "node:child_process";
import { existsSync, mkdirSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export class WorkspaceConflictError extends Error {}

function assertSafeWorkspaceTarget(cwd: string, rawPath: string): { root: string; abs: string; relPath: string } {
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!trimmed || trimmed === ".") throw new Error("Path is required.");
  const segments = trimmed.split("/").filter(Boolean);
  if (!segments.length || segments.some((s) => s === "." || s === "..")) {
    throw new Error("Invalid relative workspace path.");
  }
  if (segments.includes(".git")) {
    throw new Error("Refusing to modify .git internals.");
  }
  const root = realpathSync(resolve(cwd));
  const abs = resolve(root, ...segments);
  if (!insideRoot(root, abs) || abs === root) {
    throw new Error("Cannot access paths outside the session workspace.");
  }
  // Verify the deepest existing ancestor does not symlink outside workspace.
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe) && !insideRoot(root, realpathSync(probe))) {
    throw new Error("Refusing to follow a symlink outside workspace.");
  }
  return { root, abs, relPath: segments.join("/") };
}

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "target", ".chorux", "__pycache__", ".venv"]);

export interface WorkspaceTreeNode {
  name: string;
  path: string;
  relPath: string;
  kind: "dir" | "file";
  gitStatus?: string;
  children?: WorkspaceTreeNode[];
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

async function gitPorcelainMap(cwd: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain=v1"], { cwd, timeout: 4000 });
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const status = line.slice(0, 2).trim() || "M";
      let file = line.slice(3).trim();
      const arrow = file.indexOf(" -> ");
      if (arrow >= 0) file = file.slice(arrow + 4).trim();
      file = file.replace(/^"(.*)"$/, "$1");
      map.set(file, status);
    }
  } catch { /* not a git repo */ }
  return map;
}

export async function listWorkspaceTree(cwd: string, opts?: { maxEntries?: number; maxDepth?: number }): Promise<{
  root: string;
  git: boolean;
  entries: WorkspaceTreeNode[];
  truncated: boolean;
}> {
  const root = realpathSync(resolve(cwd));
  const gitMap = await gitPorcelainMap(root);
  const maxEntries = opts?.maxEntries ?? 1200;
  const maxDepth = opts?.maxDepth ?? 6;
  let count = 0;
  let truncated = false;

  const walk = (dir: string, depth: number): WorkspaceTreeNode[] => {
    if (depth > maxDepth || count >= maxEntries) {
      truncated = true;
      return [];
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const items: WorkspaceTreeNode[] = [];
    for (const name of names) {
      if (SKIP_DIRS.has(name) || name === ".DS_Store") continue;
      if (count >= maxEntries) { truncated = true; break; }
      const full = join(dir, name);
      let stat;
      try { stat = lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      const relPath = relative(root, full).replace(/\\/g, "/");
      count++;
      if (stat.isDirectory()) {
        const children = walk(full, depth + 1);
        const childChanged = children.some((c) => Boolean(c.gitStatus));
        items.push({
          name,
          path: full,
          relPath,
          kind: "dir",
          ...(childChanged ? { gitStatus: "M" } : {}),
          children,
        });
      } else if (stat.isFile()) {
        items.push({
          name,
          path: full,
          relPath,
          kind: "file",
          gitStatus: gitMap.get(relPath),
        });
      }
    }
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return items;
  };

  const git = existsSync(join(root, ".git")) || gitMap.size > 0;
  return { root, git, entries: walk(root, 0), truncated };
}

export function writeWorkspaceFile(
  cwd: string,
  rawPath: string,
  content: string,
  opts?: { createOnly?: boolean },
): { path: string; relPath: string; bytes: number } {
  if (Buffer.byteLength(content, "utf8") > 1024 * 1024) {
    throw new Error("File content exceeds 1 MB editor limit.");
  }
  const { root, abs, relPath } = assertSafeWorkspaceTarget(cwd, rawPath);
  if (existsSync(abs)) {
    const stat = lstatSync(abs);
    if (stat.isDirectory()) throw new WorkspaceConflictError("A folder already exists at this path.");
    if (opts?.createOnly) throw new WorkspaceConflictError("A file already exists at this path.");
  }
  const parent = dirname(abs);
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  if (!insideRoot(root, realParent)) {
    throw new Error("Refusing to write through a symlink outside workspace.");
  }
  writeFileSync(abs, content, "utf8");
  return { path: abs, relPath, bytes: Buffer.byteLength(content, "utf8") };
}

export function createWorkspaceDir(cwd: string, rawPath: string): { path: string; relPath: string } {
  const { root, abs, relPath } = assertSafeWorkspaceTarget(cwd, rawPath);
  if (existsSync(abs)) {
    const stat = lstatSync(abs);
    if (!stat.isDirectory()) throw new WorkspaceConflictError("A file already exists at this path.");
  }
  mkdirSync(abs, { recursive: true });
  const realTarget = realpathSync(abs);
  if (!insideRoot(root, realTarget)) {
    throw new Error("Refusing to create directory through a symlink outside workspace.");
  }
  return { path: abs, relPath };
}

export async function getGitStatusSummary(cwd: string): Promise<{
  isRepo: boolean;
  branch?: string;
  changed: Array<{ path: string; status: string; staged: boolean; unstaged: boolean }>;
}> {
  const root = resolve(cwd);
  try {
    const [{ stdout: branchOut }, { stdout: statusOut }] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, timeout: 4000 }),
      execFileAsync("git", ["status", "--porcelain=v1"], { cwd: root, timeout: 4000 }),
    ]);
    const changed = statusOut
      .split(/\r?\n/)
      .filter((l) => l.length >= 4)
      .map((line) => {
        const x = line[0];
        const y = line[1];
        let path = line.slice(3).trim();
        const arrow = path.indexOf(" -> ");
        if (arrow >= 0) path = path.slice(arrow + 4).trim();
        path = path.replace(/^"(.*)"$/, "$1");
        return {
          path,
          status: `${x}${y}`.trim() || "M",
          staged: x !== " " && x !== "?",
          unstaged: y !== " " || x === "?",
        };
      });
    return { isRepo: true, branch: branchOut.trim(), changed };
  } catch {
    return { isRepo: false, changed: [] };
  }
}

export async function stageGitFiles(cwd: string, files?: string[]): Promise<{ ok: boolean; staged: number }> {
  const root = resolve(cwd);
  if (files?.length) {
    const clean = files.map((f) => f.trim()).filter(Boolean);
    await execFileAsync("git", ["add", "--", ...clean], { cwd: root, timeout: 8000 });
    return { ok: true, staged: clean.length };
  }
  await execFileAsync("git", ["add", "-A"], { cwd: root, timeout: 8000 });
  const summary = await getGitStatusSummary(root);
  return { ok: true, staged: summary.changed.filter((c) => c.staged).length };
}

export async function commitGitChanges(cwd: string, message: string, stageAll = true): Promise<{
  commit: string;
  summary: string;
}> {
  const root = resolve(cwd);
  const msg = message.trim();
  if (!msg) throw new Error("Commit message is required.");
  if (stageAll) await execFileAsync("git", ["add", "-A"], { cwd: root, timeout: 8000 });
  const { stdout } = await execFileAsync("git", ["commit", "-m", msg], { cwd: root, timeout: 15000 });
  const { stdout: rev } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, timeout: 4000 });
  return { commit: rev.trim(), summary: stdout.trim() };
}

export async function revertGitChange(cwd: string, opts: { file: string; patch?: string }): Promise<{
  ok: boolean;
  detail: string;
}> {
  const root = realpathSync(resolve(cwd));
  const rel = opts.file.replace(/^\//, "");
  const abs = resolve(root, rel);
  if (!insideRoot(root, abs)) throw new Error("Refusing to revert path outside workspace.");

  if (opts.patch?.trim()) {
    // Apply reverse hunk patch via stdin
    const proc = Bun.spawn(["git", "apply", "-R", "--unidiff-zero", "-"], {
      cwd: root,
      stdin: new Response(opts.patch),
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    if (code !== 0) {
      const err = await new Response(proc.stderr).text();
      throw new Error(err.trim() || `git apply -R failed (${code})`);
    }
    return { ok: true, detail: `Reverted hunk in ${rel}` };
  }

  // Revert whole file cleanly (tracked -> checkout HEAD, untracked -> trash or rm inside workspace)
  const { stdout } = await execFileAsync("git", ["ls-files", "--", rel], { cwd: root, timeout: 4000 }).catch(() => ({ stdout: "" }));
  if (stdout.trim()) {
    await execFileAsync("git", ["checkout", "HEAD", "--", rel], { cwd: root, timeout: 6000 });
    return { ok: true, detail: `Restored ${rel} to HEAD` };
  }
  // Untracked new file: move to ~/.Trash on macOS so revert isn't permanently destructive
  if (existsSync(abs)) {
    const trash = join(process.env.HOME || "", ".Trash", `${rel.replace(/\//g, "_")}-${Date.now()}`);
    try {
      const { renameSync } = await import("node:fs");
      renameSync(abs, trash);
    } catch {
      const { unlinkSync } = await import("node:fs");
      unlinkSync(abs);
    }
    return { ok: true, detail: `Removed untracked file ${rel}` };
  }
  return { ok: true, detail: `Nothing to revert for ${rel}` };
}

export async function getWorkingTreeDiff(cwd: string): Promise<{ diff: string; files: string[] }> {
  const root = resolve(cwd);
  try {
    const [{ stdout: diffOut }, { stdout: namesOut }] = await Promise.all([
      execFileAsync("git", ["diff", "--no-color", "HEAD"], { cwd: root, timeout: 6000, maxBuffer: 2 * 1024 * 1024 }),
      execFileAsync("git", ["diff", "--name-only", "HEAD"], { cwd: root, timeout: 4000 }),
    ]);
    const files = namesOut.split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
    const diff = diffOut.slice(0, 300_000).trim();
    return { diff, files };
  } catch {
    return { diff: "", files: [] };
  }
}
