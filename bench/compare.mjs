import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Database } from "bun:sqlite";
import { files, prompt } from "./fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({ args: process.argv.slice(2), options: {
  repeat: { type: "string", default: "3" },
  effort: { type: "string", default: "high" },
  "max-requests": { type: "string", default: "24" },
  output: { type: "string", default: "invoice-comparison.json" },
} });
const repetitions = Number(values.repeat);
assert.ok(Number.isInteger(repetitions) && repetitions > 0 && repetitions <= 5);
const model = "deepseek-v4.1-flash";
const effort = values.effort;
assert.ok(["low", "high", "max"].includes(effort), "Use --effort low, high, or max.");
const apiKey = process.env.OPENCODE_GO_API_KEY;
assert.ok(apiKey, "Set OPENCODE_GO_API_KEY in your local environment to run this benchmark.");
const endpoint = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const openCodeModel = `opencode-go/${model}`;
const totalRunSeconds = 120;
const maximumCalls = Number(values["max-requests"]);
assert.ok(Number.isInteger(maximumCalls) && maximumCalls >= 1 && maximumCalls <= 32, "Use 1–32 requests.");
const maximumOutput = 8000;
const node = process.env.BENCH_NODE || "node";
const openCode = process.env.BENCH_OPENCODE || "opencode";
const versions = {
  chorux: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  choruxDirty: Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim()),
  opencode: execFileSync(openCode, ["--version"], { cwd: root, encoding: "utf8" }).trim(),
};
const minimalEnvironment = {
  PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: "en_US.UTF-8", SHELL: "/bin/sh",
};
const results = [];
const interrupted = new AbortController();
process.once("SIGINT", () => interrupted.abort());
process.once("SIGTERM", () => interrupted.abort());

function observeFrame(text, entry) {
  if (!text || text === "[DONE]") return;
  let frame;
  try { frame = JSON.parse(text); } catch { return; }
  const ms = Date.now() - entry.startedAt;
  const usage = frame.usage;
  if (Number.isInteger(usage?.prompt_tokens) && Number.isInteger(usage?.completion_tokens)) {
    entry.usage = { input: usage.prompt_tokens, output: usage.completion_tokens,
      cachedInput: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? null,
      reasoning: usage.completion_tokens_details?.reasoning_tokens ?? null };
  }
  for (const choice of frame.choices ?? []) {
    const delta = choice.delta ?? choice.message;
    if (!delta) continue;
    if (delta.reasoning_content || delta.reasoning) entry.firstReasoningMs ??= ms;
    if (delta.content || delta.tool_calls?.length) entry.firstActionMs ??= ms;
    if (delta.reasoning_content || delta.reasoning || delta.content || delta.tool_calls?.length) {
      entry.firstOutputMs ??= ms;
      entry.lastOutputMs = ms;
    }
  }
}

async function observeResponse(stream, streaming, entry) {
  try {
    if (!streaming) {
      observeFrame(await new Response(stream).text(), entry);
      return;
    }
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) if (line.startsWith("data:")) observeFrame(line.slice(5).trim(), entry);
    }
    pending += decoder.decode();
    if (pending.startsWith("data:")) observeFrame(pending.slice(5).trim(), entry);
  } catch {
    entry.streamInterrupted = true;
  } finally {
    entry.endedAt = Date.now();
  }
}

function readRunDetails(runner, directory) {
  const chorux = runner === "chorux";
  const path = join(directory, ...(chorux ? ["data", "chorux.db"] : ["opencode-data", "opencode", "opencode.db"]));
  if (!existsSync(path)) return { tools: null, verificationTurns: null };
  const db = new Database(path, { readonly: true });
  try {
    const tools = db.query(chorux
      ? "SELECT name, started_at AS start, ended_at AS end FROM tool_calls ORDER BY start"
      : `SELECT json_extract(data, '$.tool') AS name, json_extract(data, '$.state.time.start') AS start,
           json_extract(data, '$.state.time.end') AS end
         FROM part WHERE json_extract(data, '$.type') = 'tool' ORDER BY start`).all();
    const verificationTurns = chorux
      ? db.query("SELECT count(*) AS count FROM messages WHERE json_extract(meta, '$.kind') = 'verification'").get().count
      : null;
    return { tools, verificationTurns };
  } finally { db.close(); }
}

function intervalMs(intervals, startedAt, endedAt) {
  let total = 0;
  let through = startedAt;
  for (const { start, end } of [...intervals].sort((a, b) => a.start - b.start)) {
    if (!Number.isFinite(start)) continue;
    const boundedEnd = Math.min(end ?? endedAt, endedAt);
    total += Math.max(0, boundedEnd - Math.max(start, through));
    through = Math.max(through, boundedEnd);
  }
  return total;
}

async function run(runner, repetition) {
  const directory = mkdtempSync(join(tmpdir(), "chorux-invoice-eval-"));
  const cwd = join(directory, "workspace");
  const upstreamSession = `session-${randomUUID()}`;
  const wire = [];
  const payloads = new Set();
  const pending = [];
  const requestLimit = new AbortController();
  let daemon;
  let agent;
  let proxy;
  const denied = new AbortController();
  const timeout = AbortSignal.timeout(totalRunSeconds * 1000);
  const signal = AbortSignal.any([timeout, denied.signal, interrupted.signal, requestLimit.signal]);
  let elapsedMs;
  let startedAt;
  let endedAt;
  let tools = null;
  let verificationTurns = null;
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
      if (signal.aborted) return new Response(null, { status: 503 });
      if (wire.length >= maximumCalls) {
        requestLimit.abort();
        return new Response("Benchmark call limit", { status: 429 });
      }
      const entry = { status: 0, startedAt: Date.now(), usage: null };
      wire.push(entry);
      let observing = false;
      try {
        const body = await request.json();
        if (body.model !== model) {
          entry.status = 422;
          return new Response("Unexpected model", { status: entry.status });
        }
        // Send both harnesses to the documented OpenCode Go route with the same output cap
        // and explicit thinking effort. The tools and messages come from each harness.
        for (const key of ["reasoning", "temperature", "top_p", "max_completion_tokens"]) delete body[key];
        body.thinking = { type: "enabled" };
        body.reasoning_effort = effort;
        body.max_tokens = maximumOutput;
        if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
        const payload = JSON.stringify(body);
        const hash = createHash("sha256").update(payload).digest("hex");
        entry.repeatedPayload = payloads.has(hash);
        payloads.add(hash);
        const upstream = await fetch(endpoint, { method: "POST", body: payload, signal, redirect: "error",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`,
            "user-agent": "chorux-benchmark/1.0", "x-opencode-session": upstreamSession } });
        entry.status = upstream.status;
        entry.headersMs = Date.now() - entry.startedAt;
        if ([401, 403, 429].includes(entry.status)) {
          await upstream.body?.cancel();
          denied.abort();
          return new Response("Provider rejected benchmark access", { status: entry.status });
        }
        if (!upstream.ok) {
          const detail = (await upstream.clone().json().catch(() => null))?.error?.type;
          if (typeof detail === "string" && /^[\w.-]{1,80}$/.test(detail)) entry.errorType = detail;
        }
        if (!upstream.body) return new Response(null, { status: upstream.status });
        const [output, meter] = upstream.body.tee();
        observing = true;
        pending.push(observeResponse(meter, upstream.headers.get("content-type")?.includes("text/event-stream"), entry));
        return new Response(output, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json" } });
      } catch {
        return new Response("Benchmark provider request failed", { status: 502 });
      } finally {
        if (!observing) entry.endedAt = Date.now();
      }
    } });
    const base = `http://127.0.0.1:${proxy.port}/v1`;
    const started = performance.now();
    startedAt = Date.now();
    if (runner === "chorux") {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port;
      probe.stop(true);
      const chorux = `http://127.0.0.1:${port}`;
      daemon = Bun.spawn([process.execPath, "apps/server/src/index.ts"], { cwd: root,
        env: { ...minimalEnvironment, CHORUX_HOST: "127.0.0.1", CHORUX_PORT: String(port),
          CHORUX_DATA_DIR: join(directory, "data"), CHORUX_CWD: cwd, CHORUX_EPHEMERAL_RUNNER: "1", CHORUX_PROVIDER: "opencode", CHORUX_MODEL: model,
          OPENCODE_API_KEY: "benchmark-proxy", CHORUX_PROVIDER_BASE_URL: base, CHORUX_EFFORT: "standard" },
        stdout: "ignore", stderr: "ignore" });
      let ready = false;
      for (let i = 0; i < 100; i++) {
        ready = await fetch(chorux + "/api/health").then((response) => response.ok, () => false);
        if (ready) break;
        await Bun.sleep(100);
      }
      assert.ok(ready, "Chorux failed to start.");
      const settings = await fetch(chorux + "/api/settings", {
        method: "POST", headers: { "content-type": "application/json" }, signal,
        body: JSON.stringify({ providers: [{ id: "opencode", enabled: true, protocol: "openai", baseUrl: base,
          model, wireOverride: "deepseek" }], defaultProviderId: "opencode" }),
      });
      assert.ok(settings.ok, "Chorux could not configure the DeepSeek adapter.");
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
    endedAt = Date.now();
    await Promise.all(pending);
    ({ tools, verificationTurns } = readRunDetails(runner, directory));
    const verifierArgs = runner === "chorux" ? [cwd, "--chorux"] : [cwd];
    const check = Bun.spawn([node, join(root, "bench/verify.mjs"), ...verifierArgs], {
      cwd, env: minimalEnvironment, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(10000),
    });
    const passed = await check.exited === 0;
    outcome = denied.signal.aborted ? "provider-error" : requestLimit.signal.aborted ? "request-limit" : timeout.aborted ? "timeout"
      : interrupted.signal.aborted ? "interrupted"
      : passed && exitCode === 0 && wire.length > 0 ? "pass"
        : wire.some(({ status }) => status >= 400) ? "provider-error"
          : wire.length === 0 || exitCode !== 0 ? "agent-error" : "verification-failed";
  } catch {
    outcome = denied.signal.aborted ? "provider-error" : requestLimit.signal.aborted ? "request-limit" : timeout.aborted ? "timeout"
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
  const sum = (key) => metered && counts.every(({ usage }) => Number.isInteger(usage[key]))
    ? counts.reduce((total, { usage }) => total + usage[key], 0) : null;
  const provider = wire.map(({ startedAt, endedAt }) => ({ start: startedAt, end: endedAt }));
  const timing = endedAt === undefined ? null : {
    providerMs: intervalMs(provider, startedAt, endedAt),
    toolMs: tools === null ? null : intervalMs(tools, startedAt, endedAt),
    otherMs: tools === null ? null : endedAt - startedAt - intervalMs([...provider, ...tools], startedAt, endedAt),
  };
  return { runner, repetition, outcome, elapsedMs: elapsedMs ?? null, exitCode: exitCode ?? null, requests: wire.length,
    repeatedRequests: wire.filter(({ repeatedPayload }) => repeatedPayload).length,
    statuses: wire.map(({ status }) => status), input: sum("input"), output: sum("output"),
    cachedInput: sum("cachedInput"), reasoning: sum("reasoning"), timing, verificationTurns,
    tools: tools?.filter(({ start }) => Number.isFinite(start)).map(({ name, start, end }) => ({ name,
      offsetMs: start - startedAt, durationMs: end == null ? null : end - start })) ?? null,
    samples: wire.map(({ startedAt: at, endedAt: end, ...entry }) => ({ ...entry,
      offsetMs: startedAt === undefined ? null : at - startedAt, durationMs: end === undefined ? null : end - at,
      outputStreamMs: entry.firstOutputMs === undefined ? null : entry.lastOutputMs - entry.firstOutputMs })),
  };
}

benchmark: for (let repetition = 1; repetition <= repetitions; repetition++) {
  const order = repetition % 2 === 1 ? ["chorux", "opencode"] : ["opencode", "chorux"];
  for (const runner of order) {
    const result = await run(runner, repetition);
    results.push(result);
    writeFileSync(values.output, JSON.stringify({
      version: 2, date: new Date().toISOString().slice(0, 10), fixture: "invoice-line-discounts", cases: 6,
      model, provider: "OpenCode Go", endpoint, effort, versions, repetitions, status: results.length === repetitions * 2 ? "complete" : "incomplete", limits: { totalRunSeconds, maximumCalls, maximumOutput },
      environment: { platform: process.platform, architecture: process.arch, osRelease: release(), cpu: cpus()[0]?.model, bun: Bun.version },
      results,
    }, null, 2) + "\n");
    console.log(JSON.stringify({ ...result, samples: undefined, tools: undefined }));
    if (interrupted.signal.aborted || result.statuses.some((status) => [401, 403, 429].includes(status))) {
      process.exitCode = 1;
      break benchmark;
    }
  }
}
