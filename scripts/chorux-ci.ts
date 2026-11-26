#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import type { ProjectPolicy, RunSummary, WorkRun } from "@chorux/core";

const usage = "bun scripts/chorux-ci.ts --cwd PATH --artifact RUN.json [--timeout SECONDS] [--allow-edits] [--require-verification] [--expected-sha SHA] [--token-limit TOKENS] \"task\"";

const git = promisify(execFile);
type Checkout = { sha: string; dirty: boolean };

async function checkout(cwd: string, signal: AbortSignal): Promise<Checkout> {
  const args = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd];
  const options = { signal, timeout: 8000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" } };
  const root = (await git("git", [...args, "rev-parse", "--show-toplevel"], options)).stdout.trim();
  const scoped = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root];
  const [revision, status] = await Promise.all([
    git("git", [...scoped, "rev-parse", "--verify", "HEAD"], options),
    git("git", [...scoped, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], options),
  ]);
  const dirty = status.stdout.split("\0").some((line) => line && !line.startsWith("?? .chorux/tmp/"));
  return { sha: revision.stdout.trim(), dirty };
}

interface RunStatus {
  running: boolean;
  summary?: RunSummary;
  work?: WorkRun;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      cwd: { type: "string" }, artifact: { type: "string" }, timeout: { type: "string" }, "prompt-file": { type: "string" },
      "expected-sha": { type: "string" }, "token-limit": { type: "string" },
      "allow-edits": { type: "boolean" }, "require-verification": { type: "boolean" }, help: { type: "boolean" },
    },
  });
  if (values.help) { console.log(usage); return 0; }
  if (!values.artifact) throw new Error(usage);
  const selectedProvider = process.env.CHORUX_PROVIDER?.trim();
  if (!selectedProvider) throw new Error("Set CHORUX_PROVIDER for this CI job.");
  const seconds = Number(values.timeout ?? 1800);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) throw new Error("Timeout must be 1–86400 seconds.");
  const expected = values["expected-sha"]?.trim().toLowerCase();
  if (expected !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected)) throw new Error("Provide a full Git commit SHA.");
  const tokenLimit = values["token-limit"] === undefined ? undefined : Number(values["token-limit"]);
  if (tokenLimit !== undefined && (!Number.isSafeInteger(tokenLimit) || tokenLimit < 1024 || tokenLimit > 100_000_000)) {
    throw new Error("Token limit must be between 1,024 and 100,000,000.");
  }
  const cwd = await realpath(resolve(values.cwd ?? process.cwd()));
  if (!(await stat(cwd)).isDirectory()) throw new Error("The run workspace must be a directory.");
  const prompt = (values["prompt-file"] ? await readFile(resolve(values["prompt-file"]), "utf8") : positionals.join(" ")).trim();
  if (!prompt || prompt.startsWith("/") || prompt.length > 100_000) throw new Error("Provide a plain-text task up to 100,000 characters.");

  const output = resolve(values.artifact);
  await mkdir(dirname(output), { recursive: true });
  const root = await mkdtemp(join(tmpdir(), "chorux-ci-"));
  const readyFile = join(root, "ready.json");
  const promptFile = join(root, "prompt.txt");
  const token = randomBytes(32).toString("hex");
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort(new Error("CI run cancelled."));
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const runSignal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(seconds * 1000)]);
  const headers = { "content-type": "application/json", "x-chorux-runner": token, "x-chorux-project-policy": "1" };
  let sidecar: ReturnType<typeof Bun.spawn> | undefined;
  let url = "";
  let sessionId: string | undefined;
  let before: Checkout | undefined;
  let after: Checkout | undefined;

  async function request<T>(path: string, method = "GET", body?: unknown, signal = runSignal): Promise<T> {
    const response = await fetch(url + path, {
      method, headers, signal, redirect: "error", ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `Local runner returned HTTP ${response.status}.`);
    return data;
  }

  async function cli(args: string[], signal: AbortSignal, output: boolean): Promise<{ code: number; text: string }> {
    signal.throwIfAborted();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "chorux.ts"), ...args], {
      cwd, env: { PATH: process.env.PATH, CHORUX_URL: url, CHORUX_RUNNER_TOKEN: token },
      stdin: "ignore", stdout: output ? "pipe" : "ignore", stderr: "ignore",
    });
    const cancel = () => { child.kill("SIGTERM"); };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      const [code, text] = await Promise.all([child.exited, output ? new Response(child.stdout).text() : ""]);
      signal.throwIfAborted();
      return { code, text };
    } finally { signal.removeEventListener("abort", cancel); }
  }

  async function record(state: "passed" | "failed" | "cancelled", status?: RunStatus, trace?: unknown) {
    const temporary = output + ".tmp-" + randomBytes(8).toString("hex");
    try {
      await writeFile(temporary, JSON.stringify({
        version: 1, state, sessionId, reason: status?.summary?.reason,
        workState: status?.work?.state,
        checks: status?.summary?.checks.map(({ kind, passed }) => ({ kind, passed })),
        trace,
        ...(expected ? { checkout: { expected, before, after } } : {}),
      }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temporary, output);
    } finally { await rm(temporary, { force: true }); }
  }

  try {
    if (expected) {
      before = await checkout(cwd, runSignal);
      if (before.sha !== expected || before.dirty) throw new Error("The job must start from the clean expected commit.");
    }
    await writeFile(promptFile, prompt, { mode: 0o600, flag: "wx" });
    sidecar = Bun.spawn([process.execPath, join(import.meta.dir, "ci-sidecar.ts")], {
      cwd, env: {
        ...process.env, CHORUX_PROVIDER: selectedProvider, CHORUX_CWD: cwd,
        CHORUX_DATA_DIR: root, CHORUX_HOST: "127.0.0.1", CHORUX_PORT: "0",
        CHORUX_CI_READY_FILE: readyFile, CHORUX_RUNNER_TOKEN: token,
      },
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    const readySignal = AbortSignal.any([runSignal, AbortSignal.timeout(12_000)]);
    while (!url) {
      readySignal.throwIfAborted();
      if (sidecar.exitCode !== null) throw new Error("The isolated Chorux sidecar could not start.");
      const ready = await readFile(readyFile, "utf8").catch(() => "");
      try {
        const port = Number(JSON.parse(ready).port);
        if (Number.isSafeInteger(port) && port > 0 && port <= 65535) url = `http://127.0.0.1:${port}`;
      } catch { /* The readiness file is written once the port is bound. */ }
      if (!url) await Bun.sleep(50);
    }

    const health = await request<{ provider: string; mock: boolean }>("/api/health");
    if (health.mock !== (selectedProvider === "mock") || health.provider !== selectedProvider) {
      throw new Error("The configured CI provider could not be selected. Check its credentials.");
    }
    const session = await request<{ id: string }>("/api/sessions", "POST", { cwd, title: "CI run", effort: "standard" });
    sessionId = session.id;
    const path = "/api/sessions/" + encodeURIComponent(sessionId);
    if (!values["allow-edits"]) await request(path, "PATCH", { permissions: "readonly" });
    if (tokenLimit !== undefined) {
      const { policy } = await request<{ policy: ProjectPolicy }>(path + "/project-policy");
      await request(path + "/project-policy", "PUT", { ...policy, runTokenLimit: tokenLimit });
    }
    const started = await cli(["start", "--session", sessionId, "--detach", "--prompt-file", promptFile], runSignal, true);
    if (started.code !== 0) throw new Error("The CI task could not be started.");
    await cli(["stream", sessionId, "--timeout", String(seconds)], runSignal, false);
    const status = await request<RunStatus>(path + "?view=meta");
    const exported = await cli(["export", sessionId], runSignal, true);
    if (expected) after = await checkout(cwd, runSignal);
    const matches = !expected || (after?.sha === expected && !after.dirty);
    const passed = matches && !status.running && status.summary?.reason === "done"
      && (status.work?.state === "verified" || (!values["require-verification"] && status.work?.state === "done"));
    if (exported.code !== 0) throw new Error("The isolated run could not be exported.");
    await record(passed ? "passed" : "failed", status, JSON.parse(exported.text));
    if (!matches) process.stderr.write("The checkout changed during verification. Run again on the expected commit.\n");
    return passed ? 0 : 1;
  } catch (error) {
    let status: RunStatus | undefined;
    let trace: unknown;
    const cancelled = runSignal.aborted;
    if (url && sessionId) {
      const cleanupSignal = AbortSignal.timeout(5000);
      const path = "/api/sessions/" + encodeURIComponent(sessionId);
      try {
        const cancellation = await cli(["cancel", sessionId, "--timeout", "4"], cleanupSignal, false);
        if (cancellation.code === 0) status = await request<RunStatus>(path + "?view=meta", "GET", undefined, cleanupSignal);
        const exported = await cli(["export", sessionId, "--timeout", "4"], cleanupSignal, true);
        if (exported.code === 0) trace = JSON.parse(exported.text);
      } catch { /* Keep an outcome artifact even if the sidecar did not respond. */ }
    }
    await record(cancelled ? "cancelled" : "failed", status, trace);
    process.stderr.write((cancelled ? "The CI run was cancelled." : error instanceof Error ? error.message : String(error)) + "\n");
    return cancelled ? 130 : 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (sidecar && sidecar.exitCode === null) {
      sidecar.kill("SIGTERM");
      await Promise.race([sidecar.exited, Bun.sleep(1200)]);
      if (sidecar.exitCode === null) { sidecar.kill("SIGKILL"); await sidecar.exited; }
    }
    await rm(root, { recursive: true, force: true });
  }
}

try { process.exitCode = await main(); }
catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
