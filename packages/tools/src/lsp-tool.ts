import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { LspServerStatus } from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";

const KNOWN_SERVERS: Array<{ language: string; command: string; exts: string[] }> = [
  { language: "TypeScript / JavaScript", command: "typescript-language-server", exts: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"] },
  { language: "Rust", command: "rust-analyzer", exts: [".rs"] },
  { language: "Python", command: "pyright-langserver", exts: [".py", ".pyi"] },
  { language: "Go", command: "gopls", exts: [".go"] },
];

export interface LspContextBridge {
  status?: () => Promise<LspServerStatus[] | unknown> | LspServerStatus[] | unknown;
  diagnostics?: (filePath: string) => Promise<unknown> | unknown;
  definition?: (filePath: string, line: number, character: number) => Promise<unknown> | unknown;
  references?: (filePath: string, line: number, character: number) => Promise<unknown> | unknown;
  hover?: (filePath: string, line: number, character: number) => Promise<unknown> | unknown;
  symbols?: (query: string, filePath?: string) => Promise<unknown> | unknown;
}

type LspToolContext = ToolContext & { lsp?: LspContextBridge };

const LspSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("status"),
  }),
  z.object({
    action: z.literal("diagnostics"),
    file_path: z.string().trim().min(1).max(4096),
  }),
  z.object({
    action: z.literal("definition"),
    file_path: z.string().trim().min(1).max(4096),
    line: z.number().int().min(0),
    character: z.number().int().min(0),
  }),
  z.object({
    action: z.literal("references"),
    file_path: z.string().trim().min(1).max(4096),
    line: z.number().int().min(0),
    character: z.number().int().min(0),
  }),
  z.object({
    action: z.literal("hover"),
    file_path: z.string().trim().min(1).max(4096),
    line: z.number().int().min(0),
    character: z.number().int().min(0),
  }),
  z.object({
    action: z.literal("symbols"),
    query: z.string().trim().min(1).max(400),
    file_path: z.string().trim().min(1).max(4096).optional(),
  }),
]);

function serverForFile(filePath?: string): { language: string; command: string } | undefined {
  if (!filePath) return undefined;
  const ext = extname(filePath).toLowerCase();
  const hit = KNOWN_SERVERS.find((s) => s.exts.includes(ext));
  return hit ? { language: hit.language, command: hit.command } : undefined;
}

function formatUnavailableMessage(filePath?: string, reason?: string): string {
  const server = serverForFile(filePath);
  const installedList = KNOWN_SERVERS.map((s) => `${s.command} (${Boolean(Bun.which(s.command)) ? "installed" : "not found in PATH"})`).join(", ");
  if (server) {
    const installed = Boolean(Bun.which(server.command));
    return [
      `LSP unavailable for ${server.language} (${server.command} is ${installed ? "installed but LSP bridge is not active" : "not available on PATH"}).`,
      reason ? `Details: ${reason}` : "",
      `Supported servers: ${installedList}.`,
      `Fallback: use Grep or Glob to search definitions, references, and symbols.`,
    ].filter(Boolean).join("\n");
  }
  return [
    `LSP bridge is not attached or language server is unavailable${reason ? ` (${reason})` : ""}.`,
    `Language servers checked: ${installedList}.`,
    `Fallback: use Grep or Glob to search symbols and references.`,
  ].join("\n");
}

function displayPath(cwd: string, rawPath: unknown): string {
  if (typeof rawPath !== "string" || !rawPath) return "<unknown>";
  let resolved = rawPath;
  if (rawPath.startsWith("file://")) {
    try { resolved = fileURLToPath(rawPath); } catch { resolved = rawPath.slice(7); }
  }
  const abs = isAbsolute(resolved) ? resolved : resolve(cwd, resolved);
  const rel = relative(resolve(cwd), abs);
  if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return rel;
  }
  return resolved;
}

function extractLineCol(item: Record<string, unknown>): { line?: number; col?: number } {
  if (typeof item.line === "number") {
    const col = typeof item.character === "number"
      ? item.character
      : typeof item.col === "number"
        ? item.col
        : typeof item.column === "number"
          ? item.column
          : 1;
    return { line: item.line, col };
  }
  const range = (item.range ?? (item.location as Record<string, unknown> | undefined)?.range) as
    { start?: { line?: number; character?: number } } | undefined;
  if (range?.start && typeof range.start.line === "number") {
    return {
      line: range.start.line + 1,
      col: typeof range.start.character === "number" ? range.start.character + 1 : 1,
    };
  }
  return {};
}

function formatLocationItem(cwd: string, raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return String(raw);
  const item = raw as Record<string, unknown>;
  const target = (item.location && typeof item.location === "object" ? item.location : item) as Record<string, unknown>;
  const path = displayPath(cwd, target.path ?? target.file ?? target.filePath ?? target.uri ?? item.path ?? item.file ?? item.uri);
  const { line, col } = extractLineCol(target.line !== undefined || target.range ? target : item);
  const loc = line !== undefined ? `${path}:${line}:${col ?? 1}` : path;
  const label = [
    typeof item.kind === "string" ? `[${item.kind}]` : "",
    typeof item.name === "string" ? item.name : typeof item.symbol === "string" ? item.symbol : "",
    typeof item.containerName === "string" ? `(in ${item.containerName})` : "",
    typeof item.signature === "string" ? item.signature : "",
    typeof item.preview === "string" ? item.preview : typeof item.text === "string" ? item.text : typeof item.detail === "string" ? item.detail : "",
  ].filter(Boolean).join(" ");
  return label ? `${loc}  ${label}` : loc;
}

function formatDiagnosticsList(cwd: string, raw: unknown, fallbackPath?: string): string {
  if (typeof raw === "string") return raw.trim() || "No diagnostics.";
  const items = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && Array.isArray((raw as { diagnostics?: unknown[] }).diagnostics))
      ? (raw as { diagnostics: unknown[] }).diagnostics
      : null;
  if (!items) return JSON.stringify(raw, null, 2);
  if (items.length === 0) return "No diagnostics.";
  return items.slice(0, 80).map((d) => {
    if (typeof d === "string") return d;
    const obj = d as Record<string, unknown>;
    const rawPath = obj.path ?? obj.file ?? obj.uri ?? fallbackPath;
    const path = rawPath ? displayPath(cwd, rawPath) : "";
    const { line, col } = extractLineCol(obj);
    const loc = path ? (line !== undefined ? `${path}:${line}:${col ?? 1}` : path) : (line !== undefined ? `line ${line}:${col ?? 1}` : "");
    const sev = typeof obj.severity === "string" ? `[${obj.severity}] ` : "";
    const msg = typeof obj.message === "string" ? obj.message : JSON.stringify(obj);
    return `${loc ? loc + "  " : ""}${sev}${msg}`;
  }).join("\n");
}

function formatHoverResult(raw: unknown): string {
  if (raw === null || raw === undefined) return "No hover information available at this position.";
  if (typeof raw === "string") return raw.trim() || "No hover information available at this position.";
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const text = obj.contents ?? obj.text ?? obj.signature ?? obj.detail ?? obj.markdown;
    if (typeof text === "string") return text.trim() || "No hover information available at this position.";
    if (Array.isArray(text)) return text.map((t) => (typeof t === "string" ? t : JSON.stringify(t))).join("\n\n");
    return JSON.stringify(obj, null, 2);
  }
  return String(raw);
}

function formatStatusList(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return JSON.stringify(raw, null, 2);
  if (raw.length === 0) return "No language servers configured.";
  return (raw as LspServerStatus[]).map((s) =>
    `${s.command} (${s.language}): ${s.running ? "running" : s.available ? "available (stopped)" : "unavailable"}${s.root ? ` · root ${s.root}` : ""}${s.error ? ` · ${s.error}` : ""}`,
  ).join("\n");
}

export const LspTool: ToolDefinition<typeof LspSchema> = {
  name: "Lsp",
  description: "Query Language Server Protocol (LSP) status, file diagnostics, go-to-definition, references, hover types, and workspace/document symbols.",
  schema: LspSchema,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const extCtx = ctx as LspToolContext;
    const filePath = "file_path" in input && input.file_path ? resolve(ctx.cwd, input.file_path) : undefined;

    if (!extCtx.lsp) {
      if (input.action === "status") {
        const lines = KNOWN_SERVERS.map((s) =>
          `${s.command} (${s.language}): ${Bun.which(s.command) ? "installed in PATH (LSP runtime not attached)" : "not installed"}`,
        );
        return {
          content: `${lines.join("\n")}\n\nLSP bridge is not attached in this runtime. Use Grep/Glob as fallback.`,
        };
      }
      return {
        content: formatUnavailableMessage(filePath),
        isError: true,
      };
    }

    try {
      switch (input.action) {
        case "status": {
          if (!extCtx.lsp.status) {
            return { content: formatUnavailableMessage(undefined, "status method not provided"), isError: false };
          }
          const status = await extCtx.lsp.status();
          return { content: formatStatusList(status), metadata: { status } };
        }

        case "diagnostics": {
          if (!extCtx.lsp.diagnostics) {
            return { content: formatUnavailableMessage(filePath, "diagnostics method not available"), isError: true };
          }
          const res = await extCtx.lsp.diagnostics(filePath!);
          return { content: formatDiagnosticsList(ctx.cwd, res, filePath) };
        }

        case "definition": {
          if (!extCtx.lsp.definition) {
            return { content: formatUnavailableMessage(filePath, "definition method not available"), isError: true };
          }
          const res = await extCtx.lsp.definition(filePath!, input.line, input.character);
          if (typeof res === "string") return { content: res };
          const list = Array.isArray(res) ? res : res ? [res] : [];
          return {
            content: list.length ? list.slice(0, 50).map((item) => formatLocationItem(ctx.cwd, item)).join("\n") : "No definition found.",
            metadata: { count: list.length },
          };
        }

        case "references": {
          if (!extCtx.lsp.references) {
            return { content: formatUnavailableMessage(filePath, "references method not available"), isError: true };
          }
          const res = await extCtx.lsp.references(filePath!, input.line, input.character);
          if (typeof res === "string") return { content: res };
          const list = Array.isArray(res) ? res : [];
          const capped = list.slice(0, 80);
          return {
            content: capped.length
              ? capped.map((item) => formatLocationItem(ctx.cwd, item)).join("\n")
                + (list.length > capped.length ? `\n... (${list.length - capped.length} more references)` : "")
              : "No references found.",
            metadata: { count: list.length },
          };
        }

        case "hover": {
          if (!extCtx.lsp.hover) {
            return { content: formatUnavailableMessage(filePath, "hover method not available"), isError: true };
          }
          const res = await extCtx.lsp.hover(filePath!, input.line, input.character);
          return { content: formatHoverResult(res) };
        }

        case "symbols": {
          if (!extCtx.lsp.symbols) {
            return { content: formatUnavailableMessage(filePath, "symbols method not available"), isError: true };
          }
          const res = await extCtx.lsp.symbols(input.query, filePath);
          if (typeof res === "string") return { content: res };
          const list = Array.isArray(res) ? res : [];
          const capped = list.slice(0, 80);
          return {
            content: capped.length
              ? capped.map((item) => formatLocationItem(ctx.cwd, item)).join("\n")
              : `No symbols matched "${input.query}".`,
            metadata: { count: list.length },
          };
        }
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      return {
        content: formatUnavailableMessage(filePath, msg),
        isError: true,
      };
    }
  },
};
