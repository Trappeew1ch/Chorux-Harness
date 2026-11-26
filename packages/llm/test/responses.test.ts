import { afterEach, describe, expect, test } from "bun:test";
import {
  ChatGptPlanProvider,
  createProvider,
  providerConfigFromEnv,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamEvent,
  type ProviderRateLimitInfo,
  type ProviderRetryInfo,
} from "../src/index";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

interface FetchCall {
  url: string;
  init: RequestInit;
}

function installFetch(
  handler: (url: string, init: RequestInit | undefined, attempt: number) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init ?? {} });
    return handler(url, init, calls.length);
  }) as typeof fetch;
  return calls;
}

function sse(events: Array<Record<string, unknown> | string>, headers: Record<string, string> = {}, chunkSize = 17): Response {
  const text = events.map((event) => typeof event === "string"
    ? `data: ${event}`
    : `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\r\n\r\n") + "\r\n\r\n";
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) controller.enqueue(bytes.slice(offset, offset + chunkSize));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
}

async function collect(provider: LlmProvider, request: LlmRequest = baseRequest): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of provider.stream(request)) events.push(event);
  return events;
}

const baseRequest: LlmRequest = {
  systemStatic: "STATIC",
  systemDynamic: "DYNAMIC",
  messages: [{ role: "user", content: [{ type: "text", text: "Read a.txt" }] }],
  tools: [{ name: "Read", description: "Read a file", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } }],
  effort: "high",
  thinkingBudget: 0,
  maxTokens: 128,
};

const messageItem = {
  id: "msg_1", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Hello", annotations: [] }],
};
const functionItem = {
  id: "fc_1", type: "function_call", status: "completed",
  call_id: "call_1", name: "Read", arguments: '{"file_path":"a.txt"}',
};
const completedUsage = {
  input_tokens: 100, output_tokens: 20, total_tokens: 120,
  input_tokens_details: { cached_tokens: 40 },
  output_tokens_details: { reasoning_tokens: 5 },
};

describe("OpenAI API mode", () => {
  test("defaults to Chat Completions and keeps its request/stream shape", async () => {
    const calls = installFetch(() => sse([
      { type: "response.output_text.delta", delta: "ignored" },
      { choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
      "[DONE]",
    ]));
    const provider = createProvider({
      provider: "openai", model: "gpt-4.1", apiKey: "test-key", baseUrl: "https://example.test/v1",
    });
    const events = await collect(provider);

    expect(calls[0].url).toBe("https://example.test/v1/chat/completions");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.messages.slice(0, 2)).toEqual([
      { role: "system", content: "STATIC" },
      { role: "system", content: "DYNAMIC" },
    ]);
    expect(body).not.toHaveProperty("input");
    expect(events.filter((event) => event.type === "text_delta").map((event) => event.text).join("")).toBe("Hello");
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "stop" });
  });

  test("environment and explicit mode selection are safe and overridable", () => {
    expect(providerConfigFromEnv({ OPENAI_API_KEY: "key" }).apiMode).toBe("chat_completions");
    expect(providerConfigFromEnv({ OPENAI_API_KEY: "key", CHORUX_OPENAI_API_MODE: "responses" }).apiMode).toBe("responses");
    expect(providerConfigFromEnv(
      { OPENAI_API_KEY: "key", CHORUX_OPENAI_API_MODE: "responses" },
      { apiMode: "chat_completions" },
    ).apiMode).toBe("chat_completions");
  });
});

describe("OpenAI Responses SSE", () => {
  test("streams fragmented reasoning, text and tool arguments, then usage and completion", async () => {
    const calls = installFetch(() => sse([
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "Checking" },
      { type: "response.output_item.added", output_index: 1, item: { ...messageItem, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hel" },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "lo" },
      { type: "response.output_text.done", item_id: "msg_1", output_index: 1, content_index: 0, text: "Hello" },
      { type: "response.output_item.added", output_index: 2, item: { ...functionItem, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: '{"file_' },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: 'path":"a.txt"}' },
      { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 2, arguments: functionItem.arguments },
      { type: "response.output_item.done", output_index: 1, item: messageItem },
      { type: "response.output_item.done", output_index: 2, item: functionItem },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [messageItem, functionItem], usage: completedUsage } },
    ]));
    const provider = createProvider({
      provider: "openai", model: "gpt-5.1", apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1", apiMode: "responses",
    });
    const events = await collect(provider, {
      ...baseRequest,
      temperature: 0.2,
      messages: [
        { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
        { role: "assistant", content: [{ type: "tool_call", id: "call_0", name: "Read", input: { file_path: "old.txt" } }] },
        { role: "user", content: [{ type: "tool_result", id: "call_0", name: "Read", content: "old contents", images: [{ mediaType: "image/png", data: "AAAA" }] }] },
      ],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.stream).toBe(true);
    expect(body.instructions).toBe("STATIC\n\nDYNAMIC");
    expect(body.max_output_tokens).toBe(128);
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("messages");
    expect(body).not.toHaveProperty("stream_options");
    expect(body.tools).toEqual([{
      type: "function", name: "Read", description: "Read a file",
      parameters: baseRequest.tools[0].inputSchema, strict: false,
    }]);
    expect(body.input).toContainEqual({
      type: "function_call", call_id: "call_0", name: "Read", arguments: '{"file_path":"old.txt"}',
    });
    expect(body.input).toContainEqual({
      type: "function_call_output", call_id: "call_0",
      output: [
        { type: "input_text", text: "old contents" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      ],
    });

    expect(events.map((event) => event.type)).toEqual([
      "progress", "thinking_delta", "text_delta", "text_delta", "tool_call", "usage", "done",
    ]);
    expect(events[0]).toEqual({ type: "progress" });
    expect(events[1]).toEqual({ type: "thinking_delta", text: "Checking" });
    expect(events.filter((event) => event.type === "text_delta").map((event) => event.text).join("")).toBe("Hello");
    expect(events.find((event) => event.type === "tool_call")).toEqual({
      type: "tool_call", id: "call_1", name: "Read", input: { file_path: "a.txt" },
    });
    expect(events.find((event) => event.type === "usage")).toEqual({
      type: "usage", inputTokens: 100, outputTokens: 20, cachedTokens: 40, contextTokens: 100,
    });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("uses terminal output as a fallback without duplicating streamed text", async () => {
    installFetch(() => sse([
      { type: "response.completed", response: { status: "completed", output: [messageItem], usage: { input_tokens: 11, output_tokens: 2 } } },
    ]));
    const provider = createProvider({
      provider: "openai", model: "gpt-4.1", apiKey: "test-key",
      baseUrl: "https://example.test/v1", apiMode: "responses",
    });
    const events = await collect(provider);

    expect(events.map((event) => event.type)).toEqual(["progress", "text_delta", "usage", "done"]);
    expect(events[1]).toEqual({ type: "text_delta", text: "Hello" });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "stop" });
  });

  test("releases a tool batch only after successful completion and valid arguments", async () => {
    const call = (id: string, args: string) => ({
      id, call_id: id, type: "function_call", name: "Read", arguments: args,
    });
    const good = call("first", "{}");
    const bad = call("second", "{broken");
    const fixtures = [
      [{ type: "response.output_item.done", output_index: 0, item: good }, "[DONE]"],
      [{ type: "response.incomplete", response: { output: [good] } }],
      [{ type: "response.completed", response: { output: [good, bad] } }],
      [{ type: "response.completed", response: { output: [good] } }],
    ];
    installFetch(() => sse(fixtures.shift()!));
    const provider = createProvider({
      provider: "openai", model: "fixture", apiKey: "test-key",
      baseUrl: "https://example.test/v1", apiMode: "responses",
    });
    for (const expected of ["partial_response", undefined, "invalid_response", undefined]) {
      const events: LlmStreamEvent[] = [];
      let code: string | undefined;
      try {
        for await (const event of provider.stream(baseRequest)) events.push(event);
      } catch (error) { code = (error as { code: string }).code; }
      expect(code).toBe(expected);
      expect(events.filter((event) => event.type === "tool_call")).toHaveLength(fixtures.length === 0 ? 1 : 0);
    }
  });

  test("reports incomplete completion and rejects failed or truncated streams", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls === 1) {
        return sse([{ type: "response.incomplete", response: {
          status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
          output: [messageItem], usage: { input_tokens: 8, output_tokens: 128 },
        } }]);
      }
      if (calls === 2) {
        return sse([{ type: "response.failed", response: { status: "failed", error: { message: "quota exhausted" } } }]);
      }
      return sse([{ type: "response.output_text.delta", item_id: "msg_1", delta: "partial" }]);
    });
    const provider = createProvider({
      provider: "openai", model: "gpt-4.1", apiKey: "test-key",
      baseUrl: "https://example.test/v1", apiMode: "responses",
    });

    const incomplete = await collect(provider);
    expect(incomplete.at(-1)).toEqual({ type: "done", stopReason: "length" });
    await expect(collect(provider)).rejects.toThrow("quota exhausted");
    await expect(collect(provider)).rejects.toThrow("before a terminal event");
  });
});

describe("Responses retries and quota metadata", () => {
  test("captures headers from retry and success, and clears retry state on thinking/tool progress", async () => {
    const reasoningItem = {
      id: "rs_1", type: "reasoning", status: "completed",
      summary: [{ type: "summary_text", text: "Planning" }], encrypted_content: "encrypted-reasoning",
    };
    const calls = installFetch((_url, _init, attempt) => {
      if (attempt === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: {
            "retry-after": "0",
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-remaining-requests": "0",
            "x-ratelimit-reset-requests": "1m0s",
            "x-ratelimit-limit-tokens": "20000",
            "x-ratelimit-remaining-tokens": "5",
            "x-ratelimit-reset-tokens": "2m",
          },
        });
      }
      return sse([
        { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "Planning" },
        { type: "response.output_item.done", output_index: 0, item: reasoningItem },
        { type: "response.output_item.added", output_index: 1, item: { ...functionItem, status: "in_progress", arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: functionItem.arguments },
        { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 1, arguments: functionItem.arguments },
        { type: "response.completed", response: { status: "completed", output: [reasoningItem, functionItem], usage: completedUsage } },
      ], { "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "99" });
    });
    const rateLimits: ProviderRateLimitInfo[] = [];
    const retries: ProviderRetryInfo[] = [];
    const provider = createProvider({
      provider: "openai", model: "gpt-5.1", apiKey: "test-key",
      baseUrl: "https://example.test/v1", apiMode: "responses",
    });
    const events = await collect(provider, {
      ...baseRequest,
      onRetry: (info) => retries.push(info),
      onRateLimit: (info) => rateLimits.push(info),
    });

    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.url === "https://example.test/v1/responses")).toBe(true);
    expect(retries).toEqual([{ attempt: 1, attempts: 6, waitMs: 0, status: 429 }]);
    expect(rateLimits).toHaveLength(2);
    expect(rateLimits[0].retryAfterMs).toBe(0);
    expect(rateLimits[0].requests).toEqual({
      limit: 100, remaining: 0, reset: "1m0s", resetAfterMs: 60_000, resetAt: expect.any(String),
    });
    expect(rateLimits[0].tokens).toMatchObject({ limit: 20_000, remaining: 5, resetAfterMs: 120_000 });
    expect(rateLimits[0].headers["x-ratelimit-remaining-requests"]).toBe("0");
    expect(rateLimits[1].requests).toMatchObject({ limit: 100, remaining: 99 });
    expect(events.map((event) => event.type)).toEqual([
      "progress", "thinking_delta", "thinking_signature", "tool_call", "usage", "done",
    ]);
    expect(events[0]).toEqual({ type: "progress" });
    expect(events[1]).toEqual({ type: "thinking_delta", text: "Planning" });
    expect(events[2]).toEqual({ type: "thinking_signature", signature: "encrypted-reasoning" });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });
});

describe("ChatGPT plan usage", () => {
  test("uses only the subscription token, sends model-specific reasoning, and streams a namespace tool", async () => {
    const calls = installFetch((_url, _init, attempt) => attempt === 1
      ? new Response(null, { status: 401 })
      : sse([{ type: "response.completed", response: { status: "completed", output: [messageItem, functionItem] } }]));
    const rejected: (string | undefined)[] = [];
    const provider = new ChatGptPlanProvider({ id: "test-model", label: "Test", reasoning: ["max"] }, async (token) => {
      rejected.push(token);
      return token ? "updated-token" : "access-token";
    }, "chatgpt");
    const events = await collect(provider, {
      ...baseRequest, chatGptReasoning: "max", temperature: 0.2, promptCacheKey: "unsupported",
    });
    expect(rejected).toEqual([undefined, "access-token"]);
    expect(calls.map((call) => call.url)).toEqual(Array(2).fill("https://api.openai.com/v1/responses"));
    expect(new Headers(calls[1].init.headers).get("authorization")).toBe("Bearer updated-token");
    expect(calls[1].init.redirect).toBe("error");
    const body = JSON.parse(String(calls[1].init.body));
    expect(body).toMatchObject({
      model: "test-model", reasoning: { effort: "max" }, stream: true, store: false, instructions: "STATIC\n\nDYNAMIC",
      tools: [{ type: "namespace", name: "chorux", tools: [{ name: "Read", type: "function" }] }],
    });
    for (const field of ["temperature", "max_output_tokens", "prompt_cache_key"]) expect(body).not.toHaveProperty(field);
    expect(events).toContainEqual({ type: "tool_call", id: "call_1", name: "Read", input: { file_path: "a.txt" } });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("ignores foreign reasoning and does not deliver tools from an unfinished stream", async () => {
    const requests = installFetch(() => sse([{ type: "response.output_item.done", item: functionItem }, "[DONE]"]));
    const provider = new ChatGptPlanProvider({ id: "test-model", label: "Test", reasoning: [] }, async () => "token", "chatgpt");
    const events: LlmStreamEvent[] = [];
    async function consume() {
      for await (const event of provider.stream({
        ...baseRequest, chatGptReasoning: "max",
        messages: [{ role: "assistant", content: [{ type: "thinking", text: "", signature: "chorux:chatgpt:chatgpt:own" },
          { type: "thinking", text: "foreign", signature: "foreign-signature" }] }, ...baseRequest.messages],
      })) events.push(event);
    }
    await expect(consume()).rejects.toThrow("before a terminal event");
    expect(events.some((event) => event.type === "tool_call")).toBe(false);
    const body = JSON.parse(String(requests[0].init.body));
    expect(body).not.toHaveProperty("reasoning");
    expect(body.input[0]).toEqual({ type: "reasoning", summary: [], encrypted_content: "own" });
    expect(JSON.stringify(body)).not.toContain("foreign-signature");
  });
});
