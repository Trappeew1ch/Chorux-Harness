import { statSync } from "node:fs";
import { readCatalog, readCatalogFile, type CatalogSignature } from "./catalog-signatures";
import { join } from "node:path";
import {
  BuiltinGuideResolver,
  MemoryCatalog,
  createSkillPackService,
  sha256,
  type BuiltinGuide,
  type ReleaseInput,
  type SkillPackService,
} from "@chorux/skillpacks";

const GUIDE_VERSION = "0.1.0";

const GUIDES: BuiltinGuide[] = [
  {
    topic: "harness", version: GUIDE_VERSION, title: "Chorux harness",
    content: "# Chorux harness\n\nUse Read before Edit, verify before claiming done, and keep changes minimal. Bash servers must use run_in_background. The engine checkpoints writes and streams tool activity over SSE.",
  },
  {
    topic: "preview", version: GUIDE_VERSION, title: "Live preview",
    content: "# Live preview\n\nStart a local server with Bash run_in_background. Chorux proxies loopback ports same-origin and considers the preview ready only after its bridge connects. Static builds work behind the proxy; raw Vite module graphs do not.",
  },
  {
    topic: "providers", version: GUIDE_VERSION, title: "Providers and routing",
    content: "# Providers and routing\n\nConnections are pinned per session. Model roles can override the planner, builder, reviewer, evaluator and advisor. Provider failures fall back before output; a visible notice names the degraded route.",
  },
  {
    topic: "worktrees", version: GUIDE_VERSION, title: "Isolated worktrees",
    content: "# Isolated worktrees\n\nUse worktree isolation for overlapping writers. Shared dependencies come from chorux.yaml, private files from .worktreeinclude, and setup hooks run with bounded output. Conflicts must be resolved without discarding user work.",
  },
  {
    topic: "release", version: GUIDE_VERSION, title: "Release safety",
    content: "# Release safety\n\nRun typecheck, all tests and the UI build. Public macOS artifacts require Developer ID signing, notarization, stapling and Gatekeeper verification. Never publish an unsigned fallback.",
  },
];

function starterPack(): ReleaseInput {
  const persona = "# Starter engineering persona\n\n- Be concise, evidence-first and kind.\n- Prefer the smallest correct change.\n- Verify before claiming done.\n- Report risks and rollback steps.\n";
  const skills = ["harness", "preview", "release"].map((topic) => ({
    schemaVersion: 1 as const,
    id: topic,
    version: "1.0.0",
    name: `${topic[0].toUpperCase()}${topic.slice(1)} essentials`,
    description: `A thin, version-matched guide to ${topic} in Chorux.`,
    publisher: "chorux",
    review: { status: "approved" as const },
    guide: { topic },
  }));
  return {
    manifest: {
      schemaVersion: 1,
      kind: "pack",
      id: "starter-engineering",
      version: "1.0.0",
      name: "Starter engineering",
      description: "Three reviewed essentials for harness, preview and release work.",
      publisher: "chorux",
      review: { status: "approved", reviewedBy: "Chorux team", reviewedAt: "2026-11-23T00:00:00.000Z" },
      skills,
      persona: { path: "starter/AGENT.md", sha256: sha256(persona), bytes: Buffer.byteLength(persona, "utf8") },
    },
    files: { "starter/AGENT.md": persona },
  };
}

const services = new Map<string, { stamp: string; service: SkillPackService; signed?: CatalogSignature; error?: string }>();

export function builtinGuides(): BuiltinGuide[] {
  return GUIDES.map((guide) => ({ ...guide }));
}

export function skillPackServiceFor(cwd: string): SkillPackService {
  const catalogPath = join(cwd, ".chorux", "skillpacks", "catalog.json");
  const stat = statSync(catalogPath, { throwIfNoEntry: false });
  const stamp = stat ? [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : "builtin";
  const cached = services.get(cwd);
  if (cached?.stamp === stamp) return cached.service;
  const fallback = new MemoryCatalog([{ release: starterPack() }]);
  let catalog = fallback;
  let signed: CatalogSignature | undefined;
  let error: string | undefined;
  if (stat) {
    try {
      const checked = readCatalog(readCatalogFile(catalogPath), "skillpacks");
      if (!Array.isArray(checked.payload) || checked.payload.length > 1000) throw new Error("Skill-pack catalog must contain at most 1000 entries.");
      const candidate = new MemoryCatalog();
      const bundled = candidate.add(starterPack());
      const targets = new Set([JSON.stringify([bundled.manifest.kind, bundled.manifest.id, bundled.manifest.version])]);
      for (const entry of checked.payload as ReleaseInput[]) {
        const release = candidate.add(entry);
        const { kind, id, version } = release.manifest;
        const identity = JSON.stringify([kind, id, version]);
        if (targets.has(identity)) throw new Error(`Duplicate skill-pack catalog version ${id}@${version}.`);
        targets.add(identity);
      }
      catalog = candidate;
      signed = checked.signed;
    } catch (failure) { error = failure instanceof Error ? failure.message : "Could not read the skill-pack catalog."; }
  }
  const service = createSkillPackService({
    root: join(cwd, ".chorux"),
    catalog,
    guideResolver: new BuiltinGuideResolver(GUIDES),
    baseUrl: "chorux://skillpacks/shared",
  });
  services.set(cwd, { stamp, service, signed, error });
  if (services.size > 48) services.delete(services.keys().next().value!);
  return service;
}

export function skillPackCatalogStatus(cwd: string): { catalogSignature?: CatalogSignature; catalogError?: string } {
  const cached = services.get(cwd);
  return { catalogSignature: cached?.signed, catalogError: cached?.error };
}
