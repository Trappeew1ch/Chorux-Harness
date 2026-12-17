import type { ChatMessage, ContextBreakdown } from "@chorux/core";
import { contextTextTokens, collectProjectInstructions } from "@chorux/engine";
import type { Storage } from "@chorux/storage";

interface CompactBoundarySnapshot {
  messages: ChatMessage[];
  at: number;
  through?: string;
}

export function computeContextBreakdown(opts: {
  storage: Storage;
  sessionId: string;
  cwd: string;
  model: string;
  contextTokens: number;
  contextWindow: number;
  autoCompactAt: number;
  compacted: boolean;
  cachedTokens: number;
  tokensIn: number;
  staticPromptChars: number;
  toolSchemaCount: number;
  mcpToolCount: number;
  activeToolTokens?: number;
}): ContextBreakdown {
  const boundary = opts.storage.getKV<CompactBoundarySnapshot | null>(`compact:${opts.sessionId}`, null);
  let messages: ChatMessage[];
  if (boundary) {
    const tail = boundary.through
      ? opts.storage.listMessagesAfter(opts.sessionId, boundary.through)
      : opts.storage.listMessagesSince(opts.sessionId, boundary.at);
    const active = tail ? [...boundary.messages, ...tail] : opts.storage.listMessages(opts.sessionId);
    messages = active.filter((m) => !m.meta?.hidden || m.meta?.kind === "compaction");
  } else {
    messages = opts.storage.listMessages(opts.sessionId).filter((m) => !m.meta?.hidden);
  }
  const instructions = collectProjectInstructions(opts.cwd);
  const memoryChars = instructions.reduce((sum, item) => sum + item.text.length, 0);

  const systemPrompt = contextTextTokens("x".repeat(Math.max(1000, opts.staticPromptChars)));
  const memoryAndRules = memoryChars > 0 ? contextTextTokens("x".repeat(memoryChars)) : 0;
  const toolsAndMcp = opts.activeToolTokens !== undefined
    ? opts.activeToolTokens + Math.round(opts.mcpToolCount * 45)
    : Math.round(opts.toolSchemaCount * 110 + opts.mcpToolCount * 45);

  let userMessages = 0;
  let assistantAndThinking = 0;
  let toolOutputs = 0;
  let attachments = 0;
  const toolOutputsList: ContextBreakdown["largestToolOutputs"] = [];

  for (const m of messages) {
    for (const part of m.parts) {
      if (part.type === "text") {
        const tok = contextTextTokens(part.text);
        if (m.role === "user") userMessages += tok;
        else assistantAndThinking += tok;
      } else if (part.type === "thinking") {
        assistantAndThinking += contextTextTokens(part.text);
      } else if (part.type === "tool_call") {
        assistantAndThinking += contextTextTokens(JSON.stringify(part.input ?? {}));
      } else if (part.type === "tool_result") {
        const tok = contextTextTokens(part.content);
        toolOutputs += tok;
        if (tok >= 150) {
          toolOutputsList.push({
            messageId: m.id,
            toolId: part.id,
            name: part.name,
            tokens: tok,
            preview: part.content.slice(0, 110).replace(/\s+/g, " ").trim(),
          });
        }
        if (part.attachments?.length) attachments += part.attachments.length * 400;
      } else if (part.type === "attachment") {
        attachments += part.attachment.kind === "image" ? 850 : 400;
      }
    }
  }

  toolOutputsList.sort((a, b) => b.tokens - a.tokens);
  const summed = systemPrompt + memoryAndRules + toolsAndMcp + userMessages + assistantAndThinking + toolOutputs + attachments;
  const tokens = Math.max(opts.contextTokens, summed);

  return {
    tokens,
    window: opts.contextWindow,
    percent: Math.min(100, Math.round((tokens / Math.max(1, opts.contextWindow)) * 100)),
    autoCompactAt: opts.autoCompactAt,
    model: opts.model,
    cachedTokens: opts.cachedTokens,
    cacheRate: opts.tokensIn > 0 ? Math.min(100, Math.round((opts.cachedTokens / opts.tokensIn) * 100)) : 0,
    compacted: opts.compacted,
    sections: {
      systemPrompt,
      memoryAndRules,
      toolsAndMcp,
      userMessages,
      assistantAndThinking,
      toolOutputs,
      attachments,
    },
    largestToolOutputs: toolOutputsList.slice(0, 6),
  };
}
