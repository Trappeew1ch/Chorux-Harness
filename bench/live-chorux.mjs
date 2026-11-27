import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { parseArgs } from "node:util";
import { files, prompt } from "./fixture.mjs";

const { values } = parseArgs({ options: {
  url: { type: "string", default: "http://127.0.0.1:4317" },
  repeat: { type: "string", default: "3" },
  output: { type: "string", default: "chorux-go-invoice.json" },
} });
const origin = new URL(values.url);
assert.ok(origin.protocol === "http:" && origin.hostname === "127.0.0.1" && !origin.username && !origin.password,
  "Use the HTTP loopback URL of a running Chorux backend.");
const repetitions = Number(values.repeat);
assert.ok(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 5, "Use 1–5 repetitions.");
const model = "deepseek-v4.1-flash";
const effort = "standard";
const verifier = fileURLToPath(new URL("verify.mjs", import.meta.url));
const interrupt = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => interrupt.abort());
const runnerToken = process.env.CHORUX_RUNNER_TOKEN;

async function request(path, method = "GET", body, signal) {
  const response = await fetch(new URL(path, origin), {
    method, redirect: "error", signal: signal ?? AbortSignal.timeout(5000),
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(path.endsWith("/messages") ? { "x-chorux-start-exclusively": "1" } : {}),
      ...(runnerToken ? { "x-chorux-runner": runnerToken } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`Chorux returned HTTP ${response.status} for ${method} ${path}`);
  return response.json();
}

function isGoConnection(provider) {
  if (!provider.enabled || !provider.hasKey || provider.model !== model) return false;
  try {
    const url = new URL(provider.baseUrl);
    return url.origin === "https://opencode.ai" &&
      ["/zen/go/v1", "/inference/go/openai/v1"].includes(url.pathname.replace(/\/$/, ""));
  } catch {
    return false;
  }
}

const providers = (await request("/api/settings")).settings.providers;
const provider = providers.find(isGoConnection);
assert.ok(provider, `Select ${model} on a configured OpenCode Go connection in Chorux settings.`);
const results = [];
const report = {
  schema: 1, date: new Date().toISOString().slice(0, 10), provider: "OpenCode Go", model,
  runner: "Chorux", fixture: "invoice-line-discounts",
  environment: { platform: process.platform, osRelease: release(), cpu: cpus()[0]?.model },
  timing: "submission to terminal run on the already running Chorux desktop backend; verifier excluded",
  results,
};

async function run(trial) {
  const cwd = mkdtempSync(join(tmpdir(), "chorux-go-invoice-"));
  const signal = AbortSignal.any([AbortSignal.timeout(180_000), interrupt.signal]);
  let path;
  let submitted = false;
  let terminal = false;
  let started;
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
    const session = await request("/api/sessions", "POST", { cwd, title: `Invoice benchmark ${trial}`, effort });
    path = `/api/sessions/${encodeURIComponent(session.id)}`;
    await request(path, "PATCH", { providerId: provider.id, model, permissions: "auto" });
    started = performance.now();
    submitted = true;
    const message = await request(path + "/messages", "POST", { text: prompt }, signal);
    assert.notEqual(message.started, false, "Chorux did not start the benchmark message.");
    let view;
    do {
      await pause(200, undefined, { signal });
      view = await request(path + "?view=meta", "GET", undefined, signal);
    } while (view.running || !view.summary);
    terminal = true;
    const elapsedMs = Math.round(performance.now() - started);
    const checked = spawnSync("node", [verifier, cwd, "--chorux"], { timeout: 10_000, stdio: "ignore" });
    const input = view.usage?.tokensIn ?? null;
    const output = view.usage?.tokensOut ?? null;
    const total = view.summary.usage?.tokens ?? (input === null || output === null ? null : input + output);
    const outcome = view.summary.reason !== "done" ? view.summary.reason
      : checked.status === 0 ? "pass" : "verification-failed";
    return { trial, outcome, elapsedMs, input, output, total, retryCount: view.summary.retryCount, effort };
  } catch (error) {
    console.error(`Trial ${trial}: ${error.name}`);
    return { trial, effort, outcome: interrupt.signal.aborted ? "interrupted" : signal.aborted ? "timeout" : "agent-error",
      elapsedMs: started === undefined ? null : Math.round(performance.now() - started),
      input: null, output: null, total: null, retryCount: null };
  } finally {
    try {
      if (path && submitted && !terminal) {
        await request(path + "/abort", "POST");
        const deadline = performance.now() + 5000;
        do {
          terminal = !(await request(path + "?view=meta")).running;
          if (!terminal) await pause(200);
        } while (!terminal && performance.now() < deadline);
      }
      if (path && (!submitted || terminal)) await request(path, "PATCH", { archived: true });
    } catch {
      console.error(`Could not finish cleanup for trial ${trial}.`);
    }
    if (!submitted || terminal) rmSync(cwd, { recursive: true, force: true });
  }
}

for (let trial = 1; trial <= repetitions && !interrupt.signal.aborted; trial++) {
  const sample = await run(trial);
  results.push(sample);
  writeFileSync(values.output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(sample));
}
process.exitCode = results.length === repetitions && results.every(({ outcome }) => outcome === "pass") ? 0 : 1;
