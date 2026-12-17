import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalMetadata } from "@chorux/core";
import { suggestAllowPattern } from "@chorux/security";
import { Storage } from "@chorux/storage";
import {
  createToolRegistry, FileStateTracker, matchPermissionRule, PermissionGate, PersistentShell, BackgroundProcesses,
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
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const opened: string[] = [];
    ctx.openPreview = (url) => opened.push(url);
    try {
      await registry.execute("Bash", { command: `printf 'ready\\n' # --port ${probe.port}` }, ctx);
      expect(opened).toEqual([`http://localhost:${probe.port}`]);
      const unusedProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
      const unusedPort = unusedProbe.port;
      unusedProbe.stop(true);
      await registry.execute("Bash", { command: `printf 'ready\\n' # --port ${unusedPort}` }, ctx);
      expect(opened).toEqual([`http://localhost:${probe.port}`]);
    } finally {
      probe.stop(true);
    }
  }, 15_000);

  test("foreground programs cannot consume the shell command stream", async () => {
    mkdirSync(join(dir, "nested"));
    const result = await ctx.shell.run(`cd nested
export CHORUX_TEST_VALUE="it's persistent"
cat >/dev/null
cat <<'INPUT'
explicit stdin
INPUT
(exit 7)`, 1_000, false);
    expect(result.stdout.trimEnd()).toBe("explicit stdin");
    expect(realpathSync(result.cwd)).toBe(realpathSync(join(dir, "nested")));
    expect(result.exitCode).toBe(7);

    const next = await ctx.shell.run(`printf '%s' "$CHORUX_TEST_VALUE"`, 1_000, false);
    expect(next.stdout).toBe("it's persistent");
    expect(next.exitCode).toBe(0);
  });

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
    expect(registry.core().map((t) => t.name).sort()).toEqual(["Bash", "Edit", "FindSymbol", "Glob", "Grep", "Read", "RepoMap", "Task", "Write"]);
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

describe("Permission rules, ApprovalResponsePayload & trusted paths", () => {
  test("matchPermissionRule matches exact tools, prefixes, domains, and paths safely", () => {
    expect(matchPermissionRule("Bash", "Bash", { command: "ls" }, dir)).toBe(true);
    expect(matchPermissionRule("Edit", "NotebookEdit", { notebook_path: "a.ipynb" }, dir)).toBe(false);
    expect(matchPermissionRule("Writ*", "Write", { file_path: "a.ts" }, dir)).toBe(true);
    expect(matchPermissionRule("mcp__github__*", "mcp__github__list_issues", {}, dir)).toBe(true);

    expect(matchPermissionRule("Bash(git status:*)", "Bash", { command: "git status" }, dir)).toBe(true);
    expect(matchPermissionRule("Bash(git status:*)", "Bash", { command: "git status --short" }, dir)).toBe(true);
    expect(matchPermissionRule("Bash(git status:*)", "Bash", { command: "git status2" }, dir)).toBe(false);
    expect(matchPermissionRule("Bash(git status:*)", "Bash", { command: "git status && rm -rf /" }, dir)).toBe(false);
    expect(matchPermissionRule("Bash(echo:*)", "Bash", { command: "echo $(id)" }, dir)).toBe(false);

    expect(matchPermissionRule("WebFetch(github.com)", "WebFetch", { url: "https://github.com/org/repo" }, dir)).toBe(true);
    expect(matchPermissionRule("WebFetch(github.com)", "WebFetch", { url: "https://api.github.com/repos" }, dir)).toBe(true);
    expect(matchPermissionRule("WebFetch(github.com)", "WebFetch", { url: "https://evilgithub.com/foo" }, dir)).toBe(false);
    expect(matchPermissionRule("WebFetch(*.github.com)", "WebFetch", { url: "https://raw.github.com/a" }, dir)).toBe(true);

    expect(matchPermissionRule("Edit(/dir/*)", "Edit", { file_path: "/dir/a.ts" }, dir)).toBe(true);
    expect(matchPermissionRule("Edit(/dir/*)", "Edit", { file_path: "/dir/sub/a.ts" }, dir)).toBe(false);
    expect(matchPermissionRule("Edit(/dir/**)", "Edit", { file_path: "/dir/sub/a.ts" }, dir)).toBe(true);
    expect(matchPermissionRule("Edit(/dir/*)", "Edit", { file_path: "/other/dir/a.ts" }, dir)).toBe(false);
    expect(matchPermissionRule("Write(src/**/*.ts)", "Write", { file_path: "src/a/b.ts" }, dir)).toBe(true);
    expect(matchPermissionRule("Read(/etc/hosts)", "Read", { file_path: "/etc/hosts" }, dir)).toBe(true);
    expect(matchPermissionRule("FileOps(/opt/data/*)", "FileOps", { path: "/opt/data/item.json" }, dir)).toBe(true);

    const bashRule = suggestAllowPattern("Bash", { command: "bun test packages/tools" }, dir);
    expect(matchPermissionRule(bashRule, "Bash", { command: "bun test packages/tools" }, dir)).toBe(true);
    const webRule = suggestAllowPattern("WebFetch", { url: "https://github.com/foo" }, dir);
    expect(matchPermissionRule(webRule, "WebFetch", { url: "https://github.com/foo" }, dir)).toBe(true);
    const editRule = suggestAllowPattern("Edit", { file_path: "/outside/folder/a.ts" }, dir);
    expect(matchPermissionRule(editRule, "Edit", { file_path: "/outside/folder/a.ts" }, dir)).toBe(true);
  });

  test("deny beats allow, and allow/sessionAllow bypass ask prompts while DANGEROUS still prompts", async () => {
    const gate = new PermissionGate("ask", ["Bash(git status:*)"], ["Bash(rm:*)"]);
    const prompts: string[] = [];
    ctx.permissions = gate;
    ctx.requestApproval = async (title) => {
      prompts.push(title);
      return false;
    };

    const blocked = await gate.check("Bash", "destructive-exec", { command: "rm -rf /tmp/x" }, ctx);
    expect(blocked.allowed).toBe(false);
    expect(blocked.code).toBe("policy_blocked");

    const allowed = await gate.check("Bash", "destructive-exec", { command: "git status --short" }, ctx);
    expect(allowed.allowed).toBe(true);
    expect(prompts).toHaveLength(0);

    const dangerous = await gate.check("Bash", "destructive-exec", { command: "sudo echo hi" }, ctx);
    expect(dangerous.allowed).toBe(false);
    expect(prompts).toEqual(["Dangerous command"]);
  });

  test("PermissionGate check attaches ApprovalMetadata with inline diff preview for Edit and Write", async () => {
    const gate = new PermissionGate("ask");
    ctx.permissions = gate;
    let capturedMeta: ApprovalMetadata | undefined;
    ctx.requestApproval = async (_title, _detail, _integration, meta) => {
      capturedMeta = meta;
      return false;
    };

    const res = await gate.check("Edit", "reversible-write", {
      file_path: "src/app.ts",
      old_string: "const x = 1;",
      new_string: "const x = 2;",
    }, ctx);
    expect(res.meta?.diffPreview).toContain("- const x = 1;");
    expect(res.meta?.diffPreview).toContain("+ const x = 2;");
    expect(capturedMeta?.riskLevel).toBe("reversible-write");
    expect(capturedMeta?.suggestedPattern).toBe("Edit");
  });

  test("isPathTrusted respects workspace, trustedPaths, and /tmp", () => {
    const outside = mkdtempSync(join(tmpdir(), "chorux-trusted-check-"));
    try {
      const gate = new PermissionGate("auto", [], [], { trustedPaths: [outside] });
      expect(gate.isPathTrusted(join(dir, "a.ts"), dir)).toBe(true);
      expect(gate.isPathTrusted(join(outside, "b.ts"), dir)).toBe(true);
      expect(gate.isPathTrusted("/tmp/chorux-scratch.txt", dir)).toBe(true);
      expect(gate.isPathTrusted("/etc/passwd", dir)).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("ToolRegistry.execute persists session, always, and trustPath approval decisions", async () => {
    const persistedRules: string[] = [];
    const persistedPaths: string[] = [];
    const outside = mkdtempSync(join(homedir(), ".chorux-trust-outside-"));
    try {
      ctx.permissions = new PermissionGate("ask", [], [], {
        onPersistAllowRule: (rule) => persistedRules.push(rule),
        onPersistTrustedPath: (dirPath) => persistedPaths.push(dirPath),
      });

      let prompts = 0;
      ctx.requestApproval = async () => {
        prompts++;
        return { requestId: `req_${prompts}`, approved: true, decision: "session" };
      };
      const first = await registry.execute("Bash", { command: "echo one" }, ctx);
      expect(first.result.isError).toBeFalsy();
      expect(ctx.permissions.sessionAllow).toContain("Bash(echo:*)");
      const second = await registry.execute("Bash", { command: "echo two" }, ctx);
      expect(second.result.isError).toBeFalsy();
      expect(prompts).toBe(1);

      ctx.requestApproval = async () => ({
        requestId: "req_always",
        approved: true,
        decision: "always",
        pattern: "Bash(printf:*)",
      });
      const third = await registry.execute("Bash", { command: "printf ok" }, ctx);
      expect(third.result.isError).toBeFalsy();
      expect(persistedRules).toEqual(["Bash(printf:*)"]);
      expect(ctx.permissions.allow).toContain("Bash(printf:*)");

      ctx.permissions.mode = "auto";
      ctx.requestApproval = async () => ({
        requestId: "req_trust",
        approved: true,
        decision: "always",
        trustPath: outside,
      });
      const outFile1 = join(outside, "first.txt");
      const outFile2 = join(outside, "second.txt");
      const w1 = await registry.execute("Write", { file_path: outFile1, content: "one\n" }, ctx);
      expect(w1.result.isError).toBeFalsy();
      expect(persistedPaths).toEqual([outside]);

      ctx.requestApproval = async () => { throw new Error("should not prompt again for trusted folder"); };
      const w2 = await registry.execute("Write", { file_path: outFile2, content: "two\n" }, ctx);
      expect(w2.result.isError).toBeFalsy();
      expect(readFileSync(outFile2, "utf8")).toBe("two\n");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "darwin")("BashTool wires trustedPaths into Seatbelt and appends denial hints when blocked", async () => {
    const trustedOutside = mkdtempSync(join(tmpdir(), "chorux-sb-trusted-"));
    const blockedOutside = mkdtempSync(join(tmpdir(), "chorux-sb-blocked-"));
    try {
      ctx.permissions = new PermissionGate("auto", [], [], { trustedPaths: [trustedOutside] });
      const allowedWrite = await registry.execute("Bash", {
        command: `touch ${JSON.stringify(join(trustedOutside, "ok.txt"))}`,
      }, ctx);
      expect(allowedWrite.result.isError, allowedWrite.result.content).toBeFalsy();
      expect(existsSync(join(trustedOutside, "ok.txt"))).toBe(true);

      const deniedWrite = await registry.execute("Bash", {
        command: `touch ${JSON.stringify(join(blockedOutside, "nope.txt"))}`,
      }, ctx);
      expect(deniedWrite.result.isError).toBe(true);
      expect(deniedWrite.result.content).toContain("[Sandbox hint]");
      expect(deniedWrite.result.metadata?.sandboxDenied).toBe(true);
      expect(existsSync(join(blockedOutside, "nope.txt"))).toBe(false);
    } finally {
      rmSync(trustedOutside, { recursive: true, force: true });
      rmSync(blockedOutside, { recursive: true, force: true });
    }
  }, 15_000);

  test("BashTool sudo does not hang on /dev/tty in yolo mode", async () => {
    ctx.permissions = new PermissionGate("yolo");
    const res = await registry.execute("Bash", { command: "sudo echo yolo", timeout: 5_000 }, ctx);
    expect(res.result.metadata?.timedOut).toBeFalsy();
  }, 10_000);

  test("blocks workspace symlink escapes on Write/Edit/Read/Glob/Grep and enforces tool timeout", async () => {
    const outside = mkdtempSync(join(tmpdir(), "chorux-symlink-outside-"));
    try {
      const secretFile = join(outside, "secret.txt");
      writeFileSync(secretFile, "marker_outside_leak_value\n");
      symlinkSync(outside, join(dir, "linked-dir"));
      symlinkSync(secretFile, join(dir, "linked-file.txt"));

      ctx.permissions = new PermissionGate("auto");
      ctx.requestApproval = async () => false;

      const writeDenied = await registry.execute("Write", {
        file_path: "linked-dir/pwn.txt",
        content: "oops",
      }, ctx);
      expect(writeDenied.result.isError).toBe(true);
      expect(existsSync(join(outside, "pwn.txt"))).toBe(false);

      const readDenied = await registry.execute("Read", { file_path: "linked-file.txt" }, ctx);
      expect(readDenied.result.isError).toBe(true);
      expect(readDenied.result.failure?.code).toBe("policy_blocked");

      const globRes = await registry.execute("Glob", { pattern: "**/*" }, ctx);
      expect(globRes.result.content).not.toContain("secret.txt");

      const grepRes = await registry.execute("Grep", { pattern: "marker_outside_leak_value" }, ctx);
      expect(grepRes.result.content).toContain("No matches for");
      expect(grepRes.result.content).not.toContain("linked-");

      // Spilled outputs get 0600 file permissions
      const spill = spillOutput("call_perm", "Bash", "A".repeat(120_000), tmp);
      expect(spill.logPath).toBeTruthy();
      if (process.platform !== "win32") {
        expect(statSync(spill.logPath!).mode & 0o777).toBe(0o600);
      }

      // Per-tool execution timeout aborts stuck tools cleanly
      const { z } = await import("zod");
      const hangRegistry = new ToolRegistry();
      hangRegistry.register({
        name: "Hang",
        description: "Hang until signal",
        schema: z.object({}),
        risk: "read-only",
        concurrency: "parallel",
        execute: async (_input, toolCtx) => {
          await new Promise<void>((_, reject) => {
            toolCtx.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
          return { content: "done" };
        },
      });
      const timedOut = await hangRegistry.execute("Hang", {}, ctx, "call_timeout", undefined, 40);
      expect(timedOut.result.isError).toBe(true);
      expect(timedOut.result.failure?.code).toBe("timeout");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 15_000);
});

test("Bash preserves an existing top-level temporary file across sessions", async () => {
  if (process.platform === "win32") return;
  const target = "/tmp/chorux-test-" + crypto.randomUUID() + ".ts";
  writeFileSync(target, "previous session", { flag: "wx" });
  try {
    for (const command of [`echo next > ${target}`, `cat > "${target}" <<'EOF'\nnext\nEOF`, `echo next >> '${target}'`]) {
      const res = await registry.execute("Bash", { command }, ctx);
      expect(res.result.isError).toBeTrue();
      expect(res.result.content).toContain("mktemp -d");
      expect(readFileSync(target, "utf8")).toBe("previous session");
    }
    const ok = await registry.execute("Bash", { command: 'echo next > .chorux/tmp/probe.ts' }, ctx);
    expect(ok.result.isError).toBeFalsy();
  } finally { rmSync(target); }
});
