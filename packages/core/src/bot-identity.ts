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

export function availableBotAppearance(preferred: BotAppearance, used: readonly BotAppearance[]): BotAppearance {
  let hue = preferred.hue;
  let widest = -1;
  // Candidates radiate around the safe color wheel so duplicates get visibly distinct colors.
  for (let variation = 0; variation < 24; variation++) {
    const candidate = snapSafeHue(preferred.hue + variation * 137.508);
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
