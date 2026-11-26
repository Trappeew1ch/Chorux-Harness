import { id, now, toolFailure, type ChatMessage, type ToolCallPart, type ToolResultPart } from "@chorux/core";
import type { Storage } from "./index";

type QueuedCall = Pick<ToolCallPart, "id" | "name"> & { fingerprint: string };
type PendingOperation = {
  assistant_id: string;
  call_id: string;
  name: string;
  state: "queued" | "dispatching" | "recorded" | "unknown";
  mutating: number;
  receipt: string | null;
};

export class OperationJournal {
  constructor(private readonly storage: Storage) {}

  enqueue(message: ChatMessage, calls: QueuedCall[]): void {
    this.storage.db.transaction(() => {
      this.storage.appendMessage(message);
      const insert = this.storage.db.query(`INSERT INTO run_operations(session_id, assistant_id, call_id, name, fingerprint, state)
        VALUES (?, ?, ?, ?, ?, 'queued')`);
      for (const call of calls) insert.run(message.sessionId, message.id, call.id, call.name, call.fingerprint);
    })();
  }

  dispatch(sessionId: string, assistantId: string, callId: string, mutating: boolean): void {
    const change = this.storage.db.query(`UPDATE run_operations SET state='dispatching', mutating=?
      WHERE session_id=? AND assistant_id=? AND call_id=? AND state='queued'`).run(
        Number(mutating), sessionId, assistantId, callId,
      );
    if (change.changes !== 1) throw new Error("The tool operation was already dispatched.");
  }

  hasUnknownOutcome(sessionId: string, name: string, fingerprint: string): boolean {
    return Boolean(this.storage.db.query(`SELECT 1 FROM run_operations
      WHERE session_id=? AND name=? AND fingerprint=? AND state='unknown' LIMIT 1`).get(sessionId, name, fingerprint));
  }

  record(sessionId: string, assistantId: string, result: ToolResultPart,
    options: { confirmedRetry?: boolean; uncertain?: boolean } = {}): void {
    const receipt: ToolResultPart = {
      type: "tool_result", id: result.id, name: result.name, isError: result.isError, failure: result.failure,
      content: result.content.length > 4000 ? result.content.slice(0, 4000) + "\n[Recovered result excerpt]" : result.content,
      attachments: result.attachments?.slice(0, 8),
      metadata: options.uncertain ? { recoveryState: "unknown" } : undefined,
    };
    this.storage.db.transaction(() => {
      this.storage.db.query(`UPDATE run_operations SET state=?, receipt=?
        WHERE session_id=? AND assistant_id=? AND call_id=? AND state IN ('queued', 'dispatching')`).run(
          options.uncertain ? "unknown" : "recorded", JSON.stringify(receipt), sessionId, assistantId, result.id,
        );
      if (options.confirmedRetry && !options.uncertain && !result.isError) {
        this.storage.db.query(`UPDATE run_operations SET state='resolved'
          WHERE session_id=? AND name=? AND state='unknown' AND fingerprint=(
            SELECT fingerprint FROM run_operations WHERE session_id=? AND assistant_id=? AND call_id=?
          )`).run(sessionId, result.name, sessionId, assistantId, result.id);
      }
    })();
  }

  deliver(assistantId: string, result: ChatMessage): void {
    this.storage.db.transaction(() => {
      this.storage.appendMessage(result);
      this.storage.db.query(`UPDATE run_operations SET delivered=1, receipt=NULL,
        state=CASE WHEN state='queued' THEN 'skipped' ELSE state END
        WHERE session_id=? AND assistant_id=?`).run(result.sessionId, assistantId);
    })();
  }

  recover(sessionId: string): ChatMessage[] {
    const pending = this.storage.db.query<PendingOperation, [string]>(`SELECT assistant_id, call_id, name, state, mutating, receipt
      FROM run_operations WHERE session_id=? AND delivered=0 ORDER BY rowid`).all(sessionId);
    const batches = Map.groupBy(pending, (call) => call.assistant_id);
    const recovered: ChatMessage[] = [];
    for (const [assistantId, calls] of batches) {
      const message: ChatMessage = {
        id: id("msg"), sessionId, role: "user", createdAt: now(),
        parts: calls.map((call): ToolResultPart => {
          if (call.receipt) return JSON.parse(call.receipt) as ToolResultPart;
          const uncertain = call.state === "dispatching" && Boolean(call.mutating);
          return {
            type: "tool_result", id: call.call_id, name: call.name, isError: true,
            failure: toolFailure(uncertain ? "unknown_outcome" : "cancelled"),
            content: uncertain ? "The operation outcome is unknown after an interruption. Inspect the target before attempting it again."
              : call.state === "queued" ? "The tool was still queued when the run stopped."
              : "The read was interrupted before a result was recorded. Repeat it if needed.",
            metadata: { recoveryState: uncertain ? "unknown" : call.state === "queued" ? "skipped" : "interrupted" },
          };
        }),
        meta: { kind: "tool_results", recovered: true },
      };
      this.storage.db.transaction(() => {
        this.storage.db.query(`UPDATE run_operations
          SET state=CASE WHEN mutating=1 THEN 'unknown' ELSE 'skipped' END
          WHERE session_id=? AND assistant_id=? AND state='dispatching'`).run(sessionId, assistantId);
        this.deliver(assistantId, message);
      })();
      recovered.push(message);
    }
    return recovered;
  }
}
