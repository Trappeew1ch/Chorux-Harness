import { sha256 } from "./index";

/* ------------------------------------------------------------------ */
/* Watchers: passive monitors that push findings into the Inbox        */
/* ------------------------------------------------------------------ */

export type WatcherKind = "url_change" | "rss_feed" | "github_repo" | "webhook";

export type InboxItemStatus = "unread" | "read" | "acted" | "dismissed";

export interface WatcherRecord {
  id: string;
  name: string;
  kind: WatcherKind;
  target: string;
  botId?: string;
  intervalSec: number;
  enabled: boolean;
  autoRun: boolean;
  promptTemplate?: string;
  lastCheckedAt?: number;
  lastHash?: string;
  lastSeenId?: string;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface InboxItemRecord {
  id: string;
  source: string;
  watcherId?: string;
  botId?: string;
  sessionId?: string;
  title: string;
  summary: string;
  url?: string;
  status: InboxItemStatus;
  payload?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface WatcherDiffEntry {
  id?: string;
  title: string;
  summary: string;
  url?: string;
}

export interface WatcherEvalResult {
  changed: boolean;
  nextHash?: string;
  nextSeenId?: string;
  title?: string;
  summary?: string;
  url?: string;
  items?: WatcherDiffEntry[];
}

const SNAPSHOT_LIMIT = 8000;

/* ------------------------------------------------------------------ */
/* HTML -> text                                                        */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES: Array<[RegExp, string]> = [
  [/&nbsp;/gi, " "],
  [/&lt;/gi, "<"],
  [/&gt;/gi, ">"],
  [/&quot;/gi, '"'],
  [/&#0*39;/g, "'"],
  [/&#x27;/gi, "'"],
  [/&#0*38;/g, "&"],
  [/&amp;/gi, "&"],
];

function decodeEntities(value: string): string {
  let out = value;
  for (const [pattern, replacement] of NAMED_ENTITIES) out = out.replace(pattern, replacement);
  out = out.replace(/&#(\d{1,6});/g, (_match, code: string) => {
    const point = Number.parseInt(code, 10);
    return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : "";
  });
  return out;
}

/** Reduce a page body to a whitespace-collapsed, entity-decoded text snapshot. */
export function extractTextSnapshot(html: string): string {
  if (!html) return "";
  let text = String(html);
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ");
  text = text.replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ");
  text = text.replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, " ");
  text = text.replace(/<template\b[\s\S]*?<\/template\s*>/gi, " ");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer)>/gi, "\n");
  text = text.replace(/<[^>]*>/g, " ");
  text = decodeEntities(text);
  text = text.replace(/[ \t\u00a0\u200b]+/g, " ");
  text = text.replace(/\s*\n\s*/g, "\n").trim();
  return text.slice(0, SNAPSHOT_LIMIT);
}

function hashSnapshot(body: string): string {
  return sha256(extractTextSnapshot(body));
}

/* ------------------------------------------------------------------ */
/* XML helpers                                                         */
/* ------------------------------------------------------------------ */

function unwrapCdata(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

function stripXmlTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function readTag(block: string, tag: string): string | undefined {
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "i");
  const match = pattern.exec(block);
  if (!match) return undefined;
  const value = unwrapCdata(match[1]);
  return value.length ? value : undefined;
}

function readAtomLink(block: string): string | undefined {
  const alternate = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)
    ?? /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["'][^>]*\/?>/i.exec(block);
  if (alternate) return decodeEntities(alternate[1]);
  const anyHref = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (anyHref) return decodeEntities(anyHref[1]);
  const inline = readTag(block, "link");
  return inline ? decodeEntities(stripXmlTags(inline)) : undefined;
}

function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Minimal, dependency-free RSS 2.0 / Atom reader. Supports `<![CDATA[...]]>`,
 * Atom `<entry>`, and both RSS `<link>text</link>` and Atom `<link href>`.
 */
export function parseRssFeed(
  xml: string,
  limit = 10,
): Array<{ id: string; title: string; link?: string; summary?: string; publishedAt?: string }> {
  if (!xml || limit <= 0) return [];
  const blockPattern = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  const entries: Array<{ id: string; title: string; link?: string; summary?: string; publishedAt?: string }> = [];

  let match: RegExpExecArray | null;
  while ((match = blockPattern.exec(xml)) !== null) {
    if (entries.length >= limit) break;
    const tag = match[1].toLowerCase();
    const block = match[2];

    const title = truncate(stripXmlTags(readTag(block, "title") ?? "Untitled"), 200);
    const link = tag === "entry"
      ? readAtomLink(block)
      : (() => {
          const raw = readTag(block, "link");
          return raw ? decodeEntities(stripXmlTags(raw)) : undefined;
        })();
    const rawSummary = readTag(block, "description")
      ?? readTag(block, "summary")
      ?? readTag(block, "content:encoded")
      ?? readTag(block, "content");
    const summary = rawSummary ? truncate(stripXmlTags(rawSummary), 400) : undefined;
    const publishedAt = readTag(block, "pubDate")
      ?? readTag(block, "published")
      ?? readTag(block, "updated")
      ?? readTag(block, "dc:date");
    const guid = readTag(block, "guid") ?? readTag(block, "id");

    const stableId = (guid ? stripXmlTags(guid) : "") || link || sha256(`${title}\u0000${publishedAt ?? ""}`).slice(0, 24);

    entries.push({
      id: stableId,
      title,
      ...(link ? { link } : {}),
      ...(summary ? { summary } : {}),
      ...(publishedAt ? { publishedAt: stripXmlTags(publishedAt) } : {}),
    });
  }

  return entries;
}

/* ------------------------------------------------------------------ */
/* Evaluators                                                          */
/* ------------------------------------------------------------------ */

export function evaluateUrlSnapshot(
  prevHash: string | undefined,
  body: string,
  url: string,
): WatcherEvalResult {
  const nextHash = hashSnapshot(body);
  if (prevHash === undefined) {
    return { changed: false, nextHash, url };
  }
  const changed = nextHash !== prevHash;
  if (!changed) return { changed: false, nextHash, url };
  const snapshot = extractTextSnapshot(body);
  return {
    changed: true,
    nextHash,
    url,
    title: `Page changed: ${url}`,
    summary: truncate(snapshot, 400) || `The content of ${url} changed.`,
  };
}

export function evaluateRssSnapshot(
  prevSeenId: string | undefined,
  xml: string,
  feedUrl: string,
): WatcherEvalResult {
  const items = parseRssFeed(xml);
  if (!items.length) return { changed: false, url: feedUrl };

  const headId = items[0].id;
  if (prevSeenId === undefined) {
    return { changed: false, nextSeenId: headId, url: feedUrl };
  }

  const fresh: WatcherDiffEntry[] = [];
  for (const item of items) {
    if (item.id === prevSeenId) break;
    fresh.push({
      id: item.id,
      title: item.title,
      summary: item.summary ?? "",
      ...(item.link ? { url: item.link } : {}),
    });
  }

  if (!fresh.length) {
    return { changed: false, nextSeenId: headId, url: feedUrl };
  }

  return {
    changed: true,
    nextSeenId: headId,
    url: feedUrl,
    title: fresh[0].title,
    summary: fresh[0].summary || fresh[0].title,
    ...(fresh[0].url ? { url: fresh[0].url } : {}),
    items: fresh,
  };
}

function githubKeys(entry: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const field of ["id", "number", "node_id"]) {
    const value = entry[field];
    if (typeof value === "string" || typeof value === "number") keys.push(String(value));
  }
  const updated = entry.updated_at ?? entry.created_at;
  if (typeof updated === "string" && updated) keys.push(updated);
  return [...new Set(keys.filter((key) => key.length > 0))];
}

function describeGithubEntry(entry: Record<string, unknown>, repo: string): WatcherDiffEntry {
  const number = entry.number;
  const rawTitle = typeof entry.title === "string" ? entry.title : undefined;
  const type = typeof entry.type === "string" ? entry.type.replace(/Event$/, "") : undefined;
  const actor = (entry.actor as Record<string, unknown> | undefined)?.login;
  const state = typeof entry.state === "string" ? entry.state : undefined;

  let title: string;
  if (rawTitle) title = number !== undefined ? `#${String(number)} ${rawTitle}` : rawTitle;
  else if (type) title = actor ? `${type} by ${actor}` : type;
  else if (number !== undefined) title = `${repo} #${String(number)}`;
  else title = `${repo}: new activity`;

  const summaryParts: string[] = [];
  if (state) summaryParts.push(`state: ${state}`);
  if (type && rawTitle) summaryParts.push(type);
  const body = typeof entry.body === "string" ? truncate(entry.body, 240) : "";
  if (body) summaryParts.push(body);
  if (!summaryParts.length) summaryParts.push(`Update in ${repo}`);

  const url =
    (typeof entry.html_url === "string" && entry.html_url) ||
    (typeof entry.url === "string" && entry.url) ||
    (number !== undefined ? `https://github.com/${repo}/issues/${String(number)}` : undefined);

  return {
    title: truncate(title, 200),
    summary: truncate(summaryParts.join(" · "), 400),
    ...(url ? { url } : {}),
  };
}

export function evaluateGithubSnapshot(
  prevSeenId: string | undefined,
  events: Array<Record<string, unknown>>,
  repo: string,
): WatcherEvalResult {
  const list = Array.isArray(events) ? events.filter((entry) => entry && typeof entry === "object") : [];
  if (!list.length) return { changed: false };
  const headKeys = githubKeys(list[0]);
  const headId = headKeys[0] ?? sha256(JSON.stringify(list[0])).slice(0, 24);
  const repoUrl = `https://github.com/${repo}`;

  if (prevSeenId === undefined) {
    return { changed: false, nextSeenId: headId, url: repoUrl };
  }

  const fresh: WatcherDiffEntry[] = [];
  for (const entry of list) {
    if (githubKeys(entry).includes(prevSeenId)) break;
    const described = describeGithubEntry(entry, repo);
    fresh.push({ ...(githubKeys(entry)[0] ? { id: githubKeys(entry)[0] } : {}), ...described });
  }

  if (!fresh.length) return { changed: false, nextSeenId: headId, url: repoUrl };

  return {
    changed: true,
    nextSeenId: headId,
    url: fresh[0].url ?? repoUrl,
    title: fresh[0].title,
    summary: fresh[0].summary,
    items: fresh,
  };
}

/* ------------------------------------------------------------------ */
/* Prompt building                                                     */
/* ------------------------------------------------------------------ */

export function buildWatcherPrompt(
  watcher: WatcherRecord,
  event: { title: string; summary: string; url?: string },
): string {
  const replacements: Record<string, string> = {
    name: watcher.name,
    target: watcher.target,
    title: event.title,
    summary: event.summary,
    url: event.url ?? "",
  };

  const template = watcher.promptTemplate?.trim();
  if (template) {
    let out = template;
    for (const [key, value] of Object.entries(replacements)) {
      out = out.replace(new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "gi"), value);
    }
    return out.trim();
  }

  const lines = [
    `Watcher "${watcher.name}" detected a change.`,
    "",
    `Watcher: ${watcher.name} (${watcher.kind})`,
    `Target: ${watcher.target}`,
    `Event: ${event.title}`,
  ];
  if (event.summary) lines.push("", event.summary);
  if (event.url) lines.push("", `Source: ${event.url}`);
  lines.push("", "Summarize what changed, judge whether it matters, and list the concrete next actions.");
  return lines.join("\n");
}
