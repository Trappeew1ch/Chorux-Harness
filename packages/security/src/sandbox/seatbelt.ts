import {
  buildSandboxEnvironment,
  canonicalizeSandboxPolicy,
  commandArgv,
  normalizeSandboxPolicy,
} from "./paths";
import type {
  PreparedSandboxCommand,
  SandboxAdapter,
  SandboxCommand,
  SandboxPathDependencies,
  SandboxPolicy,
} from "./types";

const SYSTEM_READ_ROOTS: readonly string[] = [
  "/Applications",
  "/Library",
  "/Library/Apple",
  "/System",
  "/System/Applications",
  "/usr",
  "/bin",
  "/sbin",
  "/private/etc",
  "/private/var/db",
];

const DEVICE_READS: readonly string[] = [
  "/dev/fd",
  "/dev/null",
  "/dev/random",
  "/dev/urandom",
];

function profileString(value: string): string {
  // JSON string escaping is valid SBPL string syntax and neutralizes quotes/backslashes.
  return JSON.stringify(value);
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** Pure, deterministic SBPL generation. Runtime adapters canonicalize paths first. */
export function generateSeatbeltProfile(policy: SandboxPolicy): string {
  const normalized = normalizeSandboxPolicy(policy);
  const readRoots = uniqueSorted([
    ...normalized.readOnlyPaths,
    normalized.projectRoot,
    ...normalized.tempDirs,
    ...normalized.trustedPaths,
    ...SYSTEM_READ_ROOTS,
  ]);
  const writeRoots = uniqueSorted([
    normalized.projectRoot,
    ...normalized.tempDirs,
    ...normalized.trustedPaths,
  ]);
  const lines = [
    "(version 1)",
    "(deny default)",
    "; Import only the OS runtime baseline; file access is granted below.",
    '(import "system.sb")',
    "",
    "; Process execution and read-only runtime queries.",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    "",
    "; Networking is opt-in.",
    normalized.allowNetwork ? "(allow network*)" : "(deny network*)",
  ];
  if (normalized.allowPasteboard) {
    lines.push("", "; Pasteboard access is opt-in.", '(allow mach-lookup (global-name "com.apple.pasteboard.1"))');
  }
  if (normalized.allowAppleEvents) {
    lines.push("", "; AppleEvents IPC is opt-in.", "(allow appleevent-send)");
  }
  lines.push(
    "",
    "; System libraries plus explicitly approved readable roots.",
    "(allow file-read*",
    ...readRoots.map((root) => `    (subpath ${profileString(root)})`),
    ...DEVICE_READS.map((path) => `    (subpath ${profileString(path)})`),
    ")",
    "",
    "; Writes are confined to the project and explicitly approved temp/trusted directories.",
    "(allow file-write*",
    ...writeRoots.map((root) => `    (subpath ${profileString(root)})`),
    '    (literal "/dev/null")',
    ")",
  );
  return `${lines.join("\n")}\n`;
}

const SANDBOX_DENIAL_RE = /operation not permitted|sandbox-exec|deny\(|\bEPERM\b/i;

/**
 * Inspect command error output for macOS Seatbelt denials and return an
 * actionable hint pointing to Trusted Paths or Full Access when needed.
 */
export function diagnoseSandboxDenial(stderr: string, exitCode?: number): string | undefined {
  if (exitCode === 0 || !stderr || !SANDBOX_DENIAL_RE.test(stderr)) return undefined;
  return "[Sandbox hint] Command was blocked by the macOS Seatbelt sandbox. Add the required folder as a Trusted Path in Safety Settings or switch to Full Access if legitimate OS access outside the workspace is needed.";
}

export interface SeatbeltAdapterOptions extends SandboxPathDependencies {}

export class SeatbeltAdapter implements SandboxAdapter {
  readonly backend = "seatbelt" as const;
  readonly platform = "darwin" as const;

  constructor(private readonly options: SeatbeltAdapterOptions = {}) {}

  prepare(command: SandboxCommand, policy: SandboxPolicy): PreparedSandboxCommand {
    const normalized = canonicalizeSandboxPolicy(policy, this.options);
    const profile = generateSeatbeltProfile(normalized);
    return {
      supported: true,
      backend: this.backend,
      executable: "/usr/bin/sandbox-exec",
      // Environment travels in spawn env, not in -D arguments.
      argv: ["-p", profile, "--", ...commandArgv(command)],
      env: buildSandboxEnvironment(policy),
      cwd: normalized.projectRoot,
      profile,
    };
  }
}
