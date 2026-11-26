import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  MemoryOAuthStore,
  OAuthManager,
  createPkcePair,
  type OAuthManagerOptions,
} from "../src/oauth";
import { OAuthError } from "../src/errors";

interface TokenRequest {
  body: URLSearchParams;
  authorization: string | null;
}

interface AuthFixture {
  origin: string;
  registrations: Array<Record<string, unknown>>;
  tokenRequests: TokenRequest[];
  authorizationUrl?: URL;
  stop(): void;
}

async function startAuthServer(tokenHandler?: (request: TokenRequest) => Response | Promise<Response>): Promise<AuthFixture> {
  const registrations: Array<Record<string, unknown>> = [];
  const tokenRequests: TokenRequest[] = [];
  const state: { authorizationUrl?: URL } = {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      const origin = url.origin;
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/register" && request.method === "POST") {
        const body = await request.json() as Record<string, unknown>;
        registrations.push(body);
        return json({ client_id: "registered-client", token_endpoint_auth_method: "none" });
      }
      if (url.pathname === "/token" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        const tokenRequest = { body, authorization: request.headers.get("authorization") };
        tokenRequests.push(tokenRequest);
        if (tokenHandler) return tokenHandler(tokenRequest);
        if (body.get("grant_type") === "refresh_token") {
          return json({ access_token: "refreshed-access", token_type: "Bearer", expires_in: 3600 });
        }
        const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
        if (challenge !== state.authorizationUrl?.searchParams.get("code_challenge")) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
        }
        return json({
          access_token: "access-secret",
          refresh_token: "refresh-secret",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "read write",
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const fixture: AuthFixture = {
    origin: server.url.origin,
    registrations,
    tokenRequests,
    get authorizationUrl() { return state.authorizationUrl; },
    set authorizationUrl(value) { state.authorizationUrl = value; },
    stop: () => server.stop(true),
  };
  return fixture;
}

function managerOptions(fixture: AuthFixture, overrides: Partial<OAuthManagerOptions> = {}): OAuthManagerOptions {
  return {
    tokenStore: new MemoryOAuthStore(),
    openBrowser: async (value) => {
      fixture.authorizationUrl = new URL(value);
      const redirect = new URL(fixture.authorizationUrl.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "authorization-code");
      redirect.searchParams.set("state", fixture.authorizationUrl.searchParams.get("state")!);
      await fetch(redirect);
    },
    scopes: ["read", "write"],
    ...overrides,
  };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}

describe("OAuth authorization-code + PKCE", () => {
  test("registers a loopback client, validates PKCE/state, and stores tokens", async () => {
    const fixture = await startAuthServer();
    const store = new MemoryOAuthStore();
    const resource = `${fixture.origin}/mcp`;
    const manager = new OAuthManager(managerOptions(fixture, { tokenStore: store }));
    try {
      const token = await manager.authorize(resource);
      expect(token).toBe("access-secret");
      expect(fixture.authorizationUrl?.searchParams.get("response_type")).toBe("code");
      expect(fixture.authorizationUrl?.searchParams.get("code_challenge_method")).toBe("S256");
      expect(fixture.authorizationUrl?.searchParams.get("scope")).toBe("read write");
      expect(fixture.authorizationUrl?.searchParams.get("resource")).toBe(resource);
      expect(fixture.registrations).toHaveLength(1);
      const redirect = fixture.registrations[0].redirect_uris as string[];
      expect(redirect[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect(fixture.tokenRequests[0].body.get("redirect_uri")).toBe(redirect[0]);
      expect(fixture.tokenRequests[0].body.get("client_id")).toBe("registered-client");
      expect(store.get(resource)?.tokens).toMatchObject({
        accessToken: "access-secret",
        refreshToken: "refresh-secret",
        tokenType: "Bearer",
        scope: "read write",
      });
      expect(await manager.getAccessToken(resource)).toBe("access-secret");
    } finally {
      fixture.stop();
    }
  });

  test("uses the canonical OAuth audience while retaining credentials for the scoped MCP URL", async () => {
    const fixture = await startAuthServer();
    const store = new MemoryOAuthStore();
    const canonical = `${fixture.origin}/mcp`;
    const scoped = `${canonical}?project_ref=fixture&read_only=true`;
    const manager = new OAuthManager(managerOptions(fixture, { tokenStore: store, resourceIdentifier: canonical }));
    try {
      expect(await manager.authorize(scoped)).toBe("access-secret");
      expect(fixture.authorizationUrl?.searchParams.get("resource")).toBe(canonical);
      expect(fixture.tokenRequests[0].body.get("resource")).toBe(canonical);
      expect(store.get(canonical)).toBeUndefined();
      expect(store.get(scoped)?.tokens?.accessToken).toBe("access-secret");
      expect(await manager.refresh(scoped)).toMatchObject({ accessToken: "refreshed-access" });
      expect(fixture.tokenRequests[1].body.get("resource")).toBe(canonical);
    } finally { fixture.stop(); }
  });

  test("rejects a mismatched callback state without exchanging a code", async () => {
    const fixture = await startAuthServer();
    const manager = new OAuthManager(managerOptions(fixture, {
      openBrowser: async (value) => {
        const authorization = new URL(value);
        const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "should-not-be-used");
        redirect.searchParams.set("state", "wrong-state");
        await fetch(redirect);
      },
    }));
    try {
      await expect(manager.authorize(`${fixture.origin}/mcp`)).rejects.toMatchObject({ code: "state_mismatch" });
      expect(fixture.tokenRequests).toHaveLength(0);
    } finally {
      fixture.stop();
    }
  });

  test("refreshes expired tokens once and preserves an unrotated refresh token", async () => {
    const fixture = await startAuthServer();
    const store = new MemoryOAuthStore();
    store.set("http://127.0.0.1/mcp", {
      client: { clientId: "existing-client" },
      authorizationServer: fixture.origin,
      tokens: { accessToken: "expired", refreshToken: "keep-refresh", tokenType: "Bearer", expiresAt: 0 },
    });
    const manager = new OAuthManager(managerOptions(fixture, { tokenStore: store, clock: () => 1000 }));
    try {
      const tokens = await Promise.all([
        manager.getAccessToken("http://127.0.0.1/mcp"),
        manager.getAccessToken("http://127.0.0.1/mcp"),
      ]);
      expect(tokens).toEqual(["refreshed-access", "refreshed-access"]);
      expect(fixture.tokenRequests).toHaveLength(1);
      expect(fixture.tokenRequests[0].body.get("grant_type")).toBe("refresh_token");
      expect(store.get("http://127.0.0.1/mcp")?.tokens?.refreshToken).toBe("keep-refresh");
      expect(store.get("http://127.0.0.1/mcp")?.tokens?.expiresAt).toBe(3_601_000);
    } finally {
      fixture.stop();
    }
  });

  test("clears tokens on invalid_grant and never opens a browser during refresh", async () => {
    const fixture = await startAuthServer(() => new Response(JSON.stringify({ error: "invalid_grant" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }));
    const store = new MemoryOAuthStore();
    store.set("http://127.0.0.1/mcp", {
      client: { clientId: "client" },
      authorizationServer: fixture.origin,
      tokens: { accessToken: "old", refreshToken: "revoked", tokenType: "Bearer", expiresAt: 0 },
    });
    let browserCalls = 0;
    const manager = new OAuthManager(managerOptions(fixture, {
      tokenStore: store,
      openBrowser: () => { browserCalls++; },
    }));
    try {
      expect(await manager.getAccessToken("http://127.0.0.1/mcp")).toBeUndefined();
      expect(browserCalls).toBe(0);
      expect(store.get("http://127.0.0.1/mcp")?.tokens).toBeUndefined();
      expect(store.get("http://127.0.0.1/mcp")?.client?.clientId).toBe("client");
    } finally {
      fixture.stop();
    }
  });

  test("does not include token-response descriptions in errors", async () => {
    const fixture = await startAuthServer(() => new Response(JSON.stringify({
      error: "invalid_grant",
      error_description: "access-secret-must-not-leak",
    }), { status: 400, headers: { "content-type": "application/json" } }));
    const manager = new OAuthManager(managerOptions(fixture));
    try {
      const failure = manager.authorize(`${fixture.origin}/mcp`);
      await expect(failure).rejects.toBeInstanceOf(OAuthError);
      await expect(failure).rejects.not.toThrow("access-secret-must-not-leak");
    } finally {
      fixture.stop();
    }
  });

  test("aborts the loopback wait and closes its listener", async () => {
    const fixture = await startAuthServer();
    const controller = new AbortController();
    let opened!: () => void;
    const browserOpened = new Promise<void>((resolve) => { opened = resolve; });
    const manager = new OAuthManager(managerOptions(fixture, {
      openBrowser: () => { opened(); },
    }));
    try {
      const pending = manager.authorize(`${fixture.origin}/mcp`, controller.signal);
      await browserOpened;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(fixture.tokenRequests).toHaveLength(0);
    } finally {
      fixture.stop();
    }
  });

  test("creates a verifier/challenge pair using SHA-256 S256", async () => {
    const pair = await createPkcePair(() => new Uint8Array(32).fill(7));
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toBe(createHash("sha256").update(pair.verifier).digest("base64url"));
  });
});
