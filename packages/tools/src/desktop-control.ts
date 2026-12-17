import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Risk, ToolResult } from "@chorux/core";
import type { ToolDefinition } from "./index";
import { getSharedNativeAXClient, resolveNativeAxHelperPath } from "./computer/native-ax-client";
import { checkToolPermission, execCommand, formatMacTccError } from "./mac-automation";
import { screenCaptureAllowed } from "./screenshots";

const ACCESSIBILITY_HINT =
  "macOS Accessibility permission is required. Open System Settings -> Privacy & Security -> Accessibility and grant access.";

/**
 * Per-app async mutex: operations targeting the same app serialize strictly in
 * FIFO order, while operations on different apps run concurrently. The map
 * entry is dropped once its tail settles.
 */
const appLocks = new Map<string, Promise<void>>();

export async function withAppLock<T>(appKey: string, fn: () => Promise<T>): Promise<T> {
  const key = String(appKey ?? "").trim().toLowerCase() || "__desktop__";
  const previous = appLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => tail);
  appLocks.set(key, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (appLocks.get(key) === chained) appLocks.delete(key);
  }
}

/**
 * Translate a window-relative offset into a screen point, clamped inside the
 * window bounds when a usable window size is known.
 */
export function resolveRelativePoint(
  origin: { x: number; y: number },
  size: { width: number; height: number } | undefined,
  offset: { x: number; y: number },
): { x: number; y: number } {
  const clamp = (value: number, lo: number, hi: number) => Math.min(Math.max(value, lo), hi);
  const x = origin.x + offset.x;
  const y = origin.y + offset.y;
  if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
    return { x, y };
  }
  return {
    x: clamp(x, origin.x, origin.x + Math.max(0, size.width - 1)),
    y: clamp(y, origin.y, origin.y + Math.max(0, size.height - 1)),
  };
}

async function axIsTrusted(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    const { dlopen } = await import("bun:ffi");
    const lib = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", {
      AXIsProcessTrusted: { args: [], returns: "bool" },
    });
    try {
      return Boolean(lib.symbols.AXIsProcessTrusted());
    } finally {
      lib.close();
    }
  } catch {
    return false;
  }
}

async function checkPng(path: string): Promise<void> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (info.size > 8 * 1024 * 1024) throw new Error("The screenshot exceeds 8 MB.");
    const header = Buffer.alloc(8);
    const read = await file.read(header, 0, header.length, 0);
    if (read.bytesRead !== 8 || header.toString("hex") !== "89504e470d0a1a0a") {
      throw new Error("screencapture did not produce a valid PNG image.");
    }
  } finally {
    await file.close();
  }
}

function buildInspectTreeJxa(appName: string | undefined, maxDepth: number, maxNodes: number): string {
  return `(() => {
  const se = Application("System Events");
  const targetName = ${JSON.stringify(appName ?? null)};
  let proc = null;
  if (targetName) {
    const matches = se.processes.whose({ name: targetName })();
    proc = matches[0] || se.processes().find(p => {
      try { return String(p.name()).toLowerCase() === targetName.toLowerCase(); } catch (e) { return false; }
    });
  } else {
    proc = se.processes.whose({ frontmost: true })()[0];
  }
  if (!proc) return JSON.stringify({ error: targetName ? "Application process not found: " + targetName : "No frontmost application found." });

  let count = 0;
  let truncated = false;
  const maxD = ${maxDepth};
  const maxN = ${maxNodes};

  function safe(fn, fallback) {
    try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  function walk(el, depth) {
    if (count >= maxN) { truncated = true; return null; }
    count++;
    const node = { role: safe(() => String(el.role()), "AXUnknown") };
    const name = safe(() => el.name(), "");
    if (name) node.name = String(name).slice(0, 140);
    const title = safe(() => el.title(), "");
    if (title && title !== name) node.title = String(title).slice(0, 140);
    const desc = safe(() => el.description(), "");
    if (desc) node.description = String(desc).slice(0, 140);
    const val = safe(() => el.value(), null);
    if (val !== null && val !== "" && typeof val !== "object") node.value = String(val).slice(0, 140);
    const pos = safe(() => el.position(), null);
    const sz = safe(() => el.size(), null);
    if (Array.isArray(pos) && pos.length === 2) node.position = [pos[0], pos[1]];
    if (Array.isArray(sz) && sz.length === 2) node.size = [sz[0], sz[1]];

    if (depth < maxD && count < maxN) {
      const children = safe(() => el.uiElements(), []);
      if (children && children.length) {
        const list = [];
        for (let i = 0; i < children.length; i++) {
          if (count >= maxN) { truncated = true; break; }
          const child = walk(children[i], depth + 1);
          if (child) list.push(child);
        }
        if (list.length) node.children = list;
      }
    } else if (depth >= maxD) {
      const children = safe(() => el.uiElements(), []);
      if (children && children.length) truncated = true;
    }
    return node;
  }

  const wins = safe(() => proc.windows(), []);
  const windows = [];
  for (let i = 0; i < wins.length && count < maxN; i++) {
    const w = walk(wins[i], 1);
    if (w) windows.push(w);
  }
  return JSON.stringify({
    app: safe(() => String(proc.name()), targetName || "unknown"),
    pid: safe(() => proc.unixId(), undefined),
    nodeCount: count,
    truncated,
    windows,
  });
})()`;
}

function buildListWindowsJxa(appName: string | undefined): string {
  return `(() => {
  const se = Application("System Events");
  const targetName = ${JSON.stringify(appName ?? null)};
  const procs = targetName
    ? se.processes().filter(p => { try { return String(p.name()).toLowerCase() === targetName.toLowerCase(); } catch (e) { return false; } })
    : se.processes.whose({ backgroundOnly: false })();

  function safe(fn, fallback) {
    try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  const out = [];
  for (let i = 0; i < procs.length && out.length < 100; i++) {
    const p = procs[i];
    const app = safe(() => String(p.name()), "");
    const wins = safe(() => p.windows(), []);
    for (let j = 0; j < wins.length && out.length < 100; j++) {
      const w = wins[j];
      const pos = safe(() => w.position(), null);
      const sz = safe(() => w.size(), null);
      out.push({
        app,
        title: safe(() => String(w.name() || w.title() || ""), "").slice(0, 200),
        position: Array.isArray(pos) && pos.length === 2 ? { x: pos[0], y: pos[1] } : undefined,
        size: Array.isArray(sz) && sz.length === 2 ? { width: sz[0], height: sz[1] } : undefined,
      });
    }
  }
  return JSON.stringify(out);
})()`;
}

function buildFindWindowIdJxa(appName: string | undefined): string {
  return `(() => {
  ObjC.import("CoreGraphics");
  ObjC.import("Foundation");
  const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
  const arr = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
  const target = ${JSON.stringify(appName ? appName.toLowerCase() : null)};
  const candidates = arr.filter(w => {
    if (w.kCGWindowLayer !== 0) return false;
    const owner = String(w.kCGWindowOwnerName || "").toLowerCase();
    if (target && owner !== target && !owner.includes(target)) return false;
    const b = w.kCGWindowBounds || {};
    return (b.Width || 0) > 10 && (b.Height || 0) > 40;
  });
  const chosen = candidates[0] || arr.find(w => w.kCGWindowLayer === 0 && (!target || String(w.kCGWindowOwnerName || "").toLowerCase().includes(target)));
  return JSON.stringify(chosen ? { id: chosen.kCGWindowNumber, owner: chosen.kCGWindowOwnerName } : null);
})()`;
}

function buildPressAxJxa(appName: string, role: string, name: string): string {
  return `(() => {
  const se = Application("System Events");
  const targetApp = ${JSON.stringify(appName)};
  const proc = se.processes.whose({ name: targetApp })()[0] || se.processes().find(p => {
    try { return String(p.name()).toLowerCase() === targetApp.toLowerCase(); } catch (e) { return false; }
  });
  if (!proc) return JSON.stringify({ ok: false, error: "Application process not found: " + targetApp });

  const wantRole = ${JSON.stringify(role.toLowerCase())};
  const wantName = ${JSON.stringify(name.toLowerCase())};
  let visited = 0;

  function safe(fn, fallback) {
    try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  function matches(el) {
    const r = String(safe(() => el.role(), "")).toLowerCase();
    const roleMatch = r === wantRole || r === "ax" + wantRole || r.replace(/^ax/, "") === wantRole;
    if (!roleMatch) return false;
    const labels = [
      safe(() => el.name(), ""),
      safe(() => el.title(), ""),
      safe(() => el.description(), ""),
      safe(() => el.value(), ""),
    ].map(x => String(x || "").toLowerCase());
    return labels.some(l => l === wantName);
  }

  function findAndPress(el, depth) {
    if (visited >= 600 || depth > 8) return null;
    visited++;
    if (matches(el)) {
      const pressed = safe(() => { el.actions["AXPress"].perform(); return true; }, false)
        || safe(() => { el.click(); return true; }, false);
      if (pressed) return { ok: true, role: String(safe(() => el.role(), "")), name: String(safe(() => el.name() || el.title() || "", "")) };
    }
    const children = safe(() => el.uiElements(), []);
    for (let i = 0; i < children.length && visited < 600; i++) {
      const hit = findAndPress(children[i], depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  const wins = safe(() => proc.windows(), []);
  for (let i = 0; i < wins.length; i++) {
    const res = findAndPress(wins[i], 0);
    if (res) return JSON.stringify(res);
  }
  const menuItems = safe(() => proc.menuBars[0].entireContents(), []);
  for (let i = 0; i < menuItems.length && visited < 800; i++) {
    visited++;
    if (matches(menuItems[i])) {
      const ok = safe(() => { menuItems[i].actions["AXPress"].perform(); return true; }, false)
        || safe(() => { menuItems[i].click(); return true; }, false);
      if (ok) return JSON.stringify({ ok: true, role: String(safe(() => menuItems[i].role(), "")), name: String(safe(() => menuItems[i].name(), "")) });
    }
  }
  return JSON.stringify({ ok: false, error: "Matching UI element not found (" + ${JSON.stringify(role)} + ": " + ${JSON.stringify(name)} + ")." });
})()`;
}

/** Build JXA that sets an accessibility element's value without moving the cursor. */
export function buildSetAxValueJxa(appName: string, role: string, name: string, value: string): string {
  return `(() => {
  const se = Application("System Events");
  const targetApp = ${JSON.stringify(appName)};
  const targetVal = ${JSON.stringify(value)};
  const proc = se.processes.whose({ name: targetApp })()[0] || se.processes().find(p => {
    try { return String(p.name()).toLowerCase() === targetApp.toLowerCase(); } catch (e) { return false; }
  });
  if (!proc) return JSON.stringify({ ok: false, error: "Application process not found: " + targetApp });

  const wantRole = ${JSON.stringify(role.toLowerCase())};
  const wantName = ${JSON.stringify(name.toLowerCase())};
  let visited = 0;

  function safe(fn, fallback) {
    try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  function matches(el) {
    const r = String(safe(() => el.role(), "")).toLowerCase();
    const roleMatch = r === wantRole || r === "ax" + wantRole || r.replace(/^ax/, "") === wantRole;
    if (!roleMatch) return false;
    const labels = [
      safe(() => el.name(), ""),
      safe(() => el.title(), ""),
      safe(() => el.description(), ""),
    ].map(x => String(x || "").toLowerCase());
    return labels.some(l => l === wantName);
  }

  function findAndSet(el, depth) {
    if (visited >= 600 || depth > 8) return null;
    visited++;
    if (matches(el)) {
      const ok = safe(() => { el.value = targetVal; return true; }, false);
      const applied = String(safe(() => el.value(), "") ?? "");
      return ok
        ? { ok: true, role: String(safe(() => el.role(), "")), name: String(safe(() => el.name() || el.title() || "", "")), value: applied }
        : { ok: false, error: "Element does not accept a value." };
    }
    const children = safe(() => el.uiElements(), []);
    for (let i = 0; i < children.length && visited < 600; i++) {
      const hit = findAndSet(children[i], depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  const wins = safe(() => proc.windows(), []);
  for (let i = 0; i < wins.length; i++) {
    const res = findAndSet(wins[i], 0);
    if (res) return JSON.stringify(res);
  }
  return JSON.stringify({ ok: false, error: "Matching UI element not found (" + ${JSON.stringify(role)} + ": " + ${JSON.stringify(name)} + ")." });
})()`;
}

/** Build JXA that reads the frontmost window bounds of an app. */
function buildFrontWindowBoundsJxa(appName: string): string {
  return `(() => {
  const se = Application("System Events");
  const targetName = ${JSON.stringify(appName)};
  const proc = se.processes.whose({ name: targetName })()[0] || se.processes().find(p => {
    try { return String(p.name()).toLowerCase() === targetName.toLowerCase(); } catch (e) { return false; }
  });
  if (!proc) return JSON.stringify({ error: "Application process not found: " + targetName });

  function safe(fn, fallback) {
    try { const v = fn(); return v === undefined || v === null ? fallback : v; } catch (e) { return fallback; }
  }

  const win = safe(() => proc.windows()[0], null);
  if (!win) return JSON.stringify({ error: "No window found for " + targetName + "." });
  const pos = safe(() => win.position(), null);
  const sz = safe(() => win.size(), null);
  return JSON.stringify({
    app: safe(() => String(proc.name()), targetName),
    title: safe(() => String(win.name() || win.title() || ""), ""),
    position: Array.isArray(pos) && pos.length === 2 ? { x: pos[0], y: pos[1] } : null,
    size: Array.isArray(sz) && sz.length === 2 ? { width: sz[0], height: sz[1] } : null,
  });
})()`;
}

type AxElementHit = { ok?: boolean; error?: string; role?: string; name?: string; value?: string };
type FrontWindowBounds = { title?: string; position?: { x?: number; y?: number } | null; size?: { width?: number; height?: number } | null };

const KEY_CODES: Record<string, number> = {
  return: 36, enter: 36,
  tab: 48,
  space: 49,
  delete: 51, backspace: 51,
  escape: 53, esc: 53,
  left: 123, arrowleft: 123,
  right: 124, arrowright: 124,
  down: 125, arrowdown: 125,
  up: 126, arrowup: 126,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  forwarddelete: 117,
};

const MODIFIER_MAP: Record<string, string> = {
  cmd: "command down", command: "command down", meta: "command down",
  shift: "shift down",
  ctrl: "control down", control: "control down",
  opt: "option down", option: "option down", alt: "option down",
};

const PYTHON_CLICK_SCRIPT = `
import sys
x = float(sys.argv[1])
y = float(sys.argv[2])
btn = sys.argv[3]
clicks = int(sys.argv[4])

try:
    import Quartz
    down = Quartz.kCGEventRightMouseDown if btn == "right" else Quartz.kCGEventLeftMouseDown
    up = Quartz.kCGEventRightMouseUp if btn == "right" else Quartz.kCGEventLeftMouseUp
    mouse_btn = Quartz.kCGMouseButtonRight if btn == "right" else Quartz.kCGMouseButtonLeft
    for i in range(1, clicks + 1):
        ev_down = Quartz.CGEventCreateMouseEvent(None, down, (x, y), mouse_btn)
        ev_up = Quartz.CGEventCreateMouseEvent(None, up, (x, y), mouse_btn)
        Quartz.CGEventSetIntegerValueField(ev_down, Quartz.kCGMouseEventClickState, i)
        Quartz.CGEventSetIntegerValueField(ev_up, Quartz.kCGMouseEventClickState, i)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_down)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_up)
except ImportError:
    import ctypes
    cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    class CGPoint(ctypes.Structure):
        _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]
    cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
    cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
    cg.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
    cg.CGEventSetIntegerValueField.restype = None
    cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
    cg.CGEventPost.restype = None
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    down = 3 if btn == "right" else 1
    up = 4 if btn == "right" else 2
    mouse_btn = 1 if btn == "right" else 0
    kCGMouseEventClickState = 1
    kCGHIDEventTap = 0
    pt = CGPoint(x, y)
    for i in range(1, clicks + 1):
        ev_down = cg.CGEventCreateMouseEvent(None, down, pt, mouse_btn)
        ev_up = cg.CGEventCreateMouseEvent(None, up, pt, mouse_btn)
        cg.CGEventSetIntegerValueField(ev_down, kCGMouseEventClickState, i)
        cg.CGEventSetIntegerValueField(ev_up, kCGMouseEventClickState, i)
        cg.CGEventPost(kCGHIDEventTap, ev_down)
        cg.CGEventPost(kCGHIDEventTap, ev_up)
        cf.CFRelease(ev_down)
        cf.CFRelease(ev_up)
`;

export const DesktopControlBatchStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("press_ax"),
    role: z.string().trim().min(1).max(80).describe("Accessibility role, e.g. AXButton or button"),
    name: z.string().trim().min(1).max(200).describe("Accessibility element name, title, or label"),
  }),
  z.object({
    action: z.literal("set_ax_value"),
    role: z.string().trim().min(1).max(80).describe("Accessibility role, e.g. AXTextField or text field"),
    name: z.string().trim().min(1).max(200).describe("Accessibility element name, title, or label"),
    value: z.string().max(4000).describe("Value to assign to the element"),
  }),
  z.object({
    action: z.literal("click"),
    x: z.number().min(0).max(20_000).describe("Screen X coordinate, or window-relative X offset when relative"),
    y: z.number().min(0).max(20_000).describe("Screen Y coordinate, or window-relative Y offset when relative"),
    button: z.enum(["left", "right"]).optional().default("left"),
    clicks: z.number().int().min(1).max(3).optional().default(1),
    relative: z.boolean().optional().default(false).describe("Treat x/y as offsets inside the target window"),
  }),
  z.object({
    action: z.literal("type_text"),
    text: z.string().min(1).max(2000).describe("Text to type via System Events"),
  }),
  z.object({
    action: z.literal("keystroke"),
    key: z.string().trim().min(1).max(40).describe("Key or named key (e.g. 's', 'Return', 'Escape', 'Tab')"),
    modifiers: z.array(z.string().trim().min(1).max(20)).max(4).optional().describe("Modifier keys e.g. ['cmd', 'shift']"),
  }),
  z.object({
    action: z.literal("wait_ms"),
    ms: z.number().int().min(10).max(10_000).describe("Pause in milliseconds before the next step"),
  }),
]);

export const DesktopControlSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("inspect_tree"),
    app: z.string().trim().min(1).max(200).optional().describe("Target application name (defaults to frontmost app)"),
    maxDepth: z.number().int().min(1).max(4).optional().describe("Maximum accessibility tree depth (<= 4)"),
    maxNodes: z.number().int().min(1).max(120).optional().describe("Maximum nodes returned (<= 120)"),
  }),
  z.object({
    action: z.literal("list_windows"),
    app: z.string().trim().min(1).max(200).optional().describe("Optional application name filter"),
  }),
  z.object({
    action: z.literal("screenshot_window"),
    app: z.string().trim().min(1).max(200).optional().describe("Target application window to capture (defaults to frontmost window)"),
  }),
  z.object({
    action: z.literal("click"),
    x: z.number().min(0).max(20_000).describe("Screen X coordinate in points, or window-relative X offset when relative"),
    y: z.number().min(0).max(20_000).describe("Screen Y coordinate in points, or window-relative Y offset when relative"),
    button: z.enum(["left", "right"]).optional().default("left"),
    clicks: z.number().int().min(1).max(3).optional().default(1),
    app: z.string().trim().min(1).max(200).optional().describe("Window owner app used to resolve relative coordinates"),
    relative: z.boolean().optional().default(false).describe("Treat x/y as offsets inside the frontmost window of app"),
  }),
  z.object({
    action: z.literal("press_ax"),
    app: z.string().trim().min(1).max(200).describe("Target application name"),
    role: z.string().trim().min(1).max(80).describe("Accessibility role, e.g. AXButton or button"),
    name: z.string().trim().min(1).max(200).describe("Accessibility element name, title, or label"),
  }),
  z.object({
    action: z.literal("set_ax_value"),
    app: z.string().trim().min(1).max(200).describe("Target application name"),
    role: z.string().trim().min(1).max(80).describe("Accessibility role, e.g. AXTextField or text field"),
    name: z.string().trim().min(1).max(200).describe("Accessibility element name, title, or label"),
    value: z.string().max(4000).describe("Value to assign to the element"),
  }),
  z.object({
    action: z.literal("type_text"),
    text: z.string().min(1).max(2000).describe("Text to type via System Events"),
    app: z.string().trim().min(1).max(200).optional().describe("Optional app to activate before typing"),
  }),
  z.object({
    action: z.literal("keystroke"),
    key: z.string().trim().min(1).max(40).describe("Key or named key (e.g. 's', 'Return', 'Escape', 'Tab')"),
    modifiers: z.array(z.string().trim().min(1).max(20)).max(4).optional().describe("Modifier keys e.g. ['cmd', 'shift']"),
    app: z.string().trim().min(1).max(200).optional().describe("Optional app to activate before keystroke"),
  }),
  z.object({
    action: z.literal("batch"),
    app: z.string().trim().min(1).max(200).optional().describe("Target app for accessibility steps; all steps run under one per-app lock"),
    stopOnError: z.boolean().optional().default(true).describe("Stop at the first failing step (default true)"),
    steps: z.array(DesktopControlBatchStepSchema).min(1).max(15).describe("Ordered steps (1-15), executed sequentially"),
  }),
]);

const UI_INPUT_ACTIONS = new Set(["click", "press_ax", "set_ax_value", "type_text", "keystroke", "batch"]);

type ClickInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "click" }>;
type PressAxInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "press_ax" }>;
type SetAxValueInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "set_ax_value" }>;
type TypeTextInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "type_text" }>;
type KeystrokeInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "keystroke" }>;
type BatchInput = Extract<z.infer<typeof DesktopControlSchema>, { action: "batch" }>;
type BatchStep = z.infer<typeof DesktopControlBatchStepSchema>;
type BatchStepResult = { action: BatchStep["action"]; ok: boolean; summary: string };
type ActionContext = Parameters<ToolDefinition<typeof DesktopControlSchema>["execute"]>[1];

function resolveNativeExecOpts(ctx: ActionContext) {
  const cfg = ctx.getComputerConfig?.();
  const allowDrive = cfg?.allowDrive ?? false;
  const rawMode = cfg?.inputMode ?? "background";
  const mode = rawMode === "drive" && !allowDrive ? "background" : rawMode;
  return { mode, allowDrive, excludedApps: cfg?.excludedApps };
}

async function runClick(input: ClickInput, ctx: ActionContext): Promise<ToolResult> {
  const useNative = Boolean(ctx.computerFlags?.isEnabled("nativeAX") && resolveNativeAxHelperPath());
  let x = input.x;
  let y = input.y;
  let suffix = "";
  if (input.relative) {
    if (!input.app) {
      return { content: "click with relative=true requires app so the target window can be resolved.", isError: true };
    }
    if (useNative) {
      const client = getSharedNativeAXClient();
      const { excludedApps } = resolveNativeExecOpts(ctx);
      const wins = await client.listWindows({ app: input.app, excludedApps }, ctx.signal);
      const w = wins.windows[0];
      if (!w) return { content: `No frontmost window found for ${input.app}.`, isError: true };
      const point = resolveRelativePoint({ x: w.bounds.x, y: w.bounds.y }, { width: w.bounds.width, height: w.bounds.height }, { x: input.x, y: input.y });
      x = point.x;
      y = point.y;
      suffix = ` relative to ${input.app} window at (${w.bounds.x}, ${w.bounds.y})`;
    } else {
      const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildFrontWindowBoundsJxa(input.app)], {
        cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
      });
      if (res.exitCode !== 0 || res.timedOut) {
        const raw = res.stderr.trim() || `Could not read window bounds for ${input.app} (exit ${res.exitCode}).`;
        return { content: formatMacTccError(raw) ?? raw, isError: true };
      }
      let bounds: FrontWindowBounds | undefined;
      try {
        bounds = JSON.parse(res.stdout.trim()) as FrontWindowBounds;
      } catch {
        return { content: `Could not parse window bounds for ${input.app}.`, isError: true };
      }
      if (!bounds || !bounds.position) {
        return { content: `No frontmost window found for ${input.app}.`, isError: true };
      }
      const origin = { x: bounds.position.x ?? 0, y: bounds.position.y ?? 0 };
      const size = bounds.size && typeof bounds.size.width === "number" && typeof bounds.size.height === "number"
        ? { width: bounds.size.width, height: bounds.size.height }
        : undefined;
      const point = resolveRelativePoint(origin, size, { x: input.x, y: input.y });
      x = point.x;
      y = point.y;
      suffix = ` relative to ${input.app} window at (${origin.x}, ${origin.y})`;
    }
  }
  if (useNative) {
    const client = getSharedNativeAXClient();
    const { mode, allowDrive, excludedApps } = resolveNativeExecOpts(ctx);
    const btn = input.button ?? "left";
    const cnt = input.clicks ?? 1;
    const cmd = `click ${Math.round(x)} ${Math.round(y)} ${btn}${cnt > 1 ? ` x${cnt}` : ""}`;
    const res = await client.perform({ mode, allowDrive, app: input.app, command: cmd, excludedApps }, ctx.signal);
    return { content: `Clicked ${btn} (${cnt}x) at (${x}, ${y})${suffix} via ${res.via}.` };
  }
  const res = await execCommand("/usr/bin/python3", [
    "-c", PYTHON_CLICK_SCRIPT,
    String(x), String(y), input.button ?? "left", String(input.clicks ?? 1),
  ], { cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal });
  if (res.exitCode !== 0 || res.timedOut) {
    return { content: res.stderr.trim() || `click failed (exit ${res.exitCode})`, isError: true };
  }
  return { content: `Clicked ${input.button ?? "left"} (${input.clicks ?? 1}x) at (${x}, ${y})${suffix}.` };
}

async function runPressAx(input: PressAxInput, ctx: ActionContext): Promise<ToolResult> {
  const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildPressAxJxa(input.app, input.role, input.name)], {
    cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
  });
  if (res.exitCode !== 0 || res.timedOut) {
    const raw = res.stderr.trim() || `press_ax failed (exit ${res.exitCode})`;
    return { content: formatMacTccError(raw) ?? raw, isError: true };
  }
  const out = res.stdout.trim();
  try {
    const parsed = JSON.parse(out) as { ok?: boolean; error?: string; role?: string; name?: string };
    if (!parsed.ok) return { content: parsed.error || "Could not press accessibility element.", isError: true };
    return { content: `Pressed ${parsed.role ?? input.role} "${parsed.name ?? input.name}" in ${input.app}.` };
  } catch {
    return { content: out || `Pressed element in ${input.app}.` };
  }
}

async function runSetAxValue(input: SetAxValueInput, ctx: ActionContext): Promise<ToolResult> {
  const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildSetAxValueJxa(input.app, input.role, input.name, input.value)], {
    cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
  });
  if (res.exitCode !== 0 || res.timedOut) {
    const raw = res.stderr.trim() || `set_ax_value failed (exit ${res.exitCode})`;
    return { content: formatMacTccError(raw) ?? raw, isError: true };
  }
  const out = res.stdout.trim();
  try {
    const parsed = JSON.parse(out) as AxElementHit;
    if (!parsed.ok) return { content: parsed.error || "Could not set accessibility element value.", isError: true };
    return { content: `Set ${parsed.role || input.role} "${parsed.name || input.name}" in ${input.app} to ${input.value.length} character(s).` };
  } catch {
    return { content: out || `Set value in ${input.app}.` };
  }
}

async function runTypeText(input: TypeTextInput, ctx: ActionContext): Promise<ToolResult> {
  if (ctx.computerFlags?.isEnabled("nativeAX") && resolveNativeAxHelperPath()) {
    const client = getSharedNativeAXClient();
    const { mode, allowDrive, excludedApps } = resolveNativeExecOpts(ctx);
    const res = await client.perform({
      mode,
      allowDrive,
      app: input.app,
      command: `type ${JSON.stringify(input.text)}`,
      excludedApps,
    }, ctx.signal);
    return { content: `Typed ${input.text.length} character(s)${input.app ? ` into ${input.app}` : ""} via ${res.via}.` };
  }
  const jxa = `(() => {
  ${input.app ? `Application(${JSON.stringify(input.app)}).activate(); delay(0.15);` : ""}
  const se = Application("System Events");
  se.keystroke(${JSON.stringify(input.text)});
  return "ok";
})()`;
  const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
    cwd: ctx.cwd, timeoutMs: 10_000, signal: ctx.signal,
  });
  if (res.exitCode !== 0 || res.timedOut) {
    const raw = res.stderr.trim() || `type_text failed (exit ${res.exitCode})`;
    return { content: formatMacTccError(raw) ?? raw, isError: true };
  }
  return { content: `Typed ${input.text.length} character(s)${input.app ? ` into ${input.app}` : ""}.` };
}

function buildKeystrokeCall(key: string, modifiers: string[]): { sendCall?: string; error?: string } {
  const mods: string[] = [];
  for (const rawMod of modifiers) {
    const mapped = MODIFIER_MAP[rawMod.toLowerCase()];
    if (!mapped) {
      return { error: `Unsupported modifier "${rawMod}". Use cmd, shift, ctrl, or opt.` };
    }
    if (!mods.includes(mapped)) mods.push(mapped);
  }
  const code = KEY_CODES[key.toLowerCase()];
  const usingClause = mods.length ? `, { using: ${JSON.stringify(mods)} }` : "";
  if (code !== undefined) return { sendCall: `se.keyCode(${code}${usingClause});` };
  if (key.length === 1) return { sendCall: `se.keystroke(${JSON.stringify(key)}${usingClause});` };
  return { error: `Unknown key "${key}". Pass a single character or named key (Return, Escape, Tab, Space, Backspace, Up, Down, Left, Right).` };
}

async function runKeystroke(input: KeystrokeInput, ctx: ActionContext): Promise<ToolResult> {
  if (ctx.computerFlags?.isEnabled("nativeAX") && resolveNativeAxHelperPath()) {
    const client = getSharedNativeAXClient();
    const { mode, allowDrive, excludedApps } = resolveNativeExecOpts(ctx);
    const combo = [...(input.modifiers ?? []), input.key.toLowerCase()].join("+");
    const res = await client.perform({
      mode,
      allowDrive,
      app: input.app,
      command: `press ${combo}`,
      excludedApps,
    }, ctx.signal);
    return { content: `Sent keystroke ${combo}${input.app ? ` to ${input.app}` : ""} via ${res.via}.` };
  }
  const { sendCall, error } = buildKeystrokeCall(input.key, input.modifiers ?? []);
  if (!sendCall) return { content: error || "Invalid keystroke.", isError: true };
  const jxa = `(() => {
  ${input.app ? `Application(${JSON.stringify(input.app)}).activate(); delay(0.15);` : ""}
  const se = Application("System Events");
  ${sendCall}
  return "ok";
})()`;
  const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxa], {
    cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
  });
  if (res.exitCode !== 0 || res.timedOut) {
    const raw = res.stderr.trim() || `keystroke failed (exit ${res.exitCode})`;
    return { content: formatMacTccError(raw) ?? raw, isError: true };
  }
  const combo = [...(input.modifiers ?? []), input.key].join("+");
  return { content: `Sent keystroke ${combo}${input.app ? ` to ${input.app}` : ""}.` };
}

/**
 * Run one batch step. Never throws for expected failures so the caller can
 * decide whether to stop; unexpected exceptions are converted to a failure.
 */
async function runBatchStep(step: BatchStep, app: string | undefined, ctx: ActionContext): Promise<BatchStepResult> {
  try {
    switch (step.action) {
      case "press_ax": {
        const res = await runPressAx({ action: "press_ax", app: app ?? "", role: step.role, name: step.name }, ctx);
        return { action: step.action, ok: !res.isError, summary: res.isError ? `${step.name}: ${res.content}` : `pressed ${step.role} "${step.name}"` };
      }
      case "set_ax_value": {
        const res = await runSetAxValue({ action: "set_ax_value", app: app ?? "", role: step.role, name: step.name, value: step.value }, ctx);
        return { action: step.action, ok: !res.isError, summary: res.isError ? `${step.name}: ${res.content}` : `set ${step.role} "${step.name}"` };
      }
      case "click": {
        const res = await runClick({
          action: "click",
          x: step.x,
          y: step.y,
          button: step.button ?? "left",
          clicks: step.clicks ?? 1,
          app,
          relative: step.relative ?? false,
        }, ctx);
        return { action: step.action, ok: !res.isError, summary: res.isError ? `${step.x},${step.y}: ${res.content}` : `clicked ${step.x},${step.y}` };
      }
      case "type_text": {
        const res = await runTypeText({ action: "type_text", text: step.text, app }, ctx);
        return { action: step.action, ok: !res.isError, summary: res.isError ? res.content : `typed ${step.text.length} char(s)` };
      }
      case "keystroke": {
        const res = await runKeystroke({ action: "keystroke", key: step.key, modifiers: step.modifiers, app }, ctx);
        const combo = [...(step.modifiers ?? []), step.key].join("+");
        return { action: step.action, ok: !res.isError, summary: res.isError ? `${combo}: ${res.content}` : `sent ${combo}` };
      }
      case "wait_ms": {
        await new Promise<void>((resolve) => setTimeout(resolve, step.ms));
        return { action: step.action, ok: true, summary: `waited ${step.ms}ms` };
      }
      default:
        return { action: (step as BatchStep).action, ok: false, summary: "Unsupported step." };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { action: step.action, ok: false, summary: msg };
  }
}

async function runBatch(input: BatchInput, ctx: ActionContext): Promise<ToolResult> {
  const stopOnError = input.stopOnError !== false;
  const results: BatchStepResult[] = [];
  let failed = false;
  for (const step of input.steps) {
    const result = await runBatchStep(step, input.app, ctx);
    results.push(result);
    if (!result.ok) {
      failed = true;
      if (stopOnError) break;
    }
  }
  const prefix = input.app ? `${input.app}: ` : "";
  const lines = results.map((r, index) => `${index + 1}. ${r.ok ? "ok" : "FAIL"} ${r.action} — ${r.summary}`);
  const header = `${prefix}batch ${results.length}/${input.steps.length} step(s)${failed ? " (stopped on error)" : " completed"}`;
  return { content: `${header}\n${lines.join("\n")}`, isError: failed };
}

export const DesktopControlTool: ToolDefinition<typeof DesktopControlSchema> = {
  name: "DesktopControl",
  description: "Inspect macOS accessibility UI trees, list visible windows, capture window screenshots, and perform approved UI actions (click with optional relative window coordinates, press_ax, set_ax_value, type_text, keystroke, batch up to 15 steps under per-app locks).",
  schema: DesktopControlSchema,
  risk: "destructive-exec",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action && UI_INPUT_ACTIONS.has(action) ? "destructive-exec" : "read-only";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    const isUiInput = UI_INPUT_ACTIONS.has(input.action);
    const isScreenshot = input.action === "screenshot_window";
    const risk: Risk = isUiInput ? "destructive-exec" : "read-only";
    const detail = "app" in input && input.app
      ? input.action === "batch"
        ? `${input.app} (${input.steps.length} step${input.steps.length === 1 ? "" : "s"})`
        : input.action === "set_ax_value"
          ? `${input.app} ${input.role}:${input.name}`
          : input.app
      : input.action === "click"
        ? `${input.relative ? "relative " : ""}${input.x},${input.y}${input.relative ? " (requires app)" : ""}`
        : input.action === "batch"
          ? `${input.steps.length} step${input.steps.length === 1 ? "" : "s"}`
          : input.action === "set_ax_value"
            ? `${input.role}:${input.name}`
            : input.action === "keystroke"
              ? `${(input.modifiers ?? []).join("+")}${input.modifiers?.length ? "+" : ""}${input.key}`
              : input.action === "type_text"
                ? `${input.text.length} chars`
                : undefined;

    const denied = await checkToolPermission({
      toolName: "DesktopControl",
      risk,
      action: input.action,
      detail,
      blockInReadonly: isUiInput || isScreenshot,
      requireApprovalInAsk: isUiInput || isScreenshot,
      requireApprovalInAuto: isUiInput,
      approvalTitle: isScreenshot ? "Capture window screenshot" : `Desktop UI input (${input.action})`,
      approvalDetail: isUiInput
        ? input.action === "batch"
          ? `batch ${input.steps.length} step(s)${input.app ? ` in ${input.app}` : ""}: ${input.steps.map((step) => step.action).join(" -> ")}`
          : `${input.action}${detail ? ` (${detail})` : ""}`
        : `Capture screenshot${detail ? ` of ${detail}` : ""}`,
    }, ctx);
    if (denied) return denied;

    if (process.platform !== "darwin") {
      return { content: "DesktopControl is only supported on macOS (darwin).", isError: true };
    }

    try {
      if (input.action === "screenshot_window") {
        if (!await screenCaptureAllowed().catch(() => false)) {
          return {
            content: "macOS Screen Recording permission is required. Open System Settings -> Privacy & Security -> Screen Recording and grant access.",
            isError: true,
          };
        }
        const dir = join(ctx.attachmentsDir ?? ctx.tmpDir, "screenshots");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const output = join(dir, `window-${randomUUID()}.png`);
        try {
          let windowId: number | undefined;
          let ownerName = input.app ?? "frontmost window";
          const lookup = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildFindWindowIdJxa(input.app)], {
            cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
          }).catch(() => undefined);
          if (lookup && lookup.exitCode === 0) {
            try {
              const info = JSON.parse(lookup.stdout.trim()) as { id?: number; owner?: string } | null;
              if (info?.id) {
                windowId = info.id;
                if (info.owner) ownerName = info.owner;
              }
            } catch { /* fall back */ }
          }
          if (input.app && !windowId) {
            return { content: `No visible window found for application "${input.app}".`, isError: true };
          }
          const captureArgs = windowId ? ["-x", "-l", String(windowId), "-t", "png", output] : ["-x", "-m", "-t", "png", output];
          const res = await execCommand("/usr/sbin/screencapture", captureArgs, {
            cwd: ctx.cwd, timeoutMs: 15_000, signal: ctx.signal,
          });
          if (res.exitCode !== 0) {
            const raw = res.stderr.trim() || `screencapture exited with code ${res.exitCode}`;
            return { content: formatMacTccError(raw) ?? raw, isError: true };
          }
          if ((await stat(output)).size > 8 * 1024 * 1024) {
            await execCommand("/usr/bin/sips", ["-Z", "1440", output], { timeoutMs: 10_000, signal: ctx.signal });
          }
          await checkPng(output);
          await chmod(output, 0o600);
          return {
            content: `Captured ${ownerName} screenshot at ${output}`,
            attachments: [{ kind: "image", path: output, mediaType: "image/png", label: `Window: ${ownerName}` }],
          };
        } catch (err) {
          await rm(output, { force: true }).catch(() => undefined);
          throw err;
        }
      }

      const useNativeHelper = Boolean(ctx.computerFlags?.isEnabled("nativeAX") && resolveNativeAxHelperPath());

      // Remaining actions all require macOS Accessibility permission.
      if (!useNativeHelper && !await axIsTrusted()) {
        return { content: ACCESSIBILITY_HINT, isError: true };
      }

      if (input.action === "inspect_tree") {
        if (useNativeHelper) {
          const client = getSharedNativeAXClient();
          const { excludedApps } = resolveNativeExecOpts(ctx);
          const obs = await client.observe({ app: input.app, limit: Math.min(Math.max(input.maxNodes ?? 120, 1), 120), excludedApps }, ctx.signal);
          return { content: JSON.stringify(obs) };
        }
        const maxDepth = Math.min(Math.max(input.maxDepth ?? 4, 1), 4);
        const maxNodes = Math.min(Math.max(input.maxNodes ?? 120, 1), 120);
        const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildInspectTreeJxa(input.app, maxDepth, maxNodes)], {
          cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
        });
        if (res.exitCode !== 0 || res.timedOut) {
          const raw = res.stderr.trim() || (res.timedOut ? "inspect_tree timed out after 8s." : `osascript exited with code ${res.exitCode}`);
          return { content: formatMacTccError(raw) ?? raw, isError: true };
        }
        const trimmed = res.stdout.trim();
        try {
          const parsed = JSON.parse(trimmed) as { error?: string };
          if (parsed.error) return { content: parsed.error, isError: true };
        } catch { /* raw output */ }
        return { content: trimmed };
      }

      if (input.action === "list_windows") {
        if (useNativeHelper) {
          const client = getSharedNativeAXClient();
          const { excludedApps } = resolveNativeExecOpts(ctx);
          const res = await client.listWindows({ app: input.app, excludedApps }, ctx.signal);
          return { content: JSON.stringify(res.windows) };
        }
        const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildListWindowsJxa(input.app)], {
          cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal,
        });
        if (res.exitCode !== 0 || res.timedOut) {
          const raw = res.stderr.trim() || (res.timedOut ? "list_windows timed out after 8s." : `osascript exited with code ${res.exitCode}`);
          return { content: formatMacTccError(raw) ?? raw, isError: true };
        }
        return { content: res.stdout.trim() || "[]" };
      }

      if (input.action === "click") {
        return await withAppLock(input.app || "__desktop__", async () => runClick(input, ctx));
      }

      if (input.action === "press_ax") {
        return await withAppLock(input.app || "__desktop__", async () => {
          if (useNativeHelper) {
            const client = getSharedNativeAXClient();
            const { mode, allowDrive, excludedApps } = resolveNativeExecOpts(ctx);
            const obs = await client.observe({ app: input.app, limit: 120, excludedApps }, ctx.signal);
            const match = obs.elements.find((e) =>
              (!input.role || e.role === input.role)
              && (e.title === input.name || e.label === input.name || e.identifier === input.name),
            );
            if (!match) {
              return { content: `AX element not found: ${input.role ?? "*"} ${input.name}`, isError: true };
            }
            const res = await client.perform({
              mode: mode === "guide" ? "background" : mode,
              allowDrive,
              app: obs.appName,
              handle: match.handle,
              action: "press",
              expectedPid: obs.pid,
              expectedStartSec: obs.startSec,
              expectedStartUsec: obs.startUsec,
              excludedApps,
            }, ctx.signal);
            return { content: JSON.stringify(res) };
          }
          return runPressAx(input, ctx);
        });
      }

      if (input.action === "set_ax_value") {
        return await withAppLock(input.app || "__desktop__", async () => {
          if (useNativeHelper) {
            const client = getSharedNativeAXClient();
            const { mode, allowDrive, excludedApps } = resolveNativeExecOpts(ctx);
            const obs = await client.observe({ app: input.app, limit: 120, excludedApps }, ctx.signal);
            const match = obs.elements.find((e) =>
              (!input.role || e.role === input.role)
              && (e.title === input.name || e.label === input.name || e.identifier === input.name),
            );
            if (!match) {
              return { content: `AX element not found: ${input.role ?? "*"} ${input.name}`, isError: true };
            }
            const res = await client.perform({
              mode: mode === "guide" ? "background" : mode,
              allowDrive,
              app: obs.appName,
              handle: match.handle,
              action: "setValue",
              value: input.value,
              expectedPid: obs.pid,
              expectedStartSec: obs.startSec,
              expectedStartUsec: obs.startUsec,
              excludedApps,
            }, ctx.signal);
            return { content: JSON.stringify(res) };
          }
          return runSetAxValue(input, ctx);
        });
      }

      if (input.action === "type_text") {
        return await withAppLock(input.app || "__desktop__", async () => runTypeText(input, ctx));
      }

      if (input.action === "keystroke") {
        return await withAppLock(input.app || "__desktop__", async () => runKeystroke(input, ctx));
      }

      if (input.action === "batch") {
        return await withAppLock(input.app || "__desktop__", async () => runBatch(input, ctx));
      }

      return { content: "Unsupported DesktopControl action.", isError: true };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      return { content: formatMacTccError(msg) ?? msg, isError: true };
    }
  },
};
