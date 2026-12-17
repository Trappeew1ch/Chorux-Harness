import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretStore } from "@chorux/security";
import { Storage } from "@chorux/storage";
import { allowedToolsForBot, botSystemContext, type BotProfile } from "../src/bots";
import { BOT_CONNECTORS_KV_KEY, BotConnectorsManager } from "../src/connectors";

function memSecrets(): { store: SecretStore; data: Map<string, string> } {
  const data = new Map<string, string>();
  const store: SecretStore = {
    platform: "darwin",
    service: "test-connectors",
    async get(account) { return data.get(account) ?? null; },
    async set(account, value) { data.set(account, value); },
    async delete(account) { return data.delete(account); },
    async exists(account) { return data.has(account); },
    async getMany(accounts) { return new Map(accounts.map((a) => [a, data.get(a) ?? null])); },
    async setMany(entries) { return entries.map((e) => { data.set(e.account, e.value); return { account: e.account, status: "written" as const }; }); },
    async deleteMany(accounts) { return accounts.map((a) => ({ account: a, status: data.delete(a) ? "deleted" as const : "not-found" as const })); },
    async migrate() { return []; },
    async migrateSecrets() { return []; },
  };
  return { store, data };
}

function makeBot(id: string, name: string, isolated = false): BotProfile {
  return {
    id,
    name,
    role: "research",
    isolated,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

describe("BotConnectorsManager", () => {
  test("auto-detects local gh CLI, connects in 1 click, keeps secret out of KV, and enforces Read vs Act", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-conn-"));
    const storage = new Storage(join(dir, "test.db"));
    const hostsPath = join(dir, "hosts.yml");
    writeFileSync(hostsPath, "github.com:\n    user: octocat\n");
    const { store: secrets, data: secretMap } = memSecrets();

    const bots = [makeBot("bot_pub", "Research"), makeBot("bot_priv", "Private", true)];
    const apiCalls: Array<{ url: string; method: string }> = [];

    const mgr = new BotConnectorsManager({
      storage,
      dataDir: dir,
      secretStore: secrets,
      hostsYmlPath: hostsPath,
      findBrowser: async () => "/usr/bin/chrome",
      execImpl: async (file, args) => {
        if (file === "gh" && args[0] === "auth" && args[1] === "token") {
          return { stdout: "gho_secret_token_123456\n", stderr: "" };
        }
        throw new Error(`Unexpected exec: ${file}`);
      },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        apiCalls.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/user")) return new Response(JSON.stringify({ login: "octocat" }), { status: 200 });
        if (url.includes("/notifications")) return new Response(JSON.stringify([{ id: "n1", unread: true, reason: "mention", updated_at: "2026-11-30T10:00:00Z", subject: { title: "PR review", type: "PullRequest" }, repository: { full_name: "chorux/app" } }]), { status: 200 });
        if (url.includes("/comments")) return new Response(JSON.stringify({ id: 99, body: "LGTM" }), { status: 201 });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    try {
      const before = await mgr.listPublic();
      const ghBefore = before.connectors.find((c) => c.id === "github")!;
      expect(ghBefore.autoDetected).toBe("@octocat");

      const connected = await mgr.connect("github", { mode: "auto-gh" }, bots);
      expect(connected.status).toBe("connected");
      expect(connected.accountLabel).toBe("@octocat");
      expect(secretMap.get("connector:github:token")).toBe("gho_secret_token_123456");

      // Secret never written to SQLite KV JSON
      const rawKv = JSON.stringify(storage.getKV(BOT_CONNECTORS_KV_KEY, {}));
      expect(rawKv).not.toContain("gho_secret_token_123456");

      // Non-isolated bot gets default read grant; private isolated bot stays locked out
      expect(mgr.grantedForBot("bot_pub")).toHaveLength(1);
      expect(mgr.grantedForBot("bot_pub")[0].access).toBe("read");
      expect(mgr.grantedForBot("bot_priv")).toHaveLength(0);
      expect(allowedToolsForBot(bots[0], mgr.grantedForBot("bot_pub"))).toContain("Connector");
      expect(botSystemContext(bots[0], bots, mgr.grantedForBot("bot_pub"))).toContain("@octocat");

      // Read allowed, Write blocked in Read-only mode
      const bridge = mgr.bridgeForBot("bot_pub")!;
      const readRes = await bridge.run({ action: "github", op: "notifications" });
      expect(readRes.isError).toBeFalsy();
      expect(readRes.content).toContain("PR review");

      const blockedWrite = await bridge.run({ action: "github", op: "comment", repo: "chorux/app", number: 12, body: "LGTM" });
      expect(blockedWrite.isError).toBe(true);
      expect(blockedWrite.content).toContain("Read-only");

      // Elevate to Read & Act -> write succeeds
      mgr.patchConnector("github", { botId: "bot_pub", access: "act" });
      const okWrite = await bridge.run({ action: "github", op: "comment", repo: "chorux/app", number: 12, body: "LGTM" });
      expect(okWrite.isError).toBeFalsy();
      expect(apiCalls.some((c) => c.method === "POST" && c.url.includes("/comments"))).toBe(true);
    } finally {
      mgr.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Telegram 2-step token + /start chat auto-detection works locally", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-tg-"));
    const storage = new Storage(join(dir, "test.db"));
    const { store: secrets } = memSecrets();
    const bots = [makeBot("bot_1", "Notifier")];
    let hasStartUpdate = false;

    const mgr = new BotConnectorsManager({
      storage,
      dataDir: dir,
      secretStore: secrets,
      hostsYmlPath: join(dir, "missing"),
      findBrowser: async () => undefined,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/getMe")) return new Response(JSON.stringify({ ok: true, result: { username: "chorux_test_bot" } }), { status: 200 });
        if (url.includes("/getUpdates")) {
          const result = hasStartUpdate
            ? [{ update_id: 10, message: { message_id: 1, date: 1700000000, text: "/start", from: { username: "bogdan" }, chat: { id: 777001, username: "bogdan" } } }]
            : [];
          return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
        }
        if (url.endsWith("/sendMessage")) {
          const payload = JSON.parse(String(init?.body ?? "{}"));
          expect(payload.chat_id).toBe("777001");
          return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch,
    });

    try {
      const step1 = await mgr.connect("telegram", { mode: "telegram-token", token: "123456:ABCDEF_valid_bot_token_001" }, bots);
      expect(step1.status).toBe("connected");
      expect(step1.accountLabel).toContain("@chorux_test_bot");

      hasStartUpdate = true;
      const step2 = await mgr.connect("telegram", { mode: "telegram-detect-chat" }, bots);
      expect(step2.accountLabel).toBe("@chorux_test_bot → @bogdan");

      const res = await mgr.bridgeForBot("bot_1")!.run({ action: "telegram", op: "send_message", text: "Morning report" });
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("55");
    } finally {
      mgr.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Browser Vault custom website lifecycle saves persistent profile and cleans on disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-bv-"));
    const storage = new Storage(join(dir, "test.db"));
    const { store: secrets } = memSecrets();
    const bots = [makeBot("bot_social", "Social")];

    const mgr = new BotConnectorsManager({
      storage,
      dataDir: dir,
      secretStore: secrets,
      hostsYmlPath: join(dir, "missing"),
      findBrowser: async () => "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      spawnBrowserLogin: (_exe, profileDir) => {
        mkdirSync(join(profileDir, "Default"), { recursive: true });
        writeFileSync(join(profileDir, "Local State"), "{}");
        const fake = new EventEmitter() as ChildProcess;
        fake.kill = () => true;
        return fake;
      },
    });

    try {
      const custom = mgr.createCustomWebConnector({ label: "Notion", loginUrl: "https://www.notion.so/login", botId: "bot_social" }, bots);
      expect(custom.custom).toBe(true);
      expect(custom.domains).toContain("notion.so");

      const started = await mgr.connect(custom.id, { mode: "browser-start", botId: "bot_social" }, bots);
      expect(started.status).toBe("connecting");

      const finished = await mgr.connect(custom.id, { mode: "browser-finish", botId: "bot_social" }, bots);
      expect(finished.status).toBe("connected");
      expect(finished.sessionState).toBe("unverified");
      expect(finished.verified).toBe(false);
      expect(finished.accountLabel).toContain("unverified");

      const tested = await mgr.testConnector(custom.id);
      expect(tested.ok).toBe(true);
      expect(tested.verified).toBe(false);
      expect(tested.summary).toContain("unverified");

      const profiles = mgr.browserProfilesForBot("bot_social");
      expect(profiles).toHaveLength(1);
      expect(profiles[0].domains).toContain("notion.so");
      expect(existsSync(profiles[0].dir)).toBe(true);

      await mgr.disconnect(custom.id);
      expect(mgr.browserProfilesForBot("bot_social")).toHaveLength(0);
      expect(existsSync(profiles[0].dir)).toBe(false);
    } finally {
      mgr.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Browser Vault separates Chromium profile creation from saved sign-in and never auto-connects on close or cancel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-bv-states-"));
    const storage = new Storage(join(dir, "test.db"));
    const { store: secrets } = memSecrets();
    const bots = [makeBot("bot_social", "Social")];
    let lastProc: (EventEmitter & ChildProcess) | undefined;

    const mgr = new BotConnectorsManager({
      storage,
      dataDir: dir,
      secretStore: secrets,
      hostsYmlPath: join(dir, "missing"),
      findBrowser: async () => "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      spawnBrowserLogin: (_exe, profileDir) => {
        mkdirSync(join(profileDir, "Default"), { recursive: true });
        writeFileSync(join(profileDir, "Local State"), "{}");
        const fake = new EventEmitter() as EventEmitter & ChildProcess;
        fake.kill = () => true;
        lastProc = fake;
        return fake;
      },
    });

    try {
      const custom = mgr.createCustomWebConnector({ label: "Example", loginUrl: "https://example.com/login", botId: "bot_social" }, bots);
      expect(custom.sessionState).toBe("none");

      // Closing external login window without clicking Save session keeps status available + profile_created.
      await mgr.connect(custom.id, { mode: "browser-start", botId: "bot_social" }, bots);
      lastProc?.emit("exit", 0);
      const afterExit = (await mgr.listPublic()).connectors.find((c) => c.id === custom.id)!;
      expect(afterExit.status).toBe("available");
      expect(afterExit.sessionState).toBe("profile_created");
      expect(afterExit.verified).toBe(false);
      expect(mgr.browserProfilesForBot("bot_social")).toHaveLength(0);
      await expect(mgr.testConnector(custom.id)).rejects.toThrow("unsaved Chromium profile");

      // In-app browser flow stays connecting even when Default + Local State exist on disk, and cancel drops to available.
      const inApp = await mgr.connect(custom.id, { mode: "browser-inapp", botId: "bot_social" }, bots);
      expect(inApp.status).toBe("connecting");
      expect(inApp.sessionState).toBe("profile_created");
      const polled = (await mgr.listPublic()).connectors.find((c) => c.id === custom.id)!;
      expect(polled.status).toBe("connecting");

      const canceled = await mgr.connect(custom.id, { mode: "browser-cancel" }, bots);
      expect(canceled.status).toBe("available");
      expect(canceled.sessionState).toBe("profile_created");
      expect(mgr.browserProfilesForBot("bot_social")).toHaveLength(0);

      // Explicit save checks Chromium Cookies SQLite without falsely claiming verified sign-in.
      const profileDir = mgr.browserProfileById(custom.id)!.dir;
      const cookiesDb = new Database(join(profileDir, "Default", "Cookies"));
      cookiesDb.exec("CREATE TABLE cookies (host_key TEXT NOT NULL); INSERT INTO cookies (host_key) VALUES ('.other.org');");
      cookiesDb.close();

      await mgr.connect(custom.id, { mode: "browser-inapp" }, bots);
      const savedNoMatch = await mgr.connect(custom.id, { mode: "browser-finish", botId: "bot_social" }, bots);
      expect(savedNoMatch.status).toBe("connected");
      expect(savedNoMatch.sessionState).toBe("unverified");
      expect(savedNoMatch.verified).toBe(false);
      const testedNoMatch = await mgr.testConnector(custom.id);
      expect(testedNoMatch.ok).toBe(false);
      expect(testedNoMatch.verified).toBe(false);

      const cookiesDb2 = new Database(join(profileDir, "Default", "Cookies"));
      cookiesDb2.exec("INSERT INTO cookies (host_key) VALUES ('.example.com');");
      cookiesDb2.close();
      const testedWithCookie = await mgr.testConnector(custom.id);
      expect(testedWithCookie.ok).toBe(true);
      expect(testedWithCookie.verified).toBe(false);
      expect(testedWithCookie.summary).toContain("1 cookie");
      expect(testedWithCookie.summary).toContain("unverified");
    } finally {
      mgr.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("team profiles follow membership and respect isolation, exceptions and revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chorux-team-profile-"));
  const storage = new Storage(":memory:");
  const bots = [makeBot("a", "Chief"), makeBot("b", "Private", true)];
  const deps = { storage, dataDir: dir, listBots: () => bots, secretStore: memSecrets().store };
  const mgr = new BotConnectorsManager(deps);
  try {
    const { id } = mgr.createCustomWebConnector({ label: "Threads", loginUrl: "https://www.threads.com/" }, bots);
    mgr.finishTeamImport(id, "read");
    expect(mgr.browserProfilesForBot("a")[0]?.access).toBe("read");
    expect(mgr.browserProfilesForBot("b")).toEqual([]);
    bots.push(makeBot("c", "New"));
    const restarted = new BotConnectorsManager(deps);
    expect(restarted.browserProfilesForBot("c")[0]?.id).toBe(id);
    mgr.patchConnector(id, { botId: "c", access: null });
    mgr.patchConnector(id, { teamAccess: "act" });
    expect(mgr.browserProfilesForBot("c")).toEqual([]);
    expect(mgr.browserProfilesForBot("a")[0]?.access).toBe("act");
    mgr.patchConnector(id, { botId: "c", inheritTeam: true });
    expect(mgr.browserProfilesForBot("c")[0]?.access).toBe("act");
    bots[0].isolated = true;
    expect(mgr.browserProfilesForBot("a")).toEqual([]);
    bots[0].isolated = false;
    mgr.patchConnector(id, { teamAccess: null });
    expect(mgr.browserProfilesForBot("a")).toEqual([]);
    expect(() => mgr.patchConnector("telegram", { teamAccess: "act" })).toThrow();
    restarted.close();
  } finally {
    mgr.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
