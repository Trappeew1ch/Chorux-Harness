/* ------------------------------------------------------------------ */
/* Persistent memory: durable facts, preferences and workflows         */
/* ------------------------------------------------------------------ */

export type MemoryCategory = "preference" | "workflow" | "fact" | "contact" | "project";

export const MEMORY_CATEGORIES: MemoryCategory[] = ["preference", "workflow", "fact", "contact", "project"];

export interface MemoryItem {
  id: string;
  scope: string;
  category: MemoryCategory;
  text: string;
  tags: string[];
  source?: string;
  botId?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryCandidate {
  text: string;
  category: MemoryCategory;
  tags: string[];
}

/* ------------------------------------------------------------------ */
/* Secret detection                                                    */
/* ------------------------------------------------------------------ */

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bsk-(?!ant-)[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
];

const CREDENTIAL_HINT = /\b(password|passwd|pwd|passphrase|api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|token)\b/i;

/**
 * Conservative credential sniffing used before anything reaches memory or a
 * recorded skill. Normal prose ("my password vault", "prefer dark mode") must
 * never trip this.
 */
export function looksLikeSecret(text: string): boolean {
  if (!text) return false;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  const hint = CREDENTIAL_HINT.exec(text);
  if (!hint) return false;
  const tail = text.slice(hint.index + hint[0].length);
  const assignment = /^\s*(?:is|was)?\s*[:=]\s*["'`]?([^\s"'`,;]{8,})/i.exec(tail);
  if (!assignment) return false;
  const value = assignment[1];
  if (/^<.*>$/.test(value)) return false;
  if (/^\{\{.*\}\}$/.test(value)) return false;
  if (/^(?:x{4,}|\*{4,}|\.{4,}|_{4,})$/i.test(value)) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Categories                                                          */
/* ------------------------------------------------------------------ */

export function normalizeMemoryCategory(raw?: string): MemoryCategory {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "preference" || value === "preferences" || value === "style" || value === "tone") return "preference";
  if (value === "workflow" || value === "process" || value === "procedure" || value === "recipe") return "workflow";
  if (value === "contact" || value === "people" || value === "person") return "contact";
  if (value === "project" || value === "repo" || value === "codebase") return "project";
  if (value === "fact" || value === "facts" || value === "note" || value === "context") return "fact";
  return "fact";
}

/* ------------------------------------------------------------------ */
/* Post-turn extraction (deterministic, no LLM)                        */
/* ------------------------------------------------------------------ */

const MAX_STATEMENT_CHARS = 240;
const MAX_CANDIDATES = 3;

const LANGUAGES = [
  "russian",
  "english",
  "spanish",
  "german",
  "french",
  "italian",
  "portuguese",
  "chinese",
  "japanese",
  "korean",
  "ukrainian",
  "polish",
  "turkish",
  "arabic",
  "hindi",
  "dutch",
];

interface ExtractionRule {
  category: MemoryCategory;
  pattern: RegExp;
}

const EXTRACTION_RULES: ExtractionRule[] = [
  // "I prefer ...", "always use ...", "never use ...", "avoid ..."
  {
    category: "preference",
    pattern: /^(?:i\s+)?(?:really\s+|strongly\s+|always\s+)?(?:prefer|like|always\s+use|never\s+use|always|never|avoid|don'?t\s+use|do\s+not\s+use|stop\s+using)\b/i,
  },
  // "use Russian ...", "reply in English"
  {
    category: "preference",
    pattern: new RegExp(
      `^(?:use|write|reply|respond|answer|speak|talk|communicate)\\s+(?:in\\s+)?(?:${LANGUAGES.join("|")})\\b`,
      "i",
    ),
  },
  // "my timezone is ...", "my repo is ..."
  {
    category: "fact",
    pattern: /^my\s+(?:time\s?zone|tz|local\s+time|repo|repository|project|codebase|stack|os|laptop|machine|editor|shell)\b/i,
  },
  // "my email is ...", "my telegram is ..."
  {
    category: "contact",
    pattern: /^my\s+(?:e-?mail|phone|telegram|handle|username|github|gh|signal|whatsapp|discord|slack)\b/i,
  },
  // "when deploying ...", "to release ..."
  {
    category: "workflow",
    pattern:
      /^(?:when|whenever|after|before|once)\s+(?:i\s+|we\s+)?(?:deploy|release|publish|ship|build|test|debug|install|migrate|rollback|upgrade|onboard)(?:ing|s|ment|ation)?\b/i,
  },
  {
    category: "workflow",
    pattern: /^to\s+(?:deploy|release|publish|ship|build|test|debug|install|migrate|rollback|upgrade)(?:ing)?\b/i,
  },
  // Russian/RU statements (ASCII \b never matches around Cyrillic)
  { category: "preference", pattern: /^(?:предпочитаю|всегда|никогда|не\s+используй|используй)(?![\p{L}])/iu },
  { category: "fact", pattern: /^(?:запомни|учти|мой|моя|моё|мое)(?![\p{L}])/iu },
  // "remember that ..."
  { category: "fact", pattern: /^(?:remember|note)\s+that\b/i },
  // Bare repo/project statements
  { category: "project", pattern: /^(?:the\s+)?(?:repo|repository|project|codebase)\s+(?:is|uses|lives|lives\s+at)\b/i },
];

const HAS_CYRILLIC = /[\u0400-\u04FF]/;

function stripCodeRegions(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/<!--[\s\S]*?-->/g, " ");
}

function stripLeadIn(value: string): string {
  return value
    .replace(/^[\s>*•·\-–—]+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/^["'“”«»]+/, "")
    .replace(/["'“”«»]+$/, "")
    .trim();
}

function splitStatements(text: string): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length > MAX_STATEMENT_CHARS) continue;
    if (/^```/.test(line)) continue;
    for (const piece of line.split(/(?<=[.!?])\s+|;\s+/)) {
      const statement = stripLeadIn(piece).replace(/\s+/g, " ").trim();
      if (statement) out.push(statement);
    }
  }
  return out;
}

function dedupeKey(text: string): string {
  return text.toLowerCase().replace(/[.!?;:\s]+/g, " ").trim();
}

/**
 * Scan an assistant/user turn for durable statements worth remembering.
 * Cheap, deterministic, and safe: questions, code and anything credential-like
 * never become a candidate.
 */
export function extractCandidateMemories(text: string): MemoryCandidate[] {
  if (!text || text.trim().length === 0) return [];
  const candidates: MemoryCandidate[] = [];
  const seen = new Set<string>();

  for (const statement of splitStatements(stripCodeRegions(text))) {
    if (candidates.length >= MAX_CANDIDATES) break;
    if (!statement || statement.length > MAX_STATEMENT_CHARS) continue;
    if (statement.endsWith("?") || /\?\s*$/.test(statement)) continue;
    if (looksLikeSecret(statement)) continue;
    // Require at least two word-ish chunks once the rule keyword is stripped.
    if (statement.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).length < 3) continue;

    const rule = EXTRACTION_RULES.find((entry) => entry.pattern.test(statement));
    if (!rule) continue;

    const key = dedupeKey(statement);
    if (seen.has(key)) continue;
    seen.add(key);

    const tags: string[] = ["auto"];
    if (HAS_CYRILLIC.test(statement)) tags.push("ru");
    candidates.push({ text: statement, category: rule.category, tags });
  }

  return candidates;
}

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "of",
  "in",
  "on",
  "for",
  "with",
  "to",
  "is",
  "are",
  "was",
  "were",
  "be",
  "it",
  "that",
  "this",
  "as",
  "at",
  "by",
  "my",
  "me",
  "i",
  "you",
  "your",
  "we",
  "our",
]);

function tokenize(text: string): string[] {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const unique = new Set<string>();
  for (const token of tokens) {
    if (!STOPWORDS.has(token)) unique.add(token);
  }
  return [...unique];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Combined lexical + contextual score. Returns 0 when a non-empty query has no
 * textual relation at all, so unrelated pinned memories never leak in.
 */
export function scoreMemoryMatch(
  item: MemoryItem,
  query: string,
  opts?: { botId?: string; scope?: string },
): number {
  const needle = query.trim().toLowerCase();
  const haystack = `${item.text} ${item.tags.join(" ")}`.toLowerCase();
  const haystackTokens = new Set(tokenize(haystack));
  const queryTokens = tokenize(query);
  const hits = queryTokens.filter((token) => haystackTokens.has(token)).length;
  const phraseMatch = needle.length >= 3 && haystack.includes(needle);
  const categoryMatch = needle.length > 0 && needle.split(/\s+/).includes(item.category);

  if (needle && hits === 0 && !phraseMatch && !categoryMatch) return 0;

  let score = hits * 2;
  if (phraseMatch) score += 4;
  if (categoryMatch) score += 1.5;

  if (item.pinned) score += 1;
  if (opts?.botId) {
    if (item.botId === opts.botId) score += 1.5;
    else if (item.botId) score -= 0.75;
  }
  if (opts?.scope && item.scope === opts.scope) score += 1;

  const ageDays = Math.max(0, Date.now() - item.updatedAt) / DAY_MS;
  score += 0.5 / (1 + ageDays / 14);
  return score;
}

export function rankMemories(
  items: MemoryItem[],
  query: string,
  opts?: { botId?: string; scope?: string; limit?: number },
): MemoryItem[] {
  const limit = opts?.limit ?? 8;
  if (limit <= 0) return [];
  const scored = items
    .map((item) => ({ item, score: scoreMemoryMatch(item, query, opts) }))
    .filter((entry) => entry.score > 0 && entry.item.text.trim().length > 0);
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (Boolean(b.item.pinned) !== Boolean(a.item.pinned)) return b.item.pinned ? 1 : -1;
    return b.item.updatedAt - a.item.updatedAt;
  });
  return scored.slice(0, limit).map((entry) => entry.item);
}

/* ------------------------------------------------------------------ */
/* Prompt formatting                                                   */
/* ------------------------------------------------------------------ */

export function formatMemoryRecallBlock(items: MemoryItem[], maxChars = 1800): string {
  if (!items.length || maxChars <= 0) return "";
  const seen = new Set<string>();
  const ordered = [...items].sort((a, b) => {
    if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
    return b.updatedAt - a.updatedAt;
  });

  const lines: string[] = [];
  let used = 0;
  for (const item of ordered) {
    const text = item.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const key = dedupeKey(text);
    if (seen.has(key)) continue;
    seen.add(key);

    const line = `- [${item.category}] ${text}`;
    const cost = line.length + (lines.length ? 1 : 0);
    if (used + cost > maxChars) continue;
    lines.push(line);
    used += cost;
  }

  if (!lines.length) {
    const first = ordered.find((item) => item.text.trim().length > 0);
    if (!first) return "";
    const fallback = `- [${first.category}] ${first.text.replace(/\s+/g, " ").trim()}`;
    return fallback.slice(0, maxChars);
  }

  return lines.join("\n").slice(0, maxChars);
}
