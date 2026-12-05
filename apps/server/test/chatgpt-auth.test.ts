import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeKeychainRunner, MacKeychainSecretStore, PROVIDER_KEYCHAIN_SERVICE } from "@chorux/security";
import { Storage } from "@chorux/storage";
import { ChatGptAuth } from "../src/chatgpt-auth";
import { ProviderManager } from "../src/providers";

test("ChatGPT sign-in verifies identity, loads account models, rotates the session, and revokes it", async () => {
  const storage = new Storage(":memory:");
  const secrets = new MacKeychainSecretStore({
    service: PROVIDER_KEYCHAIN_SERVICE,
    runner: new FakeKeychainRunner({}, PROVIDER_KEYCHAIN_SERVICE),
  });
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let authorization: URL | undefined;
  let exchanges = 0;
  let refreshes = 0;
  let revoked = false;
  let blockRefresh = false;
  let malformedMetadata = false;
  const clientId = "oaiapp_test";
  const scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  const directory = await mkdtemp(join(tmpdir(), "chorux-chatgpt-"));
  const file = join(directory, "chatgpt-plan-chatgpt.json");
  const auth = new ChatGptAuth(storage, secrets, directory, {
    open: async (url) => { authorization = new URL(url); },
    request: async (url, init) => {
      const params = init?.body as URLSearchParams | undefined;
      if (url.endsWith("/.well-known/openid-configuration")) {
        if (malformedMetadata) return new Response("<html>Temporarily unavailable</html>");
        return Response.json({
          issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/jwks",
          revocation_endpoint: "https://auth.openai.com/revoke",
        });
      }
      if (url.endsWith("/jwks")) return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", use: "sig" }],
      });
      if (url.endsWith("/oauth/token")) {
        expect(params?.get("client_id")).toBe(clientId);
        expect(params?.get("resource")).toBe("https://api.openai.com/v1");
        if (params?.get("grant_type") === "refresh_token") {
          refreshes++;
          expect(params.get("refresh_token")).toBe(blockRefresh ? "refresh-2" : "refresh-1");
          return blockRefresh ? Response.json({ error: "invalid_grant" }, { status: 400 })
            : Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
        }
        exchanges++;
        expect(params?.get("code")).toBe("authorization-code");
        expect(params?.get("redirect_uri")).toBe(authorization?.searchParams.get("redirect_uri")!);
        expect(createHash("sha256").update(params?.get("code_verifier") ?? "").digest("base64url"))
          .toBe(authorization?.searchParams.get("code_challenge")!);
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const jwt = [
          encode({ alg: "RS256", kid: "key-1" }),
          encode({ iss: "https://auth.openai.com", aud: clientId, sub: "test-account",
            nonce: authorization?.searchParams.get("nonce"), exp: Math.floor(Date.now() / 1000) + 60,
            email: "user@example.test", profile: "x".repeat(4_000) }),
        ].join(".");
        return Response.json({
          access_token: "access-1", refresh_token: "refresh-1",
          expires_in: 3600, scope,
          id_token: jwt + "." + sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url"),
        });
      }
      if (url.endsWith("/models")) {
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer access-1");
        return Response.json({ models: [
          { slug: "available", display_name: "Available model", visibility: "list", supported_reasoning_efforts: [{ reasoning_effort: "high" }, "none"] },
          { slug: "private", display_name: "Internal", visibility: "hidden" },
          { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
          { slug: "unknown", display_name: "Unknown", visibility: "list" },
        ] });
      }
      if (url.endsWith("/revoke")) {
        expect(params?.get("token")).toBe("refresh-1");
        expect(params?.get("token_type_hint")).toBe("refresh_token");
        revoked = true;
        return new Response(null);
      }
      throw new Error(`Unexpected test endpoint ${url}`);
    },
  });

  try {
    const manager = new ProviderManager(storage, { CHORUX_PROVIDER: "mock" }, { secretStore: secrets, chatGptAuth: auth });
    async function completeSignIn(expectedStatus = 200) {
      const query = authorization?.searchParams;
      const redirect = new URL(query?.get("redirect_uri") ?? "");
      expect(redirect.hostname).toBe("127.0.0.1");
      expect(redirect.pathname).toBe("/auth/callback");
      redirect.searchParams.set("code", "authorization-code");
      redirect.searchParams.set("state", "wrong-state");
      expect((await fetch(redirect)).status).toBe(400);
      redirect.searchParams.set("state", query?.get("state") ?? "");
      if (query?.get("client_id") === "dynamic_agent_client") redirect.searchParams.set("client_id", clientId);
      expect((await fetch(redirect)).status).toBe(expectedStatus);
      expect((await fetch(redirect)).status).toBe(400);
      for (let i = 0; i < 20 && (await auth.status("chatgpt")).pending; i++) await Bun.sleep(15);
    }

    const legacyId = "chatgpt_legacy";
    const legacyKey = `chatgpt-plan-${legacyId}`;
    await secrets.set(legacyKey, JSON.stringify({
      clientId, subject: "test-account",
      tokens: { access: "legacy-access", refresh: "refresh-1", identity: "legacy-id", expiresAt: Date.now() + 3600_000, scope },
    }));
    expect(await auth.token(legacyId)).toBe("legacy-access");
    expect(await auth.signOut(legacyId)).toBe(true);
    expect(await secrets.get(legacyKey)).toBeNull();
    expect((await new ChatGptAuth(storage, secrets, directory).status(legacyId)).connected).toBe(false);
    revoked = false;
    malformedMetadata = true;

    await writeFile(file, '{"clientId":', { mode: 0o600 });
    expect(await auth.status("chatgpt")).toMatchObject({
      connected: false, error: "The saved ChatGPT session is unreadable. Sign in again to replace it.",
    });
    await manager.startChatGpt("chatgpt");
    expect(authorization?.origin).toBe("https://auth.openai.com");
    expect(authorization?.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(authorization?.searchParams.get("agent_name_hint")).toBe("Chorux");
    const host = authorization?.searchParams.get("ext_agent_host_id");
    expect(host).toMatch(/^urn:uuid:/);
    expect((await auth.status("chatgpt")).pending).toBe(true);
    await completeSignIn(400);
    expect(await auth.status("chatgpt")).toMatchObject({
      connected: false, pending: false, error: "ChatGPT returned invalid JSON for authentication metadata. Try again.",
    });
    malformedMetadata = false;
    await manager.startChatGpt("chatgpt");
    await completeSignIn();
    expect(exchanges).toBe(2);
    expect(await auth.status("chatgpt")).toMatchObject({ connected: true, pending: false, email: "user@example.test" });
    expect((await stat(file)).size).toBeGreaterThan(4_000);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const restarted = new ChatGptAuth(storage, secrets, directory);
    expect(await restarted.token("chatgpt")).toBe("access-1");
    const settings = await manager.refreshChatGpt("chatgpt");
    const connection = settings.providers.find((entry) => entry.id === "chatgpt")!;
    expect(connection.catalog).toEqual([
      { id: "available", label: "Available model", reasoning: ["none", "high"] },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", reasoning: ["low", "medium", "high", "xhigh", "max"] },
      { id: "unknown", label: "Unknown", reasoning: [] },
    ]);
    expect(settings.defaultProviderId).toBe("mock");
    expect(JSON.stringify(settings)).not.toContain("access-1");
    expect(manager.fallbackProvider(connection, "removed").id).toBe("chatgpt");

    const rotated = await Promise.all([auth.token("chatgpt", "access-1"), auth.token("chatgpt", "access-1")]);
    expect(rotated).toEqual(["access-2", "access-2"]);
    expect(refreshes).toBe(1);
    blockRefresh = true;
    await expect(auth.token("chatgpt", "access-2")).rejects.toThrow("Sign in again");
    expect((await auth.status("chatgpt")).connected).toBe(false);

    await manager.startChatGpt("chatgpt");
    expect(authorization?.searchParams.get("client_id")).toBe(clientId);
    expect(authorization?.searchParams.get("ext_agent_host_id")).toBe(host);
    await completeSignIn();
    expect(exchanges).toBe(3);
    expect(await auth.signOut("chatgpt")).toBe(true);
    expect(revoked).toBe(true);
    expect((await auth.status("chatgpt")).connected).toBe(false);
    await expect(auth.token("chatgpt")).rejects.toThrow("Sign in with ChatGPT");
  } finally {
    auth.dispose();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
