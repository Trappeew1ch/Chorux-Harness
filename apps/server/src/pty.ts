import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { PtySessionInfo } from "@chorux/core";

export interface PtyOutputChunk {
  seq: number;
  data: string;
  at: number;
}

interface ActivePty {
  info: PtySessionInfo;
  proc: ReturnType<typeof Bun.spawn>;
  decoder: TextDecoder;
  buffer: PtyOutputChunk[];
  nextSeq: number;
  listeners: Set<(chunk: PtyOutputChunk | { exit: number }) => void>;
}

const MAX_BUFFER_CHUNKS = 600;
const MAX_BUFFER_BYTES = 512_000;

export class PtyManager {
  private readonly ptys = new Map<string, ActivePty>();
  private counter = 0;

  start(opts: {
    sessionId?: string;
    cwd: string;
    command?: string;
    cols?: number;
    rows?: number;
    env?: Record<string, string | undefined>;
  }): PtySessionInfo {
    const id = `pty_${Date.now().toString(36)}_${++this.counter}`;
    const cwd = existsSync(resolve(opts.cwd)) ? resolve(opts.cwd) : process.cwd();
    const cols = Math.max(20, Math.min(400, opts.cols ?? 100));
    const rows = Math.max(5, Math.min(120, opts.rows ?? 28));
    const shell = process.env.SHELL || "/bin/zsh";
    const argv = opts.command?.trim()
      ? [shell, "-lc", opts.command]
      : [shell, "-il"];

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const entry: ActivePty = {
      info: {
        id,
        sessionId: opts.sessionId,
        cwd,
        command: opts.command?.trim() || shell,
        cols,
        rows,
        alive: true,
        createdAt: Date.now(),
      },
      proc: null as unknown as ReturnType<typeof Bun.spawn>,
      decoder,
      buffer: [],
      nextSeq: 1,
      listeners: new Set(),
    };

    const append = (text: string) => {
      if (!text) return;
      const chunk: PtyOutputChunk = { seq: entry.nextSeq++, data: text, at: Date.now() };
      entry.buffer.push(chunk);
      let total = entry.buffer.reduce((acc, item) => acc + item.data.length, 0);
      while ((entry.buffer.length > MAX_BUFFER_CHUNKS || total > MAX_BUFFER_BYTES) && entry.buffer.length > 1) {
        const dropped = entry.buffer.shift();
        if (dropped) total -= dropped.data.length;
      }
      for (const listener of entry.listeners) listener(chunk);
    };

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    if (opts.env) {
      for (const [k, v] of Object.entries(opts.env)) {
        if (v !== undefined) env[k] = v;
      }
    }
    env.TERM = env.TERM || "xterm-256color";
    env.COLORTERM = "truecolor";
    env.CHORUX_PTY = "1";

    const proc = Bun.spawn(argv, {
      cwd,
      env,
      terminal: {
        cols,
        rows,
        data(_terminal, data) {
          const text = typeof data === "string" ? data : decoder.decode(data, { stream: true });
          append(text);
        },
        exit() {
          const flush = decoder.decode();
          if (flush) append(flush);
        },
      },
    });
    entry.proc = proc;
    this.ptys.set(id, entry);

    void proc.exited.then((code) => {
      entry.info.alive = false;
      entry.info.exitCode = code;
      for (const listener of entry.listeners) listener({ exit: code });
    });

    return { ...entry.info };
  }

  get(id: string): PtySessionInfo | undefined {
    const entry = this.ptys.get(id);
    return entry ? { ...entry.info } : undefined;
  }

  list(sessionId?: string): PtySessionInfo[] {
    const all = [...this.ptys.values()].map((e) => ({ ...e.info }));
    return sessionId ? all.filter((p) => p.sessionId === sessionId) : all;
  }

  snapshot(id: string, afterSeq = 0): { info: PtySessionInfo; chunks: PtyOutputChunk[] } | undefined {
    const entry = this.ptys.get(id);
    if (!entry) return undefined;
    return {
      info: { ...entry.info },
      chunks: entry.buffer.filter((c) => c.seq > afterSeq),
    };
  }

  subscribe(id: string, fn: (chunk: PtyOutputChunk | { exit: number }) => void): (() => void) | undefined {
    const entry = this.ptys.get(id);
    if (!entry) return undefined;
    entry.listeners.add(fn);
    return () => {
      entry.listeners.delete(fn);
    };
  }

  write(id: string, data: string): boolean {
    const entry = this.ptys.get(id);
    if (!entry || !entry.info.alive || !entry.proc.terminal) return false;
    entry.proc.terminal.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const entry = this.ptys.get(id);
    if (!entry || !entry.info.alive || !entry.proc.terminal) return false;
    const c = Math.max(20, Math.min(400, Math.round(cols)));
    const r = Math.max(5, Math.min(120, Math.round(rows)));
    entry.info.cols = c;
    entry.info.rows = r;
    entry.proc.terminal.resize(c, r);
    return true;
  }

  signal(id: string, sig: "SIGINT" | "SIGTERM" | "SIGKILL" = "SIGINT"): boolean {
    const entry = this.ptys.get(id);
    if (!entry || !entry.info.alive) return false;
    if (sig === "SIGINT" && entry.proc.terminal) {
      // Send ETX (^C) cleanly to foreground pty process group first
      entry.proc.terminal.write("\x03");
      return true;
    }
    try {
      entry.proc.kill(sig);
      return true;
    } catch {
      return false;
    }
  }

  close(id: string): boolean {
    const entry = this.ptys.get(id);
    if (!entry) return false;
    entry.info.alive = false;
    for (const listener of entry.listeners) listener({ exit: entry.info.exitCode ?? 0 });
    entry.listeners.clear();
    try { entry.proc.terminal?.close(); } catch { /* ignore */ }
    try { entry.proc.kill("SIGTERM"); } catch { /* ignore */ }
    this.ptys.delete(id);
    return true;
  }

  disposeAll(): void {
    for (const id of [...this.ptys.keys()]) this.close(id);
  }
}
