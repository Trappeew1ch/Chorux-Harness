import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function dataDir(): string {
  return process.env.CHORUX_DATA_DIR ? resolve(process.env.CHORUX_DATA_DIR.replace(/^~/, homedir())) : join(homedir(), ".chorux");
}

export function attachmentsDir(): string {
  return join(dataDir(), "attachments");
}

export function deliverablesDir(): string {
  return join(dataDir(), "deliverables");
}

export function defaultCwd(): string {
  return process.env.CHORUX_CWD ? resolve(process.env.CHORUX_CWD.replace(/^~/, homedir())) : process.cwd();
}

export function ensureDirs(): void {
  mkdirSync(dataDir(), { recursive: true });
  mkdirSync(attachmentsDir(), { recursive: true });
  mkdirSync(deliverablesDir(), { recursive: true });
  mkdirSync(defaultCwd(), { recursive: true });
  try {
    chmodSync(dataDir(), 0o700);
    chmodSync(attachmentsDir(), 0o700);
    chmodSync(deliverablesDir(), 0o700);
    const db = join(dataDir(), "chorux.db");
    if (existsSync(db)) chmodSync(db, 0o600);
  } catch { /* best effort */ }
}
