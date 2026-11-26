import { describe, expect, test } from "bun:test";
import { McpClient } from "../src/client";
import { McpError } from "../src/errors";
import { FakeTransport, completeInitialize, initializeResult } from "./helpers/fake-transport";

describe("McpClient", () => {
  test("performs one handshake and paginates tools/list", async () => {
    const transport = new FakeTransport();
    const client = new McpClient(transport, { clientInfo: { name: "test", version: "1" } });
    const first = client.initialize();
    const second = client.initialize();
    const initialize = await transport.nextRequest("initialize");
    expect(initialize).toMatchObject({
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    });
    transport.respond(initialize.id, initializeResult());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(transport.requests("initialize")).toHaveLength(1);
    expect(transport.notifications("notifications/initialized")).toHaveLength(1);

    const listing = client.listAllTools();
    const pageOne = await transport.nextRequest("tools/list");
    expect(pageOne.params).toEqual({});
    transport.respond(pageOne.id, {
      tools: [{ name: "one", inputSchema: { properties: { q: { type: "string" } } } }],
      nextCursor: "next",
    });
    const pageTwo = await transport.nextMessage((message) =>
      "method" in message && message.method === "tools/list" && "id" in message && message.id !== pageOne.id) as
      Extract<typeof pageOne, { params?: unknown }>;
    expect(pageTwo.params).toEqual({ cursor: "next" });
    transport.respond(pageTwo.id, { tools: [{ name: "two", description: "Second", inputSchema: { type: "object" } }] });
    expect((await listing).map((tool) => tool.name)).toEqual(["one", "two"]);
    expect(client.protocolVersion).toBe("2025-06-18");
    await client.close();
  });

  test("calls tools with arguments and preserves structured results", async () => {
    const transport = new FakeTransport();
    const client = new McpClient(transport);
    await completeInitialize(transport, client);
    const pending = client.callTool("echo", { value: "hello" });
    const request = await transport.nextRequest("tools/call");
    expect(request.params).toEqual({ name: "echo", arguments: { value: "hello" } });
    transport.respond(request.id, {
      content: [{ type: "text", text: "hello" }],
      structuredContent: { value: "hello" },
      isError: false,
    });
    expect(await pending).toMatchObject({ content: [{ text: "hello" }], structuredContent: { value: "hello" } });
    await client.close();
  });

  test("rejects repeated pagination cursors", async () => {
    const transport = new FakeTransport();
    const client = new McpClient(transport);
    await completeInitialize(transport, client);
    const pending = client.listAllTools();
    const first = await transport.nextRequest("tools/list");
    transport.respond(first.id, { tools: [], nextCursor: "loop" });
    const second = await transport.nextMessage((message) =>
      "method" in message && message.method === "tools/list" && "id" in message && message.id !== first.id) as
      Extract<typeof first, { params?: unknown }>;
    transport.respond(second.id, { tools: [], nextCursor: "loop" });
    await expect(pending).rejects.toBeInstanceOf(McpError);
    await client.close();
  });

  test("refuses unsupported protocol versions and closes the transport", async () => {
    const transport = new FakeTransport();
    const client = new McpClient(transport);
    const pending = client.initialize();
    const request = await transport.nextRequest("initialize");
    transport.respond(request.id, initializeResult("1999-01-01"));
    await expect(pending).rejects.toThrow("Unsupported MCP protocol");
    await client.close();
    await expect(client.ping()).rejects.toThrow("closed");
  });

  test("requires advertised tools capability", async () => {
    const transport = new FakeTransport();
    const client = new McpClient(transport);
    const pending = client.initialize();
    const request = await transport.nextRequest("initialize");
    transport.respond(request.id, { ...initializeResult(), capabilities: {} });
    await pending;
    await expect(client.listTools()).rejects.toMatchObject({ code: -32601 });
    await client.close();
  });
});
