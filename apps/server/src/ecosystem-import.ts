import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { discoverSkills, skillMetadata } from "@chorux/tools";
import { importExternalMcpServers, previewExternalMcpServers } from "./mcp";
import { importSkill } from "./skills";

export interface EcosystemRuleCandidate {
  path: string;
  label: string;
  bytes: number;
  imported: boolean;
}

export interface EcosystemSkillCandidate {
  name: string;
  path: string;
  folder: string;
  source: string;
  alreadyInstalled: boolean;
}

export interface EcosystemScanResult {
  rules: EcosystemRuleCandidate[];
  skills: EcosystemSkillCandidate[];
  mcp: Array<{ path: string; name: string; status: string }>;
}

function agentMdPath(cwd: string): string {
  const dir = join(resolve(cwd), ".chorux");
  return join(dir, "AGENT.md");
}

function readAgentMd(cwd: string): string {
  const target = agentMdPath(cwd);
  try {
    return existsSync(target) ? readFileSync(target, "utf8") : "";
  } catch {
    return "";
  }
}

function markerForRule(label: string): string {
  return `<!-- chorux-import: ${label} -->`;
}

function collectRuleCandidates(cwd: string): EcosystemRuleCandidate[] {
  const root = resolve(cwd);
  const candidates: Array<{ path: string; label: string }> = [
    { path: join(root, "CLAUDE.md"), label: "CLAUDE.md" },
    { path: join(root, ".claude", "CLAUDE.md"), label: ".claude/CLAUDE.md" },
    { path: join(root, ".cursorrules"), label: ".cursorrules" },
  ];
  const cursorRulesDir = join(root, ".cursor", "rules");
  if (existsSync(cursorRulesDir)) {
    try {
      for (const name of readdirSync(cursorRulesDir)) {
        if (/\.(mdc|md)$/i.test(name)) {
          candidates.push({ path: join(cursorRulesDir, name), label: `.cursor/rules/${name}` });
        }
      }
    } catch { /* ignore unreadable dir */ }
  }

  const existingAgentMd = readAgentMd(root);
  const out: EcosystemRuleCandidate[] = [];
  for (const item of candidates) {
    try {
      if (!existsSync(item.path)) continue;
      const st = lstatSync(item.path);
      if (!st.isFile() || st.size === 0 || st.size > 128 * 1024) continue;
      out.push({
        path: item.path,
        label: item.label,
        bytes: st.size,
        imported: existingAgentMd.includes(markerForRule(item.label)),
      });
    } catch { /* ignore */ }
  }
  return out;
}

function collectSkillCandidates(cwd: string): EcosystemSkillCandidate[] {
  const root = resolve(cwd);
  const home = homedir();
  const roots: Array<{ dir: string; source: string }> = [
    { dir: join(root, ".cursor", "skills"), source: "project (.cursor/skills)" },
    { dir: join(home, ".cursor", "skills"), source: "global (~/.cursor/skills)" },
    { dir: join(root, ".claude", "skills"), source: "project (.claude/skills)" },
    { dir: join(home, ".claude", "skills"), source: "global (~/.claude/skills)" },
    { dir: join(home, ".agents", "skills"), source: "global (~/.agents/skills)" },
  ];
  const installed = new Set(discoverSkills(root).map((s) => s.name.toLowerCase()));
  const seenFolders = new Set<string>();
  const out: EcosystemSkillCandidate[] = [];

  for (const base of roots) {
    if (!existsSync(base.dir)) continue;
    let entries: string[];
    try { entries = readdirSync(base.dir); } catch { continue; }
    for (const entry of entries) {
      const folder = join(base.dir, entry);
      if (seenFolders.has(folder)) continue;
      seenFolders.add(folder);
      const skillFile = join(folder, "SKILL.md");
      try {
        if (!existsSync(skillFile) || !lstatSync(skillFile).isFile()) continue;
        const content = readFileSync(skillFile, "utf8");
        const meta = skillMetadata(content, basename(folder));
        out.push({
          name: meta.name,
          path: skillFile,
          folder,
          source: base.source,
          alreadyInstalled: installed.has(meta.name.toLowerCase()),
        });
      } catch { /* skip unreadable */ }
    }
  }
  return out;
}

/** Scan the workspace and home directory for Claude Code / Cursor rules, skills, and MCP servers. */
export function scanEcosystem(cwd: string): EcosystemScanResult {
  const rules = collectRuleCandidates(cwd);
  const skills = collectSkillCandidates(cwd);
  const mcpPreview = previewExternalMcpServers(cwd, "project");
  const mcp = mcpPreview.candidates.map((c) => ({
    path: c.source,
    name: c.name,
    status: c.status,
  }));
  return { rules, skills, mcp };
}

/** Idempotently import selected rules, skills, and MCP configs into Chorux. */
export function applyEcosystemImport(
  cwd: string,
  opts: { rules?: boolean; skills?: boolean; mcp?: boolean },
): {
  importedRules: string[];
  importedSkills: string[];
  importedMcp: string[];
  skipped: string[];
} {
  const root = resolve(cwd);
  const importedRules: string[] = [];
  const importedSkills: string[] = [];
  const importedMcp: string[] = [];
  const skipped: string[] = [];

  if (opts.rules !== false) {
    const candidates = collectRuleCandidates(root);
    const toAppend = candidates.filter((c) => !c.imported);
    if (toAppend.length > 0) {
      mkdirSync(join(root, ".chorux"), { recursive: true });
      const target = agentMdPath(root);
      const existing = readAgentMd(root);
      const chunks: string[] = [];
      for (const item of toAppend) {
        const body = readFileSync(item.path, "utf8").trim();
        if (!body) continue;
        chunks.push(`\n\n${markerForRule(item.label)}\n## Imported from ${item.label}\n\n${body}\n`);
        importedRules.push(item.label);
      }
      if (chunks.length > 0) {
        const prefix = existing.trim() ? "" : "# Workspace Agent Instructions\n";
        appendFileSync(target, prefix + chunks.join(""));
      }
    }
    for (const item of candidates) {
      if (item.imported) skipped.push(`rule:${item.label}`);
    }
  }

  if (opts.skills !== false) {
    for (const skill of collectSkillCandidates(root)) {
      if (skill.alreadyInstalled) {
        skipped.push(`skill:${skill.name}`);
        continue;
      }
      try {
        const saved = importSkill(root, { folder: skill.folder, fallbackName: skill.name });
        importedSkills.push(saved.name);
      } catch {
        skipped.push(`skill:${skill.name}`);
      }
    }
  }

  if (opts.mcp !== false) {
    const res = importExternalMcpServers(root, "project");
    importedMcp.push(...res.imported);
    for (const name of res.skipped) skipped.push(`mcp:${name}`);
  }

  return { importedRules, importedSkills, importedMcp, skipped };
}
