import { z } from "zod";
import type { ToolDefinition } from "./index";

const planSchema = z.object({
  steps: z.array(z.object({
    id: z.string().regex(/^[a-z0-9_-]+$/i).max(32),
    title: z.string().trim().min(1).max(120),
    status: z.enum(["pending", "in_progress", "completed", "blocked"]),
    criterion: z.string().trim().max(200).optional(),
    note: z.string().trim().max(200).optional(),
  })).min(1).max(12),
});

export const UpdatePlanTool: ToolDefinition<typeof planSchema> = {
  name: "UpdatePlan",
  description: "Set or update the live plan shown in the chat. For multi-step work, publish a short ordered plan, keep ids stable, and update statuses as work is verified. Include the full current list each time. Use a criterion for each substantial step. Skip for simple replies.",
  schema: planSchema,
  risk: "reversible-write",
  concurrency: "serial",
  async execute({ steps }, ctx) {
    if (!ctx.updatePlan) return { content: "No active work plan is attached to this run.", isError: true };
    if (new Set(steps.map((step) => step.id)).size !== steps.length) {
      return { content: "Step ids must be unique.", isError: true };
    }
    return ctx.updatePlan(steps);
  },
};
