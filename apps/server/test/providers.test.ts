import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { ProviderManager, FallbackProvider } from "../src/providers";
import { redact } from "@chorux/core";
import { FakeKeychainRunner, MacKeychainSecretStore, PROVIDER_KEYCHAIN_SERVICE, providerKeyAccount } from "@chorux/security";
import { ProviderFailure, type LlmRequest, type LlmProvider, type LlmStreamEvent } from "@chorux/llm";

let dir = "";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function tmp() {
  dir = mkdtempSync(join(tmpdir(), "chorux-providers-"));
  return dir;
}

function keychain() {
  return new MacKeychainSecretStore({ service: PROVIDER_KEYCHAIN_SERVICE, runner: new FakeKeychainRunner({}, PROVIDER_KEYCHAIN_SERVICE) });
}

describe("provider settings", () => {
  test("environment keys create a usable default and the key is redacted", () => {
    tmp();
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, { OPENROUTER_API_KEY: "sk-or-secret-123456" });
    const pub = manager.public();
    expect(pub.providers.length).toBe(1);
    expect(pub.providers[0].presetId).toBe("openrouter");
    expect(pub.providers[0].hasKey).toBe(true);
    expect(JSON.stringify(pub)).not.toContain("sk-or-secret");
    expect(manager.current().id).toBe("openai");
  });

  test("save, persist and clear keys without exposing them", async () => {
    tmp();
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const store = keychain();
    const manager = new ProviderManager(storage, {}, { secretStore: store });
    expect(manager.public().providers[0].presetId).toBe("mock");
    const saved = await manager.save({
      providers: [{
        presetId: "opencode", label: "OpenCode", baseUrl: "https://opencode.ai/zen/v1",
        apiKey: "sk-opencode-secret", model: "deepseek-v4.1-flash", enabled: true, apiMode: "responses",
      }],
      defaultProviderId: undefined,
      defaultEffort: "high",
      maxConcurrent: 24,
    });
    expect(saved.providers[0].presetId).toBe("opencode");
    expect(saved.providers[0].hasKey).toBe(true);
    expect(saved.providers[0].apiMode).toBe("responses");
    expect(saved.defaultEffort).toBe("high");
    expect(saved.maxConcurrent).toBe(24);
    expect(JSON.stringify(saved)).not.toContain("sk-opencode-secret");

    const reopened = new ProviderManager(storage, {}, { secretStore: store });
    await reopened.initialize();
    expect(reopened.public().providers[0].presetId).toBe("opencode");
    expect(reopened.public().providers[0].hasKey).toBe(true);
    expect(reopened.get().providers[0].apiKey).toBeUndefined();
    expect(reopened.public().defaultEffort).toBe("high");

    const cleared = await reopened.save({
      providers: reopened.get().providers.map((p) => ({ ...p, clearKey: true })),
    });
    expect(cleared.providers[0].hasKey).toBe(false);
  });

  test("imports OpenCode auth and maps known presets", async () => {
    tmp();
    const authPath = join(dir, "auth.json");
    writeFileSync(authPath, JSON.stringify({
      openrouter: { type: "api", key: "sk-or-test" },
      google: { type: "api", key: "goog-test" },
      aihubm: { type: "api", key: "custom-test" },
      oauthonly: { type: "oauth", access: "x" },
    }));
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { authPath, secretStore: keychain() });
    const result = await manager.importOpenCode();
    expect(result.imported.length).toBe(3);
    expect(result.skipped).toContain("oauthonly");
    const presets = manager.public().providers.map((p) => p.presetId);
    expect(presets).toContain("openrouter");
    expect(presets).toContain("google");
    expect(presets).toContain("custom");
    expect(JSON.stringify(manager.public())).not.toContain("custom-test");
  });

  test("falls back before output and reports degradation", async () => {
    const bad: LlmProvider = {
      id: "bad", model: "bad-model", supportsVision: false,
      async *stream(): AsyncGenerator<LlmStreamEvent> { throw new ProviderFailure("unavailable", "primary unavailable"); },
    };
    const good: LlmProvider = {
      id: "good", model: "good-model", supportsVision: false,
      async *stream(): AsyncGenerator<LlmStreamEvent> { yield { type: "progress" }; yield { type: "text_delta", text: "ok" }; yield { type: "done", stopReason: "stop" }; },
    };
    const degraded: Array<{ from: string; to: string; message: string }> = [];
    const fallback = new FallbackProvider([{ provider: bad, label: "Primary" }, { provider: good, label: "Secondary" }]);
    const events: LlmStreamEvent[] = [];
    for await (const event of fallback.stream({
      systemStatic: "", systemDynamic: "", messages: [], tools: [], effort: "high", thinkingBudget: 0,
      onDegraded: (info) => { degraded.push(info); },
    })) events.push(event);
    expect(events.some((event) => event.type === "text_delta" && event.text === "ok")).toBe(true);
    expect(degraded).toEqual([{ from: "Primary", to: "Secondary", message: "primary unavailable" }]);
  });

  test("does not forward authorization failures or activity already streamed", async () => {
    let backups = 0;
    const good: LlmProvider = {
      id: "good", model: "fixture", supportsVision: false,
      async *stream() { backups++; yield { type: "done", stopReason: "stop" }; },
    };
    const request: LlmRequest = { systemStatic: "", systemDynamic: "", messages: [], tools: [], effort: "high", thinkingBudget: 0 };
    for (const code of ["authorization", "unavailable"] as const) {
      const bad: LlmProvider = {
        id: "bad", model: "fixture", supportsVision: false,
        async *stream() {
          if (code === "unavailable") yield { type: "text_delta", text: "Partial output" };
          throw new ProviderFailure(code, "primary stopped");
        },
      };
      const provider = new FallbackProvider([{ provider: bad, label: "Primary" }, { provider: good, label: "Backup" }]);
      const consume = async () => { for await (const _event of provider.stream(request)) {} };
      await expect(consume()).rejects.toThrow("primary stopped");
    }
    expect(backups).toBe(0);
  });

  test("invalidates a fallback grant when the destination wire scope changes", async () => {
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { secretStore: keychain() });
    await manager.save({ providers: [
      { id: "primary", presetId: "custom", baseUrl: "https://primary.test/v1", model: "p", enabled: true, apiKey: "fixture" },
      { id: "backup", presetId: "custom", baseUrl: "https://backup.test/v1", model: "q", enabled: true, apiKey: "fixture" },
    ] });
    const grant = () => manager.save({ providers: [{ id: "primary", fallbackProviderIds: ["backup"] }, { id: "backup" }] });
    await grant();
    expect(manager.public().providers[0].fallbackProviderIds).toEqual(["backup"]);
    await manager.save({ providers: [{ id: "primary" }, { id: "backup", baseUrl: "https://different.test/v1" }] });
    expect(manager.public().providers[0].fallbackProviderIds).toEqual([]);
    await grant();
    expect(manager.public().providers[0].fallbackProviderIds).toEqual(["backup"]);
  });

  test("attests tool round-trip on the exact model and uses a fresh tool result", async () => {
    let requests = 0;
    const marker = "chorux-tool-round-trip";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: Array<{ role: string; content: string }> };
        const first = ++requests === 1;
        const proof = body.messages.find((message) => message.role === "tool")?.content;
        if (!first && (!proof?.startsWith("proof_") || body.messages.some((message) =>
          message.role !== "tool" && message.content?.includes(proof)))) {
          return new Response("Missing distinct proof", { status: 400 });
        }
        const chunk = first ? { tool_calls: [{ index: 0, id: "confirm", type: "function", function: {
          name: "Confirm", arguments: JSON.stringify({ marker }),
        } }] } : { content: proof };
        return new Response("data: " + JSON.stringify({
          choices: [{ index: 0, delta: chunk, finish_reason: first ? "tool_calls" : "stop" }],
        }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanups.push(() => server.stop(true));
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { secretStore: keychain() });
    await manager.save({ providers: [{ id: "fixture", presetId: "custom",
      baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test-model", apiKey: "fixture", enabled: true }] });
    expect(manager.public().providers[0].profile?.tools).toBe("unknown");
    const attested = await manager.probeModel({ id: "fixture" });
    expect(requests).toBe(2);
    expect(attested.tools).toBe("supported");
    expect(attested.verifiedAt).toBeGreaterThan(0);
    await manager.save({ providers: [{ id: "fixture", model: "other-model" }] });
    expect(manager.public().providers[0].profile?.verifiedAt).toBeUndefined();
  });

  test("loads the native Gemini generation catalog and retains its selected protocol", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/v1beta/models") return new Response("missing", { status: 404 });
        if (req.headers.get("x-goog-api-key") !== "native-key" || req.headers.has("authorization")) {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ models: [
          { name: "models/gemini-4-hydrogen", supportedGenerationMethods: ["generateContent", "countTokens"] },
          { name: "models/gemini-embedding", supportedGenerationMethods: ["embedContent"] },
        ] });
      },
    });
    cleanups.push(() => server.stop(true));
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { secretStore: keychain() });
    const connection = { id: "native", presetId: "google-native", baseUrl: new URL("/v1beta", server.url).href,
      model: "gemini-4-hydrogen", apiKey: "native-key", enabled: true };
    const saved = await manager.save({ providers: [connection] });
    expect(manager.current().id).toBe("gemini");
    expect(saved.providers[0]).toMatchObject({ protocol: "gemini", hasKey: true, profile: {
      mode: "generate_content", reasoning: ["low", "medium", "high", "xhigh"],
    } });
    expect(JSON.stringify(saved)).not.toContain("native-key");
    expect(await manager.listModels({ id: connection.id })).toEqual(["gemini-4-hydrogen"]);
  });

  test("tests an OpenAI-compatible endpoint and lists models", async () => {
    tmp();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/v1/models") return new Response("nope", { status: 404 });
        if (req.headers.get("authorization") !== "Bearer test-key") return new Response("unauthorized", { status: 401 });
        return Response.json({ data: [{ id: "model-b" }, { id: "model-a" }] });
      },
    });
    cleanups.push(() => server.stop(true));
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {});
    const result = await manager.testProvider({
      presetId: "custom", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "test-key", model: "model-a", enabled: true,
    });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["model-b", "model-a"]);
    const bad = await manager.testProvider({
      presetId: "custom", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: "wrong", model: "model-a",
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("401");
  });

  test("visionCandidates prioritizes deepseek-v4.1-flash on the active connection and respects project allowlists", async () => {
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { secretStore: keychain() });
    await manager.save({
      defaultProviderId: "opencode_go",
      providers: [
        {
          id: "opencode_go",
          presetId: "opencode",
          label: "OpenCode",
          protocol: "openai",
          baseUrl: "https://opencode.ai/zen/go/v1",
          apiKey: "oc-key",
          model: "glm-5.3",
          models: ["glm-5.3", "glm-5.3-flash", "deepseek-v4.1-flash"],
          enabled: true,
        },
        {
          id: "google_conn",
          presetId: "google",
          label: "Google Gemini",
          protocol: "openai",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          apiKey: "g-key",
          model: "gemini-2.5-flash",
          models: ["gemini-2.5-flash", "gemini-2.5-pro"],
          enabled: true,
        },
      ],
    });

    const oc = manager.get().providers.find((p) => p.id === "opencode_go")!;
    const glmScope = manager.profile(oc).scope;
    const candidates = manager.visionCandidates({
      sessionSettings: oc,
      excludeScope: glmScope,
    });

    expect(candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates[0].provider.model).toBe("deepseek-v4.1-flash");
    expect(candidates[0].settings.id).toBe("opencode_go");
    expect(candidates.some((c) => c.provider.model === "glm-5.3")).toBe(false);

    const restricted = manager.visionCandidates({
      sessionSettings: oc,
      allowedConnections: ["google_conn"],
      excludeScope: glmScope,
    });
    expect(restricted.every((c) => c.settings.id === "google_conn")).toBe(true);
    expect(restricted[0].provider.model).toBe("gemini-2.5-flash");
  });

  test("removing a provider deletes its Keychain secret and active secrets stay redacted", async () => {
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const store = keychain();
    const manager = new ProviderManager(storage, {}, { secretStore: store });
    await manager.save({
      defaultProviderId: "prov_keep",
      providers: [
        {
          id: "prov_keep",
          presetId: "opencode",
          label: "Keep",
          protocol: "openai",
          baseUrl: "https://opencode.ai/zen/v1",
          apiKey: "secret_keep_key_123456",
          model: "deepseek-v4.1-flash",
          enabled: true,
        },
        {
          id: "prov_drop",
          presetId: "openai",
          label: "Drop",
          protocol: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "secret_drop_key_654321",
          model: "gpt-4o",
          enabled: true,
        },
      ],
    });
    expect(await store.exists(providerKeyAccount("prov_keep"))).toBe(true);
    expect(await store.exists(providerKeyAccount("prov_drop"))).toBe(true);
    expect(redact("header Authorization=secret_keep_key_123456")).not.toContain("secret_keep_key_123456");

    await manager.save({
      defaultProviderId: "prov_keep",
      providers: [manager.get().providers.find((p) => p.id === "prov_keep")!],
    });
    expect(await store.exists(providerKeyAccount("prov_keep"))).toBe(true);
    expect(await store.exists(providerKeyAccount("prov_drop"))).toBe(false);
  });

  test("refreshProviderModels persists refreshed model lists on saved providers", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/v1/models") {
          return Response.json({ data: [{ id: "model-alpha" }, { id: "model-beta" }] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanups.push(() => server.stop());
    const storage = new Storage(":memory:");
    cleanups.push(() => storage.close());
    const manager = new ProviderManager(storage, {}, { secretStore: keychain() });
    await manager.save({
      defaultProviderId: "prov_refresh",
      providers: [
        {
          id: "prov_refresh",
          presetId: "custom",
          label: "Custom Live",
          protocol: "openai",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          apiKey: "sk-test-123456",
          model: "stale-model",
          models: ["stale-model"],
          enabled: true,
        },
      ],
    });
    const refreshed = await manager.refreshProviderModels("prov_refresh");
    expect(refreshed).toEqual(["model-alpha", "model-beta"]);
    expect(manager.get().providers.find((p) => p.id === "prov_refresh")?.models).toEqual(["model-alpha", "model-beta"]);
  });
});

test("bot economy and fallback require a verified free model on this exact OpenCode connection", async () => {
  const db = new Storage(":memory:");
  cleanups.push(() => db.close());
  const manager = new ProviderManager(db, {}, {secretStore:keychain()});
  const free = "subq-savant-1.4-free", model = "deepseek-v4.1-flash";
  await manager.save({ providers: [{id:"go", presetId:"opencode-go", label:"Go", protocol:"openai",
    baseUrl:"https://opencode.ai/zen/go/v1", model, models:[model,free], enabled:true, apiKey:"fixture"}] });
  const settings = manager.get().providers.find(p => p.id === "go")!;
  const failed = new Set<string>();
  expect(manager.botProvider(settings, model, true, failed).model).toBe(model);
  const scope = manager.profile({...settings, model: free}).scope;
  db.setKV("model-probe:" + scope, {toolRoundTripAt:Date.now()});
  expect(manager.botProvider(settings, model, true, failed).model).toBe(free);
  expect(manager.botProvider({...settings,baseUrl:"https://opencode.ai.example.com/v1"},model,true,failed).model).toBe(model);
  expect(manager.botProvider(settings, "muse-ember-1.1-free", false, failed).model).toBe(free);
  const request: LlmRequest = { systemStatic:"", systemDynamic:"", messages:[], tools:[{name:"Read",description:"r",inputSchema:{type:"object"}}], effort:"standard", thinkingBudget:0 };
  const attempts:string[] = [];
  manager.buildProvider = p => ({ id:p.id,model:p.model,profile:manager.profile(p),supportsVision:true,
    async *stream() {
      attempts.push(p.model);
      if (p.model !== free) throw new ProviderFailure("rate_limit","limited",429);
      yield {type:"done",stopReason:"stop"};
    } });
  for (let i=0;i<2;i++) for await (const _ of manager.botProvider(settings,model,false,failed).stream(request)) {}
  expect(attempts).toEqual([model,free,free]);
  expect(manager.botProvider(settings,model,false,new Set()).model).toBe(model);
});
