/**
 * Canonical session classification helpers shared by server and desktop UI.
 * Kept free of Node built-ins so browser bundles can import it directly.
 */

export interface SessionLikeMeta {
  meta?: Record<string, unknown> | null;
}

const BOT_SESSION_KINDS = new Set(["bot", "bot-group", "bot-agent", "bot-swarm"]);

export function isBotOrGroupSession(session: SessionLikeMeta | null | undefined): boolean {
  const meta = session?.meta;
  if (!meta) return false;
  if (typeof meta.kind === "string" && BOT_SESSION_KINDS.has(meta.kind)) return true;
  return typeof meta.botId === "string" || typeof meta.groupId === "string";
}

export function isStandardChatSession(session: SessionLikeMeta | null | undefined): boolean {
  const meta = session?.meta;
  if (!meta) return true;
  if (meta.hidden || meta.archived) return false;
  return !isBotOrGroupSession(session);
}
