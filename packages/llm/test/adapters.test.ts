import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createProvider, modelProfile, rateLimitInfoFromGoogleBody, reasoningLevel, type LlmRequest } from "../src/index";

interface Capture { path: string; body: any }

let anthropicServer: ReturnType<typeof Bun.serve>;
let openaiServer: ReturnType<typeof Bun.serve>;
let anthropicBody: any = null;
let openaiBody: any = null;
const anthropicCapture: Capture[] = [];
const openaiCapture: Capture[] = [];

function sse(events: string[]): Response {
  return new Response(events.join("\n\n") + "\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

beforeAll(() => {
  anthropicServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/messages") return new Response("not found", { status: 404 });
      anthropicBody = await req.json();
      anthropicCapture.push({ path: url.pathname, body: anthropicBody });
      return sse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 0, cache_read_input_tokens: 80 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file_path":"a.txt"}' } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "thinking_delta", thinking: "reasoning" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "sig-1" } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 2 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } })}`,
      ]);
    },
  });

  openaiServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/chat/completions") return new Response("not found", { status: 404 });
      openaiBody = await req.json();
      openaiCapture.push({ path: url.pathname, body: openaiBody });
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Read", arguments: '{"file_' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'path":"a.txt"}' } }] } }] })}`,
        `data: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60 } })}`,
        "data: [DONE]",
      ]);
    },
  });
});

afterAll(() => {
  anthropicServer.stop(true);
  openaiServer.stop(true);
});

const baseRequest = {
  systemStatic: "STATIC",
  systemDynamic: "DYNAMIC",
  messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Read a.txt" }] }],
  tools: [{ name: "Read", description: "Read a file", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } }],
  effort: "high" as const,
  thinkingBudget: 16_000,
  maxTokens: 32_000,
};

describe("Anthropic wire protocol", () => {
  test("two cached system blocks, tools, thinking and streamed tool_use", async () => {
    const provider = createProvider({
      provider: "anthropic", model: "claude-test",
      apiKey: "test-key", baseUrl: `http://127.0.0.1:${anthropicServer.port}`,
    });
    const events: any[] = [];
    const request = {
      ...baseRequest,
      messages: [
        { role: "user" as const, content: [{ type: "text" as const, text: "Read a.txt" }] },
        { role: "assistant" as const, content: [{ type: "tool_call" as const, id: "toolu_1", name: "Read", input: { file_path: "a.txt" } }] },
        { role: "user" as const, content: [{ type: "tool_result" as const, id: "toolu_1", name: "Read", content: "file contents" }] },
      ],
    };
    for await (const ev of provider.stream(request)) events.push(ev);

    expect(anthropicBody.system).toHaveLength(2);
    expect(anthropicBody.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(anthropicBody.system[0].text).toBe("STATIC");
    expect(anthropicBody.thinking).toEqual({ type: "enabled", budget_tokens: 16_000 });
    expect(anthropicBody.tools[0].input_schema.type).toBe("object");
    expect(events.some((e) => e.type === "text_delta" && e.text === "Hello")).toBe(true);
    expect(events.find((e) => e.type === "thinking_signature")?.signature).toBe("sig-1");
    expect(anthropicBody.messages[2].content[0]).toEqual({
      type: "tool_result", tool_use_id: "toolu_1",
      content: [{ type: "text", text: "file contents" }], is_error: undefined,
    });
    const call = events.find((e) => e.type === "tool_call");
    expect(call.name).toBe("Read");
    expect(call.input).toEqual({ file_path: "a.txt" });
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 200, outputTokens: 42, cachedTokens: 80, contextTokens: 200 });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });
});

describe("OpenAI-compatible wire protocol", () => {
  test("uses OpenCode Go's separate context and output limits and disables DeepSeek thinking at standard effort", async () => {
    const profile = modelProfile({
      protocol: "openai", model: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1",
    });
    const provider = createProvider({
      provider: "openai", model: profile.model, apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${openaiServer.port}`, profile,
    });
    for await (const _event of provider.stream({ ...baseRequest, effort: "xhigh", maxTokens: undefined })) { /* drain */ }
    expect(profile).toMatchObject({ wire: "compatible", contextWindow: 1_000_000, maxOutput: 384_000, source: "catalog" });
    expect(openaiBody.max_tokens).toBe(384_000);
    expect(openaiBody.reasoning_effort).toBeUndefined();
    expect(openaiBody.thinking).toBeUndefined();

    // When pointing at OpenCode Go gateway, standard effort explicitly disables thinking while xhigh enables it.
    let capturedStd: any = null;
    let capturedHigh: any = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = init?.body ? JSON.parse(String(init.body)) : null;
      if (capturedStd === null) capturedStd = parsed;
      else capturedHigh = parsed;
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`,
        "data: [DONE]",
      ]);
    }) as unknown as typeof fetch;
    try {
      const goProvider = createProvider({
        provider: "openai", model: profile.model, apiKey: "test-key",
        baseUrl: "https://opencode.ai/zen/go/v1", profile,
      });
      for await (const _event of goProvider.stream({ ...baseRequest, effort: "standard", thinkingBudget: 0 })) { /* drain */ }
      for await (const _event of goProvider.stream({ ...baseRequest, effort: "high", thinkingBudget: 8000 })) { /* drain */ }
      expect(capturedStd?.thinking).toEqual({ type: "disabled" });
      expect(capturedStd?.reasoning_effort).toBeUndefined();
      expect(capturedHigh?.thinking).toEqual({ type: "enabled" });
      expect(capturedHigh?.reasoning_effort).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }

    for await (const _event of provider.stream(baseRequest)) { /* drain */ }
    expect(openaiBody.max_tokens).toBe(baseRequest.maxTokens);
  });

  test("scopes advertised limits to the connection and exact model ID", () => {
    const model = "deepseek-v4.1-flash";
    const custom = modelProfile({ protocol: "openai", model, baseUrl: "https://example.com/v1" });
    const openRouter = modelProfile({
      protocol: "openai", model: `deepseek/${model}`, baseUrl: "https://openrouter.ai/api/v1",
    });
    const explicitInput = modelProfile({ protocol: "openai", model: "gpt-5.4", baseUrl: "https://api.openai.com/v1" });
    expect(custom.maxOutput).toBeUndefined();
    expect(openRouter).toMatchObject({ contextWindow: 1_048_576, maxOutput: 393_216 });
    expect(explicitInput).toMatchObject({ contextWindow: 1_050_000, maxInput: 922_000, maxOutput: 128_000 });
  });

  test("streams text and tool calls, reports cache hits, sends tools", async () => {
    const provider = createProvider({
      provider: "openai", model: "deepseek-v4.1-flash",
      apiKey: "test-key", baseUrl: `http://127.0.0.1:${openaiServer.port}`,
      promptCacheKey: "cache-key",
    });
    const events: any[] = [];
    for await (const ev of provider.stream({ ...baseRequest, thinkingBudget: 0 })) events.push(ev);

    expect(openaiBody.stream).toBe(true);
    expect(openaiBody.stream_options).toEqual({ include_usage: true });
    expect(openaiBody.prompt_cache_key).toBe("cache-key");
    expect(openaiBody.reasoning_effort).toBeUndefined();
    expect(openaiBody.tools[0].function.name).toBe("Read");
    expect(openaiBody.messages[0].role).toBe("system");
    expect(events.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toBe("Hello");
    const call = events.find((e) => e.type === "tool_call");
    expect(call.name).toBe("Read");
    expect(call.input).toEqual({ file_path: "a.txt" });
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 100, outputTokens: 20, cachedTokens: 60 });
    expect(events.some((e) => e.type === "done")).toBe(true);
  });
});

test("DeepSeek sends the selected wire effort and replays only same-scope reasoning", async () => {
  const profile = modelProfile({
    protocol: "openai", model: "deepseek-v4-flash", baseUrl: "https://api.deepseek.com", connectionId: "deepseek",
  });
  const provider = createProvider({
    provider: "openai", model: profile.model, apiKey: "test",
    baseUrl: `http://127.0.0.1:${openaiServer.port}`, profile,
  });
  const messages: LlmRequest["messages"] = [
    ...baseRequest.messages,
    { role: "assistant", content: [
      { type: "thinking", text: "retained", providerScope: profile.scope },
      { type: "thinking", text: "other-connection", providerScope: "foreign" },
      { type: "tool_call", id: "last", name: "Read", input: {} },
    ] },
    { role: "user", content: [{ type: "tool_result", id: "last", name: "Read", content: "ok" }] },
  ];
  for await (const _event of provider.stream({ ...baseRequest, messages, effort: "xhigh" })) { /* drain */ }
  expect(openaiBody.reasoning_effort).toBe("max");
  expect(openaiBody.thinking).toEqual({ type: "enabled" });
  expect(openaiBody.messages.find((message: { role: string }) => message.role === "assistant").reasoning_content).toBe("retained");
  expect(JSON.stringify(openaiBody)).not.toContain("other-connection");

  for await (const _event of provider.stream({ ...baseRequest, messages, chatGptReasoning: "none" })) { /* drain */ }
  expect(openaiBody.thinking).toEqual({ type: "disabled" });
  expect(JSON.stringify(openaiBody)).not.toContain("reasoning_content");

  // Standard effort disables thinking on DeepSeek and resolves ChatGPT Auto to low reasoning
  for await (const _event of provider.stream({ ...baseRequest, messages, effort: "standard" })) { /* drain */ }
  expect(openaiBody.thinking).toEqual({ type: "disabled" });
  const chatGpt = modelProfile({ protocol: "chatgpt", model: "gpt-5.3-codex", reasoning: ["low", "medium", "high", "xhigh"] });
  expect(reasoningLevel(chatGpt, "standard")).toBe("low");
  expect(reasoningLevel(chatGpt, "high")).toBe("high");
});

test("rateLimitInfoFromGoogleBody parses RetryInfo delay and QuotaFailure limits", () => {
  const body = JSON.stringify({
    error: {
      code: 429,
      message: "Quota exceeded for quota metric 'Generate Requests'",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              quotaValue: "250",
            },
          ],
        },
        {
          "@type": "type.googleapis.com/google.rpc.RetryInfo",
          retryDelay: "42s",
        },
      ],
    },
  });
  const parsed = rateLimitInfoFromGoogleBody(body, 1_700_000_000_000);
  expect(parsed).toBeDefined();
  expect(parsed?.retryAfterMs).toBe(42_000);
  expect(parsed?.requests?.limit).toBe(250);
  expect(parsed?.requests?.remaining).toBe(0);
  expect(parsed?.requests?.resetAfterMs).toBe(42_000);
});

test("OpenAICompatProvider emits a single final usage event when multiple SSE chunks include usage", async () => {
  const sseServer = Bun.serve({
    port: 0,
    fetch() {
      return sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi " } }], usage: { prompt_tokens: 100, completion_tokens: 5 } })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "there" } }], usage: { prompt_tokens: 100, completion_tokens: 12, prompt_cache_hit_tokens: 80 } })}`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 14, prompt_cache_hit_tokens: 80 } })}`,
        "data: [DONE]",
      ]);
    },
  });
  try {
    const profile = modelProfile({ protocol: "openai", model: "deepseek-v4.1-flash" });
    const provider = createProvider({
      provider: "openai",
      model: profile.model,
      apiKey: "test",
      baseUrl: `http://127.0.0.1:${sseServer.port}`,
      profile,
    });
    const events: Array<{ type: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number; contextTokens?: number }> = [];
    for await (const ev of provider.stream(baseRequest)) {
      events.push(ev as { type: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number; contextTokens?: number });
    }
    const usageEvents = events.filter((e) => e.type === "usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toEqual({
      type: "usage",
      inputTokens: 100,
      outputTokens: 14,
      cachedTokens: 80,
      contextTokens: 100,
    });
  } finally {
    sseServer.stop(true);
  }
});

test("AnthropicProvider places rolling cache_control breakpoints on recent history without exceeding 4 blocks or tagging thinking", async () => {
  const provider = createProvider({
    provider: "anthropic",
    model: "claude-test",
    apiKey: "test-key",
    baseUrl: `http://127.0.0.1:${anthropicServer.port}`,
  });
  const profile = provider.profile!;
  const events: any[] = [];
  for await (const ev of provider.stream({
    ...baseRequest,
    messages: [
      { role: "user", content: [{ type: "text", text: "Turn 1" }] },
      { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
      { role: "user", content: [{ type: "text", text: "Turn 2" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Thinking wrapper" },
          { type: "thinking", text: "private thought", signature: "sig-x", providerScope: profile.scope },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Turn 3" }] },
    ],
  })) {
    events.push(ev);
  }
  expect(anthropicBody.system).toHaveLength(2);
  expect(anthropicBody.messages).toHaveLength(5);
  // Second-to-last message (assistant) has cache_control on text block, NOT thinking block.
  expect(anthropicBody.messages[3].content[0].cache_control).toEqual({ type: "ephemeral" });
  expect(anthropicBody.messages[3].content[1].cache_control).toBeUndefined();
  // Last message also gets cache_control (total 2 system + 2 history = 4 breakpoints).
  expect(anthropicBody.messages[4].content[0].cache_control).toEqual({ type: "ephemeral" });
});

test("OpenAICompatProvider adds cache_control breakpoints on OpenRouter Claude/Gemini requests", async () => {
  let capturedBody: any = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
    return sse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Cached" }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } })}`,
      "data: [DONE]",
    ]);
  }) as unknown as typeof fetch;
  try {
    const provider = createProvider({
      provider: "openai",
      model: "anthropic/claude-sonnet-4",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    for await (const _ev of provider.stream({ ...baseRequest, thinkingBudget: 0 })) { /* drain */ }
    expect(Array.isArray(capturedBody.messages[0].content)).toBe(true);
    expect(capturedBody.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(capturedBody.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });
    const lastUser = capturedBody.messages.at(-1);
    expect(Array.isArray(lastUser.content)).toBe(true);
    expect(lastUser.content.at(-1).cache_control).toEqual({ type: "ephemeral" });
  } finally {
    globalThis.fetch = origFetch;
  }
});
