import { useCallback, useEffect, useState } from "react";
import {
  Check, ExternalLink, KeyRound, LoaderCircle, Plus, RefreshCw, ShieldAlert, Trash2, Unplug,
} from "lucide-react";
import { api } from "./api";
import { connectorBrandStyle, ConnectorBrandIcon } from "./BrandIcons";
import type { BotConnectorAccess, BotConnectorPublic, BotGroup, BotProfile, TelegramBridgeConfig } from "./types";
import { classNames } from "./util";
import { CustomSelect } from "./CustomSelect";

interface Props {
  botId?: string;
  botName?: string;
  botIsolated?: boolean;
  onChanged?: () => void;
  onOpenInAppBrowserLogin?: (connector: { id: string; label: string; loginUrl?: string }) => Promise<boolean>;
}

export function ConnectorsPanel({ botId, botName, botIsolated, onChanged, onOpenInAppBrowserLogin }: Props) {
  const [connectors, setConnectors] = useState<BotConnectorPublic[]>([]);
  const [browserAvailable, setBrowserAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; verified?: boolean; summary: string }>>({});
  const [tgBridge, setTgBridge] = useState<TelegramBridgeConfig | null>(null);
  const [tgBots, setTgBots] = useState<BotProfile[]>([]);
  const [tgGroups, setTgGroups] = useState<BotGroup[]>([]);
  const [tgSaving, setTgSaving] = useState(false);

  const [tokenModeFor, setTokenModeFor] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState<Record<string, string>>({});

  const [addingCustom, setAddingCustom] = useState(false);
  const [customLabel, setCustomLabel] = useState("");
  const [customUrl, setCustomUrl] = useState("https://");

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [res, bridge, allBots, allGroups] = await Promise.all([
        api.connectors(signal),
        api.telegramBridge(signal).catch(() => null),
        api.bots().catch(() => []),
        api.botGroups(signal).catch(() => []),
      ]);
      if (!signal?.aborted) {
        setConnectors(res.connectors);
        setBrowserAvailable(res.browserAvailable);
        setTgBridge(bridge);
        setTgBots(allBots);
        setTgGroups(allGroups);
        setError(undefined);
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setError(err instanceof Error ? err.message : "Could not load connectors.");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  async function saveTelegramBridge(patch: Partial<TelegramBridgeConfig>) {
    setTgSaving(true);
    try {
      const updated = await api.configureTelegramBridge(patch);
      setTgBridge(updated);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update Telegram bridge.");
    } finally {
      setTgSaving(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const anyConnecting = connectors.some((c) => c.status === "connecting");
  useEffect(() => {
    if (!anyConnecting) return;
    const timer = setInterval(() => void load(), 1800);
    return () => clearInterval(timer);
  }, [anyConnecting, load]);

  async function runConnect(id: string, input: { mode?: string; token?: string; access?: BotConnectorAccess }) {
    setBusyId(id);
    setError(undefined);
    try {
      await api.connectConnector(id, { ...input, ...(botId ? { botId } : {}) });
      if (input.token) {
        setTokenInput((cur) => ({ ...cur, [id]: "" }));
        setTokenModeFor((cur) => (cur === id ? null : cur));
      }
      setTestResults((cur) => {
        if (!(id in cur)) return cur;
        const copy = { ...cur };
        delete copy[id];
        return copy;
      });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function toggleBotGrant(connector: BotConnectorPublic, nextAccess: BotConnectorAccess | "inherit" | null) {
    if (!botId) return;
    setBusyId(connector.id);
    setError(undefined);
    try {
      await api.patchConnector(connector.id, nextAccess === "inherit" ? { botId, inheritTeam: true } : { botId, access: nextAccess });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update bot access.");
    } finally {
      setBusyId(null);
    }
  }

  async function shareAccount(id: string, teamAccess: BotConnectorAccess | null) {
    setBusyId(id);
    setError(undefined);
    try {
      await api.patchConnector(id, { teamAccess });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update team access.");
    } finally { setBusyId(null); }
  }

  async function handleTest(id: string) {
    setBusyId(id);
    setError(undefined);
    try {
      const res = await api.testConnector(id);
      setTestResults((cur) => ({ ...cur, [id]: { ok: res.ok, verified: res.verified, summary: res.summary } }));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Check failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDisconnect(id: string) {
    setBusyId(id);
    setError(undefined);
    try {
      await api.disconnectConnector(id);
      setTestResults((cur) => {
        const copy = { ...cur };
        delete copy[id];
        return copy;
      });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Disconnect failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAddCustom(event: React.FormEvent) {
    event.preventDefault();
    if (!customLabel.trim() || !customUrl.trim()) return;
    setBusyId("custom");
    setError(undefined);
    try {
      const created = await api.createCustomConnector({
        label: customLabel.trim(),
        loginUrl: customUrl.trim(),
        ...(botId ? { botId } : {}),
      });
      setAddingCustom(false);
      setCustomLabel("");
      setCustomUrl("https://");
      await api.connectConnector(created.id, {
        mode: onOpenInAppBrowserLogin ? "browser-inapp" : "browser-start",
        ...(botId ? { botId } : {}),
      });
      if (onOpenInAppBrowserLogin) {
        await onOpenInAppBrowserLogin({ id: created.id, label: created.label, loginUrl: created.loginUrl });
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add website.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteCustom(id: string) {
    setBusyId(id);
    setError(undefined);
    try {
      await api.deleteConnector(id);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete site.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className={classNames(botId ? "bot-inspector-content" : "connectors-settings-wrap")}>
      <div className="bot-conn-intro">
        <p className="bot-watch-intro">
          {botId
            ? `Local accounts stored on this Mac for ${botName ?? "this bot"}.`
            : "Local accounts stored on your Mac. Bots access only accounts you grant."}
        </p>
        {botId && botIsolated && (
          <p className="bot-conn-privacy-note">
            <ShieldAlert size={12} /> Private bot: external accounts remain disabled unless you turn them on here.
          </p>
        )}
      </div>

      {error && <p className="bot-error" role="alert">{error}</p>}

      {loading ? (
        <p className="bot-panel-empty" role="status">Checking local accounts…</p>
      ) : (
        <ul className="bot-conn-list">
          {connectors.map((c) => {
            const busy = busyId === c.id;
            const botAccess = botId ? c.botGrants?.[botId] : undefined;
            const connected = c.status === "connected";
            const connecting = c.status === "connecting";
            const profileCreated = !connected && !connecting && c.authType === "browser-vault" && c.sessionState === "profile_created";
            const unverified = connected && c.authType === "browser-vault" && c.verified !== true;
            const showTokenForm = tokenModeFor === c.id || (c.id === "github" && !c.autoDetected && !connected);
            const needsTelegramChat = c.id === "telegram" && connected && c.accountLabel?.includes("Detect chat");
            const testResult = testResults[c.id];

            return (
              <li
                key={c.id}
                className={classNames(
                  "bot-conn-card",
                  connected && "connected",
                  unverified && "unverified",
                  profileCreated && "profile-created",
                  connecting && "connecting",
                )}
              >
                <div className="bot-conn-top">
                  <span className="bot-conn-icon" style={connectorBrandStyle(c)}>
                    <ConnectorBrandIcon connector={c} size={16} />
                  </span>
                  <div className="bot-conn-title">
                    <div className="bot-conn-name-row">
                      <strong>{c.label}</strong>
                      {connected && !unverified && (
                        <span className="bot-conn-status on">
                          <Check size={10} /> Connected
                        </span>
                      )}
                      {connected && unverified && (
                        <span className="bot-conn-status warn">
                          <ShieldAlert size={10} /> Session saved · Unverified
                        </span>
                      )}
                      {connecting && (
                        <span className="bot-conn-status wait">
                          <LoaderCircle size={10} className="spin" /> {c.sessionState === "profile_created" ? "Profile created · Signing in…" : "Signing in…"}
                        </span>
                      )}
                      {profileCreated && (
                        <span className="bot-conn-status warn">
                          <ShieldAlert size={10} /> Profile created · Not signed in
                        </span>
                      )}
                    </div>
                    <span className="bot-conn-sub">
                      {c.verificationNote || c.accountLabel || c.description}
                    </span>
                  </div>
                </div>

                {c.error && <p className="bot-error">{c.error}</p>}
                {testResult && (
                  <div className={testResult.ok && testResult.verified !== false ? "bot-conn-test-ok" : testResult.ok ? "bot-conn-test-warn" : "bot-error"}>
                    {testResult.ok && testResult.verified !== false ? <Check size={11} /> : <ShieldAlert size={11} />}
                    <span>{testResult.summary}</span>
                  </div>
                )}

                {connected ? (
                  <div className="bot-conn-connected-controls">
                    {botId && (
                      <div className="bot-conn-grant-row">
                        <label className="bot-conn-enable">
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={Boolean(botAccess)}
                            onChange={(e) => void toggleBotGrant(c, e.target.checked ? c.defaultAccess : null)}
                          />
                          <span>Enable for {botName ?? "bot"}</span>
                        </label>
                        {c.teamAccess && !botIsolated && (
                          <button type="button" className="bot-text-action" disabled={busy}
                            onClick={() => void toggleBotGrant(c, "inherit")}>Use team default</button>
                        )}
                        {botAccess && (
                          <div className="bot-mode-group" role="group" aria-label={`${c.label} permission mode`}>
                            {(["read", "act"] as const).map((perm) => (
                              <button
                                key={perm}
                                type="button"
                                disabled={busy}
                                className={classNames("bot-mode-btn", botAccess === perm && "active")}
                                onClick={() => void toggleBotGrant(c, perm)}
                                title={perm === "read" ? "Read, monitor & create drafts safely" : "Allow posting, replying, commenting & sending"}
                              >
                                {perm === "read" ? "Read" : "Read & Act"}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {c.authType === "browser-vault" && !botIsolated && (
                      <>
                        <div className="bot-conn-grant-row">
                          <span>Team default</span>
                          <div className="bot-mode-group" role="group" aria-label={`${c.label} team access`}>
                            {([null, "read", "act"] as const).map(access => (
                              <button type="button" disabled={busy} key={access ?? "off"}
                                className={classNames("bot-mode-btn", (c.teamAccess ?? null) === access && "active")}
                                onClick={() => void shareAccount(c.id, access)}>
                                {access === "act" ? "Read & Act" : access ? "Read" : "Off"}
                              </button>
                            ))}
                          </div>
                        </div>
                        <small className="bot-conn-sub">Applies to current and future bots. Isolated bots and individual overrides are excluded.</small>
                      </>
                    )}
                    {needsTelegramChat && (
                      <div className="bot-conn-step">
                        <span>Step 2: Send <code>/start</code> to your bot in Telegram, then link your chat:</span>
                        <button
                          type="button"
                          className="bot-button"
                          disabled={busy}
                          onClick={() => void runConnect(c.id, { mode: "telegram-detect-chat" })}
                        >
                          {busy ? "Checking…" : "Detect my chat"}
                        </button>
                      </div>
                    )}

                    {c.id === "telegram" && (
                      <div className="bot-conn-step bot-tg-bridge-box">
                        <label className="bot-conn-enable">
                          <input
                            type="checkbox"
                            disabled={tgSaving}
                            checked={Boolean(tgBridge?.enabled)}
                            onChange={(e) => void saveTelegramBridge({
                              enabled: e.target.checked,
                              targetKind: tgBridge?.targetKind ?? "bot",
                              targetId: tgBridge?.targetId || botId || tgBots[0]?.id || "",
                            })}
                          />
                          <span>Two-way Telegram bridge (DM a bot or group directly from Telegram)</span>
                        </label>
                        {tgBridge?.enabled && (
                          <div className="bot-tg-bridge-row">
                            <CustomSelect
                              size="sm"
                              ariaLabel="Telegram target"
                              disabled={tgSaving}
                              value={`${tgBridge.targetKind}:${tgBridge.targetId}`}
                              options={[
                                ...tgBots.filter((b) => !b.isolated).map((b) => ({
                                  value: `bot:${b.id}`,
                                  label: `Bot: ${b.name}${b.isChief ? " (Chief)" : ""}`,
                                })),
                                ...tgGroups.map((g) => ({
                                  value: `group:${g.id}`,
                                  label: `Group: ${g.name} (${g.members.length})`,
                                })),
                              ]}
                              onChange={(val) => {
                                const [kind, ...rest] = val.split(":");
                                const targetId = rest.join(":");
                                if (!targetId) return;
                                void saveTelegramBridge({
                                  enabled: true,
                                  targetKind: kind === "group" ? "group" : "bot",
                                  targetId,
                                });
                              }}
                            />
                            <small>
                              {tgBridge.chatId
                                ? `Chat ${tgBridge.chatId} linked`
                                : "Send any message to your bot in Telegram to start"}
                            </small>
                            {tgBridge.lastError && <p className="bot-error">{tgBridge.lastError}</p>}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="bot-watch-actions">
                      <button type="button" className="bot-text-action" disabled={busy} onClick={() => void handleTest(c.id)}>
                        <RefreshCw size={11} /> Test
                      </button>
                      {c.authType === "browser-vault" && (
                        <button type="button" className="bot-text-action" disabled={busy || !browserAvailable}
                          onClick={async () => {
                            if (onOpenInAppBrowserLogin) {
                              await runConnect(c.id, { mode: "browser-inapp" });
                              await onOpenInAppBrowserLogin({ id: c.id, label: c.label, loginUrl: c.loginUrl });
                            } else {
                              await runConnect(c.id, { mode: "browser-start" });
                            }
                          }}>
                          Re-login
                        </button>
                      )}
                      <button type="button" className="bot-danger" disabled={busy} onClick={() => void handleDisconnect(c.id)}>
                        <Unplug size={11} /> Disconnect
                      </button>
                      {c.custom && (
                        <button type="button" className="bot-danger" disabled={busy} onClick={() => void handleDeleteCustom(c.id)}>
                          <Trash2 size={11} /> Delete
                        </button>
                      )}
                    </div>
                  </div>
                ) : connecting && c.authType === "browser-vault" ? (
                  <div className="bot-conn-step">
                    <span>{onOpenInAppBrowserLogin ? "Sign in inside Chorux's Browser tab, then save:" : "Sign in inside the browser, then save:"}</span>
                    <div className="bot-conn-btn-row">
                      <button
                        type="button"
                        className="bot-button primary"
                        disabled={busy}
                        onClick={() => void runConnect(c.id, { mode: "browser-finish" })}
                      >
                        {busy ? "Saving…" : "I signed in · Save session"}
                      </button>
                      {onOpenInAppBrowserLogin && (
                        <button
                          type="button"
                          className="bot-button"
                          disabled={busy}
                          onClick={() => void onOpenInAppBrowserLogin({ id: c.id, label: c.label, loginUrl: c.loginUrl })}
                        >
                          Open Browser tab
                        </button>
                      )}
                      <button
                        type="button"
                        className="bot-text-action"
                        disabled={busy}
                        onClick={() => void runConnect(c.id, { mode: "browser-cancel" })}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="bot-conn-setup">
                    {c.authType === "cli-or-token" && (
                      <>
                        {c.autoDetected && (
                          <div className="bot-conn-btn-row">
                            <button
                              type="button"
                              className="bot-button primary"
                              disabled={busy}
                              onClick={() => void runConnect(c.id, { mode: "auto-gh" })}
                            >
                              {busy ? "Connecting…" : `Connect ${c.autoDetected} (1 click)`}
                            </button>
                            <button
                              type="button"
                              className="bot-text-action"
                              onClick={() => setTokenModeFor((cur) => (cur === c.id ? null : c.id))}
                            >
                              <KeyRound size={11} /> {showTokenForm ? "Hide token" : "Use token"}
                            </button>
                          </div>
                        )}
                        {showTokenForm && (
                          <div className="bot-conn-token-form">
                            <input
                              type="password"
                              className="bot-conn-input"
                              placeholder="Paste GitHub PAT (ghp_... / github_pat_...)"
                              value={tokenInput[c.id] ?? ""}
                              onChange={(e) => setTokenInput((cur) => ({ ...cur, [c.id]: e.target.value }))}
                            />
                            <div className="bot-conn-btn-row">
                              <button
                                type="button"
                                className="bot-button"
                                disabled={busy || !(tokenInput[c.id] ?? "").trim()}
                                onClick={() => void runConnect(c.id, { mode: "token", token: tokenInput[c.id] })}
                              >
                                Save token
                              </button>
                              <a
                                className="bot-text-action"
                                href="https://github.com/settings/tokens/new?scopes=notifications,repo,read:user"
                                target="_blank"
                                rel="noreferrer"
                              >
                                Create token <ExternalLink size={10} />
                              </a>
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    {c.authType === "os-native" && (
                      <button
                        type="button"
                        className="bot-button primary"
                        disabled={busy}
                        onClick={() => void runConnect(c.id, { mode: "native" })}
                      >
                        {busy ? "Connecting…" : "Connect Apple Mail (1 click)"}
                      </button>
                    )}

                    {c.authType === "browser-vault" && (
                      <div className="bot-conn-btn-row">
                        <button
                          type="button"
                          className="bot-button"
                          disabled={busy || !browserAvailable}
                          onClick={async () => {
                            if (onOpenInAppBrowserLogin) {
                              await runConnect(c.id, { mode: "browser-inapp" });
                              await onOpenInAppBrowserLogin({ id: c.id, label: c.label, loginUrl: c.loginUrl });
                            } else {
                              await runConnect(c.id, { mode: "browser-start" });
                            }
                          }}
                        >
                          {busy ? "Opening browser…" : !browserAvailable ? "Install Chrome/Chromium" : profileCreated ? "Continue sign-in in Browser" : "Sign in in Browser"}
                        </button>
                        {profileCreated && (
                          <button type="button" className="bot-text-action" disabled={busy} onClick={() => void handleDisconnect(c.id)}>
                            Reset profile
                          </button>
                        )}
                        {c.custom && (
                          <button type="button" className="bot-danger" disabled={busy} onClick={() => void handleDeleteCustom(c.id)}>
                            Remove
                          </button>
                        )}
                      </div>
                    )}

                    {c.authType === "bot-token" && (
                      <div className="bot-conn-token-form">
                        <input
                          type="password"
                          className="bot-conn-input"
                          placeholder="Paste @BotFather token (123456:ABC...)"
                          value={tokenInput[c.id] ?? ""}
                          onChange={(e) => setTokenInput((cur) => ({ ...cur, [c.id]: e.target.value }))}
                        />
                        <div className="bot-conn-btn-row">
                          <button
                            type="button"
                            className="bot-button"
                            disabled={busy || !(tokenInput[c.id] ?? "").trim()}
                            onClick={() => void runConnect(c.id, { mode: "telegram-token", token: tokenInput[c.id] })}
                          >
                            {busy ? "Verifying…" : "Connect bot"}
                          </button>
                          <a className="bot-text-action" href="https://t.me/BotFather" target="_blank" rel="noreferrer">
                            Open @BotFather <ExternalLink size={10} />
                          </a>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="bot-conn-custom-wrap">
        {!addingCustom ? (
          <button type="button" className="bot-button" onClick={() => setAddingCustom(true)}>
            <Plus size={13} /> Add any website (Notion, Instagram, Linear…)
          </button>
        ) : (
          <form className="bot-watch-form bot-routine-form" onSubmit={(e) => void handleAddCustom(e)}>
            <label>
              Site name
              <span className="bot-watch-field">
                <input value={customLabel} onChange={(e) => setCustomLabel(e.target.value)} placeholder="e.g. Notion, Instagram, VC.ru" required />
              </span>
            </label>
            <label>
              Login URL
              <span className="bot-watch-field">
                <input value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} placeholder="https://..." required />
              </span>
            </label>
            <div className="bot-profile-actions">
              <button type="submit" className="bot-button primary" disabled={busyId === "custom" || !customLabel.trim()}>
                {busyId === "custom" ? "Opening…" : "Add & open sign-in"}
              </button>
              <button type="button" className="bot-text-action" onClick={() => setAddingCustom(false)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
