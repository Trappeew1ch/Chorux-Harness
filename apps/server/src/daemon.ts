import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const LAUNCH_AGENT_LABEL = "com.chorux.daemon";

export function launchAgentPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

export function launchAgentStatus(): { supported: boolean; installed: boolean; plistPath: string } {
  const plistPath = launchAgentPath();
  return {
    supported: process.platform === "darwin",
    installed: process.platform === "darwin" && existsSync(plistPath),
    plistPath,
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolveLaunchArgs(): string[] {
  const exe = process.execPath;
  const name = basename(exe).toLowerCase();
  if (!name.startsWith("bun")) {
    return [exe];
  }
  const serverEntry = resolve(import.meta.dir, "index.ts");
  return [exe, serverEntry];
}

export async function installLaunchAgent(opts: {
  port: number;
  dataDir: string;
  cwd: string;
  uiDir?: string;
}): Promise<{ installed: boolean; plistPath: string }> {
  if (process.platform !== "darwin") {
    throw new Error("Background login daemon (LaunchAgent) is currently supported on macOS.");
  }
  const plistPath = launchAgentPath();
  const logDir = join(opts.dataDir, "logs");
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const args = resolveLaunchArgs();
  const envEntries: Array<[string, string]> = [
    ["CHORUX_HOST", "127.0.0.1"],
    ["CHORUX_PORT", String(opts.port)],
    ["CHORUX_DATA_DIR", opts.dataDir],
    ["CHORUX_CWD", opts.cwd],
    ["PATH", process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin"],
  ];
  if (opts.uiDir && existsSync(opts.uiDir)) {
    envEntries.push(["CHORUX_UI_DIR", opts.uiDir]);
  }

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries.map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, "daemon.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
  writeFileSync(plistPath, plist, { mode: 0o644 });

  if (typeof process.getuid === "function") {
    const domain = `gui/${process.getuid()}`;
    await execFileAsync("/bin/launchctl", ["bootout", domain, plistPath], { timeout: 5000 }).catch(() => undefined);
    await execFileAsync("/bin/launchctl", ["bootstrap", domain, plistPath], { timeout: 5000 }).catch(() => undefined);
  }
  return { installed: true, plistPath };
}

export async function uninstallLaunchAgent(): Promise<{ installed: boolean; plistPath: string }> {
  const plistPath = launchAgentPath();
  if (process.platform === "darwin") {
    if (typeof process.getuid === "function") {
      const domain = `gui/${process.getuid()}`;
      await execFileAsync("/bin/launchctl", ["bootout", domain, plistPath], { timeout: 5000 }).catch(() => undefined);
    }
    rmSync(plistPath, { force: true });
  }
  return { installed: false, plistPath };
}
