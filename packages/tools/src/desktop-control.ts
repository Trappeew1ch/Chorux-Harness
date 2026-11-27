import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Risk } from "@chorux/core";
import type { ToolDefinition } from "./index";
import { checkToolPermission, execCommand, formatMacTccError } from "./mac-automation";
import { screenCaptureAllowed } from "./screenshots";

const ACCESSIBILITY_HINT =
  "macOS Accessibility permission is required. Open System Settings -> Privacy & Security -> Accessibility and grant access.";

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

const DesktopControlSchema = z.discriminatedUnion("action", [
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
    x: z.number().min(0).max(20_000).describe("Screen X coordinate in points"),
    y: z.number().min(0).max(20_000).describe("Screen Y coordinate in points"),
    button: z.enum(["left", "right"]).optional().default("left"),
    clicks: z.number().int().min(1).max(3).optional().default(1),
  }),
  z.object({
    action: z.literal("press_ax"),
    app: z.string().trim().min(1).max(200).describe("Target application name"),
    role: z.string().trim().min(1).max(80).describe("Accessibility role, e.g. AXButton or button"),
    name: z.string().trim().min(1).max(200).describe("Accessibility element name, title, or label"),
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
]);

const UI_INPUT_ACTIONS = new Set(["click", "press_ax", "type_text", "keystroke"]);

export const DesktopControlTool: ToolDefinition<typeof DesktopControlSchema> = {
  name: "DesktopControl",
  description: "Inspect macOS accessibility UI trees, list visible windows, capture window screenshots, and perform approved UI actions (click, press_ax, type_text, keystroke).",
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
      ? input.app
      : input.action === "click"
        ? `${input.x},${input.y}`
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
        ? `${input.action}${detail ? ` (${detail})` : ""}`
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

      // Remaining actions all require macOS Accessibility permission.
      if (!await axIsTrusted()) {
        return { content: ACCESSIBILITY_HINT, isError: true };
      }

      if (input.action === "inspect_tree") {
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
        const res = await execCommand("/usr/bin/python3", [
          "-c", PYTHON_CLICK_SCRIPT,
          String(input.x), String(input.y), input.button ?? "left", String(input.clicks ?? 1),
        ], { cwd: ctx.cwd, timeoutMs: 8_000, signal: ctx.signal });
        if (res.exitCode !== 0 || res.timedOut) {
          return { content: res.stderr.trim() || `click failed (exit ${res.exitCode})`, isError: true };
        }
        return { content: `Clicked ${input.button ?? "left"} (${input.clicks ?? 1}x) at (${input.x}, ${input.y}).` };
      }

      if (input.action === "press_ax") {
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

      if (input.action === "type_text") {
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

      if (input.action === "keystroke") {
        const mods: string[] = [];
        for (const rawMod of input.modifiers ?? []) {
          const mapped = MODIFIER_MAP[rawMod.toLowerCase()];
          if (!mapped) {
            return { content: `Unsupported modifier "${rawMod}". Use cmd, shift, ctrl, or opt.`, isError: true };
          }
          if (!mods.includes(mapped)) mods.push(mapped);
        }
        const keyLower = input.key.toLowerCase();
        const code = KEY_CODES[keyLower];
        const usingClause = mods.length ? `, { using: ${JSON.stringify(mods)} }` : "";
        const sendCall = code !== undefined
          ? `se.keyCode(${code}${usingClause});`
          : input.key.length === 1
            ? `se.keystroke(${JSON.stringify(input.key)}${usingClause});`
            : "";
        if (!sendCall) {
          return { content: `Unknown key "${input.key}". Pass a single character or named key (Return, Escape, Tab, Space, Backspace, Up, Down, Left, Right).`, isError: true };
        }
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

      return { content: "Unsupported DesktopControl action.", isError: true };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      return { content: formatMacTccError(msg) ?? msg, isError: true };
    }
  },
};
