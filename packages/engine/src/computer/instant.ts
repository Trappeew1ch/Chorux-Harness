export type InstantCommandKind = "open" | "scroll" | "press" | "click" | "type" | "repeat";

export interface InstantIntent {
  kind: InstantCommandKind;
  text?: string;
  keys?: string[];
  dx?: number;
  dy?: number;
  button?: "left" | "right" | "middle";
  count?: number;
  scale?: number;
}

export interface LastScrollRecord {
  atMs: number;
  dx: number;
  dy: number;
}

const REPEAT_WINDOW_MS = 15_000;
const NOTCH_PX = 120;
const DEFAULT_NOTCHES = 3;
const MAX_NOTCHES = 30;
const MAX_OPEN_CHARS = 60;
const MAX_TYPE_CHARS = 2_000;

const TASKY_RE = /(?<![\p{L}\p{N}_])(and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if|и|потом|затем|в|во|на|с|со|для|из|чтобы|если|когда)(?![\p{L}\p{N}_])|[,;:!?]/iu;
const ARTICLE_RE = /^(a|an|the|my|some|this|that|new)\b/i;
const OPEN_NAME_RE = /^[\p{L}\p{N}_ .'&+~/-]+$/u;
const POLITE_RE = /^(?:please\s+|hey\s+glide[,\s]+|glide[,\s]+|chorux[,\s]+|can you\s+|could you\s+|пожалуйста[,\s]+|глайд[,\s]+|хорукс[,\s]+|можешь\s+)/i;

const SCROLL_RE = /^(?:scroll|прокрути|скролль|скролл)\s+(up|down|вверх|вниз)(?:\s+(?:by\s+|на\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines|раз|раза|строк))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more|чуть(?:-|\s+)?чуть|немного|сильно|больше))?$/i;
const TAB_RE = /^(?:(?:go|switch)\s+to\s+|переключись\s+на\s+)?(?:the\s+)?(next|previous|prev|следующ(?:ая|ую)|предыдущ(?:ая|ую))\s+(?:tab|вкладк[ау])$/i;
const ZOOM_RE = /^(?:zoom\s+(in|out)|(?:приблизь|увеличь|отдали|уменьши)(?:\s+масштаб)?)$/i;
const CLICK_RE = /^(double[\s-]?click|right[\s-]?click|click|двойной\s+клик|правый\s+клик|кликни|клик|нажми)(?:\s+(?:here|there|it|that|сюда|туда|там))?$/i;
const REPEAT_RE = /^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more|ещё|еще|повтори|дальше)|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more|ещё\s+чуть(?:-|\s+)?чуть|еще\s+чуть(?:-|\s+)?чуть|чуть\s+больше))$/i;

const KEY_ALIASES: Record<string, string> = {
  command: "cmd",
  super: "cmd",
  meta: "cmd",
  ctrl: "control",
  opt: "option",
  alt: "option",
  enter: "return",
  ret: "return",
  esc: "escape",
  del: "delete",
  backspace: "delete",
  pgup: "pageup",
  pgdn: "pagedown",
  plus: "+",
  minus: "-",
  equal: "=",
  equals: "=",
};

const VALID_KEYS = new Set([
  "cmd", "shift", "option", "control", "fn",
  "return", "tab", "space", "delete", "forwarddelete", "escape",
  "up", "down", "left", "right", "home", "end", "pageup", "pagedown",
  "-", "=", "[", "]", ";", "'", ",", ".", "/", "\\", "`", "+",
  ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

export function parseKeyCombo(raw: string): string[] | null {
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => KEY_ALIASES[p] ?? p);
  if (parts.length === 0 || parts.length > 5) return null;
  for (const key of parts) {
    if (!VALID_KEYS.has(key)) return null;
  }
  return parts;
}

function cleanPhrase(text: string): string {
  let s = text.trim().replace(/’/g, "'");
  s = s.replace(POLITE_RE, "");
  s = s.replace(/\s+(?:please|пожалуйста)$/i, "");
  return s.replace(/[.!\s]+$/, "").trim();
}

function unquoteSingle(s: string): string | null {
  const t = s.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith("“") && t.endsWith("”")))) {
    return t.slice(1, -1);
  }
  return null;
}

export function matchInstantCommand(
  text: string,
  opts: { lastScroll?: LastScrollRecord | null; nowMs?: number } = {},
): InstantIntent | null {
  if (typeof text !== "string" || text.trim().includes("\n") || text.length > MAX_TYPE_CHARS + 16) {
    return null;
  }
  const s = cleanPhrase(text);
  if (!s) return null;
  const low = s.toLowerCase();
  const spaceIdx = s.indexOf(" ");
  const verb = (spaceIdx >= 0 ? s.slice(0, spaceIdx) : s).toLowerCase();
  const rest = spaceIdx >= 0 ? s.slice(spaceIdx + 1).trim() : "";

  if ((verb === "type" || verb === "напечатай" || verb === "введи") && rest) {
    const q = unquoteSingle(rest);
    const body = q !== null ? q : rest;
    if (q === null && (ARTICLE_RE.test(body) || TASKY_RE.test(body))) {
      return null;
    }
    if (!body || body.length > MAX_TYPE_CHARS || /[\r\n]/.test(body)) {
      return null;
    }
    return { kind: "type", text: body };
  }

  if ((verb === "open" || verb === "открой") && rest) {
    let name = rest.replace(/^(?:the|my)\s+/i, "").trim();
    name = name.replace(/\s+(?:app|application|приложение)$/i, "").trim();
    name = name.replace(/\s+(?:folder|папку|папка)$/i, "").trim();
    if (
      !name
      || name.length > MAX_OPEN_CHARS
      || name.split(/\s+/).length > 4
      || !OPEN_NAME_RE.test(name)
      || ARTICLE_RE.test(name)
      || TASKY_RE.test(name)
      || /^(?:tab|window|it|this|that|up|a new tab|new tab|вкладку|окно|новую вкладку)$/i.test(name)
    ) {
      return null;
    }
    return { kind: "open", text: name };
  }

  const scrollM = SCROLL_RE.exec(low);
  if (scrollM) {
    const dir = scrollM[1];
    const sign = dir === "down" || dir === "вниз" ? 1 : -1;
    let notches = DEFAULT_NOTCHES;
    if (scrollM[2]) {
      notches = Number(scrollM[2]);
      if (!Number.isInteger(notches) || notches < 1 || notches > MAX_NOTCHES) return null;
    } else if (scrollM[3]) {
      const w = scrollM[3];
      notches = w.includes("lot") || w.includes("сильно") ? 8 : (w === "more" || w === "больше" ? DEFAULT_NOTCHES : 1);
    }
    return { kind: "scroll", dx: 0, dy: sign * notches * NOTCH_PX };
  }

  const tabM = TAB_RE.exec(low);
  if (tabM) {
    const isNext = tabM[1] === "next" || tabM[1].startsWith("следующ");
    return { kind: "press", keys: isNext ? ["control", "tab"] : ["control", "shift", "tab"] };
  }

  const zoomM = ZOOM_RE.exec(low);
  if (zoomM) {
    const isIn = zoomM[1] === "in" || low.startsWith("приблизь") || low.startsWith("увеличь");
    return { kind: "press", keys: ["cmd", isIn ? "=" : "-"] };
  }

  if ((verb === "press" || verb === "нажми") && rest && !/^(here|there|it|that|сюда|туда|там)$/i.test(rest)) {
    let chord = rest.replace(/^(?:the\s+|клавишу\s+|кнопку\s+)/i, "");
    chord = chord.replace(/\s+(?:key|keys)$/i, "").trim();
    const words = chord.replace(/\+/g, " ").split(/\s+/).filter(Boolean);
    if (words.length === 0 || words.length > 5) return null;
    const keys = parseKeyCombo(words.join("+"));
    if (!keys) return null;
    return { kind: "press", keys };
  }

  const clickM = CLICK_RE.exec(low);
  if (clickM) {
    const norm = clickM[1].replace(/[\s-]+/g, "");
    if (norm === "doubleclick" || norm === "двойнойклик") {
      return { kind: "click", button: "left", count: 2 };
    }
    if (norm === "rightclick" || norm === "правыйклик") {
      return { kind: "click", button: "right", count: 1 };
    }
    return { kind: "click", button: "left", count: 1 };
  }

  const repeatM = REPEAT_RE.exec(low);
  if (repeatM && opts.lastScroll && opts.nowMs !== undefined) {
    const dt = opts.nowMs - opts.lastScroll.atMs;
    if (dt >= 0 && dt <= REPEAT_WINDOW_MS && (opts.lastScroll.dx || opts.lastScroll.dy)) {
      return {
        kind: "repeat",
        dx: opts.lastScroll.dx,
        dy: opts.lastScroll.dy,
        scale: repeatM[2] ? 0.5 : 1.0,
      };
    }
  }

  return null;
}

export function quoteCommandText(text: string): string {
  const s = text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${s}"`;
}

export function instantToCommandLines(
  intent: InstantIntent,
  pointer: { x: number; y: number } = { x: 0, y: 0 },
): string[] {
  switch (intent.kind) {
    case "open":
      return [`open ${quoteCommandText(intent.text ?? "")}`];
    case "scroll":
      return [`scroll ${Math.round(pointer.x)} ${Math.round(pointer.y)} ${intent.dx ?? 0} ${intent.dy ?? 0}`];
    case "repeat": {
      const scale = intent.scale ?? 1;
      const dx = Math.round((intent.dx ?? 0) * scale);
      const dy = Math.round((intent.dy ?? 0) * scale);
      return [`scroll ${Math.round(pointer.x)} ${Math.round(pointer.y)} ${dx} ${dy}`];
    }
    case "press":
      return [`press ${(intent.keys ?? []).join("+")}`];
    case "click":
      if ((intent.count ?? 1) === 2) {
        return [`double ${Math.round(pointer.x)} ${Math.round(pointer.y)}`];
      }
      return [`click ${Math.round(pointer.x)} ${Math.round(pointer.y)} ${intent.button ?? "left"}`];
    case "type":
      return [`type ${quoteCommandText(intent.text ?? "")}`];
  }
}
