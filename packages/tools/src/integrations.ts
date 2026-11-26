import { INTEGRATION_IDS } from "@chorux/core";
import { z } from "zod";
import type { ToolDefinition } from "./index";

const inputSchema = z.object({ service: z.enum(INTEGRATION_IDS) });
const labels = { fal: "fal", supabase: "Supabase", "cli-hub": "CLI-Anything" };

export const ConnectIntegrationTool: ToolDefinition<typeof inputSchema> = {
  name: "ConnectIntegration",
  description: "Open a secure in-chat connection card for fal, Supabase, or the optional CLI-Anything Hub skill when the user's task needs it. Continue after the user connects.",
  schema: inputSchema,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const service = input.service;
    if (!ctx.integrationReady || !ctx.requestApproval) return { content: "Connections are unavailable in this runtime.", isError: true };
    if (!await ctx.integrationReady(service)) {
      const approved = await ctx.requestApproval(`Connect ${labels[service]}`, "", service);
      if (!approved || !await ctx.integrationReady(service)) {
        return { content: `${labels[service]} was not connected. Continue with any parts of the task that are available.`, isError: true };
      }
    }
    return {
      content: service === "cli-hub"
        ? "CLI-Hub is ready. Call Skill with name cli-hub-meta-skill. Install an individual CLI only when needed and in a project-local environment."
        : `${labels[service]} is connected. Use ToolSearch to load its MCP tools now.`,
      metadata: service === "cli-hub" ? { loadedTools: ["Skill"] } : undefined,
    };
  },
};
