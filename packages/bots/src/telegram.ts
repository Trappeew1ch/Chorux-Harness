/*
 * Adapted from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * Two-way Telegram Bot API long-polling adapter with safe HTML rendering and chunking.
 */
import { onSystemWake } from "@chorux/core";

const TELEGRAM_API = "https://api.telegram.org";
const TELEGRAM_TEXT_LIMIT = 4000;
const POLL_TIMEOUT_S = 40;

function escapeHtml(text: string): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Converts common Markdown into Telegram-safe HTML formatting. */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        out.push(`<pre>${escapeHtml(codeLines.join("\n"))}</pre>`);
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const spans: string[] = [];
    const masked = line.replace(/`([^`]+)`/g, (_m, code) => {
      spans.push(`<code>${escapeHtml(code)}</code>`);
      return `\u0000${spans.length - 1}\u0000`;
    });
    const rendered = escapeHtml(masked)
      .replace(/^#{1,6}\s+(.+)$/, "<b>$1</b>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) => `<a href="${escapeHtml(url)}">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/\u0000(\d+)\u0000/g, (_m, idx) => spans[Number(idx)]);
    out.push(rendered);
  }
  if (inCode && codeLines.length) out.push(`<pre>${escapeHtml(codeLines.join("\n"))}</pre>`);
  return out.join("\n");
}

/** Splits long Markdown cleanly into <=4000 char chunks without breaking paragraphs. */
export function chunkTelegramText(text: string, limit = TELEGRAM_TEXT_LIMIT): string[] {
  const normalized = String(text ?? "").trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];
  const chunks: string[] = [];
  let cur = "";
  for (const para of normalized.split(/\n{2,}/)) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (candidate.length <= limit) {
      cur = candidate;
      continue;
    }
    if (cur) chunks.push(cur);
    if (para.length <= limit) {
      cur = para;
      continue;
    }
    for (let i = 0; i < para.length; i += limit) {
      chunks.push(para.slice(i, i + limit));
    }
    cur = "";
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export interface TelegramInboundMessage {
  updateId: number;
  chatId: string;
  chatType: "private" | "group" | "supergroup" | "channel" | string;
  fromName: string;
  fromUsername?: string;
  text: string;
}

export class TelegramLongPollBridge {
  private stopped = false;
  private loopPromise?: Promise<void>;
  private activeAbort?: AbortController;
  private offset = 0;

  constructor(
    private readonly token: string,
    private readonly onMessage: (msg: TelegramInboundMessage) => Promise<void> | void,
    private readonly onError?: (err: Error) => void,
    private readonly initialOffset = 0,
    private readonly onOffset?: (offset: number) => void,
  ) {
    this.offset = initialOffset;
  }

  start(): void {
    if (this.loopPromise) return;
    this.stopped = false;
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try { this.activeAbort?.abort(); } catch { /* ignore */ }
    await this.loopPromise?.catch(() => undefined);
    this.loopPromise = undefined;
  }

  currentOffset(): number {
    return this.offset;
  }

  async sendMessage(chatId: string | number, markdown: string): Promise<void> {
    for (const chunk of chunkTelegramText(markdown)) {
      const html = markdownToTelegramHtml(chunk);
      try {
        await this.callApi("sendMessage", {
          chat_id: chatId,
          text: html,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
      } catch {
        // Fallback to plain text if HTML entity nesting fails for unusual markdown.
        await this.callApi("sendMessage", {
          chat_id: chatId,
          text: chunk,
          disable_web_page_preview: true,
        });
      }
    }
  }

  private async callApi<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const ctrl = new AbortController();
    this.activeAbort = ctrl;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${TELEGRAM_API}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({})) as { ok?: boolean; result?: T; description?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.description || `Telegram HTTP ${res.status}`);
      }
      return json.result as T;
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === ctrl) this.activeAbort = undefined;
    }
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 2_000;
    let wakeWaiter: (() => void) | undefined;
    const unsubWake = onSystemWake(() => {
      backoffMs = 1_500;
      wakeWaiter?.();
      try { this.activeAbort?.abort(); } catch { /* ignore */ }
    });
    try {
      while (!this.stopped) {
        try {
          const updates = await this.callApi<Array<{
            update_id: number;
            message?: {
              chat?: { id?: number | string; type?: string };
              from?: { first_name?: string; last_name?: string; username?: string };
              text?: string;
              caption?: string;
            };
          }>>("getUpdates", {
            offset: this.offset,
            timeout: POLL_TIMEOUT_S,
            allowed_updates: ["message"],
          }, (POLL_TIMEOUT_S + 15) * 1000);
          backoffMs = 2_000;
          const prevOffset = this.offset;
          for (const u of updates ?? []) {
            if (u.update_id >= this.offset) this.offset = u.update_id + 1;
            const m = u.message;
            const text = (m?.text ?? m?.caption ?? "").trim();
            const chatId = m?.chat?.id !== undefined ? String(m.chat.id) : "";
            if (!text || !chatId) continue;
            const fromName = [m?.from?.first_name, m?.from?.last_name].filter(Boolean).join(" ").trim()
              || (m?.from?.username ? `@${m.from.username}` : "Telegram user");
            await this.onMessage({
              updateId: u.update_id,
              chatId,
              chatType: m?.chat?.type ?? "private",
              fromName,
              ...(m?.from?.username ? { fromUsername: m.from.username } : {}),
              text,
            });
          }
          if (this.offset > prevOffset) {
            try { this.onOffset?.(this.offset); } catch { /* ignore offset persistence errors */ }
          }
        } catch (err) {
          if (this.stopped) break;
          this.onError?.(err instanceof Error ? err : new Error(String(err)));
          const waitMs = Math.max(500, Math.round(backoffMs * (0.75 + Math.random() * 0.5)));
          await new Promise<void>((r) => {
            const t = setTimeout(() => { wakeWaiter = undefined; r(); }, waitMs);
            wakeWaiter = () => { clearTimeout(t); wakeWaiter = undefined; r(); };
          });
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    } finally {
      unsubWake();
    }
  }
}
