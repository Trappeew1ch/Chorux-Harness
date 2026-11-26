import { accessSync, constants, existsSync } from "node:fs";
import {
  buildSandboxEnvironment,
  canonicalizeSandboxPolicy,
  commandArgv,
  isPathWithin,
} from "./paths";
import type {
  PreparedSandboxCommand,
  SandboxAdapter,
  SandboxAdapterOptions,
  SandboxCommand,
  SandboxPolicy,
  UnsupportedSandboxCommand,
} from "./types";

const SYSTEM_READ_ROOTS: readonly string[] = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc"];

export interface BubblewrapAdapterOptions extends SandboxAdapterOptions {}

export class BubblewrapAdapter implements SandboxAdapter {
  readonly backend = "bubblewrap" as const;
  readonly platform = "linux" as const;
  private readonly executable: string;
  private readonly pathExists: (path: string) => boolean;
  private readonly available: (path: string) => boolean;

  constructor(private readonly options: BubblewrapAdapterOptions = {}) {
    this.executable = options.bubblewrapPath ?? "/usr/bin/bwrap";
    this.pathExists = options.pathExists ?? existsSync;
    this.available = options.bubblewrapAvailable ?? ((path) => {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  }

  prepare(command: SandboxCommand, policy: SandboxPolicy): PreparedSandboxCommand | UnsupportedSandboxCommand {
    if (!this.available(this.executable)) {
      return {
        supported: false,
        backend: "unsupported",
        platform: this.platform,
        code: "bubblewrap-unavailable",
        reason: "bubblewrap is not installed or executable; no Linux sandbox was applied.",
      };
    }

    const normalized = canonicalizeSandboxPolicy(policy, this.options);
    const args = [
      "--die-with-parent",
      "--new-session",
      "--unshare-user",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
    ];
    if (!normalized.allowNetwork) args.push("--unshare-net");
    args.push("--dev", "/dev", "--proc", "/proc");

    const readOnlyRoots = SYSTEM_READ_ROOTS.filter((path) => this.pathExists(path));
    const ensured = new Set<string>();
    const ensure = (path: string): void => {
      if (ensured.has(path)) return;
      ensured.add(path);
      args.push("--dir", path);
    };
    for (const root of readOnlyRoots) {
      ensure(root);
      args.push("--ro-bind", root, root);
    }

    const boundReadRoots = [...readOnlyRoots];
    for (const path of normalized.readOnlyPaths) {
      if (boundReadRoots.some((root) => isPathWithin(root, path))) continue;
      this.ensureParents(args, path, boundReadRoots, ensure);
      args.push("--ro-bind", path, path);
      boundReadRoots.push(path);
    }

    for (const root of [normalized.projectRoot, ...normalized.tempDirs]) {
      this.ensureParents(args, root, boundReadRoots, ensure);
      args.push("--bind", root, root);
    }
    args.push("--chdir", normalized.projectRoot, ...commandArgv(command));

    return {
      supported: true,
      backend: this.backend,
      executable: this.executable,
      argv: args,
      // bubblewrap inherits this already-filtered environment; no --setenv argv exposure.
      env: buildSandboxEnvironment(policy),
      cwd: normalized.projectRoot,
    };
  }

  private ensureParents(
    args: string[],
    target: string,
    readOnlyRoots: readonly string[],
    ensure: (path: string) => void = (path) => args.push("--dir", path),
  ): void {
    const segments = target.split("/").slice(1, -1);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      if (readOnlyRoots.some((root) => isPathWithin(root, current))) continue;
      ensure(current);
    }
  }
}

export interface LandlockStatus {
  supported: false;
  backend: "landlock";
  code: "landlock-unavailable";
  reason: string;
}

/** Native Landlock is intentionally not bundled; bubblewrap is the Linux adapter. */
export function landlockStatus(): LandlockStatus {
  return {
    supported: false,
    backend: "landlock",
    code: "landlock-unavailable",
    reason: "No native Landlock adapter is bundled. Use bubblewrap or deny execution when it is unavailable.",
  };
}
