import type { Attachment } from "@chorux/core";

export interface SteeringItem {
  text: string;
  attachments?: Attachment[];
}

/**
 * h2A — human-to-agent steering queue.
 * Messages typed while the agent is running are queued and injected at the
 * next loop boundary without aborting the current turn.
 */
export class SteeringQueue {
  private items: SteeringItem[] = [];
  private listeners = new Set<() => void>();

  enqueue(text: string, attachments?: Attachment[]): number {
    const trimmed = text.trim();
    const validAttachments = attachments?.length ? attachments : undefined;
    if (trimmed || validAttachments) {
      this.items.push({ text: trimmed, attachments: validAttachments });
      for (const listener of this.listeners) {
        try { listener(); } catch { /* ignore listener error */ }
      }
    }
    return this.items.length;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  drain(): SteeringItem[] {
    const out = this.items;
    this.items = [];
    return out;
  }

  get size(): number { return this.items.length; }
  clear(): void { this.items = []; }
}
