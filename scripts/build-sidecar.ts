import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const host = Bun.spawnSync(["rustc", "-vV"]);
const target = process.env.CHORUX_BUILD_TARGET ||
  /^host: (\S+)$/m.exec(host.stdout.toString())?.[1];

const targets: Record<string, string> = {
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
  "x86_64-pc-windows-msvc": "bun-windows-x64-baseline",
  "aarch64-pc-windows-msvc": "bun-windows-arm64",
  "x86_64-unknown-linux-gnu": "bun-linux-x64-baseline",
  "aarch64-unknown-linux-gnu": "bun-linux-arm64",
};
const bunTarget = target && targets[target];
if (!target || !bunTarget) throw new Error(`Unsupported sidecar target: ${target ?? "unknown"}`);

const directory = join(root, "apps", "desktop", "src-tauri", "binaries");
mkdirSync(directory, { recursive: true });
const suffix = target.includes("-windows-") ? ".exe" : "";
const output = join(directory, `chorux-server-${target}${suffix}`);
const build = Bun.spawnSync([
  process.execPath, "build", "--compile", `--target=${bunTarget}`, "--root", ".",
  "--define", "CHORUX_COMPILED_SIDECAR=true", "--outfile", output,
  "apps/server/src/index.ts", "packages/tools/src/file-search-worker.ts", "apps/server/src/stall-monitor-worker.ts",
], { cwd: root, stdout: "inherit", stderr: "inherit" });
process.exitCode = build.exitCode;
