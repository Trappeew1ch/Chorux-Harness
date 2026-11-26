import { McpConnectionError, isJsonObject } from "../errors";
import type { McpTransport, McpTransportHandlers } from "../transport";
import type { JsonRpcMessage } from "../types";

export interface StdioTransportOptions {
  /** Executable only. Arguments are passed separately; no shell is ever involved. */
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Ring-buffer limit for captured stderr. Defaults to 64 KiB. */
  stderrLimit?: number;
  onStderr?(chunk: string): void;
  /** Grace period before SIGKILL. Defaults to one second. */
  shutdownGraceMs?: number;
  maxMessageBytes?: number;
}

const DEFAULT_STDERR_LIMIT = 64 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

/** Newline-delimited JSON-RPC over a directly spawned process. */
export class StdioTransport implements McpTransport {
  private readonly command: string;
  private readonly args: string[];
  private readonly stderrLimit: number;
  private readonly shutdownGraceMs: number;
  private readonly maxMessageBytes: number;
  private proc?: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private handlers?: McpTransportHandlers;
  private stderr = "";
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private closed = false;
  private notifiedClose = false;

  constructor(private readonly options: StdioTransportOptions) {
    if (!options.command || options.command.includes("\0")) {
      throw new Error("MCP stdio command must be a non-empty executable without NUL bytes");
    }
    this.command = options.command;
    this.args = [...(options.args ?? [])];
    if (this.args.some((arg) => arg.includes("\0"))) throw new Error("MCP stdio arguments must not contain NUL bytes");
    this.stderrLimit = Math.max(0, options.stderrLimit ?? DEFAULT_STDERR_LIMIT);
    this.shutdownGraceMs = Math.max(0, options.shutdownGraceMs ?? 1000);
    this.maxMessageBytes = Math.max(1, options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES);
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  getStderr(): string {
    return this.stderr;
  }

  clearStderr(): void {
    this.stderr = "";
  }

  start(handlers: McpTransportHandlers): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.closed) return Promise.reject(new McpConnectionError("MCP stdio transport is closed"));
    this.handlers = handlers;
    this.startPromise = this.spawn();
    return this.startPromise;
  }

  private async spawn(): Promise<void> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...this.options.env })) {
      if (value !== undefined) env[key] = value;
    }
    try {
      this.proc = Bun.spawn([this.command, ...this.args], {
        cwd: this.options.cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      });
    } catch (error) {
      throw new McpConnectionError(`Failed to start MCP server "${this.command}"`, { cause: error });
    }

    const proc = this.proc;
    void this.readStdout(proc).catch((error: unknown) => {
      this.fail(error instanceof Error ? error : new McpConnectionError("MCP stdout reader failed"));
    });
    void this.readStderr(proc).catch(() => {});
    void proc.exited.then((code) => {
      if (!this.closed) this.fail(new McpConnectionError(`MCP server exited (code ${code})`));
    });
  }

  private async readStdout(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        if (Buffer.byteLength(buffer, "utf8") > this.maxMessageBytes) {
          throw new McpConnectionError(`MCP stdio message exceeded ${this.maxMessageBytes} bytes`);
        }
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            void this.send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }).catch(() => {});
            continue;
          }
          if (!isJsonObject(parsed) && !Array.isArray(parsed)) {
            void this.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }).catch(() => {});
            continue;
          }
          this.handlers?.onMessage(parsed as JsonRpcMessage | JsonRpcMessage[]);
        }
        if (done) return;
      }
    } finally {
      reader.releaseLock();
      if (!this.closed) this.fail(new McpConnectionError("MCP server closed stdout"));
    }
  }

  private async readStderr(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        const text = decoder.decode(value, { stream: !done });
        if (text) {
          if (this.stderrLimit > 0) {
            this.stderr = (this.stderr + text).slice(-this.stderrLimit);
          }
          try { this.options.onStderr?.(text); } catch { /* observer errors are non-fatal */ }
        }
        if (done) return;
      }
    } finally {
      reader.releaseLock();
    }
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    const proc = this.proc;
    if (this.closed || !proc || proc.exitCode !== null) throw new McpConnectionError("MCP stdio transport is not running");
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (error) {
      throw new McpConnectionError("MCP message is not JSON serializable", { cause: error });
    }
    if (Buffer.byteLength(payload, "utf8") > this.maxMessageBytes) {
      throw new McpConnectionError(`MCP stdio message exceeded ${this.maxMessageBytes} bytes`);
    }
    try {
      proc.stdin.write(`${payload}\n`);
      await proc.stdin.flush();
    } catch (error) {
      throw new McpConnectionError("Failed to write to MCP server", { cause: error });
    }
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.notifyClose();
    this.closePromise = this.terminate();
    return this.closePromise;
  }

  private async terminate(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    try { proc.stdin.end(); } catch { /* already closed */ }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      await proc.exited;
      return;
    }
    this.signalProcess(proc, "SIGTERM");
    if (await waitForExit(proc, this.shutdownGraceMs)) return;
    this.signalProcess(proc, "SIGKILL");
    await waitForExit(proc, Math.max(1000, this.shutdownGraceMs));
  }

  private signalProcess(proc: Bun.Subprocess<"pipe", "pipe", "pipe">, signal: NodeJS.Signals): void {
    if (process.platform !== "win32") {
      try { process.kill(-proc.pid, signal); return; } catch { /* fall back to direct child */ }
    }
    try { proc.kill(signal); } catch { /* process already exited */ }
  }

  private fail(error: Error): void {
    if (this.notifiedClose) return;
    this.closed = true;
    this.notifyClose(error);
    void this.close();
  }

  private notifyClose(error?: Error): void {
    if (this.notifiedClose) return;
    this.notifiedClose = true;
    this.handlers?.onClose(error ?? new McpConnectionError("MCP stdio transport closed"));
  }
}

async function waitForExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = proc.exited.then(() => true);
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([exited, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
