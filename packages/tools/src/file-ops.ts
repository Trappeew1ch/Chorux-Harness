import {
  cp, lstat, mkdir, readdir, readlink, realpath, rename, rm, stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { type Risk, toolFailure } from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";
import { checkToolPermission, execCommand, resolveUserPath } from "./mac-automation";

/* ------------------------------------------------------------------ */
/* Workspace boundary helpers                                          */
/* ------------------------------------------------------------------ */

async function prospectiveRealPath(targetPath: string): Promise<string | undefined> {
  let cursor = resolve(targetPath);
  const tail: string[] = [];
  while (true) {
    try {
      return join(await realpath(cursor), ...tail);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    try {
      await lstat(cursor);
      return undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

async function isOutsideWorkspace(cwd: string, targetPath: string): Promise<boolean> {
  const [root, resolvedTarget] = await Promise.all([
    prospectiveRealPath(cwd),
    prospectiveRealPath(targetPath),
  ]);
  if (!root || !resolvedTarget) return true;
  const rel = relative(root, resolvedTarget);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

async function moveFileSafe(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await cp(src, dest, { recursive: true, verbatimSymlinks: true });
    await rm(src, { recursive: true, force: true });
  }
}

async function computeUniqueTrashPath(trashDir: string, sourceName: string): Promise<string> {
  const ext = extname(sourceName);
  const stem = ext ? sourceName.slice(0, -ext.length) : sourceName;
  let candidate = join(trashDir, sourceName);
  for (let i = 1; i <= 1000; i++) {
    const exists = await lstat(candidate).then(() => true, () => false);
    if (!exists) return candidate;
    candidate = join(trashDir, `${stem} ${i}${ext}`);
  }
  return join(trashDir, `${stem}-${Date.now()}${ext}`);
}

function hasUnsafeArchiveEntry(entries: string[]): string | undefined {
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
      return entry;
    }
    const segments = entry.replace(/\\/g, "/").split("/");
    if (segments.includes("..")) return entry;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Spotlight tool (/usr/bin/mdfind)                                    */
/* ------------------------------------------------------------------ */

const SpotlightSchema = z.object({
  query: z.string().trim().min(1).max(500).describe("Search text or Spotlight query"),
  dir: z.string().max(4096).optional().describe("Optional directory scope (-onlyin)"),
  limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum results to return (<= 50)"),
  kind: z.enum(["all", "app", "document", "folder", "image", "code"]).optional().default("all")
    .describe("Filter results by kind"),
});

function escapeSpotlightValue(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\*/g, "");
}

function buildSpotlightQuery(query: string, kind: z.infer<typeof SpotlightSchema>["kind"]): string {
  if (kind === "all") return query;
  const escaped = escapeSpotlightValue(query);
  const textClause = `(kMDItemFSName == "*${escaped}*"cd || kMDItemDisplayName == "*${escaped}*"cd || kMDItemTextContent == "*${escaped}*"cd)`;
  const kindFilters: Record<Exclude<typeof kind, "all">, string> = {
    app: `kMDItemContentType == "com.apple.application-bundle"`,
    folder: `kMDItemContentType == "public.folder"`,
    image: `kMDItemContentTypeTree == "public.image"`,
    document: `(kMDItemContentTypeTree == "public.content" || kMDItemContentTypeTree == "public.document")`,
    code: `(kMDItemContentTypeTree == "public.source-code" || kMDItemContentTypeTree == "public.script" || kMDItemFSName == "*.ts"c || kMDItemFSName == "*.tsx"c || kMDItemFSName == "*.js"c || kMDItemFSName == "*.jsx"c || kMDItemFSName == "*.py"c || kMDItemFSName == "*.rs"c || kMDItemFSName == "*.go"c || kMDItemFSName == "*.swift"c || kMDItemFSName == "*.c"c || kMDItemFSName == "*.cpp"c || kMDItemFSName == "*.h"c || kMDItemFSName == "*.java"c || kMDItemFSName == "*.rb"c || kMDItemFSName == "*.sh"c)`,
  };
  return `${textClause} && ${kindFilters[kind]}`;
}

export const SpotlightTool: ToolDefinition<typeof SpotlightSchema> = {
  name: "Spotlight",
  description: "Search files, apps, documents, images, and code on macOS using Spotlight (mdfind), optionally scoped to a directory.",
  schema: SpotlightSchema,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const denied = await checkToolPermission({
      toolName: "Spotlight",
      risk: "read-only",
      action: "search",
      detail: input.query,
    }, ctx);
    if (denied) return denied;

    if (process.platform !== "darwin") {
      return { content: "Spotlight search requires macOS (/usr/bin/mdfind). Use Glob or Grep instead.", isError: true };
    }

    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const args: string[] = [];
    if (input.dir) {
      const scopeDir = resolveUserPath(ctx.cwd, input.dir);
      const info = await stat(scopeDir).catch(() => undefined);
      if (!info?.isDirectory()) {
        return { content: `Directory not found: ${scopeDir}`, isError: true };
      }
      args.push("-onlyin", scopeDir);
    }
    args.push(buildSpotlightQuery(input.query, input.kind));

    const res = await execCommand("/usr/bin/mdfind", args, {
      cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal, maxBuffer: 512 * 1024,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      return {
        content: res.stderr.trim() || (res.timedOut ? "Spotlight search timed out." : `mdfind exited with code ${res.exitCode}`),
        isError: true,
      };
    }

    const allMatches = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const matches = allMatches.slice(0, limit);
    if (!matches.length) {
      return { content: `No Spotlight results for "${input.query}"${input.dir ? ` in ${input.dir}` : ""}.`, metadata: { count: 0 } };
    }
    const suffix = allMatches.length > limit ? `\n... (${allMatches.length - limit} more omitted; limit=${limit})` : "";
    return {
      content: matches.join("\n") + suffix,
      metadata: { count: matches.length, total: allMatches.length },
    };
  },
};

/* ------------------------------------------------------------------ */
/* FileOps tool (move, copy, mkdir, trash, archive, extract, stat)     */
/* ------------------------------------------------------------------ */

const FileOpsSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("move"),
    from: z.string().trim().min(1).max(4096),
    to: z.string().trim().min(1).max(4096),
    overwrite: z.boolean().optional().default(false),
  }),
  z.object({
    action: z.literal("copy"),
    from: z.string().trim().min(1).max(4096),
    to: z.string().trim().min(1).max(4096),
    overwrite: z.boolean().optional().default(false),
  }),
  z.object({
    action: z.literal("mkdir"),
    path: z.string().trim().min(1).max(4096),
  }),
  z.object({
    action: z.literal("trash"),
    path: z.string().trim().min(1).max(4096).describe("Move file or directory safely to ~/.Trash instead of permanent deletion"),
  }),
  z.object({
    action: z.literal("archive"),
    source: z.string().trim().min(1).max(4096),
    output: z.string().trim().min(1).max(4096),
    format: z.enum(["zip", "tar.gz"]).optional(),
  }),
  z.object({
    action: z.literal("extract"),
    archive: z.string().trim().min(1).max(4096),
    dest: z.string().trim().min(1).max(4096),
  }),
  z.object({
    action: z.literal("stat"),
    path: z.string().trim().min(1).max(4096),
  }),
]);

function resolveMutatedPaths(ctx: ToolContext, input: z.infer<typeof FileOpsSchema>): string[] {
  switch (input.action) {
    case "move":
      return [resolveUserPath(ctx.cwd, input.from), resolveUserPath(ctx.cwd, input.to)];
    case "copy":
      return [resolveUserPath(ctx.cwd, input.to)];
    case "mkdir":
    case "trash":
      return [resolveUserPath(ctx.cwd, input.path)];
    case "archive":
      return [resolveUserPath(ctx.cwd, input.output)];
    case "extract":
      return [resolveUserPath(ctx.cwd, input.dest)];
    case "stat":
      return [];
  }
}

export const FileOpsTool: ToolDefinition<typeof FileOpsSchema> = {
  name: "FileOps",
  description: "Perform safe filesystem operations: move, copy, mkdir, trash (moves to ~/.Trash), archive (zip/tar.gz), extract, and stat.",
  schema: FileOpsSchema,
  risk: "reversible-write",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action === "stat" ? "read-only" : "reversible-write";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    const risk: Risk = input.action === "stat" ? "read-only" : "reversible-write";
    const mutatedPaths = resolveMutatedPaths(ctx, input);
    const externalTargets: string[] = [];
    for (const p of mutatedPaths) {
      if (await isOutsideWorkspace(ctx.cwd, p)) externalTargets.push(p);
    }

    if (risk !== "read-only" && externalTargets.length > 0 && ctx.projectPolicy?.()?.workspaceWritesOnly) {
      return {
        content: `Denied: Project rule restricts writes to the workspace (${externalTargets[0]}).`,
        isError: true,
        failure: toolFailure("policy_blocked"),
      };
    }

    const denied = await checkToolPermission({
      toolName: "FileOps",
      risk,
      action: input.action,
      detail: mutatedPaths[0] ?? ("path" in input ? input.path : undefined),
      requireApprovalInAuto: externalTargets.length > 0,
      approvalTitle: externalTargets.length > 0 ? "Write outside workspace" : `FileOps (${input.action})`,
      approvalDetail: externalTargets.length > 0 ? externalTargets.join(", ") : `${input.action}: ${mutatedPaths.join(" -> ")}`,
    }, ctx);
    if (denied) return denied;

    try {
      switch (input.action) {
        case "stat": {
          const target = resolveUserPath(ctx.cwd, input.path);
          const info = await lstat(target).catch((err) => {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw err;
          });
          if (!info) {
            return { content: JSON.stringify({ path: target, exists: false }, null, 2), isError: true };
          }
          const type = info.isSymbolicLink() ? "symlink"
            : info.isFile() ? "file"
            : info.isDirectory() ? "directory"
            : "other";
          const out: Record<string, unknown> = {
            path: target,
            exists: true,
            type,
            size: info.size,
            mode: "0" + (info.mode & 0o777).toString(8),
            mtime: info.mtime.toISOString(),
            birthtime: info.birthtime.toISOString(),
          };
          if (type === "symlink") {
            out.linkTarget = await readlink(target).catch(() => undefined);
          } else if (type === "directory") {
            out.entries = (await readdir(target).catch(() => [])).length;
          }
          return { content: JSON.stringify(out, null, 2), metadata: out };
        }

        case "mkdir": {
          const target = resolveUserPath(ctx.cwd, input.path);
          await mkdir(target, { recursive: true });
          return { content: `Directory ready: ${target}`, metadata: { path: target } };
        }

        case "move": {
          const src = resolveUserPath(ctx.cwd, input.from);
          const dest = resolveUserPath(ctx.cwd, input.to);
          const srcInfo = await lstat(src).catch(() => undefined);
          if (!srcInfo) return { content: `Source does not exist: ${src}`, isError: true };
          const destExists = await lstat(dest).then(() => true, () => false);
          if (destExists && !input.overwrite) {
            return { content: `Destination already exists: ${dest}. Pass overwrite: true to replace.`, isError: true };
          }
          await mkdir(dirname(dest), { recursive: true });
          if (destExists && input.overwrite) {
            await rm(dest, { recursive: true, force: true });
          }
          await moveFileSafe(src, dest);
          return { content: `Moved ${src} -> ${dest}`, metadata: { from: src, to: dest } };
        }

        case "copy": {
          const src = resolveUserPath(ctx.cwd, input.from);
          const dest = resolveUserPath(ctx.cwd, input.to);
          const srcInfo = await lstat(src).catch(() => undefined);
          if (!srcInfo) return { content: `Source does not exist: ${src}`, isError: true };
          const destExists = await lstat(dest).then(() => true, () => false);
          if (destExists && !input.overwrite) {
            return { content: `Destination already exists: ${dest}. Pass overwrite: true to replace.`, isError: true };
          }
          await mkdir(dirname(dest), { recursive: true });
          await cp(src, dest, { recursive: true, force: Boolean(input.overwrite), verbatimSymlinks: true });
          return { content: `Copied ${src} -> ${dest}`, metadata: { from: src, to: dest } };
        }

        case "trash": {
          const target = resolveUserPath(ctx.cwd, input.path);
          const absTarget = resolve(target);
          const trashDir = join(homedir(), ".Trash");
          if (absTarget === "/" || absTarget === resolve(homedir()) || absTarget === resolve(ctx.cwd) || absTarget === resolve(trashDir)) {
            return { content: `Refusing to trash protected root directory: ${absTarget}`, isError: true };
          }
          const exists = await lstat(target).then(() => true, () => false);
          if (!exists) return { content: `Path does not exist: ${target}`, isError: true };
          await mkdir(trashDir, { recursive: true });
          const trashPath = await computeUniqueTrashPath(trashDir, basename(target));
          await moveFileSafe(target, trashPath);
          return {
            content: `Moved to Trash: ${target} -> ${trashPath}`,
            metadata: { path: target, trashPath },
          };
        }

        case "archive": {
          const src = resolveUserPath(ctx.cwd, input.source);
          const output = resolveUserPath(ctx.cwd, input.output);
          const srcExists = await lstat(src).then(() => true, () => false);
          if (!srcExists) return { content: `Source does not exist: ${src}`, isError: true };
          const outExists = await lstat(output).then(() => true, () => false);
          if (outExists) return { content: `Archive output already exists: ${output}`, isError: true };
          await mkdir(dirname(output), { recursive: true });
          const format = input.format ?? (/(\.tar\.gz|\.tgz)$/i.test(output) ? "tar.gz" : "zip");
          const parent = dirname(src);
          const base = basename(src);
          const res = format === "tar.gz"
            ? await execCommand("/usr/bin/tar", ["-czf", output, "-C", parent, base], { timeoutMs: 30_000, signal: ctx.signal })
            : await execCommand("/usr/bin/zip", ["-rq", output, base], { cwd: parent, timeoutMs: 30_000, signal: ctx.signal });
          if (res.exitCode !== 0 || res.timedOut) {
            return { content: res.stderr.trim() || `Archive creation failed (exit ${res.exitCode})`, isError: true };
          }
          const info = await stat(output);
          return {
            content: `Created ${format} archive: ${output} (${info.size} bytes)`,
            metadata: { source: src, output, format, size: info.size },
          };
        }

        case "extract": {
          const archive = resolveUserPath(ctx.cwd, input.archive);
          const dest = resolveUserPath(ctx.cwd, input.dest);
          const info = await stat(archive).catch(() => undefined);
          if (!info?.isFile()) return { content: `Archive file not found: ${archive}`, isError: true };
          const isTar = /(\.tar\.gz|\.tgz|\.tar)$/i.test(archive);
          const [listRes, verboseRes] = await Promise.all([
            isTar
              ? execCommand("/usr/bin/tar", ["-tf", archive], { timeoutMs: 15_000, signal: ctx.signal })
              : execCommand("/usr/bin/unzip", ["-Z1", archive], { timeoutMs: 15_000, signal: ctx.signal }),
            isTar
              ? execCommand("/usr/bin/tar", ["-tvf", archive], { timeoutMs: 15_000, signal: ctx.signal })
              : execCommand("/usr/bin/unzip", ["-Z", archive], { timeoutMs: 15_000, signal: ctx.signal }),
          ]);
          if (listRes.exitCode !== 0 || verboseRes.exitCode !== 0) {
            return {
              content: (listRes.stderr || verboseRes.stderr).trim() || `Could not inspect archive: ${archive}`,
              isError: true,
            };
          }
          const unsafe = hasUnsafeArchiveEntry(listRes.stdout.split(/\r?\n/));
          if (unsafe) {
            return { content: `Blocked unsafe archive entry path: ${unsafe}`, isError: true };
          }
          const symlinkLine = verboseRes.stdout
            .split(/\r?\n/)
            .find((line) => /^[lh][rwxstST-]{9}\s/.test(line.trim()));
          if (symlinkLine) {
            return {
              content: `Blocked archive containing symbolic or hard link entry: ${symlinkLine.trim()}`,
              isError: true,
            };
          }
          await mkdir(dest, { recursive: true });
          const extractRes = isTar
            ? await execCommand("/usr/bin/tar", ["-xf", archive, "-C", dest], { timeoutMs: 30_000, signal: ctx.signal })
            : await execCommand("/usr/bin/unzip", ["-qo", archive, "-d", dest], { timeoutMs: 30_000, signal: ctx.signal });
          if (extractRes.exitCode !== 0 || extractRes.timedOut) {
            return { content: extractRes.stderr.trim() || `Extraction failed (exit ${extractRes.exitCode})`, isError: true };
          }
          return { content: `Extracted ${archive} -> ${dest}`, metadata: { archive, dest } };
        }
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { content: error instanceof Error ? error.message : String(error), isError: true };
    }
  },
};
