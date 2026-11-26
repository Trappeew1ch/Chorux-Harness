import { createHash } from "node:crypto";
import { z } from "zod";
import { McpError, isJsonObject } from "./errors";
import type { JsonObject, McpTool } from "./types";

/**
 * MCP tool inputs are JSON Schema objects. Preserve the full schema (including
 * local $defs/$ref) while guaranteeing the object root expected by ToolSearch.
 */
export function normalizeInputSchema(schema: unknown): JsonObject {
  if (schema === undefined || schema === null || schema === true) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  if (schema === false) return { type: "object", properties: {}, not: {} };
  if (!isJsonObject(schema)) throw new McpError(-32602, "MCP tool inputSchema must be an object");
  const copy = structuredClone(schema);
  if (copy.type === undefined) copy.type = "object";
  if (copy.type !== "object") throw new McpError(-32602, "MCP tool inputSchema must have type object");
  if (copy.properties === undefined) copy.properties = {};
  return copy;
}

export function mcpToolToLlmDefinition(tool: McpTool, name = tool.name): {
  name: string;
  description: string;
  inputSchema: JsonObject;
} {
  return {
    name,
    description: tool.description ?? "",
    inputSchema: normalizeInputSchema(tool.inputSchema),
  };
}

export interface McpToolStub {
  name: string;
  server: string;
  description: string;
  /** Undefined in lazy listings; populated by load(). */
  schema?: JsonObject;
  originalName?: string;
}

export function mcpToolToStub(tool: McpTool, server: string, name = tool.name, lazy = true): McpToolStub {
  return {
    name,
    server,
    description: (tool.description ?? "").split("\n")[0].slice(0, 300),
    ...(lazy ? {} : { schema: normalizeInputSchema(tool.inputSchema) }),
    originalName: tool.name,
  };
}

/** Provider-safe, deterministic MCP name. Long/colliding names get a short hash. */
export function namespacedToolName(server: string, tool: string): string {
  const cleanServer = server.replace(/[^a-zA-Z0-9_-]/g, "_") || "server";
  const cleanTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool";
  const raw = `mcp__${cleanServer}__${cleanTool}`;
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(raw) && raw === `mcp__${server}__${tool}`) return raw;
  const digest = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 10);
  const prefix = `mcp__${cleanServer}__${cleanTool}`.slice(0, 64 - digest.length - 1);
  return `${prefix}_${digest}`;
}

/** Convenience for registering a loaded MCP tool in the existing Zod registry. */
export function inputSchemaToZod(schema: unknown): z.ZodType {
  return z.fromJSONSchema(normalizeInputSchema(schema));
}
