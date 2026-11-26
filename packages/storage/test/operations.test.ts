import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationJournal, Storage } from "../src";

test("recovers a partially completed tool batch once from SQLite", () => {
  const folder = mkdtempSync(join(tmpdir(), "chorux-operations-"));
  const path = join(folder, "test.db");
  let storage = new Storage(path);
  try {
    const { id: sessionId } = storage.createSession({ cwd: folder });
    const operations = new OperationJournal(storage);
    const calls = [
      { id: "read", name: "Read", fingerprint: "file" },
      { id: "uncertain", name: "Write", fingerprint: "first" },
      { id: "unsent", name: "Write", fingerprint: "second" },
    ];
    operations.enqueue({
      id: "assistant", sessionId, role: "assistant", createdAt: Date.now(),
      parts: calls.map(({ id, name }) => ({ type: "tool_call", id, name, input: {} })),
    }, calls);
    operations.dispatch(sessionId, "assistant", "read", false);
    operations.record(sessionId, "assistant", { type: "tool_result", id: "read", name: "Read", content: "Recorded result" });
    operations.dispatch(sessionId, "assistant", "uncertain", true);
    expect(() => operations.dispatch(sessionId, "assistant", "uncertain", true)).toThrow("already dispatched");
    storage.close();

    storage = new Storage(path);
    const recovered = new OperationJournal(storage);
    const message = recovered.recover(sessionId)[0];
    expect(message?.meta?.recovered).toBe(true);
    expect(message?.parts).toMatchObject([
      { type: "tool_result", id: "read", content: "Recorded result" },
      { type: "tool_result", id: "uncertain", isError: true, metadata: { recoveryState: "unknown" } },
      { type: "tool_result", id: "unsent", isError: true, metadata: { recoveryState: "skipped" } },
    ]);
    expect(recovered.recover(sessionId)).toEqual([]);
    expect(recovered.hasUnknownOutcome(sessionId, "Write", "first")).toBe(true);
    expect(recovered.hasUnknownOutcome(sessionId, "Write", "second")).toBe(false);
    expect(storage.listMessages(sessionId)).toHaveLength(2);
  } finally {
    storage.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
