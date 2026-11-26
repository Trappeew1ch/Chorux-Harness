import { McpAuthenticationError, McpConnectionError, isJsonObject } from "../errors";
import { sseEvents } from "../sse";
import type { McpTransport, McpTransportHandlers } from "../transport";
import type { JsonRpcId, JsonRpcMessage, McpAuthorization } from "../types";

export interface StreamableHttpTransportOptions {
  url: string;
  headers?: Record<string, string>;
  oauth?: McpAuthorization;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Open a GET SSE stream for server-initiated messages after start(). */
  listen?: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** MCP Streamable HTTP transport (JSON and SSE responses, optional GET event stream). */
export class StreamableHttpTransport implements McpTransport {
  private readonly url: URL;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly listen: boolean;
  private handlers?: McpTransportHandlers;
  private protocolVersion?: string;
  private sessionId?: string;
  private eventController?: AbortController;
  private readonly lifecycle = new AbortController();
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private closed = false;
  private notifiedClose = false;

  constructor(private readonly options: StreamableHttpTransportOptions) {
    let url: URL;
    try { url = new URL(options.url); } catch { throw new Error("MCP HTTP URL is invalid"); }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("MCP HTTP URL must use http or https");
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol === "http:" && !loopback) throw new Error("MCP HTTP URLs must use HTTPS outside loopback");
    if (url.username || url.password) throw new Error("MCP HTTP URL must not contain credentials");
    this.url = url;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxResponseBytes = Math.max(1, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    this.listen = options.listen ?? false;
    this.validateHeaders(options.headers);
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  start(handlers: McpTransportHandlers): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.closed) return Promise.reject(new McpConnectionError("MCP HTTP transport is closed"));
    this.handlers = handlers;
    this.startPromise = Promise.resolve();
    if (this.listen) {
      this.eventController = new AbortController();
      void this.listenForEvents(this.eventController.signal).catch((error: unknown) => {
        if (!this.closed) this.fail(error instanceof Error ? error : new McpConnectionError("MCP event stream failed"));
      });
    }
    return this.startPromise;
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new McpConnectionError("MCP HTTP transport is closed");
    const requestSignal = this.requestSignal(signal);
    const headers = this.headers();
    headers.set("content-type", "application/json");
    const response = await this.fetchWithAuth({
      method: "POST",
      headers,
      body: JSON.stringify(message),
      redirect: "error",
      signal: requestSignal,
    });
    this.captureSession(response);

    if (response.status === 202 || response.status === 204) {
      void response.body?.cancel().catch(() => {});
      if ("method" in message && "id" in message) throw new McpConnectionError("MCP HTTP request returned no JSON-RPC response");
      return;
    }
    if (!response.ok) throw await this.httpError(response);

    const rawTargetId = "id" in message ? message.id : undefined;
    const targetId = typeof rawTargetId === "string" || typeof rawTargetId === "number" ? rawTargetId : undefined;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json")) {
      const text = await this.readBody(response, requestSignal);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new McpConnectionError("MCP HTTP response was not valid JSON"); }
      this.dispatch(parsed, targetId);
      return;
    }
    if (contentType.includes("text/event-stream")) {
      let matched = targetId === undefined;
      for await (const event of sseEvents(response, { signal: requestSignal, maxBytes: this.maxResponseBytes })) {
        if (event.data === "[DONE]") break;
        if (event.event && event.event !== "message") continue;
        let parsed: unknown;
        try { parsed = JSON.parse(event.data); } catch { throw new McpConnectionError("MCP HTTP event was not valid JSON"); }
        if (this.dispatch(parsed, targetId)) {
          matched = true;
          break;
        }
      }
      if (!matched) throw new McpConnectionError("MCP HTTP stream closed before a JSON-RPC response");
      return;
    }
    void response.body?.cancel().catch(() => {});
    throw new McpConnectionError(`Unsupported MCP HTTP content type: ${contentType || "missing"}`);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.lifecycle.abort(new McpConnectionError("MCP HTTP transport closed"));
    this.eventController?.abort(new McpConnectionError("MCP HTTP transport closed"));
    this.notifyClose();
    this.closePromise = Promise.resolve();
    return this.closePromise;
  }

  private async listenForEvents(signal: AbortSignal): Promise<void> {
    const headers = this.headers();
    headers.set("accept", "text/event-stream");
    const response = await this.fetchWithAuth({
      method: "GET",
      headers,
      redirect: "error",
      signal,
    });
    if (response.status === 405 || response.status === 204) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    if (!response.ok) throw await this.httpError(response);
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      void response.body?.cancel().catch(() => {});
      throw new McpConnectionError("MCP GET event stream did not return text/event-stream");
    }
    for await (const event of sseEvents(response, { signal, maxBytes: this.maxResponseBytes })) {
      if (event.data === "[DONE]") return;
      if (event.event && event.event !== "message") continue;
      let parsed: unknown;
      try { parsed = JSON.parse(event.data); } catch { throw new McpConnectionError("MCP HTTP event was not valid JSON"); }
      this.dispatch(parsed, undefined);
    }
  }

  private async fetchWithAuth(init: RequestInit, allowAuthorization = true): Promise<Response> {
    let token = await this.options.oauth?.getAccessToken(this.url.href, init.signal ?? undefined);
    let response: Response;
    try {
      response = await this.fetchFn(this.url.href, {
        ...init,
        headers: this.headers(init.headers, token),
      });
    } catch (error) {
      if (isAbort(init.signal, error)) throw error;
      throw new McpConnectionError("MCP HTTP request failed", { cause: error });
    }
    if (response.status !== 401 || !this.options.oauth || !allowAuthorization) {
      if (response.status === 401) {
        const challenge = response.headers.get("www-authenticate") ?? undefined;
        void response.body?.cancel().catch(() => {});
        throw new McpAuthenticationError("MCP HTTP endpoint requires authorization", 401, challenge);
      }
      return response;
    }

    void response.body?.cancel().catch(() => {});
    await this.options.oauth.invalidate(this.url.href, init.signal ?? undefined);
    const challenge = response.headers.get("www-authenticate") ?? undefined;
    token = await this.options.oauth.authorize(this.url.href, init.signal ?? undefined, resourceMetadataUrl(challenge));
    return this.fetchWithAuth({ ...init, headers: this.headers(init.headers, token) }, false);
  }

  private headers(base?: HeadersInit, token?: string): Headers {
    const headers = new Headers(base ?? this.options.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream");
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (this.protocolVersion) headers.set("mcp-protocol-version", this.protocolVersion);
    if (this.sessionId) headers.set("mcp-session-id", this.sessionId);
    return headers;
  }

  private captureSession(response: Response): void {
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
  }

  private dispatch(value: unknown, targetId: JsonRpcId | undefined): boolean {
    const items = Array.isArray(value) ? value : [value];
    let matched = false;
    for (const item of items) {
      if (!isJsonObject(item)) continue;
      this.handlers?.onMessage(item as unknown as JsonRpcMessage);
      if (targetId !== undefined && item.id === targetId && ("result" in item || "error" in item)) matched = true;
    }
    return matched;
  }

  private async readBody(response: Response, signal: AbortSignal): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    let finished = false;
    try {
      while (true) {
        if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          return text + decoder.decode();
        }
        bytes += value.byteLength;
        if (bytes > this.maxResponseBytes) throw new McpConnectionError(`MCP HTTP response exceeded ${this.maxResponseBytes} bytes`);
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      if (!finished) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async httpError(response: Response): Promise<McpConnectionError> {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) {
      return new McpAuthenticationError("MCP HTTP endpoint requires authorization", 401, response.headers.get("www-authenticate") ?? undefined);
    }
    if (response.status === 404) return new McpConnectionError("MCP HTTP endpoint or session was not found (HTTP 404)");
    return new McpConnectionError(`MCP HTTP request failed (HTTP ${response.status})`);
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return AbortSignal.any(signal ? [signal, timeout, this.lifecycle.signal] : [timeout, this.lifecycle.signal]);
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
    this.handlers?.onClose(error ?? new McpConnectionError("MCP HTTP transport closed"));
  }

  private validateHeaders(headers: Record<string, string> | undefined): void {
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) throw new Error("MCP HTTP headers must not contain CR or LF");
    }
  }
}

function isAbort(signal: AbortSignal | null | undefined, error: unknown): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

function resourceMetadataUrl(challenge: string | undefined): string | undefined {
  const match = challenge?.match(/\bresource_metadata\s*=\s*"([^"]+)"/i);
  return match?.[1];
}
