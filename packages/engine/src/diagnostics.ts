import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

const TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const MAX_DIAGNOSTICS_CHARS = 2000;
const DIAGNOSTICS_TIMEOUT_MS = 2500;

function findNearestUp(startDir: string, rootDir: string, filename: string): string | null {
  let dir = resolve(startDir);
  const root = resolve(rootDir);
  while (true) {
    const candidate = join(dir, filename);
    if (existsSync(candidate)) return candidate;
    if (dir === root || dir === dirname(dir)) break;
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
    if (dir === root || dir === dirname(dir)) break;
    dir = dirname(dir);
  }
  return null;
}

function execBounded(cmd: string, args: string[], cwd: string, timeoutMs = DIAGNOSTICS_TIMEOUT_MS): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
      resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
    const timer = setTimeout(() => {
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
 * Always bounded by a short timeout so slow toolchains never stall the loop.
 */
export async function checkFileDiagnostics(cwd: string, filePath: string, content: string): Promise<string | null> {
  const abs = resolve(cwd, filePath);
  const ext = extname(abs).toLowerCase();

  if (ext === ".json") {
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      return `JSON syntax error in ${relative(cwd, abs) || filePath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (TS_EXTS.has(ext)) {
    const tsconfig = findNearestUp(dirname(abs), cwd, "tsconfig.json");
    const tscBin = findTscBin(dirname(abs), cwd);
    if (!tsconfig || !tscBin) return null;
    const projectDir = dirname(tsconfig);
    const relFromProject = relative(projectDir, abs).replace(/\\/g, "/");
    const relFromCwd = relative(cwd, abs).replace(/\\/g, "/");
    const { stdout, stderr } = await execBounded(
      tscBin,
      ["--noEmit", "--pretty", "false", "--project", tsconfig],
      projectDir,
    );
    const lines = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && (l.startsWith(relFromProject + "(") || l.startsWith(relFromCwd + "(") || l.startsWith(abs + "(")));
    if (lines.length === 0) return null;
    return trimDiagnostics(lines.slice(0, 12).join("\n"));
  }

  if (ext === ".py") {
    const { code, stderr } = await execBounded("python3", ["-m", "py_compile", abs], cwd, 1500);
    if (code === 0) return null;
    return trimDiagnostics(stderr);
  }

  return null;
}
