import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SkillPackError } from "./errors";
import { isSha256, requireTarget, sha256, targetKey } from "./validation";
import {
  SKILLPACK_SCHEMA_VERSION,
  type InstallResult,
  type InstalledAsset,
  type InstalledRecord,
  type InstalledState,
  type PlannedFile,
  type SkillPackTarget,
  type UninstallResult,
} from "./types";

type Snapshot = { content: string; sha256: string } | undefined;
type FileStat = { kind: "file"; content: string; sha256: string } | { kind: "other" };

/** Owns only generated stubs/personas and a small JSON state file under root. */
export class InstallationStore {
  private readonly stateFile: string;

  constructor(private readonly root: string) {
    this.root = resolve(root);
    this.stateFile = join(this.root, "skillpacks.json");
  }

  list(): InstalledRecord[] {
    const state = this.readState();
    return Object.keys(state.installations).sort().map((key) => structuredClone(state.installations[key]));
  }

  get(target: SkillPackTarget): InstalledRecord | undefined {
    const exact = requireTarget(target);
    const record = this.readState().installations[targetKey(exact)];
    return record ? structuredClone(record) : undefined;
  }

  install(record: InstalledRecord, files: PlannedFile[], nowIso: string): InstallResult {
    const state = this.readState();
    const previousState = structuredClone(state);
    const stateExisted = lstatIfExists(this.stateFile) !== undefined;
    const key = targetKey(record.target);
    const previous = state.installations[key];
    const nextFiles = new Map<string, PlannedFile>();
    for (const file of files) {
      const path = this.safePath(file.path);
      if (nextFiles.has(path)) throw new SkillPackError("INVALID_MANIFEST", `Duplicate install path ${file.path}`);
      if (file.sha256 !== sha256(file.content) || file.bytes !== Buffer.byteLength(file.content, "utf8")) {
        throw new SkillPackError("INVALID_MANIFEST", `Install file hash mismatch for ${file.path}`);
      }
      nextFiles.set(path, file);
    }

    const newPaths = new Set(nextFiles.keys());
    const otherOwners = (path: string): InstalledRecord[] => Object.values(state.installations)
      .filter((item) => targetKey(item.target) !== key && item.assets.some((asset) => asset.path === path));

    const toWrite: Array<{ absolute: string; file: PlannedFile }> = [];
    for (const [absolute, file] of nextFiles) {
      this.checkParents(absolute);
      const stat = inspect(absolute);
      const oldAsset = previous?.assets.find((asset) => asset.path === file.path);
      const owners = otherOwners(file.path);
      if (stat?.kind === "other") throw new SkillPackError("INSTALL_CONFLICT", `Install path is not a regular file: ${file.path}`);
      if (stat?.kind === "file") {
        if (oldAsset && stat.sha256 !== oldAsset.sha256) {
          throw new SkillPackError("INSTALL_CONFLICT", `Installed file was modified: ${file.path}`);
        }
        if (!oldAsset && !owners.length) {
          throw new SkillPackError("INSTALL_CONFLICT", `Refusing to overwrite an unowned file: ${file.path}`);
        }
        if (owners.length && stat.sha256 !== file.sha256) {
          throw new SkillPackError("INSTALL_CONFLICT", `Another installed item owns a different version of ${file.path}`);
        }
        if (stat.sha256 === file.sha256) continue;
      } else if (owners.length) {
        throw new SkillPackError("INSTALL_CONFLICT", `An installed item owns a missing file: ${file.path}`);
      }
      toWrite.push({ absolute, file });
    }

    const removals: Array<{ absolute: string; asset: InstalledAsset }> = [];
    for (const asset of previous?.assets ?? []) {
      if (newPaths.has(this.safePath(asset.path))) continue;
      if (otherOwners(asset.path).length) continue;
      const absolute = this.safePath(asset.path);
      this.checkParents(absolute);
      const stat = inspect(absolute);
      if (stat?.kind === "other") throw new SkillPackError("INSTALL_CONFLICT", `Cannot remove non-file install path: ${asset.path}`);
      if (stat?.kind === "file" && stat.sha256 !== asset.sha256) {
        throw new SkillPackError("INSTALL_CONFLICT", `Refusing to discard a modified installed file: ${asset.path}`);
      }
      removals.push({ absolute, asset });
    }

    const status: InstallResult["status"] = !previous
      ? "installed"
      : previous.target.version === record.target.version && previous.digest === record.digest
        ? "already-installed"
        : "updated";
    if (status === "already-installed" && !toWrite.length && !removals.length) {
      return { status, record: structuredClone(previous), removedPaths: [] };
    }

    this.ensureRoot();
    const staging = mkdtempSync(join(this.root, ".skillpacks-install-"));
    const snapshots = new Map<string, Snapshot>();
    try {
      toWrite.forEach(({ absolute, file }, index) => {
        const staged = join(staging, String(index));
        writeFileSync(staged, file.content, { encoding: "utf8", mode: 0o644, flag: "wx" });
        snapshots.set(absolute, snapshot(absolute));
      });
      for (const { absolute } of removals) snapshots.set(absolute, snapshot(absolute));
      try {
        toWrite.forEach(({ absolute, file }, index) => {
          this.ensureParents(absolute);
          const current = inspect(absolute);
          if (current?.kind === "file" && current.content === file.content) return;
          renameSync(join(staging, String(index)), absolute);
        });
        for (const { absolute } of removals) {
          rmSync(absolute, { force: true });
          removeEmptyParents(absolute, this.root);
        }
        const nextRecord: InstalledRecord = {
          ...structuredClone(record),
          installedAt: previous?.installedAt ?? nowIso,
          updatedAt: nowIso,
        };
        state.installations[key] = nextRecord;
        this.writeState(state);
        return { status, record: structuredClone(nextRecord), removedPaths: removals.map(({ asset }) => asset.path).sort() };
      } catch (error) {
        rollbackSnapshots(snapshots, this.root);
        try {
          if (stateExisted) this.writeState(previousState);
          else rmSync(this.stateFile, { force: true });
        } catch { /* Preserve the original transaction error. */ }
        throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  uninstall(target: SkillPackTarget): UninstallResult {
    const exact = requireTarget(target);
    const state = this.readState();
    const previousState = structuredClone(state);
    const stateExisted = lstatIfExists(this.stateFile) !== undefined;
    const key = targetKey(exact);
    const previous = state.installations[key];
    if (!previous) return { status: "not-installed", removedPaths: [] };
    const removals = previous.assets.filter((asset) => !Object.values(state.installations)
      .some((item) => targetKey(item.target) !== key && item.assets.some((other) => other.path === asset.path)));
    const snapshots = new Map<string, Snapshot>();
    for (const asset of removals) {
      const absolute = this.safePath(asset.path);
      this.checkParents(absolute);
      if (inspect(absolute)?.kind === "other") throw new SkillPackError("INSTALL_CONFLICT", `Cannot remove non-file install path: ${asset.path}`);
      snapshots.set(absolute, snapshot(absolute));
    }
    try {
      for (const [absolute] of snapshots) {
        rmSync(absolute, { force: true });
        removeEmptyParents(absolute, this.root);
      }
      delete state.installations[key];
      this.writeState(state);
      return { status: "uninstalled", removedPaths: removals.map((asset) => asset.path).sort() };
    } catch (error) {
      rollbackSnapshots(snapshots, this.root);
      try {
        if (stateExisted) this.writeState(previousState);
        else rmSync(this.stateFile, { force: true });
      } catch { /* Preserve the original transaction error. */ }
      throw error;
    }
  }

  private readState(): InstalledState {
    const stat = lstatIfExists(this.stateFile);
    if (!stat) return { schemaVersion: SKILLPACK_SCHEMA_VERSION, installations: {} };
    if (stat.kind !== "file") throw new SkillPackError("INVALID_STATE", "Install state must be a regular file");
    let parsed: unknown;
    try {
      parsed = JSON.parse(stat.content);
    } catch {
      throw new SkillPackError("INVALID_STATE", "Install state contains invalid JSON");
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== SKILLPACK_SCHEMA_VERSION || !isRecord(parsed.installations)) {
      throw new SkillPackError("INVALID_STATE", "Install state has an unsupported schema");
    }
    const installations: Record<string, InstalledRecord> = {};
    for (const key of Object.keys(parsed.installations).sort()) {
      installations[key] = parseRecord(parsed.installations[key], key);
    }
    return { schemaVersion: SKILLPACK_SCHEMA_VERSION, installations };
  }

  private writeState(state: InstalledState): void {
    this.ensureRoot();
    const installations: Record<string, InstalledRecord> = {};
    for (const key of Object.keys(state.installations).sort()) installations[key] = state.installations[key];
    const sorted: InstalledState = { schemaVersion: SKILLPACK_SCHEMA_VERSION, installations };
    const temp = `${this.stateFile}.tmp-${process.pid}`;
    try {
      writeFileSync(temp, `${JSON.stringify(sorted, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temp, this.stateFile);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }

  private safePath(path: string): string {
    if (
      typeof path !== "string"
      || path.length === 0
      || path.includes("\\")
      || path.includes("\0")
      || isAbsolute(path)
      || path.split("/").some((part) => part === "" || part === "." || part === "..")
      || (!path.startsWith("skills/") && !path.startsWith("personas/"))
    ) {
      throw new SkillPackError("INVALID_STATE", `Unsafe install path: ${String(path)}`);
    }
    return resolve(this.root, ...path.split("/"));
  }

  private checkParents(absolute: string): void {
    const rel = relative(this.root, absolute);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new SkillPackError("INVALID_STATE", "Install path escaped its root");
    let current = this.root;
    for (const part of relative(this.root, dirname(absolute)).split("/").filter(Boolean)) {
      current = join(current, part);
      const stat = lstatIfExists(current);
      if (stat && stat.kind !== "directory") throw new SkillPackError("INSTALL_CONFLICT", `Install parent is not a real directory: ${current}`);
    }
  }

  private ensureParents(absolute: string): void {
    this.checkParents(absolute);
    let current = this.root;
    for (const part of relative(this.root, dirname(absolute)).split("/").filter(Boolean)) {
      current = join(current, part);
      if (!lstatIfExists(current)) mkdirSync(current, { mode: 0o700 });
    }
  }

  private ensureRoot(): void {
    if (!lstatIfExists(this.root)) mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const actual = lstatSync(this.root);
    if (actual.isSymbolicLink() || !actual.isDirectory()) throw new SkillPackError("INVALID_STATE", "Install root must be a real directory");
  }
}

function inspect(path: string): FileStat | undefined {
  const stat = lstatIfExists(path);
  if (!stat) return undefined;
  if (stat.kind !== "file") return { kind: "other" };
  return { kind: "file", content: stat.content, sha256: sha256(stat.content) };
}

function snapshot(path: string): Snapshot {
  const stat = inspect(path);
  return stat?.kind === "file" ? { content: stat.content, sha256: stat.sha256 } : undefined;
}

function rollbackSnapshots(snapshots: Map<string, Snapshot>, root: string): void {
  for (const [absolute, previous] of snapshots) {
    try {
      if (!previous) {
        rmSync(absolute, { force: true });
        removeEmptyParents(absolute, root);
      } else {
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, previous.content, "utf8");
      }
    } catch { /* Best effort after a failed transaction. */ }
  }
}

function removeEmptyParents(path: string, root: string): void {
  let current = dirname(path);
  while (current !== root && relative(root, current).split("/").every(Boolean)) {
    try {
      if (readdirSync(current).length) return;
      rmdirSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

function parseRecord(input: unknown, expectedKey: string): InstalledRecord {
  if (!isRecord(input)) throw new SkillPackError("INVALID_STATE", `Invalid install record ${expectedKey}`);
  let target: SkillPackTarget;
  try {
    target = requireTarget(input.target);
  } catch {
    throw new SkillPackError("INVALID_STATE", `Invalid install target ${expectedKey}`);
  }
  if (targetKey(target) !== expectedKey || !isSha256(input.digest)) throw new SkillPackError("INVALID_STATE", `Invalid install identity ${expectedKey}`);
  if (typeof input.name !== "string" || typeof input.description !== "string" || typeof input.publisher !== "string") {
    throw new SkillPackError("INVALID_STATE", `Invalid install metadata ${expectedKey}`);
  }
  if (!isIso(input.installedAt) || !isIso(input.updatedAt) || !Array.isArray(input.assets) || !Array.isArray(input.skills)) {
    throw new SkillPackError("INVALID_STATE", `Invalid install record ${expectedKey}`);
  }
  const assets: InstalledAsset[] = [];
  const seen = new Set<string>();
  for (const asset of input.assets) {
    if (
      !isRecord(asset)
      || typeof asset.path !== "string"
      || seen.has(asset.path)
      || !isSha256(asset.sha256)
      || !Number.isInteger(asset.bytes)
      || (asset.bytes as number) < 1
      || (asset.role !== "skill-stub" && asset.role !== "starter-persona")
    ) {
      throw new SkillPackError("INVALID_STATE", `Invalid install asset ${expectedKey}`);
    }
    seen.add(asset.path);
    assets.push({ path: asset.path, sha256: asset.sha256, bytes: asset.bytes as number, role: asset.role });
  }
  return {
    target,
    digest: input.digest,
    name: input.name,
    description: input.description,
    publisher: input.publisher,
    installedAt: input.installedAt,
    updatedAt: input.updatedAt,
    assets,
    skills: structuredClone(input.skills) as InstalledRecord["skills"],
    ...(isRecord(input.persona) && typeof input.persona.path === "string" && isSha256(input.persona.sha256) && Number.isInteger(input.persona.bytes)
      ? { persona: { path: input.persona.path, sha256: input.persona.sha256, bytes: input.persona.bytes as number } }
      : {}),
  };
}

function lstatIfExists(path: string): { kind: "file"; content: string } | { kind: "directory" } | { kind: "other" } | undefined {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { kind: "other" };
    if (stat.isDirectory()) return { kind: "directory" };
    if (!stat.isFile()) return { kind: "other" };
    return { kind: "file", content: readFileSync(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
