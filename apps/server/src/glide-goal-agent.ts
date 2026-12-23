import { sha256, type ComputerUseConfig } from "@chorux/core";
import { ComputerSafetyGate, parseCommandLine, type ComputerInputMode } from "@chorux/engine";
import type { NativeAXElementInfo } from "@chorux/tools";
import type { SkyDiveAxClient, SkyDiveCapturedFrame, SkyDiveDisplayBounds } from "./skydive-live";

export interface CompactAxItem {
  index: number;
  handle: string;
  role: string;
  text: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  actionable: boolean;
}

export type GlideGoalStepDecision =
  | { action: "click_ax"; axIndex: number; doubleClick?: boolean; label: string; note?: string }
  | { action: "click_box"; box_2d: [number, number, number, number]; doubleClick?: boolean; label: string; note?: string }
  | { action: "type_ax"; axIndex: number; text: string; clearFirst?: boolean; pressEnter?: boolean; label: string; note?: string }
  | { action: "type_box"; box_2d: [number, number, number, number]; text: string; clearFirst?: boolean; pressEnter?: boolean; label: string; note?: string }
  | { action: "paste"; text: string; pressEnter?: boolean; label: string; note?: string }
  | { action: "type"; text: string; pressEnter?: boolean; label: string; note?: string }
  | { action: "press"; keys: string; label: string; note?: string }
  | { action: "scroll"; direction: "down" | "up"; amount?: number; label: string; note?: string }
  | { action: "open"; target: string; label: string; note?: string }
  | { action: "need_user"; reason: string; label?: string }
  | { action: "done"; answer: string }
  | { action: "stuck"; reason: string };

export interface GlideGoalStepRecord {
  step: number;
  action: GlideGoalStepDecision["action"];
  label: string;
  command?: string;
  x?: number;
  y?: number;
  changed: boolean;
  url?: string;
  modelUsed?: string;
  latencyMs?: number;
  note?: string;
}

export interface GlideGoalResult {
  status: "done" | "need_user" | "stuck" | "max_steps" | "aborted" | "privacy_excluded";
  goal: string;
  answer: string;
  notes?: string[];
  modelUsed?: string;
  totalMs?: number;
  steps: GlideGoalStepRecord[];
  dryRunDecision?: GlideGoalStepDecision;
}

export interface GlidePlannerDecisionMeta {
  decision: GlideGoalStepDecision;
  modelUsed?: string;
  latencyMs?: number;
}

export interface GlideStepPlanner {
  decide(input: {
    goal: string;
    targetText?: string;
    frontmostApp?: string;
    frontmostUrl?: string;
    jpegBase64: string;
    display: SkyDiveDisplayBounds;
    axItems: CompactAxItem[];
    history: GlideGoalStepRecord[];
    failedBuckets: string[];
    collectedNotes?: string[];
    step?: number;
    maxSteps?: number;
    mode?: "quick" | "mission";
    signal?: AbortSignal;
  }): Promise<GlideGoalStepDecision>;
  decideWithMeta?(input: {
    goal: string;
    targetText?: string;
    frontmostApp?: string;
    frontmostUrl?: string;
    jpegBase64: string;
    display: SkyDiveDisplayBounds;
    axItems: CompactAxItem[];
    history: GlideGoalStepRecord[];
    failedBuckets: string[];
    collectedNotes?: string[];
    step?: number;
    maxSteps?: number;
    mode?: "quick" | "mission";
    signal?: AbortSignal;
  }): Promise<GlidePlannerDecisionMeta>;
}

const DEFAULT_DISPLAY: SkyDiveDisplayBounds = { widthPt: 1710, heightPt: 1112, scale: 2 };
const MAX_DEFAULT_STEPS = 15;
const MAX_MISSION_STEPS = 120;
const MAX_CONSECUTIVE_STALLS = 5;
const HISTORY_WINDOW = 12;
const MAX_COLLECTED_NOTES = 40;
const BUCKET_PX = 28;
const MISSION_GOAL_RE = /(?<![\p{L}\p{N}_])(посмотри|прочитай|собери|пролистай|исследуй|разберись|изучи|найди\s+всё|твиттер|twitter|x\.com|релиз|новост|лент|отчёт|отчет|список|research|browse|summarize|check\s+all|feed|releases|news)(?![\p{L}\p{N}_])/iu;

/**
 * Resolves a role-aware click point inside an AX element:
 * - Wide email/list rows (`AXRow`/`AXCell` > 400pt): offset right of left checkboxes/stars onto sender/subject.
 * - Wide links/headings (`AXLink`/`AXHeading`/`AXStaticText` > 260pt): aim near the LEFT side where text starts (never empty right margin!).
 * - Everything else: exact center.
 */
export function resolveAxClickPoint(hit: CompactAxItem): { x: number; y: number } {
  const fx = hit.cx - hit.w / 2;
  if ((hit.role === "AXRow" || hit.role === "AXCell") && hit.w > 400) {
    return { x: Math.round(fx + Math.min(Math.round(hit.w * 0.38), 260)), y: hit.cy };
  }
  if ((hit.role === "AXLink" || hit.role === "AXHeading" || hit.role === "AXStaticText") && hit.w > 260) {
    return { x: Math.round(fx + Math.min(Math.round(hit.w * 0.22), 110)), y: hit.cy };
  }
  return { x: hit.cx, y: hit.cy };
}

function clamp01(val: number): number {
  return Math.max(0, Math.min(1000, val));
}

/**
 * Converts Gemini's native `[ymin, xmin, ymax, xmax]` (0..1000, Y first!)
 * into exact clamped Quartz global display points.
 */
export function box2dToDisplayPoint(
  box2d: [number, number, number, number],
  display: SkyDiveDisplayBounds,
): { x: number; y: number } {
  const [ymin, xmin, ymax, xmax] = box2d.map(clamp01);
  const cyNorm = (ymin + ymax) / 2;
  const cxNorm = (xmin + xmax) / 2;
  const x = Math.round(Math.max(1, Math.min(display.widthPt - 1, (cxNorm / 1000) * display.widthPt)));
  const y = Math.round(Math.max(1, Math.min(display.heightPt - 1, (cyNorm / 1000) * display.heightPt)));
  return { x, y };
}

export function normalizeGlideAppName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const low = trimmed.toLowerCase();
  if (["chrome", "google chrome", "хром", "гугл хром"].includes(low)) return "Google Chrome";
  if (["telegram", "tg", "тг", "телеграм", "телега"].includes(low)) return "Telegram";
  if (["safari", "сафари"].includes(low)) return "Safari";
  if (["arc", "арк"].includes(low)) return "Arc";
  if (["finder", "файндер"].includes(low)) return "Finder";
  if (["notes", "заметки"].includes(low)) return "Notes";
  if (["figma", "фигма"].includes(low)) return "Figma";
  if (["spotify", "спотифай"].includes(low)) return "Spotify";
  return trimmed;
}

function isWebAliasAppName(raw: string): boolean {
  return /^(?:gmail|mail|почта|гмейл|twitter|x\.com|youtube|ютуб|google|гугл|browser|браузер)$/i.test(raw.trim());
}

/**
 * Builds a numbered, noise-filtered Accessibility table for visual + AX grounding.
 * Excludes the macOS Dock strip (bottom ~78pt) unless explicitly inspecting Dock so
 * clicks on web pages never hit Dock icons underneath.
 */
export function buildCompactAxTable(
  elements: NativeAXElementInfo[],
  display: SkyDiveDisplayBounds,
  maxItems = 70,
  appName?: string,
): CompactAxItem[] {
  const out: CompactAxItem[] = [];
  const skipDockStrip = (appName ?? "").toLowerCase() !== "dock";
  const dockTopY = display.heightPt - 78;
  for (const el of elements) {
    if (out.length >= maxItems) break;
    const [fx, fy, fw, fh] = el.frame;
    if (![fx, fy, fw, fh].every(Number.isFinite)) continue;
    if (fw < 6 || fh < 6) continue;
    const cx = Math.round(fx + fw / 2);
    const cy = Math.round(fy + fh / 2);
    if (cx < 0 || cy < 0 || cx > display.widthPt || cy > display.heightPt) continue;
    if (skipDockStrip && cy > dockTopY) continue;
    const text = (el.title || el.label || el.value || el.identifier || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 72);
    if (!text) continue;
    out.push({
      index: out.length + 1,
      handle: el.handle,
      role: el.role,
      text,
      cx,
      cy,
      w: Math.round(fw),
      h: Math.round(fh),
      actionable: el.actionable,
    });
  }
  return out;
}

function coordBucket(x: number, y: number): string {
  return `${Math.round(x / BUCKET_PX) * BUCKET_PX},${Math.round(y / BUCKET_PX) * BUCKET_PX}`;
}

function quoteStr(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ")}"`;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeDecision(obj: Record<string, unknown> | null): GlideGoalStepDecision {
  if (!obj) return { action: "stuck", reason: "Не удалось разобрать шаг экрана." };
  const action = String(obj.action ?? "").trim().toLowerCase();
  const label = typeof obj.label === "string" && obj.label.trim()
    ? obj.label.trim().slice(0, 28)
    : "Действие";
  const note = typeof obj.note === "string" && obj.note.trim()
    ? obj.note.trim().slice(0, 220)
    : undefined;

  if (action === "done") {
    return { action: "done", answer: String(obj.answer ?? "Готово.").trim().slice(0, 700) || "Готово." };
  }
  if (action === "need_user") {
    return {
      action: "need_user",
      reason: String(obj.reason ?? "Нужна твоя помощь на экране.").trim().slice(0, 260),
      label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 28) : "Жду тебя",
    };
  }
  if (action === "stuck") {
    return { action: "stuck", reason: String(obj.reason ?? "Не вижу нужный элемент.").trim().slice(0, 240) };
  }
  if (action === "click_ax" && Number.isInteger(Number(obj.axIndex)) && Number(obj.axIndex) >= 1) {
    return {
      action: "click_ax",
      axIndex: Number(obj.axIndex),
      doubleClick: Boolean(obj.doubleClick),
      label,
      ...(note ? { note } : {}),
    };
  }
  if (action === "click_box" && Array.isArray(obj.box_2d) && obj.box_2d.length === 4) {
    const nums = obj.box_2d.map(Number) as [number, number, number, number];
    if (nums.every(Number.isFinite)) {
      return {
        action: "click_box",
        box_2d: nums,
        doubleClick: Boolean(obj.doubleClick),
        label,
        ...(note ? { note } : {}),
      };
    }
  }
  if (action === "type_ax" && Number.isInteger(Number(obj.axIndex)) && Number(obj.axIndex) >= 1 && typeof obj.text === "string" && obj.text.trim()) {
    return {
      action: "type_ax",
      axIndex: Number(obj.axIndex),
      text: obj.text.slice(0, 1200),
      clearFirst: Boolean(obj.clearFirst),
      pressEnter: Boolean(obj.pressEnter),
      label,
      ...(note ? { note } : {}),
    };
  }
  if (action === "type_box" && Array.isArray(obj.box_2d) && obj.box_2d.length === 4 && typeof obj.text === "string" && obj.text.trim()) {
    const nums = obj.box_2d.map(Number) as [number, number, number, number];
    if (nums.every(Number.isFinite)) {
      return {
        action: "type_box",
        box_2d: nums,
        text: obj.text.slice(0, 1200),
        clearFirst: Boolean(obj.clearFirst),
        pressEnter: Boolean(obj.pressEnter),
        label,
        ...(note ? { note } : {}),
      };
    }
  }
  if (action === "paste" && typeof obj.text === "string" && obj.text.trim()) {
    return {
      action: "paste",
      text: obj.text.slice(0, 1200),
      pressEnter: Boolean(obj.pressEnter),
      label,
      ...(note ? { note } : {}),
    };
  }
  if (action === "type" && typeof obj.text === "string" && obj.text.trim()) {
    return {
      action: "type",
      text: obj.text.slice(0, 400),
      pressEnter: Boolean(obj.pressEnter),
      label,
      ...(note ? { note } : {}),
    };
  }
  if (action === "press" && typeof obj.keys === "string" && obj.keys.trim()) {
    return { action: "press", keys: obj.keys.trim().toLowerCase(), label, ...(note ? { note } : {}) };
  }
  if (action === "scroll") {
    return {
      action: "scroll",
      direction: obj.direction === "up" ? "up" : "down",
      amount: typeof obj.amount === "number" ? Math.max(120, Math.min(900, Math.round(obj.amount))) : 420,
      label,
      ...(note ? { note } : {}),
    };
  }
  if (action === "open" && typeof obj.target === "string" && obj.target.trim()) {
    return { action: "open", target: obj.target.trim().slice(0, 180), label, ...(note ? { note } : {}) };
  }
  return { action: "stuck", reason: "Неизвестное действие от визуального планировщика." };
}

function buildPlannerPrompt(input: {
  goal: string;
  targetText?: string;
  frontmostApp?: string;
  frontmostUrl?: string;
  axItems: CompactAxItem[];
  history: GlideGoalStepRecord[];
  failedBuckets: string[];
  collectedNotes?: string[];
  step?: number;
  maxSteps?: number;
  mode?: "quick" | "mission";
}): string {
  const axLines = input.axItems.length > 0
    ? input.axItems.map((e) => `#${e.index} [${e.role}] "${e.text}" @(${e.cx},${e.cy}) ${e.w}x${e.h}`).join("\n")
    : "(AX tree empty or unavailable — rely on screenshot box_2d)";

  const histSlice = input.history.length > HISTORY_WINDOW
    ? input.history.slice(-HISTORY_WINDOW)
    : input.history;
  const histHeader = input.history.length > HISTORY_WINDOW
    ? `(showing last ${HISTORY_WINDOW} of ${input.history.length} steps)\n`
    : "";
  const histLines = histSlice.length > 0
    ? histHeader + histSlice.map((h) => {
      const coord = h.x !== undefined && h.y !== undefined ? ` @(${h.x},${h.y})` : "";
      const outcome = h.changed ? "SCREEN CHANGED" : "NO CHANGE (FAILED!)";
      return `Step ${h.step}: ${h.action} "${h.label}"${coord} → ${outcome}${h.note ? ` · ${h.note}` : ""}`;
    }).join("\n")
    : "(No actions executed yet — this is Step 1)";

  const notesBlock = input.collectedNotes && input.collectedNotes.length > 0
    ? `\nCOLLECTED NOTES SO FAR:\n${input.collectedNotes.map((n, i) => `  ${i + 1}. ${n}`).join("\n")}`
    : "";

  const failNote = input.failedBuckets.length > 0
    ? `\nDEAD COORDINATES (already clicked with NO change — NEVER click near these again): ${input.failedBuckets.join(" | ")}`
    : "";

  const missionRule = input.mode === "mission"
    ? "8. MISSION MODE: You have up to 120 steps to browse, scroll, open links, and read thoroughly. Do NOT return `done` on step 1 after seeing only the first viewport if the user asked to browse/research/compare — scroll or inspect at least 1–2 screens first and record concise factual `\"note\"` entries before scrolling past content! When you have gathered enough facts to answer the goal well, return `done` synthesizing ALL collected notes in crisp Russian."
    : "8. Record a brief factual `\"note\"` whenever you see key information you may need on later steps.";

  return [
    "You are Chorux Glide's precision visual + Accessibility GUI executor on macOS.",
    `Mode: ${input.mode ?? "quick"} (step ${input.step ?? 1}/${input.maxSteps ?? MAX_DEFAULT_STEPS})`,
    `Goal: ${input.goal}`,
    ...(input.targetText ? [`Target hint: ${input.targetText}`] : []),
    `Frontmost app: ${input.frontmostApp ?? "unknown"}`,
    ...(input.frontmostUrl ? [`Active browser URL: ${input.frontmostUrl}`] : []),
    "",
    "STRICT GROUNDING & RETRY RULES:",
    "1. GOOGLE SEARCH / WEB LINKS: click directly on the **blue title text on the LEFT side** of the organic result (`AXLink` / `AXHeading`), NEVER on top filter chips ('Все', 'Картинки', 'Видео'), AI overview padding, or empty right whitespace!",
    "2. BROWSER TABS: To switch to pinned/numbered tab N (e.g. 4th pinned icon), use `{\"action\":\"press\",\"keys\":\"cmd+4\",\"label\":\"Вкладка 4\"}` instead of clicking tiny favicons!",
    "3. GMAIL / EMAIL LISTS: click directly on the **sender name or subject text** (never the left checkbox or star). To exit an open email and go back to inbox, use `press` with `u` (or Back arrow) — NEVER click Compose ('Написать')!",
    "4. TEXT INPUTS & ADDRESS BAR: Prefer `type_ax` or `type_box` (set `clearFirst: true` when replacing a URL or search query) — Glide focuses the field and pastes UTF-8 text reliably. For already-focused inputs use `paste`.",
    "5. Prefer `click_ax` / `type_ax` (using exact `#axIndex` from the AX list) whenever the target appears there — otherwise use TIGHT `box_2d: [ymin, xmin, ymax, xmax]` normalized to 0..1000 (**Y coordinate FIRST!**).",
    "6. If a previous click returned `NO CHANGE (FAILED!)`, DO NOT repeat that spot! Try a different element, `doubleClick: true`, scroll, or keyboard shortcut (`/` search, `return` open, `cmd+l` URL bar, `cmd+f` find).",
    "7. HUMAN BLOCKERS (CAPTCHA, login wall, 2FA, payment, password prompt, ambiguous user choice): return `{\"action\":\"need_user\",\"reason\":\"Короткая причина по-русски\"}` IMMEDIATELY — do not retry blindly!",
    missionRule,
    "9. Return `done` ONLY when the goal is genuinely complete. NEVER return `done` on step 1 for 'open App X' unless `Frontmost app` and the screenshot ACTUALLY show App X visibly on screen right now! Include a clear Russian `answer` summarizing what you saw or accomplished.",
    "10. Keep `label` ultra-short in Russian (max 24 chars, e.g. 'Открываю ссылку', 'Читаю ленту', 'Ввожу запрос').",
    "",
    "Output ONLY one valid JSON object matching ONE schema:",
    `{"action":"click_ax","axIndex":12,"doubleClick":false,"label":"Открываю ссылку","note":"..."}`,
    `{"action":"click_box","box_2d":[310,220,348,540],"doubleClick":false,"label":"Открываю письмо"}`,
    `{"action":"type_ax","axIndex":8,"text":"Higgsfield","clearFirst":true,"pressEnter":true,"label":"Ищу Higgsfield"}`,
    `{"action":"type_box","box_2d":[180,220,225,680],"text":"umaai.site","clearFirst":true,"pressEnter":true,"label":"Ввожу адрес"}`,
    `{"action":"paste","text":"Готовый текст","pressEnter":false,"label":"Вставляю текст"}`,
    `{"action":"type","text":"ChatGPT","pressEnter":true,"label":"Ищу ChatGPT"}`,
    `{"action":"press","keys":"cmd+4","label":"Вкладка 4"}`,
    `{"action":"scroll","direction":"down","amount":460,"label":"Прокрутка вниз","note":"На экране: ..."}`,
    `{"action":"open","target":"https://x.com","label":"Открываю X"}`,
    `{"action":"need_user","reason":"Нужно пройти капчу или войти в аккаунт","label":"Жду тебя"}`,
    `{"action":"done","answer":"Краткий итог по-русски"}`,
    `{"action":"stuck","reason":"Честная причина по-русски"}`,
    "",
    "Previous steps:",
    histLines + notesBlock + failNote,
    "",
    "Live macOS AX elements:",
    axLines,
  ].join("\n");
}

export const DEFAULT_GEMINI_GLIDE_MODEL = "gemini-4-hydrogen";
const GEMINI_GLIDE_FALLBACKS = [
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite",
  "gemini-4-argon",
  "gemini-3-flash-preview",
  "gemini-2.5-flash",
];

function buildGeminiGenerationConfig(model: string, includeThinking: boolean): Record<string, unknown> {
  const clean = model.replace(/^models\//, "");
  const isG4 = /^gemini-4-/.test(clean);
  const isG3 = /^gemini-3/.test(clean);
  const cfg: Record<string, unknown> = {
    temperature: 0.1,
    responseMimeType: "application/json",
    maxOutputTokens: isG4 || isG3 ? 2048 : 1024,
  };
  if (includeThinking) {
    if (isG4) {
      cfg.thinkingConfig = { thinkingLevel: "LOW" };
    } else if (isG3) {
      cfg.thinkingConfig = { thinkingLevel: "MINIMAL" };
    } else if (/^gemini-2\.5-/.test(clean)) {
      cfg.thinkingConfig = { thinkingBudget: 0 };
    }
  }
  return cfg;
}

export function createGeminiVisionPlanner(opts: {
  apiKey: string;
  model?: string;
  preferredModel?: string;
  fetchFn?: typeof fetch;
}): GlideStepPlanner {
  const fetchFn = opts.fetchFn ?? fetch;
  const primaryModel = opts.model || opts.preferredModel || process.env.CHORUX_GLIDE_VISION_MODEL || DEFAULT_GEMINI_GLIDE_MODEL;
  const modelChain = [...new Set([primaryModel, ...GEMINI_GLIDE_FALLBACKS])];

  async function callModel(
    model: string,
    prompt: string,
    jpegBase64: string,
    includeThinking: boolean,
    signal?: AbortSignal,
  ): Promise<Response> {
    const cleanModel = model.replace(/^models\//, "");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`;
    return fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "image/jpeg", data: jpegBase64 } },
              { text: prompt },
            ],
          },
        ],
        generationConfig: buildGeminiGenerationConfig(cleanModel, includeThinking),
      }),
      signal,
    });
  }

  async function runWithMeta(input: Parameters<GlideStepPlanner["decide"]>[0]): Promise<GlidePlannerDecisionMeta> {
    const prompt = buildPlannerPrompt(input);
    let lastError = "Нет ответа от Gemini.";

    for (const model of modelChain) {
      if (input.signal?.aborted) {
        return { decision: { action: "stuck", reason: "Остановлено." }, modelUsed: model };
      }
      const perModelTimeout = AbortSignal.timeout(7_500);
      const sig = input.signal
        ? AbortSignal.any([input.signal, perModelTimeout])
        : perModelTimeout;
      const t0 = Date.now();
      let res: Response;
      try {
        res = await callModel(model, prompt, input.jpegBase64, true, sig);
        if (res.status === 400) {
          res = await callModel(model, prompt, input.jpegBase64, false, sig);
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        continue;
      }
      if (res.status === 404 || res.status === 400 || res.status === 503 || res.status === 429) {
        const errBody = await res.text().catch(() => "");
        lastError = `HTTP ${res.status} (${model}): ${errBody.slice(0, 90)}`;
        continue;
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        return {
          decision: { action: "stuck", reason: `Ошибка визуального анализа (${model}, HTTP ${res.status}): ${errBody.slice(0, 80)}` },
          modelUsed: model,
          latencyMs: Date.now() - t0,
        };
      }
      const data = await res.json() as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      };
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      // Strictly exclude thought parts so reasoning text can NEVER corrupt JSON parsing!
      const rawText = parts
        .filter((p) => !p.thought)
        .map((p) => p.text ?? "")
        .join("\n")
        .trim();
      const parsed = extractJsonObject(rawText);
      if (!parsed) {
        lastError = `Пустой или неполный JSON от ${model}`;
        continue;
      }
      return {
        decision: normalizeDecision(parsed),
        modelUsed: model,
        latencyMs: Date.now() - t0,
      };
    }

    return {
      decision: { action: "stuck", reason: lastError },
      modelUsed: primaryModel,
    };
  }

  return {
    decide: async (input) => (await runWithMeta(input)).decision,
    decideWithMeta: runWithMeta,
  };
}

export function createOpenAiVisionPlanner(opts: {
  apiKey: string;
  model?: string;
  fetchFn?: typeof fetch;
}): GlideStepPlanner {
  const fetchFn = opts.fetchFn ?? fetch;
  const model = opts.model || "gpt-4o-mini";

  return {
    async decide(input) {
      const prompt = buildPlannerPrompt(input);
      const res = await fetchFn("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 320,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${input.jpegBase64}` } },
              ],
            },
          ],
        }),
        signal: input.signal ?? AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return { action: "stuck", reason: `Ошибка визуального анализа (HTTP ${res.status})` };
      }
      const data = await res.json() as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawText = data.choices?.[0]?.message?.content ?? "";
      return normalizeDecision(extractJsonObject(rawText));
    },
  };
}

/**
 * Zero-key fallback planner matching `targetText` against live non-search AX elements.
 */
export function createAxHeuristicPlanner(): GlideStepPlanner {
  return {
    async decide(input) {
      const needle = (input.targetText || input.goal).trim().toLowerCase();
      const tokens = needle.split(/\s+/).filter((t) => t.length >= 3);
      const hit = input.axItems.find((item) => {
        if (/search|поиск/i.test(item.role) || /searchfield/i.test(item.role)) return false;
        const low = item.text.toLowerCase();
        if (input.failedBuckets.includes(coordBucket(item.cx, item.cy))) return false;
        return tokens.some((tok) => low.includes(tok));
      });
      if (hit) {
        return { action: "click_ax", axIndex: hit.index, label: `Открываю ${hit.text.slice(0, 16)}` };
      }
      return { action: "stuck", reason: "Не нашёл элемент без облачной vision-модели." };
    },
  };
}

export interface GlideGoalAgentDeps {
  axClient: SkyDiveAxClient;
  captureFrame?: (display: SkyDiveDisplayBounds) => Promise<Buffer | null>;
  getConfig: () => ComputerUseConfig;
  getDisplayBounds?: () => Promise<SkyDiveDisplayBounds>;
  planner: GlideStepPlanner;
  onFrame?: (frame: SkyDiveCapturedFrame) => void;
  onStep?: (step: GlideGoalStepRecord) => void;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  maxSteps?: number;
}

export class GlideGoalAgent {
  private readonly gate = new ComputerSafetyGate();
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly maxSteps: number;

  constructor(private readonly deps: GlideGoalAgentDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.sleepMs = deps.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxSteps = deps.maxSteps ?? MAX_DEFAULT_STEPS;
  }

  private async capture(display: SkyDiveDisplayBounds): Promise<{
    buf: Buffer | null;
    frontmostApp?: string;
    frontmostUrl?: string;
    display: SkyDiveDisplayBounds;
  }> {
    if (this.deps.axClient.capture) {
      const shot = await this.deps.axClient.capture({ maxEdge: 1024, quality: 0.62 }, AbortSignal.timeout(2_000)).catch(() => null);
      if (shot?.jpegBase64) {
        const nextDisplay = shot.widthPt > 0 && shot.heightPt > 0
          ? { widthPt: shot.widthPt, heightPt: shot.heightPt, scale: display.scale ?? 2 }
          : display;
        return {
          buf: Buffer.from(shot.jpegBase64, "base64"),
          frontmostApp: shot.frontmostApp,
          frontmostUrl: shot.frontmostUrl,
          display: nextDisplay,
        };
      }
    }
    const caps = await this.deps.axClient.capabilities(AbortSignal.timeout(1_200)).catch(() => null);
    const buf = this.deps.captureFrame ? await this.deps.captureFrame(display) : null;
    return { buf, frontmostApp: caps?.frontmostApp, display };
  }

  private async performPasteWithFallback(params: {
    mode: ComputerInputMode;
    app?: string;
    text: string;
    label: string;
    excluded: string[];
  }): Promise<string> {
    const pasteCmd = `paste ${quoteStr(params.text)}`;
    const parsedPaste = parseCommandLine(pasteCmd);
    if (!("error" in parsedPaste)) {
      const verdict = this.gate.evaluate(parsedPaste, {
        mode: params.mode,
        confirmations: true,
        excludedApps: params.excluded,
      });
      if (verdict.action !== "allow") throw new Error(verdict.reason);
      try {
        await this.deps.axClient.perform({
          mode: params.mode,
          allowDrive: this.deps.getConfig().allowDrive,
          app: params.app,
          command: pasteCmd,
          label: params.label,
          excludedApps: params.excluded,
        }, AbortSignal.timeout(4_000));
        return pasteCmd;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Only fall back to `type` if the helper binary predates `paste`.
        if (!/parse_error|rejected|unknown verb|prose/i.test(msg)) throw err;
      }
    }
    const typeCmd = `type ${quoteStr(params.text.replace(/[\r\n]+/g, " "))}`;
    const parsedType = parseCommandLine(typeCmd);
    if ("error" in parsedType) throw new Error(parsedType.error);
    const verdict = this.gate.evaluate(parsedType, {
      mode: params.mode,
      confirmations: true,
      excludedApps: params.excluded,
    });
    if (verdict.action !== "allow") throw new Error(verdict.reason);
    await this.deps.axClient.perform({
      mode: params.mode,
      allowDrive: this.deps.getConfig().allowDrive,
      app: params.app,
      command: typeCmd,
      label: params.label,
      excludedApps: params.excluded,
    }, AbortSignal.timeout(4_000));
    return typeCmd;
  }

  private resolveMode(): ComputerInputMode {
    const cfg = this.deps.getConfig();
    return cfg.allowDrive ? "drive" : (cfg.inputMode ?? "background");
  }

  async run(params: {
    goal: string;
    targetText?: string;
    app?: string;
    mode?: "quick" | "mission";
    maxSteps?: number;
    dryRun?: boolean;
    signal?: AbortSignal;
  }): Promise<GlideGoalResult> {
    const tRunStart = this.nowMs();
    const goal = params.goal.trim();
    const runMode: "quick" | "mission" = params.mode ?? (MISSION_GOAL_RE.test(goal) ? "mission" : "quick");
    const effectiveMaxSteps = params.maxSteps ?? (runMode === "mission" ? MAX_MISSION_STEPS : this.maxSteps);
    const excluded = this.deps.getConfig().excludedApps ?? [];
    let display = this.deps.getDisplayBounds
      ? await this.deps.getDisplayBounds().catch(() => DEFAULT_DISPLAY)
      : DEFAULT_DISPLAY;

    const history: GlideGoalStepRecord[] = [];
    const collectedNotes: string[] = [];
    const failedBuckets = new Set<string>();
    const escalatedBuckets = new Set<string>();
    const commandCounts = new Map<string, number>();
    let consecutiveStalls = 0;
    let lastModelUsed: string | undefined;
    const normalizedApp = normalizeGlideAppName(params.app);

    // Step-0: If a real desktop app (e.g. Telegram) is explicitly targeted and isn't frontmost,
    // activate it BEFORE calling observe() or the vision planner so we never act on an occluded window.
    if (!params.dryRun && normalizedApp && !isWebAliasAppName(normalizedApp) && !this.gate.isExcludedApp(normalizedApp, excluded)) {
      const preCap = await this.capture(display);
      display = preCap.display;
      const frontLow = (preCap.frontmostApp ?? "").trim().toLowerCase();
      if (frontLow !== normalizedApp.toLowerCase()) {
        const openCmd = `open ${quoteStr(normalizedApp)}`;
        try {
          await this.deps.axClient.perform({
            mode: this.resolveMode(),
            allowDrive: this.deps.getConfig().allowDrive,
            command: openCmd,
            label: `Открываю ${normalizedApp}`.slice(0, 28),
            excludedApps: excluded,
          }, AbortSignal.timeout(4_500));
          await this.sleepMs(450);
          const rec: GlideGoalStepRecord = {
            step: 0,
            action: "open",
            label: `Открываю ${normalizedApp}`.slice(0, 28),
            command: openCmd,
            changed: true,
          };
          history.push(rec);
          this.deps.onStep?.(rec);
        } catch {
          /* continue to normal loop */
        }
      }
    }

    for (let step = 1; step <= effectiveMaxSteps; step++) {
      if (params.signal?.aborted) {
        return { status: "aborted", goal, answer: "Остановлено.", notes: collectedNotes, modelUsed: lastModelUsed, totalMs: this.nowMs() - tRunStart, steps: history };
      }

      if (normalizedApp && this.gate.isExcludedApp(normalizedApp, excluded)) {
        return {
          status: "privacy_excluded",
          goal,
          answer: `Пауза: окно «${normalizedApp}» защищено приватностью.`,
          notes: collectedNotes,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }

      const [cap, obs] = await Promise.all([
        this.capture(display),
        this.deps.axClient.observe({
          app: normalizedApp && !isWebAliasAppName(normalizedApp) ? normalizedApp : undefined,
          query: params.targetText,
          limit: 110,
          excludedApps: excluded,
        }, AbortSignal.timeout(900)).catch(() => null),
      ]);
      if (params.signal?.aborted) {
        return { status: "aborted", goal, answer: "Остановлено.", notes: collectedNotes, modelUsed: lastModelUsed, totalMs: this.nowMs() - tRunStart, steps: history };
      }
      display = cap.display;
      const frontmostApp = cap.frontmostApp ?? obs?.appName ?? normalizedApp;
      const beforeUrl = cap.frontmostUrl;
      if (frontmostApp && this.gate.isExcludedApp(frontmostApp, excluded)) {
        return {
          status: "privacy_excluded",
          goal,
          answer: `Пауза: окно «${frontmostApp}» защищено приватностью.`,
          notes: collectedNotes,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }
      if (!cap.buf || cap.buf.length === 0) {
        return {
          status: "stuck",
          goal,
          answer: "Не удалось снять кадр экрана для проверки.",
          notes: collectedNotes,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }

      const beforeHash = sha256(cap.buf).slice(0, 16);
      const jpegBase64 = cap.buf.toString("base64");
      this.deps.onFrame?.({
        jpegBase64,
        widthPt: display.widthPt,
        heightPt: display.heightPt,
        frontmostApp,
      });

      const axItems = obs?.elements ? buildCompactAxTable(obs.elements, display, 90, frontmostApp) : [];
      const plannerInput = {
        goal,
        targetText: params.targetText,
        frontmostApp,
        frontmostUrl: beforeUrl,
        jpegBase64,
        display,
        axItems,
        history,
        failedBuckets: [...failedBuckets],
        collectedNotes: [...collectedNotes],
        step,
        maxSteps: effectiveMaxSteps,
        mode: runMode,
        signal: params.signal,
      };
      const meta = this.deps.planner.decideWithMeta
        ? await this.deps.planner.decideWithMeta(plannerInput)
        : { decision: await this.deps.planner.decide(plannerInput) };
      const decision = meta.decision;
      if (meta.modelUsed) lastModelUsed = meta.modelUsed;
      if ("note" in decision && decision.note && !collectedNotes.includes(decision.note)) {
        collectedNotes.push(decision.note);
        if (collectedNotes.length > MAX_COLLECTED_NOTES) collectedNotes.shift();
      }
      if (params.signal?.aborted) {
        return { status: "aborted", goal, answer: "Остановлено.", notes: collectedNotes, modelUsed: lastModelUsed, totalMs: this.nowMs() - tRunStart, steps: history };
      }

      if (params.dryRun) {
        let plannedX: number | undefined;
        let plannedY: number | undefined;
        if (decision.action === "click_ax" || decision.action === "type_ax") {
          const hit = axItems.find((e) => e.index === decision.axIndex);
          if (hit) {
            const pt = resolveAxClickPoint(hit);
            plannedX = pt.x;
            plannedY = pt.y;
          }
        } else if (decision.action === "click_box" || decision.action === "type_box") {
          const pt = box2dToDisplayPoint(decision.box_2d, display);
          plannedX = pt.x;
          plannedY = pt.y;
        }
        return {
          status: decision.action === "stuck" ? "stuck" : decision.action === "need_user" ? "need_user" : "done",
          goal,
          answer: decision.action === "done"
            ? decision.answer
            : decision.action === "stuck" || decision.action === "need_user"
              ? decision.reason
              : `dry-run: ${decision.action}${plannedX !== undefined ? ` @(${plannedX},${plannedY})` : ""}`,
          notes: collectedNotes,
          modelUsed: lastModelUsed,
          totalMs: this.nowMs() - tRunStart,
          steps: [{
            step: 1,
            action: decision.action,
            label: "label" in decision && decision.label ? decision.label : decision.action,
            x: plannedX,
            y: plannedY,
            changed: false,
            url: beforeUrl,
            modelUsed: meta.modelUsed,
            latencyMs: meta.latencyMs,
            note: "note" in decision ? decision.note : undefined,
          }],
          dryRunDecision: decision,
        };
      }

      if (decision.action === "done") {
        await this.deps.axClient.overlay({ action: "done", text: "Готово", seconds: 1.5 }).catch(() => undefined);
        return {
          status: "done",
          goal,
          answer: decision.answer,
          notes: collectedNotes,
          modelUsed: lastModelUsed,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }
      if (decision.action === "need_user") {
        await this.deps.axClient.overlay({ action: "status", text: "Жду тебя", seconds: 4.0 }).catch(() => undefined);
        return {
          status: "need_user",
          goal,
          answer: decision.reason,
          notes: collectedNotes,
          modelUsed: lastModelUsed,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }
      if (decision.action === "stuck") {
        return {
          status: "stuck",
          goal,
          answer: decision.reason,
          notes: collectedNotes,
          modelUsed: lastModelUsed,
          totalMs: this.nowMs() - tRunStart,
          steps: history,
        };
      }

      const mode = this.resolveMode();
      let command = "";
      let clickX: number | undefined;
      let clickY: number | undefined;
      let waitMs = 320;
      const stepNote = "note" in decision ? decision.note : undefined;

      // Path 1: Click input + optional Cmd+A + reliable clipboard paste + optional Enter
      if (decision.action === "type_ax" || decision.action === "type_box") {
        if (decision.action === "type_ax") {
          const hit = axItems.find((e) => e.index === decision.axIndex);
          if (!hit) {
            const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, changed: false, url: beforeUrl, modelUsed: meta.modelUsed, latencyMs: meta.latencyMs, note: `axIndex #${decision.axIndex} not found` };
            history.push(rec);
            this.deps.onStep?.(rec);
            continue;
          }
          const pt = resolveAxClickPoint(hit);
          clickX = pt.x;
          clickY = pt.y;
        } else {
          const pt = box2dToDisplayPoint(decision.box_2d, display);
          clickX = pt.x;
          clickY = pt.y;
        }
        try {
          const clickCmd = `click ${clickX} ${clickY} left`;
          await this.deps.axClient.perform({
            mode,
            allowDrive: this.deps.getConfig().allowDrive,
            app: params.app,
            command: clickCmd,
            label: decision.label,
            excludedApps: excluded,
          }, AbortSignal.timeout(3_000));
          await this.sleepMs(140);
          if (decision.clearFirst) {
            await this.deps.axClient.perform({
              mode,
              allowDrive: this.deps.getConfig().allowDrive,
              app: params.app,
              command: "press cmd+a",
              label: decision.label,
              excludedApps: excluded,
            }, AbortSignal.timeout(2_500)).catch(() => undefined);
            await this.sleepMs(60);
          }
          command = await this.performPasteWithFallback({
            mode,
            app: params.app,
            text: decision.text,
            label: decision.label,
            excluded,
          });
          if (decision.pressEnter) {
            await this.sleepMs(80);
            await this.deps.axClient.perform({
              mode,
              allowDrive: this.deps.getConfig().allowDrive,
              app: params.app,
              command: "press return",
              label: "Подтверждаю",
              excludedApps: excluded,
            }, AbortSignal.timeout(2_500)).catch(() => undefined);
          }
          waitMs = decision.pressEnter ? 650 : 280;
        } catch (err) {
          if (clickX !== undefined && clickY !== undefined) {
            failedBuckets.add(coordBucket(clickX, clickY));
          }
          const rec: GlideGoalStepRecord = {
            step,
            action: decision.action,
            label: decision.label,
            command: command || `click ${clickX} ${clickY} left`,
            x: clickX,
            y: clickY,
            changed: false,
            url: beforeUrl,
            modelUsed: meta.modelUsed,
            latencyMs: meta.latencyMs,
            note: err instanceof Error ? err.message : String(err),
          };
          history.push(rec);
          this.deps.onStep?.(rec);
          continue;
        }
      } else if (decision.action === "paste") {
        try {
          command = await this.performPasteWithFallback({
            mode,
            app: params.app,
            text: decision.text,
            label: decision.label,
            excluded,
          });
          if (decision.pressEnter) {
            await this.sleepMs(80);
            await this.deps.axClient.perform({
              mode,
              allowDrive: this.deps.getConfig().allowDrive,
              app: params.app,
              command: "press return",
              label: "Подтверждаю",
              excludedApps: excluded,
            }, AbortSignal.timeout(2_500)).catch(() => undefined);
          }
          waitMs = decision.pressEnter ? 600 : 260;
        } catch (err) {
          const rec: GlideGoalStepRecord = {
            step,
            action: decision.action,
            label: decision.label,
            command: `paste ${quoteStr(decision.text.slice(0, 40))}`,
            changed: false,
            url: beforeUrl,
            modelUsed: meta.modelUsed,
            latencyMs: meta.latencyMs,
            note: err instanceof Error ? err.message : String(err),
          };
          history.push(rec);
          this.deps.onStep?.(rec);
          continue;
        }
      } else {
        // Path 2: Single native command (click, press, scroll, open, type)
        if (decision.action === "click_ax") {
          const hit = axItems.find((e) => e.index === decision.axIndex);
          if (!hit) {
            const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, changed: false, url: beforeUrl, modelUsed: meta.modelUsed, latencyMs: meta.latencyMs, note: `axIndex #${decision.axIndex} not found` };
            history.push(rec);
            this.deps.onStep?.(rec);
            continue;
          }
          const pt = resolveAxClickPoint(hit);
          clickX = pt.x;
          clickY = pt.y;
          const bucket = coordBucket(clickX, clickY);
          let useDouble = Boolean(decision.doubleClick);
          if (failedBuckets.has(bucket)) {
            if (!escalatedBuckets.has(bucket)) {
              escalatedBuckets.add(bucket);
              useDouble = true;
            } else {
              const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, x: clickX, y: clickY, changed: false, url: beforeUrl, note: "blocked_repeat — pick another element or method" };
              history.push(rec);
              this.deps.onStep?.(rec);
              continue;
            }
          }
          command = useDouble ? `double ${clickX} ${clickY}` : `click ${clickX} ${clickY} left`;
        } else if (decision.action === "click_box") {
          const pt = box2dToDisplayPoint(decision.box_2d, display);
          clickX = pt.x;
          clickY = pt.y;
          const bucket = coordBucket(clickX, clickY);
          let useDouble = Boolean(decision.doubleClick);
          if (failedBuckets.has(bucket)) {
            if (!escalatedBuckets.has(bucket)) {
              escalatedBuckets.add(bucket);
              useDouble = true;
            } else {
              const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, x: clickX, y: clickY, changed: false, url: beforeUrl, note: "blocked_repeat — pick another element or method" };
              history.push(rec);
              this.deps.onStep?.(rec);
              continue;
            }
          }
          command = useDouble ? `double ${clickX} ${clickY}` : `click ${clickX} ${clickY} left`;
        } else if (decision.action === "type") {
          command = `type ${quoteStr(decision.text)}`;
          waitMs = decision.pressEnter ? 550 : 250;
        } else if (decision.action === "press") {
          command = `press ${decision.keys}`;
          waitMs = decision.keys.includes("return") ? 550 : 280;
        } else if (decision.action === "scroll") {
          const dy = decision.direction === "up" ? -(decision.amount ?? 420) : (decision.amount ?? 420);
          command = `scroll ${Math.round(display.widthPt / 2)} ${Math.round(display.heightPt / 2)} 0 ${dy}`;
          waitMs = 340;
        } else if (decision.action === "open") {
          command = `open ${quoteStr(decision.target)}`;
          waitMs = 650;
        }

        const parsed = parseCommandLine(command);
        if ("error" in parsed) {
          const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, command, changed: false, url: beforeUrl, note: parsed.error };
          history.push(rec);
          this.deps.onStep?.(rec);
          continue;
        }
        const verdict = this.gate.evaluate(parsed, {
          mode,
          confirmations: true,
          targetApp: decision.action === "open" ? undefined : frontmostApp,
          excludedApps: excluded,
        });
        if (verdict.action !== "allow") {
          const rec: GlideGoalStepRecord = { step, action: decision.action, label: decision.label, command, changed: false, url: beforeUrl, note: verdict.reason };
          history.push(rec);
          this.deps.onStep?.(rec);
          continue;
        }

        try {
          await this.deps.axClient.perform({
            mode,
            allowDrive: this.deps.getConfig().allowDrive,
            app: decision.action === "open" ? undefined : normalizedApp,
            command,
            label: decision.label,
            excludedApps: excluded,
          }, AbortSignal.timeout(4_000));
          if (decision.action === "type" && decision.pressEnter) {
            await this.deps.axClient.perform({
              mode,
              allowDrive: this.deps.getConfig().allowDrive,
              app: normalizedApp,
              command: "press return",
              label: "Подтверждаю",
              excludedApps: excluded,
            }, AbortSignal.timeout(2_500)).catch(() => undefined);
          }
        } catch (err) {
          if (clickX !== undefined && clickY !== undefined) {
            failedBuckets.add(coordBucket(clickX, clickY));
          }
          const rec: GlideGoalStepRecord = {
            step,
            action: decision.action,
            label: decision.label,
            command,
            x: clickX,
            y: clickY,
            changed: false,
            url: beforeUrl,
            note: err instanceof Error ? err.message : String(err),
          };
          history.push(rec);
          this.deps.onStep?.(rec);
          continue;
        }
      }

      await this.sleepMs(waitMs);
      if (params.signal?.aborted) {
        return { status: "aborted", goal, answer: "Остановлено.", notes: collectedNotes, steps: history };
      }

      const after = await this.capture(display);
      const afterHash = after.buf ? sha256(after.buf).slice(0, 16) : beforeHash;
      const changed = afterHash !== beforeHash
        || (Boolean(after.frontmostUrl) && after.frontmostUrl !== beforeUrl)
        || (Boolean(after.frontmostApp) && after.frontmostApp !== frontmostApp);
      if (after.buf) {
        this.deps.onFrame?.({
          jpegBase64: after.buf.toString("base64"),
          widthPt: after.display.widthPt,
          heightPt: after.display.heightPt,
          frontmostApp: after.frontmostApp,
        });
      }
      if (!changed && clickX !== undefined && clickY !== undefined) {
        failedBuckets.add(coordBucket(clickX, clickY));
      }
      const cmdKey = command.trim().toLowerCase();
      const prevCount = cmdKey ? (commandCounts.get(cmdKey) ?? 0) : 0;
      const nextCount = cmdKey ? prevCount + 1 : 0;
      if (cmdKey) commandCounts.set(cmdKey, nextCount);
      const urlChanged = Boolean(after.frontmostUrl) && after.frontmostUrl !== beforeUrl;
      const appChanged = Boolean(after.frontmostApp) && after.frontmostApp !== frontmostApp;
      const loopWarn = nextCount >= 2 && !urlChanged && !appChanged
        ? "LOOP DETECTED — DO NOT REPEAT THIS COMMAND! Pick a DIFFERENT action or return done."
        : undefined;
      const mergedNote = [stepNote, loopWarn].filter(Boolean).join(" | ") || undefined;
      const rec: GlideGoalStepRecord = {
        step,
        action: decision.action,
        label: decision.label,
        command,
        x: clickX,
        y: clickY,
        changed,
        url: after.frontmostUrl ?? beforeUrl,
        modelUsed: meta.modelUsed,
        latencyMs: meta.latencyMs,
        ...(mergedNote ? { note: mergedNote } : {}),
      };
      history.push(rec);
      this.deps.onStep?.(rec);

      if (!changed || Boolean(loopWarn)) {
        consecutiveStalls += 1;
        if (consecutiveStalls >= MAX_CONSECUTIVE_STALLS) {
          await this.deps.axClient.overlay({ action: "status", text: "Жду тебя", seconds: 4.0 }).catch(() => undefined);
          const stallMsg = loopWarn
            ? `Застрял на повторе «${decision.label}» — нужна подсказка.`
            : `Экран не менялся ${consecutiveStalls} шагов подряд — нужна помощь.`;
          return {
            status: "need_user",
            goal,
            answer: collectedNotes.length > 0
              ? `${stallMsg}\nУже собрал:\n${collectedNotes.slice(-6).map((n) => `• ${n}`).join("\n")}`
              : stallMsg,
            notes: collectedNotes,
            modelUsed: lastModelUsed,
            totalMs: this.nowMs() - tRunStart,
            steps: history,
          };
        }
      } else {
        consecutiveStalls = 0;
      }
    }

    return {
      status: "max_steps",
      goal,
      answer: collectedNotes.length > 0
        ? `Успел пройти ${effectiveMaxSteps} шагов. Вот что нашёл:\n${collectedNotes.map((n) => `• ${n}`).join("\n")}`
        : `Сделал ${effectiveMaxSteps} попыток, но не смог подтвердить, что цель выполнена.`,
      notes: collectedNotes,
      modelUsed: lastModelUsed,
      totalMs: this.nowMs() - tRunStart,
      steps: history,
    };
  }
}
