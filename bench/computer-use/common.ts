import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface EnvironmentSnapshot {
  capturedAt: string;
  os: string;
  osVersion: string;
  chip: string;
  ramBytes: number;
  powerMode: string;
  bunVersion: string;
  browserExecutable: string;
  browserVersion: string;
  gitHead: string;
  dirtySourceHash: string;
  seed: number;
  network: "loopback-only";
}

export interface DistributionSummary {
  n: number;
  mean: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  p99Sufficient: boolean;
}

export interface SuccessRateCI {
  successes: number;
  total: number;
  rate: number;
  ci95Low: number;
  ci95High: number;
}

function safeExec(cmd: string, args: string[], cwd?: string): string {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", timeout: 5_000 }).trim();
  } catch {
    return "unknown";
  }
}

export function computeDirtySourceHash(repoRoot: string): string {
  const hash = createHash("sha256");
  const head = safeExec("git", ["rev-parse", "HEAD"], repoRoot);
  hash.update(`HEAD:${head}\n`);
  const statusOut = safeExec("git", ["status", "--porcelain"], repoRoot);
  const lines = statusOut.split("\n").map((l) => l.trimEnd()).filter(Boolean).sort();
  for (const line of lines) {
    const rel = line.slice(3).replace(/^"|"$/g, "");
    if (!rel || rel.startsWith("bench/computer-use/results/")) continue;
    hash.update(line + "\n");
    const abs = join(repoRoot, rel);
    if (existsSync(abs)) {
      try {
        hash.update(readFileSync(abs));
      } catch {
        // ignore unreadable/directory entries
      }
    }
  }
  return hash.digest("hex");
}

export function collectEnvironmentInfo(repoRoot: string, seed: number, browserPath = ""): EnvironmentSnapshot {
  const osName = safeExec("sw_vers", ["-productName"]);
  const osVer = safeExec("sw_vers", ["-productVersion"]);
  const osBuild = safeExec("sw_vers", ["-buildVersion"]);
  const chip = safeExec("sysctl", ["-n", "machdep.cpu.brand_string"]);
  const ramRaw = safeExec("sysctl", ["-n", "hw.memsize"]);
  const powerRaw = safeExec("pmset", ["-g", "batt"]);
  const powerMode = powerRaw.includes("AC Power") ? "AC Power" : powerRaw.includes("Battery Power") ? "Battery Power" : "unknown";
  const gitHead = safeExec("git", ["rev-parse", "--short", "HEAD"], repoRoot);
  const browserVersion = browserPath ? safeExec(browserPath, ["--version"]) : "unknown";

  return {
    capturedAt: new Date().toISOString(),
    os: process.platform,
    osVersion: `${osName} ${osVer} (${osBuild})`.trim(),
    chip,
    ramBytes: Number(ramRaw) || 0,
    powerMode,
    bunVersion: Bun.version,
    browserExecutable: browserPath || "auto",
    browserVersion,
    gitHead,
    dirtySourceHash: computeDirtySourceHash(repoRoot),
    seed,
    network: "loopback-only",
  };
}

export function nearestRankPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function summarizeSamples(values: readonly number[]): DistributionSummary {
  if (values.length === 0) {
    return { n: 0, mean: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, p99Sufficient: false };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    mean: Number((sum / sorted.length).toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    p50: nearestRankPercentile(sorted, 50),
    p95: nearestRankPercentile(sorted, 95),
    p99: nearestRankPercentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    p99Sufficient: sorted.length >= 1000,
  };
}

export function wilsonInterval95(successes: number, total: number): SuccessRateCI {
  if (total <= 0) {
    return { successes: 0, total: 0, rate: 0, ci95Low: 0, ci95High: 0 };
  }
  const z = 1.959963984540054;
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    successes,
    total,
    rate: Number(p.toFixed(4)),
    ci95Low: Number(Math.max(0, center - half).toFixed(4)),
    ci95High: Number(Math.min(1, center + half).toFixed(4)),
  };
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function getFrontmostAppSignature(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    return execFileSync("lsappinfo", ["front"], { encoding: "utf8", timeout: 1500 }).trim();
  } catch {
    return null;
  }
}
