import { useEffect, useState } from "react";
import { BatteryCharging, Cpu, Leaf, Power, Zap } from "lucide-react";
import type { PowerMode, PowerSettings as PowerSettingsType, PowerStatus, WakeCatchUpRecord } from "./types";
import { api } from "./api";
import { classNames, formatDateTime } from "./util";

interface Props {
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

const POWER_MODES: Array<{ value: PowerMode; label: string; hint: string; Icon: typeof Zap }> = [
  {
    value: "performance",
    label: "Performance · 24/7",
    hint: "Run all scheduled bots continuously on AC or battery.",
    Icon: Zap,
  },
  {
    value: "balanced",
    label: "Balanced",
    hint: "Pause non-critical bots on battery; critical bots continue unless battery is low.",
    Icon: BatteryCharging,
  },
  {
    value: "eco",
    label: "Eco · Battery Saver",
    hint: "Pause all scheduled bots whenever unplugged or in macOS Low Power Mode.",
    Icon: Leaf,
  },
];

export function PowerSettings({ onToast }: Props) {
  const [settings, setSettings] = useState<PowerSettingsType | null>(null);
  const [status, setStatus] = useState<PowerStatus | null>(null);
  const [wakeHistory, setWakeHistory] = useState<WakeCatchUpRecord[]>([]);
  const [launchAgent, setLaunchAgent] = useState<{ supported: boolean; installed: boolean; plistPath: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const data = await api.power();
      setSettings(data.settings);
      setStatus(data.status);
      setWakeHistory(data.wakeHistory);
      setLaunchAgent(data.launchAgent);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load power settings.", "error");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function update(patch: Partial<PowerSettingsType>) {
    setBusy(true);
    try {
      const res = await api.savePower(patch);
      setSettings(res.settings);
      setStatus(res.status);
      setLaunchAgent(res.launchAgent);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save power settings.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function toggleLaunchAgent(enabled: boolean) {
    setBusy(true);
    try {
      const res = await api.setLaunchAgent(enabled);
      setLaunchAgent((prev) => prev ? { ...prev, installed: res.installed } : { supported: true, ...res });
      onToast(enabled ? "Background daemon enabled at login." : "Background daemon disabled.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not configure background daemon.", "error");
    } finally {
      setBusy(false);
    }
  }

  if (!settings || !status) {
    return <p className="automations-empty">Loading power & background runtime…</p>;
  }

  const sourceLabel = !status.hasBattery
    ? "AC / Desktop"
    : `${status.batteryPercent ?? "?"}% · ${status.onBattery ? "On battery" : status.charging ? "Charging" : "AC power"}${status.lowPowerMode ? " · Low Power Mode" : ""}`;

  return (
    <div className="automations-wrap">
      <div className="power-status-card">
        <div className="power-status-main">
          <Cpu size={14} />
          <div>
            <b>{sourceLabel}</b>
            <span>{status.botsPaused ? (status.pauseReason ?? "Bots paused") : "Scheduled bots active"}</span>
          </div>
        </div>
        <span className={classNames("vault-chip", !status.botsPaused && "is-accent")}>
          {status.botsPaused ? "Paused" : "Active"}
        </span>
      </div>

      <h3 className="settings-group-title">Laptop power mode</h3>
      <div className="power-mode-grid">
        {POWER_MODES.map(({ value, label, hint, Icon }) => {
          const active = settings.mode === value;
          return (
            <button
              key={value}
              type="button"
              disabled={busy}
              className={classNames("power-mode-card", active && "active")}
              onClick={() => void update({ mode: value })}
            >
              <div className="power-mode-head">
                <Icon size={13} />
                <b>{label}</b>
              </div>
              <span>{hint}</span>
            </button>
          );
        })}
      </div>

      <div className="settings-group settings-defaults" style={{ marginTop: 8 }}>
        <label className="settings-choice">
          <div className="settings-choice-copy">
            <span>Pause below battery threshold</span>
            <small>Automatically pause scheduled bots when unplugged and battery drops to or below this percentage.</small>
          </div>
          <input
            type="number"
            min={5}
            max={80}
            value={settings.pauseBelowBatteryPct}
            onChange={(e) => void update({ pauseBelowBatteryPct: Number(e.target.value) })}
          />
        </label>

        <div className="settings-row">
          <div>
            <b>Pause in macOS Low Power Mode</b>
            <span>Respect system Energy Saver / Low Power Mode automatically</span>
          </div>
          <input
            type="checkbox"
            checked={settings.pauseInLowPowerMode}
            onChange={(e) => void update({ pauseInLowPowerMode: e.target.checked })}
          />
        </div>

        <div className="settings-row">
          <div>
            <b>Keep bots running when window closes</b>
            <span>Keep the local Chorux background server alive after closing the desktop window</span>
          </div>
          <input
            type="checkbox"
            checked={settings.keepBackgroundAliveOnClose}
            onChange={(e) => void update({ keepBackgroundAliveOnClose: e.target.checked })}
          />
        </div>

        {launchAgent?.supported && (
          <div className="settings-row">
            <div>
              <b>Start background daemon on login (macOS)</b>
              <span>Install a LaunchAgent so bots run and catch up after sleep even before opening the app</span>
            </div>
            <button
              type="button"
              className="ghost-mini"
              disabled={busy}
              onClick={() => void toggleLaunchAgent(!launchAgent.installed)}
            >
              {launchAgent.installed ? "Disable daemon" : "Enable daemon"}
            </button>
          </div>
        )}

        <div className="settings-row">
          <div>
            <b>Stop background server</b>
            <span>Terminate the local sidecar process cleanly (bots pause until reopened)</span>
          </div>
          <button
            type="button"
            className="ghost-mini danger"
            onClick={() => void api.shutdownRuntime().then(() => onToast("Background server stopping…", "info")).catch((e) => onToast(String(e), "error"))}
          >
            <Power size={11} style={{ marginRight: 4, verticalAlign: "-1px" }} />
            Stop server
          </button>
        </div>
      </div>

      {wakeHistory.length > 0 && (
        <>
          <h3 className="settings-group-title" style={{ marginTop: 12 }}>Recent wake catch-ups</h3>
          <div className="settings-group">
            {wakeHistory.map((item, idx) => (
              <div className="automation-row" key={`${item.wokeAt}-${idx}`}>
                <div className="automation-main">
                  <b>{item.summary}</b>
                  <span>{formatDateTime(item.sleptAt)} → {formatDateTime(item.wokeAt)}</span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
