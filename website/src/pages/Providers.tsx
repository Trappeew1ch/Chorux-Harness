import { Link } from "react-router-dom";
import { ArrowRight, KeyRound, Plug, Server } from "lucide-react";
import { CodeBlock } from "../components/CodeBlock";
import { ProviderLogo } from "../components/ProviderLogo";
import { PROVIDERS } from "../data/site";
import { PROVIDERS_RU } from "../data/site.ru";
import { useI18n } from "../i18n/I18n";

/* Maps each preset label to its LobeHub icon id. */
const LOGO: Record<string, string> = {
  "OpenCode Zen": "opencode",
  Anthropic: "anthropic",
  OpenAI: "openai",
  OpenRouter: "openrouter",
  DeepSeek: "deepseek",
  "Google Gemini": "gemini",
  xAI: "xai",
  Groq: "groq",
  Mistral: "mistral",
  "Together AI": "together",
  "Fireworks AI": "fireworks",
  Cerebras: "cerebras",
  "NVIDIA NIM": "nvidia",
  Ollama: "ollama",
  "LM Studio": "lmstudio",
  "Custom endpoint": "openai",
  "Offline demo": "openai",
};

const COPY = {
  en: {
    eyebrow: "Providers",
    title: ["Bring a key, a local model, ", "or nothing"],
    lede: "One settings page, one streaming adapter pair, seventeen presets. Chorux stores keys locally, tests the connection, fetches the model list from the provider itself, and imports saved credentials from an existing OpenCode install.",
    cards: [
      {
        t: "Keys stay local",
        d: "Written to SQLite inside a 0700 data directory. The API returns hasKey, never the key. Environment variables work as fallbacks.",
      },
      {
        t: "OpenCode import",
        d: "Reads ~/.local/share/opencode/auth.json, maps known providers, and keeps unknown keys as disabled custom entries instead of dropping them.",
      },
      {
        t: "Local endpoints",
        d: "Ollama and LM Studio are presets, not hacks. No key required, and the mock provider runs a deterministic demo with no network at all.",
      },
    ],
    allTitle: "All presets",
    allLede: "Default model shown. Every preset accepts a different model id and a custom base URL.",
    configure: "Configure",
    threeWays: "Three ways in",
    threeLede:
      "The UI is the normal path. For scripts and CI, settings and keys are also addressable over the local HTTP API and through the environment.",
    envRef: "Installation guide",
    caveat: "Model lists and reasoning levels are provided by the selected connection. Check the provider configuration when a model or feature is unavailable.",
    caveatLabel: "Known limitation:",
    local: "local",
  },
  ru: {
    eyebrow: "Провайдеры",
    title: ["Свой ключ, локальная модель ", "или ничего"],
    lede: "Одна страница настроек, одна пара streaming-адаптеров, набор пресетов. Chorux хранит ключи локально, проверяет соединение, забирает список моделей у самого провайдера и импортирует сохранённые креды из существующей установки OpenCode.",
    cards: [
      {
        t: "Ключи остаются локально",
        d: "Пишутся в SQLite внутри каталога данных с правами 0700. API отдаёт hasKey, но никогда сам ключ. Переменные окружения работают как fallback.",
      },
      {
        t: "Импорт из OpenCode",
        d: "Читает ~/.local/share/opencode/auth.json, распознаёт известных провайдеров, а незнакомые ключи сохраняет отключёнными custom-записями — вместо того чтобы молча выбросить.",
      },
      {
        t: "Локальные эндпоинты",
        d: "Ollama и LM Studio — это пресеты, а не костыли. Ключ не нужен, а mock-провайдер гоняет детерминированное демо вообще без сети.",
      },
    ],
    allTitle: "Все пресеты",
    allLede: "Указана модель по умолчанию. Любой пресет принимает другой id модели и свой base URL.",
    configure: "Настройка",
    threeWays: "Три способа подключиться",
    threeLede:
      "Обычный путь — через UI. Для скриптов и CI настройки и ключи доступны по локальному HTTP API и через переменные окружения.",
    envRef: "Инструкция по установке",
    caveat: "Список моделей и уровней рассуждений зависит от выбранного подключения. Если модель или функция недоступна, проверьте настройки провайдера.",
    caveatLabel: "Известное ограничение:",
    local: "локально",
  },
};

export function Providers() {
  const { ru, href } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const list = ru ? PROVIDERS_RU : PROVIDERS;

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <span className="eyebrow">{c.eyebrow}</span>
          <h1
            className="display"
            style={{ fontSize: "clamp(2.2rem, 5vw, 3.4rem)", marginTop: 14, maxWidth: "18ch" }}
          >
            {c.title[0]}
            <span className="serif">{c.title[1]}</span>
          </h1>
          <p className="lede" style={{ marginTop: 18 }}>
            {c.lede}
          </p>

          <div className="grid g3" style={{ marginTop: 34 }}>
            {c.cards.map((card, i) => {
              const Icon = [KeyRound, Plug, Server][i];
              return (
                <div className="card" key={card.t}>
                  <span className="ico">
                    <Icon size={14} strokeWidth={1.7} />
                  </span>
                  <h3>{card.t}</h3>
                  <p>{card.d}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="sec-head">
            <h2 className="display" style={{ fontSize: "1.9rem" }}>
              {c.allTitle}
            </h2>
            <p className="lede">{c.allLede}</p>
          </div>

          <div className="prov-grid">
            {list.map((p) => (
              <div className="prov" key={p.label}>
                <div className="prov-head">
                  <ProviderLogo id={LOGO[p.label] ?? "openai"} size={17} />
                  <b>{p.label}</b>
                  <span className={`tag${p.local ? " local" : ""}`}>
                    {p.local ? c.local : p.protocol}
                  </span>
                </div>
                <span className="prov-model">{p.defaultModel}</span>
                {p.note ? <p className="prov-note">{p.note}</p> : null}
                <span className="prov-url">{p.baseUrl}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="split">
            <div className="split-copy">
              <span className="eyebrow">{c.configure}</span>
              <h2 className="display" style={{ fontSize: "1.9rem" }}>
                {c.threeWays}
              </h2>
              <p className="lede">{c.threeLede}</p>
              <Link className="link-arrow" to={href("/docs/install")}>
                {c.envRef} <ArrowRight size={13} />
              </Link>
            </div>
            <div className="split-body">
              <CodeBlock
                title="environment fallbacks"
                lines={[
                  "OPENCODE_API_KEY=…",
                  "ANTHROPIC_API_KEY=…",
                  "OPENAI_API_KEY=…",
                  "OPENROUTER_API_KEY=…",
                  "DEEPSEEK_API_KEY=…",
                  "GEMINI_API_KEY=…",
                  "XAI_API_KEY=…",
                ]}
              />
              <CodeBlock
                title="local models"
                lines={[
                  "# Ollama",
                  "http://localhost:11434/v1",
                  "",
                  "# LM Studio",
                  "http://127.0.0.1:1234/v1",
                  "",
                  "# anything else OpenAI-compatible",
                  "http://127.0.0.1:8080/v1",
                ]}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="section tight">
        <div className="wrap">
          <div className="notice">
            <KeyRound size={13} strokeWidth={1.7} />
            <span>
              <b>{c.caveatLabel}</b> {c.caveat}
            </span>
          </div>
        </div>
      </section>
    </>
  );
}
