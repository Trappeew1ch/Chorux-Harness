import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import type { LspDiagnostic, LspManager } from "./lsp";

const TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const MAX_DIAGNOSTICS_CHARS = 2000;
const DIAGNOSTICS_TIMEOUT_MS = 2500;
const TSC_OR_LSP_LINE_RE = /^.+\((\d+),(\d+)\):\s*(error|warning|info|hint)\s*([^:]*):\s*(.+)$/i;

export type DiagnosticResult = string | null;

export interface CheckFileDiagnosticsOptions {
  lsp?: LspManager;
  baselineKeys?: Set<string>;
}

function severityLabel(severity?: number): string {
  if (severity === 2) return "warning";
  if (severity === 3) return "info";
  if (severity === 4) return "hint";
  return "error";
}

function isReportableSeverity(severity?: number): boolean {
  return severity === undefined || severity <= 2;
}

function normalizeCode(code?: string | number): string {
  if (code === undefined) return "";
  return String(code).trim().replace(/^TS(?=\d+$)/i, "");
}

/** Build a stable signature key for an LSP diagnostic for diff-only baseline filtering. */
export function lspDiagnosticSignature(diag: LspDiagnostic): string {
  const line = diag.range.start.line + 1;
  const sev = severityLabel(diag.severity);
  const code = normalizeCode(diag.code);
  const msg = diag.message.trim().replace(/\s+/g, " ");
  return `${line}|${sev}|${code}|${msg}`;
}

/** Build a stable signature key from a formatted diagnostic line or compiler output block. */
export function lineDiagnosticSignature(text: string): string {
  const trimmed = text.trim();
  const match = TSC_OR_LSP_LINE_RE.exec(trimmed);
  if (match) {
    const lineNum = match[1];
    const sev = match[3].toLowerCase();
    const code = normalizeCode(match[4]);
    const msg = match[5].trim().replace(/\s+/g, " ");
    return `${lineNum}|${sev}|${code}|${msg}`;
  }
  return trimmed.replace(/\s+/g, " ");
}

function formatLspDiagnostic(relPath: string, diag: LspDiagnostic): string {
  const line = diag.range.start.line + 1;
  const col = diag.range.start.character + 1;
  const sev = severityLabel(diag.severity);
  const code = diag.code !== undefined ? ` ${diag.code}` : "";
  const source = !code && diag.source ? ` (${diag.source})` : "";
  return `${relPath}(${line},${col}): ${sev}${code}${source}: ${diag.message}`;
}

/**
 * Tracks per-file initial diagnostic signatures captured prior to edits so subsequent
 * `checkFileDiagnostics` calls can surface only newly introduced diagnostics.
 */
export class DiagnosticBaselineTracker {
  private readonly baselines = new Map<string, Set<string>>();

  constructor(private readonly defaultCwd: string = process.cwd()) {}

  private keyFor(filePath: string, cwd?: string): string {
    return resolve(cwd ?? this.defaultCwd, filePath);
  }

  /**
   * Capture initial diagnostic signatures for a file before edits.
   * Preserves the existing baseline for that file unless `options.force` is true.
   */
  async capture(
    cwd: string,
    filePath: string,
    content: string,
    options?: { lsp?: LspManager; force?: boolean },
  ): Promise<Set<string>> {
    const key = this.keyFor(filePath, cwd);
    const existing = this.baselines.get(key);
    if (existing && !options?.force) return existing;

    const abs = resolve(cwd, filePath);
    if (extname(abs).toLowerCase() !== ".json" && options?.lsp?.supportsFile(abs) && options.lsp.isAvailableForFile(abs)) {
      try {
        const diags = await options.lsp.diagnostics(abs, content);
        return this.record(abs, diags, cwd);
      } catch {
        // fall back to CLI compiler check below
      }
    }

    const raw = await checkFileDiagnostics(cwd, abs, content);
    return this.record(abs, raw, cwd);
  }

  /** Synchronously record baseline signatures from LSP diagnostics or formatted output text. */
  record(filePath: string, diagnostics: LspDiagnostic[] | string | null, cwd?: string): Set<string> {
    const key = this.keyFor(filePath, cwd);
    const set = new Set<string>();
    if (Array.isArray(diagnostics)) {
      for (const diag of diagnostics) {
        if (!isReportableSeverity(diag.severity)) continue;
        set.add(lspDiagnosticSignature(diag));
      }
    } else if (typeof diagnostics === "string" && diagnostics.trim()) {
      const lines = diagnostics.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const allStructured = lines.length > 0 && lines.every((l) => TSC_OR_LSP_LINE_RE.test(l));
      if (allStructured) {
        for (const line of lines) set.add(lineDiagnosticSignature(line));
      } else {
        set.add(lineDiagnosticSignature(diagnostics));
        for (const line of lines) {
          if (TSC_OR_LSP_LINE_RE.test(line)) set.add(lineDiagnosticSignature(line));
        }
      }
    }
    this.baselines.set(key, set);
    return set;
  }

  /** Return recorded baseline keys for `filePath`, if captured. */
  get(filePath: string, cwd?: string): Set<string> | undefined {
    return this.baselines.get(this.keyFor(filePath, cwd));
  }

  /** Whether a baseline has been recorded for `filePath`. */
  has(filePath: string, cwd?: string): boolean {
    return this.baselines.has(this.keyFor(filePath, cwd));
  }

  /** Filter LSP diagnostics to only those absent from the file's recorded baseline. */
  filterLsp(filePath: string, diagnostics: LspDiagnostic[], cwd?: string): LspDiagnostic[] {
    const baseline = this.get(filePath, cwd);
    if (!baseline || baseline.size === 0) return diagnostics.filter((d) => isReportableSeverity(d.severity));
    return diagnostics.filter((d) => isReportableSeverity(d.severity) && !baseline.has(lspDiagnosticSignature(d)));
  }

  /** Clear recorded baseline for a single file or for all files. */
  clear(filePath?: string, cwd?: string): void {
    if (filePath === undefined) {
      this.baselines.clear();
      return;
    }
    this.baselines.delete(this.keyFor(filePath, cwd));
  }
}

function findNearestUp(startDir: string, rootDir: string, filename: string): string | null {
  let dir = resolve(startDir);
  const root = resolve(rootDir);
  while (true) {
    const candidate = join(dir, filename);
    if (existsSync(candidate)) return candidate;
    if (dir === root || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return null;
}

function findTscBin(startDir: string, rootDir: string): string | null {
  let dir = resolve(startDir);
  const root = resolve(rootDir);
  while (true) {
    const candidate = join(dir, "node_modules", ".bin", "tsc");
    if (existsSync(candidate)) return candidate;
    if (dir === root || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return null;
}

const TSC_TIMEOUT_BACKOFF_MS = 5 * 60_000;
const timedOutTscProjects = new Map<string, number>();

function execBounded(cmd: string, args: string[], cwd: string, timeoutMs = DIAGNOSTICS_TIMEOUT_MS): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    let timedOut = false;
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
      resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.on("exit", () => clearTimeout(timer));
  });
}

function trimDiagnostics(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_DIAGNOSTICS_CHARS) return trimmed;
  return trimmed.slice(0, MAX_DIAGNOSTICS_CHARS) + "\n… (diagnostics truncated)";
}

/**
 * Lightweight post-write diagnostics for Edit/Write tool calls.
 * Supports optional LSP-backed checking and diff-only baseline filtering while staying
 * bounded by short timeouts and backwards-compatible with 3-argument callers.
 */
export async function checkFileDiagnostics(
  cwd: string,
  filePath: string,
  content: string,
  options?: CheckFileDiagnosticsOptions,
): Promise<DiagnosticResult> {
  const abs = resolve(cwd, filePath);
  const ext = extname(abs).toLowerCase();
  const relDisplay = relative(cwd, abs).replace(/\\/g, "/") || filePath;
  const baseline = options?.baselineKeys;

  if (ext === ".json") {
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      const msg = `JSON syntax error in ${relative(cwd, abs) || filePath}: ${err instanceof Error ? err.message : String(err)}`;
      if (baseline?.has(lineDiagnosticSignature(msg))) return null;
      return msg;
    }
  }

  if (options?.lsp && options.lsp.supportsFile(abs) && options.lsp.isAvailableForFile(abs)) {
    try {
      const rawDiags = await options.lsp.diagnostics(abs, content);
      const filtered = rawDiags.filter((diag) => {
        if (!isReportableSeverity(diag.severity)) return false;
        if (baseline?.has(lspDiagnosticSignature(diag))) return false;
        return true;
      });
      if (filtered.length === 0) return null;
      return trimDiagnostics(filtered.slice(0, 12).map((d) => formatLspDiagnostic(relDisplay, d)).join("\n"));
    } catch {
      // fall back to CLI compiler checks if LSP errors or times out
    }
  }

  if (TS_EXTS.has(ext)) {
    const tsconfig = findNearestUp(dirname(abs), cwd, "tsconfig.json");
    const tscBin = findTscBin(dirname(abs), cwd);
    if (!tsconfig || !tscBin) return null;
    const lastTimeout = timedOutTscProjects.get(tsconfig);
    if (lastTimeout && Date.now() - lastTimeout < TSC_TIMEOUT_BACKOFF_MS) return null;
    const projectDir = dirname(tsconfig);
    const relFromProject = relative(projectDir, abs).replace(/\\/g, "/");
    const relFromCwd = relative(cwd, abs).replace(/\\/g, "/");
    const { stdout, stderr, timedOut } = await execBounded(
      tscBin,
      ["--noEmit", "--pretty", "false", "--project", tsconfig],
      projectDir,
    );
    if (timedOut) {
      timedOutTscProjects.set(tsconfig, Date.now());
      return null;
    }
    const lines = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && (l.startsWith(relFromProject + "(") || l.startsWith(relFromCwd + "(") || l.startsWith(abs + "(")))
      .filter((l) => !baseline?.has(lineDiagnosticSignature(l)));
    if (lines.length === 0) return null;
    return trimDiagnostics(lines.slice(0, 12).join("\n"));
  }

  if (ext === ".py") {
    const { code, stderr } = await execBounded("python3", ["-m", "py_compile", abs], cwd, 1500);
    if (code === 0) return null;
    if (baseline?.has(lineDiagnosticSignature(stderr))) return null;
    return trimDiagnostics(stderr);
  }

  return null;
}
