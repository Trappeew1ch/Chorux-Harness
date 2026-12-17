import type { Effort } from "@chorux/core";
import type { ModelProfile, WireOverride } from "./model-profile";
import type { ChatGptModel } from "./chatgpt-models";

export type ProviderProtocol = "anthropic" | "openai" | "gemini" | "chatgpt" | "mock";

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl?: string;
  defaultModel: string;
  models: string[];
  envKeys: string[];
  requiresKey: boolean;
  local?: boolean;
  docs?: string;
}

/**
 * Curated provider presets. The OpenCode gateway is first-class: it exposes an
 * OpenAI-compatible endpoint and a large model catalogue.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "chatgpt", label: "ChatGPT", protocol: "chatgpt",
    defaultModel: "", models: [], envKeys: [], requiresKey: false,
    docs: "https://developers.openai.com/siwc/token-sharing-open-source/",
  },
  {
    id: "opencode", label: "OpenCode", protocol: "openai",
    baseUrl: "https://opencode.ai/zen/v1",
    defaultModel: "deepseek-v4.1-flash-free",
    models: [
      "deepseek-v4.1-flash-free", "big-pickle", "mimo-v2.6-flash-free",
      "iceman-free", "flint-40b-free", "nemotron-3.5-super-vl-free",
      "jev-1.13-free", "nemotron-3.5-lightning-free", "hy4-flash-free",
      "seaglass-alpha-free", "subq-savant-1.4-free", "muse-ember-1.1-free",
      "beam-free", "longcat-2.5-free", "tidepool-alpha-free",
      "deepseek-v4.1-flash", "deepseek-v4-flash", "glm-5.1", "glm-5.3-flash",
      "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-5", "gpt-5-codex",
      "gpt-5.4-mini", "gemini-4-argon", "gemini-4-carbon",
    ],
    envKeys: ["OPENCODE_API_KEY", "OPENCODE_ZEN_API_KEY"],
    requiresKey: false,
    docs: "https://opencode.ai/v2/docs/console/models/",
  },
  {
    id: "opencode-go", label: "OpenCode Go", protocol: "openai",
    baseUrl: "https://opencode.ai/zen/go/v1",
    defaultModel: "deepseek-v4.1-flash",
    models: [
      "deepseek-v4.1-flash", "deepseek-v4-pro", "glm-5.3", "glm-5.3-flash",
      "claude-haiku-5-5", "gpt-6-luna", "gpt-5.6-luna", "gemini-4-argon",
      "kimi-k3", "qwen3.8-max", "iceman-contributor-free", "subq-savant-1.4-free",
    ],
    envKeys: ["OPENCODE_API_KEY", "OPENCODE_ZEN_API_KEY"],
    requiresKey: true,
    docs: "https://opencode.ai/v2/docs/console/models/",
  },
  {
    id: "anthropic", label: "Anthropic", protocol: "anthropic",
    defaultModel: "claude-sonnet-5",
    models: [
      "claude-sonnet-5", "claude-opus-4-5", "claude-opus-4-8", "claude-haiku-4-5",
      "claude-sonnet-4-5", "claude-fable-5", "claude-opus-5",
    ],
    envKeys: ["ANTHROPIC_API_KEY"],
    requiresKey: true,
    docs: "https://docs.anthropic.com/en/docs/about-claude/models",
  },
  {
    id: "openai", label: "OpenAI", protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4",
    models: [
      "gpt-5.4", "gpt-5.4-mini", "gpt-5.6", "gpt-5", "gpt-5-mini",
      "gpt-4.1", "o4-mini", "o1",
    ],
    envKeys: ["OPENAI_API_KEY"],
    requiresKey: true,
    docs: "https://platform.openai.com/docs/models",
  },
  {
    id: "openrouter", label: "OpenRouter", protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-5.4-mini",
    models: [
      "openai/gpt-5.4-mini", "openai/gpt-5", "anthropic/claude-sonnet-5",
      "deepseek/deepseek-v4.1-flash", "google/gemini-2.5-pro", "qwen/qwen3-coder",
    ],
    envKeys: ["OPENROUTER_API_KEY"],
    requiresKey: true,
    docs: "https://openrouter.ai/models",
  },
  {
    id: "deepseek", label: "DeepSeek", protocol: "openai",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-v4-flash",
    models: ["deepseek-v4-flash", "deepseek-v4-pro", "deepseek-flash", "deepseek-chat", "deepseek-reasoner"],
    envKeys: ["DEEPSEEK_API_KEY"],
    requiresKey: true,
    docs: "https://api-docs.deepseek.com/",
  },
  {
    id: "google", label: "Google Gemini", protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-4-hydrogen",
    models: [
      "gemini-4-hydrogen", "gemini-4-carbon", "gemini-3.8-flash",
      "gemini-3-flash-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite",
    ],
    envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    requiresKey: true,
    docs: "https://ai.google.dev/gemini-api/docs/models",
  },
  {
    id: "google-native", label: "Google AI Studio (Gemini Native)", protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: [
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-3.1-pro-preview",
      "gemini-4-hydrogen",
    ],
    envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    requiresKey: true,
    docs: "https://ai.google.dev/gemini-api/docs/generate-content",
  },
  {
    id: "xai", label: "xAI", protocol: "openai",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-4.5",
    models: ["grok-4.5", "grok-4.3", "grok-4.6", "grok-4.7", "grok-4"],
    envKeys: ["XAI_API_KEY"],
    requiresKey: true,
    docs: "https://docs.x.ai/",
  },
  {
    id: "groq", label: "Groq", protocol: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-120b",
    models: ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "qwen/qwen3.8-27b", "llama-3.1-8b-instant"],
    envKeys: ["GROQ_API_KEY"],
    requiresKey: true,
    docs: "https://console.groq.com/docs/models",
  },
  {
    id: "mistral", label: "Mistral", protocol: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-large-latest",
    models: ["mistral-large-latest", "devstral-latest", "codestral-latest", "mistral-small-latest", "ministral-8b-latest"],
    envKeys: ["MISTRAL_API_KEY"],
    requiresKey: true,
    docs: "https://docs.mistral.ai/getting-started/models/",
  },
  {
    id: "togetherai", label: "Together AI", protocol: "openai",
    baseUrl: "https://api.together.xyz/v1",
    defaultModel: "deepseek-ai/DeepSeek-V4.1-Flash",
    models: [
      "deepseek-ai/DeepSeek-V4.1-Flash", "openai/gpt-oss-120b",
      "Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "moonshotai/Kimi-K3",
    ],
    envKeys: ["TOGETHER_API_KEY"],
    requiresKey: true,
    docs: "https://docs.together.ai/docs/serverless-models",
  },
  {
    id: "fireworks-ai", label: "Fireworks AI", protocol: "openai",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    defaultModel: "accounts/fireworks/models/deepseek-v4p1-flash",
    models: [
      "accounts/fireworks/models/deepseek-v4p1-flash",
      "accounts/fireworks/models/kimi-k3",
      "accounts/fireworks/models/glm-5p3",
      "accounts/fireworks/models/minimax-m3",
    ],
    envKeys: ["FIREWORKS_API_KEY"],
    requiresKey: true,
    docs: "https://docs.fireworks.ai/",
  },
  {
    id: "cerebras", label: "Cerebras", protocol: "openai",
    baseUrl: "https://api.cerebras.ai/v1",
    defaultModel: "gpt-oss-120b",
    models: ["gpt-oss-120b", "qwen-3.8-27b"],
    envKeys: ["CEREBRAS_API_KEY"],
    requiresKey: true,
    docs: "https://inference-docs.cerebras.ai/",
  },
  {
    id: "nvidia", label: "NVIDIA NIM", protocol: "openai",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "deepseek-ai/deepseek-v4.1-flash",
    models: [
      "deepseek-ai/deepseek-v4.1-flash", "openai/gpt-oss-120b",
      "moonshotai/kimi-k3", "meta/llama-3.2-90b-vision-instruct",
    ],
    envKeys: ["NVIDIA_API_KEY", "NVIDIA_NIM_API_KEY"],
    requiresKey: true,
    docs: "https://docs.api.nvidia.com/nim/",
  },
  {
    id: "ollama", label: "Ollama (local)", protocol: "openai",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen3-coder:30b",
    models: ["qwen3-coder:30b", "llama3.2", "deepseek-r1", "qwen2.5-coder"],
    envKeys: ["OLLAMA_API_KEY"],
    requiresKey: false,
    local: true,
    docs: "https://ollama.com/",
  },
  {
    id: "lmstudio", label: "LM Studio (local)", protocol: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "qwen/qwen3-coder-30b",
    models: ["qwen/qwen3-coder-30b", "openai/gpt-oss-20b", "qwen/qwen3-30b-a3b-2507"],
    envKeys: ["LMSTUDIO_API_KEY"],
    requiresKey: false,
    local: true,
    docs: "https://lmstudio.ai/docs/app/api/endpoints/openai",
  },
  {
    id: "custom", label: "Custom (OpenAI-compatible)", protocol: "openai",
    defaultModel: "",
    models: [],
    envKeys: ["CUSTOM_API_KEY"],
    requiresKey: false,
    docs: "",
  },
  {
    id: "mock", label: "Offline demo", protocol: "mock",
    defaultModel: "mock-chorux-1",
    models: ["mock-chorux-1"],
    envKeys: [],
    requiresKey: false,
    local: true,
  },
];

export interface ProviderSettings {
  id: string;
  presetId: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  modelLabel?: string;
  models: string[];
  enabled: boolean;
  catalog?: ChatGptModel[];
  /** Optional override when a provider exposes a different window than the catalogue. */
  contextWindow?: number;
  /** OpenAI-compatible wire protocol; omitted keeps Chat Completions. */
  apiMode?: "chat_completions" | "responses";
  wireOverride?: WireOverride;
  fallbackRoutes?: Array<{ id: string; scope: string }>;
}

export interface ChoruxSettings {
  providers: ProviderSettings[];
  defaultProviderId?: string;
  defaultEffort: Effort;
  maxConcurrent: number;
}

export interface PublicProvider extends Omit<ProviderSettings, "apiKey" | "fallbackRoutes"> {
  fallbackProviderIds?: string[];
  profile?: ModelProfile;
  hasKey: boolean;
  requiresKey: boolean;
}

export interface PublicSettings {
  providers: PublicProvider[];
  defaultProviderId?: string;
  defaultEffort: Effort;
  maxConcurrent: number;
}

export const EFFORT_VALUES: Effort[] = ["auto", "standard", "high", "xhigh", "ultracode"];

export function findPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

export function providerFromPreset(preset: ProviderPreset, opts: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    id: opts.id ?? preset.id,
    presetId: preset.id,
    label: opts.label ?? preset.label,
    protocol: opts.protocol ?? preset.protocol,
    baseUrl: opts.baseUrl ?? preset.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model ?? preset.defaultModel,
    modelLabel: opts.modelLabel,
    models: opts.models?.length ? opts.models : [...preset.models],
    enabled: opts.enabled ?? true,
    ...(opts.apiMode ? { apiMode: opts.apiMode } : {}),
  };
}

export function envKeyFor(provider: ProviderSettings, env: Record<string, string | undefined> = process.env): string | undefined {
  if (provider.apiKey) return provider.apiKey;
  const preset = findPreset(provider.presetId);
  for (const key of preset?.envKeys ?? []) {
    if (env[key]) return env[key];
  }
  return undefined;
}

export function publicProvider(provider: ProviderSettings): PublicProvider {
  const { apiKey, fallbackRoutes: _fallbackRoutes, ...rest } = provider;
  const preset = findPreset(provider.presetId);
  return { ...rest, hasKey: Boolean(apiKey), requiresKey: preset?.requiresKey ?? false };
}

export function publicSettings(settings: ChoruxSettings): PublicSettings {
  return {
    providers: settings.providers.map(publicProvider),
    defaultProviderId: settings.defaultProviderId,
    defaultEffort: settings.defaultEffort,
    maxConcurrent: settings.maxConcurrent,
  };
}

/** Build first-run settings from environment variables. */
export function defaultSettings(env: Record<string, string | undefined> = process.env): ChoruxSettings {
  const forced = env.CHORUX_PROVIDER;
  const providers: ProviderSettings[] = [];

  const add = (preset: ProviderPreset, apiKey?: string, model?: string) => {
    const exists = providers.find((p) => p.presetId === preset.id);
    if (exists) return;
    const baseUrl = forced === preset.id ? env.CHORUX_PROVIDER_BASE_URL?.trim() || undefined : undefined;
    providers.push(providerFromPreset(preset, { apiKey, baseUrl, model: model || preset.defaultModel }));
  };

  if (forced === "mock") {
    add(findPreset("mock")!, undefined, "mock-chorux-1");
  } else {
    const order = [
      forced && forced !== "openai" ? forced : "",
      "opencode", "anthropic", "openai", "openrouter", "deepseek", "google",
      "xai", "groq", "mistral", "togetherai", "fireworks-ai", "cerebras", "nvidia",
    ].filter(Boolean);
    for (const id of order) {
      const preset = findPreset(id);
      if (!preset) continue;
      const key = preset.envKeys.map((k) => env[k]).find(Boolean);
      if (key || (forced === id && preset.local && !preset.requiresKey)) add(preset, key, env.CHORUX_MODEL);
    }
    if (!providers.length && forced === "openai" && env.OPENAI_API_KEY) add(findPreset("openai")!, env.OPENAI_API_KEY, env.CHORUX_MODEL);
    if (!providers.length) add(findPreset("mock")!, undefined, "mock-chorux-1");
  }

  const allowed = new Set<Effort>(["auto", "standard", "high", "xhigh", "ultracode"]);
  const effort = allowed.has((env.CHORUX_EFFORT ?? "auto") as Effort) ? (env.CHORUX_EFFORT as Effort) : "auto";
  return {
    providers,
    defaultProviderId: providers[0]?.id,
    defaultEffort: effort,
    maxConcurrent: Math.max(1, Math.min(64, Number(env.CHORUX_MAX_CONCURRENT ?? 16) || 16)),
  };
}
