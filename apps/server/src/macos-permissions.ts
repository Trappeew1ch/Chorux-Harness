import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MacOsPermissionItem } from "@chorux/core";
import { getSharedNativeAXClient, resolveNativeAxHelperPath, screenCaptureAllowed, screenshotBrowser } from "@chorux/tools";

const execFileAsync = promisify(execFile);

const SETTINGS_PANES: Record<string, string> = {
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  files: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
};

async function checkAccessibility(): Promise<{ status: MacOsPermissionItem["status"]; detail: string }> {
  try {
    // Query System Events process name without mutating state — fails with -25211 / -1719 if assistive access denied
    await execFileAsync(
      "/usr/bin/osascript",
      ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 3000 },
    );
    return { status: "granted", detail: "Accessibility (UI inspection & control) is allowed." };
  } catch (err) {
    const msg = err instanceof Error ? `${err.message} ${(err as { stderr?: string }).stderr ?? ""}` : String(err);
    if (/-25211|-1719|assistive/i.test(msg)) {
      return { status: "denied", detail: "Enable Accessibility so Chorux can inspect app UI trees via DesktopControl." };
    }
    if (/-1743|not authorized to send Apple events/i.test(msg)) {
      return { status: "denied", detail: "Automation / Accessibility approval needed in Privacy & Security." };
    }
    return { status: "unknown", detail: "Could not verify Accessibility state outside a GUI session." };
  }
}

async function checkAutomation(): Promise<{ status: MacOsPermissionItem["status"]; detail: string }> {
  try {
    await execFileAsync(
      "/usr/bin/osascript",
      ["-e", 'tell application "Finder" to get name of startup disk'],
      { timeout: 3000 },
    );
    return { status: "granted", detail: "AppleEvents Automation is allowed." };
  } catch (err) {
    const msg = err instanceof Error ? `${err.message} ${(err as { stderr?: string }).stderr ?? ""}` : String(err);
    if (/-1743|not authorized/i.test(msg)) {
      return { status: "denied", detail: "Grant Automation under Privacy & Security → Automation for AppleScript/JXA tasks." };
    }
    return { status: "unknown", detail: "Will prompt on first MacAutomation call." };
  }
}

function checkFullDiskAccess(): { status: MacOsPermissionItem["status"]; detail: string } {
  const probes = [
    join(homedir(), "Library", "Mail"),
    join(homedir(), "Library", "Safari"),
    "/Library/Application Support/com.apple.TCC/TCC.db",
  ];
  for (const probe of probes) {
    if (!existsSync(probe)) continue;
    try {
      accessSync(probe, constants.R_OK);
      return { status: "granted", detail: "Full Disk Access appears granted for protected user folders." };
    } catch {
      return { status: "denied", detail: "Protected folders (Mail, Safari, Desktop/Downloads outside workspace) require Full Disk Access." };
    }
  }
  return { status: "unknown", detail: "Workspace and explicitly allowed folders work without Full Disk Access." };
}

async function checkMicrophone(): Promise<{ status: MacOsPermissionItem["status"]; detail: string }> {
  // Check macOS TCC user DB if readable (non-blocking), else report unknown/prompt-on-use
  try {
    const tcc = join(homedir(), "Library", "Application Support", "com.apple.TCC", "TCC.db");
    if (existsSync(tcc)) {
      const { stdout } = await execFileAsync(
        "/usr/bin/sqlite3",
        [tcc, "SELECT auth_value FROM access WHERE service='kTCCServiceMicrophone' ORDER BY last_modified DESC LIMIT 1;"],
        { timeout: 2000 },
      ).catch(() => ({ stdout: "" }));
      const val = stdout.trim();
      if (val === "2") return { status: "granted", detail: "Microphone access is granted." };
      if (val === "0") return { status: "denied", detail: "Microphone access was denied in Privacy & Security." };
    }
  } catch { /* ignore */ }
  return { status: "unknown", detail: "Browser/macOS will request Microphone permission when voice recording starts." };
}

export async function inspectMacOsPermissions(): Promise<{
  macOS: boolean;
  screenRecording: boolean;
  browser: boolean;
  items: MacOsPermissionItem[];
}> {
  if (process.platform !== "darwin") {
    return { macOS: false, screenRecording: false, browser: Boolean(await screenshotBrowser()), items: [] };
  }

  const [screenRecording, browserBin, acc, auto, mic, helperCaps] = await Promise.all([
    screenCaptureAllowed().catch(() => false),
    screenshotBrowser(),
    checkAccessibility(),
    checkAutomation(),
    checkMicrophone(),
    resolveNativeAxHelperPath()
      ? getSharedNativeAXClient().capabilities(AbortSignal.timeout(2_500)).catch(() => null)
      : Promise.resolve(null),
  ]);
  const fullDisk = checkFullDiskAccess();

  const effectiveAccStatus = helperCaps
    ? (helperCaps.accessibilityTrusted ? "granted" : "denied")
    : acc.status;
  const effectiveAccDetail = helperCaps
    ? (helperCaps.accessibilityTrusted
      ? "Accessibility verified by Chorux."
      : "Grant Accessibility to Chorux (or chorux-ax-helper) in Privacy & Security -> Accessibility.")
    : acc.detail;
  const effectiveScreen = helperCaps ? helperCaps.screenRecordingAllowed : screenRecording;

  const items: MacOsPermissionItem[] = [
    {
      id: "fullDisk",
      label: "Full Disk Access",
      status: fullDisk.status,
      detail: fullDisk.detail,
      settingsPane: "files",
      critical: true,
    },
    {
      id: "screenRecording",
      label: "Screen Recording",
      status: effectiveScreen ? "granted" : "denied",
      detail: effectiveScreen
        ? "Screen & window capture is allowed."
        : "Needed for desktop/window screenshots and visual OS verification.",
      settingsPane: "screen",
    },
    {
      id: "accessibility",
      label: "Accessibility (UI Control)",
      status: effectiveAccStatus,
      detail: effectiveAccDetail,
      settingsPane: "accessibility",
    },
    {
      id: "automation",
      label: "Automation (AppleEvents)",
      status: auto.status,
      detail: auto.detail,
      settingsPane: "automation",
    },
    {
      id: "microphone",
      label: "Microphone",
      status: mic.status,
      detail: mic.detail,
      settingsPane: "microphone",
    },
    {
      id: "notifications",
      label: "Notifications",
      status: "unknown",
      detail: "Native turn completion & approval alerts use macOS notifications.",
      settingsPane: "notifications",
    },
  ];

  return {
    macOS: true,
    screenRecording: effectiveScreen,
    browser: Boolean(browserBin),
    items,
  };
}

export async function openMacOsSettingsPane(pane: string): Promise<void> {
  const url = SETTINGS_PANES[pane];
  if (!url) throw new Error(`Unsupported macOS permission pane: ${pane}`);
  await execFileAsync("/usr/bin/open", [url], { timeout: 5_000 });
}
