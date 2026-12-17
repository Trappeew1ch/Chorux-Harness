import { toolFailure } from "@chorux/core";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { createSandboxAdapter, diagnoseSandboxDenial } from "@chorux/security";
import { z } from "zod";
import { existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, closeSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import type { ToolContext, ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* Persistent shell                                                    */
/* ------------------------------------------------------------------ */

const SHELL_ENV_KEYS = [
  "PATH", "HOME", "SHELL", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TERM_PROGRAM",
  "TZ", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "NPM_CONFIG_CACHE", "BUN_INSTALL", "HOMEBREW_PREFIX",
  "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "PYENV_ROOT", "NVM_DIR", "SSH_AUTH_SOCK", "DOCKER_HOST",
  "GH_TOKEN", "NO_PROXY", "no_proxy", "SUDO_ASKPASS", "GIT_TERMINAL_PROMPT", "PS1", "PS2", "CHORUX_SHELL", "CHORUX_BG",
];

const WINDOWS_SHELL_ENV_KEYS = ["USERPROFILE", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "APPDATA",
  "LOCALAPPDATA", "PATHEXT", "COMSPEC", "PROGRAMFILES", "PROGRAMW6432", "PROGRAMDATA"];

export function shellExecutable(env: Record<string, string | undefined>): string {
  if (env.SHELL) return env.SHELL;
  if (process.platform !== "win32") return "/bin/bash";
  const git = Bun.which("git.exe", { PATH: env.PATH });
  const fromGit = git && join(resolve(git, "..", ".."), "bin", "bash.exe");
  const fromProgramFiles = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
    .map((name) => env[name] && join(env[name]!, "Git", "bin", "bash.exe"));
  const bash = [fromGit, ...fromProgramFiles].find((path) => path && existsSync(path));
  if (!bash) throw new Error("Install Git for Windows to run Bash commands, then restart Chorux.");
  return bash;
}

function enrichedEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  if (process.platform === "win32") return env;
  const home = env.HOME || homedir();
  const extra = [
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".cargo", "bin"),
  ].filter((dir) => existsSync(dir));
  const current = (env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(":").filter(Boolean);
  const merged = [...new Set([...current, ...extra])].join(":");
  return { ...env, PATH: merged, HOME: home };
}

function prepareShellSpawn(
  argv: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  sandboxed: boolean,
  trustedPaths: readonly string[] = [],
  projectRoot = cwd,
) {
  const baseEnv = enrichedEnv(env);
  const windows = process.platform === "win32";
  const envKeys = windows ? [...SHELL_ENV_KEYS, ...WINDOWS_SHELL_ENV_KEYS] : SHELL_ENV_KEYS;
  if (!sandboxed || windows) {
    const shellEnv = Object.fromEntries(
      envKeys.filter((key) => baseEnv[key] !== undefined).map((key) => [key, baseEnv[key]!]),
    );
    return { executable: argv[0], args: argv.slice(1), env: shellEnv };
  }
  const home = homedir();
  const existing = (...paths: string[]) => paths.filter((path) => existsSync(path));
  const project = realpathSync(projectRoot);
  const tempDirs = existing(tmpdir(), join(projectRoot, ".chorux", "tmp"), join(home, ".cache"), join(home, ".npm"), join(home, ".bun"), join(home, "Library", "Caches"))
    .filter((path) => {
      const fromTemp = relative(realpathSync(path), project);
      return fromTemp === ".." || fromTemp.startsWith(`..${sep}`) || isAbsolute(fromTemp);
    });
  const validTrusted = [...new Set(trustedPaths)]
    .map((path) => resolve(projectRoot, path))
    .filter((path) => {
      try { return existsSync(path) && statSync(path).isDirectory(); } catch { return false; }
    });
  const preparation = createSandboxAdapter().prepare(argv, {
    projectRoot,
    tempDirs,
    readOnlyPaths: existing(home, "/opt/homebrew", "/usr/local"),
    trustedPaths: validTrusted,
    allowNetwork: true,
    env: baseEnv,
    envAllowList: SHELL_ENV_KEYS,
  });
  return preparation.supported
    ? { executable: preparation.executable, args: [...preparation.argv], env: preparation.env }
    : { executable: argv[0], args: argv.slice(1), env: baseEnv };
}

function killShellProcess(proc: ChildProcess | null, signal: NodeJS.Signals): void {
  if (!proc) return;
  if (process.platform === "win32") {
    try { proc.stdin?.end(); } catch { /* ignore closed stdin */ }
    if (proc.pid) {
      try { spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); return; } catch { /* fall back to direct child kill */ }
    }
  } else if (proc.pid) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch { /* fall back to direct child kill */ }
  }
  try { proc.kill(signal); } catch { /* process already exited */ }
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
  private trustedKey = "";
  private pending: { id: string; resolve: (r: ShellResult) => void; reject: (e: Error) => void } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly rootCwd: string;
  cwd: string;
  private disposed = false;

  constructor(cwd: string, private env: Record<string, string | undefined> = process.env) {
    this.rootCwd = cwd;
    this.cwd = cwd;
  }

  start(sandboxed = true, trustedPaths: readonly string[] = []): void {
    const nextTrustedKey = [...new Set(trustedPaths)].sort().join("\0");
    if (this.proc && !this.proc.killed) {
      if (this.sandboxed === sandboxed && this.trustedKey === nextTrustedKey) return;
      killShellProcess(this.proc, "SIGTERM");
      this.buffer = "";
    }
    const shell = shellExecutable(this.env);
    const shellEnv = {
      ...this.env,
      SUDO_ASKPASS: this.env.SUDO_ASKPASS || "/usr/bin/false",
      GIT_TERMINAL_PROMPT: this.env.GIT_TERMINAL_PROMPT ?? "0",
      PS1: "",
      PS2: "",
      CHORUX_SHELL: "1",
      TERM: "dumb",
    };
    const prepared = prepareShellSpawn([shell, "-s"], this.cwd, shellEnv, sandboxed, trustedPaths, this.rootCwd);
    const proc = spawn(prepared.executable, prepared.args, {
      cwd: this.cwd,
      env: prepared.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.sandboxed = sandboxed;
    this.trustedKey = nextTrustedKey;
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
    const meta = after.slice(0, nl).replace(/\r$/, "");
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

  run(command: string, timeoutMs = 120_000, sandboxed = true, trustedPaths: readonly string[] = []): Promise<ShellResult> {
    const task = this.queue.then(() => this.runNow(command, timeoutMs, sandboxed, trustedPaths));
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async runNow(
    command: string,
    timeoutMs: number,
    sandboxed: boolean,
    trustedPaths: readonly string[] = [],
  ): Promise<ShellResult> {
    if (this.disposed) throw new Error("Shell has been disposed");
    this.start(sandboxed, trustedPaths);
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
      killShellProcess(this.proc, "SIGKILL");
      this.proc = null;
    }, timeoutMs);

    // Keep the shell's command pipe private. Programs such as ffmpeg read stdin
    // even when their input comes from a file. Eval preserves cwd and shell state.
    const script = "'" + command.replaceAll("'", "'\\''") + "'";
    const workingDirectory = process.platform === "win32" ? '$(pwd -W)' : '$PWD';
    this.proc.stdin!.write(`eval ${script} </dev/null; printf '\\n__CHORUX_END_${id}__%s__%s\\n' "$?" "${workingDirectory}"\n`);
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
      killShellProcess(this.proc, "SIGKILL");
      this.proc = null;
      this.buffer = "";
      return;
    }
    if (this.proc) {
      killShellProcess(this.proc, "SIGKILL");
      this.proc = null;
      this.buffer = "";
    }
  }

  dispose(): void {
    this.disposed = true;
    killShellProcess(this.proc, "SIGTERM");
    this.proc = null;
  }
}

/* ------------------------------------------------------------------ */
/* Background processes                                                */
/* ------------------------------------------------------------------ */

export interface BgProcess {
  id: string;
  command: string;
  description?: string;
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
    private onChange?: () => void,
  ) {}

  start(
    command: string,
    cwd: string,
    env: Record<string, string | undefined> = process.env,
    sandboxed = true,
    description?: string,
    trustedPaths: readonly string[] = [],
  ): BgProcess {
    mkdirSync(join(this.tmpDir, "bg"), { recursive: true });
    const id = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const logPath = join(this.tmpDir, "bg", `${id}.log`);
    writeFileSync(logPath, `# ${new Date().toISOString()}  ${command}\n# cwd: ${cwd}\n\n`);
    const shell = shellExecutable(env);
    const shellEnv = {
      ...env,
      SUDO_ASKPASS: env.SUDO_ASKPASS || "/usr/bin/false",
      GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT ?? "0",
      CHORUX_BG: "1",
    };
    const prepared = prepareShellSpawn([shell, "-lc", command], cwd, shellEnv, sandboxed, trustedPaths);
    const proc = spawn(prepared.executable, prepared.args, {
      cwd,
      env: prepared.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const rec: BgProcess = { id, command, cwd, description, logPath, startedAt: Date.now(), status: "running", proc };
    let reported = false;
    const verifying = new Set<number>();
    const reportPort = (port: number) => {
      if (reported || rec.status !== "running") return;
      reported = true;
      rec.port = port;
      this.onPort?.(port, rec);
      this.onChange?.();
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
    const finish = () => {
      if (rec.status !== "running") return;
      rec.status = "exited";
      this.onStop?.(rec);
      this.onChange?.();
    };
    proc.on("exit", (code) => {
      rec.exitCode = code ?? undefined;
      writeFileSync(logPath, `\n# process exited with code ${code}\n`, { flag: "a" });
      const checkGroup = () => {
        if (rec.status !== "running") return;
        if (process.platform !== "win32" && proc.pid && processGroupAlive(proc.pid)) {
          setTimeout(checkGroup, 750).unref();
        } else finish();
      };
      checkGroup();
    });
    proc.on("error", (err) => {
      rec.exitCode = 1;
      writeFileSync(logPath, `\n# process failed to start: ${err.message}\n`, { flag: "a" });
      finish();
    });
    this.procs.set(id, rec);
    this.onChange?.();
    return rec;
  }

  get(id: string): BgProcess | undefined { return this.procs.get(id); }
  list(): BgProcess[] { return [...this.procs.values()]; }

  stop(id: string, signal: NodeJS.Signals = "SIGTERM"): boolean {
    const p = this.procs.get(id);
    const pid = p?.proc?.pid;
    if (!p || !pid || p.status !== "running") return false;
    if (process.platform !== "win32") {
      if (!processGroupAlive(pid)) return false;
      try { process.kill(-pid, signal); } catch { return false; }
    } else if (spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }).status !== 0) return false;
    p.status = "killed";
    this.onStop?.(p);
    this.onChange?.();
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

// Collision guard for common literal shell redirects, not a filesystem sandbox.
// Different sessions can share /tmp even when their project trees are isolated.
function sharedScratchTarget(command: string) {
  const redirects = /(?:^|[^>])>{1,2}\|?[ \t]*(?:"((?:\/private)?\/tmp\/[^"/\n]+)"|'((?:\/private)?\/tmp\/[^'/\n]+)'|((?:\/private)?\/tmp\/[\w.@+-]+))(?=$|[\s;&|<>)])/g;
  for (const match of command.matchAll(redirects)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target && existsSync(target)) return target;
  }
}

export const BashTool: ToolDefinition<typeof BashInput> = {
  name: "Bash",
  description: `Execute a shell command in a persistent shell session (cwd and environment persist across calls). Use a fresh mktemp -d directory for scratch scripts, never a shared fixed /tmp filename. Foreground stdin is closed unless the command supplies input explicitly. For dev servers and watchers, always set run_in_background: true; never use nohup, &, disown or output redirection to detach them. Output is never head/tail-truncated in the middle: large output spills to a log file. Never use it to read or edit files when Read/Edit/Grep can do the job.`,
  schema: BashInput,
  risk: "destructive-exec",
  concurrency: "serial",
  core: true,
  async execute(input, ctx) {
    if (ctx.signal.aborted) {
      return { content: "Cancelled.", isError: true, failure: toolFailure("cancelled"), metadata: { interrupted: true } };
    }
    const collision = sharedScratchTarget(input.command);
    if (collision) return {
      isError: true, failure: toolFailure("policy_blocked"),
      content: `Shared temporary file already exists: ${collision}. Nothing was run. Use a fresh directory from mktemp -d and keep all scratch files there.`,
    };
    const sandboxed = ctx.permissions.mode !== "yolo";
    const trustedPaths = [
      ...(ctx.permissions.trustedPaths ?? []),
      ...(ctx.trustedPaths ?? []),
    ];
    if (input.run_in_background) {
      const declaredPort = detectPort(input.command);
      const proc = ctx.background.start(input.command, ctx.shell.cwd, process.env, sandboxed, input.description, trustedPaths);
      return {
        content: `Background task started: ${proc.id}\nCommand: ${input.command}\nLog: ${proc.logPath}\nUse TaskOutput(task_id="${proc.id}") to read output${declaredPort ? `\nDeclared port: ${declaredPort}` : ""}.\nThis task stays alive after the turn; keep it running for Live Preview.`,
        metadata: { taskId: proc.id, logPath: proc.logPath, port: declaredPort ?? proc.port },
      };
    }
    // Scope pipefail to this check so commands later in the persistent shell keep their settings.
    const pipelineStatusUnavailable = "[Run the test as a standalone command to record its exit status with this shell.]";
    const command = ctx.preserveCheckPipelineFailure ? `(
if (set -o pipefail) 2>/dev/null; then
  set -o pipefail
else
  printf '%s\\n' '${pipelineStatusUnavailable}' >&2
fi
${input.command}
)` : input.command;
    const onAbort = () => { void ctx.shell.interrupt(); };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let res;
    try {
      res = await ctx.shell.run(command, input.timeout ?? 120_000, sandboxed, trustedPaths);
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }
    const detectedPort = detectPort(res.stdout) ?? detectPort(input.command);
    const port = detectedPort && await canConnect(detectedPort) ? String(detectedPort) : undefined;
    if (port) {
      const url = `http://localhost:${port}`;
      if (ctx.openPreview) ctx.openPreview(url, "url");
      else ctx.emit({ type: "preview.open", sessionId: ctx.sessionId, url, kind: "url" });
    }
    const denialHint = sandboxed && res.exitCode !== 0
      ? diagnoseSandboxDenial(res.stdout, res.exitCode)
      : undefined;
    return {
      content: `exit ${res.exitCode} · cwd ${res.cwd}\n${res.stdout || "(no output)"}${res.timedOut ? "\n[Timed out — shell was restarted]" : ""}${denialHint ? `\n\n${denialHint}` : ""}${port ? `\n[Detected dev server on port ${port}; Live Preview opened]` : ""}`,
      isError: res.exitCode !== 0 || Boolean(res.timedOut),
      failure: res.timedOut ? toolFailure("timeout") : res.interrupted ? toolFailure("cancelled") : undefined,
      metadata: {
        exitCode: res.exitCode,
        cwd: res.cwd,
        timedOut: res.timedOut,
        interrupted: res.interrupted,
        ...(ctx.preserveCheckPipelineFailure ? { checkPipelineExit: !res.stdout.includes(pipelineStatusUnavailable) } : {}),
        port: port ? Number(port) : undefined,
        ...(denialHint ? { sandboxDenied: true } : {}),
      },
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
