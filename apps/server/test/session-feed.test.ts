import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginWork, Storage } from "@chorux/storage";
import { SessionEventFeed } from "../src/session-feed";

test("journals lifecycle and starts with a higher cursor after reopening the DB", () => {
  const folder = mkdtempSync(join(tmpdir(), "chorux-events-"));
  let storage = new Storage(join(folder, "test.db"));
  try {
    const { id: sessionId } = storage.createSession({ cwd: folder });
    const work = beginWork(storage, sessionId, "chat", "Private prompt");
    const first = new SessionEventFeed(storage);
    const started = first.publish({ type: "turn.start", sessionId, turn: 1 });
    first.publish({ type: "message.delta", sessionId, messageId: "a", text: "Private output" });
    const last = first.publish({ type: "turn.end", sessionId, turn: 1, reason: "done" });
    expect(first.replay(String(started.sequence))?.map((frame) => frame.event.type)).toEqual(["message.delta", "turn.end"]);
    storage.close();

    storage = new Storage(join(folder, "test.db"));
    const reopened = new SessionEventFeed(storage);
    expect(reopened.sequence).toBeGreaterThan(last.sequence);
    expect(reopened.epoch).not.toBe(first.epoch);
    expect(reopened.replay(String(last.sequence))).toBeUndefined();
    const events = storage.listRunJournal(sessionId, 0);
    expect(events.map(({ type, runId }) => [type, runId])).toEqual([["turn.start", work.id], ["turn.end", work.id]]);
    expect(JSON.stringify(events)).not.toContain("Private");
  } finally {
    storage.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a cursor outside the replay window requires a snapshot", () => {
  const storage = new Storage(":memory:");
  try {
    const feed = new SessionEventFeed(storage);
    const sessionId = "fixture";
    const first = feed.publish({ type: "provider.activity", sessionId });
    for (let i = 0; i < 2050; i++) feed.publish({ type: "provider.activity", sessionId });
    expect(feed.replay(String(first.sequence))).toBeUndefined();
    expect(feed.replay(String(feed.sequence + 1))).toBeUndefined();
    expect(feed.replay(String(feed.sequence - 2))?.map((frame) => frame.sequence)).toEqual([feed.sequence - 1, feed.sequence]);
  } finally { storage.close(); }
});
