import { Database } from "bun:sqlite";
import { id, type ChatMessage, type Effort, type Session } from "@chorux/core";
import type { Storage } from "@chorux/storage";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const PROVIDERS = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
} as const;

export type ExternalProvider = keyof typeof PROVIDERS;
type Json = Record<string, unknown>;

interface Conversation {
  id: string;
  provider: ExternalProvider;
  title: string;
  cwd?: string;
  updatedAt: number;
}

type Location =
  | { kind: "codex" | "claude"; root: string; path: string }
  | { kind: "opencode-db"; root: string; path: string; sessionId: string }
  | { kind: "opencode-legacy"; root: string; sessionId: string };

interface Entry {
  conversation: Conversation;
  location: Location;
}

interface HistoricMessage {
  role: "user" | "assistant";
  text: string;
  createdAt: number;
}

interface StorageRoots {
  codex: string;
  claude: string;
  opencode: string[];
}

const MAX_DISCOVERED = 500;
const MAX_DIRECTORY_ENTRIES = 20_000;
const MAX_LOG_BYTES = 512 * 1024 * 1024;
const MAX_LINE_CHARS = 32 * 1024 * 1024;
const MAX_HISTORY_CHARS = 32 * 1024 * 1024;
const MAX_MESSAGES = 25_000;
const CATALOG_AGE = 10_000;
const PREVIEW_BYTES = 256 * 1024;

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const object = (value: unknown): Json => isObject(value) ? value : {};
const string = (value: unknown): string => typeof value === "string" ? value : "";
const roleOf = (value: unknown) => value === "user" || value === "assistant" ? value : null;
const json = (value: unknown): Json => {
  if (typeof value !== "string") return {};
  try { return object(JSON.parse(value)); } catch { return {}; }
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const opaqueId = (provider: ExternalProvider, key: string) => provider + ":" + digest(key).slice(0, 32);
const isLocalOrigin = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d+)?$/i.test(origin);
const isLocalHost = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\]|tauri\.localhost)(:\d+)?$/i.test(host);

function timestamp(value: unknown, fallback = 0): number {
  const time = typeof value === "number" ? (value < 10_000_000_000 ? value * 1000 : value)
    : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 && time < 8_640_000_000_000_000 ? time : fallback;
}

function titleFrom(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 140);
}

function settingPath(value: string, home: string) {
  return resolve(value.replace(/^~(?=[/\\]|$)/, () => home));
}

export function externalChatRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): StorageRoots {
  const configuredData = env.OPENCODE_DATA_DIR;
  const dataHome = env.XDG_DATA_HOME ? settingPath(env.XDG_DATA_HOME, home) : join(home, ".local", "share");
  return {
    codex: env.CODEX_HOME ? settingPath(env.CODEX_HOME, home) : join(home, ".codex"),
    claude: env.CLAUDE_CONFIG_DIR ? settingPath(env.CLAUDE_CONFIG_DIR, home) : join(home, ".claude"),
    opencode: configuredData ? [settingPath(configuredData, home)]
      : [join(dataHome, "opencode"), join(home, ".local", "share", "opencode"), join(home, "Library", "Application Support", "opencode")]
        .filter((item, index, all) => all.indexOf(item) === index),
  };
}

async function realDirectory(path: string): Promise<string | undefined> {
  try {
    const actual = await realpath(path);
    return (await stat(actual)).isDirectory() ? actual : undefined;
  } catch { return undefined; }
}

function within(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function verifiedFile(root: string, path: string): Promise<string> {
  const actual = await realpath(path);
  if (!within(root, actual)) throw new Error("The history file is outside its source folder.");
  if (!(await stat(actual)).isFile()) throw new Error("The history file is unavailable.");
  return actual;
}

async function sourceFile(root: string, path: string) {
  const actual = await verifiedFile(root, path);
  return open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

async function fileCandidates(root: string, suffix: string, maxDepth: number): Promise<Array<{ path: string; updatedAt: number }>> {
  const paths: string[] = [];
  const directories = [{ path: root, depth: 0 }];
  let remaining = MAX_DIRECTORY_ENTRIES;
  while (directories.length && remaining > 0) {
    const next = directories.pop()!;
    const children = await readdir(next.path, { withFileTypes: true }).catch(() => []);
    for (const entry of children) {
      if (remaining-- <= 0) break;
      const path = join(next.path, entry.name);
      if (entry.isFile() && entry.name.endsWith(suffix)) paths.push(path);
      else if (entry.isDirectory() && next.depth < maxDepth) directories.push({ path, depth: next.depth + 1 });
    }
  }
  const files: Array<{ path: string; updatedAt: number }> = [];
  for (let i = 0; i < paths.length; i += 40) {
    await Promise.all(paths.slice(i, i + 40).map(async (path) => {
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) files.push({ path, updatedAt: info.mtimeMs });
    }));
  }
  return files.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_DISCOVERED);
}

async function preview(root: string, path: string, tail = false): Promise<Json[]> {
  const file = await sourceFile(root, path);
  try {
    const { size } = await file.stat();
    const count = Math.min(size, PREVIEW_BYTES);
    const start = tail ? size - count : 0;
    const buffer = Buffer.allocUnsafe(count);
    const { bytesRead } = await file.read(buffer, 0, count, start);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    if (start) lines.shift();
    if (start + bytesRead < size) lines.pop();
    return lines.map(json);
  } finally { await file.close(); }
}

async function* streamLog(root: string, path: string): AsyncGenerator<Json> {
  const file = await sourceFile(root, path);
  try {
    const { size } = await file.stat();
    if (size > MAX_LOG_BYTES) throw new Error("This history is larger than the 512 MB import limit.");
    if (!size) return;
    let pending = "";
    let overflow = false;
    for await (const chunk of file.createReadStream({ autoClose: false, end: size - 1, encoding: "utf8" })) {
      const pieces = String(chunk).split("\n");
      for (const [index, part] of pieces.entries()) {
        if (!overflow && pending.length + part.length > MAX_LINE_CHARS) {
          pending = "";
          overflow = true;
        }
        if (!overflow) pending += part;
        if (index === pieces.length - 1) continue;
        if (overflow) yield { type: "chorux:oversize" };
        else if (pending.trim()) yield json(pending);
        pending = "";
        overflow = false;
      }
    }
    if (overflow) yield { type: "chorux:oversize" };
    else if (pending.trim()) yield json(pending);
  } finally { await file.close(); }
}

function historicalNote(kind: string, value = "") {
  // The new assistant receives these as historical text, with no executable tool invocation or raw receipt.
  const label = /^[-a-z0-9_.:]{1,100}$/i.test(value) ? ": " + value : "";
  return "[Historical " + kind + label + "]";
}

function foldHistoricalNote(previous: string, incoming: string): string | undefined {
  if (!/^\[Historical [^\]]+\]$/.test(incoming)) return undefined;
  const match = previous.match(/^(\[Historical [^\]]+?)(?: ×(\d+))?\]$/);
  if (!match || `${match[1]}]` !== incoming) return undefined;
  return `${match[1]} ×${Number(match[2] ?? 1) + 1}]`;
}

function compactHistoricalParts(parts: string[]) {
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    const folded = out.length ? foldHistoricalNote(out[out.length - 1], part) : undefined;
    if (folded) out[out.length - 1] = folded;
    else out.push(part);
  }
  return out;
}

function contentText(value: unknown, source: "codex" | "claude" | "opencode", notes: boolean) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts = value.flatMap((item) => {
    const block = object(item);
    const kind = string(block.type);
    if (kind === "text" || kind === "input_text" || kind === "output_text") {
      if (block.synthetic === true || block.ignored === true) return [];
      const text = string(block.text);
      if (source === "codex" && (/^<\/?(?:image\b[^>]*|attached_files)>$/i.test(text.trim()) || codexInjected(text))) {
        return [];
      }
      return [text];
    }
    if (!notes) return [];
    if (kind === "tool_use") return [historicalNote("tool used", string(block.name))];
    if (kind === "tool") return [historicalNote("tool used", string(block.tool))];
    // Tool-output and tool-argument payloads can contain local secrets or executable snippets.
    if (kind === "tool_result") return [];
    if (["image", "input_image", "output_image", "file", "document", "input_file", "audio", "input_audio"].includes(kind)) {
      return [historicalNote("attachment not copied")];
    }
    if (source === "opencode" && kind === "subtask") return [historicalNote("delegated work not copied")];
    return [];
  });
  return (notes ? compactHistoricalParts(parts) : parts.filter(Boolean)).join("\n");
}

function codexInjected(text: string) {
  return /^(?:# AGENTS\.md instructions\b|<(?:environment_context|user_instructions|system-reminder|permissions instructions|collaboration_mode|skills_instructions|app-context|external_codex_apps_open_page|in-app-browser-context|external_browser_tabs|turn_aborted)\b)/i.test(text.trimStart());
}

function codexTalk(record: Json, notes: boolean): { role: "user" | "assistant"; text: string; mirror?: true } | undefined {
  const payload = object(record.payload);
  const role = roleOf(payload.role);
  if (record.type === "response_item" && payload.type === "message" && role) {
    const text = contentText(payload.content, "codex", notes);
    if (text.trim() && !(role === "user" && codexInjected(text))) return { role, text };
  }
  if (record.type === "event_msg") {
    const kind = payload.type;
    const text = string(payload.message);
    if (kind === "user_message" && text.trim() && !codexInjected(text)) return { role: "user", text, mirror: true };
    if (kind === "agent_message" && text.trim()) return { role: "assistant", text, mirror: true };
  }
}

function claudeTalk(record: Json, notes: boolean): { role: "user" | "assistant"; text: string } | undefined {
  const role = roleOf(record.type);
  if (!role || record.isSidechain === true || record.isMeta === true || record.isApiErrorMessage === true
    || record.isCompactSummary === true) return undefined;
  const text = contentText(object(record.message).content, "claude", notes);
  return text.trim() ? { role, text } : undefined;
}

function composeEntry(
  provider: ExternalProvider, identity: string, title: string, cwd: string,
  updatedAt: number, location: Location,
): Entry {
  return { location, conversation: {
    id: opaqueId(provider, identity), provider, title: titleFrom(title) || PROVIDERS[provider] + " conversation",
    cwd: cwd && isAbsolute(cwd) ? cwd : undefined, updatedAt,
  } };
}

async function codexTitles(root: string) {
  const titles = new Map<string, { title: string; updatedAt: number }>();
  const index = await preview(root, join(root, "session_index.jsonl"), true).catch(() => []);
  for (const row of index) {
    if (string(row.id) && titleFrom(string(row.thread_name))) {
      titles.set(string(row.id), { title: string(row.thread_name), updatedAt: timestamp(row.updated_at) });
    }
  }
  return titles;
}

async function inspectFile(provider: "codex" | "claude", root: string, path: string, mtime: number,
  titles: Map<string, { title: string; updatedAt: number }>): Promise<Entry | undefined> {
  const head = await preview(root, path);
  if (provider === "codex") {
    const meta = object(head.find((row) => row.type === "session_meta")?.payload);
    const sessionId = string(meta.id) || string(meta.session_id);
    if (!sessionId || meta.thread_source === "subagent" || meta.thread_source === "guardian_review" || object(meta.source).subagent) return;
    const firstUser = head.map((row) => codexTalk(row, false)).find((msg) => msg?.role === "user");
    const indexed = titles.get(sessionId);
    return composeEntry(provider, sessionId, indexed?.title || firstUser?.text || "", string(meta.cwd),
      indexed?.updatedAt || mtime, { kind: provider, root, path });
  }
  const firstUser = head.find((row) => claudeTalk(row, false)?.role === "user");
  const metadata = firstUser ?? head.find((row) => string(row.sessionId) && string(row.cwd));
  if (!metadata || !string(metadata.sessionId)) return;
  const tail = await preview(root, path, true).catch(() => []);
  const customTitle = tail.findLast((row) => row.type === "custom-title" && string(row.customTitle));
  return composeEntry(provider, string(metadata.sessionId), string(customTitle?.customTitle) || (firstUser && claudeTalk(firstUser, false)?.text) || "",
    string(metadata.cwd), mtime, { kind: provider, root, path });
}

async function jsonCatalog(provider: "codex" | "claude", base: string) {
  const root = await realDirectory(base);
  if (!root) return { available: false, entries: [] as Entry[] };
  const folders = provider === "codex" ? ["sessions", "archived_sessions"] : ["projects"];
  const titles = provider === "codex" ? await codexTitles(root) : new Map<string, { title: string; updatedAt: number }>();
  const candidates = (await Promise.all(folders.map(async (folder) => {
    const dir = await realDirectory(join(root, folder));
    return dir && within(root, dir) ? fileCandidates(dir, ".jsonl", provider === "codex" ? 5 : 1) : [];
  }))).flat().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_DISCOVERED);
  const entries: Entry[] = [];
  for (let index = 0; index < candidates.length; index += 32) {
    const batch = await Promise.all(candidates.slice(index, index + 32).map(({ path, updatedAt }) =>
      inspectFile(provider, root, path, updatedAt, titles).catch(() => undefined)));
    for (const entry of batch) if (entry) entries.push(entry);
  }
  return { available: true, entries };
}

async function smallJson(root: string, path: string) {
  const file = await sourceFile(root, path);
  try {
    if ((await file.stat()).size > 4 * 1024 * 1024) return {};
    return json(await file.readFile("utf8"));
  } finally { await file.close(); }
}

async function openCodeCatalog(dirs: string[]) {
  let available = false;
  const entries: Entry[] = [];
  for (const dir of dirs) {
    const root = await realDirectory(dir);
    if (!root) continue;
    available = true;
    const path = await verifiedFile(root, join(root, "opencode.db")).catch(() => undefined);
    if (path) {
      let db: Database | undefined;
      try {
        db = new Database(path, { readonly: true });
        const rows = db.query(`SELECT id, title, directory, time_updated FROM session
          WHERE parent_id IS NULL AND EXISTS (SELECT 1 FROM message WHERE session_id=session.id)
          ORDER BY time_updated DESC LIMIT ?`).all(MAX_DISCOVERED) as Json[];
        for (const row of rows) {
          const sessionId = string(row.id);
          if (!safeKey(sessionId)) continue;
          entries.push(composeEntry("opencode", sessionId, string(row.title), string(row.directory),
            timestamp(row.time_updated), { kind: "opencode-db", root, path, sessionId }));
        }
      } catch { /* A missing/locked/newer schema does not hide other sources. */ }
      finally { db?.close(); }
    }
    const legacy = await realDirectory(join(root, "storage"));
    if (!legacy || !within(root, legacy)) continue;
    const candidates = await fileCandidates(join(legacy, "session"), ".json", 2);
    for (let index = 0; index < candidates.length; index += 32) {
      const batch = await Promise.all(candidates.slice(index, index + 32).map(async ({ path, updatedAt }) => {
        const row = await smallJson(legacy, path).catch(() => ({} as Json));
        const sessionId = string(row.id);
        if (!safeKey(sessionId) || row.parentID) return;
        return composeEntry("opencode", sessionId, string(row.title), string(row.directory),
          timestamp(object(row.time).updated, updatedAt), { kind: "opencode-legacy", root: legacy, sessionId });
      }));
      for (const entry of batch) if (entry) entries.push(entry);
    }
  }
  return { available, entries };
}

const safeKey = (key: string) => /^[a-z0-9_-]{1,200}$/i.test(key);

class Transcript {
  messages: HistoricMessage[] = [];
  private chars = 0;

  add(role: HistoricMessage["role"], text: string, createdAt: number, merge = false) {
    if (!text.trim()) return;
    this.chars += text.length;
    if (this.chars > MAX_HISTORY_CHARS || this.messages.length >= MAX_MESSAGES) {
      throw new Error("The conversation exceeds the supported import size.");
    }
    const previous = this.messages.at(-1);
    if (merge && previous?.role === role) {
      const lastNewline = previous.text.lastIndexOf("\n");
      const tail = lastNewline >= 0 ? previous.text.slice(lastNewline + 1) : previous.text;
      const folded = foldHistoricalNote(tail, text);
      if (folded) previous.text = (lastNewline >= 0 ? previous.text.slice(0, lastNewline + 1) : "") + folded;
      else previous.text += "\n" + text;
    } else this.messages.push({ role, text, createdAt });
  }
}

async function fileTranscript(location: Extract<Location, { kind: "codex" | "claude" }>, fallback: number) {
  const transcript = new Transcript();
  const mirrors = new Transcript();
  const seen = new Set<string>();
  let skippedRecord = false;
  let previousGroup = "";
  let time = 0;
  for await (const row of streamLog(location.root, location.path)) {
    if (row.type === "chorux:oversize") { skippedRecord = true; continue; }
    time = timestamp(row.timestamp, time || fallback);
    if (location.kind === "codex") {
      const message = codexTalk(row, true);
      if (message) {
        (message.mirror ? mirrors : transcript).add(message.role, message.text, time);
        continue;
      }
      const payload = object(row.payload);
      if (row.type === "response_item" && ["function_call", "custom_tool_call", "web_search_call", "image_generation_call"].includes(string(payload.type))) {
        transcript.add("assistant", historicalNote("tool used", string(payload.name) || string(payload.type)), time, true);
      }
    } else {
      const uuid = string(row.uuid);
      if (uuid && seen.has(uuid)) continue;
      if (uuid) seen.add(uuid);
      const message = claudeTalk(row, true);
      if (!message) continue;
      const group = message.role === "assistant" ? string(object(row.message).id) : "";
      transcript.add(message.role, message.text, time, Boolean(group && group === previousGroup));
      previousGroup = group;
    }
  }
  if (location.kind === "codex" && mirrors.messages.length) {
    const captured = new Set(transcript.messages
      .filter((message) => !message.text.startsWith("[Historical "))
      .map((message) => message.role));
    for (const fallbackMessage of mirrors.messages) {
      if (!captured.has(fallbackMessage.role)) transcript.add(fallbackMessage.role, fallbackMessage.text, fallbackMessage.createdAt);
    }
    transcript.messages.sort((a, b) => a.createdAt - b.createdAt);
  }
  if (skippedRecord) transcript.add("assistant", historicalNote("oversized record not copied"), time || fallback, true);
  return transcript.messages;
}

async function openCodeDbTranscript(location: Extract<Location, { kind: "opencode-db" }>, fallback: number) {
  const path = await verifiedFile(location.root, location.path);
  const db = new Database(path, { readonly: true });
  const result = new Transcript();
  try {
    const messages = db.query(`SELECT id, time_created, json_extract(data, '$.role') AS role FROM message
      WHERE session_id=? AND json_valid(data) AND json_extract(data,'$.role') IN ('user','assistant')
      ORDER BY time_created, id LIMIT ?`).all(location.sessionId, MAX_MESSAGES + 1) as Json[];
    if (messages.length > MAX_MESSAGES) throw new Error("The conversation exceeds the supported import size.");
    const parts = db.query(`SELECT json_extract(data, '$.type') AS type,
      CASE WHEN json_extract(data, '$.type') = 'text'
        AND length(json_extract(data, '$.text')) <= ? THEN json_extract(data, '$.text') END AS text,
      CASE WHEN json_extract(data, '$.type') = 'tool' THEN json_extract(data, '$.tool') END AS tool,
      json_extract(data, '$.synthetic') AS synthetic, json_extract(data, '$.ignored') AS ignored
      FROM part WHERE session_id = ? AND message_id = ? AND json_valid(data)
      AND json_extract(data,'$.type') IN ('text','tool','file','subtask')
      ORDER BY time_created, id LIMIT 1025`);
    for (const message of messages) {
      const role = roleOf(message.role);
      if (!role) continue;
      const pieces = (parts.all(MAX_LINE_CHARS, location.sessionId, string(message.id)) as Json[])
        .map((part) => ({ ...part, synthetic: !!part.synthetic, ignored: !!part.ignored } as Json));
      if (pieces.length > 1024) throw new Error("One message contains too many parts to import.");
      if (pieces.some((part) => part.type === "text" && part.text === null && !part.synthetic && !part.ignored)) {
        throw new Error("One message contains more text than this importer can safely load.");
      }
      result.add(role, contentText(pieces, "opencode", true), timestamp(message.time_created, fallback));
    }
    return result.messages;
  } finally { db.close(); }
}

async function openCodeLegacyTranscript(location: Extract<Location, { kind: "opencode-legacy" }>, fallback: number) {
  const readRows = async (path: string, max: number) => {
    const dir = await realDirectory(path);
    if (!dir || !within(location.root, dir)) return [];
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter((file) => file.isFile() && file.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name));
    if (files.length > max) throw new Error("The conversation exceeds the supported import size.");
    const rows: Json[] = [];
    for (const { name } of files) rows.push(await smallJson(location.root, join(dir, name)).catch(() => ({})));
    return rows;
  };
  const result = new Transcript();
  const messages = await readRows(join(location.root, "message", location.sessionId), MAX_MESSAGES);
  messages.sort((a, b) => timestamp(object(a.time).created) - timestamp(object(b.time).created));
  for (const message of messages) {
    const role = roleOf(message.role);
    const key = string(message.id);
    if (!role || !safeKey(key)) continue;
    const parts = await readRows(join(location.root, "part", key), 1024);
    result.add(role, contentText(parts, "opencode", true), timestamp(object(message.time).created, fallback));
  }
  return result.messages;
}

interface Catalog {
  sources: Array<{ provider: ExternalProvider; label: string; available: boolean }>;
  entries: Map<string, Entry>;
  readAt: number;
}

export class ExternalChatIndex {
  private saved?: Catalog;
  private loading?: Promise<Catalog>;

  constructor(private roots = externalChatRoots()) {}

  private async scan(): Promise<Catalog> {
    const [codex, claude, opencode] = await Promise.all([
      jsonCatalog("codex", this.roots.codex), jsonCatalog("claude", this.roots.claude), openCodeCatalog(this.roots.opencode),
    ]);
    const all = { codex, claude, opencode };
    const sources = (Object.keys(PROVIDERS) as ExternalProvider[]).map((provider) => ({
      provider, label: PROVIDERS[provider], available: all[provider].available,
    }));
    const entries = new Map<string, Entry>();
    for (const entry of Object.values(all).flatMap(({ entries }) => entries).sort((a, b) => b.conversation.updatedAt - a.conversation.updatedAt)) {
      if (!entries.has(entry.conversation.id)) entries.set(entry.conversation.id, entry);
    }
    return { sources, entries, readAt: Date.now() };
  }

  private catalog(force = false): Promise<Catalog> {
    if (!force && this.saved && Date.now() - this.saved.readAt < CATALOG_AGE) return Promise.resolve(this.saved);
    this.loading ??= this.scan().then((data) => this.saved = data).finally(() => { this.loading = undefined; });
    return this.loading;
  }

  async list(workspace?: string) {
    const { sources, entries } = await this.catalog();
    const target = workspace ? resolve(workspace) : undefined;
    const conversations = [...entries.values()].map(({ conversation }) => conversation)
      .filter((conversation) => !target || conversation.cwd === target);
    return { sources, conversations };
  }

  async read(opaque: string) {
    if (!/^(codex|claude|opencode):[a-f0-9]{32}$/.test(opaque)) return null;
    const entry = (await this.catalog()).entries.get(opaque);
    if (!entry) return null;
    const { conversation, location } = entry;
    const messages = location.kind === "opencode-db" ? await openCodeDbTranscript(location, conversation.updatedAt)
      : location.kind === "opencode-legacy" ? await openCodeLegacyTranscript(location, conversation.updatedAt)
      : await fileTranscript(location, conversation.updatedAt);
    return { conversation, messages };
  }
}

interface RouteDeps {
  storage: Storage;
  defaultCwd: () => string;
  sessionView: (session: Session) => Session;
  defaults?: () => { model?: string; effort?: Effort; meta?: Record<string, unknown> };
  onImported?: (session: Session) => void;
  index?: ExternalChatIndex;
}

export function createExternalChatRoutes(deps: RouteDeps) {
  const routes = new Hono();
  const index = deps.index ?? new ExternalChatIndex();
  routes.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (!isLocalHost(host) || (origin && !isLocalOrigin(origin)) || c.req.header("x-chorux-session-import") !== "1") {
      return c.json({ error: "Local request required." }, 403);
    }
    c.header("cache-control", "no-store");
    await next();
  });

  routes.get("/", async (c) => {
    const workspace = c.req.query("workspace");
    return c.json(await index.list(workspace && isAbsolute(workspace) ? workspace : undefined));
  });

  routes.post("/", async (c) => {
    const body = object(await c.req.json().catch(() => null));
    const opaque = string(body.id);
    if (!opaque || (body.workspace !== undefined && typeof body.workspace !== "string")) {
      return c.json({ error: "Choose a conversation to import." }, 400);
    }
    const override = string(body.workspace).trim();
    if (override && !isAbsolute(override)) return c.json({ error: "Choose an existing workspace folder." }, 400);
    const selected = override ? await realDirectory(override) : undefined;
    if (override && !selected) return c.json({ error: "The selected workspace folder no longer exists." }, 400);
    let source: Awaited<ReturnType<ExternalChatIndex["read"]>>;
    try { source = await index.read(opaque); }
    catch (err) {
      const message = err instanceof Error && /^(This history|One message|The conversation) /.test(err.message)
        ? err.message : "The original conversation could not be read. Refresh the list or close the source app and retry.";
      return c.json({ error: message }, 422);
    }
    if (!source) return c.json({ error: "That conversation is no longer available. Refresh the list and choose it again." }, 404);
    const { conversation, messages } = source;
    if (!messages.length) return c.json({ error: "This conversation has no supported messages to import." }, 422);
    const original = conversation.cwd ? await realDirectory(conversation.cwd) : undefined;
    const cwd = selected ?? original ?? deps.defaultCwd();

    // Use the copied content to distinguish a genuinely updated source from a repeated click or request retry.
    const fingerprint = createHash("sha256").update(opaque).update("\0").update(cwd);
    for (const message of messages) fingerprint.update("\0").update(JSON.stringify(message));
    const importKey = "external-import:" + fingerprint.digest("hex");
    const result = deps.storage.db.transaction(() => {
      const existing = deps.storage.getKV<undefined | string>(importKey, undefined);
      const prior = existing ? deps.storage.getSession(existing) : null;
      if (prior && !prior.meta.archived) return { session: prior, created: false };
      const defaults = deps.defaults?.() ?? {};
      const session = deps.storage.createSession({
        ...defaults, title: conversation.title, cwd,
        meta: { ...defaults.meta, externalImport: { provider: conversation.provider, sourceId: opaque } },
      });
      for (const message of messages) {
        const row: ChatMessage = {
          id: id("msg"), sessionId: session.id, role: message.role, createdAt: message.createdAt,
          parts: [{ type: "text", text: message.text }], meta: { importedFrom: conversation.provider },
        };
        deps.storage.appendMessage(row);
      }
      deps.storage.setKV(importKey, session.id);
      return { session, created: true };
    })();

    if (result.created) deps.onImported?.(result.session);
    return c.json({ session: deps.sessionView(result.session), importedMessages: messages.length }, result.created ? 201 : 200);
  });
  return routes;
}
