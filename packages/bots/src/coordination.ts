/*
 * Adapted from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * SQLite Call & Return coordination ledger (`works`, `calls`, `inbox`, `requests`)
 * with directed wait-cycle prevention and request_id idempotency.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { hasWaitCycle, type OpenCallGraph } from "./room-message";

export type WorkKind = "foreground" | "room_work" | "task";
export type WorkStatus = "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
export type DeliverTarget = "me" | "user";

export interface BotWorkRecord {
  workId: string;
  workRef: string;
  botId: string;
  kind: WorkKind;
  status: WorkStatus;
  callerBotId?: string;
  parentWorkId?: string;
  roomId?: string;
  deliverTo: DeliverTarget;
  goal: string;
  question?: string;
  resultSummary?: string;
  error?: string;
  workerSessionId?: string;
  durationMs?: number;
  toolCount?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface BotCallRecord {
  callId: string;
  parentWorkId: string;
  childWorkId: string;
  callerBotId: string;
  calleeBotId: string;
  roomId?: string;
  status: "open" | "done" | "failed" | "stopped";
  createdAt: number;
  settledAt?: number;
}

export interface BotInboxNote {
  id: string;
  botId: string;
  fromBotId?: string;
  fromName: string;
  kind: "note" | "cancelled" | "stopped" | "answer" | "result";
  workRef?: string;
  text: string;
  createdAt: number;
  readAt?: number;
}

export class BotCoordinationDb implements OpenCallGraph {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_works (
        work_id TEXT PRIMARY KEY,
        work_ref TEXT UNIQUE NOT NULL,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        caller_bot_id TEXT,
        parent_work_id TEXT,
        room_id TEXT,
        deliver_to TEXT NOT NULL DEFAULT 'me',
        goal TEXT NOT NULL,
        question TEXT,
        result_summary TEXT,
        error TEXT,
        worker_session_id TEXT,
        duration_ms INTEGER,
        tool_count INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_works_bot ON bot_works (bot_id, status);
      CREATE INDEX IF NOT EXISTS idx_bot_works_room ON bot_works (room_id, status);

      CREATE TABLE IF NOT EXISTS bot_calls (
        call_id TEXT PRIMARY KEY,
        parent_work_id TEXT NOT NULL,
        child_work_id TEXT NOT NULL,
        caller_bot_id TEXT NOT NULL,
        callee_bot_id TEXT NOT NULL,
        room_id TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_calls_open ON bot_calls (status, room_id);

      CREATE TABLE IF NOT EXISTS bot_inbox (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        from_bot_id TEXT,
        from_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        work_ref TEXT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_inbox_unread ON bot_inbox (bot_id, read_at);

      CREATE TABLE IF NOT EXISTS bot_request_log (
        dedup_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        receipt TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);

    const cols = new Set(
      this.db.query<{ name: string }, []>(`PRAGMA table_info(bot_works)`).all().map((c) => c.name),
    );
    if (!cols.has("worker_session_id")) this.db.exec(`ALTER TABLE bot_works ADD COLUMN worker_session_id TEXT`);
    if (!cols.has("duration_ms")) this.db.exec(`ALTER TABLE bot_works ADD COLUMN duration_ms INTEGER`);
    if (!cols.has("tool_count")) this.db.exec(`ALTER TABLE bot_works ADD COLUMN tool_count INTEGER`);
  }

  private nextWorkRef(): string {
    const row = this.db.query<{ value: number }, []>(
      `INSERT INTO bot_counters (name, value) VALUES ('work_seq', 1)
       ON CONFLICT(name) DO UPDATE SET value = value + 1
       RETURNING value`,
    ).get();
    return `W${row?.value ?? 1}`;
  }

  private mapWork(row: Record<string, unknown> | null | undefined): BotWorkRecord | undefined {
    if (!row) return undefined;
    return {
      workId: String(row.work_id),
      workRef: String(row.work_ref),
      botId: String(row.bot_id),
      kind: row.kind as WorkKind,
      status: row.status as WorkStatus,
      ...(row.caller_bot_id ? { callerBotId: String(row.caller_bot_id) } : {}),
      ...(row.parent_work_id ? { parentWorkId: String(row.parent_work_id) } : {}),
      ...(row.room_id ? { roomId: String(row.room_id) } : {}),
      deliverTo: (row.deliver_to === "user" ? "user" : "me"),
      goal: String(row.goal),
      ...(row.question ? { question: String(row.question) } : {}),
      ...(row.result_summary ? { resultSummary: String(row.result_summary) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      ...(row.worker_session_id ? { workerSessionId: String(row.worker_session_id) } : {}),
      ...(row.duration_ms != null ? { durationMs: Number(row.duration_ms) } : {}),
      ...(row.tool_count != null ? { toolCount: Number(row.tool_count) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(row.finished_at != null ? { finishedAt: Number(row.finished_at) } : {}),
    };
  }

  listOpenCalls(roomId?: string): Array<{ callerBotId: string; calleeBotId: string; parentWorkId?: string; childWorkId?: string }> {
    const rows = roomId
      ? this.db.query<Record<string, unknown>, [string]>(
          `SELECT caller_bot_id, callee_bot_id, parent_work_id, child_work_id FROM bot_calls WHERE status = 'open' AND room_id = ?`,
        ).all(roomId)
      : this.db.query<Record<string, unknown>, []>(
          `SELECT caller_bot_id, callee_bot_id, parent_work_id, child_work_id FROM bot_calls WHERE status = 'open'`,
        ).all();
    return rows.map((r) => ({
      callerBotId: String(r.caller_bot_id),
      calleeBotId: String(r.callee_bot_id),
      parentWorkId: String(r.parent_work_id),
      childWorkId: String(r.child_work_id),
    }));
  }

  checkCycle(callerBotId: string, targetBotId: string, roomId?: string): boolean {
    return hasWaitCycle(this, callerBotId, targetBotId, roomId);
  }

  admitRequest(callerBotId: string, requestId: string, fingerprint: string): { status: "new" } | { status: "replay"; receipt: string } | { status: "conflict" } {
    const key = `${callerBotId}\u0000${requestId}`;
    const existing = this.db.query<{ fingerprint: string; receipt: string }, [string]>(
      `SELECT fingerprint, receipt FROM bot_request_log WHERE dedup_key = ?`,
    ).get(key);
    if (!existing) return { status: "new" };
    if (existing.fingerprint !== fingerprint) return { status: "conflict" };
    return { status: "replay", receipt: existing.receipt };
  }

  recordRequest(callerBotId: string, requestId: string, fingerprint: string, receipt: string): void {
    const key = `${callerBotId}\u0000${requestId}`;
    this.db.query(
      `INSERT OR REPLACE INTO bot_request_log (dedup_key, fingerprint, receipt, created_at) VALUES (?, ?, ?, ?)`,
    ).run(key, fingerprint, receipt, Date.now());
  }

  openDelegation(input: {
    callerBotId: string;
    targetBotId: string;
    goal: string;
    deliverTo: DeliverTarget;
    parentWorkId?: string;
    roomId?: string;
  }): { work: BotWorkRecord; callId: string } {
    const now = Date.now();
    const workId = `wrk_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const workRef = this.nextWorkRef();
    const callId = `call_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const parentWorkId = input.parentWorkId || `root:${input.callerBotId}:${now}`;

    this.db.transaction(() => {
      this.db.query(
        `INSERT INTO bot_works (work_id, work_ref, bot_id, kind, status, caller_bot_id, parent_work_id, room_id, deliver_to, goal, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workId,
        workRef,
        input.targetBotId,
        input.roomId ? "room_work" : "foreground",
        input.callerBotId,
        parentWorkId,
        input.roomId ?? null,
        input.deliverTo,
        input.goal,
        now,
        now,
      );
      if (input.deliverTo === "me") {
        this.db.query(
          `INSERT INTO bot_calls (call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, room_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
        ).run(callId, parentWorkId, workId, input.callerBotId, input.targetBotId, input.roomId ?? null, now);
      }
    })();

    return { work: this.getWork(workId)!, callId };
  }

  openSelfTask(input: {
    botId: string;
    goal: string;
    parentWorkId?: string;
  }): BotWorkRecord {
    const now = Date.now();
    const workId = `wrk_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const workRef = this.nextWorkRef();
    const parentWorkId = input.parentWorkId || `root:${input.botId}:${now}`;
    this.db.query(
      `INSERT INTO bot_works (work_id, work_ref, bot_id, kind, status, caller_bot_id, parent_work_id, deliver_to, goal, created_at, updated_at)
       VALUES (?, ?, ?, 'task', 'running', ?, ?, 'me', ?, ?, ?)`,
    ).run(workId, workRef, input.botId, input.botId, parentWorkId, input.goal, now, now);
    return this.getWork(workId)!;
  }

  listChildWorks(parentWorkId: string): BotWorkRecord[] {
    const rows = this.db.query<Record<string, unknown>, [string]>(
      `SELECT * FROM bot_works WHERE parent_work_id = ? ORDER BY created_at DESC`,
    ).all(parentWorkId);
    return rows.map((r) => this.mapWork(r)!);
  }

  getWork(idOrRef: string): BotWorkRecord | undefined {
    const norm = idOrRef.trim().replace(/^#/, "");
    const row = this.db.query<Record<string, unknown>, [string, string]>(
      `SELECT * FROM bot_works WHERE work_id = ? OR UPPER(work_ref) = UPPER(?) LIMIT 1`,
    ).get(norm, norm);
    return this.mapWork(row);
  }

  listWorks(opts: { botId?: string; roomId?: string; activeOnly?: boolean; includeCaller?: boolean; limit?: number } = {}): BotWorkRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.botId) {
      if (opts.includeCaller) {
        clauses.push("(bot_id = ? OR caller_bot_id = ?)");
        params.push(opts.botId, opts.botId);
      } else {
        clauses.push("bot_id = ?");
        params.push(opts.botId);
      }
    }
    if (opts.roomId) { clauses.push("room_id = ?"); params.push(opts.roomId); }
    if (opts.activeOnly) { clauses.push("status IN ('queued', 'running', 'waiting')"); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = this.db.query<Record<string, unknown>, Array<string | number>>(
      `SELECT * FROM bot_works ${where} ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, limit);
    return rows.map((r) => this.mapWork(r)!);
  }

  /** Called once on server boot. Delegations live in the previous process only.
   * Keep AskBack questions and never replay uncertain external actions. */
  recoverInterruptedDelegations(): number {
    return this.db.transaction(() => {
      const rows = this.db.query<{ work_id:string }, []>(
        "SELECT work_id FROM bot_works WHERE kind IN ('foreground', 'task') AND status='running'"
      ).all();
      for (const row of rows) {
        const error = "Chorux restarted. Do not wait for this worker. Verify partial results before repeating any action.";
        const work = this.settleWork(row.work_id, "stopped", {error});
        if (work?.callerBotId) this.appendNote({botId: work.callerBotId, fromName:"Chorux",
          kind:"stopped", workRef:work.workRef, text:error});
      }
      return rows.length;
    })();
  }

  attachWorkerSession(idOrRef: string, workerSessionId: string): void {
    const work = this.getWork(idOrRef);
    if (!work) return;
    this.db.query(
      `UPDATE bot_works SET worker_session_id = ?, updated_at = ? WHERE work_id = ?`,
    ).run(workerSessionId, Date.now(), work.workId);
  }

  askBack(idOrRef: string, question: string): BotWorkRecord | undefined {
    const work = this.getWork(idOrRef);
    if (work?.status !== "running") return undefined;
    const now = Date.now();
    this.db.query(
      `UPDATE bot_works SET status = 'waiting', question = ?, updated_at = ? WHERE work_id = ?`,
    ).run(question, now, work.workId);
    return this.getWork(work.workId);
  }

  answerWork(idOrRef: string, answer: string): BotWorkRecord | undefined {
    const work = this.getWork(idOrRef);
    if (work?.status !== "waiting") return undefined;
    const now = Date.now();
    this.db.query(
      `UPDATE bot_works SET status = 'running', question = NULL, updated_at = ? WHERE work_id = ?`,
    ).run(now, work.workId);
    this.appendNote({
      botId: work.botId,
      fromName: "Caller",
      kind: "answer",
      workRef: work.workRef,
      text: `Answer to your question on #${work.workRef}: ${answer}`,
    });
    return this.getWork(work.workId);
  }

  settleWork(
    idOrRef: string,
    status: "done" | "failed" | "stopped",
    opts: { summary?: string; error?: string; durationMs?: number; toolCount?: number } = {},
  ): BotWorkRecord | undefined {
    const work = this.getWork(idOrRef);
    if (!work || ["stopped","done","failed"].includes(work.status)) return work;
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query(
        `UPDATE bot_works
         SET status = ?, result_summary = ?, error = ?, duration_ms = COALESCE(?, duration_ms), tool_count = COALESCE(?, tool_count), updated_at = ?, finished_at = ?
         WHERE work_id = ?`,
      ).run(
        status,
        opts.summary ?? null,
        opts.error ?? null,
        opts.durationMs ?? null,
        opts.toolCount ?? null,
        now,
        now,
        work.workId,
      );
      this.db.query(
        `UPDATE bot_calls SET status = ?, settled_at = ? WHERE child_work_id = ? AND status = 'open'`,
      ).run(status, now, work.workId);
    })();
    return this.getWork(work.workId);
  }

  cancelBotWorks(botId: string, reason: string, byName = "Chief"): BotWorkRecord[] {
    const active = this.listWorks({ botId, activeOnly: true, limit: 100 });
    for (const work of active) {
      this.settleWork(work.workId, "stopped", { error: reason });
      this.appendNote({
        botId,
        fromName: byName,
        kind: "stopped",
        workRef: work.workRef,
        text: reason,
      });
    }
    return active;
  }

  cancelWorkTree(idOrRef: string, reason: string, byName = "Operator"): BotWorkRecord[] {
    const root = this.getWork(idOrRef);
    if (!root) return [];
    const queue: BotWorkRecord[] = [root];
    const visited = new Set<string>();
    const cancelled: BotWorkRecord[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.workId)) continue;
      visited.add(current.workId);
      const children = this.listChildWorks(current.workId);
      for (const child of children) {
        if (!visited.has(child.workId)) queue.push(child);
      }
      if (current.status === "queued" || current.status === "running" || current.status === "waiting") {
        const settled = this.settleWork(current.workId, "stopped", { error: reason }) ?? current;
        cancelled.push(settled);
        if (current.botId && current.botId !== current.callerBotId) {
          this.appendNote({
            botId: current.botId,
            fromName: byName,
            kind: "cancelled",
            workRef: current.workRef,
            text: reason,
          });
        }
      }
    }
    return cancelled;
  }

  appendNote(input: Omit<BotInboxNote, "id" | "createdAt" | "readAt">): BotInboxNote {
    const id = `note_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = Date.now();
    this.db.query(
      `INSERT INTO bot_inbox (id, bot_id, from_bot_id, from_name, kind, work_ref, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.botId, input.fromBotId ?? null, input.fromName, input.kind, input.workRef ?? null, input.text, now);
    return { id, ...input, createdAt: now };
  }

  consumeUnreadNotes(botId: string): BotInboxNote[] {
    const rows = this.db.query<Record<string, unknown>, [string]>(
      `SELECT * FROM bot_inbox WHERE bot_id = ? AND read_at IS NULL ORDER BY created_at ASC LIMIT 25`,
    ).all(botId);
    if (!rows.length) return [];
    const now = Date.now();
    this.db.query(`UPDATE bot_inbox SET read_at = ? WHERE bot_id = ? AND read_at IS NULL`).run(now, botId);
    return rows.map((r) => ({
      id: String(r.id),
      botId: String(r.bot_id),
      ...(r.from_bot_id ? { fromBotId: String(r.from_bot_id) } : {}),
      fromName: String(r.from_name),
      kind: r.kind as BotInboxNote["kind"],
      ...(r.work_ref ? { workRef: String(r.work_ref) } : {}),
      text: String(r.text),
      createdAt: Number(r.created_at),
      readAt: now,
    }));
  }

  peekUnreadNotes(botId: string): BotInboxNote[] {
    const rows = this.db.query<Record<string, unknown>, [string]>(
      `SELECT * FROM bot_inbox WHERE bot_id = ? AND read_at IS NULL ORDER BY created_at ASC LIMIT 25`,
    ).all(botId);
    return rows.map((r) => ({
      id: String(r.id),
      botId: String(r.bot_id),
      ...(r.from_bot_id ? { fromBotId: String(r.from_bot_id) } : {}),
      fromName: String(r.from_name),
      kind: r.kind as BotInboxNote["kind"],
      ...(r.work_ref ? { workRef: String(r.work_ref) } : {}),
      text: String(r.text),
      createdAt: Number(r.created_at),
    }));
  }
}
