import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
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
if (build.exitCode !== 0) {
  process.exitCode = build.exitCode;
  process.exit(build.exitCode ?? 1);
}

// On macOS targets, also compile the native Swift chorux-ax-helper sidecar so
// Glide and the MacBook Notch Dynamic Island ship inside every DMG.
if (target.endsWith("-apple-darwin") && process.platform === "darwin") {
  const swiftArch = target.startsWith("x86_64-") ? "x86_64" : "arm64";
  const axDir = join(root, "apps", "desktop", "native", "ChoruxAX");
  console.log(`[build-sidecar] Building chorux-ax-helper (${swiftArch})...`);
  const swiftBuild = Bun.spawnSync(
    ["swift", "build", "-c", "release", "--arch", swiftArch],
    { cwd: axDir, stdout: "inherit", stderr: "inherit" },
  );
  if (swiftBuild.exitCode !== 0) {
    throw new Error(`swift build failed for chorux-ax-helper (${swiftArch}) with exit code ${swiftBuild.exitCode}`);
  }
  const binPathProc = Bun.spawnSync(
    ["swift", "build", "-c", "release", "--arch", swiftArch, "--show-bin-path"],
    { cwd: axDir, stdout: "pipe", stderr: "inherit" },
  );
  if (binPathProc.exitCode !== 0) {
    throw new Error(`swift build --show-bin-path failed for ${swiftArch}`);
  }
  const binDir = binPathProc.stdout.toString().trim();
  const builtHelper = join(binDir, "chorux-ax-helper");
  if (!existsSync(builtHelper)) {
    throw new Error(`Expected chorux-ax-helper at ${builtHelper} after swift build`);
  }
  const helperDest = join(directory, `chorux-ax-helper-${target}`);
  copyFileSync(builtHelper, helperDest);
  chmodSync(helperDest, 0o755);
  console.log(`[build-sidecar] Copied ${helperDest}`);
}
