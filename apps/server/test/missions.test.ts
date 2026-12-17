import { expect, test } from "bun:test";
import { observeCycle, recordFeedback, advanceMission, missionInstructions, missionDue, type Mission } from "../src/missions";
import { Storage } from "@chorux/storage";

const monitor: Mission = { owner: "worker", requester: "chief", kind: "monitor", history: [], seen: [] };

const checked = observeCycle([{
  id: "check", sessionId: "worker", role: "user", createdAt: 1,
  parts: [{ type: "tool_result", name: "Read", content: "leads.csv: 100 entries", id: "r" }],
}]);

test("checkpoint survives quiet checks, exact repeats and a fresh context", () => {
  const first = advanceMission(monitor, "CHECKPOINT: 3 leads\nREPORT\nFound A", 1);
  expect(first.report).toBe("Found A");
  const quiet = advanceMission(first.state, "CHECKPOINT: 4 leads\nQUIET", 2, checked);
  expect(quiet.report).toBe("");
  expect(missionInstructions(quiet.state)).toContain("4 leads");
  const repeat = advanceMission(quiet.state, "REPORT\nFound   A", 3);
  expect(repeat.report).toBe("");
  expect(repeat.state.reportedAt).toBe(1);
  expect(repeat.state.history).toHaveLength(3);
});

test("only finite work with a delivered result can finish", () => {
  const goal = { ...monitor, kind: "goal" as const };
  expect(advanceMission(monitor, "DONE\nFound A", 1).state.completed).toBe(false);
  expect(advanceMission(goal, "DONE", 1).state.completed).toBe(false);
  expect(advanceMission(goal, "CHECKPOINT: all checked\nDONE\n100 leads in leads.csv", 1, checked).state.completed).toBe(true);
  expect(advanceMission(goal, "DONE\nPublished", 1).state.completed).toBe(false);
  const blocked = advanceMission(goal, "BLOCKED\nSign in", 1);
  expect(blocked.report).toBe("Sign in");
  expect(advanceMission(blocked.state, "BLOCKED\nSign in", 2).report).toBe("");
});

test("first sweep and interrupted restart are distinct from ordinary schedules", () => {
  const db = new Storage(":memory:");
  try {
    const row = db.saveAutomation({ name: "news", prompt: "search", cwd: "/", scheduleKind: "hourly", scheduleTime: "00:00" });
    expect(missionDue(row, null, true)).toBe(false);
    expect(missionDue(row, monitor, false)).toBe(true);
    const running = { ...row, lastRunAt: 123, lastOutcome: "running" as const };
    expect(missionDue(running, monitor, false)).toBe(false);
    expect(missionDue(running, monitor, true)).toBe(true);
  } finally { db.close(); }
});

test("failed checks cannot silently finish a goal and recovery resets after progress", () => {
  const failed = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "Navigation failed", id: "t", isError: true }],
  }]);
  const first = advanceMission({ ...monitor, kind: "goal" }, "DONE\nSuccessfully sent", 1, failed, true);
  expect(first.state.completed).toBeFalse();
  expect(first.report).not.toContain("Successfully sent");
  expect(first.state.strategy).toBe("change");
  const second = advanceMission(first.state, "QUIET", 2, failed, true);
  expect(second.state.strategy).toBe("alternative");
  expect(second.report).toContain("дважды");
  const recovery = advanceMission(second.state, "CHECKPOINT: verified\nREPORT\nReceipt 3", 3);
  expect(recovery.state.blockedRuns).toBe(0);
  expect(recovery.state.strategy).toBe("normal");
});

test("feedback stays mission-specific, resolves contradictions and is reversible", () => {
  const more = recordFeedback(monitor, "msg", "Example A", { "👍": 1 });
  expect(missionInstructions(more)).toContain("Example A");
  expect(missionInstructions(monitor)).not.toContain("Example A");
  expect(recordFeedback(more, "msg", "A", { "👍": 1, "👎": 1 }).feedback).toEqual([]);
  const less = recordFeedback(more, "msg", "A", { "👎": 1 });
  expect(less.feedback?.[0]?.preference).toBe("less");
  expect(recordFeedback(less, "msg", "A", {}).feedback).toEqual([]);
});

test("browser handoff pauses the mission and earlier failures cannot leak into a later cycle", () => {
  const waiting = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: '{"status":"waiting_for_user"}', id: "t" }],
  }]);
  const check = advanceMission(monitor, "QUIET", 1, waiting, true);
  expect(check.state.waitingForBrowser).toBeTrue();
  expect(check.report).toContain("Continue");
  const resumed = observeCycle([{
    id: "previous", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "error", isError: true, id: "t" }],
  }, {
    id: "2", sessionId: "worker", role: "user", createdAt: 2,
    parts: [{ type: "tool_result", name: "WebSearch", content: "Checked", id: "t2" }],
  }], "previous");
  expect(resumed.tools).toEqual(["WebSearch"]);
  expect(advanceMission(check.state, "QUIET", 2, resumed).report).toBe("");
  expect(advanceMission(monitor, "QUIET", 3, observeCycle([])).report).toBeTruthy();
});

test("repeated results change approach without manufacturing news", () => {
  const a = advanceMission(monitor, "REPORT\nA", 1);
  const b = advanceMission(a.state, "REPORT\nA", 2);
  expect(b.report).toBe("");
  expect(b.state.strategy).toBe("change");
  const busy = observeCycle([{
    id: "b", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "Browser busy with another task", isError: true, id: "t" }],
  }]);
  expect(advanceMission(monitor, "BLOCKED\nLogin needed", 10, busy).state.retryAt).toBe(120010);
});

test("a DONE without tool work never finishes the goal and its success text is dropped", () => {
  const claim = advanceMission({ ...monitor, kind: "goal" }, "CHECKPOINT: crawled all pages\nDONE\nSent the summary to the client", 1, observeCycle([]));
  expect(claim.state.completed).toBe(false);
  expect(claim.report).not.toContain("Sent the summary");
  expect(claim.state.history.at(-1)?.status).toBe("BLOCKED");
  expect(claim.state.history.at(-1)?.note).not.toContain("crawled all pages");
  expect(claim.state.checkpoint).toBeUndefined();
});

test("a browser error followed by a successful read is still not evidence of success", () => {
  const afterError = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "Navigation failed", id: "t1", isError: true }],
  }, {
    id: "2", sessionId: "worker", role: "user", createdAt: 2,
    parts: [{ type: "tool_result", name: "Read", content: "page.html: ok", id: "t2" }],
  }]);
  expect(afterError.browserFailed).toBeTrue();
  expect(afterError.failed).toBeFalse();
  const goal = { ...monitor, kind: "goal" as const };
  const done = advanceMission(goal, "CHECKPOINT: confirmed\nDONE\nOrder placed", 1, afterError);
  expect(done.state.completed).toBe(false);
  expect(done.report).not.toContain("Order placed");
  expect(done.state.checkpoint).toBeUndefined();
  const quiet = advanceMission(goal, "QUIET", 1, afterError);
  expect(quiet.state.history.at(-1)?.status).toBe("BLOCKED");
  expect(quiet.report).toBeTruthy();
});

test("a failed browser step cannot be masked as QUIET and a successful retry restores it", () => {
  const fresh = advanceMission(monitor, "QUIET", 1, observeCycle([]));
  expect(fresh.state.history.at(-1)?.status).toBe("BLOCKED");
  expect(fresh.report).toBeTruthy();
  const failed = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "Navigation failed", id: "t", isError: true }],
  }]);
  expect(advanceMission(monitor, "QUIET", 2, failed).state.history.at(-1)?.status).toBe("BLOCKED");
  const retried = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: "Navigation failed", id: "t1", isError: true }],
  }, {
    id: "2", sessionId: "worker", role: "user", createdAt: 2,
    parts: [{ type: "tool_result", name: "Browser", content: "Export downloaded: report.csv", id: "t2" }],
  }]);
  expect(retried.browserFailed).toBeFalse();
  const recovered = advanceMission({ ...monitor, kind: "goal" }, "DONE\nExport downloaded", 3, retried);
  expect(recovered.state.completed).toBeTrue();
  expect(recovered.report).toContain("Export downloaded");
});

test("ordinary reports and the manual browser pause survive the stricter gate", () => {
  const tools = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "WebSearch", content: "New listing", id: "t" }],
  }]);
  const report = advanceMission(monitor, "CHECKPOINT: 5 leads\nREPORT\nNew listing", 1, tools);
  expect(report.report).toContain("New listing");
  expect(report.state.history.at(-1)?.status).toBe("REPORT");
  expect(report.state.checkpoint).toBe("5 leads");
  const waiting = observeCycle([{
    id: "1", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: '{"status":"waiting_for_user"}', id: "t" }],
  }]);
  const paused = advanceMission({ ...monitor, kind: "goal" }, "DONE\nSubmitted the form", 1, waiting);
  expect(paused.state.waitingForBrowser).toBeTrue();
  expect(paused.state.completed).toBeFalse();
  expect(paused.report).toContain("Continue");
});

test("publication claims require a matching destination in the current cycle", () => {
  const goal = { ...monitor, kind: "goal" as const };
  const link = "https://example.org/post/123";
  const seen = observeCycle([{
    id: "page", sessionId: "worker", role: "user", createdAt: 1,
    parts: [{ type: "tool_result", name: "Browser", content: JSON.stringify({ url: link, snapshot: "Post 123" }), id: "t" }],
  }]);
  const claim = "DONE\n**Пост опубликован.** [Ссылка](" + link + ")";
  expect(advanceMission(goal, claim, 1, checked).state.completed).toBeFalse();
  expect(advanceMission(goal, claim, 1, seen).state.completed).toBeTrue();
  expect(advanceMission(goal, "DONE\nPublished " + link + "4", 1, seen).state.completed).toBeFalse();
  expect(advanceMission(goal, "REPORT\nОпубликовано", 1, checked, true).report).not.toContain("Опубликовано");
});
