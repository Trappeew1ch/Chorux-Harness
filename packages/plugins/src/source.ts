import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fail, PluginError } from "./errors";
import { canonicalDirectory, isWithin, removePath } from "./paths";
import type { GitPluginSource, PluginLimits, PluginSource } from "./types";

const execFileAsync = promisify(execFile);
const OWNER_RE = /^[a-z0-9][a-z0-9._-]*$/;
const REPO_RE = /^[A-Za-z0-9._-]+$/;

export interface GitUrlInfo {
  url: string;
  owner: string | null;
  repo: string | null;
  localPath?: string;
}

function cleanGitUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    fail("INVALID_SOURCE", "Git URL must be a non-empty string of at most 2048 characters");
  }
  if (/[\0-\x20\x7f]/.test(value) || value.startsWith("-")) fail("INVALID_SOURCE", "Git URL contains unsafe characters");
  return value;
}

function repositoryPath(pathname: string): { owner: string; repo: string; path: string } {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length !== 2) fail("INVALID_SOURCE", "Git URL must identify exactly owner/repository");
  const decoded = segments.map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return fail("INVALID_SOURCE", "Git URL contains invalid encoding");
    }
  });
  const [rawOwner, rawRepo] = decoded;
  const owner = rawOwner.toLowerCase();
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") {
    fail("INVALID_SOURCE", "Git URL has an invalid owner or repository name");
  }
  return { owner, repo, path: `${rawOwner}/${rawRepo.endsWith(".git") ? rawRepo : `${rawRepo}.git`}` };
}

export function parseGitUrl(value: unknown): GitUrlInfo {
  const raw = cleanGitUrl(value);
  if (raw.startsWith("git+https://")) return parseGitUrl(`https://${raw.slice("git+https://".length)}`);
  if (raw.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return fail("INVALID_SOURCE", "Invalid HTTPS git URL");
    }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
      fail("INVALID_SOURCE", "Only credential-free HTTPS git URLs without query strings or fragments are allowed");
    }
    const repository = repositoryPath(url.pathname);
    url.pathname = `/${repository.path}`;
    url.hash = "";
    url.search = "";
    return { url: url.toString(), owner: repository.owner, repo: repository.repo };
  }
  if (raw.startsWith("ssh://")) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return fail("INVALID_SOURCE", "Invalid SSH git URL");
    }
    if (url.protocol !== "ssh:" || !url.hostname || url.password || url.search || url.hash) {
      fail("INVALID_SOURCE", "Invalid SSH git URL");
    }
    const repository = repositoryPath(url.pathname);
    url.username = url.username || "git";
    url.pathname = `/${repository.path}`;
    url.port = url.port;
    return { url: url.toString(), owner: repository.owner, repo: repository.repo };
  }
  if (raw.startsWith("file://")) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return fail("INVALID_SOURCE", "Invalid file git URL");
    }
    if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost") || url.search || url.hash) {
      fail("INVALID_SOURCE", "Only local file git URLs are allowed");
    }
    const localPath = fileURLToPath(url);
    return { url: pathToFileURL(localPath).toString(), owner: null, repo: null, localPath };
  }
  const scp = /^(?:([^@\s/:]+)@)?(\[[^\]]+\]|[A-Za-z0-9.-]+):(.+)$/.exec(raw);
  if (scp && (scp[1] || scp[2].includes("."))) {
    const repository = repositoryPath(scp[3]);
    return {
      url: `ssh://${scp[1] ?? "git"}@${scp[2]}/${repository.path}`,
      owner: repository.owner,
      repo: repository.repo,
    };
  }
  fail("INVALID_SOURCE", "Expected a local folder path, HTTPS/SSH git URL, or local file git URL");
}

export function deriveGitPublisher(url: string): string | null {
  return parseGitUrl(url).owner;
}

export function normalizePluginSource(input: string | PluginSource): PluginSource {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (/^(?:git\+https|https|ssh|file):\/\//.test(trimmed) || /^(?:[^@\s/:]+@)?[A-Za-z0-9.-]+\.[A-Za-z]{2,}:/.test(trimmed)) {
      return { kind: "git", url: parseGitUrl(trimmed).url };
    }
    if (trimmed.length === 0) fail("INVALID_SOURCE", "Source must not be empty");
    return { kind: "local", path: trimmed };
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) fail("INVALID_SOURCE", "Invalid plugin source");
  const object = input as unknown as Record<string, unknown>;
  if (object.kind === "local") {
    if (Object.keys(object).some((key) => key !== "kind" && key !== "path")) fail("INVALID_SOURCE", "Unsupported local source field");
    if (typeof object.path !== "string" || object.path.length === 0 || object.path.length > 4096) fail("INVALID_SOURCE", "Local source path is invalid");
    return { kind: "local", path: object.path };
  }
  if (object.kind === "git") {
    if (Object.keys(object).some((key) => key !== "kind" && key !== "url" && key !== "ref")) fail("INVALID_SOURCE", "Unsupported git source field");
    const info = parseGitUrl(object.url);
    let ref: string | undefined;
    if (object.ref !== undefined) {
      if (typeof object.ref !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(object.ref)) {
        fail("INVALID_SOURCE", "Git ref must be a full commit SHA; branches and tags are not accepted");
      }
      ref = object.ref.toLowerCase();
    }
    return { kind: "git", url: info.url, ...(ref ? { ref } : {}) };
  }
  fail("INVALID_SOURCE", "Source kind must be local or git");
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
    LC_ALL: "C",
  };
  for (const key of Object.keys(env)) {
    if (
      /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key) ||
      /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|SSH_ASKPASS)$/.test(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

async function git(
  args: string[],
  limits: PluginLimits,
  options: { cwd?: string; allowFile?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  const protocol = options.allowFile ? ["-c", "protocol.file.allow=always"] : [];
  try {
    const result = await execFileAsync(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...protocol, ...args],
      {
        cwd: options.cwd,
        signal: options.signal,
        env: gitEnvironment(),
        timeout: limits.gitTimeoutMs,
        maxBuffer: limits.gitOutputBytes,
        encoding: "utf8",
        shell: false,
        windowsHide: true,
      },
    );
    return result.stdout;
  } catch (error) {
    if (error instanceof PluginError) throw error;
    const stderr = typeof (error as { stderr?: unknown }).stderr === "string"
      ? (error as { stderr: string }).stderr.slice(0, 1000)
      : "git command failed";
    fail("GIT_FAILED", `git ${args[0]} failed: ${stderr.trim()}`);
  }
}

async function fileRepositoryOwner(localPath: string, limits: PluginLimits): Promise<string | null> {
  const root = await canonicalDirectory(localPath);
  try {
    const origin = (await git(["config", "--get", "remote.origin.url"], limits, { cwd: root })).trim();
    return origin ? deriveGitPublisher(origin) : null;
  } catch (error) {
    if (error instanceof PluginError && error.code === "GIT_FAILED") return null;
    throw error;
  }
}

export interface MaterializedSource {
  root: string;
  source: PluginSource | (GitPluginSource & { commit: string });
  repoPublisher: string | null;
  cleanup: () => Promise<void>;
}

/** Clone with hooks, submodules, smudge filters and interactive prompts disabled. */
export async function materializeSource(
  input: string | PluginSource,
  stagingRoot: string,
  limits: PluginLimits,
  signal?: AbortSignal,
): Promise<MaterializedSource> {
  const source = normalizePluginSource(input);
  if (source.kind === "local") {
    const root = await canonicalDirectory(source.path);
    return {
      root,
      source: { kind: "local", path: root },
      repoPublisher: await fileRepositoryOwner(root, limits),
      cleanup: async () => {},
    };
  }

  const info = parseGitUrl(source.url);
  const repoPublisher = info.localPath ? await fileRepositoryOwner(info.localPath, limits) : info.owner;
  const destination = join(stagingRoot, `pending-${randomUUID()}`);
  await mkdir(destination, { mode: 0o700 });
  const cleanup = async () => removePath(destination);
  try {
    await git(
      ["clone", "--depth", "1", "--no-checkout", "--no-tags", "--no-recurse-submodules", "--", info.url, destination],
      limits,
      { allowFile: Boolean(info.localPath), signal },
    );
    if (source.ref) {
      await git(["fetch", "--depth", "1", "--no-tags", "--no-recurse-submodules", "origin", source.ref], limits, { cwd: destination, allowFile: Boolean(info.localPath), signal });
    }
    await git(["checkout", "--detach", source.ref ?? "HEAD"], limits, { cwd: destination, signal });
    const output = await git(["rev-parse", "HEAD"], limits, { cwd: destination, signal });
    const commit = output.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) fail("GIT_FAILED", "git returned an invalid commit SHA");
    if (source.ref && commit !== source.ref) fail("CATALOG_COMMIT_MISMATCH", `Expected commit ${source.ref}, got ${commit}`);
    return {
      root: destination,
      source: { kind: "git", url: info.url, ...(source.ref ? { ref: source.ref } : {}), commit },
      repoPublisher,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function sourcePath(source: PluginSource): string | null {
  if (source.kind === "local") return source.path;
  return parseGitUrl(source.url).localPath ?? null;
}

export function isSourceInside(root: string, source: PluginSource): boolean {
  const path = sourcePath(source);
  return path ? isWithin(root, path) : false;
}
