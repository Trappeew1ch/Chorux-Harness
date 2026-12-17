import { Database } from "bun:sqlite";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  BotConnectorAccess, BotConnectorAuthType, BotConnectorCategory, BotConnectorPublic,
  BotConnectorSessionState, BotConnectorStatus, BrowserVaultProfile, ConnectorBridge, ConnectorToolCall,
} from "@chorux/core";
import { createSecretStore, type SecretStore } from "@chorux/security";
import type { Storage } from "@chorux/storage";
import { screenshotBrowser } from "@chorux/tools";
import type { BotProfile } from "./bots";

const execFileAsync = promisify(execFile);

export const BOT_CONNECTORS_KV_KEY = "chorux:bot-connectors:v1";

interface ConnectorPreset {
  id: string;
  kind: string;
  label: string;
  description: string;
  category: BotConnectorCategory;
  authType: BotConnectorAuthType;
  loginUrl?: string;
  domains?: string[];
  defaultAccess: BotConnectorAccess;
}

export const PRESET_CONNECTORS: ConnectorPreset[] = [
  {
    id: "github",
    kind: "github",
    label: "GitHub",
    description: "Notifications, PR reviews, issues, repos, and comments from your account.",
    category: "code",
    authType: "cli-or-token",
    loginUrl: "https://github.com/settings/tokens",
    domains: ["github.com"],
    defaultAccess: "read",
  },
  {
    id: "apple-mail",
    kind: "apple-mail",
    label: "Apple Mail",
    description: "Read unread inbox threads, search messages, and create drafts locally via Mail.app.",
    category: "mail",
    authType: "os-native",
    defaultAccess: "read",
  },
  {
    id: "gmail",
    kind: "gmail",
    label: "Gmail Web",
    description: "Sign in once in Chromium for full Gmail Web search, labels, and triage.",
    category: "mail",
    authType: "browser-vault",
    loginUrl: "https://mail.google.com",
    domains: ["mail.google.com", "accounts.google.com"],
    defaultAccess: "read",
  },
  {
    id: "x",
    kind: "x",
    label: "X (Twitter)",
    description: "Monitor your feed, mentions, bookmarks, and draft or post updates with zero API fees.",
    category: "social",
    authType: "browser-vault",
    loginUrl: "https://x.com/i/flow/login",
    domains: ["x.com", "twitter.com"],
    defaultAccess: "read",
  },
  {
    id: "linkedin",
    kind: "linkedin",
    label: "LinkedIn",
    description: "Track messages, notifications, and draft posts using your signed-in session.",
    category: "social",
    authType: "browser-vault",
    loginUrl: "https://www.linkedin.com/login",
    domains: ["linkedin.com", "www.linkedin.com"],
    defaultAccess: "read",
  },
  {
    id: "reddit",
    kind: "reddit",
    label: "Reddit",
    description: "Follow saved posts, inbox replies, and niche subreddits in your account.",
    category: "social",
    authType: "browser-vault",
    loginUrl: "https://www.reddit.com/login",
    domains: ["reddit.com", "www.reddit.com", "old.reddit.com"],
    defaultAccess: "read",
  },
  {
    id: "telegram",
    kind: "telegram",
    label: "Telegram",
    description: "Free personal @BotFather alert channel and quick message bridge.",
    category: "messaging",
    authType: "bot-token",
    loginUrl: "https://t.me/BotFather",
    defaultAccess: "act",
  },
];

interface StoredConnectorRecord {
  id: string;
  kind: string;
  label: string;
  description: string;
  category: BotConnectorCategory;
  authType: BotConnectorAuthType;
  status: BotConnectorStatus;
  sessionState?: BotConnectorSessionState;
  verified?: boolean;
  verificationNote?: string;
  restoreOnCancel?: boolean;
  accountLabel?: string;
  authMethod?: "gh-cli" | "token" | "os-native" | "browser-vault" | "bot-token";
  loginUrl?: string;
  domains?: string[];
  defaultAccess: BotConnectorAccess;
  botGrants: Record<string, BotConnectorAccess>;
  teamAccess?: BotConnectorAccess;
  excludedBots?: string[];
  telegramChatId?: string;
  telegramBotUsername?: string;
  custom?: boolean;
  error?: string;
  updatedAt: number;
}

export interface ConnectorManagerDeps {
  listBots?: () => BotProfile[];
  storage: Storage;
  dataDir: string;
  secretStore?: SecretStore;
  fetchImpl?: typeof fetch;
  execImpl?: (file: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
  findBrowser?: () => Promise<string | undefined>;
  spawnBrowserLogin?: (executable: string, profileDir: string, loginUrl: string) => ChildProcess;
  platform?: NodeJS.Platform;
  hostsYmlPath?: string;
  onConnected?: (connectorId: string) => void;
  onCloseProfileBrowser?: (connectorId: string) => void;
}

function defaultExec(file: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; timeout?: number }) {
  return execFileAsync(file, args, {
    timeout: opts?.timeout ?? 10_000,
    maxBuffer: 2 * 1024 * 1024,
    ...(opts?.env ? { env: opts.env } : {}),
  });
}

function defaultSpawnLogin(executable: string, profileDir: string, loginUrl: string): ChildProcess {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const child = spawn(executable, [
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
    loginUrl,
  ], {
    detached: false,
    stdio: "ignore",
    env: { HOME: homedir(), PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: process.env.LANG },
  });
  return child;
}

function parseGhHostsUser(hostsPath: string): string | undefined {
  try {
    if (!existsSync(hostsPath)) return undefined;
    const raw = readFileSync(hostsPath, "utf8");
    const match = /^\s*user:\s*([A-Za-z0-9._-]+)\s*$/m.exec(raw);
    return match?.[1];
  } catch {
    return undefined;
  }
}

interface BrowserVaultInspection {
  hasProfile: boolean;
  hasCookieDb: boolean;
  domainCookieCount: number;
}

function hasBrowserProfileData(dir: string): boolean {
  return existsSync(join(dir, "Default")) || existsSync(join(dir, "Local State"));
}

function domainMatchesCookieHost(hostKey: string, domains: string[]): boolean {
  const host = hostKey.trim().toLowerCase().replace(/^\./, "");
  if (!host) return false;
  return domains.some((raw) => {
    const d = raw.trim().toLowerCase().replace(/^\./, "");
    return Boolean(d) && (host === d || host.endsWith(`.${d}`));
  });
}

/**
 * Inspect Chromium profile files on disk without claiming authenticated login.
 * Profile folders (`Default`/`Local State`) only indicate browser initialization;
 * Cookies SQLite gives a best-effort count of stored cookies for the site domain.
 */
function inspectBrowserVaultProfile(dir: string, domains: string[] = []): BrowserVaultInspection {
  const hasProfile = hasBrowserProfileData(dir);
  const cookiesPath = join(dir, "Default", "Cookies");
  if (!hasProfile || !existsSync(cookiesPath)) {
    return { hasProfile, hasCookieDb: false, domainCookieCount: 0 };
  }
  let db: Database | null = null;
  try {
    db = new Database(cookiesPath, { readonly: true });
    const rows = db.query("SELECT host_key FROM cookies").all() as Array<{ host_key?: unknown }>;
    const normalizedDomains = domains.filter((d) => Boolean(d.trim()));
    const domainCookieCount = normalizedDomains.length
      ? rows.filter((r) => typeof r.host_key === "string" && domainMatchesCookieHost(r.host_key, normalizedDomains)).length
      : rows.length;
    return { hasProfile, hasCookieDb: true, domainCookieCount };
  } catch {
    return { hasProfile, hasCookieDb: true, domainCookieCount: 0 };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function browserVaultDetails(
  rec: StoredConnectorRecord,
  status: BotConnectorStatus,
  info: BrowserVaultInspection,
): {
  sessionState: BotConnectorSessionState;
  verified: boolean;
  verificationNote?: string;
  accountLabel?: string;
} {
  const domain = rec.domains?.[0] ?? rec.label;
  if (status === "connected") {
    if (rec.verified === true && rec.sessionState === "verified") {
      return {
        sessionState: "verified",
        verified: true,
        accountLabel: rec.accountLabel || `Signed in verified (${domain})`,
        verificationNote: rec.verificationNote || `Sign-in verified for ${domain}.`,
      };
    }
    const label = info.hasCookieDb && info.domainCookieCount === 0
      ? `Session saved · no cookies for ${domain}`
      : `Session saved · sign-in unverified (${domain})`;
    const note = info.hasCookieDb
      ? (info.domainCookieCount > 0
        ? `Chromium profile and ${info.domainCookieCount} cookie(s) for ${domain} saved; account sign-in is unverified.`
        : `Chromium profile saved, but no cookies for ${domain} were detected; account sign-in is unverified.`)
      : `Chromium profile saved for ${domain}; account sign-in cannot be verified without opening the site.`;
    return {
      sessionState: "unverified",
      verified: false,
      accountLabel: label,
      verificationNote: note,
    };
  }
  if (status === "connecting") {
    return {
      sessionState: info.hasProfile ? "profile_created" : "none",
      verified: false,
      accountLabel: info.hasProfile ? `Profile created · awaiting save (${domain})` : rec.accountLabel,
      verificationNote: info.hasProfile
        ? "Chromium profile created on disk. Finish signing in, then click Save session."
        : undefined,
    };
  }
  if (info.hasProfile) {
    return {
      sessionState: "profile_created",
      verified: false,
      accountLabel: `Profile created · sign-in not saved (${domain})`,
      verificationNote: "Browser profile exists on disk, but no signed-in session has been saved or verified.",
    };
  }
  return { sessionState: "none", verified: false };
}

function normalizeCustomWebUrl(raw: string): { loginUrl: string; domains: string[] } {
  const url = new URL(raw.trim());
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Enter a valid HTTP or HTTPS login URL without credentials.");
  }
  const host = url.hostname.toLowerCase();
  const root = host.startsWith("www.") ? host.slice(4) : host;
  return {
    loginUrl: url.href,
    domains: Array.from(new Set([host, root])),
  };
}

export class BotConnectorsManager {
  private readonly secrets: SecretStore;
  private readonly fetchFn: typeof fetch;
  private readonly execFn: NonNullable<ConnectorManagerDeps["execImpl"]>;
  private readonly findBrowserFn: () => Promise<string | undefined>;
  private readonly spawnLoginFn: NonNullable<ConnectorManagerDeps["spawnBrowserLogin"]>;
  private readonly platform: NodeJS.Platform;
  private readonly hostsYmlPath: string;
  private readonly loginWindows = new Map<string, ChildProcess>();

  constructor(private readonly deps: ConnectorManagerDeps) {
    this.secrets = deps.secretStore ?? createSecretStore({ service: "com.chorux.bot-connectors" });
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.execFn = deps.execImpl ?? defaultExec;
    this.findBrowserFn = deps.findBrowser ?? screenshotBrowser;
    this.spawnLoginFn = deps.spawnBrowserLogin ?? defaultSpawnLogin;
    this.platform = deps.platform ?? process.platform;
    this.hostsYmlPath = deps.hostsYmlPath ?? join(homedir(), ".config", "gh", "hosts.yml");
  }

  private readStore(): Record<string, StoredConnectorRecord> {
    const raw = this.deps.storage.getKV<Record<string, StoredConnectorRecord>>(BOT_CONNECTORS_KV_KEY, {});
    return raw && typeof raw === "object" ? raw : {};
  }

  private writeStore(map: Record<string, StoredConnectorRecord>): void {
    this.deps.storage.setKV(BOT_CONNECTORS_KV_KEY, map);
  }

  private allRecords(): StoredConnectorRecord[] {
    const saved = this.readStore();
    const out: StoredConnectorRecord[] = [];
    for (const preset of PRESET_CONNECTORS) {
      if (preset.id === "apple-mail" && this.platform !== "darwin") continue;
      const existing = saved[preset.id];
      out.push(existing
        ? { ...preset, ...existing, domains: existing.domains ?? preset.domains, loginUrl: existing.loginUrl ?? preset.loginUrl }
        : {
            ...preset,
            status: "available",
            botGrants: {},
            updatedAt: 0,
          });
    }
    for (const rec of Object.values(saved)) {
      if (rec.custom && !out.some((item) => item.id === rec.id)) {
        out.push(rec);
      }
    }
    return out;
  }

  private profileDirFor(connectorId: string): string {
    const safe = connectorId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return join(this.deps.dataDir, "connector-profiles", safe);
  }

  private secretKey(connectorId: string): string {
    return `connector:${connectorId}:token`;
  }

  private effectiveGrants(rec: StoredConnectorRecord) {
    const grants = { ...rec.botGrants };
    if (rec.teamAccess) {
      for (const bot of this.deps.listBots?.() ?? []) {
        if (!bot.isolated && !rec.excludedBots?.includes(bot.id)) grants[bot.id] ??= rec.teamAccess;
      }
    }
    return grants;
  }

  private recordToPublic(rec: StoredConnectorRecord, ghUser?: string): BotConnectorPublic {
    const status: BotConnectorStatus = this.loginWindows.has(rec.id) ? "connecting" : rec.status;
    let autoDetected: string | undefined;
    if (rec.id === "github" && ghUser) autoDetected = `@${ghUser}`;
    else if (rec.id === "apple-mail" && this.platform === "darwin") autoDetected = "Mail.app";
    let sessionState: BotConnectorSessionState | undefined = status === "connected" ? "verified" : "none";
    let verified: boolean | undefined = status === "connected" ? true : undefined;
    let verificationNote = rec.verificationNote;
    let accountLabel = rec.accountLabel;
    if (rec.authType === "browser-vault") {
      const info = inspectBrowserVaultProfile(this.profileDirFor(rec.id), rec.domains ?? []);
      const details = browserVaultDetails(rec, status, info);
      sessionState = details.sessionState;
      verified = details.verified;
      verificationNote = details.verificationNote;
      accountLabel = details.accountLabel;
    }
    return {
      id: rec.id,
      kind: rec.kind,
      label: rec.label,
      description: rec.description,
      category: rec.category,
      authType: rec.authType,
      status,
      ...(sessionState ? { sessionState } : {}),
      ...(verified !== undefined ? { verified } : {}),
      ...(verificationNote ? { verificationNote } : {}),
      accountLabel,
      loginUrl: rec.loginUrl,
      domains: rec.domains,
      defaultAccess: rec.defaultAccess,
      botGrants: this.effectiveGrants(rec),
      teamAccess: rec.teamAccess,
      ...(autoDetected ? { autoDetected } : {}),
      ...(rec.custom ? { custom: true } : {}),
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
    };
  }

  async listPublic(): Promise<{ connectors: BotConnectorPublic[]; browserAvailable: boolean; platform: NodeJS.Platform }> {
    const ghUser = parseGhHostsUser(this.hostsYmlPath);
    const browserAvailable = Boolean(await this.findBrowserFn());
    return {
      connectors: this.allRecords().map((rec) => this.recordToPublic(rec, ghUser)),
      browserAvailable,
      platform: this.platform,
    };
  }

  getRecord(id: string): StoredConnectorRecord | undefined {
    return this.allRecords().find((rec) => rec.id === id);
  }

  /** Return the decrypted Telegram Bot API token when Telegram is connected. */
  async telegramBotToken(): Promise<string | undefined> {
    const rec = this.getRecord("telegram");
    if (!rec || rec.status !== "connected") return undefined;
    return (await this.secrets.get(this.secretKey("telegram"))) ?? undefined;
  }

  private saveRecord(rec: StoredConnectorRecord): void {
    const map = this.readStore();
    map[rec.id] = { ...rec, updatedAt: Date.now() };
    this.writeStore(map);
  }

  private applyBotGrantOnConnect(rec: StoredConnectorRecord, botId: string | undefined, bots: BotProfile[], access?: BotConnectorAccess): StoredConnectorRecord {
    const grants = { ...(rec.botGrants ?? {}) };
    const effectiveAccess = access ?? rec.defaultAccess;
    if (botId) {
      grants[botId] = effectiveAccess;
    } else {
      for (const bot of bots) {
        if (!bot.isolated && !(bot.id in grants)) {
          grants[bot.id] = effectiveAccess;
        }
      }
    }
    return { ...rec, botGrants: grants };
  }

  createCustomWebConnector(input: { label: string; loginUrl: string; botId?: string }, bots: BotProfile[]): BotConnectorPublic {
    const label = input.label.trim();
    if (!label || label.length > 60) throw new Error("Provide a short site name (1-60 characters).");
    const { loginUrl, domains } = normalizeCustomWebUrl(input.loginUrl);
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "site";
    const id = `web-${slug}-${randomUUID().slice(0, 6)}`;
    let rec: StoredConnectorRecord = {
      id,
      kind: "custom-web",
      label,
      description: `Signed-in Chromium session for ${domains[0]}.`,
      category: "web",
      authType: "browser-vault",
      status: "available",
      loginUrl,
      domains,
      defaultAccess: "read",
      botGrants: {},
      custom: true,
      updatedAt: Date.now(),
    };
    if (input.botId) rec = this.applyBotGrantOnConnect(rec, input.botId, bots);
    this.saveRecord(rec);
    return this.recordToPublic(rec);
  }

  async connect(
    id: string,
    body: { mode?: string; token?: string; botId?: string; access?: BotConnectorAccess; launchGhWeb?: boolean },
    bots: BotProfile[],
  ): Promise<BotConnectorPublic> {
    const existing = this.getRecord(id);
    if (!existing) throw new Error("Connector not found.");
    const mode = body.mode;

    if (id === "github") {
      let token = body.token?.trim();
      let authMethod: "gh-cli" | "token" = "token";
      if (mode === "auto-gh" || (!token && mode !== "token")) {
        const ghOut = await this.execFn("gh", ["auth", "token"], { timeout: 4000 }).catch(() => null);
        const ghToken = ghOut?.stdout.trim();
        if (!ghToken) {
          throw new Error("No signed-in gh CLI session found. Sign in via `gh auth login` or paste a GitHub token.");
        }
        token = ghToken;
        authMethod = "gh-cli";
      }
      if (!token) throw new Error("Paste a GitHub personal access token or connect with gh CLI.");
      const user = await this.githubRequest<{ login?: string }>("/user", token);
      if (!user.login) throw new Error("Could not verify GitHub user account.");
      await this.secrets.set(this.secretKey(id), token);
      let next: StoredConnectorRecord = {
        ...existing,
        status: "connected",
        authMethod,
        accountLabel: `@${user.login}`,
        error: undefined,
        updatedAt: Date.now(),
      };
      next = this.applyBotGrantOnConnect(next, body.botId, bots, body.access);
      this.saveRecord(next);
      return this.recordToPublic(next, parseGhHostsUser(this.hostsYmlPath));
    }

    if (id === "apple-mail") {
      if (this.platform !== "darwin") throw new Error("Apple Mail connector is available on macOS only.");
      const summary = await this.runAppleMail("ping", {});
      let next: StoredConnectorRecord = {
        ...existing,
        status: "connected",
        authMethod: "os-native",
        accountLabel: summary,
        error: undefined,
        updatedAt: Date.now(),
      };
      next = this.applyBotGrantOnConnect(next, body.botId, bots, body.access);
      this.saveRecord(next);
      return this.recordToPublic(next);
    }

    if (id === "telegram") {
      if (mode === "telegram-detect-chat") {
        const token = await this.secrets.get(this.secretKey(id));
        if (!token) throw new Error("Save your @BotFather token first.");
        const updates = await this.telegramRequest<Array<{ message?: { chat?: { id?: number; username?: string; first_name?: string } } }>>(
          token,
          "getUpdates?limit=20",
        );
        const last = [...updates].reverse().find((u) => u.message?.chat?.id !== undefined);
        if (!last?.message?.chat?.id) {
          throw new Error(`No /start message seen yet. Open @${existing.telegramBotUsername || "your_bot"} in Telegram, send /start, then click Detect chat again.`);
        }
        const chat = last.message.chat;
        const chatName = chat.username ? `@${chat.username}` : (chat.first_name || String(chat.id));
        const botName = existing.telegramBotUsername ? `@${existing.telegramBotUsername}` : "Telegram Bot";
        let next: StoredConnectorRecord = {
          ...existing,
          status: "connected",
          authMethod: "bot-token",
          telegramChatId: String(chat.id),
          accountLabel: `${botName} → ${chatName}`,
          error: undefined,
          updatedAt: Date.now(),
        };
        next = this.applyBotGrantOnConnect(next, body.botId, bots, body.access);
        this.saveRecord(next);
        return this.recordToPublic(next);
      }
      const token = body.token?.trim();
      if (!token || !/^\d{5,16}:[A-Za-z0-9_-]{20,}$/.test(token)) {
        throw new Error("Paste a valid Telegram @BotFather bot token (format 123456:ABC...).");
      }
      const me = await this.telegramRequest<{ username?: string; first_name?: string }>(token, "getMe");
      if (!me.username) throw new Error("Telegram did not return a bot profile for that token.");
      await this.secrets.set(this.secretKey(id), token);
      const chatUpdates = await this.telegramRequest<Array<{ message?: { chat?: { id?: number; username?: string; first_name?: string } } }>>(
        token,
        "getUpdates?limit=20",
      ).catch(() => []);
      const lastChat = [...chatUpdates].reverse().find((u) => u.message?.chat?.id !== undefined)?.message?.chat;
      const chatLabel = lastChat?.id
        ? ` → ${lastChat.username ? `@${lastChat.username}` : (lastChat.first_name || String(lastChat.id))}`
        : " · send /start & Detect chat";
      let next: StoredConnectorRecord = {
        ...existing,
        status: "connected",
        authMethod: "bot-token",
        telegramBotUsername: me.username,
        telegramChatId: lastChat?.id ? String(lastChat.id) : existing.telegramChatId,
        accountLabel: `@${me.username}${chatLabel}`,
        error: undefined,
        updatedAt: Date.now(),
      };
      next = this.applyBotGrantOnConnect(next, body.botId, bots, body.access);
      this.saveRecord(next);
      return this.recordToPublic(next);
    }

    if (existing.authType === "browser-vault") {
      if (mode === "browser-finish") {
        const proc = this.loginWindows.get(id);
        if (proc) {
          this.loginWindows.delete(id);
          try { proc.kill("SIGTERM"); } catch { /* ignore */ }
          await Bun.sleep(450);
        }
        if (this.deps.onCloseProfileBrowser) {
          this.deps.onCloseProfileBrowser(id);
          await Bun.sleep(250);
        }
        const profileDir = this.profileDirFor(id);
        const info = inspectBrowserVaultProfile(profileDir, existing.domains ?? []);
        if (!info.hasProfile) {
          const failed: StoredConnectorRecord = {
            ...existing,
            status: "available",
            sessionState: "none",
            verified: false,
            verificationNote: undefined,
            accountLabel: undefined,
            restoreOnCancel: undefined,
            error: "No browser session was saved. Sign in inside the Browser tab, then click Save session.",
            updatedAt: Date.now(),
          };
          this.saveRecord(failed);
          return this.recordToPublic(failed);
        }
        const details = browserVaultDetails({ ...existing, verified: false, sessionState: "unverified" }, "connected", info);
        let next: StoredConnectorRecord = {
          ...existing,
          status: "connected",
          authMethod: "browser-vault",
          sessionState: details.sessionState,
          verified: details.verified,
          verificationNote: details.verificationNote,
          accountLabel: details.accountLabel,
          restoreOnCancel: undefined,
          error: undefined,
          updatedAt: Date.now(),
        };
        next = this.applyBotGrantOnConnect(next, body.botId, bots, body.access);
        this.saveRecord(next);
        this.deps.onConnected?.(id);
        return this.recordToPublic(next);
      }

      if (mode === "browser-cancel") {
        const proc = this.loginWindows.get(id);
        if (proc) {
          this.loginWindows.delete(id);
          try { proc.kill("SIGTERM"); } catch { /* ignore */ }
        }
        this.deps.onCloseProfileBrowser?.(id);
        const info = inspectBrowserVaultProfile(this.profileDirFor(id), existing.domains ?? []);
        const restoreConnected = Boolean(existing.restoreOnCancel && info.hasProfile);
        const restoredStatus: BotConnectorStatus = restoreConnected ? "connected" : "available";
        const details = browserVaultDetails(existing, restoredStatus, info);
        const reset: StoredConnectorRecord = {
          ...existing,
          status: restoredStatus,
          sessionState: details.sessionState,
          verified: details.verified,
          verificationNote: details.verificationNote,
          accountLabel: details.accountLabel,
          restoreOnCancel: undefined,
          error: undefined,
          updatedAt: Date.now(),
        };
        this.saveRecord(reset);
        return this.recordToPublic(reset);
      }

      const restoreOnCancel = existing.status === "connected" || Boolean(existing.restoreOnCancel);
      if (mode === "browser-inapp") {
        const connecting: StoredConnectorRecord = {
          ...existing,
          status: "connecting",
          sessionState: existing.status === "connected" ? existing.sessionState : undefined,
          restoreOnCancel,
          error: undefined,
          updatedAt: Date.now(),
        };
        this.saveRecord(connecting);
        return this.recordToPublic(connecting);
      }

      const executable = await this.findBrowserFn();
      if (!executable) throw new Error("Install Chrome, Chromium, or Edge to use Browser Vault sign-in.");
      if (this.loginWindows.has(id)) {
        return this.recordToPublic({ ...existing, status: "connecting" });
      }
      const profileDir = this.profileDirFor(id);
      const loginUrl = existing.loginUrl ?? "https://about:blank";
      const child = this.spawnLoginFn(executable, profileDir, loginUrl);
      this.loginWindows.set(id, child);
      child.once("exit", () => {
        this.loginWindows.delete(id);
        const cur = this.getRecord(id);
        if (cur && cur.status === "connecting") {
          const info = inspectBrowserVaultProfile(profileDir, cur.domains ?? []);
          const restoredStatus: BotConnectorStatus = cur.restoreOnCancel && info.hasProfile ? "connected" : "available";
          const details = browserVaultDetails(cur, restoredStatus, info);
          this.saveRecord({
            ...cur,
            status: restoredStatus,
            authMethod: restoredStatus === "connected" ? "browser-vault" : undefined,
            sessionState: details.sessionState,
            verified: details.verified,
            verificationNote: restoredStatus === "available" && info.hasProfile
              ? "Sign-in window closed before saving session. Chromium profile exists on disk, not signed in."
              : details.verificationNote,
            accountLabel: details.accountLabel,
            restoreOnCancel: undefined,
            error: undefined,
            updatedAt: Date.now(),
          });
        }
      });
      const connecting: StoredConnectorRecord = {
        ...existing,
        status: "connecting",
        restoreOnCancel,
        error: undefined,
        updatedAt: Date.now(),
      };
      this.saveRecord(connecting);
      return this.recordToPublic(connecting);
    }

    throw new Error(`Unsupported connect flow for ${id}.`);
  }

  finishTeamImport(id: string, access: BotConnectorAccess) {
    const record = this.getRecord(id);
    if (!record?.custom || record.status !== "available") throw new Error("Shared account changed during import.");
    this.saveRecord({ ...record, status: "connected", sessionState: "session_saved", teamAccess: access });
  }

  patchConnector(id: string, patch: { inheritTeam?: boolean; teamAccess?: BotConnectorAccess | null; botId?: string; access?: BotConnectorAccess | null; defaultAccess?: BotConnectorAccess }): BotConnectorPublic {
    const existing = this.getRecord(id);
    if (!existing) throw new Error("Connector not found.");
    const grants = { ...(existing.botGrants ?? {}) };
    const excluded = new Set(existing.excludedBots);
    let teamAccess = existing.teamAccess;
    if (patch.teamAccess !== undefined) {
      if (existing.authType !== "browser-vault" || ![null, "read", "act"].includes(patch.teamAccess)) {
        throw new Error("Invalid shared profile access.");
      }
      teamAccess = patch.teamAccess ?? undefined;
    }
    if (patch.botId) {
      if (patch.inheritTeam === true) {
        delete grants[patch.botId];
        excluded.delete(patch.botId);
      } else if (patch.access === null && teamAccess) excluded.add(patch.botId);
      else if (patch.access) excluded.delete(patch.botId);
      if (patch.access === null) delete grants[patch.botId];
      else if (patch.access === "read" || patch.access === "act") grants[patch.botId] = patch.access;
    }
    const next: StoredConnectorRecord = {
      ...existing,
      botGrants: grants, teamAccess, excludedBots: [...excluded],
      defaultAccess: patch.defaultAccess === "read" || patch.defaultAccess === "act" ? patch.defaultAccess : existing.defaultAccess,
      updatedAt: Date.now(),
    };
    this.saveRecord(next);
    if (existing.authType === "browser-vault") this.deps.onCloseProfileBrowser?.(id);
    return this.recordToPublic(next, parseGhHostsUser(this.hostsYmlPath));
  }

  async testConnector(id: string): Promise<{ ok: boolean; verified?: boolean; summary: string; connector: BotConnectorPublic }> {
    const rec = this.getRecord(id);
    if (!rec) throw new Error("Connector not found.");
    if (rec.status !== "connected") {
      if (rec.authType === "browser-vault" && hasBrowserProfileData(this.profileDirFor(id))) {
        throw new Error(`${rec.label} has an unsaved Chromium profile on disk. Sign in and click Save session first.`);
      }
      throw new Error(`${rec.label} is not connected yet.`);
    }
    if (id === "github") {
      const token = await this.secrets.get(this.secretKey(id));
      if (!token) throw new Error("Saved GitHub token is missing. Reconnect GitHub.");
      const user = await this.githubRequest<{ login?: string }>("/user", token);
      const notifs = await this.githubRequest<unknown[]>("/notifications?per_page=10", token).catch(() => []);
      return {
        ok: true,
        verified: true,
        summary: `@${user.login ?? "github"} verified · ${notifs.length} unread notification(s)`,
        connector: this.recordToPublic(rec, parseGhHostsUser(this.hostsYmlPath)),
      };
    }
    if (id === "apple-mail") {
      const summary = await this.runAppleMail("ping", {});
      return { ok: true, verified: true, summary, connector: this.recordToPublic(rec) };
    }
    if (id === "telegram") {
      const token = await this.secrets.get(this.secretKey(id));
      if (!token) throw new Error("Saved Telegram bot token is missing.");
      const me = await this.telegramRequest<{ username?: string }>(token, "getMe");
      const bound = rec.telegramChatId ? `chat ${rec.telegramChatId} linked` : "awaiting /start chat link";
      return { ok: true, verified: true, summary: `@${me.username ?? "bot"} online · ${bound}`, connector: this.recordToPublic(rec) };
    }
    const profileDir = this.profileDirFor(id);
    const domains = rec.domains ?? [];
    const domainLabel = domains.join(", ") || rec.label;
    const info = inspectBrowserVaultProfile(profileDir, domains);
    if (!info.hasProfile) throw new Error("Browser Vault profile not found. Reconnect this site.");
    const connector = this.recordToPublic(rec);
    if (rec.verified && rec.sessionState === "verified") {
      return { ok: true, verified: true, summary: `Sign-in verified (${domainLabel})`, connector };
    }
    if (info.hasCookieDb && info.domainCookieCount === 0) {
      return {
        ok: false,
        verified: false,
        summary: `Chromium profile exists, but 0 cookies matched ${domainLabel}. Account sign-in is not verified.`,
        connector,
      };
    }
    return {
      ok: true,
      verified: false,
      summary: info.hasCookieDb
        ? `Session profile saved (${info.domainCookieCount} cookie(s) for ${domainLabel}), but account sign-in is unverified.`
        : `Browser profile saved (${domainLabel}), but account sign-in is unverified on arbitrary sites.`,
      connector,
    };
  }

  private async stopLoginWindow(id: string): Promise<void> {
    const proc = this.loginWindows.get(id);
    if (!proc) return;
    this.loginWindows.delete(id);
    if (typeof proc.pid !== "number") {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      proc.once("exit", done);
      try { proc.kill("SIGTERM"); } catch { done(); }
      const force = setTimeout(() => {
        if (!settled) {
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
        }
        done();
      }, 350);
      force.unref?.();
    });
  }

  async disconnect(id: string): Promise<BotConnectorPublic> {
    const existing = this.getRecord(id);
    if (!existing) throw new Error("Connector not found.");
    await this.stopLoginWindow(id);
    if (this.deps.onCloseProfileBrowser) {
      this.deps.onCloseProfileBrowser(id);
      await Bun.sleep(200);
    }
    await this.secrets.delete(this.secretKey(id)).catch(() => undefined);
    try { rmSync(this.profileDirFor(id), { recursive: true, force: true }); } catch { /* ignore */ }
    const next: StoredConnectorRecord = {
      ...existing,
      status: "available",
      teamAccess: undefined,
      authMethod: undefined,
      sessionState: undefined,
      verified: undefined,
      verificationNote: undefined,
      restoreOnCancel: undefined,
      accountLabel: undefined,
      telegramChatId: undefined,
      telegramBotUsername: undefined,
      error: undefined,
      updatedAt: Date.now(),
    };
    this.saveRecord(next);
    return this.recordToPublic(next, parseGhHostsUser(this.hostsYmlPath));
  }

  async deleteCustom(id: string): Promise<void> {
    const existing = this.getRecord(id);
    if (!existing || !existing.custom) throw new Error("Only custom connectors can be deleted.");
    await this.disconnect(id);
    const map = this.readStore();
    delete map[id];
    this.writeStore(map);
  }

  close(): void {
    for (const proc of this.loginWindows.values()) {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    this.loginWindows.clear();
  }

  grantedForBot(botId: string): Array<{ connector: BotConnectorPublic; access: BotConnectorAccess }> {
    const ghUser = parseGhHostsUser(this.hostsYmlPath);
    const out: Array<{ connector: BotConnectorPublic; access: BotConnectorAccess }> = [];
    for (const rec of this.allRecords()) {
      if (rec.status !== "connected") continue;
      const access = this.effectiveGrants(rec)[botId];
      if (access) out.push({ connector: this.recordToPublic(rec, ghUser), access });
    }
    return out;
  }

  browserProfileById(connectorId: string): BrowserVaultProfile | undefined {
    const rec = this.getRecord(connectorId);
    if (!rec || rec.authType !== "browser-vault" || !rec.domains?.length) return undefined;
    return {
      id: rec.id,
      label: rec.label,
      dir: this.profileDirFor(rec.id),
      domains: rec.domains,
      access: "act",
    };
  }

  browserProfilesForBot(botId: string): BrowserVaultProfile[] {
    return this.grantedForBot(botId)
      .filter(({ connector }) => connector.authType === "browser-vault" && connector.domains?.length)
      .map(({ connector, access }) => ({
        id: connector.id,
        label: connector.label,
        dir: this.profileDirFor(connector.id),
        domains: connector.domains ?? [],
        access,
      }));
  }

  bridgeForBot(botId: string): ConnectorBridge | undefined {
    const granted = this.grantedForBot(botId);
    if (!granted.length) return undefined;
    return {
      status: async () => granted.map(({ connector }) => connector),
      run: (call, signal) => this.executeToolCall(botId, call, signal),
    };
  }

  private async executeToolCall(botId: string, call: ConnectorToolCall, signal?: AbortSignal): Promise<{ content: string; isError?: boolean }> {
    const granted = this.grantedForBot(botId);
    if (call.action === "status") {
      if (!granted.length) return { content: "No accounts connected for this bot." };
      return {
        content: JSON.stringify(granted.map(({ connector, access }) => ({
          id: connector.id,
          label: connector.label,
          category: connector.category,
          authType: connector.authType,
          account: connector.accountLabel,
          access,
          domains: connector.domains,
        })), null, 2),
      };
    }

    const targetId = call.connectorId ?? (call.action === "mail" ? "apple-mail" : call.action);
    const match = granted.find(({ connector }) => connector.id === targetId || connector.kind === call.action);
    if (!match) {
      return { content: `Connector "${targetId}" is not connected or not enabled for this bot. Enable it in the Accounts tab.`, isError: true };
    }
    const { connector, access } = match;
    const isWrite = ["comment", "create_issue", "mark_read", "send_message"].includes(call.op ?? "");
    if (isWrite && access !== "act") {
      return {
        content: `${connector.label} is set to Read-only for this bot. Switch ${connector.label} to "Read & Act" in Accounts to allow posting, commenting, marking read, or sending messages.`,
        isError: true,
      };
    }

    try {
      if (call.action === "github") return { content: JSON.stringify(await this.execGitHubOp(connector.id, call, signal), null, 2) };
      if (call.action === "mail") return { content: JSON.stringify(await this.execMailOp(call), null, 2) };
      if (call.action === "telegram") return { content: JSON.stringify(await this.execTelegramOp(connector.id, call, signal), null, 2) };
      return { content: `Unsupported action ${call.action}`, isError: true };
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), isError: true };
    }
  }

  private async githubRequest<T>(path: string, token: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
    const url = path.startsWith("http") ? path : `https://api.github.com${path}`;
    const res = await this.fetchFn(url, {
      method: init?.method ?? "GET",
      signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "Chorux-Desktop/0.1",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    if (!res.ok) {
      const msg = (parsed as { message?: string } | null)?.message ?? `GitHub HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  private async execGitHubOp(connectorId: string, call: ConnectorToolCall, signal?: AbortSignal) {
    const token = await this.secrets.get(this.secretKey(connectorId));
    if (!token) throw new Error("GitHub token missing. Reconnect GitHub in Accounts.");
    const limit = Math.min(call.limit ?? 15, 50);
    const op = call.op ?? "notifications";
    if (op === "notifications") {
      const rows = await this.githubRequest<Array<{
        id: string; unread: boolean; reason: string; updated_at: string;
        subject?: { title?: string; type?: string; url?: string };
        repository?: { full_name?: string };
      }>>(`/notifications?per_page=${limit}`, token, { signal });
      return rows.map((r) => ({
        id: r.id,
        unread: r.unread,
        reason: r.reason,
        repo: r.repository?.full_name,
        type: r.subject?.type,
        title: r.subject?.title,
        updatedAt: r.updated_at,
      }));
    }
    if (op === "my_prs" || op === "my_issues") {
      const kind = op === "my_prs" ? "is:pr" : "is:issue";
      const q = encodeURIComponent(`${kind} is:open involves:@me${call.repo ? ` repo:${call.repo}` : ""}${call.query ? ` ${call.query}` : ""}`);
      const data = await this.githubRequest<{
        items?: Array<{ number: number; title: string; state: string; html_url: string; updated_at: string; repository_url?: string; user?: { login?: string } }>;
      }>(`/search/issues?q=${q}&sort=updated&per_page=${limit}`, token, { signal });
      return (data.items ?? []).map((item) => ({
        number: item.number,
        title: item.title,
        repo: item.repository_url?.split("/repos/")[1],
        author: item.user?.login,
        url: item.html_url,
        updatedAt: item.updated_at,
      }));
    }
    if (op === "repos") {
      const repos = await this.githubRequest<Array<{ full_name: string; private: boolean; stargazers_count: number; open_issues_count: number; updated_at: string; html_url: string }>>(
        `/user/repos?sort=updated&per_page=${limit}`,
        token,
        { signal },
      );
      return repos.map((r) => ({
        repo: r.full_name,
        private: r.private,
        stars: r.stargazers_count,
        openIssues: r.open_issues_count,
        url: r.html_url,
        updatedAt: r.updated_at,
      }));
    }
    if (!call.repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(call.repo)) {
      throw new Error("Provide repo as owner/name.");
    }
    if (op === "create_issue") {
      if (!call.title?.trim()) throw new Error("Provide issue title.");
      return await this.githubRequest(`/repos/${call.repo}/issues`, token, {
        method: "POST",
        body: { title: call.title.trim(), body: call.body ?? "" },
        signal,
      });
    }
    if (!call.number) throw new Error("Provide issue or PR number.");
    if (op === "read_item") {
      const item = await this.githubRequest<{ number: number; title: string; body?: string; state: string; html_url: string; user?: { login?: string } }>(
        `/repos/${call.repo}/issues/${call.number}`,
        token,
        { signal },
      );
      const comments = await this.githubRequest<Array<{ user?: { login?: string }; body?: string; created_at: string }>>(
        `/repos/${call.repo}/issues/${call.number}/comments?per_page=10`,
        token,
        { signal },
      );
      return {
        number: item.number,
        title: item.title,
        state: item.state,
        author: item.user?.login,
        url: item.html_url,
        body: (item.body ?? "").slice(0, 8000),
        comments: comments.map((c) => ({ author: c.user?.login, at: c.created_at, body: (c.body ?? "").slice(0, 1500) })),
      };
    }
    if (op === "comment") {
      if (!call.body?.trim()) throw new Error("Provide comment body.");
      return await this.githubRequest(`/repos/${call.repo}/issues/${call.number}/comments`, token, {
        method: "POST",
        body: { body: call.body },
        signal,
      });
    }
    throw new Error(`Unsupported GitHub operation: ${op}`);
  }

  private async runAppleMail(op: string, args: Record<string, unknown>): Promise<string> {
    if (this.platform !== "darwin") throw new Error("Apple Mail is supported on macOS only.");
    const jxa = `
      ObjC.import("Foundation");
      const raw = $.NSProcessInfo.processInfo.environment.objectForKey("CHORUX_MAIL_ARGS");
      const input = raw ? JSON.parse(ObjC.unwrap(raw)) : {};
      const Mail = Application("Mail");
      const op = input.op || "ping";
      const limit = Math.min(Number(input.limit) || 15, 30);

      function summarizeMsg(m) {
        let sender = ""; let subj = ""; let dt = ""; let read = false; let id = "";
        try { sender = String(m.sender()); } catch (e) {}
        try { subj = String(m.subject()); } catch (e) {}
        try { dt = String(m.dateReceived()); } catch (e) {}
        try { read = Boolean(m.readStatus()); } catch (e) {}
        try { id = String(m.id()); } catch (e) {}
        return { id, sender, subject: subj, date: dt, read };
      }

      if (op === "ping") {
        const accounts = Mail.accounts().length;
        let unread = 0;
        try { unread = Number(Mail.inbox().unreadCount()); } catch (e) {}
        JSON.stringify({ summary: accounts + " account(s) in Mail.app · " + unread + " unread in Inbox" });
      } else if (op === "list_unread" || op === "list_recent" || op === "search") {
        const msgs = Mail.inbox().messages();
        const q = String(input.query || "").toLowerCase();
        const out = [];
        for (let i = 0; i < msgs.length && out.length < limit; i++) {
          const item = summarizeMsg(msgs[i]);
          if (op === "list_unread" && item.read) continue;
          if (op === "search" && q && !(item.subject.toLowerCase().includes(q) || item.sender.toLowerCase().includes(q))) continue;
          out.push(item);
        }
        JSON.stringify(out);
      } else if (op === "read") {
        const targetId = String(input.messageId || "");
        const msgs = Mail.inbox().messages.whose({ id: Number(targetId) })();
        if (!msgs.length) throw new Error("Message ID not found in Inbox.");
        const m = msgs[0];
        JSON.stringify({
          ...summarizeMsg(m),
          content: String(m.content() || "").slice(0, 12000),
        });
      } else if (op === "create_draft") {
        const draft = Mail.OutgoingMessage({
          subject: String(input.subject || "(no subject)"),
          content: String(input.body || ""),
          visible: true,
        });
        Mail.outgoingMessages.push(draft);
        if (input.to) {
          draft.toRecipients.push(Mail.Recipient({ address: String(input.to) }));
        }
        JSON.stringify({ ok: true, createdDraft: true, subject: String(input.subject || "") });
      } else if (op === "mark_read") {
        const targetId = String(input.messageId || "");
        const msgs = Mail.inbox().messages.whose({ id: Number(targetId) })();
        if (!msgs.length) throw new Error("Message ID not found in Inbox.");
        msgs[0].readStatus = true;
        JSON.stringify({ ok: true, id: targetId, read: true });
      } else {
        throw new Error("Unsupported mail op: " + op);
      }
    `;
    const { stdout } = await this.execFn("osascript", ["-l", "JavaScript", "-e", jxa], {
      timeout: 10_000,
      env: { ...process.env, CHORUX_MAIL_ARGS: JSON.stringify({ ...args, op }) },
    });
    const trimmed = stdout.trim();
    if (op === "ping") {
      try {
        return (JSON.parse(trimmed) as { summary?: string }).summary ?? "Mail.app connected";
      } catch {
        return trimmed || "Mail.app connected";
      }
    }
    return trimmed;
  }

  private async execMailOp(call: ConnectorToolCall) {
    const raw = await this.runAppleMail(call.op ?? "list_unread", {
      query: call.query,
      messageId: call.messageId,
      to: call.to,
      subject: call.subject,
      body: call.body,
      limit: call.limit,
    });
    try { return JSON.parse(raw); } catch { return { result: raw }; }
  }

  private async telegramRequest<T>(token: string, methodPath: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const url = `https://api.telegram.org/bot${token}/${methodPath}`;
    const res = await this.fetchFn(url, {
      method: body ? "POST" : "GET",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      headers: body ? { "Content-Type": "application/json" } : undefined,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json() as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !data.ok) {
      throw new Error(data.description ?? `Telegram HTTP ${res.status}`);
    }
    return data.result as T;
  }

  private async execTelegramOp(connectorId: string, call: ConnectorToolCall, signal?: AbortSignal) {
    const rec = this.getRecord(connectorId);
    const token = await this.secrets.get(this.secretKey(connectorId));
    if (!token) throw new Error("Telegram bot token missing. Reconnect Telegram.");
    const op = call.op ?? "read_updates";
    if (op === "read_updates") {
      const updates = await this.telegramRequest<Array<{
        update_id: number;
        message?: { message_id: number; date: number; text?: string; from?: { username?: string; first_name?: string }; chat?: { id: number } };
      }>>(token, `getUpdates?limit=${Math.min(call.limit ?? 15, 50)}`, undefined, signal);
      return updates.map((u) => ({
        updateId: u.update_id,
        chatId: u.message?.chat?.id ? String(u.message.chat.id) : undefined,
        from: u.message?.from?.username ? `@${u.message.from.username}` : u.message?.from?.first_name,
        text: u.message?.text,
        at: u.message?.date ? u.message.date * 1000 : undefined,
      }));
    }
    if (op === "send_message") {
      const chatId = call.chatId?.trim() || rec?.telegramChatId;
      if (!chatId) throw new Error("No Telegram chat linked yet. Send /start to your bot and click Detect chat in Accounts.");
      if (!call.text?.trim()) throw new Error("Provide message text.");
      return await this.telegramRequest(token, "sendMessage", { chat_id: chatId, text: call.text.slice(0, 4000) }, signal);
    }
    throw new Error(`Unsupported Telegram operation: ${op}`);
  }
}
