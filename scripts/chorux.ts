#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ChatMessage, ChoruxEvent, ModelRouteUse, RunSummary, Session, WorkRun } from "@chorux/core";

const usage = `chorux start [--session ID | --cwd PATH] [--effort auto|standard|high|xhigh] [--mode chat|build] [--detach] "task"
chorux stream SESSION [--after CURSOR] [--json]
chorux status SESSION
chorux cancel SESSION
chorux export SESSION [--transcript]

Options: --url URL, --timeout SECONDS, --help. The URL defaults to http://127.0.0.1:4317.`;

type SessionView = {
  session: Session; sequence: number; running: boolean; summary?: RunSummary; work?: WorkRun; modelRoutes?: ModelRouteUse[];
  messages?: ChatMessage[];
};
type Lifecycle = { sequence: number; version: number; type: string; at: number; state?: string; turn?: number; runId?: string };

function serial(value: unknown): void { process.stdout.write(JSON.stringify(value) + "\n"); }
function integer(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`Invalid ${name}.`);
  return n;
}
function loopback(raw: string): string {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use the local Chorux sidecar URL.");
  }
  return url.origin;
}
function idPath(id: string | undefined): string {
  if (!id || !/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new Error("A session ID is required.");
  return "/api/sessions/" + encodeURIComponent(id);
}

async function* frames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id?: number; event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(pending))) {
        const fields = pending.slice(0, separator.index).split(/\r?\n/);
        pending = pending.slice(separator.index + separator[0].length);
        const event = fields.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "";
        const id = fields.find((line) => line.startsWith("id:"))?.slice(3).trim();
        const data = fields.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (event && data) yield { event, id: id ? integer(id, 0, "event cursor") : undefined, data };
      }
      if (pending.length > 16 * 1024 * 1024) throw new Error("An event frame exceeded the local stream limit.");
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      url: { type: "string" }, timeout: { type: "string" }, after: { type: "string" }, cwd: { type: "string" },
      session: { type: "string" }, effort: { type: "string" }, mode: { type: "string" },
      detach: { type: "boolean" }, json: { type: "boolean" },
      transcript: { type: "boolean" }, "prompt-file": { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const [action, ...args] = positionals;
  if (values.help || !action) { console.log(usage); return 0; }
  const url = loopback(values.url ?? process.env.CHORUX_URL ?? `http://127.0.0.1:${process.env.CHORUX_PORT ?? "4317"}`);
  const seconds = integer(values.timeout, 1800, "timeout");
  if (!seconds || seconds > 86400) throw new Error("Timeout must be between 1 and 86400 seconds.");
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort(new Error("Interrupted"));
  process.once("SIGINT", onInterrupt);
  const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(seconds * 1000)]);
  const runnerToken = process.env.CHORUX_RUNNER_TOKEN;
  const runnerHeaders: Record<string, string> = runnerToken ? { "x-chorux-runner": runnerToken } : {};

  async function request<T>(path: string, method = "GET", input?: unknown, exclusive = false): Promise<T> {
    const response = await fetch(url + path, {
      method, signal, redirect: "error",
      headers: {
        ...runnerHeaders, ...(input !== undefined ? { "content-type": "application/json" } : {}),
        ...(exclusive ? { "x-chorux-start-exclusively": "1" } : {}),
      },
      ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
    });
    const data = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status} from Chorux.`);
    return data;
  }

  const session = (path: string, includeMessages = false) => request<SessionView>(path + (includeMessages ? "" : "?view=meta"));
  function display(view: SessionView): void {
    serial({
      sessionId: view.session.id, running: view.running, cursor: view.sequence,
      work: view.work && { id: view.work.id, kind: view.work.kind, state: view.work.state },
      result: view.summary && {
        reason: view.summary.reason, durationMs: view.summary.durationMs, finishedAt: view.summary.finishedAt,
        failure: view.summary.failure, usage: view.summary.usage,
        checks: view.summary.checks.map((check) => ({ kind: check.kind, passed: check.passed })),
      },
    });
  }

  let lastSessionId: string | undefined;
  let lastCursor = 0;

  async function follow(path: string, cursor = 0, sid?: string): Promise<number> {
    if (sid) lastSessionId = sid;
    lastCursor = cursor;
    let attempts = 0;
    while (!signal.aborted) {
      try {
        const response = await fetch(url + path + "/events", {
          signal, redirect: "error", headers: { ...runnerHeaders, ...(cursor ? { "Last-Event-ID": String(cursor) } : {}) },
        });
        if (!response.ok || !response.body) throw new Error(`Event stream returned HTTP ${response.status}.`);
        for await (const frame of frames(response.body)) {
          if (frame.event === "caught-up") {
            attempts = 0;
            const through = JSON.parse(frame.data) as { cursor: number; running?: boolean };
            if (through.running === false) {
              const snapshot = await session(path);
              if (!snapshot.running) {
                display(snapshot);
                return snapshot.summary && snapshot.summary.reason !== "done" ? 1 : 0;
              }
            }
            continue;
          }
          if (frame.event !== "chorux" || frame.id === undefined || frame.id <= cursor) continue;
          attempts = 0;
          cursor = frame.id;
          lastCursor = cursor;
          const event = JSON.parse(frame.data) as ChoruxEvent;
          if (values.json) serial({ cursor, event });
          else if (event.type === "message.delta") process.stdout.write(event.text);
          else if (event.type === "tool.start") process.stderr.write(`[${event.name}]\n`);
          else if (event.type === "error") process.stderr.write(event.message + "\n");
          if (event.type === "turn.end") {
            if (!values.json) process.stdout.write("\n");
            return event.reason === "done" ? 0 : 1;
          }
        }
        throw new Error("The event stream closed repeatedly.");
      } catch (error) {
        if (signal.aborted) throw error;
        if (++attempts > 5) throw error;
      }
      const baseDelay = 350 * Math.min(attempts + 1, 4);
      await Bun.sleep(Math.round(baseDelay * (0.75 + Math.random() * 0.5)));
    }
    signal.throwIfAborted();
    return 1;
  }

  try {
    if (action === "start") {
      if (values.session && values.cwd) throw new Error("Choose an existing session or a workspace path.");
      const text = values["prompt-file"] ? await readFile(resolve(values["prompt-file"]), "utf8") : args.join(" ");
      if (!text.trim()) throw new Error("Provide a task or --prompt-file.");
      const effort = values.effort?.trim() || undefined;
      if (effort && !["auto", "standard", "high", "xhigh"].includes(effort)) {
        throw new Error(`Invalid --effort "${effort}". Expected auto, standard, high, or xhigh.`);
      }
      const mode = values.mode?.trim() || undefined;
      if (mode && !["chat", "build"].includes(mode)) {
        throw new Error(`Invalid --mode "${mode}". Expected chat or build.`);
      }
      const id = values.session ?? (await request<Session>("/api/sessions", "POST", {
        cwd: resolve(values.cwd ?? process.cwd()),
        ...(effort ? { effort } : {}),
        ...(mode ? { mode } : {}),
      })).id;
      const path = idPath(id);
      const before = await session(path);
      if (before.running) throw new Error("This session already has an active run.");
      const sent = await request<{ started?: boolean }>(path + "/messages", "POST", {
        text,
        ...(effort ? { effort } : {}),
      }, true);
      if (values.detach || sent.started === false) { serial({ sessionId: id, ...sent }); return 0; }
      process.stderr.write(`Session ${id}\n`);
      return await follow(path, before.sequence, id);
    }

    const sid = args[0] ?? values.session;
    const path = idPath(sid);
    if (action === "stream") return await follow(path, integer(values.after, 0, "event cursor"), sid);
    if (action === "status") { display(await session(path)); return 0; }
    if (action === "cancel") {
      await request(path + "/abort", "POST");
      let value = await session(path);
      while (value.running) {
        await Bun.sleep(180);
        value = await session(path);
      }
      display(value);
      return 0;
    }
    if (action === "export") {
      const snapshot = await session(path, values.transcript);
      const events: Lifecycle[] = [];
      let after = 0;
      while (after < snapshot.sequence) {
        const next = await request<{ events: Lifecycle[]; cursor: number }>(path + "/run-events?after=" + after);
        events.push(...next.events.filter((event) => event.sequence <= snapshot.sequence));
        if (!next.events.length || next.cursor <= after) break;
        after = next.cursor;
      }
      serial({
        version: 1, sessionId: snapshot.session.id, cursor: snapshot.sequence, running: snapshot.running, events,
        work: snapshot.work && { id: snapshot.work.id, kind: snapshot.work.kind, state: snapshot.work.state },
        result: snapshot.summary && { reason: snapshot.summary.reason, durationMs: snapshot.summary.durationMs,
          usage: snapshot.summary.usage, failure: snapshot.summary.failure },
        ...(values.transcript ? { messages: snapshot.messages, modelRoutes: snapshot.modelRoutes } : {}),
      });
      return 0;
    }
    throw new Error(`Unknown command ${action}. Use --help.`);
  } catch (error) {
    if (signal.aborted && error instanceof Error && error.name === "TimeoutError" && lastSessionId) {
      throw new Error(`Timed out after ${seconds}s (session still running). Resume with: chorux stream ${lastSessionId} --after ${lastCursor}`);
    }
    throw error;
  } finally { process.removeListener("SIGINT", onInterrupt); }
}

try { process.exitCode = await main(); }
catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
