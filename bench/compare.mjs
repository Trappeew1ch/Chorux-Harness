import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { files, prompt } from "./fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({ args: process.argv.slice(2), options: {
  repeat: { type: "string", default: "3" },
  output: { type: "string", default: "invoice-comparison.json" },
} });
const repetitions = Number(values.repeat);
assert.ok(Number.isInteger(repetitions) && repetitions > 0 && repetitions <= 5);
const model = "deepseek-v4.1-flash";
const apiKey = process.env.OPENCODE_GO_API_KEY;
assert.ok(apiKey, "Set OPENCODE_GO_API_KEY in your local environment to run this benchmark.");
const endpoint = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const openCodeModel = `opencode-go/${model}`;
const totalRunSeconds = 120;
const maximumCalls = 8;
const maximumOutput = 8000;
const node = process.env.BENCH_NODE || "node";
const openCode = process.env.BENCH_OPENCODE || "opencode";
const versions = {
  chorux: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  opencode: execFileSync(openCode, ["--version"], { cwd: root, encoding: "utf8" }).trim(),
};
const minimalEnvironment = {
  PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: "en_US.UTF-8", SHELL: "/bin/sh",
};
const results = [];
const interrupted = new AbortController();
process.once("SIGINT", () => interrupted.abort());
process.once("SIGTERM", () => interrupted.abort());

function usageFromWire(text) {
  const frames = text.startsWith("{") ? [text] : text.split("\n").filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6)).filter((line) => line !== "[DONE]");
  let usage;
  for (const frame of frames) {
    try {
      const current = JSON.parse(frame).usage;
      if (current && Number.isInteger(current.prompt_tokens) && Number.isInteger(current.completion_tokens)) {
        usage = { input: current.prompt_tokens, output: current.completion_tokens,
          cachedInput: current.prompt_tokens_details?.cached_tokens ?? null };
      }
    } catch { /* Ignore partial or non-usage frames. */ }
  }
  return usage;
}

async function run(runner, repetition) {
  const directory = mkdtempSync(join(tmpdir(), "chorux-invoice-eval-"));
  const cwd = join(directory, "workspace");
  const wire = [];
  const pending = [];
  let daemon;
  let agent;
  let proxy;
  const denied = new AbortController();
  const timeout = AbortSignal.timeout(totalRunSeconds * 1000);
  const signal = AbortSignal.any([timeout, denied.signal, interrupted.signal]);
  let elapsedMs;
  let exitCode;
  let outcome = "agent-error";
  try {
    mkdirSync(cwd);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
    const git = (args) => execFileSync("git", args, { cwd, stdio: "ignore" });
    git(["init", "-q"]);
    git(["add", "."]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Invoice fixture"]);

    proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
      if (signal.aborted || wire.length >= maximumCalls) return new Response("Benchmark call limit", { status: 429 });
      const entry = { status: 0, usage: null };
      wire.push(entry);
      try {
        const body = await request.json();
        if (body.model !== model) return new Response("Unexpected model", { status: 422 });
        // Send both harnesses to the documented OpenCode Go route with the same output cap
        // and default model sampling. The tools and messages come from each harness.
        for (const key of ["reasoning", "reasoning_effort", "temperature", "top_p", "max_completion_tokens"]) delete body[key];
        body.max_tokens = maximumOutput;
        if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
        const upstream = await fetch(endpoint, { method: "POST", body: JSON.stringify(body), signal, redirect: "error",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` } });
        entry.status = upstream.status;
        if ([401, 403, 429].includes(entry.status)) {
          await upstream.body?.cancel();
          denied.abort();
          return new Response("Provider rejected benchmark access", { status: entry.status });
        }
        if (!upstream.body) return new Response(null, { status: upstream.status });
        const [output, meter] = upstream.body.tee();
        pending.push(new Response(meter).text().then((text) => { entry.usage = usageFromWire(text) ?? null; }, () => {}));
        return new Response(output, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json" } });
      } catch {
        return new Response("Benchmark provider request failed", { status: 502 });
      }
    } });
    const base = `http://127.0.0.1:${proxy.port}/v1`;
    const started = performance.now();
    if (runner === "chorux") {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port;
      probe.stop(true);
      const chorux = `http://127.0.0.1:${port}`;
      daemon = Bun.spawn([process.execPath, "apps/server/src/index.ts"], { cwd: root,
        env: { ...minimalEnvironment, CHORUX_HOST: "127.0.0.1", CHORUX_PORT: String(port),
          CHORUX_DATA_DIR: join(directory, "data"), CHORUX_CWD: cwd, CHORUX_PROVIDER: "opencode", CHORUX_MODEL: model,
          OPENCODE_API_KEY: "benchmark-proxy", CHORUX_PROVIDER_BASE_URL: base, CHORUX_EFFORT: "standard" },
        stdout: "ignore", stderr: "ignore" });
      let ready = false;
      for (let i = 0; i < 100; i++) {
        ready = await fetch(chorux + "/api/health").then((response) => response.ok, () => false);
        if (ready) break;
        await Bun.sleep(100);
      }
      assert.ok(ready, "Chorux failed to start.");
      agent = Bun.spawn([process.execPath, "scripts/chorux.ts", "start", "--cwd", cwd, "--url", chorux,
        "--json", "--timeout", String(totalRunSeconds - 1), prompt], {
        cwd: root, env: minimalEnvironment, stdout: "ignore", stderr: "ignore", signal,
      });
    } else {
      const config = {
        autoupdate: false, share: "disabled", small_model: openCodeModel,
        provider: { "opencode-go": { options: { baseURL: base, apiKey: "benchmark-proxy" } } },
        permission: {
          external_directory: "deny", webfetch: "deny", websearch: "deny",
          bash: { "*": "deny", "node --test example.test.js": "allow" },
        },
      };
      agent = Bun.spawn([openCode, "run", "--pure", "--dir", cwd, "--model", openCodeModel, "--format", "json", prompt], {
        cwd, env: { ...minimalEnvironment, XDG_CONFIG_HOME: join(directory, "config"), XDG_DATA_HOME: join(directory, "opencode-data"),
          XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state"), OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
        stdout: "ignore", stderr: "ignore", signal,
      });
    }
    exitCode = await agent.exited;
    elapsedMs = Math.round(performance.now() - started);
    await Promise.all(pending);
    const verifierArgs = runner === "chorux" ? [cwd, "--chorux"] : [cwd];
    const check = Bun.spawn([node, join(root, "bench/verify.mjs"), ...verifierArgs], {
      cwd, env: minimalEnvironment, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(10000),
    });
    const passed = await check.exited === 0;
    outcome = denied.signal.aborted ? "provider-error" : timeout.aborted ? "timeout"
      : interrupted.signal.aborted ? "interrupted"
      : passed && exitCode === 0 && wire.length > 0 ? "pass"
        : wire.some(({ status }) => status >= 400) ? "provider-error"
          : wire.length === 0 || exitCode !== 0 ? "agent-error" : "verification-failed";
  } catch {
    outcome = denied.signal.aborted ? "provider-error" : timeout.aborted ? "timeout"
      : interrupted.signal.aborted ? "interrupted" : "agent-error";
  } finally {
    agent?.kill();
    if (agent) await agent.exited;
    proxy?.stop(true);
    if (daemon) {
      daemon.kill();
      await daemon.exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
  const counts = wire.filter(({ status }) => status >= 200 && status < 300);
  const metered = counts.length > 0 && counts.every(({ usage }) => usage);
  const sum = (key) => counts.reduce((total, { usage }) => total + usage[key], 0);
  return { runner, repetition, outcome, elapsedMs: elapsedMs ?? null, exitCode: exitCode ?? null, requests: wire.length,
    statuses: wire.map(({ status }) => status), input: metered ? sum("input") : null, output: metered ? sum("output") : null,
    cachedInput: metered && counts.every(({ usage }) => usage.cachedInput !== null) ? sum("cachedInput") : null,
    samples: wire,
  };
}

benchmark: for (let repetition = 1; repetition <= repetitions; repetition++) {
  const order = repetition % 2 === 1 ? ["chorux", "opencode"] : ["opencode", "chorux"];
  for (const runner of order) {
    const result = await run(runner, repetition);
    results.push(result);
    writeFileSync(values.output, JSON.stringify({
      version: 1, date: new Date().toISOString().slice(0, 10), fixture: "invoice-line-discounts", cases: 6,
      model, provider: "OpenCode Go", endpoint, versions, repetitions, status: results.length === repetitions * 2 ? "complete" : "incomplete", limits: { totalRunSeconds, maximumCalls, maximumOutput },
      environment: { platform: process.platform, architecture: process.arch, osRelease: release(), cpu: cpus()[0]?.model, bun: Bun.version },
      results,
    }, null, 2) + "\n");
    console.log(JSON.stringify({ ...result, samples: undefined }));
    if (interrupted.signal.aborted || result.statuses.some((status) => [401, 403, 429].includes(status))) {
      process.exitCode = 1;
      break benchmark;
    }
  }
}
