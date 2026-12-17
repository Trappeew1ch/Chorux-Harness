import { afterEach, describe, expect, test } from "bun:test";
import {
  AnthropicProvider,
  MockProvider,
  OpenAICompatProvider,
  ProviderFailure,
  fetchWithRetry,
  normalizeProviderFailure,
  rateLimitInfoFromHeaders,
  sseEvents,
  type LlmRequest,
  type LlmStreamEvent,
  type ProviderRateLimitInfo,
} from "../src/index";

const realFetch = globalThis.fetch;
const realRandom = Math.random;

afterEach(() => {
  globalThis.fetch = realFetch;
  Math.random = realRandom;
});

function sse(events: Array<Record<string, unknown> | string>): Response {
  return new Response(events.map((event) => typeof event === "string"
    ? `data: ${event}`
    : `data: ${JSON.stringify(event)}`).join("\n\n") + "\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(provider: { stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> }, req: LlmRequest): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of provider.stream(req)) events.push(event);
  return events;
}

const request: LlmRequest = {
  systemStatic: "STATIC",
  systemDynamic: "DYNAMIC",
  messages: [{ role: "user", content: [{ type: "text", text: "Work" }] }],
  tools: [{ name: "Read", description: "Read", inputSchema: { type: "object" } }],
  effort: "standard",
  thinkingBudget: 0,
};

describe("provider progress", () => {
  test("Chat Completions emits progress before thinking or tool activity without text", async () => {
    globalThis.fetch = (async () => sse([
      { choices: [{ delta: { reasoning_content: "Considering" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
      "[DONE]",
    ])) as unknown as typeof fetch;
    const provider = new OpenAICompatProvider({ apiKey: "key", model: "deepseek-chat", baseUrl: "https://example.test/v1" });
    const events = await collect(provider, request);

    expect(events.map((event) => event.type)).toEqual(["progress", "thinking_delta", "tool_call", "done"]);
    expect(events[0]).toEqual({ type: "progress" });
    expect(events[1]).toEqual({ type: "thinking_delta", text: "Considering" });
  });

  test("Anthropic emits progress for thinking-only output and forwards quota headers", async () => {
    const rateLimits: ProviderRateLimitInfo[] = [];
    const withHeaders = new Response(sse([
      { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Considering" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    ]).body, {
      headers: {
        "content-type": "text/event-stream",
        "anthropic-ratelimit-requests-limit": "100",
        "anthropic-ratelimit-requests-remaining": "98",
        "anthropic-ratelimit-requests-reset": "2026-01-01T00:01:00Z",
        "anthropic-ratelimit-input-tokens-limit": "50000",
        "anthropic-ratelimit-input-tokens-remaining": "49000",
        "anthropic-ratelimit-output-tokens-limit": "10000",
        "anthropic-ratelimit-output-tokens-remaining": "9000",
      },
    });
    globalThis.fetch = (async () => withHeaders) as unknown as typeof fetch;
    const provider = new AnthropicProvider({ apiKey: "key", model: "claude-test", baseUrl: "https://example.test" });
    const events = await collect(provider, { ...request, onRateLimit: (info) => rateLimits.push(info) });

    expect(events.map((event) => event.type)).toEqual(["progress", "thinking_delta", "usage", "done"]);
    expect(rateLimits).toHaveLength(1);
    expect(rateLimits[0].requests).toMatchObject({ limit: 100, remaining: 98, reset: "2026-01-01T00:01:00Z" });
    expect(rateLimits[0].inputTokens).toMatchObject({ limit: 50_000, remaining: 49_000 });
    expect(rateLimits[0].outputTokens).toMatchObject({ limit: 10_000, remaining: 9_000 });
  });

  test("MockProvider emits the same progress signal for tool-only turns", async () => {
    const provider = new MockProvider("mock", [{ toolCalls: [{ id: "call_1", name: "Read", input: {} }] }]);
    const events = await collect(provider, request);
    expect(events.map((event) => event.type)).toEqual(["progress", "tool_call", "usage", "done"]);
  });
});

describe("rate-limit metadata", () => {
  test("normalizes OpenAI and Anthropic windows, durations, dates and retry-after", () => {
    const receivedAt = Date.parse("2025-12-31T23:59:00Z");
    const info = rateLimitInfoFromHeaders(new Headers({
      "x-ratelimit-limit-requests": "60",
      "x-ratelimit-remaining-requests": "12",
      "x-ratelimit-reset-requests": "1m30s",
      "x-ratelimit-remaining-tokens": "900",
      "anthropic-ratelimit-input-tokens-limit": "1000",
      "anthropic-ratelimit-output-tokens-remaining": "20",
      "retry-after": "2",
      "x-provider-quota-state": "healthy",
    }), receivedAt);

    expect(info?.requests).toEqual({
      limit: 60, remaining: 12, reset: "1m30s", resetAfterMs: 90_000,
      resetAt: "2026-01-01T00:00:30.000Z",
    });
    expect(info?.tokens).toEqual({ remaining: 900 });
    expect(info?.inputTokens).toEqual({ limit: 1000 });
    expect(info?.outputTokens).toEqual({ remaining: 20 });
    expect(info?.retryAfterMs).toBe(2000);
    expect(info?.headers["x-provider-quota-state"]).toBe("healthy");
    expect(rateLimitInfoFromHeaders(new Headers({ "content-type": "application/json" }))).toBeUndefined();
  });

  test("mocked fetch retries network and 429 failures deterministically and captures response headers", async () => {
    Math.random = () => 0;
    let hits = 0;
    globalThis.fetch = (async () => {
      hits++;
      if (hits === 1) throw new TypeError("fetch failed");
      if (hits === 2) {
        return new Response("busy", {
          status: 429,
          headers: { "retry-after": "0", "x-ratelimit-remaining-requests": "0" },
        });
      }
      return Response.json({ ok: true }, { headers: { "x-ratelimit-remaining-requests": "5" } });
    }) as unknown as typeof fetch;
    const retries: Array<{ attempt: number; attempts: number; status?: number; reason?: string; waitMs: number }> = [];
    const quotas: ProviderRateLimitInfo[] = [];

    const response = await fetchWithRetry("https://example.test/v1/responses", {}, {
      attempts: 3,
      baseDelayMs: 0,
      maxDelayMs: 0,
      onRetry: (info) => retries.push(info),
      onRateLimit: (info) => quotas.push(info),
    });

    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ ok: true });
    expect(hits).toBe(3);
    expect(retries).toEqual([
      { attempt: 1, attempts: 3, waitMs: 0, reason: "fetch failed" },
      { attempt: 2, attempts: 3, waitMs: 0, status: 429 },
    ]);
    expect(quotas.map((info) => info.requests?.remaining)).toEqual([0, 5]);
  });

  test("preserves multi-minute Retry-After values and classifies network/idle timeouts", async () => {
    const longQuota = rateLimitInfoFromHeaders(new Headers({ "retry-after": "300" }), 1_000);
    expect(longQuota?.retryAfterMs).toBe(300_000);

    expect(normalizeProviderFailure(new DOMException("The operation timed out", "TimeoutError")).code).toBe("timeout");
    expect(normalizeProviderFailure(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })).code).toBe("unavailable");
    expect(normalizeProviderFailure(new Error("plain unhandled error")).code).toBe("unknown");

    // Hung stream aborts cleanly on per-chunk idleTimeoutMs.
    const hung = new Response(new ReadableStream({ start() { /* never enqueues */ } }));
    const collectHung = async () => {
      for await (const _ev of sseEvents(hung, { idleTimeoutMs: 25 })) { /* noop */ }
    };
    await expect(collectHung()).rejects.toMatchObject({ code: "timeout" } satisfies Partial<ProviderFailure>);

    // Slow active stream that sends chunks faster than idleTimeoutMs finishes cleanly.
    const enc = new TextEncoder();
    const slowActive = new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(enc.encode('data: {"ok":1}\n\n'));
        await new Promise((r) => setTimeout(r, 15));
        controller.enqueue(enc.encode('data: {"ok":2}\n\n'));
        await new Promise((r) => setTimeout(r, 15));
        controller.close();
      },
    }));
    const chunks: string[] = [];
    for await (const ev of sseEvents(slowActive, { idleTimeoutMs: 60 })) chunks.push(ev.data);
    expect(chunks).toEqual(['{"ok":1}', '{"ok":2}']);
  });

  test("normalizes discriminatedUnion oneOf tool schemas to top-level object for OpenAI/Kimi endpoints", async () => {
    let sentBody: any;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sentBody = JSON.parse(String(init.body));
      return sse([
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
        "[DONE]",
      ]);
    }) as unknown as typeof fetch;

    const provider = new OpenAICompatProvider({ apiKey: "key", model: "kimi-k2.5", baseUrl: "https://api.moonshot.cn/v1" });
    const oneOfSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      oneOf: [
        { type: "object", properties: { action: { type: "string", const: "open" }, url: { type: "string" } }, required: ["action", "url"] },
        { type: "object", properties: { action: { type: "string", const: "close" }, force: { type: ["boolean", "null"] } }, required: ["action"] },
      ],
    };

    const events = await collect(provider, {
      ...request,
      tools: [{ name: "Browser", description: "Control browser", inputSchema: oneOfSchema }],
    });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "stop" });
    const params = sentBody.tools[0].function.parameters;
    expect(params.type).toBe("object");
    expect(params.$schema).toBeUndefined();
    expect(params.oneOf).toBeUndefined();
    expect(params.required).toEqual(["action"]);
    expect(params.properties.action).toEqual({ type: "string", enum: ["open", "close"] });
    expect(params.properties.force).toEqual({ type: "boolean" });
    expect(params.properties.url).toEqual({ type: "string" });
  });
});

describe("MockProvider offline demo behavior", () => {
  test("does not fabricate dashboard or preview results on unrelated questions", async () => {
    const provider = new MockProvider();
    const events = await collect(provider, {
      ...request,
      messages: [{ role: "user", content: [{ type: "text", text: "What is 2 + 2? Answer briefly." }] }],
    });
    const text = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
    expect(text).toContain("Offline demo");
    expect(text).toContain("Settings → Providers");
    expect(text).not.toContain("dashboard is generated");
    expect(text).not.toContain("Live Preview");
  });

  test("only claims dashboard/preview success when Write and Bash succeeded in the current turn", async () => {
    const provider = new MockProvider();
    const afterFailedWrite = await collect(provider, {
      ...request,
      messages: [
        { role: "user", content: [{ type: "text", text: "Build an interactive dashboard and start a live preview." }] },
        { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "Write", input: { file_path: "dashboard/index.html" } }] },
        { role: "user", content: [{ type: "tool_result", id: "c1", name: "Write", content: "Read-only session", isError: true }] },
      ],
    });
    const failText = afterFailedWrite.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(afterFailedWrite.some((e) => e.type === "tool_call")).toBe(false);
    expect(failText).not.toContain("dashboard is generated");
    expect(failText).toContain("could not write");
  });

  test("verifier does not blindly return PASS on empty diff or failed checks", async () => {
    const provider = new MockProvider();
    const emptyDiffEvents = await collect(provider, {
      ...request,
      messages: [{ role: "user", content: [{ type: "text", text: "independent adversarial verifier\nTask: Implement dark mode\nDiff:\n(empty)" }] }],
    });
    const emptyDiffText = emptyDiffEvents.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(emptyDiffText).toContain("VERDICT: FAIL");

    const jsonEmptyDiff = await collect(provider, {
      ...request,
      messages: [{ role: "user", content: [{ type: "text", text: "independent adversarial verifier\nreturn a single JSON object with verdict pass, findings, or inconclusive\nTask: Fix login\nDiff:\n(empty)" }] }],
    });
    expect(JSON.parse(jsonEmptyDiff.filter((e) => e.type === "text_delta").map((e) => e.text).join(""))).toMatchObject({
      verdict: "inconclusive",
    });

    const surveyEvents = await collect(provider, {
      ...request,
      messages: [{ role: "user", content: [{ type: "text", text: "independent adversarial verifier\nTask: Survey every module for the acceptance test\nDiff:\n(empty)" }] }],
    });
    expect(surveyEvents.filter((e) => e.type === "text_delta").map((e) => e.text).join("")).toContain("VERDICT: PASS");
  });
});

test("the engine can own the 429 budget without nested adapter retries", async () => {
  let hits = 0;
  globalThis.fetch = (async () => {
    hits++;
    return new Response("limited", { status: 429, headers: { "retry-after": "0" } });
  }) as unknown as typeof fetch;
  const provider = new OpenAICompatProvider({ apiKey: "key", model: "deepseek-chat", baseUrl: "https://example.test/v1" });
  await expect(collect(provider, { ...request, skipRetryOnRateLimit: true })).rejects.toMatchObject({ code: "rate_limit" });
  expect(hits).toBe(1);
});
