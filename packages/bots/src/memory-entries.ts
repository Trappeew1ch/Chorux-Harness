/*
 * Ported from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * Structured Agent Memory Repo entry parser, formatting, secret guard, and re-add guard.
 */
import { createHash, randomBytes } from "node:crypto";

export const MEMORY_LIMITS = {
  entry: 300,
  group: 12_000,
  bot: 8_000,
  team: 4_000,
  topic: 16_000,
  topics: 40,
} as const;

export const MAIN_MEMORY_FILE = "MEMORY.md";
export const EMPTY_MAIN = "# Memory\n\n## Index\n";
export const INDEX_RE = /^##\s+index\s*$/i;
export const HEADING_RE = /^#{1,6}\s/;
const META_RE = /\s*\[([A-Za-z][\w-]*:[^\];]*(?:;\s*[A-Za-z][\w-]*:[^\];]*)*)\]\s*$/;

export interface MemoryEntry {
  line: number;
  text: string;
  meta: Record<string, string>;
}

export interface ParsedMemoryFile {
  lines: string[];
  entries: MemoryEntry[];
  links: string[];
}

export const READD_SIMILARITY = 0.8;
export const READD_SHARED_MIN = 2;

export const squash = (text: string): string => String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

const STOP_SHORT = new Set([
  "am", "an", "as", "at", "be", "by", "do", "he", "if", "in", "is", "it",
  "me", "my", "no", "of", "on", "or", "so", "to", "up", "us", "we",
]);

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "these", "those",
  "are", "was", "were", "been", "being", "have", "has", "had", "will", "would",
  "could", "should", "shall", "must", "can", "may", "might", "not", "but", "nor",
  "yet", "than", "then", "into", "onto", "upon", "over", "under", "between",
  "through", "during", "before", "after", "above", "below", "about", "against",
  "because", "while", "where", "when", "what", "which", "who", "whom", "whose",
  "why", "how", "they", "them", "their", "there", "here", "your", "yours", "you",
  "our", "ours", "her", "hers", "his", "its", "she", "him", "each", "every",
  "both", "few", "more", "most", "other", "some", "such", "only", "own", "same",
  "too", "very", "just", "also",
]);

const STOP_HAN_SINGLE = new Set("的了在是我有和就不人都一个上也很到说要去你会着没看好这那他她它吗呢吧啊哦嗯把被让给用从对为与及或但而之以于中下大小多少日月年");

function stemWord(word: string): string {
  if (word.length <= 4 || !/^[a-z]+$/.test(word)) return word;
  if (word.endsWith("ies") && word.length >= 6) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") && word.length >= 6) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length >= 5) return word.slice(0, -2);
  if (word.endsWith("es") && word.length >= 5 && /(?:sh|ch|x|z|s)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) return word.slice(0, -1);
  return word;
}

export function wordsOf(text: string): Set<string> {
  const lower = squash(text);
  const words = new Set<string>();
  const nonCjk = lower.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, " ");
  for (const tok of nonCjk.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (tok.length >= 3) {
      if (!STOP_WORDS.has(tok)) words.add(stemWord(tok));
    } else if (tok.length === 2 && /\p{L}/u.test(tok) && !STOP_SHORT.has(tok)) {
      words.add(tok);
    }
  }
  for (const run of lower.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length >= 2) {
      for (let at = 0; at + 1 < run.length; at += 1) words.add(run.slice(at, at + 2));
    } else if (!STOP_HAN_SINGLE.has(run)) {
      words.add(run);
    }
  }
  for (const compound of lower.match(/(?<![a-z0-9])[a-z0-9]\p{Script=Han}|\p{Script=Han}[a-z0-9](?![a-z0-9])/gu) ?? []) {
    words.add(compound);
  }
  for (const run of lower.match(/[\p{Script=Hiragana}\p{Script=Katakana}]{2,}/gu) ?? []) {
    for (let at = 0; at + 1 < run.length; at += 1) words.add(run.slice(at, at + 2));
  }
  return words;
}

export function tokenOverlap(a: string, b: string): number {
  const first = wordsOf(a);
  const second = wordsOf(b);
  if (first.size === 0 || second.size === 0) return 0;
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  return shared / Math.min(first.size, second.size);
}

function sharedTokens(a: string, b: string): number {
  const first = wordsOf(a);
  const second = wordsOf(b);
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  return shared;
}

export function readdMatch(text: string, dropped: string): boolean {
  const candidate = squash(text);
  if (candidate === "") return false;
  if (squash(dropped) === candidate) return true;
  if (sharedTokens(candidate, dropped) < READD_SHARED_MIN) return false;
  return tokenOverlap(candidate, dropped) >= READD_SIMILARITY;
}

export function splitMeta(body: string): { text: string; meta: Record<string, string> } {
  const found = META_RE.exec(body);
  if (found === null) return { text: body.trim(), meta: {} };
  const meta: Record<string, string> = {};
  for (const pair of found[1].split(";")) {
    const at = pair.indexOf(":");
    const key = pair.slice(0, at).trim().toLowerCase();
    if (key !== "") meta[key] = pair.slice(at + 1).trim();
  }
  return { text: body.slice(0, found.index).trim(), meta };
}

const metaValue = (value: unknown): string => String(value ?? "").replace(/[;[\]\n]/g, " ").replace(/\s+/g, " ").trim();
export const entryId = (entry: { text: string; meta?: Record<string, string> }): string =>
  entry.meta?.id ?? createHash("sha256").update(squash(entry.text)).digest("hex").slice(0, 4);

export function newEntryId(entries: MemoryEntry[]): string {
  const taken = new Set(entries.map(entryId));
  for (let tries = 0; tries < 256; tries += 1) {
    const id = randomBytes(2).toString("hex");
    if (!taken.has(id)) return id;
  }
  for (;;) {
    const id = randomBytes(3).toString("hex");
    if (!taken.has(id)) return id;
  }
}

export function formatEntry(text: string, meta: Record<string, string> = {}): string {
  const pairs = Object.entries(meta)
    .filter(([, value]) => metaValue(value) !== "")
    .map(([key, value]) => `${key}: ${metaValue(value)}`);
  return `- ${text}${pairs.length > 0 ? ` [${pairs.join("; ")}]` : ""}`;
}

const KNOWN_META_KEYS = new Set(["id", "source", "by", "added", "until", "pinned", "merged"]);

export function cleanEntry(raw: string): string {
  const line = String(raw ?? "").replace(/\s+/g, " ").trim().replace(/^(?:[-*•]\s+)+/, "");
  const parsed = splitMeta(line);
  const keys = Object.keys(parsed.meta);
  return keys.length > 0 && keys.every((key) => KNOWN_META_KEYS.has(key)) ? parsed.text : line;
}

export function cleanTopic(raw: string): string | undefined {
  const name = String(raw ?? "").trim().replace(/^\[\[|\]\]$/g, "").replace(/\.md$/i, "").trim().toLowerCase().replace(/\s+/g, "-");
  return /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,47}$/u.test(name) && name !== "memory" ? name : undefined;
}

export function parseMemory(content: string): ParsedMemoryFile {
  const lines = String(content ?? "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  const entries: MemoryEntry[] = [];
  const links: string[] = [];
  let inIndex = false;
  lines.forEach((line, index) => {
    if (HEADING_RE.test(line)) {
      inIndex = INDEX_RE.test(line.trim());
      return;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bullet) return;
    if (inIndex) {
      for (const match of bullet[1].matchAll(/\[\[([^\]]+)\]\]/g)) links.push(match[1].trim());
      return;
    }
    const { text, meta } = splitMeta(bullet[1]);
    if (text !== "") entries.push({ line: index, text, meta });
  });
  return { lines, entries, links };
}

export const joinLines = (lines: string[]): string => `${lines.join("\n")}\n`;

export function insertEntry(lines: string[], line: string): string[] {
  const index = lines.findIndex((item) => INDEX_RE.test(item.trim()));
  const end = index === -1 ? lines.length : index;
  let at = end;
  while (at > 0 && lines[at - 1].trim() === "") at -= 1;
  const head = lines.slice(0, at);
  if (head.length > 0 && HEADING_RE.test(head.at(-1)!)) head.push("");
  const tail = lines.slice(end);
  return [...head, line, ...(tail.length > 0 ? ["", ...tail] : [])];
}

export function addLink(lines: string[], topic: string): string[] {
  const next = [...lines];
  let index = next.findIndex((item) => INDEX_RE.test(item.trim()));
  if (index === -1) {
    if (next.length > 0) next.push("");
    next.push("## Index");
    index = next.length - 1;
  }
  let end = next.findIndex((item, at) => at > index && HEADING_RE.test(item));
  if (end === -1) end = next.length;
  let at = end;
  while (at > index + 1 && next[at - 1].trim() === "") at -= 1;
  next.splice(at, 0, `- [[${topic}]]`);
  return next;
}

export function removeLink(lines: string[], topic: string): string[] {
  return lines.filter((line) => {
    const match = /^\s*[-*]\s+\[\[([^\]]+)\]\]\s*$/.exec(line);
    return !match || match[1].trim() !== topic;
  });
}

export const isEmptyTopic = (lines: string[]): boolean =>
  lines.every((line) => line.trim() === "" || HEADING_RE.test(line) || /^>(?:\s|$)/.test(line));

export function matchEntries<T extends MemoryEntry>(entries: T[], wanted: string): T[] {
  const key = squash(cleanEntry(wanted));
  if (key === "") return [];
  const exact = entries.filter((entry) => squash(entry.text) === key);
  if (exact.length > 0) return exact;
  const isHexId = /^[0-9a-f]{4,6}$/.test(key);
  const byId = entries.filter((entry) => entry.meta?.id === key || (isHexId && entryId(entry) === key));
  if (byId.length > 0) return byId;
  return entries.filter((entry) => squash(entry.text).includes(key));
}

export function promptEntry(entry: MemoryEntry): string {
  const day = /^\d{4}-(\d{2}-\d{2})$/.exec(String(entry.meta?.added ?? ""))?.[1];
  return `- ${entry.text} [${[entryId(entry), day].filter(Boolean).join(" · ")}]`;
}

const KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
];

export function looksLikeKey(text: string): boolean {
  if (KEY_PATTERNS.some((pattern) => pattern.test(text))) return true;
  const bare = text.replace(/\bhttps?:\/\/\S+/g, " ");
  return (bare.match(/[A-Za-z0-9+=]{32,}/g) ?? []).some((run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run));
}

const PASSWORD_GIVEN = /(?:密码(?!管理|策略|规则)|口令|验证码|校验码|\bpassw(?:or)?d\b(?!\s*(?:managers?|polic(?:y|ies)|rules?|resets?|strength|less)\b)|\bpwd\b|\bpin(?: code)?\b|\bpass(?:code|phrase)\b|\b(?:otp|cvv|cvc)\b|\b(?:security|verification) code\b)[^\n.。;；,，]{0,40}?(?:是|(?<![因作认成以行])为|还是|改成|改为|换成|设为|设成|用(?![户于来途])(?!\s*\S+\s*(?:管理|保存|存|记))|叫|:|：|=|\b(?:is|are|was|remains|stays|becomes)\b|\b(?:set|changed) to\b)\s*\S/i;

export function looksSecret(text: string): boolean {
  if (looksLikeKey(text)) return true;
  if (PASSWORD_GIVEN.test(text)) return true;
  return /\d{15,}/.test(text.replace(/\bhttps?:\/\/\S+/g, " ").replace(/(?<=\d) (?=\d)/g, "").replace(/(?<=\d{3})-(?=\d{3})/g, ""));
}

export const bodySize = (parsed: ParsedMemoryFile): number =>
  parsed.entries.reduce((sum, entry) => sum + entry.text.length, 0);
