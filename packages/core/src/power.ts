/* ------------------------------------------------------------------ */
/* Laptop power policy & macOS pmset parsing                           */
/* ------------------------------------------------------------------ */

export type PowerMode = "performance" | "balanced" | "eco";

export interface PowerSettings {
  mode: PowerMode;
  pauseBelowBatteryPct: number;
  pauseInLowPowerMode: boolean;
  keepBackgroundAliveOnClose: boolean;
}

export const DEFAULT_POWER_SETTINGS: PowerSettings = {
  mode: "balanced",
  pauseBelowBatteryPct: 20,
  pauseInLowPowerMode: true,
  keepBackgroundAliveOnClose: true,
};

export interface PowerSnapshot {
  hasBattery: boolean;
  onBattery: boolean;
  batteryPercent: number | null;
  charging: boolean;
  lowPowerMode: boolean;
  checkedAt: number;
}

export interface PowerStatus extends PowerSnapshot {
  botsPaused: boolean;
  pauseReason: string | null;
}

export function normalizePowerSettings(raw: unknown): PowerSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_POWER_SETTINGS };
  const obj = raw as Record<string, unknown>;
  const mode: PowerMode = obj.mode === "performance" || obj.mode === "balanced" || obj.mode === "eco"
    ? obj.mode
    : DEFAULT_POWER_SETTINGS.mode;
  const pctRaw = Number(obj.pauseBelowBatteryPct);
  const pauseBelowBatteryPct = Number.isFinite(pctRaw)
    ? Math.max(5, Math.min(80, Math.round(pctRaw)))
    : DEFAULT_POWER_SETTINGS.pauseBelowBatteryPct;
  const pauseInLowPowerMode = typeof obj.pauseInLowPowerMode === "boolean"
    ? obj.pauseInLowPowerMode
    : DEFAULT_POWER_SETTINGS.pauseInLowPowerMode;
  const keepBackgroundAliveOnClose = typeof obj.keepBackgroundAliveOnClose === "boolean"
    ? obj.keepBackgroundAliveOnClose
    : DEFAULT_POWER_SETTINGS.keepBackgroundAliveOnClose;
  return { mode, pauseBelowBatteryPct, pauseInLowPowerMode, keepBackgroundAliveOnClose };
}

export function evaluatePowerDecision(
  settings: PowerSettings,
  snapshot: PowerSnapshot,
  bot?: { critical?: boolean },
): { allowed: boolean; reason: string | null } {
  if (settings.mode === "performance") {
    return { allowed: true, reason: null };
  }
  if (settings.pauseInLowPowerMode && snapshot.lowPowerMode) {
    return { allowed: false, reason: "Paused (macOS Low Power Mode)" };
  }
  if (!snapshot.hasBattery || !snapshot.onBattery) {
    return { allowed: true, reason: null };
  }
  if (snapshot.batteryPercent !== null && snapshot.batteryPercent <= settings.pauseBelowBatteryPct) {
    return { allowed: false, reason: `Paused (battery at ${snapshot.batteryPercent}%)` };
  }
  if (settings.mode === "eco") {
    return { allowed: false, reason: "Paused (Eco mode on battery)" };
  }
  if (settings.mode === "balanced" && !bot?.critical) {
    return { allowed: false, reason: "Paused non-critical bot (Balanced mode on battery)" };
  }
  return { allowed: true, reason: null };
}

export function parsePmsetBattery(stdout: string): {
  hasBattery: boolean;
  onBattery: boolean;
  batteryPercent: number | null;
  charging: boolean;
} {
  const onBattery = /Now drawing from 'Battery Power'/i.test(stdout);
  const batteryMatch = stdout.match(/InternalBattery-\d+[^\n]*?(\d{1,3})%/i);
  if (!batteryMatch) {
    return {
      hasBattery: false,
      onBattery,
      batteryPercent: null,
      charging: false,
    };
  }
  const pct = Math.max(0, Math.min(100, Number(batteryMatch[1])));
  const charging = /\bcharging\b/i.test(stdout) && !/\bnot charging\b/i.test(stdout) && !/\bdischarging\b/i.test(stdout);
  return {
    hasBattery: true,
    onBattery,
    batteryPercent: Number.isFinite(pct) ? pct : null,
    charging,
  };
}

export function parsePmsetLowPower(stdout: string): boolean {
  const match = stdout.match(/\blowpowermode\s+(\d+)/i);
  return match ? match[1] === "1" : false;
}

export interface WakeCatchUpRecord {
  sleptAt: number;
  wokeAt: number;
  durationMs: number;
  affectedBotIds: string[];
  summary: string;
}
