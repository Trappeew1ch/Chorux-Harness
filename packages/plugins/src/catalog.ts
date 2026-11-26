import { fail } from "./errors";
import { normalizeContentHash, normalizeCommit } from "./hash";
import { parseGitUrl } from "./source";
import { RESERVED_PUBLISHERS, type CatalogEntry, type PluginCatalog, type TrustTier } from "./types";
import { onlyKeys, parseSemver, pluginId, record, requiredKeys, text } from "./validation";

export function validateCatalogEntry(value: unknown): CatalogEntry {
  const entry = record(value, "catalog entry");
  onlyKeys(entry, ["id", "version", "source", "contentHash"], "catalog entry");
  requiredKeys(entry, ["id", "version", "source", "contentHash"], "catalog entry");
  const id = pluginId(entry.id);
  const version = text(entry.version, "catalog entry.version", 64);
  if (!parseSemver(version)) fail("INVALID_CATALOG", "catalog entry.version must be semantic versioning");
  const source = record(entry.source, "catalog entry.source");
  onlyKeys(source, ["url", "commit"], "catalog entry.source");
  requiredKeys(source, ["url", "commit"], "catalog entry.source");
  const info = parseGitUrl(source.url);
  const commit = normalizeCommit(source.commit);
  if (info.owner && id.split("/")[0] !== info.owner) {
    fail("PUBLISHER_MISMATCH", `Catalog entry ${id} does not match repository owner ${info.owner}`);
  }
  return { id, version, source: { url: info.url, commit }, contentHash: normalizeContentHash(entry.contentHash) };
}

export function parseCatalog(input: string | unknown): PluginCatalog {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      fail("INVALID_CATALOG", "Catalog must be valid JSON");
    }
  }
  const catalog = record(value, "catalog");
  onlyKeys(catalog, ["schemaVersion", "entries"], "catalog");
  requiredKeys(catalog, ["schemaVersion", "entries"], "catalog");
  if (catalog.schemaVersion !== 1) fail("INVALID_CATALOG", "Only catalog schemaVersion 1 is supported");
  if (!Array.isArray(catalog.entries)) fail("INVALID_CATALOG", "catalog.entries must be an array");
  if (catalog.entries.length > 1000) fail("LIMIT_EXCEEDED", "Catalog exceeds 1000 entries");
  const entries = catalog.entries.map(validateCatalogEntry);
  if (new Set(entries.map((entry) => entry.id + "@" + entry.version)).size !== entries.length) fail("INVALID_CATALOG", "Catalog contains duplicate plugin versions");
  return { schemaVersion: 1, entries };
}

export function catalogTrustTier(entry: CatalogEntry): TrustTier {
  return RESERVED_PUBLISHERS.has(entry.id.split("/")[0]) ? "official" : "catalog";
}
