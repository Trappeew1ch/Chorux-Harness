import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  BOTS_KV_KEY, allowedToolsForBot, botConversationHistory, botRunPrompt, botSystemContext, cleanBotInput,
  createBotProfile, listFromKv, mentionedTeammates, parseBotRunInput, patchBotProfile, resolveRunWorkspace, seedBots,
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

  test("persists template instructions and keeps repeated template colors distinct", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const first = createBotProfile(store, {
        name: "Verify", role: "fact-check", notes: "Give a verdict with sources.",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      const second = createBotProfile(store, {
        name: "Second Verify", role: "fact-check",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      if ("error" in first || "error" in second) throw new Error("Profile creation failed");
      expect(store.getBot(first.id)).toMatchObject({
        notes: "Give a verdict with sources.",
        appearance: { hue: 37, shape: "square", gaze: "focused" },
      });
      expect(second.appearance?.hue).not.toBe(first.appearance?.hue);
      expect(second.appearance?.shape).toBe("square");
      expect(second.appearance?.gaze).toBe("focused");
      expect(botSystemContext(first)).toContain("Give a verdict with sources.");
      expect(store.getBot(second.id)?.appearance).toEqual(second.appearance);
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

  test("finds a source inside a message while preserving the full text", () => {
    const url = "https://example.com/Read_(article)?edition=2#sources";
    for (const message of [
      `${url} Summarize the main points.`,
      `Read [this article](${url}) and check the methodology.`,
      `Compare the claims in this article:\n<${url}>\nSummarize any gaps.`,
      `Find the primary sources in (${url}).`,
    ]) {
      expect(parseBotRunInput({ message })).toEqual({ url, message, question: message });
    }
    expect(parseBotRunInput({ message: url })).toEqual({ url, message: url, question: undefined });
  });

  test("accepts research questions without a link and keeps the legacy request format", () => {
    const message = "Which primary sources explain the history of public libraries?";
    expect(parseBotRunInput({ message })).toEqual({ message, url: undefined, question: message });
    expect(parseBotRunInput({ message: " " })).toEqual({ error: "Enter a message to start research." });
    expect(parseBotRunInput({ url: "https://example.com", question: " pricing? " }))
      .toEqual({ url: "https://example.com", question: "pricing?" });
    expect(parseBotRunInput({ url: "file:///etc" })).toHaveProperty("error");

    const mediaOnly = parseBotRunInput({
      message: " ",
      attachments: [{ id: "att_1", kind: "image", name: "screen.png", path: "/tmp/screen.png" }],
    });
    expect("error" in mediaOnly).toBe(false);
    if (!("error" in mediaOnly)) {
      expect(mediaOnly.message).toBe("Inspect the attached files and respond.");
      expect(mediaOnly.attachments).toHaveLength(1);
      expect(mediaOnly.attachments?.[0]?.name).toBe("screen.png");
    }
  });

  test("run prompt carries the bot identity, target and question", () => {
    const bot = { id: "bot_1", name: "Research", role: "research", createdAt: 0, updatedAt: 0 };
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Target: https://example.com");
    expect(botRunPrompt(bot, { url: "https://example.com" })).toContain("Research");
    expect(botRunPrompt(bot, { url: "https://example.com", question: "pricing?" })).toContain("Question: pricing?");
    expect(botSystemContext(bot)).toContain('"Research"');
  });

  test("conversation history carries prior turns while skipping raw error dumps", () => {
    const history = botConversationHistory([
      { role: "user", parts: [{ type: "text", text: "Check Grok Bot repo" }] },
      { role: "assistant", parts: [{ type: "text", text: "Found Grok Bot on GitHub." }] },
      { role: "assistant", parts: [{ type: "text", text: "**Provider error**\n\nModel endpoint returned HTTP 429" }] },
      { role: "assistant", parts: [{ type: "text", text: "## Orchestrator error: Ultracode script timed out" }] },
      { role: "assistant", parts: [{ type: "text", text: "<｜DSML｜ calls><｜DSML｜ invoke name=\"ToolSearch\">" }] },
      { role: "user", parts: [{ type: "text", text: "Continue the research" }] },
    ]);
    expect(history).toContain("Operator: Check Grok Bot repo");
    expect(history).toContain("Bot: Found Grok Bot on GitHub.");
    expect(history).not.toContain("HTTP 429");
    expect(history).not.toContain("Orchestrator error");
    expect(history).not.toContain("DSML");
  });

  test("persists model, effort, cwd, capabilities, isolation and skips private bots in mentions", () => {
    const { folder, storage } = tempStorage();
    try {
      const store = adapter(storage);
      const chief = createBotProfile(store, {
        name: "Chief", role: "chief", model: "claude-sonnet-4", providerId: "anthropic",
        effort: "xhigh", cwd: folder, capabilities: ["web", "browser", "files", "delegate"], isChief: true,
      });
      const vault = createBotProfile(store, {
        name: "Vault", role: "workspace", isolated: true, capabilities: ["files"],
      });
      const verify = createBotProfile(store, {
        name: "Verify", role: "fact-check", model: "gpt-5", capabilities: ["web"],
      });
      if ("error" in chief || "error" in vault || "error" in verify) throw new Error("unexpected create error");
      expect(chief.model).toBe("claude-sonnet-4");
      expect(chief.providerId).toBe("anthropic");
      expect(chief.effort).toBe("xhigh");
      expect(chief.isChief).toBe(true);
      expect(allowedToolsForBot(chief)).toEqual(["WebSearch", "WebFetch", "Browser", "Read", "Glob", "Grep", "Edit", "Write", "Task"]);
      expect(allowedToolsForBot(verify)).toEqual(["WebSearch", "WebFetch"]);

      expect(botSystemContext(chief, store.listBots())).toContain("@Verify");
      expect(botSystemContext(chief, store.listBots())).not.toContain("@Vault");
      const matched = mentionedTeammates("Ask @Verify and @Vault to review this", store.listBots(), chief.id);
      expect(matched.map((item) => item.name)).toEqual(["Verify"]);

      const cleared = patchBotProfile(store, chief.id, { model: null, providerId: null, effort: null, isolated: false });
      if ("error" in cleared) throw new Error("unexpected patch error");
      expect(cleared.model).toBeUndefined();
      expect(cleared.providerId).toBeUndefined();
      expect(cleared.effort).toBeUndefined();

      const guarded = createBotProfile(store, { name: "Guard", role: "ops", approvalPolicy: "ask_external" });
      if ("error" in guarded) throw new Error("unexpected guard create error");
      expect(guarded.approvalPolicy).toBe("ask_external");
      expect(botSystemContext(guarded)).toContain("Human approval required before outbound messages");
      const patchedPolicy = patchBotProfile(store, guarded.id, { approvalPolicy: "readonly" });
      if ("error" in patchedPolicy) throw new Error("unexpected policy patch error");
      expect(botSystemContext(patchedPolicy)).toContain("Strict read-only policy");
    } finally { storage.close(); rmSync(folder, { recursive: true, force: true }); }
  });
});
