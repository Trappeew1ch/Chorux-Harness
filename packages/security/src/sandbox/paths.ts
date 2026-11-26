import { realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import type { SandboxPathDependencies, SandboxPolicy } from "./types";

export class SandboxPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxPolicyError";
  }
}

export const DEFAULT_SANDBOX_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "USER",
  "LOGNAME",
]);

export interface NormalizedSandboxPolicy {
  projectRoot: string;
  tempDirs: readonly string[];
  readOnlyPaths: readonly string[];
  allowNetwork: boolean;
  envAllowList: readonly string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function normalizeDirectory(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0 || !posix.isAbsolute(value)) {
    throw new SandboxPolicyError(`${label} must be an absolute path.`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SandboxPolicyError(`${label} must not contain control characters.`);
  }
  const normalized = posix.resolve(value);
  if (normalized === "/") {
    throw new SandboxPolicyError(`${label} must not be the filesystem root.`);
  }
  return normalized;
}

/** Component-aware containment check; "/work/a" does not contain "/work/ab". */
export function isPathWithin(root: string, candidate: string): boolean {
  const relative = posix.relative(posix.resolve(root), posix.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${posix.sep}`) && !posix.isAbsolute(relative));
}

export function normalizeSandboxPolicy(policy: SandboxPolicy): NormalizedSandboxPolicy {
  const projectRoot = normalizeDirectory(policy.projectRoot, "Project root");
  const tempDirs = unique((policy.tempDirs ?? []).map((path) => normalizeDirectory(path, "Temp directory")));
  for (const temp of tempDirs) {
    // A temp ancestor would silently grant writes over the whole project and more.
    if (isPathWithin(temp, projectRoot)) {
      throw new SandboxPolicyError("A temp directory must not be an ancestor of the project root.");
    }
  }
  const readOnlyPaths = unique((policy.readOnlyPaths ?? []).map((path) => normalizeDirectory(path, "Read-only path")));
  const envAllowList = unique(policy.envAllowList ?? DEFAULT_SANDBOX_ENV_ALLOWLIST);
  for (const name of envAllowList) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
      throw new SandboxPolicyError(`Invalid environment variable name: ${name}`);
    }
  }
  return { projectRoot, tempDirs, readOnlyPaths, allowNetwork: policy.allowNetwork === true, envAllowList };
}

/** Resolve symlinks before generating a profile, then re-check all boundaries. */
export function canonicalizeSandboxPolicy(policy: SandboxPolicy, dependencies: SandboxPathDependencies = {}): NormalizedSandboxPolicy {
  const realpath = dependencies.realpath ?? realpathSync.native;
  const isDirectory = dependencies.isDirectory ?? ((path: string) => statSync(path).isDirectory());
  const canonical = (path: string, label: string): string => {
    let resolved: string;
    try {
      resolved = realpath(path);
    } catch {
      throw new SandboxPolicyError(`${label} does not exist or cannot be resolved.`);
    }
    if (!isDirectory(resolved)) throw new SandboxPolicyError(`${label} must be a directory.`);
    return resolved;
  };

  return normalizeSandboxPolicy({
    ...policy,
    projectRoot: canonical(policy.projectRoot, "Project root"),
    tempDirs: (policy.tempDirs ?? []).map((path) => canonical(path, "Temp directory")),
    readOnlyPaths: (policy.readOnlyPaths ?? []).map((path) => canonical(path, "Read-only path")),
  });
}

export function buildSandboxEnvironment(policy: SandboxPolicy): Record<string, string> {
  const normalized = normalizeSandboxPolicy(policy);
  const source = policy.env ?? {};
  const env: Record<string, string> = {};
  for (const name of normalized.envAllowList) {
    if (!Object.prototype.hasOwnProperty.call(source, name)) continue;
    const value = source[name];
    if (value === undefined) continue;
    if (value.includes("\u0000")) throw new SandboxPolicyError(`Environment value for ${name} contains NUL.`);
    env[name] = value;
  }
  return env;
}

export function commandArgv(command: string | readonly string[]): string[] {
  if (typeof command === "string") {
    if (command.includes("\u0000")) throw new SandboxPolicyError("Command must not contain NUL.");
    return ["/bin/bash", "--noprofile", "--norc", "-c", command];
  }
  if (!Array.isArray(command) || command.length === 0) {
    throw new SandboxPolicyError("Command argv must be a non-empty array.");
  }
  return command.map((argument) => {
    if (typeof argument !== "string" || argument.includes("\u0000")) {
      throw new SandboxPolicyError("Command arguments must be NUL-free strings.");
    }
    return argument;
  });
}
