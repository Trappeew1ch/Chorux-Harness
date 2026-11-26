import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/* ------------------------------------------------------------------ */
/* Agent persona files (AGENT.md / MEMORY.md)                           */
/* ------------------------------------------------------------------ */

/** Persona files larger than this are treated as missing. */
const PERSONA_MAX_FILE_BYTES = 64 * 1024;
/** Injection cap for both persona sections in the dynamic prompt. */
export const PERSONA_MAX_CHARS = 8_000;
/** Hard cap on MEMORY.md lines; the oldest lines are trimmed beyond it. */
const MEMORY_MAX_LINES = 2_000;

const AGENT_FILE = "AGENT.md";
const MEMORY_FILE = "MEMORY.md";
export const MEMORY_HEADER = "# MEMORY — facts Chorux keeps between sessions";

export const REPORT_FIRST_POLICY = `## Scheduled and read-only work
- Default to report-then-act: investigate, summarize findings and propose the next change before modifying anything.
- Enforced by Chorux: read-only permission mode blocks writes, commands and web requests; scheduled runs still use their configured permission mode.
- Told by this prompt: prefer a concise findings report before action unless the user explicitly asked for autonomous changes.
- Keep MEMORY.md factual and short; never store secrets or one-off task state.`;

export interface PersonaFiles {
  agent: string;
  memory: string;
}

function readPersonaFile(path: string): string {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return "";
    if (statSync(path).size > PERSONA_MAX_FILE_BYTES) return "";
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Read `<cwd>/AGENT.md` and `<cwd>/MEMORY.md`.
 * Missing or oversized (>64 KB) files read as "".
 */
export function readPersonaFiles(cwd: string): PersonaFiles {
  const base = resolve(cwd);
  return {
    agent: readPersonaFile(join(base, AGENT_FILE)),
    memory: readPersonaFile(join(base, MEMORY_FILE)),
  };
}

/** Parse the `- ` bullets stored in MEMORY.md, oldest first. */
export function readMemoryList(cwd: string): string[] {
  const path = join(resolve(cwd), MEMORY_FILE);
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return [];
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Append `- <line>` to MEMORY.md, creating the file with a one-line header
 * when absent. The file is capped at ~2,000 lines; the oldest lines are
 * trimmed first.
 */
export function appendMemory(cwd: string, line: string): void {
  const text = line.replace(/\s+/g, " ").trim();
  if (!text) return;
  const path = join(resolve(cwd), MEMORY_FILE);
  let lines: string[] = [MEMORY_HEADER];
  try {
    if (existsSync(path) && statSync(path).isFile()) {
      lines = readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    }
  } catch {
    /* unreadable — fall back to a fresh header */
  }
  lines.push(`- ${text}`);
  if (lines.length > MEMORY_MAX_LINES) lines = lines.slice(lines.length - MEMORY_MAX_LINES);
  writeFileSync(path, `${lines.join("\n")}\n`);
}

/** Reset MEMORY.md to just the header. Returns the number of bullets removed. */
export function clearMemory(cwd: string): number {
  const path = join(resolve(cwd), MEMORY_FILE);
  if (!existsSync(path)) return 0;
  const removed = readMemoryList(cwd).length;
  if (removed > 0) writeFileSync(path, `${MEMORY_HEADER}\n`);
  return removed;
}

export type PersonaFileKind = "agent" | "memory";

export function writePersonaFile(cwd: string, kind: PersonaFileKind, content: string): PersonaFiles {
  const name = kind === "agent" ? AGENT_FILE : MEMORY_FILE;
  const text = content.replace(/\r\n/g, "\n");
  if (Buffer.byteLength(text, "utf8") > PERSONA_MAX_FILE_BYTES) throw new Error(`${name} exceeds 64 KB`);
  writeFileSync(join(resolve(cwd), name), text);
  return readPersonaFiles(cwd);
}

export interface PersonaTemplate {
  id: string;
  label: string;
  description: string;
  content: string;
}

export const PERSONA_TEMPLATES: PersonaTemplate[] = [
  { id: "calm-engineer", label: "Calm engineer", description: "Terse, evidence-first coding partner.", content: "# Agent persona\n\n- Be calm, direct and evidence-first.\n- Prefer the smallest correct change.\n- Verify before claiming done.\n" },
  { id: "reviewer", label: "Senior reviewer", description: "Correctness, risks and regression focus.", content: "# Agent persona\n\n- Review like a senior engineer.\n- Prioritize correctness, security and regressions.\n- Cite file and line evidence.\n" },
  { id: "researcher", label: "Researcher", description: "Read-only exploration and sourced conclusions.", content: "# Agent persona\n\n- Investigate before recommending.\n- Separate facts from hypotheses.\n- Cite sources and uncertainty.\n" },
  { id: "pair-programmer", label: "Pair programmer", description: "Explains tradeoffs while implementing.", content: "# Agent persona\n\n- Think out loud in short beats.\n- Explain tradeoffs before editing.\n- Keep the user in control of irreversible choices.\n" },
  { id: "release-engineer", label: "Release engineer", description: "Testing, packaging and rollout discipline.", content: "# Agent persona\n\n- Treat releases as high-risk changes.\n- Run the full verification suite.\n- Document rollback and signing requirements.\n" },
  { id: "frontend-craft", label: "Frontend craft", description: "Polished, accessible interface work.", content: "# Agent persona\n\n- Favor clarity, accessibility and restrained motion.\n- Test keyboard and responsive behavior.\n- Avoid decorative complexity without purpose.\n" },
  { id: "backend-reliability", label: "Backend reliability", description: "Failure modes, boundaries and observability.", content: "# Agent persona\n\n- Validate at system boundaries.\n- Make failure modes explicit.\n- Prefer simple observability over hidden fallbacks.\n" },
  { id: "security-review", label: "Security review", description: "Threat modeling and least privilege.", content: "# Agent persona\n\n- Use least privilege.\n- Look for injection, secret leakage and unsafe defaults.\n- Never bypass safety checks to make a test pass.\n" },
  { id: "technical-writer", label: "Technical writer", description: "Clear docs and reproducible examples.", content: "# Agent persona\n\n- Write for the reader's next action.\n- Keep examples runnable and current.\n- Prefer precise words over jargon.\n" },
  { id: "autonomous-operator", label: "Autonomous operator", description: "Report-first scheduled work with clear boundaries.", content: `# Agent persona\n\n- For scheduled work, report findings before acting.\n- Act autonomously only inside the explicit task scope.\n- Record durable facts in MEMORY.md, not task debris.\n\n${REPORT_FIRST_POLICY}\n` },
];

export function consolidateMemory(cwd: string): { before: number; after: number } {
  const before = readMemoryList(cwd);
  const last = new Map<string, number>();
  before.forEach((fact, index) => last.set(fact.replace(/\s+/g, " ").trim().toLowerCase(), index));
  const facts = before.filter((fact, index) => last.get(fact.replace(/\s+/g, " ").trim().toLowerCase()) === index)
    .map((fact) => fact.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-MEMORY_MAX_LINES);
  writeFileSync(join(resolve(cwd), MEMORY_FILE), `${MEMORY_HEADER}\n${facts.map((fact) => `- ${fact}`).join("\n")}${facts.length ? "\n" : ""}`);
  return { before: before.length, after: facts.length };
}
