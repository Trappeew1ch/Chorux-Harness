import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_PROJECT_POLICY, sha256, type ProjectPolicy, type Session } from "@chorux/core";
import type { Storage } from "@chorux/storage";

const schema = z.object({
  version: z.literal(1),
  deniedTools: z.array(z.string().trim().min(1).max(120).regex(/^[a-z0-9_*?.:-]+$/i)).max(64),
  modelConnections: z.array(z.string().trim().min(1).max(160)).max(128).nullable(),
  externalTools: z.boolean(),
  workspaceWritesOnly: z.boolean(),
  runTokenLimit: z.number().int().min(1024).max(100_000_000).nullable(),
}).strict();

const repoSchema = schema.partial().required({ version: true });
const policyPath = ".chorux/project-policy.json";
const policyCache = new Map<string, { stamp: string; policy?: ProjectPolicy; error?: string }>();

function repositoryRoot(workspace: string): string {
  let current = workspace;
  for (let depth = 0; depth < 32; depth++) {
    const marker = lstatSync(join(current, ".git"), { throwIfNoEntry: false });
    if (marker?.isDirectory() || marker?.isFile()) return current;
    const parent = dirname(current);
    if (current === parent) break;
    current = parent;
  }
  return workspace;
}

function repositoryPolicy(workspace: string): { path: string; policy?: ProjectPolicy; error?: string } | undefined {
  let path = join(workspace, policyPath);
  try {
    const root = repositoryRoot(workspace);
    path = join(root, policyPath);
    const folder = lstatSync(join(root, ".chorux"), { throwIfNoEntry: false });
    if (!folder?.isDirectory()) return;
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isFile() || entry.size > 32 * 1024) return { path, error: "Use a regular repository policy file up to 32 KiB." };
    const stamp = [entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs].join(":");
    const cached = policyCache.get(path);
    if (cached?.stamp === stamp) return { path, policy: cached.policy, error: cached.error };
    let policy: ProjectPolicy | undefined;
    let error: string | undefined;
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.size > 32 * 1024) throw new Error("Invalid file.");
        const buffer = Buffer.alloc(opened.size + 1);
        let count = 0;
        while (count < buffer.length) {
          const size = readSync(fd, buffer, count, buffer.length - count, null);
          if (!size) break;
          count += size;
        }
        if (count !== opened.size) throw new Error("The policy changed during the read.");
        const value = repoSchema.parse(JSON.parse(buffer.toString("utf8", 0, count)));
        policy = validateProjectPolicy({ ...DEFAULT_PROJECT_POLICY, ...value });
      } finally { closeSync(fd); }
    } catch {
      error = "The repository policy is invalid. Correct the file to allow model and tool access.";
    }
    policyCache.set(path, { stamp, policy, error });
    if (policyCache.size > 96) policyCache.delete(policyCache.keys().next().value!);
    return { path, policy, error };
  } catch {
    return { path, error: "The repository policy could not be read." };
  }
}

export function combineProjectPolicies(local: ProjectPolicy, repository: ProjectPolicy): ProjectPolicy {
  const modelConnections = local.modelConnections === null ? repository.modelConnections
    : repository.modelConnections === null ? local.modelConnections
    : local.modelConnections.filter((id) => repository.modelConnections!.includes(id));
  const runTokenLimit = local.runTokenLimit === null ? repository.runTokenLimit
    : repository.runTokenLimit === null ? local.runTokenLimit : Math.min(local.runTokenLimit, repository.runTokenLimit);
  return {
    version: 1,
    deniedTools: [...new Set([...repository.deniedTools, ...local.deniedTools])],
    modelConnections, runTokenLimit,
    externalTools: local.externalTools && repository.externalTools,
    workspaceWritesOnly: local.workspaceWritesOnly || repository.workspaceWritesOnly,
  };
}

export function projectRoot(storage: Storage, session: Session): string {
  let owner = session;
  const visited = new Set([owner.id]);
  while (owner.meta?.hidden && typeof owner.meta?.parentSessionId === "string" && !visited.has(owner.meta.parentSessionId)) {
    const parent = storage.getSession(owner.meta.parentSessionId);
    if (!parent) break;
    owner = parent;
    visited.add(parent.id);
  }
  try { return realpathSync(owner.cwd); }
  catch { return resolve(owner.cwd); }
}

export function projectPolicyView(storage: Storage, session: Session) {
  const workspace = projectRoot(storage, session);
  const policy = storage.getKV("chorux:project-policy:" + sha256(workspace), DEFAULT_PROJECT_POLICY);
  const repository = repositoryPolicy(workspace);
  const effective = repository?.policy ? combineProjectPolicies(policy, repository.policy)
    : repository?.error ? { ...policy, externalTools: false, workspaceWritesOnly: true, modelConnections: [] } : policy;
  return { policy, workspace, effective, repository };
}

export function readProjectPolicy(storage: Storage, session: Session): ProjectPolicy {
  return projectPolicyView(storage, session).effective;
}

export function validateProjectPolicy(raw: unknown): ProjectPolicy {
  const value = schema.parse(raw);
  return {
    ...value, deniedTools: [...new Set(value.deniedTools)],
    modelConnections: value.modelConnections ? [...new Set(value.modelConnections)] : null,
  };
}

export function writeProjectPolicy(storage: Storage, session: Session, policy: ProjectPolicy): void {
  storage.setKV("chorux:project-policy:" + sha256(projectRoot(storage, session)), policy);
}
