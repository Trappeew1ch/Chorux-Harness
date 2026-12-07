import { EFFORT_BUDGETS, type Effort } from "@chorux/core";
import type { LlmMessage, LlmProvider } from "@chorux/llm";

/** One-shot, non-streaming text completion through any provider adapter. */
export async function completeText(
  provider: LlmProvider,
  messages: LlmMessage[],
  opts: { effort?: Exclude<Effort, "auto">; maxTokens?: number; signal?: AbortSignal; systemStatic?: string } = {},
): Promise<string> {
  const thinkingBudget = opts.effort && opts.effort !== "standard" ? EFFORT_BUDGETS[opts.effort] : 0;
  const stream = provider.stream({
    systemStatic: opts.systemStatic ?? "You are a concise senior engineering advisor. Answer directly; no filler.",
    systemDynamic: "",
    messages,
    tools: [],
    effort: opts.effort ?? "high",
    thinkingBudget,
    maxTokens: (opts.maxTokens ?? 2048) + (provider.id === "anthropic" ? thinkingBudget : 0),
    signal: opts.signal ?? AbortSignal.timeout(120_000),
  });
  let out = "";
  for await (const ev of stream) {
    if (ev.type === "text_delta") out += ev.text;
    if (ev.type === "usage" && ev.contextTokens) { void ev.contextTokens; }
  }
  return out.trim();
}
