import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationJournal, readWork, Storage } from "@chorux/storage";
import { runLifecycleHooks } from "../src/run-hooks";
import { QueryEngine } from "../src/engine";
import { autoCompactAt, BOT_WORKING_CONTEXT_CAP, Compactor, DEFAULT_WORKING_CONTEXT_CAP, extractiveFallbackSummary, ROUTINE_WORKING_CONTEXT_CAP, totalTokens } from "../src/compaction";
import { ShadowGit } from "../src/checkpoints";
import { BOT_STATIC_SYSTEM_PROMPT, CHAT_SYSTEM_PROMPT, COMPACT_SYSTEM_PROMPT, STATIC_SYSTEM_PROMPT, buildDynamicPrompt } from "../src/prompt";
import { MockProvider, modelProfile, ProviderFailure, type LlmProvider, type LlmRequest, type LlmStreamEvent } from "@chorux/llm";
import { BashTool, ToolRegistry, WriteTool, createToolRegistry } from "@chorux/tools";
import { DEFAULT_PROJECT_POLICY, registerSecretValue, sha256, STATIC_PROMPT_BOUNDARY, toolFailure, type ChatMessage, type ChoruxEvent } from "@chorux/core";

let dir = "";
let storage: Storage;
let sessionId = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-engine-"));
  storage = new Storage(":memory:");
  sessionId = storage.createSession({ cwd: dir, title: "engine test" }).id;
});

afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

function msg(role: "user" | "assistant", text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `m_${Math.random().toString(36).slice(2)}`, sessionId, role,
    parts: [{ type: "text", text }], createdAt: Date.now(), ...extra,
  };
}

describe("QueryEngine loop", () => {
  test("executes writes, records checkpoints, streams results and suggests next actions", async () => {
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    const provider = new MockProvider("mock-test", [
      {
        text: "Creating two files.",
        toolCalls: [
          { name: "Write", input: { file_path: "index.html", content: "<h1>A</h1>\n" } },
          { name: "Write", input: { file_path: "app.js", content: "console.log(\"B\")\n" } },
        ],
      },
      { text: "Both files are created and verified." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => events.push(e));

    await engine.run(sessionId, "Create a small web page");

    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("<h1>A</h1>\n");
    expect(readFileSync(join(dir, "app.js"), "utf8")).toBe("console.log(\"B\")\n");
    expect(events.some((e) => e.type === "checkpoint")).toBe(true);
    expect(events.filter((e) => e.type === "tool.end").length).toBe(2);
    expect(events.some((e) => e.type === "turn.end" && e.reason === "done")).toBe(true);
    const suggestions = events.filter((e) => e.type === "suggestions").at(-1);
    expect(suggestions?.suggestions.map(s => s.kind)).toEqual(["test"]);
    const all = storage.listMessages(sessionId);
    expect(all.some((m) => m.parts.some((p) => p.type === "tool_result" && p.name === "Write"))).toBe(true);
    expect(all.filter((m) => m.role === "assistant").length).toBe(3);
    expect(all.some((m) => m.meta?.kind === "verification")).toBe(true);
    expect(readWork(storage, sessionId)?.state).toBe("blocked");
    engine.dispose();
  }, 20_000);

  test("continues once after an edited file has a failed check and records the retry outcome", async () => {
    let attempts = 0;
    const registry = new ToolRegistry().register(WriteTool);
    registry.register({
      ...BashTool,
      async execute() {
        const exitCode = attempts++ === 0 ? 1 : 0;
        return { content: "exit " + exitCode, isError: exitCode !== 0, metadata: { exitCode } };
      },
    });
    const provider = new MockProvider("mock-verify", [
      { toolCalls: [{ name: "Write", input: { file_path: "result.txt", content: "new" } }] },
      { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] },
      { text: "Stopping early." },
      { toolCalls: [{ name: "Write", input: { file_path: "result.txt", content: "corrected" } }] },
      { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] },
      { text: "Verification completed." },
    ]);
    const engine = new QueryEngine({ storage, provider, registry });
    try {
      await engine.run(sessionId, "Make the change and verify it");
      expect(attempts).toBe(2);
      const summary = storage.getKV<{ checks: Array<{ passed: boolean }> }>(`run-summary:${sessionId}`, { checks: [] });
      expect(summary.checks.map((check) => check.passed)).toEqual([true]);
      expect(storage.listMessages(sessionId).filter((message) => message.meta?.kind === "verification")).toHaveLength(1);
    } finally { engine.dispose(); }
  }, 15_000);

  test("binds a real foreground check to its source and environment", async () => {
    writeFileSync(join(dir, "smoke.test.ts"), 'import { test, expect } from "bun:test"; test("fixture", () => expect(2 + 2).toBe(4));');
    const provider = new MockProvider("fixture", [
      { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] },
      { text: "The check passed." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "Verify this workspace");
      const work = readWork(storage, sessionId);
      expect(work?.state).toBe("verified");
      expect(work?.evidence[0]?.check?.exitCode).toBe(0);
      expect(work?.evidence[0]?.check?.basis?.digest).toHaveLength(64);
      expect(work?.evidence[0]?.check?.basis?.environment).toHaveLength(64);
    } finally { engine.dispose(); }
  }, 12_000);

  test.each(["", " 2>&1 | tail -20"])("uses a passing Node test to finish without another verification turn (%s)", async (filter) => {
    writeFileSync(join(dir, "smoke.test.mjs"),
      'import assert from "node:assert/strict"; import { answer } from "./answer.mjs"; assert.equal(answer, 4);');
    const provider = new MockProvider("fixture", [
      { toolCalls: [{ name: "Write", input: { file_path: "answer.mjs", content: "export const answer = 4;" } }] },
      { toolCalls: [{ name: "Bash", input: { command: `node --test smoke.test.mjs${filter}` } }] },
      { text: "The check passed." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "Add the answer export and verify it");
      expect(readWork(storage, sessionId)).toMatchObject({ state: "verified", evidence: [{ label: "test", status: "passed" }] });
      expect(storage.listMessages(sessionId).some((message) => message.meta?.kind === "verification")).toBe(false);
    } finally { engine.dispose(); }
  }, 12_000);

  test("records the failing test when the tail filter succeeds", async () => {
    writeFileSync(join(dir, "smoke.test.mjs"), 'import assert from "node:assert/strict"; assert.equal(1, 2);');
    const provider = new MockProvider("fixture", [
      { toolCalls: [{ name: "Bash", input: { command: "node --test smoke.test.mjs 2>&1 | tail -20" } }] },
      { toolCalls: [{ name: "Bash", input: { command: "false | tail -20" } }] },
      { text: "The test failed." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "Run the test", { verifyCompletion: false });
      expect(readWork(storage, sessionId)?.evidence).toMatchObject([{ status: "failed", check: { exitCode: 1 } }]);
      expect(storage.listToolCalls(sessionId).map(({ status }) => status)).toEqual(["error", "ok"]);
    } finally { engine.dispose(); }
  }, 12_000);

  test("keeps a changing outcome on the same project snapshot visibly blocked", async () => {
    const codes = [1, 0];
    const registry = new ToolRegistry().register({
      ...BashTool,
      async execute() {
        const exitCode = codes.shift() ?? 0;
        return { content: `exit ${exitCode}`, isError: exitCode !== 0, metadata: { exitCode } };
      },
    });
    const check = { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] };
    const engine = new QueryEngine({ storage, registry, provider: new MockProvider("fixture", [
      check, check, { text: "A retry passed." },
    ]) });
    try {
      await engine.run(sessionId, "Run the tests");
      const work = readWork(storage, sessionId);
      expect(work?.evidence.at(-1)?.status).toBe("flaky");
      expect(work?.evidence.at(-1)?.check?.basis?.digest).toBe(work?.evidenceBasis?.digest);
      expect(work?.state).toBe("blocked");
    } finally { engine.dispose(); }
  });

  test("records a missing runner as blocked and keeps plain answers complete", async () => {
    const registry = new ToolRegistry().register({
      ...BashTool,
      async execute() {
        return { content: "runner missing", isError: true, metadata: { exitCode: 127 } };
      },
    });
    const engine = new QueryEngine({ storage, registry, provider: new MockProvider("fixture", [
      { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] },
      { text: "The runner is missing." },
      { text: "A plain answer." },
    ]) });
    try {
      await engine.run(sessionId, "Run tests");
      expect(readWork(storage, sessionId)?.state).toBe("blocked");
      expect(readWork(storage, sessionId)?.evidence[0]?.check?.reason).toBe("runner_unavailable");
      await engine.run(sessionId, "What is Bun?");
      expect(readWork(storage, sessionId)?.state).toBe("done");
      expect(readWork(storage, sessionId)?.evidence).toEqual([]);
    } finally { engine.dispose(); }
  });

  test("project rules beat Full access and reflect policy changes between runs", async () => {
    storage.updateSession(sessionId, { meta: { permissions: "yolo" } });
    const file = join(dir, "project-rule.txt");
    const turns = [
      { toolCalls: [{ name: "Write", input: { file_path: "project-rule.txt", content: "saved" } }] },
      { text: "Write attempted." },
    ];
    let deniedTools = ["Writ*"];
    const engine = new QueryEngine({ storage, provider: new MockProvider("fixture", turns),
      projectPolicy: () => ({ ...DEFAULT_PROJECT_POLICY, deniedTools }),
    });
    try {
      await engine.run(sessionId, "Write a project file", { verifyCompletion: false });
      expect(existsSync(file)).toBe(false);
      expect(storage.listToolCalls(sessionId).at(-1)?.output).toMatchObject({
        failure: { code: "policy_blocked" }, content: "Denied: Project rule blocks Write (Writ*).",
      });
      deniedTools = [];
      await engine.run(sessionId, "Write a project file", { provider: new MockProvider("fixture", turns), verifyCompletion: false });
      expect(readFileSync(file, "utf8")).toBe("saved");
    } finally { engine.dispose(); }
  });

  test("a spent token budget stops planning and dispatch before the next write", async () => {
    const toolCall = { name: "Write", input: { file_path: "over-budget.txt", content: "stop" } };
    let calls = 0;
    const provider: LlmProvider = {
      id: "fixture", model: "unpriced", supportsVision: false,
      async *stream(request) {
        calls++;
        expect(request.maxTokens).toBeLessThan(30_000);
        yield { type: "usage", inputTokens: 29_000, outputTokens: 1_200 };
        yield { type: "tool_call", id: "write-over-budget", ...toolCall };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const engine = new QueryEngine({ storage, provider,
      projectPolicy: () => ({ ...DEFAULT_PROJECT_POLICY, runTokenLimit: 30_000 }),
    });
    try {
      let result = await engine.run(sessionId, "Make the change");
      expect(result.failure?.code).toBe("budget_exhausted");
      expect(existsSync(join(dir, "over-budget.txt"))).toBe(false);
      const work = readWork(storage, sessionId);
      expect(work?.state).toBe("blocked");
      result = await engine.run(sessionId, "Continue", { workId: work!.id });
      expect(result.failure?.code).toBe("budget_exhausted");
      expect(calls).toBe(1);
      expect(storage.getKV(`run-summary:${sessionId}`, null)).toMatchObject({
        usage: { tokens: 30_200, tokenLimit: 30_000, pricing: "unavailable" },
      });
    } finally { engine.dispose(); }
  });

  test("a review cannot execute a tool outside its run allowlist", async () => {
    const provider = new MockProvider("mock-review", [
      { toolCalls: [{ name: "Write", input: { file_path: "forbidden.txt", content: "write" } }] },
      { text: "Review over." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "Review this workspace", { allowedTools: ["Read"] });
      expect(existsSync(join(dir, "forbidden.txt"))).toBe(false);
      const result = storage.listToolCalls(sessionId)[0];
      expect(result?.status).toBe("denied");
      expect(result?.output).toMatchObject({ failure: { code: "policy_blocked", recovery: "review_permissions" } });
    } finally { engine.dispose(); }
  });

  test("blocks the fourth identical tool call instead of looping forever", async () => {
    writeFileSync(join(dir, "x.txt"), "x\n");
    const script: Array<{ text?: string; toolCalls?: Array<{ name: string; input: unknown }> }> = Array.from({ length: 4 }, () => ({
      toolCalls: [{ name: "Read", input: { file_path: "x.txt" } }],
    }));
    script.push({ text: "Stopping after the repeat guard." });
    const engine = new QueryEngine({ storage, provider: new MockProvider("mock-repeat", script) });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.run(sessionId, "Read the same file repeatedly");
    const blocked = events.filter((e): e is Extract<ChoruxEvent, { type: "tool.end" }> => e.type === "tool.end")
      .find((e) => e.result.content.includes("Repeated identical tool call blocked"));
    expect(blocked).toBeTruthy();
    engine.dispose();
  }, 20_000);

  test("disables tools on the next turn after repeatStreak reaches 6 so repeat loops terminate cleanly", async () => {
    writeFileSync(join(dir, "y.txt"), "y\n");
    class RepeatLoopProvider implements LlmProvider {
      id = "mock-repeat-breaker"; model = "mock"; supportsVision = false;
      seenToolsCounts: number[] = [];
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        const count = req.tools?.length ?? 0;
        this.seenToolsCounts.push(count);
        if (count > 0) {
          yield { type: "tool_call", id: `call_${this.seenToolsCounts.length}`, name: "Read", input: { file_path: "y.txt" } };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "Tools disabled after repeat loop; stopping cleanly." };
        yield { type: "done", stopReason: "stop" };
      }
    }
    const provider = new RepeatLoopProvider();
    const engine = new QueryEngine({ storage, provider });
    try {
      const result = await engine.run(sessionId, "Read y.txt");
      expect(result.reason).toBe("done");
      expect(provider.seenToolsCounts.length).toBe(7);
      expect(provider.seenToolsCounts.slice(0, 6).every((c) => c > 0)).toBe(true);
      expect(provider.seenToolsCounts[6]).toBe(0);
    } finally { engine.dispose(); }
  }, 20_000);

  test("injects h2A steering at the next loop boundary", async () => {
    class SlowProvider implements LlmProvider {
      id = "slow"; model = "slow"; supportsVision = false;
      calls = 0;
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        this.calls++;
        if (this.calls === 1) {
          yield { type: "text_delta", text: "Working." };
          yield { type: "tool_call", id: "c1", name: "Write", input: { file_path: "work.txt", content: "1" } };
          await new Promise((r) => setTimeout(r, 250));
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        const hasSteering = JSON.stringify(req.messages).includes("Also add a footer");
        yield { type: "text_delta", text: hasSteering ? "Steering received; footer noted." : "No steering." };
        yield { type: "done", stopReason: "stop" };
      }
    }
    const engine = new QueryEngine({ storage, provider: new SlowProvider() });
    const running = engine.run(sessionId, "Do the work");
    await new Promise((r) => setTimeout(r, 60));
    engine.steer(sessionId, "Also add a footer");
    await running;
    const msgs = storage.listMessages(sessionId);
    expect(msgs.some((m) => m.meta?.kind === "steering" && JSON.stringify(m.parts).includes("footer"))).toBe(true);
    engine.dispose();
  }, 20_000);

  test("AskUserQuestion resolves through the event bridge without racing", async () => {
    const provider = new MockProvider("mock-ask", [
      { toolCalls: [{ name: "AskUserQuestion", input: { question: "Pick a color", options: [{ label: "Blue" }, { label: "Green" }] } }] },
      { text: "Blue it is." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    let pending: string | undefined;
    engine.onEvent((e) => {
      events.push(e);
      if (e.type === "ask.request") {
        pending = engine.pendingAsk(sessionId)?.question;
        engine.answerQuestion(e.requestId, ["Blue"]);
      }
    });
    await engine.run(sessionId, "Ask me something");
    const result = events.find((e) => e.type === "tool.end" && e.name === "AskUserQuestion");
    expect(result?.type === "tool.end" ? result.result.content : "").toContain("User answered: Blue");
    expect(pending).toBe("Pick a color");
    engine.dispose();
  }, 15_000);

  test("serializes two AskUserQuestion calls and never loses the second", async () => {
    const provider = new MockProvider("mock-ask-serial", [
      {
        toolCalls: [
          { name: "AskUserQuestion", input: { question: "First", options: [{ label: "A" }, { label: "B" }] } },
          { name: "AskUserQuestion", input: { question: "Second", options: [{ label: "C" }, { label: "D" }] } },
        ],
      },
      { text: "Both answers received." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    let open: string | null = null;
    let overlap = false;
    const asked: string[] = [];
    engine.onEvent((e) => {
      events.push(e);
      if (e.type !== "ask.request") return;
      if (open) overlap = true;
      open = e.requestId;
      asked.push(e.question);
      engine.answerQuestion(e.requestId, [e.question === "First" ? "A" : "C"]);
      open = null;
    });
    await engine.run(sessionId, "Ask me two things");
    expect(overlap).toBe(false);
    expect(asked).toEqual(["First", "Second"]);
    const results = events.filter((e): e is Extract<ChoruxEvent, { type: "tool.end" }> =>
      e.type === "tool.end" && e.name === "AskUserQuestion");
    expect(results.length).toBe(2);
    expect(results[0].result.content).toContain("A");
    expect(results[1].result.content).toContain("C");
    engine.dispose();
  }, 20_000);

  test("aborting a run resolves a pending question instead of leaving it stuck", async () => {
    const provider = new MockProvider("mock-ask-abort", [
      { toolCalls: [{ name: "AskUserQuestion", input: { question: "Pick one", options: [{ label: "A" }, { label: "B" }] } }] },
      { text: "Never reached." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => {
      events.push(e);
      if (e.type === "ask.request") engine.abort(sessionId);
    });
    await engine.run(sessionId, "Ask then stop");
    const end = events.find((e) => e.type === "turn.end");
    expect(end?.type === "turn.end" ? end.reason : "").toBe("aborted");
    const result = events.find((e) => e.type === "tool.end" && e.name === "AskUserQuestion");
    expect(result?.type === "tool.end" ? result.result.content : "").toContain("no selection");
    engine.dispose();
  }, 20_000);

  test("asks for approval before a dangerous command and honors denial", async () => {
    const provider = new MockProvider("mock-approval", [
      { toolCalls: [{ name: "Bash", input: { command: "sudo echo should-not-run" } }] },
      { text: "Understood, I will not run it." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    let pending: string | undefined;
    engine.onEvent((e) => {
      events.push(e);
      if (e.type === "approval.request") {
        pending = engine.pendingApproval(sessionId)?.title;
        engine.answerApproval(e.requestId, false);
      }
    });
    await engine.run(sessionId, "Try something dangerous");
    const approval = events.find((e) => e.type === "approval.request");
    expect(approval).toBeTruthy();
    expect(pending).toContain("Dangerous");
    const end = events.find((e) => e.type === "tool.end" && e.name === "Bash");
    expect(end).toBeTruthy();
    expect(end?.type === "tool.end" ? end.result.isError : false).toBe(true);
    expect(end?.type === "tool.end" ? end.result.content : "").toContain("denied");
    engine.dispose();
  }, 20_000);

  test("permission levels really gate the agent", async () => {
    const askId = storage.createSession({ cwd: dir, title: "ask mode", meta: { permissions: "ask" } }).id;
    const askEngine = new QueryEngine({ storage, provider: new MockProvider("mock-ask-mode", [
      { toolCalls: [{ name: "Write", input: { file_path: "ask-mode.txt", content: "x\n" } }] },
      { text: "Written after approval." },
    ]) });
    const askEvents: ChoruxEvent[] = [];
    askEngine.onEvent((e) => {
      askEvents.push(e);
      if (e.type === "approval.request") askEngine.answerApproval(e.requestId, true);
    });
    await askEngine.run(askId, "Write a file");
    expect(askEvents.some((e) => e.type === "approval.request" && e.title === "Edit file")).toBe(true);
    expect(readFileSync(join(dir, "ask-mode.txt"), "utf8")).toBe("x\n");
    askEngine.dispose();

    const denyId = storage.createSession({ cwd: dir, title: "ask denied", meta: { permissions: "ask" } }).id;
    const denyEngine = new QueryEngine({ storage, provider: new MockProvider("mock-ask-deny", [
      { toolCalls: [{ name: "Write", input: { file_path: "denied.txt", content: "x\n" } }] },
      { text: "Not written." },
    ]) });
    denyEngine.onEvent((e) => {
      if (e.type === "approval.request") denyEngine.answerApproval(e.requestId, false);
    });
    await denyEngine.run(denyId, "Write a file");
    expect(existsSync(join(dir, "denied.txt"))).toBe(false);
    denyEngine.dispose();

    const autoId = storage.createSession({ cwd: dir, title: "auto mode", meta: { permissions: "auto" } }).id;
    const outsideFile = join(homedir(), `.chorux-outside-${crypto.randomUUID()}.txt`);
    const autoEngine = new QueryEngine({ storage, provider: new MockProvider("mock-auto-mode", [
      {
        toolCalls: [
          { name: "Write", input: { file_path: "inside.txt", content: "in\n" } },
          { name: "Write", input: { file_path: outsideFile, content: "out\n" } },
        ],
      },
      { text: "Done." },
    ]) });
    const autoEvents: ChoruxEvent[] = [];
    autoEngine.onEvent((e) => {
      autoEvents.push(e);
      if (e.type === "approval.request") autoEngine.answerApproval(e.requestId, false);
    });
    try {
      await autoEngine.run(autoId, "Write inside and outside");
      expect(existsSync(join(dir, "inside.txt"))).toBe(true);
      expect(existsSync(outsideFile)).toBe(false);
      expect(autoEvents.some((e) => e.type === "approval.request" && e.title === "Write outside workspace")).toBe(true);
    } finally {
      autoEngine.dispose();
      rmSync(outsideFile, { force: true });
    }

    const yoloId = storage.createSession({ cwd: dir, title: "yolo", meta: { permissions: "yolo" } }).id;
    const yoloEngine = new QueryEngine({ storage, provider: new MockProvider("mock-yolo-mode", [
      { toolCalls: [{ name: "Bash", input: { command: "sudo echo yolo" } }] },
      { text: "No questions asked." },
    ]) });
    const yoloEvents: ChoruxEvent[] = [];
    yoloEngine.onEvent((e) => yoloEvents.push(e));
    await yoloEngine.run(yoloId, "Run anything");
    expect(yoloEvents.some((e) => e.type === "approval.request")).toBe(false);
    yoloEngine.dispose();

    const roId = storage.createSession({ cwd: dir, title: "readonly", meta: { permissions: "readonly" } }).id;
    const roEngine = new QueryEngine({ storage, provider: new MockProvider("mock-ro-mode", [
      { toolCalls: [
        { name: "Write", input: { file_path: "ro.txt", content: "x\n" } },
        { name: "WebFetch", input: { url: "https://example.com" } },
      ] },
      { text: "Blocked." },
    ]) });
    const roEvents: ChoruxEvent[] = [];
    roEngine.onEvent((e) => roEvents.push(e));
    await roEngine.run(roId, "Try writing");
    const blocked = roEvents.filter((e): e is Extract<ChoruxEvent, { type: "tool.end" }> => e.type === "tool.end");
    expect(blocked.length).toBe(2);
    expect(blocked.every((e) => e.result.isError)).toBe(true);
    roEngine.dispose();
  }, 30_000);

  test("exposes background processes with their logs", async () => {
    const provider = new MockProvider("mock-bg", [
      { toolCalls: [{ name: "Bash", input: { command: "sleep 2", run_in_background: true } }] },
      { text: "Started a background sleep." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => {
      events.push(e);
      if (e.type === "approval.request") engine.answerApproval(e.requestId, true);
    });
    await engine.run(sessionId, "Start a background sleep");
    const tasks = engine.backgroundTasks(sessionId);
    expect(tasks.length).toBe(1);
    expect(tasks[0].status).toBe("running");
    expect(tasks[0].command).toContain("sleep");
    expect(typeof engine.backgroundLog(sessionId, tasks[0].id, { tail: 5 })).toBe("string");
    engine.dispose();
    await new Promise((r) => setTimeout(r, 150));
  }, 20_000);

  test("signals when a detached group is finally finished after its parent exits", async () => {
    if (process.platform === "win32") return;
    const engine = new QueryEngine({ storage, provider: new MockProvider("mock-bg-exit", []) });
    const updates: string[][] = [];
    engine.onEvent((event) => {
      if (event.type === "background.changed") updates.push(engine.backgroundTasks(sessionId).map((task) => task.status));
    });
    try {
      const task = engine.backgroundStart(sessionId, "sleep 0.3 & exit 0");
      expect(task).toBeTruthy();
      expect(updates).toEqual([["running"]]);
      for (let count = 0; count < 80 && updates.length === 1; count++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(updates.at(-1)).toEqual(["exited"]);
      expect(engine.backgroundStop(sessionId, task!.id)).toBe(false);
    } finally { engine.dispose(); }
  }, 10_000);

  test("ShowInCanvas emits an artifact alongside the agent's reply", async () => {
    const file = join(dir, "report.csv");
    writeFileSync(file, "Month,Revenue\nJune,30\n");
    const engine = new QueryEngine({ storage, provider: new MockProvider("mock-canvas", [
      { toolCalls: [{ name: "ToolSearch", input: { query: "ShowInCanvas" } }] },
      { toolCalls: [{ name: "ShowInCanvas", input: { path: "report.csv" } },
        { name: "ShowInCanvas", input: { url: "https://example.test/report" } }] },
      { text: "The report is open." },
    ]) });
    const events: ChoruxEvent[] = [];
    engine.onEvent((event) => events.push(event));
    try {
      await engine.run(sessionId, "Show the report.");
      expect(events).toContainEqual({ type: "preview.file", sessionId, path: file });
      expect(events).toContainEqual({ type: "preview.open", sessionId, kind: "url", url: "https://example.test/report", live: false });
      expect(engine.previewUrl(sessionId)).toBeUndefined();
    } finally { engine.dispose(); }
  });

  test("preview URL is persisted while its task runs and cleared when it stops", async () => {
    const dbPath = join(dir, "state.db");
    const fileStorage = new Storage(dbPath);
    const id = fileStorage.createSession({ cwd: dir, title: "preview restart" }).id;
    const previewServer = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = previewServer.port;
    const provider = new MockProvider("mock-preview-restart", [
      { toolCalls: [{ name: "Bash", input: { command: `printf 'http://localhost:${port}\\n'; sleep 30 # --port ${port}`, run_in_background: true } }] },
      { text: "Preview is running." },
    ]);
    const engine = new QueryEngine({ storage: fileStorage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((event) => events.push(event));
    const observerStorage = new Storage(dbPath);
    const restarted = new QueryEngine({ storage: observerStorage, provider: new MockProvider("mock-restarted", []) });
    try {
      await engine.run(id, "start the preview");
      for (let i = 0; i < 80 && !engine.previewUrl(id); i++) await new Promise((r) => setTimeout(r, 25));
      expect(engine.previewUrl(id)).toBe(`http://localhost:${port}`);
      expect(restarted.previewUrl(id)).toBe(`http://localhost:${port}`);
      expect(events.filter((event) => event.type === "preview.open" && event.url === `http://localhost:${port}`)).toHaveLength(1);
      const task = engine.backgroundTasks(id)[0];
      expect(engine.backgroundStop(id, task.id)).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      expect(restarted.previewUrl(id)).toBeUndefined();
      expect(events.some((event) => event.type === "preview.close")).toBe(true);
    } finally {
      engine.dispose();
      restarted.dispose();
      observerStorage.close();
      fileStorage.close();
      previewServer.stop(true);
    }
  }, 20_000);

  test("unreachable persisted previews are cleared when a session is opened", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = probe.port;
    probe.stop(true);
    storage.setKV(`preview:${sessionId}`, `http://localhost:${port}`);
    const engine = new QueryEngine({ storage, provider: new MockProvider("mock-stale-preview", []) });
    try {
      expect(await engine.verifyPreview(sessionId)).toBeUndefined();
      expect(engine.previewUrl(sessionId)).toBeUndefined();
    } finally {
      engine.dispose();
    }
  }, 15_000);

  test("advisor runs without blocking the main loop and appends its answer", async () => {
    const provider = new MockProvider("mock-advisor-bg", [
      { toolCalls: [{ name: "Advisor", input: { question: "Queue or mutex?" } }] },
      { text: "Kept building while the advisor runs." },
    ]);
    let release!: (value: string) => void;
    const answer = new Promise<string>((resolve) => { release = resolve; });
    const engine = new QueryEngine({ storage, provider, requestAdvisor: async () => answer });
    await engine.run(sessionId, "build it");
    expect(storage.listMessages(sessionId).some((m) => m.parts.some((p) => p.type === "text" && p.text.includes("Kept building")))).toBe(true);
    release("Use a bounded queue.");
    await new Promise((r) => setTimeout(r, 20));
    expect(storage.listMessages(sessionId).some((m) => m.meta?.kind === "advisor" && m.parts.some((p) => p.type === "text" && p.text.includes("bounded queue")))).toBe(true);
    engine.dispose();
  }, 20_000);

  test("an interrupted browser click cannot be replayed without confirmation", async () => {
    const browser = createToolRegistry().get("Browser")!;
    let effects = 0;
    const registry = new ToolRegistry().register({
      ...browser,
      async execute() {
        effects++;
        return { content: "Browser transport timed out.", isError: true, failure: toolFailure("timeout") };
      },
    });
    const call = { name: "Browser", input: { action: "click", selector: "button" } };
    const provider = new MockProvider("browser-outcome", [
      { toolCalls: [call] }, { toolCalls: [call] }, { text: "Inspect the destination." },
    ]);
    const engine = new QueryEngine({ storage, provider, registry });
    const approvals: string[] = [];
    engine.onEvent((event) => {
      if (event.type === "approval.request") {
        approvals.push(event.title);
        engine.answerApproval(event.requestId, false);
      }
    });
    try {
      await engine.run(sessionId, "Verify a browser interaction.");
      expect(effects).toBe(1);
      expect(approvals).toEqual(["Repeat a tool with an unknown outcome?"]);
      const results = storage.listMessages(sessionId).flatMap((message) =>
        message.parts.filter((part) => part.type === "tool_result" && part.name === "Browser"));
      expect(results.map((result) => result.type === "tool_result" && result.failure?.code))
        .toEqual(["unknown_outcome", "unknown_outcome"]);
    } finally { engine.dispose(); }
  });

  test("routes unknown tools to an error that points at ToolSearch", async () => {
    const provider = new MockProvider("mock-unknown", [
      { toolCalls: [{ name: "NotATool", input: {} }] },
      { text: "Recovered." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.run(sessionId, "Try an unknown tool");
    const err = events.find((e) => e.type === "tool.end" && e.result.isError);
    expect(err).toBeTruthy();
    expect(JSON.stringify(err)).toContain("ToolSearch");
    engine.dispose();
  }, 20_000);
});

describe("Compaction", () => {
  const budget = { window: 16_000, overhead: 1000, autoAt: autoCompactAt(16_000) };

  function toolExchange(content: string, callId: string): ChatMessage[] {
    return [
      msg("assistant", "", { parts: [{ type: "tool_call", id: callId, name: "Bash", input: { command: "print evidence" } }] }),
      msg("user", "", { meta: { kind: "tool_results" }, parts: [{ type: "tool_result", id: callId, name: "Bash", content }] }),
    ];
  }

  test("a small model keeps its working context below the real trigger", async () => {
    expect(budget.autoAt).toBe(14_400);
    const messages = [
      msg("user", "a".repeat(20_000)),
      msg("assistant", "", { parts: [{ type: "thinking", text: "t".repeat(100_000) }] }),
    ];
    const summarize = async () => { throw new Error("Should not call the model"); };
    const result = await new Compactor().prepare(messages, { cwd: dir }, summarize, budget);
    expect(result.layer).toBeUndefined();
    expect(result.messages).toBe(messages);
    expect(result.before).toBe(totalTokens(messages) + budget.overhead);
  });

  test("summarizes full evidence from older turns and keeps recent user text and tool pairs", async () => {
    const current = msg("user", "Продолжай. Сохрани «не ломай API».");
    const toolPair = toolExchange("PASSED: current check", "latest");
    const messages = [
      msg("user", "Build the auth flow"),
      ...toolExchange("FAIL: missing configuration\n" + "x".repeat(60_000) + "\nPASSED after repair", "older"),
      current,
      ...toolPair,
    ];
    let source = "";
    const result = await new Compactor().prepare(messages, { cwd: dir }, async ({ transcript }) => {
      source += transcript;
      return "Build auth. The older check passed after fixing missing configuration.";
    }, budget);
    expect(result.layer).toBe("auto");
    expect(result.after).toBeLessThan(result.before);
    expect(source).toContain("FAIL: missing configuration");
    expect(source).toContain("PASSED after repair");
    expect(result.messages[0].meta?.kind).toBe("compact-summary");
    expect(result.messages.slice(1)).toEqual([current, ...toolPair]);
  });

  test("keeps a long unanswered user request verbatim while removing older bulk", async () => {
    const current = msg("user", "Use this exact input: " + "example ".repeat(4000));
    const messages = [
      msg("user", "Earlier investigation"),
      ...toolExchange("previous output ".repeat(4000), "older"),
      current,
    ];
    const result = await new Compactor().prepare(messages, { cwd: dir }, async ({ transcript }) => {
      expect(transcript).not.toContain("Use this exact input:");
      return "The earlier investigation recorded tool evidence.";
    }, budget);
    expect(result.layer).toBe("auto");
    expect(result.messages.at(-1)).toBe(current);
    expect(result.after).toBeLessThan(budget.autoAt);
  });

  test("folds older batches into the note in chronological order", async () => {
    let calls = 0;
    const messages = [
      msg("user", "keep endpoint /api/old\n" + "a".repeat(42_000) + "\nnew contract /api/v2"),
      msg("assistant", "Confirmed."),
      msg("user", "Continue."),
    ];
    const result = await new Compactor().full(messages, { cwd: dir }, async ({ previous, transcript }) => {
      calls++;
      if (calls > 1) expect(previous).toBe(`state from batch ${calls - 1}`);
      if (calls === 1) expect(transcript).toContain("/api/old");
      if (transcript.includes("/api/v2")) expect(calls).toBeGreaterThan(1);
      expect(transcript.length).toBeLessThanOrEqual(19_840);
      return `state from batch ${calls}`;
    }, budget.window);
    expect(calls).toBeGreaterThan(1);
    expect(result.messages[0].parts[0]).toEqual({
      type: "text", text: `[Continuity note from earlier conversation]
state from batch ${calls}`,
    });
    expect(result.messages.at(-1)).toBe(messages.at(-1)!);
  });

  test("keeps tool excerpts and the active exchange intact when summarization fails", async () => {
    const messages = [
      msg("user", "Investigate"),
      ...Array.from({ length: 8 }, (_, i) => toolExchange(`start ${i}
${"z".repeat(9000)}
end ${i}`, String(i))).flat(),
    ];
    let calls = 0;
    const summarize = async () => { calls++; throw new Error("offline"); };
    const compactor = new Compactor();
    for (let i = 0; i < 5; i++) {
      const result = await compactor.prepare(messages, { cwd: dir }, summarize, budget);
      expect(result.layer).toBe("micro");
      const old = result.messages[2].parts[0];
      if (old.type !== "tool_result") throw new Error("Expected a tool result");
      expect(old.content).toContain("start 0");
      expect(old.content).toContain("end 0");
      expect(old.compacted).toBe(true);
      expect(result.messages.at(-1)).toBe(messages.at(-1)!);
    }
    expect(calls).toBe(3);
    expect(JSON.stringify(messages)).not.toContain("middle omitted");
  });

  test("uses automatic compaction on the normal provider path and reports the same trigger", async () => {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: "capture", model: "capture", supportsVision: false,
      async *stream(req) {
        requests.push(req);
        const compacting = req.systemStatic.startsWith("Write a compact continuity note");
        yield { type: "text_delta", text: compacting ? "Old check passed after the migration." : "Will continue." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    storage.appendMessage(msg("user", "Migrate the platform. Keep the current API."));
    for (const message of toolExchange("Migration check passed. " + "deployed ".repeat(6800), "migration")) {
      storage.appendMessage(message);
    }
    const engine = new QueryEngine({ storage, provider, contextWindow: budget.window });
    const events: ChoruxEvent[] = [];
    engine.onEvent((event) => events.push(event));
    const result = await engine.run(sessionId, "Now verify the migration again.", { suppressSuggestions: true });
    expect(result.reason).toBe("done");
    expect(requests).toHaveLength(2);
    expect(requests[0].tools).toHaveLength(0);
    expect(JSON.stringify(requests[0].messages)).toContain("Migration check passed.");
    expect(JSON.stringify(requests[1].messages)).toContain("Old check passed after the migration.");
    expect(JSON.stringify(requests[1].messages)).toContain("Now verify the migration again.");
    expect(JSON.stringify(requests[1].messages)).not.toContain("deployed ".repeat(40));
    expect(engine.contextReport(sessionId)?.autoAt).toBe(budget.autoAt);
    const compaction = events.find((event) => event.type === "compaction");
    if (compaction?.type !== "compaction") throw new Error("Expected compaction");
    expect(compaction.layer).toBe("auto");
    expect(compaction.before).toBeGreaterThan(budget.autoAt);
    expect(compaction.after).toBeLessThan(budget.autoAt);
    engine.dispose();
  });

  test("continues from a saved note after restart and carries it forward after a second compaction", async () => {
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: "capture", model: "capture", supportsVision: false,
      async *stream(req) {
        requests.push(req);
        const compacting = req.systemStatic.startsWith("Write a compact continuity note");
        yield { type: "text_delta", text: compacting ? "DECISION: preserve /api/v1; tests passed." : "Continuing." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const timestamp = Date.now() - 10;
    const original = msg("user", "Keep /api/v1. " + "old detail ".repeat(600), { createdAt: timestamp });
    storage.appendMessage(original);
    storage.appendMessage(msg("assistant", "Confirmed. Tests passed.", { createdAt: timestamp }));
    let engine = new QueryEngine({ storage, provider, contextWindow: budget.window });
    const first = await engine.forceCompact(sessionId);
    expect(first.layer).toBe("full");
    engine.dispose();

    const late = msg("user", "Same-millisecond message survives.", { createdAt: timestamp });
    storage.appendMessage(late);
    engine = new QueryEngine({ storage, provider, contextWindow: budget.window });
    expect(engine.contextReport(sessionId)?.compactedAt).toBeDefined();
    await engine.run(sessionId, "What's next?", { suppressSuggestions: true });
    const nextRequest = JSON.stringify(requests.at(-1)?.messages);
    expect(nextRequest).toContain("DECISION: preserve /api/v1");
    expect(nextRequest).toContain("Same-millisecond message survives.");
    expect(nextRequest).toContain("What's next?");
    expect(nextRequest).not.toContain("old detail ".repeat(50));

    storage.appendMessage(msg("assistant", "More work. " + "working detail ".repeat(1000)));
    storage.appendMessage(msg("user", "Next correction"));
    const second = await engine.forceCompact(sessionId);
    expect(second.layer).toBe("full");
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("DECISION: preserve /api/v1");
    expect(second.messages.at(-1)?.parts[0]).toEqual({ type: "text", text: "Next correction" });
    expect(storage.getMessage(sessionId, original.id)).toEqual(original);
    storage.editMessageAndTruncate(sessionId, original.id, "Use /api/v2 instead");
    engine.invalidateContext(sessionId);
    expect(engine.contextReport(sessionId)?.compactedAt).toBeUndefined();
    await engine.run(sessionId, "", { resume: true, suppressSuggestions: true });
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain("Use /api/v2 instead");
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain("DECISION: preserve /api/v1");
    engine.dispose();
  });

  test("rebuilds old template summaries from SQLite and keeps the last checkpoint on incomplete output", async () => {
    const original = msg("user", "Old constraint lost by the template. " + "details ".repeat(700));
    storage.appendMessage(original);
    storage.appendMessage(msg("assistant", "Implementation also needs verification."));
    storage.setKV(`compact:${sessionId}`, { messages: [msg("user", "Legacy digest", { meta: { kind: "compact-summary" } })], at: Date.now() });
    let input = "";
    let stopReason = "length";
    const provider: LlmProvider = {
      id: "capture", model: "capture", supportsVision: false,
      async *stream(req) {
        input = JSON.stringify(req.messages);
        yield { type: "text_delta", text: "Restore lost constraint and verify." };
        yield { type: "done", stopReason };
      },
    };
    const engine = new QueryEngine({ storage, provider, contextWindow: budget.window });
    await expect(engine.forceCompact(sessionId)).rejects.toThrow("incomplete continuity note");
    expect(input).toContain("Old constraint lost by the template.");
    expect(JSON.stringify(storage.getKV(`compact:${sessionId}`, null))).toContain("Legacy digest");
    stopReason = "stop";
    const result = await engine.forceCompact(sessionId);
    expect(result.layer).toBe("full");
    expect(JSON.stringify(storage.getKV(`compact:${sessionId}`, null))).toContain("Restore lost constraint");
    engine.dispose();
  });

  test("falls back to the extractive summary when summarization fails and micro-compaction is still over budget", async () => {
    // Plain text only: micro-compaction cannot shrink these messages, so the
    // deterministic tail-trim with an extractive note has to rescue the run.
    const messages = Array.from({ length: 20 }, (_, i) =>
      msg(i % 2 === 0 ? "user" : "assistant", `message ${i} ` + "lorem ipsum dolor sit amet ".repeat(350)));
    expect(totalTokens(messages) + budget.overhead).toBeGreaterThan(budget.autoAt);

    let summarizeCalls = 0;
    const summarize = async () => { summarizeCalls++; throw new Error("summarizer offline"); };
    const result = await new Compactor().prepare(messages, { cwd: dir }, summarize, budget);

    expect(summarizeCalls).toBe(1);
    expect(result.layer).toBe("auto");
    expect(result.after).toBeLessThanOrEqual(budget.autoAt);
    expect(result.after).toBeLessThan(result.before);
    expect(result.messages.length).toBeLessThan(messages.length);

    // The note is exactly the extractive fallback over the dropped prefix.
    const dropped = messages.slice(0, messages.length - (result.messages.length - 1));
    const note = result.messages[0];
    expect(note.meta?.kind).toBe("compact-summary");
    expect(note.parts[0]).toEqual({
      type: "text",
      text: `[Continuity note from earlier conversation]\n${extractiveFallbackSummary(dropped)}`,
    });
    // The most recent messages survive verbatim.
    expect(result.messages.slice(1)).toEqual(messages.slice(-(result.messages.length - 1)));
  });
});

describe("ShadowGit checkpoints", () => {
  test("refuses to scan the home directory", async () => {
    const shadow = new ShadowGit(homedir());
    expect(shadow.isSafe()).toBe(false);
    expect(await shadow.baseline()).toBe("");
    expect((await shadow.commit("never")).changed).toBe(false);
    expect(await shadow.changedFiles()).toEqual([]);
  });

  test("the session baseline is an instant marker, not a full-tree snapshot", async () => {
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    const shadow = new ShadowGit(dir);
    const base = await shadow.baseline();
    expect(base).toBeTruthy();
    // Nothing was staged or committed: restoring the marker must refuse with a
    // clear message instead of wiping the pre-session workspace.
    expect(await shadow.isEmptyBaseline(base)).toBe(true);
    await expect(shadow.restore(base)).rejects.toThrow(/baseline marker/);
  });

  test("commits exactly the engine-tracked paths, without touching anything else", async () => {
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(dir, "one.txt"), "version 1\n");
    writeFileSync(join(dir, "bystander.txt"), "not part of the checkpoint\n");
    const shadow = new ShadowGit(dir);
    const first = await shadow.commit("checkpoint 1", { paths: [join(dir, "one.txt")] });
    expect(first.changed).toBe(true);
    writeFileSync(join(dir, "one.txt"), "version 2\n");
    const second = await shadow.commit("checkpoint 2", { paths: [join(dir, "one.txt")] });
    expect(second.changed).toBe(true);
    expect(await shadow.restore(first.commit)).toContain("Restored");
    expect(readFileSync(join(dir, "one.txt"), "utf8")).toBe("version 1\n");
    // The bystander was never staged, so no checkpoint knows about it.
    expect(readFileSync(join(dir, "bystander.txt"), "utf8")).toContain("not part");
  });

  test("scan mode stages what a free-form command changed, skipping oversized media", async () => {
    const big = Buffer.alloc(21 * 1024 * 1024, 7);
    writeFileSync(join(dir, "render.mp4"), big);
    writeFileSync(join(dir, "code.ts"), "export const x = 1;\n");
    const shadow = new ShadowGit(dir);
    const snap = await shadow.commit("scan checkpoint", { scan: true });
    expect(snap.changed).toBe(true);
    // The 21 MB blob must not enter the shadow repo: it stays untracked,
    // while the small file is committed and no longer listed as a change.
    const listed = await shadow.changedFiles();
    expect(listed).toContain("render.mp4");
    expect(listed).not.toContain("code.ts");
  });
});

describe("Dynamic prompt", () => {
  test("includes AGENTS.md, git state and deferred tools", () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "Rule: always use tabs.");
    const session = storage.getSession(sessionId)!;
    const prompt = buildDynamicPrompt({ session, storage, registry: createToolRegistry() });
    expect(prompt).toContain("always use tabs");
    expect(prompt).toContain("Deferred tools");
    expect(prompt).toContain("TaskCreate");
  });

  test("injects AGENT.md and MEMORY.md after AGENTS.md, persona before memory", () => {
    writeFileSync(join(dir, "AGENTS.md"), "Rule: always use tabs.");
    writeFileSync(join(dir, "AGENT.md"), "Tone: calm, terse, no emoji.");
    writeFileSync(join(dir, "MEMORY.md"), "- The user prefers Bun over Node.");
    const session = storage.getSession(sessionId)!;
    const prompt = buildDynamicPrompt({ session, storage });
    const agents = prompt.indexOf("always use tabs");
    const personaHead = prompt.indexOf("## Agent persona (AGENT.md)");
    const personaBody = prompt.indexOf("Tone: calm, terse, no emoji.");
    const memoryHead = prompt.indexOf("## Memory (MEMORY.md)");
    const memoryBody = prompt.indexOf("- The user prefers Bun over Node.");
    expect(agents).toBeGreaterThanOrEqual(0);
    expect(personaHead).toBeGreaterThan(agents);
    expect(personaBody).toBeGreaterThan(personaHead);
    expect(memoryHead).toBeGreaterThan(personaBody);
    expect(memoryBody).toBeGreaterThan(memoryHead);
    expect(prompt).toContain("Facts the agent remembered between sessions");
  });

  test("injects no persona or memory sections in an empty workspace", () => {
    const session = storage.getSession(sessionId)!;
    const prompt = buildDynamicPrompt({ session, storage });
    expect(prompt).not.toContain("## Agent persona (AGENT.md)");
    expect(prompt).not.toContain("## Memory (MEMORY.md)");
  });

  test("caps persona and memory content at 8,000 chars", () => {
    writeFileSync(join(dir, "AGENT.md"), `persona\n${"x".repeat(20_000)}`);
    writeFileSync(join(dir, "MEMORY.md"), `memory\n${"y".repeat(20_000)}`);
    const session = storage.getSession(sessionId)!;
    const prompt = buildDynamicPrompt({ session, storage });
    expect(prompt).toContain("## Agent persona (AGENT.md)");
    expect(prompt).toContain("## Memory (MEMORY.md)");
    expect(prompt.match(/truncated at 8000 chars/g)?.length).toBe(2);
  });

  test("a non-coding bot session skips AGENTS.md and Git and lists only allowed deferred tools", () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "Rule: always run the full suite before every commit.");
    mkdirSync(join(dir, ".chorux"), { recursive: true });
    writeFileSync(join(dir, ".chorux", "AGENTS.md"), "Workspace note: post twice a day.");
    const botId = storage.createSession({
      cwd: dir, title: "social bot", meta: { kind: "bot", botId: "bot_1", botRole: "social" },
    }).id;
    const session = storage.getSession(botId)!;
    const registry = createToolRegistry();
    const prompt = buildDynamicPrompt({ session, storage, registry, allowedTools: ["TaskCreate", "WebSearch"] });

    // The root/cwd AGENTS.md chain is engineering ceremony a social bot never needs.
    expect(prompt).not.toContain("always run the full suite before every commit");
    expect(prompt).not.toContain("## Project instructions");
    expect(prompt).toContain("Workspace note: post twice a day.");
    // No git state at all for a slim bot.
    expect(prompt).not.toContain("## Git");

    const deferredSection = prompt.slice(prompt.indexOf("## Deferred tools")).split("\n## ")[0]!;
    expect(deferredSection).toContain("TaskCreate");
    expect(deferredSection).toContain("WebSearch");
    // Every other deferred tool is filtered out when allowedTools is passed.
    const otherDeferred = registry.deferred()
      .map((tool) => tool.name)
      .filter((name) => name !== "TaskCreate" && name !== "WebSearch");
    expect(otherDeferred.length).toBeGreaterThan(0);
    for (const name of otherDeferred) expect(deferredSection).not.toContain(`\n${name} — `);
    expect(deferredSection.split("\n").filter((line) => line.startsWith("- ") || line.includes(" — ")).length).toBe(2);
  });
});

describe("Chat mode", () => {
  function chatSession(): string {
    return storage.createSession({ cwd: dir, title: "chat", meta: { mode: "chat" } }).id;
  }

  test("answers without a plan, a work record or verification follow-ups", async () => {
    const id = chatSession();
    const provider = new MockProvider("chat-fixture", [
      { toolCalls: [{ name: "Read", input: { file_path: "package.json" } }] },
      { text: "This workspace is a small Bun project; the package manifest is the entry point." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    const events: ChoruxEvent[] = [];
    engine.onEvent((event) => events.push(event));
    try {
      const result = await engine.run(id, "What kind of project is this?");
      expect(result.reason).toBe("done");
      expect(readWork(storage, id)).toBeNull();
      expect(events.some((event) => event.type === "tool.end" && event.name === "Read")).toBe(true);
      expect(storage.listMessages(id).some((message) => message.meta?.kind === "verification")).toBe(false);
      const chips = events.filter((event) => event.type === "suggestions").at(-1);
      expect(chips && chips.type === "suggestions" && chips.suggestions.map((s) => s.label)).toEqual(["Switch to Build"]);
    } finally { engine.dispose(); }
  }, 20_000);

  test("refuses writes and commands that slip through the allowlist", async () => {
    const id = chatSession();
    const provider = new MockProvider("chat-guard", [
      { toolCalls: [
        { name: "Write", input: { file_path: "should-not-exist.txt", content: "x" } },
        { name: "Bash", input: { command: "echo should-not-run" } },
      ] },
      { text: "Chat cannot write; switch to Build for that change." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(id, "please save this note");
      expect(existsSync(join(dir, "should-not-exist.txt"))).toBe(false);
      expect(storage.listToolCalls(id).every((call) => call.status === "denied")).toBe(true);
    } finally { engine.dispose(); }
  }, 20_000);

  test("uses the build toolset when the request switches the session to build", async () => {
    const id = chatSession();
    const provider = new MockProvider("chat-build", [
      { toolCalls: [{ name: "Write", input: { file_path: "built.txt", content: "done" } }] },
      { text: "Written." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(id, "Write built.txt", { mode: "build" });
      expect(readFileSync(join(dir, "built.txt"), "utf8")).toBe("done");
    } finally { engine.dispose(); }
  }, 20_000);

  test("keeps the build prompt and tools for a session without a mode", async () => {
    const provider = new MockProvider("build-default", [
      { toolCalls: [{ name: "Write", input: { file_path: "default.txt", content: "ok" } }] },
      { text: "Written." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "Write default.txt");
      expect(readFileSync(join(dir, "default.txt"), "utf8")).toBe("ok");
      expect(readWork(storage, sessionId)?.kind).toBe("chat");
    } finally { engine.dispose(); }
  }, 20_000);

  test("chat mode allows TaskCreate, ShowInCanvas, Automations list, and read-only MCP while blocking mutating MCP", async () => {
    const id = chatSession();
    writeFileSync(join(dir, "deck.md"), "# Launch Deck\n");
    const mcpCalls: string[] = [];
    const provider = new MockProvider("chat-planning-mcp", [
      { toolCalls: [{ name: "ToolSearch", input: { query: "TaskCreate ShowInCanvas Automations" } }] },
      { toolCalls: [
        { name: "TaskCreate", input: { title: "Draft GTM plan" } },
        { name: "ShowInCanvas", input: { path: "deck.md" } },
        { name: "Automations", input: { action: "list" } },
        { name: "mcp_read", input: {} },
        { name: "mcp_write", input: {} },
      ] },
      { text: "Outlined the plan, opened the deck, and checked read-only tools." },
    ]);
    const mcp = {
      stubs: () => [
        { name: "mcp_read", server: "crm", description: "Read CRM stats", schema: { type: "object" }, managedRisk: "read-only" as const },
        { name: "mcp_write", server: "crm", description: "Update CRM", schema: { type: "object" }, managedRisk: "destructive-exec" as const },
      ],
      load: (name: string) => mcp.stubs().find((s) => s.name === name),
      call: async (name: string) => { mcpCalls.push(name); return { content: `ok:${name}` }; },
    };
    const engine = new QueryEngine({ storage, provider, mcp });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => events.push(e));
    try {
      const result = await engine.run(id, "Let's plan our launch and check CRM stats");
      expect(result.reason).toBe("done");
      expect(storage.listTasks(id)).toHaveLength(1);
      expect(events.some((e) => e.type === "preview.file" && e.path.endsWith("deck.md"))).toBe(true);
      expect(mcpCalls).toEqual(["mcp_read"]);
      const writeCall = storage.listToolCalls(id).find((c) => c.name === "mcp_write");
      expect(writeCall?.status).toBe("denied");
    } finally { engine.dispose(); }
  }, 20_000);

  test("non-code deliverables (strategies, rendered videos) complete without forced test verification", async () => {
    const provider = new MockProvider("non-code-deliverables", [
      { toolCalls: [
        { name: "Write", input: { file_path: "docs/marketing-strategy.md", content: "# Marketing Strategy\n" } },
        { name: "Write", input: { file_path: "renders/launch.mp4", content: "mp4-placeholder" } },
      ] },
      { text: "Created the marketing strategy and rendered video." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    try {
      const result = await engine.run(sessionId, "Create marketing strategy and launch video");
      expect(result.reason).toBe("done");
      expect(readWork(storage, sessionId)?.state).toBe("done");
      expect(storage.listMessages(sessionId).some((m) => m.meta?.kind === "verification")).toBe(false);
    } finally { engine.dispose(); }
  }, 20_000);

  test("pure questions in a build session answer at standard effort without forcing UpdatePlan", async () => {
    const seenRequests: Array<{ effort: string; tools: string[] }> = [];
    const provider: LlmProvider = {
      id: "spy", model: "spy", supportsVision: false,
      async *stream(req) {
        seenRequests.push({ effort: req.effort, tools: req.tools.map((t) => t.name) });
        yield { type: "text_delta", text: "Here is how it works." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider });
    try {
      await engine.run(sessionId, "How does the architecture of this system handle retries and checkpoints?");
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0].effort).toBe("standard");
      expect(seenRequests[0].tools).not.toContain("UpdatePlan");
    } finally { engine.dispose(); }
  }, 20_000);
});

describe("Visible run endings", () => {
  test("a turn that leaves a background process says so in the final message", async () => {
    const provider = new MockProvider("mock-bg", [
      { text: "Starting the dev server.", toolCalls: [{ name: "Bash", input: { command: "sleep 25", run_in_background: true } }] },
      { text: "The site is up." },
    ]);
    const engine = new QueryEngine({ storage, provider });
    await engine.run(sessionId, "serve the site");
    const assistant = [...storage.listMessages(sessionId)].reverse()
      .find((m) => m.role === "assistant" && m.parts.some((p) => p.type === "text" && p.text.includes("The site is up.")));
    const text = (assistant?.parts ?? []).filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
    expect(text).toContain("Still running in the background");
    expect(text).toContain("sleep 25");
    // Kill the detached process and wait for its exit handler before the
    // test teardown removes the temp dir and closes the database.
    for (const task of engine.backgroundTasks(sessionId)) engine.backgroundStop(sessionId, task.id);
    for (let i = 0; i < 20; i++) {
      if (!engine.backgroundTasks(sessionId).some((t) => t.status === "running")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 100));
  });

  test("main-agent runs auto-extend their step budget instead of stopping", async () => {
    writeFileSync(join(dir, "extend.txt"), "hello\n");
    const turns = Array.from({ length: 4 }, (_, i) => ({
      text: `step ${i}`,
      toolCalls: i < 3 ? [{ name: "Read", input: { file_path: join(dir, "extend.txt") } }] : [],
    }));
    const provider = new MockProvider("mock-extend", turns);
    // Soft budget of 2 comes from deps; no explicit opts.maxTurns → it extends.
    const engine = new QueryEngine({ storage, provider, maxTurns: 2 } as never);
    const result = await engine.run(sessionId, "keep working");
    expect(result.reason).toBe("done");
    const all = storage.listMessages(sessionId).map((m) => m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ")).join("\n");
    expect(all).not.toContain("Safety ceiling reached");
    expect(all).toContain("step 3");
  });

  test("a turn-budget stop is visible in the transcript", async () => {
    writeFileSync(join(dir, "loop.txt"), "hello\n");
    const provider = new MockProvider("mock-budget", Array.from({ length: 4 }, (_, i) => ({
      text: `step ${i}`,
      toolCalls: [{ name: "Read", input: { file_path: join(dir, "loop.txt") } }],
    })));
    const engine = new QueryEngine({ storage, provider });
    const result = await engine.run(sessionId, "loop forever", { maxTurns: 2 });
    expect(result.reason).toBe("max_turns");
    const last = storage.listMessages(sessionId).at(-1)!;
    const text = last.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");
    expect(text).toContain("Safety ceiling reached");
  });
});

describe("Engine completion status", () => {
  function failingProvider(message: string): LlmProvider {
    return {
      id: "fail", model: "fail-model", supportsVision: false,
      async *stream(_req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        if (false) yield { type: "done", stopReason: "stop" };
        throw new Error(message);
      },
    };
  }

  test("a provider failure is reported instead of looking like a successful turn", async () => {
    const engine = new QueryEngine({ storage, provider: failingProvider("LLM 429: Rate limit exceeded") });
    const result = await engine.run(sessionId, "do the thing");
    expect(result.reason).toBe("error");
    expect(result.error).toContain("429");
    const assistant = storage.listMessages(sessionId).find((m) => m.role === "assistant");
    expect(assistant?.parts.some((p) => p.type === "text" && /Provider error/.test(p.text))).toBe(true);
  });

  test("persists a recovery action for expired provider authorization", async () => {
    storage.updateSession(sessionId, { meta: { providerId: "chatgpt_fixture" } });
    const provider: LlmProvider = {
      id: "chatgpt", model: "fixture", supportsVision: false,
      async *stream() {
        throw new ProviderFailure("authorization_expired", "Sign in again.");
      },
    };
    const engine = new QueryEngine({ storage, provider });
    try {
      const result = await engine.run(sessionId, "Continue the task");
      expect(result.failure).toMatchObject({
        origin: "provider", code: "authorization_expired", recovery: "connection", connectionId: "chatgpt_fixture",
      });
      expect(storage.getKV(`run-summary:${sessionId}`, null)).toMatchObject({ failure: result.failure });
    } finally { engine.dispose(); }
  });

  test("discards buffered mutations when the provider fails before terminal completion", async () => {
    const provider: LlmProvider = {
      id: "broken", model: "broken-model", supportsVision: false,
      async *stream() {
        yield { type: "tool_call", id: "write-1", name: "Write", input: { file_path: "must-not-exist.txt", content: "data" } };
        throw new Error("Connection closed");
      },
    };
    const engine = new QueryEngine({ storage, provider });
    try {
      const outcome = await engine.run(sessionId, "Make a change");
      expect(outcome.reason).toBe("error");
      expect(existsSync(join(dir, "must-not-exist.txt"))).toBe(false);
      const parts = storage.listMessages(sessionId).flatMap((message) => message.parts);
      expect(parts.some((part) => part.type === "tool_call")).toBe(false);
      expect(parts.some((part) => part.type === "text" && part.text.includes("Connection closed"))).toBe(true);
    } finally { engine.dispose(); }
  });

  test("sticks to an approved fallback after it completes the first tool call", async () => {
    let primaryAttempts = 0;
    let backupAttempts = 0;
    const backup: LlmProvider = {
      id: "backup", model: "backup-model", supportsVision: false,
      profile: modelProfile({ protocol: "openai", model: "backup-model", connectionId: "backup" }),
      async *stream(request) {
        expect(request.chatGptReasoning).toBeUndefined();
        if (++backupAttempts === 1) {
          yield { type: "tool_call", id: "write-1", name: "Write", input: { file_path: "backup.txt", content: "saved" } };
          yield { type: "done", stopReason: "tool_use" };
        } else {
          expect(request.messages.some((message) => message.content.some((block) => block.type === "tool_result" && block.id === "write-1"))).toBe(true);
          yield { type: "text_delta", text: "Saved." };
          yield { type: "done", stopReason: "stop" };
        }
      },
    };
    const primary: LlmProvider = {
      id: "primary", model: "primary-model", supportsVision: false,
      profile: modelProfile({ protocol: "openai", model: "primary-model", connectionId: "primary" }),
      async *stream(request) {
        primaryAttempts++;
        request.onProviderAttempt?.(backup, "Approved backup", "backup");
        yield* backup.stream({ ...request, chatGptReasoning: undefined });
      },
    };
    const engine = new QueryEngine({ storage, provider: primary });
    try {
      expect((await engine.run(sessionId, "Create backup.txt", { verifyCompletion: false })).reason).toBe("done");
      expect(primaryAttempts).toBe(1);
      expect(backupAttempts).toBe(2);
      expect(readFileSync(join(dir, "backup.txt"), "utf8")).toBe("saved");
    } finally { engine.dispose(); }
  });

  test("does not execute a second write when the recovered outcome is unknown", async () => {
    const input = { content: "First write", file_path: "result.txt" };
    const priorCall = { id: "prior-call", name: "Write", input };
    const priorAssistant = msg("assistant", "", { parts: [{ type: "tool_call", ...priorCall }] });
    const journal = new OperationJournal(storage);
    journal.enqueue(priorAssistant, [{ ...priorCall, fingerprint: sha256(JSON.stringify(input)) }]);
    journal.dispatch(sessionId, priorAssistant.id, priorCall.id, true);
    // Simulate the file side effect completing before its receipt was persisted.
    writeFileSync(join(dir, "result.txt"), input.content);

    let writes = 0;
    let approvals = 0;
    const registry = new ToolRegistry().register({
      ...WriteTool,
      async execute(args, context) {
        writes++;
        return WriteTool.execute(args, context);
      },
    });
    const provider = new MockProvider("repair-fixture", [
      { toolCalls: [{ name: "Write", input }] },
      { text: "The earlier write needs verification." },
    ]);
    const engine = new QueryEngine({ storage, provider, registry });
    engine.onEvent((event) => {
      if (event.type === "approval.request") {
        approvals++;
        engine.answerApproval(event.requestId, false);
      }
    });
    try {
      await engine.run(sessionId, "Resume the interrupted work");
      expect(approvals).toBe(1);
      expect(writes).toBe(0);
      expect(readFileSync(join(dir, "result.txt"), "utf8")).toBe(input.content);
      const restored = storage.listMessages(sessionId).find((message) => message.meta?.recovered);
      expect(restored?.parts[0]).toMatchObject({ id: priorCall.id, metadata: { recoveryState: "unknown" } });
      expect(journal.recover(sessionId)).toEqual([]);
    } finally { engine.dispose(); }
  });

  test("an external abort stops the run", async () => {
    const engine = new QueryEngine({ storage, provider: new MockProvider("mock-abort", [{ text: "never used" }]) });
    const controller = new AbortController();
    controller.abort();
    const result = await engine.run(sessionId, "stop immediately", { signal: controller.signal });
    expect(result.reason).toBe("aborted");
    expect(storage.listMessages(sessionId).some((m) => m.role === "assistant")).toBe(false);
  });

  test("bots stop immediately on explicit quota exhaustion", async () => {
    storage.updateSession(sessionId, {meta:{kind:"bot"}});
    let calls = 0;
    const provider: LlmProvider = {
      id:"quota", model:"fixture", supportsVision:false,
      async *stream(): AsyncGenerator<LlmStreamEvent> {
        calls++;
        throw new ProviderFailure("rate_limit", "OpenCode Go usage limit reached", 429);
      },
    };
    const engine = new QueryEngine({storage,provider,retryBaseMs:1});
    try {
      expect((await engine.run(sessionId,"Check quota")).reason).toBe("error");
      expect(calls).toBe(1);
    } finally { engine.dispose(); }
  });

  test("retries TimeoutError and survives more than 5 rate-limit retries when backoff is enabled", async () => {
    let calls = 0;
    const provider: LlmProvider = {
      id: "timeout-retry-test",
      model: "mock-resilient",
      supportsVision: false,
      async *stream(): AsyncGenerator<LlmStreamEvent> {
        calls++;
        if (calls === 1) throw new DOMException("Request timed out", "TimeoutError");
        if (calls <= 7) throw new ProviderFailure("rate_limit", "429 too many requests", 429);
        yield { type: "text_delta", text: "Recovered after patient waits." };
        yield { type: "usage", inputTokens: 10, outputTokens: 5 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const retries: number[] = [];
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 1 });
    engine.onEvent((ev) => {
      if (ev.type === "provider.retry") retries.push(ev.attempt);
    });
    try {
      const result = await engine.run(sessionId, "Wait patiently until provider recovers", { verifyCompletion: false });
      expect(result.reason).toBe("done");
      expect(calls).toBe(8);
      expect(retries.length).toBe(7);
      const reply = storage.listMessages(sessionId).findLast((m) => m.role === "assistant");
      expect(reply?.parts.map((p) => (p as { text?: string }).text).join("")).toContain("Recovered after patient waits");
    } finally { engine.dispose(); }
  });

  test("auto-compacts and retries when provider rejects prompt with HTTP 400 context_length_exceeded", async () => {
    for (let i = 0; i < 6; i++) {
      storage.appendMessage(msg("user", `Earlier turn ${i} ` + "x".repeat(800)));
      storage.appendMessage(msg("assistant", `Earlier reply ${i} ` + "y".repeat(800)));
    }
    let mainCalls = 0;
    let compactCalls = 0;
    const promptSizes: number[] = [];
    const provider: LlmProvider = {
      id: "overflow-test",
      model: "mock-overflow",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        if (req.sessionId?.endsWith(":compact")) {
          compactCalls++;
          yield { type: "text_delta", text: "## Summary\nPreserved key context cleanly." };
          yield { type: "done", stopReason: "stop" };
          return;
        }
        mainCalls++;
        promptSizes.push(req.messages.length);
        if (mainCalls === 1) {
          throw new ProviderFailure("invalid_request", "OpenAI returned HTTP 400: maximum context length exceeded (context_length_exceeded)", 400);
        }
        yield { type: "text_delta", text: "Completed after emergency compaction." };
        yield { type: "usage", inputTokens: 100, outputTokens: 20 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      const res = await engine.run(sessionId, "Finish task despite full window", { verifyCompletion: false });
      expect(res.reason).toBe("done");
      expect(compactCalls).toBe(1);
      expect(mainCalls).toBe(2);
      expect(promptSizes[1]).toBeLessThan(promptSizes[0]);
    } finally { engine.dispose(); }
  });

  test("activates focused allowedTools on turn 1 and adds no-tools guard when tools is empty", async () => {
    const seenTools: string[][] = [];
    const seenDynamic: string[] = [];
    const provider: LlmProvider = {
      id: "tools-test",
      model: "mock-tools",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        seenTools.push(req.tools.map((t) => t.name));
        seenDynamic.push(req.systemDynamic);
        yield { type: "text_delta", text: "Done." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      await engine.run(sessionId, "Use Browser immediately", {
        allowedTools: ["WebSearch", "WebFetch", "Browser"],
        verifyCompletion: false,
      });
      expect(seenTools[0]).toContain("Browser");
      expect(seenTools[0]).toContain("WebSearch");
      expect(seenTools[0]).toContain("WebFetch");

      const noToolsSession = storage.createSession({ cwd: dir, title: "synthesis" }).id;
      await engine.run(noToolsSession, "Synthesize findings cleanly", {
        allowedTools: [],
        verifyCompletion: false,
      });
      expect(seenTools[1]).toEqual([]);
      expect(seenDynamic[1]).toContain("[NO TOOLS MODE]");
    } finally { engine.dispose(); }
  });

  test("finalizeOnBudget turns disable tools on the final step so workers synthesize cleanly instead of hitting max_turns", async () => {
    const toolCountsPerTurn: number[] = [];
    const seenDynamic: string[] = [];
    const seenTailText: string[] = [];
    let call = 0;
    const provider: LlmProvider = {
      id: "budget-wrap-test",
      model: "mock-budget",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        call++;
        toolCountsPerTurn.push(req.tools.length);
        seenDynamic.push(req.systemDynamic);
        const lastMsg = req.messages.at(-1);
        seenTailText.push(lastMsg?.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") ?? "");
        if (req.tools.length > 0 && call <= 2) {
          yield { type: "tool_call", id: `tc_${call}`, name: "Glob", input: { pattern: "*" } };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "Final evidence-backed summary across both prior tool runs." };
        yield { type: "usage", inputTokens: 80, outputTokens: 20 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      const outcome = await engine.run(sessionId, "Research workspace and return brief", {
        allowedTools: ["Glob"],
        maxTurns: 3,
        finalizeOnBudget: true,
        verifyCompletion: false,
      });
      expect(outcome.reason).toBe("done");
      expect(call).toBe(3);
      expect(toolCountsPerTurn[0]).toBe(1);
      expect(toolCountsPerTurn[1]).toBe(1);
      expect(toolCountsPerTurn[2]).toBe(0);
      expect(seenDynamic[1]).toBe(seenDynamic[0]);
      expect(seenDynamic[2]).toBe(seenDynamic[0]);
      expect(seenTailText[1]).toContain("[STEP BUDGET NOTICE]");
      expect(seenTailText[2]).toContain("[FINAL TURN — SYNTHESIZE NOW]");
      const reply = storage.listMessages(sessionId).findLast((m) => m.role === "assistant");
      expect(reply?.parts.map((p) => (p as { text?: string }).text).join("")).toContain("Final evidence-backed summary");
    } finally { engine.dispose(); }
  });

  test("unbounded autonomous runs auto-extend past 500 turns and emit live run.usage events with compatible-wire cost", async () => {
    const fileA = join(dir, "a.txt");
    const fileB = join(dir, "b.txt");
    writeFileSync(fileA, "alpha\n");
    writeFileSync(fileB, "beta\n");
    let turn = 0;
    const provider: LlmProvider = {
      id: "kimi-compat",
      model: "kimi-k2-0905-preview",
      supportsVision: false,
      profile: modelProfile({ protocol: "openai", model: "kimi-k2-0905-preview", baseUrl: "https://api.moonshot.ai/v1" }),
      async *stream(): AsyncGenerator<LlmStreamEvent> {
        turn++;
        if (turn <= 505) {
          // Simulate fresh observations. Alternating two unchanged files is a loop.
          writeFileSync(turn % 2 === 0 ? fileA : fileB, "sample " + turn);
          yield {
            type: "tool_call",
            id: `tc_${turn}`,
            name: "Read",
            input: { file_path: turn % 2 === 0 ? fileA : fileB },
          };
          yield { type: "usage", inputTokens: 1000, outputTokens: 200, cachedTokens: 400 };
          yield { type: "done", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "Finished 506 autonomous turns without hitting a step cap." };
        yield { type: "usage", inputTokens: 1200, outputTokens: 100, cachedTokens: 500 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const usageEvents: Array<Extract<ChoruxEvent, { type: "run.usage" }>["usage"]> = [];
    const engine = new QueryEngine({ storage, provider });
    const unsub = engine.onEvent((ev) => {
      if (ev.type === "run.usage") usageEvents.push(ev.usage);
    });
    try {
      const outcome = await engine.run(sessionId, "Monitor continuously until done");
      expect(outcome.reason).toBe("done");
      expect(turn).toBe(506);
      expect(usageEvents.length).toBeGreaterThan(100);
      const last = usageEvents.at(-1)!;
      expect(last.run.turns).toBe(506);
      expect(last.run.tokensIn).toBe(505 * 1000 + 1200);
      expect(last.run.tokensOut).toBe(505 * 200 + 100);
      expect(last.run.cachedTokens).toBe(505 * 400 + 500);
      expect(last.run.pricing).toBe("estimated");
      expect(last.run.costUsd).toBeGreaterThan(0);
      expect(last.session.totalTokens).toBe(last.run.totalTokens);
    } finally {
      unsub();
      engine.dispose();
    }
  });

  test("QueryEngine.btw retries pre-token transient failure and redacts terminal error secrets/paths", async () => {
    registerSecretValue("btw_secret_token_xyz123");
    let attempts = 0;
    const retryProvider: LlmProvider = {
      id: "mock",
      model: "mock-model",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        expect(req.signal).toBeDefined();
        attempts++;
        if (attempts === 1) {
          throw new ProviderFailure("unavailable", "transient upstream drop");
        }
        yield { type: "text_delta", text: "Recovered answer." };
        yield { type: "usage", inputTokens: 10, outputTokens: 5 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider: retryProvider });
    try {
      const ok = await engine.btw(sessionId, "Quick check?");
      expect(attempts).toBe(2);
      expect(ok.answer).toBe("Recovered answer.");
    } finally {
      engine.dispose();
    }

    const failingProvider: LlmProvider = {
      id: "mock",
      model: "mock-model",
      supportsVision: false,
      async *stream(): AsyncGenerator<LlmStreamEvent> {
        throw new Error(`Boom at ${homedir()}/secret with btw_secret_token_xyz123`);
      },
    };
    const failEngine = new QueryEngine({ storage, provider: failingProvider });
    try {
      await expect(failEngine.btw(sessionId, "Will this fail safely?")).rejects.toThrow(/~\/secret with \[REDACTED\]/);
    } finally {
      failEngine.dispose();
    }
  });

  test("runLifecycleHooks redacts secrets and user paths in hook records and additionalContext", async () => {
    registerSecretValue("hook_secret_token_999888");
    const result = await runLifecycleHooks({
      cwd: dir,
      event: "UserPromptSubmit",
      prompt: "test",
      sessionId,
      config: {
        UserPromptSubmit: [{
          command: `echo "out token=hook_secret_token_999888 ${homedir()}/proj"`,
          timeoutMs: 2000,
        }],
      },
    });
    expect(result.blocked).toBe(false);
    expect(result.records).toHaveLength(1);
    const rec = result.records[0];
    expect(rec.command).not.toContain("hook_secret_token_999888");
    expect(rec.stdout).not.toContain("hook_secret_token_999888");
    expect(rec.stdout).toContain("[REDACTED]");
    expect(rec.stdout).toContain("~/proj");
  });

  test("pruneStaleToolResults respects sticky cutoffIndex so prompt prefixes stay cache-stable", async () => {
    const { pruneStaleToolResults } = await import("../src/compaction");
    const big = "x".repeat(4000);
    const msgs: ChatMessage[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `m_${idx}`,
      sessionId: "s",
      role: idx % 2 === 0 ? "assistant" : "user",
      createdAt: idx,
      parts: idx % 2 === 0
        ? [{ type: "tool_call", id: `c_${idx}`, name: "Read", input: {} }]
        : [{ type: "tool_result", id: `c_${idx - 1}`, name: "Read", content: big }],
    }));
    const sticky = pruneStaleToolResults(msgs, 6, { cutoffIndex: 2 });
    expect((sticky[1].parts[0] as { compacted?: boolean }).compacted).toBe(true);
    expect((sticky[3].parts[0] as { compacted?: boolean }).compacted).toBeUndefined();
    expect((sticky[5].parts[0] as { compacted?: boolean }).compacted).toBeUndefined();
  });

  test("sticky prunedThroughId does not un-prune the last pruned message on the next turn", async () => {
    const files = Array.from({ length: 9 }, (_, i) => {
      const f = join(dir, `prune_${i}.txt`);
      writeFileSync(f, `FILE_${i}_` + "z".repeat(4000));
      return f;
    });
    const snapshots: Array<LlmRequest["messages"]> = [];
    let call = 0;
    const provider: LlmProvider = {
      id: "sticky-prune-test",
      model: "mock-prune",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        snapshots.push(req.messages);
        const idx = call++;
        if (idx < files.length) {
          yield { type: "tool_call", id: `tc_p_${idx}`, name: "Read", input: { file_path: files[idx] } };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "Done reading." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      const outcome = await engine.run(sessionId, "Read all prune test files", {
        allowedTools: ["Read"],
        verifyCompletion: false,
      });
      expect(outcome.reason).toBe("done");
      // Snapshot index 6 has 13 messages (user + 6 assistant/tool_result pairs) -> triggers first prune with cutoff 3 (indices 0..2).
      // Snapshot index 7 has 15 messages (targetCutoff 5, diff 2 < 6) -> must keep exact same pruned prefix 0..2!
      expect(snapshots.length).toBe(10);
      expect(snapshots[6].length).toBe(13);
      expect(JSON.stringify(snapshots[6][2])).toContain("omitted");
      expect(JSON.stringify(snapshots[7].slice(0, 3))).toBe(JSON.stringify(snapshots[6].slice(0, 3)));
      expect(JSON.stringify(snapshots[8].slice(0, 3))).toBe(JSON.stringify(snapshots[6].slice(0, 3)));
    } finally { engine.dispose(); }
  });

  test("autoCompactAt caps large 1M windows at working-context ceilings for chats, bots and routines", () => {
    expect(BOT_WORKING_CONTEXT_CAP).toBe(90_000);
    expect(ROUTINE_WORKING_CONTEXT_CAP).toBe(60_000);
    expect(autoCompactAt(16_000)).toBe(14_400);
    expect(autoCompactAt(1_000_000)).toBe(DEFAULT_WORKING_CONTEXT_CAP);
    expect(autoCompactAt(1_000_000, undefined, BOT_WORKING_CONTEXT_CAP)).toBe(90_000);
    expect(autoCompactAt(1_000_000, undefined, ROUTINE_WORKING_CONTEXT_CAP)).toBe(60_000);
    // A routine keeps its 60k ceiling even when the model window's raw trigger is higher.
    expect(autoCompactAt(80_000, undefined, ROUTINE_WORKING_CONTEXT_CAP)).toBe(60_000);
  });

  test("systemDynamic stays byte-identical across tool turns while turnContext and livePlan inject into trailing user turn", async () => {
    const seenStatic: string[] = [];
    const seenDynamic: string[] = [];
    const seenTailText: string[] = [];
    let call = 0;
    const provider: LlmProvider = {
      id: "cache-prefix-test",
      model: "mock-cache",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        call++;
        seenStatic.push(req.systemStatic);
        seenDynamic.push(req.systemDynamic);
        const lastMsg = req.messages.at(-1);
        const lastText = lastMsg?.content
          .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : ""))
          .join("\n") ?? "";
        seenTailText.push(lastText);
        if (call === 1) {
          yield {
            type: "tool_call",
            id: "tc_plan",
            name: "UpdatePlan",
            input: { steps: [{ id: "s1", title: "Write cache test file", status: "in_progress" }] },
          };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        if (call === 2) {
          yield {
            type: "tool_call",
            id: "tc_write",
            name: "Write",
            input: { file_path: join(dir, "cache-note.txt"), content: "ok\n" },
          };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "Finished." };
        yield { type: "usage", inputTokens: 100, outputTokens: 15 };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      const outcome = await engine.run(sessionId, "Track a plan and write a small file in workspace", {
        turnContext: "Auto-recalled fact: cache-hit-target",
        verifyCompletion: false,
      });
      expect(outcome.reason).toBe("done");
      expect(call).toBe(3);
      expect(seenStatic[1]).toBe(seenStatic[0]);
      expect(seenStatic[2]).toBe(seenStatic[0]);
      // Critical prompt-cache invariant: systemDynamic never mutates mid-run even when UpdatePlan or Write runs.
      expect(seenDynamic[1]).toBe(seenDynamic[0]);
      expect(seenDynamic[2]).toBe(seenDynamic[0]);
      expect(seenDynamic[0]).not.toContain("Auto-recalled fact");
      expect(seenDynamic[1]).not.toContain("Live work plan");
      expect(seenTailText[0]).toContain("Auto-recalled fact: cache-hit-target");
      expect(seenTailText[1]).toContain("Write cache test file");
      expect(seenTailText[1]).not.toContain("Auto-recalled fact");
    } finally { engine.dispose(); }
  });

  test("short follow-up prompts do not delete UpdatePlan and break the tools prefix", async () => {
    const seenToolNames: string[][] = [];
    let call = 0;
    const provider: LlmProvider = {
      id: "stable-tools-test",
      model: "mock-tools-stable",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        call++;
        seenToolNames.push(req.tools.map((t) => t.name));
        yield { type: "text_delta", text: `ok ${call}` };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      await engine.run(sessionId, "Implement the multi-step feature across workspace files now", { verifyCompletion: false });
      await engine.run(sessionId, "ок", { verifyCompletion: false });
      expect(seenToolNames[0]).toContain("UpdatePlan");
      expect(seenToolNames[1]).toEqual(seenToolNames[0]);
    } finally { engine.dispose(); }
  });

  test("eagerTools activates slim initial toolset on turn 1 while keeping allowedTools discoverable via ToolSearch", async () => {
    const seenTools: string[][] = [];
    let call = 0;
    const provider: LlmProvider = {
      id: "eager-tools-test",
      model: "mock-eager",
      supportsVision: false,
      async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
        call++;
        seenTools.push(req.tools.map((t) => t.name));
        if (call === 1) {
          yield { type: "tool_call", id: "tc_search", name: "ToolSearch", input: { query: "Grep" } };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "Done with loaded Grep." };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const engine = new QueryEngine({ storage, provider, retryBaseMs: 0 });
    try {
      const outcome = await engine.run(sessionId, "Inspect codebase efficiently", {
        allowedTools: ["Read", "Grep", "Wait", "ToolSearch"],
        eagerTools: ["Read", "ToolSearch"],
        verifyCompletion: false,
      });
      expect(outcome.reason).toBe("done");
      expect(seenTools[0]).toContain("Read");
      expect(seenTools[0]).toContain("ToolSearch");
      expect(seenTools[0]).not.toContain("Wait");
      expect(seenTools[0]).not.toContain("Grep");
      expect(seenTools[1]).toContain("Grep");
    } finally { engine.dispose(); }
  });

  test("a non-coding bot session runs on the bot prompt and skips the coding verification continuation after a write", async () => {
    function capturingProvider(seenStatic: string[], toolCall: { file_path: string; content: string }): LlmProvider {
      let turn = 0;
      return {
        id: "capture-bot", model: "capture-bot", supportsVision: false,
        async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
          seenStatic.push(req.systemStatic);
          turn++;
          if (turn === 1) {
            yield { type: "tool_call", id: "tc_write", name: "Write", input: toolCall };
            yield { type: "done", stopReason: "tool_use" };
            return;
          }
          yield { type: "text_delta", text: "Saved it." };
          yield { type: "done", stopReason: "stop" };
        },
      };
    }
    const verificationMessages = (id: string) =>
      storage.listMessages(id).filter((message) => message.meta?.kind === "verification");

    // Control: the same write in a normal session does trigger the check prompt,
    // so the bot assertion below is a real difference rather than a trivially quiet run.
    const codingStatic: string[] = [];
    const codingEngine = new QueryEngine({
      storage, provider: capturingProvider(codingStatic, { file_path: "coding-note.ts", content: "export const x = 1;\n" }),
    });
    try {
      await codingEngine.run(sessionId, "Save the note");
      expect(readFileSync(join(dir, "coding-note.ts"), "utf8")).toBe("export const x = 1;\n");
      expect(verificationMessages(sessionId).length).toBeGreaterThan(0);
      expect(JSON.stringify(storage.listMessages(sessionId))).toContain("without a recorded project check");
    } finally { codingEngine.dispose(); }

    const botId = storage.createSession({ cwd: dir, title: "social bot", meta: { kind: "bot", botId: "bot_1" } }).id;
    const botStatic: string[] = [];
    const botEngine = new QueryEngine({
      storage, provider: capturingProvider(botStatic, { file_path: "bot-note.ts", content: "export const y = 2;\n" }),
    });
    try {
      const outcome = await botEngine.run(botId, "Save the note");
      expect(outcome.reason).toBe("done");
      expect(readFileSync(join(dir, "bot-note.ts"), "utf8")).toBe("export const y = 2;\n");
      expect(botStatic).toHaveLength(2);
      expect(botStatic[0]).toBe(BOT_STATIC_SYSTEM_PROMPT.replace(STATIC_PROMPT_BOUNDARY, ""));
      expect(botStatic[1]).toBe(botStatic[0]);
      expect(botStatic[0]).toContain("persistent digital employee");
      expect(botStatic[0]).not.toContain("GOLDEN SEVEN");
      expect(verificationMessages(botId)).toEqual([]);
      expect(JSON.stringify(storage.listMessages(botId))).not.toContain("without a recorded project check");
    } finally { botEngine.dispose(); }
  });
});

test("bot streams through the live route on every turn, including after a model switch", async () => {
  const calls: string[] = [];
  class RecordingProvider extends MockProvider {
    override async *stream(request: LlmRequest) {
      calls.push(this.model);
      expect(request.systemDynamic).toContain("## Final replies");
      expect(request.systemDynamic).toContain("never add an empty section");
      expect(request.systemDynamic).not.toContain("If none, say");
      yield* super.stream(request);
    }
  }
  const stale = new RecordingProvider("stale", [{ text: "wrong provider" }]);
  const first = new RecordingProvider("initial", [{ toolCalls: [{ name: "Glob", input: { pattern: "*.txt" } }] }]);
  const second = new RecordingProvider("muse-ember-1.1-free", [{ text: "Complete." }]);
  let fastLookups = 0;
  const engine = new QueryEngine({ storage, provider: stale, fastProviderForSession: () => { fastLookups++; return stale; } });
  try {
    storage.updateSession(sessionId, { meta: { botId: "test" } });
    const result = await engine.run(sessionId, "List text files", {
      provider: stale,
      resolveTurnProvider: ({ iteration }) => ({ provider: iteration ? second : first }),
    });
    expect(result.reason).toBe("done");
    expect(calls).toEqual(["initial", "muse-ember-1.1-free"]);
    expect(fastLookups).toBe(0);
  } finally { engine.dispose(); }
});

test("static prompts require natural adaptive replies without rigid templates or empty sections", () => {
  expect(STATIC_SYSTEM_PROMPT).toContain("## Final replies");
  expect(STATIC_SYSTEM_PROMPT).toContain("Never include empty or filler sections");
  expect(STATIC_SYSTEM_PROMPT).not.toContain("propose 2–4 concrete next actions");

  expect(CHAT_SYSTEM_PROMPT).toContain("never force boilerplate headings or empty");
  expect(BOT_STATIC_SYSTEM_PROMPT).toContain("never stamp out a fixed template");
  expect(COMPACT_SYSTEM_PROMPT).toContain("adapt the layout instead of using a fixed template");
});

test("records a successful foreground check in a project subdirectory", async () => {
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, "app", "ok.test.ts"), 'import {test} from "bun:test"; test("ok", () => {});');
  const provider = new MockProvider("mock-check", [
    { toolCalls: [{ name: "Bash", input: { command: "cd app && bun test" } }] },
    { text: "Checked." },
  ]);
  const engine = new QueryEngine({ storage, provider });
  try {
    await engine.run(sessionId, "Run the tests in app");
    expect(readWork(storage, sessionId)?.state).toBe("verified");
  } finally { engine.dispose(); }
});

test("static prompts require natural adaptive replies without rigid templates or empty sections", () => {
  expect(STATIC_SYSTEM_PROMPT).toContain("## Final replies");
  expect(STATIC_SYSTEM_PROMPT).toContain("Never include empty or filler sections");
  expect(STATIC_SYSTEM_PROMPT).not.toContain("propose 2–4 concrete next actions");

  expect(CHAT_SYSTEM_PROMPT).toContain("never force boilerplate headings or empty");
  expect(BOT_STATIC_SYSTEM_PROMPT).toContain("never stamp out a fixed template");
  expect(COMPACT_SYSTEM_PROMPT).toContain("adapt the layout instead of using a fixed template");
});

test("warns before pausing alternating identical observations and records a blocked run", async () => {
  for (const file of ["a", "b"]) writeFileSync(join(dir, file), file);
  let count = 0;
  let warning = false;
  const provider: LlmProvider = {
    id: "cycle", model: "test", supportsVision: false,
    async *stream(req) {
      count++;
      warning ||= JSON.stringify(req.messages).includes("same sequence of actions");
      if (count > 9) throw new Error("missed cycle");
      yield { type: "tool_call", id: "read_" + count, name: "Read", input: { file_path: count % 2 ? "a" : "b" } };
      yield { type: "done", stopReason: "tool_use" };
    },
  };
  const engine = new QueryEngine({ storage, provider });
  try {
    const result = await engine.run(sessionId, "Проверь файлы");
    expect(result.failure?.code).toBe("repeat_blocked");
    expect(count).toBe(8);
    expect(warning).toBeTrue();
    expect(readWork(storage, sessionId)?.state).toBe("blocked");
    expect(result.error).toContain("Остановил цикл");
  } finally { engine.dispose(); }
});

test("static prompts require natural adaptive replies without rigid templates or empty sections", () => {
  expect(STATIC_SYSTEM_PROMPT).toContain("## Final replies");
  expect(STATIC_SYSTEM_PROMPT).toContain("Never include empty or filler sections");
  expect(STATIC_SYSTEM_PROMPT).not.toContain("propose 2–4 concrete next actions");

  expect(CHAT_SYSTEM_PROMPT).toContain("never force boilerplate headings or empty");
  expect(BOT_STATIC_SYSTEM_PROMPT).toContain("never stamp out a fixed template");
  expect(COMPACT_SYSTEM_PROMPT).toContain("adapt the layout instead of using a fixed template");
});

describe("SubQ bot report recovery", () => {
  for (const stop of ["length", "max_tokens", "stop"]) {
    test("recovers " + stop + " after reading, without replaying tools", async () => {
      storage.updateSession(sessionId, { meta: { kind: "bot" } });
      const attempts: LlmRequest[] = [];
      const provider: LlmProvider = {
        id: "go", model: "subq-savant-1.4-free", supportsVision: false,
        async *stream(req): AsyncGenerator<LlmStreamEvent> {
          attempts.push(req);
          yield { type: "usage", inputTokens: 110, cachedTokens: 40, outputTokens: 10 };
          if (attempts.length === 1) {
            yield {type:"tool_call", id:"read-once", name:"Glob", input:{pattern:"*"}};
            yield {type:"done", stopReason:"tool_calls"};
          } else if (attempts.length === 2) {
            yield {type:"text_delta",text:stop === "stop" ? " \n" : "cut off"};
            yield {type:"done", stopReason:stop};
          } else {
            yield {type:"text_delta",text:"Checked the directory."};
            yield {type:"done",stopReason:"stop"};
          }
        },
      };
      const engine = new QueryEngine({storage,provider,retryBaseMs:0});
      try {
        const result = await engine.run(sessionId,"Check files", {maxTurns:2,finalizeOnBudget:true,allowedTools:["Glob"],verifyCompletion:false});
        expect(result.reason).toBe("done");
        expect(attempts.length).toBe(3);
        expect(attempts[2].tools).toEqual([]);
        expect(attempts[2].maxTokens).toBe(2048);
        expect(JSON.stringify(attempts[2].messages)).toContain("read-once");
        expect(storage.listToolCalls(sessionId).length).toBe(1);
        expect(storage.listMessages(sessionId).at(-1)?.parts).toEqual([{type:"text",text:"Checked the directory."}]);
        const key = "bot-model-usage:" + new Date().toISOString().slice(0,10) + ":go:" + provider.model;
        expect(storage.getKV<unknown>(key,null)).toEqual({requests:3,input:330,cached:120,output:30});
      } finally { engine.dispose(); }
    });
  }
  for (const mode of ["empty", "call", "filter", "budget"]) {
    test("fails safely on " + mode, async () => {
      storage.updateSession(sessionId,{meta:{kind:"bot"}});
      let calls = 0;
      const provider:LlmProvider = {
        id:"go",model:"subq-savant-1.4-free",supportsVision:false,
        async *stream():AsyncGenerator<LlmStreamEvent> {
          calls++;
          if (mode === "call" && calls === 2) yield {type:"tool_call",id:"never",name:"Glob",input:{pattern:"*"}};
          else yield {type:"text_delta",text:"  "};
          yield {type:"usage",inputTokens:mode==="budget"?60000:50,outputTokens:20};
          yield {type:"done",stopReason:mode==="filter"?"content_filter":"stop"};
        },
      };
      const engine=new QueryEngine({storage,provider,retryBaseMs:0});
      try {
        const result=await engine.run(sessionId,"Check files",{allowedTools:["Glob"],tokenBudget:60000,verifyCompletion:false});
        expect(result.reason).toBe("error");
        expect(calls).toBe(mode==="filter" || mode==="budget" ? 1 : 2);
        expect(storage.listToolCalls(sessionId)).toHaveLength(0);
      } finally {engine.dispose();}
    });
  }
});
