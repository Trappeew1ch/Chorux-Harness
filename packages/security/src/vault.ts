import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CredentialEntryPublic, CredentialSecretField, CredentialVaultPort } from "@chorux/core";
import {
  KeychainError,
  createSecretStore,
  isKeychainSupported,
  type KeychainErrorCode,
  type SecretDeleteResult,
  type SecretEntry,
  type SecretMigrationOptions,
  type SecretMigrationResult,
  type SecretStore,
  type SecretWriteResult,
} from "./keychain";

export const VAULT_KEYCHAIN_SERVICE = "com.chorux.vault";

export interface CredentialMetadataStore {
  listCredentials(): CredentialEntryPublic[];
  getCredential(id: string): CredentialEntryPublic | null;
  saveCredential(input: {
    id?: string;
    label: string;
    domains: string[];
    username: string;
    hasPassword: boolean;
    hasTotp: boolean;
    notes?: string;
  }): CredentialEntryPublic;
  deleteCredential(id: string): boolean;
}

export interface SaveCredentialInput {
  id?: string;
  label: string;
  domains: string[];
  username: string;
  password?: string;
  clearPassword?: boolean;
  totpSecret?: string;
  clearTotp?: boolean;
  notes?: string;
}

interface StoredSecretPayload {
  password?: string;
  totpSecret?: string;
}

/* ------------------------------------------------------------------ */
/* Base32 + RFC 4226 / RFC 6238 TOTP                                   */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function parseTotpSecret(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("TOTP secret cannot be empty.");
  let candidate = trimmed;
  if (/^otpauth:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid otpauth:// TOTP URI.");
    }
    const secretParam = parsed.searchParams.get("secret");
    if (!secretParam) throw new Error("otpauth:// URI is missing a secret parameter.");
    candidate = secretParam;
  }
  const normalized = candidate.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) {
    throw new Error("TOTP secret must be valid Base32 (A-Z, 2-7).");
  }
  if (decodeBase32(normalized).length === 0) {
    throw new Error("TOTP secret is too short.");
  }
  return normalized;
}

function decodeBase32(input: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid Base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotp(
  rawSecret: string,
  nowMs = Date.now(),
  stepSec = 30,
  digits = 6,
): { code: string; remainingSec: number } {
  const secret = parseTotpSecret(rawSecret);
  const key = decodeBase32(secret);
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / stepSec);
  const remainingSec = stepSec - (epochSec % stepSec);

  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);

  const digest = createHmac("sha1", key).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binCode =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  const mod = 10 ** digits;
  const code = String(binCode % mod).padStart(digits, "0");
  return { code, remainingSec };
}

/* ------------------------------------------------------------------ */
/* Domain matching                                                     */
/* ------------------------------------------------------------------ */

export function normalizeDomainRule(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (/^https?:\/\//.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    value = value.replace(/\/.*$/, "").replace(/:\d+$/, "");
  }
  if (value.startsWith("*.")) value = value.slice(2);
  if (!value || /\s/.test(value) || value.startsWith(".") || value.endsWith(".") || value.includes("*")) {
    return null;
  }
  return value;
}

export function domainMatchesUrl(domains: readonly string[], pageUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return false;

  for (const rawRule of domains) {
    const rule = normalizeDomainRule(rawRule);
    if (!rule) continue;
    if (hostname === rule || hostname.endsWith(`.${rule}`)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Encrypted file SecretStore fallback (non-macOS / tests)             */
/* ------------------------------------------------------------------ */

interface EncryptedBlob {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

export class EncryptedFileSecretStore implements SecretStore {
  public readonly platform: NodeJS.Platform = process.platform;
  public readonly service: string;
  private readonly encPath: string;
  private readonly keyPath: string;
  private lock: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string, service = VAULT_KEYCHAIN_SERVICE) {
    this.service = service;
    this.encPath = join(dataDir, "vault.enc");
    this.keyPath = join(dataDir, "vault.key");
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(() => undefined, () => undefined);
    return run;
  }

  private getOrCreateKey(): Buffer {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) return buf;
    }
    const key = randomBytes(32);
    writeFileSync(this.keyPath, key.toString("hex") + "\n", { mode: 0o600 });
    try { chmodSync(this.keyPath, 0o600); } catch { /* ignore */ }
    return key;
  }

  private readMap(): Record<string, string> {
    if (!existsSync(this.encPath)) return {};
    const raw = readFileSync(this.encPath, "utf8").trim();
    if (!raw) return {};
    const blob = JSON.parse(raw) as EncryptedBlob;
    if (blob.v !== 1) throw new Error("Unsupported vault format.");
    const key = this.getOrCreateKey();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(blob.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plaintext) as Record<string, string>;
  }

  private writeMap(map: Record<string, string>): void {
    const key = this.getOrCreateKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(map), "utf8"), cipher.final()]);
    const blob: EncryptedBlob = {
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
    };
    writeFileSync(this.encPath, JSON.stringify(blob), { mode: 0o600 });
    try { chmodSync(this.encPath, 0o600); } catch { /* ignore */ }
  }

  async get(account: string): Promise<string | null> {
    return this.withLock(async () => {
      const map = this.readMap();
      return Object.prototype.hasOwnProperty.call(map, account) ? map[account] : null;
    });
  }

  async set(account: string, value: string): Promise<void> {
    return this.withLock(async () => {
      const map = this.readMap();
      map[account] = value;
      this.writeMap(map);
    });
  }

  async delete(account: string): Promise<boolean> {
    return this.withLock(async () => {
      const map = this.readMap();
      if (!Object.prototype.hasOwnProperty.call(map, account)) return false;
      delete map[account];
      this.writeMap(map);
      return true;
    });
  }

  async exists(account: string): Promise<boolean> {
    return (await this.get(account)) !== null;
  }

  async getMany(accounts: readonly string[]): Promise<Map<string, string | null>> {
    return this.withLock(async () => {
      const map = this.readMap();
      const out = new Map<string, string | null>();
      for (const account of accounts) {
        out.set(account, Object.prototype.hasOwnProperty.call(map, account) ? map[account] : null);
      }
      return out;
    });
  }

  async setMany(entries: readonly SecretEntry[]): Promise<SecretWriteResult[]> {
    return this.withLock(async () => {
      const map = this.readMap();
      const out: SecretWriteResult[] = [];
      for (const entry of entries) {
        map[entry.account] = entry.value;
        out.push({ account: entry.account, status: "written" });
      }
      this.writeMap(map);
      return out;
    });
  }

  async deleteMany(accounts: readonly string[]): Promise<SecretDeleteResult[]> {
    return this.withLock(async () => {
      const map = this.readMap();
      const out: SecretDeleteResult[] = [];
      for (const account of accounts) {
        if (Object.prototype.hasOwnProperty.call(map, account)) {
          delete map[account];
          out.push({ account, status: "deleted" });
        } else {
          out.push({ account, status: "not-found" });
        }
      }
      this.writeMap(map);
      return out;
    });
  }

  async migrate(entries: readonly SecretEntry[], options: SecretMigrationOptions = {}): Promise<SecretMigrationResult[]> {
    return this.withLock(async () => {
      const map = this.readMap();
      const overwrite = options.overwrite ?? false;
      const out: SecretMigrationResult[] = [];
      let dirty = false;
      for (const entry of entries) {
        const present = Object.prototype.hasOwnProperty.call(map, entry.account);
        if (present && !overwrite) {
          out.push({ account: entry.account, status: "skipped" });
        } else if (options.dryRun) {
          out.push({ account: entry.account, status: present ? "would-overwrite" : "would-write" });
        } else {
          map[entry.account] = entry.value;
          dirty = true;
          out.push({ account: entry.account, status: present ? "overwritten" : "written" });
        }
      }
      if (dirty) this.writeMap(map);
      return out;
    });
  }

  async migrateSecrets(secrets: Readonly<Record<string, string>>, options?: SecretMigrationOptions): Promise<SecretMigrationResult[]> {
    return this.migrate(Object.entries(secrets).map(([account, value]) => ({ account, value })), options);
  }
}

export function createVaultSecretStore(dataDir: string): SecretStore {
  if (isKeychainSupported()) {
    return createSecretStore({ service: VAULT_KEYCHAIN_SERVICE });
  }
  return new EncryptedFileSecretStore(dataDir, VAULT_KEYCHAIN_SERVICE);
}

/* ------------------------------------------------------------------ */
/* CredentialVault                                                     */
/* ------------------------------------------------------------------ */

function secretAccount(credentialId: string): string {
  return `cred:${credentialId}`;
}

export class CredentialVault implements CredentialVaultPort {
  private readonly store: CredentialMetadataStore;
  private readonly secrets: SecretStore;

  constructor(opts: { store: CredentialMetadataStore; secrets: SecretStore }) {
    this.store = opts.store;
    this.secrets = opts.secrets;
  }

  list(): CredentialEntryPublic[] {
    return this.store.listCredentials();
  }

  get(credentialId: string): CredentialEntryPublic | null {
    return this.store.getCredential(credentialId);
  }

  findForUrl(url: string): CredentialEntryPublic[] {
    return this.list().filter((entry) => domainMatchesUrl(entry.domains, url));
  }

  private async readSecrets(credentialId: string): Promise<StoredSecretPayload> {
    try {
      const raw = await this.secrets.get(secretAccount(credentialId));
      if (!raw) return {};
      const parsed = JSON.parse(raw) as StoredSecretPayload;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      if (error instanceof KeychainError) throw error;
      return {};
    }
  }

  async save(input: SaveCredentialInput): Promise<CredentialEntryPublic> {
    const label = input.label.trim();
    if (!label) throw new Error("Credential label is required.");

    const domains = [...new Set(
      input.domains.map((d) => normalizeDomainRule(d)).filter((d): d is string => Boolean(d)),
    )];
    if (!domains.length) throw new Error("At least one valid domain is required.");

    const existing = input.id ? this.store.getCredential(input.id) : null;
    if (input.id && !existing) {
      throw new Error(`Credential not found: ${input.id}`);
    }

    const prevSecrets = existing ? await this.readSecrets(existing.id) : {};
    const nextSecrets: StoredSecretPayload = { ...prevSecrets };

    if (input.clearPassword) {
      delete nextSecrets.password;
    } else if (typeof input.password === "string" && input.password.length > 0) {
      nextSecrets.password = input.password;
    }

    if (input.clearTotp) {
      delete nextSecrets.totpSecret;
    } else if (typeof input.totpSecret === "string" && input.totpSecret.trim().length > 0) {
      const normalizedSecret = parseTotpSecret(input.totpSecret);
      generateTotp(normalizedSecret);
      nextSecrets.totpSecret = normalizedSecret;
    }

    const saved = this.store.saveCredential({
      id: existing?.id,
      label,
      domains,
      username: input.username.trim(),
      hasPassword: Boolean(nextSecrets.password),
      hasTotp: Boolean(nextSecrets.totpSecret),
      notes: input.notes?.trim() ?? existing?.notes ?? "",
    });

    const acct = secretAccount(saved.id);
    if (nextSecrets.password || nextSecrets.totpSecret) {
      await this.secrets.set(acct, JSON.stringify(nextSecrets));
    } else {
      await this.secrets.delete(acct).catch(() => false);
    }

    return saved;
  }

  async delete(credentialId: string): Promise<boolean> {
    const deleted = this.store.deleteCredential(credentialId);
    await this.secrets.delete(secretAccount(credentialId)).catch(() => false);
    return deleted;
  }

  async previewTotp(credentialId: string): Promise<{ code: string; remainingSec: number } | null> {
    const entry = this.store.getCredential(credentialId);
    if (!entry || !entry.hasTotp) return null;
    const secrets = await this.readSecrets(credentialId);
    if (!secrets.totpSecret) return null;
    return generateTotp(secrets.totpSecret);
  }

  async resolveField(
    credentialId: string,
    field: CredentialSecretField,
    pageUrl: string,
  ): Promise<{ ok: true; value: string; label: string } | { ok: false; error: string }> {
    const entry = this.store.getCredential(credentialId);
    if (!entry) {
      return { ok: false, error: `Credential not found: ${credentialId}` };
    }
    if (!domainMatchesUrl(entry.domains, pageUrl)) {
      return {
        ok: false,
        error: `Domain restriction blocked "${entry.label}": current page (${pageUrl}) does not match allowed domains (${entry.domains.join(", ")}).`,
      };
    }

    if (field === "username") {
      if (!entry.username) return { ok: false, error: `Credential "${entry.label}" has no username configured.` };
      return { ok: true, value: entry.username, label: entry.label };
    }

    const secrets = await this.readSecrets(entry.id);
    if (field === "password") {
      if (!secrets.password) return { ok: false, error: `Credential "${entry.label}" has no password stored.` };
      return { ok: true, value: secrets.password, label: entry.label };
    }

    if (!secrets.totpSecret) {
      return { ok: false, error: `Credential "${entry.label}" has no 2FA TOTP secret stored.` };
    }
    const { code } = generateTotp(secrets.totpSecret);
    return { ok: true, value: code, label: entry.label };
  }
}

export type { KeychainErrorCode };
