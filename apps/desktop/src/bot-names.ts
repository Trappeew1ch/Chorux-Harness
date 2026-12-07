const ROLE_NAME_POOLS: Record<string, readonly string[]> = {
  chief: [
    "Vesper", "Meridian", "Atlas", "Solstice", "Astra", "Sovereign", "Helios", "Cairn", "Nexus", "Orion",
  ],
  research: [
    "Lyra", "Kepler", "Clio", "Thales", "Sagan", "Vega", "Archive", "Lumen", "Herald", "Sage",
  ],
  "fact-check": [
    "Veritas", "Prism", "Aegis", "Censor", "Vigil", "Kestrel", "Axis", "Probe", "Auden", "Sieve",
  ],
  ops: [
    "Anvil", "Forge", "Talon", "Vector", "Rivet", "Pylon", "Cinder", "Gantry", "Foundry", "Slate",
  ],
  monitor: [
    "Beacon", "Pulse", "Argus", "Horizon", "Watchman", "Sonar", "Echo", "Siren", "Flare", "Radix",
  ],
  custom: [
    "Nova", "Juno", "Wren", "Zephyr", "Corvus", "Iris", "Sable", "Lark", "Flint", "Ember",
  ],
};

const ALL_NAMES = Object.values(ROLE_NAME_POOLS).flat();

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

export function suggestUniqueBotName(
  role: string,
  existingNames: readonly string[],
  exclude: readonly string[] = [],
): string {
  const taken = new Set([
    ...existingNames.map(normalizeKey),
    ...exclude.map(normalizeKey),
  ]);
  const pool = ROLE_NAME_POOLS[role] ?? ROLE_NAME_POOLS.custom;
  for (const candidate of pool) {
    if (!taken.has(normalizeKey(candidate))) return candidate;
  }
  for (const candidate of ALL_NAMES) {
    if (!taken.has(normalizeKey(candidate))) return candidate;
  }
  const base = pool[0] ?? "Agent";
  let suffix = 2;
  while (taken.has(normalizeKey(`${base} ${suffix}`))) suffix++;
  return `${base} ${suffix}`;
}

export function suggestBotNameOptions(
  role: string,
  existingNames: readonly string[],
  currentName: string,
  count = 3,
): string[] {
  const taken = new Set([
    ...existingNames.map(normalizeKey),
    normalizeKey(currentName),
  ]);
  const pool = [
    ...(ROLE_NAME_POOLS[role] ?? ROLE_NAME_POOLS.custom),
    ...ALL_NAMES,
  ];
  const picked: string[] = [];
  for (const candidate of pool) {
    const key = normalizeKey(candidate);
    if (taken.has(key)) continue;
    taken.add(key);
    picked.push(candidate);
    if (picked.length >= count) break;
  }
  return picked;
}
