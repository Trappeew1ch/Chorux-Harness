import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { QueryEngine } from "@chorux/engine";
import { createProvider } from "@chorux/llm";
import type { ChoruxEvent } from "@chorux/core";

let server: ReturnType<typeof Bun.serve>;
let dir = "";
let calls = 0;

function sse(chunks: string[]): Response {
  return new Response(chunks.join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-realwire-"));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { messages: Array<{ role: string; content: unknown }> };
      calls++;
      const hasToolResult = body.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return sse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "I'll write it." } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_real_1", function: { name: "Write", arguments: JSON.stringify({ file_path: "agent.txt", content: "real wire" }) } }] } }] })}`,
          `data: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls" }], usage: { prompt_tokens: 50, completion_tokens: 10 } })}`,
          "data: [DONE]",
        ]);
      }
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Done — the real provider loop executed the tool." } }] })}`,
        `data: ${JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 70, completion_tokens: 15 } })}`,
        "data: [DONE]",
      ]);
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("Real OpenAI wire -> QueryEngine -> tools", () => {
  test("streams a tool call and executes it against the real filesystem", async () => {
    const storage = new Storage(":memory:");
    const sessionId = storage.createSession({ cwd: dir }).id;
    const provider = createProvider({
      provider: "openai",
      model: "wire-model",
      apiKey: "wire-key",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
    });
    const engine = new QueryEngine({ storage, provider, maxTurns: 4 });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.run(sessionId, "Write agent.txt");
    expect(existsSync(join(dir, "agent.txt"))).toBe(true);
    expect(readFileSync(join(dir, "agent.txt"), "utf8")).toBe("real wire");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.type === "tool.end" && e.name === "Write" && !e.result.isError)).toBe(true);
    expect(events.some((e) => e.type === "suggestions")).toBe(true);
    expect(events.some((e) => e.type === "turn.end" && e.reason === "done")).toBe(true);
    engine.dispose();
    storage.close();
  }, 30_000);
});
