import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { Storage } from "@chorux/storage";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.BENCH_PLAYWRIGHT_MODULE || "playwright");
const output = process.argv[2] || "chat-switch.json";
const data = mkdtempSync(join(tmpdir(), "chorux-chat-switch-"));
const workspace = join(data, "workspace");
const fixture = { chats: 30, messagesPerChat: 160 };
const cold = "chat_first_content_cold";
const cached = "chat_first_content_cached";
let server;
let browser;

try {
  mkdirSync(workspace);
  const storage = new Storage(join(data, "chorux.db"));
  try {
    storage.db.transaction(() => {
      for (let chat = 1; chat <= fixture.chats; chat++) {
        const key = String(chat).padStart(2, "0");
        const session = storage.createSession({ cwd: workspace, title: "Latency " + key });
        for (let n = 1; n <= fixture.messagesPerChat; n++) {
          const text = [
            "Fixture " + key + " entry " + n, "", "## Result", "",
            "- " + "A paragraph in a long chat. ".repeat(22), "",
            "```typescript", "export const completed = true;", "```",
          ].join("\n");
          storage.appendMessage({ id: `latency-${key}-${n}`, sessionId: session.id,
            role: n % 2 ? "user" : "assistant", createdAt: 100000 + n, parts: [{ type: "text", text }] });
        }
      }
    })();
  } finally { storage.close(); }

  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  const base = `http://127.0.0.1:${port}`;
  server = Bun.spawn([process.execPath, "apps/server/src/index.ts"], {
    cwd: root,
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, CHORUX_DATA_DIR: data, CHORUX_CWD: workspace,
      CHORUX_PORT: String(port), CHORUX_HOST: "127.0.0.1", CHORUX_UI_DIR: join(root, "apps/desktop/dist"), CHORUX_PROVIDER: "mock",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    ready = await fetch(base + "/api/health").then((res) => res.ok, () => false);
    if (ready) break;
    await Bun.sleep(100);
  }
  assert.ok(ready, "Test instance failed to start");

  browser = await chromium.launch({
    headless: true, executablePath: process.env.BENCH_CHROME,
  });
  const page = await browser.newPage({ viewport: { width: 1340, height: 900 }, reducedMotion: "reduce" });
  const [current, ...others] = await (await page.request.get(base + "/api/sessions")).json();
  assert.equal(others.length, fixture.chats - 1);
  const receive = (metric) => page.waitForResponse((response) =>
    response.url() === base + "/api/performance" && response.request().method() === "POST"
    && response.request().postDataJSON()?.metric === metric, { timeout: 7000 }).then((response) => assert.ok(response.ok()));
  const open = (title, metric) => Promise.all([
    receive(metric), page.locator(".session-row").filter({ hasText: title }).click(),
  ]);
  await Promise.all([receive(cold), page.goto(base)]);
  for (const target of others) {
    await open(target.title, cold);
    await open(current.title, cached);
    await open(target.title, cached);
    await open(current.title, cached);
  }
  const { samples, summary } = await (await page.request.get(base + "/api/performance", {
    headers: { "x-chorux-performance": "1" },
  })).json();
  const metrics = summary.filter(({ metric }) => metric === cold || metric === cached);
  assert.equal(metrics.find(({ metric }) => metric === cold)?.count, fixture.chats);
  assert.equal(metrics.find(({ metric }) => metric === cached)?.count, (fixture.chats - 1) * 3);
  const report = {
    version: 1, date: new Date().toISOString().slice(0, 10),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    environment: { platform: process.platform, architecture: process.arch, osRelease: release(),
      cpu: cpus()[0]?.model, bun: Bun.version, chromium: browser.version() },
    fixture,
    metrics,
    samples: Object.fromEntries(metrics.map(({ metric }) => [metric, samples.filter((sample) => sample.metric === metric).map(({ ms }) => ms).reverse()])),
  };
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ date: report.date, environment: report.environment, fixture, metrics }));
} finally {
  await browser?.close();
  if (server) {
    server.kill();
    await server.exited;
  }
  rmSync(data, { recursive: true, force: true });
}
