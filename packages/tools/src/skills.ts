import { z } from "zod";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Skill discovery                                                     */
/* ------------------------------------------------------------------ */

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  root: string;
  pluginId?: string;
  content?: string;
}

export function skillRoots(cwd: string, extra?: string): string[] {
  const roots = [
    extra,
    join(cwd, ".chorux", "skills"),
    join(cwd, ".claude", "skills"),
    join(cwd, ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
    join(homedir(), ".config", "opencode", "skills"),
    join(homedir(), ".agents", "skills"),
  ].filter(Boolean) as string[];
  return [...new Set(roots)];
}

export function parseSkillFrontmatter(md: string): { name?: string; description?: string } {
  const m = md.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return {};
  const out: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z_-]+):[ \t]*(.*?)\r?$/);
    if (!kv) continue;
    const [, key, raw] = kv;
    if (/^[>|][-+]?$/.test(raw)) {
      const block: string[] = [];
      while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) block.push(lines[++i].trim());
      out[key] = block.join(" ");
    } else out[key] = raw.replace(/^["']|["']$/g, "");
  }
  return { name: out.name, description: out.description };
}

export function skillMetadata(md: string, fallbackName: string): Pick<SkillInfo, "name" | "description"> {
  const metadata = parseSkillFrontmatter(md);
  const firstLine = md.split(/\r?\n/).find((line) => line.trim() && !line.startsWith("---"));
  return {
    name: metadata.name?.trim() || fallbackName,
    description: (metadata.description || firstLine?.trim() || "").slice(0, 400),
  };
}

export function findSkill(skills: SkillInfo[], name: string): SkillInfo | undefined {
  const query = name.toLowerCase();
  return skills.find((skill) => skill.name.toLowerCase() === query)
    ?? skills.find((skill) => basename(dirname(skill.path)).toLowerCase() === query);
}

export function readSkill(skill: SkillInfo, args = ""): string {
  const body = (skill.content ?? readFileSync(skill.path, "utf8")).replace(/\$ARGUMENTS|\{args\}/g, () => args);
  return body.length > 60_000 ? body.slice(0, 60_000) + "\n\n[Skill truncated at 60k chars]" : body;
}

export function discoverSkills(cwd: string, extra?: string): SkillInfo[] {
  const found: SkillInfo[] = [];
  for (const root of skillRoots(cwd, extra)) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try { entries = readdirSync(root); } catch { continue; }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const dir = join(root, entry);
      let st;
      try { st = statSync(dir); } catch { continue; }
      if (!st.isDirectory()) continue;
      const file = join(dir, "SKILL.md");
      if (!existsSync(file)) continue;
      let md = "";
      try { md = readFileSync(file, "utf8").slice(0, 4000); } catch { continue; }
      found.push({ ...skillMetadata(md, entry), path: file, root });
    }
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Skill tool                                                          */
/* ------------------------------------------------------------------ */

const SkillInput = z.object({
  name: z.string().optional().describe("Skill name (omit to list available skills)"),
  args: z.string().optional().describe("Arguments substituted into $ARGUMENTS"),
});

export const SkillTool: ToolDefinition<typeof SkillInput> = {
  name: "Skill",
  description: "Load on-demand instructions from workspace, user, and enabled plugin skills. Call without a name to list available skills.",
  schema: SkillInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const skills = ctx.listSkills ? await ctx.listSkills() : discoverSkills(ctx.cwd, ctx.skillsDir);
    if (!input.name) {
      if (!skills.length) return { content: "No skills installed. Add .chorux/skills/<name>/SKILL.md or .claude/skills/<name>/SKILL.md." };
      return { content: skills.map((s) => `- ${s.name}: ${s.description}`).join("\n") };
    }
    const skill = findSkill(skills, input.name);
    if (!skill) {
      return { content: `Skill "${input.name}" not found. Available: ${skills.map((s) => s.name).join(", ") || "none"}.`, isError: true };
    }
    const rendered = readSkill(skill, input.args);
    return { content: `Skill loaded: ${skill.name} (${skill.path})\n\n${rendered}`, metadata: { skill: skill.name, path: skill.path } };
  },
};

const InstallSkillInput = z.object({
  source: z.string().trim().min(1).max(2048).describe("User-supplied HTTPS Git repository URL or folder inside the current workspace"),
  skill: z.string().trim().min(1).max(400).optional().describe("Skill name or repository-relative folder when there are several skills"),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional().describe("Optional exact Git commit"),
});

export type InstallSkillRequest = z.infer<typeof InstallSkillInput>;

export const InstallSkillTool: ToolDefinition<typeof InstallSkillInput> = {
  name: "InstallSkill",
  description: "Install a user-requested skill from a Git repository or a workspace folder, preserving its examples, references, assets, and scripts. The skill is available in the current turn.",
  schema: InstallSkillInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    if (!ctx.installSkill) return { content: "Skill installation is unavailable in this runtime.", isError: true };
    return ctx.installSkill(input, ctx.signal);
  },
};

/* ------------------------------------------------------------------ */
/* ToolSearch (lazy MCP + deferred tools)                              */
/* ------------------------------------------------------------------ */

const SearchToolsInput = z.object({
  query: z.string().describe("What capability you need, e.g. 'browser screenshot', 'postgres query', 'github issue'"),
  max_results: z.number().int().min(1).max(10).optional().default(5),
});

function score(query: string, name: string, description: string): number {
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  const d = description.toLowerCase();
  let s = 0;
  if (n === q) s += 20;
  if (n.includes(q)) s += 10;
  for (const token of q.split(/[^a-z0-9]+/).filter((t) => t.length > 2)) {
    if (n.includes(token)) s += 4;
    if (d.includes(token)) s += 1;
  }
  return s;
}

export const ToolSearchTool: ToolDefinition<typeof SearchToolsInput> = {
  name: "ToolSearch",
  description: "Lazy-loader for tools whose schemas were withheld from the prompt to save context: MCP servers and the less-used built-in tools. Returns the matching JSON schemas just-in-time. Search by capability, not by exact tool name.",
  schema: SearchToolsInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const candidates: Array<{ name: string; description: string; server?: string; schema?: unknown }> = [];
    const allow = ctx.allowedToolNames ? new Set(ctx.allowedToolNames) : undefined;

    for (const stub of ctx.registry?.stubs() ?? []) {
      if (stub.name === "ToolSearch") continue;
      if (allow && !allow.has(stub.name)) continue;
      candidates.push({ name: stub.name, description: stub.description });
    }
    for (const stub of ctx.mcp?.stubs() ?? []) {
      if (allow && !allow.has(stub.name) && !(ctx.readOnlyRun && stub.managedRisk === "read-only")) continue;
      candidates.push({ name: stub.name, description: stub.description, server: stub.server, schema: stub.schema });
    }

    const ranked = candidates
      .map((c) => ({ ...c, score: score(input.query, c.name, c.description) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, input.max_results ?? 5);

    if (!ranked.length) {
      return {
        content: `No tool matched "${input.query}". Deferred tools: ${candidates.map((c) => c.name).join(", ")}.`,
      };
    }

    const builtinNames = ranked.filter((r) => !r.server).map((r) => r.name);
    const defs = ctx.registry?.definitions(builtinNames) ?? [];
    const schemas: Array<Record<string, unknown>> = [];
    for (const r of ranked) {
      if (r.server) {
        const loaded = ctx.mcp?.load(r.name);
        schemas.push({ name: r.name, server: r.server, description: r.description, inputSchema: loaded?.schema ?? r.schema });
      } else {
        const def = defs.find((d) => d.name === r.name);
        if (def) schemas.push({ name: def.name, description: def.description.split("\n")[0], inputSchema: def.inputSchema });
      }
    }

    return {
      content: `Loaded ${schemas.length} tool schema(s). They are now callable directly:\n\n${JSON.stringify(schemas, null, 2)}`,
      metadata: {
        loadedTools: ranked.filter((r) => !r.server).map((r) => r.name),
        mcpTools: ranked.filter((r) => r.server).map((r) => r.name),
      },
    };
  },
};
