import type { Effort } from "@chorux/core";

export interface ParsedCommand {
  name: string;
  args: string;
  raw: string;
}

export interface CommandInfo {
  name: string;
  usage: string;
  description: string;
}

export const COMMANDS: CommandInfo[] = [
  { name: "recipe", usage: "/recipe [migration|release|review|qa] [focus]", description: "Run a versioned project workflow with an evidence gate" },
  { name: "verify", usage: "/verify [focus]", description: "Verify the change against the actual project or preview" },
  { name: "diagnose", usage: "/diagnose [problem]", description: "Trace a failure and report its cause without editing" },
  { name: "harness", usage: "/harness", description: "Show a local audit of recent work and checks" },
  { name: "review", usage: "/review [focus]", description: "Review the current local diff without editing" },
  { name: "ship", usage: "/ship [focus]", description: "Review local changes, fix blockers, and verify readiness" },
  { name: "loop", usage: "/loop [5m] [--runs 3|--forever] <task>", description: "Repeat a task continuously or N times in this chat while Chorux runs" },
  { name: "loop stop", usage: "/loop status|stop", description: "Inspect or stop the local loop" },
  { name: "goal", usage: "/goal <end state> [--verify \"cmd\"] [--turns 30] [--budget 5]", description: "Autonomous loop until an independent evaluator + verification pass" },
  { name: "goal pause", usage: "/goal pause|resume|stop", description: "Control the active goal without leaving the chat" },
  { name: "doctor", usage: "/doctor [model|browser|fal|supabase|cli-hub]", description: "Check the configured model, browser runtime, or integration from this chat" },
  { name: "connect", usage: "/connect [fal|supabase|cli-hub]", description: "Connect services and add optional tools from this chat" },
  { name: "skill", usage: "/skill <name> [arguments]", description: "Load an installed skill's instructions into this turn" },
  { name: "create-skill", usage: "/create-skill [name]", description: "Turn this session or a workflow into a reusable SKILL.md" },
  { name: "effort", usage: "/effort auto|standard|high|xhigh|ultracode", description: "Set the reasoning budget for this session" },
  { name: "compact", usage: "/compact", description: "Summarize older conversation and keep recent messages" },
  { name: "plan", usage: "/plan <task>", description: "Enter read-only plan mode, research, then propose a plan" },
  { name: "route", usage: "/route [set <slot> <model> | clear <slot>]", description: "Show or set per-role models: architect, worker, verifier, evaluator, advisor" },
  { name: "advisor", usage: "/advisor <question>", description: "Consult the advisor model without leaving the chat" },
  { name: "usage", usage: "/usage", description: "Token, cache and cost usage for this session" },
  { name: "context", usage: "/context [prune]", description: "Inspect token budget breakdown or prune old tool outputs" },
  { name: "btw", usage: "/btw <question>", description: "Quick side question without adding to chat history" },
  { name: "rewind", usage: "/rewind [code|chat|both]", description: "Rewind workspace files, chat history, or both to a checkpoint" },
  { name: "undo", usage: "/undo", description: "Rewind to the previous checkpoint immediately" },
  { name: "redo", usage: "/redo", description: "Restore forward to the pre-rewind snapshot" },
  { name: "simplify", usage: "/simplify [focus]", description: "Review changed code for reuse, clarity, and efficiency" },
  { name: "init", usage: "/init", description: "Analyze project stack and generate AGENT.md / MEMORY.md" },
  { name: "insights", usage: "/insights [days]", description: "Build interactive HTML analytics report of usage, cache, and tools" },
  { name: "batch", usage: "/batch <task>", description: "Parallelize large work across multi-worker swarm/subagents" },
  { name: "model", usage: "/model [name]", description: "Show or switch the active model" },
  { name: "mode", usage: "/mode [plan|ask|auto|yolo]", description: "Switch session permission mode" },
  { name: "chat", usage: "/chat", description: "Switch this session to Chat: talk, plan and research without edits" },
  { name: "build", usage: "/build", description: "Switch this session to Build: the full coding agent" },
  { name: "mcp", usage: "/mcp [status|reload|import]", description: "Inspect, reload, or import MCP servers" },
  { name: "hooks", usage: "/hooks [status|reload]", description: "Inspect configured lifecycle and workflow hooks" },
  { name: "lsp", usage: "/lsp", description: "Check connected Language Server Protocol status" },
  { name: "fork", usage: "/fork [title]", description: "Fork this conversation into a new branch" },
  { name: "export", usage: "/export", description: "Export clean Markdown transcript for this session" },
  { name: "memory", usage: "/memory [add <fact> | clear]", description: "Facts the agent keeps between sessions (MEMORY.md)" },
  { name: "help", usage: "/help", description: "Show commands and installed skills" },
];

export function parseCommand(text: string): ParsedCommand | null {
  const m = text.trim().match(/^\/([a-zA-Z][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[2] ?? "").trim(), raw: text.trim() };
}

export interface GoalArgs {
  action?: "pause" | "resume" | "stop";
  condition?: string;
  verifyCommand?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  error?: string;
}

export function parseGoalArgs(args: string): GoalArgs {
  const raw = args.trim();
  if (!raw) return { error: "Usage: /goal <measurable end state> [--verify \"npm test\"] [--turns 30] [--budget 5]" };
  if (/^(pause|resume|stop)$/i.test(raw)) return { action: raw.toLowerCase() as GoalArgs["action"] };

  let rest = raw;
  const take = (re: RegExp): string | undefined => {
    const m = rest.match(re);
    if (!m) return undefined;
    rest = rest.replace(m[0], " ").replace(/\s+/g, " ").trim();
    return m[1] ?? m[2] ?? m[3];
  };

  const verify = take(/(?:^|\s)--verify(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/i)
    ?? take(/(?:^|\s)verify(?::|=)\s*(?:"([^"]*)"|'([^']*)'|(\S+))/i);
  const turnsText = take(/(?:^|\s)--turns(?:=|\s+)(\d{1,4})/i)
    ?? take(/(?:^|\s)turns:\s*(\d{1,4})/i);
  const budgetText = take(/(?:^|\s)--budget(?:=|\s+)(\d+(?:\.\d+)?)/i)
    ?? take(/(?:^|\s)budget:\s*\$?(\d+(?:\.\d+)?)/i);

  const condition = rest.replace(/\s+/g, " ").trim();
  if (!condition) return { error: "Goal condition is empty. Describe the verifiable end state." };
  const maxTurns = turnsText ? Math.max(1, Math.min(500, Number(turnsText))) : 30;
  const maxBudgetUsd = budgetText ? Math.max(0, Number(budgetText)) : 5;
  return { condition, verifyCommand: verify || undefined, maxTurns, maxBudgetUsd };
}

export function helpText(skills: Array<{ name: string; description: string }>): string {
  const shown = skills.slice(0, 30);
  return [
    "## Commands",
    ...COMMANDS.map((c) => `- \`${c.usage}\` — ${c.description}`),
    "",
    "## Skills",
    shown.length
      ? shown.map((s) => `- \`/skill ${s.name}\` — ${s.description || "installed skill"}`).join("\n")
      : "No skills installed. Add `.chorux/skills/<name>/SKILL.md` or use your existing `.claude/skills`.",
    skills.length > shown.length ? `\n… ${skills.length - shown.length} more skills — type \`/skill \` and search.` : "",
    "",
    "Goal mode starts immediately from the chat and is evaluated turn by turn by a separate model plus your optional verification command.",
  ].filter(Boolean).join("\n");
}

export const EFFORT_COMMAND_VALUES: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];

export interface RouteArgs {
  action?: "show" | "set" | "clear";
  slot?: string;
  model?: string;
  error?: string;
}

const KNOWN_SLOTS = ["architect", "worker", "verifier", "evaluator", "advisor"];

export function parseRouteArgs(args: string): RouteArgs {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { action: "show" };
  if (parts[0] === "clear" && parts[1]) {
    return KNOWN_SLOTS.includes(parts[1]) ? { action: "clear", slot: parts[1] } : { error: `Unknown slot "${parts[1]}". Slots: ${KNOWN_SLOTS.join(", ")}.` };
  }
  // "set architect glm-5.1" or just "architect glm-5.1"
  let idx = 0;
  if (parts[0] === "set") idx = 1;
  const slot = parts[idx];
  const model = parts[idx + 1];
  if (!slot || !KNOWN_SLOTS.includes(slot)) return { error: `Unknown slot "${slot ?? ""}". Slots: ${KNOWN_SLOTS.join(", ")}.` };
  if (!model) return { error: `Usage: /route set ${slot} <model-id>[@providerId].` };
  return { action: "set", slot, model };
}

export type LoopRequest = { task: string; intervalMs: number; runs: number; forever?: boolean };

export function parseLoopArgs(args: string): LoopRequest | { action: "status" | "stop" } | { error: string } {
  const raw = args.trim();
  const action = raw.toLowerCase();
  if (action === "status" || action === "stop") return { action };
  const match = /^(?:(\d+)(s|m|h)\s+)?(?:--(?:(forever)|runs(?:=|\s+)(\d+))\s+)?([\s\S]+)$/i.exec(raw);
  if (!match || /^--/.test(match[5]) || /^\d+(?:s|m|h)$/i.test(match[5])) {
    return { error: "Usage: /loop [5m] [--runs 3 | --forever] <task>, /loop status, or /loop stop." };
  }
  const units = { s: 1000, m: 60_000, h: 3_600_000 };
  const unit = match[2]?.toLowerCase() as keyof typeof units | undefined;
  const intervalMs = unit ? Number(match[1]) * units[unit] : 300_000;
  const forever = Boolean(match[3]);
  const runs = forever ? 1 : (match[4] ? Number(match[4]) : 3);
  const task = match[5].trim();
  if (intervalMs < 15_000 || intervalMs > 86_400_000 || (!forever && (runs < 1 || runs > 1000))) {
    return { error: "Use an interval from 15s to 24h and 1 to 1000 runs (or --forever)." };
  }
  return { task, intervalMs, runs, ...(forever ? { forever: true } : {}) };
}
