import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSummary } from "@chorux/core";
import { MockProvider, type LlmProvider } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { QueryEngine } from "../src/engine";

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "chorux-workflow-"));
  const cwd = join(parent, "project");
  const folder = join(cwd, ".chorux");
  mkdirSync(folder, { recursive: true });
  const storage = new Storage(":memory:");
  const session = storage.createSession({ cwd, title: "Workflow fixture", effort: "standard" });
  return { parent, cwd, storage, id: session.id,
    config: (value: unknown) => writeFileSync(join(folder, "hooks.json"), JSON.stringify(value)),
    summary: () => storage.getKV<RunSummary | null>("run-summary:" + session.id, null),
    close: () => { storage.close(); rmSync(parent, { force: true, recursive: true }); },
  };
}

test("a denied workflow pre-check prevents a provider request and records its revision", async () => {
  const project = fixture();
  let requests = 0;
  const provider: LlmProvider = { id: "probe", model: "probe", supportsVision: false, async *stream() { requests++; } };
  const engine = new QueryEngine({ storage: project.storage, provider });
  try {
    project.config({ version: 1, pre: [{ id: "manifest", check: "file_exists", path: "package.json" }] });
    const result = await engine.run(project.id, "Inspect the project.");
    expect(result).toMatchObject({ reason: "error", failure: { origin: "tool", code: "policy_blocked" } });
    expect(project.summary()?.hooks).toEqual([expect.objectContaining({
      id: "manifest", phase: "pre", outcome: "blocked", revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]);
    expect(requests).toBe(0);

    symlinkSync(project.parent, join(project.cwd, "external"), "dir");
    project.config({ version: 1, pre: [{ id: "outside", check: "file_absent", path: "external/nonexistent.txt" }] });
    await engine.run(project.id, "Check the scope.");
    expect(project.summary()?.hooks?.[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("outside the workspace") });
    expect(requests).toBe(0);

    project.config({ version: 1, pre: [{ id: "large", check: "record", value: "x".repeat(33 * 1024) }] });
    await engine.run(project.id, "Check the configuration size.");
    expect(project.summary()?.hooks?.[0]).toMatchObject({ id: "configuration", outcome: "failed", detail: expect.stringContaining("32 KiB") });
    expect(requests).toBe(0);
  } finally { engine.dispose(); project.close(); }
});

test("post checks require current evidence for edits and record a cancelled lifecycle", async () => {
  const project = fixture();
  project.config({
    version: 1, pre: [{ id: "start", check: "record" }],
    post: [{ id: "checked", check: "verified_changes" }],
    cancel: [{ id: "stopped", check: "record" }],
  });
  let engine = new QueryEngine({ storage: project.storage, provider: new MockProvider("fixture", [
    { toolCalls: [{ name: "Write", input: { file_path: "report.txt", content: "fixture" } }] },
    { text: "The report is ready." },
  ]) });
  try {
    const result = await engine.run(project.id, "Write a report.", { maxTurns: 2, suppressSuggestions: true });
    expect(result.reason).toBe("error");
    expect(project.summary()?.hooks?.map(({ phase, outcome }) => [phase, outcome])).toEqual([["pre", "passed"], ["post", "blocked"]]);
    engine.dispose();

    const entered = Promise.withResolvers<void>();
    const provider: LlmProvider = { id: "wait", model: "wait", supportsVision: false,
      async *stream(req) {
        entered.resolve();
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
      },
    };
    engine = new QueryEngine({ storage: project.storage, provider });
    const pending = engine.run(project.id, "Read the report.");
    await entered.promise;
    engine.abort(project.id);
    expect((await pending).reason).toBe("aborted");
    expect(project.summary()?.hooks?.map(({ phase, outcome }) => [phase, outcome])).toEqual([["pre", "passed"], ["cancel", "passed"]]);
  } finally { engine.dispose(); project.close(); }
});
