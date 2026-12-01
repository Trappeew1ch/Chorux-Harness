import { describe, expect, test } from "bun:test";
import { BotWatchRunner, configureBotWatch, publicBotWatch, type BotWatch, type WatchChangeContext } from "../src/bot-watch";

function fixture() {
  let clock = 10_000;
  let watch: BotWatch | undefined = configureBotWatch("bot_test", {
    url: "https://example.com#section", enabled: true, intervalMinutes: 15,
  }, undefined, clock);
  let body = "Page title\nEarlier version";
  let fetchError: string | undefined;
  let fetches = 0;
  const reports: string[] = [];
  const runner = new BotWatchRunner({
    get: () => watch,
    commit: (result, report) => { watch = result; if (report) reports.push(report); },
    fetchSource: async (url) => {
      fetches++;
      if (fetchError) throw new Error(fetchError);
      return { url, text: body };
    },
    now: () => clock,
    retryBaseMs: 0,
  });
  return {
    runner, reports, state: () => watch, fetches: () => fetches,
    due: () => { clock = watch?.nextCheckAt ?? clock; },
    setBody: (text: string) => { body = text; },
    setError: (error?: string) => { fetchError = error; },
    pause: () => { if (watch) watch = configureBotWatch(watch.botId, { ...watch, enabled: false }, watch, clock); },
  };
}

describe("public source watch", () => {
  test("records a baseline and posts one report only when the public text changes", async () => {
    const h = fixture();
    expect((await h.runner.check("bot_test"))?.outcome).toBe("baseline");
    expect(h.state()?.url).toBe("https://example.com/");
    expect(publicBotWatch(h.state())).not.toHaveProperty("baseline");
    h.setBody("Page  title\n Earlier version \n");
    await h.runner.check("bot_test");
    expect(h.fetches()).toBe(1);
    h.due();
    expect((await h.runner.check("bot_test"))?.outcome).toBe("unchanged");
    h.setBody("Page title\nNew version");
    h.due();
    expect((await h.runner.check("bot_test"))?.outcome).toBe("changed");
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]).toContain("New version");
    expect(h.reports[0]).toContain("Earlier version");
    h.due();
    await h.runner.check("bot_test");
    expect(h.reports).toHaveLength(1);
  });

  test("posts a failure once, retains the baseline, and stops scheduled checks when paused", async () => {
    const h = fixture();
    await h.runner.check("bot_test");
    const baseline = h.state()?.baseline;
    h.setError("Host timed out");
    h.due();
    expect((await h.runner.check("bot_test"))?.outcome).toBe("error");
    h.due();
    await h.runner.check("bot_test");
    expect(h.reports).toHaveLength(1);
    expect(h.state()?.baseline).toBe(baseline);
    h.setError(undefined);
    h.pause();
    const before = h.fetches();
    await h.runner.check("bot_test");
    expect(h.fetches()).toBe(before);
    expect((await h.runner.check("bot_test", true))?.outcome).toBe("unchanged");
    expect(h.state()?.enabled).toBe(false);
  });

  test("rejects a local address and discards results from a watch changed during its fetch", async () => {
    expect(() => configureBotWatch("bot_test", { url: "https://127.0.0.1", enabled: true, intervalMinutes: 15 })).toThrow();
    const h = fixture();
    const check = h.runner.check("bot_test");
    h.pause();
    await check;
    expect(h.state()?.baseline).toBeUndefined();
    expect(h.reports).toEqual([]);
  });

  test("supports 5m interval, instruction metadata, and emits proactive change context", async () => {
    let clock = 50_000;
    let watch: BotWatch | undefined = configureBotWatch("bot_p", {
      url: "https://example.com/releases", intervalMinutes: 5, enabled: true,
      instruction: "Flag new versions or pricing changes.", autoAnalyze: true,
    }, undefined, clock);
    let body = "v1.0 release";
    let lastChange: WatchChangeContext | undefined;
    const runner = new BotWatchRunner({
      get: () => watch,
      commit: (next, _report, change) => { watch = next; lastChange = change; },
      fetchSource: async (url) => ({ url, text: body }),
      now: () => clock,
    });
    await runner.check("bot_p");
    body = "v1.1 release — new API pricing";
    clock += 5 * 60_000;
    await runner.check("bot_p");
    expect(lastChange?.instruction).toBe("Flag new versions or pricing changes.");
    expect(lastChange?.autoAnalyze).toBe(true);
    expect(lastChange?.details).toContain("v1.1 release");
  });

  test("retains baseline and surfaces error when a watched page redirects to a sign-in wall", async () => {
    let clock = 100_000;
    let watch: BotWatch | undefined = configureBotWatch("bot_auth", {
      url: "https://example.com/dashboard", intervalMinutes: 15, enabled: true,
    }, undefined, clock);
    let resp = { url: "https://example.com/dashboard", text: "Active metrics: 42 customers onboarded cleanly." };
    const reports: string[] = [];
    const runner = new BotWatchRunner({
      get: () => watch,
      commit: (next, report) => { watch = next; if (report) reports.push(report); },
      fetchSource: async () => resp,
      now: () => clock,
    });
    await runner.check("bot_auth");
    expect(watch?.baseline).toContain("42 customers");

    resp = { url: "https://example.com/login", text: "Sign in to continue" };
    clock += 15 * 60_000;
    await runner.check("bot_auth");
    expect(watch?.outcome).toBe("error");
    expect(watch?.error).toContain("sign-in or auth gate");
    expect(watch?.baseline).toContain("42 customers");
    expect(reports.at(-1)).toContain("Could not check the watched source");
  });

  test("retries transient fetch timeouts/5xx before failing watch check", async () => {
    let clock = 200_000;
    let calls = 0;
    let watch: BotWatch | undefined = configureBotWatch("bot_retry", {
      url: "https://example.com/status", intervalMinutes: 5, enabled: true,
    }, undefined, clock);
    const runner = new BotWatchRunner({
      get: () => watch,
      commit: (next) => { watch = next; },
      fetchSource: async (url) => {
        calls++;
        if (calls === 1) throw new Error("read ETIMEDOUT");
        if (calls === 2) throw new Error("HTTP 503 Service Unavailable");
        return { url, text: "All systems operational." };
      },
      now: () => clock,
      retryBaseMs: 0,
    });
    await runner.check("bot_retry");
    expect(calls).toBe(3);
    expect(watch?.outcome).toBe("baseline");
    expect(watch?.error).toBeUndefined();
    expect(watch?.baseline).toContain("All systems operational");
  });
});
