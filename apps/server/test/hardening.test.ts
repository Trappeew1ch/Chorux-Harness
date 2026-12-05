import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  isProcessGroupAlive,
  killProcessGroup,
  redact,
  redactUrl,
  redactUserPaths,
  registerProcessGroupCleanup,
  registerSecretValue,
  sliceSafeUtf16,
} from "@chorux/core";
import { Storage } from "@chorux/storage";
import { BackgroundProcesses, FileStateTracker, PermissionGate, PersistentShell, createToolRegistry, type ToolContext } from "@chorux/tools";
import { McpManager } from "../src/mcp";
import { appendStallRecord, mainStallStacksPath } from "../src/stall-monitor";
import { analyzeWavPcm16, isLikelyWhisperHallucination, isWavSilent } from "../src/voice";

function buildPcm16Wav(sampleRate: number, samples: Int16Array): Buffer {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, 4, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "ascii");
  buf.write("fmt ", 12, 4, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, 4, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buf;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("core redaction, UTF-16 safety, and process groups", () => {
  test("redacts tokens, registered secrets, URL credentials, user paths, and preserves UTF-16 surrogates", () => {
    registerSecretValue("my_custom_long_secret_987654");
    const masked = redact("Authorization: Bearer abcdef123456 token=my_custom_long_secret_987654");
    expect(masked).not.toContain("abcdef123456");
    expect(masked).not.toContain("my_custom_long_secret_987654");

    const cleanUrl = redactUrl("https://alice:topsecretpass@example.com/hook?token=secret999&page=2#access_token=xyz");
    expect(cleanUrl).not.toContain("topsecretpass");
    expect(cleanUrl).not.toContain("secret999");
    expect(cleanUrl).toContain("page=2");

    expect(redactUserPaths("/Users/tester/secret/file.ts", "/Users/tester")).toBe("~/secret/file.ts");

    const emojiText = "hi 🚀🔥";
    const cut = sliceSafeUtf16(emojiText, 4); // would split surrogate pair at index 4 without guard
    expect(Buffer.from(cut, "utf8").toString("utf8")).toBe(cut);
    expect(cut.length).toBeLessThanOrEqual(4);
  });

  test.skipIf(process.platform === "win32")("kills detached child process group completely", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const pid = child.pid!;
    const unregister = registerProcessGroupCleanup(pid);
    expect(isProcessGroupAlive(pid)).toBe(true);
    killProcessGroup(pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 150));
    expect(isProcessGroupAlive(pid)).toBe(false);
    unregister();
  });
});

describe("voice PCM VAD & Whisper hallucination suppression", () => {
  test("detects silent 16kHz PCM WAV and filters phantom short hallucinations", () => {
    const silentSamples = new Int16Array(16_000); // 1s silence
    const silentMetrics = analyzeWavPcm16(buildPcm16Wav(16_000, silentSamples));
    expect(silentMetrics).not.toBeNull();
    expect(isWavSilent(silentMetrics)).toBe(true);

    const toneSamples = new Int16Array(16_000);
    for (let i = 0; i < toneSamples.length; i++) {
      toneSamples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 12_000);
    }
    const toneMetrics = analyzeWavPcm16(buildPcm16Wav(16_000, toneSamples));
    expect(isWavSilent(toneMetrics)).toBe(false);

    expect(isLikelyWhisperHallucination("Thank you.", 0.9)).toBe(true);
    expect(isLikelyWhisperHallucination("[BLANK_AUDIO]", 3.0)).toBe(true);
    expect(isLikelyWhisperHallucination("Thank you for fixing the tests.", 2.4)).toBe(false);
  });
});

describe("stall monitor and MCP redaction", () => {
  test("rotates stall NDJSON log files at maxBytes with 0600 perms", () => {
    const logs = makeTempDir("chorux-stall-");
    const logPath = mainStallStacksPath(logs);
    appendStallRecord(logPath, { trigger: "stall", stalledMs: 3100, pad: "x".repeat(120) }, 150);
    appendStallRecord(logPath, { trigger: "stall", stalledMs: 4200, pad: "y".repeat(120) }, 150);
    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
    }
  });

  test("McpManager.status masks plaintext env/headers and registers secrets", async () => {
    const cwd = makeTempDir("chorux-mcp-redact-");
    mkdirSync(join(cwd, ".chorux"), { recursive: true });
    writeFileSync(join(cwd, ".chorux", "mcp.json"), JSON.stringify({
      servers: [{
        name: "secret-srv",
        transport: "http",
        url: "https://user:pass123@mcp.example.com/sse?token=urlsecret777",
        headers: { Authorization: "Bearer mcp_header_secret_xyz99" },
        env: { API_TOKEN: "mcp_env_secret_value_abc" },
        enabled: false,
      }],
    }));
    const manager = new McpManager();
    const statuses = await manager.status(cwd);
    const srv = statuses.find((s) => s.name === "secret-srv");
    expect(srv).toBeTruthy();
    expect(srv!.env).toBeUndefined();
    expect(srv!.headers).toBeUndefined();
    expect(srv!.envKeys).toEqual(["API_TOKEN"]);
    expect(srv!.headerKeys).toEqual(["Authorization"]);
    expect(srv!.url).not.toContain("pass123");
    expect(srv!.url).not.toContain("urlsecret777");
    expect(redact("leaked mcp_env_secret_value_abc")).toBe("leaked [REDACTED]");
    await manager.closeAll();
  });
});

describe("HTTP server Host/Origin CSRF, symlink attachments, and webhook spill", () => {
  const REPO = resolve(import.meta.dir, "..", "..", "..");
  const PORT = 5300 + Math.floor(Math.random() * 250);
  const BASE = `http://127.0.0.1:${PORT}`;
  let dataDir = "";
  let workspace = "";
  let outside = "";
  let server: ReturnType<typeof Bun.spawn> | null = null;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "chorux-hardening-data-"));
    workspace = mkdtempSync(join(tmpdir(), "chorux-hardening-work-"));
    outside = mkdtempSync(join(tmpdir(), "chorux-hardening-out-"));
    server = Bun.spawn(["bun", "apps/server/src/index.ts"], {
      cwd: REPO,
      env: {
        ...process.env,
        CHORUX_MOCK: "1",
        CHORUX_PORT: String(PORT),
        CHORUX_DATA_DIR: dataDir,
        CHORUX_CWD: workspace,
        CHORUX_DISABLE_STALL_MONITOR: "1",
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) break;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 120));
    }
  }, 25_000);

  afterAll(async () => {
    if (server) {
      server.kill("SIGTERM");
      await server.exited;
    }
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
  });

  test("rejects DNS rebinding Host, untrusted Origin, cross-site POST, and symlink attachment escapes", async () => {
    const badHost = await fetch(`${BASE}/api/health`, { headers: { Host: "evil.example.com" } });
    expect(badHost.status).toBe(403);

    const badOrigin = await fetch(`${BASE}/api/sessions`, { headers: { Origin: "https://evil.example.com" } });
    expect(badOrigin.status).toBe(403);

    const crossSite = await fetch(`${BASE}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ cwd: workspace }),
    });
    expect(crossSite.status).toBe(403);

    const attachRoot = join(dataDir, "attachments");
    mkdirSync(attachRoot, { recursive: true });
    const outsideFile = join(outside, "leak.txt");
    writeFileSync(outsideFile, "secret-outside-data");
    const linkPath = join(attachRoot, "escape.txt");
    symlinkSync(outsideFile, linkPath);

    const attachRes = await fetch(`${BASE}/api/attachment?path=${encodeURIComponent(linkPath)}`);
    expect(attachRes.status).toBe(404);

    // /api/reveal blocks outside-root paths and symlink escapes inside workspace (403)
    const outsideReveal = await fetch(`${BASE}/api/reveal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: outsideFile }),
    });
    expect(outsideReveal.status).toBe(403);

    const wsSymlink = join(workspace, "out-link.txt");
    symlinkSync(outsideFile, wsSymlink);
    const symlinkReveal = await fetch(`${BASE}/api/reveal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: wsSymlink }),
    });
    expect(symlinkReveal.status).toBe(403);

    const missingWorkspaceFile = await fetch(`${BASE}/api/reveal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(workspace, "missing.txt") }),
    });
    expect(missingWorkspaceFile.status).toBe(404);

    // /api/sessions/:sessionId/upload returns 400 on malformed JSON paths instead of 500
    const createdSession = await (await fetch(`${BASE}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: workspace }),
    })).json() as { id: string };
    const badForm = new FormData();
    badForm.set("paths", "{not-json");
    badForm.set("file", new File(["hello"], "note.txt", { type: "text/plain" }));
    const badUpload = await fetch(`${BASE}/api/sessions/${createdSession.id}/upload`, {
      method: "POST",
      body: badForm,
    });
    expect(badUpload.status).toBe(400);
  });

  test("FileOpsTool extract rejects archives containing symlinks", async () => {
    const work = makeTempDir("chorux-archive-sym-");
    const out = makeTempDir("chorux-archive-dest-");
    const target = join(work, "real.txt");
    writeFileSync(target, "real");
    const link = join(work, "sym.txt");
    symlinkSync(target, link);

    const tgz = join(work, "bad.tar.gz");
    const zip = join(work, "bad.zip");
    expect(spawnSync("/usr/bin/tar", ["-czf", tgz, "-C", work, "sym.txt"]).status).toBe(0);
    expect(spawnSync("/usr/bin/zip", ["-yq", zip, "sym.txt"], { cwd: work }).status).toBe(0);

    const toolStorage = new Storage(":memory:");
    const toolSession = toolStorage.createSession({ cwd: work, title: "archive-symlink" });
    const registry = createToolRegistry();
    const shell = new PersistentShell(work);
    const ctx: ToolContext = {
      cwd: work,
      sessionId: toolSession.id,
      signal: new AbortController().signal,
      storage: toolStorage,
      emit: () => {},
      fileState: new FileStateTracker(toolStorage, toolSession.id),
      permissions: new PermissionGate("yolo"),
      planMode: { active: false },
      shell,
      background: new BackgroundProcesses(out),
      tmpDir: out,
      registry,
    };

    try {
      const tarRun = await registry.execute("FileOps", { action: "extract", archive: tgz, dest: out }, ctx);
      expect(tarRun.result.isError).toBe(true);
      expect(tarRun.result.content).toContain("symbolic or hard link");

      const zipRun = await registry.execute("FileOps", { action: "extract", archive: zip, dest: out }, ctx);
      expect(zipRun.result.isError).toBe(true);
      expect(zipRun.result.content).toContain("symbolic or hard link");
    } finally {
      shell.dispose();
      toolStorage.close();
    }
  });

  test("enforces 512 KiB webhook cap and spills >60k payloads to 0600 file", async () => {
    const createdRes = await fetch(`${BASE}/api/automations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Webhook cap test",
        cwd: workspace,
        prompt: "Handle event",
        scheduleKind: "hourly",
        webhook: true,
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as { id: string; webhookSecret: string };

    const tsTooBig = String(Date.now());
    const hugeBody = JSON.stringify({ data: "X".repeat(520 * 1024) });
    const tooBigRes = await fetch(`${BASE}/api/automations/${created.id}/webhook`, {
      method: "POST",
      headers: {
        "x-chorux-timestamp": tsTooBig,
        "x-chorux-signature": createHmac("sha256", created.webhookSecret).update(`${tsTooBig}.${hugeBody}`).digest("hex"),
      },
      body: hugeBody,
    });
    expect(tooBigRes.status).toBe(413);

    const tsMedium = String(Date.now());
    const mediumBody = JSON.stringify({ event: "large", payload: "Y".repeat(75_000) });
    const okRes = await fetch(`${BASE}/api/automations/${created.id}/webhook`, {
      method: "POST",
      headers: {
        "x-chorux-timestamp": tsMedium,
        "x-chorux-signature": createHmac("sha256", created.webhookSecret).update(`${tsMedium}.${mediumBody}`).digest("hex"),
      },
      body: mediumBody,
    });
    expect(okRes.status).toBe(202);

    const eventsDir = join(dataDir, "webhook-events");
    expect(existsSync(eventsDir)).toBe(true);
    const files = readdirSync(eventsDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(1);
    const saved = join(eventsDir, files[0]);
    expect(readFileSync(saved, "utf8")).toBe(mediumBody);
    if (process.platform !== "win32") {
      expect(statSync(saved).mode & 0o777).toBe(0o600);
    }
  });
});
