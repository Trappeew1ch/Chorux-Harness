import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_REVIEW_POLICY, parseDiffAssessment } from "@chorux/core";
import { MockProvider } from "@chorux/llm";
import { Storage, readWork } from "@chorux/storage";
import { QueryEngine } from "../src/engine";
import { captureEvidenceBasis } from "../src/evidence";

test("independent review validates verdicts and repository-relative findings", () => {
  const item = { file: "src/index.ts", line: 12, severity: "important", title: "Missing validation", detail: "An empty request reaches the reducer." };
  const assess = (verdict: string, findings: unknown[]) =>
    parseDiffAssessment(JSON.stringify({ verdict, findings }));
  expect(assess("findings", [item])).toMatchObject({ verdict: "findings", findings: [item] });
  expect(assess("pass", [])).toEqual({ verdict: "pass", findings: [] });
  expect(assess("pass", [item])).toBeUndefined();
  expect(assess("findings", [])).toBeUndefined();
  expect(assess("findings", [{ ...item, file: "../outside.ts" }])).toBeUndefined();
  expect(assess("findings", [{ ...item, file: "/main.ts" }])).toBeUndefined();
  expect(assess("findings", Array(13).fill(item))).toBeUndefined();
});

test("Canvas keeps one review for the latest workspace revision and preserves the earlier transcript", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "chorux-review-test-"));
  const storage = new Storage(":memory:");
  const session = storage.createSession({ cwd, title: "Review fixture" });
  const review = { name: "Workflow", input: { name: "review" } };
  const provider = new MockProvider("review-fixture", [
    { toolCalls: [review] },
    { toolCalls: [review] },
    { toolCalls: [{ name: "Write", input: { file_path: "repair.txt", content: "new revision" } }] },
    { toolCalls: [review] },
    { text: "Review finished." },
  ]);
  let calls = 0;
  const engine = new QueryEngine({ storage, provider, async reviewChanges(_session, _focus, signal) {
    const basis = await captureEvidenceBasis(cwd, signal);
    const outcome = calls++ === 0 ? "findings" : "pass";
    return {
      content: outcome === "pass" ? "Latest review passed." : "First review had a finding.",
      metadata: { independentReview: {
        version: DIFF_REVIEW_POLICY.version, verdict: outcome, basis, durationMs: 1,
      } },
    };
  } });
  try {
    writeFileSync(join(cwd, "seed.txt"), "before");
    await engine.run(session.id, "Review and fix the work.", { maxTurns: 5 });
    expect(calls).toBe(2);
    const work = readWork(storage, session.id);
    const current = work?.evidence.filter((item) => item.id === "independent-review");
    expect(current).toHaveLength(1);
    expect(current?.[0]).toMatchObject({ label: "Independent review v1 · passed", status: "captured", messageId: expect.any(String) });
    expect(current?.[0].check?.basis?.digest).toBe((await captureEvidenceBasis(cwd))?.digest);
    expect(storage.listMessages(session.id).flatMap((message) => message.parts)
      .some((part) => part.type === "tool_result" && part.content === "First review had a finding.")).toBe(true);
  } finally {
    engine.dispose();
    storage.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
