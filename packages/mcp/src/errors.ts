import type { JsonRpcErrorObject } from "./types";

export class McpError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "McpError";
  }
}

export class McpConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpConnectionError";
  }
}

export class McpTimeoutError extends McpError {
  constructor(message = "MCP request timed out") {
    super(-32001, message);
    this.name = "McpTimeoutError";
  }
}

export class McpAuthenticationError extends McpConnectionError {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly wwwAuthenticate?: string,
  ) {
    super(message);
    this.name = "McpAuthenticationError";
  }
}

export class OAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OAuthError";
  }
}

export function rpcErrorObject(error: JsonRpcErrorObject): McpError {
  return new McpError(error.code, String(error.message).slice(0, 2000), error.data);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" ? reason : "MCP operation aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
