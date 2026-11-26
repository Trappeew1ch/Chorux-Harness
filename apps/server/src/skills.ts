import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { discoverSkills, skillMetadata, type InstallSkillRequest, type SkillInfo } from "@chorux/tools";
import type { ToolResult } from "@chorux/core";
import { DEFAULT_LIMITS, materializeSource, parseGitUrl, type RuntimeContributions } from "@chorux/plugins";

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_FOLDER_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 300;
const SKIPPED = new Set([".git", ".DS_Store", "node_modules"]);

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function listSkills(cwd: string, contributions: RuntimeContributions): SkillInfo[] {
  const skills = new Map<string, SkillInfo>();
  for (const skill of discoverSkills(cwd)) {
    const key = skill.name.toLowerCase();
    if (!skills.has(key)) skills.set(key, skill);
  }
  for (const { path, content, pluginId } of contributions.skills) {
    const directory = dirname(path);
    const fallback = directory === "." ? basename(path, extname(path)) : basename(directory);
    const metadata = skillMetadata(content, fallback.toUpperCase() === "SKILL" ? pluginId : fallback);
    const key = metadata.name.toLowerCase();
    if (!skills.has(key)) skills.set(key, { ...metadata, path, root: directory, content, pluginId });
  }
  const priority = (skill: SkillInfo) => {
    if (skill.pluginId) return 1;
    return isWithin(cwd, skill.root) ? 0 : 2;
  };
  return Array.from(skills.values()).sort((left, right) => priority(left) - priority(right));
}

export function publicSkill({ name, description, path, pluginId }: SkillInfo) {
  return { name, description, path, pluginId };
}

function skillDirectory(path: string): string {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!lstatSync(path).isDirectory()) throw new Error("The workspace skill directory must be a real folder.");
  return path;
}

export function importSkill(cwd: string, input: { folder: string; fallbackName?: string } | { content: string; filename?: string }): SkillInfo {
  const source = "folder" in input ? realpathSync(resolve(input.folder)) : undefined;
  if (source && !lstatSync(source).isDirectory()) throw new Error("Choose a skill folder containing SKILL.md.");
  const document = source && join(source, "SKILL.md");
  if (document) {
    if (!existsSync(document) || !lstatSync(document).isFile()) throw new Error("The selected folder must contain a regular SKILL.md file.");
    if (lstatSync(document).size > MAX_SKILL_BYTES) throw new Error("SKILL.md exceeds 256 KB.");
  }
  const content = document ? readFileSync(document, "utf8") : "content" in input ? input.content : "";
  if (!content.trim() || Buffer.byteLength(content) > MAX_SKILL_BYTES) {
    throw new Error("Choose a non-empty Markdown skill file up to 256 KB.");
  }
  const filename = "filename" in input ? input.filename ?? "" : "";
  const stem = basename(filename, extname(filename));
  const fallback = "folder" in input ? input.fallbackName ?? basename(source!) : stem.toLowerCase() === "skill" ? "" : stem;
  const { name: rawName, description } = skillMetadata(content, fallback);
  const name = rawName.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name)) {
    throw new Error("Give the skill a name using up to 64 letters, numbers, dots, underscores, or hyphens.");
  }
  if (discoverSkills(cwd).some((skill) => skill.name.toLowerCase() === name)) {
    throw new Error(`Skill "${name}" is already available in this workspace.`);
  }

  const workspace = realpathSync(cwd);
  const root = skillDirectory(join(skillDirectory(join(workspace, ".chorux")), "skills"));
  if (source && isWithin(source, root)) throw new Error("Choose the individual skill folder.");
  const target = join(root, name);
  if (existsSync(target)) throw new Error(`Skill "${name}" is already installed.`);
  const staging = mkdtempSync(join(root, ".import-"));

  try {
    if (source) {
      let entries = 0;
      let bytes = 0;
      function copyTree(from: string, to: string) {
        for (const entry of readdirSync(from)) {
          if (SKIPPED.has(entry)) continue;
          const src = join(from, entry);
          const dst = join(to, entry);
          const stat = lstatSync(src);
          if (++entries > MAX_ENTRIES) throw new Error("A skill folder can contain up to 300 files and folders.");
          if (stat.isDirectory()) {
            mkdirSync(dst);
            copyTree(src, dst);
          } else if (stat.isFile()) {
            bytes += stat.size;
            if (bytes > MAX_FOLDER_BYTES) throw new Error("A skill folder can contain up to 16 MB.");
            copyFileSync(src, dst);
          } else {
            throw new Error("Skill folders must contain regular files and folders. Remove symbolic links before importing.");
          }
        }
      }
      copyTree(source, staging);
    } else {
      writeFileSync(join(staging, "SKILL.md"), content, { mode: 0o600 });
    }
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  return { name: rawName, description, path: join(target, "SKILL.md"), root };
}

function skillFile(folder: string): string | undefined {
  const path = join(folder, "SKILL.md");
  return existsSync(path) && lstatSync(path).isFile() ? path : undefined;
}

function skillFolders(root: string, selector?: string): string[] {
  if (selector) {
    const candidate = resolve(root, selector);
    if (!isWithin(root, candidate)) throw new Error("Use a skill path inside the source folder.");
    if (existsSync(candidate)) {
      const folder = realpathSync(candidate);
      if (!isWithin(root, folder)) throw new Error("The skill path points outside the source folder.");
      if (lstatSync(folder).isDirectory() && skillFile(folder)) return [folder];
    }
  } else if (skillFile(root)) {
    return [root];
  }

  const found: string[] = [];
  let scanned = 0;
  function scan(folder: string) {
    const document = skillFile(folder);
    if (document) {
      if (!selector || (
        lstatSync(document).size <= MAX_SKILL_BYTES &&
        skillMetadata(readFileSync(document, "utf8"), basename(folder)).name.toLowerCase() === selector.toLowerCase()
      )) found.push(folder);
      if (folder !== root) return;
    }
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name)) continue;
      if (++scanned > 8_000) throw new Error("Specify the path to the skill folder in this large repository.");
      if (entry.isDirectory()) scan(join(folder, entry.name));
    }
  }
  scan(root);
  return found;
}

export async function installRequestedSkill(
  cwd: string,
  input: InstallSkillRequest,
  signal: AbortSignal,
): Promise<ToolResult> {
  signal.throwIfAborted();
  const workspace = realpathSync(cwd);
  const remote = /^https:\/\//i.test(input.source);
  if (!remote && (input.commit || /^[a-z]+:\/\//i.test(input.source))) {
    throw new Error("Use an HTTPS Git repository URL or a folder inside the workspace.");
  }

  const staging = remote ? mkdtempSync(join(tmpdir(), "chorux-skill-")) : undefined;
  try {
    const repo = staging ? parseGitUrl(input.source) : undefined;
    const checkout = staging && repo ? await materializeSource(
      { kind: "git", url: repo.url, ref: input.commit },
      staging,
      DEFAULT_LIMITS,
      signal,
    ) : undefined;
    const root = realpathSync(checkout?.root ?? resolve(workspace, input.source));
    if (!checkout && !isWithin(workspace, root)) throw new Error("Choose a folder inside the current workspace.");
    if (!lstatSync(root).isDirectory()) throw new Error("Choose a folder or Git repository containing SKILL.md.");

    const candidates = skillFolders(root, input.skill);
    if (!candidates.length) {
      return { content: input.skill ? `No skill matched "${input.skill}" in this source.` : "No SKILL.md found in this source.", isError: true };
    }
    if (candidates.length > 1) {
      const folders = candidates.slice(0, 20).map((folder) => relative(root, folder) || ".");
      return { content: `Found ${candidates.length} skills. Call InstallSkill again with the matching folder in 'skill':\n${folders.join("\n")}` };
    }

    signal.throwIfAborted();
    const folder = candidates[0];
    const skill = importSkill(workspace, { folder, fallbackName: folder === root ? repo?.repo ?? undefined : undefined });
    const commit = checkout?.source.kind === "git" && "commit" in checkout.source ? checkout.source.commit : undefined;
    return {
      content: `Installed ${skill.name}${commit ? ` from commit ${commit}` : ""} at ${skill.path}. It is ready now. Call Skill with name "${skill.name}" to use it in this turn, or send /skill ${skill.name} in chat.`,
      metadata: { skill: skill.name, path: skill.path, loadedTools: ["Skill"], ...(commit ? { commit } : {}) },
    };
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
