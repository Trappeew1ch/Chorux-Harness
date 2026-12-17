import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type ChoruxEvent, type Effort, type EvaluatorVerdict, type GoalContract,
  EFFORT_BUDGETS,
  id, now,
} from "@chorux/core";
import type { Storage } from "@chorux/storage";
import { retryTransient, type LlmProvider } from "@chorux/llm";
import { ShadowGit } from "@chorux/engine";

const exec = promisify(execFile);

export interface GoalEngine {
  run(sessionId: string, text: string, opts?: {
    effort?: "auto" | "standard" | "high" | "xhigh" | "ultracode";
    hiddenPrompt?: boolean;
    suppressSuggestions?: boolean;
    maxTurns?: number;
    costBudget?: number;
  }): Promise<unknown>;
}

export interface GoalDeps {
  storage: Storage;
  engine: GoalEngine;
  cwd: string;
  evaluator: (goal: GoalContract, context: string) => Promise<EvaluatorVerdict>;
  emit?: (event: ChoruxEvent) => void;
  /** Hard cap on a single verification command. */
  verifyTimeoutMs?: number;
}

export interface GoalInput {
  condition: string;
  verifyCommand?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

export class GoalController {
  private static pursuing = new Set<string>();

  static isPursuing(goalId?: string): boolean {
    return Boolean(goalId && GoalController.pursuing.has(goalId));
  }

  constructor(private deps: GoalDeps) {}

  start(sessionId: string, input: GoalInput): GoalContract {
    if (!input.condition.trim()) throw new Error("Goal condition cannot be empty");
    const goal = this.deps.storage.createGoal({
      id: id("goal"), sessionId,
      condition: input.condition.slice(0, 4000),
      verifyCommand: input.verifyCommand?.slice(0, 1000),
      maxTurns: Math.max(1, Math.min(input.maxTurns ?? 30, 500)),
      maxBudgetUsd: Math.max(0, input.maxBudgetUsd ?? 5),
      state: "pursuing", turns: 0, spentUsd: 0,
    });
    this.emit({ type: "goal.updated", goal });
    return goal;
  }

  pause(goalId: string): GoalContract | null {
    const g = this.deps.storage.updateGoal(goalId, { state: "paused" });
    if (g) this.emit({ type: "goal.updated", goal: g });
    return g;
  }

  resume(goalId: string): GoalContract | null {
    const g = this.deps.storage.updateGoal(goalId, { state: "pursuing" });
    if (g) this.emit({ type: "goal.updated", goal: g });
    return g;
  }

  stop(goalId: string): GoalContract | null {
    const g = this.deps.storage.updateGoal(goalId, { state: "stopped" });
    if (g) this.emit({ type: "goal.updated", goal: g });
    return g;
  }

  async pursue(goalId: string): Promise<GoalContract> {
    let goal = this.deps.storage.getGoal(goalId);
    if (!goal) throw new Error(`No goal ${goalId}`);
    if (GoalController.pursuing.has(goalId)) return goal;
    GoalController.pursuing.add(goalId);
    try {
      while (goal.state === "pursuing") {
        if (goal.turns >= goal.maxTurns) {
          goal = this.deps.storage.updateGoal(goalId, {
            state: "budget_limited",
            lastReason: `Turn budget exhausted (${goal.maxTurns}).`,
          })!;
          this.emit({ type: "goal.updated", goal });
          break;
        }
        const usage = this.deps.storage.sessionUsage(goal.sessionId);
        if (goal.maxBudgetUsd > 0 && goal.spentUsd >= goal.maxBudgetUsd) {
          goal = this.deps.storage.updateGoal(goalId, {
            state: "budget_limited",
            lastReason: `Cost budget exhausted ($${goal.spentUsd.toFixed(2)}).`,
          })!;
          this.emit({ type: "goal.updated", goal });
          break;
        }

        const prompt = goal.turns === 0
          ? this.firstPrompt(goal)
          : this.continuePrompt(goal);
        const remainingUsd = goal.maxBudgetUsd > 0 ? Math.max(0.0001, goal.maxBudgetUsd - goal.spentUsd) : undefined;
        const outcome = await this.deps.engine.run(goal.sessionId, prompt, {
          effort: goal.turns === 0 ? "high" : "auto",
          hiddenPrompt: true,
          suppressSuggestions: true,
          maxTurns: 24,
          costBudget: remainingUsd,
        });
        goal = this.deps.storage.getGoal(goalId) ?? goal;
        if (goal.state !== "pursuing") break;
        if (outcome && typeof outcome === "object" && (outcome as { reason?: string }).reason === "aborted") break;

        const runDelta = Math.max(0, this.deps.storage.sessionUsage(goal.sessionId).costUsd - usage.costUsd);
        if (runDelta > 0) goal = this.deps.storage.updateGoal(goalId, { spentUsd: goal.spentUsd + runDelta })!;
        goal = this.deps.storage.updateGoal(goalId, { turns: goal.turns + 1 })!;
        this.emit({ type: "goal.updated", goal });

        if (goal.maxBudgetUsd > 0 && goal.spentUsd >= goal.maxBudgetUsd) {
          goal = this.deps.storage.updateGoal(goalId, {
            state: "budget_limited",
            lastReason: `Cost budget exhausted ($${goal.spentUsd.toFixed(2)}).`,
          })!;
          this.emit({ type: "goal.updated", goal });
          break;
        }

        const beforeEval = this.deps.storage.sessionUsage(goal.sessionId).costUsd;
        const verdict = await this.evaluate(goal);
        goal = this.deps.storage.getGoal(goalId) ?? goal;
        const evalDelta = Math.max(0, this.deps.storage.sessionUsage(goal.sessionId).costUsd - beforeEval);
        if (evalDelta > 0) goal = this.deps.storage.updateGoal(goalId, { spentUsd: goal.spentUsd + evalDelta })!;
        if (goal.state !== "pursuing") break;
        this.writeState(goal, verdict);
        if (verdict.achieved) {
          goal = this.deps.storage.updateGoal(goalId, {
            state: "achieved", lastReason: verdict.reason,
          })!;
          this.emit({ type: "goal.updated", goal });
          break;
        }
        goal = this.deps.storage.updateGoal(goalId, {
          lastReason: verdict.reason,
          state: goal.turns >= goal.maxTurns ? "budget_limited" : "pursuing",
        })!;
        this.emit({ type: "goal.updated", goal });

        if (goal.turns % 5 === 0) await this.ralphCheckpoint(goal);
      }
      return this.deps.storage.getGoal(goalId) ?? goal;
    } finally {
      GoalController.pursuing.delete(goalId);
    }
  }

  private async evaluate(goal: GoalContract): Promise<EvaluatorVerdict> {
    let verifyOutput = "";
    if (goal.verifyCommand) {
      const verified = await this.runVerify(goal.verifyCommand);
      verifyOutput = verified.output;
      if (!verified.ok) {
        return {
          achieved: false,
          reason: `Deterministic verification failed (exit ${verified.code}).\n${verified.output.slice(-3000)}`,
          missing_requirements: [`Verification command must exit 0: ${goal.verifyCommand}`],
        };
      }
    }
    const context = this.transcript(goal.sessionId);
    return this.deps.evaluator(goal, [context, verifyOutput ? `Verification output:\n${verifyOutput.slice(-4000)}` : ""].filter(Boolean).join("\n\n"));
  }

  private async runVerify(command: string): Promise<{ ok: boolean; code: number; output: string }> {
    try {
      const { stdout, stderr } = await exec("/bin/bash", ["-lc", command], {
        cwd: this.deps.cwd, timeout: this.deps.verifyTimeoutMs ?? 10 * 60_000,
        maxBuffer: 20 * 1024 * 1024,
      });
      return { ok: true, code: 0, output: `${stdout}\n${stderr}`.trim() };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string; killed?: boolean };
      return {
        ok: false, code: e.code ?? 1,
        output: `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.killed ? "[verification timed out]" : ""}`.trim() || e.message || "verification failed",
      };
    }
  }

  private transcript(sessionId: string): string {
    const messages = this.deps.storage.listMessages(sessionId).slice(-40);
    const lines: string[] = [];
    for (const m of messages) {
      for (const p of m.parts) {
        if (p.type === "text" && p.text.trim()) lines.push(`${m.role}: ${p.text.slice(0, 3000)}`);
        else if (p.type === "tool_result") lines.push(`tool ${p.name}${p.isError ? " (error)" : ""}: ${p.content.slice(0, 1200)}`);
        else if (p.type === "tool_call") lines.push(`tool call ${p.name}: ${JSON.stringify(p.input).slice(0, 600)}`);
      }
    }
    return lines.join("\n").slice(-40_000);
  }

  private firstPrompt(goal: GoalContract): string {
    return `GOAL MODE — pursue this contract until it is verifiably achieved.

MEASURABLE END STATE:
${goal.condition}
${goal.verifyCommand ? `\nVERIFICATION COMMAND (must exit 0):\n${goal.verifyCommand}` : ""}

Rules:
- Work autonomously. Do not stop to ask for confirmation unless a decision is genuinely blocked or destructive.
- Make real edits and run real verification; never claim success without evidence.
- If a check fails, fix the cause and re-run it.
- Keep the final reply concise and plain-language: lead with what changed or is live, briefly summarize checks without dumping raw command logs, and mention remaining items only if anything is actually unfinished.`;
  }

  private continuePrompt(goal: GoalContract): string {
    return `GOAL MODE — not achieved yet (turn ${goal.turns}/${goal.maxTurns}).

END STATE:
${goal.condition}

WHY THE INDEPENDENT EVALUATOR REJECTED THE LAST TURN:
${goal.lastReason ?? "(no reason recorded)"}

Continue from the current repository state. Fix the missing requirements, re-run verification, and report evidence.`;
  }

  private writeState(goal: GoalContract, verdict: EvaluatorVerdict): void {
    try {
      const dir = join(this.deps.cwd, ".chorux", "goals");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "current_goal_state.md"), `# Goal state

- id: ${goal.id}
- state: ${goal.state}
- turn: ${goal.turns}/${goal.maxTurns}
- updated: ${new Date().toISOString()}

## Contract
${goal.condition}

${goal.verifyCommand ? `## Verification\n\`${goal.verifyCommand}\`\n` : ""}
## Last verdict
- achieved: ${verdict.achieved}
- reason: ${verdict.reason}
- missing: ${verdict.missing_requirements.join(", ") || "(none)"}
`);
    } catch { /* state file is best-effort */ }
  }

  private async ralphCheckpoint(goal: GoalContract): Promise<void> {
    try {
      const shadow = new ShadowGit(this.deps.cwd);
      const snap = await shadow.commit(`Goal ${goal.id} turn ${goal.turns} · ${goal.state}`, { scan: true });
      if (!snap.commit) return;
      this.deps.storage.addCheckpoint({
        id: id("cp"), sessionId: goal.sessionId, turn: goal.turns,
        label: `Goal checkpoint (turn ${goal.turns})`, commit: snap.commit, patch: snap.stat, createdAt: now(),
      });
    } catch { /* checkpoint is best-effort */ }
  }

  private emit(event: ChoruxEvent): void {
    this.deps.emit?.(event);
  }
}

/* ------------------------------------------------------------------ */
/* LLM evaluator                                                       */
/* ------------------------------------------------------------------ */

export function createLlmEvaluator(provider: LlmProvider, effort: Exclude<Effort, "auto"> = "standard"): GoalDeps["evaluator"] {
  return async (goal, context) => {
    const prompt = `You are an independent goal evaluator. You did not write this code.

CONTRACT:
${goal.condition}
${goal.verifyCommand ? `\nVERIFICATION COMMAND: ${goal.verifyCommand}` : ""}

TRANSCRIPT (most recent last):
${context}

Decide strictly whether the contract is achieved. Be skeptical: if evidence is missing or a requirement is only claimed, return false.
Return ONLY valid JSON with this shape:
{"achieved": boolean, "reason": "one precise paragraph", "missing_requirements": ["..."]}`;

    const thinkingBudget = effort === "standard" ? 0 : EFFORT_BUDGETS[effort];
    let text = "";
    try {
      text = await retryTransient(async () => {
        let out = "";
        const stream = provider.stream({
          systemStatic: "You output only strict JSON. No markdown fences, no commentary.",
          systemDynamic: "",
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          tools: [], effort, thinkingBudget, maxTokens: 1200 + (provider.id === "anthropic" ? thinkingBudget : 0),
          signal: AbortSignal.timeout(180_000),
        });
        for await (const ev of stream) if (ev.type === "text_delta") out += ev.text;
        return out;
      }, { attempts: 5, maxDelayMs: 60_000 });
    } catch (err) {
      return {
        achieved: false,
        reason: `Evaluator call failed: ${err instanceof Error ? err.message : String(err)}`,
        missing_requirements: ["Evaluator unavailable; cannot certify completion."],
      };
    }
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) {
      return { achieved: false, reason: `Evaluator returned no JSON: ${text.slice(0, 500)}`, missing_requirements: ["Evaluator must return JSON."] };
    }
    try {
      const parsed = JSON.parse(match[0]) as Partial<EvaluatorVerdict>;
      return {
        achieved: parsed.achieved === true,
        reason: String(parsed.reason ?? ""),
        missing_requirements: Array.isArray(parsed.missing_requirements) ? parsed.missing_requirements.map(String) : [],
      };
    } catch {
      return { achieved: false, reason: `Evaluator JSON was invalid: ${match[0].slice(0, 500)}`, missing_requirements: ["Evaluator must return valid JSON."] };
    }
  };
}
