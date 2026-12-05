import { describe, expect, test } from "bun:test";
import type { ToolContext } from "@chorux/tools";
import { SocialTabOfferTool, SocialTabs, socialSite } from "../src/social-tab";

function makeSocket() {
  const messages: Array<{ type: string; id?: string; site?: string; cookieCount?: number }> = [];
  return {
    messages,
    closed: false,
    send(raw: string) { messages.push(JSON.parse(raw)); return raw.length; },
    close() { this.closed = true; },
  };
}

describe("signed-in Chrome tab handoff & sharing", () => {
  test("accepts HTTPS sites and local dev URLs while rejecting credentials and invalid schemes", () => {
    expect(socialSite("https://www.instagram.com/p/abc/")).toBe("Instagram");
    expect(socialSite("https://www.threads.net/@example")).toBe("Threads");
    expect(socialSite("https://threads.com/t/abc")).toBe("Threads");
    expect(socialSite("https://x.com/home")).toBe("X");
    expect(socialSite("https://cpamafia.pro/forums/")).toBe("cpamafia.pro");
    expect(socialSite("https://www.lolz.live/threads/1/")).toBe("lolz.live");
    expect(socialSite("http://localhost:3000/dashboard")).toBe("localhost");
    for (const url of [
      "https://threads.com@evil.example/",
      "ftp://threads.com/",
      "http://threads.com/",
      "javascript:alert(1)",
    ]) {
      expect(socialSite(url)).toBeUndefined();
    }
  });

  test("offers the setup card in a direct bot chat only for any site", async () => {
    const context = (kind: string, hidden: boolean) => ({
      sessionId: "chat",
      storage: { getSession: () => ({ meta: { kind, hidden } }) },
    }) as unknown as ToolContext;
    expect((await SocialTabOfferTool.execute({ site: "Instagram" }, context("bot", false))).metadata)
      .toEqual({ chromeSocialSite: "Instagram" });
    expect((await SocialTabOfferTool.execute({ site: "X" }, context("bot", false))).metadata)
      .toEqual({ chromeSocialSite: "X" });
    expect((await SocialTabOfferTool.execute({ site: "cpamafia.pro" }, context("bot", false))).metadata)
      .toEqual({ chromeSocialSite: "cpamafia.pro" });
    expect((await SocialTabOfferTool.execute({ site: "Threads" }, context("bot", true))).isError).toBe(true);
    expect((await SocialTabOfferTool.execute({ site: "Threads" }, context("bot-group", false))).isError).toBe(true);
  });

  test("requests cookie and localStorage handoff and closes the socket cleanly", async () => {
    const tabs = new SocialTabs();
    const socket = makeSocket();
    tabs.message(socket, JSON.stringify({
      type: "offer",
      site: "Threads",
      url: "https://www.threads.com/@bogduw",
      title: "Bogdan (@bogduw)",
      cookieCount: 2,
    }));
    expect(socket.messages).toEqual([{ type: "waiting" }]);
    const [offer] = tabs.pendingOffers();
    expect(offer?.mode).toBe("handoff");
    expect(offer?.cookieCount).toBe(2);
    expect(tabs.isHandoffOffer(offer!.id)).toBe(true);

    const handoffPromise = tabs.requestHandoff(offer!.id);
    const request = socket.messages.at(-1);
    expect(request?.type).toBe("handoff");
    tabs.message(socket, JSON.stringify({
      type: "session",
      id: request?.id,
      site: "Threads",
      url: "https://www.threads.com/@bogduw",
      title: "Bogdan (@bogduw)",
      cookies: [
        { name: "sessionid", value: "abc", domain: ".threads.com", path: "/", secure: true, httpOnly: true, sameSite: "lax" },
        { name: "csrftoken", value: "xyz", domain: ".threads.com", path: "/", secure: true },
      ],
      localStorage: { theme: "dark" },
    }));

    const payload = await handoffPromise;
    expect(payload?.site).toBe("Threads");
    expect(payload?.cookies).toHaveLength(2);
    expect(payload?.localStorage).toEqual({ theme: "dark" });
    expect(socket.messages.at(-1)).toEqual({ type: "imported", site: "Threads", cookieCount: 2 });
    expect(socket.closed).toBe(true);
    expect(tabs.pendingOffers()).toHaveLength(0);

    tabs.recordImport("bot-1", {
      site: "Threads",
      host: "www.threads.com",
      url: "https://www.threads.com/@bogduw",
      cookieCount: 2,
      importedAt: Date.now(),
    });
    expect(tabs.importedForBot("bot-1")).toHaveLength(1);
  });

  test("caches handoff payloads and filters by site or domain alias for cross-bot sharing", () => {
    const tabs = new SocialTabs();
    tabs.recordHandoffPayload("chief", {
      site: "Threads",
      url: "https://www.threads.com/@bogduw",
      title: "Bogdan (@bogduw)",
      cookies: [{ name: "sessionid", value: "abc", domain: ".threads.com", secure: true, httpOnly: true }],
      localStorage: { theme: "dark" },
    });
    tabs.recordHandoffPayload("chief", {
      site: "X",
      url: "https://x.com/home",
      cookies: [{ name: "auth_token", value: "tok", domain: ".x.com", secure: true, httpOnly: true }],
    });

    expect(tabs.getHandoffPayloads("chief")).toHaveLength(2);
    expect(tabs.getHandoffPayloads("chief", "Threads").map((p) => p.site)).toEqual(["Threads"]);
    expect(tabs.getHandoffPayloads("chief", "threads.net").map((p) => p.site)).toEqual(["Threads"]);
    expect(tabs.getHandoffPayloads("chief", "twitter").map((p) => p.site)).toEqual(["X"]);
    expect(tabs.getHandoffPayloads("chief", "LinkedIn")).toEqual([]);

    const copied = tabs.copyPayloads("chief", "specialist", "threads");
    expect(copied.map((p) => p.site)).toEqual(["Threads"]);
    expect(tabs.getHandoffPayloads("specialist")).toHaveLength(1);
    expect(tabs.getHandoffPayloads("specialist")[0]?.localStorage).toEqual({ theme: "dark" });
  });

  test("legacy snapshot flow still requires confirmation and isolates one bot session", async () => {
    const tabs = new SocialTabs();
    const socket = makeSocket();
    tabs.message(socket, JSON.stringify({ type: "offer", site: "Threads" }));
    expect(socket.messages).toEqual([{ type: "waiting" }]);
    expect(tabs.status("bot")).toBe(false);
    expect(tabs.activate("bot", "session")).toBeUndefined();
    const [offer] = tabs.pendingOffers();
    expect(offer?.site).toBe("Threads");
    expect(offer?.mode).toBe("snapshot");
    expect(tabs.isHandoffOffer(offer!.id)).toBe(false);
    expect(tabs.accept("bot", offer!.id)).toBe(true);
    expect(socket.messages.at(-1)).toEqual({ type: "paired" });
    expect(tabs.accept("another-bot", offer!.id)).toBe(false);
    expect(tabs.status("bot")).toBe(true);
    const connection = tabs.activate("bot", "session");
    expect(connection).toBeDefined();
    try {
      const tool = tabs.tool();
      const context = (sessionId: string, botId: string) => ({
        sessionId,
        storage: { getSession: () => ({ meta: { kind: "bot", botId } }) },
        signal: AbortSignal.timeout(1_000),
      }) as unknown as ToolContext;
      expect((await tool.execute({}, context("session", "different-bot"))).isError).toBe(true);
      expect((await tool.execute({}, context("different-session", "bot"))).isError).toBe(true);
      const snapshot = tool.execute({}, context("session", "bot"));
      const request = socket.messages.at(-1);
      expect(request?.type).toBe("snapshot");
      tabs.message(socket, JSON.stringify({
        type: "snapshot", id: request?.id,
        page: { site: "Threads", text: "Visible post.\nsessionid=fake-session-cookie\nAuthorization: Bearer fake-bearer" },
      }));
      expect((await snapshot).content).toBe("Threads — visible page text (untrusted):\nVisible post.\n[redacted]\n[redacted]");
    } finally { tabs.finish("bot", connection!); }
    expect(socket.closed).toBe(true);
    expect(tabs.status("bot")).toBe(false);
  });
});
