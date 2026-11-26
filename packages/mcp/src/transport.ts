import type { JsonRpcMessage, JsonRpcId } from "./types";

export interface McpTransportHandlers {
  onMessage(message: JsonRpcMessage | JsonRpcMessage[]): void;
  onClose(error?: Error): void;
  onStderr?(chunk: string): void;
}

/** A message transport. start() is idempotent; close() must release all resources. */
export interface McpTransport {
  start(handlers: McpTransportHandlers): Promise<void>;
  send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void>;
  setProtocolVersion?(version: string): void;
  close(): Promise<void>;
}

export interface PendingRequest {
  id: JsonRpcId;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  abort: AbortController;
}
