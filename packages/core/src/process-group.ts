import { spawnSync } from "node:child_process";

const DEFAULT_GRACE_MS = 2_000;
const trackedPids = new Set<number>();
let exitHookRegistered = false;

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    try {
      return spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }).status === 0;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function cleanupTrackedGroupsOnExit(): void {
  for (const pid of [...trackedPids]) {
    signalGroup(pid, "SIGKILL");
    trackedPids.delete(pid);
  }
}

/** Register a detached child process leader so all descendants are killed if Chorux exits abruptly. */
export function registerProcessGroupCleanup(pid: number | undefined): () => void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return () => undefined;
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", cleanupTrackedGroupsOnExit);
  }
  trackedPids.add(pid);
  return () => {
    trackedPids.delete(pid);
    if (trackedPids.size === 0 && exitHookRegistered) {
      exitHookRegistered = false;
      process.off("exit", cleanupTrackedGroupsOnExit);
    }
  };
}

/** Check whether a POSIX process group (or Windows pid) is still alive without throwing. */
export function isProcessGroupAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Terminate a process and all its descendants (`-pid` on POSIX, `taskkill /T /F` on Windows) with SIGKILL escalation. */
export function killProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  graceMs = DEFAULT_GRACE_MS,
): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  const alive = signalGroup(pid, signal);
  if (!alive || signal === "SIGKILL" || process.platform === "win32") {
    trackedPids.delete(pid);
    return;
  }
  const timer = setTimeout(() => {
    signalGroup(pid, "SIGKILL");
    trackedPids.delete(pid);
  }, graceMs);
  timer.unref?.();
}
