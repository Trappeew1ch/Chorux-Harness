import type { Effort } from "@chorux/core";
import type { BotModelTier, BotProfile, BotRoutingConfig, BotTierBinding } from "./bots";

/* ------------------------------------------------------------------ */
/* Bot model routing: pick a tier per turn, bind tier -> model          */
/* ------------------------------------------------------------------ */

/** One provider connection with the chat models it advertises. */
export interface ProviderCatalogEntry {
  providerId: string;
  providerName?: string;
  protocol?: string;
  models: string[];
}

export type ResolvedEffort = Exclude<Effort, "auto">;

const EFFORT_ORDER: Record<ResolvedEffort, number> = {
  standard: 0,
  high: 1,
  xhigh: 2,
  ultracode: 3,
};

/** "auto" / "ultracode" / undefined mean "let the tier decide" -> standard. */
function normalizeEffort(effort?: Effort): ResolvedEffort {
  if (!effort || effort === "auto" || effort === "ultracode") return "standard";
  return effort;
}

function maxEffort(a: ResolvedEffort, b: ResolvedEffort): ResolvedEffort {
  return EFFORT_ORDER[a] >= EFFORT_ORDER[b] ? a : b;
}

interface CatalogCandidate {
  providerId: string;
  providerName: string;
  protocol: string;
  model: string;
  index: number;
}

function flattenCatalog(catalog: ProviderCatalogEntry[]): CatalogCandidate[] {
  const out: CatalogCandidate[] = [];
  let index = 0;
  for (const entry of catalog ?? []) {
    if (!entry) continue;
    const providerId = typeof entry.providerId === "string" ? entry.providerId.trim() : "";
    for (const raw of entry.models ?? []) {
      const model = typeof raw === "string" ? raw.trim() : "";
      if (!model) continue;
      out.push({
        providerId,
        providerName: typeof entry.providerName === "string" ? entry.providerName : "",
        protocol: typeof entry.protocol === "string" ? entry.protocol : "",
        model,
        index: index++,
      });
    }
  }
  return out;
}

function isFreeModel(model: string, providerId = ""): boolean {
  const m = model.toLowerCase();
  if (/(?:^|[-_:/.])free$/.test(m) || /(?:^|[-_:/.])free[-_:/.]/.test(m) || /\bfree\b/.test(m)) return true;
  return /opencode/i.test(providerId) && /free/.test(m);
}

function bestCandidate(
  candidates: CatalogCandidate[],
  score: (candidate: CatalogCandidate) => number,
): CatalogCandidate | undefined {
  let best: CatalogCandidate | undefined;
  let bestScore = 0;
  for (const candidate of candidates) {
    const current = score(candidate);
    if (current > bestScore) {
      best = candidate;
      bestScore = current;
    }
  }
  return best;
}

function bindingOf(candidate: CatalogCandidate, effort: ResolvedEffort): BotTierBinding {
  return {
    ...(candidate.providerId ? { providerId: candidate.providerId } : {}),
    model: candidate.model,
    effort,
  };
}

/* ---------------------------- tier scoring ---------------------------- */

/** Cheapest thing that can still click, read and summarize. */
function mechanicalScore(model: string, providerId: string): number {
  const m = model.toLowerCase();
  if (isFreeModel(m, providerId)) return 100 + (/opencode/i.test(providerId) ? 5 : 0);
  if (/flash-lite/.test(m)) return 80;
  if (/mini/.test(m)) return 70;
  if (/haiku/.test(m)) return 60;
  if (/nano/.test(m)) return 50;
  if (/flash/.test(m)) return 40;
  if (/lite/.test(m)) return 35;
  return 0;
}

/** Best writer / analyst for posts, threads and news synthesis. */
function creativeScore(model: string): number {
  const m = model.toLowerCase();
  if (/gemini-4-/.test(m)) return 100;
  if (/gpt-5\.4-mini/.test(m)) return 95;
  if (/gpt-5/.test(m)) return 85;
  if (/claude-sonnet/.test(m) || /sonnet/.test(m)) return 75;
  if (/muse-spark/.test(m)) return 70;
  if (/deepseek-v4\.1-flash/.test(m)) return 60;
  if (/gemini-3/.test(m)) return 55;
  if (/gpt-4/.test(m) || /claude/.test(m)) return 40;
  return 0;
}

/** Strongest reasoning / flagship model for plans, audits and delegation. */
function orchestratorScore(model: string): number {
  const m = model.toLowerCase();
  if (/hydrogen/.test(m)) return 120;
  if (/opus/.test(m)) return 110;
  if (/gpt-5/.test(m) && !/mini/.test(m)) return 100;
  if (/(?:^|[-_/:.])o3(?:$|[-_/:.\s])/.test(m)) return 90;
  if (/deepseek-r1/.test(m)) return 80;
  if (/neon/.test(m)) return 70;
  return 0;
}

/**
 * Best-effort tier bindings derived from whatever the provider catalog offers.
 * Used when a bot (or the global routing config) has no explicit binding.
 */
export function autoPickTierBindings(
  catalog: ProviderCatalogEntry[],
  fallback?: BotTierBinding,
): Partial<Record<BotModelTier, BotTierBinding>> {
  const candidates = flattenCatalog(catalog);

  const mechanical = bestCandidate(candidates, (c) => mechanicalScore(c.model, c.providerId));
  const creative = bestCandidate(candidates, (c) => creativeScore(c.model));
  const orchestrator = bestCandidate(candidates, (c) => orchestratorScore(c.model)) ?? creative;

  const picked: Partial<Record<BotModelTier, BotTierBinding>> = {};
  if (mechanical) picked.mechanical = bindingOf(mechanical, "standard");
  else if (fallback) picked.mechanical = { ...fallback };

  if (creative) picked.creative = bindingOf(creative, "standard");
  else if (fallback) picked.creative = { ...fallback };

  if (orchestrator) picked.orchestrator = bindingOf(orchestrator, "high");
  else if (fallback) picked.orchestrator = { ...fallback };

  return picked;
}

/* --------------------------- turn classification --------------------------- */

const MECHANICAL_TOOLS = new Set([
  "Browser",
  "DesktopControl",
  "Bash",
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "Wait",
  "Automations",
]);

const MECHANICAL_PROMPT_RE = new RegExp(
  [
    // English browser / status verbs
    "(?:^|[^a-zа-яё])(?:click|scroll|navigate|press)(?:[^a-zа-яё]|$)",
    "(?:^|[^a-zа-яё])(?:open|go to|switch to)\\s+(?:the\\s+|this\\s+)?[^\\n]{0,30}(?:tab|page|site|browser|link|url)",
    "check\\s+(?:the\\s+)?status",
    "status\\s+check",
    "publish[-\\s]?ready",
    "ready[-\\s]to[-\\s]publish",
    // Russian equivalents
    "(?:^|[^a-zа-яё])(?:клик\\w*|нажм\\w*|нажать|проскролл\\w*|скролл\\w*)",
    "(?:открой|открыть|перейди|зайди|переключись)\\s+[^\\n]{0,30}(?:вкладк|страниц|сайт|ссылк|браузер|таб)",
    "(?:провер[ьи]|глянь|посмотри)\\s+(?:текущ\\w*\\s+)?статус",
    "готов\\S*\\s+к\\s+публикации",
  ].join("|"),
  "i",
);

const ORCHESTRATOR_PROMPT_RE = new RegExp(
  [
    "(?:^|[^a-zа-яё])(?:strateg|roadmap|architect|audit|delegat)",
    "(?:^|[^a-zа-яё])(?:content[-\\s]+plan|plan(?:ning)?\\s+(?:(?:the|a)\\s+)?content)",
    "team\\s+(?:setup|set-up|plan)|set\\s+up\\s+(?:the\\s+)?(?:team|bots)",
    "(?:^|[^a-zа-яё])(?:стратег|контент[-\\s]?план|план[а-яё]*\\s+контент|архитект|делегир|разбор)",
    "(?:^|[^а-яё])аудит(?:а|у|ом|е|ы|ов)?(?![а-яё])",
    "настрой[а-яё]*\\s+(?:бот|команд)|структур[а-яё]*\\s+(?:сайт|страниц)",
  ].join("|"),
  "i",
);

const ORCHESTRATOR_ROLE_RE = /chief|orchestrat|coordinator|lead|руковод|главн/i;

export interface ClassifyBotTurnInput {
  turn: number;
  userPrompt: string;
  lastTools: string[];
  isRoutine?: boolean;
  isProactive?: boolean;
  botRole?: string;
  isChief?: boolean;
}

function allMechanical(tools: string[]): boolean {
  if (tools.length === 0) return false;
  return tools.every((tool) => MECHANICAL_TOOLS.has(tool.trim()));
}

/** Which model tier should answer this turn. */
export function classifyBotTurnTier(input: ClassifyBotTurnInput): BotModelTier {
  const prompt = typeof input.userPrompt === "string" ? input.userPrompt : "";
  const tools = Array.isArray(input.lastTools) ? input.lastTools : [];

  // Explicit analytical / planning intent wins over turn mechanics: a scheduled or
  // post-Browser turn that still asks for a site audit, strategy or content plan
  // needs the orchestrator, not the cheap clicking model.
  if (ORCHESTRATOR_PROMPT_RE.test(prompt)) return "orchestrator";

  if (input.isProactive || input.isRoutine) return "mechanical";
  if (input.turn > 1 && allMechanical(tools)) return "mechanical";
  if (MECHANICAL_PROMPT_RE.test(prompt)) return "mechanical";

  if (input.isChief && input.turn === 1) return "orchestrator";
  if (input.turn === 1 && typeof input.botRole === "string" && ORCHESTRATOR_ROLE_RE.test(input.botRole)) {
    return "orchestrator";
  }

  return "creative";
}

/* ------------------------------- resolution ------------------------------- */

export interface ResolveBotTurnRouteInput {
  bot: BotProfile;
  globalRouting?: BotRoutingConfig;
  catalog: ProviderCatalogEntry[];
  turn: number;
  userPrompt: string;
  lastTools: string[];
  isRoutine?: boolean;
  isProactive?: boolean;
  forceEconomy?: boolean;
}

export interface BotTurnRoute {
  tier: BotModelTier;
  providerId?: string;
  model?: string;
  effort?: ResolvedEffort;
}

function routeFrom(
  bot: BotProfile,
  tier: BotModelTier,
  binding: BotTierBinding | undefined,
  effort: ResolvedEffort,
): BotTurnRoute {
  const providerId = binding?.providerId ?? bot.providerId;
  const model = binding?.model ?? bot.model;
  return {
    tier,
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    effort,
  };
}

function botOwnBinding(bot: BotProfile): BotTierBinding | undefined {
  if (!bot.model) return undefined;
  return {
    ...(bot.providerId ? { providerId: bot.providerId } : {}),
    model: bot.model,
    ...(bot.effort ? { effort: bot.effort } : {}),
  };
}

/** Final provider/model/effort for one bot turn, honoring economy/quality overrides. */
export function resolveBotTurnRoute(input: ResolveBotTurnRouteInput): BotTurnRoute {
  const { bot } = input;
  const auto = autoPickTierBindings(input.catalog ?? [], botOwnBinding(bot));
  const own = botOwnBinding(bot);

  const tier = classifyBotTurnTier({
    turn: input.turn,
    userPrompt: input.userPrompt,
    lastTools: input.lastTools ?? [],
    isRoutine: input.isRoutine,
    isProactive: input.isProactive,
    botRole: bot.role,
    isChief: bot.isChief,
  });

  const pick = (name: BotModelTier): BotTierBinding | undefined =>
    bot.routing?.[name] ?? input.globalRouting?.[name] ?? auto[name];

  const mode = bot.routing?.mode ?? input.globalRouting?.mode ?? "balanced";

  if (mode === "single") {
    return {
      ...routeFrom(bot, tier, own, normalizeEffort(bot.effort)),
    };
  }

  if (input.forceEconomy || mode === "economy") {
    return routeFrom(bot, "mechanical", pick("mechanical"), "standard");
  }

  if (mode === "quality") {
    const binding = pick("orchestrator") ?? pick("creative") ?? own;
    return routeFrom(bot, "orchestrator", binding, maxEffort("high", normalizeEffort(binding?.effort)));
  }

  // balanced / custom
  const binding = pick(tier);
  return routeFrom(bot, tier, binding, normalizeEffort(binding?.effort ?? bot.effort));
}

/* ------------------------------ fuzzy matching ------------------------------ */

const FREE_QUERY_RE = /free|бесплат|дешев|дешёв|cheap|economy|эконом|бюджет|budget|недорог/i;

function effortForModel(model: string): ResolvedEffort {
  const m = model.toLowerCase();
  if (/opus|hydrogen|deepseek-r1/.test(m)) return "high";
  if (/(?:^|[-_/:.])o3(?:$|[-_/:.])/.test(m)) return "high";
  return "standard";
}

/**
 * Turn a loose human query ("free", "бесплатн", "deepseek free",
 * "opencode free", "sonnet", an exact model id...) into a concrete model.
 */
export function fuzzyMatchModel(query: string, catalog: ProviderCatalogEntry[]): BotTierBinding | null {
  const raw = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!raw) return null;
  const candidates = flattenCatalog(catalog);
  if (candidates.length === 0) return null;

  const wantsFree = FREE_QUERY_RE.test(raw);

  // 1. Exact model id (optionally provider-qualified).
  const exact = candidates.find((c) => {
    const model = c.model.toLowerCase();
    if (model === raw) return true;
    const provider = c.providerId.toLowerCase();
    return provider.length > 0 && (raw === `${provider}/${model}` || raw === `${provider}:${model}`);
  });
  if (exact) return toBinding(exact);

  const tokens = raw.split(/[\s,+/]+/).filter(Boolean);
  const allTokensInModel = (c: CatalogCandidate) =>
    tokens.every((token) => freeToken(token, c) || c.model.toLowerCase().includes(token));
  const anyTokenInModel = (c: CatalogCandidate) =>
    tokens.some((token) => freeToken(token, c) || c.model.toLowerCase().includes(token));
  const tokenMatches = (c: CatalogCandidate) => {
    const haystack = `${c.model} ${c.providerId} ${c.providerName} ${c.protocol}`.toLowerCase();
    return tokens.every((token) => freeToken(token, c) || haystack.includes(token));
  };

  const rank = (list: CatalogCandidate[], scorer: (c: CatalogCandidate) => boolean, modelScorer: (c: CatalogCandidate) => boolean) => {
    let best: CatalogCandidate | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const candidate of list) {
      const free = isFreeModel(candidate.model, candidate.providerId);
      if (wantsFree && !free) continue;
      if (!scorer(candidate)) continue;
      let score = 0;
      if (wantsFree && free) score += 1000;
      if (modelScorer(candidate)) score += 100;
      if (matchCount(candidate) === tokens.length) score += 10;
      score -= candidate.index * 0.001;
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  };

  function freeToken(token: string, c: CatalogCandidate): boolean {
    if (!FREE_QUERY_RE.test(token)) return false;
    return isFreeModel(c.model, c.providerId);
  }

  function matchCount(c: CatalogCandidate): number {
    const haystack = `${c.model} ${c.providerId} ${c.providerName}`.toLowerCase();
    return tokens.filter((token) => freeToken(token, c) || haystack.includes(token)).length;
  }

  // 2. Every token matches some part of the model/provider.
  const strict = rank(candidates, tokenMatches, allTokensInModel);
  if (strict) return toBinding(strict);

  // 3. Free/cheap intent with no token hit: cheapest usable model wins.
  if (wantsFree) {
    const mechanical = autoPickTierBindings(catalog).mechanical;
    if (mechanical && isFreeModel(mechanical.model, mechanical.providerId)) return { ...mechanical };
  }

  // 4. Partial match on the model id itself.
  const loose = rank(candidates, anyTokenInModel, anyTokenInModel);
  if (loose) return toBinding(loose);

  return null;

  function toBinding(candidate: CatalogCandidate): BotTierBinding {
    return {
      ...(candidate.providerId ? { providerId: candidate.providerId } : {}),
      model: candidate.model,
      effort: effortForModel(candidate.model),
    };
  }
}
