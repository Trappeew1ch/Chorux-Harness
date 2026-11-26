import type { McpTransport, McpTransportHandlers } from "../../src/transport";
import type { JsonRpcId, JsonRpcMessage } from "../../src/types";

type Waiter = (message: JsonRpcMessage) => void;

/** In-memory transport; tests decide exactly when every wire message arrives. */
export class FakeTransport implements McpTransport {
  readonly sent: JsonRpcMessage[] = [];
  private handlers?: McpTransportHandlers;
  private waiters: Waiter[] = [];
  private closed = false;

  async start(handlers: McpTransportHandlers): Promise<void> {
    this.handlers = handlers;
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new Error("fake transport closed");
    this.sent.push(message);
    for (const waiter of [...this.waiters]) waiter(message);
  }

  push(message: JsonRpcMessage | JsonRpcMessage[]): void {
    if (this.closed) throw new Error("fake transport closed");
    if (Array.isArray(message)) {
      for (const item of message) this.handlers?.onMessage(item);
    } else {
      this.handlers?.onMessage(message);
    }
  }

  nextMessage(predicate: (message: JsonRpcMessage) => boolean): Promise<JsonRpcMessage> {
    const existing = this.sent.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const waiter: Waiter = (message) => {
        if (!predicate(message)) return;
        this.waiters = this.waiters.filter((item) => item !== waiter);
        resolve(message);
      };
      this.waiters.push(waiter);
    });
  }

  nextRequest(method: string): Promise<Extract<JsonRpcMessage, { method: string; id: JsonRpcId }>> {
    return this.nextMessage((message) => "method" in message && message.method === method && "id" in message) as Promise<
      Extract<JsonRpcMessage, { method: string; id: JsonRpcId }>
    >;
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.push({ jsonrpc: "2.0", id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.push({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  requests(method?: string): Array<Extract<JsonRpcMessage, { method: string; id: JsonRpcId }>> {
    return this.sent.filter((message): message is Extract<JsonRpcMessage, { method: string; id: JsonRpcId }> =>
      "method" in message && "id" in message && (!method || message.method === method));
  }

  notifications(method?: string): Array<Extract<JsonRpcMessage, { method: string }>> {
    return this.sent.filter((message): message is Extract<JsonRpcMessage, { method: string }> =>
      "method" in message && !("id" in message) && (!method || message.method === method));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.handlers?.onClose(new Error("fake transport closed"));
  }
}

export function initializeResult(protocolVersion = "2025-06-18") {
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "fake", version: "1.0.0" },
  };
}

export async function completeInitialize(transport: FakeTransport, client: { initialize(): Promise<unknown> }): Promise<void> {
  const initializing = client.initialize();
  const request = await transport.nextRequest("initialize");
  transport.respond(request.id, initializeResult());
  await initializing;
}
