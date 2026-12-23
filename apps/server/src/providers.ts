import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { id, registerSecretValue, type Effort } from "@chorux/core";
import type { Storage } from "@chorux/storage";
import { PROVIDER_KEYCHAIN_SERVICE, createSecretStore, providerKeyAccount, type SecretStore } from "@chorux/security";
import {
  type ChoruxSettings, type LlmProvider, type ProviderProtocol, type ProviderSettings,
  type PublicSettings, PROVIDER_PRESETS, geminiAccountScope, ChatGptPlanProvider, MockProvider, createProvider, defaultSettings,
  envKeyFor, findPreset, publicSettings, modelProfile, mayRetryOnAnotherConnection, ProviderFailure,
  type ModelProfile, type WireOverride,
} from "@chorux/llm";
import type { LlmStreamEvent, LlmRequest } from "@chorux/llm";

import { ChatGptAuth, isChatGptConnection } from "./chatgpt-auth";
import { dataDir } from "./paths";

const SETTINGS_KEY = "chorux:settings:v1";

const NON_CHAT_GEMINI_MODEL_RE = /embedding|aqa|imagen|veo|-tts\b|-image\b|-live\b|robotics|computer-use/i;

function geminiModelRank(id: string): number {
  if (/^gemini-4/.test(id)) return 10;
  if (/^gemini-3/.test(id)) return 20;
  if (/^gemini-2\.5-pro/.test(id)) return 30;
  if (/^gemini-2\.5-flash/.test(id)) return 31;
  if (/^gemini-2\.5/.test(id)) return 32;
  if (/^gemini-2\.0/.test(id)) return 40;
  if (/^gemini-(?:pro|flash)-latest/.test(id)) return 50;
  return 60;
}

export function filterAndSortGeminiModels(rawNames: string[]): string[] {
  const unique = new Set<string>();
  for (const raw of rawNames) {
    const cleaned = raw.trim().replace(/^models\//, "");
    if (!cleaned || NON_CHAT_GEMINI_MODEL_RE.test(cleaned)) continue;
    unique.add(cleaned);
  }
  return [...unique].sort((a, b) => {
    const diff = geminiModelRank(a) - geminiModelRank(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}

export interface ProviderInput {
  id?: string;
  presetId?: string;
  label?: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  apiKey?: string;
  clearKey?: boolean;
  model?: string;
  modelLabel?: string;
  models?: string[];
  enabled?: boolean;
  contextWindow?: number;
  apiMode?: "chat_completions" | "responses";
  wireOverride?: WireOverride | null;
  fallbackProviderIds?: string[];
}

export interface SettingsInput {
  providers?: ProviderInput[];
  defaultProviderId?: string;
  defaultEffort?: Effort;
  maxConcurrent?: number;
}

class UnconfiguredProvider implements LlmProvider {
  readonly id = "unconfigured";
  readonly supportsVision = false;
  constructor(readonly model: string, private reason: string) {}
  async *stream(_req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    throw new ProviderFailure("unconfigured", `${this.reason}. Open Settings → Providers to choose a connection.`);
  }
}

export function unavailableProvider(model: string, reason: string): LlmProvider {
  return new UnconfiguredProvider(model, reason);
}

export function unavailableChatGpt(model: string, reason: string): LlmProvider {
  return {
    id: "chatgpt", model, supportsVision: true,
    async *stream() { throw new Error(reason); },
  };
}

type Candidate = { freeBackup?: boolean; provider: LlmProvider; label: string; connectionId?: string };

export interface VisionCandidate {
  provider: LlmProvider;
  settings: ProviderSettings;
  connection: string;
}

function visionModelRank(model: string): number {
  if (/(?:^|\/)deepseek-v4(?:\.\d+)?-flash(?:$|-)/i.test(model) || /deepseek-v4p1-flash/i.test(model)) return 0;
  if (/flash|mini|haiku|nano|lite/i.test(model)) return 1;
  return 2;
}

function fallbackRequest(provider: LlmProvider, request: LlmRequest): LlmRequest | undefined {
  const profile = provider.profile;
  if (!profile) return request;
  if (request.tools.length && profile.tools !== "supported") return undefined;
  const hasImages = request.messages.some((message) => message.content.some((block) =>
    block.type === "image" || block.type === "tool_result" && Boolean(block.images?.length)));
  if (hasImages && profile.images !== "supported") return undefined;
  // Do not forward proprietary replay state or a transcript that will overflow a smaller endpoint.
  const messages = request.messages.map((message) => ({ ...message, content: message.content.filter((block) => block.type !== "thinking") }));
  const chars = request.systemStatic.length + request.systemDynamic.length
    + JSON.stringify(messages).length + JSON.stringify(request.tools).length;
  const input = Math.ceil(chars / 3);
  const maxTokens = Math.min(request.maxTokens ?? Infinity, profile.maxOutput ?? Infinity);
  if (input > (profile.maxInput ?? Infinity) || input + (Number.isFinite(maxTokens) ? maxTokens : 4096) >= profile.contextWindow) return undefined;
  return Number.isFinite(maxTokens) ? { ...request, maxTokens } : request;
}

export class FallbackProvider implements LlmProvider {
  constructor(private readonly providers: Candidate[]) {}
  get id(): string { return this.providers[0]?.provider.id ?? "unconfigured"; }
  get model(): string { return this.providers[0]?.provider.model ?? "none"; }
  get supportsVision(): boolean { return this.providers[0]?.provider.supportsVision ?? false; }
  get profile(): ModelProfile | undefined { return this.providers[0]?.provider.profile; }

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const [primary, ...rest] = this.providers;
    if (!primary) throw new ProviderFailure("unconfigured", "No usable provider is configured.");
    const candidates = [{ entry: primary, request: req }, ...rest.flatMap((entry) => {
      const request = fallbackRequest(entry.provider, req);
      return request ? [{ entry, request }] : [];
    })];
    for (const [index, { entry, request }] of candidates.entries()) {
      req.signal?.throwIfAborted();
      req.onProviderAttempt?.(entry.provider, entry.label, entry.connectionId);
      let emitted = false;
      try {
        // Opaque reasoning belongs to the exact connection and model that generated it.
        const messages = index === 0 ? req.messages : req.messages.map((message) => ({
          ...message, content: message.content.filter((block) =>
            block.type !== "thinking" || entry.provider.profile && block.providerScope === entry.provider.profile.scope),
        })).filter((message) => message.content.length);
        for await (const event of entry.provider.stream({ ...request, messages, chatGptReasoning: index ? undefined : req.chatGptReasoning })) {
          if (event.type !== "usage") emitted = true;
          yield event;
        }
        return;
      } catch (error) {
        const next = candidates[index + 1]?.entry;
        const retired = next?.freeBackup && error instanceof ProviderFailure && error.status === 410;
        if (emitted || !next || req.signal?.aborted || (!retired && !mayRetryOnAnotherConnection(error, req.signal))) throw error;
        const failure = error as ProviderFailure;
        req.onDegraded?.({ from: entry.label, to: next.label, message: failure.message });
      }
    }
  }
}

/**
 * Loads provider settings from SQLite, merges environment keys, and builds a
 * live provider on demand. Keys never leave the server unredacted.
 */
export class ProviderManager {
  private settings: ChoruxSettings;
  private cache = new Map<string, { signature: string; provider: LlmProvider }>();
  private secrets = new Map<string, string>();
  private readonly secretStore: SecretStore;
  private authPath: string;
  readonly chatGpt: ChatGptAuth;

  constructor(
    private storage: Storage,
    private env: Record<string, string | undefined> = process.env,
    opts: { authPath?: string; secretStore?: SecretStore; chatGptAuth?: ChatGptAuth } = {},
  ) {
    this.authPath = opts.authPath ?? join(homedir(), ".local", "share", "opencode", "auth.json");
    this.secretStore = opts.secretStore ?? createSecretStore({ service: PROVIDER_KEYCHAIN_SERVICE });
    this.chatGpt = opts.chatGptAuth ?? new ChatGptAuth(storage, this.secretStore, join(dataDir(), "chatgpt"));
    const saved = storage.getKV<ChoruxSettings | null>(SETTINGS_KEY, null);
    this.settings = saved ? this.normalize(saved) : defaultSettings(env);
    if (!saved) this.persist();
  }

  async initialize(): Promise<void> {
    if (this.secretStore.platform !== "darwin") return;
    let changed = false;
    for (const provider of this.settings.providers) {
      if (provider.protocol === "chatgpt") continue;
      const account = providerKeyAccount(provider.id);
      let secret = await this.secretStore.get(account);
      if (!secret && provider.apiKey) {
        await this.secretStore.set(account, provider.apiKey);
        secret = provider.apiKey;
        provider.apiKey = undefined;
        changed = true;
      }
      if (secret) {
        registerSecretValue(secret);
        this.secrets.set(provider.id, secret);
      }
    }
    if (changed) this.persist();
  }

  private keyForProvider(provider: ProviderSettings): string | undefined {
    const key = provider.apiKey ?? this.secrets.get(provider.id) ?? envKeyFor(provider, this.env);
    if (key) registerSecretValue(key);
    return key;
  }

  private normalize(settings: ChoruxSettings): ChoruxSettings {
    const openCodeFreeModels = findPreset("opencode")?.models.filter((m) => m.endsWith("-free") || m === "big-pickle") ?? [];
    const rawProviders = Array.isArray(settings.providers) ? settings.providers.filter((p) => p && p.id) : [];
    const providers = rawProviders.map((p) => {
      if (p.presetId !== "opencode" || /\/zen\/go\b/i.test(p.baseUrl ?? "") || !openCodeFreeModels.length) return p;
      const existing = Array.isArray(p.models) ? p.models : [];
      const missing = openCodeFreeModels.filter((m) => !existing.includes(m));
      return missing.length ? { ...p, models: [...existing, ...missing] } : p;
    });
    if (!providers.length) return defaultSettings(this.env);
    const enabled = providers.filter((p) => p.enabled);
    const defaultId = providers.some((p) => p.id === settings.defaultProviderId && p.enabled)
      ? settings.defaultProviderId
      : enabled[0]?.id ?? providers[0].id;
    const efforts: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];
    return {
      providers,
      defaultProviderId: defaultId,
      defaultEffort: efforts.includes(settings.defaultEffort) ? settings.defaultEffort : "auto",
      maxConcurrent: Math.max(1, Math.min(64, Number(settings.maxConcurrent) || 4)),
    };
  }

  private persist(): void {
    this.storage.setKV(SETTINGS_KEY, this.settings);
  }

  get(): ChoruxSettings { return this.settings; }

  hasOpenCodeAuth(): boolean {
    return existsSync(this.authPath);
  }

  hasRealProvider(): boolean {
    for (const p of this.settings.providers) {
      if (!p.enabled || p.protocol === "mock") continue;
      if (p.protocol === "chatgpt") {
        if ((p.catalog?.length ?? 0) > 0) return true;
        continue;
      }
      const preset = findPreset(p.presetId);
      if (p.presetId === "ollama" || p.presetId === "lmstudio") return true;
      if (this.keyForProvider(p)?.trim()) return true;
      if (preset && !preset.requiresKey && p.presetId !== "mock") return true;
    }
    return false;
  }

  public(): PublicSettings {
    const pub = publicSettings(this.settings);
    return {
      ...pub,
      providers: pub.providers.map((p) => {
        const full = this.settings.providers.find((x) => x.id === p.id);
        return {
          ...p,
          hasKey: Boolean(full && this.keyForProvider(full)),
          profile: full && this.profile(full),
          fallbackProviderIds: full ? this.approvedFallbacks(full).map(({ id }) => id) : [],
        };
      }),
    };
  }
  presets() { return PROVIDER_PRESETS; }

  currentProviderSettings(): ProviderSettings | undefined {
    return this.settings.providers.find((p) => p.id === this.settings.defaultProviderId && p.enabled)
      ?? this.settings.providers.find((p) => p.enabled);
  }

  current(): LlmProvider {
    return this.providerFor();
  }

  /** Build a provider for a session-level model override. */
  providerFor(model?: string): LlmProvider {
    const p = this.currentProviderSettings();
    if (!p) return new UnconfiguredProvider("none", "no provider is configured");
    if (!model || model === p.model) {
      try { return this.buildProvider(p); }
      catch (err) { return new UnconfiguredProvider(p.model, err instanceof Error ? err.message : String(err)); }
    }
    try {
      return this.buildProvider({ ...p, model });
    } catch (err) {
      return new UnconfiguredProvider(model, err instanceof Error ? err.message : String(err));
    }
  }

  declaredProfile(provider: ProviderSettings): ModelProfile {
    return modelProfile({
      protocol: provider.protocol, model: provider.model, baseUrl: provider.baseUrl ?? findPreset(provider.presetId)?.baseUrl,
      apiMode: provider.apiMode, wireOverride: provider.wireOverride, contextWindow: provider.contextWindow,
      localRuntime: findPreset(provider.presetId)?.local === true,
      connectionId: provider.id,
      ...(provider.protocol === "gemini" ? { accountScope: geminiAccountScope(this.keyForProvider(provider)) } : {}),
      reasoning: provider.catalog?.find((item) => item.id === provider.model)?.reasoning,
    });
  }

  profile(provider: ProviderSettings): ModelProfile {
    const passport = this.declaredProfile(provider);
    const checked = this.storage.getKV<{ toolRoundTripAt: number } | null>(`model-probe:${passport.scope}`, null);
    return checked ? { ...passport, tools: "supported", verifiedAt: checked.toolRoundTripAt } : passport;
  }

  private approvedFallbacks(source: ProviderSettings): ProviderSettings[] {
    return (source.fallbackRoutes ?? []).flatMap(({ id, scope }) => {
      const target = this.settings.providers.find((provider) => provider.id === id && provider.enabled);
      return target && target.id !== source.id && target.protocol !== "mock" && target.protocol !== "chatgpt"
        && this.profile(target).scope === scope ? [target] : [];
    });
  }

  buildProvider(provider: ProviderSettings): LlmProvider {
    if (provider.protocol === "chatgpt") {
      const model = provider.catalog?.find((entry) => entry.id === provider.model);
      if (model) return new ChatGptPlanProvider(model, (rejected) => this.chatGpt.token(provider.id, rejected), provider.id);
      return unavailableChatGpt(provider.model, "This model is no longer available on this ChatGPT connection. Choose another model.");
    }
    if (provider.protocol === "mock") return new MockProvider(provider.model || "mock-chorux-1");
    const preset = findPreset(provider.presetId);
    const key = this.keyForProvider(provider);
    if (preset?.requiresKey && !key) {
      throw new Error(`${provider.label} requires an API key`);
    }
    const signature = JSON.stringify({
      protocol: provider.protocol, baseUrl: provider.baseUrl ?? preset?.baseUrl ?? "",
      model: provider.model, key: key ? createHash("sha256").update(key).digest("hex") : "local", profile: this.profile(provider),
    });
    const cacheKey = `${provider.id}\0${provider.model}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.signature === signature) return cached.provider;

    const built = createProvider({
      provider: provider.protocol,
      model: provider.model,
      apiKey: key ?? "local",
      baseUrl: provider.baseUrl ?? preset?.baseUrl,
      apiMode: provider.apiMode,
      profile: this.profile(provider),
    });
    this.cache.set(cacheKey, { signature, provider: built });
    return built;
  }

  /**
   * Returns ordered vision-capable providers for visual-analysis handoff when an active
   * text-only model encounters images, preferring fast vision models on the session's own connection.
   */
  visionCandidates(options: {
    sessionSettings?: ProviderSettings;
    preferredRoutes?: Array<{ providerId?: string; model: string }>;
    allowedConnections?: readonly string[] | null;
    excludeScope?: string;
    limit?: number;
  } = {}): VisionCandidate[] {
    const { sessionSettings, preferredRoutes = [], allowedConnections, excludeScope, limit = 6 } = options;
    const enabled = this.settings.providers.filter((p) => p.enabled);
    const orderedConnections: ProviderSettings[] = [];
    const seenConn = new Set<string>();
    const addConn = (p?: ProviderSettings) => {
      if (!p || !p.enabled || seenConn.has(p.id)) return;
      if (p.protocol === "mock" && sessionSettings?.protocol !== "mock") return;
      if (allowedConnections && !allowedConnections.includes(p.id)) return;
      seenConn.add(p.id);
      orderedConnections.push(p);
    };

    addConn(sessionSettings);
    if (sessionSettings) {
      for (const fb of this.approvedFallbacks(sessionSettings)) addConn(fb);
    }
    addConn(this.currentProviderSettings());
    for (const p of enabled) addConn(p);

    const out: VisionCandidate[] = [];
    const seenScopes = new Set<string>();

    for (const conn of orderedConnections) {
      if (conn.protocol === "chatgpt" && !conn.catalog?.length) continue;
      const preset = findPreset(conn.presetId);
      if (preset?.requiresKey && !this.keyForProvider(conn) && conn.protocol !== "chatgpt") continue;

      const explicitModels = new Set<string>();
      const candidateSet = new Set<string>();
      for (const route of preferredRoutes) {
        const matches = route.providerId ? route.providerId === conn.id : conn.id === this.settings.defaultProviderId;
        if (matches && route.model) {
          explicitModels.add(route.model);
          candidateSet.add(route.model);
        }
      }
      if (conn.model) {
        explicitModels.add(conn.model);
        candidateSet.add(conn.model);
      }
      for (const m of conn.models ?? []) {
        explicitModels.add(m);
        candidateSet.add(m);
      }
      if (conn.protocol === "chatgpt") {
        for (const entry of conn.catalog ?? []) {
          explicitModels.add(entry.id);
          candidateSet.add(entry.id);
        }
      } else {
        for (const m of preset?.models ?? []) candidateSet.add(m);
      }

      const ranked = [...candidateSet].sort((a, b) => {
        const rDiff = visionModelRank(a) - visionModelRank(b);
        if (rDiff !== 0) return rDiff;
        const aDefault = a === conn.model ? 0 : explicitModels.has(a) ? 1 : 2;
        const bDefault = b === conn.model ? 0 : explicitModels.has(b) ? 1 : 2;
        return aDefault - bDefault;
      });

      for (const model of ranked) {
        const candidateSettings = model === conn.model ? conn : { ...conn, model };
        const profile = this.profile(candidateSettings);
        if (profile.images !== "supported" || profile.scope === excludeScope) continue;
        if (!explicitModels.has(model) && profile.source !== "catalog") continue;
        if (this.storage.getKV<boolean>(`model-vision-unsupported:${profile.scope}`, false)) continue;
        if (seenScopes.has(profile.scope)) continue;
        try {
          const provider = this.buildProvider(candidateSettings);
          seenScopes.add(profile.scope);
          out.push({ provider, settings: candidateSettings, connection: conn.label });
          if (out.length >= limit) return out;
        } catch {
          // Skip unbuildable candidate and try the next one.
        }
      }
    }
    return out;
  }

  // Keep the transcript on the exact same configured connection. Never add a
  // paid target or a contributor model. Require a successful tool round trip.
  botProvider(settings: ProviderSettings, model: string, economy: boolean, failed: Set<string>): LlmProvider {
    const build = (model: string) => this.buildProvider({ ...settings, model });
    const free = "subq-savant-1.4-free";
    const endpoint = settings.baseUrl ?? findPreset(settings.presetId)?.baseUrl ?? "";
    if (settings.protocol !== "openai" || !/^https:\/\/opencode\.ai\/(?:zen\/(?:go\/)?v1|inference\/(?:go\/)?openai\/v1)\/?$/.test(endpoint)
      || !settings.models.includes(free) || process.env.OPENCODE_DISABLE_FREE_MODELS === "1") return build(model);
    const candidate = build(free);
    if (!candidate.profile?.verifiedAt || candidate.profile.tools !== "supported") return build(model);
    // The catalog advertises the full 4M context as output. Keep bot responses bounded.
    const maxOutput = Math.min(8192, candidate.profile.maxOutput ?? 8192);
    const reserve: LlmProvider = {
      id: candidate.id, model: free, supportsVision: candidate.supportsVision,
      profile: { ...candidate.profile, maxOutput },
      stream: request => candidate.stream({ ...request, maxTokens: Math.min(maxOutput, request.maxTokens ?? maxOutput) }),
    };
    const key = settings.id + "\0" + model;
    if (model === free || failed.has(key) || model === "muse-ember-1.1-free" || (economy && model === "deepseek-v4.1-flash")) return reserve;
    const primary = build(model);
    const route = new FallbackProvider([
      { provider: primary, label: settings.label + " / " + model, connectionId: settings.id },
      { provider: reserve, label: settings.label + " / " + free, connectionId: settings.id, freeBackup: true },
    ]);
    return {
      id: route.id, model: route.model, profile: route.profile, supportsVision: route.supportsVision,
      async *stream(request) {
        // Engine retries within the same turn reuse this instance.
        if (failed.has(key)) {
          const retry = fallbackRequest(reserve, request);
          if (!retry) throw new ProviderFailure("invalid_request", "The fallback model cannot accept this request.");
          request.onProviderAttempt?.(reserve, settings.label + " / " + free, settings.id);
          yield* reserve.stream({ ...retry, chatGptReasoning: undefined, messages: retry.messages.map(m => ({
            ...m, content: m.content.filter(p => p.type !== "thinking" || p.providerScope === reserve.profile?.scope),
          })).filter(m => m.content.length) });
          return;
        }
        yield* route.stream({ ...request, onDegraded(info) {
          failed.add(key);
          request.onDegraded?.(info);
        } });
      },
    };
  }

  fallbackProvider(settings: ProviderSettings, model: string, allowed?: readonly string[]): LlmProvider {
    if (settings.protocol === "chatgpt" || settings.protocol === "mock") return this.buildProvider({ ...settings, model });
    const primary = this.buildProvider({ ...settings, model });
    const backups = this.approvedFallbacks(settings).flatMap((target) => {
      if (allowed && !allowed.includes(target.id)) return [];
      try { return [{ provider: this.buildProvider(target), label: target.label, connectionId: target.id }]; }
      catch { return []; }
    });
    return new FallbackProvider([{ provider: primary, label: settings.label, connectionId: settings.id }, ...backups]);
  }

  async save(input: SettingsInput): Promise<PublicSettings> {
    const existing = new Map(this.settings.providers.map((p) => [p.id, p]));
    let providers: ProviderSettings[];
    if (Array.isArray(input.providers)) {
      const seen = new Set<string>();
      providers = input.providers.map((raw) => {
        const merged = this.mergeProvider(raw, existing);
        if (seen.has(merged.id) && merged.protocol === "chatgpt") throw new Error("Duplicate ChatGPT connection.");
        if (seen.has(merged.id)) merged.id = `${merged.presetId}_${id("p").slice(-6)}`;
        seen.add(merged.id);
        return merged;
      });
    } else {
      providers = this.settings.providers;
    }
    if (!providers.length) throw new Error("At least one provider is required");
    const enabled = providers.filter((p) => p.enabled);
    if (!enabled.length) throw new Error("Enable at least one provider");

    for (const p of enabled) {
      const preset = findPreset(p.presetId);
      if (!p.model.trim()) throw new Error(`${p.label}: choose a model`);
      if (p.protocol === "openai" && !p.baseUrl && !preset?.baseUrl) {
        throw new Error(`${p.label}: a base URL is required for an OpenAI-compatible endpoint`);
      }
    }
    if (input.providers) {
      for (const [index, source] of providers.entries()) {
        const selected = input.providers[index]?.fallbackProviderIds;
        if (selected === undefined) continue;
        if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string")) throw new Error("Invalid fallback connection list.");
        if ((source.protocol === "mock" || source.protocol === "chatgpt") && selected.length) throw new Error("This connection has no fallback routes.");
        source.fallbackRoutes = [...new Set(selected)].map((id) => {
          const target = providers.find((provider) => provider.id === id && provider.enabled);
          if (!target || target.id === source.id || target.protocol === "chatgpt" || target.protocol === "mock") {
            throw new Error("Select another enabled API connection as a fallback.");
          }
          return { id, scope: this.profile(target).scope };
        });
      }
    }
    const requestedDefault = input.defaultProviderId ?? this.settings.defaultProviderId;
    const defaultProviderId = providers.some((p) => p.id === requestedDefault && p.enabled)
      ? requestedDefault
      : enabled[0]?.id ?? providers[0].id;

    const efforts: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];
    const nextIds = new Set(providers.map((p) => p.id));
    for (const prev of existing.values()) {
      if (!nextIds.has(prev.id)) {
        if (this.secretStore.platform === "darwin" && prev.protocol !== "chatgpt") {
          await this.secretStore.delete(providerKeyAccount(prev.id)).catch(() => undefined);
        }
        this.secrets.delete(prev.id);
      }
    }
    for (let index = 0; index < providers.length; index++) {
      const provider = providers[index];
      const raw = input.providers?.[index];
      if (raw?.apiKey && !raw?.clearKey) registerSecretValue(raw.apiKey);
      if (this.secretStore.platform === "darwin" && provider.protocol !== "chatgpt") {
        const account = providerKeyAccount(provider.id);
        if (raw?.clearKey) {
          await this.secretStore.delete(account);
          this.secrets.delete(provider.id);
        } else if (raw?.apiKey !== undefined) {
          await this.secretStore.set(account, raw.apiKey);
          this.secrets.set(provider.id, raw.apiKey);
        }
        provider.apiKey = undefined;
      }
    }
    this.settings = {
      providers,
      defaultProviderId,
      defaultEffort: input.defaultEffort && efforts.includes(input.defaultEffort)
        ? input.defaultEffort : this.settings.defaultEffort,
      maxConcurrent: Math.max(1, Math.min(64, Number(input.maxConcurrent ?? this.settings.maxConcurrent) || 4)),
    };
    this.cache.clear();
    this.persist();
    return this.public();
  }

  private mergeProvider(raw: ProviderInput, existing: Map<string, ProviderSettings>): ProviderSettings {
    const ex = raw.id ? existing.get(raw.id) : undefined;
    const presetId = raw.presetId ?? ex?.presetId ?? "custom";
    const preset = findPreset(presetId);
    if (presetId === "chatgpt" || raw.protocol === "chatgpt" || ex?.protocol === "chatgpt") {
      const connectionId = raw.id ?? "chatgpt";
      if (!isChatGptConnection(connectionId)) throw new Error("Invalid ChatGPT connection.");
      const catalog = ex?.protocol === "chatgpt" ? ex.catalog ?? [] : [];
      const model = catalog.find((entry) => entry.id === (raw.model || ex?.model)) ?? catalog[0];
      if (raw.enabled && !model) throw new Error("Sign in with ChatGPT and load the available models first.");
      return {
        id: connectionId, presetId: "chatgpt", protocol: "chatgpt", label: raw.label || ex?.label || "ChatGPT",
        models: catalog.map((entry) => entry.id), catalog,
        model: model?.id ?? "", modelLabel: model?.label,
        enabled: Boolean(model && (raw.enabled ?? ex?.enabled ?? true)),
      };
    }
    if (raw.wireOverride != null && raw.wireOverride !== "deepseek" && raw.wireOverride !== "compatible") {
      throw new Error("Unknown provider wire profile.");
    }
    const protocol = raw.protocol ?? ex?.protocol ?? preset?.protocol ?? "openai";
    if (!["anthropic", "openai", "gemini", "mock"].includes(protocol)) throw new Error("Unknown provider protocol.");
    const apiKey = raw.clearKey ? undefined : raw.apiKey !== undefined ? raw.apiKey : ex?.apiKey;
    return {
      id: raw.id ?? ex?.id ?? `${presetId}_${id("p").slice(-6)}`,
      presetId,
      label: raw.label ?? ex?.label ?? preset?.label ?? "Custom provider",
      protocol,
      baseUrl: raw.baseUrl !== undefined ? raw.baseUrl || undefined : ex?.baseUrl ?? preset?.baseUrl,
      apiKey,
      model: raw.model ?? ex?.model ?? preset?.defaultModel ?? "",
      modelLabel: raw.modelLabel ?? ex?.modelLabel,
      models: raw.models ?? ex?.models ?? preset?.models ?? [],
      enabled: raw.enabled ?? ex?.enabled ?? true,
      contextWindow: Number(raw.contextWindow ?? ex?.contextWindow) > 0
        ? Number(raw.contextWindow ?? ex?.contextWindow) : undefined,
      apiMode: raw.apiMode ?? ex?.apiMode,
      wireOverride: raw.wireOverride === null ? undefined : raw.wireOverride ?? ex?.wireOverride,
      fallbackRoutes: ex?.fallbackRoutes,

    };
  }

  async startChatGpt(connectionId: string) {
    const existing = this.settings.providers.find((provider) => provider.id === connectionId);
    if (existing && existing.protocol !== "chatgpt") throw new Error("This connection ID is already in use.");
    await this.chatGpt.start(connectionId);
    if (!this.settings.providers.some((provider) => provider.id === connectionId)) {
      const provider = this.mergeProvider({ id: connectionId, presetId: "chatgpt", enabled: false }, new Map());
      this.settings = { ...this.settings, providers: [...this.settings.providers, provider] };
      this.persist();
    }
  }

  async refreshChatGpt(connectionId: string): Promise<PublicSettings> {
    const catalog = await this.chatGpt.models(connectionId);
    const existing = this.settings.providers.find((provider) => provider.id === connectionId);
    if (existing && existing.protocol !== "chatgpt") throw new Error("This connection ID is already in use.");
    const model = catalog.find((entry) => entry.id === existing?.model) ?? catalog[0];
    const provider: ProviderSettings = {
      id: connectionId, presetId: "chatgpt", protocol: "chatgpt", label: existing?.label || "ChatGPT",
      model: model?.id ?? "", modelLabel: model?.label, models: catalog.map((entry) => entry.id), catalog,
      enabled: Boolean(model && (existing?.enabled || !existing?.model)),
    };
    const providers = existing
      ? this.settings.providers.map((item) => item.id === connectionId ? provider : item)
      : [...this.settings.providers, provider];
    this.settings = this.normalize({ ...this.settings, providers });
    this.persist();
    return this.public();
  }

  /* --------------------------- test / models --------------------------- */

  private effective(raw: ProviderInput): ProviderSettings {
    const ex = raw.id ? this.settings.providers.find((p) => p.id === raw.id) : undefined;
    return this.mergeProvider(raw, new Map(ex ? [[ex.id, ex]] : []));
  }

  private keyFor(raw: ProviderInput, effective: ProviderSettings): string | undefined {
    return raw.apiKey !== undefined && !raw.clearKey ? raw.apiKey : this.keyForProvider(effective);
  }

  async probeModel(raw: ProviderInput, signal?: AbortSignal): Promise<ModelProfile> {
    const effective = this.effective(raw);
    if (effective.protocol === "mock") throw new Error("Select an API model to check tool calling.");
    const profile = this.profile(effective);
    const key = this.keyFor(raw, effective);
    const provider = effective.protocol === "chatgpt" ? this.buildProvider(effective) : createProvider({
      provider: effective.protocol,
      model: effective.model,
      apiKey: key ?? "local",
      baseUrl: effective.baseUrl ?? findPreset(effective.presetId)?.baseUrl,
      apiMode: effective.apiMode,
      profile,
    });
    const marker = "chorux-tool-round-trip";
    const proof = id("proof");
    const request: LlmRequest = {
      systemStatic: "This is a synthetic test for tool calling. Call Confirm with marker \"chorux-tool-round-trip\". After receiving its result, repeat its content exactly.",
      systemDynamic: "",
      messages: [{ role: "user", content: [{ type: "text", text: "Confirm the connection." }] }],
      tools: [{ name: "Confirm", description: "Confirm the synthetic connection check.", inputSchema: {
        type: "object", properties: { marker: { type: "string" } }, required: ["marker"], additionalProperties: false,
      } }],
      effort: "standard", thinkingBudget: 0, maxTokens: 512, signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    };
    let call: Extract<LlmStreamEvent, { type: "tool_call" }> | undefined;
    let terminal = false;
    let nativeParts: LlmRequest["messages"][number]["content"] | undefined;
    const replay: Array<Extract<LlmRequest["messages"][number]["content"][number], { type: "thinking" }>> = [];
    for await (const event of provider.stream(request)) {
      if (event.type === "native_parts") nativeParts = event.parts;
      if (event.type === "thinking_delta") {
        const last = replay.at(-1);
        if (last && !last.signature) last.text += event.text;
        else replay.push({ type: "thinking", text: event.text, providerScope: profile.scope });
      }
      if (event.type === "thinking_signature") {
        const last = replay.at(-1);
        if (last && !last.signature) last.signature = event.signature;
        else replay.push({ type: "thinking", text: "", signature: event.signature, providerScope: profile.scope });
      }
      if (event.type === "tool_call") {
        if (call) throw new Error("The model returned more than one call for the connection check.");
        call = event;
      } else if (event.type === "done") terminal = !["length", "incomplete", "max_tokens", "content_filter"].includes(event.stopReason);
    }
    if (!terminal || !call || call.name !== "Confirm" || (call.input as { marker?: unknown } | null)?.marker !== marker) {
      throw new Error("The model did not complete the synthetic tool call.");
    }
    // Replay the provider state generated by the first request on the same connection.
    request.messages.push({
      role: "assistant", content: nativeParts ?? [...replay, { type: "tool_call", id: call.id, name: call.name, input: call.input }],
    }, { role: "user", content: [{ type: "tool_result", id: call.id, name: call.name, content: proof }] });
    let answer = "";
    terminal = false;
    for await (const event of provider.stream(request)) {
      if (event.type === "text_delta") answer += event.text;
      if (event.type === "done") terminal = !["length", "incomplete", "max_tokens"].includes(event.stopReason);
    }
    if (!terminal || answer.trim() !== proof) throw new Error("The model did not use the synthetic tool result.");
    this.storage.setKV(`model-probe:${profile.scope}`, { toolRoundTripAt: Date.now() });
    for (const key of this.cache.keys()) if (key.startsWith(`${effective.id}\0`)) this.cache.delete(key);
    return this.profile(effective);
  }

  async testProvider(raw: ProviderInput): Promise<ProviderTestResult> {
    const started = Date.now();
    const effective = this.effective(raw);
    if (effective.protocol === "chatgpt") {
      try {
        const models = await this.chatGpt.models(effective.id);
        return { ok: true, latencyMs: Date.now() - started, models: models.map((model) => model.id) };
      } catch (err) {
        return { ok: false, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (effective.protocol === "mock") {
      return { ok: true, latencyMs: Date.now() - started, models: ["mock-chorux-1"] };
    }
    const key = this.keyFor(raw, effective);
    const preset = findPreset(effective.presetId);
    if (preset?.requiresKey && !key) {
      return { ok: false, latencyMs: Date.now() - started, error: "API key is required" };
    }
    const base = (effective.baseUrl ?? preset?.baseUrl ?? "").replace(/\/+$/, "");
    if (!base) return { ok: false, latencyMs: Date.now() - started, error: "Base URL is required" };
    try {
      const isGeminiNative = effective.protocol === "gemini";
      const isGoogleOpenAi = effective.protocol === "openai" && base.includes("generativelanguage.googleapis.com");
      const url = isGeminiNative
        ? `${base}/models?pageSize=1000`
        : isGoogleOpenAi
          ? "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
          : effective.protocol === "anthropic"
            ? `${base}/v1/models`
            : `${base}/models`;
      const headers: Record<string, string> = { accept: "application/json" };
      if (key) {
        if (effective.protocol === "anthropic") headers["x-api-key"] = key;
        else if (isGeminiNative || isGoogleOpenAi) headers["x-goog-api-key"] = key;
        else headers.authorization = `Bearer ${key}`;
      }
      if (effective.protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
      let res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), ...(isGeminiNative || isGoogleOpenAi ? { redirect: "error" } : {}) });
      if (!res.ok && isGoogleOpenAi) {
        // Retry against OpenAI-compatible URL if direct v1beta catalog was rejected (e.g., proxy/custom gateway).
        res = await fetch(`${base}/models`, {
          headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          signal: AbortSignal.timeout(15_000),
        });
      }
      if (!res.ok) {
        let errDetail = "";
        if (isGeminiNative || isGoogleOpenAi) {
          const errJson = await res.json().catch(() => null) as { error?: { message?: string } } | null;
          if (typeof errJson?.error?.message === "string") errDetail = errJson.error.message.slice(0, 240);
        } else {
          errDetail = (await res.text().catch(() => "")).slice(0, 240);
        }
        return {
          ok: false, latencyMs: Date.now() - started,
          error: `HTTP ${res.status} from ${url}${errDetail ? `: ${errDetail}` : ""}`,
        };
      }
      const data = await res.json().catch(() => null) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      } | null;
      if (isGeminiNative && !Array.isArray(data?.models)) {
        return { ok: false, latencyMs: Date.now() - started, error: "Gemini returned an invalid model catalog." };
      }
      const rawModels = Array.isArray(data?.models)
        ? data.models.filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
          .map((m) => m.name?.replace(/^models\//, "")).filter((name): name is string => Boolean(name))
        : (data?.data ?? []).map((m) => m.id).filter((name): name is string => Boolean(name));
      const models = (isGeminiNative || isGoogleOpenAi)
        ? filterAndSortGeminiModels(rawModels)
        : rawModels;
      return {
        ok: true,
        latencyMs: Date.now() - started,
        models: models.length || isGeminiNative ? models.slice(0, 500) : preset?.models,
      };
    } catch (err) {
      return {
        ok: false, latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listModels(raw: ProviderInput): Promise<string[]> {
    const result = await this.testProvider(raw);
    if (!result.ok) {
      const effective = this.effective(raw);
      const hasKey = Boolean(this.keyFor(raw, effective));
      const preset = findPreset(raw.presetId ?? "custom");
      if (!hasKey && preset?.models.length) return preset.models;
      throw new Error(result.error ?? "Could not list models");
    }
    const models = result.models ?? [];
    if (models.length && raw.id) {
      const saved = this.settings.providers.find((p) => p.id === raw.id);
      if (saved) {
        saved.models = [...models];
        this.persist();
      }
    }
    return models;
  }

  /** Fetch live models for a saved provider connection and persist them in settings. */
  async refreshProviderModels(id: string): Promise<string[]> {
    const saved = this.settings.providers.find((p) => p.id === id);
    if (!saved) throw new Error("Provider not found");
    return this.listModels(saved);
  }

  /* ---------------------------- OpenCode import ------------------------ */

  async importOpenCode(): Promise<{ imported: string[]; skipped: string[]; path: string }> {
    if (!existsSync(this.authPath)) {
      return { imported: [], skipped: [], path: this.authPath };
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(this.authPath, "utf8")) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Cannot read OpenCode auth: ${err instanceof Error ? err.message : String(err)}`);
    }
    const imported: string[] = [];
    const skipped: string[] = [];
    const existing = new Map(this.settings.providers.map((p) => [p.id, p]));

    for (const [providerId, value] of Object.entries(raw)) {
      const auth = value as { type?: string; key?: string } | undefined;
      if (!auth || typeof auth.key !== "string" || !auth.key) { skipped.push(providerId); continue; }
      const preset = findPreset(providerId);
      if (preset?.protocol === "chatgpt") { skipped.push(providerId); continue; }
      const already = [...existing.values()].find((p) => p.presetId === providerId);
      if (already) {
        if (!this.keyForProvider(already)) {
          existing.set(already.id, { ...already, apiKey: auth.key });
          imported.push(already.id);
        } else skipped.push(providerId);
        continue;
      }
      if (preset) {
        const provider: ProviderSettings = {
          id: `${preset.id}_${id("p").slice(-6)}`,
          presetId: preset.id,
          label: preset.label,
          protocol: preset.protocol,
          baseUrl: preset.baseUrl,
          apiKey: auth.key,
          model: preset.defaultModel,
          modelLabel: preset.defaultModel,
          models: preset.models,
          enabled: true,
        };
        existing.set(provider.id, provider);
        imported.push(provider.id);
      } else {
        const provider: ProviderSettings = {
          id: `opencode_${providerId}`,
          presetId: "custom",
          label: `${providerId} (OpenCode)`,
          protocol: "openai",
          apiKey: auth.key,
          model: "",
          models: [],
          enabled: false,
        };
        existing.set(provider.id, provider);
        imported.push(provider.id);
      }
    }
    if (imported.length) {
      const firstImported = imported.find((providerId) => existing.get(providerId)?.enabled)
        ?? imported.find((providerId) => existing.get(providerId)?.presetId !== "custom");
      const currentDefault = this.settings.providers.find((p) => p.id === this.settings.defaultProviderId);
      const nextDefault = currentDefault?.presetId === "mock" && firstImported
        ? firstImported
        : this.settings.defaultProviderId;
      this.settings = this.normalize({
        ...this.settings,
        providers: [...existing.values()],
        defaultProviderId: nextDefault,
      });
      this.cache.clear();
      if (this.secretStore.platform === "darwin") {
        for (const providerId of imported) {
          const provider = this.settings.providers.find((item) => item.id === providerId);
          if (!provider?.apiKey) continue;
          registerSecretValue(provider.apiKey);
          await this.secretStore.set(providerKeyAccount(provider.id), provider.apiKey);
          this.secrets.set(provider.id, provider.apiKey);
          provider.apiKey = undefined;
        }
      }
      this.persist();
    }
    return { imported, skipped, path: this.authPath };
  }

  /**
   * Resolve a real-time voice API credential server-side so user keys never leave Bun.
   * Prefers enabled connections, falling back to any configured connection with a non-local key.
   */
  resolveVoiceCredential(kind: "gemini" | "openai"): {
    apiKey: string;
    providerId: string;
    label: string;
    baseUrl?: string;
  } | null {
    const ordered = [
      ...this.settings.providers.filter((p) => p.enabled),
      ...this.settings.providers.filter((p) => !p.enabled),
    ];
    for (const p of ordered) {
      const matches = kind === "gemini"
        ? p.protocol === "gemini" || p.presetId === "gemini"
        : p.protocol === "openai" && (!p.baseUrl || /api\.openai\.com/i.test(p.baseUrl));
      if (!matches) continue;
      const key = this.keyForProvider(p)?.trim();
      if (!key || key === "local") continue;
      return { apiKey: key, providerId: p.id, label: p.label, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) };
    }
    return null;
  }

  /**
   * Pick the fastest configured streaming LLM for live voice turns (prefers OpenCode Flash models
   * when enabled, falling back cleanly to the caller's session provider).
   */
  resolveFastVoiceProvider(fallback: LlmProvider): LlmProvider {
    if (fallback.id === "mock") return fallback;
    const preferredModels = [
      "deepseek-v4.1-flash",
      "glm-5.3-flash",
      "deepseek-v4.1-flash-free",
      "mimo-v2.6-flash-free",
      "nemotron-3.5-lightning-free",
      "gemini-4-argon",
    ];
    const openCodeConnections = this.settings.providers.filter(
      (p) => p.enabled && (p.presetId === "opencode-go" || p.presetId === "opencode"),
    );
    // Prefer opencode-go (paid/supported) before free-tier preset.
    openCodeConnections.sort((a, b) => (a.presetId === "opencode-go" ? 0 : 1) - (b.presetId === "opencode-go" ? 0 : 1));
    for (const conn of openCodeConnections) {
      const key = this.keyForProvider(conn)?.trim();
      if (!key && conn.presetId === "opencode-go") continue;
      for (const model of preferredModels) {
        if (!conn.models.includes(model)) continue;
        // Skip free-tier OpenCode chat models if disabled by env.
        if (model.endsWith("-free") && process.env.OPENCODE_DISABLE_FREE_MODELS === "1") continue;
        try {
          return this.buildProvider({ ...conn, model });
        } catch {
          /* try next candidate */
        }
      }
    }
    return fallback;
  }
}
