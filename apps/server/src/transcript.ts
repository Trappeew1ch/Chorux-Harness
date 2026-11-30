import type { ChatMessage } from "@chorux/core";

export const CHAT_PAGE_SIZE = 30;
export const MIN_VISIBLE_MESSAGES = 6;
export const MAX_TRANSCRIPT_SCAN = 480;
export const MAX_TURN_ALIGN_BATCHES = 4;

export interface TranscriptSlice {
  messages: ChatMessage[];
  before?: string;
}

export type PageFetcher = (
  sessionId: string,
  limit: number,
  before?: string,
  through?: string,
  around?: string,
) => TranscriptSlice | null;

function hasTextPart(message: ChatMessage): boolean {
  return message.parts.some((part) => part.type === "text" && part.text.trim().length > 0);
}

function hasAttachmentPart(message: ChatMessage): boolean {
  return message.parts.some((part) => part.type === "attachment");
}

/**
 * Marks the start of a visible conversation turn so pagination avoids leaving
 * an orphaned tool/thinking block at the top without its prompting message.
 */
export function isTurnBoundaryMessage(message: ChatMessage): boolean {
  if (message.meta?.hidden) return false;
  if (message.meta?.kind === "tool_results" || message.meta?.kind === "re-injected-context") return false;
  if (message.meta?.kind === "compact-summary") return true;
  if (message.role === "user") return hasTextPart(message) || hasAttachmentPart(message);
  return false;
}

/**
 * Counts user-visible conversation bubbles (prompts + final turn replies),
 * matching Chat's casual view where intermediate tool calls/thoughts collapse.
 */
export function countVisibleConversationMessages(messages: ChatMessage[]): number {
  let visible = 0;
  let pendingAssistant = false;
  for (const message of messages) {
    if (message.meta?.hidden || message.meta?.kind === "re-injected-context") continue;
    if (message.meta?.kind === "tool_results") {
      // Intermediate assistant notes before a tool batch fold into the activity summary.
      pendingAssistant = false;
      continue;
    }
    if (message.meta?.kind === "compact-summary") {
      if (pendingAssistant) { visible++; pendingAssistant = false; }
      visible++;
      continue;
    }
    if (message.role === "user") {
      if (!hasTextPart(message) && !hasAttachmentPart(message)) continue;
      if (pendingAssistant) { visible++; pendingAssistant = false; }
      visible++;
      continue;
    }
    if (message.role === "assistant" && hasTextPart(message)) {
      pendingAssistant = true;
    }
  }
  if (pendingAssistant) visible++;
  return visible;
}

/**
 * Fetches enough message rows to guarantee multiple visible conversation turns
 * (even when a turn contains many hidden thinking/tool rows), while keeping
 * `around` jump queries exact.
 */
export function paginateTranscriptMessages(
  fetchPage: PageFetcher,
  sessionId: string,
  before?: string,
  through?: string,
  around?: string,
): TranscriptSlice | null {
  const first = fetchPage(sessionId, CHAT_PAGE_SIZE, before, through, around);
  if (!first) return null;
  if (around) return first;

  let combined = first.messages;
  let cursor = first.before;
  let alignBatches = 0;

  while (cursor && combined.length < MAX_TRANSCRIPT_SCAN) {
    const visible = countVisibleConversationMessages(combined);
    const hasEnough = visible >= MIN_VISIBLE_MESSAGES;
    const hasBoundary = combined.some(isTurnBoundaryMessage);
    if (hasEnough && (hasBoundary || alignBatches >= MAX_TURN_ALIGN_BATCHES)) break;

    const older = fetchPage(sessionId, CHAT_PAGE_SIZE, cursor);
    if (!older || older.messages.length === 0) {
      cursor = undefined;
      break;
    }
    if (hasEnough) alignBatches++;
    combined = [...older.messages, ...combined];
    cursor = older.before;
  }

  // If we still have earlier history (`cursor !== undefined`) and the slice begins
  // mid-turn inside collapsed activity rows, align forward to the first complete turn
  // boundary whose suffix still retains at least `MIN_VISIBLE_MESSAGES` visible messages.
  if (cursor && combined.length > 0 && !isTurnBoundaryMessage(combined[0])) {
    for (let idx = 1; idx < combined.length; idx++) {
      if (!isTurnBoundaryMessage(combined[idx])) continue;
      if (countVisibleConversationMessages(combined.slice(idx)) >= MIN_VISIBLE_MESSAGES) {
        combined = combined.slice(idx);
        cursor = combined[0]?.id;
      }
      break;
    }
  }

  return { messages: combined, before: cursor };
}
