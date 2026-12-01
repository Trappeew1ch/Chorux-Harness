/*
 * Ported from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * 3-way group message routing protocol (`visible` / `invite` / `call` / `result`)
 * and directed wait-cycle prevention.
 */

export const ROOM_MESSAGE_KINDS = ["visible", "invite", "call"] as const;
export type RoomReplyMode = "admin" | "everyone";

export type RoomRoute =
  | { kind: "visible" | "note" }
  | { kind: "invite"; to: string[]; ordered?: boolean; reason?: string }
  | { kind: "call" | "request"; to: string[]; expectsResult?: boolean; follows?: string; callId?: string; parentWorkId?: string }
  | { kind: "result"; to: string[]; callId?: string; batch?: string };

const uniqueIds = (ids: string[] | undefined): string[] =>
  [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && id !== ""))];

export const roomVisible = (): RoomRoute => ({ kind: "visible" });
export const roomNote = (): RoomRoute => ({ kind: "note" });

export const roomInvite = (
  ids: string[],
  opts: { ordered?: boolean; reason?: string } = {},
): RoomRoute => ({
  kind: "invite",
  to: uniqueIds(ids),
  ...(opts.ordered ? { ordered: true } : {}),
  ...(opts.reason ? { reason: opts.reason } : {}),
});

export const roomCall = (
  ids: string[],
  opts: { expectsResult?: boolean; follows?: string; callId?: string; parentWorkId?: string } = {},
): RoomRoute => ({
  kind: "call",
  to: uniqueIds(ids),
  ...(opts.expectsResult !== false ? { expectsResult: true } : {}),
  ...(opts.follows ? { follows: opts.follows } : {}),
  ...(opts.callId ? { callId: opts.callId } : {}),
  ...(opts.parentWorkId ? { parentWorkId: opts.parentWorkId } : {}),
});

export const roomResult = (caller?: string, callId?: string): RoomRoute => ({
  kind: "result",
  to: typeof caller === "string" && caller !== "" ? [caller] : [],
  ...(callId ? { callId, batch: callId } : {}),
});

export const isVisibleRoute = (route?: RoomRoute | null): boolean =>
  route === undefined || route === null || route.kind === "visible" || route.kind === "note";
export const isInviteRoute = (route?: RoomRoute | null): boolean => route?.kind === "invite";
export const isCallRoute = (route?: RoomRoute | null): boolean => route?.kind === "call" || route?.kind === "request";
export const isResultRoute = (route?: RoomRoute | null): boolean => route?.kind === "result";

export function addressedMembers<T extends { id: string }>(
  route: RoomRoute | undefined,
  members: T[],
  senderId?: string,
): T[] {
  if (!route || isVisibleRoute(route) || !("to" in route) || !Array.isArray(route.to)) return [];
  const byId = new Map(members.map((member) => [member.id, member]));
  return uniqueIds(route.to)
    .filter((id) => id !== senderId && byId.has(id))
    .map((id) => byId.get(id)!);
}

export function explicitCallees<T extends { id: string }>(
  route: RoomRoute | undefined,
  members: T[],
  senderId?: string,
): T[] {
  if (!isCallRoute(route)) return [];
  return addressedMembers(route, members, senderId);
}

/** Resolves who a user message invites to speak (`invite` only, never creates Bot `call` edges). */
export function resolveUserInvite<T extends { id: string }>(input: {
  members: T[];
  adminId?: string | null;
  mode?: RoomReplyMode;
  mentions?: { all?: boolean; found?: T[] };
}): Extract<RoomRoute, { kind: "invite" }> {
  const { members, adminId = null, mode = "admin", mentions } = input;
  const admin = adminId ? members.find((bot) => bot.id === adminId) : undefined;
  const found = (mentions?.found ?? []).filter(Boolean);
  if (found.length > 0 && mentions?.all !== true) {
    return roomInvite(found.map((bot) => bot.id), { ordered: false, reason: "user_mention" }) as Extract<RoomRoute, { kind: "invite" }>;
  }
  if (mentions?.all !== true && mode === "admin" && admin !== undefined) {
    return roomInvite([admin.id], { ordered: false, reason: "user_admin" }) as Extract<RoomRoute, { kind: "invite" }>;
  }
  const orderedMembers = admin !== undefined
    ? [admin, ...members.filter((bot) => bot.id !== admin.id)]
    : [...members];
  return roomInvite(orderedMembers.map((bot) => bot.id), {
    ordered: mentions?.all !== true && orderedMembers.length > 1,
    reason: mentions?.all === true ? "user_all" : "user_everyone",
  }) as Extract<RoomRoute, { kind: "invite" }>;
}

export function classifyBotGroupSpeech(input: {
  resultRef?: string;
  activeCallId?: string;
  askedBy?: string;
}): RoomRoute {
  if (input.resultRef) return roomVisible();
  if (input.activeCallId && input.askedBy) return roomResult(input.askedBy, input.activeCallId);
  if (input.askedBy) return roomResult(input.askedBy);
  return roomVisible();
}

export interface OpenCallGraph {
  listOpenCalls(roomId?: string): Array<{ callerBotId: string; calleeBotId: string; parentWorkId?: string; childWorkId?: string }>;
}

/**
 * Directed wait-cycle detection for Bot-to-Bot delegations:
 * returns true if `targetBotId` is directly or transitively waiting on `callerBotId`.
 */
export function hasWaitCycle(
  graph: OpenCallGraph,
  callerBotId: string,
  targetBotId: string,
  roomId?: string,
): boolean {
  if (!callerBotId || !targetBotId) return false;
  if (callerBotId === targetBotId) return true;
  const calls = graph.listOpenCalls(roomId);
  const visited = new Set<string>([targetBotId]);
  const queue = [targetBotId];
  while (queue.length > 0) {
    const waitingBot = queue.shift()!;
    for (const call of calls) {
      if (call.callerBotId !== waitingBot) continue;
      if (call.calleeBotId === callerBotId) return true;
      if (!visited.has(call.calleeBotId)) {
        visited.add(call.calleeBotId);
        queue.push(call.calleeBotId);
      }
    }
  }
  return false;
}
