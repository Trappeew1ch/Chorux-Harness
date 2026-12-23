import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  BotCoordinationDb,
  BotMemoryRepo,
  chunkTelegramText,
  hasWaitCycle,
  looksSecret,
  markdownToTelegramHtml,
  mentionSpans,
  nameProblem,
  querySessionArchive,
  resolveUserInvite,
} from "../src";

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("DS-Bot mentions & validation", () => {
  const bots = [
    { id: "b1", name: "Chief" },
    { id: "b2", name: "Research" },
    { id: "b3", name: "Researcher" },
    { id: "b4", name: "Лор" },
  ];

  test("extracts longest-match @Name and multi-language @all outside code/links/emails", () => {
    const text = [
      "Hey @Researcher and @Лор, please check with @Chief.",
      "Ignore `@Research`, ```@Chief```, mail@Chief.com and [@all](https://example.com).",
      "Now @все please chime in.",
    ].join("\n");

    const spans = mentionSpans(text, bots);
    expect(spans.map((s) => s.bot?.name ?? (s.all ? "@ALL" : ""))).toEqual([
      "Researcher",
      "Лор",
      "Chief",
      "@ALL",
    ]);
  });

  test("validates bot names against reserved room/self words and punctuation", () => {
    expect(nameProblem("")).toBeDefined();
    expect(nameProblem("bad@name")).toBeDefined();
    expect(nameProblem("all")).toBeDefined();
    expect(nameProblem("everyone")).toBeDefined();
    expect(nameProblem("все")).toBeDefined();
    expect(nameProblem("user")).toBeDefined();
    expect(nameProblem("you")).toBeDefined();
    expect(nameProblem("Research Lead")).toBeUndefined();
    expect(nameProblem("Лор")).toBeUndefined();
  });
});

describe("DS-Bot 3-way group protocol & cycle prevention", () => {
  const members = [
    { id: "chief", name: "Chief" },
    { id: "res", name: "Research" },
    { id: "ops", name: "Ops" },
  ];

  test("routes user messages to admin by default, explicit mentions when named, and ordered members on everyone/@all", () => {
    const adminDefault = resolveUserInvite({ members, adminId: "chief", mode: "admin" });
    expect(adminDefault.to).toEqual(["chief"]);

    const directMention = resolveUserInvite({
      members,
      adminId: "chief",
      mode: "admin",
      mentions: { found: [members[2]] },
    });
    expect(directMention.to).toEqual(["ops"]);

    const everyone = resolveUserInvite({ members, adminId: "chief", mode: "everyone" });
    expect(everyone.to).toEqual(["chief", "res", "ops"]);
    expect(everyone.ordered).toBe(true);

    const allCall = resolveUserInvite({
      members,
      adminId: "chief",
      mode: "admin",
      mentions: { all: true },
    });
    expect(allCall.to).toEqual(["chief", "res", "ops"]);
    expect(allCall.reason).toBe("user_all");
  });

  test("detects direct and transitive wait cycles", () => {
    const graph = {
      listOpenCalls: () => [
        { callerBotId: "a", calleeBotId: "b" },
        { callerBotId: "b", calleeBotId: "c" },
      ],
    };
    expect(hasWaitCycle(graph, "c", "a")).toBe(true);
    expect(hasWaitCycle(graph, "b", "a")).toBe(true);
    expect(hasWaitCycle(graph, "a", "a")).toBe(true);
    expect(hasWaitCycle(graph, "a", "d")).toBe(false);
    expect(hasWaitCycle(graph, "d", "a")).toBe(false);
  });
});

describe("DS-Bot Markdown Memory Repo", () => {
  test("stores MEMORY.md & [[topics]], blocks secrets, enforces 14d re-add guard, and ranks BM25 recall", () => {
    const dir = tempDir("chorux-mem-");
    try {
      const repo = new BotMemoryRepo(dir);
      const botScope = { kind: "bot" as const, botId: "b1" };
      const teamScope = { kind: "team" as const };

      expect(looksSecret("sk-proj-1234567890abcdef1234567890abcdef")).toBe(true);
      const secretRes = repo.remember(botScope, "API key is sk-proj-1234567890abcdef1234567890abcdef");
      expect(secretRes.ok).toBe(false);

      const m1 = repo.remember(botScope, "Primary target customers prefer concise bullet changelogs.", {
        pinned: true,
        by: "Chief",
      });
      expect(m1.ok).toBe(true);
      const m2 = repo.remember(botScope, "Always benchmark latency p99 before merging SQLite changes.", {
        topic: "sqlite",
        by: "Chief",
      });
      expect(m2.ok).toBe(true);
      const m3 = repo.remember(teamScope, "Staging server runs on port 4317.", { by: "Ops" });
      expect(m3.ok).toBe(true);

      const hits = repo.recall([botScope, teamScope], "SQLite p99 latency", 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].topic).toBe("sqlite");

      const removed = repo.forget(botScope, "bullet changelogs");
      expect(removed.ok).toBe(true);

      const botReadd = repo.remember(botScope, "Primary target customers prefer concise bullet changelogs.", {
        source: "bot",
      });
      expect(botReadd.ok).toBe(false);

      const userReadd = repo.remember(botScope, "Primary target customers prefer concise bullet changelogs.", {
        source: "user",
      });
      expect(userReadd.ok).toBe(true);

      const prompt = repo.renderForPrompt({ botId: "b1", query: "SQLite port" });
      expect(prompt).toContain("Persistent bot memory");
      expect(prompt).toContain("[[sqlite]]");
      expect(prompt).toContain("Staging server runs on port 4317");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DS-Bot SQLite Call & Return coordination", () => {
  test("tracks works, cycles, ask/answer, inbox notes, and request_id idempotency", () => {
    const db = new Database(":memory:");
    try {
      const coord = new BotCoordinationDb(db);
      const { work } = coord.openDelegation({
        callerBotId: "chief",
        targetBotId: "research",
        goal: "Compare WebSocket reconnect strategies",
        deliverTo: "me",
      });
      expect(work.workRef).toBe("W1");
      expect(coord.checkCycle("research", "chief")).toBe(true);
      expect(coord.checkCycle("chief", "ops")).toBe(false);

      const waiting = coord.askBack(work.workRef, "Include mobile browsers too?");
      expect(waiting?.status).toBe("waiting");
      expect(waiting?.question).toContain("mobile");

      const resumed = coord.answerWork(work.workRef, "Yes, Safari iOS matters most.");
      expect(resumed?.status).toBe("running");
      const inbox = coord.consumeUnreadNotes("research");
      expect(inbox.some((n) => n.text.includes("Safari iOS"))).toBe(true);
      expect(coord.consumeUnreadNotes("research")).toHaveLength(0);

      coord.attachWorkerSession(work.workId, "ses_worker_123");
      const settled = coord.settleWork(work.workId, "done", {
        summary: "Use exponential backoff + jitter",
        durationMs: 1240,
        toolCount: 4,
      });
      expect(settled?.workerSessionId).toBe("ses_worker_123");
      expect(settled?.durationMs).toBe(1240);
      expect(settled?.toolCount).toBe(4);
      expect(coord.listWorks({ botId: "chief", includeCaller: true })).toHaveLength(1);
      expect(coord.checkCycle("research", "chief")).toBe(false);

      coord.recordRequest("chief", "req-1", "research:goalA", "ok:#W1");
      expect(coord.admitRequest("chief", "req-1", "research:goalA")).toEqual({ status: "replay", receipt: "ok:#W1" });
      expect(coord.admitRequest("chief", "req-1", "research:goalB")).toEqual({ status: "conflict" });
    } finally {
      db.close();
    }
  });
});

describe("DS-Bot Archive Recall & Telegram formatting", () => {
  test("queries session archive overview, search, tool errors, and call_id", () => {
    const dir = tempDir("chorux-arch-");
    const storage = new Storage(join(dir, "arch.db"));
    try {
      const sess = storage.createSession({ cwd: dir, title: "Test" });
      storage.appendMessage({
        id: "m1",
        sessionId: sess.id,
        role: "user",
        createdAt: Date.now() - 1000,
        parts: [{ type: "text", text: "Deploy pipeline hit ECONNRESET earlier" }],
      });
      storage.startToolCall({
        id: "call_xyz",
        sessionId: sess.id,
        messageId: "m2",
        name: "Bash",
        input: { command: "bun test" },
        risk: "exec",
        startedAt: Date.now(),
      });
      storage.endToolCall("call_xyz", "error", "Detailed stderr: ECONNRESET at 127.0.0.1:4317");

      expect(querySessionArchive(storage, sess.id, "Test", { view: "overview" })).toContain("Tool calls recorded: 1 (1 failed/denied)");
      expect(querySessionArchive(storage, sess.id, "Test", { query: "ECONNRESET" })).toContain("ECONNRESET");
      expect(querySessionArchive(storage, sess.id, "Test", { view: "tools", onlyErrors: true })).toContain("call_xyz");
      expect(querySessionArchive(storage, sess.id, "Test", { callId: "call_xyz" })).toContain("Detailed stderr");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders safe Telegram HTML and splits long text cleanly", () => {
    const html = markdownToTelegramHtml("# Update\n**Status**: `ok` & [site](https://example.com)\n```\na < b\n```");
    expect(html).toContain("<b>Update</b>");
    expect(html).toContain("<b>Status</b>: <code>ok</code> &amp;");
    expect(html).toContain('<a href="https://example.com">site</a>');
    expect(html).toContain("<pre>a &lt; b</pre>");

    const long = `${"Paragraph one. ".repeat(200)}\n\n${"Paragraph two. ".repeat(200)}`;
    const chunks = chunkTelegramText(long, 3500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(3500);
  });
});

test("restart ends orphan calls without resending; waiting questions survive and can resume once",()=>{
  const db=new Database(":memory:");
  try {
    const ledger=new BotCoordinationDb(db);
    const open=(targetBotId:string)=>ledger.openDelegation({callerBotId:"chief",targetBotId,goal:"check",deliverTo:"me"}).work.workRef;
    const a=open("threads"), b=open("ops");
    ledger.askBack(b,"Which date?");
    expect(ledger.recoverInterruptedDelegations()).toBe(1);
    expect(ledger.checkCycle("threads","chief")).toBeFalse();
    expect(ledger.getWork(a)?.status).toBe("stopped");
    expect(ledger.answerWork(a,"retry")).toBeUndefined();
    expect(ledger.settleWork(a,"done")?.status).toBe("stopped");
    expect(ledger.getWork(b)?.status).toBe("waiting");
    expect(ledger.answerWork(b,"today")?.status).toBe("running");
    expect(ledger.answerWork(b,"today")).toBeUndefined();
  } finally {db.close();}
});

test("openSelfTask, cancelWorkTree cascades nested works, and restart recovers task works", () => {
  const db = new Database(":memory:");
  try {
    const ledger = new BotCoordinationDb(db);
    const parent = ledger.openSelfTask({ botId: "dot", goal: "Audit pricing & launch brief" });
    expect(parent.kind).toBe("task");
    expect(parent.status).toBe("running");
    expect(parent.callerBotId).toBe("dot");

    const child = ledger.openDelegation({
      callerBotId: "dot",
      targetBotId: "research",
      goal: "Gather competitor prices",
      deliverTo: "me",
      parentWorkId: parent.workId,
    }).work;

    const grandchild = ledger.openSelfTask({
      botId: "research",
      goal: "Parse pricing table",
      parentWorkId: child.workId,
    });

    const cancelled = ledger.cancelWorkTree(parent.workRef, "Cancelled by user", "Operator");
    expect(cancelled.map((w) => w.workId).sort()).toEqual([parent.workId, child.workId, grandchild.workId].sort());
    expect(ledger.getWork(parent.workId)?.status).toBe("stopped");
    expect(ledger.getWork(child.workId)?.status).toBe("stopped");
    expect(ledger.getWork(grandchild.workId)?.status).toBe("stopped");

    const orphanTask = ledger.openSelfTask({ botId: "dot", goal: "Orphaned on crash" });
    expect(ledger.recoverInterruptedDelegations()).toBe(1);
    expect(ledger.getWork(orphanTask.workId)?.status).toBe("stopped");
  } finally {
    db.close();
  }
});
