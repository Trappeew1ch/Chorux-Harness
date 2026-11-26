import type { ShareTokenStore } from "./share-store";

export const SKILLPACK_SCHEMA_VERSION = 1 as const;
export const STARTER_PERSONA_PATH = "starter/AGENT.md" as const;

export type SkillPackKind = "skill" | "pack";
export type ReviewStatus = "pending" | "approved" | "rejected";

export interface SkillPackTarget {
  kind: SkillPackKind;
  id: string;
  version: string;
}

export interface ManifestReview {
  status: ReviewStatus;
  reviewedBy?: string;
  reviewedAt?: string;
  notes?: string;
}

export interface GuideReference {
  topic: string;
}

export interface SkillManifestBase {
  schemaVersion: typeof SKILLPACK_SCHEMA_VERSION;
  id: string;
  version: string;
  name: string;
  description: string;
  publisher: string;
  review: ManifestReview;
}

export interface SkillManifest extends SkillManifestBase {
  kind: "skill";
  guide: GuideReference;
}

export interface PackSkill extends SkillManifestBase {
  guide: GuideReference;
}

export interface PersonaDeclaration {
  path: typeof STARTER_PERSONA_PATH;
  sha256: string;
  bytes: number;
}

export interface PackManifest extends SkillManifestBase {
  kind: "pack";
  skills: PackSkill[];
  persona: PersonaDeclaration;
}

export type SkillPackManifest = SkillManifest | PackManifest;

/** Catalog payloads are data only. Core never imports or executes them. */
export interface ReleaseInput {
  manifest: unknown;
  files?: Record<string, string>;
  digest?: string;
}

export interface ReleaseFile {
  path: string;
  content: string;
  sha256: string;
  bytes: number;
}

export interface ValidatedRelease {
  manifest: SkillPackManifest;
  files: ReleaseFile[];
  digest: string;
}

export type ReleaseTransport = "fetch" | "clone";

export interface ReleaseSource {
  transport: ReleaseTransport;
  uri: string;
  ref?: string;
}

export interface CatalogEntry {
  target: SkillPackTarget;
  digest: string;
  name: string;
  description: string;
  publisher: string;
  review: ManifestReview;
  source?: ReleaseSource;
}

export interface CatalogAdapter {
  list(): Promise<CatalogEntry[]>;
  get(target: SkillPackTarget): Promise<CatalogEntry | undefined>;
  load?(target: SkillPackTarget): Promise<ReleaseInput | undefined>;
}

/** A function catalog is useful for exact lookups; listing needs an adapter. */
export type CatalogProvider = CatalogAdapter | ((target: SkillPackTarget) => Promise<CatalogEntry | undefined>);

export interface PlannedFile {
  path: string;
  content: string;
  sha256: string;
  bytes: number;
  role: "skill-stub" | "starter-persona";
}

export interface ReviewFile extends PlannedFile {
  sourcePath?: string;
}

export interface ReviewedSkill {
  id: string;
  name: string;
  version: string;
  description: string;
  publisher: string;
  guideTopic: string;
  guideVersion: string;
  guideCommand: string;
  stub: ReviewFile;
}

export interface ReviewSummary {
  target: SkillPackTarget;
  digest: string;
  /** Equal to digest; pass this back to install after showing the review. */
  reviewDigest: string;
  name: string;
  description: string;
  publisher: string;
  review: ManifestReview;
  installable: boolean;
  blockers: string[];
  capabilities: string[];
  skills: ReviewedSkill[];
  persona?: ReviewFile;
  /** Exact final bytes, including generated stubs and the staged persona. */
  files: ReviewFile[];
  executableFiles: string[];
  text: string;
}

export interface InstallRequest {
  target: SkillPackTarget;
  explicitOptIn: true;
  reviewDigest: string;
}

export interface InstalledAsset {
  path: string;
  sha256: string;
  bytes: number;
  role: PlannedFile["role"];
}

export interface InstalledPersona {
  path: string;
  sha256: string;
  bytes: number;
}

export interface InstalledRecord {
  target: SkillPackTarget;
  digest: string;
  name: string;
  description: string;
  publisher: string;
  installedAt: string;
  updatedAt: string;
  assets: InstalledAsset[];
  skills: PackSkill[];
  persona?: InstalledPersona;
}

export interface InstalledState {
  schemaVersion: typeof SKILLPACK_SCHEMA_VERSION;
  installations: Record<string, InstalledRecord>;
}

export interface InstallResult {
  status: "installed" | "updated" | "already-installed";
  record: InstalledRecord;
  removedPaths: string[];
}

export interface UninstallResult {
  status: "uninstalled" | "not-installed";
  removedPaths: string[];
}

export interface BuiltinGuide {
  topic: string;
  version: string;
  title?: string;
  content: string;
}

export interface GuideReferenceVersion extends GuideReference {
  version: string;
}

export interface ResolvedGuide {
  ok: true;
  source: "app";
  topic: string;
  version: string;
  title?: string;
  content: string;
}

export interface UnavailableGuide {
  ok: false;
  source: "app";
  topic: string;
  version: string;
  reason: "not-found" | "invalid-guide";
  availableVersions: string[];
}

export type GuideResolution = ResolvedGuide | UnavailableGuide;

export interface GuideResolver {
  resolve(reference: GuideReferenceVersion): Promise<GuideResolution> | GuideResolution;
  list?(): Promise<BuiltinGuide[]> | BuiltinGuide[];
}

export type BuiltinGuideSource = readonly BuiltinGuide[] | ((reference: GuideReferenceVersion) => Promise<BuiltinGuide | undefined> | BuiltinGuide | undefined);

export interface ShareRecord {
  tokenHash: string;
  target: SkillPackTarget;
  digest: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

export interface CreateShareRequest {
  target: SkillPackTarget;
  ttlMs?: number;
}

export interface ShareLink {
  token: string;
  url: string;
  target: SkillPackTarget;
  digest: string;
  expiresAt: string;
}

export interface ShareReview {
  target: SkillPackTarget;
  digest: string;
  expiresAt: string;
  review: ReviewSummary;
}

export interface InstallSharedRequest {
  token: string;
  explicitOptIn: true;
  reviewDigest: string;
}

export interface SkillPackServiceOptions {
  /** Usually the workspace's .chorux directory. */
  root: string;
  catalog: CatalogProvider;
  fetchRelease?: (entry: CatalogEntry) => Promise<ReleaseInput> | ReleaseInput;
  cloneRelease?: (entry: CatalogEntry) => Promise<ReleaseInput> | ReleaseInput;
  guideResolver?: GuideResolver;
  shareStore?: ShareTokenStore;
  baseUrl?: string;
  now?: () => number;
  generateToken?: () => string;
  defaultShareTtlMs?: number;
}

export type SkillPackErrorCode =
  | "INVALID_MANIFEST"
  | "INVALID_TARGET"
  | "INVALID_CATALOG"
  | "INVALID_STATE"
  | "NOT_FOUND"
  | "NOT_REVIEWED"
  | "DIGEST_MISMATCH"
  | "OPT_IN_REQUIRED"
  | "REVIEW_REQUIRED"
  | "INSTALL_CONFLICT"
  | "TRANSPORT_UNAVAILABLE"
  | "SHARE_NOT_FOUND"
  | "SHARE_EXPIRED"
  | "SHARE_REVOKED"
  | "INVALID_SHARE"
  | "GUIDE_NOT_FOUND";
