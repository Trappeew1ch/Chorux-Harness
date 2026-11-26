import { fail } from "./errors";
import { contentHashForSnapshot, sha256 } from "./hash";
import { parseManifestBytes, parseThemeTokens } from "./manifest";
import { readFileLimited, readSkillFiles } from "./paths";
import { deriveGitPublisher } from "./source";
import { MANIFEST_PATH, RESERVED_PUBLISHERS, type PluginLimits, type PluginReview, type ReviewedCommand, type ReviewedSkill, type SnapshotFile, type TrustTier } from "./types";
import { satisfiesSemver } from "./validation";

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("INVALID_MANIFEST", `${label} must be valid UTF-8`);
  }
}

export interface BuiltReview {
  review: PluginReview;
  files: SnapshotFile[];
}

export async function buildReview(
  root: string,
  source: PluginReview["source"],
  repoPublisher: string | null,
  trustTier: TrustTier,
  choruxVersion: string,
  limits: PluginLimits,
): Promise<BuiltReview> {
  const manifestBytes = await readFileLimited(root, MANIFEST_PATH, limits.manifestBytes, "plugin manifest");
  const manifest = parseManifestBytes(manifestBytes, limits);
  const publisher = manifest.id.split("/")[0];
  if (repoPublisher && publisher !== repoPublisher) {
    fail("PUBLISHER_MISMATCH", `Manifest publisher ${publisher} does not match repository owner ${repoPublisher}`);
  }
  if (RESERVED_PUBLISHERS.has(publisher) && trustTier !== "official") {
    fail("RESERVED_PUBLISHER", `Publisher ${publisher} is reserved; only a verified catalog entry may use it`);
  }
  if (!satisfiesSemver(choruxVersion, manifest.engines.chorux)) {
    fail("INCOMPATIBLE_ENGINE", `Plugin requires Chorux ${manifest.engines.chorux}, current is ${choruxVersion}`);
  }

  const snapshot = new Map<string, SnapshotFile>();
  snapshot.set(MANIFEST_PATH, { path: MANIFEST_PATH, bytes: manifestBytes });
  const add = (file: SnapshotFile): void => {
    snapshot.set(file.path, file);
  };

  let theme: PluginReview["contributions"]["theme"];
  if (manifest.contributes.theme) {
    const contribution = manifest.contributes.theme;
    const file = contribution.file;
    const bytes = contribution.tokens
      ? new TextEncoder().encode(JSON.stringify(contribution.tokens, null, 2))
      : await readFileLimited(root, file, limits.fileBytes);
    add({ path: file, bytes });
    theme = {
      file,
      sha256: sha256(bytes),
      tokens: contribution.tokens ? { ...contribution.tokens } : parseThemeTokens(bytes, limits),
    };
  }

  const commands: ReviewedCommand[] = [];
  for (const command of manifest.contributes.commands ?? []) {
    let prompt = command.prompt;
    if (command.promptFile) {
      const bytes = await readFileLimited(root, command.promptFile, limits.fileBytes);
      add({ path: command.promptFile, bytes });
      prompt = decodeUtf8(bytes, command.promptFile);
      if (prompt.length > Math.min(64 * 1024, limits.fileBytes)) fail("LIMIT_EXCEEDED", `${command.promptFile} is too large`);
    }
    commands.push({ ...command, prompt: prompt!, promptSource: command.promptFile });
  }

  const skillFiles = manifest.contributes.skills
    ? await readSkillFiles(root, manifest.contributes.skills.folder, limits)
    : [];
  const skills: ReviewedSkill[] = skillFiles.map((file) => {
    add(file);
    return { path: file.path, sha256: sha256(file.bytes), content: decodeUtf8(file.bytes, file.path) };
  });

  const files = [...snapshot.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length > limits.maxFiles) fail("LIMIT_EXCEEDED", `Plugin exceeds ${limits.maxFiles} installed files`);
  const totalBytes = files.reduce((total, file) => total + file.bytes.byteLength, 0);
  if (totalBytes > limits.totalBytes) fail("LIMIT_EXCEEDED", `Plugin exceeds ${limits.totalBytes} installed bytes`);

  if (!theme && commands.length === 0 && skills.length === 0) {
    fail("INVALID_MANIFEST", "Plugin has no non-empty tier-one contributions");
  }

  const capabilities = new Set<string>();
  if (theme) capabilities.add("theme");
  if (commands.length > 0) capabilities.add("commands");
  if (skills.length > 0) capabilities.add("skills");
  for (const command of commands) {
    capabilities.add(`command:${command.id}`);
    for (const tool of command.tools) capabilities.add(`tool:${tool}`);
  }
  for (const skill of skills) capabilities.add(`skill:${skill.path}`);

  const warnings = [
    "Only the manifest and declared contribution files are installed. Other repository files are ignored; plugin code is never imported or executed.",
  ];
  if (!repoPublisher) warnings.push("Local publisher identity is self-declared and remains unverified unless supplied by a catalog.");

  return {
    review: {
      manifestVersion: 1,
      id: manifest.id,
      version: manifest.version,
      publisher,
      engines: manifest.engines,
      trustTier,
      source,
      contentHash: contentHashForSnapshot(files),
      capabilities: [...capabilities].sort(),
      manifest,
      contributions: { ...(theme ? { theme } : {}), commands, skills },
      files: files.map((file) => ({ path: file.path, sha256: sha256(file.bytes), bytes: file.bytes.byteLength })),
      warnings,
    },
    files,
  };
}

export function validateGitPublisher(url: string, id: string): void {
  const owner = deriveGitPublisher(url);
  if (owner && id.split("/")[0] !== owner) {
    fail("PUBLISHER_MISMATCH", `Plugin id must use repository owner ${owner}`);
  }
}
