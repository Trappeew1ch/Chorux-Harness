import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { ToolResult } from "@chorux/core";
import type { ToolDefinition } from "./index";
import { walkFiles } from "./files";
import { searchFiles } from "./file-search-client";

const Input = z.object({
  path: z.string().max(300).optional().describe("Workspace-relative directory. Defaults to the workspace root."),
  query: z.string().max(160).optional().describe("Path words or symbol names to prioritize."),
  limit: z.number().int().min(1).max(32).default(12),
});

type SymbolRef = { name: string; kind: string; line: number };
type SourceIndex = { stamp: string; digest: string; symbols: SymbolRef[]; imports: string[] };
const indexedSources = new Map<string, SourceIndex>();
const gitPathsCache = new Map<string, { at: number; paths: string[] }>();
const GIT_CACHE_TTL_MS = 5000;
const SUPPORT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go"]);

function inside(cwd: string, path: string): boolean {
  const name = relative(cwd, path);
  return name !== ".." && !name.startsWith("../") && !isAbsolute(name);
}

function parseDeclaration(line: string, ext: string): { name: string; kind: string } | undefined {
  if (ext === ".py") {
    const m = /^(?:async\s+)?(def|class)\s+([a-z_][\w]*)/i.exec(line);
    return m ? { kind: m[1], name: m[2] } : undefined;
  }
  if (ext === ".rs") {
    const m = /^\s*(?:pub(?:\([\w:]+\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|mod)\s+(\w+)/.exec(line);
    return m ? { kind: m[1], name: m[2] } : undefined;
  }
  if (ext === ".go") {
    const fn = /^func\s+(?:\([^)]*\)\s+)?(\w+)/.exec(line);
    if (fn) return { kind: "func", name: fn[1] };
    const tp = /^type\s+(\w+)/.exec(line);
    return tp ? { kind: "type", name: tp[1] } : undefined;
  }
  const m = /^\s*(?:export\s+(?:(?:default|declare|abstract)\s+)*)?(?:async\s+)?(function\*?|class|interface|type|enum|const)\s+([$\w]+)/.exec(line);
  return m ? { kind: m[1].replace(/\*$/, ""), name: m[2] } : undefined;
}

function indexFile(file: string, root: string): SourceIndex | undefined {
  try {
    const resolved = realpathSync(file);
    if (!inside(root, resolved)) return undefined;
    const stat = lstatSync(resolved);
    if (!stat.isFile() || stat.size > 160_000) return undefined;
    const stamp = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
    const cached = indexedSources.get(resolved);
    if (cached?.stamp === stamp) return cached;
    const bytes = readFileSync(resolved);
    if (bytes.includes(0)) return undefined;
    const after = lstatSync(resolved);
    if (after.ino !== stat.ino || after.ctimeMs !== stat.ctimeMs || after.size !== bytes.length) return undefined;
    const ext = extname(file);
    const symbols: SymbolRef[] = [];
    const imports = new Set<string>();
    for (const [index, line] of bytes.toString("utf8").split("\n").entries()) {
      const declaration = parseDeclaration(line, ext);
      if (declaration && symbols.length < 48) symbols.push({ name: declaration.name, kind: declaration.kind, line: index + 1 });
      const dependency = /\bfrom\s+["'](\.[^"']+)["']/.exec(line)?.[1]
        ?? /^from\s+(\.+[\w.]*)\s+import\b/.exec(line)?.[1];
      if (dependency && imports.size < 8) imports.add(dependency);
    }
    const next = { stamp, digest: createHash("sha256").update(bytes).digest("hex"), symbols, imports: [...imports] };
    if (indexedSources.size >= 1024) indexedSources.delete(indexedSources.keys().next().value!);
    indexedSources.set(resolved, next);
    return next;
  } catch { return undefined; }
}

function gitPaths(root: string): string[] | undefined {
  const hit = gitPathsCache.get(root);
  if (hit && Date.now() - hit.at < GIT_CACHE_TTL_MS) return hit.paths;
  const git = spawnSync("git", ["--no-optional-locks", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], {
    cwd: root, encoding: "utf8", timeout: 650, maxBuffer: 2_000_000,
  });
  if (git.status !== 0) return undefined;
  const paths = [...new Set(git.stdout.split("\0").filter(Boolean))].map((path) => resolve(root, path));
  gitPathsCache.set(root, { at: Date.now(), paths });
  return paths;
}

export function mapRepository(input: z.output<typeof Input>, cwd: string): ToolResult {
  const started = performance.now();
  let workspace: string;
  let root: string;
  try {
    workspace = realpathSync(cwd);
    root = realpathSync(resolve(cwd, input.path ?? "."));
    if (!inside(workspace, root) || !lstatSync(root).isDirectory()) throw new Error("invalid root");
  } catch { return { content: "Choose a directory inside the workspace for the repository map.", isError: true }; }

  const git = gitPaths(root);
  const candidates = (git ?? walkFiles(root, { stayWithinRoot: true, limit: 1500, deadline: started + 1100 }))
    .filter((file) => inside(root, file) && (SUPPORT.has(extname(file)) || ["package.json", "pyproject.toml"].includes(basename(file))))
    .filter((file) => !relative(workspace, file).split("/").some((part) => [".git", ".chorux", "node_modules", ".venv", "dist"].includes(part)));
  const words = input.query?.toLowerCase().trim().split(/\s+/).filter(Boolean) ?? [];
  const prioritized = candidates.map((file) => {
    const path = relative(workspace, file);
    const lower = path.toLowerCase();
    const exact = words.filter((word) => lower.includes(word)).length;
    const entry = /(?:^|\/)(?:main|index|app|routes?|package|pyproject)\./i.test(path);
    return { file, path, score: exact * 10 + (entry ? 3 : 0) };
  }).sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));

  const rows = [];
  let inspected = 0;
  for (const { file, path, score } of prioritized) {
    if (inspected >= 240 || performance.now() - started >= 1350) break;
    inspected++;
    const source = indexFile(file, workspace);
    if (!source) continue;
    const matches = source.symbols.filter(({ name }) => words.some((word) => name.toLowerCase().includes(word)));
    const matchedPath = words.length > 0 && words.some((word) => path.toLowerCase().includes(word));
    if (words.length && !matchedPath && !matches.length) continue;
    rows.push({
      path, digest: source.digest, symbols: (matches.length ? matches : source.symbols).slice(0, 8),
      imports: source.imports, rank: score + matches.length * 20,
    });
    if (!words.length && rows.length >= input.limit) break;
  }
  const selected = rows.sort((a, b) => b.rank - a.rank).slice(0, input.limit).map(({ rank, ...file }) => file);
  const truncated = inspected < prioritized.length || rows.length > selected.length || (!git && candidates.length >= 1500);
  const content = selected.map((file) => {
    const symbols = file.symbols.map((symbol) => `${symbol.name}:${symbol.line}`).join(", ");
    const dependencies = file.imports.length ? " · imports " + file.imports.join(", ") : "";
    return `${file.path} [${file.digest.slice(0, 12)}]${symbols ? " · " + symbols : ""}${dependencies}`;
  }).join("\n");
  return {
    content: (content || "No matching declarations in the inspected files.") + (truncated ? "\n[Map limited. Narrow the directory or query for more detail.]" : ""),
    metadata: { source: git ? "git paths + live files" : "workspace paths + live files",
      scope: relative(workspace, root) || ".", elapsedMs: Math.round(performance.now() - started), inspected, truncated, files: selected },
  };
}

export const RepoMapTool: ToolDefinition<typeof Input> = {
  name: "RepoMap",
  description: "Map project entry points, declarations and local imports in JS/TS, Python, Go or Rust. Returns real paths, line numbers and content fingerprints. Use a focused path or query to orient before edits.",
  schema: Input,
  core: true,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    return searchFiles("map", input, ctx.cwd, AbortSignal.any([ctx.signal, AbortSignal.timeout(2200)]));
  },
};

export interface SymbolSearchHit {
  name: string;
  kind: string;
  path: string;
  line: number;
}

/**
 * Search indexed workspace declarations by symbol name (exact > prefix > substring).
 * Uses the cached file list and mtime-validated AST-lite symbol cache.
 */
export function searchWorkspaceSymbols(
  cwd: string,
  query: string,
  opts?: { path?: string; limit?: number },
): SymbolSearchHit[] {
  const started = performance.now();
  const q = query.trim().toLowerCase();
  const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));
  let workspace: string;
  let root: string;
  try {
    workspace = realpathSync(cwd);
    root = realpathSync(resolve(cwd, opts?.path ?? "."));
    if (!inside(workspace, root) || !lstatSync(root).isDirectory()) return [];
  } catch {
    return [];
  }

  const git = gitPaths(root);
  const candidates = (git ?? walkFiles(root, { stayWithinRoot: true, limit: 1800, deadline: started + 1000 }))
    .filter((file) => inside(root, file) && SUPPORT.has(extname(file)))
    .filter((file) => !relative(workspace, file).split("/").some((part) => [".git", ".chorux", "node_modules", ".venv", "dist", "target"].includes(part)));

  const scored: Array<SymbolSearchHit & { rank: number }> = [];
  let inspected = 0;
  for (const file of candidates) {
    if (inspected >= 600 || performance.now() - started >= 1200) break;
    inspected++;
    const source = indexFile(file, workspace);
    if (!source) continue;
    const relPath = relative(workspace, file);
    for (const sym of source.symbols) {
      const lower = sym.name.toLowerCase();
      if (q && !lower.includes(q)) continue;
      const rank = !q ? 1 : lower === q ? 100 : lower.startsWith(q) ? 50 : 10;
      scored.push({ name: sym.name, kind: sym.kind, path: relPath, line: sym.line, rank });
    }
  }
  return scored
    .sort((a, b) => b.rank - a.rank || a.name.length - b.name.length || a.path.localeCompare(b.path) || a.line - b.line)
    .slice(0, limit)
    .map(({ rank: _rank, ...hit }) => hit);
}

const FindSymbolInput = z.object({
  query: z.string().min(1).max(160).describe("Symbol name or substring to locate (function, class, interface, type, const, def, fn, struct)."),
  path: z.string().max(300).optional().describe("Optional workspace-relative subdirectory filter."),
  limit: z.number().int().min(1).max(40).default(20),
});

export function findSymbolResult(input: z.output<typeof FindSymbolInput>, cwd: string): ToolResult {
  const started = performance.now();
  const hits = searchWorkspaceSymbols(cwd, input.query, { path: input.path, limit: input.limit });
  const elapsedMs = Math.round(performance.now() - started);
  const content = hits.length
    ? hits.map((h) => `${h.path}:${h.line} · ${h.kind} ${h.name}`).join("\n")
    : `No symbols matching "${input.query}".`;
  return { content, metadata: { hits, elapsedMs } };
}

export const FindSymbolTool: ToolDefinition<typeof FindSymbolInput> = {
  name: "FindSymbol",
  description: "Locate function, class, interface, type, or constant definitions in milliseconds using the workspace symbol cache before reading full files.",
  schema: FindSymbolInput,
  core: true,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    return searchFiles("symbols", input, ctx.cwd, AbortSignal.any([ctx.signal, AbortSignal.timeout(2200)]));
  },
};
