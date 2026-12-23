import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type AutomationInput, type AutomationRow, type AutomationStatePatch,
  type ChatMessage, type ChiefBriefRecord, type ChiefFeedback, type ChiefItemKind, type ChiefItemPriority, type ChiefItemRecord, type ChiefItemStatus,
  type CredentialEntryPublic, type GoalContract, type InboxItemRecord, type InboxItemStatus,
  type Session, type SessionDialogDigest, type TaskRecord, type WatcherKind, type WatcherRecord,
  type Effort, now, id, redactValue, sliceSafeUtf16,
} from "@chorux/core";

export interface Checkpoint {
  id: string;
  sessionId: string;
  turn: number;
  label: string;
  commit: string;
  patch: string;
  createdAt: number;
}

export interface ToolCallRecord {
  id: string;
  sessionId: string;
  messageId?: string;
  name: string;
  input: unknown;
  output?: unknown;
  risk: string;
  status: "running" | "ok" | "error" | "denied";
  logPath?: string;
  startedAt: number;
  endedAt?: number;
}

export interface RunJournalEntry {
  sequence: number;
  version: 1;
  sessionId: string;
  runId?: string;
  type: "turn.start" | "turn.end" | "work.updated" | "run.summary";
  turn?: number;
  state?: string;
  at: number;
}

interface Row { [k: string]: unknown }

const parse = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== "string") return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};

export class Storage {
  readonly db: Database;
  private ftsAvailable = false;

  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA cache_size = -65536;");
    this.db.exec("PRAGMA wal_autocheckpoint = 2000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.migrate();
    if (path !== ":memory:") {
      try { chmodSync(path, 0o600); } catch { /* ignore on filesystems without POSIX perms */ }
    }
    this.db.function("chorux_fold", (value: string | null) => value?.toLocaleLowerCase() ?? "");
  }

  private migrate(): void {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        effort TEXT NOT NULL DEFAULT 'auto', model TEXT, meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
        parts TEXT NOT NULL, created_at INTEGER NOT NULL, turn INTEGER, meta TEXT,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT, name TEXT NOT NULL,
        input TEXT, output TEXT, risk TEXT, status TEXT, log_path TEXT,
        started_at INTEGER NOT NULL, ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_status ON tool_calls(session_id, status, started_at);
      CREATE TABLE IF NOT EXISTS file_state (
        session_id TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL, read_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, path)
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER NOT NULL,
        label TEXT NOT NULL, git_ref TEXT NOT NULL, patch TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
        dependencies TEXT NOT NULL DEFAULT '[]', assigned_agent TEXT, notes TEXT NOT NULL DEFAULT '',
        files TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, condition TEXT NOT NULL,
        verify_command TEXT, max_turns INTEGER NOT NULL, max_budget_usd REAL NOT NULL,
        state TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 0, spent_usd REAL NOT NULL DEFAULT 0,
        last_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, text TEXT NOT NULL,
        source TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflows (
        name TEXT PRIMARY KEY, script TEXT NOT NULL, description TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
        schedule_kind TEXT NOT NULL, schedule_time TEXT NOT NULL DEFAULT '09:00', cron TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, precheck TEXT, reuse_session INTEGER NOT NULL DEFAULT 1,
        model TEXT, effort TEXT, pinned_session_id TEXT,
        last_run_at INTEGER NOT NULL DEFAULT 0, last_outcome TEXT, last_error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_sequence (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        reserved_through INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO event_sequence VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS run_journal (
        sequence INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        entry TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_run_journal_session ON run_journal(session_id, sequence);
      CREATE TABLE IF NOT EXISTS run_operations (
        session_id TEXT NOT NULL, assistant_id TEXT NOT NULL, call_id TEXT NOT NULL,
        name TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
        mutating INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0, receipt TEXT,
        PRIMARY KEY(session_id, assistant_id, call_id),
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_operations_pending ON run_operations(session_id) WHERE delivered=0;
      CREATE INDEX IF NOT EXISTS idx_operations_uncertain ON run_operations(session_id, name, fingerprint) WHERE state='unknown';
      CREATE TABLE IF NOT EXISTS usage_accounts (
        provider_id TEXT NOT NULL, session_id TEXT NOT NULL, day TEXT NOT NULL,
        tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        ts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(provider_id, session_id, day)
      );
      CREATE TABLE IF NOT EXISTS usage (
        session_id TEXT NOT NULL, day TEXT NOT NULL, tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(session_id, day)
      );
      CREATE TABLE IF NOT EXISTS credentials (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        domains TEXT NOT NULL DEFAULT '[]',
        username TEXT NOT NULL DEFAULT '',
        has_password INTEGER NOT NULL DEFAULT 0,
        has_totp INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        bot_id TEXT,
        interval_sec INTEGER NOT NULL DEFAULT 300,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_run INTEGER NOT NULL DEFAULT 0,
        prompt_template TEXT,
        last_checked_at INTEGER,
        last_hash TEXT,
        last_seen_id TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox_items (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        watcher_id TEXT,
        bot_id TEXT,
        session_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        url TEXT,
        status TEXT NOT NULL DEFAULT 'unread',
        payload TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_items(status, created_at DESC);
      CREATE TABLE IF NOT EXISTS runs (
        work_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        context_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS nodes (
        work_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        output_ref TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(work_id, step_id)
      );
      CREATE TABLE IF NOT EXISTS effects (
        operation_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        logical_key TEXT NOT NULL,
        intent_digest TEXT NOT NULL,
        state TEXT NOT NULL,
        receipt_ref TEXT,
        account_id TEXT,
        idempotency_key TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_effects_active_logical
        ON effects(work_id, logical_key) WHERE state IN ('prepared', 'dispatching');
      CREATE INDEX IF NOT EXISTS idx_effects_work_logical
        ON effects(work_id, logical_key, state);
      CREATE TABLE IF NOT EXISTS events (
        work_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        safe_payload TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY(work_id, seq)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        base_version INTEGER,
        digest TEXT NOT NULL,
        location TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(id, version)
      );
      CREATE TABLE IF NOT EXISTS chief_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'today',
        status TEXT NOT NULL DEFAULT 'needs_you',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        proposed_action TEXT,
        source_session_id TEXT,
        source_session_title TEXT,
        source_bot_id TEXT,
        assigned_bot_id TEXT,
        work_session_id TEXT,
        dedupe_key TEXT NOT NULL UNIQUE,
        feedback TEXT,
        snooze_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_chief_items_status ON chief_items(status, priority, updated_at DESC);
      CREATE TABLE IF NOT EXISTS chief_briefs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        headline TEXT NOT NULL,
        body_markdown TEXT NOT NULL,
        item_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chief_briefs_created ON chief_briefs(created_at DESC);
    `);
    const columns = this.db.query(`PRAGMA table_info(usage)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "cached_tokens")) {
      this.db.exec(`ALTER TABLE usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!columns.some((c) => c.name === "ts")) {
      this.db.exec(`ALTER TABLE usage ADD COLUMN ts INTEGER NOT NULL DEFAULT 0;`);
    }
    const usageAccountColumns = this.db.query(`PRAGMA table_info(usage_accounts)`).all() as Array<{ name: string }>;
    if (!usageAccountColumns.some((c) => c.name === "requests")) {
      this.db.exec(`ALTER TABLE usage_accounts ADD COLUMN requests INTEGER NOT NULL DEFAULT 0;`);
    }
    const automationColumns = this.db.query(`PRAGMA table_info(automations)`).all() as Array<{ name: string }>;
    if (!automationColumns.some((c) => c.name === "provider_id")) {
      this.db.exec(`ALTER TABLE automations ADD COLUMN provider_id TEXT;`);
    }
    if (!automationColumns.some((c) => c.name === "webhook_secret")) {
      this.db.exec(`ALTER TABLE automations ADD COLUMN webhook_secret TEXT;`);
    }
    // Ultracode is a per-message action, never a sticky session effort.
    this.db.query(`UPDATE sessions SET effort='high' WHERE effort='ultracode'`).run();
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          message_id UNINDEXED,
          session_id UNINDEXED,
          body,
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE IF NOT EXISTS search_index_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          backfilled INTEGER NOT NULL DEFAULT 0,
          last_rowid INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO search_index_state (singleton, backfilled, last_rowid) VALUES (1, 0, 0);
      `);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
  }

  reserveEventSequences(count: number): number {
    const row = this.db.query<{ reserved_through: number }, [number]>(`
      UPDATE event_sequence SET reserved_through=reserved_through+?
      WHERE singleton=1 RETURNING reserved_through
    `).get(count);
    if (!row) throw new Error("Event sequence reservation is missing.");
    return row.reserved_through;
  }

  appendRunJournal(entry: RunJournalEntry): void {
    this.db.query(`INSERT INTO run_journal(sequence, session_id, entry)
      SELECT ?, id, ? FROM sessions WHERE id=?`).run(entry.sequence, JSON.stringify(entry), entry.sessionId);
  }

  listRunJournal(sessionId: string, after: number, limit = 500): RunJournalEntry[] {
    const rows = this.db.query<{ entry: string }, [string, number, number]>(
      "SELECT entry FROM run_journal WHERE session_id=? AND sequence>? ORDER BY sequence LIMIT ?",
    ).all(sessionId, after, limit);
    return rows.map(({ entry }) => JSON.parse(entry) as RunJournalEntry);
  }

  pruneRunJournal(): void {
    this.db.query(`DELETE FROM run_journal WHERE sequence <= (
      SELECT sequence FROM run_journal ORDER BY sequence DESC LIMIT 1 OFFSET 10000
    )`).run();
  }

  /* ------------------------------- sessions ------------------------------ */

  createSession(input: { title?: string; cwd: string; effort?: Effort; model?: string; meta?: Record<string, unknown> }): Session {
    const s: Session = {
      id: id("ses"), title: input.title ?? "New session", cwd: input.cwd,
      createdAt: now(), updatedAt: now(), effort: input.effort ?? "auto",
      model: input.model, meta: input.meta ?? {},
    };
    this.db.query(`INSERT INTO sessions (id,title,cwd,created_at,updated_at,effort,model,meta)
      VALUES (?,?,?,?,?,?,?,?)`).run(s.id, s.title, s.cwd, s.createdAt, s.updatedAt, s.effort, s.model ?? null, JSON.stringify(s.meta));
    return s;
  }

  getSession(sessionId: string): Session | null {
    const r = this.db.query(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as Row | null;
    if (!r) return null;
    return {
      id: String(r.id), title: String(r.title), cwd: String(r.cwd),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
      effort: String(r.effort) as Effort, model: r.model ? String(r.model) : undefined,
      meta: parse(String(r.meta), {}),
    };
  }

  listSessions(limit = 100, options?: { visible?: boolean; started?: boolean }): Session[] {
    const visible = options?.visible ? `
      AND coalesce(json_extract(meta, '$.hidden'), 0) = 0
      AND coalesce(json_extract(meta, '$.archived'), 0) = 0
      AND coalesce(json_extract(meta, '$.draft'), 0) = 0` : "";
    const started = options?.started ? `
      AND (title NOT IN ('New session', 'Welcome to Chorux')
        OR EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id))` : "";
    const rows = this.db.query(`SELECT * FROM sessions WHERE 1=1 ${visible} ${started} ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Row[];
    return rows.map((r) => ({
      id: String(r.id), title: String(r.title), cwd: String(r.cwd),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
      effort: String(r.effort) as Effort, model: r.model ? String(r.model) : undefined,
      meta: parse(String(r.meta), {}),
    }));
  }

  updateSession(sessionId: string, patch: Partial<Pick<Session, "title" | "effort" | "model" | "cwd" | "meta">>): Session | null {
    const s = this.getSession(sessionId);
    if (!s) return null;
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = { ...s, ...clean, updatedAt: now() };
    this.db.query(`UPDATE sessions SET title=?,cwd=?,updated_at=?,effort=?,model=?,meta=? WHERE id=?`)
      .run(next.title, next.cwd, next.updatedAt, next.effort, next.model ?? null, JSON.stringify(next.meta), sessionId);
    return next;
  }

  touchSession(sessionId: string): void {
    this.db.query(`UPDATE sessions SET updated_at=? WHERE id=?`).run(now(), sessionId);
  }

  deleteSession(sessionId: string): void {
    if (this.ftsAvailable) {
      this.db.query(`DELETE FROM messages_fts WHERE session_id=?`).run(sessionId);
    }
    this.db.query(`DELETE FROM sessions WHERE id=?`).run(sessionId);
  }

  /* ------------------------------- messages ------------------------------ */

  private indexMessageFts(m: Pick<ChatMessage, "id" | "sessionId" | "parts" | "meta">): void {
    if (!this.ftsAvailable) return;
    this.db.query(`DELETE FROM messages_fts WHERE message_id=?`).run(m.id);
    if (m.meta?.hidden) return;
    const body = m.parts
      .filter((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0)
      .map((p) => (p as { text: string }).text)
      .join("\n")
      .trim();
    if (!body) return;
    this.db.query(`INSERT INTO messages_fts (message_id, session_id, body) VALUES (?,?,?)`).run(m.id, m.sessionId, body);
  }

  /** Incrementally index pre-existing messages in bounded batches without blocking queries. */
  backfillSearchBatch(batchSize = 500): { indexed: number; done: boolean } {
    if (!this.ftsAvailable) return { indexed: 0, done: true };
    const state = this.db.query(`SELECT backfilled, last_rowid FROM search_index_state WHERE singleton=1`)
      .get() as { backfilled: number; last_rowid: number } | null;
    if (state?.backfilled === 1) return { indexed: 0, done: true };
    const afterRowId = state?.last_rowid ?? 0;
    const rows = this.db.query(`
      SELECT m.rowid AS rid, m.id, m.session_id, m.parts, m.meta
      FROM messages m
      WHERE m.rowid > ?
      ORDER BY m.rowid ASC
      LIMIT ?
    `).all(afterRowId, batchSize) as Array<{ rid: number; id: string; session_id: string; parts: string; meta: string | null }>;
    if (rows.length === 0) {
      this.db.query(`UPDATE search_index_state SET backfilled=1 WHERE singleton=1`).run();
      return { indexed: 0, done: true };
    }
    let lastRid = afterRowId;
    this.db.transaction(() => {
      for (const r of rows) {
        lastRid = r.rid;
        this.indexMessageFts({
          id: r.id,
          sessionId: r.session_id,
          parts: parse(r.parts, []),
          meta: r.meta ? parse(r.meta, {}) : undefined,
        });
      }
      const done = rows.length < batchSize ? 1 : 0;
      this.db.query(`UPDATE search_index_state SET backfilled=?, last_rowid=? WHERE singleton=1`).run(done, lastRid);
    })();
    return { indexed: rows.length, done: rows.length < batchSize };
  }

  appendMessage(m: ChatMessage): void {
    this.db.query(`INSERT OR REPLACE INTO messages (id,session_id,role,parts,created_at,turn,meta)
      VALUES (?,?,?,?,?,?,?)`).run(
      m.id, m.sessionId, m.role, JSON.stringify(m.parts), m.createdAt, m.turn ?? null,
      m.meta ? JSON.stringify(m.meta) : null,
    );
    this.indexMessageFts(m);
    this.touchSession(m.sessionId);
  }

  listMessages(sessionId: string, limit = 5000): ChatMessage[] {
    const rows = this.db.query(`SELECT * FROM messages WHERE session_id=? ORDER BY created_at, rowid LIMIT ?`)
      .all(sessionId, limit) as Row[];
    return rows.map((row) => this.messageFromRow(row));
  }

  private messageFromRow(r: Row): ChatMessage {
    return {
      id: String(r.id), sessionId: String(r.session_id), role: String(r.role) as ChatMessage["role"],
      parts: parse(String(r.parts), []), createdAt: Number(r.created_at),
      turn: r.turn === null ? undefined : Number(r.turn),
      meta: r.meta ? parse(String(r.meta), {}) : undefined,
    };
  }

  assistantMessageCount(sessionId: string): number {
    return (this.db.query("SELECT count(*) AS count FROM messages WHERE session_id=? AND role='assistant'").get(sessionId) as { count: number }).count;
  }

  getMessage(sessionId: string, messageId: string): ChatMessage | null {
    const row = this.db.query("SELECT * FROM messages WHERE session_id=? AND id=?").get(sessionId, messageId) as Row | null;
    return row ? this.messageFromRow(row) : null;
  }

  /** Indexed tail scan returning up to `limit` newest messages in chronological order. */
  listRecentMessages(
    sessionId: string,
    limit: number,
    opts?: { includeHidden?: boolean; includeToolResults?: boolean },
  ): ChatMessage[] {
    const cap = Math.max(1, Math.min(5000, Math.floor(limit)));
    const whereHidden = opts?.includeHidden ? "" : "AND coalesce(json_extract(meta,'$.hidden'),0)=0";
    const whereTools = opts?.includeToolResults ? "" : "AND coalesce(json_extract(meta,'$.kind'),'')!='tool_results'";
    const rows = this.db.query(`
      SELECT * FROM messages
      WHERE session_id=? ${whereHidden} ${whereTools}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(sessionId, cap) as Row[];
    return rows.reverse().map((row) => this.messageFromRow(row));
  }

  countAssistantMessagesSince(sessionId: string, sinceMs: number): number {
    const row = this.db.query(
      "SELECT count(*) AS count FROM messages WHERE session_id=? AND role='assistant' AND created_at>=?",
    ).get(sessionId, sinceMs) as { count: number } | null;
    return Number(row?.count ?? 0);
  }

  listMessagesSince(sessionId: string, at: number): ChatMessage[] {
    return (this.db.query("SELECT * FROM messages WHERE session_id=? AND created_at>? ORDER BY created_at, rowid")
      .all(sessionId, at) as Row[]).map((r) => this.messageFromRow(r));
  }

  lastMessageId(sessionId: string): string | undefined {
    const row = this.db.query("SELECT id FROM messages WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(sessionId) as { id: string } | null;
    return row?.id;
  }

  /** Order equal timestamps by insertion so a checkpoint never drops a new message. */
  listMessagesAfter(sessionId: string, messageId: string): ChatMessage[] | null {
    const anchor = this.db.query("SELECT created_at, rowid AS seq FROM messages WHERE session_id=? AND id=?")
      .get(sessionId, messageId) as { created_at: number; seq: number } | null;
    if (!anchor) return null;
    return (this.db.query("SELECT * FROM messages WHERE session_id=? AND (created_at, rowid) > (?,?) ORDER BY created_at, rowid")
      .all(sessionId, anchor.created_at, anchor.seq) as Row[]).map((row) => this.messageFromRow(row));
  }

  messagePage(sessionId: string, limit: number, before?: string, through?: string, around?: string) {
    const marker = before ?? through ?? around;
    const anchor = marker ? this.db.query(`SELECT created_at, rowid AS seq FROM messages WHERE session_id=? AND id=?
      ${around ? "AND coalesce(json_extract(meta,'$.hidden'),0)=0" : ""}`).get(sessionId, marker) as { created_at: number; seq: number } | null : null;
    if (marker && !anchor) return null;
    if (around && anchor) {
      const newer = this.db.query(`SELECT * FROM messages WHERE session_id=? AND coalesce(json_extract(meta,'$.hidden'),0)=0
        AND (created_at, rowid) >= (?,?) ORDER BY created_at, rowid LIMIT ?`).all(
        sessionId, anchor.created_at, anchor.seq, Math.max(1, Math.floor(limit / 2)),
      ) as Row[];
      const remaining = limit - newer.length;
      const older = this.db.query(`SELECT * FROM messages WHERE session_id=? AND coalesce(json_extract(meta,'$.hidden'),0)=0
        AND (created_at, rowid) < (?,?) ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(
        sessionId, anchor.created_at, anchor.seq, remaining + 1,
      ) as Row[];
      const messages = [...older.slice(0, remaining).reverse(), ...newer].map((row) => this.messageFromRow(row));
      return { messages, before: older.length > remaining ? messages[0]?.id : undefined };
    }
    const rows = this.db.query(`SELECT * FROM messages
      WHERE session_id=? AND coalesce(json_extract(meta,'$.hidden'),0)=0
      ${anchor ? `AND (created_at, rowid) ${before ? "<" : "<="} (?,?)` : ""}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(
        sessionId, ...(anchor ? [anchor.created_at, anchor.seq] : []), limit + 1,
      ) as Row[];
    const messages = rows.slice(0, limit).reverse().map((r) => this.messageFromRow(r));
    return { messages, before: rows.length > limit ? messages[0]?.id : undefined };
  }

  pinnedMessages(sessionId: string) {
    return this.db.query(`SELECT m.id, m.role,
      (SELECT substr(p.value ->> '$.text', 1, 90) FROM json_each(m.parts) p WHERE p.value ->> '$.type'='text' LIMIT 1) AS title
      FROM messages m WHERE m.session_id=? AND json_extract(m.meta, '$.pinned')=1 AND coalesce(json_extract(m.meta, '$.hidden'),0)=0
      ORDER BY created_at, rowid`).all(sessionId) as Array<{ id: string; role: ChatMessage["role"]; title: string | null }>;
  }

  searchConversation(query: string, limit = 24, workspace?: "harness" | "bots") {
    const scope = workspace === "bots" ? 1 : workspace === "harness" ? 0 : null;
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return [];

    const ftsTokens = normalized.match(/[\p{L}\p{N}_]{2,}/gu);
    if (this.ftsAvailable && ftsTokens && ftsTokens.length > 0 && normalized.length >= 3) {
      let guard = 0;
      while (guard++ < 10) {
        const { done } = this.backfillSearchBatch(500);
        if (done) break;
      }
      const state = this.db.query(`SELECT backfilled FROM search_index_state WHERE singleton=1`)
        .get() as { backfilled: number } | null;
      if (state?.backfilled === 1) {
        const ftsExpr = ftsTokens.map((t) => `"${t.replace(/"/g, "\"\"")}"*`).join(" AND ");
        try {
          const rows = this.db.query(`
            SELECT s.id AS sessionId, m.id AS messageId, s.title, s.cwd, f.body AS body
            FROM messages_fts f
            JOIN messages m ON m.id = f.message_id AND m.session_id = f.session_id
            JOIN sessions s ON s.id = f.session_id
            WHERE messages_fts MATCH ?
              AND coalesce(json_extract(s.meta,'$.hidden'),0)=0
              AND coalesce(json_extract(s.meta,'$.archived'),0)=0
              AND (? IS NULL OR (coalesce(json_extract(s.meta, '$.kind') = 'bot', 0)
                OR coalesce(json_type(s.meta, '$.botId') = 'text', 0)) = ?)
              AND coalesce(json_extract(m.meta,'$.hidden'),0)=0
              AND instr(chorux_fold(f.body), ?) > 0
            ORDER BY m.created_at DESC
            LIMIT ?
          `).all(ftsExpr, scope, scope, normalized, limit) as Array<{
            sessionId: string; messageId: string; title: string; cwd: string; body: string;
          }>;
          return rows.map((row) => {
            const idx = row.body.toLocaleLowerCase().indexOf(normalized);
            const start = Math.max(0, idx - 35);
            const snippet = sliceSafeUtf16(row.body.slice(start), 150);
            return {
              sessionId: row.sessionId,
              messageId: row.messageId,
              title: row.title,
              cwd: row.cwd,
              snippet,
            };
          });
        } catch { /* fallback to full scan if malformed query */ }
      }
    }

    const fallbackRows = this.db.query(`SELECT s.id AS sessionId, m.id AS messageId, s.title, s.cwd,
      substr(p.value ->> '$.text', max(1, instr(chorux_fold(p.value ->> '$.text'), ?) - 35), 150) AS snippet
      FROM messages m JOIN sessions s ON s.id=m.session_id
      JOIN json_each(m.parts) p ON p.value ->> '$.type' = 'text'
      WHERE coalesce(json_extract(s.meta,'$.hidden'),0)=0
        AND coalesce(json_extract(s.meta,'$.archived'),0)=0
        AND (? IS NULL OR (coalesce(json_extract(s.meta, '$.kind') = 'bot', 0)
          OR coalesce(json_type(s.meta, '$.botId') = 'text', 0)) = ?)
        AND coalesce(json_extract(m.meta,'$.hidden'),0)=0
        AND instr(chorux_fold(p.value ->> '$.text'), ?) > 0
      GROUP BY m.id ORDER BY m.created_at DESC LIMIT ?`).all(normalized, scope, scope, normalized, limit) as Array<{
        sessionId: string; messageId: string; title: string; cwd: string; snippet: string;
      }>;
    return fallbackRows.map((row) => ({ ...row, snippet: sliceSafeUtf16(row.snippet, 150) }));
  }

  replaceMessages(sessionId: string, messages: ChatMessage[]): void {
    const tx = this.db.transaction(() => {
      if (this.ftsAvailable) {
        this.db.query(`DELETE FROM messages_fts WHERE session_id=?`).run(sessionId);
      }
      this.db.query(`DELETE FROM messages WHERE session_id=?`).run(sessionId);
      for (const m of messages) {
        this.db.query(`INSERT INTO messages (id,session_id,role,parts,created_at,turn,meta)
          VALUES (?,?,?,?,?,?,?)`).run(
          m.id, m.sessionId, m.role, JSON.stringify(m.parts), m.createdAt, m.turn ?? null,
          m.meta ? JSON.stringify(m.meta) : null,
        );
        this.indexMessageFts(m);
      }
    });
    tx();
  }

  /* ------------------------------ tool calls ----------------------------- */

  /**
   * Boot-time janitor: rows marked "running" can only be stale — a restart
   * killed their loops. Without this, sessions resurrect them as ghost
   * live tools that look like a hang.
   */
  failRunningToolCalls(reason = "interrupted by restart"): number {
    const info = this.db.query(
      `UPDATE tool_calls SET status='error', output=COALESCE(output, ?), ended_at=? WHERE status='running'`,
    ).run(JSON.stringify({ content: reason }), now());
    return info.changes ?? 0;
  }

  startToolCall(rec: Omit<ToolCallRecord, "startedAt" | "status"> & { startedAt?: number }): void {
    const safeInput = redactValue(rec.input ?? null);
    const safeOutput = rec.output === undefined ? null : JSON.stringify(redactValue(rec.output));
    this.db.query(`INSERT OR REPLACE INTO tool_calls (id,session_id,message_id,name,input,output,risk,status,log_path,started_at,ended_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      rec.id, rec.sessionId, rec.messageId ?? null, rec.name, JSON.stringify(safeInput),
      safeOutput, rec.risk, "running",
      rec.logPath ?? null, rec.startedAt ?? now(), null,
    );
  }

  endToolCall(callId: string, status: ToolCallRecord["status"], output?: unknown, logPath?: string): void {
    const safeOutput = output === undefined ? null : JSON.stringify(redactValue(output));
    this.db.query(`UPDATE tool_calls SET status=?, output=?, log_path=COALESCE(?,log_path), ended_at=? WHERE id=?`)
      .run(status, safeOutput, logPath ?? null, now(), callId);
  }

  listToolCalls(sessionId: string, limit = 1000): ToolCallRecord[] {
    const rows = this.db.query(`SELECT * FROM tool_calls WHERE session_id=? ORDER BY started_at ASC LIMIT ?`)
      .all(sessionId, limit) as Row[];
    return rows.map((r) => ({
      id: String(r.id), sessionId: String(r.session_id), messageId: r.message_id ? String(r.message_id) : undefined,
      name: String(r.name), input: parse(String(r.input), null), output: r.output ? parse(String(r.output), null) : undefined,
      risk: String(r.risk ?? ""), status: String(r.status) as ToolCallRecord["status"],
      logPath: r.log_path ? String(r.log_path) : undefined, startedAt: Number(r.started_at),
      endedAt: r.ended_at ? Number(r.ended_at) : undefined,
    }));
  }

  runningToolCalls(sessionId: string): ToolCallRecord[] {
    const rows = this.db.query("SELECT * FROM tool_calls WHERE session_id=? AND status='running' ORDER BY started_at")
      .all(sessionId) as Row[];
    return rows.map((r) => ({
      id: String(r.id), sessionId, name: String(r.name), input: parse(r.input, null),
      risk: String(r.risk ?? ""), status: "running", startedAt: Number(r.started_at),
    }));
  }

  toolInput(sessionId: string, callId: string): unknown {
    const row = this.db.query("SELECT input FROM tool_calls WHERE session_id=? AND id=?").get(sessionId, callId) as Row | null;
    return parse(row?.input, null);
  }

  /** Batch-load recorded tool inputs for a session (or specific call ids) to avoid N+1 reads. */
  toolInputsMap(sessionId: string, callIds?: readonly string[]): Map<string, unknown> {
    const out = new Map<string, unknown>();
    if (callIds && callIds.length === 0) return out;
    if (!callIds) {
      const rows = this.db.query("SELECT id, input FROM tool_calls WHERE session_id=?").all(sessionId) as Array<{ id: string; input: string | null }>;
      for (const row of rows) out.set(String(row.id), parse(row.input, null));
      return out;
    }
    const unique = [...new Set(callIds)];
    for (let i = 0; i < unique.length; i += 400) {
      const batch = unique.slice(i, i + 400);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.db.query(
        `SELECT id, input FROM tool_calls WHERE session_id=? AND id IN (${placeholders})`,
      ).all(sessionId, ...batch) as Array<{ id: string; input: string | null }>;
      for (const row of rows) out.set(String(row.id), parse(row.input, null));
    }
    return out;
  }

  /* ------------------------------- file state ----------------------------- */

  recordRead(sessionId: string, path: string, sha: string, mtimeMs: number): void {
    this.db.query(`INSERT INTO file_state (session_id,path,sha,mtime_ms,read_at) VALUES (?,?,?,?,?)
      ON CONFLICT(session_id,path) DO UPDATE SET sha=excluded.sha, mtime_ms=excluded.mtime_ms, read_at=excluded.read_at`)
      .run(sessionId, path, sha, mtimeMs, now());
  }

  getRead(sessionId: string, path: string): { sha: string; mtimeMs: number; readAt: number } | null {
    const r = this.db.query(`SELECT sha,mtime_ms,read_at FROM file_state WHERE session_id=? AND path=?`)
      .get(sessionId, path) as Row | null;
    if (!r) return null;
    return { sha: String(r.sha), mtimeMs: Number(r.mtime_ms), readAt: Number(r.read_at) };
  }

  listReads(sessionId: string): Array<{ path: string; sha: string; readAt: number }> {
    const rows = this.db.query(`SELECT path,sha,read_at FROM file_state WHERE session_id=? ORDER BY read_at DESC`)
      .all(sessionId) as Row[];
    return rows.map((r) => ({ path: String(r.path), sha: String(r.sha), readAt: Number(r.read_at) }));
  }

  /* ------------------------------ checkpoints ----------------------------- */

  addCheckpoint(cp: Checkpoint): void {
    this.db.query(`INSERT INTO checkpoints (id,session_id,turn,label,git_ref,patch,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(cp.id, cp.sessionId, cp.turn, cp.label, cp.commit, cp.patch, cp.createdAt);
  }

  listCheckpoints(sessionId: string): Checkpoint[] {
    const rows = this.db.query(`SELECT * FROM checkpoints WHERE session_id=? ORDER BY created_at DESC`)
      .all(sessionId) as Row[];
    return rows.map((r) => ({
      id: String(r.id), sessionId: String(r.session_id), turn: Number(r.turn),
      label: String(r.label), commit: String(r.git_ref), patch: String(r.patch ?? ""), createdAt: Number(r.created_at),
    }));
  }

  getCheckpoint(checkpointId: string): Checkpoint | null {
    const r = this.db.query(`SELECT * FROM checkpoints WHERE id=?`).get(checkpointId) as Row | null;
    if (!r) return null;
    return {
      id: String(r.id), sessionId: String(r.session_id), turn: Number(r.turn), label: String(r.label),
      commit: String(r.git_ref), patch: String(r.patch ?? ""), createdAt: Number(r.created_at),
    };
  }

  /* --------------------------------- tasks -------------------------------- */

  createTask(t: Omit<TaskRecord, "createdAt" | "updatedAt">): TaskRecord {
    const rec: TaskRecord = { ...t, createdAt: now(), updatedAt: now() };
    this.db.query(`INSERT INTO tasks (id,session_id,title,description,status,dependencies,assigned_agent,notes,files,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      rec.id, rec.sessionId, rec.title, rec.description, rec.status, JSON.stringify(rec.dependencies),
      rec.assignedAgent ?? null, rec.notes, JSON.stringify(rec.files), rec.createdAt, rec.updatedAt,
    );
    return rec;
  }

  getTask(taskId: string): TaskRecord | null {
    const r = this.db.query(`SELECT * FROM tasks WHERE id=?`).get(taskId) as Row | null;
    return r ? this.rowToTask(r) : null;
  }

  listTasks(sessionId: string): TaskRecord[] {
    return (this.db.query(`SELECT * FROM tasks WHERE session_id=? ORDER BY created_at ASC`).all(sessionId) as Row[])
      .map((r) => this.rowToTask(r));
  }

  updateTask(taskId: string, patch: Partial<TaskRecord>): TaskRecord | null {
    const t = this.getTask(taskId);
    if (!t) return null;
    const n = { ...t, ...patch, updatedAt: now() };
    this.db.query(`UPDATE tasks SET title=?,description=?,status=?,dependencies=?,assigned_agent=?,notes=?,files=?,updated_at=? WHERE id=?`)
      .run(n.title, n.description, n.status, JSON.stringify(n.dependencies), n.assignedAgent ?? null,
        n.notes, JSON.stringify(n.files), n.updatedAt, taskId);
    return n;
  }

  private rowToTask(r: Row): TaskRecord {
    return {
      id: String(r.id), sessionId: String(r.session_id), title: String(r.title),
      description: String(r.description), status: String(r.status) as TaskRecord["status"],
      dependencies: parse(String(r.dependencies), []), assignedAgent: r.assigned_agent ? String(r.assigned_agent) : undefined,
      notes: String(r.notes), files: parse(String(r.files), []),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  /* --------------------------------- goals -------------------------------- */

  createGoal(g: Omit<GoalContract, "createdAt" | "updatedAt">): GoalContract {
    const rec: GoalContract = { ...g, createdAt: now(), updatedAt: now() };
    this.db.query(`INSERT INTO goals (id,session_id,condition,verify_command,max_turns,max_budget_usd,state,turns,spent_usd,last_reason,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      rec.id, rec.sessionId, rec.condition, rec.verifyCommand ?? null, rec.maxTurns, rec.maxBudgetUsd,
      rec.state, rec.turns, rec.spentUsd, rec.lastReason ?? null, rec.createdAt, rec.updatedAt,
    );
    return rec;
  }

  updateGoal(goalId: string, patch: Partial<GoalContract>): GoalContract | null {
    const g = this.getGoal(goalId);
    if (!g) return null;
    const n = { ...g, ...patch, updatedAt: now() };
    this.db.query(`UPDATE goals SET condition=?,verify_command=?,max_turns=?,max_budget_usd=?,state=?,turns=?,spent_usd=?,last_reason=?,updated_at=? WHERE id=?`)
      .run(n.condition, n.verifyCommand ?? null, n.maxTurns, n.maxBudgetUsd, n.state, n.turns, n.spentUsd,
        n.lastReason ?? null, n.updatedAt, goalId);
    return n;
  }

  getGoal(goalId: string): GoalContract | null {
    const r = this.db.query(`SELECT * FROM goals WHERE id=?`).get(goalId) as Row | null;
    return r ? this.rowToGoal(r) : null;
  }

  activeGoal(sessionId: string): GoalContract | null {
    const r = this.db.query(`SELECT * FROM goals WHERE session_id=? AND state IN ('pursuing','paused') ORDER BY created_at DESC LIMIT 1`)
      .get(sessionId) as Row | null;
    return r ? this.rowToGoal(r) : null;
  }

  latestGoal(sessionId: string): GoalContract | null {
    const r = this.db.query(`SELECT * FROM goals WHERE session_id=? ORDER BY created_at DESC LIMIT 1`)
      .get(sessionId) as Row | null;
    return r ? this.rowToGoal(r) : null;
  }

  listGoalsByState(state: GoalContract["state"]): GoalContract[] {
    const rows = this.db.query(`SELECT * FROM goals WHERE state=? ORDER BY updated_at ASC`).all(state) as Row[];
    return rows.map((r) => this.rowToGoal(r));
  }

  private rowToGoal(r: Row): GoalContract {
    return {
      id: String(r.id), sessionId: String(r.session_id), condition: String(r.condition),
      verifyCommand: r.verify_command ? String(r.verify_command) : undefined,
      maxTurns: Number(r.max_turns), maxBudgetUsd: Number(r.max_budget_usd),
      state: String(r.state) as GoalContract["state"], turns: Number(r.turns), spentUsd: Number(r.spent_usd),
      lastReason: r.last_reason ? String(r.last_reason) : undefined,
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  /* -------------------------------- memory -------------------------------- */

  addMemory(text: string, opts: { scope?: string; source?: string } = {}): void {
    this.db.query(`INSERT INTO memory (id,scope,text,source,created_at) VALUES (?,?,?,?,?)`)
      .run(id("mem"), opts.scope ?? "project", text, opts.source ?? null, now());
  }

  searchMemory(query: string, limit = 20): Array<{ text: string; scope: string; createdAt: number }> {
    const like = `%${query.replace(/[%_]/g, "")}%`;
    const rows = this.db.query(`SELECT text,scope,created_at FROM memory WHERE text LIKE ? ORDER BY created_at DESC LIMIT ?`)
      .all(like, limit) as Row[];
    return rows.map((r) => ({ text: String(r.text), scope: String(r.scope), createdAt: Number(r.created_at) }));
  }

  listMemory(limit = 100): Array<{ text: string; scope: string; createdAt: number }> {
    const rows = this.db.query(`SELECT text,scope,created_at FROM memory ORDER BY created_at DESC LIMIT ?`).all(limit) as Row[];
    return rows.map((r) => ({ text: String(r.text), scope: String(r.scope), createdAt: Number(r.created_at) }));
  }

  pruneMemory(keep: number): number {
    const res = this.db.query(`DELETE FROM memory WHERE id NOT IN (SELECT id FROM memory ORDER BY created_at DESC LIMIT ?)`).run(keep);
    return res.changes;
  }

  /* ------------------------------- workflows ------------------------------- */

  saveWorkflow(name: string, script: string, description?: string): void {
    this.db.query(`INSERT INTO workflows (name,script,description,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET script=excluded.script, description=excluded.description, updated_at=excluded.updated_at`)
      .run(name, script, description ?? null, now());
  }

  getWorkflow(name: string): { name: string; script: string; description?: string } | null {
    const r = this.db.query(`SELECT * FROM workflows WHERE name=?`).get(name) as Row | null;
    if (!r) return null;
    return { name: String(r.name), script: String(r.script), description: r.description ? String(r.description) : undefined };
  }

  listWorkflows(): Array<{ name: string; description?: string; updatedAt: number }> {
    return (this.db.query(`SELECT name,description,updated_at FROM workflows ORDER BY name`).all() as Row[])
      .map((r) => ({ name: String(r.name), description: r.description ? String(r.description) : undefined, updatedAt: Number(r.updated_at) }));
  }

  /* ------------------------------ automations ----------------------------- */

  listAutomations(): AutomationRow[] {
    return (this.db.query(`SELECT * FROM automations ORDER BY created_at ASC`).all() as Row[])
      .map((r) => this.rowToAutomation(r));
  }

  getAutomation(id: string): AutomationRow | null {
    const r = this.db.query(`SELECT * FROM automations WHERE id=?`).get(id) as Row | null;
    return r ? this.rowToAutomation(r) : null;
  }

  /** Insert or update by id; new rows get id("aut") and fresh state fields. */
  saveAutomation(input: AutomationInput): AutomationRow {
    const existing = input.id ? this.getAutomation(input.id) : null;
    const at = now();
    const rec: AutomationRow = {
      id: existing?.id ?? input.id ?? id("aut"),
      name: input.name,
      cwd: input.cwd,
      prompt: input.prompt,
      scheduleKind: input.scheduleKind,
      scheduleTime: input.scheduleTime,
      cron: input.cron !== undefined ? input.cron : existing?.cron ?? null,
      enabled: input.enabled !== undefined ? input.enabled : existing?.enabled ?? true,
      precheck: input.precheck !== undefined ? input.precheck : existing?.precheck ?? null,
      reuseSession: input.reuseSession !== undefined ? input.reuseSession : existing?.reuseSession ?? true,
      model: input.model !== undefined ? input.model : existing?.model ?? null,
      providerId: input.providerId !== undefined ? input.providerId : existing?.providerId ?? null,
      effort: input.effort !== undefined ? input.effort : existing?.effort ?? null,
      webhookSecret: input.webhookSecret !== undefined ? input.webhookSecret : existing?.webhookSecret ?? null,
      pinnedSessionId: existing?.pinnedSessionId ?? null,
      lastRunAt: existing?.lastRunAt ?? 0,
      lastOutcome: existing?.lastOutcome ?? null,
      lastError: existing?.lastError ?? null,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    if (existing) {
      this.db.query(`UPDATE automations SET name=?,cwd=?,prompt=?,schedule_kind=?,schedule_time=?,cron=?,
        enabled=?,precheck=?,reuse_session=?,model=?,provider_id=?,effort=?,webhook_secret=?,updated_at=? WHERE id=?`)
        .run(rec.name, rec.cwd, rec.prompt, rec.scheduleKind, rec.scheduleTime, rec.cron,
          rec.enabled ? 1 : 0, rec.precheck, rec.reuseSession ? 1 : 0, rec.model, rec.providerId ?? null, rec.effort,
          rec.webhookSecret ?? null, rec.updatedAt, rec.id);
    } else {
      this.db.query(`INSERT INTO automations (id,name,cwd,prompt,schedule_kind,schedule_time,cron,enabled,precheck,
        reuse_session,model,provider_id,effort,webhook_secret,pinned_session_id,last_run_at,last_outcome,last_error,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(rec.id, rec.name, rec.cwd, rec.prompt, rec.scheduleKind, rec.scheduleTime, rec.cron,
          rec.enabled ? 1 : 0, rec.precheck, rec.reuseSession ? 1 : 0, rec.model, rec.providerId ?? null, rec.effort,
          rec.webhookSecret ?? null, rec.pinnedSessionId, rec.lastRunAt, rec.lastOutcome, rec.lastError, rec.createdAt, rec.updatedAt);
    }
    return rec;
  }

  deleteAutomation(id: string): void {
    this.db.query(`DELETE FROM automations WHERE id=?`).run(id);
    this.deleteKV("bot:mission:v1:" + id);
  }

  /** Runner-owned state writes (pins, outcomes); never touches config fields. */
  updateAutomationState(id: string, patch: AutomationStatePatch): void {
    const a = this.getAutomation(id);
    if (!a) return;
    const next = {
      pinnedSessionId: patch.pinnedSessionId !== undefined ? patch.pinnedSessionId : a.pinnedSessionId,
      lastRunAt: patch.lastRunAt !== undefined ? patch.lastRunAt : a.lastRunAt,
      lastOutcome: patch.lastOutcome !== undefined ? patch.lastOutcome : a.lastOutcome,
      lastError: patch.lastError !== undefined ? patch.lastError : a.lastError,
    };
    this.db.query(`UPDATE automations SET pinned_session_id=?,last_run_at=?,last_outcome=?,last_error=? WHERE id=?`)
      .run(next.pinnedSessionId, next.lastRunAt, next.lastOutcome, next.lastError, id);
  }

  private rowToAutomation(r: Row): AutomationRow {
    return {
      id: String(r.id), name: String(r.name), cwd: String(r.cwd), prompt: String(r.prompt),
      scheduleKind: String(r.schedule_kind) as AutomationRow["scheduleKind"],
      scheduleTime: String(r.schedule_time ?? "09:00"),
      cron: r.cron ? String(r.cron) : null,
      enabled: Number(r.enabled) !== 0,
      precheck: r.precheck ? String(r.precheck) : null,
      reuseSession: Number(r.reuse_session) !== 0,
      model: r.model ? String(r.model) : null,
      providerId: r.provider_id ? String(r.provider_id) : null,
      effort: r.effort ? (String(r.effort) as AutomationRow["effort"]) : null,
      webhookSecret: r.webhook_secret ? String(r.webhook_secret) : null,
      pinnedSessionId: r.pinned_session_id ? String(r.pinned_session_id) : null,
      lastRunAt: Number(r.last_run_at ?? 0),
      lastOutcome: r.last_outcome ? (String(r.last_outcome) as AutomationRow["lastOutcome"]) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }

  /* ---------------------------------- kv ---------------------------------- */

  setKV(key: string, value: unknown): void {
    this.db.query(`INSERT INTO kv (key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(key, JSON.stringify(value), now());
  }

  getKV<T>(key: string, fallback: T): T {
    const r = this.db.query(`SELECT value FROM kv WHERE key=?`).get(key) as Row | null;
    return r ? parse(String(r.value), fallback) : fallback;
  }

  deleteKV(key: string): void {
    this.db.query(`DELETE FROM kv WHERE key=?`).run(key);
  }

  listKVByPrefix<T>(prefix: string): Array<{ key: string; value: T; updatedAt: number }> {
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    const rows = this.db.query(`SELECT key,value,updated_at FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY updated_at ASC`)
      .all(`${escaped}%`) as Row[];
    return rows.map((r) => ({
      key: String(r.key),
      value: parse(String(r.value), undefined as unknown as T),
      updatedAt: Number(r.updated_at),
    }));
  }

  /* --------------------------------- usage -------------------------------- */

  addUsage(sessionId: string, tokensIn: number, tokensOut: number, costUsd = 0, cachedTokens = 0, providerId = "default"): void {
    const day = new Date().toISOString().slice(0, 10);
    this.db.query(`INSERT INTO usage (session_id,day,tokens_in,tokens_out,cached_tokens,cost_usd,ts) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(session_id,day) DO UPDATE SET tokens_in=tokens_in+excluded.tokens_in,
        tokens_out=tokens_out+excluded.tokens_out, cached_tokens=cached_tokens+excluded.cached_tokens,
        cost_usd=cost_usd+excluded.cost_usd, ts=excluded.ts`)
      .run(sessionId, day, tokensIn, tokensOut, cachedTokens, costUsd, now());
    this.db.query(`INSERT INTO usage_accounts (provider_id,session_id,day,tokens_in,tokens_out,cached_tokens,cost_usd,requests,ts)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(provider_id,session_id,day) DO UPDATE SET tokens_in=tokens_in+excluded.tokens_in,
      tokens_out=tokens_out+excluded.tokens_out,cached_tokens=cached_tokens+excluded.cached_tokens,
      cost_usd=cost_usd+excluded.cost_usd,requests=requests+excluded.requests,ts=excluded.ts`)
      .run(providerId, sessionId, day, tokensIn, tokensOut, cachedTokens, costUsd, 1, now());
  }

  usageByAccount(sinceMs = 24 * 60 * 60_000): Record<string, { tokens: number; costUsd: number }> {
    const rows = this.db.query(`SELECT provider_id, SUM(MAX(tokens_in, cached_tokens) + tokens_out) AS tokens, SUM(cost_usd) AS cost
      FROM usage_accounts WHERE ts >= ? GROUP BY provider_id`).all(Date.now() - sinceMs) as Array<{ provider_id: string; tokens: number; cost: number }>;
    return Object.fromEntries(rows.map((row) => [row.provider_id, { tokens: Number(row.tokens), costUsd: Number(row.cost) }]));
  }

  usageByAccountDetailed(sinceMs = 24 * 60 * 60_000): Record<string, { tokens: number; costUsd: number; requests: number }> {
    const rows = this.db.query(`SELECT provider_id, SUM(MAX(tokens_in, cached_tokens) + tokens_out) AS tokens, SUM(cost_usd) AS cost, SUM(requests) AS requests
      FROM usage_accounts WHERE ts >= ? GROUP BY provider_id`).all(Date.now() - sinceMs) as Array<{ provider_id: string; tokens: number; cost: number; requests: number }>;
    return Object.fromEntries(rows.map((row) => [row.provider_id, { tokens: Number(row.tokens), costUsd: Number(row.cost), requests: Number(row.requests ?? 0) }]));
  }

  /** Tokens actually billed in the last `windowMs` (cache hits included at face value). */
  usageWindow(windowMs: number): { tokens: number; costUsd: number } {
    const since = now() - windowMs;
    const row = this.db.query(
      `SELECT SUM(MAX(tokens_in, cached_tokens) + tokens_out) t, SUM(cost_usd) c FROM usage WHERE ts >= ?`,
    ).get(since) as { t?: number | null; c?: number | null } | null;
    return { tokens: Number(row?.t ?? 0), costUsd: Number(row?.c ?? 0) };
  }

  /** Aggregate today's usage (UTC day key matching addUsage) across all accounts. */
  todayUsage(): { tokens: number; costUsd: number; requests: number } {
    const day = new Date().toISOString().slice(0, 10);
    const row = this.db.query(
      `SELECT SUM(MAX(tokens_in, cached_tokens) + tokens_out) t, SUM(cost_usd) c, SUM(requests) r
       FROM usage_accounts WHERE day = ?`,
    ).get(day) as { t?: number | null; c?: number | null; r?: number | null } | null;
    return {
      tokens: Number(row?.t ?? 0),
      costUsd: Number(row?.c ?? 0),
      requests: Number(row?.r ?? 0),
    };
  }

  /** Top token/spend sessions over the given lookback window. */
  topSpenders(limit = 6, sinceMs = 7 * 24 * 3_600_000): Array<{
    sessionId: string;
    title: string;
    tokens: number;
    costUsd: number;
    requests: number;
  }> {
    const since = now() - sinceMs;
    const rows = this.db.query(
      `SELECT u.session_id AS sessionId,
              COALESCE(s.title, u.session_id) AS title,
              SUM(MAX(u.tokens_in, u.cached_tokens) + u.tokens_out) AS tokens,
              SUM(u.cost_usd) AS costUsd,
              SUM(u.requests) AS requests
       FROM usage_accounts u
       LEFT JOIN sessions s ON s.id = u.session_id
       WHERE u.ts >= ?
       GROUP BY u.session_id
       ORDER BY costUsd DESC, tokens DESC
       LIMIT ?`,
    ).all(since, limit) as Array<{
      sessionId: string;
      title: string;
      tokens: number | null;
      costUsd: number | null;
      requests: number | null;
    }>;
    return rows.map((r) => ({
      sessionId: r.sessionId,
      title: r.title,
      tokens: Number(r.tokens ?? 0),
      costUsd: Number(r.costUsd ?? 0),
      requests: Number(r.requests ?? 0),
    }));
  }

  sessionUsage(sessionId: string): { tokensIn: number; tokensOut: number; cachedTokens: number; costUsd: number } {
    const r = this.db.query(`SELECT SUM(tokens_in) a, SUM(tokens_out) b, SUM(cached_tokens) ct, SUM(cost_usd) c FROM usage WHERE session_id=?`)
      .get(sessionId) as Row | null;
    return {
      tokensIn: Number(r?.a ?? 0), tokensOut: Number(r?.b ?? 0),
      cachedTokens: Number(r?.ct ?? 0), costUsd: Number(r?.c ?? 0),
    };
  }

  /** Aggregate local activity for the welcome dashboard. */
  stats(days = 182): {
    sessions: number; projects: number; messages: number; toolCalls: number;
    tokensIn: number; tokensOut: number; cachedTokens: number;
    daily: Array<{ day: string; tokens: number; cached: number }>;
    projectList: Array<{ cwd: string; sessions: number; updatedAt: number; tokens: number }>;
    lastProject?: string;
    lastSessionId?: string;
  } {
    const visible = this.db.query(`SELECT * FROM sessions WHERE COALESCE(json_extract(meta,'$.hidden'),0)=0`).all() as Row[];
    const usageBySession = new Map<string, number>();
    const perSessionRows = this.db.query(`SELECT session_id, COALESCE(SUM(tokens_in+tokens_out), 0) AS total FROM usage GROUP BY session_id`).all() as Array<{ session_id: string; total: number }>;
    for (const u of perSessionRows) usageBySession.set(String(u.session_id), Number(u.total ?? 0));
    const projectMap = new Map<string, { cwd: string; sessions: number; updatedAt: number; tokens: number }>();
    let lastProject: string | undefined;
    let lastSessionId: string | undefined;
    let lastUpdated = 0;
    for (const row of visible) {
      const sid = String(row.id);
      const cwd = String(row.cwd);
      const updated = Number(row.updated_at);
      const p = projectMap.get(cwd) ?? { cwd, sessions: 0, updatedAt: 0, tokens: 0 };
      p.sessions++;
      p.updatedAt = Math.max(p.updatedAt, updated);
      p.tokens += usageBySession.get(sid) ?? 0;
      projectMap.set(cwd, p);
      if (updated > lastUpdated) { lastUpdated = updated; lastProject = cwd; lastSessionId = sid; }
    }
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const dailyRows = this.db.query(`SELECT day, SUM(tokens_in+tokens_out) tokens, SUM(cached_tokens) cached
      FROM usage WHERE day >= ? GROUP BY day ORDER BY day`).all(since) as Row[];
    const total = this.db.query(`SELECT SUM(tokens_in) a, SUM(tokens_out) b, SUM(cached_tokens) c FROM usage`).get() as Row | null;
    const messageCount = this.db.query(`SELECT COUNT(*) n FROM messages`).get() as Row | null;
    const toolCount = this.db.query(`SELECT COUNT(*) n FROM tool_calls`).get() as Row | null;
    return {
      sessions: visible.length,
      projects: projectMap.size,
      messages: Number(messageCount?.n ?? 0),
      toolCalls: Number(toolCount?.n ?? 0),
      tokensIn: Number(total?.a ?? 0),
      tokensOut: Number(total?.b ?? 0),
      cachedTokens: Number(total?.c ?? 0),
      daily: dailyRows.map((r) => ({ day: String(r.day), tokens: Number(r.tokens ?? 0), cached: Number(r.cached ?? 0) })),
      projectList: [...projectMap.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      lastProject,
      lastSessionId,
    };
  }

  /** Clone a conversation into a new fork. Messages get fresh ids. */
  /** Update a message's meta (pinned chapters, reactions, etc). */
  updateMessageMeta(sessionId: string, messageId: string, meta: Record<string, unknown>): ChatMessage | null {
    const current = this.getMessage(sessionId, messageId);
    if (!current) return null;
    const nextMeta = { ...(current.meta ?? {}), ...meta };
    this.db.query(`UPDATE messages SET meta=? WHERE id=? AND session_id=?`).run(JSON.stringify(nextMeta), messageId, sessionId);
    const updated: ChatMessage = { ...current, meta: nextMeta };
    this.indexMessageFts(updated);
    return updated;
  }

  /** Edit a user message and drop everything after it — the chat restarts here. */
  editMessageAndTruncate(sessionId: string, messageId: string, text: string): ChatMessage | null {
    const message = this.getMessage(sessionId, messageId);
    if (!message) return null;
    const parts: ChatMessage["parts"] = message.parts.filter((p) => p.type !== "text");
    if (text.trim()) parts.unshift({ type: "text", text });
    this.db.query(`UPDATE messages SET parts=? WHERE id=? AND session_id=?`).run(JSON.stringify(parts), messageId, sessionId);
    const updated: ChatMessage = { ...message, parts };
    this.indexMessageFts(updated);
    this.truncateMessagesAfter(sessionId, { messageId, inclusive: false });
    return updated;
  }

  /** Fork a conversation ending at a specific message. */
  forkSessionAtMessage(sourceId: string, messageId: string, title?: string): Session | null {
    const source = this.getSession(sourceId);
    const anchor = source
      ? this.db.query(`SELECT created_at, rowid AS seq FROM messages WHERE session_id=? AND id=?`)
          .get(sourceId, messageId) as { created_at: number; seq: number } | null
      : null;
    if (!source || !anchor) return null;
    const {
      unread: _unread, lastStatus: _lastStatus, lastFinishedAt: _lastFinishedAt,
      archived: _archived, archivedAt: _archivedAt, readAt: _readAt,
      ...forkMeta
    } = source.meta;
    const fork = this.createSession({
      cwd: source.cwd,
      title: title ?? `${source.title} · branch`,
      effort: source.effort,
      model: source.model,
      meta: {
        ...forkMeta,
        parentSessionId: sourceId,
        forkedFrom: sourceId,
        forkedFromMessage: messageId,
        kind: "fork",
        hidden: false,
      },
    });
    const rows = this.db.query(`
      SELECT * FROM messages WHERE session_id=? AND (created_at, rowid) <= (?,?)
      ORDER BY created_at ASC, rowid ASC
    `).all(sourceId, anchor.created_at, anchor.seq) as Row[];
    let copiedCount = 0;
    for (const row of rows) {
      const message = this.messageFromRow(row);
      this.appendMessage({
        ...message,
        id: id("msg"),
        sessionId: fork.id,
        meta: { ...(message.meta ?? {}), forkedFromMessage: message.id },
      });
      copiedCount++;
    }
    this.updateSession(fork.id, { meta: { ...fork.meta, forkedMessages: copiedCount } });
    return this.getSession(fork.id);
  }

  forkSession(sourceId: string, title?: string): Session | null {
    const source = this.getSession(sourceId);
    if (!source) return null;
    const {
      unread: _unread, lastStatus: _lastStatus, lastFinishedAt: _lastFinishedAt,
      archived: _archived, archivedAt: _archivedAt, readAt: _readAt,
      ...forkMeta
    } = source.meta;
    const fork = this.createSession({
      cwd: source.cwd,
      title: title ?? `${source.title} (fork)`,
      effort: source.effort,
      model: source.model,
      meta: {
        ...forkMeta,
        parentSessionId: sourceId,
        forkedFrom: sourceId,
        kind: "fork",
        hidden: false,
      },
    });
    let copiedCount = 0;
    for (const message of this.listMessages(sourceId)) {
      this.appendMessage({
        ...message,
        id: id("msg"),
        sessionId: fork.id,
        meta: { ...(message.meta ?? {}), forkedFromMessage: message.id },
      });
      copiedCount++;
    }
    this.updateSession(fork.id, { meta: { ...fork.meta, forkedMessages: copiedCount } });
    return this.getSession(fork.id);
  }

  /** Truncate messages created after a target timestamp/message for /rewind. */
  truncateMessagesAfter(sessionId: string, opts: { messageId?: string; afterCreatedAt?: number; inclusive?: boolean }): number {
    let cutoff = opts.afterCreatedAt;
    let targetRowId: number | undefined;
    if (opts.messageId) {
      const row = this.db.query(`SELECT rowid, created_at FROM messages WHERE id=? AND session_id=?`)
        .get(opts.messageId, sessionId) as { rowid?: number; created_at?: number } | null;
      if (!row || row.created_at === undefined) return 0;
      cutoff = Number(row.created_at);
      targetRowId = Number(row.rowid ?? 0);
    }
    if (cutoff === undefined) return 0;

    const existing = this.db.query(`SELECT rowid, id, created_at FROM messages WHERE session_id=? ORDER BY created_at ASC, rowid ASC`)
      .all(sessionId) as Array<{ rowid: number; id: string; created_at: number }>;
    const dropIds: string[] = [];
    for (const row of existing) {
      const gtTime = row.created_at > cutoff;
      const eqTimePastTarget = row.created_at === cutoff && (
        opts.messageId
          ? (opts.inclusive ? row.rowid >= (targetRowId ?? 0) : row.rowid > (targetRowId ?? 0))
          : Boolean(opts.inclusive)
      );
      if (gtTime || eqTimePastTarget) dropIds.push(row.id);
    }
    if (!dropIds.length) return 0;

    for (let i = 0; i < dropIds.length; i += 400) {
      const batch = dropIds.slice(i, i + 400);
      const placeholders = batch.map(() => "?").join(",");
      this.db.query(`DELETE FROM messages WHERE session_id=? AND id IN (${placeholders})`).run(sessionId, ...batch);
      if (this.ftsAvailable) {
        this.db.query(`DELETE FROM messages_fts WHERE session_id=? AND message_id IN (${placeholders})`).run(sessionId, ...batch);
      }
    }
    this.db.query(`DELETE FROM tool_calls WHERE session_id=? AND started_at>?`).run(sessionId, cutoff);
    this.db.query(`DELETE FROM checkpoints WHERE session_id=? AND created_at>?`).run(sessionId, cutoff);
    this.touchSession(sessionId);
    return dropIds.length;
  }

  /** Replace bulky tool outputs older than keepRecentMessages with compact placeholders to reclaim context. */
  pruneToolOutputs(sessionId: string, opts: { keepRecentMessages?: number; minChars?: number } = {}): { pruned: number; savedChars: number } {
    const keepRecent = Math.max(2, opts.keepRecentMessages ?? 6);
    const minChars = Math.max(400, opts.minChars ?? 1_500);
    const all = this.listMessages(sessionId);
    if (all.length <= keepRecent) return { pruned: 0, savedChars: 0 };

    const cutoffIndex = all.length - keepRecent;
    let pruned = 0;
    let savedChars = 0;
    const stmt = this.db.query(`UPDATE messages SET parts=? WHERE id=? AND session_id=?`);

    for (let i = 0; i < cutoffIndex; i++) {
      const msg = all[i];
      if (!msg.parts.some((p) => p.type === "tool_result" && p.content.length >= minChars && !p.metadata?.pruned)) continue;
      let changed = false;
      const nextParts = msg.parts.map((part) => {
        if (part.type !== "tool_result" || part.content.length < minChars || part.metadata?.pruned) return part;
        const beforeLen = part.content.length;
        const head = part.content.slice(0, 220).trim();
        const stub = `[Pruned ${beforeLen.toLocaleString()} chars from ${part.name} output to save context]\n${head}${beforeLen > 220 ? "\n…" : ""}`;
        savedChars += Math.max(0, beforeLen - stub.length);
        pruned++;
        changed = true;
        return {
          ...part,
          content: stub,
          metadata: { ...(part.metadata ?? {}), pruned: true, originalChars: beforeLen },
        };
      });
      if (changed) stmt.run(JSON.stringify(nextParts), msg.id, sessionId);
    }
    if (pruned > 0) this.touchSession(sessionId);
    return { pruned, savedChars };
  }

  /** Aggregate usage and tool telemetry for /insights across recent sessions. */
  analyticsSummary(days = 30): {
    sessionCount: number;
    messageCount: number;
    toolStats: Array<{ name: string; calls: number; errors: number; avgMs: number }>;
    modelStats: Array<{ model: string; calls: number; costUsd: number }>;
    daily: Array<{ date: string; sessions: number; turns: number; costUsd: number }>;
    totals: { tokensIn: number; tokensOut: number; cachedTokens: number; costUsd: number };
  } {
    const since = now() - Math.max(1, days) * 86_400_000;
    const sessionCount = Number((this.db.query(`SELECT COUNT(*) as c FROM sessions`).get() as Row)?.c ?? 0);
    const messageCount = Number((this.db.query(`SELECT COUNT(*) as c FROM messages`).get() as Row)?.c ?? 0);
    const toolStats = (this.db.query(`
      SELECT name,
             COUNT(*) as calls,
             SUM(CASE WHEN status IN ('error','denied') THEN 1 ELSE 0 END) as errors,
             AVG(CASE WHEN ended_at IS NOT NULL AND started_at IS NOT NULL THEN MAX(0, ended_at - started_at) ELSE 0 END) as avg_ms
      FROM tool_calls
      WHERE started_at >= ?
      GROUP BY name
      ORDER BY calls DESC
      LIMIT 25
    `).all(since) as Row[]).map((r) => ({
      name: String(r.name),
      calls: Number(r.calls ?? 0),
      errors: Number(r.errors ?? 0),
      avgMs: Math.round(Number(r.avg_ms ?? 0)),
    }));
    const modelStats = (this.db.query(`
      SELECT COALESCE(NULLIF(s.model, ''), 'unknown') as model,
             COUNT(*) as calls,
             COALESCE(SUM(u.cost_usd), 0) as cost_usd
      FROM usage u
      LEFT JOIN sessions s ON s.id = u.session_id
      WHERE (u.ts >= ? OR u.ts = 0)
      GROUP BY model
      ORDER BY cost_usd DESC, calls DESC
    `).all(since) as Row[]).map((r) => ({
      model: String(r.model),
      calls: Number(r.calls ?? 0),
      costUsd: Number(r.cost_usd ?? 0),
    }));
    const totalsRow = (this.db.query(`
      SELECT COALESCE(SUM(tokens_in),0) as tin,
             COALESCE(SUM(tokens_out),0) as tout,
             COALESCE(SUM(cached_tokens),0) as tc,
             COALESCE(SUM(cost_usd),0) as c
      FROM usage
      WHERE (ts >= ? OR ts = 0)
    `).get(since) as Row) ?? {};
    const dailyRows = this.db.query(`
      SELECT day,
             COUNT(DISTINCT session_id) as sessions,
             COUNT(*) as turns,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM usage
      WHERE (ts >= ? OR ts = 0)
      GROUP BY day
      ORDER BY day ASC
    `).all(since) as Row[];
    return {
      sessionCount,
      messageCount,
      toolStats,
      modelStats,
      daily: dailyRows.filter((r) => r.day).map((r) => ({
        date: String(r.day),
        sessions: Number(r.sessions ?? 0),
        turns: Number(r.turns ?? 0),
        costUsd: Number(r.cost_usd ?? 0),
      })),
      totals: {
        tokensIn: Number(totalsRow.tin ?? 0),
        tokensOut: Number(totalsRow.tout ?? 0),
        cachedTokens: Number(totalsRow.tc ?? 0),
        costUsd: Number(totalsRow.c ?? 0),
      },
    };
  }

  /* --------------------------- credentials --------------------------- */

  private toCredentialEntry(row: Row): CredentialEntryPublic {
    return {
      id: String(row.id),
      label: String(row.label),
      domains: parse<string[]>(row.domains, []),
      username: String(row.username ?? ""),
      hasPassword: Boolean(row.has_password),
      hasTotp: Boolean(row.has_totp),
      notes: String(row.notes ?? ""),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listCredentials(): CredentialEntryPublic[] {
    const rows = this.db.query(`SELECT * FROM credentials ORDER BY updated_at DESC, label ASC`).all() as Row[];
    return rows.map((row) => this.toCredentialEntry(row));
  }

  getCredential(credentialId: string): CredentialEntryPublic | null {
    const row = this.db.query(`SELECT * FROM credentials WHERE id=?`).get(credentialId) as Row | null;
    return row ? this.toCredentialEntry(row) : null;
  }

  saveCredential(input: {
    id?: string;
    label: string;
    domains: string[];
    username: string;
    hasPassword: boolean;
    hasTotp: boolean;
    notes?: string;
  }): CredentialEntryPublic {
    const t = now();
    const existing = input.id ? this.getCredential(input.id) : null;
    const credId = existing?.id ?? input.id ?? id("cred");
    const createdAt = existing?.createdAt ?? t;
    const notes = input.notes ?? existing?.notes ?? "";
    if (existing) {
      this.db.query(`
        UPDATE credentials
        SET label=?, domains=?, username=?, has_password=?, has_totp=?, notes=?, updated_at=?
        WHERE id=?
      `).run(
        input.label,
        JSON.stringify(input.domains),
        input.username,
        input.hasPassword ? 1 : 0,
        input.hasTotp ? 1 : 0,
        notes,
        t,
        credId,
      );
    } else {
      this.db.query(`
        INSERT INTO credentials (id, label, domains, username, has_password, has_totp, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        credId,
        input.label,
        JSON.stringify(input.domains),
        input.username,
        input.hasPassword ? 1 : 0,
        input.hasTotp ? 1 : 0,
        notes,
        createdAt,
        t,
      );
    }
    return this.getCredential(credId)!;
  }

  deleteCredential(credentialId: string): boolean {
    const res = this.db.query(`DELETE FROM credentials WHERE id=?`).run(credentialId);
    return Number(res.changes ?? 0) > 0;
  }

  /* ------------------------------ watchers ------------------------------ */

  private toWatcher(row: Row): WatcherRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind) as WatcherKind,
      target: String(row.target),
      botId: row.bot_id ? String(row.bot_id) : undefined,
      intervalSec: Math.max(30, Number(row.interval_sec ?? 300)),
      enabled: Boolean(row.enabled),
      autoRun: Boolean(row.auto_run),
      promptTemplate: row.prompt_template ? String(row.prompt_template) : undefined,
      lastCheckedAt: row.last_checked_at ? Number(row.last_checked_at) : undefined,
      lastHash: row.last_hash ? String(row.last_hash) : undefined,
      lastSeenId: row.last_seen_id ? String(row.last_seen_id) : undefined,
      lastError: row.last_error ? String(row.last_error) : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listWatchers(): WatcherRecord[] {
    const rows = this.db.query(`SELECT * FROM watchers ORDER BY created_at DESC`).all() as Row[];
    return rows.map((row) => this.toWatcher(row));
  }

  getWatcher(watcherId: string): WatcherRecord | null {
    const row = this.db.query(`SELECT * FROM watchers WHERE id=?`).get(watcherId) as Row | null;
    return row ? this.toWatcher(row) : null;
  }

  saveWatcher(input: {
    id?: string;
    name: string;
    kind: WatcherKind;
    target: string;
    botId?: string | null;
    intervalSec?: number;
    enabled?: boolean;
    autoRun?: boolean;
    promptTemplate?: string | null;
  }): WatcherRecord {
    const t = now();
    const existing = input.id ? this.getWatcher(input.id) : null;
    const watcherId = existing?.id ?? input.id ?? id("watch");
    const intervalSec = Math.max(30, Number(input.intervalSec ?? existing?.intervalSec ?? 300));
    const enabled = input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true);
    const autoRun = input.autoRun !== undefined ? input.autoRun : (existing?.autoRun ?? false);
    const botId = input.botId === null ? null : (input.botId ?? existing?.botId ?? null);
    const promptTemplate = input.promptTemplate === null ? null : (input.promptTemplate ?? existing?.promptTemplate ?? null);

    if (existing) {
      this.db.query(`
        UPDATE watchers
        SET name=?, kind=?, target=?, bot_id=?, interval_sec=?, enabled=?, auto_run=?, prompt_template=?, updated_at=?
        WHERE id=?
      `).run(
        input.name,
        input.kind,
        input.target,
        botId,
        intervalSec,
        enabled ? 1 : 0,
        autoRun ? 1 : 0,
        promptTemplate,
        t,
        watcherId,
      );
    } else {
      this.db.query(`
        INSERT INTO watchers (id, name, kind, target, bot_id, interval_sec, enabled, auto_run, prompt_template, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        watcherId,
        input.name,
        input.kind,
        input.target,
        botId,
        intervalSec,
        enabled ? 1 : 0,
        autoRun ? 1 : 0,
        promptTemplate,
        t,
        t,
      );
    }
    return this.getWatcher(watcherId)!;
  }

  updateWatcherState(
    watcherId: string,
    patch: { lastCheckedAt?: number; lastHash?: string; lastSeenId?: string; lastError?: string | null },
  ): WatcherRecord | null {
    const existing = this.getWatcher(watcherId);
    if (!existing) return null;
    const t = now();
    this.db.query(`
      UPDATE watchers
      SET last_checked_at=?, last_hash=?, last_seen_id=?, last_error=?, updated_at=?
      WHERE id=?
    `).run(
      patch.lastCheckedAt ?? existing.lastCheckedAt ?? null,
      patch.lastHash !== undefined ? patch.lastHash : (existing.lastHash ?? null),
      patch.lastSeenId !== undefined ? patch.lastSeenId : (existing.lastSeenId ?? null),
      patch.lastError === null ? null : (patch.lastError !== undefined ? patch.lastError : (existing.lastError ?? null)),
      t,
      watcherId,
    );
    return this.getWatcher(watcherId);
  }

  deleteWatcher(watcherId: string): boolean {
    const res = this.db.query(`DELETE FROM watchers WHERE id=?`).run(watcherId);
    return Number(res.changes ?? 0) > 0;
  }

  /* -------------------------------- inbox -------------------------------- */

  private toInboxItem(row: Row): InboxItemRecord {
    return {
      id: String(row.id),
      source: String(row.source),
      watcherId: row.watcher_id ? String(row.watcher_id) : undefined,
      botId: row.bot_id ? String(row.bot_id) : undefined,
      sessionId: row.session_id ? String(row.session_id) : undefined,
      title: String(row.title),
      summary: String(row.summary ?? ""),
      url: row.url ? String(row.url) : undefined,
      status: String(row.status) as InboxItemStatus,
      payload: row.payload ? parse<Record<string, unknown>>(row.payload, {}) : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listInboxItems(opts: { status?: InboxItemStatus; limit?: number } = {}): InboxItemRecord[] {
    const limit = opts.limit ?? 100;
    const rows = opts.status
      ? (this.db.query(`SELECT * FROM inbox_items WHERE status=? ORDER BY created_at DESC LIMIT ?`).all(opts.status, limit) as Row[])
      : (this.db.query(`SELECT * FROM inbox_items ORDER BY created_at DESC LIMIT ?`).all(limit) as Row[]);
    return rows.map((row) => this.toInboxItem(row));
  }

  getInboxItem(itemId: string): InboxItemRecord | null {
    const row = this.db.query(`SELECT * FROM inbox_items WHERE id=?`).get(itemId) as Row | null;
    return row ? this.toInboxItem(row) : null;
  }

  unreadInboxCount(): number {
    const row = this.db.query(`SELECT COUNT(*) AS n FROM inbox_items WHERE status='unread'`).get() as { n?: number } | null;
    return Number(row?.n ?? 0);
  }

  createInboxItem(input: {
    id?: string;
    source: string;
    watcherId?: string;
    botId?: string;
    sessionId?: string;
    title: string;
    summary: string;
    url?: string;
    status?: InboxItemStatus;
    payload?: Record<string, unknown>;
  }): InboxItemRecord {
    const t = now();
    const itemId = input.id ?? id("inb");
    this.db.query(`
      INSERT INTO inbox_items (id, source, watcher_id, bot_id, session_id, title, summary, url, status, payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      itemId,
      input.source,
      input.watcherId ?? null,
      input.botId ?? null,
      input.sessionId ?? null,
      input.title,
      input.summary,
      input.url ?? null,
      input.status ?? "unread",
      input.payload ? JSON.stringify(input.payload) : null,
      t,
      t,
    );
    return this.getInboxItem(itemId)!;
  }

  updateInboxItem(
    itemId: string,
    patch: { status?: InboxItemStatus; sessionId?: string },
  ): InboxItemRecord | null {
    const existing = this.getInboxItem(itemId);
    if (!existing) return null;
    const t = now();
    this.db.query(`UPDATE inbox_items SET status=?, session_id=?, updated_at=? WHERE id=?`)
      .run(patch.status ?? existing.status, patch.sessionId ?? existing.sessionId ?? null, t, itemId);
    return this.getInboxItem(itemId);
  }

  deleteInboxItem(itemId: string): boolean {
    const res = this.db.query(`DELETE FROM inbox_items WHERE id=?`).run(itemId);
    return Number(res.changes ?? 0) > 0;
  }

  /* ---------------------------- chief of staff ---------------------------- */

  private rowToChiefItem(r: Row): ChiefItemRecord {
    return {
      id: String(r.id),
      kind: String(r.kind) as ChiefItemKind,
      priority: String(r.priority) === "now" ? "now" : "today",
      status: String(r.status) as ChiefItemStatus,
      title: String(r.title),
      summary: String(r.summary),
      proposedAction: r.proposed_action ? String(r.proposed_action) : undefined,
      sourceSessionId: r.source_session_id ? String(r.source_session_id) : undefined,
      sourceSessionTitle: r.source_session_title ? String(r.source_session_title) : undefined,
      sourceBotId: r.source_bot_id ? String(r.source_bot_id) : undefined,
      assignedBotId: r.assigned_bot_id ? String(r.assigned_bot_id) : undefined,
      workSessionId: r.work_session_id ? String(r.work_session_id) : undefined,
      dedupeKey: String(r.dedupe_key),
      feedback: r.feedback === "useful" || r.feedback === "not_useful" ? r.feedback : null,
      snoozeUntil: r.snooze_until !== null && r.snooze_until !== undefined ? Number(r.snooze_until) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      resolvedAt: r.resolved_at !== null && r.resolved_at !== undefined ? Number(r.resolved_at) : undefined,
    };
  }

  upsertChiefItem(input: {
    id?: string;
    kind: ChiefItemKind;
    priority?: ChiefItemPriority;
    status?: ChiefItemStatus;
    title: string;
    summary: string;
    proposedAction?: string;
    sourceSessionId?: string;
    sourceSessionTitle?: string;
    sourceBotId?: string;
    assignedBotId?: string;
    workSessionId?: string;
    dedupeKey: string;
  }): { item: ChiefItemRecord; created: boolean } {
    const existing = this.db.query(`SELECT * FROM chief_items WHERE dedupe_key=?`).get(input.dedupeKey) as Row | null;
    const t = now();
    if (existing) {
      const existingItem = this.rowToChiefItem(existing);
      if (existingItem.status === "dismissed") {
        return { item: existingItem, created: false };
      }
      this.db.query(`
        UPDATE chief_items
        SET summary=?, proposed_action=COALESCE(?, proposed_action),
            priority=CASE WHEN status='needs_you' THEN ? ELSE priority END,
            updated_at=?
        WHERE id=?
      `).run(
        input.summary,
        input.proposedAction ?? null,
        input.priority ?? existingItem.priority,
        t,
        existingItem.id,
      );
      return { item: this.getChiefItem(existingItem.id)!, created: false };
    }

    const itemId = input.id ?? id("cos");
    const status: ChiefItemStatus = input.status ?? "needs_you";
    const resolvedAt = status === "done" || status === "dismissed" ? t : null;
    this.db.query(`
      INSERT INTO chief_items (
        id, kind, priority, status, title, summary, proposed_action,
        source_session_id, source_session_title, source_bot_id, assigned_bot_id,
        work_session_id, dedupe_key, feedback, snooze_until, created_at, updated_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
    `).run(
      itemId,
      input.kind,
      input.priority ?? "today",
      status,
      input.title,
      input.summary,
      input.proposedAction ?? null,
      input.sourceSessionId ?? null,
      input.sourceSessionTitle ?? null,
      input.sourceBotId ?? null,
      input.assignedBotId ?? null,
      input.workSessionId ?? null,
      input.dedupeKey,
      t,
      t,
      resolvedAt,
    );
    return { item: this.getChiefItem(itemId)!, created: true };
  }

  getChiefItem(itemId: string): ChiefItemRecord | null {
    const r = this.db.query(`SELECT * FROM chief_items WHERE id=?`).get(itemId) as Row | null;
    return r ? this.rowToChiefItem(r) : null;
  }

  listChiefItems(opts: { status?: ChiefItemStatus; limit?: number } = {}): ChiefItemRecord[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    const rows = opts.status
      ? (this.db.query(`SELECT * FROM chief_items WHERE status=? ORDER BY updated_at DESC LIMIT ?`).all(opts.status, limit) as Row[])
      : (this.db.query(`SELECT * FROM chief_items ORDER BY updated_at DESC LIMIT ?`).all(limit) as Row[]);
    return rows.map((r) => this.rowToChiefItem(r));
  }

  updateChiefItem(
    itemId: string,
    patch: {
      status?: ChiefItemStatus;
      priority?: ChiefItemPriority;
      summary?: string;
      proposedAction?: string;
      assignedBotId?: string;
      workSessionId?: string;
      feedback?: ChiefFeedback;
      snoozeUntil?: number | null;
      resolvedAt?: number | null;
    },
  ): ChiefItemRecord | null {
    const existing = this.getChiefItem(itemId);
    if (!existing) return null;
    const t = now();
    const nextStatus = patch.status ?? existing.status;
    let nextResolved: number | null = existing.resolvedAt ?? null;
    if (patch.resolvedAt !== undefined) {
      nextResolved = patch.resolvedAt;
    } else if ((nextStatus === "done" || nextStatus === "dismissed") && existing.status !== nextStatus) {
      nextResolved = t;
    } else if (nextStatus !== "done" && nextStatus !== "dismissed") {
      nextResolved = null;
    }
    const nextSnooze = patch.snoozeUntil !== undefined
      ? patch.snoozeUntil
      : nextStatus === "snoozed"
        ? (existing.snoozeUntil ?? null)
        : null;

    this.db.query(`
      UPDATE chief_items
      SET status=?, priority=?, summary=?, proposed_action=?, assigned_bot_id=?,
          work_session_id=?, feedback=?, snooze_until=?, updated_at=?, resolved_at=?
      WHERE id=?
    `).run(
      nextStatus,
      patch.priority ?? existing.priority,
      patch.summary ?? existing.summary,
      patch.proposedAction !== undefined ? patch.proposedAction : (existing.proposedAction ?? null),
      patch.assignedBotId !== undefined ? patch.assignedBotId : (existing.assignedBotId ?? null),
      patch.workSessionId !== undefined ? patch.workSessionId : (existing.workSessionId ?? null),
      patch.feedback !== undefined ? patch.feedback : (existing.feedback ?? null),
      nextSnooze,
      t,
      nextResolved,
      itemId,
    );
    return this.getChiefItem(itemId);
  }

  deleteChiefItem(itemId: string): boolean {
    const res = this.db.query(`DELETE FROM chief_items WHERE id=?`).run(itemId);
    return Number(res.changes ?? 0) > 0;
  }

  needsYouCount(): number {
    const row = this.db.query(`SELECT COUNT(*) AS n FROM chief_items WHERE status='needs_you'`).get() as { n?: number } | null;
    return Number(row?.n ?? 0);
  }

  wakeSnoozedChiefItems(atMs = now()): number {
    const info = this.db.query(`
      UPDATE chief_items
      SET status='needs_you', snooze_until=NULL, updated_at=?
      WHERE status='snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?
    `).run(atMs, atMs);
    return Number(info.changes ?? 0);
  }

  saveChiefBrief(input: {
    id?: string;
    kind: "morning" | "evening" | "manual";
    headline: string;
    bodyMarkdown: string;
    itemIds: string[];
  }): ChiefBriefRecord {
    const briefId = input.id ?? id("cbr");
    const t = now();
    this.db.query(`
      INSERT INTO chief_briefs (id, kind, headline, body_markdown, item_ids, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(briefId, input.kind, input.headline, input.bodyMarkdown, JSON.stringify(input.itemIds), t);
    return {
      id: briefId,
      kind: input.kind,
      headline: input.headline,
      bodyMarkdown: input.bodyMarkdown,
      itemIds: input.itemIds,
      createdAt: t,
    };
  }

  listChiefBriefs(limit = 20): ChiefBriefRecord[] {
    const rows = this.db.query(`SELECT * FROM chief_briefs ORDER BY created_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      kind: (r.kind === "morning" || r.kind === "evening" ? r.kind : "manual") as ChiefBriefRecord["kind"],
      headline: String(r.headline),
      bodyMarkdown: String(r.body_markdown),
      itemIds: parse<string[]>(r.item_ids, []),
      createdAt: Number(r.created_at),
    }));
  }

  listRecentSessionDigests(sinceMs: number, limit = 15): SessionDialogDigest[] {
    const sessionRows = this.db.query(`
      SELECT id, title, cwd, meta, updated_at
      FROM sessions
      WHERE archived = 0
        AND COALESCE(json_extract(meta, '$.hidden'), 0) = 0
        AND updated_at >= ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(sinceMs, Math.max(1, Math.min(50, limit))) as Row[];

    const digests: SessionDialogDigest[] = [];
    for (const s of sessionRows) {
      const sessionId = String(s.id);
      const meta = parse<Record<string, unknown>>(s.meta, {});
      if (meta.kind === "subagent" || meta.kind === "swarm-worker") continue;
      const msgRows = this.db.query(`
        SELECT role, parts, meta, created_at
        FROM messages
        WHERE session_id=? AND role IN ('user', 'assistant')
        ORDER BY created_at DESC, rowid DESC
        LIMIT 16
      `).all(sessionId) as Row[];

      const messages: SessionDialogDigest["messages"] = [];
      for (const m of msgRows.reverse()) {
        const msgMeta = parse<Record<string, unknown>>(m.meta, {});
        if (msgMeta.hidden) continue;
        const parts = parse<Array<{ type?: string; text?: string }>>(m.parts, []);
        const text = parts
          .filter((p) => p?.type === "text" && typeof p.text === "string")
          .map((p) => p.text!)
          .join("\n")
          .trim();
        if (!text) continue;
        messages.push({
          role: String(m.role) === "assistant" ? "assistant" : "user",
          text,
          createdAt: Number(m.created_at),
        });
      }
      if (!messages.some((m) => m.role === "user")) continue;

      digests.push({
        sessionId,
        title: String(s.title ?? "Untitled"),
        cwd: String(s.cwd ?? ""),
        ...(typeof meta.botId === "string" ? { botId: meta.botId } : {}),
        updatedAt: Number(s.updated_at),
        messages,
      });
    }
    return digests;
  }

  /* ----------------------- boards & live analytics ------------------------ */

  listAllTasks(limit = 200): Array<TaskRecord & { sessionTitle: string; cwd: string }> {
    const capped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db.query(`
      SELECT t.*, COALESCE(s.title, 'Chat') AS session_title, COALESCE(s.cwd, '') AS session_cwd
      FROM tasks t
      LEFT JOIN sessions s ON s.id = t.session_id
      ORDER BY t.updated_at DESC
      LIMIT ?
    `).all(capped) as Row[];
    return rows.map((r) => ({
      ...this.rowToTask(r),
      sessionTitle: String(r.session_title ?? "Chat"),
      cwd: String(r.session_cwd ?? ""),
    }));
  }

  listMadeOutputs(limit = 120): Array<{
    id: string;
    kind: "brief" | "file" | "report";
    title: string;
    subtitle: string;
    path?: string;
    sessionId?: string;
    botId?: string;
    createdAt: number;
  }> {
    const capped = Math.max(1, Math.min(300, Math.floor(limit)));
    const out: Array<{
      id: string;
      kind: "brief" | "file" | "report";
      title: string;
      subtitle: string;
      path?: string;
      sessionId?: string;
      botId?: string;
      createdAt: number;
    }> = [];

    const briefRows = this.db.query(`
      SELECT id, headline, body_markdown, created_at
      FROM chief_briefs
      ORDER BY created_at DESC
      LIMIT ?
    `).all(capped) as Row[];
    for (const r of briefRows) {
      out.push({
        id: `brief:${String(r.id)}`,
        kind: "brief",
        title: String(r.headline ?? "Chief Brief"),
        subtitle: String(r.body_markdown ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
        createdAt: Number(r.created_at ?? 0),
      });
    }

    const reportRows = this.db.query(`
      SELECT id, title, summary, url, session_id, bot_id, created_at
      FROM inbox_items
      ORDER BY created_at DESC
      LIMIT ?
    `).all(capped) as Row[];
    for (const r of reportRows) {
      out.push({
        id: `report:${String(r.id)}`,
        kind: "report",
        title: String(r.title ?? "Report"),
        subtitle: String(r.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
        ...(r.url ? { path: String(r.url) } : {}),
        ...(r.session_id ? { sessionId: String(r.session_id) } : {}),
        ...(r.bot_id ? { botId: String(r.bot_id) } : {}),
        createdAt: Number(r.created_at ?? 0),
      });
    }

    const artifactRows = this.db.query(`
      SELECT id, version, location, author, created_at
      FROM artifacts
      ORDER BY created_at DESC
      LIMIT ?
    `).all(capped) as Row[];
    const seenArtifacts = new Set<string>();
    for (const r of artifactRows) {
      const loc = String(r.location ?? "");
      if (!loc || seenArtifacts.has(loc)) continue;
      seenArtifacts.add(loc);
      const base = loc.split(/[\\/]/).filter(Boolean).pop() ?? loc;
      out.push({
        id: `artifact:${String(r.id)}:${String(r.version)}`,
        kind: "file",
        title: base,
        subtitle: `Artifact · ${String(r.author ?? "agent")} · ${loc}`,
        path: loc,
        createdAt: Number(r.created_at ?? 0),
      });
    }

    const toolRows = this.db.query(`
      SELECT tc.id, tc.session_id, tc.name, tc.input, tc.started_at, tc.ended_at,
             COALESCE(s.title, 'Chat') AS session_title,
             NULLIF(json_extract(s.meta, '$.botId'), '') AS bot_id
      FROM tool_calls tc
      LEFT JOIN sessions s ON s.id = tc.session_id
      WHERE tc.name IN ('Write', 'Edit')
        AND (tc.status IS NULL OR tc.status NOT IN ('error', 'denied', 'running'))
      ORDER BY COALESCE(tc.ended_at, tc.started_at) DESC
      LIMIT ?
    `).all(capped * 2) as Row[];
    const seenFiles = new Set<string>();
    for (const r of toolRows) {
      const parsed = parse<Record<string, unknown>>(String(r.input ?? "{}"), {});
      const filePath = typeof parsed.file_path === "string"
        ? parsed.file_path
        : typeof parsed.path === "string"
          ? parsed.path
          : "";
      if (!filePath) continue;
      const sessionId = String(r.session_id);
      const dedupe = `${sessionId}:${filePath}`;
      if (seenFiles.has(dedupe)) continue;
      seenFiles.add(dedupe);
      const base = filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath;
      out.push({
        id: `file:${String(r.id)}`,
        kind: "file",
        title: base,
        subtitle: `${String(r.name)} · ${String(r.session_title)} · ${filePath}`,
        path: filePath,
        sessionId,
        ...(r.bot_id ? { botId: String(r.bot_id) } : {}),
        createdAt: Number(r.ended_at ?? r.started_at ?? 0),
      });
    }

    out.sort((a, b) => b.createdAt - a.createdAt);
    return out.slice(0, capped);
  }

  analyticsReport(days = 30, botNames: Record<string, string> = {}): {
    days: number;
    totals: {
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
      cacheHitRate: number;
      sessions: number;
      messages: number;
      toolCalls: number;
      toolErrors: number;
    };
    daily: Array<{
      date: string;
      sessions: number;
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
    }>;
    byBot: Array<{
      botId: string;
      botName: string;
      sessions: number;
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
    }>;
    byModel: Array<{
      model: string;
      calls: number;
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
    }>;
    byAccount: Array<{
      providerId: string;
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
    }>;
    byTool: Array<{
      name: string;
      calls: number;
      errors: number;
      avgMs: number;
    }>;
  } {
    const clampedDays = Math.max(1, Math.min(365, Math.floor(days)));
    const nowMs = now();
    const sinceMs = nowMs - clampedDays * 86_400_000;
    const sinceDay = new Date(nowMs - (clampedDays - 1) * 86_400_000).toISOString().slice(0, 10);

    const dailyMap = new Map<string, {
      date: string;
      sessions: number;
      tokensIn: number;
      tokensOut: number;
      cachedTokens: number;
      costUsd: number;
    }>();
    for (let offset = clampedDays - 1; offset >= 0; offset--) {
      const date = new Date(nowMs - offset * 86_400_000).toISOString().slice(0, 10);
      dailyMap.set(date, { date, sessions: 0, tokensIn: 0, tokensOut: 0, cachedTokens: 0, costUsd: 0 });
    }

    const dailyRows = this.db.query(`
      SELECT day,
             COALESCE(SUM(tokens_in), 0) AS tin,
             COALESCE(SUM(tokens_out), 0) AS tout,
             COALESCE(SUM(cached_tokens), 0) AS tc,
             COALESCE(SUM(cost_usd), 0) AS cost,
             COUNT(DISTINCT session_id) AS sessions
      FROM usage
      WHERE day >= ?
      GROUP BY day
      ORDER BY day ASC
    `).all(sinceDay) as Row[];

    for (const r of dailyRows) {
      const date = String(r.day ?? "");
      if (!date) continue;
      dailyMap.set(date, {
        date,
        sessions: Number(r.sessions ?? 0),
        tokensIn: Number(r.tin ?? 0),
        tokensOut: Number(r.tout ?? 0),
        cachedTokens: Number(r.tc ?? 0),
        costUsd: Number(r.cost ?? 0),
      });
    }
    const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    const totalsRow = (this.db.query(`
      SELECT COALESCE(SUM(tokens_in), 0) AS tin,
             COALESCE(SUM(tokens_out), 0) AS tout,
             COALESCE(SUM(cached_tokens), 0) AS tc,
             COALESCE(SUM(cost_usd), 0) AS cost,
             COUNT(DISTINCT session_id) AS sessions
      FROM usage
      WHERE day >= ?
    `).get(sinceDay) as Row) ?? {};

    const msgCountRow = (this.db.query(`SELECT COUNT(*) AS n FROM messages WHERE created_at >= ?`).get(sinceMs) as Row) ?? {};
    const toolAggRow = (this.db.query(`
      SELECT COUNT(*) AS calls,
             SUM(CASE WHEN status IN ('error', 'denied') THEN 1 ELSE 0 END) AS errors
      FROM tool_calls
      WHERE started_at >= ?
    `).get(sinceMs) as Row) ?? {};

    const tokensIn = Number(totalsRow.tin ?? 0);
    const tokensOut = Number(totalsRow.tout ?? 0);
    const cachedTokens = Number(totalsRow.tc ?? 0);
    const totalInput = Math.max(tokensIn, cachedTokens);
    const cacheHitRate = totalInput > 0 ? Math.min(1, cachedTokens / totalInput) : 0;

    const botRows = this.db.query(`
      SELECT COALESCE(NULLIF(json_extract(s.meta, '$.botId'), ''), 'direct') AS bot_id,
             COUNT(DISTINCT u.session_id) AS sessions,
             COALESCE(SUM(u.tokens_in), 0) AS tin,
             COALESCE(SUM(u.tokens_out), 0) AS tout,
             COALESCE(SUM(u.cached_tokens), 0) AS tc,
             COALESCE(SUM(u.cost_usd), 0) AS cost
      FROM usage u
      LEFT JOIN sessions s ON s.id = u.session_id
      WHERE u.day >= ?
      GROUP BY bot_id
      ORDER BY cost DESC, tin DESC
    `).all(sinceDay) as Row[];

    const modelRows = this.db.query(`
      SELECT COALESCE(NULLIF(s.model, ''), 'unknown') AS model,
             COUNT(*) AS calls,
             COALESCE(SUM(u.tokens_in), 0) AS tin,
             COALESCE(SUM(u.tokens_out), 0) AS tout,
             COALESCE(SUM(u.cached_tokens), 0) AS tc,
             COALESCE(SUM(u.cost_usd), 0) AS cost
      FROM usage u
      LEFT JOIN sessions s ON s.id = u.session_id
      WHERE u.day >= ?
      GROUP BY model
      ORDER BY cost DESC, calls DESC
    `).all(sinceDay) as Row[];

    const accountRows = this.db.query(`
      SELECT provider_id,
             COALESCE(SUM(tokens_in), 0) AS tin,
             COALESCE(SUM(tokens_out), 0) AS tout,
             COALESCE(SUM(cached_tokens), 0) AS tc,
             COALESCE(SUM(cost_usd), 0) AS cost
      FROM usage_accounts
      WHERE day >= ?
      GROUP BY provider_id
      ORDER BY cost DESC, tin DESC
    `).all(sinceDay) as Row[];

    const toolRows = this.db.query(`
      SELECT name,
             COUNT(*) AS calls,
             SUM(CASE WHEN status IN ('error', 'denied') THEN 1 ELSE 0 END) AS errors,
             AVG(CASE WHEN ended_at IS NOT NULL AND started_at IS NOT NULL THEN MAX(0, ended_at - started_at) ELSE 0 END) AS avg_ms
      FROM tool_calls
      WHERE started_at >= ?
      GROUP BY name
      ORDER BY calls DESC
      LIMIT 25
    `).all(sinceMs) as Row[];

    return {
      days: clampedDays,
      totals: {
        tokensIn,
        tokensOut,
        cachedTokens,
        costUsd: Number(totalsRow.cost ?? 0),
        cacheHitRate,
        sessions: Number(totalsRow.sessions ?? 0),
        messages: Number(msgCountRow.n ?? 0),
        toolCalls: Number(toolAggRow.calls ?? 0),
        toolErrors: Number(toolAggRow.errors ?? 0),
      },
      daily,
      byBot: botRows.map((r) => {
        const botId = String(r.bot_id);
        return {
          botId,
          botName: botNames[botId] ?? (botId === "direct" ? "Direct Chat" : botId),
          sessions: Number(r.sessions ?? 0),
          tokensIn: Number(r.tin ?? 0),
          tokensOut: Number(r.tout ?? 0),
          cachedTokens: Number(r.tc ?? 0),
          costUsd: Number(r.cost ?? 0),
        };
      }),
      byModel: modelRows.map((r) => ({
        model: String(r.model),
        calls: Number(r.calls ?? 0),
        tokensIn: Number(r.tin ?? 0),
        tokensOut: Number(r.tout ?? 0),
        cachedTokens: Number(r.tc ?? 0),
        costUsd: Number(r.cost ?? 0),
      })),
      byAccount: accountRows.map((r) => ({
        providerId: String(r.provider_id),
        tokensIn: Number(r.tin ?? 0),
        tokensOut: Number(r.tout ?? 0),
        cachedTokens: Number(r.tc ?? 0),
        costUsd: Number(r.cost ?? 0),
      })),
      byTool: toolRows.map((r) => ({
        name: String(r.name),
        calls: Number(r.calls ?? 0),
        errors: Number(r.errors ?? 0),
        avgMs: Math.round(Number(r.avg_ms ?? 0)),
      })),
    };
  }

  close(): void {
    try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch { /* ignore on in-memory/closed */ }
    this.db.close();
  }
}



export * from "./work";

export { OperationJournal } from "./operations";

export * from "./computer";
