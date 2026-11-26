import { describe, expect, test } from "bun:test";
import { createHttpMcpClient } from "../src/client";
import { McpTimeoutError } from "../src/errors";
import { MemoryOAuthStore, OAuthManager } from "../src/oauth";
import type { JsonRpcId, JsonRpcMessage, McpAuthorization } from "../src/types";

function json(message: unknown): Response {
  return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });
}

function rpcResult(id: JsonRpcId | null, result: unknown): Response {
  return json({ jsonrpc: "2.0", id, result });
}

describe("Streamable HTTP transport", () => {
  test("handshakes with session/protocol headers and accepts JSON or chunked SSE", async () => {
    const seen: JsonRpcMessage[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const message = await request.json() as JsonRpcMessage;
        seen.push(message);
        if (!("method" in message)) return new Response(null, { status: 202 });
        if (message.method === "initialize") {
          const response = rpcResult("id" in message ? message.id : null, {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "http-fixture", version: "1" },
          });
          response.headers.set("mcp-session-id", "session-123");
          return response;
        }
        expect(request.headers.get("mcp-protocol-version")).toBe("2025-06-18");
        expect(request.headers.get("mcp-session-id")).toBe("session-123");
        expect(request.headers.get("accept")).toContain("text/event-stream");
        expect(request.headers.get("content-type")).toBe("application/json");
        if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (message.method === "tools/list") {
          return rpcResult("id" in message ? message.id : null, { tools: [{ name: "http-echo", inputSchema: { type: "object" } }] });
        }
        if (message.method === "tools/call") {
          const id = "id" in message ? message.id : 0;
          const encoder = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0",\n'));
              controller.enqueue(encoder.encode(`data: "id":${id},"result":{"content":[{"type":"text","text":"sse-ok"}]}}\n\n`));
              controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        return json({ jsonrpc: "2.0", id: "id" in message ? message.id : null, error: { code: -32601, message: "Unknown" } });
      },
    });
    const client = createHttpMcpClient({ url: `http://127.0.0.1:${server.port}/mcp` });
    try {
      await client.initialize();
      expect((await client.listAllTools())[0].name).toBe("http-echo");
      expect(await client.callTool("http-echo", {})).toMatchObject({ content: [{ text: "sse-ok" }] });
      expect(seen.filter((message) => "method" in message && message.method === "initialize")).toHaveLength(1);
    } finally {
      await client.close();
      server.stop(true);
    }
  });

  test("retries once with an injected OAuth token after HTTP 401", async () => {
    const attempts: Array<string | null> = [];
    let currentToken: string | undefined;
    let invalidated = 0;
    let authorized = 0;
    const oauth: McpAuthorization = {
      async getAccessToken() { return currentToken; },
      async authorize() { authorized++; currentToken = "fresh-access-token"; return currentToken; },
      async invalidate() { invalidated++; },
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const bearer = request.headers.get("authorization");
        attempts.push(bearer);
        if (bearer !== "Bearer fresh-access-token") {
          return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
        }
        const message = await request.json();
        if ("method" in message && message.method === "initialize") {
          return rpcResult("id" in message ? message.id : null, {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "auth-fixture", version: "1" },
          });
        }
        return new Response(null, { status: 202 });
      },
    });
    const client = createHttpMcpClient({ url: `http://127.0.0.1:${server.port}/mcp`, oauth });
    try {
      await client.initialize();
      expect(attempts).toEqual([null, "Bearer fresh-access-token", "Bearer fresh-access-token"]);
      expect(invalidated).toBe(1);
      expect(authorized).toBe(1);
    } finally {
      await client.close();
      server.stop(true);
    }
  });

  test("completes discovery, PKCE, loopback callback, and authenticated initialize", async () => {
    let authorizationUrl: URL | undefined;
    const store = new MemoryOAuthStore();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const origin = url.origin;
        if (url.pathname === "/resource-metadata") {
          return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
        }
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          return json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (url.pathname === "/token") {
          const body = new URLSearchParams(await request.text());
          expect(body.get("grant_type")).toBe("authorization_code");
          expect(body.get("client_id")).toBe("integration-client");
          expect(body.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
          return json({ access_token: "integrated-access", token_type: "Bearer", expires_in: 3600 });
        }
        if (url.pathname === "/mcp") {
          expect(request.headers.get("content-type")).toBe("application/json");
          if (request.headers.get("authorization") !== "Bearer integrated-access") {
            return new Response("unauthorized", {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${origin}/resource-metadata"` },
            });
          }
          const message = await request.json() as JsonRpcMessage;
          if ("method" in message && message.method === "initialize") {
            return rpcResult("id" in message ? message.id : null, {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "integrated-oauth", version: "1" },
            });
          }
          return new Response(null, { status: 202 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const oauth = new OAuthManager({
      tokenStore: store,
      clientId: "integration-client",
      openBrowser: async (value) => {
        authorizationUrl = new URL(value);
        const redirect = new URL(authorizationUrl.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "integration-code");
        redirect.searchParams.set("state", authorizationUrl.searchParams.get("state")!);
        await fetch(redirect);
      },
    });
    const client = createHttpMcpClient({ url: `${server.url.origin}/mcp`, oauth });
    try {
      await client.initialize();
      expect(authorizationUrl?.searchParams.get("code_challenge_method")).toBe("S256");
      expect(store.get(`${server.url.origin}/mcp`)?.tokens?.accessToken).toBe("integrated-access");
    } finally {
      await client.close();
      server.stop(true);
    }
  });

  test("aborts an SSE request at the deadline", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const message = await request.json() as JsonRpcMessage;
        if ("method" in message && message.method === "initialize") {
          return rpcResult("id" in message ? message.id : null, {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "slow-fixture", version: "1" },
          });
        }
        if ("method" in message && message.method === "tools/call") {
          return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(null, { status: 202 });
      },
    });
    const client = createHttpMcpClient({ url: `http://127.0.0.1:${server.port}/mcp` });
    try {
      await client.initialize();
      await expect(client.callTool("slow", {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(McpTimeoutError);
    } finally {
      await client.close();
      server.stop(true);
    }
  }, 10_000);

  test("receives server notifications and answers ping over GET SSE", async () => {
    let notification!: () => void;
    const notified = new Promise<void>((resolve) => { notification = resolve; });
    let pingResponse!: () => void;
    const answered = new Promise<void>((resolve) => { pingResponse = resolve; });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}\n\n'));
              controller.enqueue(encoder.encode('event: message\ndata: {"jsonrpc":"2.0","id":"ping-1","method":"ping"}\n\n'));
              controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        const message = await request.json() as JsonRpcMessage;
        if ("method" in message && message.method === "initialize") {
          return rpcResult("id" in message ? message.id : null, {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "events-fixture", version: "1" },
          });
        }
        if ("id" in message && message.id === "ping-1") pingResponse();
        return new Response(null, { status: 202 });
      },
    });
    const client = createHttpMcpClient({ url: `http://127.0.0.1:${server.port}/mcp`, listen: true }, {
      onNotification: (method) => { if (method === "notifications/message") notification(); },
    });
    try {
      await client.initialize();
      await Promise.all([notified, answered]);
    } finally {
      await client.close();
      server.stop(true);
    }
  });
});
