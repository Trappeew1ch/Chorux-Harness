import {
  McpError,
  McpConnectionError,
  McpTimeoutError,
  abortError,
  isJsonObject,
  rpcErrorObject,
} from "./errors";
import type { McpTransport, McpTransportHandlers } from "./transport";
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcSuccessResponse,
  McpRequestOptions,
} from "./types";

export interface JsonRpcClientOptions {
  timeoutMs?: number;
  onNotification?(method: string, params: unknown): void | Promise<void>;
  onServerRequest?(method: string, params: unknown, id: JsonRpcId): unknown | Promise<unknown>;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  controller: AbortController;
  onAbort(): void;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Correlates JSON-RPC requests, enforces deadlines, and propagates cancellation. */
export class JsonRpcClient {
  private readonly pending = new Map<JsonRpcId, Pending>();
  private readonly timeoutMs: number;
  private nextId = 0;
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private closed = false;
  private handlers?: McpTransportHandlers;

  constructor(
    private readonly transport: McpTransport,
    private readonly options: JsonRpcClientOptions = {},
  ) {
    this.timeoutMs = positiveTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    this.assertOpen();
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    await this.start();

    const id = this.nextId++;
    const timeoutMs = positiveTimeout(options.timeoutMs, this.timeoutMs);
    const controller = new AbortController();
    let cancellationSent = false;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(pending.timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const settle = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        cleanup();
        if (error) reject(error);
        else resolve(value as T);
      };
      const sendCancellation = (reason: string) => {
        if (cancellationSent || this.closed) return;
        cancellationSent = true;
        const notification: JsonRpcNotification = {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, reason },
        };
        void this.transport.send(notification).catch(() => {});
      };
      const onAbort = () => {
        const error = abortError(options.signal?.reason);
        controller.abort(error);
        settle(error);
        sendCancellation("cancelled");
      };
      const pending: Pending = {
        resolve: (value) => settle(undefined, value),
        reject: (error) => settle(error),
        timer: setTimeout(() => {
          const error = new McpTimeoutError(`MCP request "${method}" timed out after ${timeoutMs}ms`);
          controller.abort(error);
          settle(error);
          sendCancellation("timeout");
        }, timeoutMs),
        controller,
        onAbort,
      };

      this.pending.set(id, pending);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }

      const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
      void this.transport.send(request, controller.signal).catch((error: unknown) => {
        settle(error instanceof Error ? error : new McpConnectionError(String(error)));
      });
    });
  }

  async notify(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<void> {
    this.assertOpen();
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    await this.start();
    const timeoutMs = positiveTimeout(options.timeoutMs, this.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const notification: JsonRpcNotification = { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
    await this.transport.send(notification, signal);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const error = new McpConnectionError("MCP client closed");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.controller.abort(error);
      pending.reject(error);
    }
    this.pending.clear();
    this.closePromise = this.transport.close();
    await this.closePromise;
  }

  private async start(): Promise<void> {
    if (this.closed) throw new McpConnectionError("MCP client is closed");
    if (this.startPromise) return this.startPromise;
    this.handlers = {
      onMessage: (message) => this.receive(message),
      onClose: (error) => {
        if (this.closed) return;
        this.closed = true;
        const closeError = error instanceof Error ? error : new McpConnectionError("MCP transport closed");
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.controller.abort(closeError);
          pending.reject(closeError);
        }
        this.pending.clear();
      },
    };
    this.startPromise = this.transport.start(this.handlers).catch((error: unknown) => {
      this.startPromise = undefined;
      throw error instanceof Error ? error : new McpConnectionError(String(error));
    });
    await this.startPromise;
  }

  private receive(message: JsonRpcMessage | JsonRpcMessage[]): void {
    if (Array.isArray(message)) {
      for (const item of message) this.receive(item);
      return;
    }
    if (!isJsonObject(message) || message.jsonrpc !== "2.0") {
      this.sendError(null, -32600, "Invalid Request");
      return;
    }

    if (typeof message.method === "string") {
      if ("id" in message) {
        void this.respondToServerRequest(message as JsonRpcRequest);
      } else {
        if (message.method === "notifications/cancelled" && isJsonObject(message.params)) {
          const requestId = message.params.requestId;
          if (typeof requestId === "string" || typeof requestId === "number") {
            const pending = this.pending.get(requestId);
            if (pending) {
              const error = new Error("MCP request cancelled by server");
              error.name = "AbortError";
              clearTimeout(pending.timer);
              pending.controller.abort(error);
              pending.reject(error);
            }
          }
        }
        void Promise.resolve(this.options.onNotification?.(message.method, message.params)).catch(() => {});
      }
      return;
    }

    if (!("id" in message) || (typeof message.id !== "string" && typeof message.id !== "number")) {
      this.sendError(null, -32600, "Invalid Request");
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return; // A late response to an already-cancelled request.
    if ("error" in message) {
      if (!isJsonObject(message.error) || typeof message.error.code !== "number" || typeof message.error.message !== "string") {
        pending.reject(new McpError(-32600, "Invalid JSON-RPC error response"));
      } else {
        pending.reject(rpcErrorObject(message.error as { code: number; message: string; data?: unknown }));
      }
      return;
    }
    if (!("result" in message)) {
      pending.reject(new McpError(-32600, "Invalid JSON-RPC success response"));
      return;
    }
    pending.resolve(message.result);
  }

  private async respondToServerRequest(request: JsonRpcRequest): Promise<void> {
    try {
      const result = request.method === "ping"
        ? {}
        : this.options.onServerRequest
          ? await this.options.onServerRequest(request.method, request.params, request.id)
          : (() => { throw new McpError(-32601, `Unsupported server request: ${request.method}`); })();
      const response: JsonRpcSuccessResponse = { jsonrpc: "2.0", id: request.id, result: result ?? null };
      await this.transport.send(response);
    } catch (error) {
      const rpcError = error instanceof McpError
        ? error
        : new McpError(-32603, error instanceof Error ? error.message.slice(0, 2000) : "Internal error");
      void this.transport.send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: rpcError.code, message: rpcError.message, ...(rpcError.data === undefined ? {} : { data: rpcError.data }) },
      }).catch(() => {});
    }
  }

  private sendError(id: JsonRpcId | null, code: number, message: string): void {
    if (this.closed) return;
    void this.transport.send({ jsonrpc: "2.0", id, error: { code, message } }).catch(() => {});
  }

  private assertOpen(): void {
    if (this.closed) throw new McpConnectionError("MCP client is closed");
  }
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
