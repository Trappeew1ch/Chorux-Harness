import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChoruxEvent } from "@chorux/core";
import { Storage } from "@chorux/storage";
import {
  PersistentShell, BackgroundProcesses, FileStateTracker, PermissionGate, WaitTool, type ToolContext,
} from "../src";

function makeContext(opts?: { cwd?: string; signal?: AbortSignal; readOnlyRun?: boolean }) {
  const dir = opts?.cwd ?? mkdtempSync(join(tmpdir(), "chorux-wait-test-"));
  const tmp = join(dir, ".tmp");
  mkdirSync(tmp, { recursive: true });
  const storage = new Storage(":memory:");
  const session = storage.createSession({ cwd: dir });
  const events: ChoruxEvent[] = [];
  let steered = false;
  const listeners = new Set<() => void>();
  const ctx: ToolContext = {
    sessionId: session.id,
    cwd: dir,
    signal: opts?.signal ?? new AbortController().signal,
    storage,
    emit: (ev) => events.push(ev),
    fileState: new FileStateTracker(storage, session.id),
    permissions: new PermissionGate("auto"),
    planMode: { active: false },
    shell: new PersistentShell(dir),
    background: new BackgroundProcesses(tmp),
    tmpDir: tmp,
    readOnlyRun: opts?.readOnlyRun,
    onSteering: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    hasSteering: () => steered,
  };
  const triggerSteer = () => {
    steered = true;
    for (const cb of listeners) cb();
  };
  return { dir, storage, ctx, events, triggerSteer };
}

describe("WaitTool (zero-token sleeping & polling)", () => {
  test("sleeps for requested duration, emits waiting phase, and is dynamically read-only for sleep/file/url", async () => {
    const { dir, storage, ctx, events } = makeContext();
    try {
      expect(WaitTool.riskFor?.({ seconds: 5 })).toBe("read-only");
      expect(WaitTool.riskFor?.({ check_command: "echo hi" })).toBe("destructive-exec");

      const res = await WaitTool.execute({ seconds: 0.05 as never, reason: "Cooldown test" }, ctx);
      expect(res.isError).toBeUndefined();
      expect(res.content).toContain("0 tokens spent");
      expect(res.content).toContain("Cooldown test");
      const waitingEv = events.find((e) => e.type === "run.progress" && e.progress.phase === "waiting");
      expect(waitingEv).toBeTruthy();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wakes immediately when user steering arrives mid-sleep", async () => {
    const { dir, storage, ctx, triggerSteer } = makeContext();
    try {
      const started = Date.now();
      setTimeout(() => triggerSteer(), 35);
      const res = await WaitTool.execute({ seconds: 30, reason: "Long pause" }, ctx);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(2000);
      expect(res.isError).toBeUndefined();
      expect(res.content).toContain("new user instructions arrived");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("watches file creation and file change at zero tokens", async () => {
    const { dir, storage, ctx } = makeContext();
    try {
      const target = join(dir, "ready.txt");
      setTimeout(() => writeFileSync(target, "v1\n"), 40);
      const appear = await WaitTool.execute({ file_path: "ready.txt", poll_seconds: 0.02, seconds: 5 }, ctx);
      expect(appear.isError).toBeUndefined();
      expect(appear.content).toContain("File appeared");

      setTimeout(() => writeFileSync(target, "v2 longer\n"), 45);
      const changed = await WaitTool.execute({ file_path: "ready.txt", watch_change: true, poll_seconds: 0.02, seconds: 5 }, ctx);
      expect(changed.isError).toBeUndefined();
      expect(changed.content).toContain("File updated");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("polls url until healthy and supports check_command + readOnlyRun guard", async () => {
    const { dir, storage, ctx } = makeContext();
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        if (hits < 2) return new Response("booting", { status: 503 });
        return new Response("ok", { status: 200 });
      },
    });
    try {
      const urlRes = await WaitTool.execute({
        url: `http://127.0.0.1:${server.port}/health`,
        poll_seconds: 0.02,
        seconds: 5,
      }, ctx);
      expect(urlRes.isError).toBeUndefined();
      expect(urlRes.content).toContain("HTTP 200");

      const cmdRes = await WaitTool.execute({
        check_command: "echo done_check",
        poll_seconds: 0.02,
        seconds: 5,
      }, ctx);
      expect(cmdRes.isError).toBeUndefined();
      expect(cmdRes.content).toContain("done_check");

      const ro = makeContext({ cwd: dir, readOnlyRun: true });
      try {
        const denied = await WaitTool.execute({ check_command: "echo x" }, ro.ctx);
        expect(denied.isError).toBe(true);
      } finally {
        ro.storage.close();
      }
    } finally {
      server.stop(true);
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
