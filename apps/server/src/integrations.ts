import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { INTEGRATION_IDS, type IntegrationId } from "@chorux/core";
import { createMcpClient, createMcpRegistry, OAuthManager, type McpRegistry } from "@chorux/mcp";
import { createSecretStore } from "@chorux/security";
import type { Storage } from "@chorux/storage";
import { screenshotBrowser, type McpRegistry as ToolMcpRegistry, type McpStub } from "@chorux/tools";
import { KeychainOAuthStore } from "./mcp";
import { importSkill } from "./skills";

const exec = promisify(execFile);
const HUB_SKILL = "cli-hub-meta-skill";
const HUB_SOURCE = "https://raw.githubusercontent.com/HKUDS/CLI-Anything/main/skills/cli-hub-meta-skill/SKILL.md";
const SUPABASE_URL = "https://mcp.supabase.com/mcp";
const FAL_URL = "https://mcp.fal.ai/mcp-relay";
const FAL_LOOKUP = new Set(["search_models", "get_model_schema", "get_pricing", "search_docs", "recommend_model", "check_job", "get_job_result"]);
type RemoteId = Exclude<IntegrationId, "cli-hub">;
type Options = { method: "oauth" | "key"; project?: string };
type Running = { controller: AbortController; promise: Promise<void> };
type View = { id: IntegrationId; status: "available" | "connecting" | "connected" | "error"; project?: string; method?: Options["method"]; error?: string };

export function isIntegrationId(value: unknown): value is IntegrationId {
  return typeof value === "string" && INTEGRATION_IDS.includes(value as IntegrationId);
}

function projectRef(input: unknown): string {
  const value = typeof input === "string" ? input.trim() : "";
  const ref = /^https:\/\/(?:supabase\.com\/dashboard\/project\/([a-z0-9]{20})(?:[/?#]|$)|([a-z0-9]{20})\.supabase\.co(?:[/?#]|$))/.exec(value);
  return ref?.[1] ?? ref?.[2] ?? value;
}

function remoteUrl(id: RemoteId, options: Options) {
  if (id === "fal") return FAL_URL;
  const query = new URLSearchParams({ project_ref: options.project!, read_only: "true", features: "docs,database,development" });
  return `${SUPABASE_URL}?${query}`;
}

export class Integrations {
  private readonly keychain = createSecretStore({ service: "com.chorux.integrations" });
  private readonly clients = new Map<string, McpRegistry>();
  private readonly jobs = new Map<string, Running>();
  private readonly errors = new Map<string, string>();

  constructor(private readonly storage: Storage, private readonly changed: (cwd: string) => void) {}

  private key(cwd: string, id: IntegrationId) {
    return `integration:${createHash("sha256").update(cwd).digest("hex")}:${id}`;
  }

  private saved(cwd: string, id: RemoteId) {
    return this.storage.getKV<Options | null>(this.key(cwd, id), null);
  }

  private hasHub(cwd: string) {
    return existsSync(join(cwd, ".chorux", "skills", HUB_SKILL, "SKILL.md"));
  }

  async ready(cwd: string, id: IntegrationId): Promise<boolean> {
    if (id === "cli-hub") return this.hasHub(cwd);
    await this.restore(cwd, id);
    return this.clients.has(this.key(cwd, id));
  }

  async view(cwd: string, restoreSaved = true): Promise<{ integrations: View[]; browser: boolean }> {
    const integrations: View[] = INTEGRATION_IDS.map((id) => {
      const key = this.key(cwd, id);
      const options = id !== "cli-hub" ? this.saved(cwd, id) : null;
      if (options && restoreSaved) void this.restore(cwd, id as RemoteId);
      const connected = id === "cli-hub" ? this.hasHub(cwd) : this.clients.has(key);
      const error = this.errors.get(key);
      return { id, status: this.jobs.has(key) ? "connecting" : connected ? "connected" : error ? "error" : "available", ...(options ? { project: options.project, method: options.method } : {}), error };
    });
    return { integrations, browser: Boolean(await screenshotBrowser()) };
  }

  async prepare(cwd: string): Promise<void> {
    await Promise.all([this.restore(cwd, "fal"), this.restore(cwd, "supabase")]);
  }

  private async restore(cwd: string, id: RemoteId) {
    const key = this.key(cwd, id);
    if (this.clients.has(key) || this.errors.has(key)) return;
    const options = this.saved(cwd, id);
    if (options && !this.jobs.has(key)) this.start(cwd, id, options, false);
    const pending = this.jobs.get(key);
    // Runs can proceed while the user is interacting with a sign-in card.
    if (pending && options) await Promise.race([pending.promise, Bun.sleep(2500)]);
  }

  registry(cwd: string, legacy?: ToolMcpRegistry): ToolMcpRegistry {
    const remote = () => (["fal", "supabase"] as const).flatMap((id) => {
      const client = this.clients.get(this.key(cwd, id));
      return client ? [{ id, client }] : [];
    });
    const entry = (name: string) => remote().find(({ client }) => client.load(name));
    const annotate = (id: RemoteId, stub: ReturnType<McpRegistry["stubs"]>[number]): McpStub => ({
      ...stub,
      managedRisk: id === "supabase" || FAL_LOOKUP.has(stub.originalName ?? "") ? "read-only" : "destructive-exec",
    });
    return {
      stubs: () => [...remote().flatMap(({ id, client }) => client.stubs().map((stub) => annotate(id, stub))), ...(legacy?.stubs() ?? [])],
      load: (name) => {
        const item = entry(name);
        const stub = item?.client.load(name);
        return stub && item ? annotate(item.id, stub) : legacy?.load(name);
      },
      call: async (name, input, signal, attachmentsDir) => {
        const item = entry(name);
        if (item) return item.client.call(name, input, signal, attachmentsDir);
        return await legacy?.call?.(name, input, signal, attachmentsDir) ?? { content: "This connection is no longer available.", isError: true };
      },
    };
  }

  connect(cwd: string, id: IntegrationId, input: { project?: unknown; key?: unknown }) {
    const key = this.key(cwd, id);
    if (this.jobs.has(key)) throw new Error("This connection is already in progress.");
    this.errors.delete(key);
    if (id === "cli-hub") {
      if (!this.hasHub(cwd)) this.run(cwd, id, async (signal) => {
        const response = await fetch(HUB_SOURCE, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
        if (!response.ok) throw new Error("Could not download the CLI-Hub skill.");
        const content = await response.text();
        if (!/^---\r?\nname: cli-hub-meta-skill\r?\n/.test(content)) throw new Error("The downloaded file does not match the CLI-Hub skill.");
        signal.throwIfAborted();
        importSkill(cwd, { content, filename: HUB_SKILL + ".md" });
      });
      return;
    }
    const project = id === "supabase" ? projectRef(input.project) : undefined;
    if (id === "supabase" && !/^[a-z0-9]{20}$/.test(project ?? "")) {
      throw new Error("Enter the 20-character Supabase project reference from your project URL.");
    }
    if (input.key !== undefined && (id !== "fal" || typeof input.key !== "string" || !/^[\w-]{3,200}:[\w.-]{5,500}$/.test(input.key))) {
      throw new Error("Enter a fal API key in key_id:key_secret format.");
    }
    this.start(cwd, id, { method: input.key ? "key" : "oauth", ...(project ? { project } : {}) }, true, input.key as string | undefined);
  }

  private run(cwd: string, id: IntegrationId, task: (signal: AbortSignal) => Promise<void>) {
    const key = this.key(cwd, id);
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => task(controller.signal)).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const issue = error instanceof Error ? error.message : "";
      const http = /\bHTTP (\d{3})\b/.exec(issue)?.[1];
      const name = id === "fal" ? "fal" : "Supabase";
      let message = "The connection failed. Check your network, then try again.";
      if (id === "cli-hub") message = "The CLI-Hub skill could not be loaded. Check the source or retry the download.";
      else if (issue === "API key unavailable.") message = "The saved API key is unavailable. Enter the key again or use browser sign-in.";
      else if (issue === "Sign in again." || http === "401") message = `${name} needs a fresh sign-in. Reconnect this project.`;
      else if (http === "403") message = `${name} denied access. Check your account and project access, then reconnect.`;
      else if (http === "429") message = `${name} is rate limiting requests. Wait and retry the connection.`;
      else if (issue === "No tools returned.") message = `${name} connected but returned no tools. Check the available project permissions.`;
      else if (http) message = `${name} returned HTTP ${http}. Retry when the service is available.`;
      this.errors.set(key, message);
    }).finally(() => {
      this.jobs.delete(key);
      this.changed(cwd);
    });
    this.jobs.set(key, { controller, promise });
    this.changed(cwd);
  }

  private start(cwd: string, id: RemoteId, options: Options, interactive: boolean, suppliedKey?: string) {
    const key = this.key(cwd, id);
    this.run(cwd, id, async (signal) => {
      const url = remoteUrl(id, options);
      const tokenStore = new KeychainOAuthStore(key);
      const apiKey = options.method === "key" ? suppliedKey ?? await this.keychain.get(key) : undefined;
      if (options.method === "key" && !apiKey) throw new Error("API key unavailable.");
      if (!interactive && options.method === "oauth" && !(await tokenStore.get(url))?.tokens) throw new Error("Sign in again.");
      const oauth = options.method === "oauth" ? new OAuthManager({
        tokenStore,
        clientName: "Chorux",
        ...(id === "supabase" ? { resourceIdentifier: SUPABASE_URL } : {}),
        authorizationTimeoutMs: 210_000,
        openBrowser: async (value) => {
          if (!interactive) throw new Error("Sign in again from Integrations.");
          signal.throwIfAborted();
          const browserUrl = new URL(value);
          if (browserUrl.protocol !== "https:") throw new Error("Expected an HTTPS sign-in link.");
          await exec("/usr/bin/open", [browserUrl.href], { timeout: 5000 });
        },
      }) : undefined;
      const client = createMcpClient({
        name: id, transport: "http", url, oauth, timeoutMs: interactive ? 220_000 : 12_000,
        ...(apiKey ? { headers: { Authorization: `Key ${apiKey}` } } : {}),
      }, { initializeTimeoutMs: interactive ? 220_000 : 12_000, timeoutMs: 60_000 });
      const onAbort = () => { void client.close().catch(() => undefined); };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        signal.throwIfAborted();
        await client.initialize();
        const registry = createMcpRegistry([{ name: id, client }]);
        await registry.refresh({ signal, timeoutMs: 15_000 });
        if (!registry.stubs().length) throw new Error("No tools returned.");
        if (suppliedKey) await this.keychain.set(key, suppliedKey);
        signal.throwIfAborted();
        this.storage.setKV(key, options);
        const previous = this.clients.get(key);
        this.clients.set(key, registry);
        void previous?.close().catch(() => undefined);
      } catch (err) {
        await client.close().catch(() => undefined);
        throw err;
      } finally { signal.removeEventListener("abort", onAbort); }
    });
  }

  async disconnect(cwd: string, id: RemoteId) {
    const key = this.key(cwd, id);
    const job = this.jobs.get(key);
    job?.controller.abort();
    await job?.promise;
    const saved = this.saved(cwd, id);
    const registry = this.clients.get(key);
    this.clients.delete(key);
    this.errors.delete(key);
    this.storage.setKV(key, null);
    await registry?.close().catch(() => undefined);
    if (this.keychain.platform === "darwin") {
      await this.keychain.delete(key);
      if (saved?.method === "oauth") await new KeychainOAuthStore(key).delete(remoteUrl(id, saved));
    }
    this.changed(cwd);
  }

  close() {
    for (const job of this.jobs.values()) job.controller.abort();
    for (const registry of this.clients.values()) void registry.close().catch(() => undefined);
  }
}
