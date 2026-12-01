/*
 * Adapted from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * Session & tool-call archive inspector powering `ReadOwnChat` and `ReadGroupChat`.
 */
import type { ChatMessage } from "@chorux/core";
import type { Storage } from "@chorux/storage";

export interface ArchiveSearchOptions {
  view?: "overview" | "browse" | "tools";
  query?: string;
  scope?: "messages" | "tools" | "all";
  tool?: string;
  onlyErrors?: boolean;
  callId?: string;
  offset?: number;
  limit?: number;
}

function messageBodyText(msg: ChatMessage): string {
  const parts: string[] = [];
  for (const p of msg.parts) {
    if (p.type === "text" && p.text.trim()) parts.push(p.text.trim());
    else if (p.type === "tool_result" && p.content.trim()) {
      parts.push(`[${p.name} ${p.isError ? "ERROR" : "ok"}] ${p.content.trim().slice(0, 400)}`);
    }
  }
  return parts.join("\n");
}

function fmtTime(ts: number): string {
  return new Date(ts).toISOString().replace("T", " ").slice(0, 16);
}

export function querySessionArchive(
  storage: Storage,
  sessionId: string,
  title: string,
  opts: ArchiveSearchOptions = {},
): string {
  const session = storage.getSession(sessionId);
  if (!session) return `Session "${title}" not found.`;
  const messages = storage.listMessages(sessionId).filter((m) => !m.meta?.hidden);
  const calls = storage.listToolCalls(sessionId);
  const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
  const offset = Math.max(0, opts.offset ?? 0);

  if (opts.callId?.trim()) {
    const call = calls.find((c) => c.id === opts.callId!.trim());
    if (!call) {
      return `No tool call with id "${opts.callId}" in ${title}.`;
    }
    const body = String(call.output ?? "");
    const slice = body.slice(offset, offset + 6000);
    return [
      `Tool call ${call.id} · ${call.name} (${call.status}) at ${fmtTime(call.startedAt)}`,
      `Input: ${JSON.stringify(call.input ?? {}).slice(0, 800)}`,
      slice ? `Output (${offset}..${offset + slice.length} of ${body.length}):\n${slice}` : "(empty output)",
    ].join("\n\n");
  }

  if (opts.view === "overview") {
    const visibleMsgs = messages.filter((m) => m.meta?.kind !== "tool_results");
    const first = visibleMsgs[0];
    const last = visibleMsgs.at(-1);
    const errCount = calls.filter((c) => c.status === "error" || c.status === "denied").length;
    return [
      `Archive overview for "${title}" (${session.id}):`,
      `- Messages: ${visibleMsgs.length} (${first ? `${fmtTime(first.createdAt)} → ${fmtTime(last!.createdAt)}` : "empty"})`,
      `- Tool calls recorded: ${calls.length}${errCount ? ` (${errCount} failed/denied)` : ""}`,
      `- Usage: ${storage.sessionUsage(sessionId).tokensIn + storage.sessionUsage(sessionId).tokensOut} tokens`,
    ].join("\n");
  }

  if (opts.view === "tools" || opts.tool || opts.onlyErrors || opts.scope === "tools") {
    const toolSub = opts.tool?.trim().toLowerCase() ?? "";
    const qSub = opts.query?.trim().toLowerCase() ?? "";
    const filtered = calls.filter((call) => {
      if (toolSub && !call.name.toLowerCase().includes(toolSub)) return false;
      if (opts.onlyErrors && call.status !== "error" && call.status !== "denied") return false;
      if (qSub) {
        const hay = `${call.name} ${JSON.stringify(call.input ?? "")} ${call.output ?? ""}`.toLowerCase();
        if (!hay.includes(qSub)) return false;
      }
      return true;
    });
    const shown = filtered.slice(-limit);
    if (!shown.length) return `No matching tool calls in "${title}".`;
    return [
      `Tool calls in "${title}" (showing ${shown.length} of ${filtered.length}):`,
      ...shown.map((c) => `- [${fmtTime(c.startedAt)}] ${c.name} (${c.status}) call_id=${c.id} · ${JSON.stringify(c.input ?? {}).slice(0, 120)}`),
    ].join("\n");
  }

  const qTerms = (opts.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const pool = messages.filter((m) => m.meta?.kind !== "tool_results");
  const matched = qTerms.length === 0
    ? pool.slice(-limit)
    : pool.filter((m) => {
        const hay = messageBodyText(m).toLowerCase();
        return qTerms.every((term) => hay.includes(term));
      }).slice(-limit);

  if (!matched.length) {
    return qTerms.length ? `No messages matching "${opts.query}" in "${title}".` : `No messages recorded in "${title}".`;
  }

  return matched.map((m, idx) => {
    const speaker = typeof m.meta?.botName === "string"
      ? String(m.meta.botName)
      : m.role === "user" ? "User" : "Assistant";
    const text = messageBodyText(m).slice(offset, offset + 1200);
    return `[#${idx + 1} · ${fmtTime(m.createdAt)}] ${speaker}:\n${text}`;
  }).join("\n\n---\n\n");
}
