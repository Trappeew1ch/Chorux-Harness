import { join } from "node:path";
import { MemoryCatalog } from "./catalog";
import { SkillPackError } from "./errors";
import { BuiltinGuideResolver } from "./guides";
import { InstallationStore } from "./installation";
import { reviewRelease } from "./review";
import { DEFAULT_SHARE_TTL_MS, ShareTokenStore } from "./share-store";
import {
  assertReviewMatches,
  isSha256,
  packSkills,
  requireCatalogEntry,
  requireTarget,
  sameTarget,
  validateRelease,
} from "./validation";
import type {
  CatalogEntry,
  GuideReferenceVersion,
  GuideResolution,
  InstallRequest,
  InstallResult,
  InstallSharedRequest,
  InstalledRecord,
  ReleaseInput,
  ReviewSummary,
  ShareLink,
  ShareReview,
  SkillPackManifest,
  SkillPackServiceOptions,
  SkillPackTarget,
  UninstallResult,
  ValidatedRelease,
} from "./types";

export class SkillPackService {
  private readonly installations: InstallationStore;
  private readonly shares: ShareTokenStore;
  private readonly guides: BuiltinGuideResolver;
  private readonly now: () => number;
  private readonly baseUrl: string;

  constructor(private readonly options: SkillPackServiceOptions) {
    if (!options || typeof options.root !== "string" || !options.root.trim()) throw new SkillPackError("INVALID_STATE", "Skill-pack root is required");
    if (!options.catalog) throw new SkillPackError("INVALID_CATALOG", "A catalog provider is required");
    this.installations = new InstallationStore(options.root);
    this.now = options.now ?? Date.now;
    this.baseUrl = (options.baseUrl ?? "chorux://skillpacks/shared").replace(/\/+$/, "");
    if (options.guideResolver instanceof BuiltinGuideResolver) {
      this.guides = options.guideResolver;
    } else if (options.guideResolver) {
      this.guides = new BuiltinGuideResolver(async (reference) => {
        const resolution = await options.guideResolver!.resolve(reference);
        return resolution.ok ? { topic: resolution.topic, version: resolution.version, title: resolution.title, content: resolution.content } : undefined;
      });
    } else {
      this.guides = new BuiltinGuideResolver([]);
    }
    this.shares = options.shareStore ?? new ShareTokenStore(
      join(options.root, "shares"),
      this.now,
      options.generateToken,
    );
  }

  /** Public listing contains approved releases only. */
  async list(): Promise<CatalogEntry[]> {
    if (typeof this.options.catalog === "function") {
      throw new SkillPackError("INVALID_CATALOG", "A function catalog supports exact lookup only; use a CatalogAdapter to list");
    }
    const entries = await this.options.catalog.list();
    const seen = new Map<string, CatalogEntry>();
    for (const raw of entries) {
      const entry = requireCatalogEntry(raw);
      if (entry.review.status !== "approved") continue;
      const key = `${entry.target.kind}:${entry.target.id}:${entry.target.version}`;
      const previous = seen.get(key);
      if (previous && previous.digest !== entry.digest) throw new SkillPackError("INVALID_CATALOG", `Conflicting catalog digests for ${key}`);
      seen.set(key, structuredClone(entry));
    }
    return [...seen.values()].sort((a, b) => a.target.kind.localeCompare(b.target.kind)
      || a.target.id.localeCompare(b.target.id)
      || a.target.version.localeCompare(b.target.version));
  }

  async preview(target: SkillPackTarget): Promise<ReviewSummary> {
    return structuredClone((await this.reviewTarget(target)).summary);
  }

  async install(request: InstallRequest): Promise<InstallResult> {
    this.requireOptIn(request);
    const { summary, manifest } = await this.reviewTarget(request.target);
    return this.commitInstall(summary, manifest, request.reviewDigest);
  }

  uninstall(target: SkillPackTarget): UninstallResult {
    return this.installations.uninstall(requireTarget(target));
  }

  listInstalled(): InstalledRecord[] {
    return this.installations.list();
  }

  getInstalled(target: SkillPackTarget): InstalledRecord | undefined {
    return this.installations.get(target);
  }

  async share(request: { target: SkillPackTarget; ttlMs?: number }): Promise<ShareLink> {
    const target = requireTarget(request.target);
    const { summary } = await this.reviewTarget(target);
    if (!summary.installable) throw new SkillPackError("NOT_REVIEWED", "Only approved releases can be shared", summary.blockers);
    const ttlMs = request.ttlMs ?? this.options.defaultShareTtlMs ?? DEFAULT_SHARE_TTL_MS;
    const { token, record } = this.shares.create(target, summary.digest, ttlMs, this.now());
    return {
      token,
      url: `${this.baseUrl}/${token}`,
      target: { ...target },
      digest: summary.digest,
      expiresAt: record.expiresAt,
    };
  }

  async reviewShare(token: string): Promise<ShareReview> {
    const shared = this.shares.resolve(this.requireToken(token), this.now());
    const { summary } = await this.reviewTarget(shared.target);
    if (summary.digest !== shared.digest) throw new SkillPackError("DIGEST_MISMATCH", "Shared release no longer matches the pinned version");
    return { target: { ...shared.target }, digest: shared.digest, expiresAt: shared.expiresAt, review: structuredClone(summary) };
  }

  async installShared(request: InstallSharedRequest): Promise<InstallResult> {
    this.requireOptIn(request);
    const shared = this.shares.resolve(this.requireToken(request.token), this.now());
    const { summary, manifest } = await this.reviewTarget(shared.target);
    if (summary.digest !== shared.digest) throw new SkillPackError("DIGEST_MISMATCH", "Shared release no longer matches the pinned version");
    return this.commitInstall(summary, manifest, request.reviewDigest);
  }

  revokeShare(token: string): boolean {
    return this.shares.revoke(this.requireToken(token), this.now());
  }

  pruneShares(): number {
    return this.shares.prune(this.now());
  }

  resolveGuide(reference: GuideReferenceVersion): Promise<GuideResolution> {
    return this.guides.resolve(reference);
  }

  resolveGuideCommand(command: string): ReturnType<BuiltinGuideResolver["resolveCommand"]> {
    return this.guides.resolveCommand(command);
  }

  private async reviewTarget(target: SkillPackTarget): Promise<{ summary: ReviewSummary; manifest: SkillPackManifest; release: ValidatedRelease }> {
    const exact = requireTarget(target);
    const entry = await this.getEntry(exact);
    const raw = await this.loadRelease(entry);
    if (!raw) throw new SkillPackError("NOT_FOUND", `Release not found: ${exact.kind}/${exact.id}@${exact.version}`);
    const parsed = validateRelease(raw, entry.digest);
    if (!parsed.ok) {
      const details = parsed.issues.map((issue) => `${issue.path}: ${issue.message}`);
      const code = parsed.issues.some((issue) => issue.path.endsWith("digest")) ? "DIGEST_MISMATCH" : "INVALID_MANIFEST";
      throw new SkillPackError(code, `Invalid release: ${exact.kind}/${exact.id}@${exact.version}`, details);
    }
    const manifest = parsed.value.manifest;
    if (!sameTarget({ kind: manifest.kind, id: manifest.id, version: manifest.version }, exact)) {
      throw new SkillPackError("INVALID_MANIFEST", "Release manifest does not match the requested target");
    }
    if (entry.name !== manifest.name || entry.description !== manifest.description || entry.publisher !== manifest.publisher) {
      throw new SkillPackError("INVALID_CATALOG", "Catalog metadata does not match the pinned release");
    }
    assertReviewMatches(entry, manifest);
    return { summary: reviewRelease(parsed.value), manifest, release: parsed.value };
  }

  private async getEntry(target: SkillPackTarget): Promise<CatalogEntry> {
    const raw = typeof this.options.catalog === "function"
      ? await this.options.catalog(target)
      : await this.options.catalog.get(target);
    if (!raw) throw new SkillPackError("NOT_FOUND", `Catalog entry not found: ${target.kind}/${target.id}@${target.version}`);
    const entry = requireCatalogEntry(raw);
    if (!sameTarget(entry.target, target)) throw new SkillPackError("INVALID_CATALOG", "Catalog returned a different exact version");
    return entry;
  }

  private async loadRelease(entry: CatalogEntry): Promise<ReleaseInput | undefined> {
    if (entry.source?.transport === "fetch") {
      if (!this.options.fetchRelease) throw new SkillPackError("TRANSPORT_UNAVAILABLE", "This release requires an injected fetchRelease function");
      return this.options.fetchRelease(structuredClone(entry));
    }
    if (entry.source?.transport === "clone") {
      if (!this.options.cloneRelease) throw new SkillPackError("TRANSPORT_UNAVAILABLE", "This release requires an injected cloneRelease function");
      return this.options.cloneRelease(structuredClone(entry));
    }
    if (typeof this.options.catalog !== "function" && this.options.catalog.load) return this.options.catalog.load(entry.target);
    throw new SkillPackError("TRANSPORT_UNAVAILABLE", "Catalog entry has no release loader, fetch source, or clone source");
  }

  private commitInstall(summary: ReviewSummary, manifest: SkillPackManifest, reviewDigest: string): InstallResult {
    if (!summary.installable) throw new SkillPackError("NOT_REVIEWED", "Release has not been approved for installation", summary.blockers);
    if (typeof reviewDigest !== "string" || !isSha256(reviewDigest)) throw new SkillPackError("REVIEW_REQUIRED", "A reviewDigest from the exact-version review is required");
    if (reviewDigest !== summary.digest) throw new SkillPackError("DIGEST_MISMATCH", "reviewDigest does not match the exact release being installed");
    const now = new Date(this.now()).toISOString();
    const record: InstalledRecord = {
      target: { ...summary.target },
      digest: summary.digest,
      name: summary.name,
      description: summary.description,
      publisher: summary.publisher,
      installedAt: now,
      updatedAt: now,
      assets: summary.files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes, role: file.role })),
      skills: structuredClone(packSkills(manifest)),
      ...(summary.persona ? { persona: { path: summary.persona.path, sha256: summary.persona.sha256, bytes: summary.persona.bytes } } : {}),
    };
    const files = summary.files.map((file) => ({ path: file.path, content: file.content, sha256: file.sha256, bytes: file.bytes, role: file.role }));
    return this.installations.install(record, files, now);
  }

  private requireOptIn(request: { explicitOptIn?: unknown }): void {
    if (request?.explicitOptIn !== true) throw new SkillPackError("OPT_IN_REQUIRED", "Installation requires explicitOptIn: true");
  }

  private requireToken(token: string): string {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new SkillPackError("INVALID_SHARE", "Invalid share token");
    return token;
  }
}

export function createSkillPackService(options: SkillPackServiceOptions): SkillPackService {
  return new SkillPackService(options);
}

/** Convenience factory for deterministic/local use. */
export function createMemorySkillPackService(
  options: Omit<SkillPackServiceOptions, "catalog"> & { catalog?: MemoryCatalog },
): SkillPackService {
  return createSkillPackService({ ...options, catalog: options.catalog ?? new MemoryCatalog() });
}
