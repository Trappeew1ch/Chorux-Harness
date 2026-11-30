import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@chorux/core";
import { Storage } from "@chorux/storage";
import {
  countVisibleConversationMessages,
  isTurnBoundaryMessage,
  MIN_VISIBLE_MESSAGES,
  paginateTranscriptMessages,
} from "../src/transcript";

function buildTurn(sessionId: string, turnIdx: number, toolSteps: number, baseTime: number): ChatMessage[] {
  const msgs: ChatMessage[] = [
    {
      id: `u_${turnIdx}`,
      sessionId,
      role: "user",
      createdAt: baseTime,
      parts: [{ type: "text", text: `User prompt #${turnIdx}` }],
    },
  ];
  for (let step = 0; step < toolSteps; step++) {
    msgs.push({
      id: `tcall_${turnIdx}_${step}`,
      sessionId,
      role: "assistant",
      createdAt: baseTime + step * 2 + 1,
      turn: step + 1,
      parts: [
        { type: "thinking", text: `Internal reasoning ${turnIdx}.${step}` },
        { type: "tool_call", id: `c_${turnIdx}_${step}`, name: "Read", input: { file_path: "a.ts" } },
      ],
    });
    msgs.push({
      id: `tres_${turnIdx}_${step}`,
      sessionId,
      role: "user",
      createdAt: baseTime + step * 2 + 2,
      turn: step + 1,
      meta: { kind: "tool_results" },
      parts: [{ type: "tool_result", id: `c_${turnIdx}_${step}`, name: "Read", content: "ok" }],
    });
  }
  msgs.push({
    id: `a_${turnIdx}`,
    sessionId,
    role: "assistant",
    createdAt: baseTime + toolSteps * 2 + 10,
    parts: [{ type: "text", text: `Final answer #${turnIdx}` }],
  });
  return msgs;
}

describe("Turn-aware transcript pagination", () => {
  test("counts only visible conversation bubbles, ignoring hidden/thinking/tool rows", () => {
    const msgs = [...buildTurn("s1", 1, 20, 1_000), ...buildTurn("s1", 2, 20, 2_000)];
    expect(msgs.length).toBe(84);
    expect(countVisibleConversationMessages(msgs)).toBe(4);
    expect(isTurnBoundaryMessage(msgs[0])).toBe(true);
    expect(isTurnBoundaryMessage(msgs[1])).toBe(false);
    expect(isTurnBoundaryMessage(msgs[2])).toBe(false);
  });

  test("loads multiple visible conversation turns across dense tool batches and aligns to turn boundaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-transcript-"));
    const storage = new Storage(join(dir, "chorux.db"));
    try {
      const session = storage.createSession({ cwd: dir, title: "Long work" });
      for (let t = 1; t <= 7; t++) {
        for (const msg of buildTurn(session.id, t, 22, t * 10_000)) {
          storage.appendMessage(msg);
        }
      }

      // Opening recent view should immediately span >= 3 turns (>= 6 visible bubbles), not half a thinking block
      const recent = paginateTranscriptMessages(
        (id, limit, before, through, around) => storage.messagePage(id, limit, before, through, around),
        session.id,
      )!;
      expect(countVisibleConversationMessages(recent.messages)).toBeGreaterThanOrEqual(MIN_VISIBLE_MESSAGES);
      expect(isTurnBoundaryMessage(recent.messages[0])).toBe(true);
      expect(recent.messages.some((m) => m.id === "u_5")).toBe(true);
      expect(recent.messages.some((m) => m.id === "a_7")).toBe(true);
      expect(recent.before).toBe("u_5");

      // Loading earlier via cursor jumps across tool steps to reveal multiple earlier user+assistant turns at once
      const older = paginateTranscriptMessages(
        (id, limit, before, through, around) => storage.messagePage(id, limit, before, through, around),
        session.id,
        recent.before,
      )!;
      expect(countVisibleConversationMessages(older.messages)).toBeGreaterThanOrEqual(MIN_VISIBLE_MESSAGES);
      expect(isTurnBoundaryMessage(older.messages[0])).toBe(true);
      expect(older.messages.some((m) => m.id === "u_2")).toBe(true);
      expect(older.messages.some((m) => m.id === "a_4")).toBe(true);

      const earliest = paginateTranscriptMessages(
        (id, limit, before, through, around) => storage.messagePage(id, limit, before, through, around),
        session.id,
        older.before,
      )!;
      expect(earliest.messages.some((m) => m.id === "u_1")).toBe(true);
      expect(earliest.before).toBeUndefined();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
