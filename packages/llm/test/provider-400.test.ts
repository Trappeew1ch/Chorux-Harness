import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, modelProfile, streamingFailure } from "../src/index";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

function startMockServer(handler: (req: Request, body: any, count: number) => Response | Promise<Response>) {
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      count++;
      const body = req.method === "POST" ? await req.json() : null;
      return handler(req, body, count);
    },
  });
  servers.push(server);
  return server;
}

afterEach(() => {
  while (servers.length) servers.pop()?.stop(true);
});

describe("provider 400 and vision catalog guards", () => {
  test("modelProfile identifies text-only vs vision OpenCode Go models and OpenAI reasoning models", () => {
    const glm = modelProfile({ protocol: "openai", model: "glm-5.3", baseUrl: "https://opencode.ai/zen/go/v1" });
    expect(glm.images).toBe("unsupported");

    const flash = modelProfile({ protocol: "openai", model: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1" });
    expect(flash.images).toBe("supported");

    const o3 = modelProfile({ protocol: "openai", model: "o3" });
    expect(o3.images).toBe("supported");
  });

  test("OpenAI, Anthropic, and Gemini providers surface redacted HTTP 400 error details", async () => {
    const server = startMockServer((req) => {
      if (req.url.includes("/chat/completions")) {
        return Response.json({
          error: {
            message: "glm-5.3 rejected image_url near key sk-proj-abcdefghijklmnopqrstuvwxyz",
            code: "invalid_image",
            param: "messages",
          },
        }, { status: 400 });
      }
      if (req.url.includes("/v1/messages")) {
        return Response.json({
          type: "error",
          error: { type: "invalid_request_error", message: "messages.1: thinking block signature mismatch" },
        }, { status: 400 });
      }
      return Response.json([
        { error: { code: 400, message: "Function calling payload malformed", status: "INVALID_ARGUMENT" } },
      ], { status: 400 });
    });

    const openai = createProvider({ provider: "openai", model: "glm-5.3", apiKey: "k", baseUrl: server.url.href });
    let err1: Error | undefined;
    try {
      for await (const _ of openai.stream({
        systemStatic: "sys", systemDynamic: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [], effort: "standard", thinkingBudget: 0,
      })) { /* drain */ }
    } catch (e) { err1 = e as Error; }
    expect(err1?.message).toContain("Model endpoint returned HTTP 400:");
    expect(err1?.message).toContain("rejected image_url");
    expect(err1?.message).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz");
    expect(err1?.message).toContain("invalid_image");

    const anthropic = createProvider({ provider: "anthropic", model: "claude-sonnet-4-5", apiKey: "k", baseUrl: server.url.origin });
    let err2: Error | undefined;
    try {
      for await (const _ of anthropic.stream({
        systemStatic: "sys", systemDynamic: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [], effort: "standard", thinkingBudget: 0,
      })) { /* drain */ }
    } catch (e) { err2 = e as Error; }
    expect(err2?.message).toContain("Anthropic returned HTTP 400:");
    expect(err2?.message).toContain("thinking block signature mismatch");

    const gemini = createProvider({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "k", baseUrl: server.url.origin });
    let err3: Error | undefined;
    try {
      for await (const _ of gemini.stream({
        systemStatic: "sys", systemDynamic: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [], effort: "standard", thinkingBudget: 0,
      })) { /* drain */ }
    } catch (e) { err3 = e as Error; }
    expect(err3?.message).toContain("Gemini returned HTTP 400:");
    expect(err3?.message).toContain("Function calling payload malformed");

    const streamErr = streamingFailure({ type: "invalid_request_error", message: "bad param temperature" }, "Provider error.");
    expect(streamErr.code).toBe("invalid_request");
    expect(streamErr.message).toContain("bad param temperature");
  });

  test("OpenAICompatProvider sends max_completion_tokens without temperature for OpenAI reasoning models and sanitizes orphan tool results", async () => {
    let seenBody: any;
    const server = startMockServer((_req, body) => {
      seenBody = body;
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });

    const profile = modelProfile({ protocol: "openai", model: "o1" });
    expect(profile.wire).toBe("openai");
    expect(profile.images).toBe("supported");
    const provider = createProvider({ provider: "openai", model: "o1", apiKey: "k", baseUrl: server.url.href, profile });

    for await (const _ of provider.stream({
      systemStatic: "Static",
      systemDynamic: "   ",
      temperature: 0.2,
      maxTokens: 2048,
      effort: "standard",
      thinkingBudget: 0,
      tools: [],
      messages: [
        { role: "assistant", content: [{ type: "thinking", text: "foreign", providerScope: "other" }] },
        {
          role: "user",
          content: [
            { type: "tool_result", id: "orphan_call", name: "Browser", content: "Snapshot ok", images: [{ mediaType: "image/png", data: "AAAA" }] },
            { type: "text", text: "Continue" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "paired_call", name: "Read", input: { file_path: "a.txt" } }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", id: "paired_call", name: "Read", content: "file content", images: [{ mediaType: "image/png", data: "BBBB" }] },
            { type: "text", text: "Next" },
          ],
        },
      ],
    })) { /* drain */ }

    expect(seenBody.max_completion_tokens).toBe(2048);
    expect(seenBody.max_tokens).toBeUndefined();
    expect(seenBody.temperature).toBeUndefined();
    // Empty systemDynamic is omitted.
    expect(seenBody.messages[0]).toEqual({ role: "system", content: "Static" });
    // Foreign-thinking-only assistant turn is omitted; orphan tool_result becomes text in user turn (single user message, not role: tool).
    expect(seenBody.messages[1].role).toBe("user");
    expect(seenBody.messages.some((m: any) => m.role === "tool" && m.tool_call_id === "orphan_call")).toBe(false);
    // Paired tool_result keeps role: tool and combines its image + trailing user text into one user message.
    const toolIdx = seenBody.messages.findIndex((m: any) => m.role === "tool" && m.tool_call_id === "paired_call");
    expect(toolIdx).toBeGreaterThan(-1);
    expect(seenBody.messages[toolIdx + 1].role).toBe("user");
    expect(seenBody.messages[toolIdx + 1].content.some((p: any) => p.type === "text" && p.text === "Next")).toBe(true);
    expect(seenBody.messages[toolIdx + 2]).toBeUndefined();
  });

  test("AnthropicProvider clamps thinking budget, filters empty system blocks, pairs tools, and omits non-vision images", async () => {
    let seenBody: any;
    const server = startMockServer((_req, body) => {
      seenBody = body;
      return new Response(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n'
        + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });

    const profile = { ...modelProfile({ protocol: "anthropic", model: "claude-sonnet-4-5" }), images: "unsupported" as const };
    const provider = createProvider({ provider: "anthropic", model: "claude-sonnet-4-5", apiKey: "k", baseUrl: server.url.origin, profile });

    for await (const _ of provider.stream({
      systemStatic: "Static",
      systemDynamic: "",
      maxTokens: 2048,
      temperature: 0.5,
      effort: "high",
      thinkingBudget: 4096,
      tools: [],
      messages: [
        { role: "assistant", content: [{ type: "thinking", text: "foreign", providerScope: "other", signature: "sig" }] },
        { role: "assistant", content: [{ type: "tool_call", id: "dangling", name: "Bash", input: { command: "ls" } }] },
        { role: "user", content: [{ type: "image", mediaType: "image/png", data: "AAAA" }, { type: "text", text: "Check" }] },
      ],
    })) { /* drain */ }

    expect(seenBody.system).toHaveLength(1);
    expect(seenBody.max_tokens).toBe(2048);
    expect(seenBody.thinking).toEqual({ type: "enabled", budget_tokens: 2047 });
    expect(seenBody.temperature).toBe(1);
    // Conversation cannot start with assistant on Anthropic.
    expect(seenBody.messages[0].role).toBe("user");
    // Dangling tool_call is converted to text and image block is omitted for non-vision profile.
    const serialized = JSON.stringify(seenBody.messages);
    expect(serialized).not.toContain('"type":"tool_use"');
    expect(serialized).not.toContain('"type":"image"');
    expect(serialized).toContain("does not support image input");
  });

  test("GeminiProvider omits inline image parts when profile marks images unsupported", async () => {
    let seenBody: any;
    const server = startMockServer((_req, body) => {
      seenBody = body;
      return new Response(
        'data: {"candidates":[{"index":0,"finishReason":"STOP","content":{"parts":[{"text":"ok"}]}}]}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });

    const profile = { ...modelProfile({ protocol: "gemini", model: "gemini-2.5-flash" }), images: "unsupported" as const };
    const provider = createProvider({ provider: "gemini", model: "gemini-2.5-flash", apiKey: "k", baseUrl: server.url.origin, profile });

    for await (const _ of provider.stream({
      systemStatic: "Static",
      systemDynamic: "",
      effort: "standard",
      thinkingBudget: 0,
      tools: [],
      messages: [
        { role: "user", content: [{ type: "image", mediaType: "image/png", data: "AAAA" }, { type: "text", text: "Describe" }] },
      ],
    })) { /* drain */ }

    const serialized = JSON.stringify(seenBody.contents);
    expect(serialized).not.toContain("inlineData");
    expect(serialized).toContain("does not support image input");
  });
});
