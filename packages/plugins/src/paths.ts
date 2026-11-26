import { type Stats } from "node:fs";
import {
  constants,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fail } from "./errors";
import { safeRelativePath } from "./validation";
import type { PluginLimits, SnapshotFile } from "./types";

function isSymlink(stat: Stats): boolean {
  return stat.isSymbolicLink();
}

export async function canonicalDirectory(path: string, create = false): Promise<string> {
  const absolute = resolve(path);
  if (create) {
    try {
      const before = await lstat(absolute);
      if (isSymlink(before) || !before.isDirectory()) fail("UNSAFE_PATH", `Not a real directory: ${absolute}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(absolute, { recursive: true, mode: 0o700 });
  }
  try {
    const stat = await lstat(absolute);
    if (isSymlink(stat) || !stat.isDirectory()) fail("UNSAFE_PATH", `Not a real directory: ${absolute}`);
    return await realpath(absolute);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "UNSAFE_PATH") throw error;
    fail("UNSAFE_PATH", `Directory does not exist: ${absolute}`);
  }
}

export function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Reject symlinks in every component, then verify the canonical path is contained. */
export async function inspectPath(
  root: string,
  relativePath: string,
  expected: "file" | "directory",
): Promise<string> {
  const normalized = safeRelativePath(relativePath, "path");
  let current = root;
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]);
    let stat: Stats;
    try {
      stat = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") fail("UNSAFE_PATH", `Missing path: ${normalized}`);
      throw error;
    }
    if (isSymlink(stat)) fail("SYMLINK_NOT_ALLOWED", `Symlinks are not allowed: ${normalized}`);
    const last = i === segments.length - 1;
    if (last ? !(expected === "file" ? stat.isFile() : stat.isDirectory()) : !stat.isDirectory()) {
      fail("UNSAFE_PATH", `${normalized} must be a ${expected}`);
    }
  }
  const canonical = await realpath(current);
  if (!isWithin(root, canonical) || canonical !== current) {
    fail("UNSAFE_PATH", `Path escapes its plugin root: ${normalized}`);
  }
  return current;
}

async function readHandleLimited(handle: Awaited<ReturnType<typeof open>>, max: number, label: string): Promise<Uint8Array> {
  const buffer = Buffer.alloc(max + 1);
  let total = 0;
  while (total <= max) {
    const { bytesRead } = await handle.read(buffer, total, max + 1 - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > max) fail("LIMIT_EXCEEDED", `${label} exceeds ${max} bytes`);
  return buffer.subarray(0, total);
}

export async function readFileLimited(
  root: string,
  relativePath: string,
  maxBytes: number,
  label = relativePath,
): Promise<Uint8Array> {
  const normalized = safeRelativePath(relativePath, label);
  const path = await inspectPath(root, normalized, "file");
  const before = await lstat(path);
  if (before.nlink > 1) fail("UNSAFE_PATH", `Hard links are not allowed: ${normalized}`);
  if (before.size > maxBytes) fail("LIMIT_EXCEEDED", `${label} exceeds ${maxBytes} bytes`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) fail("UNSAFE_PATH", `${normalized} is not a private regular file`);
    if (stat.size > maxBytes) fail("LIMIT_EXCEEDED", `${label} exceeds ${maxBytes} bytes`);
    return await readHandleLimited(handle, maxBytes, label);
  } finally {
    await handle.close();
  }
}

async function walkFiles(
  root: string,
  start: string,
  limits: PluginLimits,
  accept: (path: string) => boolean,
): Promise<SnapshotFile[]> {
  const files: SnapshotFile[] = [];
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > limits.maxDepth) fail("LIMIT_EXCEEDED", `Directory depth exceeds ${limits.maxDepth}`);
    const real = directory === "" ? await canonicalDirectory(root) : await inspectPath(root, directory, "directory");
    const entries = await readdir(real, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = directory ? `${directory}/${entry.name}` : entry.name;
      safeRelativePath(child, "plugin path");
      const path = await inspectPath(root, child, entry.isDirectory() ? "directory" : "file");
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        await visit(child, depth + 1);
      } else if (stat.isFile()) {
        if (!accept(child)) continue;
        if (files.length >= limits.maxFiles) fail("LIMIT_EXCEEDED", `Plugin exceeds ${limits.maxFiles} files`);
        const bytes = await readFileLimited(root, child, limits.fileBytes);
        files.push({ path: child, bytes });
      } else {
        fail("UNSAFE_PATH", `Special files are not allowed: ${child}`);
      }
    }
  }
  await visit(start, 0);
  return files;
}

export function readSkillFiles(root: string, folder: string, limits: PluginLimits): Promise<SnapshotFile[]> {
  return walkFiles(root, folder, limits, (path) => /\.md$/i.test(path)).then((files) => {
    if (files.length > limits.maxSkillFiles) fail("LIMIT_EXCEEDED", `Skills exceed ${limits.maxSkillFiles} files`);
    return files;
  });
}

/** Used to verify that a managed install has no added, removed, or symlinked files. */
export function readManagedSnapshot(root: string, limits: PluginLimits): Promise<SnapshotFile[]> {
  return walkFiles(root, "", limits, () => true);
}

export async function writeSnapshot(staging: string, files: readonly SnapshotFile[]): Promise<void> {
  const root = await canonicalDirectory(staging, true);
  for (const file of files) {
    const normalized = safeRelativePath(file.path, "snapshot path");
    const parent = normalized.includes("/") ? normalized.slice(0, normalized.lastIndexOf("/")) : "";
    if (parent) await ensureDirectory(root, parent);
    const target = join(root, ...normalized.split("/"));
    await writeFile(target, file.bytes, { flag: "wx", mode: 0o600 });
  }
}

async function ensureDirectory(root: string, relativePath: string): Promise<void> {
  let current = root;
  for (const segment of safeRelativePath(relativePath, "directory").split("/")) {
    current = join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail("SYMLINK_NOT_ALLOWED", `Unsafe directory: ${relativePath}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
  await inspectPath(root, relativePath, "directory");
}

export async function removePath(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) await rm(path, { recursive: true, force: true });
    else await rm(path, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function pruneEmptyDirectories(paths: string[]): Promise<void> {
  for (const path of paths.sort((a, b) => b.length - a.length)) {
    try {
      await rmdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    }
  }
}

export async function prepareManagedDirectories(rootPath: string): Promise<{
  root: string;
  plugins: string;
  state: string;
  staging: string;
}> {
  const root = await canonicalDirectory(rootPath, true);
  const plugins = await canonicalDirectory(join(root, "plugins"), true);
  const state = await canonicalDirectory(join(root, "state"), true);
  const staging = await canonicalDirectory(join(root, ".staging"), true);
  return { root, plugins, state, staging };
}
