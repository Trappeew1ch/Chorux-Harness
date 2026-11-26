import { createRelease, requireTarget } from "./validation";
import type { CatalogAdapter, CatalogEntry, ReleaseInput, ReleaseSource, SkillPackTarget, ValidatedRelease } from "./types";

/** Deterministic in-memory catalog for core tests and local integrations. */
export class MemoryCatalog implements CatalogAdapter {
  private readonly releases = new Map<string, ValidatedRelease>();
  private readonly sources = new Map<string, ReleaseSource>();

  constructor(releases: Array<{ release: ReleaseInput; source?: ReleaseSource }> = []) {
    for (const item of releases) this.add(item.release, item.source);
  }

  add(release: ReleaseInput, source?: ReleaseSource): ValidatedRelease {
    const sealed = createRelease(release);
    this.releases.set(keyOf(sealed.manifest), sealed);
    if (source) this.sources.set(keyOf(sealed.manifest), { ...source });
    return sealed;
  }

  async list(): Promise<CatalogEntry[]> {
    return [...this.releases.values()]
      .filter((release) => release.manifest.review.status === "approved")
      .map((release) => this.entry(release))
      .sort(compareEntries);
  }

  async get(target: SkillPackTarget): Promise<CatalogEntry | undefined> {
    const exact = requireTarget(target);
    const release = this.releases.get(keyOf({ kind: exact.kind, id: exact.id, version: exact.version }));
    return release ? this.entry(release) : undefined;
  }

  async load(target: SkillPackTarget): Promise<ReleaseInput | undefined> {
    const exact = requireTarget(target);
    const release = this.releases.get(keyOf({ kind: exact.kind, id: exact.id, version: exact.version }));
    if (!release) return undefined;
    return {
      manifest: structuredClone(release.manifest),
      files: Object.fromEntries(release.files.map((file) => [file.path, file.content])),
      digest: release.digest,
    };
  }

  private entry(release: ValidatedRelease): CatalogEntry {
    const manifest = release.manifest;
    return {
      target: { kind: manifest.kind, id: manifest.id, version: manifest.version },
      digest: release.digest,
      name: manifest.name,
      description: manifest.description,
      publisher: manifest.publisher,
      review: { ...manifest.review },
      source: this.sources.get(keyOf(manifest)),
    };
  }
}

function keyOf(target: { kind: string; id: string; version: string }): string {
  return `${target.kind}:${target.id}:${target.version}`;
}

function compareEntries(a: CatalogEntry, b: CatalogEntry): number {
  return a.target.kind.localeCompare(b.target.kind)
    || a.target.id.localeCompare(b.target.id)
    || a.target.version.localeCompare(b.target.version);
}
