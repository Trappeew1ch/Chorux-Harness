import { useEffect, useState } from "react";
import { Eye, EyeOff, KeyRound, ShieldCheck } from "lucide-react";
import type { CredentialEntryPublic } from "./types";
import { api } from "./api";
import { classNames } from "./util";

interface Props {
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

interface DraftCredential {
  id?: string;
  label: string;
  domainsText: string;
  username: string;
  password: string;
  clearPassword: boolean;
  hasExistingPassword: boolean;
  totpSecret: string;
  clearTotp: boolean;
  hasExistingTotp: boolean;
  notes: string;
}

const EMPTY_DRAFT: DraftCredential = {
  label: "",
  domainsText: "",
  username: "",
  password: "",
  clearPassword: false,
  hasExistingPassword: false,
  totpSecret: "",
  clearTotp: false,
  hasExistingTotp: false,
  notes: "",
};

export function VaultSettings({ onToast }: Props) {
  const [rows, setRows] = useState<CredentialEntryPublic[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<DraftCredential | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [showTotp, setShowTotp] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [totpPreview, setTotpPreview] = useState<Record<string, { code: string; remainingSec: number }>>({});

  async function refresh() {
    setLoading(true);
    try {
      setRows(await api.vaultList());
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load Credential Vault.", "error");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  function startNew() {
    setShowPassword(false);
    setShowTotp(false);
    setDraft({ ...EMPTY_DRAFT });
  }

  function startEdit(entry: CredentialEntryPublic) {
    setShowPassword(false);
    setShowTotp(false);
    setDraft({
      id: entry.id,
      label: entry.label,
      domainsText: entry.domains.join(", "),
      username: entry.username,
      password: "",
      clearPassword: false,
      hasExistingPassword: entry.hasPassword,
      totpSecret: "",
      clearTotp: false,
      hasExistingTotp: entry.hasTotp,
      notes: entry.notes,
    });
  }

  async function save() {
    if (!draft) return;
    const domains = draft.domainsText.split(",").map((s) => s.trim()).filter(Boolean);
    if (!draft.label.trim()) {
      onToast("Label is required.", "error");
      return;
    }
    if (!domains.length) {
      onToast("At least one domain is required (e.g. instagram.com).", "error");
      return;
    }
    setBusy(true);
    try {
      await api.vaultSave({
        id: draft.id,
        label: draft.label.trim(),
        domains,
        username: draft.username.trim(),
        password: draft.password || undefined,
        clearPassword: draft.clearPassword,
        totpSecret: draft.totpSecret.trim() || undefined,
        clearTotp: draft.clearTotp,
        notes: draft.notes.trim(),
      });
      setDraft(null);
      await refresh();
      onToast("Credential saved securely.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save credential.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    try {
      await api.vaultDelete(id);
      setConfirmDeleteId(null);
      setTotpPreview((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await refresh();
      onToast("Credential deleted.", "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not delete credential.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function testTotp(id: string) {
    try {
      const res = await api.vaultTotpPreview(id);
      setTotpPreview((prev) => ({ ...prev, [id]: res }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not generate 2FA code.", "error");
    }
  }

  return (
    <div className="automations-wrap">
      <div className="vault-banner">
        <ShieldCheck size={14} />
        <span>
          Passwords and 2FA secrets stay in macOS Keychain (or encrypted local vault). The browser injects them only on matching domains — never into model context or chat logs.
        </span>
      </div>

      <div className="automations-actions">
        <span>{loading ? "Loading…" : `${rows.length} credential${rows.length === 1 ? "" : "s"}`}</span>
        <button type="button" className={classNames("primary-mini", busy && "disabled")} onClick={startNew}>
          Add credential
        </button>
      </div>

      {draft && (
        <div className="automation-form">
          <div className="field-row">
            <div className="field">
              <span>Label</span>
              <input
                autoFocus
                value={draft.label}
                placeholder="Instagram Work"
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
              />
            </div>
            <div className="field">
              <span>Allowed domains (comma-separated)</span>
              <input
                value={draft.domainsText}
                placeholder="instagram.com, threads.net"
                onChange={(e) => setDraft({ ...draft, domainsText: e.target.value })}
              />
            </div>
          </div>

          <div className="field">
            <span>Username / Email</span>
            <input
              value={draft.username}
              placeholder="name@example.com"
              onChange={(e) => setDraft({ ...draft, username: e.target.value })}
            />
          </div>

          <div className="field-row">
            <div className="field">
              <span>{draft.hasExistingPassword ? "Password (leave blank to keep)" : "Password"}</span>
              <div className="vault-secret-input">
                <input
                  type={showPassword ? "text" : "password"}
                  value={draft.password}
                  disabled={draft.clearPassword}
                  placeholder={draft.hasExistingPassword ? "••••••••" : "Enter password"}
                  onChange={(e) => setDraft({ ...draft, password: e.target.value })}
                />
                <button
                  type="button"
                  className="icon-btn"
                  title={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              </div>
              {draft.hasExistingPassword && (
                <label className="automation-reuse">
                  <input
                    type="checkbox"
                    checked={draft.clearPassword}
                    onChange={(e) => setDraft({ ...draft, clearPassword: e.target.checked, password: e.target.checked ? "" : draft.password })}
                  />
                  <span>Remove stored password</span>
                </label>
              )}
            </div>

            <div className="field">
              <span>{draft.hasExistingTotp ? "2FA TOTP secret (leave blank to keep)" : "2FA TOTP secret / otpauth://"}</span>
              <div className="vault-secret-input">
                <input
                  type={showTotp ? "text" : "password"}
                  value={draft.totpSecret}
                  disabled={draft.clearTotp}
                  placeholder={draft.hasExistingTotp ? "•••• (stored)" : "JBSWY3DPEHPK3PXP or otpauth://…"}
                  onChange={(e) => setDraft({ ...draft, totpSecret: e.target.value })}
                />
                <button
                  type="button"
                  className="icon-btn"
                  title={showTotp ? "Hide TOTP secret" : "Show TOTP secret"}
                  onClick={() => setShowTotp((v) => !v)}
                >
                  {showTotp ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              </div>
              {draft.hasExistingTotp && (
                <label className="automation-reuse">
                  <input
                    type="checkbox"
                    checked={draft.clearTotp}
                    onChange={(e) => setDraft({ ...draft, clearTotp: e.target.checked, totpSecret: e.target.checked ? "" : draft.totpSecret })}
                  />
                  <span>Remove stored 2FA secret</span>
                </label>
              )}
            </div>
          </div>

          <div className="field">
            <span>Notes (visible to agent for choosing the right account)</span>
            <input
              value={draft.notes}
              placeholder="Primary brand account for daily posting"
              onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
            />
          </div>

          <div className="automation-form-actions">
            <button type="button" className="ghost-mini" onClick={() => setDraft(null)}>Cancel</button>
            <button type="button" className="primary-mini" disabled={busy} onClick={() => void save()}>
              {draft.id ? "Save" : "Add"}
            </button>
          </div>
        </div>
      )}

      {!loading && rows.length === 0 && !draft && (
        <p className="automations-empty">
          No credentials stored yet. Add website logins here so the agent can sign in via Browser without ever seeing your passwords or 2FA codes in chat.
        </p>
      )}

      {rows.map((entry) => {
        const preview = totpPreview[entry.id];
        return (
          <div className="automation-row" key={entry.id}>
            <KeyRound size={14} className="vault-row-icon" />
            <div className="automation-main">
              <b>{entry.label}</b>
              <span>{entry.username || "(no username)"}</span>
              <div className="vault-meta-row">
                {entry.domains.map((domain) => (
                  <span key={domain} className="vault-chip">{domain}</span>
                ))}
                {entry.hasPassword && <span className="vault-chip is-accent">Password</span>}
                {entry.hasTotp && <span className="vault-chip is-accent">2FA</span>}
              </div>
              {preview && (
                <span className="vault-totp-code">
                  2FA code: {preview.code} ({preview.remainingSec}s left)
                </span>
              )}
            </div>
            <div className="automation-actions-row">
              {entry.hasTotp && (
                <button type="button" className="ghost-mini" onClick={() => void testTotp(entry.id)}>
                  Test 2FA
                </button>
              )}
              <button type="button" className="ghost-mini" onClick={() => startEdit(entry)}>Edit</button>
              {confirmDeleteId === entry.id ? (
                <>
                  <button type="button" className="ghost-mini danger" disabled={busy} onClick={() => void remove(entry.id)}>Confirm</button>
                  <button type="button" className="ghost-mini" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                </>
              ) : (
                <button type="button" className="ghost-mini danger" disabled={busy} onClick={() => setConfirmDeleteId(entry.id)}>Delete</button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
