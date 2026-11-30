export const BOT_SHAPES = ["round", "square", "triangle", "diamond"] as const;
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

export function identityHue(id: string) {
  return 360 * (identityHash(id) / 0x100000000);
}

export function botAppearance(bot: { id: string; name: string; role: string; appearance?: BotAppearance }): BotAppearance {
  if (bot.appearance) return bot.appearance;
  if (bot.name === "Research" && bot.role === "research") return { hue: 214, shape: "round", gaze: "calm" };
  const hash = identityHash(bot.id);
  return {
    hue: identityHue(bot.id),
    shape: BOT_SHAPES[hash % BOT_SHAPES.length],
    gaze: BOT_GAZES[(hash >>> 8) % BOT_GAZES.length],
  };
}

export function availableBotAppearance(preferred: BotAppearance, used: readonly BotAppearance[]): BotAppearance {
  let hue = preferred.hue;
  let widest = -1;
  // Candidates radiate around the color wheel so duplicates get visibly different colors.
  for (let variation = 0; variation < 24; variation++) {
    const candidate = (preferred.hue + variation * 137.508) % 360;
    let clearance = Infinity;
    for (const { hue } of used) {
      const delta = Math.abs(hue - candidate);
      clearance = Math.min(clearance, delta, 360 - delta);
    }
    if (clearance >= 31) return { ...preferred, hue: candidate };
    if (clearance > widest) {
      widest = clearance;
      hue = candidate;
    }
  }
  return { ...preferred, hue };
}
