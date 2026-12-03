import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ChatViews } from "./chat-view";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.get(key) ?? null; },
    key(index: number) { return [...map.keys()][index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

beforeEach(() => {
  (globalThis as { localStorage: unknown }).localStorage = memoryStorage();
});

afterEach(() => {
  if (origLocalStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage: unknown }).localStorage = origLocalStorage;
});

describe("ChatViews queue persistence", () => {
  test("persists queued messages, attachments, and order per session across ChatViews reloads", () => {
    const views1 = new ChatViews();
    views1.setQueue("ses_1", [
      {
        id: "q_1",
        sessionId: "ses_1",
        text: "First queued prompt",
        attachments: [{ id: "att_1", kind: "text", name: "notes.md", path: "/tmp/notes.md", size: 128 }],
        effort: "auto",
      },
      {
        id: "q_2",
        sessionId: "ses_1",
        text: "Second queued prompt",
        attachments: [{ id: "att_2", kind: "image", name: "shot.png", path: "/tmp/shot.png", size: 2048 }],
        effort: "high",
      },
    ]);
    views1.setQueue("ses_2", [
      { id: "q_3", sessionId: "ses_2", text: "Other session item", attachments: [], effort: "standard" },
    ]);

    const views2 = new ChatViews();
    expect(views2.queue("ses_1")).toEqual([
      {
        id: "q_1",
        sessionId: "ses_1",
        text: "First queued prompt",
        attachments: [{ id: "att_1", kind: "text", name: "notes.md", path: "/tmp/notes.md", size: 128 }],
        effort: "auto",
      },
      {
        id: "q_2",
        sessionId: "ses_1",
        text: "Second queued prompt",
        attachments: [{ id: "att_2", kind: "image", name: "shot.png", path: "/tmp/shot.png", size: 2048 }],
        effort: "high",
      },
    ]);
    expect(views2.queue("ses_2").map((q) => q.text)).toEqual(["Other session item"]);

    views2.forget("ses_1");
    expect(views2.queue("ses_1")).toEqual([]);
    expect(views2.queue("ses_2").map((q) => q.text)).toEqual(["Other session item"]);
  });
});
