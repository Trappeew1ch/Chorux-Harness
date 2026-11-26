import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { evidenceFreshness, sha256, workCompleted, type WorkRun } from "@chorux/core";
import type { Storage } from "@chorux/storage";

export interface ProjectCheck {
  cwd: string;
  command: string;
  kind: "test" | "lint" | "typecheck" | "build";
  ecosystem: "javascript" | "python" | "rust" | "go";
}

interface ProjectProfile {
  signature: string;
  commands: string[];
  targets: ProjectCheck[];
  files: string[];
  checks: string[];
}

interface PackageManifest {
  packageManager?: string;
  scripts?: Record<string, unknown>;
  workspaces?: string[] | { packages?: string[] };
}

function projectKey(cwd: string) {
  return "project-profile:" + sha256(cwd);
}

const JS_FILES = ["package.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"];
const PY_FILES = ["pyproject.toml", "pytest.ini", "uv.lock", "poetry.lock", "tox.ini", "requirements-test.txt", "requirements-dev.txt"];
const CONFIG = [...JS_FILES, ...PY_FILES, "Cargo.toml", "go.mod", "tests", "test"];

function readConfig(path: string): string {
  try {
    const entry = lstatSync(path);
    if (entry.isFile() && entry.size <= 256_000) return readFileSync(path, "utf8");
  } catch { /* Missing configuration is common. */ }
  return "";
}

function packageManifest(cwd: string): PackageManifest {
  try {
    const parsed = JSON.parse(readConfig(join(cwd, "package.json"))) as PackageManifest;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function workspacePatterns(cwd: string, root: PackageManifest): Array<{ pattern: string; filename: string }> {
  const js = Array.isArray(root.workspaces) ? root.workspaces : root.workspaces?.packages;
  let python: unknown;
  try {
    const config = Bun.TOML.parse(readConfig(join(cwd, "pyproject.toml"))) as { tool?: { uv?: { workspace?: { members?: unknown } } } };
    python = config.tool?.uv?.workspace?.members;
  } catch { /* The config can be temporarily incomplete while being edited. */ }

  function entries(raw: unknown, filename: string) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 16).flatMap((pattern: unknown) =>
      typeof pattern === "string" && /^[a-z0-9_.@/-]+\*?$/i.test(pattern)
        && !pattern.split("/").some((part) => part === "." || part === ".." || part === "node_modules")
        && !pattern.startsWith("/") ? [{ pattern, filename }] : []);
  }
  return [...entries(js, "package.json"), ...entries(python, "pyproject.toml")];
}

function roots(cwd: string, root: PackageManifest): string[] {
  const directories = new Set(["."]);
  for (const { pattern, filename } of workspacePatterns(cwd, root)) {
    try {
      for (const path of new Bun.Glob(`${pattern}/${filename}`).scanSync({ cwd, followSymlinks: false, onlyFiles: true })) {
        if (directories.size >= 49) return [...directories].sort();
        directories.add(dirname(path));
      }
    } catch { /* Nested project discovery is best effort. */ }
  }
  return [...directories].sort();
}

function packageRunner(cwd: string, manifest: PackageManifest, inherited?: string): string {
  const declared = typeof manifest.packageManager === "string" ? manifest.packageManager.split("@")[0] : "";
  if (["bun", "npm", "pnpm", "yarn"].includes(declared)) return declared;
  if (["bun.lock", "bun.lockb"].some((name) => existsSync(join(cwd, name)))) return "bun";
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  if (existsSync(join(cwd, "package-lock.json"))) return "npm";
  return inherited ?? "npm";
}

function directoryChecks(cwd: string, here: string, manifest: PackageManifest, inheritedRunner?: string): ProjectCheck[] {
  const local = join(cwd, here);
  const runner = packageRunner(local, manifest, inheritedRunner);
  const checks: ProjectCheck[] = [];
  for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
    const kind = name.split(":")[0] as ProjectCheck["kind"];
    if (["test", "lint", "typecheck", "build"].includes(kind) && /^(?:test|lint|typecheck|build)(?::[\w-]+)?$/.test(name)
        && typeof command === "string" && command.trim()) {
      checks.push({ cwd: here, kind, ecosystem: "javascript", command: runner + " run " + name });
    }
  }
  const pyproject = readConfig(join(local, "pyproject.toml"));
  const uv = existsSync(join(local, "uv.lock")) || (here !== "." && existsSync(join(cwd, "uv.lock")));
  const pytest = existsSync(join(local, "pytest.ini")) || /(?:\[tool\.pytest(?:\.|\])|[\s"']pytest(?:[<=>~!\s"']))/.test(pyproject)
    || ["requirements-test.txt", "requirements-dev.txt"].some((name) => /^pytest\b/m.test(readConfig(join(local, name))));
  if (pytest) {
    const command = uv ? "uv run --locked pytest"
      : existsSync(join(local, "poetry.lock")) ? "poetry run pytest" : "python3 -m pytest";
    checks.push({ cwd: here, kind: "test", ecosystem: "python", command });
  }
  if (/^\[tool\.ruff(?:\.|\])/m.test(pyproject)) {
    checks.push({ cwd: here, kind: "lint", ecosystem: "python",
      command: uv ? "uv run --locked ruff check ." : "ruff check ." });
  }
  if (existsSync(join(local, "Cargo.toml"))) checks.push({ cwd: here, kind: "test", ecosystem: "rust", command: "cargo test" });
  if (existsSync(join(local, "go.mod"))) checks.push({ cwd: here, kind: "test", ecosystem: "go", command: "go test ./..." });
  return checks;
}

export function projectProfile(storage: Storage, cwd: string): ProjectProfile {
  const root = packageManifest(cwd);
  const directories = roots(cwd, root);
  const versions = directories.flatMap((folder) => CONFIG.flatMap((name) => {
    try {
      const entry = lstatSync(join(cwd, folder, name));
      return [[folder, name, entry.ctimeMs, entry.mtimeMs, entry.size]];
    } catch { return []; }
  }));
  const signature = sha256(JSON.stringify([2, versions]));
  const previous = storage.getKV<ProjectProfile | null>(projectKey(cwd), null);
  if (previous?.signature === signature && Array.isArray(previous.targets)) return previous;
  const runner = packageRunner(cwd, root);
  const targets = directories.flatMap((folder) => directoryChecks(cwd, folder,
    folder === "." ? root : packageManifest(join(cwd, folder)), runner)).slice(0, 120);
  const commands = targets.filter((check) => check.cwd === ".").map((check) => check.command);
  for (const name of ["dev", "start"]) {
    if (typeof root.scripts?.[name] === "string") commands.push(runner + " run " + name);
  }
  const profile = { signature, commands: commands.slice(0, 10), targets, files: previous?.files ?? [], checks: [] };
  storage.setKV(projectKey(cwd), profile);
  return profile;
}

export function affectedProjectChecks(profile: ProjectProfile, files: readonly string[]): ProjectCheck[] {
  const explicit = new Set<string>();
  const directories = [...new Set(profile.targets.map((check) => check.cwd).filter((cwd) => cwd !== "."))]
    .sort((a, b) => b.length - a.length);
  let sharedConfigChanged = false;
  for (const raw of files) {
    const file = raw.replace(/^\.\//, "");
    if ((CONFIG.includes(file) || /^(?:tsconfig(?:\.[\w-]+)?\.json|\.gitignore)$/.test(file))) sharedConfigChanged = true;
    explicit.add(directories.find((cwd) => file.startsWith(cwd + "/")) ?? ".");
  }
  const selected = sharedConfigChanged ? profile.targets : files.length
    ? profile.targets.filter((check) => explicit.has(check.cwd))
    : profile.targets.filter((check) => check.cwd === ".");
  const rank = { test: 0, typecheck: 1, lint: 2, build: 3 } as const;
  return [...(selected.length ? selected : profile.targets)].sort((a, b) => rank[a.kind] - rank[b.kind]).slice(0, 12);
}

export function verificationTargets(storage: Storage, cwd: string, files: readonly string[]): string {
  const targets = affectedProjectChecks(projectProfile(storage, cwd), files);
  if (!targets.length) return "";
  return "Project verification targets (working directory → direct command):\n"
    + targets.map((target) => `- ${target.cwd} → ${target.command}`).join("\n")
    + "\nChange folders with a separate Bash call when needed. Run each check directly so its own exit code is retained.";
}

export function learnProjectProfile(storage: Storage, cwd: string, work: WorkRun): void {
  if (!workCompleted(work.state) || !work.files.length) return;
  const profile = projectProfile(storage, cwd);
  storage.setKV(projectKey(cwd), {
    ...profile,
    files: [...new Set([...work.files.map((file) => file.startsWith("/") ? relative(cwd, file) : file), ...profile.files])].slice(0, 8),
    checks: [...new Set(work.evidence.filter((entry) => evidenceFreshness(entry, work) === "current" && entry.status === "passed").map((entry) => entry.label))],
  } satisfies ProjectProfile);
}
