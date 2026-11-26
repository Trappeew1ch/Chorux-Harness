import { useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  CircleDot,
  FileCode,
  Folder,

  PanelRight,
  Paperclip,
  Sparkles,
  Terminal,
  Undo2,
  X,
} from "lucide-react";
import { Mark } from "./Mark";
import { useI18n } from "../i18n/I18n";

type Tab = "chat" | "diffs" | "swarm" | "canvas";

const COPY = {
  en: {
    eyebrow: "Interface",
    title: ["Not a terminal with a chat box ", "taped on"],
    lede: "Every surface below is a real part of the app. Switch the tabs — the transcript, the diff review, the swarm board and the canvas are four views of one session, not four products.",
    tabs: { chat: "Chat", diffs: "Diffs", swarm: "Swarm", canvas: "Canvas" },
    hint: "Click the tabs. The session stays the same across all four.",
    sessions: "workspaces",
    newSession: "New session",
    subagents: "subagents",
    local: "local",
    model: "sonnet-5",
    placeholder: "Describe a task, or type / for commands…",
    chips: ["Build a dashboard", "Review and fix bugs", "Fix failing tests", "Document architecture"],
    checkpoint: "checkpoint",
    restored: "Restored",
    restore: "Restore",
    note: "note",
    sendNotes: "Send 2 notes to agent",
    verified: "verified",
    pending: "verifier pending",
    workers: "workers",
    requested: "Changed files",
    preview: "canvas · live preview",
    consoleBridge: "console bridge",
    picker: "element picker",
    clean: "console clean",
  },
  ru: {
    eyebrow: "Интерфейс",
    title: ["Не терминал с приклеенным ", "чатом"],
    lede: "Каждая поверхность ниже — настоящая часть приложения. Переключайте вкладки: транскрипт, разбор diff'а, борда роя и canvas — это четыре вида одной сессии, а не четыре продукта.",
    tabs: { chat: "Чат", diffs: "Diff'ы", swarm: "Рой", canvas: "Canvas" },
    hint: "Нажмите на вкладки. Сессия одна и та же во всех четырёх.",
    sessions: "воркспейсы",
    newSession: "Новая сессия",
    subagents: "сабагенты",
    local: "локально",
    model: "sonnet-5",
    placeholder: "Опишите задачу или введите / для команд…",
    chips: ["Собери дашборд", "Ревью и фиксы багов", "Починить упавшие тесты", "Описать архитектуру"],
    checkpoint: "checkpoint",
    restored: "Восстановлено",
    restore: "Восстановить",
    note: "заметка",
    sendNotes: "Отправить агенту 2 заметки",
    verified: "проверено",
    pending: "ждёт верификатора",
    workers: "воркеров",
    requested: "Изменённые файлы",
    preview: "canvas · живое превью",
    consoleBridge: "мост консоли",
    picker: "инспектор элементов",
    clean: "консоль чиста",
  },
};

const SESSIONS = [
  { en: "Checkout — address validation", ru: "Оплата — валидация адреса", st: "working" },
  { en: "Flaky cart.spec, try again", ru: "Флейки в cart.spec", st: "attention" },
  { en: "Ingest the bug-report video", ru: "Разбор видео с багом", st: "done" },
  { en: "Provider fallback chain", ru: "Цепочка fallback провайдеров", st: "" },
  { en: "Refactor the LLM adapters", ru: "Рефактор LLM-адаптеров", st: "" },
];

const TOOLS = [
  { name: "Read", arg: "src/checkout/validators.ts", stat: "64 lines", ru: "64 строки" },
  { name: "Grep", arg: '"region|postal" — 12 hits', stat: "12 files", ru: "12 файлов" },
  { name: "Edit", arg: "validators.ts · $country", stat: "+18 −3", ru: "+18 −3" },
  { name: "Bash", arg: "bun test checkout", stat: "27 passed", ru: "27 прошло" },
];

const DIFF = [
  { n: 8, kind: "ctx", text: "  const US_ZIP = /^\\d{5}(-\\d{4})?$/;" },
  { n: 9, kind: "add", text: "+ const CA_POSTAL = /^[A-Z]\\d[A-Z] ?\\d[A-Z]\\d$/i;" },
  { n: 10, kind: "add", text: "+ const IE_EIRCODE = /^[A-Z]\\d{2} ?[A-Z0-9]{4}$/i;" },
  { n: 11, kind: "ctx", text: "  export function postcodeFor(country: string) {" },
  { n: 12, kind: "del", text: "-   return US_ZIP;" },
  { n: 13, kind: "add", text: "+   switch (country.toUpperCase()) {" },
  { n: 14, kind: "add", text: '+     case "CA": return CA_POSTAL;' },
  { n: 15, kind: "add", text: '+     case "IE": return IE_EIRCODE;' },
  { n: 16, kind: "add", text: "+     default:   return US_ZIP;" },
  { n: 17, kind: "add", text: "+   }" },
  { n: 18, kind: "ctx", text: "  }" },
];

const WORKERS = [
  { n: "w1", role: "architect", taskEn: "map validation surface", taskRu: "карта валидации", model: "opus-4-5", s: "done", t: "0:41" },
  { n: "w2", role: "worker", taskEn: "rewrite postcode switch", taskRu: "переписать switch", model: "sonnet-5", s: "done", t: "1:52" },
  { n: "w3", role: "worker", taskEn: "add CA + IE fixtures", taskRu: "фикстуры CA и IE", model: "gpt-5.4-mini", s: "done", t: "1:04" },
  { n: "w4", role: "worker", taskEn: "update checkout copy", taskRu: "тексты на чекауте", model: "deepseek-v4", s: "running", t: "0:38" },
  { n: "w5", role: "verifier", taskEn: "verify diff", taskRu: "проверка diff'а", model: "opus-4-5", s: "queued", t: "—" },
];

export function InterfaceShowcase() {
  const [tab, setTab] = useState<Tab>("chat");
  const [restored, setRestored] = useState(false);
  const { ru } = useI18n();
  const c = COPY[ru ? "ru" : "en"];

  return (
    <div className="showcase">
      <div className="showcase-tabs" role="tablist" aria-label="Interface views">
        {(["chat", "diffs", "swarm", "canvas"] as Tab[]).map((id) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={`showcase-tab${tab === id ? " on" : ""}`}
            onClick={() => setTab(id)}
          >
            {id === "chat" && <Terminal size={12} strokeWidth={1.7} />}
            {id === "diffs" && <FileCode size={12} strokeWidth={1.7} />}
            {id === "swarm" && <Sparkles size={12} strokeWidth={1.7} />}
            {id === "canvas" && <PanelRight size={12} strokeWidth={1.7} />}
            {c.tabs[id]}
          </button>
        ))}
        <span className="showcase-hint">{c.hint}</span>
      </div>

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
            <span style={{ color: "var(--ink-2)" }}>{ru ? SESSIONS[0].ru : SESSIONS[0].en}</span>
          </div>
          <div className="frame-bar-right">
            <span className="frame-chip">{c.model}</span>
            <span className="frame-chip hi">ultracode</span>
          </div>
        </div>

        <div className="app3">
          {/* ------------------------------ sidebar ------------------------------ */}
          <aside className="app3-side">
            <div className="app3-side-top">
              <span className="q">{c.sessions}</span>
            </div>
            <div className="app3-new">+ {c.newSession}</div>

            <div className="app3-group">
              <div className="app3-group-label">
                <Folder size={9} strokeWidth={1.6} /> acme-web
              </div>
              {SESSIONS.map((s) => (
                <div key={s.en} className={`app3-row${s.st === "working" ? " active" : ""}`}>
                  <i className={`st ${s.st}`} />
                  <span>{ru ? s.ru : s.en}</span>
                </div>
              ))}
            </div>

            <div className="app3-group">
              <div className="app3-group-label">
                {c.subagents} · 5
              </div>
              {WORKERS.slice(0, 3).map((w) => (
                <div key={w.n} className="app3-row sub">
                  <i className={`st ${w.s === "running" ? "working" : w.s === "done" ? "done" : ""}`} />
                  <span>
                    {w.n} · {ru ? w.taskRu : w.taskEn}
                  </span>
                </div>
              ))}
            </div>

            <div className="app3-side-foot">
              <span className="live-dot" />
              {c.local} · 127.0.0.1
            </div>
          </aside>

          {/* ------------------------------- main -------------------------------- */}
          <div className="app3-main">
            <div className="app3-top">
              <div className="app3-crumb">
                acme-web <span style={{ opacity: 0.4 }}>/</span>{" "}
                <b>{ru ? SESSIONS[0].ru : SESSIONS[0].en}</b>
              </div>
              <div className="app3-top-right">
                {(["chat", "diffs", "swarm"] as Tab[]).map((id) => (
                  <button
                    key={id}
                    className={`app3-tab${tab === id ? " on" : ""}`}
                    onClick={() => setTab(id)}
                  >
                    {c.tabs[id]}
                  </button>
                ))}
              </div>
            </div>

            {/* -------------------------- chat view -------------------------- */}
            {tab === "chat" && (
              <div className="app3-feed">
                <div className="app3-msg user">
                  <div className="app3-bubble">
                    {ru
                      ? "Канадские индексы падают на шаге доставки. Почини и докажи тестом."
                      : "Canadian postcodes fail on the shipping step. Fix it and prove it with a test."}
                  </div>
                </div>

                <div className="app3-tools">
                  {TOOLS.map((t) => (
                    <div key={t.name} className="app3-tool">
                      <span className="tname">{t.name}</span>
                      <span className="targ">{t.arg}</span>
                      <span className="tstat">{ru ? t.ru : t.stat}</span>
                    </div>
                  ))}
                </div>

                <div className="app3-burst">
                  <Undo2 size={10} strokeWidth={1.8} />
                  <span>{c.checkpoint}</span>
                  <span className="sep">·</span>
                  <span>7 actions</span>
                  <span className="sep">·</span>
                  <span className="add">+38</span>
                  <span className="del">−6</span>
                  <button className="burst-restore" onClick={() => setRestored((v) => !v)}>
                    {restored ? (
                      <>
                        <Check size={9} strokeWidth={2.6} /> {c.restored}
                      </>
                    ) : (
                      c.restore
                    )}
                  </button>
                </div>

                <div className="app3-say">
                  {ru ? (
                    <>
                      <b>CA_POSTAL</b> вообще не вызывался — switch проваливался в ветку US для любой
                      страны, начинающейся с <b>C</b>. Канадские коды проходят, и новый кейс падает
                      без этого исправления.
                    </>
                  ) : (
                    <>
                      <b>CA_POSTAL</b> was never reached — the switch fell through to the US branch for
                      any country starting with <b>C</b>. Canadian codes pass now, and the new case
                      fails without the fix.
                    </>
                  )}
                </div>

                <div className="app3-chips">
                  {c.chips.map((chip) => (
                    <span key={chip} className="app3-chip">
                      {chip}
                    </span>
                  ))}
                </div>

                <div className="app3-composer">
                  <div className="app3-input">
                    {c.placeholder}
                    <span className="caret" />
                  </div>
                  <div className="app3-bar">
                    <span className="app3-pill">
                      <Folder size={10} strokeWidth={1.7} /> acme-web
                    </span>
                    <span className="app3-pill">
                      <Paperclip size={10} strokeWidth={1.7} />
                    </span>
                    <span className="app3-pill">
                      {c.model} <ChevronDown size={9} strokeWidth={2} />
                    </span>
                    <span className="app3-pill hi">
                      <Sparkles size={10} strokeWidth={1.7} /> ultracode
                    </span>
                    <span className="app3-send">
                      <ArrowUp size={12} strokeWidth={2.4} />
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* -------------------------- diffs view ------------------------- */}
            {tab === "diffs" && (
              <div className="app3-diffs">
                <div className="diffs-head">
                  <FileCode size={11} strokeWidth={1.7} />
                  <span className="path">src/checkout/validators.ts</span>
                  <span className="dstats">
                    <span className="add">+38</span>
                    <span className="del">−6</span>
                  </span>
                  <span className="diffs-tabs">
                    <b>{c.requested} · 3</b>
                  </span>
                </div>

                <div className="diff-body">
                  {DIFF.map((line) => (
                    <div key={line.n} className={`diff-row ${line.kind}`}>
                      <span className="ln">{line.n}</span>
                      <span className="gut">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</span>
                      <span className="code">{line.text}</span>
                    </div>
                  ))}
                </div>

                <div className="diff-notes">
                  <div className="diff-note">
                    <span className="pin">validators.ts:10</span>
                    <span className="body">
                      {ru
                        ? "Добавь ирландский Eircode — он выглядит иначе, чем британский."
                        : "Add the Irish Eircode too — it does not look like the UK one."}
                    </span>
                    <X size={10} className="x" />
                  </div>
                  <div className="diff-note">
                    <span className="pin">validators.ts:16</span>
                    <span className="body">
                      {ru
                        ? "Дефолт должен явно падать с ошибкой, а не молча возвращать US."
                        : "The default should fail loudly instead of silently returning US."}
                    </span>
                    <X size={10} className="x" />
                  </div>
                  <button className="diff-send">
                    {c.sendNotes} <ArrowUp size={10} strokeWidth={2.4} />
                  </button>
                </div>
              </div>
            )}

            {/* --------------------------- swarm view ------------------------- */}
            {tab === "swarm" && (
              <div className="app3-swarm">
                <div className="swarm-panel-head">
                  <Sparkles size={12} strokeWidth={1.7} style={{ color: "var(--accent)" }} />
                  <b>ultracode</b>
                  <span className="sub">
                    {WORKERS.length} {c.workers} · pool 16
                  </span>
                </div>
                {WORKERS.map((w) => (
                  <div key={w.n} className="swarm-worker">
                    <i className={`wdot ${w.s}`} />
                    <b className="wn">{w.n}</b>
                    <span className="wrole">{w.role}</span>
                    <span className="wtask">{ru ? w.taskRu : w.taskEn}</span>
                    <span className="wmodel">{w.model}</span>
                    <span className={`wst ${w.s}`}>{w.s}</span>
                    <span className="wtime">{w.t}</span>
                  </div>
                ))}
                <div className="swarm-foot2">
                  <span>
                    <CircleDot size={9} strokeWidth={2} /> {ru ? "scopes залочены · worktree изолированы" : "scopes locked · worktrees isolated"}
                  </span>
                  <span className={WORKERS.some((w) => w.role === "verifier" && w.s === "done") ? "ok" : "pending"}>
                    {WORKERS.some((w) => w.role === "verifier" && w.s === "done") ? (
                      <>
                        <Check size={10} strokeWidth={2.6} /> {c.verified}
                      </>
                    ) : (
                      c.pending
                    )}
                  </span>
                </div>
              </div>
            )}

            {/* -------------------------- canvas view ------------------------- */}
            {tab === "canvas" && (
              <div className="app3-canvas">
                <div className="canvas-bar">
                  <span className="live-dot" />
                  {c.preview}
                  <span className="url">localhost:3000/checkout</span>
                </div>
                <div className="canvas-stage">
                  <div className="canvas-page">
                    <div className="cp-head">
                      <div className="cp-title">
                        <span className="cp-eyebrow">acme / checkout</span>
                        <b>{ru ? "Адрес доставки" : "Shipping address"}</b>
                      </div>
                      <div className="ph w60" />
                    </div>
                    <div className="cp-grid">
                      <div className="cp-card">
                        <div className="cp-label">{ru ? "Запросы · 7д" : "Requests · 7d"}</div>
                        <div className="cp-chart">
                          <i style={{ height: "38%" }} />
                          <i style={{ height: "62%" }} />
                          <i style={{ height: "48%" }} />
                          <i style={{ height: "81%" }} />
                          <i style={{ height: "66%" }} />
                          <i style={{ height: "92%" }} />
                        </div>
                      </div>
                      <div className="cp-card">
                        <div className="cp-label">{ru ? "Индекс" : "Postcode"}</div>
                        <div className="cp-field">
                          <span>M5V 2T6</span>
                        </div>
                        <div className="cp-label">{ru ? "Страна" : "Country"}</div>
                        <div className="cp-field dim">
                          <span>{ru ? "Канада" : "Canada"}</span>
                        </div>
                      </div>
                      <div className="cp-card">
                        <div className="cp-label">{ru ? "Валидация" : "Validation"}</div>
                        <div className="cp-rows">
                          <i />
                          <i />
                          <i />
                        </div>
                      </div>
                    </div>
                    <div className="cp-action">
                      <span className="cp-btn">{ru ? "Перейти к оплате" : "Continue to payment"}</span>
                    </div>
                    <div className="cp-picked">
                      <span className="ring" />
                      <span className="label">&lt;Postcode /&gt;</span>
                      <span className="cp-hint">{ru ? "клик — селектор в промпт" : "click to copy selector"}</span>
                    </div>
                  </div>
                </div>
                <div className="canvas-foot">
                  <span className="ok">
                    <Check size={10} strokeWidth={2.6} /> {c.clean}
                  </span>
                  <span>{c.consoleBridge}</span>
                  <span>{c.picker}</span>
                  <span className="sel">.checkout-postcode</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
