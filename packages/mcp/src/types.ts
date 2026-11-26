/** JSON-RPC 2.0 and Model Context Protocol wire types. */
export type JsonRpcId = string | number;
export type JsonObject = Record<string, unknown>;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export interface McpImplementation {
  name: string;
  version: string;
  title?: string;
}

export interface McpClientCapabilities {
  experimental?: Record<string, unknown>;
  roots?: { listChanged?: boolean };
  sampling?: Record<string, unknown>;
  elicitation?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpServerCapabilities {
  experimental?: Record<string, unknown>;
  logging?: Record<string, unknown>;
  prompts?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  tools?: { listChanged?: boolean };
  completions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpInitializeParams {
  protocolVersion: string;
  capabilities: McpClientCapabilities;
  clientInfo: McpImplementation;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: McpServerCapabilities;
  serverInfo: McpImplementation;
  instructions?: string;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations?: McpToolAnnotations;
  _meta?: JsonObject;
}

export interface McpListToolsParams {
  cursor?: string;
  _meta?: JsonObject;
}

export interface McpListToolsResult {
  tools: McpTool[];
  nextCursor?: string;
  _meta?: JsonObject;
}

export interface McpCallToolParams {
  name: string;
  arguments?: JsonObject;
  _meta?: JsonObject;
}

export interface McpTextContent {
  type: "text";
  text: string;
  _meta?: JsonObject;
}

export interface McpImageContent {
  type: "image";
  data: string;
  mimeType: string;
  _meta?: JsonObject;
}

export interface McpAudioContent {
  type: "audio";
  data: string;
  mimeType: string;
  _meta?: JsonObject;
}

export interface McpResourceLink {
  type: "resource_link";
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  _meta?: JsonObject;
}

export interface McpEmbeddedResource {
  type: "resource";
  resource: {
    uri: string;
    name?: string;
    title?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: JsonObject;
  };
  _meta?: JsonObject;
}

export type McpContentBlock =
  | McpTextContent
  | McpImageContent
  | McpAudioContent
  | McpResourceLink
  | McpEmbeddedResource
  | { type: string; [key: string]: unknown };

export interface McpCallToolResult {
  content: McpContentBlock[];
  structuredContent?: JsonObject;
  isError?: boolean;
  _meta?: JsonObject;
}

export interface McpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Additional HTTP headers. Stdio transports ignore these. */
  headers?: Record<string, string>;
}

/** Implemented by OAuthManager; HTTP transports use it without knowing OAuth internals. */
export interface McpAuthorization {
  /** Returns a valid stored/refreshed token, or undefined. Never opens a browser. */
  getAccessToken(resource: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Runs the interactive authorization-code + PKCE flow. */
  authorize(resource: string, signal?: AbortSignal, resourceMetadataUrl?: string): Promise<string>;
  /** Drops tokens while retaining a dynamic client registration when possible. */
  invalidate(resource: string, signal?: AbortSignal): Promise<void>;
}
