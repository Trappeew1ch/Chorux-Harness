import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { WorkStep } from "@chorux/core";
import { QueryEngine } from "@chorux/engine";
import { MockProvider } from "@chorux/llm";
import { beginWork, changeWork, readWork, viewWork, Storage } from "@chorux/storage";
import { createToolRegistry, BashTool, ToolRegistry, WriteTool, ReadTool } from "@chorux/tools";
import { UpdatePlanTool } from "../packages/tools/src/work";
import { projectProfile } from "../packages/engine/src/project-profile";

type MockTurn = NonNullable<ConstructorParameters<typeof MockProvider>[1]>[number];
type Fixture = {
  storage: Storage;
  sessionId: string;
  cwd: string;
  routes: Array<{ effort: string; reason?: string }>;
  run: (turns: MockTurn[], options?: Parameters<QueryEngine["run"]>[2], checkCodes?: number[]) => Promise<void>;
  current: () => NonNullable<ReturnType<typeof readWork>>;
};

const step = (status: WorkStep["status"]): MockTurn => ({
  toolCalls: [{ name: "UpdatePlan", input: { steps: [{ id: "verify", title: "Verify requested change", status }] } }],
});
const write = (value = "fixed"): MockTurn => ({
  toolCalls: [{ name: "Write", input: { file_path: "result.txt", content: value } }],
});
const check: MockTurn = { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] };

const scenarios: Record<string, (fixture: Fixture) => Promise<void>> = {
  async "A short question stays a single turn"(f) {
    await f.run([{ text: "Answer." }]);
    assert.equal(f.current().steps.length, 0);
    assert.equal(f.storage.assistantMessageCount(f.sessionId), 1);
  },
  async "The tool persists plan progress"(f) {
    await f.run([step("in_progress"), step("completed"), { text: "Done." }]);
    assert.equal(f.current().steps[0].status, "completed");
    assert.equal(f.current().state, "done");
  },
  async "An unfinished plan gets a continuation"(f) {
    await f.run([step("pending"), { text: "Stopping early." }, step("completed"), { text: "Done." }]);
    assert.equal(f.current().state, "done");
    assert.ok(f.storage.listMessages(f.sessionId).some((message) => message.meta?.kind === "verification"));
  },
  async "A failed check gets repaired and rerun"(f) {
    await f.run([write("broken"), check, { text: "Failed." }, write(), check, { text: "Passed." }], undefined, [1, 0]);
    assert.equal(f.current().evidence.at(-1)?.status, "passed");
    assert.equal(f.current().state, "verified");
  },
  async "An edit invalidates the previous proof"(f) {
    await f.run([step("in_progress"), check, write(), step("completed"), { text: "Finished." }]);
    assert.ok(f.current().evidence.every((entry) => entry.revision < f.current().revision));
    assert.equal(f.current().state, "blocked");
  },
  async "A baseline failure carries its provenance"(f) {
    await f.run([check, write(), check, { text: "Blocked." }, { text: "Still blocked." }], undefined, [1, 1]);
    assert.equal(f.current().evidence.at(-1)?.existedBeforeEdit, true);
  },
  async "An interrupted task resumes with the same saved id"(f) {
    const initial = beginWork(f.storage, f.sessionId, "chat", "Verify a local change");
    changeWork(f.storage, f.sessionId, initial.id, { steps: [{ id: "verify", title: "Verify requested change", status: "pending" }] });
    assert.equal(viewWork(f.storage, f.sessionId, false)?.state, "interrupted");
    await f.run([step("completed"), { text: "Resumed and verified." }], { workId: initial.id });
    assert.equal(f.current().id, initial.id);
    assert.equal(f.current().state, "done");
  },
  async "Routine work uses no clarification card"(f) {
    await f.run([{ text: "Routine assumption documented." }]);
    assert.equal(f.current().questions ?? 0, 0);
  },
  async "A blocked decision records one clarification"(f) {
    await f.run([
      { toolCalls: [{ name: "AskUserQuestion", input: { question: "Which target?", options: [{ label: "App" }, { label: "CLI" }] } }] },
      { text: "Continuing on the chosen target." },
    ]);
    assert.equal(f.current().questions, 1);
  },
  async "Repeated failed verification takes the recovery route"(f) {
    await f.run([write("broken"), check, check, { text: "Analyzing the failed result." }, write(), check, { text: "Done." }],
      { effort: "auto" }, [1, 1, 0]);
    assert.equal(f.current().state, "verified");
    assert.ok(f.routes.some((route) => route.effort === "high" && route.reason?.includes("failed twice")));
    assert.equal(f.current().evidence.at(-1)?.status, "passed");
  },
  async "A blocked plan remains actionable after a verdict"(f) {
    await f.run([step("blocked"), { text: "Blocked by unavailable inputs." }]);
    assert.equal(f.current().state, "blocked");
    assert.equal(f.current().steps[0].status, "blocked");
  },
  async "Restart preserves usage already charged to the run"(f) {
    const running = beginWork(f.storage, f.sessionId, "chat", "Continue a costly operation");
    f.storage.addUsage(f.sessionId, 811, 189);
    await f.run([{ text: "Continued." }], { workId: running.id });
    assert.ok((f.current().tokens ?? 0) > 1000);
  },
  async "External edits make prior evidence stale on resume"(f) {
    await f.run([write(), check, { text: "Verified." }]);
    const original = f.current();
    writeFileSync(join(f.cwd, "result.txt"), "Modified outside Chorux");
    await f.run([{ text: "External modification observed." }], { workId: original.id });
    assert.ok(f.current().revision > original.revision);
    assert.equal(f.current().state, "blocked");
    assert.ok(f.current().evidence.every((entry) => entry.revision < f.current().revision));
  },
  async "Archived work does not overwrite the latest plan"(f) {
    await f.run([step("completed"), { text: "Done." }]);
    const first = f.current();
    await f.run([{ text: "Separate request." }]);
    assert.notEqual(f.current().id, first.id);
    assert.equal(f.storage.getKV<{ id: string } | null>(`work-history:${first.id}`, null)?.id, first.id);
  },
  async "Project configuration changes refresh suggested checks"(f) {
    writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ scripts: { test: "test" } }));
    const before = projectProfile(f.storage, f.cwd);
    writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }));
    const after = projectProfile(f.storage, f.cwd);
    assert.notEqual(before.signature, after.signature);
    assert.ok(after.commands.some((entry) => entry.endsWith("typecheck")));
  },
};

const { values } = parseArgs({ args: process.argv.slice(2), options: {
  compare: { type: "string" }, scenario: { type: "string" }, output: { type: "string" },
} });
const selected = Object.entries(scenarios).filter(([name]) => !values.scenario || name === values.scenario);
if (!selected.length) throw new Error(`Unknown fixture "${values.scenario}". Fixtures:\n${Object.keys(scenarios).join("\n")}`);

const root = resolve(import.meta.dir, "..");
const sourcePaths = ["bun.lock", "package.json", "tsconfig.base.json", "scripts/eval-harness.ts"];
for (const pattern of ["packages/*/src/**/*.ts", "packages/*/package.json"]) {
  sourcePaths.push(...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }));
}
const sourceHash = createHash("sha256");
for (const path of sourcePaths.sort()) {
  sourceHash.update(path).update("\0").update(createHash("sha256").update(readFileSync(join(root, path))).digest());
}

const results = [];
for (const [name, scenario] of selected) {
  const cwd = mkdtempSync(join(tmpdir(), "chorux-eval-"));
  const storage = new Storage(":memory:");
  const sessionId = storage.createSession({ cwd, effort: "auto" }).id;
  const start = performance.now();
  const current = () => {
    const work = readWork(storage, sessionId);
    assert.ok(work);
    return work;
  };
  let error: string | undefined;
  const inputs: Array<{ turns: MockTurn[]; checkCodes: number[]; options: Record<string, unknown> }> = [];
  const routes: Fixture["routes"] = [];
  try {
    await scenario({
      cwd, storage, sessionId, current, routes,
      run: async (turns, options, checkCodes = []) => {
        const { workId, ...remainingOptions } = options ?? {};
        inputs.push({ turns, checkCodes: [...checkCodes], options: { ...remainingOptions, resumeSavedWork: Boolean(workId) } });
        const builtin = createToolRegistry();
        const registry = new ToolRegistry().registerAll([
          WriteTool, ReadTool, UpdatePlanTool, builtin.get("AskUserQuestion")!,
          {
            ...BashTool,
            async execute() {
              const exitCode = checkCodes.shift() ?? 0;
              return { content: "Fixture verification " + exitCode, isError: exitCode !== 0, metadata: { exitCode } };
            },
          },
        ]);
        const engine = new QueryEngine({ storage, registry, provider: new MockProvider("eval-offline", turns),
          onModel: (_session, _provider, effort, _connection, reason) => routes.push({ effort, reason }),
        });
        engine.onEvent((event) => {
          if (event.type === "ask.request") engine.answerQuestion(event.requestId, ["App"]);
        });
        try {
          await engine.run(sessionId, name, { maxTurns: 12, ...options });
        } finally { engine.dispose(); }
      },
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const work = readWork(storage, sessionId);
  results.push({
    name, passed: !error, error, durationMs: Math.round(performance.now() - start),
    inputHash: createHash("sha256").update(JSON.stringify([name, inputs])).digest("hex"),
    inputs, routes, tokens: work?.tokens ?? 0, questions: work?.questions ?? 0, state: work?.state,
  });
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
}

const report = {
  formatVersion: 2,
  source: { sha256: sourceHash.digest("hex"), files: sourcePaths.length },
  fixtureSha256: createHash("sha256").update(readFileSync(import.meta.path)).digest("hex"),
  environment: { bun: Bun.version, platform: process.platform, architecture: process.arch, osRelease: release() },
  provider: "eval-offline",
  passed: results.filter((item) => item.passed).length,
  total: results.length,
  scenarios: results,
};
const baseline = values.compare ? await Bun.file(values.compare).json() as typeof report : undefined;
const before = new Map(baseline?.scenarios.map((item) => [item.name, item]));
const comparison = baseline ? results.flatMap((item) => {
  const old = before.get(item.name);
  if (!old) return [];
  const sameInputs = item.inputHash === old.inputHash && baseline.fixtureSha256 === report.fixtureSha256;
  const sameEnvironment = JSON.stringify(baseline.environment) === JSON.stringify(report.environment);
  return [{
    name: item.name, passedBefore: old.passed, sameInputs, sameEnvironment,
    ...(sameInputs ? { tokenDelta: item.tokens - old.tokens } : {}),
    ...(sameInputs && sameEnvironment ? { durationDeltaMs: item.durationMs - old.durationMs } : {}),
  }];
}) : undefined;
const output = JSON.stringify({ ...report, comparison }, null, 2) + "\n";
if (values.output) await Bun.write(values.output, output);
else process.stdout.write(output);
if (report.passed !== report.total) process.exitCode = 1;
