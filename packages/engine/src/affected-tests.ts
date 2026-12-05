import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

export interface AffectedTestsReport {
  changedFiles: string[];
  testFiles: string[];
  runner: "bun" | "vitest" | "pytest" | "unknown";
  suggestedCommand: string | null;
}

const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|py))$/i;

function gitChangedFiles(root: string): string[] {
  try {
    const stdout = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1500,
    });
    const out: string[] = [];
    for (const entry of stdout.split("\0")) {
      if (entry.length < 4) continue;
      let rel = entry.slice(3).trim();
      const arrow = rel.indexOf(" -> ");
      if (arrow >= 0) rel = rel.slice(arrow + 4).trim();
      if (rel) out.push(rel.replace(/\\/g, "/"));
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

function candidateTestsForFile(root: string, relFile: string): string[] {
  const cleaned = relFile.replace(/\\/g, "/").replace(/^\/+/, "");
  const abs = resolve(root, cleaned);
  if (!insideRoot(root, abs)) return [];
  if (TEST_FILE_RE.test(cleaned) && existsSync(abs)) {
    return [cleaned];
  }

  const ext = extname(cleaned);
  const stem = basename(cleaned, ext);
  const dir = dirname(cleaned);
  const parentDir = dirname(dir);
  const candidates = new Set<string>();

  if ([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"].includes(ext)) {
    for (const testExt of [".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx", ".test.js", ".spec.js"]) {
      candidates.add(join(dir, `${stem}${testExt}`));
      candidates.add(join(dir, "__tests__", `${stem}${testExt}`));
      if (basename(dir) === "src") {
        candidates.add(join(parentDir, "test", `${stem}${testExt}`));
        candidates.add(join(parentDir, "tests", `${stem}${testExt}`));
      }
      candidates.add(join(parentDir, "test", `${stem}${testExt}`));
    }
  } else if (ext === ".py") {
    candidates.add(join(dir, `test_${stem}.py`));
    candidates.add(join(dir, `${stem}_test.py`));
    candidates.add(join(parentDir, "tests", `test_${stem}.py`));
    candidates.add(join(parentDir, "test", `test_${stem}.py`));
  }

  const existing: string[] = [];
  for (const cand of candidates) {
    const full = resolve(root, cand);
    if (insideRoot(root, full) && existsSync(full)) {
      existing.push(cand.replace(/\\/g, "/"));
    }
  }
  return existing;
}

function detectRunner(root: string, testFiles: string[]): AffectedTestsReport["runner"] {
  if (testFiles.some((f) => f.endsWith(".py"))) return "pytest";
  if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bunfig.toml"))) {
    return "bun";
  }
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkgText = readFileSync(pkgPath, "utf8");
      if (pkgText.includes("vitest")) return "vitest";
      if (pkgText.includes("bun test")) return "bun";
    } catch { /* ignore */ }
  }
  return testFiles.length ? "bun" : "unknown";
}

function shellQuote(value: string): string {
  return /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Map modified workspace files (or an explicit list) to directly affected test files
 * and propose a targeted, fast verification command.
 */
export function findAffectedTests(cwd: string, changedFiles?: string[]): AffectedTestsReport {
  let root: string;
  try {
    root = realpathSync(resolve(cwd));
  } catch {
    return { changedFiles: [], testFiles: [], runner: "unknown", suggestedCommand: null };
  }

  const changed = changedFiles ? [...new Set(changedFiles)] : gitChangedFiles(root);
  const found = new Set<string>();
  for (const file of changed) {
    for (const hit of candidateTestsForFile(root, file)) {
      found.add(hit);
    }
  }
  const testFiles = [...found].sort().slice(0, 24);
  const runner = detectRunner(root, testFiles);
  let suggestedCommand: string | null = null;
  if (testFiles.length > 0) {
    const joined = testFiles.map(shellQuote).join(" ");
    if (runner === "bun") suggestedCommand = `bun test ${joined}`;
    else if (runner === "vitest") suggestedCommand = `npx vitest run ${joined}`;
    else if (runner === "pytest") suggestedCommand = `pytest ${joined}`;
  }
  return { changedFiles: changed, testFiles, runner, suggestedCommand };
}
