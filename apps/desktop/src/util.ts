import type { Effort } from "./types";
import { isBotOrGroupSession } from "@chorux/core/session-kind";

export const EFFORT_INFO: Record<Effort, { label: string; short: string; description: string }> = {
  auto: { label: "Auto", short: "Auto", description: "Harness picks the thinking budget from the request." },
  standard: { label: "Standard", short: "Std", description: "Fast edits and answers (~6K thinking)." },
  high: { label: "High · ultrathink", short: "High", description: "Deep edge-case analysis (~24K thinking)." },
  xhigh: { label: "xHigh · max reasoning", short: "xHigh", description: "Maximum reasoning budget (~64K thinking)." },
  ultracode: { label: "Ultracode · swarm", short: "Ultra", description: "xHigh reasoning plus a parallel worker fleet." },
};

export const RISK_LABEL: Record<string, string> = {
  "read-only": "read",
  "reversible-write": "write",
  "destructive-exec": "exec",
};

export function toolRisk(name: string): "read-only" | "reversible-write" | "destructive-exec" {
  if (["Write", "Edit", "NotebookEdit", "TaskCreate", "TaskUpdate", "TeamCreate", "SendMessage", "Skill"].includes(name)) return "reversible-write";
  if (["Bash", "Task", "TaskStop", "TeamDelete"].includes(name)) return "destructive-exec";
  return "read-only";
}

export function fmtTokens(n: number): string {
  if (!n) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** Format an estimated USD spend or plan/offline cost status for live usage UI. */
export function fmtCostUsd(costUsd?: number, pricing?: "estimated" | "subscription" | "offline" | "unavailable"): string {
  if (pricing === "subscription") return "Plan quota";
  if (pricing === "offline") return "$0.00 (local)";
  if (costUsd !== undefined && costUsd > 0) {
    if (costUsd >= 1) return `$${costUsd.toFixed(2)}`;
    if (costUsd >= 0.01) return `$${costUsd.toFixed(3)}`;
    return `$${costUsd.toFixed(4)}`;
  }
  if (pricing === "unavailable") return "Price n/a";
  return "$0.00";
}

export function fmtDuration(ms?: number): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

/** Human countdown for plan windows: "2h 48m", "7d", "<1m". */
export function fmtCountdown(ms?: number | null): string {
  if (!ms || ms <= 0) return "";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

export function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function baseName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function stringifyInput(input: unknown, max = 4000): string {
  try {
    const text = typeof input === "string" ? input : JSON.stringify(input, null, 2);
    return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} chars)` : text;
  } catch {
    return String(input);
  }
}

/** [done, while running] — the live form makes an in-flight step readable. */
const TOOL_VERBS: Record<string, [string, string]> = {
  Read: ["Read", "Reading"],
  Write: ["Wrote", "Writing"],
  Edit: ["Edited", "Editing"],
  NotebookEdit: ["Edited notebook", "Editing notebook"],
  Bash: ["Ran", "Running"],
  Grep: ["Searched", "Searching"],
  Glob: ["Listed", "Listing"],
  Task: ["Delegated", "Delegating"],
  TaskOutput: ["Read output", "Reading output"],
  TaskCreate: ["Created task", "Creating task"],
  TaskGet: ["Read task", "Reading task"],
  TaskList: ["Listed tasks", "Listing tasks"],
  TaskUpdate: ["Updated task", "Updating task"],
  TaskStop: ["Stopped task", "Stopping task"],
  TeamCreate: ["Created team", "Creating team"],
  TeamDelete: ["Deleted team", "Deleting team"],
  SendMessage: ["Messaged", "Messaging"],
  AskUserQuestion: ["Asked you", "Asking you"],
  WebSearch: ["Searched the web", "Searching the web"],
  WebFetch: ["Fetched", "Fetching"],
  Skill: ["Loaded skill", "Loading skill"],
  ToolSearch: ["Loaded tools", "Loading tools"],
  InspectVideoFrames: ["Inspected video", "Inspecting video"],
  Browser: ["Used browser", "Browsing"],
  EnterPlanMode: ["Entered plan mode", "Entering plan mode"],
  ExitPlanMode: ["Proposed plan", "Proposing"],
  Wait: ["Waited (0 tok)", "Waiting (0 tok)"],
};

const BROWSER_ACTION_VERBS: Record<string, [string, string]> = {
  open: ["Opened", "Opening"],
  snapshot: ["Scanned page", "Scanning page"],
  inspect: ["Inspected page", "Inspecting page"],
  read: ["Read page", "Reading page"],
  tab_new: ["Opened tab", "Opening tab"],
  tab_list: ["Listed tabs", "Listing tabs"],
  tab_switch: ["Switched tab", "Switching tab"],
  tab_close: ["Closed tab", "Closing tab"],
  find: ["Located", "Locating"],
  click: ["Clicked", "Clicking"],
  fill: ["Filled", "Filling"],
  type: ["Typed into", "Typing into"],
  check: ["Checked", "Checking"],
  uncheck: ["Unchecked", "Unchecking"],
  focus: ["Focused", "Focusing"],
  hover: ["Hovered", "Hovering"],
  select: ["Selected", "Selecting"],
  upload: ["Uploaded media", "Uploading media"],
  scroll: ["Scrolled", "Scrolling"],
  press_key: ["Pressed key", "Pressing key"],
  wait_for: ["Waited on page", "Waiting on page"],
  eval: ["Ran page script", "Running page script"],
  request_user: ["Requested sign-in", "Waiting for sign-in"],
  screenshot: ["Captured tab", "Capturing tab"],
  close: ["Closed browser", "Closing browser"],
};

export function browserActionVerb(input: unknown, live = false): string {
  const act = typeof (input as { action?: unknown } | undefined)?.action === "string"
    ? (input as { action: string }).action
    : "";
  const pair = BROWSER_ACTION_VERBS[act];
  if (!pair) return live ? "Browsing" : "Used browser";
  return live ? pair[1] : pair[0];
}

export function toolVerb(name: string, live = false, input?: unknown): string {
  if (name === "Browser" && input) return browserActionVerb(input, live);
  const pair = TOOL_VERBS[name];
  if (!pair) return name;
  return live ? pair[1] : pair[0];
}

export function toolSubject(name: string, input: unknown): string {
  const i = input as Record<string, unknown> | undefined;
  if (!i) return "";
  if (name === "Browser") {
    if (typeof i.url === "string") return i.url;
    if (typeof i.tab === "string") return i.tab;
    if (typeof i.label === "string") return i.label;
    if (typeof i.ref === "string") return i.ref;
    if (typeof i.selector === "string") return i.selector;
    if (typeof i.value === "string") return i.value;
    if (typeof i.reason === "string") return i.reason;
    if (typeof i.key === "string") return i.key;
    if (typeof i.direction === "string") return i.direction;
    if (typeof i.text === "string") return i.text.slice(0, 60);
  }
  if (typeof i.file_path === "string") return i.file_path;
  if (typeof i.notebook_path === "string") return i.notebook_path;
  if (typeof i.command === "string") return i.command.length > 120 ? i.command.slice(0, 120) + "…" : i.command;
  if (typeof i.pattern === "string") return i.pattern;
  if (typeof i.query === "string") return i.query;
  if (typeof i.url === "string") return i.url;
  if (typeof i.path === "string") return i.path;
  if (typeof i.description === "string") return i.description;
  if (typeof i.reason === "string") return i.reason;
  if (typeof i.question === "string") return i.question.slice(0, 120);
  return "";
}

export function estimateTokensClient(text: string): number {
  return Math.ceil(text.length / 4);
}

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

export function classNames(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}


export function isBotSession(session: { meta: Record<string, unknown> }) {
  return isBotOrGroupSession(session);
}

/** Return true when the user or app settings request reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.querySelector(".app.ui-reduced-motion")) return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

/** Return `"auto"` when reduced motion is active, otherwise `"smooth"`. */
export function smoothScrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}

/** Smoothly expand composer textareas up to CSS max-height when prompts grow multiline. */
export function fitTextareaHeight(textarea: HTMLTextAreaElement | null): void {
  if (!textarea) return;
  const scrollTop = textarea.scrollTop;
  const followCaret = document.activeElement === textarea && textarea.selectionEnd === textarea.value.length;
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
  textarea.scrollTop = followCaret ? textarea.scrollHeight : scrollTop;
}
