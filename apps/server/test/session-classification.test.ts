import { describe, expect, test } from "bun:test";
import { isBotOrGroupSession, isStandardChatSession } from "@chorux/core";
import { Storage } from "@chorux/storage";

describe("session classification", () => {
  test("classifies individual bots, bot groups, and sub-agents outside standard chat sessions", () => {
    expect(isBotOrGroupSession({ meta: { kind: "bot", botId: "bot_1" } })).toBe(true);
    expect(isBotOrGroupSession({ meta: { kind: "bot-group", groupId: "grp_team", groupName: "Team Room" } })).toBe(true);
    expect(isBotOrGroupSession({ meta: { kind: "bot-agent", botId: "bot_1" } })).toBe(true);
    expect(isBotOrGroupSession({ meta: { groupId: "grp_1" } })).toBe(true);
    expect(isBotOrGroupSession({ meta: { mode: "chat" } })).toBe(false);

    expect(isStandardChatSession({ meta: { kind: "bot-group", groupId: "grp_team" } })).toBe(false);
    expect(isStandardChatSession({ meta: { kind: "bot", botId: "bot_1" } })).toBe(false);
    expect(isStandardChatSession({ meta: { hidden: true } })).toBe(false);
    expect(isStandardChatSession({ meta: { archived: true } })).toBe(false);
    expect(isStandardChatSession({ meta: { mode: "chat" } })).toBe(true);
  });

  test("starter chat provisioning recognizes when only a bot-group room exists", () => {
    const db = new Storage(":memory:");
    try {
      db.createSession({
        cwd: "/tmp",
        title: "group: Team Room",
        meta: { kind: "bot-group", groupId: "grp_team", groupName: "Team Room", permissions: "auto" },
      });
      const visible = db.listSessions(50).filter((s) => !s.meta?.hidden && !s.meta?.archived);
      expect(visible.some((s) => isStandardChatSession(s))).toBe(false);

      const chat = db.createSession({ cwd: "/tmp", title: "New session", meta: { mode: "chat" } });
      const visibleAfter = db.listSessions(50).filter((s) => !s.meta?.hidden && !s.meta?.archived);
      expect(visibleAfter.find((s) => isStandardChatSession(s))?.id).toBe(chat.id);
    } finally {
      db.close();
    }
  });
});
