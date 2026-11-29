import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  BOTS_KV_KEY, botRunPrompt, botSystemContext, cleanBotInput, createBotProfile, listFromKv,
  patchBotProfile, resolveRunWorkspace, seedBots,
} from "../src/bots";

function tempStorage() {
  const folder = mkdtempSync(join(tmpdir(), "chorux-bots-"));
  const storage = new Storage(join(folder, "test.db"));
  return { folder, storage };
}

function adapter(storage: Storage) {
  return {
    listBots: () => listFromKv(storage),
    getBot: (botId: string) => listFromKv(storage).find((bot) => bot.id === botId) ?? null,
    saveBot: (bot: ReturnType<(typeof listFromKv)>[number]) => {
      const bots = listFromKv(storage).filter((item) => item.id !== bot.id);
      bots.push(bot);
      storage.setKV(BOTS_KV_KEY, bots);
    },
    deleteBot: (botId: string) => {
      const before = listFromKv(storage);
      storage.setKV(BOTS_KV_KEY, before.filter((item) => item.id !== botId));
      return before.length !== listFromKv(storage).length;
    },
    getSession: (sessionId: string) => storage.getSession(sessionId),
  };
}

describe("bot profiles", () => {
  test("seeds the Research profile once", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const first = seedBots(store);
      expect(first.some((bot) => bot.role === "research" && bot.name === "Research")).toBe(true);
      const second = seedBots(store);
      expect(second.filter((bot) => bot.role === "research")).toHaveLength(1);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("create/patch/delete flow validates input and keeps the linked session", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const session = storage.createSession({ cwd: folder });
      const created = createBotProfile(store, { name: "  Scout ", role: "research", notes: "looks around" });
      expect("error" in created).toBe(false);
      if ("error" in created) return;
      expect(created.name).toBe("Scout");
      expect(created.role).toBe("research");
      expect(created.sessionId).toBeUndefined();

      const patched = patchBotProfile(store, created.id, { sessionId: session.id });
      expect("error" in patched).toBe(false);
      if ("error" in patched) return;
      expect(patched.sessionId).toBe(session.id);

      const badSession = patchBotProfile(store, created.id, { sessionId: "ses_missing" });
      expect("error" in badSession).toBe(true);

      const renamed = patchBotProfile(store, created.id, { name: "Scout II", notes: "" });
      expect("error" in renamed).toBe(false);
      if ("error" in renamed) return;
      expect(renamed.name).toBe("Scout II");
      expect(renamed.notes).toBeUndefined();

      const missing = patchBotProfile(store, "bot_nope", { name: "x" });
      expect("error" in missing).toBe(true);

      expect(store.deleteBot(created.id)).toBe(true);
      expect(store.deleteBot(created.id)).toBe(false);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("input cleaning enforces a name and caps length", () => {
    const missingName = cleanBotInput({});
    expect("error" in missingName && missingName.error).toBe("Name is required.");
    const blankName = cleanBotInput({ name: "   " });
    expect("error" in blankName && blankName.error).toBe("Name is required.");
    const cleaned = cleanBotInput({ name: "A".repeat(200), role: "  ops  ", model: " gpt-x ", notes: " note " });
    if ("error" in cleaned) throw new Error("unexpected error");
    expect(cleaned.name.length).toBe(60);
    expect(cleaned.role).toBe("ops");
    expect(cleaned.model).toBe("gpt-x");
    expect(cleaned.notes).toBe("note");
  });
});

describe("bot runs", () => {
  test("workspace resolution accepts URLs and existing absolute dirs", () => {
    const { folder, storage } = tempStorage();
    try {
      const url = resolveRunWorkspace("https://example.com/docs", folder);
      expect("error" in url).toBe(false);
      if (!("error" in url)) expect(url.cwd).toBe(folder);
      const dir = resolveRunWorkspace(folder, folder);
      expect("error" in dir).toBe(false);
      const missing = resolveRunWorkspace("/definitely/not/here", folder);
      expect("error" in missing).toBe(true);
      const empty = resolveRunWorkspace("   ", folder);
      expect("error" in empty).toBe(true);
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });

  test("run prompt carries the bot identity, target and question", () => {
    const bot = { id: "bot_1", name: "Research", role: "research", createdAt: 0, updatedAt: 0 };
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Target: https://example.com");
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Research");
    expect(botRunPrompt(bot, { url: "https://example.com", question: "pricing?" })).toContain("Question: pricing?");
    expect(botSystemContext(bot)).toContain('"Research"');
  });
});
