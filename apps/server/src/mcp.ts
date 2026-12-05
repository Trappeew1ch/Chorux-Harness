import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { redact, redactUrl, registerSecretValue, type McpServerConfigEntry, type McpServerRuntimeStatus } from "@chorux/core";
import {
  OAuthManager,
  connectMcpClient,
  createMcpRegistry,
  type McpRegistry,
  type McpServerConfig,
  type OAuthStoredSession,
  type OAuthTokenStore,
} from "@chorux/mcp";
import type { McpRegistry as ToolMcpRegistry, McpStub } from "@chorux/tools";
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

interface McpConfigServerRaw {
  name?: string;
  transport?: "stdio" | "http" | "sse";
  type?: "stdio" | "http" | "sse" | "local" | "remote";
  command?: string | string[];
  args?: string[];
  env?: Record<string, string>;
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauth?: boolean;
  enabled?: boolean;
}

function validServerName(name: string): boolean {
  return Boolean(name) && /^[a-zA-Z0-9._:-]+$/.test(name);
}

export function globalMcpConfigPath(): string {
  return join(homedir(), ".chorux", "mcp.json");
}

export function projectMcpConfigPath(cwd: string): string {
  return join(resolve(cwd), ".chorux", "mcp.json");
}

function normalizeRawServer(
  rawName: string,
  raw: McpConfigServerRaw,
  scope: "global" | "project",
  source: string,
): McpServerConfigEntry | undefined {
  const name = (raw.name ?? rawName).trim();
  if (!validServerName(name)) return undefined;
  let command = Array.isArray(raw.command) ? raw.command[0] : raw.command;
  let args = Array.isArray(raw.command) ? [...raw.command.slice(1), ...(raw.args ?? [])] : [...(raw.args ?? [])];
  const url = raw.url?.trim() || undefined;
  const inferredTransport: "stdio" | "http" | "sse" =
    raw.transport === "http" || raw.transport === "sse" || raw.transport === "stdio"
      ? raw.transport
      : raw.type === "http" || raw.type === "remote"
        ? "http"
        : raw.type === "sse"
          ? "sse"
          : url && !command
            ? "http"
            : "stdio";
  if (inferredTransport === "stdio" && !command) return undefined;
  if (inferredTransport !== "stdio" && !url) return undefined;
  return {
    name,
    transport: inferredTransport,
    ...(command ? { command } : {}),
    ...(args.length ? { args } : {}),
    ...(raw.env || raw.environment ? { env: { ...(raw.environment ?? {}), ...(raw.env ?? {}) } } : {}),
    ...(url ? { url } : {}),
    ...(raw.headers ? { headers: raw.headers } : {}),
    enabled: raw.enabled !== false,
    scope,
    source,
  };
}

function readConfigFile(path: string, scope: "global" | "project"): McpServerConfigEntry[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      servers?: McpConfigServerRaw[];
      mcpServers?: Record<string, McpConfigServerRaw>;
      mcp?: Record<string, McpConfigServerRaw>;
    };
    const out: McpServerConfigEntry[] = [];
    if (Array.isArray(parsed.servers)) {
      for (const s of parsed.servers) {
        const entry = normalizeRawServer(s.name ?? "", s, scope, path);
        if (entry) out.push(entry);
      }
    }
    const objMap = parsed.mcpServers ?? parsed.mcp;
    if (objMap && typeof objMap === "object" && !Array.isArray(objMap)) {
      for (const [key, s] of Object.entries(objMap)) {
        if (!s || typeof s !== "object") continue;
        const entry = normalizeRawServer(key, s, scope, path);
        if (entry) out.push(entry);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function listConfiguredMcpServers(cwd: string): McpServerConfigEntry[] {
  const byKey = new Map<string, McpServerConfigEntry>();
  for (const item of readConfigFile(globalMcpConfigPath(), "global")) {
    byKey.set(`global:${item.name}`, item);
  }
  const dotMcp = join(resolve(cwd), ".mcp.json");
  for (const item of readConfigFile(dotMcp, "project")) {
    byKey.set(`project:${item.name}`, item);
  }
  for (const item of readConfigFile(projectMcpConfigPath(cwd), "project")) {
    byKey.set(`project:${item.name}`, item);
  }
  return [...byKey.values()];
}

function writeScopeServers(path: string, servers: McpServerConfigEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload = {
    servers: servers.map((s) => ({
      name: s.name,
      transport: s.transport,
      ...(s.command ? { command: s.command } : {}),
      ...(s.args?.length ? { args: s.args } : {}),
      ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}),
      ...(s.url ? { url: s.url } : {}),
      ...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}),
      ...(s.enabled === false ? { enabled: false } : {}),
    })),
  };
  writeFileSync(path, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

export function saveMcpServerConfig(cwd: string, entry: McpServerConfigEntry): McpServerConfigEntry[] {
  const name = entry.name.trim();
  if (!validServerName(name)) throw new Error("Invalid MCP server name (use letters, digits, ., _, :, -)");
  if (entry.transport === "stdio" && !entry.command?.trim()) throw new Error("Command is required for stdio MCP server");
  if (entry.transport !== "stdio" && !entry.url?.trim()) throw new Error("URL is required for HTTP/SSE MCP server");

  const path = entry.scope === "global" ? globalMcpConfigPath() : projectMcpConfigPath(cwd);
  const current = readConfigFile(path, entry.scope);
  const cleaned: McpServerConfigEntry = { ...entry, name, enabled: entry.enabled !== false, source: path };
  const idx = current.findIndex((s) => s.name === name);
  if (idx >= 0) current[idx] = cleaned;
  else current.push(cleaned);
  writeScopeServers(path, current);
  return listConfiguredMcpServers(cwd);
}

export function removeMcpServerConfig(cwd: string, name: string, scope: "global" | "project"): McpServerConfigEntry[] {
  const path = scope === "global" ? globalMcpConfigPath() : projectMcpConfigPath(cwd);
  const current = readConfigFile(path, scope).filter((s) => s.name !== name);
  writeScopeServers(path, current);
  return listConfiguredMcpServers(cwd);
}

/** Remove an MCP server entry and revoke its Keychain OAuth token if no remaining entry shares the URL. */
export async function removeMcpServerConfigWithCleanup(
  cwd: string,
  name: string,
  scope: "global" | "project",
): Promise<McpServerConfigEntry[]> {
  const path = scope === "global" ? globalMcpConfigPath() : projectMcpConfigPath(cwd);
  const before = readConfigFile(path, scope);
  const removedUrls = before
    .filter((s) => s.name === name && s.url)
    .map((s) => s.url!);
  const nextList = removeMcpServerConfig(cwd, name, scope);
  if (removedUrls.length) {
    const remainingUrls = new Set(nextList.map((s) => s.url).filter((u): u is string => Boolean(u)));
    const oauthStore = new KeychainOAuthStore();
    for (const url of removedUrls) {
      if (!remainingUrls.has(url)) {
        await oauthStore.delete(url).catch(() => undefined);
      }
    }
  }
  return nextList;
}

export function previewExternalMcpServers(cwd: string, scope: "global" | "project" = "global"): {
  candidates: Array<{ name: string; source: string; status: "new" | "installed" }>;
} {
  const candidates = [
    join(homedir(), ".claude.json"),
    join(homedir(), ".claude", "mcp.json"),
    join(homedir(), ".cursor", "mcp.json"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(resolve(cwd), ".mcp.json"),
  ];
  const existing = new Set(listConfiguredMcpServers(cwd).filter((s) => s.scope === scope).map((s) => s.name));
  const seen = new Set<string>();
  const out: Array<{ name: string; source: string; status: "new" | "installed" }> = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const server of readConfigFile(file, scope)) {
      if (seen.has(server.name)) continue;
      seen.add(server.name);
      out.push({ name: server.name, source: file, status: existing.has(server.name) ? "installed" : "new" });
    }
  }
  return { candidates: out };
}

export function importExternalMcpServers(cwd: string, scope: "global" | "project" = "global"): {
  imported: string[];
  skipped: string[];
  servers: McpServerConfigEntry[];
} {
  const candidates = [
    join(homedir(), ".claude.json"),
    join(homedir(), ".claude", "mcp.json"),
    join(homedir(), ".cursor", "mcp.json"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(resolve(cwd), ".mcp.json"),
  ];
  const existing = new Set(listConfiguredMcpServers(cwd).filter((s) => s.scope === scope).map((s) => s.name));
  const imported: string[] = [];
  const skipped: string[] = [];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const server of readConfigFile(file, scope)) {
      if (existing.has(server.name)) {
        skipped.push(server.name);
        continue;
      }
      saveMcpServerConfig(cwd, { ...server, scope });
      existing.add(server.name);
      imported.push(server.name);
    }
  }
  return { imported, skipped, servers: listConfiguredMcpServers(cwd) };
}

function registerEntrySecrets(entry: McpServerConfigEntry): void {
  for (const value of Object.values(entry.env ?? {})) registerSecretValue(value);
  for (const value of Object.values(entry.headers ?? {})) registerSecretValue(value);
  if (entry.url) {
    try {
      const parsed = new URL(entry.url);
      if (parsed.password) registerSecretValue(parsed.password);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (/^(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|auth|credential)$/i.test(k)) {
          registerSecretValue(v);
        }
      }
    } catch { /* ignore malformed URL */ }
  }
}

async function connectConfiguredEntries(entries: McpServerConfigEntry[]): Promise<{
  registry?: McpRegistry;
  errors: Map<string, string>;
}> {
  // Project entries shadow global entries of the same name when active
  const merged = new Map<string, McpServerConfigEntry>();
  for (const s of entries) {
    registerEntrySecrets(s);
    if (s.enabled === false) continue;
    if (s.scope === "global" && !merged.has(s.name)) merged.set(s.name, s);
    if (s.scope === "project") merged.set(s.name, s);
  }

  const connected: Array<{ name: string; client: Awaited<ReturnType<typeof connectMcpClient>> }> = [];
  const errors = new Map<string, string>();

  for (const server of merged.values()) {
    let config: McpServerConfig;
    if (server.transport === "stdio") {
      if (!server.command) continue;
      config = {
        name: server.name,
        transport: "stdio",
        command: server.command,
        args: server.args ?? [],
        env: server.env ?? {},
      };
    } else {
      if (!server.url) continue;
      const oauth = new OAuthManager({
        tokenStore: new KeychainOAuthStore(),
        openBrowser: (url) => { void execFileAsync("open", [url]).catch(() => undefined); },
      });
      config = {
        name: server.name,
        transport: "http",
        url: server.url,
        headers: server.headers,
        oauth,
      };
    }
    try {
      connected.push({ name: server.name, client: await connectMcpClient(config) });
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : String(err));
      errors.set(server.name, msg);
      console.error(`[chorux] MCP server ${server.name} failed to connect:`, msg);
    }
  }

  if (!connected.length) return { errors };
  const registry = createMcpRegistry(connected);
  await registry.refresh();
  return { registry, errors };
}

export async function loadMcpRegistry(cwd: string): Promise<McpRegistry | undefined> {
  const entries = listConfiguredMcpServers(cwd);
  if (!entries.length) return undefined;
  const { registry } = await connectConfiguredEntries(entries);
  return registry;
}

export class McpManager {
  private readonly caches = new Map<string, {
    registry?: McpRegistry;
    errors: Map<string, string>;
    loading?: Promise<void>;
  }>();

  private key(cwd: string): string {
    return resolve(cwd);
  }

  async ensureLoaded(cwd: string): Promise<void> {
    const k = this.key(cwd);
    let slot = this.caches.get(k);
    if (slot && !slot.loading) return;
    if (slot?.loading) return slot.loading;
    const loading = (async () => {
      const entries = listConfiguredMcpServers(k);
      const { registry, errors } = entries.length
        ? await connectConfiguredEntries(entries)
        : { registry: undefined, errors: new Map<string, string>() };
      const existing = this.caches.get(k);
      if (existing?.registry && existing.registry !== registry) {
        await existing.registry.close().catch(() => {});
      }
      this.caches.set(k, { registry, errors });
    })();
    slot = { errors: new Map(), loading };
    this.caches.set(k, slot);
    await loading;
  }

  async reload(cwd: string): Promise<void> {
    const k = this.key(cwd);
    const existing = this.caches.get(k);
    if (existing?.registry) await existing.registry.close().catch(() => {});
    this.caches.delete(k);
    await this.ensureLoaded(k);
  }

  async reloadAll(): Promise<void> {
    const keys = [...this.caches.keys()];
    await Promise.all(keys.map((k) => this.reload(k)));
  }

  /** Synchronous view for engine sessions; kicks off lazy load if workspace hasn't loaded yet. */
  registryFor(cwd: string): ToolMcpRegistry {
    const k = this.key(cwd);
    if (!this.caches.has(k)) void this.ensureLoaded(k).catch(() => {});
    const current = () => this.caches.get(k)?.registry;
    return {
      stubs: (): McpStub[] => current()?.stubs() ?? [],
      load: (name: string): McpStub | undefined => current()?.load(name),
      call: async (name, input, signal, attachmentsDir) => {
        await this.ensureLoaded(k);
        const reg = current();
        if (!reg) return { content: "No MCP servers connected for this workspace.", isError: true };
        return reg.call(name, input, signal, attachmentsDir);
      },
    };
  }

  async status(cwd: string): Promise<McpServerRuntimeStatus[]> {
    await this.ensureLoaded(cwd);
    const k = this.key(cwd);
    const entries = listConfiguredMcpServers(k);
    const slot = this.caches.get(k);
    const stubs = slot?.registry?.stubs() ?? [];
    return entries.map((entry) => {
      registerEntrySecrets(entry);
      const { env, headers, ...safeEntry } = entry;
      const envKeys = env ? Object.keys(env).sort() : [];
      const headerKeys = headers ? Object.keys(headers).sort() : [];
      const tools = stubs
        .filter((s) => s.server === entry.name)
        .map((s) => ({
          name: s.originalName ?? s.name,
          fullName: s.name,
          description: s.description,
        }));
      const rawError = entry.enabled === false ? "Disabled" : slot?.errors.get(entry.name);
      const error = rawError ? redact(rawError) : undefined;
      const connected = entry.enabled !== false && !error && (tools.length > 0 || Boolean(slot?.registry));
      return {
        ...safeEntry,
        ...(safeEntry.url ? { url: redactUrl(safeEntry.url) } : {}),
        ...(safeEntry.args ? { args: safeEntry.args.map((a) => redact(a)) } : {}),
        ...(envKeys.length ? { envKeys } : {}),
        ...(headerKeys.length ? { headerKeys } : {}),
        connected,
        toolCount: tools.length,
        tools,
        ...(error ? { error } : {}),
      };
    });
  }

  async closeAll(): Promise<void> {
    for (const slot of this.caches.values()) {
      await slot.registry?.close().catch(() => {});
    }
    this.caches.clear();
  }
}
