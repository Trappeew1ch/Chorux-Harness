import { useEffect, useMemo, useState } from "react";
import {
  Activity, BrainCircuit, Eye, Hand, Keyboard, Layers, Monitor, OctagonAlert, RefreshCw, ShieldAlert, Sparkles, Terminal, Zap,
} from "lucide-react";
import type {
  ComputerFeatureFlags,
  ComputerInputMode,
  ComputerInstantTestResult,
  ComputerNativeStatus,
  ComputerUseConfig,
  ComputerUseConfigPatch,
  DecisionModelBackend,
  PublicProvider,
} from "./types";
import { api } from "./api";
import { CustomSelect } from "./CustomSelect";
import { classNames } from "./util";

interface Props {
  providers: PublicProvider[];
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

const DEFAULT_EXCLUDED = [
  "1Password",
  "Bitwarden",
  "KeePassXC",
  "Keychain Access",
  "Passwords",
  "Terminal",
  "iTerm2",
  "Warp",
  "Ghostty",
  "SecurityAgent",
  "loginwindow",
];

const DECISION_BACKENDS: Array<{
  value: DecisionModelBackend;
  label: string;
  hint: string;
  Icon: typeof Zap;
}> = [
  {
    value: "local",
    label: "Local Heuristic",
    hint: "Offline <1 ms safety & intent rules (no token cost or network latency).",
    Icon: Zap,
  },
  {
    value: "provider",
    label: "Fast LLM Provider",
    hint: "Use a configured provider model for ambiguous UI verdicts and visual step triage.",
    Icon: BrainCircuit,
  },
  {
    value: "off",
    label: "Static Rules Only",
    hint: "Skip adaptive decision model scoring; enforce hard deny/confirm rules only.",
    Icon: ShieldAlert,
  },
];

const INPUT_MODES: Array<{
  value: ComputerInputMode;
  label: string;
  hint: string;
  Icon: typeof Monitor;
}> = [
  {
    value: "background",
    label: "Background · No focus steal",
    hint: "Act on windows and browser tabs in place without stealing active keyboard focus.",
    Icon: Layers,
  },
  {
    value: "drive",
    label: "Drive · Active input",
    hint: "Allow direct pointer & keyboard drive when background AX isn't enough (requires opt-in).",
    Icon: Hand,
  },
  {
    value: "guide",
    label: "Guide · Overlay only",
    hint: "Read-only inspection and visual annotations; blocks mutating clicks or typing.",
    Icon: Eye,
  },
  {
    value: "dry-run",
    label: "Dry-run · Simulate",
    hint: "Resolve targets and check Safety Gate policies without dispatching OS events.",
    Icon: Terminal,
  },
];

const FLAG_META: Array<{
  key: keyof ComputerFeatureFlags;
  title: string;
  description: string;
}> = [
  {
    key: "nativeAX",
    title: "Native macOS AX (Chorux Glide)",
    description: "Route macOS accessibility inspection and actions through chorux-ax-helper with epoch fencing.",
  },
  {
    key: "verifiedBatch",
    title: "Verified Batch Execution",
    description: "Batch DOM steps with MutationObserver settle guards and precondition checks.",
  },
  {
    key: "workMode",
    title: "WorkRun Journaling",
    description: "Record structured step effects, monotonic traces, and crash-safe restart recovery.",
  },
  {
    key: "skillReplay",
    title: "Deterministic Skill Replay",
    description: "Allow fast cached replay of verified UI procedures before falling back to planning.",
  },
  {
    key: "localVision",
    title: "Local Vision Grounding",
    description: "Enable local screenshot/vision fallback when accessibility attributes are missing.",
  },
];

export function ComputerUseSettings({ providers, onToast }: Props) {
  const [config, setConfig] = useState<ComputerUseConfig | null>(null);
  const [nativeStatus, setNativeStatus] = useState<ComputerNativeStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const [customModel, setCustomModel] = useState("");
  const [timeoutDraft, setTimeoutDraft] = useState("2500");
  const [newExcludedApp, setNewExcludedApp] = useState("");

  const [testText, setTestText] = useState("открой Safari");
  const [testApp, setTestApp] = useState("");
  const [testResult, setTestResult] = useState<ComputerInstantTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  const enabledProviders = useMemo(() => providers.filter((p) => p.enabled), [providers]);

  const selectedProvider = useMemo(() => {
    if (!config?.decisionModel.providerId) return enabledProviders[0];
    return enabledProviders.find((p) => p.id === config.decisionModel.providerId) ?? enabledProviders[0];
  }, [enabledProviders, config?.decisionModel.providerId]);

  const modelOptions = useMemo(() => {
    const raw = selectedProvider
      ? [selectedProvider.model, ...(selectedProvider.models ?? [])]
      : [];
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];
    for (const m of raw) {
      const trimmed = m?.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      list.push({ value: trimmed, label: trimmed });
    }
    if (config?.decisionModel.model && !seen.has(config.decisionModel.model)) {
      list.unshift({ value: config.decisionModel.model, label: `${config.decisionModel.model} (custom)` });
    }
    return list;
  }, [selectedProvider, config?.decisionModel.model]);

  async function refresh(respawnHelper = false) {
    try {
      if (respawnHelper) {
        setBusy(true);
        await api.computerRestartHelper().catch(() => null);
      }
      const data = await api.computerConfig();
      setConfig(data.config);
      setNativeStatus(data.nativeStatus);
      setCustomModel(data.config.decisionModel.model ?? "");
      setTimeoutDraft(String(data.config.decisionModel.timeoutMs));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load Super Computer Use settings.", "error");
    } finally {
      if (respawnHelper) setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function savePatch(patch: ComputerUseConfigPatch, successToast?: string) {
    setBusy(true);
    try {
      const res = await api.saveComputerConfig(patch);
      setConfig(res.config);
      setCustomModel(res.config.decisionModel.model ?? "");
      setTimeoutDraft(String(res.config.decisionModel.timeoutMs));
      const status = await api.computerNativeStatus().catch(() => null);
      if (status) setNativeStatus(status);
      if (successToast) onToast(successToast, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save Super Computer Use settings.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleEmergencyStop() {
    setBusy(true);
    try {
      const res = await api.computerNativeStop();
      if (res.error) {
        onToast(`Emergency stop note: ${res.error}`, "info");
      } else {
        onToast(`Native AX epoch ${res.epoch} cancelled (${res.released.length} leases released).`, "success");
      }
      const status = await api.computerNativeStatus().catch(() => null);
      if (status) setNativeStatus(status);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Emergency stop failed.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestPermission(kind: "accessibility" | "screen") {
    setBusy(true);
    try {
      const res = await api.computerRequestPermissions({
        accessibility: kind === "accessibility",
        screenRecording: kind === "screen",
        openPane: kind,
      });
      if (res.capabilities) {
        setNativeStatus((prev) => prev ? { ...prev, capabilities: res.capabilities } : prev);
      }
      onToast(
        kind === "accessibility"
          ? "Opened macOS Accessibility settings. Enable Chorux / chorux-ax-helper, then click Refresh."
          : "Opened macOS Screen Recording settings. Enable Chorux / chorux-ax-helper, then click Refresh.",
        "info",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not open permission prompt.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleTestOverlay() {
    setBusy(true);
    try {
      const res = await api.computerOverlayDemo("Chorux Glide · плавный курсор активен!");
      if (res.error || !res.ok) {
        onToast(`Overlay failed: ${res.error ?? "unknown error"}`, "error");
      } else {
        onToast("Chorux Glide overlay launched on screen!", "success");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Overlay test failed.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleRunTest() {
    const text = testText.trim();
    if (!text) return;
    setTesting(true);
    try {
      const res = await api.computerInstantTest({
        text,
        targetApp: testApp.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to evaluate instant command.", "error");
    } finally {
      setTesting(false);
    }
  }

  function handleSelectMode(mode: ComputerInputMode) {
    if (!config) return;
    if (mode === "drive" && !config.allowDrive) {
      void savePatch(
        { allowDrive: true, inputMode: "drive" },
        "Enabled Allow Drive opt-in and switched to Drive mode.",
      );
      return;
    }
    void savePatch({ inputMode: mode });
  }

  function handleSelectBackend(backend: DecisionModelBackend) {
    if (!config) return;
    if (backend === "provider") {
      const providerId = config.decisionModel.providerId ?? selectedProvider?.id ?? null;
      const model = config.decisionModel.model ?? selectedProvider?.model ?? null;
      void savePatch({
        decisionModel: {
          backend,
          providerId,
          model,
        },
      });
      return;
    }
    void savePatch({ decisionModel: { backend } });
  }

  function commitTimeout() {
    if (!config) return;
    const parsed = Number(timeoutDraft);
    if (!Number.isFinite(parsed)) {
      setTimeoutDraft(String(config.decisionModel.timeoutMs));
      return;
    }
    const clamped = Math.min(30_000, Math.max(200, Math.round(parsed)));
    setTimeoutDraft(String(clamped));
    if (clamped !== config.decisionModel.timeoutMs) {
      void savePatch({ decisionModel: { timeoutMs: clamped } });
    }
  }

  function addExcludedApp() {
    if (!config) return;
    const trimmed = newExcludedApp.trim();
    if (!trimmed) return;
    const exists = config.excludedApps.some((item) => item.toLowerCase() === trimmed.toLowerCase());
    if (exists) {
      setNewExcludedApp("");
      return;
    }
    setNewExcludedApp("");
    void savePatch({ excludedApps: [...config.excludedApps, trimmed] });
  }

  function removeExcludedApp(appName: string) {
    if (!config) return;
    void savePatch({
      excludedApps: config.excludedApps.filter((item) => item !== appName),
    });
  }

  if (!config) {
    return <p className="automations-empty">Loading Chorux Glide settings…</p>;
  }

  const caps = nativeStatus?.capabilities;
  const axTrusted = caps?.accessibilityTrusted ?? false;
  const screenAllowed = caps?.screenRecordingAllowed ?? false;

  return (
    <div className="automations-wrap">
      <div className="power-status-card">
        <div className="power-status-main">
          <Activity size={14} />
          <div>
            <b>
              chorux-ax-helper {nativeStatus?.helperAvailable ? "ready" : "not found"}
              {caps ? ` · ${caps.displays} display${caps.displays === 1 ? "" : "s"}` : ""}
            </b>
            <span>
              Accessibility: {axTrusted ? "Trusted" : "Not granted"} · Screen Recording: {screenAllowed ? "Allowed" : "Not granted"}
              {caps?.frontmostApp ? ` · Frontmost: ${caps.frontmostApp}` : ""}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <span className={classNames("vault-chip", nativeStatus?.helperAvailable && config.flags.nativeAX && "is-accent")}>
            {config.flags.nativeAX ? "AX Active" : "AX Standby"}
          </span>
          <button
            type="button"
            className="ghost-mini"
            disabled={busy || !nativeStatus?.helperAvailable}
            onClick={() => void handleTestOverlay()}
            title="Show live Chorux Glide cursor & HUD overlay on screen"
          >
            <Sparkles size={11} />
            Test Overlay
          </button>
          <button
            type="button"
            className="ghost-mini"
            disabled={busy}
            onClick={() => void refresh(true)}
            title="Respawn helper and refresh macOS permissions"
          >
            <RefreshCw size={11} />
            Refresh
          </button>
          <button
            type="button"
            className="ghost-mini danger"
            disabled={busy}
            onClick={() => void handleEmergencyStop()}
            title="Cancel active native AX epochs and release held leases"
          >
            <OctagonAlert size={11} />
            Stop AX
          </button>
        </div>
      </div>

      {(!axTrusted || !screenAllowed) && (
        <div
          className="power-status-card"
          style={{ marginTop: 8, borderColor: "var(--line-soft)", justifyContent: "space-between", flexWrap: "wrap" }}
        >
          <div className="power-status-main">
            <ShieldAlert size={14} style={{ color: "#e49b4f" }} />
            <div>
              <b>macOS permissions required for native UI &amp; screen control</b>
              <span>
                Enable {!axTrusted ? "Accessibility" : ""}{!axTrusted && !screenAllowed ? " and " : ""}{!screenAllowed ? "Screen Recording" : ""} for{" "}
                <code>chorux-ax-helper</code> (or <b>Chorux</b>) in System Settings → Privacy &amp; Security, then click <b>Refresh</b>.
              </span>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {!axTrusted && (
              <button type="button" className="ghost-mini" disabled={busy} onClick={() => void handleRequestPermission("accessibility")}>
                Grant Accessibility
              </button>
            )}
            {!screenAllowed && (
              <button type="button" className="ghost-mini" disabled={busy} onClick={() => void handleRequestPermission("screen")}>
                Grant Screen Recording
              </button>
            )}
          </div>
        </div>
      )}

      <h3 className="settings-group-title" style={{ marginTop: 14 }}>Decision Model</h3>
      <div className="power-mode-grid">
        {DECISION_BACKENDS.map(({ value, label, hint, Icon }) => {
          const active = config.decisionModel.backend === value;
          return (
            <button
              key={value}
              type="button"
              disabled={busy}
              className={classNames("power-mode-card", active && "active")}
              onClick={() => handleSelectBackend(value)}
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
        {config.decisionModel.backend === "provider" && (
          <>
            <div className="settings-row">
              <div>
                <b>Decision provider</b>
                <span>Configured Chorux provider queried when a step needs fast judgment</span>
              </div>
              {enabledProviders.length > 0 ? (
                <CustomSelect
                  size="sm"
                  value={selectedProvider?.id ?? ""}
                  disabled={busy}
                  options={enabledProviders.map((p) => ({
                    value: p.id,
                    label: p.label,
                    description: p.model,
                  }))}
                  onChange={(providerId) => {
                    const nextProv = enabledProviders.find((p) => p.id === providerId);
                    void savePatch({
                      decisionModel: {
                        backend: "provider",
                        providerId,
                        model: nextProv?.model ?? null,
                      },
                    });
                  }}
                />
              ) : (
                <span className="vault-chip">Enable a provider first</span>
              )}
            </div>

            <div className="settings-row">
              <div>
                <b>Decision model ID</b>
                <span>Pick from provider models or enter a lightweight fast model name</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {modelOptions.length > 0 && (
                  <CustomSelect
                    size="sm"
                    value={config.decisionModel.model ?? selectedProvider?.model ?? ""}
                    disabled={busy}
                    options={modelOptions}
                    onChange={(model) => void savePatch({ decisionModel: { model } })}
                  />
                )}
                <input
                  className="settings-inline-input"
                  style={{ width: 170 }}
                  placeholder="e.g. gpt-4.1-mini"
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  onBlur={() => {
                    const next = customModel.trim();
                    if (next && next !== (config.decisionModel.model ?? "")) {
                      void savePatch({ decisionModel: { model: next } });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>
          </>
        )}

        <div className="settings-row">
          <div>
            <b>Risk confirmation threshold ({config.decisionModel.riskThreshold.toFixed(2)})</b>
            <span>Score above which ambiguous or irreversible UI actions require explicit confirmation</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="range"
              min={0.1}
              max={0.95}
              step={0.05}
              value={config.decisionModel.riskThreshold}
              disabled={busy}
              onChange={(e) =>
                void savePatch({
                  decisionModel: { riskThreshold: Number(e.target.value) },
                })
              }
            />
            <span className="vault-chip">{Math.round(config.decisionModel.riskThreshold * 100)}%</span>
          </div>
        </div>

        <label className="settings-choice">
          <div className="settings-choice-copy">
            <span>Decision timeout (ms)</span>
            <small>Maximum time (200–30000 ms) to wait for decision scoring before failing safe to confirmation.</small>
          </div>
          <input
            type="number"
            min={200}
            max={30_000}
            step={100}
            value={timeoutDraft}
            onChange={(e) => setTimeoutDraft(e.target.value)}
            onBlur={commitTimeout}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitTimeout();
            }}
          />
        </label>
      </div>

      <h3 className="settings-group-title" style={{ marginTop: 18 }}>Chorux Glide · Input &amp; Safety Stack</h3>
      <div className="power-mode-grid" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
        {INPUT_MODES.map(({ value, label, hint, Icon }) => {
          const active = config.inputMode === value;
          return (
            <button
              key={value}
              type="button"
              disabled={busy}
              className={classNames("power-mode-card", active && "active")}
              onClick={() => handleSelectMode(value)}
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

      <div className="settings-group" style={{ marginTop: 8 }}>
        <div className="settings-row">
          <div>
            <b>Allow Drive mode</b>
            <span>Explicit opt-in required before OS pointer clicks or synthetic keystrokes can take active focus</span>
          </div>
          <input
            type="checkbox"
            checked={config.allowDrive}
            disabled={busy}
            onChange={(e) => void savePatch({ allowDrive: e.target.checked })}
          />
        </div>

        <div className="settings-row">
          <div>
            <b>Confirmations on risky actions</b>
            <span>Prompt before Delete shortcuts, multiline Return text, or buttons labeled Send / Pay / Delete</span>
          </div>
          <input
            type="checkbox"
            checked={config.confirmations}
            disabled={busy}
            onChange={(e) => void savePatch({ confirmations: e.target.checked })}
          />
        </div>

        <div className="settings-row">
          <div>
            <b>Instant commands (0 LLM)</b>
            <span>Execute deterministic EN/RU commands (open app, scroll, back, shortcut) directly via Safety Gate</span>
          </div>
          <input
            type="checkbox"
            checked={config.instantCommands}
            disabled={busy}
            onChange={(e) => void savePatch({ instantCommands: e.target.checked })}
          />
        </div>

        <div className="settings-row">
          <div>
            <b>Double-Esc kill switch</b>
            <span>Pressing Escape twice within 1 second immediately halts in-flight Glide input and releases leases</span>
          </div>
          <input
            type="checkbox"
            checked={config.escKillSwitch}
            disabled={busy}
            onChange={(e) => void savePatch({ escKillSwitch: e.target.checked })}
          />
        </div>
      </div>

      <h3 className="settings-group-title" style={{ marginTop: 18 }}>Capability Feature Flags</h3>
      <div className="settings-group">
        {FLAG_META.map((item) => (
          <div className="settings-row" key={item.key}>
            <div>
              <b>{item.title}</b>
              <span>{item.description}</span>
            </div>
            <input
              type="checkbox"
              checked={config.flags[item.key]}
              disabled={busy}
              onChange={(e) =>
                void savePatch({
                  flags: { [item.key]: e.target.checked },
                })
              }
            />
          </div>
        ))}
      </div>

      <h3 className="settings-group-title" style={{ marginTop: 18 }}>Privacy-Excluded Apps</h3>
      <div className="settings-group" style={{ padding: "10px 14px" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
          {config.excludedApps.map((appName) => (
            <span
              key={appName}
              className="vault-chip is-accent"
              style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, padding: "2px 8px" }}
            >
              {appName}
              <button
                type="button"
                aria-label={`Remove ${appName}`}
                onClick={() => removeExcludedApp(appName)}
                style={{ cursor: "pointer", opacity: 0.7 }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <input
            className="settings-inline-input"
            placeholder="Add app name (e.g. Obsidian)"
            value={newExcludedApp}
            onChange={(e) => setNewExcludedApp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addExcludedApp();
            }}
          />
          <button type="button" className="ghost-mini" disabled={busy || !newExcludedApp.trim()} onClick={addExcludedApp}>
            Add app
          </button>
          <button
            type="button"
            className="ghost-mini"
            disabled={busy}
            onClick={() => void savePatch({ excludedApps: [...DEFAULT_EXCLUDED] }, "Restored default excluded apps.")}
          >
            Reset defaults
          </button>
        </div>
      </div>

      <h3 className="settings-group-title" style={{ marginTop: 18 }}>Instant Command &amp; Safety Gate Tester</h3>
      <div className="settings-group" style={{ padding: "10px 14px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Keyboard size={14} style={{ color: "var(--dim)" }} />
          <input
            className="settings-inline-input"
            style={{ width: 240 }}
            placeholder="открой Safari / press cmd+t / скролл вниз"
            value={testText}
            onChange={(e) => setTestText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRunTest();
            }}
          />
          <input
            className="settings-inline-input"
            style={{ width: 150 }}
            placeholder="Target app (optional)"
            value={testApp}
            onChange={(e) => setTestApp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleRunTest();
            }}
          />
          <button type="button" className="ghost-mini" disabled={testing || !testText.trim()} onClick={() => void handleRunTest()}>
            <Sparkles size={11} />
            {testing ? "Testing…" : "Test policy"}
          </button>
        </div>

        {testResult && (
          <div style={{ marginTop: 10, fontSize: 11.5, color: "var(--muted)", display: "flex", flexDirection: "column", gap: 4 }}>
            {testResult.disabled ? (
              <span>Instant commands are currently disabled.</span>
            ) : !testResult.matched ? (
              <span>No deterministic zero-LLM match ({testResult.error ?? "would escalate to Decision Model / planner"}).</span>
            ) : (
              <>
                <div>
                  <b>Verdict:</b>{" "}
                  <span className="vault-chip is-accent">
                    {testResult.verdict?.action ?? "unknown"}
                  </span>{" "}
                  <span>{testResult.verdict?.reason}</span>
                </div>
                {testResult.commands && testResult.commands.length > 0 && (
                  <div>
                    <b>Glide commands:</b>{" "}
                    <code>{testResult.commands.join(" ; ")}</code>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
