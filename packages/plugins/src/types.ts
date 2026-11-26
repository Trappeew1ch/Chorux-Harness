import type { PluginErrorCode } from "./errors";

export const MANIFEST_PATH = ".chorux/plugin.json" as const;
export const RESERVED_PUBLISHERS = new Set(["chorux", "official"]);

export type TrustTier = "unverified" | "catalog" | "official";
export const TRUST_RANK: Record<TrustTier, number> = {
  unverified: 0,
  catalog: 1,
  official: 2,
};

export interface PluginLimits {
  manifestBytes: number;
  fileBytes: number;
  totalBytes: number;
  maxFiles: number;
  maxDepth: number;
  maxCommands: number;
  maxToolsPerCommand: number;
  maxThemeTokens: number;
  maxSkillFiles: number;
  gitTimeoutMs: number;
  gitOutputBytes: number;
}

export const DEFAULT_LIMITS: PluginLimits = {
  manifestBytes: 64 * 1024,
  fileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
  maxFiles: 512,
  maxDepth: 12,
  maxCommands: 64,
  maxToolsPerCommand: 64,
  maxThemeTokens: 256,
  maxSkillFiles: 128,
  gitTimeoutMs: 120_000,
  gitOutputBytes: 1024 * 1024,
};

export interface PluginManifest {
  manifestVersion: 1;
  id: string;
  version: string;
  engines: { chorux: string };
  contributes: PluginContributions;
}

export interface PluginThemeContribution {
  /** JSON token file; inline tokens are normalized to this managed path. */
  file: string;
  /** Present when the manifest supplied CSS-variable tokens inline. */
  tokens?: Record<string, string>;
}

export interface PluginContributions {
  theme?: PluginThemeContribution;
  commands?: PluginCommand[];
  skills?: { folder: string };
}

export interface PluginCommand {
  id: string;
  title: string;
  description?: string;
  prompt?: string;
  promptFile?: string;
  tools: string[];
}

export interface LocalPluginSource {
  kind: "local";
  path: string;
}

export interface GitPluginSource {
  kind: "git";
  url: string;
  /** A full commit SHA. Branches and tags are deliberately not accepted. */
  ref?: string;
}

export type PluginSource = LocalPluginSource | GitPluginSource;

export interface CatalogSource {
  url: string;
  /** Full 40- or 64-character commit SHA. */
  commit: string;
}

export interface CatalogEntry {
  id: string;
  version: string;
  source: CatalogSource;
  /** sha256:<lowercase hex>, over the canonical installed snapshot. */
  contentHash: string;
}

export interface PluginCatalog {
  schemaVersion: 1;
  entries: CatalogEntry[];
}

export interface SnapshotFile {
  path: string;
  bytes: Uint8Array;
}

export interface ReviewedFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ReviewedTheme {
  file: string;
  sha256: string;
  tokens: Record<string, string>;
}

export interface ReviewedCommand extends PluginCommand {
  promptSource?: string;
}

export interface ReviewedSkill {
  path: string;
  sha256: string;
  content: string;
}

export interface PluginReview {
  manifestVersion: 1;
  id: string;
  version: string;
  publisher: string;
  engines: { chorux: string };
  trustTier: TrustTier;
  source: LocalPluginSource | (GitPluginSource & { commit: string });
  contentHash: string;
  capabilities: string[];
  manifest: PluginManifest;
  contributions: {
    theme?: ReviewedTheme;
    commands: ReviewedCommand[];
    skills: ReviewedSkill[];
  };
  /** Every byte installed in the managed directory, including the manifest. */
  files: ReviewedFile[];
  warnings: string[];
}

export interface InstalledPlugin {
  id: string;
  version: string;
  publisher: string;
  trustTier: TrustTier;
  enabled: boolean;
  source: PluginReview["source"];
  contentHash: string;
  reviewHash: string;
  review: PluginReview;
  installedAt: number;
  updatedAt: number;
}

export interface PrepareOptions {
  catalogEntry?: CatalogEntry;
  catalogTrust?: "catalog" | "unverified";
  expectedContentHash?: string;
  expectedReviewHash?: string;
  limits?: Partial<PluginLimits>;
}

export interface UpdateOptions extends PrepareOptions {
  reviewVersionChange?: boolean;
  /** Required together with expectedReviewHash when new review is needed. */
  approve?: boolean;
}

export interface UpdateResult {
  plugin: InstalledPlugin;
  review: PluginReview;
  reprompt: boolean;
  reasons: string[];
  applied: boolean;
  changed: boolean;
}

export interface RuntimeTheme {
  pluginId: string;
  variables: Record<string, string>;
}

export interface RuntimeCommand extends PluginCommand {
  pluginId: string;
}

export interface RuntimeSkill {
  pluginId: string;
  path: string;
  content: string;
}

export interface RuntimeContributions {
  themes: RuntimeTheme[];
  commands: RuntimeCommand[];
  skills: RuntimeSkill[];
}

export interface PluginManagerOptions {
  /** Dedicated managed directory; the manager creates plugins/, state/ and .staging/. */
  managedRoot: string;
  choruxVersion: string;
  limits?: Partial<PluginLimits>;
  gitTimeoutMs?: number;
}

export type { PluginErrorCode };
