import { z } from "zod";
import { id, now } from "@chorux/core";
import type { ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Agent teams + mailbox                                               */
/* ------------------------------------------------------------------ */

export interface TeamMember {
  agentId: string;
  role: string;
  prompt?: string;
}

export interface Team {
  id: string;
  sessionId: string;
  name: string;
  members: TeamMember[];
  createdAt: number;
}

export interface MailboxMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  createdAt: number;
  read: boolean;
}

export class MailboxHub {
  private boxes = new Map<string, MailboxMessage[]>();

  ensure(agentId: string): void {
    if (!this.boxes.has(agentId)) this.boxes.set(agentId, []);
  }

  send(from: string, to: string, text: string): MailboxMessage {
    this.ensure(to);
    const msg: MailboxMessage = { id: id("msg"), from, to, text, createdAt: now(), read: false };
    this.boxes.get(to)!.push(msg);
    return msg;
  }

  drain(agentId: string): MailboxMessage[] {
    const box = this.boxes.get(agentId) ?? [];
    this.boxes.set(agentId, []);
    return box.map((m) => ({ ...m, read: true }));
  }

  peek(agentId: string): MailboxMessage[] {
    return [...(this.boxes.get(agentId) ?? [])];
  }

  clear(agentId: string): void { this.boxes.delete(agentId); }
}

export const mailboxHub = new MailboxHub();

export class TeamRegistry {
  private teams = new Map<string, Team>();

  create(sessionId: string, name: string, members: Array<{ role: string; prompt?: string }>): Team {
    const team: Team = {
      id: id("team"), sessionId, name,
      members: members.map((m) => ({ agentId: id("agent"), role: m.role, prompt: m.prompt })),
      createdAt: now(),
    };
    for (const m of team.members) mailboxHub.ensure(m.agentId);
    this.teams.set(team.id, team);
    return team;
  }

  get(teamId: string): Team | undefined { return this.teams.get(teamId); }

  delete(teamId: string): boolean {
    const t = this.teams.get(teamId);
    if (!t) return false;
    for (const m of t.members) mailboxHub.clear(m.agentId);
    this.teams.delete(teamId);
    return true;
  }

  list(sessionId?: string): Team[] {
    const all = [...this.teams.values()];
    return sessionId ? all.filter((t) => t.sessionId === sessionId) : all;
  }
}

export const teamRegistry = new TeamRegistry();

/* ------------------------------------------------------------------ */
/* TeamCreate / TeamDelete / SendMessage                               */
/* ------------------------------------------------------------------ */

const TeamCreateInput = z.object({
  name: z.string().describe("Team name, e.g. frontend-backend"),
  members: z.array(z.object({
    role: z.string().describe("Worker role, e.g. frontend, backend, verifier"),
    prompt: z.string().optional().describe("Optional standing instructions"),
  })).min(1).max(64),
});

export const TeamCreateTool: ToolDefinition<typeof TeamCreateInput> = {
  name: "TeamCreate",
  description: "Create an agent team with a shared mailbox. Members can message each other to agree on API contracts without routing everything through the main conversation.",
  schema: TeamCreateInput,
  risk: "reversible-write",
  concurrency: "serial",
  async execute(input, ctx) {
    const team = teamRegistry.create(ctx.sessionId, input.name, input.members);
    return {
      content: `Team "${team.name}" created (${team.id}) with ${team.members.length} members:\n${team.members.map((m) => `- ${m.agentId} · ${m.role}`).join("\n")}\nUse SendMessage with to="broadcast" or a team id to coordinate.`,
      metadata: { team },
    };
  },
};

const TeamDeleteInput = z.object({ team_id: z.string() });

export const TeamDeleteTool: ToolDefinition<typeof TeamDeleteInput> = {
  name: "TeamDelete",
  description: "Shut down a team, clear member mailboxes, and release its worktrees.",
  schema: TeamDeleteInput,
  risk: "destructive-exec",
  concurrency: "serial",
  async execute(input) {
    const ok = teamRegistry.delete(input.team_id);
    return { content: ok ? `Team ${input.team_id} deleted.` : `No team ${input.team_id}.`, isError: !ok };
  },
};

const SendMessageInput = z.object({
  to: z.string().describe("Agent id, team id, or 'broadcast'"),
  message: z.string(),
  from: z.string().optional().default("lead"),
});

export const SendMessageTool: ToolDefinition<typeof SendMessageInput> = {
  name: "SendMessage",
  description: "Send a direct message to another agent through the mailbox, or broadcast to a whole team.",
  schema: SendMessageInput,
  risk: "reversible-write",
  concurrency: "parallel",
  async execute(input, ctx) {
    const team = teamRegistry.get(input.to);
    if (team) {
      for (const m of team.members) mailboxHub.send(input.from ?? "lead", m.agentId, input.message);
      return { content: `Broadcast to team ${team.name}: ${team.members.length} recipients.` };
    }
    if (input.to === "broadcast") {
      const teams = teamRegistry.list(ctx.sessionId);
      let n = 0;
      for (const t of teams) for (const m of t.members) { mailboxHub.send(input.from ?? "lead", m.agentId, input.message); n++; }
      return { content: `Broadcast to ${n} agents across ${teams.length} team(s).` };
    }
    mailboxHub.send(input.from ?? "lead", input.to, input.message);
    return { content: `Message delivered to ${input.to} (${mailboxHub.peek(input.to).length} pending).` };
  },
};

/* ------------------------------------------------------------------ */
/* AskUserQuestion                                                     */
/* ------------------------------------------------------------------ */

const AskInput = z.object({
  question: z.string(),
  header: z.string().max(30).optional(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).min(2).max(6),
  multiple: z.boolean().optional().default(false),
});

export const AskUserQuestionTool: ToolDefinition<typeof AskInput> = {
  name: "AskUserQuestion",
  description: "Render a native interactive question card in the desktop UI (radio/checkbox options plus free-form answer) instead of asking vague questions in prose. Use it only when a decision genuinely blocks progress.",
  schema: AskInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    if (!ctx.askUser) {
      return {
        content: `Question for the user: ${input.question}\n\nOptions:\n${input.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n")}\n\n(Interactive UI is not attached; wait for the user's next message.)`,
      };
    }
    const answers = await ctx.askUser({ question: input.question, header: input.header, options: input.options, multiple: input.multiple });
    return { content: `User answered: ${answers.length ? answers.join(", ") : "(no selection)"}`, metadata: { answers } };
  },
};

/* ------------------------------------------------------------------ */
/* Advisor — ask a stronger model for help mid-task                    */
/* ------------------------------------------------------------------ */

const AdvisorInput = z.object({
  question: z.string().trim().min(1).max(4000).describe("The concrete question or problem to consult on"),
  context: z.array(z.string().max(4000)).max(8).optional()
    .describe("Optional snippets or file contents the advisor needs (max 8, keep them short)"),
});

export const AdvisorTool: ToolDefinition<typeof AdvisorInput> = {
  name: "Advisor",
  description: "Consult a stronger advisor model without blocking the main task. Send a focused question and short snippets; the answer arrives in the transcript while you keep working.",
  schema: AdvisorInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    if (!ctx.askAdvisor) {
      return { content: "Advisor is not attached to this run. Ask the user to configure /route advisor, or continue with your own judgment." };
    }
    if (ctx.advisorPending?.()) return { content: "An advisor request is already in flight for this chat." };
    void ctx.askAdvisor({ question: input.question, context: input.context }).catch(() => undefined);
    return { content: "Advisor request started. Keep working while its answer is prepared." };
  },
};

export const SHIP_WORKFLOW = [
  "Check the actual local changes against the requested outcome. Ask for a read-only verifier with a compact diff summary if the change is substantial.",
  "Fix only confirmed blockers in scope. Run the smallest relevant existing checks and record the observed result.",
  "If evidence is missing or checks fail, report what remains. Publish, approve or merge only when explicitly requested and permitted.",
].join(" ");

export const VERIFY_WORKFLOW = [
  "Identify exactly what the user wants verified and inspect the affected entry points or diff.",
  "Find the project's existing check command or reproduce the requested behavior in its normal environment. Choose the smallest check that could falsify the claim. For a visual requirement on a local page, use Browser smoke with a selector that demonstrates the expected state.",
  "Report the observed command or interaction, what passed or failed, and any condition you could not verify. Preserve failures as evidence. Do not change source files to make a check pass.",
].join(" ");

export const DIAGNOSE_WORKFLOW = [
  "Reproduce the reported behavior or locate concrete evidence in local logs before proposing a fix.",
  "Trace the actual entry point, state transition and failing boundary. Compare at least two plausible causes if the evidence is ambiguous. Run one discriminating check before retrying a familiar command.",
  "Report the most likely cause, evidence for it and the smallest useful next step. Mark hypotheses explicitly. Ask the user only when a missing input genuinely blocks further investigation. Keep source unchanged during diagnosis.",
].join(" ");

const WorkflowInput = z.object({
  name: z.enum(["review", "ship", "loop", "verify", "diagnose"]),
  task: z.string().max(4000).optional().describe("Review focus, or the repeated task explicitly requested by the user for loop"),
  interval_seconds: z.number().int().min(15).max(86_400).optional(),
  runs: z.number().int().min(0).max(1_000).optional().describe("Number of iterations (1..1000), or 0 for continuous 24/7 loop until /loop stop"),
});

export const WorkflowTool: ToolDefinition<typeof WorkflowInput> = {
  name: "Workflow",
  description: "Load targeted verify, diagnose or ship instructions, request one independent review of substantial local changes, or start a bounded periodic loop when the user explicitly asks for repeated work.",
  schema: WorkflowInput,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    if (input.name === "verify") return { content: VERIFY_WORKFLOW };
    if (input.name === "diagnose") return { content: DIAGNOSE_WORKFLOW };
    if (input.name === "ship") return { content: SHIP_WORKFLOW + " For an independent review, use Workflow with name review." };
    if (input.name === "review") {
      if (!ctx.reviewChanges) return { content: "Independent review is unavailable in this run.", isError: true };
      return ctx.reviewChanges(input.task?.trim() ?? "");
    }
    if (!ctx.scheduleLoop || !input.task?.trim()) {
      return { content: "Periodic work needs a task and an attached chat session.", isError: true };
    }
    return ctx.scheduleLoop(input.task.trim(), (input.interval_seconds ?? 300) * 1000, input.runs ?? 3);
  },
};
