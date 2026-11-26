import { McpError, isJsonObject } from "./errors";
import { JsonRpcClient, type JsonRpcClientOptions } from "./json-rpc";
import { normalizeInputSchema } from "./schema";
import { StdioTransport, type StdioTransportOptions } from "./transports/stdio";
import { StreamableHttpTransport, type StreamableHttpTransportOptions } from "./transports/http";
import type { McpTransport } from "./transport";
import type {
  JsonObject,
  McpCallToolParams,
  McpCallToolResult,
  McpClientCapabilities,
  McpImplementation,
  McpInitializeResult,
  McpListToolsParams,
  McpListToolsResult,
  McpRequestOptions,
  McpServerCapabilities,
  McpTool,
} from "./types";

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"] as const;

export interface McpClientOptions extends JsonRpcClientOptions {
  clientInfo?: McpImplementation;
  capabilities?: McpClientCapabilities;
  initializeTimeoutMs?: number;
}

export type McpServerConfig =
  | ({ name?: string; transport: "stdio" } & StdioTransportOptions)
  | ({ name?: string; transport: "http" } & StreamableHttpTransportOptions);

/** High-level MCP session with an automatic initialize/initialized handshake. */
export class McpClient {
  private readonly rpc: JsonRpcClient;
  private initializePromise?: Promise<McpInitializeResult>;
  private closePromise?: Promise<void>;
  private initialized = false;
  private serverInfo?: McpImplementation;
  private serverCapabilities: McpServerCapabilities = {};
  private negotiatedProtocolVersion?: string;
  private instructions?: string;

  constructor(
    private readonly transport: McpTransport,
    private readonly options: McpClientOptions = {},
  ) {
    this.rpc = new JsonRpcClient(transport, {
      timeoutMs: options.timeoutMs,
      onNotification: options.onNotification,
      onServerRequest: options.onServerRequest,
    });
  }

  get protocolVersion(): string | undefined {
    return this.negotiatedProtocolVersion;
  }

  get info(): McpImplementation | undefined {
    return this.serverInfo;
  }

  get capabilities(): McpServerCapabilities {
    return this.serverCapabilities;
  }

  get serverInstructions(): string | undefined {
    return this.instructions;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  async initialize(): Promise<McpInitializeResult> {
    if (this.initialized && this.serverInfo) return this.initializeResult();
    if (this.initializePromise) return this.initializePromise;
    this.initializePromise = this.performInitialize().catch(async (error: unknown) => {
      this.initializePromise = undefined;
      await this.close().catch(() => {});
      throw error;
    });
    return this.initializePromise;
  }

  private async performInitialize(): Promise<McpInitializeResult> {
    const result = await this.rpc.request<unknown>("initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: this.options.capabilities ?? {},
      clientInfo: this.options.clientInfo ?? { name: "chorux", version: "0.1.0" },
    }, { timeoutMs: this.options.initializeTimeoutMs });
    if (!isJsonObject(result)
      || typeof result.protocolVersion !== "string"
      || !isJsonObject(result.capabilities)
      || !isJsonObject(result.serverInfo)
      || typeof result.serverInfo.name !== "string"
      || typeof result.serverInfo.version !== "string") {
      throw new McpError(-32603, "MCP server returned an invalid initialize result");
    }
    if (!(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(result.protocolVersion)) {
      await this.close();
      throw new McpError(-32602, `Unsupported MCP protocol version: ${result.protocolVersion}`);
    }

    this.negotiatedProtocolVersion = result.protocolVersion;
    this.transport.setProtocolVersion?.(result.protocolVersion);
    this.serverCapabilities = result.capabilities as McpServerCapabilities;
    this.serverInfo = {
      name: result.serverInfo.name,
      version: result.serverInfo.version,
      ...(typeof result.serverInfo.title === "string" ? { title: result.serverInfo.title } : {}),
    };
    if (typeof result.instructions === "string") this.instructions = result.instructions;

    await this.rpc.notify("notifications/initialized", undefined, { timeoutMs: this.options.initializeTimeoutMs });
    this.initialized = true;
    return this.initializeResult();
  }

  async listTools(params: McpListToolsParams = {}, options: McpRequestOptions = {}): Promise<McpListToolsResult> {
    await this.ensureInitialized();
    this.requireToolsCapability();
    const result = await this.rpc.request<unknown>("tools/list", params, options);
    if (!isJsonObject(result) || !Array.isArray(result.tools)) throw new McpError(-32603, "MCP server returned an invalid tools/list result");
    return {
      tools: result.tools.map(validateTool),
      ...(typeof result.nextCursor === "string" ? { nextCursor: result.nextCursor } : {}),
      ...(isJsonObject(result._meta) ? { _meta: result._meta } : {}),
    };
  }

  async listAllTools(options: McpRequestOptions = {}): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let pages = 0;
    let cursor: string | undefined;
    do {
      if (++pages > 1000) throw new McpError(-32603, "MCP tools/list exceeded the pagination limit");
      const page = await this.listTools(cursor ? { cursor } : {}, options);
      tools.push(...page.tools);
      if (!page.nextCursor) break;
      if (seenCursors.has(page.nextCursor)) throw new McpError(-32603, "MCP tools/list returned a repeated cursor");
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    } while (tools.length < 10_000);
    return tools;
  }

  async callTool(name: string, args: JsonObject = {}, options: McpRequestOptions = {}): Promise<McpCallToolResult> {
    await this.ensureInitialized();
    this.requireToolsCapability();
    if (!name) throw new TypeError("MCP tool name must not be empty");
    if (!isJsonObject(args)) throw new TypeError("MCP tool arguments must be an object");
    const params: McpCallToolParams = { name, arguments: args };
    const result = await this.rpc.request<unknown>("tools/call", params, options);
    return validateToolResult(result);
  }

  /** Escape hatch for MCP methods not covered by this core. */
  async request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    await this.ensureInitialized();
    return this.rpc.request<T>(method, params, options);
  }

  async ping(options: McpRequestOptions = {}): Promise<void> {
    await this.ensureInitialized();
    await this.rpc.request("ping", undefined, options);
  }

  getStderr(): string | undefined {
    const transport = this.transport as McpTransport & { getStderr?(): string };
    return transport.getStderr?.();
  }

  clearStderr(): void {
    const transport = this.transport as McpTransport & { clearStderr?(): void };
    transport.clearStderr?.();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.initialized = false;
    this.closePromise = this.rpc.close();
    return this.closePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private initializeResult(): McpInitializeResult {
    return {
      protocolVersion: this.negotiatedProtocolVersion!,
      capabilities: this.serverCapabilities,
      serverInfo: this.serverInfo!,
      ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
    };
  }

  private async ensureInitialized(): Promise<void> {
    await this.initialize();
  }

  private requireToolsCapability(): void {
    if (!this.serverCapabilities.tools) throw new McpError(-32601, "MCP server does not advertise tools capability");
  }
}

export function createStdioMcpClient(options: StdioTransportOptions, clientOptions: McpClientOptions = {}): McpClient {
  return new McpClient(new StdioTransport(options), clientOptions);
}

export function createHttpMcpClient(options: StreamableHttpTransportOptions, clientOptions: McpClientOptions = {}): McpClient {
  return new McpClient(new StreamableHttpTransport(options), clientOptions);
}

export function createMcpClient(config: McpServerConfig, clientOptions: McpClientOptions = {}): McpClient {
  if (config.transport === "stdio") {
    const { transport: _transport, name: _name, ...options } = config;
    return createStdioMcpClient(options, clientOptions);
  }
  const { transport: _transport, name: _name, ...options } = config;
  return createHttpMcpClient(options, clientOptions);
}

export async function connectMcpClient(config: McpServerConfig, clientOptions: McpClientOptions = {}): Promise<McpClient> {
  const client = createMcpClient(config, clientOptions);
  try {
    await client.initialize();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function validateTool(value: unknown): McpTool {
  if (!isJsonObject(value) || typeof value.name !== "string" || !value.name) {
    throw new McpError(-32603, "MCP server returned an invalid tool descriptor");
  }
  return {
    ...value,
    name: value.name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    inputSchema: normalizeInputSchema(value.inputSchema),
    ...(isJsonObject(value.outputSchema) ? { outputSchema: value.outputSchema } : {}),
    ...(isJsonObject(value.annotations) ? { annotations: value.annotations } : {}),
    ...(isJsonObject(value._meta) ? { _meta: value._meta } : {}),
  } as McpTool;
}

function validateToolResult(value: unknown): McpCallToolResult {
  if (!isJsonObject(value) || !Array.isArray(value.content)) {
    throw new McpError(-32603, "MCP server returned an invalid tools/call result");
  }
  return {
    ...value,
    content: value.content.filter(isJsonObject) as McpCallToolResult["content"],
    ...(isJsonObject(value.structuredContent) ? { structuredContent: value.structuredContent } : {}),
    ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
    ...(isJsonObject(value._meta) ? { _meta: value._meta } : {}),
  };
}
