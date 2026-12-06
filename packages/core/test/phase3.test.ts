import { describe, expect, test } from "bun:test";
import {
  MEMORY_CATEGORIES,
  extractCandidateMemories,
  formatMemoryRecallBlock,
  looksLikeSecret,
  normalizeMemoryCategory,
  rankMemories,
  scoreMemoryMatch,
  type MemoryItem,
} from "../src/memory";
import {
  collapseRecordedSteps,
  compileRecordingToSkill,
  sanitizeRecordedStep,
  slugifySkillName,
  type RecordedAction,
  type TeachRecording,
} from "../src/teach";
import {
  buildWatcherPrompt,
  evaluateGithubSnapshot,
  evaluateRssSnapshot,
  evaluateUrlSnapshot,
  extractTextSnapshot,
  parseRssFeed,
  type WatcherRecord,
} from "../src/watchers";

/* ------------------------------------------------------------------ */
/* memory.ts                                                           */
/* ------------------------------------------------------------------ */

function memoryItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const ts = 1_700_000_000_000;
  return {
    id: "mem_1",
    scope: "workspace",
    category: "preference",
    text: "Always answer in Russian",
    tags: ["language"],
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

describe("memory: categories", () => {
  test("MEMORY_CATEGORIES lists all five categories in order", () => {
    expect(MEMORY_CATEGORIES).toEqual(["preference", "workflow", "fact", "contact", "project"]);
  });

  test("normalizeMemoryCategory maps aliases and falls back to fact", () => {
    expect(normalizeMemoryCategory("preference")).toBe("preference");
    expect(normalizeMemoryCategory("Preferences")).toBe("preference");
    expect(normalizeMemoryCategory("process")).toBe("workflow");
    expect(normalizeMemoryCategory("recipe")).toBe("workflow");
    expect(normalizeMemoryCategory("people")).toBe("contact");
    expect(normalizeMemoryCategory("repo")).toBe("project");
    expect(normalizeMemoryCategory("note")).toBe("fact");
    expect(normalizeMemoryCategory("nonsense")).toBe("fact");
    expect(normalizeMemoryCategory(undefined)).toBe("fact");
    expect(normalizeMemoryCategory("")).toBe("fact");
    expect(normalizeMemoryCategory("  WORKFLOW ")).toBe("workflow");
  });
});

describe("memory: looksLikeSecret", () => {
  test("detects provider API keys and tokens", () => {
    expect(looksLikeSecret("sk-abcdefghijklmnopqrstuvwx1234")).toBe(true);
    expect(looksLikeSecret("sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(looksLikeSecret("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(true);
    expect(looksLikeSecret("gho_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(true);
    expect(looksLikeSecret("github_pat_11ABCDEFG0123456789_abcdefghijklmnop")).toBe(true);
    expect(looksLikeSecret("xoxb-1234567890-abcdefghijkl")).toBe(true);
    expect(looksLikeSecret("xoxp-1234567890-abcdefghijkl")).toBe(true);
    expect(looksLikeSecret("AIzaSyD-abcdefghijklmnopqrstuvwxyz12345")).toBe(true);
    expect(looksLikeSecret("AKIAIOSFODNN7EXAMPLE")).toBe(true);
    expect(looksLikeSecret("-----BEGIN RSA PRIVATE KEY-----")).toBe(true);
    expect(looksLikeSecret("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")).toBe(true);
    expect(looksLikeSecret("Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123")).toBe(true);
  });

  test("detects explicit credential assignments", () => {
    expect(looksLikeSecret("password: hunter2hunter2")).toBe(true);
    expect(looksLikeSecret("api_key = supersecretvalue")).toBe(true);
    expect(looksLikeSecret("secret=abcdefghij")).toBe(true);
    expect(looksLikeSecret("token: abcdef123456")).toBe(true);
  });

  test("ignores normal prose", () => {
    expect(looksLikeSecret("my password vault")).toBe(false);
    expect(looksLikeSecret("prefer dark mode")).toBe(false);
    expect(looksLikeSecret("I use a password manager")).toBe(false);
    expect(looksLikeSecret("the token is rotated quarterly")).toBe(false);
    expect(looksLikeSecret("password: <redacted>")).toBe(false);
    expect(looksLikeSecret("api_key: {{API_KEY}}")).toBe(false);
    expect(looksLikeSecret("secret: ****")).toBe(false);
    expect(looksLikeSecret("")).toBe(false);
    expect(looksLikeSecret("password: short")).toBe(false);
  });
});

describe("memory: extractCandidateMemories", () => {
  test("captures durable preference statements", () => {
    const candidates = extractCandidateMemories(
      "I prefer short answers with no preamble.\nAlways use Bun instead of npm.\nWe should never use tabs.",
    );
    expect(candidates.length).toBe(2);
    expect(candidates[0].category).toBe("preference");
    expect(candidates[0].text).toContain("prefer short answers");
    expect(candidates[1].text).toContain("Always use Bun");
    expect(candidates.every((candidate) => candidate.tags.includes("auto"))).toBe(true);
  });

  test("captures language preference, timezone, email and workflows", () => {
    expect(extractCandidateMemories("Use Russian for all replies.")[0]).toMatchObject({
      category: "preference",
      text: "Use Russian for all replies.",
    });
    expect(extractCandidateMemories("My timezone is Europe/Berlin.")[0].category).toBe("fact");
    expect(extractCandidateMemories("My email is dev@chorux.dev.")[0].category).toBe("contact");
    expect(extractCandidateMemories("When deploying, always run the smoke tests first.")[0].category).toBe("workflow");
    expect(extractCandidateMemories("To release, bump the version and tag main.")[0].category).toBe("workflow");
  });

  test("captures Russian statements", () => {
    const candidates = extractCandidateMemories("Предпочитаю краткие ответы.\nВсегда используй TypeScript.");
    expect(candidates.length).toBe(2);
    expect(candidates[0].category).toBe("preference");
    expect(candidates[0].tags).toContain("ru");
    expect(candidates[1].text).toContain("Всегда");
  });

  test("skips questions, code blocks, long lines and secrets", () => {
    expect(extractCandidateMemories("Do I prefer dark mode?")).toEqual([]);
    expect(extractCandidateMemories("```\nI prefer dark mode always\n```")).toEqual([]);
    expect(extractCandidateMemories("I prefer `dark mode` always.")[0].text).toBe("I prefer dark mode always.");
    expect(extractCandidateMemories(`I prefer ${"x".repeat(260)}`)).toEqual([]);
    expect(extractCandidateMemories("my api_key = sk-abcdefghijklmnopqrstuvwx")).toEqual([]);
  });

  test("caps at three candidates and deduplicates", () => {
    const text = [
      "I prefer tabs.",
      "I prefer tabs.",
      "Always use Bun.",
      "Never use npm.",
      "My timezone is UTC.",
    ].join("\n");
    const candidates = extractCandidateMemories(text);
    expect(candidates.length).toBe(3);
    expect(new Set(candidates.map((candidate) => candidate.text)).size).toBe(3);
  });

  test("returns nothing for ordinary chatter or empty input", () => {
    expect(extractCandidateMemories("")).toEqual([]);
    expect(extractCandidateMemories("Here is a summary of the diff.")).toEqual([]);
    expect(extractCandidateMemories("The build finished in 4s.")).toEqual([]);
  });
});

describe("memory: scoring and ranking", () => {
  test("returns 0 for unrelated non-empty queries", () => {
    expect(scoreMemoryMatch(memoryItem(), "kubernetes helm chart")).toBe(0);
  });

  test("rewards phrase and token overlap", () => {
    const item = memoryItem();
    const phrase = scoreMemoryMatch(item, "always answer in russian");
    const tokens = scoreMemoryMatch(item, "russian answers");
    expect(phrase).toBeGreaterThan(tokens);
    expect(tokens).toBeGreaterThan(0);
  });

  test("rewards pinned, matching bot, matching scope and recency", () => {
    const base = memoryItem({ botId: "bot_a" });
    const pinned = scoreMemoryMatch({ ...base, pinned: true }, "russian");
    expect(pinned).toBeGreaterThan(scoreMemoryMatch(base, "russian"));
    expect(scoreMemoryMatch(base, "russian", { botId: "bot_a" })).toBeGreaterThan(
      scoreMemoryMatch(base, "russian", { botId: "bot_b" }),
    );
    expect(scoreMemoryMatch(base, "russian", { scope: "workspace" })).toBeGreaterThan(
      scoreMemoryMatch(base, "russian", { scope: "other" }),
    );

    const fresh = memoryItem({ updatedAt: Date.now() });
    const stale = memoryItem({ updatedAt: Date.now() - 400 * 24 * 60 * 60 * 1000 });
    expect(scoreMemoryMatch(fresh, "russian")).toBeGreaterThan(scoreMemoryMatch(stale, "russian"));
  });

  test("scores category names", () => {
    expect(scoreMemoryMatch(memoryItem({ text: "nothing related" }), "preference")).toBeGreaterThan(0);
  });

  test("ranks, filters and honors the limit", () => {
    const items = [
      memoryItem({ id: "a", text: "prefers dark mode UI", updatedAt: 3 }),
      memoryItem({ id: "b", text: "prefers dark mode UI", pinned: true, updatedAt: 1 }),
      memoryItem({ id: "c", text: "database migrations use drizzle", updatedAt: 2 }),
    ];
    const ranked = rankMemories(items, "dark mode");
    expect(ranked.map((item) => item.id)).toEqual(["b", "a"]);
    expect(rankMemories(items, "dark mode", { limit: 1 })).toHaveLength(1);
    expect(rankMemories(items, "dark mode", { limit: 0 })).toEqual([]);
    expect(rankMemories([], "dark mode")).toEqual([]);
  });

  test("drops blank items", () => {
    expect(rankMemories([memoryItem({ text: "   " })], "russian")).toEqual([]);
  });
});

describe("memory: formatMemoryRecallBlock", () => {
  test("formats bullets with category prefixes, pinned first", () => {
    const block = formatMemoryRecallBlock([
      memoryItem({ id: "a", text: "uses Bun for tests", category: "workflow" }),
      memoryItem({ id: "b", text: "answers in Russian", pinned: true }),
    ]);
    const lines = block.split("\n");
    expect(lines[0]).toBe("- [preference] answers in Russian");
    expect(lines[1]).toBe("- [workflow] uses Bun for tests");
  });

  test("returns empty string for empty input", () => {
    expect(formatMemoryRecallBlock([])).toBe("");
    expect(formatMemoryRecallBlock([memoryItem({ text: "" })])).toBe("");
  });

  test("respects maxChars and dedupes identical text", () => {
    const items = [
      memoryItem({ id: "a", text: "alpha beta gamma" }),
      memoryItem({ id: "b", text: "alpha beta gamma" }),
      memoryItem({ id: "c", text: "delta epsilon zeta" }),
    ];
    expect(formatMemoryRecallBlock(items, 200)).toBe("- [preference] alpha beta gamma\n- [preference] delta epsilon zeta");
    const capped = formatMemoryRecallBlock(items, 30);
    expect(capped.length).toBeLessThanOrEqual(30);
    expect(capped.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* teach.ts                                                            */
/* ------------------------------------------------------------------ */

function step(overrides: Partial<RecordedAction> = {}): RecordedAction {
  return { seq: 1, kind: "click", timestamp: 1_000, label: "Save", ...overrides };
}

describe("teach: slugifySkillName", () => {
  test("produces lowercase ASCII kebab-case", () => {
    expect(slugifySkillName("Deploy To Production!")).toBe("deploy-to-production");
    expect(slugifySkillName("  Café  Ünïcode  ")).toBe("cafe-unicode");
    expect(slugifySkillName("a___b")).toBe("a-b");
  });

  test("falls back and caps length", () => {
    expect(slugifySkillName("")).toBe("taught-task");
    expect(slugifySkillName("!!!")).toBe("taught-task");
    expect(slugifySkillName("x".repeat(80)).length).toBe(48);
    expect(slugifySkillName("word ".repeat(30)).length).toBeLessThanOrEqual(48);
    expect(slugifySkillName("word ".repeat(30)).endsWith("-")).toBe(false);
  });
});

describe("teach: sanitizeRecordedStep", () => {
  test("strips inputType from the returned step", () => {
    const sanitized = sanitizeRecordedStep({ ...step({ kind: "type", text: "hello" }), inputType: "text" });
    expect("inputType" in sanitized).toBe(false);
    expect(sanitized.text).toBe("hello");
  });

  test("masks password inputs", () => {
    const sanitized = sanitizeRecordedStep({
      kind: "type",
      timestamp: 1,
      selector: "#login",
      text: "hunter2hunter2",
      inputType: "password",
    });
    expect(sanitized.masked).toBe(true);
    expect(sanitized.text).toBe("<credential>");
  });

  test("masks secret-shaped text even without a password input type", () => {
    const sanitized = sanitizeRecordedStep({ kind: "type", timestamp: 1, text: "sk-abcdefghijklmnopqrstuvwx" });
    expect(sanitized.masked).toBe(true);
    expect(sanitized.text).toBe("<credential>");
  });

  test("masks OTP/secret selectors and labels", () => {
    expect(sanitizeRecordedStep({ kind: "click", timestamp: 1, selector: "input[name=otp]" }).masked).toBe(true);
    expect(sanitizeRecordedStep({ kind: "click", timestamp: 1, label: "Password" }).masked).toBe(true);
    expect(sanitizeRecordedStep({ kind: "click", timestamp: 1, refText: "API secret" }).masked).toBe(true);
  });

  test("leaves ordinary steps untouched", () => {
    const sanitized = sanitizeRecordedStep({ kind: "click", timestamp: 1, label: "Submit" });
    expect(sanitized.masked).toBeUndefined();
    expect(sanitized.label).toBe("Submit");
  });
});

describe("teach: collapseRecordedSteps", () => {
  test("merges consecutive typing on the same target and renumbers", () => {
    const collapsed = collapseRecordedSteps([
      step({ seq: 7, kind: "click", selector: "#search" }),
      step({ seq: 8, kind: "type", selector: "#search", text: "hel", timestamp: 1 }),
      step({ seq: 9, kind: "type", selector: "#search", text: "hello", timestamp: 5 }),
      step({ seq: 10, kind: "key", key: "Enter", timestamp: 6 }),
    ]);
    expect(collapsed).toHaveLength(3);
    expect(collapsed.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(collapsed[1]).toMatchObject({ kind: "type", text: "hello", timestamp: 5 });
  });

  test("merging typing keeps the masked flag", () => {
    const collapsed = collapseRecordedSteps([
      step({ kind: "type", selector: "#pw", text: "a", masked: true }),
      step({ kind: "type", selector: "#pw", text: "b" }),
    ]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].masked).toBe(true);
  });

  test("does not merge typing across different targets", () => {
    const collapsed = collapseRecordedSteps([
      step({ kind: "type", selector: "#a", text: "one" }),
      step({ kind: "type", selector: "#b", text: "two" }),
    ]);
    expect(collapsed).toHaveLength(2);
  });

  test("collapses duplicate consecutive navigations", () => {
    const collapsed = collapseRecordedSteps([
      step({ kind: "navigate", url: "https://a.test" }),
      step({ kind: "navigate", url: "https://a.test" }),
      step({ kind: "navigate", url: "https://b.test" }),
    ]);
    expect(collapsed.map((entry) => entry.url)).toEqual(["https://a.test", "https://b.test"]);
  });

  test("handles empty and single-step input", () => {
    expect(collapseRecordedSteps([])).toEqual([]);
    expect(collapseRecordedSteps([step()])).toEqual([step({ seq: 1 })]);
  });
});

describe("teach: compileRecordingToSkill", () => {
  const recording: TeachRecording = {
    id: "rec_1",
    sessionId: "ses_1",
    title: "Ship Release Notes",
    startUrl: "https://example.test/admin",
    startedAt: 1,
    stoppedAt: 2,
    steps: [
      { seq: 1, kind: "navigate", timestamp: 1, url: "https://example.test/admin" },
      { seq: 2, kind: "click", timestamp: 2, label: "New release" },
      { seq: 3, kind: "type", timestamp: 3, selector: "#title", text: "v1.2.3" },
      { seq: 4, kind: "type", timestamp: 4, selector: "#token", text: "hunter2hunter2", masked: true },
      { seq: 5, kind: "click", timestamp: 5, label: "Publish" },
    ],
  };

  test("builds a skill with slug and frontmatter", () => {
    const skill = compileRecordingToSkill(recording);
    expect(skill.slug).toBe("ship-release-notes");
    expect(skill.name).toBe("Ship Release Notes");
    expect(skill.description.length).toBeGreaterThan(0);
    expect(skill.skillMd.startsWith("---\nname: ship-release-notes\n")).toBe(true);
    expect(skill.skillMd).toContain("description: ");
    expect(skill.stepCount).toBe(5);
    expect(skill.skillMd).toContain("# Ship Release Notes");
  });

  test("writes numbered steps and vault instructions for masked values", () => {
    const skill = compileRecordingToSkill(recording);
    expect(skill.skillMd).toContain("1. Navigate to `https://example.test/admin`.");
    expect(skill.skillMd).toContain("2. Click New release.");
    expect(skill.skillMd).toContain("fill_credential");
    expect(skill.skillMd).not.toContain("hunter2hunter2");
  });

  test("honors name and description overrides", () => {
    const skill = compileRecordingToSkill(recording, { name: "Custom  Name", description: "Custom description." });
    expect(skill.slug).toBe("custom-name");
    expect(skill.name).toBe("Custom  Name");
    expect(skill.description).toBe("Custom description.");
    expect(skill.skillMd).toContain("description: Custom description.");
  });

  test("omits the credentials section when nothing is masked", () => {
    const skill = compileRecordingToSkill({ ...recording, steps: [recording.steps[1]], startUrl: undefined });
    expect(skill.skillMd).not.toContain("fill_credential");
    expect(skill.stepCount).toBe(1);
  });

  test("handles empty recordings and blank titles", () => {
    const empty = compileRecordingToSkill({ ...recording, title: "", steps: [] });
    expect(empty.slug).toBe("taught-task");
    expect(empty.stepCount).toBe(0);
    expect(empty.skillMd).toContain("No browser steps were recorded");
  });

  test("collapses steps before counting", () => {
    const skill = compileRecordingToSkill({
      ...recording,
      steps: [
        { seq: 1, kind: "type", timestamp: 1, selector: "#q", text: "a" },
        { seq: 2, kind: "type", timestamp: 2, selector: "#q", text: "ab" },
      ],
    });
    expect(skill.stepCount).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* watchers.ts                                                         */
/* ------------------------------------------------------------------ */

describe("watchers: extractTextSnapshot", () => {
  test("strips scripts, styles, noscript and tags", () => {
    const html = `<html><head><style>body{color:red}</style><script>alert("x")</script></head>
      <body><noscript>no js</noscript><h1>Hello</h1><p>World</p></body></html>`;
    const text = extractTextSnapshot(html);
    expect(text).toContain("Hello");
    expect(text).toContain("World");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("no js");
    expect(text).not.toContain("<");
  });

  test("decodes basic entities and collapses whitespace", () => {
    expect(extractTextSnapshot("<p>Tom &amp; Jerry &lt;3 &quot;quoted&quot; &#39;single&#39;</p>")).toBe(
      'Tom & Jerry <3 "quoted" \'single\'',
    );
    expect(extractTextSnapshot("<p>a    b\n\n   c</p>")).toBe("a b\nc");
  });

  test("caps at 8000 chars and tolerates empty input", () => {
    expect(extractTextSnapshot(`<p>${"y".repeat(20_000)}</p>`).length).toBe(8000);
    expect(extractTextSnapshot("")).toBe("");
  });
});

describe("watchers: parseRssFeed", () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title>First &amp; best</title><link>https://a.test/1</link><description><![CDATA[<p>Alpha <b>body</b></p>]]></description><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><guid>guid-1</guid></item>
    <item><title>Second</title><link>https://a.test/2</link><description>Plain body</description><guid>guid-2</guid></item>
    <item><title>Third</title><link>https://a.test/3</link></item>
  </channel></rss>`;

  const atom = `<?xml version="1.0"?><feed>
    <entry><title>Atom One</title><link rel="alternate" href="https://b.test/1"/><summary>Short summary</summary><id>atom-1</id><updated>2024-01-01T00:00:00Z</updated></entry>
    <entry><title><![CDATA[Atom Two]]></title><link href="https://b.test/2"/><content type="html"><![CDATA[<p>Deep</p>]]></content><id>atom-2</id></entry>
  </feed>`;

  test("parses RSS items with CDATA, entities and GUIDs", () => {
    const items = parseRssFeed(rss);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      id: "guid-1",
      title: "First & best",
      link: "https://a.test/1",
      summary: "Alpha body",
    });
    expect(items[0].publishedAt).toContain("2024");
    expect(items[2].id).toBe("https://a.test/3");
  });

  test("parses Atom entries and href links", () => {
    const items = parseRssFeed(atom);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "atom-1", title: "Atom One", link: "https://b.test/1", summary: "Short summary" });
    expect(items[1]).toMatchObject({ id: "atom-2", title: "Atom Two", link: "https://b.test/2" });
  });

  test("respects the limit and handles junk input", () => {
    expect(parseRssFeed(rss, 1)).toHaveLength(1);
    expect(parseRssFeed(rss, 0)).toEqual([]);
    expect(parseRssFeed("")).toEqual([]);
    expect(parseRssFeed("<html>nope</html>")).toEqual([]);
  });

  test("derives a stable id when no guid or link exists", () => {
    const [item] = parseRssFeed("<rss><item><title>No guid</title></item></rss>");
    expect(item.id.length).toBeGreaterThan(0);
    expect(item.title).toBe("No guid");
  });
});

describe("watchers: evaluateUrlSnapshot", () => {
  test("records a baseline on the first check", () => {
    const result = evaluateUrlSnapshot(undefined, "<p>hello</p>", "https://x.test");
    expect(result.changed).toBe(false);
    expect(result.nextHash).toHaveLength(64);
    expect(result.url).toBe("https://x.test");
  });

  test("detects a change against the previous hash", () => {
    const baseline = evaluateUrlSnapshot(undefined, "<p>hello</p>", "https://x.test");
    const same = evaluateUrlSnapshot(baseline.nextHash, "<p>hello</p>", "https://x.test");
    expect(same.changed).toBe(false);

    const changed = evaluateUrlSnapshot(baseline.nextHash, "<p>goodbye</p>", "https://x.test");
    expect(changed.changed).toBe(true);
    expect(changed.title).toContain("https://x.test");
    expect(changed.summary).toContain("goodbye");
  });

  test("ignores markup-only differences", () => {
    const baseline = evaluateUrlSnapshot(undefined, "<p>hello</p>", "https://x.test");
    expect(evaluateUrlSnapshot(baseline.nextHash, "<div>hello</div>", "https://x.test").changed).toBe(false);
  });
});

describe("watchers: evaluateRssSnapshot", () => {
  const feed = (titles: string[]) => `<rss><channel>${titles
    .map((title) => `<item><title>${title}</title><guid>${title}</guid><link>https://f.test/${title}</link></item>`)
    .join("")}</channel></rss>`;

  test("returns unchanged for an empty feed", () => {
    expect(evaluateRssSnapshot(undefined, "", "https://f.test")).toEqual({ changed: false, url: "https://f.test" });
  });

  test("baselines on the newest item", () => {
    const result = evaluateRssSnapshot(undefined, feed(["c", "b", "a"]), "https://f.test");
    expect(result.changed).toBe(false);
    expect(result.nextSeenId).toBe("c");
  });

  test("collects new items down to the previously seen id", () => {
    const result = evaluateRssSnapshot("b", feed(["e", "d", "c", "b", "a"]), "https://f.test");
    expect(result.changed).toBe(true);
    expect(result.nextSeenId).toBe("e");
    expect(result.items?.map((item) => item.id)).toEqual(["e", "d", "c"]);
    expect(result.title).toBe("e");
    expect(result.url).toBe("https://f.test/e");
  });

  test("handles no new items and unreadable previous ids", () => {
    expect(evaluateRssSnapshot("c", feed(["c", "b"]), "https://f.test")).toMatchObject({
      changed: false,
      nextSeenId: "c",
    });
    expect(evaluateRssSnapshot("gone", feed(["c", "b"]), "https://f.test").items).toHaveLength(2);
  });
});

describe("watchers: evaluateGithubSnapshot", () => {
  const events = [
    { id: "100", type: "PushEvent", actor: { login: "octocat" }, created_at: "2024-01-03T00:00:00Z" },
    { id: "99", type: "IssuesEvent", actor: { login: "hubot" }, created_at: "2024-01-02T00:00:00Z" },
    { id: "98", type: "WatchEvent", actor: { login: "mona" }, created_at: "2024-01-01T00:00:00Z" },
  ];

  const issues = [
    { number: 42, title: "Crash on start", state: "open", updated_at: "2024-02-02T00:00:00Z", html_url: "https://github.com/a/b/issues/42" },
    { number: 41, title: "Docs typo", state: "closed", updated_at: "2024-02-01T00:00:00Z" },
  ];

  test("returns unchanged for empty input", () => {
    expect(evaluateGithubSnapshot(undefined, [], "a/b")).toEqual({ changed: false });
  });

  test("baselines on the newest event", () => {
    const result = evaluateGithubSnapshot(undefined, events, "a/b");
    expect(result.changed).toBe(false);
    expect(result.nextSeenId).toBe("100");
    expect(result.url).toBe("https://github.com/a/b");
  });

  test("reports unseen events", () => {
    const result = evaluateGithubSnapshot("99", events, "a/b");
    expect(result.changed).toBe(true);
    expect(result.nextSeenId).toBe("100");
    expect(result.items).toHaveLength(1);
    expect(result.items?.[0].title).toBe("Push by octocat");
  });

  test("supports issue-shaped payloads via number + updated_at", () => {
    const baseline = evaluateGithubSnapshot(undefined, issues, "a/b");
    expect(baseline.nextSeenId).toBe("42");

    const result = evaluateGithubSnapshot("41", issues, "a/b");
    expect(result.changed).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items?.[0].title).toBe("#42 Crash on start");
    expect(result.items?.[0].url).toBe("https://github.com/a/b/issues/42");
  });

  test("reports no change when nothing is unseen", () => {
    const result = evaluateGithubSnapshot("100", events, "a/b");
    expect(result.changed).toBe(false);
    expect(result.nextSeenId).toBe("100");
  });
});

describe("watchers: buildWatcherPrompt", () => {
  const watcher: WatcherRecord = {
    id: "w_1",
    name: "Docs watcher",
    kind: "url_change",
    target: "https://docs.test/changelog",
    intervalSec: 900,
    enabled: true,
    autoRun: false,
    createdAt: 1,
    updatedAt: 1,
  };

  test("substitutes template placeholders", () => {
    const prompt = buildWatcherPrompt(
      { ...watcher, promptTemplate: "{{name}} saw {{title}} at {{url}} — target {{target}}. Notes: {{summary}}" },
      { title: "New entry", summary: "Added SSE", url: "https://docs.test/v2" },
    );
    expect(prompt).toBe("Docs watcher saw New entry at https://docs.test/v2 — target https://docs.test/changelog. Notes: Added SSE");
  });

  test("leaves unknown placeholders and handles missing url", () => {
    const prompt = buildWatcherPrompt(
      { ...watcher, promptTemplate: "{{title}} {{unknown}}" },
      { title: "T", summary: "S" },
    );
    expect(prompt).toBe("T {{unknown}}");
  });

  test("builds a default actionable prompt", () => {
    const prompt = buildWatcherPrompt(watcher, { title: "Page changed", summary: "Pricing updated", url: "https://x.test" });
    expect(prompt).toContain('Watcher "Docs watcher" detected a change.');
    expect(prompt).toContain("url_change");
    expect(prompt).toContain("Page changed");
    expect(prompt).toContain("Pricing updated");
    expect(prompt).toContain("https://x.test");
    expect(prompt).toContain("next actions");
  });

  test("blank templates fall back to the default prompt", () => {
    const prompt = buildWatcherPrompt({ ...watcher, promptTemplate: "   " }, { title: "T", summary: "S" });
    expect(prompt).toContain("detected a change");
  });
});
