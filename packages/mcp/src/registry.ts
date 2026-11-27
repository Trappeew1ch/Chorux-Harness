import { McpClient } from "./client";
import { collectMcpArtifacts, type McpArtifact } from "./artifacts";
import { McpError, isAbortError, isJsonObject } from "./errors";
import { mcpToolToLlmDefinition, mcpToolToStub, namespacedToolName } from "./schema";
import type { JsonObject, McpCallToolResult, McpRequestOptions, McpTool } from "./types";

export interface McpServerSource {
  name: string;
  client: McpClient;
}

export interface McpRegistryStub {
  name: string;
  server: string;
  description: string;
  /** Deliberately undefined in stubs(); load() returns the converted JSON Schema. */
  schema: unknown;
  originalName?: string;
}

export interface McpRegistryToolResult {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
  attachments?: McpArtifact[];
}

/** Structurally compatible with packages/tools' McpRegistry contract. */
export interface McpRegistryAdapter {
  refresh(options?: McpRequestOptions): Promise<void>;
  stubs(): McpRegistryStub[];
  load(name: string): McpRegistryStub | undefined;
  call(name: string, input: unknown, signal?: AbortSignal, attachmentsDir?: string): Promise<McpRegistryToolResult>;
  close(): Promise<void>;
}

export interface McpRegistryOptions {
  /** Defaults to true to avoid collisions and satisfy provider tool-name limits. */
  namespaced?: boolean;
}

interface RegistryEntry {
  server: string;
  tool: McpTool;
  publicName: string;
  client: McpClient;
}

export class McpRegistry implements McpRegistryAdapter {
  private readonly entries = new Map<string, RegistryEntry>();
  private readonly sources: McpServerSource[];
  private readonly clients: McpClient[];
  private readonly namespaced: boolean;

  constructor(servers: McpServerSource[], private readonly options: McpRegistryOptions = {}) {
    this.sources = [...servers];
    this.clients = this.sources.map((server) => server.client);
    this.namespaced = options.namespaced ?? true;
  }

  async refresh(options: McpRequestOptions = {}): Promise<void> {
    const next = new Map<string, RegistryEntry>();
    const results = await Promise.all(this.sources.map(async (source) => {
      if (!source.name) throw new Error("MCP server name must not be empty");
      return { ...source, tools: await source.client.listAllTools(options) };
    }));
    for (const { name, client, tools } of results) {
      for (const tool of tools) {
        const publicName = this.namespaced ? namespacedToolName(name, tool.name) : tool.name;
        if (next.has(publicName)) throw new McpError(-32603, `Duplicate MCP tool name after registration: ${publicName}`);
        next.set(publicName, { server: name, tool, publicName, client });
      }
    }
    this.entries.clear();
    for (const [name, entry] of next) this.entries.set(name, entry);
  }

  stubs(): McpRegistryStub[] {
    return [...this.entries.values()]
      .sort((a, b) => a.publicName.localeCompare(b.publicName))
      .map((entry) => {
        const stub = mcpToolToStub(entry.tool, entry.server, entry.publicName, true);
        return { ...stub, name: entry.publicName, schema: stub.schema };
      });
  }

  load(name: string): McpRegistryStub | undefined {
    const entry = this.entries.get(name);
    if (!entry) return undefined;
    const stub = mcpToolToStub(entry.tool, entry.server, entry.publicName, false);
    return { ...stub, name: entry.publicName, schema: stub.schema };
  }

  definition(name: string): ReturnType<typeof mcpToolToLlmDefinition> | undefined {
    const entry = this.entries.get(name);
    return entry ? mcpToolToLlmDefinition(entry.tool, entry.publicName) : undefined;
  }

  async call(name: string, input: unknown, signal?: AbortSignal, attachmentsDir?: string): Promise<McpRegistryToolResult> {
    const entry = this.entries.get(name);
    if (!entry) return { content: `Unknown MCP tool: ${name}`, isError: true };
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return { content: `Invalid input for ${name}: expected an object`, isError: true };
    }
    try {
      const result = await entry.client.callTool(entry.tool.name, input as JsonObject, { signal });
      const { attachments, previews } = await collectMcpArtifacts(result, attachmentsDir);
      const visible = mcpResultToToolResult(result, entry.server, entry.tool.name, previews);
      return attachments.length ? { ...visible, attachments } : visible;
    } catch (error) {
      if (isAbortError(error)) throw error;
      return {
        content: `MCP tool ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
        metadata: { server: entry.server, tool: entry.tool.name },
      };
    }
  }

  async close(): Promise<void> {
    await Promise.all([...new Set(this.clients)].map((client) => client.close()));
  }
}

export function createMcpRegistry(servers: McpServerSource[], options: McpRegistryOptions = {}): McpRegistry {
  return new McpRegistry(servers, options);
}

export async function openMcpRegistry(servers: McpServerSource[], options: McpRegistryOptions = {}): Promise<McpRegistry> {
  const registry = createMcpRegistry(servers, options);
  await registry.refresh();
  return registry;
}

/** Flatten MCP content for Chorux's string ToolResult while retaining structure in metadata. */
export function mcpResultToToolResult(
  result: McpCallToolResult,
  server?: string,
  tool?: string,
  previews = new Map<number, McpArtifact>(),
): McpRegistryToolResult {
  const content = result.content.map((block, index) => {
    const preview = previews.get(index);
    if (preview) return `[${preview.label ?? preview.kind}](<${preview.path}>)`;
    if (block.type === "image" || block.type === "audio") {
      const type = typeof block.mimeType === "string" ? block.mimeType.slice(0, 80) : "";
      return `[${block.type} content${type ? `: ${type}` : ""}]`;
    }
    if (block.type === "text" && typeof block.text === "string") return block.text;
    if (block.type === "resource") {
      const resource = "resource" in block && isJsonObject(block.resource) ? block.resource : undefined;
      if (resource && typeof resource.text === "string") return resource.text;
      if (resource && typeof resource.blob === "string") return "[binary resource]";
    }
    try { return JSON.stringify(block); } catch { return `[${block.type} content]`; }
  }).join("\n\n");
  return {
    content,
    ...(result.isError === undefined ? {} : { isError: result.isError }),
    metadata: {
      ...(server ? { server } : {}),
      ...(tool ? { tool } : {}),
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
      contentTypes: result.content.map((block) => block.type),
    },
  };
}
