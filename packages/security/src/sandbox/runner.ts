import { spawn } from "node:child_process";
import { diagnoseSandboxDenial } from "./seatbelt";
import type { PreparedSandboxCommand, SandboxPreparation, UnsupportedSandboxCommand } from "./types";

export { diagnoseSandboxDenial } from "./seatbelt";

export interface SandboxExecution {
  supported: true;
  backend: PreparedSandboxCommand["backend"];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  denialHint?: string;
}

export interface SandboxRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  runner?: SandboxProcessRunner;
}

export type SandboxProcessRunner = (
  command: PreparedSandboxCommand,
  options: SandboxRunOptions,
) => Promise<SandboxExecution>;

function killTree(child: ReturnType<typeof spawn>): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch { /* fall back to the direct child */ }
  }
  try { child.kill("SIGKILL"); } catch { /* process already exited */ }
}

/** Spawns an already-prepared command. Approval must happen before this function. */
export const spawnSandboxProcess: SandboxProcessRunner = (command, options) => {
  if (options.signal?.aborted) return Promise.reject(new Error("Sandbox execution was aborted."));
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new Error("Sandbox timeout must be positive."));

  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, [...command.argv], {
      cwd: command.cwd,
      env: { ...command.env },
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const stderrText = Buffer.concat(stderr).toString("utf8");
      const denialHint = diagnoseSandboxDenial(stderrText, exitCode ?? undefined);
      resolve({
        supported: true,
        backend: command.backend,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: stderrText,
        exitCode,
        signal: exitSignal,
        timedOut,
        ...(denialHint ? { denialHint } : {}),
      });
    };
    const onAbort = (): void => {
      aborted = true;
      killTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Sandbox process could not be started: ${command.executable}`));
    });
    child.once("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (aborted && !timedOut) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Sandbox execution was aborted."));
        return;
      }
      finish();
    });
  });
};

/** Unsupported preparations are returned unchanged; callers must fail closed. */
export function runSandboxCommand(
  preparation: UnsupportedSandboxCommand,
  options?: SandboxRunOptions,
): Promise<UnsupportedSandboxCommand>;
export function runSandboxCommand(
  preparation: PreparedSandboxCommand,
  options?: SandboxRunOptions,
): Promise<SandboxExecution>;
export function runSandboxCommand(
  preparation: SandboxPreparation,
  options?: SandboxRunOptions,
): Promise<SandboxExecution | UnsupportedSandboxCommand>;
export async function runSandboxCommand(
  preparation: SandboxPreparation,
  options: SandboxRunOptions = {},
): Promise<SandboxExecution | UnsupportedSandboxCommand> {
  if (!preparation.supported) return preparation;
  return (options.runner ?? spawnSandboxProcess)(preparation, options);
}
