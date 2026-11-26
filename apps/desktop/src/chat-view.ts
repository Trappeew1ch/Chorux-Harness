import type { Attachment } from "./types";

export interface ComposerDraft { text: string; attachments: Attachment[] }
export interface ChatScrollPosition {
  top: number;
  atBottom: boolean;
  anchor?: { id: string; offset: number };
}

const prefix = "chorux:chat:v1:";
const activeKey = prefix + "active";

function read<T>(key: string): T | undefined {
  try {
    const data = localStorage.getItem(key);
    return data === null ? undefined : JSON.parse(data) as T;
  } catch { return undefined; }
}

function write(key: string, value: unknown): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* The active window still has its in-memory view. */ }
}

export function rememberedChat(): string | undefined {
  const active = read<unknown>(activeKey);
  return typeof active === "string" ? active : undefined;
}

export function rememberChat(id: string | undefined): void {
  write(activeKey, id);
}

export class ChatViews {
  private drafts = new Map<string, ComposerDraft>();
  private positions = new Map<string, ChatScrollPosition>();
  private pending = new Map<string, ComposerDraft | ChatScrollPosition | undefined>();
  private timer?: number;
  private removed = new Set<string>();

  draft(id: string): ComposerDraft {
    const key = prefix + "draft:" + id;
    if (!this.drafts.has(id)) {
      const saved = read<Partial<ComposerDraft>>(key);
      this.drafts.set(id, {
        text: typeof saved?.text === "string" ? saved.text : "",
        attachments: Array.isArray(saved?.attachments) ? saved.attachments.filter((item) => item && typeof item.id === "string") : [],
      });
    }
    return this.drafts.get(id)!;
  }

  setDraft(id: string, draft: ComposerDraft): void {
    if (this.removed.has(id)) return;
    this.drafts.set(id, draft);
    this.schedule(prefix + "draft:" + id, draft.text || draft.attachments.length ? draft : undefined);
  }

  scroll(id: string): ChatScrollPosition | undefined {
    const cached = this.positions.get(id);
    if (cached) return cached;
    const saved = read<ChatScrollPosition>(prefix + "scroll:" + id);
    if (!saved || !Number.isFinite(saved.top) || typeof saved.atBottom !== "boolean") return;
    if (saved.anchor && (typeof saved.anchor.id !== "string" || !Number.isFinite(saved.anchor.offset))) delete saved.anchor;
    this.positions.set(id, saved);
    return saved;
  }

  setScroll(id: string, position: ChatScrollPosition): void {
    if (this.removed.has(id)) return;
    this.positions.set(id, position);
    this.schedule(prefix + "scroll:" + id, position);
  }

  forget(id: string): void {
    this.removed.add(id);
    this.drafts.delete(id);
    this.positions.delete(id);
    for (const key of [prefix + "draft:" + id, prefix + "scroll:" + id]) {
      this.pending.delete(key);
      write(key, undefined);
    }
  }

  private schedule(key: string, value: ComposerDraft | ChatScrollPosition | undefined): void {
    this.pending.set(key, value);
    this.timer ??= window.setTimeout(this.flush, 180);
  }

  flush = (): void => {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    for (const [key, value] of this.pending) write(key, value);
    this.pending.clear();
  };
}
