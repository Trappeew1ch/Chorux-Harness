import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ChoruxEvent } from "@chorux/core";
import { createProvider, modelProfile } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { createToolRegistry } from "@chorux/tools";
import { QueryEngine } from "../src/engine";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("text-only catalog model (glm-5.3) omits screenshot and uploaded images before calling endpoint", async () => {
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json() as any;
      requests.push(body);
      // Fail loudly with HTTP 400 if any image_url ever reaches glm-5.3!
      if (JSON.stringify(body.messages).includes("image_url")) {
        return Response.json({ error: { message: "Model does not support image inputs" } }, { status: 400 });
      }
      if (requests.length === 1) {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_snap", function: { name: "MockSnap", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\n`
          + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Completed without image 400." }, finish_reason: "stop" }] })}\n\n`
        + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  const cwd = mkdtempSync(join(tmpdir(), "chorux-vision-gate-"));
  const pngPath = join(cwd, "shot.png");
  writeFileSync(pngPath, TINY_PNG);

  const registry = createToolRegistry();
  registry.register({
    name: "MockSnap",
    description: "Returns an image attachment",
    schema: z.object({}),
    risk: "read-only",
    concurrency: "parallel",
    async execute() {
      return {
        content: "Captured screenshot",
        attachments: [{ kind: "image", path: pngPath, mediaType: "image/png", label: "shot.png" }],
      };
    },
  });

  const storage = new Storage(":memory:");
  // Simulates opencode-go glm-5.3 profile pointed at mock endpoint
  const catalogProfile = modelProfile({ protocol: "openai", model: "glm-5.3", baseUrl: "https://opencode.ai/zen/go/v1" });
  expect(catalogProfile.images).toBe("unsupported");

  const provider = createProvider({
    provider: "openai",
    model: "glm-5.3",
    apiKey: "test",
    baseUrl: server.url.href,
    profile: catalogProfile,
  });
  const engine = new QueryEngine({ storage, provider, registry });
  cleanups.push(() => {
    engine.dispose();
    storage.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  const session = storage.createSession({ cwd, title: "GLM image test", effort: "standard" });
  const events: ChoruxEvent[] = [];
  engine.onEvent((e) => events.push(e));

  await engine.run(session.id, "Check page", { maxTurns: 4, suppressSuggestions: true });

  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1].messages)).not.toContain("image_url");
  expect(JSON.stringify(requests[1].messages)).toContain("does not support image input");
  expect(events.some((e) => e.type === "error")).toBe(false);
});

test("unknown model recovering from HTTP 400 on image retries without images and remembers setting in KV", async () => {
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json() as any;
      requests.push(body);
      if (JSON.stringify(body.messages).includes("image_url")) {
        return Response.json({ error: { message: "Multimodal image_url is not supported by this model" } }, { status: 400 });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered cleanly." }, finish_reason: "stop" }] })}\n\n`
        + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  const cwd = mkdtempSync(join(tmpdir(), "chorux-vision-fallback-"));
  const pngPath = join(cwd, "upload.png");
  const bmpPath = join(cwd, "icon.bmp");
  writeFileSync(pngPath, TINY_PNG);
  writeFileSync(bmpPath, Buffer.from("BM"));

  const storage = new Storage(":memory:");
  const profile = modelProfile({ protocol: "openai", model: "custom-text-model", baseUrl: server.url.href });
  expect(profile.images).toBe("unknown");

  const provider = createProvider({
    provider: "openai",
    model: "custom-text-model",
    apiKey: "test",
    baseUrl: server.url.href,
    profile,
  });
  const engine = new QueryEngine({ storage, provider });
  cleanups.push(() => {
    engine.dispose();
    storage.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  const session = storage.createSession({ cwd, title: "Fallback test", effort: "standard" });
  const events: ChoruxEvent[] = [];
  engine.onEvent((e) => events.push(e));

  // Turn 1: sends PNG (HTTP 400), recovers on retry without images; ignores invalid BMP extension
  await engine.run(session.id, "Look at uploads", {
    maxTurns: 2,
    suppressSuggestions: true,
    attachments: [
      { id: "att1", kind: "image", name: "upload.png", path: pngPath },
      { id: "att2", kind: "image", name: "icon.bmp", path: bmpPath },
    ],
  });

  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[0].messages)).toContain("image_url");
  expect(JSON.stringify(requests[0].messages)).not.toContain("aW1hZ2UvYm1w");
  expect(JSON.stringify(requests[1].messages)).not.toContain("image_url");
  expect(JSON.stringify(requests[1].messages)).toContain("does not support image input");
  expect(events.some((e) => e.type === "error")).toBe(false);
  expect(storage.getKV(`model-vision-unsupported:${profile.scope}`, false)).toBe(true);

  // Turn 2: skips images proactively on first request without causing another HTTP 400
  await engine.run(session.id, "Continue", { maxTurns: 2, suppressSuggestions: true });
  expect(requests).toHaveLength(3);
  expect(JSON.stringify(requests[2].messages)).not.toContain("image_url");
});

test("text-only glm-5.3 hands off visual inspection to deepseek-v4.1-flash, feeds full analysis back, and caches by image hash", async () => {
  const glmRequests: any[] = [];
  const visionRequests: any[] = [];
  const visionCalls: Array<{ model: string; connection: string; count: number }> = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json() as any;
      if (body.model === "deepseek-v4.1-flash") {
        visionRequests.push(body);
        expect(body.tools ?? []).toHaveLength(0);
        expect(JSON.stringify(body.messages)).toContain("image_url");
        const isShot = JSON.stringify(body.messages).includes("shot.png");
        const analysis = isShot
          ? "Screenshot shows red banner 'Billing Error 502' and disabled button 'Retry Sync' at top-right."
          : "Mockup header displays centered title 'Dashboard v2' in navy #102a43.";
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: analysis }, finish_reason: "stop" }] })}\n\n`
          + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }

      glmRequests.push(body);
      if (JSON.stringify(body.messages).includes("image_url")) {
        return Response.json({ error: { message: "glm-5.3 is text-only" } }, { status: 400 });
      }
      if (glmRequests.length === 1) {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_browser", function: { name: "MockSnap", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })}\n\n`
          + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Fixed Retry Sync after seeing DeepSeek visual report." }, finish_reason: "stop" }] })}\n\n`
        + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  const cwd = mkdtempSync(join(tmpdir(), "chorux-vision-bridge-"));
  const uploadPath = join(cwd, "mockup.png");
  const shotPath = join(cwd, "shot.png");
  writeFileSync(uploadPath, TINY_PNG);
  writeFileSync(shotPath, TINY_PNG_2);

  const registry = createToolRegistry();
  registry.register({
    name: "MockSnap",
    description: "Takes a screenshot",
    schema: z.object({}),
    risk: "read-only",
    concurrency: "parallel",
    async execute() {
      return {
        content: "Browser screenshot captured",
        attachments: [{ kind: "image", path: shotPath, mediaType: "image/png", label: "shot.png" }],
      };
    },
  });

  const storage = new Storage(":memory:");
  const glmProfile = modelProfile({ protocol: "openai", model: "glm-5.3", baseUrl: "https://opencode.ai/zen/go/v1" });
  const deepseekProfile = modelProfile({ protocol: "openai", model: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1" });
  expect(glmProfile.images).toBe("unsupported");
  expect(deepseekProfile.images).toBe("supported");

  const glmProvider = createProvider({ provider: "openai", model: "glm-5.3", apiKey: "test", baseUrl: server.url.href, profile: glmProfile });
  const deepseekProvider = createProvider({ provider: "openai", model: "deepseek-v4.1-flash", apiKey: "test", baseUrl: server.url.href, profile: deepseekProfile });

  const engine = new QueryEngine({
    storage,
    provider: glmProvider,
    registry,
    visionProvidersForSession: () => [{ provider: deepseekProvider, connection: "OpenCode" }],
    onVisionAnalysis: (_session, p, connection, count) => {
      visionCalls.push({ model: p.model, connection, count });
    },
  });
  cleanups.push(() => {
    engine.dispose();
    storage.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  const session = storage.createSession({ cwd, title: "Vision handoff test", effort: "standard" });
  const events: ChoruxEvent[] = [];
  engine.onEvent((e) => events.push(e));

  await engine.run(session.id, "Check this UI mockup and live page", {
    maxTurns: 4,
    suppressSuggestions: true,
    attachments: [{ id: "att_up", kind: "image", name: "mockup.png", path: uploadPath }],
  });

  // Turn 1 uploaded mockup + MockSnap tool screenshot -> 2 DeepSeek visual analyses total
  expect(visionRequests).toHaveLength(2);
  expect(glmRequests).toHaveLength(2);
  expect(JSON.stringify(glmRequests[0].messages)).toContain("Dashboard v2");
  expect(JSON.stringify(glmRequests[0].messages)).not.toContain("image_url");
  expect(JSON.stringify(glmRequests[1].messages)).toContain("Billing Error 502");
  expect(JSON.stringify(glmRequests[1].messages)).toContain("via deepseek-v4.1-flash");
  expect(JSON.stringify(glmRequests[1].messages)).not.toContain("image_url");
  expect(visionCalls.length).toBe(2);
  expect(events.some((e) => e.type === "error")).toBe(false);

  // Subsequent turn reuses KV-cached visual analyses without calling deepseek-v4.1-flash again
  await engine.run(session.id, "Summarize next fix", { maxTurns: 2, suppressSuggestions: true });
  expect(visionRequests).toHaveLength(2);
  expect(glmRequests).toHaveLength(3);
  expect(JSON.stringify(glmRequests[2].messages)).toContain("Billing Error 502");
});

test("unknown model hitting HTTP 400 on images recovers by injecting deepseek-v4.1-flash visual analysis", async () => {
  const customRequests: any[] = [];
  const visionRequests: any[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json() as any;
      if (body.model === "deepseek-v4.1-flash") {
        visionRequests.push(body);
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Dialog reads 'Confirm Delete' with red primary button." }, finish_reason: "stop" }] })}\n\n`
          + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      customRequests.push(body);
      if (JSON.stringify(body.messages).includes("image_url")) {
        return Response.json({ error: { message: "image_url not supported" } }, { status: 400 });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Understood the Confirm Delete dialog." }, finish_reason: "stop" }] })}\n\n`
        + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  const cwd = mkdtempSync(join(tmpdir(), "chorux-vision-retry-bridge-"));
  const pngPath = join(cwd, "modal.png");
  writeFileSync(pngPath, TINY_PNG);

  const storage = new Storage(":memory:");
  const customProfile = modelProfile({ protocol: "openai", model: "custom-model-v1", baseUrl: server.url.href });
  const deepseekProfile = modelProfile({ protocol: "openai", model: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1" });

  const provider = createProvider({ provider: "openai", model: "custom-model-v1", apiKey: "test", baseUrl: server.url.href, profile: customProfile });
  const deepseekProvider = createProvider({ provider: "openai", model: "deepseek-v4.1-flash", apiKey: "test", baseUrl: server.url.href, profile: deepseekProfile });

  const engine = new QueryEngine({
    storage,
    provider,
    visionProvidersForSession: () => [{ provider: deepseekProvider, connection: "OpenCode" }],
  });
  cleanups.push(() => {
    engine.dispose();
    storage.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  const session = storage.createSession({ cwd, title: "Retry with vision bridge", effort: "standard" });
  const events: ChoruxEvent[] = [];
  engine.onEvent((e) => events.push(e));

  await engine.run(session.id, "What is inside this modal?", {
    maxTurns: 2,
    suppressSuggestions: true,
    attachments: [{ id: "att_m", kind: "image", name: "modal.png", path: pngPath }],
  });

  expect(visionRequests).toHaveLength(1);
  expect(customRequests).toHaveLength(2);
  expect(JSON.stringify(customRequests[1].messages)).not.toContain("image_url");
  expect(JSON.stringify(customRequests[1].messages)).toContain("Confirm Delete");
  expect(storage.getKV(`model-vision-unsupported:${customProfile.scope}`, false)).toBe(true);
  expect(events.some((e) => e.type === "error")).toBe(false);
});
