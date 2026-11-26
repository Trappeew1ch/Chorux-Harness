import { spawn } from "node:child_process";

export const DEFAULT_KEYCHAIN_SERVICE = "com.chorux.secrets";
export const PROVIDER_KEYCHAIN_SERVICE = "com.chorux.provider-keys";
export const KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE = 44;
export const MAX_KEYCHAIN_SECRET_BYTES = 1024 * 1024;

export type KeychainErrorCode =
  | "invalid-input"
  | "unsupported-platform"
  | "command-failed"
  | "command-aborted"
  | "command-timed-out"
  | "output-too-large";

export class KeychainError extends Error {
  constructor(
    public readonly code: KeychainErrorCode,
    message: string,
    public readonly exitCode?: number,
  ) {
    super(message);
    this.name = "KeychainError";
  }
}

export interface SecretEntry {
  account: string;
  value: string;
}

export interface SecretWriteResult {
  account: string;
  status: "written" | "failed";
  error?: KeychainErrorCode;
}

export interface SecretDeleteResult {
  account: string;
  status: "deleted" | "not-found" | "failed";
  error?: KeychainErrorCode;
}

export type SecretMigrationStatus =
  | "written"
  | "overwritten"
  | "skipped"
  | "would-write"
  | "would-overwrite"
  | "failed";

export interface SecretMigrationResult {
  account: string;
  status: SecretMigrationStatus;
  error?: KeychainErrorCode;
}

export interface SecretMigrationOptions {
  /** Existing items are preserved by default. */
  overwrite?: boolean;
  /** Check and report without changing the keychain. */
  dryRun?: boolean;
}

export interface SecretStore {
  readonly platform: NodeJS.Platform;
  readonly service: string;
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<boolean>;
  exists(account: string): Promise<boolean>;
  getMany(accounts: readonly string[]): Promise<Map<string, string | null>>;
  setMany(entries: readonly SecretEntry[]): Promise<SecretWriteResult[]>;
  deleteMany(accounts: readonly string[]): Promise<SecretDeleteResult[]>;
  migrate(entries: readonly SecretEntry[], options?: SecretMigrationOptions): Promise<SecretMigrationResult[]>;
  migrateSecrets(secrets: Readonly<Record<string, string>>, options?: SecretMigrationOptions): Promise<SecretMigrationResult[]>;
}

export interface KeychainCommandRequest {
  /** The only production argument is "-i"; command text travels over stdin. */
  args: readonly string[];
  input: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface KeychainCommandResult {
  stdout: Uint8Array;
  stderr: Uint8Array;
  exitCode: number;
}

export interface KeychainCommandRunner {
  run(request: KeychainCommandRequest): Promise<KeychainCommandResult>;
}

export interface MacKeychainOptions {
  service?: string;
  runner?: KeychainCommandRunner;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function assertLabel(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new KeychainError("invalid-input", `${label} must be a non-empty string of at most 4096 characters.`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new KeychainError("invalid-input", `${label} must not contain control characters.`);
  }
}

function assertSecret(value: string): void {
  if (typeof value !== "string") {
    throw new KeychainError("invalid-input", "Secret value must be a string.");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_KEYCHAIN_SECRET_BYTES) {
    throw new KeychainError("invalid-input", "Secret value is too large.");
  }
}

/** POSIX single-quoting for the security CLI's interactive command parser. */
export function quoteKeychainArgument(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

export function providerKeyAccount(providerId: string): string {
  assertLabel(providerId, "Provider ID");
  return `provider:${providerId}`;
}

function bytes(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function decodePassword(output: Uint8Array): string {
  const value = bytes(output);
  // `security find-generic-password -w` appends exactly one line feed.
  const password = value.length > 0 && value[value.length - 1] === 0x0a
    ? value.subarray(0, value.length - 1)
    : value;
  return password.toString("utf8");
}

/** Capture-only runner. Never puts command text, account names, or secrets in argv. */
export function spawnSecurityCommand(request: KeychainCommandRequest): Promise<KeychainCommandResult> {
  if (request.signal?.aborted) {
    return Promise.reject(new KeychainError("command-aborted", "Keychain operation was aborted."));
  }

  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", [...request.args], {
      env: process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: KeychainError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const kill = (): void => {
      try { child.kill("SIGKILL"); } catch { /* process already exited */ }
    };
    const onAbort = (): void => {
      kill();
      fail(new KeychainError("command-aborted", "Keychain operation was aborted."));
    };
    const timer = setTimeout(() => {
      kill();
      fail(new KeychainError("command-timed-out", "Keychain operation timed out."));
    }, request.timeoutMs);

    request.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_KEYCHAIN_SECRET_BYTES * 2) {
        kill();
        fail(new KeychainError("output-too-large", "Keychain command returned too much data."));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_KEYCHAIN_SECRET_BYTES * 2) {
        kill();
        fail(new KeychainError("output-too-large", "Keychain command returned too much data."));
        return;
      }
      stderr.push(chunk);
    });
    child.once("error", () => fail(new KeychainError("command-failed", "Keychain command could not be started.")));
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === null) {
        reject(new KeychainError("command-failed", `Keychain command terminated by ${signal ?? "an unknown signal"}.`));
        return;
      }
      resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode: code });
    });
    child.stdin.on("error", () => fail(new KeychainError("command-failed", "Keychain command input could not be written.")));
    child.stdin.end(request.input, "utf8");
  });
}

function validateEntries(entries: readonly SecretEntry[]): SecretEntry[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    assertLabel(entry.account, "Account");
    assertSecret(entry.value);
    if (seen.has(entry.account)) {
      throw new KeychainError("invalid-input", "Batch entries must have unique accounts.");
    }
    seen.add(entry.account);
    return { account: entry.account, value: entry.value };
  });
}

function validateAccounts(accounts: readonly string[]): string[] {
  const seen = new Set<string>();
  return accounts.map((account) => {
    assertLabel(account, "Account");
    if (seen.has(account)) {
      throw new KeychainError("invalid-input", "Batch accounts must be unique.");
    }
    seen.add(account);
    return account;
  });
}

export class MacKeychainSecretStore implements SecretStore {
  readonly platform = "darwin" as const;
  readonly service: string;
  private readonly runner: KeychainCommandRunner;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;

  constructor(options: MacKeychainOptions = {}) {
    this.service = options.service ?? DEFAULT_KEYCHAIN_SERVICE;
    assertLabel(this.service, "Service");
    this.runner = options.runner ?? { run: spawnSecurityCommand };
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new KeychainError("invalid-input", "Keychain timeout must be positive.");
    }
    this.signal = options.signal;
  }

  private async execute(command: string): Promise<KeychainCommandResult> {
    try {
      return await this.runner.run({
        args: ["-i"],
        input: `${command}\n`,
        timeoutMs: this.timeoutMs,
        signal: this.signal,
      });
    } catch (error) {
      if (error instanceof KeychainError) throw error;
      throw new KeychainError("command-failed", "Keychain command failed.");
    }
  }

  private selectors(account: string): string {
    assertLabel(account, "Account");
    return `-a ${quoteKeychainArgument(account)} -s ${quoteKeychainArgument(this.service)}`;
  }

  private assertSuccess(operation: string, result: KeychainCommandResult, allowNotFound = false): void {
    if (result.exitCode === 0) return;
    if (allowNotFound && result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE) return;
    // Deliberately omit stderr/stdout: they can contain keychain metadata or secrets.
    throw new KeychainError("command-failed", `${operation} failed (security exit ${result.exitCode}).`, result.exitCode);
  }

  async get(account: string): Promise<string | null> {
    const result = await this.execute(`find-generic-password ${this.selectors(account)} -w`);
    if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE) return null;
    this.assertSuccess("Keychain read", result);
    if (result.stdout.byteLength > MAX_KEYCHAIN_SECRET_BYTES + 1) {
      throw new KeychainError("output-too-large", "Keychain item is too large.");
    }
    return decodePassword(result.stdout);
  }

  async set(account: string, value: string): Promise<void> {
    const selectors = this.selectors(account);
    assertSecret(value);
    // Hex keeps arbitrary UTF-8 (including quotes/newlines) out of the interactive command syntax.
    // The encoded value is sent on stdin, never as a process argument.
    const result = await this.execute(`add-generic-password ${selectors} -U -X '${Buffer.from(value, "utf8").toString("hex")}'`);
    this.assertSuccess("Keychain write", result);
  }

  async delete(account: string): Promise<boolean> {
    const result = await this.execute(`delete-generic-password ${this.selectors(account)}`);
    if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE) return false;
    this.assertSuccess("Keychain delete", result);
    return true;
  }

  async exists(account: string): Promise<boolean> {
    // No -g/-w: existence checks never retrieve the secret.
    const result = await this.execute(`find-generic-password ${this.selectors(account)}`);
    if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE) return false;
    this.assertSuccess("Keychain lookup", result);
    return true;
  }

  async getMany(accounts: readonly string[]): Promise<Map<string, string | null>> {
    const values = new Map<string, string | null>();
    for (const account of validateAccounts(accounts)) values.set(account, await this.get(account));
    return values;
  }

  async setMany(entries: readonly SecretEntry[]): Promise<SecretWriteResult[]> {
    const normalized = validateEntries(entries);
    const results: SecretWriteResult[] = [];
    for (const entry of normalized) {
      try {
        await this.set(entry.account, entry.value);
        results.push({ account: entry.account, status: "written" });
      } catch (error) {
        results.push({ account: entry.account, status: "failed", error: this.errorCode(error) });
      }
    }
    return results;
  }

  async deleteMany(accounts: readonly string[]): Promise<SecretDeleteResult[]> {
    const results: SecretDeleteResult[] = [];
    for (const account of validateAccounts(accounts)) {
      try {
        const deleted = await this.delete(account);
        results.push({ account, status: deleted ? "deleted" : "not-found" });
      } catch (error) {
        results.push({ account, status: "failed", error: this.errorCode(error) });
      }
    }
    return results;
  }

  async migrate(entries: readonly SecretEntry[], options: SecretMigrationOptions = {}): Promise<SecretMigrationResult[]> {
    const normalized = validateEntries(entries);
    const overwrite = options.overwrite ?? false;
    const results: SecretMigrationResult[] = [];
    for (const entry of normalized) {
      try {
        const present = await this.exists(entry.account);
        if (present && !overwrite) {
          results.push({ account: entry.account, status: "skipped" });
        } else if (options.dryRun) {
          results.push({ account: entry.account, status: present ? "would-overwrite" : "would-write" });
        } else {
          await this.set(entry.account, entry.value);
          results.push({ account: entry.account, status: present ? "overwritten" : "written" });
        }
      } catch (error) {
        results.push({ account: entry.account, status: "failed", error: this.errorCode(error) });
      }
    }
    return results;
  }

  async migrateSecrets(secrets: Readonly<Record<string, string>>, options?: SecretMigrationOptions): Promise<SecretMigrationResult[]> {
    return this.migrate(Object.entries(secrets).map(([account, value]) => ({ account, value })), options);
  }

  private errorCode(error: unknown): KeychainErrorCode {
    return error instanceof KeychainError ? error.code : "command-failed";
  }
}

class UnsupportedSecretStore implements SecretStore {
  constructor(
    public readonly platform: NodeJS.Platform,
    public readonly service: string,
  ) {}

  private async unavailable(): Promise<never> {
    throw new KeychainError("unsupported-platform", "macOS Keychain storage is only available on darwin.");
  }

  get(): Promise<string | null> { return this.unavailable(); }
  set(): Promise<void> { return this.unavailable(); }
  delete(): Promise<boolean> { return this.unavailable(); }
  exists(): Promise<boolean> { return this.unavailable(); }
  getMany(): Promise<Map<string, string | null>> { return this.unavailable(); }
  setMany(): Promise<SecretWriteResult[]> { return this.unavailable(); }
  deleteMany(): Promise<SecretDeleteResult[]> { return this.unavailable(); }
  migrate(): Promise<SecretMigrationResult[]> { return this.unavailable(); }
  migrateSecrets(): Promise<SecretMigrationResult[]> { return this.unavailable(); }
}

export function isKeychainSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

export function createSecretStore(options: MacKeychainOptions & { platform?: NodeJS.Platform } = {}): SecretStore {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return new UnsupportedSecretStore(platform, options.service ?? DEFAULT_KEYCHAIN_SERVICE);
  }
  return new MacKeychainSecretStore(options);
}
