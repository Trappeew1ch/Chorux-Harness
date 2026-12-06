import type { InboxItemStatus, WatcherKind } from "@chorux/core";
import { z } from "zod";
import type { ToolDefinition } from "./index";

const kindSchema = z.enum(["url_change", "rss_feed", "github_repo", "webhook"]);
const inboxStatusSchema = z.enum(["unread", "read", "acted", "dismissed"]);

const inputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({
    action: z.literal("inbox"),
    status: inboxStatusSchema.optional(),
  }),
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(120),
    kind: kindSchema,
    target: z.string().trim().min(1).max(2048).describe("URL, RSS feed URL, GitHub 'owner/repo', or webhook label."),
    bot_id: z.string().trim().optional(),
    interval_sec: z.number().int().min(30).max(86_400).optional(),
    auto_run: z.boolean().optional(),
    prompt_template: z.string().max(4000).optional(),
  }),
  z.object({
    action: z.literal("update"),
    id: z.string().trim().min(1),
    enabled: z.boolean().optional(),
    auto_run: z.boolean().optional(),
    interval_sec: z.number().int().min(30).max(86_400).optional(),
  }),
  z.object({
    action: z.literal("check"),
    id: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("delete"),
    id: z.string().trim().min(1),
  }),
]);

export const WatchersTool: ToolDefinition<typeof inputSchema> = {
  name: "Watchers",
  description: "Inspect Inbox alerts or manage proactive Watchers (web page diff, RSS/Atom feeds, GitHub repos, webhooks) for automatic monitoring.",
  schema: inputSchema,
  risk: "reversible-write",
  riskFor(input) {
    const action = (input as { action?: unknown } | null)?.action;
    return action === "list" || action === "inbox" ? "read-only" : "reversible-write";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    if (!ctx.watcherManager) {
      return { content: "Watchers are unavailable in this runtime.", isError: true };
    }
    if (input.action === "list") {
      const list = await ctx.watcherManager.list();
      if (!list.length) return { content: "No watchers configured yet." };
      return {
        content: list
          .map((w) => `- ${w.id} [${w.kind}] ${w.name} → ${w.target} (${w.enabled ? "enabled" : "paused"}, every ${w.intervalSec}s${w.autoRun ? ", autoRun" : ""})`)
          .join("\n"),
      };
    }
    if (input.action === "inbox") {
      const { items, unreadCount } = await ctx.watcherManager.inbox(input.status as InboxItemStatus | undefined);
      if (!items.length) return { content: `Inbox is empty (unread: ${unreadCount}).` };
      return {
        content: `Unread: ${unreadCount}\n` + items
          .slice(0, 30)
          .map((item) => `- ${item.id} [${item.status}] ${item.title}: ${item.summary}${item.url ? ` (${item.url})` : ""}`)
          .join("\n"),
      };
    }
    if (input.action === "create") {
      const created = await ctx.watcherManager.create({
        name: input.name,
        kind: input.kind as WatcherKind,
        target: input.target,
        botId: input.bot_id ?? null,
        intervalSec: input.interval_sec ?? 300,
        autoRun: input.auto_run ?? false,
        promptTemplate: input.prompt_template ?? null,
      });
      return { content: `Created watcher ${created.id} (${created.name}, ${created.kind} → ${created.target}).` };
    }
    if (input.action === "update") {
      const updated = await ctx.watcherManager.update(input.id, {
        enabled: input.enabled,
        autoRun: input.auto_run,
        intervalSec: input.interval_sec,
      });
      if (!updated) return { content: `Watcher ${input.id} not found.`, isError: true };
      return { content: `Updated watcher ${updated.id} (${updated.enabled ? "enabled" : "paused"}).` };
    }
    if (input.action === "check") {
      const res = await ctx.watcherManager.check(input.id);
      if (!res.ok) return { content: res.error ?? "Watcher check failed.", isError: true };
      return {
        content: res.changed
          ? `Watcher ${input.id} detected a change and created inbox item ${res.inboxItemId ?? ""}.`
          : `Watcher ${input.id} checked cleanly — no new changes.`,
      };
    }
    if (input.action === "delete") {
      const ok = await ctx.watcherManager.delete(input.id);
      return ok ? { content: `Deleted watcher ${input.id}.` } : { content: `Watcher ${input.id} not found.`, isError: true };
    }
    return { content: "Unknown Watchers action.", isError: true };
  },
};
