import { z } from "zod";
import { id, type TaskStatus } from "@chorux/core";
import type { ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Task (isolated subagent)                                            */
/* ------------------------------------------------------------------ */

const TaskInput = z.object({
  description: z.string().max(200).describe("Short 3-5 word label"),
  prompt: z.string().describe("Full, self-contained task for the subagent. It has a fresh context window: include paths, constraints and acceptance criteria."),
  subagent_type: z.string().optional().default("general").describe("Explore, Plan, Verifier, general, or a custom agent from .chorux/agents/*.md"),
  model: z.string().optional().describe("Override the model for this worker"),
  effort: z.enum(["standard", "high", "xhigh"]).optional().describe("Reasoning effort override for this worker (use standard for scoped edits/tests)."),
  write_scope: z.array(z.string()).optional().describe("Globs this worker may modify. Omit for read-only exploration."),
  focus_files: z.array(z.string()).max(20).optional().describe("Exact repo-relative files the worker should start from so it avoids scanning unrelated folders."),
  focus_symbols: z.array(z.string()).max(20).optional().describe("Key function/class/type names the harness should pre-locate for the worker."),
  isolation: z.enum(["shared", "worktree"]).optional().default("shared"),
});

export const TaskTool: ToolDefinition<typeof TaskInput> = {
  name: "Task",
  description: `Launch an isolated subagent with its own clean context window and restricted toolset. Returns only a compressed report, keeping the parent context small. Use Explore for read-only repo reconnaissance, Plan for architecture, Verifier for adversarial review, general for implementation. Pass focus_files/focus_symbols (and write_scope for writers) so the harness attaches a zero-token pre-indexed context brief and fast workers skip blind repo scanning. Multiple Task calls can run in parallel when they do not write to the same files.`,
  schema: TaskInput,
  risk: "destructive-exec",
  concurrency: "parallel",
  core: true,
  async execute(input, ctx) {
    if (!ctx.spawnAgent) {
      return { content: "Task tool is unavailable: no agent runtime is attached to this session.", isError: true };
    }
    const started = Date.now();
    const result = await ctx.spawnAgent({
      role: input.subagent_type ?? "general",
      prompt: input.prompt,
      label: input.description,
      model: input.model,
      effort: input.effort,
      writeScope: input.write_scope,
      focusFiles: input.focus_files,
      focusSymbols: input.focus_symbols,
      isolation: input.isolation,
      tools: input.write_scope?.length ? undefined : ["Read", "Glob", "Grep", "RepoMap", "FindSymbol", "WebSearch", "WebFetch", "TaskOutput"],
    });
    const took = ((Date.now() - started) / 1000).toFixed(1);
    return {
      content: `${result.ok ? "✓" : "✗"} [${input.subagent_type}] ${input.description} (${took}s)\n${result.summary}${result.filesTouched.length ? `\n\nFiles touched:\n${result.filesTouched.map((f) => `- ${f}`).join("\n")}` : ""}${result.error ? `\n\nError: ${result.error}` : ""}`,
      isError: !result.ok,
      metadata: { tokensIn: result.tokensIn, tokensOut: result.tokensOut, filesTouched: result.filesTouched },
    };
  },
};

/* ------------------------------------------------------------------ */
/* Task tracker                                                        */
/* ------------------------------------------------------------------ */

const TaskCreateInput = z.object({
  title: z.string(),
  description: z.string().optional().default(""),
  dependencies: z.array(z.string()).optional().default([]),
  assigned_agent: z.string().optional(),
});

export const TaskCreateTool: ToolDefinition<typeof TaskCreateInput> = {
  name: "TaskCreate",
  description: "Create a structured task in the session task tracker (title, description, dependencies, assigned agent).",
  schema: TaskCreateInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    for (const dep of input.dependencies) {
      if (!ctx.storage.getTask(dep)) return { content: `Dependency ${dep} does not exist.`, isError: true };
    }
    const t = ctx.storage.createTask({
      id: id("task"), sessionId: ctx.sessionId, title: input.title, description: input.description ?? "",
      status: "pending", dependencies: input.dependencies ?? [], assignedAgent: input.assigned_agent, notes: "", files: [],
    });
    return { content: `Created task ${t.id}: ${t.title}${t.dependencies.length ? ` (blocked by ${t.dependencies.join(", ")})` : ""}`, metadata: { task: t } };
  },
};

const TaskGetInput = z.object({ task_id: z.string() });

export const TaskGetTool: ToolDefinition<typeof TaskGetInput> = {
  name: "TaskGet",
  description: "Get full details, dependencies and notes for one task id.",
  schema: TaskGetInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const t = ctx.storage.getTask(input.task_id);
    if (!t) return { content: `No task ${input.task_id}`, isError: true };
    return { content: JSON.stringify(t, null, 2), metadata: { task: t } };
  },
};

const TaskListInput = z.object({
  status: z.enum(["pending", "in_progress", "blocked", "completed", "failed", "stopped"]).optional(),
});

export const TaskListTool: ToolDefinition<typeof TaskListInput> = {
  name: "TaskList",
  description: "List all tasks for this session with statuses and dependencies.",
  schema: TaskListInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    let tasks = ctx.storage.listTasks(ctx.sessionId);
    if (input.status) tasks = tasks.filter((t) => t.status === input.status);
    if (!tasks.length) return { content: "No tasks yet." };
    return {
      content: tasks.map((t) => `${statusIcon(t.status)} ${t.id} · ${t.title}${t.dependencies.length ? ` (deps: ${t.dependencies.join(", ")})` : ""}${t.assignedAgent ? ` → ${t.assignedAgent}` : ""}`).join("\n"),
      metadata: { count: tasks.length },
    };
  },
};

const TaskUpdateInput = z.object({
  task_id: z.string(),
  status: z.enum(["pending", "in_progress", "blocked", "completed", "failed", "stopped"]).optional(),
  notes: z.string().optional(),
  add_files: z.array(z.string()).optional(),
  assigned_agent: z.string().optional(),
});

export const TaskUpdateTool: ToolDefinition<typeof TaskUpdateInput> = {
  name: "TaskUpdate",
  description: "Update a task's status, progress notes, attached files, or assigned agent.",
  schema: TaskUpdateInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const t = ctx.storage.getTask(input.task_id);
    if (!t) return { content: `No task ${input.task_id}`, isError: true };
    const updated = ctx.storage.updateTask(input.task_id, {
      status: (input.status ?? t.status) as TaskStatus,
      notes: input.notes ?? t.notes,
      files: [...new Set([...t.files, ...(input.add_files ?? [])])],
      assignedAgent: input.assigned_agent ?? t.assignedAgent,
    });
    return { content: `Updated ${input.task_id}: ${updated?.status}`, metadata: { task: updated } };
  },
};

const TaskStopInput = z.object({ task_id: z.string(), reason: z.string().optional() });

export const TaskStopTool: ToolDefinition<typeof TaskStopInput> = {
  name: "TaskStop",
  description: "Force-stop a stuck background task or worker and mark it stopped.",
  schema: TaskStopInput,
  risk: "destructive-exec",
  concurrency: "serial",
  async execute(input, ctx) {
    const killed = ctx.background.stop(input.task_id);
    const t = ctx.storage.getTask(input.task_id);
    if (t) ctx.storage.updateTask(t.id, { status: "stopped", notes: `${t.notes}\nStopped: ${input.reason ?? "user request"}`.trim() });
    return { content: killed ? `Stopped background process ${input.task_id}.` : `No running process ${input.task_id}${t ? `; task marked stopped.` : "."}` };
  },
};

function statusIcon(s: TaskStatus): string {
  return ({ pending: "○", in_progress: "◐", blocked: "⊘", completed: "●", failed: "✗", stopped: "■" } as const)[s];
}
