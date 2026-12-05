import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDLE_PTY_TTL_MS, PtyManager } from "../src/pty";

const dirs: string[] = [];
const managers: PtyManager[] = [];

function makeCwd(): string {
  const d = mkdtempSync(join(tmpdir(), "chorux-pty-"));
  dirs.push(d);
  return d;
}

function makeManager(opts?: { idleTtlMs?: number; idleSweepIntervalMs?: number }): PtyManager {
  const mgr = new PtyManager(opts);
  managers.push(mgr);
  return mgr;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

afterEach(() => {
  while (managers.length) managers.pop()!.disposeAll();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("PtyManager idle TTL", () => {
  test("defaults to a 45 minute idle TTL", () => {
    expect(IDLE_PTY_TTL_MS).toBe(45 * 60_000);
  });

  test("reaps an alive listener-less PTY once the idle TTL elapses", async () => {
    const mgr = makeManager({ idleTtlMs: 120, idleSweepIntervalMs: 20 });
    const info = mgr.start({ cwd: makeCwd(), command: "sleep 30" });
    expect(info.alive).toBe(true);
    expect(mgr.get(info.id)?.alive).toBe(true);

    await sleep(400);

    expect(mgr.get(info.id)).toBeUndefined();
  }, 10_000);

  test("keeps an alive PTY with an active subscriber", async () => {
    const mgr = makeManager({ idleTtlMs: 100, idleSweepIntervalMs: 20 });
    const info = mgr.start({ cwd: makeCwd(), command: "sleep 30" });
    const unsubscribe = mgr.subscribe(info.id, () => {});
    expect(unsubscribe).toBeDefined();

    await sleep(300);
    expect(mgr.get(info.id)?.alive).toBe(true);

    unsubscribe?.();
    await sleep(400);
    expect(mgr.get(info.id)).toBeUndefined();
  }, 10_000);

  test("write and resize refresh lastActivityAt so an idle-but-active PTY survives", async () => {
    const mgr = makeManager({ idleTtlMs: 250, idleSweepIntervalMs: 20 });
    const info = mgr.start({ cwd: makeCwd(), command: "sleep 30" });

    for (let i = 0; i < 4; i++) {
      await sleep(80);
      if (!mgr.get(info.id)) break;
      mgr.write(info.id, "echo pty-keepalive\n");
      mgr.resize(info.id, 120, 40);
    }
    expect(mgr.get(info.id)?.alive).toBe(true);

    await sleep(500);
    expect(mgr.get(info.id)).toBeUndefined();
  }, 10_000);

  test("close() and disposeAll() clear reaper timers and stop the sweep", async () => {
    const mgr = makeManager({ idleTtlMs: 60_000, idleSweepIntervalMs: 20 });
    const a = mgr.start({ cwd: makeCwd(), command: "sleep 30" });
    const b = mgr.start({ cwd: makeCwd(), command: "sleep 30" });

    expect(mgr.close(a.id)).toBe(true);
    expect(mgr.get(a.id)).toBeUndefined();

    mgr.disposeAll();
    expect(mgr.list()).toHaveLength(0);
    expect(mgr.get(b.id)).toBeUndefined();
    // Re-starting after disposeAll boots the sweep again rather than leaking a dead timer.
    const c = mgr.start({ cwd: makeCwd(), command: "sleep 30" });
    expect(mgr.get(c.id)?.alive).toBe(true);
  }, 10_000);
});
