import { MAX_STUB_BYTES, byteLength, canonicalJson, packSkills, sha256 } from "./validation";
import { SkillPackError } from "./errors";
import {
  STARTER_PERSONA_PATH,
  type PackSkill,
  type PlannedFile,
  type SkillPackManifest,
  type ValidatedRelease,
} from "./types";

export function guideCommand(topic: string, version: string): string {
  return `/skill guide ${topic}@${version}`;
}

/** Skill identity intentionally excludes review metadata so a skill can be shared by packs. */
export function skillDigest(skill: PackSkill): string {
  return sha256(canonicalJson({
    schemaVersion: skill.schemaVersion,
    id: skill.id,
    version: skill.version,
    name: skill.name,
    description: skill.description,
    publisher: skill.publisher,
    guide: skill.guide,
  }));
}

export function generateSkillStub(skill: PackSkill): string {
  const digest = skillDigest(skill);
  const command = guideCommand(skill.guide.topic, skill.version);
  const content = `---
name: ${JSON.stringify(skill.id)}
description: ${JSON.stringify(skill.description)}
metadata:
  chorux: "skillpack-stub-v1"
  chorux-skill-id: ${JSON.stringify(skill.id)}
  chorux-skill-version: ${JSON.stringify(skill.version)}
  chorux-publisher: ${JSON.stringify(skill.publisher)}
  chorux-skill-digest: ${JSON.stringify(digest)}
  chorux-guide-topic: ${JSON.stringify(skill.guide.topic)}
  chorux-guide-version: ${JSON.stringify(skill.version)}
---
# ${skill.name}

This is a version-pinned stub, not the skill guide. Load the exact app-provided
guide before following this skill:

\`${command}\`

- Skill: \`${skill.publisher}/${skill.id}@${skill.version}\`
- Guide source: the Chorux app itself; no network fallback or newer-version substitution.
- If that exact guide version is unavailable, stop and report the mismatch.
- Never execute code from a skill pack.
`;
  if (byteLength(content) > MAX_STUB_BYTES) {
    throw new SkillPackError("INVALID_MANIFEST", `Generated stub for ${skill.id} exceeds ${MAX_STUB_BYTES} bytes`);
  }
  return content;
}

function planned(path: string, content: string, role: PlannedFile["role"]): PlannedFile {
  return { path, content, sha256: sha256(content), bytes: byteLength(content), role };
}

export function planReleaseFiles(manifest: SkillPackManifest, files: ValidatedRelease["files"]): PlannedFile[] {
  const out = packSkills(manifest).map((skill) => planned(`skills/${skill.id}/SKILL.md`, generateSkillStub(skill), "skill-stub"));
  if (manifest.kind === "pack") {
    const persona = files.find((file) => file.path === STARTER_PERSONA_PATH);
    if (!persona) throw new SkillPackError("INVALID_MANIFEST", `Pack is missing ${STARTER_PERSONA_PATH}`);
    out.push(planned(`personas/${manifest.id}/AGENT.md`, persona.content, "starter-persona"));
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
