/** Toggle a single reaction key inside a serialized `meta.reactions` count map cleanly. */
export function toggleReactionMap(existing: unknown, reaction: string): Record<string, number> {
  const key = reaction.trim();
  const base: Record<string, number> = {};
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [k, v] of Object.entries(existing as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) base[k] = Math.floor(v);
    }
  }
  if (!key) return base;
  if (base[key]) delete base[key];
  else base[key] = 1;
  return base;
}
