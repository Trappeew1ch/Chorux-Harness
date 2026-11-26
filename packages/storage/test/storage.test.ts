import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
      "account-a": { tokens: 130, costUsd: 0.1 },
      "account-b": { tokens: 65, costUsd: 0.05 },
    });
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
});
