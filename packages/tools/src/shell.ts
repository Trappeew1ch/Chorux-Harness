import { toolFailure } from "@chorux/core";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { createSandboxAdapter } from "@chorux/security";
import { z } from "zod";
import { existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, closeSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import type { ToolContext, ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Persistent shell                                                    */
/* ------------------------------------------------------------------ */

const SHELL_ENV_KEYS = ["PATH", "HOME", "SHELL", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "TZ", "TMPDIR", "XDG_CACHE_HOME", "NPM_CONFIG_CACHE", "BUN_INSTALL", "HOMEBREW_PREFIX", "PS1", "PS2", "CHORUX_SHELL", "CHORUX_BG"];

function prepareShellSpawn(argv: string[], cwd: string, env: Record<string, string | undefined>, sandboxed: boolean) {
  if (!sandboxed) {
    const shellEnv = Object.fromEntries(SHELL_ENV_KEYS.map((key) => [key, env[key]]));
    return { executable: argv[0], args: argv.slice(1), env: shellEnv };
  }
  const home = homedir();
  const existing = (...paths: string[]) => paths.filter((path) => existsSync(path));
  const project = realpathSync(cwd);
  const tempDirs = existing(tmpdir(), join(cwd, ".chorux", "tmp"), join(home, ".cache"), join(home, ".npm"), join(home, ".bun"), join(home, "Library", "Caches"))
    .filter((path) => {
      const fromTemp = relative(realpathSync(path), project);
      return fromTemp === ".." || fromTemp.startsWith(`..${sep}`) || isAbsolute(fromTemp);
    });
  const preparation = createSandboxAdapter().prepare(argv, {
    projectRoot: cwd,
    tempDirs,
    readOnlyPaths: existing(home, "/opt/homebrew", "/usr/local"),
    allowNetwork: true,
    env,
    envAllowList: SHELL_ENV_KEYS,
  });
  return preparation.supported
    ? { executable: preparation.executable, args: [...preparation.argv], env: preparation.env }
    : { executable: argv[0], args: argv.slice(1), env };
}

export interface ShellResult {
  stdout: string;
  exitCode: number;
  cwd: string;
  timedOut?: boolean;
  interrupted?: boolean;
}

export class PersistentShell {
  private proc: ChildProcess | null = null;
  private buffer = "";
  private sandboxed = true;
  private pending: { id: string; resolve: (r: ShellResult) => void; reject: (e: Error) => void } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  cwd: string;
  private disposed = false;

  constructor(cwd: string, private env: Record<string, string | undefined> = process.env) {
    this.cwd = cwd;
  }

  start(sandboxed = true): void {
    if (this.proc && !this.proc.killed) {
      if (this.sandboxed === sandboxed) return;
      this.proc.kill();
      this.buffer = "";
    }
    const shell = this.env.SHELL || "/bin/bash";
    const shellEnv = { ...this.env, PS1: "", PS2: "", CHORUX_SHELL: "1", TERM: "dumb" };
    const prepared = prepareShellSpawn([shell, "-s"], this.cwd, shellEnv, sandboxed);
    const proc = spawn(prepared.executable, prepared.args, {
      cwd: this.cwd,
      env: prepared.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.sandboxed = sandboxed;
    const onData = (d: Buffer) => { if (this.proc === proc) this.onData(d.toString()); };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    const finish = (error?: Error) => {
      if (this.proc !== proc) return;
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        pending.resolve({ stdout: error?.message ?? this.buffer, exitCode: error ? 1 : 137, cwd: this.cwd, interrupted: true });
      }
      this.buffer = "";
      this.proc = null;
    };
    proc.once("exit", () => finish());
    proc.once("error", (error) => finish(error));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (!this.pending) return;
    const prefix = `__CHORUX_END_${this.pending.id}__`;
    const idx = this.buffer.indexOf(prefix);
    if (idx === -1) return;
    const after = this.buffer.slice(idx + prefix.length);
    const nl = after.indexOf("\n");
    if (nl === -1) return;
    const meta = after.slice(0, nl);
    const m = meta.match(/^(-?\d+)__(.*)$/);
    const exitCode = m ? Number(m[1]) : 125;
    const cwd = m ? m[2] : this.cwd;
    const stdout = this.buffer.slice(0, idx).replace(/\n$/, "");
    this.buffer = after.slice(nl + 1);
    this.cwd = cwd || this.cwd;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const p = this.pending;
    this.pending = null;
    p.resolve({ stdout, exitCode, cwd: this.cwd, interrupted: !m });
  }

  run(command: string, timeoutMs = 120_000, sandboxed = true): Promise<ShellResult> {
    const task = this.queue.then(() => this.runNow(command, timeoutMs, sandboxed));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async runNow(command: string, timeoutMs: number, sandboxed: boolean): Promise<ShellResult> {
    if (this.disposed) throw new Error("Shell has been disposed");
    this.start(sandboxed);
    if (!this.proc) throw new Error("Failed to start shell");
    if (this.pending) await this.waitIdle();
    const id = Math.random().toString(36).slice(2, 10);
    const result = new Promise<ShellResult>((res, rej) => {
      this.pending = { id, resolve: res, reject: rej };
    });
    this.timer = setTimeout(() => {
      const p = this.pending;
      this.pending = null;
      this.timer = null;
      if (p) p.resolve({ stdout: this.buffer + `\n[Command timed out after ${timeoutMs}ms; shell restarted]`, exitCode: 124, cwd: this.cwd, timedOut: true });
      this.buffer = "";
      try { this.proc?.kill("SIGKILL"); } catch { /* noop */ }
      this.proc = null;
    }, timeoutMs);

    // The marker is printed on its own line after the command finishes.
    this.proc.stdin!.write(`${command}\nprintf '\\n__CHORUX_END_${id}__%s__%s\\n' "$?" "$PWD"\n`);
    return result;
  }

  private async waitIdle(): Promise<void> {
    for (let i = 0; i < 100 && this.pending; i++) await new Promise((r) => setTimeout(r, 20));
  }

  async interrupt(): Promise<void> {
    if (!this.proc) return;
    try { this.proc.stdin?.write("\x03"); } catch { /* noop */ }
    await new Promise((r) => setTimeout(r, 150));
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      pending.resolve({ stdout: this.buffer, exitCode: 130, cwd: this.cwd, interrupted: true });
      try { this.proc?.kill("SIGKILL"); } catch { /* noop */ }
      this.proc = null;
      this.buffer = "";
    }
  }

  dispose(): void {
    this.disposed = true;
    try { this.proc?.kill(); } catch { /* noop */ }
    this.proc = null;
  }
}

/* ------------------------------------------------------------------ */
/* Background processes                                                */
/* ------------------------------------------------------------------ */

export interface BgProcess {
  id: string;
  command: string;
  cwd: string;
  logPath: string;
  startedAt: number;
  status: "running" | "exited" | "killed";
  exitCode?: number;
  proc?: ChildProcess;
  port?: number;
}

export function detectPort(text: string): number | undefined {
  const patterns = [
    /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|::):(\d{2,5})/i,
    /(?:--port[ =]|PORT=)(\d{2,5})/i,
    /(?:http\.server|serve|vite|next dev)\s+(?:-p\s+|--port\s+)?(\d{2,5})/i,
    /\bport[ =:](\d{2,5})\b/i,
    /\blistening on\b[^\n]*?:(\d{2,5})/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) {
      const port = Number(m[1]);
      if (port >= 80 && port <= 65535) return port;
    }
  }
  return undefined;
}

export function canConnect(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

function processGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

export class BackgroundProcesses {
  private procs = new Map<string, BgProcess>();
  constructor(
    private tmpDir: string,
    private onPort?: (port: number, proc: BgProcess) => void,
    private onOutput?: (proc: BgProcess, chunk: string) => void,
    private onStop?: (proc: BgProcess) => void,
  ) {}

  start(command: string, cwd: string, env: Record<string, string | undefined> = process.env, sandboxed = true): BgProcess {
    mkdirSync(join(this.tmpDir, "bg"), { recursive: true });
    const id = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const logPath = join(this.tmpDir, "bg", `${id}.log`);
    writeFileSync(logPath, `# ${new Date().toISOString()}  ${command}\n# cwd: ${cwd}\n\n`);
    const shell = env.SHELL || "/bin/bash";
    const shellEnv = { ...env, CHORUX_BG: "1" };
    const prepared = prepareShellSpawn([shell, "-lc", command], cwd, shellEnv, sandboxed);
    const proc = spawn(prepared.executable, prepared.args, {
      cwd,
      env: prepared.env,
      detached: true,
    });
    const rec: BgProcess = { id, command, cwd, logPath, startedAt: Date.now(), status: "running", proc };
    let reported = false;
    const verifying = new Set<number>();
    const reportPort = (port: number) => {
      if (reported || rec.status !== "running") return;
      reported = true;
      rec.port = port;
      this.onPort?.(port, rec);
    };
    const verifyPort = (port: number) => {
      if (reported || verifying.has(port)) return;
      verifying.add(port);
      void (async () => {
        for (let attempt = 0; attempt < 20 && !reported && rec.status === "running"; attempt++) {
          if (await canConnect(port)) reportPort(port);
          else await new Promise((resolve) => setTimeout(resolve, 100));
        }
        verifying.delete(port);
      })();
    };
    const declared = /(?:--port[ =]|PORT=)(\d{2,5})/i.exec(command)?.[1]
      ?? /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/.exec(command)?.[1]
      ?? /(?:http\.server|serve|vite|next dev)\s+(?:-p\s+|--port\s+)?(\d{2,5})/i.exec(command)?.[1];
    if (declared) verifyPort(Number(declared));
    const append = (chunk: Buffer) => {
      const text = chunk.toString();
      writeFileSync(logPath, text, { flag: "a" });
      this.onOutput?.(rec, text);
      const port = detectPort(text);
      if (port && !rec.port) verifyPort(port);
    };
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    proc.on("exit", (code) => {
      const groupAlive = process.platform !== "win32" && proc.pid ? processGroupAlive(proc.pid) : false;
      if (rec.status !== "killed") rec.status = groupAlive ? "running" : "exited";
      rec.exitCode = code ?? undefined;
      writeFileSync(logPath, `\n# process exited with code ${code}\n`, { flag: "a" });
      if (rec.status === "exited") this.onStop?.(rec);
    });
    proc.on("error", (err) => {
      rec.status = "exited";
      rec.exitCode = 1;
      writeFileSync(logPath, `\n# process failed to start: ${err.message}\n`, { flag: "a" });
      this.onStop?.(rec);
    });
    this.procs.set(id, rec);
    return rec;
  }

  get(id: string): BgProcess | undefined { return this.procs.get(id); }
  list(): BgProcess[] { return [...this.procs.values()]; }

  stop(id: string, signal: NodeJS.Signals = "SIGTERM"): boolean {
    const p = this.procs.get(id);
    const pid = p?.proc?.pid;
    if (!p || !pid || p.status === "killed") return false;
    if (process.platform !== "win32") {
      if (!processGroupAlive(pid)) return false;
      try { process.kill(-pid, signal); p.status = "killed"; this.onStop?.(p); return true; } catch { return false; }
    }
    if (p.status !== "running") return false;
    const killed = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }).status === 0;
    if (!killed) return false;
    p.status = "killed";
    this.onStop?.(p);
    return true;
  }

  read(id: string, opts: { offset?: number; limit?: number; tail?: number } = {}): string {
    const p = this.procs.get(id);
    if (!p) return `No background process with id ${id}. Active: ${this.list().map((x) => x.id).join(", ") || "none"}`;
    if (!existsSync(p.logPath)) return "Log file not found.";
    const size = statSync(p.logPath).size;
    const max = 2_000_000;
    if (opts.tail) {
      const start = Math.max(0, size - 100_000);
      const fd = openSync(p.logPath, "r");
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      closeSync(fd);
      return buf.toString("utf8").split("\n").slice(-opts.tail).join("\n");
    }
    if (opts.offset) {
      const fd = openSync(p.logPath, "r");
      const len = Math.min(opts.limit ?? 50_000, Math.max(0, Math.min(size, max) - opts.offset));
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, opts.offset);
      closeSync(fd);
      return buf.toString("utf8");
    }
    return readFileSync(p.logPath, "utf8").slice(-(opts.limit ?? 50_000));
  }

  disposeAll(): void {
    for (const p of this.procs.values()) this.stop(p.id, "SIGKILL");
  }
}

/* ------------------------------------------------------------------ */
/* Bash                                                                */
/* ------------------------------------------------------------------ */

const BashInput = z.object({
  command: z.string().describe("Shell command to execute"),
  description: z.string().optional().describe("Short human-readable purpose of the command"),
  timeout: z.number().int().min(1_000).max(600_000).optional().describe("Timeout ms (default 120000)"),
  run_in_background: z.boolean().optional().describe("Required for dev servers and watchers. Starts a tracked detached process; never use nohup, & or disown instead"),
});

export const BashTool: ToolDefinition<typeof BashInput> = {
  name: "Bash",
  description: `Execute a shell command in a persistent shell session (cwd and environment persist across calls). Supports timeout and run_in_background for dev servers. For dev servers and watchers, always set run_in_background: true; never use nohup, &, disown or output redirection to detach them. Output is never head/tail-truncated in the middle: large output spills to a log file. Never use it to read or edit files when Read/Edit/Grep can do the job.`,
  schema: BashInput,
  risk: "destructive-exec",
  concurrency: "serial",
  core: true,
  async execute(input, ctx) {
    const sandboxed = ctx.permissions.mode !== "yolo";
    if (input.run_in_background) {
      const declaredPort = detectPort(input.command);
      const proc = ctx.background.start(input.command, ctx.shell.cwd, process.env, sandboxed);
      return {
        content: `Background task started: ${proc.id}\nCommand: ${input.command}\nLog: ${proc.logPath}\nUse TaskOutput(task_id="${proc.id}") to read output${declaredPort ? `\nDeclared port: ${declaredPort}` : ""}.\nThis task stays alive after the turn; keep it running for Live Preview.`,
        metadata: { taskId: proc.id, logPath: proc.logPath, port: declaredPort ?? proc.port },
      };
    }
    const res = await ctx.shell.run(input.command, input.timeout ?? 120_000, sandboxed);
    const detectedPort = detectPort(res.stdout) ?? detectPort(input.command);
    const port = detectedPort && await canConnect(detectedPort) ? String(detectedPort) : undefined;
    if (port) {
      const url = `http://localhost:${port}`;
      if (ctx.openPreview) ctx.openPreview(url, "url");
      else ctx.emit({ type: "preview.open", sessionId: ctx.sessionId, url, kind: "url" });
    }
    return {
      content: `exit ${res.exitCode} · cwd ${res.cwd}\n${res.stdout || "(no output)"}${res.timedOut ? "\n[Timed out — shell was restarted]" : ""}${port ? `\n[Detected dev server on port ${port}; Live Preview opened]` : ""}`,
      isError: res.exitCode !== 0 || Boolean(res.timedOut),
      failure: res.timedOut ? toolFailure("timeout") : res.interrupted ? toolFailure("cancelled") : undefined,
      metadata: { exitCode: res.exitCode, cwd: res.cwd, timedOut: res.timedOut, interrupted: res.interrupted, port: port ? Number(port) : undefined },
    };
  },
};

/* ------------------------------------------------------------------ */
/* TaskOutput                                                          */
/* ------------------------------------------------------------------ */

const TaskOutputInput = z.object({
  task_id: z.string(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(200_000).optional(),
  tail: z.number().int().min(1).max(5000).optional().describe("Return only the last N lines"),
});

export const TaskOutputTool: ToolDefinition<typeof TaskOutputInput> = {
  name: "TaskOutput",
  description: `Read streaming stdout/stderr from a background Bash task by id, optionally tailing the last N lines.`,
  schema: TaskOutputInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const p = ctx.background.get(input.task_id);
    if (!p) {
      const active = ctx.background.list().map((x) => `${x.id} (${x.status})`).join(", ");
      return { content: `No background task ${input.task_id}. Active: ${active || "none"}`, isError: true };
    }
    const text = ctx.background.read(input.task_id, { offset: input.offset, limit: input.limit, tail: input.tail });
    return {
      content: `Task ${p.id} · ${p.status}${p.exitCode !== undefined ? ` (code ${p.exitCode})` : ""}${p.port ? ` · port ${p.port}` : ""}\n\n${text || "(no output yet)"}`,
      metadata: { status: p.status, port: p.port, exitCode: p.exitCode },
    };
  },
};
