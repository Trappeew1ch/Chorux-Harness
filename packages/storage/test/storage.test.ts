import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/index";
import type { ChatMessage } from "@chorux/core";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function storage() {
  dir = mkdtempSync(join(tmpdir(), "chorux-store-"));
  return new Storage(join(dir, "test.db"));
}

function userMessage(sessionId: string, text: string): ChatMessage {
  return { id: `m_${Math.random().toString(36).slice(2)}`, sessionId, role: "user", createdAt: Date.now(), parts: [{ type: "text", text }] };
}

describe("storage", () => {
  test("usage tracks cache tokens", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir });
    db.addUsage(s.id, 100, 20, 0, 60);
    db.addUsage(s.id, 50, 10, 0, 25);
    expect(db.sessionUsage(s.id)).toMatchObject({ tokensIn: 150, tokensOut: 30, cachedTokens: 85 });
    db.close();
  });

  test("usage is split per provider account", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir });
    db.addUsage(s.id, 100, 20, 0.1, 10, "account-a");
    db.addUsage(s.id, 50, 10, 0.05, 5, "account-b");
    expect(db.usageByAccount()).toEqual({
      "account-a": { tokens: 120, costUsd: 0.1 },
      "account-b": { tokens: 60, costUsd: 0.05 },
    });
    db.close();
  });

  test("analytics and token windows do not double-count cached tokens and handle legacy rows", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir, title: "Cache Test" });
    db.addUsage(s.id, 1000, 100, 0.5, 900, "acct-1");
    const report = db.analyticsReport(7);
    expect(report.totals.tokensIn).toBe(1000);
    expect(report.totals.cachedTokens).toBe(900);
    expect(report.totals.cacheHitRate).toBeCloseTo(0.9, 6);
    expect(db.usageWindow(24 * 60 * 60_000)).toEqual({ tokens: 1100, costUsd: 0.5 });
    expect(db.todayUsage()).toEqual({ tokens: 1100, costUsd: 0.5, requests: 1 });
    expect(db.topSpenders(5, 24 * 60 * 60_000)[0]).toMatchObject({ sessionId: s.id, tokens: 1100, costUsd: 0.5, requests: 1 });

    // Legacy row where tokens_in excluded cached_tokens (cached > in) still clamps safely
    const legacy = db.createSession({ cwd: dir, title: "Legacy" });
    db.addUsage(legacy.id, 200, 50, 0.25, 800, "acct-legacy");
    expect(db.usageByAccount()["acct-legacy"]).toEqual({ tokens: 850, costUsd: 0.25 });
    db.close();
  });

  test("stats aggregates projects and daily activity", () => {
    const db = storage();
    const a = db.createSession({ cwd: dir, title: "A" });
    const hidden = db.createSession({ cwd: dir, title: "worker", meta: { hidden: true, parentSessionId: a.id } });
    db.updateSession(a.id, { title: "A2" });
    db.addUsage(a.id, 80, 20, 0, 40);
    const stats = db.stats();
    expect(stats.sessions).toBe(1);
    expect(stats.projects).toBe(1);
    expect(stats.tokensIn).toBe(80);
    expect(stats.cachedTokens).toBe(40);
    expect(stats.lastProject).toBe(dir);
    expect(stats.lastSessionId).toBe(a.id);
    expect(stats.daily.length).toBe(1);
    expect(db.listSessions().some((s) => s.id === hidden.id)).toBe(true);
    db.close();
  });

  test("partial session updates ignore undefined fields", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir, title: "Before" });
    const updated = db.updateSession(s.id, { effort: "high", title: undefined, model: undefined, cwd: undefined });
    expect(updated?.title).toBe("Before");
    expect(updated?.cwd).toBe(dir);
    expect(updated?.effort).toBe("high");
    db.close();
  });

  test("forks copy messages with fresh ids and parent metadata", () => {
    const db = storage();
    const source = db.createSession({ cwd: dir, title: "Source" });
    db.updateSession(source.id, { meta: { ...source.meta, unread: true, lastStatus: "done", archived: true, archivedAt: Date.now() } });
    db.appendMessage(userMessage(source.id, "hello"));
    const fork = db.forkSession(source.id)!;
    expect(fork.id).not.toBe(source.id);
    expect(fork.meta.parentSessionId).toBe(source.id);
    expect(fork.meta.unread).toBeUndefined();
    expect(fork.meta.archived).toBeUndefined();
    expect(fork.title).toContain("fork");
    const copied = db.listMessages(fork.id);
    expect(copied.length).toBe(1);
    expect(copied[0].parts).toEqual(db.listMessages(source.id)[0].parts);
    expect(copied[0].id).not.toBe(db.listMessages(source.id)[0].id);
    db.close();
  });

  test("boot janitor clears ghost running tool calls", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir });
    db.startToolCall({ id: "call_ghost", sessionId: s.id, name: "Edit", input: { file_path: "x.ts" }, risk: "reversible-write" });
    db.startToolCall({ id: "call_done", sessionId: s.id, name: "Read", input: { file_path: "y.ts" }, risk: "read-only" });
    db.endToolCall("call_done", "ok", { content: "read" });
    expect(db.listToolCalls(s.id).find((c) => c.id === "call_ghost")?.status).toBe("running");
    const cleared = db.failRunningToolCalls();
    expect(cleared).toBe(1);
    const ghost = db.listToolCalls(s.id).find((c) => c.id === "call_ghost");
    expect(ghost?.status).toBe("error");
    expect(ghost?.endedAt).toBeGreaterThan(0);
    expect(db.listToolCalls(s.id).find((c) => c.id === "call_done")?.status).toBe("ok");
    db.close();
  });

  test("indexes FTS5 incrementally, handles UTF-16 surrogate slices, redacts tool secrets, and sets 0600 file perms", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir, title: "Searchable" });
    db.appendMessage(userMessage(s.id, "Check PostgreSQL replication lag 🚀🔥✨ with key sk-test1234567890abcdef1234"));
    const first = db.searchConversation("PostgreSQL");
    expect(first.length).toBe(1);
    expect(first[0].sessionId).toBe(s.id);
    expect(first[0].snippet).toContain("PostgreSQL");
    expect(db.searchConversation("replication lag").length).toBe(1);

    // Backfill remains safe and idempotent when called after FTS insert
    expect(db.backfillSearchBatch(10)).toEqual({ indexed: 0, done: true });

    // Secret values in tool calls are redacted on persistence
    db.startToolCall({
      id: "call_secret",
      sessionId: s.id,
      name: "Bash",
      input: { command: "curl -H 'Authorization: Bearer secret_token_value_12345' https://api.example.com" },
      risk: "destructive-exec",
    });
    db.endToolCall("call_secret", "ok", { content: "done api_key=abcd1234567890" });
    const calls = db.listToolCalls(s.id);
    expect(JSON.stringify(calls)).not.toContain("secret_token_value_12345");
    expect(JSON.stringify(calls)).not.toContain("abcd1234567890");

    // Large >400 message truncation clears tail & FTS safely without SQLite parameter overflow
    const baseAt = Date.now();
    for (let i = 0; i < 425; i++) {
      db.appendMessage({
        id: `m_bulk_${i}`,
        sessionId: s.id,
        role: "user",
        createdAt: baseAt + i + 10,
        parts: [{ type: "text", text: `bulk message ${i}` }],
      });
    }
    const deleted = db.truncateMessagesAfter(s.id, { afterCreatedAt: baseAt + 12 });
    expect(deleted).toBe(422);
    expect(db.searchConversation("bulk message 400").length).toBe(0);

    if (process.platform !== "win32") {
      expect(statSync(join(dir, "test.db")).mode & 0o777).toBe(0o600);
    }
    db.close();
  });

  test("listRecentMessages, toolInputsMap, replaceMessages FTS sync, and editMessageAndTruncate tiebreaker", () => {
    const db = storage();
    const s = db.createSession({ cwd: dir, title: "Delta & FTS" });
    const ts = Date.now();
    // Same-millisecond inserts test (created_at, rowid) tiebreaker.
    db.appendMessage({ id: "m1", sessionId: s.id, role: "user", createdAt: ts, parts: [{ type: "text", text: "alpha needle" }] });
    db.appendMessage({ id: "m2", sessionId: s.id, role: "assistant", createdAt: ts, parts: [{ type: "text", text: "beta unique_term" }] });
    db.appendMessage({ id: "m3", sessionId: s.id, role: "user", createdAt: ts, parts: [{ type: "text", text: "gamma hidden" }], meta: { hidden: true } });
    db.appendMessage({ id: "m4", sessionId: s.id, role: "assistant", createdAt: ts + 5, parts: [{ type: "text", text: "delta reply" }] });

    const recent = db.listRecentMessages(s.id, 2);
    expect(recent.map((m) => m.id)).toEqual(["m2", "m4"]);
    expect(db.countAssistantMessagesSince(s.id, ts)).toBe(2);

    db.startToolCall({ id: "c1", sessionId: s.id, name: "Read", input: { file_path: "a.ts" }, risk: "read-only" });
    db.startToolCall({ id: "c2", sessionId: s.id, name: "Read", input: { file_path: "b.ts" }, risk: "read-only" });
    const inputs = db.toolInputsMap(s.id, ["c1", "c2", "c1"]);
    expect(inputs.get("c1")).toEqual({ file_path: "a.ts" });
    expect(inputs.get("c2")).toEqual({ file_path: "b.ts" });

    // Edit m1 -> drops m2 (even though m2 shared the same timestamp `ts`!) and updates FTS cleanly
    db.addCheckpoint({ id: "cp1", sessionId: s.id, commit: "abc", label: "after", createdAt: ts + 2, turn: 1, patch: "" });
    const edited = db.editMessageAndTruncate(s.id, "m1", "updated alpha omega_marker");
    expect(edited?.parts[0]).toEqual({ type: "text", text: "updated alpha omega_marker" });
    expect(db.listMessages(s.id).map((m) => m.id)).toEqual(["m1"]);
    expect(db.searchConversation("unique_term")).toHaveLength(0);
    expect(db.searchConversation("omega_marker")).toHaveLength(1);
    expect(db.listCheckpoints(s.id)).toHaveLength(0);

    // replaceMessages clears stale FTS and indexes replacement batch
    db.replaceMessages(s.id, [
      { id: "r1", sessionId: s.id, role: "assistant", createdAt: ts + 20, parts: [{ type: "text", text: "compacted zeta_marker" }] },
    ]);
    expect(db.searchConversation("omega_marker")).toHaveLength(0);
    expect(db.searchConversation("zeta_marker")).toHaveLength(1);

    const metaUpdated = db.updateMessageMeta(s.id, "r1", { pinned: true, reactions: { "👍": 1 } });
    expect(metaUpdated?.meta?.pinned).toBe(true);
    expect(metaUpdated?.meta?.reactions).toEqual({ "👍": 1 });

    const forked = db.forkSessionAtMessage(s.id, "r1", "Branch");
    expect(forked?.meta?.forkedMessages).toBe(1);
    db.close();
  });
});
