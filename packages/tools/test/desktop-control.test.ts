import { describe, expect, test } from "bun:test";
import {
  DesktopControlBatchStepSchema,
  DesktopControlSchema,
  DesktopControlTool,
  buildSetAxValueJxa,
  resolveRelativePoint,
  withAppLock,
} from "../src/desktop-control";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("withAppLock", () => {
  test("serializes same-app tasks in FIFO order despite varied delays", async () => {
    const events: string[] = [];
    const run = (label: string, ms: number) =>
      withAppLock("CapCut", async () => {
        events.push(`start:${label}`);
        await delay(ms);
        events.push(`end:${label}`);
        return label;
      });

    await Promise.all([run("a", 30), run("b", 5), run("c", 15)]);

    expect(events).toEqual([
      "start:a", "end:a",
      "start:b", "end:b",
      "start:c", "end:c",
    ]);
  });

  test("normalizes keys so differently-cased names share one lock", async () => {
    const events: string[] = [];
    const first = withAppLock("  iPhone Mirroring ", async () => {
      events.push("first:start");
      await delay(20);
      events.push("first:end");
    });
    const second = withAppLock("iphone mirroring", async () => {
      events.push("second:start");
      await delay(1);
      events.push("second:end");
    });
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  test("allows different apps to run concurrently", async () => {
    const events: string[] = [];
    const capcut = withAppLock("CapCut", async () => {
      events.push("capcut:start");
      await delay(40);
      events.push("capcut:end");
    });
    const finder = withAppLock("Finder", async () => {
      events.push("finder:start");
      await delay(5);
      events.push("finder:end");
    });
    await Promise.all([capcut, finder]);
    // Finder finishes while CapCut is still in flight.
    expect(events.indexOf("finder:end")).toBeLessThan(events.indexOf("capcut:end"));
    expect(events).toEqual(["capcut:start", "finder:start", "finder:end", "capcut:end"]);
  });

  test("returns the value, propagates errors and keeps the chain usable", async () => {
    await expect(withAppLock("CapCut", async () => 42)).resolves.toBe(42);
    await expect(withAppLock("CapCut", async () => {
      throw new Error("boom");
    })).rejects.toThrow("boom");
    await expect(withAppLock("CapCut", async () => "after")).resolves.toBe("after");
  });

  test("falls back to __desktop__ for empty keys and cleans the map entry", async () => {
    const order: string[] = [];
    const a = withAppLock("   ", async () => {
      order.push("a");
      await delay(10);
    });
    const b = withAppLock("", async () => {
      order.push("b");
    });
    await Promise.all([a, b]);
    expect(order).toEqual(["a", "b"]);

    // Entry is released: a fresh call must not wait on stale state.
    const started = Date.now();
    await withAppLock("   ", async () => undefined);
    expect(Date.now() - started).toBeLessThan(100);
  });
});

describe("buildSetAxValueJxa", () => {
  test("escapes quotes and newlines via JSON.stringify", () => {
    const js = buildSetAxValueJxa('Cap"Cut', 'AXTextField', 'na\nme "x"', 'a "b"\nline2\\');
    expect(js).toContain(JSON.stringify('Cap"Cut'));
    expect(js).toContain(JSON.stringify('AXTextField'));
    expect(js).toContain(JSON.stringify('na\nme "x"'));
    expect(js).toContain(JSON.stringify('a "b"\nline2\\'));
    // No raw newline inside the emitted string literal.
    expect(js).not.toContain('"a "b"');
    expect(js).toContain("const targetVal = ");
    expect(js).toContain("matches(el)");
    expect(js).toContain("el.value = targetVal");
  });

  test("never touches the cursor", () => {
    const js = buildSetAxValueJxa("Finder", "AXTextField", "Search", "hello");
    expect(js).not.toContain("click");
    expect(js).not.toContain("mouse");
    expect(js).toContain("JSON.stringify({ ok: false");
  });
});

describe("resolveRelativePoint", () => {
  const origin = { x: 100, y: 200 };
  const size = { width: 800, height: 600 };

  test("adds the offset to the window origin", () => {
    expect(resolveRelativePoint(origin, size, { x: 10, y: 20 })).toEqual({ x: 110, y: 220 });
  });

  test("clamps out-of-bounds offsets to the window bounds", () => {
    expect(resolveRelativePoint(origin, size, { x: 5000, y: 5000 })).toEqual({ x: 100 + 799, y: 200 + 599 });
  });

  test("clamps negative offsets to the window origin", () => {
    expect(resolveRelativePoint(origin, size, { x: -50, y: -50 })).toEqual({ x: 100, y: 200 });
  });

  test("does not clamp when the window size is unknown or degenerate", () => {
    expect(resolveRelativePoint(origin, undefined, { x: 5000, y: -50 })).toEqual({ x: 5100, y: 150 });
    expect(resolveRelativePoint(origin, { width: 0, height: 0 }, { x: 5000, y: 5000 })).toEqual({ x: 5100, y: 5200 });
  });
});

describe("DesktopControlSchema", () => {
  test("accepts set_ax_value", () => {
    const parsed = DesktopControlSchema.parse({
      action: "set_ax_value",
      app: "CapCut",
      role: "AXTextField",
      name: "Search",
      value: "timeline",
    });
    expect(parsed.action).toBe("set_ax_value");
  });

  test("accepts click with relative + app and defaults relative to false", () => {
    const rel = DesktopControlSchema.parse({ action: "click", x: 5, y: 6, app: "Finder", relative: true });
    expect(rel).toMatchObject({ relative: true, app: "Finder" });
    const plain = DesktopControlSchema.parse({ action: "click", x: 5, y: 6 });
    expect(plain).toMatchObject({ relative: false });
  });

  test("accepts a batch of 1 and 15 steps", () => {
    const one = DesktopControlSchema.parse({
      action: "batch",
      app: "CapCut",
      steps: [{ action: "wait_ms", ms: 10 }],
    });
    expect(one.action).toBe("batch");

    const fifteen = DesktopControlSchema.parse({
      action: "batch",
      steps: Array.from({ length: 15 }, () => ({ action: "wait_ms", ms: 10 })),
    });
    expect(fifteen.action === "batch" && fifteen.steps.length).toBe(15);
    expect(fifteen.action === "batch" && fifteen.stopOnError).toBe(true);
  });

  test("accepts every supported step kind", () => {
    const parsed = DesktopControlBatchStepSchema.array().parse([
      { action: "press_ax", role: "AXButton", name: "Play" },
      { action: "set_ax_value", role: "AXTextField", name: "Name", value: "" },
      { action: "click", x: 1, y: 2 },
      { action: "type_text", text: "hello" },
      { action: "keystroke", key: "s", modifiers: ["cmd"] },
      { action: "wait_ms", ms: 10_000 },
    ]);
    expect(parsed.map((step) => step.action)).toEqual([
      "press_ax", "set_ax_value", "click", "type_text", "keystroke", "wait_ms",
    ]);
  });

  test("rejects more than 15 steps and empty steps", () => {
    expect(() => DesktopControlSchema.parse({
      action: "batch",
      steps: Array.from({ length: 16 }, () => ({ action: "wait_ms", ms: 10 })),
    })).toThrow();
    expect(() => DesktopControlSchema.parse({ action: "batch", steps: [] })).toThrow();
  });

  test("rejects unknown step actions", () => {
    expect(() => DesktopControlSchema.parse({
      action: "batch",
      steps: [{ action: "screenshot_window" }],
    })).toThrow();
  });
});

describe("DesktopControlTool.riskFor", () => {
  test("treats new mutating actions as destructive-exec", () => {
    expect(DesktopControlTool.riskFor?.({ action: "set_ax_value" })).toBe("destructive-exec");
    expect(DesktopControlTool.riskFor?.({ action: "batch" })).toBe("destructive-exec");
  });

  test("treats inspect_tree as read-only", () => {
    expect(DesktopControlTool.riskFor?.({ action: "inspect_tree" })).toBe("read-only");
  });

  test("keeps existing mapping for other actions", () => {
    expect(DesktopControlTool.riskFor?.({ action: "click" })).toBe("destructive-exec");
    expect(DesktopControlTool.riskFor?.({ action: "list_windows" })).toBe("read-only");
    expect(DesktopControlTool.riskFor?.(null)).toBe("read-only");
  });
});
