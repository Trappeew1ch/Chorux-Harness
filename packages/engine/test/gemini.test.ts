import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { createProvider, type LlmRequest, type LlmStreamEvent } from "@chorux/llm";
import { QueryEngine } from "../src/engine";

const request: LlmRequest = {
  systemStatic: "Static instructions",
  systemDynamic: "",
  messages: [{ role: "user", content: [{ type: "text", text: "Inspect a project." }] }],
  tools: [{ name: "Read", description: "Read a file", inputSchema: { type: "object" } }],
  effort: "xhigh",
  thinkingBudget: 8192,
  maxTokens: 16384,
};

function sse(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => "data: " + JSON.stringify(chunk) + "\r\n\r\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function parts(items: unknown[], finishReason?: string) {
  return { candidates: [{ index: 0, content: { parts: items }, finishReason }] };
}

const read = (file: string, id?: string) => ({ functionCall: { name: "Read", args: { file_path: file }, ...(id ? { id } : {}) } });

test("native Gemini keeps ordered signed parts across parallel, sequential, and resumed tool calls", async () => {
  type Capture = {
    contents: Array<{ role: string; parts: unknown[] }>;
    generationConfig: { thinkingConfig: unknown };
    tools: unknown[];
  };
  const captures: Array<{ body: Capture; key: string | null; path: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      captures.push({ body: await req.json() as Capture, key: req.headers.get("x-goog-api-key"), path: new URL(req.url).pathname });
      switch (captures.length) {
        case 1: return sse(
          parts([{ text: "Reading. " }]),
          parts([{ text: "Working", thought: true, thoughtSignature: "summary-signature" }]),
          parts([{ ...read("a.txt", "wire-0"), thoughtSignature: "parallel-signature" }, read("b.txt")], "STOP"),
          { usageMetadata: { promptTokenCount: 150, cachedContentTokenCount: 100, candidatesTokenCount: 11, thoughtsTokenCount: 27 } },
        );
        case 2: return sse(parts([{ ...read("c.txt", "wire-0"), thoughtSignature: "sequential-signature" }], "STOP"));
        default: return sse(parts([{ text: "The project has three files.", thoughtSignature: "text-signature" }], "STOP"));
      }
    },
  });
  const directory = mkdtempSync(join(tmpdir(), "chorux-gemini-fixture-"));
  const database = join(directory, "history.sqlite");
  let storage = new Storage(database);
  const config = { provider: "gemini" as const, apiKey: "fixture-key", model: "gemini-4-hydrogen", baseUrl: server.url.href };
  let engine = new QueryEngine({ storage, provider: createProvider(config) });
  try {
    for (const file of ["a", "b", "c"]) writeFileSync(join(directory, file + ".txt"), "example " + file);
    const session = storage.createSession({ cwd: directory, title: "Gemini round trip", effort: "xhigh" });
    await engine.run(session.id, "Inspect these files");
    expect(captures).toHaveLength(3);
    expect(captures[0]).toMatchObject({
      key: "fixture-key", path: "/models/gemini-4-hydrogen:streamGenerateContent",
      body: { generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH", includeThoughts: true } } },
    });
    const first = [{ text: "Reading. " }, { text: "Working", thought: true, thoughtSignature: "summary-signature" },
      { ...read("a.txt", "wire-0"), thoughtSignature: "parallel-signature" }, read("b.txt")];
    const second = [{ ...read("c.txt", "wire-0"), thoughtSignature: "sequential-signature" }];
    const modelParts = (capture: (typeof captures)[number]) =>
      capture.body.contents.filter((entry) => entry.role === "model").map((entry) => entry.parts);
    expect(modelParts(captures[1])).toEqual([first]);
    expect(modelParts(captures[2])).toEqual([first, second]);
    const responses = captures[1].body.contents.at(-1)?.parts as Array<{ functionResponse: { name: string; id?: string; response: { output: string } } }>;
    expect(responses.map(({ functionResponse: response }) => [response.id, response.name, response.response.output.includes("example")]))
      .toEqual([["wire-0", "Read", true], [undefined, "Read", true]]);
    const calls = storage.listMessages(session.id).flatMap((message) => message.parts.filter((part) => part.type === "tool_call"));
    expect(new Set(calls.map((call) => call.id)).size).toBe(3);

    engine.dispose();
    storage.close();
    storage = new Storage(database);
    engine = new QueryEngine({ storage, provider: createProvider(config) });
    await engine.run(session.id, "How many files did you inspect?");
    expect(captures).toHaveLength(4);
    expect(modelParts(captures[3])).toEqual([first, second, [{ text: "The project has three files.", thoughtSignature: "text-signature" }]]);

    engine.dispose();
    engine = new QueryEngine({ storage, provider: createProvider({ ...config, apiKey: "new-account" }) });
    await engine.run(session.id, "Summarize the read results.");
    expect(captures).toHaveLength(5);
    const rotated = JSON.stringify(captures[4].body);
    expect(rotated).not.toContain("thoughtSignature");
    expect(rotated).not.toContain('"functionCall"');
    expect(rotated).not.toContain('"functionResponse"');
    expect(rotated).toContain("example a");
  } finally {
    engine.dispose();
    storage.close();
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);

test("missing signatures, truncated tool calls, and unsupported Gemini output cannot dispatch tools", async () => {
  const responses = [
    sse(parts([read("a.txt")], "STOP")),
    sse(parts([{ ...read("a.txt"), thoughtSignature: "present" }], "MAX_TOKENS"),
      { usageMetadata: { promptTokenCount: 150, cachedContentTokenCount: 100, candidatesTokenCount: 11, thoughtsTokenCount: 27 } }),
    sse(parts([{ ...read("a.txt"), thoughtSignature: "present" }], "SAFETY")),
    sse(parts([{ functionCall: { name: "Read", partialArgs: [] }, thoughtSignature: "present" }], "STOP")),
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => responses.shift()! });
  try {
    const provider = createProvider({ provider: "gemini", model: "gemini-3.1-pro-preview", apiKey: "fixture-key", baseUrl: server.url.href });
    for (const code of ["invalid_response", "partial_response", "rejected", "invalid_response"]) {
      const events: LlmStreamEvent[] = [];
      const collect = async () => { for await (const event of provider.stream(request)) events.push(event); };
      await expect(collect()).rejects.toMatchObject({ code });
      expect(events.some((event) => event.type === "tool_call" || event.type === "native_parts")).toBe(false);
      if (code === "partial_response") expect(events.find((event) => event.type === "usage"))
        .toEqual({ type: "usage", inputTokens: 150, cachedTokens: 100, contextTokens: 150, outputTokens: 38 });
    }
  } finally { server.stop(true); }
});
