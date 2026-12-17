/*
 * Adapted from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * Disk-backed structured Agent Memory Repo: per-Bot MEMORY.md + [[topics]],
 * shared team/ memory, group/ memory, audit journal, secret guard, and re-add guard.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EMPTY_MAIN, MAIN_MEMORY_FILE, MEMORY_LIMITS, addLink, bodySize, cleanEntry, cleanTopic, entryId,
  formatEntry, insertEntry, isEmptyTopic, joinLines, looksSecret, matchEntries, newEntryId, parseMemory,
  promptEntry, readdMatch, removeLink, squash, type MemoryEntry,
} from "./memory-entries";
import { pickRecalled, rankEntries, type SearchableMemoryEntry } from "./memory-search";

export type MemoryScopeRef =
  | { kind: "bot"; botId: string }
  | { kind: "group"; groupId: string }
  | { kind: "team" };

export interface StoredMemoryView {
  scope: MemoryScopeRef;
  main: string;
  entries: Array<MemoryEntry & { id: string; topic?: string }>;
  topics: Array<{ name: string; entries: Array<MemoryEntry & { id: string; topic?: string }> }>;
}

interface JournalRecord {
  at: number;
  scope: string;
  op: "add" | "remove";
  id: string;
  text: string;
  topic?: string;
}

const READD_WINDOW_MS = 14 * 24 * 60 * 60_000;
const AUTO_RECALL_MAX = 5;

export class BotMemoryRepo {
  readonly root: string;

  constructor(rootDir: string) {
    this.root = rootDir;
    mkdirSync(rootDir, { recursive: true });
  }

  private scopeDir(scope: MemoryScopeRef): string {
    if (scope.kind === "bot") return join(this.root, "bots", scope.botId);
    if (scope.kind === "group") return join(this.root, "groups", scope.groupId);
    return join(this.root, "team");
  }

  private scopeKey(scope: MemoryScopeRef): string {
    if (scope.kind === "bot") return `bot:${scope.botId}`;
    if (scope.kind === "group") return `group:${scope.groupId}`;
    return "team";
  }

  private readRaw(file: string): string {
    if (!existsSync(file)) return "";
    try { return readFileSync(file, "utf8"); } catch { return ""; }
  }

  private writeSafe(dir: string, file: string, content: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, content, "utf8");
  }

  private journalFile(scope: MemoryScopeRef, isolated?: boolean): string {
    if (scope.kind === "bot" && isolated) {
      return join(this.scopeDir(scope), "journal.jsonl");
    }
    return join(this.root, "journal.jsonl");
  }

  private appendJournal(scope: MemoryScopeRef, rec: JournalRecord, isolated?: boolean): void {
    const file = this.journalFile(scope, isolated);
    mkdirSync(join(file, ".."), { recursive: true });
    try { appendFileSync(file, JSON.stringify(rec) + "\n", "utf8"); } catch { /* ignore */ }
  }

  private recentlyRemoved(scope: MemoryScopeRef, text: string, isolated?: boolean): boolean {
    const file = this.journalFile(scope, isolated);
    if (!existsSync(file)) return false;
    const cutoff = Date.now() - READD_WINDOW_MS;
    const key = this.scopeKey(scope);
    const lines = this.readRaw(file).trim().split("\n").slice(-500);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const rec = JSON.parse(lines[i]) as JournalRecord;
        if (rec.at < cutoff) break;
        if (rec.scope === key && rec.op === "remove" && readdMatch(text, rec.text)) return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  readScope(scope: MemoryScopeRef): StoredMemoryView {
    const dir = this.scopeDir(scope);
    const mainRaw = this.readRaw(join(dir, MAIN_MEMORY_FILE)) || EMPTY_MAIN;
    const mainParsed = parseMemory(mainRaw);
    const mainEntries = mainParsed.entries.map((entry) => ({ ...entry, id: entryId(entry) }));

    const topics: StoredMemoryView["topics"] = [];
    const allEntries: StoredMemoryView["entries"] = [...mainEntries];
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".md") || name === MAIN_MEMORY_FILE) continue;
        const topic = name.slice(0, -3);
        const parsed = parseMemory(this.readRaw(join(dir, name)));
        const entries = parsed.entries.map((entry) => ({ ...entry, id: entryId(entry), topic }));
        topics.push({ name: topic, entries });
        allEntries.push(...entries);
      }
    }
    return { scope, main: mainRaw, entries: allEntries, topics };
  }

  remember(
    scope: MemoryScopeRef,
    rawText: string,
    opts: { topic?: string; by?: string; source?: "bot" | "user"; isolated?: boolean; pinned?: boolean; until?: string } = {},
  ): { ok: true; id: string; text: string; topic?: string } | { ok: false; code: string; error: string } {
    const cleaned = cleanEntry(rawText);
    if (!cleaned) return { ok: false, code: "memory/empty", error: "Nothing to remember — write a concise factual note." };
    if (cleaned.length > MEMORY_LIMITS.entry) {
      return { ok: false, code: "memory/refused", error: `Memory entries are at most ${MEMORY_LIMITS.entry} characters (got ${cleaned.length}).` };
    }
    if (looksSecret(cleaned)) {
      return { ok: false, code: "memory/refused", error: "Secrets, API keys, tokens, and passwords cannot be stored in Markdown memory." };
    }
    const source = opts.source ?? "bot";
    if (source !== "user" && this.recentlyRemoved(scope, cleaned, opts.isolated)) {
      return { ok: false, code: "memory/recent-removal", error: "This fact was recently removed by the user; do not silently re-add it." };
    }

    const dir = this.scopeDir(scope);
    const topic = opts.topic ? cleanTopic(opts.topic) : undefined;
    if (opts.topic && !topic) {
      return { ok: false, code: "memory/refused", error: `Invalid topic name "${opts.topic}". Use 1-48 letters/numbers/dashes.` };
    }

    const existingAll = this.readScope(scope).entries;
    const duplicate = existingAll.find((e) => squash(e.text) === squash(cleaned));
    if (duplicate) {
      return { ok: true, id: duplicate.id, text: duplicate.text, topic: duplicate.topic };
    }

    const id = newEntryId(existingAll);
    const added = new Date().toISOString().slice(0, 10);
    const formatted = formatEntry(cleaned, {
      id,
      added,
      ...(opts.by ? { by: opts.by } : {}),
      ...(opts.pinned ? { pinned: "1" } : {}),
      ...(opts.until ? { until: opts.until } : {}),
    });

    const mainFile = join(dir, MAIN_MEMORY_FILE);
    const mainContent = this.readRaw(mainFile) || EMPTY_MAIN;
    const mainParsed = parseMemory(mainContent);

    if (topic) {
      const topicFile = join(dir, `${topic}.md`);
      const topicRaw = this.readRaw(topicFile) || `# ${topic}\n`;
      const topicParsed = parseMemory(topicRaw);
      if (bodySize(topicParsed) + cleaned.length > MEMORY_LIMITS.topic) {
        return { ok: false, code: "memory/refused", error: `Topic "${topic}" has reached its size limit.` };
      }
      this.writeSafe(dir, topicFile, joinLines(insertEntry(topicParsed.lines, formatted)));
      if (!mainParsed.links.includes(topic)) {
        this.writeSafe(dir, mainFile, joinLines(addLink(mainParsed.lines, topic)));
      }
    } else {
      const limit = scope.kind === "group" ? MEMORY_LIMITS.group : scope.kind === "team" ? MEMORY_LIMITS.team : MEMORY_LIMITS.bot;
      if (bodySize(mainParsed) + cleaned.length > limit) {
        return { ok: false, code: "memory/refused", error: "MEMORY.md is full — pass a `topic` name to store details under [[topic]]." };
      }
      this.writeSafe(dir, mainFile, joinLines(insertEntry(mainParsed.lines, formatted)));
    }

    this.appendJournal(scope, { at: Date.now(), scope: this.scopeKey(scope), op: "add", id, text: cleaned, ...(topic ? { topic } : {}) }, opts.isolated);
    return { ok: true, id, text: cleaned, ...(topic ? { topic } : {}) };
  }

  forget(
    scope: MemoryScopeRef,
    query: string,
    opts: { topic?: string; isolated?: boolean } = {},
  ): { ok: true; removed: Array<{ id: string; text: string; topic?: string }> } | { ok: false; code: string; error: string } {
    const dir = this.scopeDir(scope);
    const view = this.readScope(scope);
    const topicFilter = opts.topic ? cleanTopic(opts.topic) : undefined;
    const candidates = topicFilter
      ? view.entries.filter((e) => e.topic === topicFilter)
      : view.entries;
    const matched = matchEntries(candidates, query);
    if (matched.length === 0) {
      return { ok: false, code: "memory/no-match", error: `No memory entry matched "${query}".` };
    }
    if (matched.length > 3 && !/^[0-9a-f]{4,6}$/i.test(query.trim())) {
      return {
        ok: false,
        code: "memory/ambiguous",
        error: `Matched ${matched.length} entries; pass the 4-char entry id instead:\n${matched.slice(0, 6).map((m) => `- [${m.id}] ${m.text}`).join("\n")}`,
      };
    }

    const removeByFile = new Map<string, Set<number>>();
    for (const hit of matched) {
      const fileName = hit.topic ? `${hit.topic}.md` : MAIN_MEMORY_FILE;
      const set = removeByFile.get(fileName) ?? new Set<number>();
      set.add(hit.line);
      removeByFile.set(fileName, set);
      this.appendJournal(scope, { at: Date.now(), scope: this.scopeKey(scope), op: "remove", id: hit.id, text: hit.text, ...(hit.topic ? { topic: hit.topic } : {}) }, opts.isolated);
    }

    const removedTopics: string[] = [];
    for (const [fileName, lineSet] of removeByFile.entries()) {
      const path = join(dir, fileName);
      const parsed = parseMemory(this.readRaw(path));
      const kept = parsed.lines.filter((_, idx) => !lineSet.has(idx));
      if (fileName !== MAIN_MEMORY_FILE && isEmptyTopic(kept)) {
        try { unlinkSync(path); } catch { /* ignore */ }
        removedTopics.push(fileName.slice(0, -3));
      } else {
        this.writeSafe(dir, path, joinLines(kept));
      }
    }
    if (removedTopics.length > 0) {
      const mainPath = join(dir, MAIN_MEMORY_FILE);
      let mainLines = parseMemory(this.readRaw(mainPath) || EMPTY_MAIN).lines;
      for (const topic of removedTopics) mainLines = removeLink(mainLines, topic);
      this.writeSafe(dir, mainPath, joinLines(mainLines));
    }
    return { ok: true, removed: matched.map((m) => ({ id: m.id, text: m.text, topic: m.topic })) };
  }

  recall(scopes: MemoryScopeRef[], query: string, limit = 15): Array<SearchableMemoryEntry & { id: string; scope: string }> {
    const pool: Array<SearchableMemoryEntry & { id: string; scope: string }> = [];
    for (const scope of scopes) {
      const view = this.readScope(scope);
      const label = this.scopeKey(scope);
      for (const entry of view.entries) {
        pool.push({ ...entry, scope: label });
      }
    }
    if (!query.trim()) return pool.slice(0, limit);
    return rankEntries(pool, query).slice(0, limit).map((hit) => hit.entry);
  }

  renderStableForPrompt(input: {
    botId: string;
    groupId?: string;
    isolated?: boolean;
  }): string {
    const sections: string[] = [];
    const own = this.readScope({ kind: "bot", botId: input.botId });
    const ownMain = own.entries.filter((e) => !e.topic);
    if (ownMain.length > 0 || own.topics.length > 0) {
      sections.push("### Persistent bot memory (MEMORY.md)");
      if (ownMain.length > 0) sections.push(ownMain.map(promptEntry).join("\n"));
      if (own.topics.length > 0) sections.push(`Topic files available via BotRecall: ${own.topics.map((t) => `[[${t.name}]] (${t.entries.length})`).join(", ")}`);
    }

    if (!input.isolated) {
      const team = this.readScope({ kind: "team" });
      const teamMain = team.entries.filter((e) => !e.topic);
      if (teamMain.length > 0) {
        sections.push("### Shared team memory\n" + teamMain.map(promptEntry).join("\n"));
      }
    }

    if (input.groupId) {
      const group = this.readScope({ kind: "group", groupId: input.groupId });
      const groupMain = group.entries.filter((e) => !e.topic);
      if (groupMain.length > 0) {
        sections.push("### Group chat memory\n" + groupMain.map(promptEntry).join("\n"));
      }
    }
    return sections.join("\n\n");
  }

  renderRecallForPrompt(input: {
    botId: string;
    groupId?: string;
    query?: string;
  }): string {
    if (!input.query?.trim()) return "";
    const own = this.readScope({ kind: "bot", botId: input.botId });
    const topicPool: Array<SearchableMemoryEntry & { id: string; scope: string }> = [];
    for (const t of own.topics) for (const e of t.entries) topicPool.push({ ...e, scope: "bot" });
    if (input.groupId) {
      for (const t of this.readScope({ kind: "group", groupId: input.groupId }).topics) {
        for (const e of t.entries) topicPool.push({ ...e, scope: "group" });
      }
    }
    const hits = pickRecalled(rankEntries(topicPool, input.query), AUTO_RECALL_MAX, input.query);
    if (hits.length === 0) return "";
    return "### Auto-recalled relevant notes\n"
      + hits.map((h) => `- [${h.entry.id}${h.entry.topic ? ` · [[${h.entry.topic}]]` : ""}] ${h.entry.text}`).join("\n");
  }

  renderForPrompt(input: {
    botId: string;
    groupId?: string;
    isolated?: boolean;
    query?: string;
  }): string {
    return [
      this.renderStableForPrompt(input),
      this.renderRecallForPrompt(input),
    ].filter(Boolean).join("\n\n");
  }
}
