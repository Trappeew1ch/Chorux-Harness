import { planReleaseFiles } from "./stubs";
import { packSkills } from "./validation";
import type { ReviewSummary, ReviewedSkill, ValidatedRelease } from "./types";

export function reviewRelease(release: ValidatedRelease): ReviewSummary {
  const { manifest } = release;
  const files = planReleaseFiles(manifest, release.files).map((file) => ({
    ...file,
    ...(file.role === "starter-persona" ? { sourcePath: "starter/AGENT.md" } : {}),
  }));
  const skills: ReviewedSkill[] = packSkills(manifest).map((skill) => {
    const stub = files.find((file) => file.path === `skills/${skill.id}/SKILL.md`);
    if (!stub) throw new Error(`Missing generated stub for ${skill.id}`);
    return {
      id: skill.id,
      name: skill.name,
      version: skill.version,
      description: skill.description,
      publisher: skill.publisher,
      guideTopic: skill.guide.topic,
      guideVersion: skill.version,
      guideCommand: `/skill guide ${skill.guide.topic}@${skill.version}`,
      stub,
    };
  });
  const persona = files.find((file) => file.role === "starter-persona");
  const blockers: string[] = [];
  if (manifest.review.status !== "approved") blockers.push(`Release review status is ${manifest.review.status}, not approved`);
  const capabilities = ["install-generated-skill-stubs", "resolve-exact-built-in-guides"];
  if (persona) capabilities.push("stage-starter-persona");
  const summary: ReviewSummary = {
    target: { kind: manifest.kind, id: manifest.id, version: manifest.version },
    digest: release.digest,
    reviewDigest: release.digest,
    name: manifest.name,
    description: manifest.description,
    publisher: manifest.publisher,
    review: { ...manifest.review },
    installable: blockers.length === 0,
    blockers,
    capabilities,
    skills,
    persona,
    files,
    executableFiles: [],
    text: "",
  };
  summary.text = formatReviewSummary(summary);
  return summary;
}

export function formatReviewSummary(summary: ReviewSummary): string {
  const lines = [
    `# ${summary.name} ${summary.target.version}`,
    "",
    `- Publisher: ${summary.publisher}`,
    `- Type: ${summary.target.kind}`,
    `- Review: ${summary.review.status}${summary.review.reviewedBy ? ` by ${summary.review.reviewedBy}` : ""}`,
    `- Content digest: ${summary.digest}`,
    `- Installable: ${summary.installable ? "yes, after explicit opt-in" : "no"}`,
    `- Execution: none; catalog payloads are never executed`,
    "",
    summary.description,
    "",
    "## Exact versions",
  ];
  for (const skill of summary.skills) {
    lines.push(`- ${skill.id}@${skill.version} → \`${skill.guideCommand}\``);
  }
  if (summary.persona) {
    lines.push("", "## Starter persona", `- ${summary.persona.path} (${summary.persona.bytes} bytes, staged only; not activated)`);
  }
  if (summary.blockers.length) lines.push("", "## Blockers", ...summary.blockers.map((item) => `- ${item}`));
  lines.push("", "## Files", ...summary.files.map((file) => `- ${file.path} · ${file.sha256} · ${file.bytes} bytes`));
  return lines.join("\n");
}
