import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import {
  AUTOMATION_SCHEDULE_KINDS,
  EFFORTS,
  validateAutomationSchedule,
  type AutomationRow,
  type Effort,
} from "@chorux/core";
import type { ToolDefinition } from "./index";

const scheduleKindSchema = z.enum(AUTOMATION_SCHEDULE_KINDS);
const effortSchema = z.enum(EFFORTS as [Effort, ...Effort[]]);

const inputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }),
  z.object({ action: z.literal("get"), id: z.string().trim().min(1) }),
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(80),
    prompt: z.string().trim().min(1).max(20_000),
    mission: z.enum(["goal", "monitor"]).optional().describe("Bot only. Start immediately and continue until verified completion (goal) or indefinitely (monitor). Omit for fixed-time routines."),
    telegram: z.boolean().optional().describe("Only when the user explicitly requests mission reports in their linked Telegram chat."),
    schedule_kind: scheduleKindSchema.optional().describe("Required except for missions, which default to hourly."),
    schedule_time: z.string().trim().optional().describe("Local 24h HH:MM (required for daily, weekdays, weekly)"),
    cron: z.string().trim().optional().describe("5-field cron expression 'minute hour * * dow' (required when schedule_kind is cron)"),
    cwd: z.string().trim().optional().describe("Workspace directory (defaults to current workspace)"),
    precheck: z.string().trim().max(4000).optional().describe("Optional shell command; non-zero exit skips the scheduled run"),
    reuse_session: z.boolean().optional().default(true),
    enabled: z.boolean().optional().default(true),
    model: z.string().trim().max(120).optional(),
    effort: effortSchema.optional(),
    bot: z.string().trim().max(80).optional().describe("Optional bot name or ID to own this scheduled routine (defaults to the calling bot when run inside a bot session)"),
  }),
  z.object({
    action: z.literal("update"),
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(80).optional(),
    prompt: z.string().trim().min(1).max(20_000).optional(),
    schedule_kind: scheduleKindSchema.optional(),
    schedule_time: z.string().trim().optional(),
    cron: z.string().trim().nullable().optional(),
    cwd: z.string().trim().optional(),
    precheck: z.string().trim().max(4000).nullable().optional(),
    reuse_session: z.boolean().optional(),
    enabled: z.boolean().optional(),
    model: z.string().trim().max(120).nullable().optional(),
    effort: effortSchema.nullable().optional(),
  }),
  z.object({ action: z.literal("delete"), id: z.string().trim().min(1) }),
  z.object({ action: z.literal("run"), id: z.string().trim().min(1) }),
]);

function sanitizeAutomation(row: AutomationRow) {
  return {
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    prompt: row.prompt,
    scheduleKind: row.scheduleKind,
    scheduleTime: row.scheduleTime,
    cron: row.cron,
    enabled: row.enabled,
    precheck: row.precheck,
    reuseSession: row.reuseSession,
    model: row.model,
    effort: row.effort,
    webhookConfigured: Boolean(row.webhookSecret),
    pinnedSessionId: row.pinnedSessionId,
    lastRunAt: row.lastRunAt,
    lastOutcome: row.lastOutcome,
    lastError: row.lastError,
  };
}

function resolveWorkspaceDir(raw: string | undefined, fallbackCwd: string): { ok: true; cwd: string } | { ok: false; error: string } {
  const expanded = raw?.trim() ? raw.trim().replace(/^~(?=\/|$)/, homedir()) : fallbackCwd;
  const cwd = resolve(fallbackCwd, expanded);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return { ok: false, error: `Directory does not exist: ${cwd}` };
  }
  return { ok: true, cwd };
}

export const AutomationsTool: ToolDefinition<typeof inputSchema> = {
  name: "Automations",
  description: "List, inspect, create, update, pause/enable, run, or delete persistent scheduled Chorux automations (hourly, daily, weekdays, weekly, or 5-field cron with optional precheck command).",
  schema: inputSchema,
  risk: "reversible-write",
  riskFor(input) {
    const data = input as { action?: string; precheck?: string | null } | null;
    if (data?.action === "list" || data?.action === "get") return "read-only";
    if (data?.action === "delete" || data?.action === "run") return "destructive-exec";
    if (typeof data?.precheck === "string" && data.precheck.trim()) return "destructive-exec";
    return "reversible-write";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    if (input.action === "list") {
      const rows = ctx.storage.listAutomations().map((row) => {
        const owner = ctx.automationOwner?.(row.id);
        const promptPreview = row.prompt.length > 160 ? row.prompt.slice(0, 160) + "…" : row.prompt;
        return {
          id: row.id,
          name: row.name,
          cwd: row.cwd,
          promptPreview,
          scheduleKind: row.scheduleKind,
          scheduleTime: row.scheduleTime,
          cron: row.cron,
          enabled: row.enabled,
          precheck: row.precheck,
          reuseSession: row.reuseSession,
          model: row.model,
          effort: row.effort,
          pinnedSessionId: row.pinnedSessionId,
          lastRunAt: row.lastRunAt,
          lastOutcome: row.lastOutcome,
          ...owner,
        };
      });
      if (!rows.length) return { content: "No automations configured yet." };
      return { content: JSON.stringify(rows), metadata: { count: rows.length } };
    }

    if (input.action === "get") {
      const row = ctx.storage.getAutomation(input.id);
      if (!row) return { content: `Automation not found: ${input.id}`, isError: true };
      return { content: JSON.stringify(sanitizeAutomation(row), null, 2), metadata: { automation: sanitizeAutomation(row) } };
    }

    if (input.action === "delete") {
      const row = ctx.storage.getAutomation(input.id);
      if (!row) return { content: `Automation not found: ${input.id}`, isError: true };
      ctx.storage.deleteAutomation(input.id);
      return { content: `Deleted automation "${row.name}" (${row.id}).` };
    }

    if (input.action === "run") {
      const row = ctx.storage.getAutomation(input.id);
      if (!row) return { content: `Automation not found: ${input.id}`, isError: true };
      if (!ctx.runAutomation) {
        return { content: "Running automations immediately is unavailable in this runtime; wait for the scheduler or use Settings → Automations.", isError: true };
      }
      const res = await ctx.runAutomation(row.id);
      return {
        content: res.ok
          ? `Ran automation "${row.name}" (${row.id}) successfully.`
          : `Automation "${row.name}" (${row.id}) did not complete: ${res.error ?? "failed"}`,
        isError: !res.ok,
      };
    }

    const existing = input.action === "update" ? ctx.storage.getAutomation(input.id) : null;
    if (input.action === "update" && !existing) {
      return { content: `Automation not found: ${input.id}`, isError: true };
    }

    if (input.action === "create" && !input.mission && !input.schedule_kind) {
      return { content: "Choose a schedule or a mission type.", isError: true };
    }
    const schedule = validateAutomationSchedule(
      input.action === "create" ? input.schedule_kind ?? "hourly" : (input.schedule_kind ?? existing!.scheduleKind),
      input.action === "create" ? input.schedule_time : (input.schedule_time ?? existing!.scheduleTime),
      input.action === "create" ? input.cron : (input.cron !== undefined ? input.cron : existing!.cron),
    );
    if (!schedule.ok) return { content: schedule.error, isError: true };

    const cwdCheck = resolveWorkspaceDir(
      input.action === "create" ? input.cwd : (input.cwd ?? existing!.cwd),
      ctx.cwd,
    );
    if (!cwdCheck.ok) return { content: cwdCheck.error, isError: true };

    if (
      ctx.permissions.mode !== "yolo"
      && !ctx.permissions.isPathTrusted(cwdCheck.cwd, ctx.cwd, ctx.trustedPaths, ctx.tmpDir)
    ) {
      const ok = await ctx.requestApproval?.("Automation outside workspace", cwdCheck.cwd);
      if (!ok) return { content: "Denied automation targeting a directory outside the workspace.", isError: true };
    }

    const mission = input.action === "create" ? input.mission : undefined;
    if (mission && (!ctx.onAutomationCreated || !ctx.storage.getSession(ctx.sessionId)?.meta?.botId || input.precheck)) {
      return { content: "Missions require a bot chat and cannot use a shell precheck.", isError: true };
    }
    const saved = ctx.storage.saveAutomation({
      id: existing?.id,
      name: (input.name ?? existing!.name).slice(0, 80),
      cwd: cwdCheck.cwd,
      prompt: input.prompt ?? existing!.prompt,
      scheduleKind: schedule.scheduleKind,
      scheduleTime: schedule.scheduleTime,
      cron: schedule.cron,
      enabled: input.enabled ?? existing?.enabled ?? true,
      precheck: input.precheck !== undefined ? (input.precheck?.trim() || null) : (existing?.precheck ?? null),
      reuseSession: input.reuse_session ?? existing?.reuseSession ?? true,
      model: input.model !== undefined ? (input.model?.trim() || null) : (existing?.model ?? null),
      providerId: existing?.providerId ?? null,
      effort: input.effort !== undefined ? input.effort : (existing?.effort ?? null),
      webhookSecret: existing?.webhookSecret ?? null,
    });

    const linked = input.action === "create"
      ? ctx.onAutomationCreated?.(saved, input.bot, mission, input.telegram)
      : ctx.automationOwner?.(saved.id);
    if (mission && !linked) {
      ctx.storage.deleteAutomation(saved.id);
      return { content: "Mission already active or owner unavailable. List existing work before retrying.", isError: true };
    }
    const summary = {
      ...(mission ? { mission, firstRun: "next scheduler sweep" } : {}),
      ...sanitizeAutomation(saved),
      ...(linked ? { botId: linked.botId, botName: linked.botName } : {}),
    };
    return {
      content: `${existing ? "Updated" : "Created"} automation "${saved.name}" (${saved.id})${linked ? ` for bot "${linked.botName}"` : ""}:\n${JSON.stringify(summary, null, 2)}`,
      metadata: { automation: summary },
    };
  },
};
