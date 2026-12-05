import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ClipboardEvent as ReactClipboardEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { CornerDownLeft, Eraser, RotateCw, Square, Terminal } from "lucide-react";
import { openResilientEventSource } from "./resilience";
import { baseName, classNames } from "./util";

export interface TerminalPanelProps {
  sessionId?: string;
  cwd?: string;
}

interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strike?: boolean;
}

interface TermCell {
  ch: string;
  styleKey: string;
  style: AnsiStyle;
}

interface TermState {
  lines: TermCell[][];
  cursorRow: number;
  cursorCol: number;
  style: AnsiStyle;
  styleKey: string;
  pending: string;
  viewportRows: number;
}

interface RenderedRun {
  text: string;
  style: AnsiStyle;
}

const MAX_TERMINAL_LINES = 2000;

// Quiet graphite-compatible ANSI 16-color palette
const ANSI_STANDARD = [
  "#1b1d23", // 0 black
  "#f28482", // 1 red
  "#6ee7a8", // 2 green
  "#e7c77a", // 3 yellow
  "#7da9dc", // 4 blue
  "#c4a2f5", // 5 magenta
  "#6fc3c8", // 6 cyan
  "#d3d7df", // 7 white
];

const ANSI_BRIGHT = [
  "#666d7a", // 8 bright black
  "#f6a5a4", // 9 bright red
  "#96f0c1", // 10 bright green
  "#f2da9a", // 11 bright yellow
  "#9ec0e8", // 12 bright blue
  "#d7bff8", // 13 bright magenta
  "#94d7db", // 14 bright cyan
  "#f3f4f6", // 15 bright white
];

function ansi256Color(index: number): string | undefined {
  if (index < 0 || index > 255) return undefined;
  if (index < 8) return ANSI_STANDARD[index];
  if (index < 16) return ANSI_BRIGHT[index - 8];
  if (index < 232) {
    const n = index - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const toByte = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${toByte(r)}, ${toByte(g)}, ${toByte(b)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function makeStyleKey(style: AnsiStyle): string {
  if (
    !style.fg
    && !style.bg
    && !style.bold
    && !style.dim
    && !style.italic
    && !style.underline
    && !style.inverse
    && !style.strike
  ) {
    return "";
  }
  return [
    style.fg ?? "",
    style.bg ?? "",
    style.bold ? "b" : "",
    style.dim ? "d" : "",
    style.italic ? "i" : "",
    style.underline ? "u" : "",
    style.inverse ? "v" : "",
    style.strike ? "s" : "",
  ].join("|");
}

function applySgr(prev: AnsiStyle, paramsRaw: string): AnsiStyle {
  const codes = paramsRaw === ""
    ? [0]
    : paramsRaw.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
  let next: AnsiStyle = { ...prev };

  for (let i = 0; i < codes.length; i++) {
    const code = Number.isNaN(codes[i]) ? 0 : codes[i];
    if (code === 0) {
      next = {};
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 7) {
      next.inverse = true;
    } else if (code === 9) {
      next.strike = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 27) {
      delete next.inverse;
    } else if (code === 29) {
      delete next.strike;
    } else if (code >= 30 && code <= 37) {
      next.fg = ANSI_STANDARD[code - 30];
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = ANSI_STANDARD[code - 40];
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = ANSI_BRIGHT[code - 90];
    } else if (code >= 100 && code <= 107) {
      next.bg = ANSI_BRIGHT[code - 100];
    } else if ((code === 38 || code === 48) && i + 1 < codes.length) {
      const target = code === 38 ? "fg" : "bg";
      const mode = codes[i + 1];
      if (mode === 5 && i + 2 < codes.length) {
        const c = ansi256Color(codes[i + 2]);
        if (c) next[target] = c;
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        const r = Math.max(0, Math.min(255, codes[i + 2] ?? 0));
        const g = Math.max(0, Math.min(255, codes[i + 3] ?? 0));
        const b = Math.max(0, Math.min(255, codes[i + 4] ?? 0));
        next[target] = `rgb(${r}, ${g}, ${b})`;
        i += 4;
      }
    }
  }
  return next;
}

function createInitialTermState(viewportRows = 28): TermState {
  return {
    lines: [[]],
    cursorRow: 0,
    cursorCol: 0,
    style: {},
    styleKey: "",
    pending: "",
    viewportRows,
  };
}

function ensureLine(state: TermState, row: number): TermCell[] {
  while (state.lines.length <= row) state.lines.push([]);
  return state.lines[row];
}

function trimLines(state: TermState) {
  if (state.lines.length <= MAX_TERMINAL_LINES) return;
  const excess = state.lines.length - MAX_TERMINAL_LINES;
  state.lines.splice(0, excess);
  state.cursorRow = Math.max(0, state.cursorRow - excess);
}

function writeChar(state: TermState, ch: string) {
  const line = ensureLine(state, state.cursorRow);
  while (line.length < state.cursorCol) {
    line.push({ ch: " ", styleKey: "", style: {} });
  }
  line[state.cursorCol] = {
    ch,
    styleKey: state.styleKey,
    style: state.styleKey ? state.style : {},
  };
  state.cursorCol++;
}

function feedTerminalData(state: TermState, chunk: string) {
  const input = state.pending + chunk;
  state.pending = "";
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (ch === "\x1b") {
      if (i + 1 >= input.length) {
        state.pending = input.slice(i);
        break;
      }
      const next = input[i + 1];

      // CSI: ESC [ ... finalByte (0x40 - 0x7e)
      if (next === "[") {
        let j = i + 2;
        while (j < input.length && !(input.charCodeAt(j) >= 0x40 && input.charCodeAt(j) <= 0x7e)) {
          j++;
        }
        if (j >= input.length) {
          state.pending = input.slice(i);
          break;
        }
        const rawParams = input.slice(i + 2, j);
        const cmd = input[j];
        const screenTop = Math.max(0, state.lines.length - state.viewportRows);

        if (!rawParams.startsWith("?") && !rawParams.startsWith(">")) {
          const nums = rawParams.split(";").map((s) => (s ? Number.parseInt(s, 10) : 0));
          const n0 = Number.isNaN(nums[0]) || nums[0] <= 0 ? 1 : nums[0];
          const n1 = Number.isNaN(nums[1]) || nums[1] <= 0 ? 1 : nums[1];

          if (cmd === "m") {
            state.style = applySgr(state.style, rawParams);
            state.styleKey = makeStyleKey(state.style);
          } else if (cmd === "K") {
            const mode = nums[0] || 0;
            const line = ensureLine(state, state.cursorRow);
            if (mode === 0) line.splice(state.cursorCol);
            else if (mode === 1) {
              for (let c = 0; c < Math.min(state.cursorCol + 1, line.length); c++) {
                line[c] = { ch: " ", styleKey: "", style: {} };
              }
            } else if (mode === 2) {
              state.lines[state.cursorRow] = [];
            }
          } else if (cmd === "J") {
            const mode = nums[0] || 0;
            if (mode === 3) {
              state.lines = [[]];
              state.cursorRow = 0;
              state.cursorCol = 0;
            } else if (mode === 2) {
              state.lines.splice(screenTop);
              state.lines.push([]);
              state.cursorRow = screenTop;
              state.cursorCol = 0;
            } else if (mode === 0) {
              const line = ensureLine(state, state.cursorRow);
              line.splice(state.cursorCol);
              state.lines.splice(state.cursorRow + 1);
            }
          } else if (cmd === "H" || cmd === "f") {
            state.cursorRow = screenTop + Math.max(0, n0 - 1);
            state.cursorCol = Math.max(0, n1 - 1);
            ensureLine(state, state.cursorRow);
            trimLines(state);
          } else if (cmd === "A") {
            state.cursorRow = Math.max(screenTop, state.cursorRow - n0);
          } else if (cmd === "B") {
            state.cursorRow = state.cursorRow + n0;
            ensureLine(state, state.cursorRow);
            trimLines(state);
          } else if (cmd === "C") {
            state.cursorCol += n0;
          } else if (cmd === "D") {
            state.cursorCol = Math.max(0, state.cursorCol - n0);
          } else if (cmd === "G") {
            state.cursorCol = Math.max(0, n0 - 1);
          }
        }
        i = j + 1;
        continue;
      }

      // OSC: ESC ] ... (BEL or ESC \)
      if (next === "]") {
        let j = i + 2;
        let found = false;
        while (j < input.length) {
          if (input[j] === "\x07") { j += 1; found = true; break; }
          if (input[j] === "\x1b" && input[j + 1] === "\\") { j += 2; found = true; break; }
          j++;
        }
        if (!found) {
          state.pending = input.slice(i);
          break;
        }
        i = j;
        continue;
      }

      // DCS / SOS / PM / APC: ESC P|X|^|_ ... ESC \
      if (next === "P" || next === "X" || next === "^" || next === "_") {
        let j = i + 2;
        let found = false;
        while (j < input.length) {
          if (input[j] === "\x1b" && input[j + 1] === "\\") { j += 2; found = true; break; }
          j++;
        }
        if (!found) {
          state.pending = input.slice(i);
          break;
        }
        i = j;
        continue;
      }

      // Charset designations ESC ( X, ESC ) X, etc.
      if (next === "(" || next === ")" || next === "*" || next === "+") {
        if (i + 2 >= input.length) {
          state.pending = input.slice(i);
          break;
        }
        i += 3;
        continue;
      }

      i += 2;
      continue;
    }

    if (ch === "\r") {
      state.cursorCol = 0;
      i++;
      continue;
    }
    if (ch === "\n") {
      state.cursorRow++;
      ensureLine(state, state.cursorRow);
      trimLines(state);
      i++;
      continue;
    }
    if (ch === "\b") {
      state.cursorCol = Math.max(0, state.cursorCol - 1);
      i++;
      continue;
    }
    if (ch === "\t") {
      const nextStop = state.cursorCol + (8 - (state.cursorCol % 8));
      while (state.cursorCol < nextStop) writeChar(state, " ");
      i++;
      continue;
    }
    if (ch === "\x07") {
      i++;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20 && code !== 0x09) {
      i++;
      continue;
    }

    writeChar(state, ch);
    i++;
  }
}

function coalesceLineRuns(cells: TermCell[]): RenderedRun[] {
  if (!cells.length) return [];
  const runs: RenderedRun[] = [];
  let currentKey = cells[0].styleKey;
  let currentStyle = cells[0].style;
  let buf = cells[0].ch;
  for (let i = 1; i < cells.length; i++) {
    const cell = cells[i];
    if (cell.styleKey === currentKey) {
      buf += cell.ch;
    } else {
      runs.push({ text: buf, style: currentStyle });
      currentKey = cell.styleKey;
      currentStyle = cell.style;
      buf = cell.ch;
    }
  }
  runs.push({ text: buf, style: currentStyle });
  return runs;
}

function runCssStyle(style: AnsiStyle): CSSProperties | undefined {
  const css: CSSProperties = {};
  const fg = style.inverse ? (style.bg ?? "#0d0e11") : style.fg;
  const bg = style.inverse ? (style.fg ?? "#f3f4f6") : style.bg;
  if (fg) css.color = fg;
  if (bg) css.backgroundColor = bg;
  if (style.bold) css.fontWeight = 600;
  if (style.dim) css.opacity = 0.65;
  if (style.italic) css.fontStyle = "italic";
  if (style.underline && style.strike) css.textDecoration = "underline line-through";
  else if (style.underline) css.textDecoration = "underline";
  else if (style.strike) css.textDecoration = "line-through";
  return Object.keys(css).length ? css : undefined;
}

function keyToPtyInput(e: ReactKeyboardEvent<HTMLDivElement>): string | null {
  if (e.nativeEvent.isComposing || e.metaKey || e.altKey) return null;

  if (e.ctrlKey) {
    const k = e.key.toLowerCase();
    if (k === "c") {
      const sel = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (sel) return null;
      return "\x03";
    }
    if (k === "d") return "\x04";
    if (k === "l") return "\x0c";
    if (k.length === 1 && k >= "a" && k <= "z") {
      return String.fromCharCode(k.charCodeAt(0) - 96);
    }
    return null;
  }

  switch (e.key) {
    case "Enter": return "\r";
    case "Backspace": return "\x7f";
    case "Tab": return "\t";
    case "Escape": return "\x1b";
    case "Delete": return "\x1b[3~";
    case "ArrowUp": return "\x1b[A";
    case "ArrowDown": return "\x1b[B";
    case "ArrowRight": return "\x1b[C";
    case "ArrowLeft": return "\x1b[D";
    case "Home": return "\x1b[H";
    case "End": return "\x1b[F";
    case "PageUp": return "\x1b[5~";
    case "PageDown": return "\x1b[6~";
    default:
      return e.key.length === 1 ? e.key : null;
  }
}

export function TerminalPanel({ sessionId, cwd }: TerminalPanelProps) {
  const [ptyId, setPtyId] = useState<string | null>(null);
  const [status, setStatus] = useState<"starting" | "running" | "exited" | "error">("starting");
  const [exitCode, setExitCode] = useState<number | undefined>();
  const [error, setError] = useState("");
  const [commandInput, setCommandInput] = useState("");
  const [restartNonce, setRestartNonce] = useState(0);
  const [renderTick, setRenderTick] = useState(0);
  const [focused, setFocused] = useState(false);

  const termRef = useRef<TermState>(createInitialTermState(28));
  const viewportRef = useRef<HTMLDivElement>(null);
  const activePtyRef = useRef<string | null>(null);
  const lastSeqRef = useRef(0);
  const sizeRef = useRef<{ cols: number; rows: number }>({ cols: 100, rows: 28 });
  const stickBottomRef = useRef(true);
  const inputBufRef = useRef("");
  const flushTimerRef = useRef<number | null>(null);
  const sendChainRef = useRef<Promise<void>>(Promise.resolve());

  const scheduleRender = useCallback(() => {
    setRenderTick((t) => t + 1);
  }, []);

  const appendOutput = useCallback((text: string, seq?: number) => {
    if (typeof seq === "number") {
      if (seq <= lastSeqRef.current) return;
      lastSeqRef.current = seq;
    }
    if (!text) return;
    feedTerminalData(termRef.current, text);
    scheduleRender();
  }, [scheduleRender]);

  const flushInput = useCallback(() => {
    flushTimerRef.current = null;
    const id = activePtyRef.current;
    const payload = inputBufRef.current;
    inputBufRef.current = "";
    if (!id || !payload) return;
    sendChainRef.current = sendChainRef.current.then(async () => {
      try {
        await fetch(`/api/pty/${encodeURIComponent(id)}/input`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: payload }),
        });
      } catch {
        // PTY may have exited; SSE stream reflects lifecycle state.
      }
    });
  }, []);

  const queueInput = useCallback((data: string) => {
    if (!activePtyRef.current || !data) return;
    inputBufRef.current += data;
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(flushInput, 12);
    }
  }, [flushInput]);

  // Auto-scroll terminal viewport when pinned near the bottom
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [renderTick]);

  // Measure terminal surface and sync PTY dimensions
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let resizeTimer: number | null = null;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const cols = Math.max(20, Math.min(400, Math.floor((rect.width - 20) / 7.2)));
      const rows = Math.max(5, Math.min(120, Math.floor((rect.height - 16) / 17.5)));
      if (cols === sizeRef.current.cols && rows === sizeRef.current.rows) return;
      sizeRef.current = { cols, rows };
      termRef.current.viewportRows = rows;
      const id = activePtyRef.current;
      if (!id) return;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        void fetch(`/api/pty/${encodeURIComponent(id)}/resize`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cols, rows }),
        }).catch(() => undefined);
      }, 120);
    };

    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => {
      observer.disconnect();
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    };
  }, [ptyId]);

  // Start PTY session & connect SSE stream
  useEffect(() => {
    let cancelled = false;
    let es: { close: () => void } | null = null;
    let startedId: string | null = null;

    termRef.current = createInitialTermState(sizeRef.current.rows);
    lastSeqRef.current = 0;
    activePtyRef.current = null;
    setPtyId(null);
    setStatus("starting");
    setExitCode(undefined);
    setError("");
    setRenderTick((t) => t + 1);

    async function boot() {
      try {
        const res = await fetch("/api/pty/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId,
            cwd: cwd || undefined,
            cols: sizeRef.current.cols,
            rows: sizeRef.current.rows,
          }),
        });
        const text = await res.text();
        let body: Record<string, unknown> | null = null;
        try { body = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { body = null; }
        if (!res.ok) {
          throw new Error(String(body?.error ?? body?.detail ?? `Failed to start terminal (${res.status})`));
        }
        const id = typeof body?.id === "string"
          ? body.id
          : typeof (body?.pty as { id?: unknown } | undefined)?.id === "string"
            ? (body?.pty as { id: string }).id
            : typeof (body?.info as { id?: unknown } | undefined)?.id === "string"
              ? (body?.info as { id: string }).id
              : "";
        if (!id) throw new Error("Terminal server did not return a PTY session id.");

        if (cancelled) {
          void fetch(`/api/pty/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => undefined);
          return;
        }

        startedId = id;
        activePtyRef.current = id;
        setPtyId(id);
        setStatus("running");

        const handlePayload = (raw: string) => {
          let parsed: unknown = null;
          try { parsed = JSON.parse(raw); } catch {
            appendOutput(raw);
            return;
          }
          if (!parsed || typeof parsed !== "object") return;
          const msg = parsed as {
            data?: unknown;
            seq?: unknown;
            exit?: unknown;
            exitCode?: unknown;
            code?: unknown;
            chunks?: Array<{ data?: unknown; seq?: unknown }>;
          };
          if (Array.isArray(msg.chunks)) {
            for (const c of msg.chunks) {
              if (typeof c.data === "string") {
                appendOutput(c.data, typeof c.seq === "number" ? c.seq : undefined);
              }
            }
          }
          if (typeof msg.data === "string") {
            appendOutput(msg.data, typeof msg.seq === "number" ? msg.seq : undefined);
          }
          const code = typeof msg.exit === "number"
            ? msg.exit
            : typeof msg.exitCode === "number"
              ? msg.exitCode
              : typeof msg.code === "number"
                ? msg.code
                : undefined;
          if (code !== undefined) {
            setStatus("exited");
            setExitCode(code);
            es?.close();
          }
        };

        const handleEvent = (event: MessageEvent) => handlePayload(event.data);
        es = openResilientEventSource(`/api/pty/${encodeURIComponent(id)}/stream`, {
          staleTimeoutMs: 0,
          trackHealth: false,
          cursorOf: () => (lastSeqRef.current > 0 ? String(lastSeqRef.current) : undefined),
          onMessage: handleEvent,
          events: {
            data: handleEvent,
            output: handleEvent,
            pty: handleEvent,
            snapshot: handleEvent,
            ready: handleEvent,
            exit: (event) => {
              try {
                const parsed = JSON.parse(event.data) as { exit?: unknown; exitCode?: unknown; code?: unknown };
                const code = typeof parsed.exit === "number"
                  ? parsed.exit
                  : typeof parsed.exitCode === "number"
                    ? parsed.exitCode
                    : typeof parsed.code === "number"
                      ? parsed.code
                      : 0;
                setExitCode(code);
              } catch {
                setExitCode(0);
              }
              setStatus("exited");
              es?.close();
            },
          },
        });
      } catch (reason) {
        if (cancelled) return;
        setStatus("error");
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    }

    void boot();

    return () => {
      cancelled = true;
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      inputBufRef.current = "";
      es?.close();
      const id = startedId ?? activePtyRef.current;
      activePtyRef.current = null;
      if (id) {
        void fetch(`/api/pty/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => undefined);
      }
    };
  }, [sessionId, cwd, restartNonce, appendOutput]);

  async function sendSignal(sig: "SIGINT" | "SIGTERM" = "SIGINT") {
    if (!ptyId) return;
    try {
      await fetch(`/api/pty/${encodeURIComponent(ptyId)}/signal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signal: sig }),
      });
    } catch {
      // ignore signal failure
    }
  }

  function clearBuffer() {
    termRef.current = createInitialTermState(sizeRef.current.rows);
    scheduleRender();
    viewportRef.current?.focus();
  }

  function handleTerminalKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (status !== "running") return;
    const seq = keyToPtyInput(e);
    if (!seq) return;
    e.preventDefault();
    if (seq === "\x0c") {
      clearBuffer();
    }
    queueInput(seq);
  }

  function handleTerminalPaste(e: ReactClipboardEvent<HTMLDivElement>) {
    if (status !== "running") return;
    const text = e.clipboardData.getData("text");
    if (!text) return;
    e.preventDefault();
    queueInput(text);
  }

  function submitCommandBar(e: React.FormEvent) {
    e.preventDefault();
    if (!ptyId || status !== "running") return;
    const cmd = commandInput;
    setCommandInput("");
    queueInput(`${cmd}\r`);
    viewportRef.current?.focus();
  }

  const renderedLines = useMemo(() => {
    void renderTick;
    return termRef.current.lines.map((cells) => coalesceLineRuns(cells));
  }, [renderTick]);

  return (
    <div className="terminal-panel">
      <div className="terminal-head">
        <div className="terminal-title">
          <Terminal size={13} />
          <span>{cwd ? baseName(cwd) : "Terminal"}</span>
          <span
            className={classNames(
              "terminal-status",
              status === "running" && "running",
              status === "exited" && "exited",
              status === "error" && "error",
            )}
          >
            {status === "starting"
              ? "starting…"
              : status === "running"
                ? "live"
                : status === "exited"
                  ? `exited (${exitCode ?? 0})`
                  : "offline"}
          </span>
        </div>
        <div className="terminal-actions">
          <button
            type="button"
            className="ghost-mini"
            title="Send Ctrl+C interrupt"
            disabled={!ptyId || status !== "running"}
            onClick={() => void sendSignal("SIGINT")}
          >
            <Square size={11} /> Kill (^C)
          </button>
          <button
            type="button"
            className="ghost-mini"
            title="Clear terminal scrollback"
            onClick={clearBuffer}
          >
            <Eraser size={11} /> Clear
          </button>
          <button
            type="button"
            className="ghost-mini"
            title="Restart terminal session"
            onClick={() => setRestartNonce((n) => n + 1)}
          >
            <RotateCw size={11} /> Restart
          </button>
        </div>
      </div>

      {error && (
        <div className="terminal-error" role="alert">
          <span>{error}</span>
          <button type="button" className="ghost-mini" onClick={() => setRestartNonce((n) => n + 1)}>Retry</button>
        </div>
      )}

      <div
        ref={viewportRef}
        className={classNames("terminal-viewport", focused && "focused")}
        tabIndex={0}
        role="application"
        aria-label="Interactive terminal"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onMouseUp={() => {
          const sel = window.getSelection()?.toString();
          if (!sel) viewportRef.current?.focus();
        }}
        onScroll={() => {
          const el = viewportRef.current;
          if (!el) return;
          stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
        }}
        onKeyDown={handleTerminalKeyDown}
        onPaste={handleTerminalPaste}
      >
        {renderedLines.map((runs, lineIdx) => (
          <div key={lineIdx} className="terminal-line">
            {runs.length === 0
              ? " "
              : runs.map((run, runIdx) => {
                const css = runCssStyle(run.style);
                return css ? <span key={runIdx} style={css}>{run.text}</span> : run.text;
              })}
          </div>
        ))}
        {status === "exited" && (
          <div className="terminal-exit-note">
            Process exited with code {exitCode ?? 0}. Click Restart to open a new shell.
          </div>
        )}
      </div>

      <form className="terminal-cmdbar" onSubmit={submitCommandBar}>
        <span className="terminal-prompt-glyph" aria-hidden="true">$</span>
        <input
          type="text"
          className="terminal-cmd-input"
          aria-label="Send command to terminal"
          placeholder={status === "running" ? "Command fallback (Enter to send)…" : "Terminal inactive"}
          disabled={status !== "running"}
          value={commandInput}
          onChange={(e) => setCommandInput(e.target.value)}
        />
        <button
          type="button"
          className="ghost-mini"
          title="Send Ctrl+D (EOF)"
          disabled={status !== "running"}
          onClick={() => queueInput("\x04")}
        >
          ^D
        </button>
        <button
          type="submit"
          className="ghost-mini"
          title="Send command"
          disabled={status !== "running"}
        >
          <CornerDownLeft size={11} /> Run
        </button>
      </form>
    </div>
  );
}
