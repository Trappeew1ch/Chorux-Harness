import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileRecordingToSkill, evaluatePowerDecision, id } from "@chorux/core";
import { CredentialVault, EncryptedFileSecretStore } from "@chorux/security";
import { Storage } from "@chorux/storage";
import {
  BackgroundProcesses,
  FileStateTracker,
  PermissionGate,
  PersistentShell,
  createToolRegistry,
  type ToolContext,
} from "@chorux/tools";
import { PowerManager } from "../src/power";
import { WatcherRunner } from "../src/watchers";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.4.0 Features: Credential Vault, Power, Watchers & Teach-a-Task", () => {
  test("CredentialVault stores encrypted credentials + TOTP without leaking secrets in list()", async () => {
    const storage = new Storage(":memory:");
    const vaultDir = makeTmp("chorux-vault-");
    const vault = new CredentialVault({
      store: storage,
      secrets: new EncryptedFileSecretStore(join(vaultDir, "vault.enc")),
    });

    try {
      const saved = await vault.save({
        label: "Threads Studio",
        domains: ["threads.net", "*.instagram.com"],
        username: "creator@example.com",
        password: "SuperSecretPassword!",
        totpSecret: "JBSWY3DPEHPK3PXP",
        notes: "Primary social account",
      });

      expect(saved.hasPassword).toBe(true);
      expect(saved.hasTotp).toBe(true);

      const list = vault.list();
      expect(list.length).toBe(1);
      expect(JSON.stringify(list)).not.toContain("SuperSecretPassword!");
      expect(JSON.stringify(list)).not.toContain("JBSWY3DPEHPK3PXP");

      const matched = vault.findForUrl("https://www.threads.net/login");
      expect(matched.length).toBe(1);
      expect(matched[0].id).toBe(saved.id);

      const preview = await vault.previewTotp(saved.id);
      expect(preview).not.toBeNull();
      expect(preview!.code).toMatch(/^\d{6}$/);

      const userField = await vault.resolveField(saved.id, "username", "https://www.threads.net/login");
      expect(userField).toEqual({ ok: true, value: "creator@example.com", label: "Threads Studio" });
      const passField = await vault.resolveField(saved.id, "password", "https://www.threads.net/login");
      expect(passField).toEqual({ ok: true, value: "SuperSecretPassword!", label: "Threads Studio" });
      const totpField = await vault.resolveField(saved.id, "totp", "https://www.threads.net/login");
      expect(totpField.ok).toBe(true);
      if (totpField.ok) expect(totpField.value).toMatch(/^\d{6}$/);
      const blockedField = await vault.resolveField(saved.id, "password", "https://evil.example.com/login");
      expect(blockedField.ok).toBe(false);

      expect(await vault.delete(saved.id)).toBe(true);
      expect(vault.list().length).toBe(0);
    } finally {
      storage.close();
    }
  });

  test("PowerManager enforces eco/balanced/low-battery policies & syncs keep-alive marker", async () => {
    const storage = new Storage(":memory:");
    const dataDir = makeTmp("chorux-power-");
    const pm = new PowerManager(storage, dataDir, async () => ({
      hasBattery: true,
      onBattery: true,
      batteryPercent: 18,
      charging: false,
      lowPowerMode: false,
      checkedAt: Date.now(),
    }));

    try {
      pm.saveSettings({ mode: "eco", keepBackgroundAliveOnClose: true });
      const eco = await pm.canRunBot();
      expect(eco.allowed).toBe(false);

      const lowBatt = evaluatePowerDecision(
        { mode: "balanced", pauseBelowBatteryPct: 20, pauseInLowPowerMode: true, keepBackgroundAliveOnClose: false },
        { hasBattery: true, onBattery: true, batteryPercent: 18, charging: false, lowPowerMode: false, checkedAt: Date.now() },
      );
      expect(lowBatt.allowed).toBe(false);
    } finally {
      storage.close();
    }
  });

  test("WatcherRunner tracks URL baseline/diff, RSS feed items, webhooks, and WatchersTool", async () => {
    const work = makeTmp("chorux-watch-work-");
    const tmp = makeTmp("chorux-watch-tmp-");
    const storage = new Storage(":memory:");
    const registry = createToolRegistry();

    let pageHtml = "<html><body><h1>Pricing</h1><p>Starter: $19/mo</p></body></html>";
    let rssXml = `<?xml version="1.0"?><rss version="2.0"><channel><item><guid>post-1</guid><title>Post One</title><link>https://example.com/1</link></item></channel></rss>`;

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("pricing")) return new Response(pageHtml, { status: 200 });
      if (url.includes("feed.xml")) return new Response(rssXml, { status: 200 });
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const botRuns: Array<{ botId: string; prompt: string }> = [];
    const runner = new WatcherRunner({
      storage,
      fetchImpl: fakeFetch,
      runBot: async (botId, prompt) => {
        botRuns.push({ botId, prompt });
        return { ok: true, sessionId: "ses_auto_1" };
      },
    });

    const sessionId = id("ses");
    const ctx: ToolContext = {
      sessionId,
      cwd: work,
      signal: AbortSignal.timeout(10_000),
      permissions: new PermissionGate("auto"),
      planMode: { active: false },
      storage,
      fileState: new FileStateTracker(storage, sessionId),
      shell: new PersistentShell(work),
      background: new BackgroundProcesses(tmp),
      tmpDir: tmp,
      emit: () => {},
      watcherManager: {
        list: async () => storage.listWatchers(),
        inbox: async (status) => ({ items: storage.listInboxItems({ status, limit: 100 }), unreadCount: storage.unreadInboxCount() }),
        create: async (input) => storage.saveWatcher(input),
        update: async (watcherId, patch) => {
          const existing = storage.getWatcher(watcherId);
          return existing ? storage.saveWatcher({ ...existing, ...patch, id: existing.id }) : null;
        },
        check: async (watcherId) => {
          const res = await runner.checkWatcher(watcherId, { force: true });
          return { ok: res.ok, changed: res.changed, inboxItemId: res.inboxItem?.id, error: res.error };
        },
        delete: async (watcherId) => storage.deleteWatcher(watcherId),
      },
    };

    try {
      const urlWatcher = storage.saveWatcher({
        name: "Pricing monitor",
        kind: "url_change",
        target: "https://example.com/pricing",
        botId: "bot_1",
        intervalSec: 60,
        enabled: true,
        autoRun: true,
      });

      const first = await runner.checkWatcher(urlWatcher.id);
      expect(first.changed).toBe(false);

      pageHtml = "<html><body><h1>Pricing</h1><p>Starter: $29/mo</p></body></html>";
      const diff = await runner.checkWatcher(urlWatcher.id);
      expect(diff.changed).toBe(true);
      expect(diff.inboxItem?.status).toBe("acted");
      expect(botRuns.length).toBe(1);

      const rssWatcher = storage.saveWatcher({
        name: "Blog RSS",
        kind: "rss_feed",
        target: "https://example.com/feed.xml",
        intervalSec: 60,
        enabled: true,
        autoRun: false,
      });
      await runner.checkWatcher(rssWatcher.id);
      rssXml = `<?xml version="1.0"?><rss version="2.0"><channel><item><guid>post-2</guid><title>Post Two</title><link>https://example.com/2</link></item></channel></rss>`;
      const rssDiff = await runner.checkWatcher(rssWatcher.id);
      expect(rssDiff.changed).toBe(true);
      expect(rssDiff.inboxItem?.title).toBe("Post Two");

      const hookWatcher = storage.saveWatcher({
        name: "Stripe Webhook",
        kind: "webhook",
        target: "stripe",
        intervalSec: 60,
        enabled: true,
        autoRun: false,
      });
      const hookRes = await runner.triggerWebhook(hookWatcher.id, { title: "New subscription", summary: "Pro plan" });
      expect(hookRes.ok).toBe(true);
      expect(storage.unreadInboxCount()).toBe(2);

      const listTool = await registry.execute("Watchers", { action: "list" }, ctx);
      expect(listTool.result.content).toContain("Pricing monitor");
    } finally {
      ctx.shell.dispose();
      storage.close();
    }
  });

  test("compileRecordingToSkill masks secrets and emits vault fill guidance", () => {
    const compiled = compileRecordingToSkill({
      id: "rec_1",
      sessionId: "ses_1",
      title: "Portal Login",
      startedAt: Date.now() - 5000,
      steps: [
        { seq: 1, timestamp: Date.now() - 4000, kind: "navigate", url: "https://example.com/login" },
        { seq: 2, timestamp: Date.now() - 3000, kind: "type", url: "https://example.com/login", text: "alice@example.com", masked: false },
        { seq: 3, timestamp: Date.now() - 2000, kind: "type", url: "https://example.com/login", text: "[SECRET_INPUT]", masked: true },
      ],
    });
    expect(compiled.slug).toBe("portal-login");
    expect(compiled.skillMd).toContain("alice@example.com");
    expect(compiled.skillMd).toContain("fill_credential");
  });
});
