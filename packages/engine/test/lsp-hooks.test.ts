import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkFileDiagnostics,
  DiagnosticBaselineTracker,
  evaluateHooks,
  evaluateRunHooks,
  loadLifecycleHooks,
  loadRunHooks,
  LspManager,
  matchesHookPattern,
  runLifecycleHooks,
  saveLifecycleHooks,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix = "chorux-lsp-hooks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Create a tiny Bun-powered stdio LSP server speaking Content-Length JSON-RPC 2.0.
 * Logs received methods/params to `logPath` so tests can verify protocol behavior.
 */
function createMockLspServer(dir: string): { scriptPath: string; logPath: string } {
  const scriptPath = join(dir, "mock-lsp-server.ts");
  const logPath = join(dir, "lsp-events.jsonl");

  const source = `
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const docs = new Map<string, { version: number; text: string }>();
let buf: Buffer = Buffer.alloc(0);

function log(entry: unknown) {
  appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}

function send(msg: unknown) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.from(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`, "ascii");
  process.stdout.write(Buffer.concat([header, body]));
}

function publishDiagsFor(uri: string, text: string) {
  const diagnostics: Array<Record<string, unknown>> = [];
  const lines = text.split("\\n");
  lines.forEach((line, idx) => {
    if (line.includes("LEGACY_ERR")) {
      diagnostics.push({
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        severity: 1,
        code: 2322,
        source: "mock-ts",
        message: "Type ‘string’ is not assignable to type ‘number’ — legacy",
      });
    }
    if (line.includes("NEW_ERR")) {
      diagnostics.push({
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: line.length } },
        severity: 1,
        code: 2304,
        source: "mock-ts",
        message: "Cannot find name ‘missingSymbol’ …",
      });
    }
    if (line.includes("HINT_ONLY")) {
      diagnostics.push({
        range: { start: { line: idx, character: 0 }, end: { line: idx, character: 4 } },
        severity: 4,
        message: "Unused hint",
      });
    }
  });
  send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri, diagnostics },
  });
}

function handle(msg: any) {
  log({ method: msg.method, id: msg.id, params: msg.params });

  if (msg.method === "initialize") {
    // Send a server->client request before replying to verify bidirectional framing!
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "workspace/configuration",
      params: { items: [{ section: "typescript" }] },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
        },
      },
    });
    return;
  }

  if (msg.method === "textDocument/didOpen") {
    const td = msg.params.textDocument;
    docs.set(td.uri, { version: td.version, text: td.text });
    publishDiagsFor(td.uri, td.text);
    return;
  }

  if (msg.method === "textDocument/didChange") {
    const td = msg.params.textDocument;
    const text = msg.params.contentChanges?.[0]?.text ?? "";
    docs.set(td.uri, { version: td.version, text });
    publishDiagsFor(td.uri, text);
    return;
  }

  if (msg.method === "textDocument/definition") {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [{
        uri,
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
      }],
    });
    return;
  }

  if (msg.method === "textDocument/references") {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        { uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } },
        { uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } } },
      ],
    });
    return;
  }

  if (msg.method === "textDocument/hover") {
    const uri = msg.params.textDocument.uri;
    const doc = docs.get(uri);
    if (doc?.text.includes("HANG_HOVER")) {
      return; // intentionally stall to test request timeout
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contents: { kind: "markdown", value: "\`\`\`ts\\nfunction greet(name: string): string\\n\`\`\`" },
      },
    });
    return;
  }

  if (msg.method === "textDocument/documentSymbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "greet",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } },
          selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } },
          children: [
            {
              name: "innerHelper",
              kind: 12,
              range: { start: { line: 0, character: 15 }, end: { line: 0, character: 20 } },
              selectionRange: { start: { line: 0, character: 15 }, end: { line: 0, character: 20 } },
            },
          ],
        },
      ],
    });
    return;
  }

  if (msg.method === "workspace/symbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "GlobalConfig",
          kind: 11,
          location: {
            uri: "file:///workspace/config.ts",
            range: { start: { line: 4, character: 0 }, end: { line: 4, character: 12 } },
          },
        },
      ],
    });
    return;
  }

  if (msg.id !== undefined && !msg.method) {
    // response to workspace/configuration
    return;
  }

  if (msg.method === "exit") {
    process.exit(0);
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) break;
    const header = buf.subarray(0, sep).toString("ascii");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    handle(JSON.parse(body));
  }
});
`;

  writeFileSync(scriptPath, source, "utf8");
  return { scriptPath, logPath };
}

test("LspManager spawns mock stdio LSP server, runs handshake, syncs versions, and handles RPC methods", async () => {
  const dir = makeTempDir();
  const { scriptPath, logPath } = createMockLspServer(dir);
  const filePath = join(dir, "src", "greet.ts");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(filePath, "function greet() {}\n// LEGACY_ERR\n", "utf8");

  // Also test local node_modules/.bin/typescript-language-server wrapper discovery!
  const binDir = join(dir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = join(binDir, "typescript-language-server");
  writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(wrapperPath, 0o755);

  const lsp = new LspManager({
    workspaceRoot: dir,
    requestTimeoutMs: 4000,
    diagnosticsWaitMs: 3000,
    env: { PATH: process.env.PATH ?? "", HOME: dir },
  });

  try {
    const initialStatus = lsp.status().find((s) => s.language === "typescript");
    expect(initialStatus).toMatchObject({
      language: "typescript",
      available: true,
      running: false,
      root: dir,
    });

    // 1. diagnostics() lazily initializes and sends didOpen + receives publishDiagnostics (with UTF-8 content)
    const diagsV1 = await lsp.diagnostics(filePath, "function greet() {}\n// LEGACY_ERR\n// HINT_ONLY\n");
    expect(diagsV1.some((d) => d.message.includes("LEGACY_ERR") || d.message.includes("legacy"))).toBe(true);

    const runningStatus = lsp.status().find((s) => s.language === "typescript");
    expect(runningStatus).toMatchObject({ language: "typescript", available: true, running: true });

    // 2. Sync the saved edit and verify diagnostics for document version 2.
    const clean = "function greet() {}\nconst clean = true;\n";
    writeFileSync(filePath, clean, "utf8");
    await lsp.syncDocument(filePath, clean);
    const diagsV2 = await lsp.diagnostics(filePath);
    expect(diagsV2).toEqual([]);

    // 3. definition, references, hover, symbols
    const defs = await lsp.definition(filePath, 0, 9);
    expect(defs).toHaveLength(1);
    expect(defs[0].range.start).toEqual({ line: 0, character: 9 });

    const refs = await lsp.references(filePath, 0, 9);
    expect(refs).toHaveLength(2);

    const hoverText = await lsp.hover(filePath, 0, 9);
    expect(hoverText).toContain("function greet(name: string): string");

    const fileSymbols = await lsp.symbols("inner", filePath);
    expect(fileSymbols).toEqual([
      expect.objectContaining({ name: "innerHelper", containerName: "greet" }),
    ]);

    const wsSymbols = await lsp.symbols("Global");
    expect(wsSymbols).toEqual([expect.objectContaining({ name: "GlobalConfig" })]);

    // Verify JSON-RPC wire log shows initialize, initialized, didOpen (v1), didChange (v2)
    const logged = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const initCall = logged.find((e) => e.method === "initialize");
    expect(initCall).toBeDefined();
    expect(initCall.params.rootUri).toContain("file://");
    expect(initCall.params.workspaceFolders).toHaveLength(1);
    expect(initCall.params.capabilities.textDocument.publishDiagnostics).toBeDefined();

    const didOpen = logged.find((e) => e.method === "textDocument/didOpen");
    expect(didOpen.params.textDocument.version).toBe(1);
    const didChange = logged.find((e) => e.method === "textDocument/didChange");
    expect(didChange.params.textDocument.version).toBe(2);
  } finally {
    lsp.dispose();
  }

  expect(lsp.status().find((s) => s.language === "typescript")?.running).toBe(false);
});

test("LspManager degrades gracefully when binaries are missing and enforces request timeouts", async () => {
  const dir = makeTempDir();
  const missingLsp = new LspManager({
    workspaceRoot: dir,
    env: { PATH: "", HOME: dir },
  });

  try {
    const statuses = missingLsp.status();
    expect(statuses.length).toBeGreaterThanOrEqual(4);
    for (const s of statuses) {
      expect(s.available).toBe(false);
      expect(s.running).toBe(false);
    }

    const file = join(dir, "app.ts");
    writeFileSync(file, "const x = 1;\n", "utf8");
    await expect(missingLsp.syncDocument(file)).resolves.toBeUndefined();
    expect(await missingLsp.diagnostics(file)).toEqual([]);
    expect(await missingLsp.definition(file, 0, 0)).toEqual([]);
    expect(await missingLsp.references(file, 0, 0)).toEqual([]);
    expect(await missingLsp.hover(file, 0, 0)).toBeNull();
    expect(await missingLsp.symbols("x", file)).toEqual([]);
  } finally {
    missingLsp.dispose();
  }

  // Request timeout test against hanging hover handler
  const { scriptPath } = createMockLspServer(dir);
  const timeoutLsp = new LspManager({
    workspaceRoot: dir,
    requestTimeoutMs: 120,
    servers: {
      typescript: { command: process.execPath, args: [scriptPath] },
    },
  });
  try {
    const stallFile = join(dir, "stall.ts");
    writeFileSync(stallFile, "// HANG_HOVER\n", "utf8");
    await expect(timeoutLsp.hover(stallFile, 0, 0)).rejects.toThrow(/timed out/i);
  } finally {
    timeoutLsp.dispose();
  }
});

test("DiagnosticBaselineTracker filters pre-existing errors and surfaces only newly introduced diagnostics", async () => {
  const dir = makeTempDir();
  const { scriptPath } = createMockLspServer(dir);
  const filePath = join(dir, "legacy.ts");
  const initialContent = "const a = 1; // LEGACY_ERR\nconst b = 2;\n";
  writeFileSync(filePath, initialContent, "utf8");

  const lsp = new LspManager({
    workspaceRoot: dir,
    diagnosticsWaitMs: 1000,
    servers: {
      typescript: { command: process.execPath, args: [scriptPath] },
    },
  });

  try {
    const tracker = new DiagnosticBaselineTracker(dir);
    const baseline = await tracker.capture(dir, filePath, initialContent, { lsp });
    expect(baseline.size).toBe(1);

    // Re-capturing without force should keep original baseline even if content changed
    const secondCapture = await tracker.capture(dir, filePath, initialContent + "// NEW_ERR\n", { lsp });
    expect(secondCapture.size).toBe(1);

    // Edit that keeps pre-existing error without introducing new errors -> null
    const sameErrResult = await checkFileDiagnostics(
      dir,
      filePath,
      "const a = 1; // LEGACY_ERR\nconst b = 3;\n// HINT_ONLY\n",
      { lsp, baselineKeys: tracker.get(filePath, dir) },
    );
    expect(sameErrResult).toBeNull();

    // Edit that introduces a NEW error -> surfaces ONLY the new error (not legacy!)
    const newErrResult = await checkFileDiagnostics(
      dir,
      filePath,
      "const a = 1; // LEGACY_ERR\nconst b = 3;\nconst c = missingSymbol; // NEW_ERR\n",
      { lsp, baselineKeys: tracker.get(filePath, dir) },
    );
    expect(newErrResult).not.toBeNull();
    expect(newErrResult).toContain("Cannot find name");
    // The pre-existing 2322 must be filtered out. The filename itself is
    // "legacy.ts" and is prefixed to every line, so assert on the diagnostic.
    expect(newErrResult).not.toContain("2322");
    expect(newErrResult).not.toContain("not assignable");

    // 3-argument backwards-compatible JSON check still works
    expect(await checkFileDiagnostics(dir, "data.json", '{"ok": true}')).toBeNull();
    expect(await checkFileDiagnostics(dir, "data.json", "{bad")).toContain("JSON syntax error");
  } finally {
    lsp.dispose();
  }
});

test("matchesHookPattern supports wildcards, pipes, globs, and regex", () => {
  expect(matchesHookPattern(undefined, "Bash")).toBe(true);
  expect(matchesHookPattern("", "Edit")).toBe(true);
  expect(matchesHookPattern("*", "Read")).toBe(true);
  expect(matchesHookPattern("Bash", undefined)).toBe(false);

  expect(matchesHookPattern("Edit|Write|MultiEdit", "Edit")).toBe(true);
  expect(matchesHookPattern("Edit|Write|MultiEdit", "Write")).toBe(true);
  expect(matchesHookPattern("Edit|Write|MultiEdit", "Read")).toBe(false);

  expect(matchesHookPattern("Bash(*)", "Bash(ls -la /tmp)")).toBe(true);
  expect(matchesHookPattern("Bash(*)", "Bash")).toBe(true);
  expect(matchesHookPattern("Bash(*)", "Edit")).toBe(false);
  expect(matchesHookPattern("Bash(rm *)", "Bash(rm -rf /tmp)")).toBe(true);
  expect(matchesHookPattern("Bash(rm *)", "Bash(echo hello)")).toBe(false);
  expect(matchesHookPattern("Bash(rm *)", "Bash")).toBe(false);

  expect(matchesHookPattern("/^mcp__.*__delete$/", "mcp__db__delete")).toBe(true);
  expect(matchesHookPattern("/^mcp__.*__delete$/", "mcp__db__read")).toBe(false);
});

test("lifecycle hooks load from project/global configs, execute shell hooks, block on exit 2, and inject context", async () => {
  const prevHome = process.env.HOME;
  const fakeHome = makeTempDir("chorux-home-");
  const project = makeTempDir("chorux-proj-");
  process.env.HOME = fakeHome;

  try {
    // Global ~/.chorux/settings.json
    mkdirSync(join(fakeHome, ".chorux"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".chorux", "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ command: "echo '{\"additionalContext\": \"global-stop-ran\"}'" }],
        },
      }),
    );

    // Project .chorux/settings.json (Claude-style nested matcher entry) + .chorux/hooks.json (v1 + hooks)
    mkdirSync(join(project, ".chorux"), { recursive: true });
    writeFileSync(
      join(project, ".chorux", "settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: "Edit|Write",
              hooks: [{
                type: "command",
                command: "node -e 'let d=\"\";process.stdin.on(\"data\",c=>d+=c);process.stdin.on(\"end\",()=>{const p=JSON.parse(d);console.log(JSON.stringify({additionalContext:\"post:\" + p.toolName + \":\" + process.env.CHORUX_HOOK_EVENT}));});'",
              }],
            },
          ],
        },
      }),
    );

    // v1 workflow rules alongside lifecycle hooks in .chorux/hooks.json
    writeFileSync(
      join(project, ".chorux", "hooks.json"),
      JSON.stringify({
        version: 1,
        pre: [{ id: "start", check: "record" }],
      }),
    );

    saveLifecycleHooks(
      project,
      {
        PreToolUse: [
          {
            matcher: "Bash|Edit",
            command: "if [ \"$CHORUX_TOOL_NAME\" = \"Bash\" ]; then echo 'Dangerous Bash command' >&2; exit 2; fi; echo 'allowed'",
          },
        ],
        UserPromptSubmit: [
          {
            command: "node -e 'let d=\"\";process.stdin.on(\"data\",c=>d+=c);process.stdin.on(\"end\",()=>{const p=JSON.parse(d);if(p.prompt.includes(\"FORBIDDEN\")){console.error(\"Prompt policy denied\");process.exit(2);}console.log(\"prompt-ok\");});'",
          },
          {
            command: "exit 1", // non-2 non-zero failure: should record cleanly without blocking or throwing
          },
        ],
      },
      "project",
    );

    // Ensure v1 rules were preserved by saveLifecycleHooks!
    const v1Workflow = await loadRunHooks(project, new AbortController().signal);
    expect(v1Workflow).toBeDefined();
    const v1Results = await evaluateRunHooks(v1Workflow!, "pre");
    expect(v1Results).toHaveLength(1);
    expect(v1Results[0]).toMatchObject({ id: "start", phase: "pre", outcome: "passed" });
    expect(await evaluateHooks(v1Workflow!, "pre")).toHaveLength(1);

    const loaded = loadLifecycleHooks(project);
    expect(loaded.Stop).toHaveLength(1);
    expect(loaded.PostToolUse).toHaveLength(1);
    expect(loaded.PreToolUse).toHaveLength(1);
    expect(loaded.UserPromptSubmit).toHaveLength(2);

    // PreToolUse matching Bash -> exit 2 blocks with stderr reason
    const bashBlocked = await runLifecycleHooks({
      cwd: project,
      event: "PreToolUse",
      toolName: "Bash",
      toolInput: { command: "rm -rf /tmp/x" },
      sessionId: "sess_1",
    });
    expect(bashBlocked.blocked).toBe(true);
    expect(bashBlocked.reason).toBe("Dangerous Bash command");
    expect(bashBlocked.records).toHaveLength(1);
    expect(bashBlocked.records[0]).toMatchObject({ event: "PreToolUse", toolName: "Bash", blocked: true, exitCode: 2 });

    // PreToolUse with Read -> skipped by "Bash|Edit" matcher
    const readSkipped = await runLifecycleHooks({
      cwd: project,
      event: "PreToolUse",
      toolName: "Read",
      toolInput: { file_path: "a.ts" },
      sessionId: "sess_1",
    });
    expect(readSkipped.blocked).toBe(false);
    expect(readSkipped.records).toEqual([]);

    // PostToolUse matching Edit -> injects JSON additionalContext
    const postEdit = await runLifecycleHooks({
      cwd: project,
      event: "PostToolUse",
      toolName: "Edit",
      toolResult: { content: "ok" },
      sessionId: "sess_1",
    });
    expect(postEdit.blocked).toBe(false);
    expect(postEdit.additionalContext).toEqual(["post:Edit:PostToolUse"]);

    // UserPromptSubmit: allowed prompt injects plain-text context & records exit 1 failure cleanly
    const promptOk = await runLifecycleHooks({
      cwd: project,
      event: "UserPromptSubmit",
      prompt: "Please inspect src/",
      sessionId: "sess_1",
    });
    expect(promptOk.blocked).toBe(false);
    expect(promptOk.additionalContext).toEqual(["prompt-ok"]);
    expect(promptOk.records).toHaveLength(2);
    expect(promptOk.records[1]).toMatchObject({ exitCode: 1, blocked: false });

    // UserPromptSubmit: forbidden prompt blocked with exit 2
    const promptBlocked = await runLifecycleHooks({
      cwd: project,
      event: "UserPromptSubmit",
      prompt: "Run FORBIDDEN task",
      sessionId: "sess_1",
    });
    expect(promptBlocked.blocked).toBe(true);
    expect(promptBlocked.reason).toBe("Prompt policy denied");

    // Stop hook from global settings.json
    const stopOutcome = await runLifecycleHooks({
      cwd: project,
      event: "Stop",
      sessionId: "sess_1",
    });
    expect(stopOutcome.blocked).toBe(false);
    expect(stopOutcome.additionalContext).toEqual(["global-stop-ran"]);

    // Pure v2 .chorux/hooks.json does NOT cause loadRunHooks to throw RunHookBlocked!
    const v2OnlyProject = makeTempDir("chorux-v2only-");
    mkdirSync(join(v2OnlyProject, ".chorux"), { recursive: true });
    writeFileSync(
      join(v2OnlyProject, ".chorux", "hooks.json"),
      JSON.stringify({ PreToolUse: [{ matcher: "*", command: "true" }] }),
    );
    expect(await loadRunHooks(v2OnlyProject, new AbortController().signal)).toBeUndefined();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});
