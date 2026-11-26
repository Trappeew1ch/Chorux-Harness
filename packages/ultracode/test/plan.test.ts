import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunResult, AgentSpec } from "@chorux/core";
import { Storage } from "@chorux/storage";
import { understandPlan } from "../src/plan";
import { UltracodeRuntime } from "../src/runtime";

const plan = [
  { id: "contract", title: "Update contract", task: "Change contract", dependencies: [], writeScope: ["contract.txt"], tokenBudget: 18000 },
  { id: "consumer", title: "Update consumer", task: "Use the contract", dependencies: ["contract"], writeScope: ["consumer.txt"], tokenBudget: 22000 },
];

test("validates plan references and scopes before any worker runs", () => {
  expect(understandPlan(plan, 2).map((step) => step.id)).toEqual(["contract", "consumer"]);
  expect(() => understandPlan(plan, 1)).toThrow("1–1");
  expect(() => understandPlan([{ ...plan[0], dependencies: ["consumer"] }, plan[1]], 2)).toThrow("cycle");
  expect(() => understandPlan([{ ...plan[0], dependencies: ["missing"] }], 2)).toThrow("unknown step");
  expect(() => understandPlan([{ ...plan[0], writeScope: ["../secret"] }], 2)).toThrow("write scope");
});

async function runPlanFixture(opts: { dirty?: boolean; outOfScope?: boolean; noChecks?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "chorux-structured-"));
  const storage = new Storage(":memory:");
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(dir, "contract.txt"), "old");
    writeFileSync(join(dir, "consumer.txt"), "old");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "initial");
    const base = git("rev-parse", "HEAD");
    if (opts.dirty) writeFileSync(join(dir, "consumer.txt"), "user edit");
    const session = storage.createSession({ cwd: dir });
    const specs: AgentSpec[] = [];
    const order: string[] = [];
    const runtime = new UltracodeRuntime({
      storage, cwd: dir, maxConcurrent: 2, maxTotal: 8, emit: () => undefined,
      runAgent: async (spec, worker): Promise<AgentRunResult> => {
        specs.push(spec);
        order.push(spec.label ?? spec.role);
        expect(worker.cwd).not.toBe(dir);
        // The user's checkout remains untouched while the candidate is assembled and verified.
        expect(git("rev-parse", "HEAD")).toBe(base);
        expect(readFileSync(join(dir, "contract.txt"), "utf8")).toBe("old");
        const done = { ok: true, summary: "Completed", filesTouched: [], tokensIn: 100, tokensOut: 25 };
        if (spec.role === "Verifier") {
          expect(readFileSync(join(worker.cwd, "contract.txt"), "utf8")).toBe("new contract");
          expect(readFileSync(join(worker.cwd, "consumer.txt"), "utf8")).toBe("new consumer");
          expect(spec.tools).toContain("Bash");
          return { ...done, summary: "VERDICT: PASS", checks: opts.noChecks ? [] : [{ kind: "test", passed: true }] };
        }
        if (spec.label === "Update contract") {
          writeFileSync(join(worker.cwd, "contract.txt"), "new contract");
          if (opts.outOfScope) writeFileSync(join(worker.cwd, "outside-contract.txt"), "unapproved file");
          return { ...done, filesTouched: ["contract.txt"] };
        }
        expect(readFileSync(join(worker.cwd, "contract.txt"), "utf8")).toBe("new contract");
        writeFileSync(join(worker.cwd, "consumer.txt"), "new consumer");
        return { ...done, filesTouched: ["consumer.txt"] };
      },
    });
    const script = `
      const results = await runPlan(${JSON.stringify(plan)});
      if (results.some((result) => !result.ok)) throw new Error(results.find((result) => !result.ok).error);
      return { summary: "Workers complete." };
    `;
    const result = await runtime.run(session.id, "Update the public interface and its consumer.", { script, repairVerification: false });
    return { result, specs, order, base, head: git("rev-parse", "HEAD"),
      contract: readFileSync(join(dir, "contract.txt"), "utf8"),
      consumer: readFileSync(join(dir, "consumer.txt"), "utf8") };
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("integrates dependencies and confirms the assembled candidate before applying it", async () => {
  const fixture = await runPlanFixture({});
  expect(fixture.result.verified).toBe(true);
  expect(fixture.result.run.integration?.state).toBe("applied");
  expect(fixture.result.run.integration?.commit).toBe(fixture.head);
  expect(fixture.head).not.toBe(fixture.base);
  expect(fixture.order).toEqual(["Update contract", "Update consumer", "adversarial verifier"]);
  expect(fixture.specs[0]?.tokenBudget).toBe(18000);
  expect(fixture.contract).toBe("new contract");
  expect(fixture.consumer).toBe("new consumer");
}, 30_000);

test("retains a verified candidate if the user's checkout has local edits", async () => {
  const fixture = await runPlanFixture({ dirty: true });
  expect(fixture.result.verified).toBe(true);
  expect(fixture.result.run.integration?.state).toBe("ready");
  expect(fixture.head).toBe(fixture.base);
  expect(fixture.consumer).toBe("user edit");
}, 30_000);

test("enforces worker scopes and blocks dependent work without patching the checkout", async () => {
  const fixture = await runPlanFixture({ outOfScope: true });
  expect(fixture.result.run.state).toBe("failed");
  expect(fixture.result.run.error).toContain("outside its scope");
  expect(fixture.order).toEqual(["Update contract"]);
  expect(fixture.head).toBe(fixture.base);
  expect(fixture.contract).toBe("old");
}, 30_000);

test("a model verdict alone does not apply an integration branch", async () => {
  const fixture = await runPlanFixture({ noChecks: true });
  expect(fixture.result.verified).toBe(false);
  expect(fixture.result.run.integration?.state).toBe("unverified");
  expect(fixture.head).toBe(fixture.base);
}, 30_000);
