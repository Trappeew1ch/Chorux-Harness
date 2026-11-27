import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectMcpArtifacts } from "../src/artifacts";
import { McpClient } from "../src/client";
import { McpError } from "../src/errors";
import { createMcpRegistry, mcpResultToToolResult } from "../src/registry";
import { inputSchemaToZod, mcpToolToLlmDefinition, namespacedToolName, normalizeInputSchema } from "../src/schema";
import { FakeTransport, completeInitialize } from "./helpers/fake-transport";

describe("MCP schema conversion", () => {
  test("normalizes object roots while preserving nested definitions and references", () => {
    const schema = normalizeInputSchema({
      $defs: { filter: { type: "object", properties: { query: { type: "string" } } } },
      properties: { filter: { $ref: "#/$defs/filter" } },
      required: ["filter"],
      additionalProperties: false,
    });
    expect(schema).toMatchObject({
      type: "object",
      required: ["filter"],
      additionalProperties: false,
      $defs: { filter: { type: "object" } },
    });
    expect(normalizeInputSchema(undefined)).toEqual({ type: "object", properties: {}, additionalProperties: true });
    expect(() => normalizeInputSchema({ type: "array" })).toThrow(McpError);
  });

  test("creates provider-safe deterministic names and lazy definitions", () => {
    const first = namespacedToolName("my server", "search/tool");
    expect(first).toBe(namespacedToolName("my server", "search/tool"));
    expect(first).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(namespacedToolName("s", "x".repeat(100))).toHaveLength(64);
    const tool = {
      name: "search",
      description: "Search things\nMore detail",
      inputSchema: { properties: { q: { type: "string" } } },
    };
    expect(mcpToolToLlmDefinition(tool, "public-name")).toEqual({
      name: "public-name",
      description: "Search things\nMore detail",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    });
  });

  test("converts loaded JSON Schema to a validating Zod schema", () => {
    const schema = inputSchemaToZod({
      type: "object",
      properties: { query: { type: "string", minLength: 2 } },
      required: ["query"],
      additionalProperties: false,
    });
    expect(schema.safeParse({ query: "ok" }).success).toBe(true);
    expect(schema.safeParse({ query: "x" }).success).toBe(false);
  });
});

describe("ToolSearch registry adapter", () => {
  test("lists lazy stubs, loads schemas, and routes namespaced calls", async () => {
    const firstTransport = new FakeTransport();
    const secondTransport = new FakeTransport();
    const firstClient = new McpClient(firstTransport);
    const secondClient = new McpClient(secondTransport);
    await Promise.all([completeInitialize(firstTransport, firstClient), completeInitialize(secondTransport, secondClient)]);
    const registry = createMcpRegistry([
      { name: "alpha", client: firstClient },
      { name: "beta", client: secondClient },
    ]);
    const refreshing = registry.refresh();
    const firstList = await firstTransport.nextRequest("tools/list");
    const secondList = await secondTransport.nextRequest("tools/list");
    firstTransport.respond(firstList.id, { tools: [{ name: "search", description: "Alpha search", inputSchema: { type: "object" } }] });
    secondTransport.respond(secondList.id, { tools: [{ name: "search", description: "Beta search", inputSchema: { type: "object" } }] });
    await refreshing;

    const stubs = registry.stubs();
    expect(stubs.map((stub) => stub.name)).toEqual(["mcp__alpha__search", "mcp__beta__search"]);
    expect(stubs.every((stub) => stub.schema === undefined)).toBe(true);
    expect(registry.load("mcp__beta__search")).toMatchObject({
      server: "beta",
      originalName: "search",
      schema: { type: "object" },
    });
    expect(registry.definition("mcp__alpha__search")?.inputSchema).toEqual({ type: "object", properties: {} });

    const calling = registry.call("mcp__beta__search", { q: "hello" });
    const call = await secondTransport.nextRequest("tools/call");
    expect(call.params).toEqual({ name: "search", arguments: { q: "hello" } });
    secondTransport.respond(call.id, {
      content: [
        { type: "text", text: "found" },
        { type: "resource", resource: { uri: "file:///result", text: "resource body" } },
      ],
      structuredContent: { count: 1 },
    });
    expect(await calling).toEqual({
      content: "found\n\nresource body",
      metadata: { server: "beta", tool: "search", structuredContent: { count: 1 }, contentTypes: ["text", "resource"] },
    });
    expect((await registry.call("missing", {})).isError).toBe(true);
    expect((await registry.call("mcp__alpha__search", [])).isError).toBe(true);
    await registry.close();
  });

  test("flattens MCP content without discarding non-text block information", () => {
    const result = mcpResultToToolResult({
      content: [
        { type: "text", text: "hello" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      isError: true,
    });
    expect(result.content).toContain("hello");
    expect(result.content).toContain("image/png");
    expect(result.isError).toBe(true);
    expect(result.metadata?.contentTypes).toEqual(["text", "image"]);
  });

  test("turns inline media and typed MCP resource URLs into named file attachments", async () => {
    const folder = mkdtempSync(join(tmpdir(), "chorux-mcp-artifacts-"));
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1QAAAAASUVORK5CYII=";
    const response = {
      content: [
        { type: "image", data: base64, mimeType: "image/png" },
        { type: "resource_link", name: "Launch.mp4", uri: "https://media.example.test/download?id=4", mimeType: "video/mp4" },
        { type: "resource_link", name: "Unsafe", uri: "javascript:alert(1)", mimeType: "video/mp4" },
      ],
      structuredContent: { file: { url: "https://media.example.test/picture.png", file_name: "Chart.png" } },
    };
    try {
      const { attachments, previews } = await collectMcpArtifacts(response, folder);
      expect(attachments).toHaveLength(3);
      expect(readFileSync(attachments[0].path).toString("base64")).toBe(base64);
      expect(attachments[1]).toMatchObject({ label: "Launch.mp4", mediaType: "video/mp4" });
      expect(attachments[2]).toMatchObject({ label: "Chart.png", mediaType: "image/png" });
      const message = mcpResultToToolResult(response, "demo", "media", previews).content;
      expect(message).toContain("Launch.mp4");
      expect(message).not.toContain(base64);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
