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
  label?: string;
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
const POLITE_RE = /^(?:(?:please|hey\s+glide|glide|chorux|can\s+you|could\s+you|now|okay|ok|alright|bro|пожалуйста|глайд|хорукс|можешь|сейчас|давай|ну|брат|братан|алё|але|так|слушай|слышь|короче|кстати|мне\s+там|мне|тут|там|вот|просто|быстро|блядь|бля|блин|похуй|пофиг|ладно|эй|смотри)[,\s]+)+/i;
const NAV_PREFIX_RE = /^(?:зайди\s+(?:в|во|на)|перейди\s+(?:в|во|на)|зайти\s+(?:в|во|на)|открой|открыть|проверь|open|go\s+to|check)\s+(?:сайт\s+)?(.+)$/i;
const SEARCH_PREFIX_RE = /^(?:погугли|загугли|найди\s+в\s+гугле|найди\s+в\s+интернете|google|search\s+(?:for\s+)?)(?:\s+(.+))$/i;
const SPOKEN_KEY_RE = /^(?:нажми|press|hit)\s+(энтер|enter|ввод|эскейп|escape|esc|пробел|space)$/i;
const DOMAIN_RE = /^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?)$/i;

const SPOKEN_TARGETS: Array<{ re: RegExp; target: string; label: string }> = [
  { re: /^(?:(?:свой|мой|в\s+)?браузер|browser)$/i, target: "__browser__", label: "Открываю браузер" },
  { re: /^(?:(?:мою|свою)?\s*почт[уаы]|гмейл|джмейл|gmail|mail|my\s+(?:e?mail)|e?mail)$/i, target: "https://mail.google.com", label: "Открываю почту" },
  { re: /^(?:яндекс[\s-]+почт[уа]|yandex\s+mail)$/i, target: "https://mail.yandex.ru", label: "Открываю Яндекс Почту" },
  { re: /^(?:ютуб|ютьюб|youtube)$/i, target: "https://youtube.com", label: "Открываю YouTube" },
  { re: /^(?:гугл|google)$/i, target: "https://google.com", label: "Открываю Google" },
  { re: /^(?:гитхаб|github)$/i, target: "https://github.com", label: "Открываю GitHub" },
  { re: /^(?:инстаграм|инсту|инста|instagram)$/i, target: "https://instagram.com", label: "Открываю Instagram" },
  { re: /^(?:тредс|threads)$/i, target: "https://threads.net", label: "Открываю Threads" },
  { re: /^(?:(?:мой\s+)?календарь|calendar)$/i, target: "https://calendar.google.com", label: "Открываю календарь" },
  { re: /^(?:чат\s*гпт|чатгпт|chatgpt)$/i, target: "https://chatgpt.com", label: "Открываю ChatGPT" },
  { re: /^(?:телеграм|телегу|тг|telegram)$/i, target: "Telegram", label: "Открываю Telegram" },
  { re: /^(?:хром|гугл\s+хром|chrome|google\s+chrome)$/i, target: "Google Chrome", label: "Открываю Chrome" },
  { re: /^(?:сафари|safari)$/i, target: "Safari", label: "Открываю Safari" },
  { re: /^(?:арк|arc)$/i, target: "Arc", label: "Открываю Arc" },
  { re: /^(?:фигм[уа]|figma)$/i, target: "Figma", label: "Открываю Figma" },
  { re: /^(?:спотифай|spotify)$/i, target: "Spotify", label: "Открываю Spotify" },
  { re: /^(?:файндер|finder)$/i, target: "Finder", label: "Открываю Finder" },
  { re: /^(?:заметки|notes)$/i, target: "Notes", label: "Открываю Заметки" },
  { re: /^(?:настройки|системные\s+настройки|settings|system\s+settings)$/i, target: "System Settings", label: "Открываю Настройки" },
];

const VOICE_STOP_RE = /^(?:стоп|стой|хватит|прекрати|остановись|останови|отмена|заморозь|stop|halt|cancel|freeze|abort)(?:\s+(?:glide|глайд|skydive|скайдайв|всё|все|сейчас|now|please|пожалуйста))?$/i;

const SCREEN_ACTION_REQ_RE = /(?<![\p{L}\p{N}_])(зайди|открой|перейди|нажми|кликни|клик|прокрути|скролль|погугли|загугли|найди|введи|напечатай|скопируй|вставь|закрой|переключи|переключись|покажи|проверь|open|click|scroll|type|press|go\s+to|switch\s+to|navigate|search|google|close\s+tab|new\s+tab)(?![\p{L}\p{N}_])/iu;

export function looksLikeScreenActionRequest(text: string): boolean {
  if (typeof text !== "string") return false;
  const s = text.trim();
  if (s.length < 3 || s.length > 260) return false;
  return SCREEN_ACTION_REQ_RE.test(s);
}

const SCROLL_RE = /^(?:scroll|прокрути|скролль|скролл)\s+(up|down|вверх|вниз)(?:\s+(?:by\s+|на\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines|раз|раза|строк))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more|чуть(?:-|\s+)?чуть|немного|сильно|больше))?$/i;
const TAB_RE = /^(?:(?:go|switch)\s+to\s+|переключи(?:сь)?\s+на\s+)?(?:the\s+)?(next|previous|prev|следующ(?:ая|ую)|предыдущ(?:ая|ую))\s+(?:tab|вкладк[ау])$/i;
const TAB_NUM_RE = /^(?:(?:открой|переключи(?:сь)?\s+на|выбери|нажми|switch\s+to|open|go\s+to)\s+)?(?:the\s+)?(?:tab\s+([1-8])|(перв(?:ую|ая)|втор(?:ую|ая)|треть(?:ю|я)|четв[её]рт(?:ую|ая)|пят(?:ую|ая)|шест(?:ую|ая)|седьм(?:ую|ая)|восьм(?:ую|ая)|([1-8])(?:-?(?:ю|я|ую|ая))?|first|second|third|fourth|fifth|sixth|seventh|eighth)\s+(?:вкладк[ау]|иконк[ау]|tab))$/i;
const TAB_ORDINAL_MAP: Record<string, string> = {
  первую: "1", первая: "1", first: "1",
  вторую: "2", вторая: "2", second: "2",
  третью: "3", третья: "3", third: "3",
  четвёртую: "4", четвёртая: "4", четвертую: "4", четвертая: "4", fourth: "4",
  пятую: "5", пятая: "5", fifth: "5",
  шестую: "6", шестая: "6", sixth: "6",
  седьмую: "7", седьмая: "7", seventh: "7",
  восьмую: "8", восьмая: "8", eighth: "8",
};
const SWITCH_APP_RE = /^(?:switch\s+to|переключи(?:сь)?\s+на)\s+(.+)$/i;
const ZOOM_RE = /^(?:zoom\s+(in|out)|(?:приблизь|увеличь|отдали|уменьши)(?:\s+масштаб)?)$/i;
const CLICK_RE = /^(double[\s-]?click|right[\s-]?click|click|двойной\s+клик|правый\s+клик|кликни|клик|нажми)(?:\s+(?:here|there|it|that|сюда|туда|там))?$/i;
const REPEAT_RE = /^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more|ещё|еще|повтори|дальше)|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more|ещё\s+чуть(?:-|\s+)?чуть|еще\s+чуть(?:-|\s+)?чуть|чуть\s+больше))$/i;

const SHORTCUT_PHRASES: Array<{ re: RegExp; keys: string[] }> = [
  { re: /^(?:copy|скопируй|копируй)$/i, keys: ["cmd", "c"] },
  { re: /^(?:paste|вставь|вставляй)$/i, keys: ["cmd", "v"] },
  { re: /^(?:undo|отмени|отменить)$/i, keys: ["cmd", "z"] },
  { re: /^(?:redo|верни|повтори\s+действие)$/i, keys: ["cmd", "shift", "z"] },
  { re: /^(?:save|сохрани|сохранить)$/i, keys: ["cmd", "s"] },
  { re: /^(?:select\s+all|выдели\s+вс[её])$/i, keys: ["cmd", "a"] },
  { re: /^(?:go\s+back|back|назад)$/i, keys: ["cmd", "["] },
  { re: /^(?:go\s+forward|forward|впер[её]д)$/i, keys: ["cmd", "]"] },
  { re: /^(?:close\s+tab|закрой\s+вкладку)$/i, keys: ["cmd", "w"] },
  { re: /^(?:new\s+tab|новая\s+вкладка|открой\s+новую\s+вкладку)$/i, keys: ["cmd", "t"] },
  { re: /^(?:reload|refresh|reload\s+page|refresh\s+page|обнови|обнови\s+страницу|перезагрузи|перезагрузи\s+страницу)$/i, keys: ["cmd", "r"] },
  { re: /^(?:address\s+bar|url\s+bar|адресная\s+строка|в\s+адресную\s+строку)$/i, keys: ["cmd", "l"] },
  { re: /^(?:minimize|minimize\s+window|сверни|сверни\s+окно)$/i, keys: ["cmd", "m"] },
];

export function isVoiceStopCommand(text: string): boolean {
  if (typeof text !== "string") return false;
  const s = cleanPhrase(text);
  if (!s || s.length > 48) return false;
  return VOICE_STOP_RE.test(s);
}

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

  const searchM = SEARCH_PREFIX_RE.exec(s);
  if (searchM && searchM[1]) {
    const q = searchM[1].trim();
    if (q.length >= 2 && q.length <= 160 && !/[<>]/.test(q)) {
      return {
        kind: "open",
        text: `https://www.google.com/search?q=${encodeURIComponent(q)}`,
        label: "Ищу в Google",
      };
    }
  }

  const navM = NAV_PREFIX_RE.exec(s);
  if (navM && navM[1]) {
    let rawTarget = navM[1]
      .replace(/^(?:the|my|мою|свою|мой|свой)\s+/i, "")
      .trim();
    for (let i = 0; i < 3; i++) {
      const stripped = rawTarget
        .replace(/\s+(?:прямо\s+сейчас|на\s+десктопе|на\s+компе|на\s+маке|в\s+приложении|app|application|приложение|пожалуйста|please|быстро|сейчас)$/i, "")
        .trim();
      if (stripped === rawTarget) break;
      rawTarget = stripped;
    }
    for (const entry of SPOKEN_TARGETS) {
      if (entry.re.test(rawTarget) || entry.re.test(navM[1].trim())) {
        return { kind: "open", text: entry.target, label: entry.label };
      }
    }
    const domM = DOMAIN_RE.exec(rawTarget);
    if (domM && domM[1] && !rawTarget.includes(" ")) {
      const host = domM[1];
      const url = /^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${host}`;
      return { kind: "open", text: url, label: `Открываю ${host.split("/")[0].slice(0, 18)}` };
    }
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

  const tabNumM = TAB_NUM_RE.exec(low);
  if (tabNumM) {
    const rawNum = tabNumM[1] || tabNumM[3] || TAB_ORDINAL_MAP[tabNumM[2] ?? ""];
    if (rawNum && /^[1-8]$/.test(rawNum)) {
      return { kind: "press", keys: ["cmd", rawNum], label: `Вкладка ${rawNum}` };
    }
  }

  const tabM = TAB_RE.exec(low);
  if (tabM) {
    const isNext = tabM[1] === "next" || tabM[1].startsWith("следующ");
    return { kind: "press", keys: isNext ? ["control", "tab"] : ["control", "shift", "tab"] };
  }

  for (const sc of SHORTCUT_PHRASES) {
    if (sc.re.test(low)) {
      return { kind: "press", keys: sc.keys };
    }
  }

  const switchM = SWITCH_APP_RE.exec(s);
  if (switchM) {
    let appName = switchM[1].replace(/^(?:the|my)\s+/i, "").trim();
    appName = appName.replace(/\s+(?:app|application|приложение)$/i, "").trim();
    if (
      appName
      && appName.length <= MAX_OPEN_CHARS
      && appName.split(/\s+/).length <= 4
      && OPEN_NAME_RE.test(appName)
      && !ARTICLE_RE.test(appName)
      && !TASKY_RE.test(appName)
      && !/^(?:tab|window|it|this|that|вкладку|окно)$/i.test(appName)
    ) {
      return { kind: "open", text: appName };
    }
  }

  const zoomM = ZOOM_RE.exec(low);
  if (zoomM) {
    const isIn = zoomM[1] === "in" || low.startsWith("приблизь") || low.startsWith("увеличь");
    return { kind: "press", keys: ["cmd", isIn ? "=" : "-"] };
  }

  const spokenKeyM = SPOKEN_KEY_RE.exec(low);
  if (spokenKeyM) {
    const rawKey = spokenKeyM[1].toLowerCase();
    if (rawKey === "энтер" || rawKey === "enter" || rawKey === "ввод") {
      return { kind: "press", keys: ["return"], label: "Подтверждаю" };
    }
    if (rawKey === "эскейп" || rawKey === "escape" || rawKey === "esc") {
      return { kind: "press", keys: ["escape"], label: "Отмена" };
    }
    return { kind: "press", keys: ["space"], label: "Пробел" };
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

/**
 * Matches an instant command inside noisy multi-clause spoken utterances by checking
 * the full phrase first, then the trailing sentence/comma clauses.
 */
export function matchInstantFromSpeech(
  text: string,
  opts: { lastScroll?: LastScrollRecord | null; nowMs?: number } = {},
): InstantIntent | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const direct = matchInstantCommand(trimmed, opts);
  if (direct) return direct;

  const sentences = trimmed
    .split(/[.?!;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  for (let i = sentences.length - 1; i >= Math.max(0, sentences.length - 2); i--) {
    const s = sentences[i];
    const hit = matchInstantCommand(s, opts);
    if (hit) return hit;
    const clauses = s.split(/,+/).map((c) => c.trim()).filter(Boolean);
    for (let j = clauses.length - 1; j >= Math.max(0, clauses.length - 2); j--) {
      const cHit = matchInstantCommand(clauses[j], opts);
      if (cHit) return cHit;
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
