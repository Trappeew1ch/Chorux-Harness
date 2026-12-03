import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type LlmProvider, type LlmRequest, type LlmStreamEvent } from "../src/index";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function installFetch(handler: () => Response | Promise<Response>) {
  globalThis.fetch = (async () => handler()) as unknown as typeof fetch;
}

function sse(events: Array<Record<string, unknown> | string>, chunkSize = 11): Response {
  const text = events
    .map((event) => (typeof event === "string" ? `data: ${event}` : `data: ${JSON.stringify(event)}`))
    .join("\r\n\r\n") + "\r\n\r\n";
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function collect(provider: LlmProvider, request: LlmRequest): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of provider.stream(request)) events.push(event);
  return events;
}

const baseRequest: LlmRequest = {
  systemStatic: "STATIC",
  systemDynamic: "DYNAMIC",
  messages: [{ role: "user", content: [{ type: "text", text: "Check CHANGELOG.md and TODO.md" }] }],
  tools: [{ name: "Read", description: "Read a file", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } }],
  effort: "high",
  thinkingBudget: 0,
  maxTokens: 256,
};

describe("Provider DSML stream fallback & sanitization", () => {
  test("OpenAICompatProvider intercepts chunk-split <｜｜DSML｜｜ calls> and emits structured tool_call events without leaking XML", async () => {
    const dsml = `<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="Read">\n<｜｜DSML｜｜ parameter name="file_path" string="true">/repo/CHANGELOG.md</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n<｜｜DSML｜｜ invoke name="Read">\n<｜｜DSML｜｜ parameter name="file_path" string="true">/repo/TODO.md</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>`;

    installFetch(() => sse([
      { choices: [{ delta: { content: dsml.slice(0, 12) } }] },
      { choices: [{ delta: { content: dsml.slice(12, 48) } }] },
      { choices: [{ delta: { content: dsml.slice(48) } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 20 } },
      "[DONE]",
    ], 7));

    const provider = createProvider({
      provider: "openai",
      model: "deepseek-chat",
      apiKey: "test-key",
      baseUrl: "https://api.deepseek.com/v1",
    });

    const events = await collect(provider, baseRequest);
    const texts = events.filter((e) => e.type === "text_delta").map((e) => e.text);
    const calls = events.filter((e) => e.type === "tool_call");
    const done = events.find((e) => e.type === "done");

    expect(texts).toEqual([]);
    expect(calls).toEqual([
      { type: "tool_call", id: "call_dsml_1", name: "Read", input: { file_path: "/repo/CHANGELOG.md" } },
      { type: "tool_call", id: "call_dsml_2", name: "Read", input: { file_path: "/repo/TODO.md" } },
    ]);
    expect(done).toEqual({ type: "done", stopReason: "tool_calls" });
  });

  test("OpenAICompatProvider strips DSML silently in no-tools mode without emitting tool calls or XML text", async () => {
    const raw = `Summary ready.\n<｜DSML｜ calls><｜DSML｜ invoke name="Read"><｜DSML｜ parameter name="file_path" string="true">a.md</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>`;
    installFetch(() => sse([
      { choices: [{ delta: { content: raw }, finish_reason: "stop" }] },
      "[DONE]",
    ]));

    const provider = createProvider({
      provider: "openai",
      model: "deepseek-v4.1-flash",
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
    });

    const events = await collect(provider, { ...baseRequest, tools: [] });
    const fullText = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(fullText.trim()).toBe("Summary ready.");
    expect(events.filter((e) => e.type === "tool_call")).toEqual([]);
  });

  test("AnthropicProvider strips DSML from text_delta and converts it into tool_call when tools are attached", async () => {
    installFetch(() => sse([
      { type: "message_start", message: { usage: { input_tokens: 15, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name=\"Read\"><｜｜DSML｜｜ parameter name=\"file_path\" string=\"true\">x.md</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
    ], 13));

    const provider = createProvider({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: "test-key",
      baseUrl: "https://example.test",
    });

    const events = await collect(provider, baseRequest);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([]);
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", id: "call_dsml_1", name: "Read", input: { file_path: "x.md" } },
    ]);
    expect(events.find((e) => e.type === "done")).toEqual({ type: "done", stopReason: "tool_use" });
  });
});
