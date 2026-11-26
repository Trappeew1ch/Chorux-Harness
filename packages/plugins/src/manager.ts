import { randomUUID } from "node:crypto";
import { lstat, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { catalogTrustTier, validateCatalogEntry } from "./catalog";
import { fail, PluginError } from "./errors";
import { contentHashForSnapshot, normalizeContentHash, reviewHash as hashReview, sha256 } from "./hash";
import { canonicalDirectory, isWithin, prepareManagedDirectories, pruneEmptyDirectories, readFileLimited, readManagedSnapshot, removePath, writeSnapshot } from "./paths";
import { buildReview } from "./review";
import { materializeSource, normalizePluginSource, sourcePath } from "./source";
import {
  TRUST_RANK,
  type CatalogEntry,
  type InstalledPlugin,
  type PluginLimits,
  type PluginManagerOptions,
  type PluginReview,
  type PluginSource,
  type PrepareOptions,
  type RuntimeContributions,
  type SnapshotFile,
  type TrustTier,
  type UpdateOptions,
  type UpdateResult,
} from "./types";
import { parseSemver, pluginId, resolveLimits } from "./validation";

interface ManagedDirectories {
  root: string;
  plugins: string;
  state: string;
  staging: string;
}

interface Candidate {
  review: PluginReview;
  files: SnapshotFile[];
}

const pluginKey = (id: string): string => `p-${sha256(id).slice(0, 32)}`;
const validTrustTier = (value: unknown): value is TrustTier =>
  value === "unverified" || value === "catalog" || value === "official";

function parseState(value: unknown, id: string, limits: PluginLimits): InstalledPlugin {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("STATE_CORRUPT", "Plugin state must be an object");
  const state = value as Record<string, unknown>;
  const review = state.review as Record<string, unknown> | undefined;
  if (
    state.id !== id ||
    typeof state.version !== "string" ||
    typeof state.publisher !== "string" ||
    !validTrustTier(state.trustTier) ||
    typeof state.enabled !== "boolean" ||
    typeof state.contentHash !== "string" ||
    typeof state.reviewHash !== "string" ||
    typeof state.installedAt !== "number" ||
    typeof state.updatedAt !== "number" ||
    !Number.isFinite(state.installedAt) ||
    !Number.isFinite(state.updatedAt) ||
    typeof state.source !== "object" ||
    state.source === null ||
    Array.isArray(state.source) ||
    typeof review !== "object" ||
    review === null ||
    review.id !== id ||
    review.version !== state.version ||
    review.publisher !== state.publisher ||
    review.trustTier !== state.trustTier ||
    review.contentHash !== state.contentHash ||
    !Array.isArray(review.files)
  ) {
    fail("STATE_CORRUPT", `Invalid state for plugin ${id}`);
  }
  if (!Array.isArray(review.capabilities) || review.capabilities.some((capability) => typeof capability !== "string")) {
    fail("STATE_CORRUPT", `Invalid capabilities for plugin ${id}`);
  }
  let actualReviewHash: string;
  try {
    actualReviewHash = hashReview(review);
  } catch {
    return fail("STATE_CORRUPT", `Invalid review for plugin ${id}`);
  }
  if (actualReviewHash !== state.reviewHash) fail("STATE_CORRUPT", `Review hash mismatch for plugin ${id}`);
  if (review.files.length > limits.maxFiles) fail("STATE_CORRUPT", `State for plugin ${id} exceeds file limits`);
  return state as unknown as InstalledPlugin;
}

/** Compare only capability additions and trust increases, never ordinary content edits. */
export function updateRepromptReasons(previous: PluginReview, next: PluginReview): string[] {
  const reasons: string[] = [];
  const oldCapabilities = new Set(previous.capabilities);
  const added = next.capabilities.filter((capability) => !oldCapabilities.has(capability)).sort();
  if (added.length > 0) reasons.push(`Capabilities added: ${added.join(", ")}`);
  if (TRUST_RANK[next.trustTier] > TRUST_RANK[previous.trustTier]) {
    reasons.push(`Trust tier rose from ${previous.trustTier} to ${next.trustTier}`);
  }
  return reasons;
}

/**
 * Tier-one plugin manager. The only subprocess it can start is git; plugin
 * bytes are parsed as data and are never imported, evaluated, or run.
 */
export class PluginManager {
  private readonly limits: PluginLimits;
  private managedRoot: string;
  private mutation: Promise<void> = Promise.resolve();

  private constructor(private readonly options: PluginManagerOptions) {
    if (typeof options.managedRoot !== "string" || options.managedRoot.length === 0) fail("UNSAFE_PATH", "managedRoot is required");
    if (!parseSemver(options.choruxVersion)) fail("INVALID_MANIFEST", "choruxVersion must be semantic versioning");
    this.managedRoot = resolve(options.managedRoot);
    this.limits = resolveLimits({ ...options.limits, ...(options.gitTimeoutMs === undefined ? {} : { gitTimeoutMs: options.gitTimeoutMs }) });
  }

  static async create(options: PluginManagerOptions): Promise<PluginManager> {
    const manager = new PluginManager(options);
    await manager.directories();
    return manager;
  }

  private async directories(): Promise<ManagedDirectories> {
    const directories = await prepareManagedDirectories(this.managedRoot);
    this.managedRoot = directories.root;
    return directories;
  }

  private async existingDirectories(): Promise<ManagedDirectories | null> {
    try {
      await lstat(this.managedRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return this.directories();
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.mutation;
    this.mutation = new Promise<void>((done) => { release = done; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  private statePath(directories: ManagedDirectories, id: string): string {
    return join(directories.state, `${pluginKey(id)}.json`);
  }

  private pluginPath(directories: ManagedDirectories, id: string): string {
    return join(directories.plugins, pluginKey(id));
  }

  private async readState(directories: ManagedDirectories, id: string): Promise<InstalledPlugin | null> {
    const path = this.statePath(directories, id);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) fail("STATE_CORRUPT", `State for ${id} is a symlink`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const max = this.limits.totalBytes * 4 + 1024 * 1024;
    const bytes = await readFileLimited(directories.state, `${pluginKey(id)}.json`, max, "plugin state");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      fail("STATE_CORRUPT", `State for ${id} is not valid JSON`);
    }
    return parseState(value, id, this.limits);
  }

  private async writeState(directories: ManagedDirectories, state: InstalledPlugin): Promise<void> {
    const target = this.statePath(directories, state.id);
    const temporary = join(directories.state, `.${pluginKey(state.id)}-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(state, null, 2), { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await removePath(temporary);
      throw error;
    }
  }

  private async requireState(directories: ManagedDirectories, id: string): Promise<InstalledPlugin> {
    const state = await this.readState(directories, id);
    if (!state) fail("PLUGIN_NOT_FOUND", `Plugin ${id} is not installed`);
    return state;
  }

  private async verifyManaged(directories: ManagedDirectories, state: InstalledPlugin): Promise<void> {
    const root = await canonicalDirectory(this.pluginPath(directories, state.id));
    const files = await readManagedSnapshot(root, this.limits);
    const expected = new Map(state.review.files.map((file) => [file.path, file.sha256]));
    if (files.length !== expected.size || files.some((file) => expected.get(file.path) !== sha256(file.bytes))) {
      fail("CONTENT_CHANGED", `Managed bytes for ${state.id} no longer match the approved review`);
    }
    if (contentHashForSnapshot(files) !== state.contentHash) {
      fail("CONTENT_CHANGED", `Managed content hash for ${state.id} no longer matches the approved review`);
    }
  }

  private async assertExpectedReview(state: InstalledPlugin, expected?: string): Promise<void> {
    if (expected !== undefined && expected !== state.reviewHash) {
      fail("REVIEW_CHANGED", `Expected review ${expected}, current review is ${state.reviewHash}`);
    }
  }

  private async candidate(
    input: string | PluginSource,
    directories: ManagedDirectories,
    options: PrepareOptions,
  ): Promise<Candidate> {
    const limits = resolveLimits({ ...this.limits, ...options.limits });
    const entry = options.catalogEntry ? validateCatalogEntry(options.catalogEntry) : undefined;
    let source = normalizePluginSource(input);
    let expectedHash = options.expectedContentHash === undefined ? undefined : normalizeContentHash(options.expectedContentHash);
    if (entry) {
      if (source.kind !== "git" || source.url !== entry.source.url) {
        fail("INVALID_CATALOG", "Source URL does not match the pinned catalog entry");
      }
      if (source.ref && source.ref !== entry.source.commit) fail("INVALID_CATALOG", "Source ref does not match the pinned catalog commit");
      if (expectedHash && expectedHash !== entry.contentHash) fail("INVALID_CATALOG", "Expected hash does not match the catalog entry");
      expectedHash = entry.contentHash;
      source = { kind: "git", url: entry.source.url, ref: entry.source.commit };
    }
    const localPath = sourcePath(source);
    if (localPath) {
      const canonicalSource = await canonicalDirectory(localPath);
      if (isWithin(directories.root, canonicalSource)) fail("UNSAFE_PATH", "Plugin source must not be inside the managed directory");
    }

    const materialized = await materializeSource(source, directories.staging, limits);
    try {
      const built = await buildReview(
        materialized.root,
        materialized.source as PluginReview["source"],
        materialized.repoPublisher,
        entry ? options.catalogTrust ?? catalogTrustTier(entry) : "unverified",
        this.options.choruxVersion,
        limits,
      );
      if (entry && (built.review.id !== entry.id || built.review.version !== entry.version)) {
        fail("INVALID_CATALOG", `Catalog expected ${entry.id}@${entry.version}, got ${built.review.id}@${built.review.version}`);
      }
      if (expectedHash && built.review.contentHash !== expectedHash) {
        fail("CATALOG_HASH_MISMATCH", `Expected ${expectedHash}, got ${built.review.contentHash}`);
      }
      return built;
    } finally {
      await materialized.cleanup();
    }
  }

  /** Inspect exact contributions without changing installed or enabled state. */
  async prepare(source: string | PluginSource, options: PrepareOptions = {}): Promise<PluginReview> {
    return this.exclusive(async () => (await this.candidate(source, await this.directories(), options)).review);
  }

  async prepareCatalogEntry(entry: unknown): Promise<PluginReview> {
    const validated = validateCatalogEntry(entry);
    return this.prepare({ kind: "git", url: validated.source.url, ref: validated.source.commit }, { catalogEntry: validated });
  }

  /** Install disabled by default. Activation requires the content hash shown during review. */
  async install(source: string | PluginSource, options: PrepareOptions & { activate?: boolean } = {}): Promise<InstalledPlugin> {
    return this.exclusive(async () => {
      if (options.activate && !options.expectedContentHash) fail("REVIEW_CHANGED", "Review plugin content before activation");
      const directories = await this.directories();
      const candidate = await this.candidate(source, directories, options);
      if (options.expectedReviewHash !== undefined && options.expectedReviewHash !== hashReview(candidate.review)) {
        fail("REVIEW_CHANGED", "Plugin review changed. Review the current permissions before installing.");
      }
      const id = candidate.review.id;
      if (await this.readState(directories, id)) fail("PLUGIN_EXISTS", `Plugin ${id} is already installed`);
      const target = this.pluginPath(directories, id);
      try {
        await lstat(target);
        fail("PLUGIN_EXISTS", `Managed directory for ${id} already exists`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const staging = join(directories.staging, `install-${pluginKey(id)}-${randomUUID()}`);
      try {
        await writeSnapshot(staging, candidate.files);
        await rename(staging, target);
        const now = Date.now();
        const state: InstalledPlugin = {
          id,
          version: candidate.review.version,
          publisher: candidate.review.publisher,
          trustTier: candidate.review.trustTier,
          enabled: options.activate === true,
          source: candidate.review.source,
          contentHash: candidate.review.contentHash,
          reviewHash: hashReview(candidate.review),
          review: candidate.review,
          installedAt: now,
          updatedAt: now,
        };
        await this.writeState(directories, state);
        return state;
      } catch (error) {
        await removePath(target);
        throw error;
      } finally {
        await removePath(staging);
      }
    });
  }

  async installCatalogEntry(entry: unknown, options: Pick<PrepareOptions, "expectedContentHash"> & { activate?: boolean } = {}): Promise<InstalledPlugin> {
    const validated = validateCatalogEntry(entry);
    return this.install({ kind: "git", url: validated.source.url, ref: validated.source.commit }, { ...options, catalogEntry: validated });
  }

  async enable(id: string, expectedReviewHash?: string): Promise<InstalledPlugin> {
    const normalized = pluginId(id);
    return this.exclusive(async () => {
      const directories = await this.directories();
      const state = await this.requireState(directories, normalized);
      await this.assertExpectedReview(state, expectedReviewHash);
      await this.verifyManaged(directories, state);
      const enabled = { ...state, enabled: true, updatedAt: Date.now() };
      await this.writeState(directories, enabled);
      return enabled;
    });
  }

  async disable(id: string): Promise<InstalledPlugin> {
    const normalized = pluginId(id);
    return this.exclusive(async () => {
      const directories = await this.directories();
      const state = await this.requireState(directories, normalized);
      await this.verifyManaged(directories, state);
      const disabled = { ...state, enabled: false, updatedAt: Date.now() };
      await this.writeState(directories, disabled);
      return disabled;
    });
  }

  private async replace(directories: ManagedDirectories, previous: InstalledPlugin, candidate: Candidate): Promise<InstalledPlugin> {
    const target = this.pluginPath(directories, previous.id);
    const staging = join(directories.staging, `install-${pluginKey(previous.id)}-${randomUUID()}`);
    const backup = join(directories.staging, `backup-${pluginKey(previous.id)}-${randomUUID()}`);
    try {
      await writeSnapshot(staging, candidate.files);
    } catch (error) {
      await removePath(staging);
      throw error;
    }
    await rename(target, backup);
    let saved = false;
    try {
      await rename(staging, target);
      const now = Date.now();
      const next: InstalledPlugin = {
        ...previous,
        version: candidate.review.version,
        source: candidate.review.source,
        trustTier: candidate.review.trustTier,
        contentHash: candidate.review.contentHash,
        reviewHash: hashReview(candidate.review),
        review: candidate.review,
        updatedAt: now,
      };
      await this.writeState(directories, next);
      saved = true;
      return next;
    } catch (error) {
      await removePath(target);
      await rename(backup, target);
      throw error;
    } finally {
      await removePath(staging);
      if (saved) await removePath(backup);
    }
  }

  /**
   * Silent for content-only updates. Capability additions or trust increases
   * return an unapplied review until approve + the returned review hash are sent.
   */
  async update(id: string, source: string | PluginSource, options: UpdateOptions = {}): Promise<UpdateResult> {
    const normalized = pluginId(id);
    return this.exclusive(async () => {
      const directories = await this.directories();
      const previous = await this.requireState(directories, normalized);
      await this.verifyManaged(directories, previous);
      const candidate = await this.candidate(source, directories, options);
      if (candidate.review.id !== normalized) fail("PLUGIN_NOT_FOUND", `Update is for ${candidate.review.id}, not ${normalized}`);
      const nextHash = hashReview(candidate.review);
      const changed = nextHash !== previous.reviewHash;
      if (!changed) return { plugin: previous, review: candidate.review, reprompt: false, reasons: [], applied: false, changed: false };
      const reasons = updateRepromptReasons(previous.review, candidate.review);
      if (options.reviewVersionChange && previous.version !== candidate.review.version) {
        reasons.unshift(`Version changes from ${previous.version} to ${candidate.review.version}.`);
      }
      const reprompt = reasons.length > 0;
      if (options.expectedReviewHash !== undefined && options.expectedReviewHash !== nextHash) {
        fail("REVIEW_CHANGED", `Expected update review ${options.expectedReviewHash}, got ${nextHash}`);
      }
      if (reprompt && (!options.approve || options.expectedReviewHash === undefined)) {
        return { plugin: previous, review: candidate.review, reprompt, reasons, applied: false, changed: true };
      }
      const plugin = await this.replace(directories, previous, candidate);
      return { plugin, review: candidate.review, reprompt, reasons, applied: true, changed: true };
    });
  }

  /** Remove payload, state, and any interrupted install/backup for this id. */
  async uninstall(id: string): Promise<void> {
    const normalized = pluginId(id);
    return this.exclusive(async () => {
      const directories = await this.directories();
      await removePath(this.pluginPath(directories, normalized));
      await removePath(this.statePath(directories, normalized));
      const key = pluginKey(normalized);
      const stateEntries = await readdir(directories.state, { withFileTypes: true });
      for (const entry of stateEntries) {
        if (entry.name.startsWith(`.${key}-`) && entry.name.endsWith(".tmp")) {
          await removePath(join(directories.state, entry.name));
        }
      }
      const entries = await readdir(directories.staging, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(`install-${key}-`) || entry.name.startsWith(`backup-${key}-`)) {
          await removePath(join(directories.staging, entry.name));
        }
      }
      await pruneEmptyDirectories([directories.state, directories.plugins, directories.staging, directories.root]);
    });
  }

  async list(): Promise<InstalledPlugin[]> {
    const directories = await this.existingDirectories();
    if (!directories) return [];
    const entries = await readdir(directories.state, { withFileTypes: true });
    const states: InstalledPlugin[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^p-[0-9a-f]{32}\.json$/.test(entry.name)) continue;
      const bytes = await readFileLimited(directories.state, entry.name, this.limits.totalBytes * 4 + 1024 * 1024, "plugin state");
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        fail("STATE_CORRUPT", `Invalid state file ${entry.name}`);
      }
      const state = value as Record<string, unknown>;
      if (typeof state.id !== "string" || pluginKey(state.id) !== entry.name.slice(0, -5)) {
        fail("STATE_CORRUPT", `State file ${entry.name} does not match its plugin id`);
      }
      states.push(parseState(state, state.id, this.limits));
    }
    return states.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async get(id: string): Promise<InstalledPlugin | null> {
    const directories = await this.existingDirectories();
    if (!directories) return null;
    return this.readState(directories, pluginId(id));
  }

  /** Verified, enabled data for the theme renderer, command palette and skill loader. */
  async contributions(): Promise<RuntimeContributions> {
    const states = await this.list();
    if (states.length === 0) return { themes: [], commands: [], skills: [] };
    const directories = await this.directories();
    const result: RuntimeContributions = { themes: [], commands: [], skills: [] };
    for (const state of states) {
      if (!state.enabled) continue;
      await this.verifyManaged(directories, state);
      const review = state.review;
      if (review.contributions.theme) {
        result.themes.push({ pluginId: state.id, variables: { ...review.contributions.theme.tokens } });
      }
      for (const command of review.contributions.commands) {
        const { promptSource: _promptSource, ...runtimeCommand } = command;
        result.commands.push({ pluginId: state.id, ...runtimeCommand });
      }
      for (const skill of review.contributions.skills) {
        result.skills.push({ pluginId: state.id, path: skill.path, content: skill.content });
      }
    }
    return result;
  }
}

export async function createPluginManager(options: PluginManagerOptions): Promise<PluginManager> {
  return PluginManager.create(options);
}
