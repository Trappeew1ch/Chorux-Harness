import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { mapRepository, searchWorkspaceSymbols } from "@chorux/tools";
import { findAffectedTests } from "./affected-tests";

export interface ContextBriefInput {
  prompt: string;
  focusFiles?: string[];
  focusSymbols?: string[];
  writeScope?: string[];
  maxFiles?: number;
}

export interface ContextBriefResult {
  markdown: string;
  files: string[];
  symbols: string[];
  suggestedTestCommand: string | null;
}

interface ScopedFileEntry {
  path: string;
  symbols: string[];
  imports: string[];
}

interface RepoMapFileMetadata {
  path: string;
  symbols?: Array<{ name: string; kind: string; line: number }>;
  imports?: string[];
}

const KNOWN_PREFIX_PATH_RE =
  /(?:^|[\s"'`(\[])((?:packages|apps|src|scripts|test|tests|lib|e2e)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g;
const GENERIC_REL_PATH_RE =
  /(?:^|[\s"'`(\[])([\w.-]+(?:\/[\w.-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|css|json|md))(?=$|[\s"'`),.:;\]])/g;
const BACKTICK_IDENT_RE = /`([A-Za-z_][A-Za-z0-9_]{3,60})`/g;
const CAMEL_OR_PASCAL_RE = /\b([A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|[a-z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+)\b/g;

const SYMBOL_STOPWORDS = new Set([
  "true", "false", "null", "undefined", "const", "function", "return", "async", "await",
  "import", "export", "from", "with", "this", "that", "type", "interface", "class",
  "string", "number", "boolean", "array", "object", "error", "test", "tests", "file",
  "files", "code", "task", "prompt", "build", "check", "json", "markdown",
]);

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

function resolveExistingFile(root: string, rawPath: string): string | undefined {
  const cleaned = rawPath.trim().replace(/^[./]+(?=\w)/, (m) => (m === "./" ? "" : m)).replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("*") || cleaned.includes("?")) return undefined;
  try {
    const abs = resolve(root, cleaned);
    if (!insideRoot(root, abs) || !existsSync(abs)) return undefined;
    const real = realpathSync(abs);
    if (!insideRoot(root, real) || !lstatSync(real).isFile()) return undefined;
    return relative(root, real).replace(/\\/g, "/");
  } catch {
    return undefined;
  }
}

function resolveExistingDir(root: string, rawDir: string): string | undefined {
  const cleaned = rawDir.trim().replace(/^\/+/, "");
  if (!cleaned || cleaned === ".") return undefined;
  try {
    const abs = resolve(root, cleaned);
    if (!insideRoot(root, abs) || !existsSync(abs)) return undefined;
    const real = realpathSync(abs);
    if (!insideRoot(root, real) || !lstatSync(real).isDirectory()) return undefined;
    return relative(root, real).replace(/\\/g, "/") || ".";
  } catch {
    return undefined;
  }
}

function extractPromptPaths(root: string, prompt: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const resolved = resolveExistingFile(root, candidate);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      found.push(resolved);
    }
  };
  for (const re of [KNOWN_PREFIX_PATH_RE, GENERIC_REL_PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(prompt)) !== null) {
      if (m[1]) add(m[1]);
    }
  }
  return found;
}

function extractGlobDirs(root: string, writeScope: string[]): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const entry of writeScope) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed === "**" || trimmed === "**/*" || trimmed === "*") continue;
    const globIdx = trimmed.search(/[*?]/);
    const prefix = globIdx >= 0 ? trimmed.slice(0, globIdx).replace(/\/+$/, "") : dirname(trimmed);
    const resolved = prefix ? resolveExistingDir(root, prefix) : undefined;
    if (resolved && resolved !== "." && !seen.has(resolved)) {
      seen.add(resolved);
      dirs.push(resolved);
    }
  }
  return dirs;
}

function extractSymbolCandidates(prompt: string, explicit?: string[]): { explicit: string[]; inferred: string[] } {
  const explicitOut: string[] = [];
  const inferredOut: string[] = [];
  const seen = new Set<string>();

  for (const s of explicit ?? []) {
    const trimmed = s.trim();
    if (trimmed.length >= 2 && !seen.has(trimmed)) {
      seen.add(trimmed);
      explicitOut.push(trimmed);
    }
  }

  for (const re of [BACKTICK_IDENT_RE, CAMEL_OR_PASCAL_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(prompt)) !== null) {
      const token = m[1];
      if (!token || token.length < 4 || SYMBOL_STOPWORDS.has(token.toLowerCase())) continue;
      if (!seen.has(token)) {
        seen.add(token);
        inferredOut.push(token);
        if (explicitOut.length + inferredOut.length >= 6) return { explicit: explicitOut, inferred: inferredOut };
      }
    }
  }
  return { explicit: explicitOut, inferred: inferredOut };
}

function extractRepoMapFiles(root: string, path: string | undefined, query: string | undefined, limit: number): ScopedFileEntry[] {
  const res = mapRepository({ path, query, limit }, root);
  const files = (res.metadata as { files?: RepoMapFileMetadata[] } | undefined)?.files;
  if (!Array.isArray(files)) return [];
  return files.map((f) => ({
    path: f.path.replace(/\\/g, "/"),
    symbols: (f.symbols ?? []).slice(0, 6).map((s) => `${s.name}:${s.line}`),
    imports: (f.imports ?? []).slice(0, 4),
  }));
}

/**
 * Deterministic zero-LLM context brief for delegated workers and orchestrators.
 * Pre-locates exact files, declarations, local imports, and affected checks
 * so smaller/fast models avoid blind multi-turn repository scanning.
 */
export function buildContextBrief(cwd: string, input: ContextBriefInput): ContextBriefResult {
  let root: string;
  try {
    root = realpathSync(resolve(cwd));
    if (!lstatSync(root).isDirectory()) {
      return { markdown: "", files: [], symbols: [], suggestedTestCommand: null };
    }
  } catch {
    return { markdown: "", files: [], symbols: [], suggestedTestCommand: null };
  }

  const maxFiles = Math.max(1, Math.min(20, input.maxFiles ?? 10));
  const explicitFiles: string[] = [];
  const seenExplicit = new Set<string>();
  const addExplicit = (raw: string) => {
    const rel = resolveExistingFile(root, raw);
    if (rel && !seenExplicit.has(rel)) {
      seenExplicit.add(rel);
      explicitFiles.push(rel);
    }
  };

  for (const f of input.focusFiles ?? []) addExplicit(f);
  for (const w of input.writeScope ?? []) {
    if (!w.includes("*") && !w.includes("?")) addExplicit(w);
  }
  for (const p of extractPromptPaths(root, input.prompt)) addExplicit(p);

  const scopedDirs = extractGlobDirs(root, input.writeScope ?? []);
  const { explicit: explicitSymbols, inferred: inferredSymbols } = extractSymbolCandidates(input.prompt, input.focusSymbols);
  const allSymbolQueries = [...explicitSymbols, ...(explicitFiles.length < maxFiles ? inferredSymbols : [])].slice(0, 6);

  const fileDetails = new Map<string, ScopedFileEntry>();
  const discoveredFiles: string[] = [];
  const discoveredSymbols: string[] = [];
  const seenSymLabels = new Set<string>();

  const recordSymbol = (label: string) => {
    if (!seenSymLabels.has(label)) {
      seenSymLabels.add(label);
      discoveredSymbols.push(label);
    }
  };

  const mergeEntry = (entry: ScopedFileEntry) => {
    const existing = fileDetails.get(entry.path);
    if (!existing) {
      fileDetails.set(entry.path, {
        path: entry.path,
        symbols: [...entry.symbols],
        imports: [...entry.imports],
      });
    } else {
      for (const s of entry.symbols) {
        if (!existing.symbols.includes(s) && existing.symbols.length < 6) existing.symbols.push(s);
      }
      for (const imp of entry.imports) {
        if (!existing.imports.includes(imp) && existing.imports.length < 4) existing.imports.push(imp);
      }
    }
  };

  // Index explicit files so they get declaration/import hints without scanning unrelated folders.
  const queriedDirs = new Set<string>();
  for (const file of explicitFiles.slice(0, maxFiles)) {
    const parent = dirname(file);
    const stem = basename(file, extname(file));
    const entries = extractRepoMapFiles(root, parent === "." ? undefined : parent, stem, 6);
    for (const entry of entries) {
      if (entry.path === file) mergeEntry(entry);
    }
    if (!fileDetails.has(file)) {
      fileDetails.set(file, { path: file, symbols: [], imports: [] });
    }
  }

  // Locate explicit & inferred symbols via the mtime-cached symbol index.
  for (const sym of allSymbolQueries) {
    const hits = searchWorkspaceSymbols(root, sym, { limit: 6 });
    for (const hit of hits) {
      if (scopedDirs.length > 0 && !scopedDirs.some((d) => hit.path === d || hit.path.startsWith(`${d}/`))) {
        if (!seenExplicit.has(hit.path)) continue;
      }
      const symLabel = `${hit.name}:${hit.line}`;
      recordSymbol(`${hit.path}:${hit.line} ${hit.name}`);
      mergeEntry({ path: hit.path, symbols: [symLabel], imports: [] });
      if (!seenExplicit.has(hit.path) && !discoveredFiles.includes(hit.path)) {
        discoveredFiles.push(hit.path);
      }
    }
  }

  // Map scoped directories (from glob writeScopes) to surface key declarations and imports.
  for (const dir of scopedDirs.slice(0, 3)) {
    if (queriedDirs.has(dir)) continue;
    queriedDirs.add(dir);
    const query = allSymbolQueries.slice(0, 3).join(" ") || undefined;
    const entries = extractRepoMapFiles(root, dir, query, Math.max(4, maxFiles));
    for (const entry of entries) {
      mergeEntry(entry);
      if (!seenExplicit.has(entry.path) && !discoveredFiles.includes(entry.path)) {
        discoveredFiles.push(entry.path);
      }
    }
  }

  // Ordered deduplicated list: explicit files are always preserved first.
  const finalFiles: string[] = [];
  const finalSet = new Set<string>();
  for (const f of [...explicitFiles, ...discoveredFiles]) {
    if (finalFiles.length >= maxFiles) break;
    if (!finalSet.has(f)) {
      finalSet.add(f);
      finalFiles.push(f);
    }
  }

  if (finalFiles.length === 0 && discoveredSymbols.length === 0) {
    return { markdown: "", files: [], symbols: [], suggestedTestCommand: null };
  }

  const affected = finalFiles.length > 0 ? findAffectedTests(root, finalFiles) : undefined;
  const suggestedTestCommand = affected?.suggestedCommand ?? null;

  const lines: string[] = [
    "## Scoped Context Brief (pre-indexed by Chorux harness)",
    "Start from these pre-located files & symbols instead of scanning unrelated directories. Read only the needed line ranges; only widen search if a required symbol is missing here.",
  ];
  for (const f of finalFiles) {
    const info = fileDetails.get(f);
    const syms = info?.symbols.length ? ` · ${info.symbols.join(", ")}` : "";
    const imps = info?.imports.length ? ` (imports ${info.imports.join(", ")})` : "";
    lines.push(`- ${f}${syms}${imps}`);
  }
  if (suggestedTestCommand) {
    lines.push(`Suggested targeted check: \`${suggestedTestCommand}\``);
  }

  let markdown = lines.join("\n");
  if (markdown.length > 2800) {
    markdown = markdown.slice(0, 2790) + "\n…";
  }

  return {
    markdown,
    files: finalFiles,
    symbols: discoveredSymbols.slice(0, 16),
    suggestedTestCommand,
  };
}
