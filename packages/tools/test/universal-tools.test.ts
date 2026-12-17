import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { DEFAULT_PROJECT_POLICY } from "@chorux/core";
import {
  BackgroundProcesses, CORE_TOOL_NAMES, createToolRegistry, FileStateTracker, PermissionGate,
  PersistentShell, screenshotBrowser, operationRisk, type ToolContext,
} from "../src/index";
import { buildNotificationAppleScript, buildWindowsToastScript } from "../src/notify";
import { closeBrowsers } from "../src/browser";
import { isToolAllowed, toAppleScriptExpr } from "../src/mac-automation";

let dir = "";
let tmp = "";
let storage: Storage;
let ctx: ToolContext;
let registry: ReturnType<typeof createToolRegistry>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-universal-tools-"));
  tmp = join(dir, ".chorux", "tmp");
  mkdirSync(tmp, { recursive: true });
  storage = new Storage(":memory:");
  const session = storage.createSession({ cwd: dir, title: "universal-tools-test" });
  registry = createToolRegistry();
  ctx = {
    sessionId: session.id,
    cwd: dir,
    signal: new AbortController().signal,
    storage,
    emit: () => {},
    fileState: new FileStateTracker(storage, session.id),
    permissions: new PermissionGate("yolo"),
    planMode: { active: false },
    shell: new PersistentShell(dir),
    background: new BackgroundProcesses(tmp),
    tmpDir: tmp,
    registry,
  };
});

afterEach(() => {
  closeBrowsers(ctx?.sessionId);
  if (ctx) {
    ctx.shell.dispose();
    ctx.background.disposeAll();
  }
  storage?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Registry & ToolSearch discovery", () => {
  const newToolNames = [
    "MacAutomation", "DesktopControl", "Clipboard", "Notify",
    "FileOps", "Spotlight", "Lsp", "TaskInput",
  ];

  test("registers all 8 new tools as deferred without changing CORE_TOOL_NAMES", () => {
    expect(CORE_TOOL_NAMES).toEqual(["Read", "Edit", "Write", "Glob", "Grep", "Bash", "Task"]);
    expect(registry.core().map((t) => t.name).sort()).toEqual([...CORE_TOOL_NAMES, "FindSymbol", "RepoMap"].sort());
    const deferredNames = registry.deferred().map((t) => t.name);
    for (const name of newToolNames) {
      expect(registry.names()).toContain(name);
      expect(deferredNames).toContain(name);
    }
    const defs = registry.definitions(newToolNames);
    expect(defs).toHaveLength(newToolNames.length);
    for (const def of defs) {
      expect(def.inputSchema).toBeTruthy();
    }
  });

  test("ToolSearch discovers each new tool and upgraded Browser via capability queries", async () => {
    const queries: Array<[string, string]> = [
      ["applescript shortcuts macos", "MacAutomation"],
      ["accessibility desktop click keystroke", "DesktopControl"],
      ["clipboard paste copy", "Clipboard"],
      ["notification alert sound", "Notify"],
      ["trash archive extract move fileops", "FileOps"],
      ["spotlight mdfind search", "Spotlight"],
      ["lsp definition references hover symbols", "Lsp"],
      ["taskinput pty stdin signal resize", "TaskInput"],
      ["browser scroll console_logs network_requests", "Browser"],
    ];
    for (const [query, expectedTool] of queries) {
      const res = await registry.execute("ToolSearch", { query, max_results: 5 }, ctx);
      expect(res.result.isError).toBeFalsy();
      const loaded = res.result.metadata?.loadedTools as string[] | undefined;
      expect(loaded).toContain(expectedTool);
    }
  });
});

describe("MacAutomation", () => {
  test("classifies read vs exec actions and enforces readonly / ask permissions", async () => {
    ctx.permissions = new PermissionGate("readonly");
    const blocked = await registry.execute("MacAutomation", { action: "run_applescript", script: 'return "hi"' }, ctx);
    expect(blocked.risk).toBe("destructive-exec");
    expect(blocked.result.isError).toBe(true);
    expect(blocked.result.failure?.code).toBe("policy_blocked");

    const openBlocked = await registry.execute("MacAutomation", { action: "open_url", url: "https://example.com" }, ctx);
    expect(openBlocked.result.failure?.code).toBe("policy_blocked");

    const readInput = { action: "list_apps" };
    const readRisk = operationRisk(registry.get("MacAutomation"), readInput);
    expect(readRisk).toBe("read-only");
    expect((await ctx.permissions.check("MacAutomation", readRisk!, readInput, ctx)).allowed).toBe(true);

    ctx.permissions = new PermissionGate("ask");
    const prompts: string[] = [];
    ctx.requestApproval = async (title) => { prompts.push(title); return false; };
    const declined = await registry.execute("MacAutomation", { action: "run_jxa", script: "1+1" }, ctx);
    expect(prompts).toHaveLength(1);
    expect(declined.result.failure?.code).toBe("declined");
  });

  test.skipIf(process.platform !== "darwin")("rejects unsafe javascript URLs and missing open_path targets", async () => {
    const badUrl = await registry.execute("MacAutomation", { action: "open_url", url: "javascript:alert(1)" }, ctx);
    expect(badUrl.result.isError).toBe(true);
    expect(badUrl.result.content).toContain("Blocked unsafe URL protocol");

    const missingPath = await registry.execute("MacAutomation", { action: "open_path", path: "does-not-exist.txt" }, ctx);
    expect(missingPath.result.isError).toBe(true);
    expect(missingPath.result.content).toContain("does not exist");
  });

  test.skipIf(process.platform !== "darwin")("runs harmless AppleScript/JXA and lists shortcuts", async () => {
    const asRes = await registry.execute("MacAutomation", { action: "run_applescript", script: "return 2 + 2" }, ctx);
    expect(asRes.result.isError).toBeFalsy();
    expect(asRes.result.content.trim()).toBe("4");

    const jxaRes = await registry.execute("MacAutomation", { action: "run_jxa", script: "JSON.stringify({ ok: 6 * 7 })" }, ctx);
    expect(jxaRes.result.isError).toBeFalsy();
    expect(JSON.parse(jxaRes.result.content)).toEqual({ ok: 42 });

    const scRes = await registry.execute("MacAutomation", { action: "list_shortcuts" }, ctx);
    expect(scRes.risk).toBe("read-only");
    expect(scRes.result.isError).toBeFalsy();
  });
});

describe("DesktopControl", () => {
  test("UI input actions require approval in ask & auto modes, honor allow rules, and block in readonly", async () => {
    const uiInputs = [
      { action: "click", x: 10, y: 10 },
      { action: "press_ax", app: "Finder", role: "AXButton", name: "Close" },
      { action: "type_text", text: "hello" },
      { action: "keystroke", key: "Escape" },
    ];

    ctx.permissions = new PermissionGate("readonly");
    for (const input of uiInputs) {
      const res = await registry.execute("DesktopControl", input, ctx);
      expect(res.risk).toBe("destructive-exec");
      expect(res.result.failure?.code).toBe("policy_blocked");
    }

    // screenshot_window is also blocked in readonly
    const shotBlocked = await registry.execute("DesktopControl", { action: "screenshot_window" }, ctx);
    expect(shotBlocked.result.failure?.code).toBe("policy_blocked");

    // inspect_tree and list_windows remain read-only (never policy_blocked)
    const treeRes = await registry.execute("DesktopControl", { action: "inspect_tree" }, ctx);
    expect(treeRes.risk).toBe("read-only");
    expect(treeRes.result.failure?.code).not.toBe("policy_blocked");

    // auto mode MUST confirm UI input unless allow rule matches
    ctx.permissions = new PermissionGate("auto");
    let requests = 0;
    ctx.requestApproval = async () => { requests++; return false; };
    for (const input of uiInputs) {
      const res = await registry.execute("DesktopControl", input, ctx);
      expect(res.result.failure?.code).toBe("declined");
    }
    expect(requests).toBe(4);

    // allow rule matching helper
    expect(isToolAllowed(["DesktopControl(click)"], "DesktopControl", "click", "10,10")).toBe(true);
    expect(isToolAllowed(["DesktopControl(click)"], "DesktopControl", "type_text", "hello")).toBe(false);
    expect(isToolAllowed(["DesktopControl(press_ax:Finder)"], "DesktopControl", "press_ax", "Finder")).toBe(true);
    expect(isToolAllowed(["DesktopControl(press_ax:Finder)"], "DesktopControl", "press_ax", "Safari")).toBe(false);

    // with allow rule DesktopControl(click), click skips requestApproval cleanly
    ctx.permissions = new PermissionGate("auto", ["DesktopControl(click)"]);
    let clickAsked = 0;
    ctx.requestApproval = async () => { clickAsked++; return false; };
    const clickAttempt = await registry.execute("DesktopControl", { action: "click", x: 10, y: 10 }, ctx);
    expect(clickAsked).toBe(0);
    expect(clickAttempt.result.failure?.code).not.toBe("declined");

    // ApprovalResponsePayload deny and session allow are honored
    ctx.permissions = new PermissionGate("auto");
    ctx.requestApproval = async () => ({ requestId: "r1", approved: false, decision: "deny" });
    const deniedPayload = await registry.execute("DesktopControl", { action: "type_text", text: "hi" }, ctx);
    expect(deniedPayload.result.failure?.code).toBe("declined");

    let askedAgain = 0;
    ctx.requestApproval = async () => {
      askedAgain++;
      return { requestId: "r2", approved: true, decision: "session", pattern: "DesktopControl(type_text)" };
    };
    await registry.execute("DesktopControl", { action: "type_text", text: "hi" }, ctx);
    await registry.execute("DesktopControl", { action: "type_text", text: "hi again" }, ctx);
    expect(askedAgain).toBe(1);
  });
});

describe("Clipboard & Notify", () => {
  test("Clipboard enforces readonly and ask mode boundaries", async () => {
    ctx.permissions = new PermissionGate("readonly");
    const wBlocked = await registry.execute("Clipboard", { action: "write", text: "abc" }, ctx);
    expect(wBlocked.risk).toBe("reversible-write");
    expect(wBlocked.result.failure?.code).toBe("policy_blocked");

    const cBlocked = await registry.execute("Clipboard", { action: "clear" }, ctx);
    expect(cBlocked.result.failure?.code).toBe("policy_blocked");

    ctx.permissions = new PermissionGate("ask");
    ctx.requestApproval = async () => false;
    const declined = await registry.execute("Clipboard", { action: "write", text: "abc" }, ctx);
    expect(declined.result.failure?.code).toBe("declined");
  });

  test.skipIf(process.platform !== "darwin")("Clipboard writes and reads text while restoring original clipboard", async () => {
    const before = await registry.execute("Clipboard", { action: "read", format: "text" }, ctx);
    const original = before.result.metadata?.chars ? before.result.content : "";
    try {
      const marker = `chorux-clipboard-test-${Date.now()}`;
      const writeRes = await registry.execute("Clipboard", { action: "write", text: marker }, ctx);
      expect(writeRes.result.isError).toBeFalsy();
      const readRes = await registry.execute("Clipboard", { action: "read", format: "text" }, ctx);
      expect(readRes.result.content).toBe(marker);
    } finally {
      if (original) {
        await registry.execute("Clipboard", { action: "write", text: original }, ctx);
      } else {
        await registry.execute("Clipboard", { action: "clear" }, ctx);
      }
    }
  });

  test("Notify escapes AppleScript strings safely, respects readonly/ask, and fires Notification hook", async () => {
    expect(toAppleScriptExpr('Hello "world" \\ line1\nline2')).toBe('"Hello \\"world\\" \\\\ line1" & linefeed & "line2"');
    const script = buildNotificationAppleScript({
      title: 'Alert "A"',
      message: 'Done \\ ok\nNext',
      subtitle: "Sub",
      sound: "Glass",
    });
    expect(script).toContain('display notification "Done \\\\ ok" & linefeed & "Next"');
    expect(script).toContain('with title "Alert \\"A\\""');
    expect(script).toContain('subtitle "Sub"');
    expect(script).toContain('sound name "Glass"');

    const defaultScript = buildNotificationAppleScript({ message: "Watch alert" });
    expect(defaultScript).toContain('with title "Chorux Notification"');
    const winScript = buildWindowsToastScript({ message: "A & <B>", subtitle: "Watch" });
    expect(winScript).toContain("Chorux Notification");
    expect(winScript).toContain("Watch — A &amp; &lt;B&gt;");

    ctx.permissions = new PermissionGate("readonly");
    const ro = await registry.execute("Notify", { message: "blocked" }, ctx);
    expect(ro.risk).toBe("reversible-write");
    expect(ro.result.failure?.code).toBe("policy_blocked");

    ctx.permissions = new PermissionGate("ask");
    ctx.requestApproval = async () => false;
    const ask = await registry.execute("Notify", { message: "blocked" }, ctx);
    expect(ask.result.failure?.code).toBe("declined");

    const hookPayloads: Array<{ event: string; payload: unknown }> = [];
    const desktopPayloads: Array<{ title: string; message: string; subtitle?: string; sound?: string }> = [];
    ctx.onHookEvent = (event, payload) => {
      hookPayloads.push({ event, payload });
    };
    ctx.desktopNotify = (payload) => {
      desktopPayloads.push(payload);
      return true;
    };
    ctx.permissions = new PermissionGate("auto");
    const sent = await registry.execute("Notify", { message: "Notification check", sound: "Glass" }, ctx);
    expect(hookPayloads).toEqual([{ event: "Notification", payload: { title: "Chorux Notification", message: "Notification check" } }]);
    expect(desktopPayloads).toEqual([{ title: "Chorux Notification", message: "Notification check", sound: "Glass" }]);
    expect(sent.result.isError).toBeFalsy();
    expect(sent.result.content).toContain("Chorux Notification");
  });
});

describe("FileOps & Spotlight", () => {
  test("performs mkdir, copy, move, stat, archive, extract, and safe trash", async () => {
    const mk = await registry.execute("FileOps", { action: "mkdir", path: "sub/nested" }, ctx);
    expect(mk.result.isError).toBeFalsy();
    writeFileSync(join(dir, "sub/nested/hello.txt"), "hello chorux\n");

    const st = await registry.execute("FileOps", { action: "stat", path: "sub/nested/hello.txt" }, ctx);
    expect(st.risk).toBe("read-only");
    expect(JSON.parse(st.result.content)).toMatchObject({ exists: true, type: "file" });

    const cpRes = await registry.execute("FileOps", { action: "copy", from: "sub/nested/hello.txt", to: "sub/copy.txt" }, ctx);
    expect(cpRes.result.isError).toBeFalsy();
    expect(readFileSync(join(dir, "sub/copy.txt"), "utf8")).toBe("hello chorux\n");

    const mvRes = await registry.execute("FileOps", { action: "move", from: "sub/copy.txt", to: "sub/moved.txt" }, ctx);
    expect(mvRes.result.isError).toBeFalsy();
    expect(existsSync(join(dir, "sub/copy.txt"))).toBe(false);
    expect(existsSync(join(dir, "sub/moved.txt"))).toBe(true);

    const archRes = await registry.execute("FileOps", { action: "archive", source: "sub", output: "bundle.zip" }, ctx);
    expect(archRes.result.isError).toBeFalsy();
    expect(existsSync(join(dir, "bundle.zip"))).toBe(true);

    const extRes = await registry.execute("FileOps", { action: "extract", archive: "bundle.zip", dest: "unpacked" }, ctx);
    expect(extRes.result.isError).toBeFalsy();
    expect(readFileSync(join(dir, "unpacked/sub/moved.txt"), "utf8")).toBe("hello chorux\n");

    const trashRes = await registry.execute("FileOps", { action: "trash", path: "sub/moved.txt" }, ctx);
    expect(trashRes.result.isError).toBeFalsy();
    expect(existsSync(join(dir, "sub/moved.txt"))).toBe(false);
    const trashPath = trashRes.result.metadata?.trashPath as string | undefined;
    expect(trashPath).toBeTruthy();
    if (trashPath && existsSync(trashPath)) {
      rmSync(trashPath, { force: true, recursive: true });
    }
  });

  test("enforces readonly and external write boundaries including symlink escapes", async () => {
    const outside = mkdtempSync(join(tmpdir(), "chorux-fileops-outside-"));
    try {
      ctx.permissions = new PermissionGate("readonly");
      const roWrite = await registry.execute("FileOps", { action: "mkdir", path: join(outside, "nope") }, ctx);
      expect(roWrite.result.failure?.code).toBe("policy_blocked");

      const roStat = await registry.execute("FileOps", { action: "stat", path: outside }, ctx);
      expect(roStat.result.isError).toBeFalsy();

      // In auto mode, writing outside workspace requires approval (and symlink escape is caught)
      ctx.permissions = new PermissionGate("auto");
      symlinkSync(outside, join(dir, "escape-link"));
      const approvalDetails: string[] = [];
      ctx.requestApproval = async (_title, detail) => { approvalDetails.push(detail); return false; };

      const extAttempt = await registry.execute("FileOps", { action: "mkdir", path: "escape-link/created" }, ctx);
      expect(extAttempt.result.failure?.code).toBe("declined");
      expect(approvalDetails.length).toBe(1);
      expect(existsSync(join(outside, "created"))).toBe(false);

      // Project workspaceWritesOnly policy blocks external writes outright
      ctx.projectPolicy = () => ({
        ...DEFAULT_PROJECT_POLICY,
        workspaceWritesOnly: true,
      });
      const policyAttempt = await registry.execute("FileOps", { action: "mkdir", path: join(outside, "blocked") }, ctx);
      expect(policyAttempt.result.failure?.code).toBe("policy_blocked");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("Spotlight validates directories and runs bounded read-only query", async () => {
    const missing = await registry.execute("Spotlight", { query: "chorux", dir: "nonexistent" }, ctx);
    expect(missing.risk).toBe("read-only");
    expect(missing.result.isError).toBe(true);

    if (process.platform === "darwin") {
      const ok = await registry.execute("Spotlight", { query: "browser", dir: join(process.cwd(), "packages/tools/src"), limit: 5 }, ctx);
      expect(ok.result.isError).toBeFalsy();
      expect((ok.result.metadata?.count as number) ?? 0).toBeLessThanOrEqual(5);
    }
  });
});

describe("Lsp & TaskInput", () => {
  test("Lsp explains fallback cleanly when unattached and formats results when attached", async () => {
    const unattachedStatus = await registry.execute("Lsp", { action: "status" }, ctx);
    expect(unattachedStatus.risk).toBe("read-only");
    expect(unattachedStatus.result.isError).toBeFalsy();
    expect(unattachedStatus.result.content).toContain("typescript-language-server");
    expect(unattachedStatus.result.content).toContain("Grep");

    const unattachedDef = await registry.execute("Lsp", {
      action: "definition", file_path: "src/main.rs", line: 10, character: 4,
    }, ctx);
    expect(unattachedDef.result.isError).toBe(true);
    expect(unattachedDef.result.content).toContain("rust-analyzer");
    expect(unattachedDef.result.content).toContain("Grep");

    ctx.lsp = {
      status: () => [{ language: "TypeScript", command: "typescript-language-server", available: true, running: true, root: dir }],
      diagnostics: async () => [{ line: 3, col: 5, severity: "error", message: "Type mismatch" }],
      definition: async () => [{ path: join(dir, "b.ts"), line: 12, character: 8, name: "createToolRegistry" }],
      references: async () => [{ path: join(dir, "c.ts"), line: 4, character: 2, preview: "createToolRegistry()" }],
      hover: async () => ({ contents: "function createToolRegistry(): ToolRegistry" }),
      symbols: async () => [{ name: "BrowserTool", kind: "const", path: join(dir, "browser.ts"), line: 42, character: 14 }],
    };

    const st = await registry.execute("Lsp", { action: "status" }, ctx);
    expect(st.result.content).toContain("typescript-language-server");
    expect(st.result.content).toContain("running");

    const diag = await registry.execute("Lsp", { action: "diagnostics", file_path: "a.ts" }, ctx);
    expect(diag.result.content).toContain("a.ts:3:5  [error] Type mismatch");

    const def = await registry.execute("Lsp", { action: "definition", file_path: "a.ts", line: 1, character: 1 }, ctx);
    expect(def.result.content).toContain("b.ts:12:8  createToolRegistry");

    const refs = await registry.execute("Lsp", { action: "references", file_path: "a.ts", line: 1, character: 1 }, ctx);
    expect(refs.result.content).toContain("c.ts:4:2  createToolRegistry()");

    const hover = await registry.execute("Lsp", { action: "hover", file_path: "a.ts", line: 1, character: 1 }, ctx);
    expect(hover.result.content).toContain("ToolRegistry");

    const syms = await registry.execute("Lsp", { action: "symbols", query: "BrowserTool" }, ctx);
    expect(syms.result.content).toContain("browser.ts:42:14  [const] BrowserTool");
  });

  test("TaskInput enforces permissions and delegates write, signal, resize to ptyInput", async () => {
    ctx.permissions = new PermissionGate("readonly");
    const ro = await registry.execute("TaskInput", { task_id: "pty_1", action: "write", input: "y\n" }, ctx);
    expect(ro.risk).toBe("destructive-exec");
    expect(ro.result.failure?.code).toBe("policy_blocked");

    ctx.permissions = new PermissionGate("ask");
    ctx.requestApproval = async () => false;
    const declined = await registry.execute("TaskInput", { task_id: "pty_1", action: "write", input: "y\n" }, ctx);
    expect(declined.result.failure?.code).toBe("declined");

    ctx.permissions = new PermissionGate("auto");
    const missing = await registry.execute("TaskInput", { task_id: "pty_missing", action: "write", input: "ls\n" }, ctx);
    expect(missing.result.isError).toBe(true);

    const calls: unknown[] = [];
    (ctx as ToolContext & { ptyInput?: unknown }).ptyInput = {
      write: (id: string, data: string) => { calls.push(["write", id, data]); return id === "pty_1"; },
      signal: (id: string, sig: string) => { calls.push(["signal", id, sig]); return id === "pty_1"; },
      resize: (id: string, cols: number, rows: number) => { calls.push(["resize", id, cols, rows]); return id === "pty_1"; },
    };

    const w = await registry.execute("TaskInput", { task_id: "pty_1", input: "hello\n" }, ctx);
    expect(w.result.isError).toBeFalsy();
    const s = await registry.execute("TaskInput", { task_id: "pty_1", action: "signal", signal: "SIGINT" }, ctx);
    expect(s.result.isError).toBeFalsy();
    const r = await registry.execute("TaskInput", { task_id: "pty_1", action: "resize", cols: 120, rows: 40 }, ctx);
    expect(r.result.isError).toBeFalsy();

    expect(calls).toEqual([
      ["write", "pty_1", "hello\n"],
      ["signal", "pty_1", "SIGINT"],
      ["resize", "pty_1", 120, 40],
    ]);
  });
});

describe("BrowserTool upgrades", () => {
  test("validates new action schemas and classifies interactive vs observation risk", async () => {
    ctx.planMode.active = true;
    for (const interactive of [
      { action: "press_key", key: "Enter" },
      { action: "hover", selector: "button" },
      { action: "select", selector: "select", value: "a" },
    ]) {
      const blocked = await registry.execute("Browser", interactive, ctx);
      expect(blocked.risk).toBe("destructive-exec");
      expect(blocked.result.failure?.code).toBe("policy_blocked");
    }
    const readActions = [
      { action: "scroll", y: 300 },
      { action: "wait_for", selector: "main" },
      { action: "console_logs" },
      { action: "network_requests", failedOnly: true },
      { action: "open", url: "http://127.0.0.1:3000", headed: true },
    ];
    for (const input of readActions) {
      expect(registry.get("Browser")?.schema.safeParse(input).success).toBe(true);
      expect(registry.get("Browser")?.riskFor?.(input)).toBe("read-only");
    }
  });

  test("supports wait_for, hover, select, scroll, press_key, console_logs, and network_requests", async () => {
    if (!await screenshotBrowser()) return;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/missing") return new Response("not found", { status: 404 });
        if (path === "/favicon.ico") return new Response(null, { status: 204 });
        return new Response(`<!doctype html>
          <html>
            <body style="height:2400px">
              <button id="hover-btn" onmouseover="this.dataset.hovered='yes';console.log('hovered-log')">Hover</button>
              <select id="picker" onchange="document.getElementById('chosen').textContent=this.value">
                <option value="alpha">Alpha</option>
                <option value="beta">Beta</option>
              </select>
              <input id="keybox" onkeydown="if(event.key==='Enter')document.getElementById('keyed').textContent='enter-ok'" />
              <div id="chosen"></div>
              <div id="keyed"></div>
              <div id="delayed" style="display:none">Delayed Ready</div>
              <script>
                console.log('boot-ok');
                fetch('/missing').catch(()=>{});
                setTimeout(() => { document.getElementById('delayed').style.display = 'block'; }, 150);
              </script>
            </body>
          </html>`, { headers: { "content-type": "text/html" } });
      },
    });
    try {
      const openRes = await registry.execute("Browser", { action: "open", url: server.url.href }, ctx);
      expect(openRes.result.isError).toBeFalsy();

      const waitRes = await registry.execute("Browser", { action: "wait_for", text: "Delayed Ready", timeoutMs: 4000 }, ctx);
      expect(waitRes.result.isError).toBeFalsy();
      expect(waitRes.result.content).toContain("Delayed Ready");

      const hoverRes = await registry.execute("Browser", { action: "hover", selector: "#hover-btn" }, ctx);
      expect(hoverRes.result.isError).toBeFalsy();

      const selectRes = await registry.execute("Browser", { action: "select", selector: "#picker", value: "beta" }, ctx);
      expect(selectRes.result.isError).toBeFalsy();
      expect(selectRes.result.content).toContain("beta");

      const scrollRes = await registry.execute("Browser", { action: "scroll", y: 400 }, ctx);
      expect(scrollRes.result.isError).toBeFalsy();

      await registry.execute("Browser", { action: "click", selector: "#keybox" }, ctx);
      const keyRes = await registry.execute("Browser", { action: "press_key", key: "Enter" }, ctx);
      expect(keyRes.result.isError).toBeFalsy();
      expect(keyRes.result.content).toContain("enter-ok");

      const logsRes = await registry.execute("Browser", { action: "console_logs" }, ctx);
      expect(logsRes.result.isError).toBeFalsy();
      expect(logsRes.result.content).toContain("boot-ok");
      expect(logsRes.result.content).toContain("hovered-log");

      const netRes = await registry.execute("Browser", { action: "network_requests", failedOnly: true }, ctx);
      expect(netRes.result.isError).toBeFalsy();
      expect(netRes.result.content).toContain("/missing");
      expect(netRes.result.content).toContain("404");

      const closeRes = await registry.execute("Browser", { action: "close" }, ctx);
      expect(closeRes.result.content).toBe("Browser closed.");
    } finally {
      closeBrowsers(ctx.sessionId);
      server.stop(true);
    }
  }, 30_000);
});

describe("Automations & Chat planning tools", () => {
  test("AutomationsTool supports CRUD, run callback, secret redaction, and read-only enforcement", async () => {
    const ran: string[] = [];
    ctx.runAutomation = async (automationId) => {
      ran.push(automationId);
      return { ok: true };
    };

    const emptyList = await registry.execute("Automations", { action: "list" }, ctx);
    expect(emptyList.result.isError).toBeFalsy();
    expect(emptyList.result.content).toContain("No automations");

    const created = await registry.execute("Automations", {
      action: "create",
      name: "Daily digest",
      prompt: "Summarize new commits and open items",
      schedule_kind: "daily",
      schedule_time: "09:30",
    }, ctx);
    expect(created.result.isError).toBeFalsy();
    const row = (created.result.metadata as { automation: { id: string; webhookConfigured: boolean } }).automation;
    expect(row.id).toBeTruthy();
    expect(row.webhookConfigured).toBe(false);

    const listed = await registry.execute("Automations", { action: "list" }, { ...ctx, readOnlyRun: true });
    expect(listed.result.isError).toBeFalsy();
    expect(listed.result.content).toContain("Daily digest");

    const blockedInChat = await registry.execute("Automations", {
      action: "update",
      id: row.id,
      enabled: false,
    }, { ...ctx, readOnlyRun: true });
    expect(blockedInChat.result.isError).toBe(true);
    expect(blockedInChat.result.failure?.code).toBe("policy_blocked");

    const toggled = await registry.execute("Automations", {
      action: "update",
      id: row.id,
      enabled: false,
    }, ctx);
    expect(toggled.result.isError).toBeFalsy();
    expect(storage.getAutomation(row.id)?.enabled).toBe(false);

    const runRes = await registry.execute("Automations", { action: "run", id: row.id }, ctx);
    expect(runRes.result.isError).toBeFalsy();
    expect(ran).toEqual([row.id]);

    const delRes = await registry.execute("Automations", { action: "delete", id: row.id }, ctx);
    expect(delRes.result.isError).toBeFalsy();
    expect(storage.getAutomation(row.id)).toBeNull();
  });

  test("TaskCreate and TaskUpdate remain usable in Chat readOnlyRun while disk writes stay blocked", async () => {
    const chatCtx: ToolContext = { ...ctx, readOnlyRun: true };
    const created = await registry.execute("TaskCreate", { title: "Outline launch strategy" }, chatCtx);
    expect(created.result.isError).toBeFalsy();
    const taskId = (created.result.metadata as { task: { id: string } }).task.id;

    const updated = await registry.execute("TaskUpdate", { task_id: taskId, status: "completed" }, chatCtx);
    expect(updated.result.isError).toBeFalsy();

    const blockedWrite = await registry.execute("Write", { file_path: "nope.md", content: "x" }, chatCtx);
    expect(blockedWrite.result.isError).toBe(true);
    expect(blockedWrite.result.failure?.code).toBe("policy_blocked");
  });
});

test("bot mission passes ownership and defaults to hourly without a schedule form", async () => {
  storage.updateSession(ctx.sessionId, { meta: { botId: "chief" } });
  const input = { action: "create", name: "News", prompt: "track releases", mission: "monitor", bot: "Scout" };
  ctx.onAutomationCreated = () => undefined;
  expect((await registry.execute("Automations", input, ctx)).result.isError).toBe(true);
  expect(storage.listAutomations()).toHaveLength(0);
  ctx.onAutomationCreated = (row, ref, kind) => {
    expect(row.scheduleKind).toBe("hourly");
    expect(ref).toBe("Scout");
    expect(kind).toBe("monitor");
    return { botId: "scout", botName: "Scout" };
  };
  const created = await registry.execute("Automations", input, ctx);
  expect(created.result.isError).toBeFalsy();
  expect(storage.listAutomations()).toHaveLength(1);
});
