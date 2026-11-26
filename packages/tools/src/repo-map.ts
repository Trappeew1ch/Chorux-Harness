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

type SymbolRef = { name: string; line: number };
type SourceIndex = { stamp: string; digest: string; symbols: SymbolRef[]; imports: string[] };
const indexedSources = new Map<string, SourceIndex>();
const SUPPORT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go"]);

function inside(cwd: string, path: string): boolean {
  const name = relative(cwd, path);
  return name !== ".." && !name.startsWith("../") && !isAbsolute(name);
}

function parseDeclaration(line: string, ext: string): string | undefined {
  if (ext === ".py") return /^(?:async )?(?:def|class)\s+([a-z_][\w]*)/i.exec(line)?.[1];
  if (ext === ".rs") return /^\s*pub(?:\([\w:]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+(\w+)/.exec(line)?.[1];
  if (ext === ".go") return /^(?:func\s+(?:\([^)]*\)\s+)?|type\s+)(\w+)/.exec(line)?.[1];
  return /^\s*export\s+(?:(?:default|declare|abstract|async)\s+)*(?:function\*?|class|interface|type|enum|const|let|var)\s+([$\w]+)/.exec(line)?.[1];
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
      if (declaration && symbols.length < 36) symbols.push({ name: declaration, line: index + 1 });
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
  const git = spawnSync("git", ["--no-optional-locks", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], {
    cwd: root, encoding: "utf8", timeout: 650, maxBuffer: 2_000_000,
  });
  if (git.status !== 0) return undefined;
  return [...new Set(git.stdout.split("\0").filter(Boolean))].map((path) => resolve(root, path));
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
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    return searchFiles("map", input, ctx.cwd, AbortSignal.any([ctx.signal, AbortSignal.timeout(2200)]));
  },
};
