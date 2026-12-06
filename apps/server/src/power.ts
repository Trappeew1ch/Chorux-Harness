import { execFile } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_POWER_SETTINGS,
  evaluatePowerDecision,
  normalizePowerSettings,
  parsePmsetBattery,
  parsePmsetLowPower,
  type PowerSettings,
  type PowerSnapshot,
  type PowerStatus,
} from "@chorux/core";
import type { Storage } from "@chorux/storage";

const execFileAsync = promisify(execFile);
const POWER_KV_KEY = "runtime:power_settings";
const SNAPSHOT_CACHE_MS = 15_000;

export async function readSystemPowerSnapshot(): Promise<PowerSnapshot> {
  const checkedAt = Date.now();
  if (process.platform !== "darwin") {
    return {
      hasBattery: false,
      onBattery: false,
      batteryPercent: null,
      charging: false,
      lowPowerMode: false,
      checkedAt,
    };
  }
  try {
    const [{ stdout: battOut }, { stdout: pmOut }] = await Promise.all([
      execFileAsync("/usr/bin/pmset", ["-g", "batt"], { timeout: 2000, encoding: "utf8" }),
      execFileAsync("/usr/bin/pmset", ["-g"], { timeout: 2000, encoding: "utf8" }),
    ]);
    const batt = parsePmsetBattery(battOut);
    const lowPowerMode = parsePmsetLowPower(pmOut);
    return {
      ...batt,
      lowPowerMode,
      checkedAt,
    };
  } catch {
    return {
      hasBattery: false,
      onBattery: false,
      batteryPercent: null,
      charging: false,
      lowPowerMode: false,
      checkedAt,
    };
  }
}

export class PowerManager {
  private cachedSnapshot: PowerSnapshot | null = null;

  constructor(
    private readonly storage: Storage,
    private readonly dataDir: string,
    private readonly readSnapshot: () => Promise<PowerSnapshot> = readSystemPowerSnapshot,
  ) {
    this.syncKeepAliveMarker(this.getSettings());
  }

  getSettings(): PowerSettings {
    const stored = this.storage.getKV<unknown>(POWER_KV_KEY, DEFAULT_POWER_SETTINGS);
    return normalizePowerSettings(stored);
  }

  saveSettings(patch: Partial<PowerSettings>): PowerSettings {
    const current = this.getSettings();
    const next = normalizePowerSettings({ ...current, ...patch });
    this.storage.setKV(POWER_KV_KEY, next);
    this.syncKeepAliveMarker(next);
    return next;
  }

  private syncKeepAliveMarker(settings: PowerSettings): void {
    const markerPath = join(this.dataDir, "keep-alive");
    try {
      if (settings.keepBackgroundAliveOnClose) {
        mkdirSync(this.dataDir, { recursive: true });
        writeFileSync(markerPath, "1\n", { mode: 0o600 });
      } else if (existsSync(markerPath)) {
        unlinkSync(markerPath);
      }
    } catch {
      /* ignore marker write failure in read-only env */
    }
  }

  async snapshot(force = false): Promise<PowerSnapshot> {
    if (!force && this.cachedSnapshot && Date.now() - this.cachedSnapshot.checkedAt < SNAPSHOT_CACHE_MS) {
      return this.cachedSnapshot;
    }
    const fresh = await this.readSnapshot();
    this.cachedSnapshot = fresh;
    return fresh;
  }

  async getStatus(bot?: { critical?: boolean }, force = false): Promise<{ settings: PowerSettings; status: PowerStatus }> {
    const settings = this.getSettings();
    const snap = await this.snapshot(force);
    const decision = evaluatePowerDecision(settings, snap, bot);
    return {
      settings,
      status: {
        ...snap,
        botsPaused: !decision.allowed,
        pauseReason: decision.reason,
      },
    };
  }

  async canRunBot(bot?: { critical?: boolean }): Promise<{ allowed: boolean; reason: string | null }> {
    const settings = this.getSettings();
    const snap = await this.snapshot();
    return evaluatePowerDecision(settings, snap, bot);
  }
}
