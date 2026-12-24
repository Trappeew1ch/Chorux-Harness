import { describe, expect, test } from "bun:test";
import { buildCasualView } from "../src/chat-grouping";
import type { ChatMessage } from "../src/types";

const baseOpts = {
  checkpoints: [],
  liveTools: [],
  running: false,
  stripMarkup: (t: string) => t,
  stepLabel: (name: string) => name,
};

function msg(overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role" | "parts">): ChatMessage {
  return {
    sessionId: "ses_test",
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("buildCasualView — never swallow completed reports", () => {
  test("keeps assistant reply, dot_voice_note report, and dot_call_summary all visible", () => {
    const messages: ChatMessage[] = [
      msg({ id: "u1", role: "user", createdAt: 1000, parts: [{ type: "text", text: "ну че там" }] }),
      msg({
        id: "a1",
        role: "assistant",
        createdAt: 2000,
        parts: [
          { type: "thinking", text: "Check summary" },
          { type: "text", text: "Да всё готово, отчёт лежит в репозитории." },
        ],
      }),
      msg({
        id: "v1",
        role: "assistant",
        createdAt: 3000,
        meta: { kind: "dot_voice_note", fromVoice: true },
        parts: [{ type: "text", text: "**Сводка аудита Higgsfield vs Uma**" }],
      }),
      msg({
        id: "c1",
        role: "assistant",
        createdAt: 9000,
        meta: { kind: "dot_call_summary", durationSec: 21 },
        parts: [{ type: "text", text: "Голосовой звонок завершён · 00:21 · Gemini Live" }],
      }),
    ];

    const items = buildCasualView({ ...baseOpts, messages });
    const visibleIds = items
      .filter((i): i is Extract<typeof i, { kind: "message" }> => i.kind === "message")
      .map((i) => i.message.id);
    expect(visibleIds).toEqual(["u1", "a1", "v1", "c1"]);

    const notes = items
      .filter((i): i is Extract<typeof i, { kind: "activity" }> => i.kind === "activity")
      .flatMap((i) => i.steps.filter((s) => s.name === "Note"));
    expect(notes).toHaveLength(0);
  });

  test("hidden background user trigger starts a fresh turn so prior reply stays visible", () => {
    const messages: ChatMessage[] = [
      msg({
        id: "a1",
        role: "assistant",
        createdAt: 1000,
        parts: [{ type: "text", text: "Первый готовый отчёт" }],
      }),
      msg({
        id: "uh",
        role: "user",
        createdAt: 2000,
        meta: { kind: "user", hidden: true },
        parts: [{ type: "text", text: "[Background work finished]" }],
      }),
      msg({
        id: "a2",
        role: "assistant",
        createdAt: 3000,
        parts: [{ type: "tool_call", id: "tc1", name: "Bash", input: { command: "ls" } }],
      }),
      msg({
        id: "tr1",
        role: "user",
        createdAt: 3500,
        meta: { kind: "tool_results", turn: 2 },
        parts: [{ type: "tool_result", id: "tc1", name: "Bash", content: "ok" }],
      }),
      msg({
        id: "a3",
        role: "assistant",
        createdAt: 4000,
        parts: [{ type: "text", text: "Второй готовый отчёт" }],
      }),
    ];

    const items = buildCasualView({ ...baseOpts, messages });
    const visibleIds = items
      .filter((i): i is Extract<typeof i, { kind: "message" }> => i.kind === "message")
      .map((i) => i.message.id);
    expect(visibleIds).toEqual(["a1", "a3"]);
  });

  test("still folds pre-tool narration into activity steps while keeping final reply visible", () => {
    const messages: ChatMessage[] = [
      msg({ id: "u1", role: "user", createdAt: 1000, parts: [{ type: "text", text: "check" }] }),
      msg({
        id: "a1",
        role: "assistant",
        createdAt: 1500,
        parts: [
          { type: "text", text: "Let me check the files first." },
          { type: "tool_call", id: "tc1", name: "Read", input: { path: "a.ts" } },
        ],
      }),
      msg({
        id: "tr1",
        role: "user",
        createdAt: 2000,
        meta: { kind: "tool_results", turn: 1 },
        parts: [{ type: "tool_result", id: "tc1", name: "Read", content: "export {}" }],
      }),
      msg({
        id: "a2",
        role: "assistant",
        createdAt: 2500,
        parts: [{ type: "text", text: "Final report ready." }],
      }),
    ];

    const items = buildCasualView({ ...baseOpts, messages });
    const visibleIds = items
      .filter((i): i is Extract<typeof i, { kind: "message" }> => i.kind === "message")
      .map((i) => i.message.id);
    expect(visibleIds).toEqual(["u1", "a2"]);

    const activity = items.find((i): i is Extract<typeof i, { kind: "activity" }> => i.kind === "activity");
    expect(activity?.steps.some((s) => s.name === "Note" && s.thinkingText === "Let me check the files first.")).toBe(true);
  });

  test("keeps attachment-only assistant messages visible in casual mode", () => {
    const messages: ChatMessage[] = [
      msg({
        id: "shot1",
        role: "assistant",
        createdAt: 1000,
        parts: [{ type: "attachment", attachment: { id: "att1", kind: "image", name: "screen.jpg", path: "/tmp/screen.jpg" } }],
      }),
    ];

    const items = buildCasualView({ ...baseOpts, messages });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("message");
  });
});
