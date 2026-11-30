import { z } from "zod";
import type { ConnectorToolCall, Risk, ToolResult } from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";

const WRITE_OPS = new Set(["comment", "create_issue", "mark_read", "send_message"]);
const DRAFT_OPS = new Set(["create_draft"]);

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("status"),
  }),
  z.object({
    action: z.literal("github"),
    op: z.enum(["notifications", "my_prs", "my_issues", "repos", "read_item", "comment", "create_issue"]),
    connectorId: z.string().optional(),
    repo: z.string().optional().describe("owner/repo slug"),
    number: z.number().int().positive().optional().describe("PR or issue number"),
    title: z.string().max(300).optional(),
    body: z.string().max(20_000).optional(),
    query: z.string().max(300).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    action: z.literal("mail"),
    op: z.enum(["list_unread", "list_recent", "read", "search", "create_draft", "mark_read"]),
    connectorId: z.string().optional(),
    messageId: z.string().optional(),
    query: z.string().max(300).optional(),
    mailbox: z.string().max(120).optional(),
    to: z.string().max(500).optional(),
    subject: z.string().max(500).optional(),
    body: z.string().max(50_000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    action: z.literal("telegram"),
    op: z.enum(["read_updates", "send_message"]),
    connectorId: z.string().optional(),
    chatId: z.string().max(120).optional(),
    text: z.string().max(4000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
]);

export const ConnectorTool: ToolDefinition<typeof schema> = {
  name: "Connector",
  description:
    "Access locally connected personal accounts (GitHub notifications/PRs/issues, Apple Mail inbox/search/drafts, Telegram bot messages & digests) using credentials stored in the local Keychain. Prefer read operations unless posting/sending was requested and authorized.",
  schema,
  risk: "read-only",
  concurrency: "parallel",
  riskFor(input): Risk {
    const raw = input as { op?: string } | null;
    if (raw?.op && WRITE_OPS.has(raw.op)) return "destructive-exec";
    if (raw?.op && DRAFT_OPS.has(raw.op)) return "reversible-write";
    return "read-only";
  },
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    if (!ctx.connectors) {
      return {
        content: "No local account connectors are enabled for this bot. Ask the user to connect GitHub, Apple Mail, or Telegram in the Accounts tab.",
        isError: true,
      };
    }
    return ctx.connectors.run(input as ConnectorToolCall, ctx.signal);
  },
};
