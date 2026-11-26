import { isExactVersion, isSlug } from "./validation";
import type {
  BuiltinGuide,
  BuiltinGuideSource,
  GuideReferenceVersion,
  GuideResolution,
  GuideResolver,
} from "./types";

const MAX_GUIDE_BYTES = 256 * 1024;
const GUIDE_COMMAND = /^\/skill\s+guide\s+([a-z0-9]+(?:-[a-z0-9]+)*)@([^\s]+)$/;

export function parseGuideCommand(command: string): GuideReferenceVersion | undefined {
  const match = command.trim().match(GUIDE_COMMAND);
  if (!match || !isExactVersion(match[2])) return undefined;
  return { topic: match[1], version: match[2] };
}

/** Resolves only exact guides supplied by the app. It never fetches or falls back. */
export class BuiltinGuideResolver implements GuideResolver {
  private readonly known = new Map<string, BuiltinGuide>();

  constructor(private readonly source: BuiltinGuideSource) {
    if (Array.isArray(source)) {
      for (const guide of source) this.remember(guide);
    }
  }

  async resolve(reference: GuideReferenceVersion): Promise<GuideResolution> {
    if (!isSlug(reference.topic) || !isExactVersion(reference.version)) {
      return { ok: false, source: "app", topic: reference.topic, version: reference.version, reason: "invalid-guide", availableVersions: [] };
    }
    const key = keyOf(reference.topic, reference.version);
    let guide = this.known.get(key);
    if (!guide && typeof this.source === "function") {
      const found = await this.source(reference);
      if (found) {
        this.remember(found);
        guide = this.known.get(key);
      }
    }
    if (!guide) {
      return {
        ok: false,
        source: "app",
        topic: reference.topic,
        version: reference.version,
        reason: "not-found",
        availableVersions: this.availableVersions(reference.topic),
      };
    }
    if (
      guide.topic !== reference.topic
      || guide.version !== reference.version
      || typeof guide.content !== "string"
      || guide.content.trim().length === 0
      || Buffer.byteLength(guide.content, "utf8") > MAX_GUIDE_BYTES
    ) {
      return { ok: false, source: "app", topic: reference.topic, version: reference.version, reason: "invalid-guide", availableVersions: this.availableVersions(reference.topic) };
    }
    return { ok: true, source: "app", topic: guide.topic, version: guide.version, title: guide.title, content: guide.content };
  }

  async resolveCommand(command: string): Promise<(GuideResolution & { command: string }) | undefined> {
    const reference = parseGuideCommand(command);
    if (!reference) return undefined;
    return { ...(await this.resolve(reference)), command: command.trim() };
  }

  list(): BuiltinGuide[] {
    return [...this.known.values()]
      .sort((a, b) => a.topic.localeCompare(b.topic) || a.version.localeCompare(b.version))
      .map((guide) => ({ ...guide }));
  }

  private remember(guide: BuiltinGuide): void {
    this.known.set(keyOf(guide.topic, guide.version), { ...guide });
  }

  private availableVersions(topic: string): string[] {
    return [...this.known.values()].filter((guide) => guide.topic === topic).map((guide) => guide.version).sort();
  }
}

function keyOf(topic: string, version: string): string {
  return `${topic}\0${version}`;
}
