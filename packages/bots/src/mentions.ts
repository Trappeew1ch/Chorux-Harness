/*
 * Ported from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * Pure mention parser shared between the server group relay and desktop UI.
 */

export const ALL_WORDS = ["all", "everyone", "все", "всем", "所有人", "全体"] as const;
export const USER_NAMES = ["user", "you"] as const;

export interface MentionBotRef {
  id: string;
  name: string;
  createdAt?: number;
  mentionNames?: Array<{ name: string; until: number }>;
}

export interface MentionSpan {
  start: number;
  end: number;
  bot?: MentionBotRef;
  all?: boolean;
  renamed?: boolean;
}

export interface MentionRef {
  start: number;
  end: number;
  botId: string;
}

const NAME_GOES_ON = /^(?:[a-z0-9_\-/\\]|\.[a-z0-9_-])/i;
const ADDRESS_BEFORE = /[a-z0-9_./]/i;
const LITERAL = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\s]*(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;

const fitsAt = (text: string, at: number, word: string): boolean =>
  text.slice(at, at + word.length).toLowerCase() === word.toLowerCase()
  && !NAME_GOES_ON.test(text.slice(at + word.length));

const overlaps = (spans: Array<{ start: number; end: number }>, start: number, end: number): boolean =>
  spans.some((span) => start < span.end && span.start < end);

export function speakerOf(line: { botId?: string; who?: string }): string | undefined {
  if (line.botId !== undefined && USER_NAMES.includes(String(line.who ?? "").trim().toLowerCase() as "user" | "you")) {
    return `Bot "${line.who}"`;
  }
  return line.who;
}

/** Validates whether a Bot name can be safely addressed with `@Name`. */
export function nameProblem(name: string): string | undefined {
  const text = String(name ?? "").trim();
  if (text === "") return "A Bot needs a name";
  if (/[@`\r\n]/.test(text)) return "A Bot name cannot contain @, ` or a line break";
  if ((ALL_WORDS as readonly string[]).includes(text.toLowerCase())) {
    return `"${text}" calls everyone in a group, so it cannot be a Bot name`;
  }
  if ((USER_NAMES as readonly string[]).includes(text.toLowerCase())) {
    return `"${text}" stands for the user in a chat, so it cannot be a Bot name`;
  }
  return undefined;
}

export function referenceSpans(text: string, labels: string[] = []): Array<{ start: number; end: number; label: string }> {
  const spans: Array<{ start: number; end: number; label: string }> = [];
  for (const label of [...labels].sort((a, b) => b.length - a.length)) {
    const mention = `@${label}`;
    for (let at = text.indexOf(mention); at !== -1; at = text.indexOf(mention, at + 1)) {
      const end = at + mention.length;
      if ((at > 0 && ADDRESS_BEFORE.test(text[at - 1])) || NAME_GOES_ON.test(text.slice(end)) || overlaps(spans, at, end)) {
        continue;
      }
      spans.push({ start: at, end, label });
      break;
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** Extracts `@Name` and `@all`/`@everyone` calls outside code blocks and Markdown links. */
export function mentionSpans(
  text: string,
  bots: MentionBotRef[],
  opts: { references?: string[] } = {},
): MentionSpan[] {
  const value = String(text ?? "");
  const skip: Array<{ start: number; end: number }> = [
    ...[...value.matchAll(LITERAL)].map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length })),
    ...referenceSpans(value, opts.references ?? []),
  ];
  const byLength = bots.filter((bot) => bot?.name).sort((a, b) => b.name.length - a.name.length);
  const spans: MentionSpan[] = [];
  for (let at = value.indexOf("@"); at !== -1; at = value.indexOf("@", at + 1)) {
    if ((at > 0 && ADDRESS_BEFORE.test(value[at - 1])) || overlaps(skip, at, at + 1)) continue;
    const bot = byLength.find((candidate) => fitsAt(value, at + 1, candidate.name));
    const all = bot ? undefined : ALL_WORDS.find((word) => fitsAt(value, at + 1, word));
    if (!bot && !all) continue;
    const end = at + 1 + (bot ? bot.name.length : all!.length);
    spans.push(bot ? { start: at, end, bot } : { start: at, end, all: true });
    at = end - 1;
  }
  return spans;
}

export function captureMentionRefs(text: string, bots: MentionBotRef[], opts?: { references?: string[] }): MentionRef[] {
  return mentionSpans(text, bots, opts).flatMap(({ start, end, bot }) => (bot ? [{ start, end, botId: bot.id }] : []));
}

export function stripLeadingMentions(text: string, bots: MentionBotRef[]): string {
  let body = String(text ?? "");
  const roster = bots.filter((bot) => bot?.name);
  if (roster.length > 0) {
    while (true) {
      const trimmed = body.trimStart();
      if (!trimmed.startsWith("@")) return trimmed;
      const span = mentionSpans(trimmed, roster).find((item) => item.start === 0);
      if (!span) return trimmed;
      body = trimmed.slice(span.end).replace(/^[,:]?\s+/, "");
    }
  }
  return body.trim();
}
