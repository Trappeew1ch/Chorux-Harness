import { parseKeyCombo } from "./instant";

export type ComputerInputMode = "dry-run" | "background" | "drive" | "guide";

export interface ParsedCommand {
  verb: string;
  raw: string;
  args: {
    x?: number;
    y?: number;
    dx?: number;
    dy?: number;
    x2?: number;
    y2?: number;
    button?: "left" | "right" | "middle";
    count?: number;
    text?: string;
    keys?: string[];
    ms?: number;
    target?: string;
    elementId?: number;
    elementLabel?: string;
  };
}

export interface SafetyVerdict {
  action: "allow" | "confirm" | "deny";
  reason: string;
}

export const DEFAULT_EXCLUDED_APPS = new Set([
  "1password",
  "bitwarden",
  "keepassxc",
  "keychain access",
  "passwords",
  "terminal",
  "iterm2",
  "warp",
  "ghostty",
  "securityagent",
  "loginwindow",
]);

const DENY_TEXT_RE = /(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\bsudo\b|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{|curl[^|]*\|\s*(?:ba|z)?sh|wget[^|]*\|\s*(?:ba|z)?sh|\bdiskutil\s+erase|csrutil\s+disable)/i;

const CONFIRM_COMBOS: Array<Set<string>> = [
  new Set(["cmd", "delete"]),
  new Set(["cmd", "shift", "delete"]),
  new Set(["cmd", "option", "delete"]),
];

const SAFE_KEYS = new Set([
  "up", "down", "left", "right", "tab", "escape", "pageup", "pagedown", "home", "end", "space",
]);

const SAFE_COMBOS: Array<Set<string>> = [
  new Set(["cmd", "l"]),
  new Set(["cmd", "t"]),
  new Set(["cmd", "f"]),
  new Set(["cmd", "c"]),
  new Set(["cmd", "a"]),
  new Set(["cmd", "z"]),
  new Set(["cmd", "space"]),
  new Set(["cmd", "tab"]),
  new Set(["cmd", "shift", "t"]),
  new Set(["cmd", "r"]),
  new Set(["cmd", "["]),
  new Set(["cmd", "]"]),
  new Set(["cmd", "="]),
  new Set(["cmd", "+"]),
  new Set(["cmd", "-"]),
  new Set(["shift", "tab"]),
  new Set(["cmd", "shift", "tab"]),
  new Set(["control", "tab"]),
  new Set(["control", "shift", "tab"]),
];

const GUIDE_VERBS = new Set(["say", "done", "note", "task", "wait", "inspect", "point_at", "el_point", "circle", "arrow", "highlight", "clear"]);
const HIGH_RISK_LABEL_RE = /\b(send|submit|delete|remove|erase|trash|pay|purchase|buy|checkout|transfer|confirm\s+payment|отправить|удалить|оплатить)\b/i;

export function normalizeForDeny(text: string): string {
  const noIfs = text.replace(/\$\{IFS\}|\$IFS/g, " ");
  return noIfs.replace(/\\(?=[A-Za-z0-9])/g, "");
}

function unquoteArg(raw: string): string | null {
  const s = raw.trim();
  if (s.length < 2) return null;
  const q = s[0];
  if ((q !== '"' && q !== "'") || !s.endsWith(q)) return null;
  const inner = s.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const nxt = inner[++i];
      if (nxt === "n") out += "\n";
      else if (nxt === "t") out += "\t";
      else out += nxt;
    } else {
      out += ch;
    }
  }
  return out;
}

function setEquals(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function isSubset(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  for (const x of sub) if (!sup.has(x)) return false;
  return true;
}

export function parseCommandLine(rawLine: string): ParsedCommand | { error: string } {
  const raw = rawLine
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .replace(/^(?:[-*•>]+\s*|\d+[.)]\s+|`+)/, "")
    .replace(/`+$/, "")
    .trim();
  if (!raw) return { error: "empty command" };

  const spaceIdx = raw.indexOf(" ");
  const verb = (spaceIdx >= 0 ? raw.slice(0, spaceIdx) : raw).toLowerCase();
  const rest = spaceIdx >= 0 ? raw.slice(spaceIdx + 1).trim() : "";

  if (verb === "type") {
    const elMatch = /^#(\d+)\s+(.+)$/.exec(rest);
    if (elMatch) {
      const text = unquoteArg(elMatch[2]);
      if (text === null) return { error: "type #N requires a quoted string" };
      return { verb: "el_type", raw, args: { elementId: Number(elMatch[1]), text } };
    }
  }

  if (verb === "activate" || verb === "focus") {
    const elem = /^#(\d+)(?:\s+(.*))?$/.exec(rest);
    if (verb === "focus" && elem) {
      return { verb: "el_press", raw, args: { elementId: Number(elem[1]), elementLabel: elem[2]?.trim() || undefined } };
    }
    const target = unquoteArg(rest) ?? rest.trim();
    if (!target) return { error: `${verb} requires an app name` };
    return { verb: "open", raw, args: { target } };
  }

  if (verb === "open" || verb === "type" || verb === "paste" || verb === "say" || verb === "done" || verb === "note") {
    let text = unquoteArg(rest);
    if (text === null && verb === "open" && rest.trim()) {
      text = rest.trim();
    }
    if (text === null) return { error: `${verb} requires a quoted string` };
    if (verb === "open") return { verb, raw, args: { target: text } };
    return { verb, raw, args: { text } };
  }

  if (verb === "press") {
    const elem = /^#(\d+)(?:\s+(.*))?$/.exec(rest);
    if (elem) {
      return { verb: "el_press", raw, args: { elementId: Number(elem[1]), elementLabel: elem[2]?.trim() || undefined } };
    }
  }

  if (verb === "press" || verb === "hold" || verb === "release") {
    if ((verb === "hold" || verb === "release") && rest.toLowerCase().startsWith("mouse")) {
      const btn = (rest.split(/\s+/)[1] as "left" | "right" | "middle" | undefined) ?? "left";
      return { verb, raw, args: { button: btn, target: "mouse" } };
    }
    const keys = parseKeyCombo(rest);
    if (!keys) return { error: `invalid key combo: ${rest}` };
    return { verb, raw, args: { keys } };
  }

  if (verb === "click" || verb === "double" || verb === "move") {
    const elem = /^#(\d+)(?:\s+(.*))?$/.exec(rest);
    if (elem && verb === "click") {
      return { verb: "el_press", raw, args: { elementId: Number(elem[1]), elementLabel: elem[2]?.trim() || undefined } };
    }
    const parts = rest.split(/[\s,]+/).filter(Boolean);
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: `${verb} requires numeric coordinates` };
    const button = (parts[2] === "right" || parts[2] === "middle" ? parts[2] : "left") as "left" | "right" | "middle";
    return { verb, raw, args: { x, y, button, count: verb === "double" ? 2 : 1 } };
  }

  if (verb === "point" || verb === "circle" || verb === "arrow" || verb === "highlight" || verb === "inspect") {
    return { verb: verb === "point" ? "point_at" : verb, raw, args: {} };
  }

  if (verb === "scroll") {
    const parts = rest.split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return { error: "scroll requires x y dx dy" };
    }
    return { verb, raw, args: { x: parts[0], y: parts[1], dx: parts[2], dy: parts[3] } };
  }

  if (verb === "drag") {
    const parts = rest.split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return { error: "drag requires x1 y1 x2 y2" };
    }
    return { verb, raw, args: { x: parts[0], y: parts[1], x2: parts[2], y2: parts[3] } };
  }

  if (verb === "wait") {
    const ms = Number(rest);
    if (!Number.isFinite(ms) || ms < 0 || ms > 10_000) return { error: "wait requires 0..10000 ms" };
    return { verb, raw, args: { ms } };
  }

  if (verb === "clear") return { verb, raw, args: {} };

  return { error: `unknown verb: ${verb}` };
}

export class ComputerSafetyGate {
  isExcludedApp(appName?: string | null, customExcluded?: Iterable<string>): boolean {
    if (!appName) return false;
    const normalized = appName.trim().toLowerCase();
    if (!customExcluded) {
      return DEFAULT_EXCLUDED_APPS.has(normalized);
    }
    for (const entry of customExcluded) {
      if (entry.trim().toLowerCase() === normalized) return true;
    }
    return false;
  }

  evaluate(
    cmd: ParsedCommand,
    opts: {
      mode?: ComputerInputMode;
      confirmations?: boolean;
      targetApp?: string;
      elementLabel?: string;
      excludedApps?: Iterable<string>;
    } = {},
  ): SafetyVerdict {
    const mode = opts.mode ?? "background";
    const confirmations = opts.confirmations ?? true;

    if (opts.targetApp && this.isExcludedApp(opts.targetApp, opts.excludedApps)) {
      return { action: "deny", reason: `App '${opts.targetApp}' is excluded by privacy policy` };
    }
    if (cmd.verb === "open" && cmd.args.target && this.isExcludedApp(cmd.args.target, opts.excludedApps)) {
      return { action: "deny", reason: `App '${cmd.args.target}' is excluded by privacy policy` };
    }

    if (mode === "guide" && !GUIDE_VERBS.has(cmd.verb)) {
      return { action: "deny", reason: "guide_mode: Guide never acts; point, circle or say instead" };
    }

    if (cmd.verb === "type" || cmd.verb === "el_type" || cmd.verb === "paste") {
      const text = cmd.args.text ?? "";
      if (DENY_TEXT_RE.test(normalizeForDeny(text))) {
        return { action: "deny", reason: "dangerous shell text" };
      }
      if (cmd.verb !== "paste" && /[\r\n]/.test(text)) {
        return confirmations
          ? { action: "confirm", reason: "multiline text presses Return" }
          : { action: "allow", reason: "confirmations disabled" };
      }
      return { action: "allow", reason: cmd.verb === "paste" ? "clipboard paste within active target" : "text input within active target" };
    }

    if (cmd.verb === "press") {
      const keys = new Set((cmd.args.keys ?? []).map((k) => (k.startsWith("right") && k !== "right" ? k.slice(5) : k)));
      for (const combo of CONFIRM_COMBOS) {
        if (isSubset(combo, keys)) {
          return confirmations
            ? { action: "confirm", reason: `deletes: ${(cmd.args.keys ?? []).join("+")}` }
            : { action: "allow", reason: "confirmations disabled" };
        }
      }
      if (isSubset(keys, SAFE_KEYS) || SAFE_COMBOS.some((c) => setEquals(c, keys))) {
        return { action: "allow", reason: "safe navigation or clipboard shortcut" };
      }
      return { action: "allow", reason: "key press" };
    }

    const label = opts.elementLabel ?? cmd.args.elementLabel ?? "";
    if (label && HIGH_RISK_LABEL_RE.test(label)) {
      return confirmations
        ? { action: "confirm", reason: `high-risk target: ${label}` }
        : { action: "allow", reason: "confirmations disabled" };
    }

    return { action: "allow", reason: `allowed ${cmd.verb}` };
  }
}

/**
 * Esc twice within `windowMs` (default 1000ms) stops all in-flight input immediately.
 */
export class EscKillSwitch {
  private lastEscapeAtMs: number | null = null;
  private _stopped = false;
  private _reason: string | null = null;

  constructor(private readonly windowMs = 1000) {}

  get stopped(): boolean {
    return this._stopped;
  }

  get reason(): string | null {
    return this._reason;
  }

  onEscape(atMs = Date.now()): boolean {
    if (this.lastEscapeAtMs !== null && atMs - this.lastEscapeAtMs >= 0 && atMs - this.lastEscapeAtMs <= this.windowMs) {
      this._stopped = true;
      this._reason = "Esc pressed twice";
      this.lastEscapeAtMs = null;
      return true;
    }
    this.lastEscapeAtMs = atMs;
    return false;
  }

  reset(): void {
    this._stopped = false;
    this._reason = null;
    this.lastEscapeAtMs = null;
  }
}
