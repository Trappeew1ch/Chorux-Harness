import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Storage } from "@chorux/storage";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createExternalChatRoutes, ExternalChatIndex, externalChatRoots } from "../src/external-chats";

const ms = 1_795_500_000_000;
const clock = (offset = 0) => new Date(ms + offset).toISOString();
const allow = { "x-chorux-session-import": "1" };

function fixtures() {
  const root = mkdtempSync(join(tmpdir(), "chorux-import-"));
  const fallback = join(root, "default");
  const codex = join(root, "codex");
  const claude = join(root, "claude");
  const opencode = join(root, "opencode");
  for (const dir of [join(root, "project"), fallback, codex, claude, opencode]) mkdirSync(dir);
  // The import resolves real paths (symlinks such as /var → /private/var on
  // macOS), so expectations must compare against the real location.
  const workspace = realpathSync(join(root, "project"));
  const lineFile = (path: string, rows: unknown[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  const jsonFile = (path: string, row: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(row));
  };

  const fixtureTranscript = join(codex, "sessions", "2026", "11", "file.jsonl");
  lineFile(fixtureTranscript, [
    { type: "session_meta", timestamp: clock(), payload: { id: "codex-one", cwd: workspace, source: "cli", base_instructions: "private-context-codex" } },
    { type: "response_item", timestamp: clock(1), payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "private-context-codex" }] } },
    { type: "response_item", timestamp: clock(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>runtime-only</environment_context>" }] } },
    { type: "event_msg", timestamp: clock(3), payload: { type: "user_message", message: "I need help with the compiler." } },
    { type: "response_item", timestamp: clock(3), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "I need help with the compiler." }] } },
    { type: "response_item", timestamp: clock(4), payload: { type: "function_call", name: "read_file", arguments: '{"token":"private-tool-codex"}' } },
    { type: "response_item", timestamp: clock(5), payload: { type: "function_call_output", output: "private-tool-codex" } },
    { type: "response_item", timestamp: clock(6), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "I located the parser." }] } },
    { type: "event_msg", timestamp: clock(6), payload: { type: "agent_message", message: "I located the parser." } },
    { type: "response_item", timestamp: clock(7), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Here is a picture." }, { type: "input_image", image_url: "data:secret-image" }] } },
  ]);
  lineFile(join(codex, "session_index.jsonl"), [
    { id: "codex-one", thread_name: "Compiler workspace", updated_at: clock(8) },
  ]);
  lineFile(join(codex, "archived_sessions", "old.jsonl"), [
    { type: "session_meta", timestamp: clock(), payload: { id: "codex-archived", cwd: workspace } },
    { type: "event_msg", timestamp: clock(1), payload: { type: "user_message", message: "The older transcript" } },
  ]);
  lineFile(join(codex, "sessions", "worker.jsonl"), [
    { type: "session_meta", timestamp: clock(), payload: { id: "codex-delegate", cwd: workspace, source: { subagent: "other" } } },
    { type: "event_msg", timestamp: clock(1), payload: { type: "user_message", message: "Delegated" } },
  ]);
  const escaped = join(root, "escaped.jsonl");
  lineFile(escaped, [
    { type: "session_meta", timestamp: clock(), payload: { id: "escaped", cwd: workspace } },
    { type: "event_msg", timestamp: clock(1), payload: { type: "user_message", message: "Outside source" } },
  ]);
  symlinkSync(escaped, join(codex, "sessions", "escaped.jsonl"));

  const claudeLog = join(claude, "projects", "project", "session.jsonl");
  lineFile(claudeLog, [
    { type: "user", timestamp: clock(1), uuid: "prompt", sessionId: "claude-one", cwd: workspace,
      message: { role: "user", content: "Read the config first." } },
    { type: "assistant", timestamp: clock(2), uuid: "part-a", sessionId: "claude-one", cwd: workspace,
      message: { id: "same", role: "assistant", content: [{ type: "text", text: "I found a bad setting." }] } },
    { type: "assistant", timestamp: clock(3), uuid: "part-b", sessionId: "claude-one", cwd: workspace,
      message: { id: "same", role: "assistant", content: [{ type: "tool_use", name: "Read", input: { token: "private-tool-claude" } }, { type: "thinking", thinking: "private-thought-claude" }] } },
    { type: "user", timestamp: clock(4), uuid: "tool-output", sessionId: "claude-one", cwd: workspace,
      message: { role: "user", content: [{ type: "tool_result", content: "private-tool-claude" }] } },
    { type: "user", timestamp: clock(5), uuid: "extra", sessionId: "claude-one", cwd: workspace, isSidechain: true,
      message: { role: "user", content: "Delegate's unrelated prompt" } },
    { type: "custom-title", sessionId: "claude-one", customTitle: "Configuration audit" },
  ]);

  const opencodePath = join(opencode, "opencode.db");
  const db = new Database(opencodePath);
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER, parent_id TEXT);
    CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part(id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);`);
  db.query("INSERT INTO session VALUES(?,?,?,?,NULL)").run("ses_opencode", "SQLite discussion", "/missing/import/project", ms);
  db.query("INSERT INTO message VALUES(?,?,?,?)").run("msg_user", "ses_opencode", ms, JSON.stringify({ role: "user" }));
  db.query("INSERT INTO message VALUES(?,?,?,?)").run("msg_asst", "ses_opencode", ms + 10, JSON.stringify({ role: "assistant" }));
  const save = db.query("INSERT INTO part VALUES(?,?,?,?,?)");
  save.run("part_a", "ses_opencode", "msg_user", ms, JSON.stringify({ type: "text", text: "Can you review the patch?" }));
  save.run("part_b", "ses_opencode", "msg_user", ms + 1, JSON.stringify({ type: "file", url: "file:///secret" }));
  save.run("part_c", "ses_opencode", "msg_asst", ms + 11, JSON.stringify({ type: "tool", tool: "grep", state: { output: "private-tool-opencode" } }));
  save.run("part_d", "ses_opencode", "msg_asst", ms + 12, JSON.stringify({ type: "text", text: "The patch needs one test.", time: {} }));
  db.close();

  const legacy = join(opencode, "storage");
  jsonFile(join(legacy, "session", "project", "ses_legacy.json"), { id: "ses_legacy", title: "Legacy project", directory: workspace, time: { updated: ms } });
  jsonFile(join(legacy, "message", "ses_legacy", "msg_legacy.json"), { id: "msg_legacy", role: "user", time: { created: ms } });
  jsonFile(join(legacy, "part", "msg_legacy", "prt_1.json"), { id: "prt_1", type: "text", text: "Please preserve this old conversation." });

  const roots = externalChatRoots({ CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, OPENCODE_DATA_DIR: opencode }, root);
  return { root, workspace, fallback, fixtureTranscript, roots, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("external chat imports", () => {
  test("discovers all supported sources without exposing local history paths", async () => {
    const f = fixtures();
    try {
      const index = new ExternalChatIndex(f.roots);
      const result = await index.list();
      expect(result.sources).toEqual([
        { provider: "codex", label: "Codex", available: true },
        { provider: "claude", label: "Claude Code", available: true },
        { provider: "opencode", label: "OpenCode", available: true },
      ]);
      expect(result.conversations.map((c) => c.title).sort()).toEqual([
        "Compiler workspace", "Configuration audit", "Legacy project", "SQLite discussion", "The older transcript",
      ]);
      expect(result.conversations.every((c) => /^(codex|claude|opencode):[a-f0-9]{32}$/.test(c.id))).toBe(true);
      expect(JSON.stringify(result)).not.toContain("sessions/");
      expect(await index.read("../escaped.jsonl")).toBeNull();
      expect((await index.list(f.workspace)).conversations).toHaveLength(4);
    } finally { f.cleanup(); }
  });

  test("imports user/assistant text, merges Claude parts and strips provider payloads", async () => {
    const f = fixtures();
    try {
      const index = new ExternalChatIndex(f.roots);
      const { conversations } = await index.list();
      const get = (title: string) => index.read(conversations.find((c) => c.title === title)!.id);
      const codex = await get("Compiler workspace");
      expect(codex?.messages.map(({ role }) => role)).toEqual(["user", "assistant", "assistant", "user"]);
      expect(codex?.messages[0]?.text).toBe("I need help with the compiler.");
      expect(codex?.messages[1]?.text).toBe("[Historical tool used: read_file]");
      expect(codex?.messages[3]?.text).toBe("Here is a picture.\n[Historical attachment not copied]");
      const claude = await get("Configuration audit");
      expect(claude?.messages).toHaveLength(2);
      expect(claude?.messages[1]?.text).toBe("I found a bad setting.\n[Historical tool used: Read]");
      const opencode = await get("SQLite discussion");
      expect(opencode?.messages.map((m) => m.text)).toEqual([
        "Can you review the patch?\n[Historical attachment not copied]",
        "[Historical tool used: grep]\nThe patch needs one test.",
      ]);
      expect((await get("Legacy project"))?.messages[0]?.text).toBe("Please preserve this old conversation.");
      expect((await get("The older transcript"))?.messages[0]?.text).toBe("The older transcript");
      expect(JSON.stringify({ codex, claude, opencode })).not.toMatch(/private-(?:tool|context|thought)|runtime-only|secret-image/);
    } finally { f.cleanup(); }
  });

  test("requires a local request and atomically reuses matching imports", async () => {
    const f = fixtures();
    const storage = new Storage(":memory:");
    const mounted = new Hono();
    const imports: string[] = [];
    const origin = "http://localhost/api/session-imports";
    mounted.route("/api/session-imports", createExternalChatRoutes({
      storage, defaultCwd: () => f.fallback, sessionView: (session) => session, index: new ExternalChatIndex(f.roots),
      defaults: () => ({ effort: "high", model: "fixture", meta: { permissions: "ask" } }),
      onImported: (session) => { imports.push(session.id); },
    }));
    const post = (source: string, workspace?: string) => mounted.request(origin, {
      method: "POST", headers: { ...allow, "content-type": "application/json" }, body: JSON.stringify({ id: source, workspace }),
    });
    try {
      expect((await mounted.request(origin)).status).toBe(403);
      expect((await mounted.request(origin, { headers: { ...allow, origin: "https://example.org" } })).status).toBe(403);
      expect((await mounted.request("http://external.test/api/session-imports", { headers: allow })).status).toBe(403);
      const list = await mounted.request(origin, { headers: allow });
      expect(list.status).toBe(200);
      expect(list.headers.get("cache-control")).toBe("no-store");
      const { conversations } = await list.json();
      const item = (title: string) => conversations.find((c: { title: string }) => c.title === title).id;
      const oldLog = readFileSync(f.fixtureTranscript, "utf8");
      const [first, retry] = await Promise.all([post(item("Compiler workspace")), post(item("Compiler workspace"))]);
      expect([first.status, retry.status].sort()).toEqual([200, 201]);
      const [a, b] = await Promise.all([first.json(), retry.json()]);
      expect(a.session.id).toBe(b.session.id);
      expect(a.session.cwd).toBe(f.workspace);
      expect(a.session.meta.externalImport.provider).toBe("codex");
      expect(a.session.meta.permissions).toBe("ask");
      expect(a.importedMessages).toBe(4);
      expect(storage.listMessages(a.session.id).map((m) => m.role)).toEqual(["user", "assistant", "assistant", "user"]);
      expect(storage.listMessages(a.session.id).every((m) => m.parts.every((part) => part.type === "text"))).toBe(true);
      expect(imports).toEqual([a.session.id]);
      expect(readFileSync(f.fixtureTranscript, "utf8")).toBe(oldLog);
      expect((await post(item("Compiler workspace"), "/missing/workspace/xyz")).status).toBe(400);
      expect((await post(item("Compiler workspace"), "relative-workspace")).status).toBe(400);
      expect((await post("codex:00000000000000000000000000000000")).status).toBe(404);

      const fallback = await (await post(item("SQLite discussion"))).json();
      expect(fallback.session.cwd).toBe(f.fallback);
      const override = await (await post(item("SQLite discussion"), f.workspace)).json();
      expect(override.session.cwd).toBe(f.workspace);
      expect(override.session.id).not.toBe(fallback.session.id);
    } finally { storage.close(); f.cleanup(); }
  });

  test("collapses consecutive duplicate historical notes, strips image tags, and filters Codex scaffolding", async () => {
    const f = fixtures();
    try {
      const extraRollout = join(f.roots.codex, "sessions", "2026", "02", "rollout-extra.jsonl");
      mkdirSync(dirname(extraRollout), { recursive: true });
      writeFileSync(extraRollout, [
        { type: "session_meta", payload: { id: "codex-extra", cwd: f.workspace, timestamp: "2026-02-02T10:00:00Z" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [
          { type: "input_text", text: "<permissions instructions>hidden</permissions instructions>" },
          { type: "input_text", text: "<image name=[Image #1] path=\"/tmp/shot.png\">" },
          { type: "input_image", image_url: "data:image/png;base64,AAA" },
          { type: "input_text", text: "</image>" },
          { type: "input_text", text: "Check the screenshot above." },
        ] } },
        { type: "response_item", payload: { type: "function_call", name: "exec" } },
        { type: "response_item", payload: { type: "function_call", name: "exec" } },
        { type: "response_item", payload: { type: "function_call", name: "exec" } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: [
          { type: "output_text", text: "Done checking." },
        ] } },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n");
      const index = new ExternalChatIndex(f.roots);
      const { conversations } = await index.list();
      const target = conversations.find((c) => c.title.includes("Check the screenshot above."));
      expect(target).toBeDefined();
      const transcript = await index.read(target!.id);
      expect(transcript?.messages[0]?.text).toBe("[Historical attachment not copied]\nCheck the screenshot above.");
      expect(transcript?.messages[1]?.text).toBe("[Historical tool used: exec ×3]");
      expect(transcript?.messages[2]?.text).toBe("Done checking.");
    } finally { f.cleanup(); }
  });
});
