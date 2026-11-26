import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  OAuthManager,
  connectMcpClient,
  createMcpRegistry,
  type McpRegistry,
  type McpServerConfig,
  type OAuthStoredSession,
  type OAuthTokenStore,
} from "@chorux/mcp";
import { createSecretStore } from "@chorux/security";

const execFileAsync = promisify(execFile);
const MCP_KEYCHAIN_SERVICE = "com.chorux.mcp-oauth";

export class KeychainOAuthStore implements OAuthTokenStore {
  constructor(private readonly namespace = "") {}
  private readonly store = createSecretStore({ service: MCP_KEYCHAIN_SERVICE });
  private account(resource: string): string {
    return `mcp:${createHash("sha256").update(this.namespace + resource).digest("hex")}`;
  }
  async get(resource: string): Promise<OAuthStoredSession | undefined> {
    if (this.store.platform !== "darwin") return undefined;
    const value = await this.store.get(this.account(resource));
    return value ? JSON.parse(value) as OAuthStoredSession : undefined;
  }
  async set(resource: string, session: OAuthStoredSession): Promise<void> {
    if (this.store.platform !== "darwin") return;
    await this.store.set(this.account(resource), JSON.stringify(session));
  }
  async delete(resource: string): Promise<void> {
    if (this.store.platform !== "darwin") return;
    await this.store.delete(this.account(resource));
  }
}

interface McpConfigServer {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauth?: boolean;
}

export async function loadMcpRegistry(cwd: string): Promise<McpRegistry | undefined> {
  const path = join(cwd, ".chorux", "mcp.json");
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { servers?: McpConfigServer[] };
  if (!Array.isArray(parsed.servers)) throw new Error(".chorux/mcp.json must contain a servers array");
  const connected: Array<{ name: string; client: Awaited<ReturnType<typeof connectMcpClient>> }> = [];
  for (const server of parsed.servers) {
    if (!server.name || !/^[a-zA-Z0-9._:-]+$/.test(server.name)) throw new Error("Invalid MCP server name");
    let config: McpServerConfig;
    if (server.transport === "stdio") {
      if (!server.command) throw new Error(`MCP server ${server.name} requires a command`);
      config = { name: server.name, transport: "stdio", command: server.command, args: server.args ?? [], env: server.env ?? {} };
    } else {
      if (!server.url) throw new Error(`MCP server ${server.name} requires a URL`);
      const oauth = server.oauth ? new OAuthManager({
        tokenStore: new KeychainOAuthStore(),
        openBrowser: (url) => { void execFileAsync("open", [url]).catch(() => undefined); },
      }) : undefined;
      config = { name: server.name, transport: "http", url: server.url, headers: server.headers, oauth };
    }
    try {
      connected.push({ name: server.name, client: await connectMcpClient(config) });
    } catch (err) {
      console.error(`[chorux] MCP server ${server.name} failed to connect:`, err instanceof Error ? err.message : String(err));
    }
  }
  if (!connected.length) return undefined;
  const registry = createMcpRegistry(connected);
  await registry.refresh();
  return registry;
}
