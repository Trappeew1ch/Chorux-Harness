import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Storage } from "@chorux/storage";
import { MockProvider } from "@chorux/llm";
import { DEFAULT_PROJECT_POLICY, type Orchestration } from "@chorux/core";
import { QueryEngine } from "../src/engine";
import { validOrchestration, proposal } from "../src/orchestration";

const orchestration: Orchestration = { cli: "codex", model: "test", access: "small" };
const input = { file_path: "answer.txt", old_string: "wrong", new_string: "right" };
const edit = "EDIT\n" + JSON.stringify(input);

test("only bounded, single replacements are accepted", () => {
  expect(validOrchestration(orchestration)).toBe(true);
  expect(validOrchestration({ ...orchestration, model: "--flag" })).toBe(false);
  expect(validOrchestration({ ...orchestration, cli: "bash" })).toBe(false);
  expect(proposal(JSON.stringify(input), "advisor")).toBeUndefined();
  expect(proposal(JSON.stringify({ ...input, replace_all: true }), "small")).toEqual(input);
  expect(proposal(JSON.stringify({ ...input, old_string: "x\n".repeat(20) }), "small")).toBeUndefined();
  expect(proposal(JSON.stringify({ ...input, new_string: "x".repeat(1201) }), "small")).toBeUndefined();
});

for (const access of ["advisor", "small", "pair"] as const) {
  test("plan, consultation, review and correction · " + access, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "director-test-"));
    const storage = new Storage(":memory:");
    try {
      const session = storage.createSession({ cwd, title: "test" });
      writeFileSync(join(cwd, "answer.txt"), "wrong");
      const provider = new MockProvider("executor", [
        { toolCalls: [{ name: "Read", input: { file_path: "answer.txt" } }] },
        access === "pair" ? { toolCalls: [{ name: "Advisor", input: { question: "What should it say?" } }] } : { text: "ASK_DIRECTOR What should it say?" }, { text: "Please review" },
        { text: "Checked." }, { text: "Finished" },
      ]);
      const prompts: string[] = [];
      const replies = ["Inspect answer.txt", "Use right", edit, "PASS\nVerified"];
      const engine = new QueryEngine({ storage, provider, consultDirector: async (_, prompt) => {
        prompts.push(prompt);
        return replies.shift()!;
      } });
      const result = await engine.run(session.id, "Review answer.txt", { orchestration: { ...orchestration, access }, suppressSuggestions: true });
      expect(result.reason).toBe("done");
      expect(prompts[1]).toContain("What should it say?");
      expect(prompts[2]).toContain("wrong");
      expect(storage.listMessages(session.id).filter(m => m.meta?.cli).map(m => m.meta?.phase)).toEqual(["plan", "advice", "review", "review"]);
      expect(readFileSync(join(cwd, "answer.txt"), "utf8")).toBe(access === "advisor" ? "wrong" : "right");
    } finally { storage.close(); rmSync(cwd, { force: true, recursive: true }); }
  });
}

test("external tool policy blocks the director before sharing the task", async () => {
  const storage = new Storage(":memory:");
  try {
    let calls = 0;
    const session = storage.createSession({ cwd: tmpdir(), title: "test" });
    const engine = new QueryEngine({ storage, provider: new MockProvider("executor", []),
      projectPolicy: () => ({ ...DEFAULT_PROJECT_POLICY, externalTools: false }),
      consultDirector: async () => { calls++; return "no"; } });
    expect((await engine.run(session.id, "test", { orchestration })).reason).toBe("error");
    expect(calls).toBe(0);
  } finally { storage.close(); }
});

for (const scenario of ["unavailable", "revise", "cancel"] as const) {
  test("orchestration stops on " + scenario, async () => {
    const storage = new Storage(":memory:");
    const session = storage.createSession({ cwd: tmpdir(), title: "test" });
    const abort = new AbortController();
    let calls = 0;
    const engine = new QueryEngine({
      storage, provider: new MockProvider("executor", Array.from({ length: 5 }, () => ({ text: "Result" }))),
      consultDirector: async () => {
        calls++;
        if (scenario === "unavailable") throw new Error("CLI unavailable");
        if (scenario === "cancel") abort.abort();
        return calls === 1 ? "Check answer." : "REVISE\nPlease verify";
      },
    });
    try {
      const result = await engine.run(session.id, "Verify", { orchestration, signal: abort.signal, mode: "chat" });
      expect(result.reason).toBe(scenario === "cancel" ? "aborted" : "error");
      expect(calls).toBe(scenario === "revise" ? 5 : 1);
      expect(storage.listMessages(session.id).filter(m => m.meta?.kind === "executor")).toHaveLength(scenario === "revise" ? 4 : 0);
    } finally { engine.dispose(); storage.close(); }
  });
}

test("uses a separate Chorux connection, reasoning, instructions and review without CLI tools", async () => {
  const storage = new Storage(":memory:");
  const session = storage.createSession({ cwd: tmpdir(), title: "native" });
  const requests: import("@chorux/llm").LlmRequest[] = [];
  const native = new MockProvider("reviewer", [{ text: "Check arithmetic" }, { text: "PASS\nCorrect." }]);
  const engine = new QueryEngine({
    storage, provider: new MockProvider("executor", [{ text: "4" }]),
    projectPolicy: () => ({ ...DEFAULT_PROJECT_POLICY, externalTools: false, modelConnections: ["internal"] }),
    directorProvider: (_, config) => {
      expect(config.connectionId).toBe("internal");
      return { id: "local", supportsVision: false, model: native.model, stream(req) { requests.push(req); return native.stream(req); } };
    },
  });
  const config: Orchestration = { cli: "chorux", connectionId: "internal", model: native.model, access: "advisor", level: "high", instructions: "Verify arithmetic" };
  try {
    expect((await engine.run(session.id, "2+2", { mode: "chat", orchestration: config })).reason).toBe("done");
    expect(requests).toHaveLength(2);
    expect(requests[0].chatGptReasoning).toBe("high");
    expect(requests[0].tools).toEqual([]);
    expect(JSON.stringify(requests[0].messages)).toContain("Verify arithmetic");
    expect(requests[1].systemStatic).toContain("REVISE");
    expect((await engine.run(session.id, "2+3", { mode: "chat", orchestration: { ...config, connectionId: "blocked" } })).reason).toBe("error");
    expect(requests).toHaveLength(2);
  } finally { engine.dispose(); storage.close(); }
});

test("custom permissions enforce a cumulative file, line and edit budget and prevent symlink escapes", async () => {
  const { DirectorBudget } = await import("../src/orchestration");
  const { symlinkSync } = await import("node:fs");
  const cwd = mkdtempSync(join(tmpdir(), "director-scope-"));
  try {
    for (const name of ["guide.md","other.md","code.ts"]) writeFileSync(join(cwd, name), "old");
    symlinkSync(join(cwd, "code.ts"), join(cwd, "link.md"));
    const config: Orchestration = { ...orchestration, access: "custom", limits: { scope: "docs", files: 1, edits: 2, lines: 4 } };
    expect(validOrchestration(config)).toBe(true);
    expect(validOrchestration({ ...config, limits: { ...config.limits, edits: 0 } })).toBe(false);
    const budget = new DirectorBudget(config, cwd);
    const take = (file_path: string, new_string = "new") => budget.take(JSON.stringify({ file_path, old_string: "old", new_string }));
    expect(take("code.ts")).toBeUndefined();
    expect(take("link.md")).toBeUndefined();
    expect(take("guide.md")).toBeDefined();
    expect(take("other.md")).toBeUndefined();
    expect(take("guide.md","one\ntwo")).toBeUndefined();
    expect(take("guide.md")).toBeDefined();
    expect(take("guide.md")).toBeUndefined();
    expect(budget.remaining.lines).toBe(0);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
});
