export const REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ChatGptReasoning = typeof REASONING_LEVELS[number];

export interface ChatGptModel {
  id: string;
  label: string;
  reasoning: ChatGptReasoning[];
}

export function isReasoningLevel(value: unknown): value is ChatGptReasoning {
  return REASONING_LEVELS.some((level) => level === value);
}

// The account catalog decides which models can be selected. Published OpenAI
// capabilities cover known models whose account catalog omits reasoning fields.
export function documentedLevels(model: string): ChatGptReasoning[] {
  const frontier: ChatGptReasoning[] = ["low", "medium", "high", "xhigh", "max"];
  if (/^gpt-6(?:\.2-(?:astra|sol)|\.1-sol|-astra)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return frontier;
  if (/^gpt-6(?:\.1-terra|-luna|-sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["none", ...frontier];
  if (/^gpt-5\.6(?:-(?:sol|terra|luna))?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["none", ...frontier];
  if (/^gpt-5\.1(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["none", "low", "medium", "high"];
  if (/^gpt-5\.5-pro(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["medium", "high", "xhigh"];
  if (/^gpt-5\.3-codex(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["low", "medium", "high", "xhigh"];
  if (/^gpt-5\.(?:2|4(?:-mini|-nano)?|5)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return ["none", "low", "medium", "high", "xhigh"];
  return [];
}

export function parseChatGptModels(body: unknown): ChatGptModel[] {
  const entries = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) throw new Error("ChatGPT returned an unexpected model catalog.");
  const models = new Map<string, ChatGptModel>();
  for (const raw of entries) {
    if (!raw || raw.visibility !== "list" || typeof raw.slug !== "string" || !raw.slug.trim()
        || typeof raw.display_name !== "string" || !raw.display_name.trim()) continue;
    const levels = raw.supported_reasoning_efforts ?? raw.supportedReasoningEfforts ?? raw.reasoning_efforts;
    const reasoning = Array.isArray(levels)
      ? levels.map((entry) => typeof entry === "object" && entry ? entry.reasoning_effort ?? entry.reasoningEffort ?? entry.effort : entry)
        .filter(isReasoningLevel)
      : documentedLevels(raw.slug);
    if (!models.has(raw.slug)) models.set(raw.slug, {
      id: raw.slug, label: raw.display_name, reasoning: REASONING_LEVELS.filter((level) => reasoning.includes(level)),
    });
  }
  return [...models.values()];
}
