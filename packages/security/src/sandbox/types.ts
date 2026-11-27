export type SandboxBackend = "seatbelt" | "bubblewrap";
export type SandboxUnsupportedCode = "unsupported-platform" | "bubblewrap-unavailable" | "landlock-unavailable";
export type SandboxCommand = string | readonly string[];

export interface SandboxPolicy {
  /** Existing absolute project directory; read/write is granted here. */
  projectRoot: string;
  /** Existing absolute directories that additionally receive read/write access. */
  tempDirs?: readonly string[];
  /** Existing absolute directories that additionally receive read-only access. */
  readOnlyPaths?: readonly string[];
  /** Optional user-trusted absolute directories that receive read/write access. */
  trustedPaths?: readonly string[];
  /** Network is denied unless this is explicitly true. */
  allowNetwork?: boolean;
  /** Allow macOS AppleEvents IPC (`appleevent-send`) when true. */
  allowAppleEvents?: boolean;
  /** Allow macOS pasteboard Mach IPC when true. */
  allowPasteboard?: boolean;
  /** Source values. Only names in envAllowList are copied. */
  env?: Readonly<Record<string, string | undefined>>;
  envAllowList?: readonly string[];
}

export interface PreparedSandboxCommand {
  supported: true;
  backend: SandboxBackend;
  executable: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  /** Seatbelt profile, when applicable. Never contains environment values. */
  profile?: string;
}

export interface UnsupportedSandboxCommand {
  supported: false;
  backend: "unsupported";
  platform: NodeJS.Platform;
  code: SandboxUnsupportedCode;
  reason: string;
}

export type SandboxPreparation = PreparedSandboxCommand | UnsupportedSandboxCommand;

export interface SandboxAdapter {
  readonly backend: SandboxBackend | "unsupported";
  readonly platform: NodeJS.Platform;
  prepare(command: SandboxCommand, policy: SandboxPolicy): SandboxPreparation;
}

export interface SandboxPathDependencies {
  realpath?: (path: string) => string;
  isDirectory?: (path: string) => boolean;
}

export interface SandboxAdapterOptions extends SandboxPathDependencies {
  platform?: NodeJS.Platform;
  /** bubblewrap is probed at this path by default. */
  bubblewrapPath?: string;
  pathExists?: (path: string) => boolean;
  bubblewrapAvailable?: (path: string) => boolean;
}
