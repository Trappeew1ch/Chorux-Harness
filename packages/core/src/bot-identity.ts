export const BOT_SHAPES = ["round", "square", "triangle", "diamond", "hex", "clover"] as const;
export const BOT_GAZES = ["calm", "side", "bright", "focused"] as const;

export interface BotAppearance {
  hue: number;
  shape: typeof BOT_SHAPES[number];
  gaze: typeof BOT_GAZES[number];
}

function identityHash(id: string) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

/** Keep bot hues outside the indigo/violet/magenta HSL band (228..336deg). */
function snapSafeHue(raw: number): number {
  const normalized = ((raw % 360) + 360) % 360;
  return normalized >= 228 && normalized < 336 ? (normalized + 108) % 360 : normalized;
}

export function identityHue(id: string) {
  // Map hash into 252 safe degrees ([0..228) U [336..360)) for crisp warm amber, emerald, cyan, cobalt & coral hues.
  const unit = identityHash(id) / 0x100000000;
  const band = unit * 252;
  return band >= 228 ? band + 108 : band;
}

export function botAppearance(bot: { id: string; name: string; role: string; appearance?: BotAppearance }): BotAppearance {
  if (bot.appearance) {
    return { ...bot.appearance, hue: snapSafeHue(bot.appearance.hue) };
  }
  if (bot.name === "Chief" && bot.role === "chief") return { hue: 32, shape: "diamond", gaze: "focused" };
  if (bot.name === "Research" && bot.role === "research") return { hue: 214, shape: "round", gaze: "calm" };
  const hash = identityHash(bot.id);
  return {
    hue: identityHue(bot.id),
    shape: BOT_SHAPES[hash % BOT_SHAPES.length],
    gaze: BOT_GAZES[(hash >>> 8) % BOT_GAZES.length],
  };
}

function pickDistinct<T extends string>(preferred: T, pool: readonly T[], usedItems: readonly T[]): T {
  const counts = new Map<T, number>(pool.map((item) => [item, 0]));
  for (const item of usedItems) {
    if (counts.has(item)) counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  if ((counts.get(preferred) ?? 0) === 0) return preferred;
  const startIdx = Math.max(0, pool.indexOf(preferred));
  let best = preferred;
  let minCount = Infinity;
  for (let i = 1; i <= pool.length; i++) {
    const candidate = pool[(startIdx + i) % pool.length];
    const count = counts.get(candidate) ?? 0;
    if (count < minCount) {
      minCount = count;
      best = candidate;
    }
  }
  return best;
}

export function availableBotAppearance(
  preferred: BotAppearance,
  used: readonly BotAppearance[],
  opts?: { varyShape?: boolean },
): BotAppearance {
  const varyShape = opts?.varyShape ?? true;
  const shape = varyShape ? pickDistinct(preferred.shape, BOT_SHAPES, used.map((u) => u.shape)) : preferred.shape;
  const gaze = varyShape ? pickDistinct(preferred.gaze, BOT_GAZES, used.map((u) => u.gaze)) : preferred.gaze;
  let hue = snapSafeHue(preferred.hue);
  let widest = -1;
  // Candidates radiate around the safe color wheel so duplicates get visibly distinct colors.
  for (let variation = 0; variation < 24; variation++) {
    const candidate = snapSafeHue(preferred.hue + variation * 137.508);
    let clearance = Infinity;
    for (const item of used) {
      const delta = Math.abs(item.hue - candidate);
      clearance = Math.min(clearance, delta, 360 - delta);
    }
    if (clearance >= 31) return { hue: candidate, shape, gaze };
    if (clearance > widest) {
      widest = clearance;
      hue = candidate;
    }
  }
  return { hue, shape, gaze };
}
