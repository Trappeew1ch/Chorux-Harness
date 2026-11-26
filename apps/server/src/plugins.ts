import { existsSync } from "node:fs";
import { join } from "node:path";
import { createPluginManager, parseCatalog, validateCatalogEntry, type CatalogEntry, type PluginManager, type PluginReview, type RuntimeContributions } from "@chorux/plugins";
import { readCatalog, readCatalogFile } from "./catalog-signatures";

const CHORUX_VERSION = "0.1.0";
const managers = new Map<string, Promise<PluginManager>>();

export function pluginManagerFor(cwd: string): Promise<PluginManager> {
  const cached = managers.get(cwd);
  if (cached) return cached;
  const created = createPluginManager({ managedRoot: join(cwd, ".chorux", "plugins"), choruxVersion: CHORUX_VERSION });
  managers.set(cwd, created);
  return created;
}

export function pluginCatalogFor(cwd: string) {
  const path = join(cwd, ".chorux", "plugins", "catalog.json");
  if (!existsSync(path)) return { entries: [] as CatalogEntry[] };
  const catalog = readCatalog(readCatalogFile(path), "plugins");
  return { entries: parseCatalog(catalog.payload).entries, signed: catalog.signed };
}

export function catalogPluginFor(cwd: string, value: unknown) {
  const requested = validateCatalogEntry(value);
  const catalog = pluginCatalogFor(cwd);
  const entry = catalog.entries.find((item) => item.id === requested.id && item.version === requested.version);
  if (!entry || entry.source.url !== requested.source.url || entry.source.commit !== requested.source.commit
      || entry.contentHash !== requested.contentHash) throw new Error("Refresh the plugin catalog and review the current pinned entry.");
  return {
    source: { kind: "git" as const, url: entry.source.url, ref: entry.source.commit },
    catalogEntry: entry, catalogTrust: catalog.signed ? "catalog" as const : "unverified" as const,
  };
}

export async function pluginContributionsFor(cwd: string): Promise<RuntimeContributions> {
  return pluginManagerFor(cwd).then((manager) => manager.contributions());
}

export async function preparePluginFor(cwd: string, source: unknown, catalogEntry?: unknown): Promise<PluginReview> {
  const manager = await pluginManagerFor(cwd);
  if (catalogEntry === undefined) return manager.prepare(source as never);
  const pinned = catalogPluginFor(cwd, catalogEntry);
  return manager.prepare(pinned.source, pinned);
}
