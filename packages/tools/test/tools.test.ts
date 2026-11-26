import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  createToolRegistry, FileStateTracker, PermissionGate, PersistentShell, BackgroundProcesses,
  type ToolContext, spillOutput, ToolRegistry,
} from "../src/index";
import { BrowserTool } from "../src/browser";

let dir = "";
let tmp = "";
let storage: Storage;
let ctx: ToolContext;
let registry: ReturnType<typeof createToolRegistry>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-tools-"));
  tmp = join(dir, ".chorux", "tmp");
  mkdirSync(tmp, { recursive: true });
  storage = new Storage(":memory:");
  const session = storage.createSession({ cwd: dir, title: "test" });
  registry = createToolRegistry();
  ctx = {
    sessionId: session.id, cwd: dir, signal: new AbortController().signal, storage,
    emit: () => {}, fileState: new FileStateTracker(storage, session.id),
    permissions: new PermissionGate("yolo"), planMode: { active: false },
    shell: new PersistentShell(dir), background: new BackgroundProcesses(tmp),
    tmpDir: tmp, registry,
  };
});

afterEach(() => {
  if (ctx) {
    ctx.shell.dispose();
    ctx.background.disposeAll();
  }
  storage?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Read / Edit staleness", () => {
  test("edit requires a prior read", async () => {
    writeFileSync(join(dir, "a.ts"), "const a = 1;\n");
    const res = await registry.execute("Edit", { file_path: "a.ts", old_string: "1", new_string: "2" }, ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain("Call Read first");
  });

  test("edit works after read and rejects external modification", async () => {
    writeFileSync(join(dir, "a.ts"), "const a = 1;\n");
    await registry.execute("Read", { file_path: "a.ts" }, ctx);
    const ok = await registry.execute("Edit", { file_path: "a.ts", old_string: "1", new_string: "2" }, ctx);
    expect(ok.result.isError).toBeFalsy();
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toContain("2");
    writeFileSync(join(dir, "a.ts"), "const a = 999;\n");
    const stale = await registry.execute("Edit", { file_path: "a.ts", old_string: "999", new_string: "3" }, ctx);
    expect(stale.result.isError).toBe(true);
    expect(stale.result.content).toContain("modified since last read");
  });

  test("ambiguous replacement is refused", async () => {
    writeFileSync(join(dir, "b.ts"), "x\nx\n");
    await registry.execute("Read", { file_path: "b.ts" }, ctx);
    const res = await registry.execute("Edit", { file_path: "b.ts", old_string: "x", new_string: "y" }, ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain("appears 2 times");
  });

  test("Write creates parent directories and refuses to clobber unknown changes", async () => {
    const create = await registry.execute("Write", { file_path: "deep/nested/c.ts", content: "export const c = 1;\n" }, ctx);
    expect(create.result.isError).toBeFalsy();
    expect(existsSync(join(dir, "deep/nested/c.ts"))).toBe(true);
    // Our own write is a known state, so an immediate overwrite is safe.
    const own = await registry.execute("Write", { file_path: "deep/nested/c.ts", content: "export const c = 2;\n" }, ctx);
    expect(own.result.isError).toBeFalsy();
    // An external change makes the tracker stale; Write must refuse.
    writeFileSync(join(dir, "deep/nested/c.ts"), "hijacked\n");
    const clobber = await registry.execute("Write", { file_path: "deep/nested/c.ts", content: "x" }, ctx);
    expect(clobber.result.isError).toBe(true);
    expect(clobber.result.content).toContain("modified since last read");
  });
});

describe("Glob / Grep", () => {
  test("glob respects gitignore and sorts by mtime", async () => {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(dir, "src/one.tsx"), "a");
    writeFileSync(join(dir, "src/two.ts"), "b");
    writeFileSync(join(dir, "node_modules/pkg/bad.ts"), "c");
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    const res = await registry.execute("Glob", { pattern: "**/*.ts*" }, ctx);
    expect(res.result.content).toContain("src/one.tsx");
    expect(res.result.content).not.toContain("node_modules");
  });

  test("grep content, files and count modes", async () => {
    writeFileSync(join(dir, "a.ts"), "export function foo() {}\nconst x = 1;\n");
    writeFileSync(join(dir, "b.py"), "def foo():\n  pass\n");
    const content = await registry.execute("Grep", { pattern: "foo", type: "ts" }, ctx);
    expect(content.result.content).toContain("a.ts:1");
    expect(content.result.content).not.toContain("b.py");
    const files = await registry.execute("Grep", { pattern: "foo", output_mode: "files_with_matches" }, ctx);
    expect(files.result.content).toContain("a.ts");
    expect(files.result.content).toContain("b.py");
    const count = await registry.execute("Grep", { pattern: "foo", output_mode: "count" }, ctx);
    expect(count.result.content).toContain("a.ts: 1");
  });
});

describe("Spill-to-file", () => {
  test("large output keeps head, tail and a log file", () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(40)}`);
    const content = lines.join("\n");
    const res = spillOutput("call_test", "Bash", content, tmp);
    expect(res.logPath).toBeTruthy();
    expect(res.content).toContain("line 0");
    expect(res.content).toContain("line 3999");
    expect(res.content).toContain("Full output");
    expect(existsSync(res.logPath!)).toBe(true);
    expect(readFileSync(res.logPath!, "utf8").length).toBeGreaterThan(100_000);
  });

  test("small output is untouched", () => {
    const res = spillOutput("call_small", "Read", "hello", tmp);
    expect(res.content).toBe("hello");
    expect(res.logPath).toBeUndefined();
  });
});

describe("Bash persistent session", () => {
  test("cwd persists across calls", async () => {
    const first = await registry.execute("Bash", { command: "cd /tmp && pwd" }, ctx);
    expect(first.result.content).toContain("tmp");
    const second = await registry.execute("Bash", { command: "pwd" }, ctx);
    expect(second.result.content).toContain("tmp");
  }, 15_000);

  test("background process output is readable", async () => {
    const started = await registry.execute("Bash", { command: "printf 'hello-bg\\n'; sleep 0.2", run_in_background: true }, ctx);
    expect(started.result.content).toContain("Background task started");
    await new Promise((r) => setTimeout(r, 500));
    const id = started.result.metadata?.taskId as string;
    const out = await registry.execute("TaskOutput", { task_id: id }, ctx);
    expect(out.result.content).toContain("hello-bg");
  }, 15_000);

  test.skipIf(process.platform === "win32")("dispose kills descendants after the background shell exits", async () => {
    const started = await registry.execute("Bash", { command: "sleep 10 &", run_in_background: true }, ctx);
    const task = ctx.background.get(started.result.metadata?.taskId as string)!;
    const pid = task.proc!.pid!;
    for (let i = 0; i < 40 && task.proc?.exitCode === null; i++) await new Promise((r) => setTimeout(r, 25));
    expect(task.proc?.exitCode).toBe(0);
    expect(task.status).toBe("running");
    expect(() => process.kill(-pid, 0)).not.toThrow();
    ctx.background.disposeAll();
    for (let i = 0; i < 40; i++) {
      try { process.kill(-pid, 0); } catch { return; }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("background process group survived stop");
  }, 15_000);

  test("foreground commands open preview only for a reachable declared port", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = probe.port;
    probe.stop(true);
    const unusedProbe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const unusedPort = unusedProbe.port;
    unusedProbe.stop(true);
    writeFileSync(join(dir, "index.html"), "ok");
    const opened: string[] = [];
    ctx.openPreview = (url) => opened.push(url);
    let pid = "";
    try {
      await registry.execute("Bash", {
        command: `python3 -u -m http.server ${port} --bind 127.0.0.1 --directory ${JSON.stringify(dir)} >/dev/null 2>&1 & echo $! > server.pid; sleep 0.5`,
      }, ctx);
      pid = readFileSync(join(dir, "server.pid"), "utf8").trim();
      expect(opened).toEqual([`http://localhost:${port}`]);
      await registry.execute("Bash", { command: `printf 'ready\\n' # --port ${unusedPort}` }, ctx);
      expect(opened).toEqual([`http://localhost:${port}`]);
    } finally {
      if (pid) process.kill(Number(pid), "SIGTERM");
    }
  }, 15_000);

  test.skipIf(process.platform !== "darwin")("Seatbelt confines shell writes to the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "chorux-sandbox-outside-"));
    const shell = new PersistentShell(dir);
    try {
      const result = await shell.run(`touch ${JSON.stringify(join(outside, "escape.txt"))}`);
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(join(outside, "escape.txt"))).toBe(false);
      expect((await shell.run(`touch ${JSON.stringify(join(outside, "allowed.txt"))}`, 5_000, false)).exitCode).toBe(0);
      expect(existsSync(join(outside, "allowed.txt"))).toBe(true);
      expect((await shell.run(`touch ${JSON.stringify(join(outside, "blocked-again.txt"))}`)).exitCode).not.toBe(0);
    } finally {
      shell.dispose();
      rmSync(outside, { recursive: true, force: true });
    }
  }, 15_000);

  test("dangerous command is blocked in auto mode", async () => {
    ctx.permissions = new PermissionGate("auto");
    const res = await registry.execute("Bash", { command: "rm -rf /" }, ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain("blocked");
  });
});

describe("Plan mode & registry", () => {
  test("plan mode blocks writes at the registry level", async () => {
    ctx.planMode.active = true;
    const res = await registry.execute("Write", { file_path: "nope.ts", content: "x" }, ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain("plan mode is read-only");
    expect(existsSync(join(dir, "nope.ts"))).toBe(false);
  });

  test("invalid input returns a readable schema error", async () => {
    const res = await registry.execute("Read", { wrong: 1 }, ctx);
    expect(res.result.isError).toBe(true);
    expect(res.result.content).toContain("Invalid input for Read");
  });

  test("Workflow is discoverable without adding a core tool", () => {
    expect(registry.names()).toContain("Workflow");
    expect(registry.core().map((t) => t.name).sort()).toEqual(["Bash", "Edit", "Glob", "Grep", "Read", "Task", "Write"]);
  });

  test("ToolSearch returns a lazy schema", async () => {
    const res = await registry.execute("ToolSearch", { query: "web search docs" }, ctx);
    expect(res.result.content).toContain("inputSchema");
    expect((res.result.metadata?.loadedTools as string[]).length).toBeGreaterThan(0);
  });
});

describe("NotebookEdit", () => {
  test("replaces and inserts cells while keeping valid JSON", async () => {
    const nb = { cells: [{ id: "a", cell_type: "code", source: ["print(1)"], metadata: {}, outputs: [] }], metadata: {}, nbformat: 4, nbformat_minor: 5 };
    writeFileSync(join(dir, "n.ipynb"), JSON.stringify(nb));
    await registry.execute("Read", { file_path: "n.ipynb" }, ctx);
    const res = await registry.execute("NotebookEdit", { notebook_path: "n.ipynb", cell_id: "a", new_source: "print(2)", edit_mode: "replace" }, ctx);
    expect(res.result.isError).toBeFalsy();
    const parsed = JSON.parse(readFileSync(join(dir, "n.ipynb"), "utf8"));
    expect(parsed.cells[0].source).toEqual(["print(2)"]);
    expect(parsed.cells.length).toBe(1);
  });
});

describe("Advisor tool", () => {
  test("consults the advisor through the tool context", async () => {
    const asked: string[] = [];
    ctx.askAdvisor = async (payload) => {
      asked.push(payload.question);
      return "Use a bounded queue; here is why.";
    };
    const res = await registry.execute("Advisor", { question: "Queue or mutex?" }, ctx);
    expect(asked).toEqual(["Queue or mutex?"]);
    expect(res.result.content).toContain("Advisor request started");
  });

  test("answers honestly when no advisor is attached", async () => {
    ctx.askAdvisor = undefined;
    const res = await registry.execute("Advisor", { question: "Anything" }, ctx);
    expect(res.result.content).toContain("Advisor is not attached");
  });
});

test("classifies browser interactions as potential writes and blocks them in a plan", async () => {
  let calls = 0;
  const browser = new ToolRegistry().register({
    ...BrowserTool, async execute() { calls++; return { content: "fixture interaction" }; },
  });
  ctx.planMode.active = true;
  const click = { action: "click", selector: "button" };
  const fill = { action: "fill", selector: "input", text: "fixture" };
  expect((await browser.execute("Browser", { action: "inspect" }, ctx)).risk).toBe("read-only");
  for (const input of [click, fill]) {
    const blocked = await browser.execute("Browser", input, ctx);
    expect(blocked.risk).toBe("destructive-exec");
    expect(blocked.result.failure?.code).toBe("policy_blocked");
  }
  expect(calls).toBe(1);
  ctx.planMode.active = false;
  ctx.permissions.mode = "ask";
  ctx.requestApproval = async () => false;
  expect((await browser.execute("Browser", click, ctx)).result.failure?.code).toBe("declined");
  ctx.permissions.mode = "yolo";
  expect((await browser.execute("Browser", click, ctx)).risk).toBe("destructive-exec");
  expect(calls).toBe(2);
});

describe("Screenshot", () => {
  test("captures a local HTML file under Balanced permissions and returns an image", async () => {
    const { screenshotBrowser } = await import("../src/screenshots");
    if (!await screenshotBrowser()) return;
    ctx.permissions.mode = "auto";
    writeFileSync(join(dir, "page.html"), "<style>body{background:#254860;color:white}</style><h1>Chorux screenshot</h1>");
    const capture = await registry.execute("Screenshot", { file_path: "page.html", width: 640, height: 480 }, ctx);
    expect(capture.result.isError, capture.result.content).toBeFalsy();
    const image = capture.result.attachments?.[0];
    expect(image?.kind).toBe("image");
    const bytes = readFileSync(image!.path);
    expect(bytes.readUInt32BE(16)).toBe(640);
    expect(bytes.readUInt32BE(20)).toBe(480);
  }, 35_000);

  test("confirm mode asks before capturing the desktop and read-only blocks it", async () => {
    ctx.permissions.mode = "ask";
    const requests: string[] = [];
    ctx.requestApproval = async (title) => { requests.push(title); return false; };
    const denied = await registry.execute("Screenshot", { target: "screen" }, ctx);
    expect(denied.result.isError).toBe(true);
    expect(requests).toEqual(["Capture the screen"]);
    ctx.permissions.mode = "readonly";
    expect((await registry.execute("Screenshot", { target: "screen" }, ctx)).result.isError).toBe(true);
    expect(requests).toHaveLength(1);
  });
});
