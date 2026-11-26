import { z } from "zod";
import type { ToolDefinition } from "./index";

const EnterInput = z.object({});

export const EnterPlanModeTool: ToolDefinition<typeof EnterInput> = {
  name: "EnterPlanMode",
  description: "Switch the harness into strict read-only design mode. Writing and executing tools are blocked at the registry level until the plan is approved via ExitPlanMode.",
  schema: EnterInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(_input, ctx) {
    ctx.planMode.active = true;
    ctx.planMode.plan = undefined;
    return {
      content: `Plan mode is active. Only read-only tools (Read, Glob, Grep, WebSearch, WebFetch, AskUserQuestion, TaskOutput) are available. Research the codebase thoroughly, resolve ambiguity with AskUserQuestion, then call ExitPlanMode with a concrete, step-by-step plan and verification criteria.`,
    };
  },
};

const ExitInput = z.object({
  plan: z.string().describe("The complete implementation plan in markdown: steps, files, risks, verification"),
});

export const ExitPlanModeTool: ToolDefinition<typeof ExitInput> = {
  name: "ExitPlanMode",
  description: "Submit the finished plan for approval. The UI shows Approve & Execute, Approve with Ultracode, and Request Changes.",
  schema: ExitInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    ctx.planMode.active = false;
    ctx.planMode.plan = input.plan;
    ctx.planMode.approved = false;
    ctx.storage.setKV(`plan:${ctx.sessionId}`, { plan: input.plan, at: Date.now(), approved: false });
    ctx.emit({
      type: "suggestions",
      sessionId: ctx.sessionId,
      suggestions: [
        { id: "plan_approve", label: "Approve & Execute", icon: "▶", prompt: `Approved. Execute this plan:\n\n${input.plan}`, kind: "custom" },
        { id: "plan_ultracode", label: "Approve with Ultracode", icon: "🕸️", prompt: `ultracode Approved. Execute this plan with a parallel worker fleet:\n\n${input.plan}`, kind: "custom" },
        { id: "plan_changes", label: "Request Changes", icon: "✎", prompt: "Please revise the plan: ", kind: "custom" },
      ],
    });
    return {
      content: `Plan submitted for approval. Do not modify files until the user approves.\n\n${input.plan}`,
      metadata: { plan: input.plan, awaitingApproval: true },
    };
  },
};
