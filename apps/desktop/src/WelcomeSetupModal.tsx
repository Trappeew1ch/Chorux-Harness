import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight, Check, Cpu, Download, Eye, EyeOff, KeyRound, Loader2,
  LogIn, MessageCircle, Mic, Monitor, Route, Sparkles, X,
} from "lucide-react";
import { api } from "./api";
import { PixelMark } from "./PixelMark";
import type { ProviderPreset, PublicProvider } from "./types";
import { classNames } from "./util";

export const ONBOARDING_DISMISSED_KEY = "chorux:onboarding-dismissed:v1";

interface Props {
  hasOpenCodeAuth?: boolean;
  onClose: () => void;
  onConnected: () => Promise<void> | void;
  onOpenSettings: () => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

type CardId = "gemini" | "opencode" | "chatgpt" | "anthropic" | "openai" | "openrouter" | "ollama";

const KEY_HELP_URL: Partial<Record<CardId, { label: string; url: string }>> = {
  gemini: { label: "Получить ключ в AI Studio", url: "https://aistudio.google.com/apikey" },
  opencode: { label: "Кабинет OpenCode", url: "https://opencode.ai/v2/docs/console/models/" },
  anthropic: { label: "Ключ в Anthropic Console", url: "https://console.anthropic.com/settings/keys" },
  openai: { label: "Ключ в OpenAI Platform", url: "https://platform.openai.com/api-keys" },
  openrouter: { label: "Ключ в OpenRouter", url: "https://openrouter.ai/keys" },
};

const OTHER_PROVIDERS: Array<{ id: CardId; presetId: string; label: string; hint: string }> = [
  { id: "anthropic", presetId: "anthropic", label: "Anthropic Claude", hint: "Claude Sonnet / Opus" },
  { id: "openai", presetId: "openai", label: "OpenAI API", hint: "GPT + Realtime Voice" },
  { id: "openrouter", presetId: "openrouter", label: "OpenRouter", hint: "Сотни моделей" },
  { id: "ollama", presetId: "ollama", label: "Ollama (локально)", hint: "Без ключа" },
];

export function WelcomeSetupModal({
  hasOpenCodeAuth,
  onClose,
  onConnected,
  onOpenSettings,
  onToast,
}: Props) {
  const [selected, setSelected] = useState<CardId>("gemini");
  const [openCodeTier, setOpenCodeTier] = useState<"opencode" | "opencode-go">("opencode");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [chatGptId, setChatGptId] = useState<string | null>(null);
  const [chatGptStatus, setChatGptStatus] = useState<{ connected: boolean; pending: boolean; email?: string; error?: string } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    void api.settings().then((res) => {
      if (!mounted.current) return;
      setPresets(res.presets ?? []);
      const existingGpt = res.settings.providers.find((p) => p.protocol === "chatgpt");
      if (existingGpt) setChatGptId(existingGpt.id);
    }).catch(() => undefined);
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll ChatGPT OAuth while browser sign-in is pending
  useEffect(() => {
    if (!chatGptId || !chatGptStatus?.pending) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await api.chatGptStatus(chatGptId);
          if (stopped || !mounted.current) return;
          setChatGptStatus(next);
          if (next.connected && !next.pending) {
            window.clearInterval(timer);
            setBusy(true);
            try {
              const { settings } = await api.chatGptModels(chatGptId);
              const updated = settings.providers.find((p) => p.id === chatGptId);
              await api.saveSettings({
                providers: settings.providers.map((p) => p.id === chatGptId ? { ...p, enabled: true } : p),
                defaultProviderId: chatGptId,
              });
              markDismissed();
              onToast(`ChatGPT подключён${updated?.model ? ` · ${updated.model}` : ""}`, "success");
              await onConnected();
              onClose();
            } catch (err) {
              if (mounted.current) setError(err instanceof Error ? err.message : String(err));
            } finally {
              if (mounted.current) setBusy(false);
            }
          }
        } catch (err) {
          if (!stopped && mounted.current) setError(err instanceof Error ? err.message : String(err));
        }
      })();
    }, 1000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatGptId, chatGptStatus?.pending]);

  function markDismissed() {
    try { localStorage.setItem(ONBOARDING_DISMISSED_KEY, "1"); } catch { /* optional */ }
  }

  function dismiss() {
    markDismissed();
    onClose();
  }

  function activePresetId(): string {
    if (selected === "gemini") return "google-native";
    if (selected === "opencode") return openCodeTier;
    return selected;
  }

  function chooseCard(card: CardId) {
    setSelected(card);
    setError("");
    setShowKey(false);
    setApiKey("");
  }

  async function connectApiProvider(presetId: string, requiresKey: boolean) {
    const trimmedKey = apiKey.trim();
    if (requiresKey && !trimmedKey) {
      setError("Вставьте API-ключ, чтобы продолжить.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const currentRes = await api.settings();
      const preset = (currentRes.presets ?? presets).find((p) => p.id === presetId);
      if (!preset) throw new Error(`Провайдер "${presetId}" не найден.`);

      const existing = currentRes.settings.providers.find((p) => p.presetId === presetId && p.protocol !== "mock");
      const id = existing?.id ?? `new_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const draft: PublicProvider = {
        id,
        presetId: preset.id,
        label: preset.label,
        protocol: preset.protocol,
        baseUrl: preset.baseUrl,
        model: existing?.model || preset.defaultModel,
        modelLabel: existing?.modelLabel || existing?.model || preset.defaultModel,
        models: existing?.models?.length ? existing.models : [...preset.models],
        enabled: true,
        hasKey: Boolean(trimmedKey || existing?.hasKey),
        requiresKey: preset.requiresKey,
      };

      const check = await api.testProvider({
        ...draft,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      } as unknown as PublicProvider);
      if (!check.ok) {
        throw new Error(check.error || "Не удалось подключиться. Проверьте ключ.");
      }

      let models = draft.models;
      try {
        const fetched = await api.providerModels({
          ...draft,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        } as unknown as PublicProvider);
        if (fetched.models?.length) models = fetched.models;
      } catch {
        // Keep curated preset models if catalog endpoint is unavailable
      }
      const chosenModel = models.includes(draft.model) ? draft.model : (preset.defaultModel && models.includes(preset.defaultModel) ? preset.defaultModel : models[0] || draft.model);

      const nextProviders = currentRes.settings.providers.some((p) => p.id === id)
        ? currentRes.settings.providers.map((p) => p.id === id ? {
            ...p,
            ...draft,
            models,
            model: chosenModel,
            modelLabel: chosenModel,
            enabled: true,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          } : p)
        : [
            ...currentRes.settings.providers,
            {
              ...draft,
              models,
              model: chosenModel,
              modelLabel: chosenModel,
              enabled: true,
              ...(trimmedKey ? { apiKey: trimmedKey } : {}),
            },
          ];

      await api.saveSettings({
        providers: nextProviders,
        defaultProviderId: id,
      });

      markDismissed();
      onToast(`${preset.label} подключён · ${chosenModel}`, "success");
      await onConnected();
      onClose();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function importOpenCode() {
    setError("");
    setBusy(true);
    try {
      const res = await api.importOpenCode();
      if (!res.imported?.length && !res.provider) {
        throw new Error("Ключи OpenCode не найдены на этом устройстве.");
      }
      markDismissed();
      onToast(`OpenCode импортирован · ${res.model ?? "готово"}`, "success");
      await onConnected();
      onClose();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function startChatGptOAuth() {
    setError("");
    setBusy(true);
    try {
      let targetId = chatGptId;
      if (!targetId) {
        const currentRes = await api.settings();
        const existing = currentRes.settings.providers.find((p) => p.protocol === "chatgpt");
        if (existing) {
          targetId = existing.id;
        } else {
          targetId = `chatgpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
          await api.saveSettings({
            providers: [
              ...currentRes.settings.providers,
              {
                id: targetId,
                presetId: "chatgpt",
                label: "ChatGPT",
                protocol: "chatgpt",
                model: "",
                modelLabel: "",
                models: [],
                enabled: false,
                hasKey: false,
                requiresKey: false,
              },
            ],
            defaultProviderId: currentRes.settings.defaultProviderId ?? targetId,
          });
        }
        setChatGptId(targetId);
      }
      const next = await api.chatGptSignIn(targetId);
      if (mounted.current) setChatGptStatus(next);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const presetId = activePresetId();
  const help = KEY_HELP_URL[selected];
  const isOllama = selected === "ollama";
  const otherMeta = OTHER_PROVIDERS.find((o) => o.id === selected);

  return (
    <div
      className="welcome-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-setup-title"
      onClick={dismiss}
    >
      <section className="welcome-modal" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="welcome-close"
          onClick={dismiss}
          aria-label="Закрыть"
          title="Позже (Esc)"
        >
          <X size={16} />
        </button>

        <header className="welcome-header">
          <div className="welcome-brand">
            <PixelMark size={26} />
            <span className="welcome-pill-tag"><Sparkles size={11} /> Первый запуск</span>
          </div>
          <h2 id="welcome-setup-title">Подключите модель, чтобы начать</h2>
          <p>
            Ключи хранятся локально на вашем устройстве. Выберите один удобный вариант — добавить другие можно в любой момент в настройках.
          </p>
        </header>

        <div className="welcome-cards" role="radiogroup" aria-label="Рекомендуемые провайдеры">
          <button
            type="button"
            className={classNames("welcome-card", "featured", selected === "gemini" && "selected")}
            onClick={() => chooseCard("gemini")}
            role="radio"
            aria-checked={selected === "gemini"}
          >
            <div className="welcome-card-top">
              <span className="welcome-card-icon gemini"><Mic size={16} /></span>
              <span className="welcome-badge accent">Рекомендуем</span>
            </div>
            <strong>Google Gemini</strong>
            <span className="welcome-card-desc">
              Быстрые модели + сразу открывает живой голос <b>Gemini Live</b> и управление экраном <b>Glide</b>.
            </span>
          </button>

          <button
            type="button"
            className={classNames("welcome-card", selected === "opencode" && "selected")}
            onClick={() => chooseCard("opencode")}
            role="radio"
            aria-checked={selected === "opencode"}
          >
            <div className="welcome-card-top">
              <span className="welcome-card-icon opencode"><Route size={16} /></span>
              <span className="welcome-badge">Все модели</span>
            </div>
            <strong>OpenCode</strong>
            <span className="welcome-card-desc">
              Claude, GPT, DeepSeek, Gemini, Kimi и GLM по одному ключу — плюс бесплатные модели Zen.
            </span>
          </button>

          <button
            type="button"
            className={classNames("welcome-card", selected === "chatgpt" && "selected")}
            onClick={() => chooseCard("chatgpt")}
            role="radio"
            aria-checked={selected === "chatgpt"}
          >
            <div className="welcome-card-top">
              <span className="welcome-card-icon chatgpt"><MessageCircle size={16} /></span>
              <span className="welcome-badge">Без ключа</span>
            </div>
            <strong>Подписка ChatGPT</strong>
            <span className="welcome-card-desc">
              Авторизуйтесь напрямую через аккаунт ChatGPT Plus / Pro в браузере без API-ключей.
            </span>
          </button>
        </div>

        <div className="welcome-other-row">
          <span className="welcome-other-label">Или выберите другой:</span>
          <div className="welcome-other-pills">
            {OTHER_PROVIDERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={classNames("welcome-chip", selected === item.id && "selected")}
                onClick={() => chooseCard(item.id)}
              >
                {item.id === "ollama" ? <Monitor size={12} /> : <Cpu size={12} />}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="welcome-action-panel">
          {selected === "chatgpt" ? (
            <div className="welcome-chatgpt-box">
              <div className="welcome-chatgpt-copy">
                <strong>Вход через браузер</strong>
                <span>
                  {chatGptStatus?.pending
                    ? "Ожидаем подтверждения входа в открывшемся окне браузера…"
                    : "Откроется официальная страница входа OpenAI. Модели вашего тарифа подтянутся автоматически."}
                </span>
              </div>
              <button
                type="button"
                className="welcome-submit"
                disabled={busy || Boolean(chatGptStatus?.pending)}
                onClick={() => void startChatGptOAuth()}
              >
                {busy || chatGptStatus?.pending ? <Loader2 size={14} className="spin" /> : <LogIn size={14} />}
                <span>{chatGptStatus?.pending ? "Ждём вход…" : "Войти через ChatGPT"}</span>
              </button>
            </div>
          ) : isOllama ? (
            <div className="welcome-chatgpt-box">
              <div className="welcome-chatgpt-copy">
                <strong>Локальные модели Ollama</strong>
                <span>Подключается к <code>http://localhost:11434</code>. Убедитесь, что Ollama запущен.</span>
              </div>
              <button
                type="button"
                className="welcome-submit"
                disabled={busy}
                onClick={() => void connectApiProvider("ollama", false)}
              >
                {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                <span>Подключить Ollama</span>
              </button>
            </div>
          ) : (
            <div className="welcome-key-form">
              <div className="welcome-key-head">
                <span className="welcome-key-title">
                  <KeyRound size={13} />
                  {selected === "gemini"
                    ? "API-ключ Google AI Studio"
                    : selected === "opencode"
                      ? "API-ключ OpenCode"
                      : `API-ключ ${otherMeta?.label ?? ""}`}
                </span>
                <div className="welcome-key-meta">
                  {selected === "opencode" && (
                    <div className="welcome-tier-toggle" role="group" aria-label="Тариф OpenCode">
                      <button
                        type="button"
                        className={classNames(openCodeTier === "opencode" && "active")}
                        onClick={() => setOpenCodeTier("opencode")}
                      >
                        Zen
                      </button>
                      <button
                        type="button"
                        className={classNames(openCodeTier === "opencode-go" && "active")}
                        onClick={() => setOpenCodeTier("opencode-go")}
                      >
                        Go
                      </button>
                    </div>
                  )}
                  {help && (
                    <a className="welcome-help-link" href={help.url} target="_blank" rel="noreferrer">
                      {help.label} <ArrowUpRight size={12} />
                    </a>
                  )}
                </div>
              </div>

              <div className="welcome-key-row">
                <div className="welcome-input-wrap">
                  <input
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => { setApiKey(e.target.value); if (error) setError(""); }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !busy) void connectApiProvider(presetId, true);
                    }}
                    placeholder={
                      selected === "gemini" ? "AIzaSy..."
                        : selected === "anthropic" ? "sk-ant-..."
                          : selected === "openrouter" ? "sk-or-..."
                            : "sk-..."
                    }
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="welcome-eye-btn"
                    onClick={() => setShowKey((v) => !v)}
                    aria-label={showKey ? "Скрыть ключ" : "Показать ключ"}
                  >
                    {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                <button
                  type="button"
                  className="welcome-submit"
                  disabled={busy || !apiKey.trim()}
                  onClick={() => void connectApiProvider(presetId, true)}
                >
                  {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
                  <span>Подключить</span>
                </button>
              </div>

              {selected === "opencode" && hasOpenCodeAuth && (
                <button
                  type="button"
                  className="welcome-import-btn"
                  disabled={busy}
                  onClick={() => void importOpenCode()}
                >
                  <Download size={13} />
                  <span>Найден локальный OpenCode — импортировать в 1 клик</span>
                </button>
              )}
              {selected === "opencode" && openCodeTier === "opencode" && (
                <button
                  type="button"
                  className="welcome-import-btn"
                  disabled={busy}
                  onClick={() => void connectApiProvider("opencode", false)}
                >
                  <Check size={13} />
                  <span>Попробовать бесплатно без ключа (Zen Free)</span>
                </button>
              )}
            </div>
          )}

          {error && <p className="welcome-error" role="alert">{error}</p>}
        </div>

        <footer className="welcome-footer">
          <button
            type="button"
            className="welcome-link-btn"
            onClick={() => {
              markDismissed();
              onClose();
              onOpenSettings();
            }}
          >
            Открыть все настройки
          </button>
          <button type="button" className="welcome-skip-btn" onClick={dismiss}>
            Позже
          </button>
        </footer>
      </section>
    </div>
  );
}
