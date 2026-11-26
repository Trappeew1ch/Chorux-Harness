import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_REVIEW_POLICY, PROJECT_RECIPES } from "@chorux/core";
import { MockProvider } from "@chorux/llm";
import { readWork, Storage } from "@chorux/storage";
import { captureEvidenceBasis } from "../src/evidence";
import { QueryEngine } from "../src/engine";

test("a recipe keeps a bound review separate from automated verification", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "chorux-recipes-"));
  writeFileSync(join(cwd, "fixture.ts"), "export const fixture = true;");
  const storage = new Storage(":memory:");
  const session = storage.createSession({ cwd, title: "Recipe fixture" });
  const recipe = PROJECT_RECIPES.find(({ id }) => id === "review")!;
  const engine = new QueryEngine({
    storage, provider: new MockProvider("fixture", [
      { toolCalls: [
        { name: "Bash", input: { command: "touch disallowed.txt" } },
        { name: "Workflow", input: { name: "review" } },
      ] },
      { text: "Reviewed the changes." },
    ]),
    async reviewChanges() {
      return {
        content: "The reviewer flagged a concrete issue.",
        metadata: { independentReview: {
          version: DIFF_REVIEW_POLICY.version, basis: await captureEvidenceBasis(cwd), verdict: "findings",
        } },
      };
    },
  });
  try {
    await engine.run(session.id, recipe.title, { recipe, maxTurns: 2 });
    expect(readWork(storage, session.id)).toMatchObject({ state: "done", recipe: { id: "review", version: 1 },
      evidence: [expect.objectContaining({ status: "captured", reviewVerdict: "findings" })] });
    const denied = storage.listMessages(session.id).flatMap((message) => message.parts)
      .find((part) => part.type === "tool_result" && part.name === "Bash");
    expect(denied).toMatchObject({ failure: { code: "policy_blocked" } });
  } finally {
    engine.dispose();
    storage.close();
    rmSync(cwd, { force: true, recursive: true });
  }
});
