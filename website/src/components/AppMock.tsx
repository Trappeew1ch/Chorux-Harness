import { ArrowUp, Folder, Paperclip, Sparkles } from "lucide-react";
import { Mark } from "./Mark";
import { useI18n } from "../i18n/I18n";

const SESSIONS = [
  { en: "Checkout — address validation", ru: "Оплата — валидация адреса", st: "working" },
  { en: "Flaky cart.spec, try again", ru: "Флейки в cart.spec", st: "attention" },
  { en: "Ingest the bug-report video", ru: "Разбор видео с багом", st: "done" },
  { en: "Provider fallback chain", ru: "Цепочка fallback", st: "" },
  { en: "Refactor the LLM adapters", ru: "Рефактор LLM-адаптеров", st: "" },
];

const SUBAGENTS = [
  { en: "tax-rules · EU VAT", ru: "tax-rules · НДС ЕС", st: "done" },
  { en: "promo-tests · EU10/EU20", ru: "promo-tests · EU10/EU20", st: "working" },
];

const TOOLS = [
  { name: "Read", arg: "src/checkout/validators.ts", en: "64 lines", ru: "64 строки" },
  { name: "Grep", arg: '"region|postal" — 12 hits', en: "12 files", ru: "12 файлов" },
  { name: "Edit", arg: "validators.ts · $country", en: "+18 −3", ru: "+18 −3" },
  { name: "Bash", arg: "bun test checkout", en: "27 passed", ru: "27 прошло" },
];

const COPY = {
  en: {
    workspaces: "workspaces",
    newSession: "New session",
    subagents: "subagents",
    local: "local",
    chat: "chat",
    diffs: "diffs",
    swarm: "swarm",
    prompt: "Canadian postcodes fail on the shipping step. Fix it and prove it with a test.",
    burst: ["7 actions", "3 files", "2m 14s"],
    say: "was never reached — the switch fell through to the US branch for any country starting with C. Canadian codes pass now, and the new case fails without the fix.",
    sayBold: "CA_POSTAL",
    sayBold2: "C",
    chips: ["Run the full suite", "Restore checkpoint", "Open in canvas"],
    placeholder: "Add a postcode test for Ireland too",
    canvas: "canvas · localhost:3000",
    console: "console clean · element picker",
    verifier: "verifier pending",
  },
  ru: {
    workspaces: "воркспейсы",
    newSession: "Новая сессия",
    subagents: "сабагенты",
    local: "локально",
    chat: "чат",
    diffs: "diff'ы",
    swarm: "рой",
    prompt: "Канадские индексы падают на шаге доставки. Почини и докажи тестом.",
    burst: ["7 действий", "3 файла", "2м 14с"],
    say: "не вызывался вообще — switch проваливался в ветку US для любой страны, начинающейся с буквы C. Канадские коды проходят, и новый кейс падает без этого исправления.",
    sayBold: "CA_POSTAL",
    sayBold2: "C",
    chips: ["Прогнать все тесты", "Восстановить checkpoint", "Открыть в canvas"],
    placeholder: "Добавь тест индекса для Ирландии",
    canvas: "canvas · localhost:3000",
    console: "консоль чиста · инспектор",
    verifier: "ждёт верификатора",
  },
};

export function AppMock() {
  const { ru } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const pick = (o: { en: string; ru: string }) => (ru ? o.ru : o.en);

  return (
    <div className="frame-outer">
      <div className="frame">
        <div className="frame-bar">
          <div className="frame-dots">
            <i />
            <i />
            <i />
          </div>
          <div className="frame-title">
            <Mark size={11} />
            <span>Chorux</span>
            <span className="sep crumb-hide">/</span>
            <span className="crumb-hide">acme-web</span>
            <span className="sep crumb-hide">/</span>
            <span style={{ color: "var(--ink-2)" }}>{pick(SESSIONS[0])}</span>
          </div>
          <div className="frame-bar-right">
            <span className="frame-chip">sonnet-5</span>
            <span className="frame-chip hi">ultracode</span>
          </div>
        </div>

        <div className="mock">
          <aside className="mock-side">
            <div className="mock-side-top">
              <span className="q">{c.workspaces}</span>
            </div>
            <div className="mock-new">+ {c.newSession}</div>

            <div className="mock-group">
              <div className="mock-group-label">
                <Folder size={9} strokeWidth={1.6} /> acme-web
              </div>
              {SESSIONS.map((s) => (
                <div key={s.en} className={`mock-row${s.st === "working" ? " active" : ""}`}>
                  <i className={`st ${s.st}`} />
                  <span>{pick(s)}</span>
                </div>
              ))}
            </div>

            <div className="mock-group">
              <div className="mock-group-label">
                {c.subagents} · 2
              </div>
              {SUBAGENTS.map((s) => (
                <div key={s.en} className="mock-row">
                  <i className={`st ${s.st === "working" ? "working" : "done"}`} />
                  <span>{pick(s)}</span>
                </div>
              ))}
            </div>

            <div style={{ marginTop: "auto", display: "flex", alignItems: "center", gap: 6, padding: "0 6px" }}>
              <span style={{ width: 4, height: 4, borderRadius: "50%", background: "var(--green)", boxShadow: "0 0 6px rgba(116,184,146,.8)" }} />
              <span style={{ fontFamily: "var(--mono)", fontSize: 8.5, color: "var(--dim)" }}>
                {c.local} · 127.0.0.1
              </span>
            </div>
          </aside>

          <div className="mock-main">
            <div className="mock-top">
              <div className="mock-crumb">
                acme-web <span style={{ opacity: 0.4 }}>/</span> <b>{pick(SESSIONS[0])}</b>
              </div>
              <div className="mock-top-right">
                <span className="mock-tab on">{c.chat}</span>
                <span className="mock-tab">{c.diffs}</span>
                <span className="mock-tab">{c.swarm}</span>
              </div>
            </div>

            <div className="mock-feed">
              <div className="mock-msg user">
                <div className="mock-bubble">{c.prompt}</div>
              </div>

              <div className="mock-tools">
                {TOOLS.map((t) => (
                  <div key={t.name} className="mock-tool">
                    <span className="tname">{t.name}</span>
                    <span className="targ">{t.arg}</span>
                    <span className="tstat">{ru ? t.ru : t.en}</span>
                  </div>
                ))}
              </div>

              <div className="mock-burst">
                <span>{c.burst[0]}</span>
                <span style={{ opacity: 0.3 }}>·</span>
                <span>{c.burst[1]}</span>
                <span style={{ opacity: 0.3 }}>·</span>
                <span className="add">+38</span>
                <span className="del">−6</span>
                <span style={{ opacity: 0.3 }}>·</span>
                <span>{c.burst[2]}</span>
              </div>

              <div className="mock-say">
                <b>{c.sayBold}</b> {c.say}
              </div>

              <div className="mock-chips">
                {c.chips.map((chip) => (
                  <span key={chip} className="mock-chip">
                    {chip}
                  </span>
                ))}
              </div>
            </div>

            <div className="mock-composer">
              <div className="mock-input">
                {c.placeholder}
                <span className="caret" />
              </div>
              <div className="mock-bar">
                <span className="mock-pill">
                  <Folder size={10} strokeWidth={1.7} /> acme-web
                </span>
                <span className="mock-pill">
                  <Paperclip size={10} strokeWidth={1.7} />
                </span>
                <span className="mock-pill">sonnet-5</span>
                <span className="mock-pill hi">
                  <Sparkles size={10} strokeWidth={1.7} /> ultracode
                </span>
                <span className="mock-send">
                  <ArrowUp size={12} strokeWidth={2.4} />
                </span>
              </div>
            </div>
          </div>

          <aside className="mock-canvas">
            <div className="mock-canvas-head">
              <span style={{ width: 5, height: 5, borderRadius: "50%", background: "var(--green)" }} />
              {c.canvas}
            </div>
            <div className="mock-canvas-body">
              <div className="mock-preview">
                <div className="mock-preview-top">
                  <i />
                  <i />
                  <i />
                  <span className="mock-preview-url">localhost:3000/checkout</span>
                </div>
                <div className="mock-preview-body">
                  <div className="ph w40" />
                  <div className="ph" />
                  <div className="chart">
                    <i style={{ height: "32%" }} />
                    <i style={{ height: "58%" }} />
                    <i style={{ height: "44%" }} />
                    <i style={{ height: "76%" }} />
                    <i style={{ height: "62%" }} />
                    <i style={{ height: "88%" }} />
                  </div>
                  <div className="ph w60" />
                  <div className="mock-preview-note">
                    <span className="live" /> {c.console}
                  </div>
                </div>
              </div>
            </div>
            <div className="swarm" style={{ margin: 11, borderRadius: 8 }}>
              <div className="swarm-head" style={{ padding: "7px 10px" }}>
                <span style={{ fontFamily: "var(--mono)", fontSize: 9, color: "var(--accent)" }}>{c.swarm}</span>
                <b style={{ fontSize: 10.5 }}>3</b>
                <span className="count">{c.verifier}</span>
              </div>
              <div className="swarm-body" style={{ padding: 5 }}>
                {[
                  { n: "w1", t: "validators", m: "gpt-5.4-mini", s: "done" },
                  { n: "w2", t: "postcode tests", m: "grok-4.5", s: "running" },
                  { n: "w3", t: "copy + fixtures", m: "deepseek-v4", s: "queued" },
                ].map((w) => (
                  <div key={w.n} className="worker" style={{ padding: "4px 6px" }}>
                    <i className={`wdot ${w.s}`} />
                    <b>{w.n}</b>
                    <span className="wtask" style={{ fontSize: 10.5 }}>
                      {w.t}
                    </span>
                    <span className="wmodel" style={{ fontSize: 8.5 }}>
                      {w.m}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
