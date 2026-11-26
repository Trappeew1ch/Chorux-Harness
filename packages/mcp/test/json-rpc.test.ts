import { describe, expect, test } from "bun:test";
import { JsonRpcClient } from "../src/json-rpc";
import { McpConnectionError, McpTimeoutError } from "../src/errors";
import { FakeTransport } from "./helpers/fake-transport";

describe("JsonRpcClient", () => {
  test("correlates out-of-order responses and ignores unknown ids", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport, { timeoutMs: 1000 });
    const first = rpc.request("first");
    const second = rpc.request("second");
    const [a, b] = await Promise.all([transport.nextRequest("first"), transport.nextRequest("second")]);

    transport.push({ jsonrpc: "2.0", id: 999, result: "late" });
    transport.respond(b.id, { value: 2 });
    transport.respond(a.id, { value: 1 });
    expect(await first).toEqual({ value: 1 });
    expect(await second).toEqual({ value: 2 });
    await rpc.close();
  });

  test("preserves JSON-RPC error codes and data", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport);
    const pending = rpc.request("fail");
    const request = await transport.nextRequest("fail");
    transport.respondError(request.id, -32042, "server failure", { retry: false });
    await expect(pending).rejects.toMatchObject({ name: "McpError", code: -32042, message: "server failure", data: { retry: false } });
    await rpc.close();
  });

  test("times out and sends a cancellation notification", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport, { timeoutMs: 15 });
    const pending = rpc.request("slow");
    const request = await transport.nextRequest("slow");
    await expect(pending).rejects.toBeInstanceOf(McpTimeoutError);
    const cancelled = await transport.nextMessage((message) => "method" in message && message.method === "notifications/cancelled");
    expect(cancelled).toMatchObject({ params: { requestId: request.id, reason: "timeout" } });
    await rpc.close();
  });

  test("caller cancellation rejects promptly and reports the request id", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport);
    const controller = new AbortController();
    const pending = rpc.request("slow", undefined, { signal: controller.signal });
    const request = await transport.nextRequest("slow");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const cancelled = await transport.nextMessage((message) => "method" in message && message.method === "notifications/cancelled");
    expect(cancelled).toMatchObject({ params: { requestId: request.id, reason: "cancelled" } });
    await rpc.close();
  });

  test("answers ping and delegates other server requests", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport, {
      onServerRequest: (method) => method === "roots/list" ? { roots: [] } : undefined,
    });
    const pending = rpc.request("work");
    const request = await transport.nextRequest("work");
    transport.push({ jsonrpc: "2.0", id: "server-1", method: "ping" });
    const pingResponse = await transport.nextMessage((message) => "id" in message && message.id === "server-1");
    expect(pingResponse).toMatchObject({ result: {} });

    transport.push({ jsonrpc: "2.0", id: "server-2", method: "roots/list" });
    const rootsResponse = await transport.nextMessage((message) => "id" in message && message.id === "server-2");
    expect(rootsResponse).toMatchObject({ result: { roots: [] } });
    transport.respond(request.id, "done");
    expect(await pending).toBe("done");
    await rpc.close();
  });

  test("rejects unsupported server methods and pending calls on close", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport);
    const pending = rpc.request("work");
    const request = await transport.nextRequest("work");
    transport.push({ jsonrpc: "2.0", id: "s", method: "sampling/createMessage" });
    const response = await transport.nextMessage((message) => "id" in message && message.id === "s");
    expect(response).toMatchObject({ error: { code: -32601 } });

    const closing = rpc.close();
    await expect(pending).rejects.toBeInstanceOf(McpConnectionError);
    await closing;
    await expect(rpc.request("after-close")).rejects.toThrow("closed");
  });

  test("server cancellation settles an in-flight request", async () => {
    const transport = new FakeTransport();
    const rpc = new JsonRpcClient(transport);
    const pending = rpc.request("work");
    const request = await transport.nextRequest("work");
    transport.push({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request.id } });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await rpc.close();
  });
});
