import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, FilePenLine, ListChecks, Network, Search, Settings2, ShieldCheck, X } from "lucide-react";
import { directorLimits, type DirectorLevel, type DirectorModel, type Orchestration } from "../../../packages/core/src/orchestration";
import type { ModelConnection } from "./types";
import { GeminiBrandIcon, OpenaiBrandIcon, ClaudeBrandIcon, ProviderBrandIcon } from "./BrandIcons";
import "./orchestrator.css";

const clients = { codex: "Codex", claude: "Claude Code", agy: "Antigravity", chorux: "Chorux" };
const ru = typeof navigator !== "undefined" && /^ru/i.test(navigator.language);
const t = (en: string, local: string) => ru ? local : en;
const labels = { none: "Off", minimal: "Min", low: "Low", medium: "Med", high: "High", xhigh: "XHigh", max: "Max" };

function Logo({ cli, model, size = 17 }: { cli: string; model?: string; size?: number }) {
  if (cli === "codex") return <OpenaiBrandIcon size={size}/>;
  if (cli === "claude") return <ClaudeBrandIcon size={size}/>;
  if (cli === "agy") return <GeminiBrandIcon size={size}/>;
  return <span className="od-logo"><ProviderBrandIcon model={model} size={size}/><Network size={size}/></span>;
}

export function storedDirector(id?: string): Orchestration | undefined {
  if (!id) return;
  try {
    const saved = JSON.parse(localStorage.getItem("director:" + id) || "null");
    if (Object.hasOwn(clients, saved?.cli)) return saved;
  } catch { /* optional preference */ }
}

export function storeDirector(id: string, value?: Orchestration) {
  try {
    if (value) localStorage.setItem("director:" + id, JSON.stringify(value));
    else localStorage.removeItem("director:" + id);
  } catch { /* private browsing */ }
}

function matches(item: DirectorModel, config?: Orchestration) {
  return item.cli === config?.cli && item.connectionId === config.connectionId
    && (item.model === config.model || Object.values(item.variants ?? {}).includes(config.model));
}

export function DirectorControl({ value, change, worker, connections, sessionId, readOnly }: {
  value?: Orchestration; change: (value?: Orchestration) => void; worker?: string;
  connections?: ModelConnection[]; sessionId?: string; readOnly: boolean;
}) {
  const [open, setOpen] = useState(false);
  const enableOnSelect = useRef(false);
  const [picker, setPicker] = useState(false);
  const [filter, setFilter] = useState("");
  const [source, setSource] = useState<"all" | "cli" | "chorux">("all");
  const [local, setLocal] = useState<DirectorModel[]>([]);
  const [agy, setAgy] = useState<DirectorModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState(() => value ?? storedDirector(sessionId && "draft:" + sessionId));
  const [page, setPage] = useState<"setup" | "access" | "instructions">("setup");
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const connected = (connections ?? []).filter(c => c.protocol !== "mock").flatMap(c =>
    [...new Set([c.model, ...c.models])].filter(Boolean).map((model): DirectorModel => ({
      model, source: c.label, connectionId: c.id, cli: "chorux",
      label: c.catalog?.find(item => item.id === model)?.label || model,
      levels: c.directorLevels?.[model] ?? c.reasoningByModel?.[model] ?? [],
    })));
  const models = [...local, ...agy, ...connected];
  const config = value ?? draft;
  const selected = models.find(m => matches(m, config));
  const search = filter.trim().toLowerCase();
  const results = models.filter(m => (source === "all" || (source === "cli") === (m.cli !== "chorux"))
    && [m.label, m.model, m.source, clients[m.cli]].join(" ").toLowerCase().includes(search));
  const close = () => { enableOnSelect.current = false; setOpen(false); setPicker(false); setFilter(""); setPage("setup"); };
  const save = (next: Orchestration) => {
    setDraft(next);
    if (sessionId) storeDirector("draft:" + sessionId, next);
    if (value) change(next);
  };
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    const load = async (suffix: string, apply: (models: DirectorModel[]) => void) => {
      try {
        const response = await fetch("/api/orchestrators/models" + suffix);
        if (!response.ok) return;
        const rows = await response.json();
        if (!cancelled && Array.isArray(rows)) apply(rows);
      } catch { /* other connections remain selectable */ }
    };
    void Promise.all([load("", setLocal), load("?cli=agy", setAgy)]).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const rect = trigger.current!.getBoundingClientRect();
      const el = panel.current!;
      el.style.left = Math.max(10, Math.min(rect.left - 34, innerWidth - el.offsetWidth - 10)) + "px";
      el.style.bottom = Math.max(10, innerHeight - rect.top + 9) + "px";
      el.style.maxHeight = Math.max(160, rect.top - 20) + "px";
    };
    const away = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close();
    };
    position();
    panel.current?.focus();
    window.addEventListener("resize", position);
    document.addEventListener("pointerdown", away);
    return () => { window.removeEventListener("resize", position); document.removeEventListener("pointerdown", away); };
  }, [open]);
  const choose = (item: DirectorModel) => {
    const level = item.levels.find(l => item.variants?.[l] === item.model);
    const next: Orchestration = { ...config, cli: item.cli, model: item.model, connectionId: item.connectionId, level, access: config?.access ?? "advisor" };
    save(next);
    if (enableOnSelect.current) change(next);
    enableOnSelect.current = false;
    setPicker(false); setFilter("");
  };
  const toggle = () => {
    if (value) { save(value); change(); }
    else if (config && selected) change(config);
    else { enableOnSelect.current = true; setSource("all"); setPicker(true); }
  };
  const level = config?.level ?? selected?.levels.find(l => selected.variants?.[l] === config?.model);
  const levels: (DirectorLevel | undefined)[] = selected?.variants ? selected.levels : [undefined, ...selected?.levels ?? []];
  const limits = config && directorLimits(config);
  const modes = [
    ["advisor", ShieldCheck, t("Advice only","Только советы"), t("Plan and review. No edits.","План и ревью без правок")],
    ["small", FilePenLine, t("Small fix","Точечная правка"), t("1 edit · 1 file · 20 lines","1 замена · 1 файл · 20 строк")],
    ["pair", ListChecks, t("Pair programming","Совместная работа"), t("3 edits · 3 files · 200 lines","3 замены · 3 файла · 200 строк")],
    ["custom", Settings2, t("Custom","Свои лимиты"), t("Set scope and limits","Область и объём изменений")],
  ] as const;
  const tabs = [["setup", t("Model","Модель")], ["access", t("Edits","Правки")], ["instructions", t("Instructions","Инструкции")]] as const;
  return <>
    <button ref={trigger} type="button" className={"permission-trigger od-trigger" + (value ? " enabled" : "")}
      onClick={() => open ? close() : setOpen(true)} aria-expanded={open} aria-haspopup="dialog"
      title={value ? clients[value.cli] + " · " + value.model : "Orchestrator"}>
      {value ? <Logo cli={value.cli} model={value.model} size={14}/> : <Network size={14}/>}
      Orchestrator {value && <i/>}<ChevronDown size={11}/>
    </button>
    {open && createPortal(<div className="od" ref={panel} tabIndex={-1} role="dialog" aria-label="Orchestrator"
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape") { if (picker) setPicker(false); else { close(); trigger.current?.focus(); } }
      }}>
      <header>
        {picker ? <button aria-label="Back" onClick={() => setPicker(false)}><ArrowLeft size={17}/></button> : <Network size={18}/>}
        <strong>{picker ? t("Choose a model","Выбор модели") : "Orchestrator"}</strong>
        {!picker && <><span>{value ? t("On","Вкл") : t("Off","Выкл")}</span>
          <button role="switch" aria-checked={!!value} aria-label="Orchestrator" className="od-switch" onClick={toggle}><i/></button></>}
        {picker && <button aria-label="Close" onClick={close}><X size={16}/></button>}
      </header>
      {picker ? <>
        <label className="od-search"><Search size={16}/><input autoFocus placeholder={t("Search models and connections","Модель или подключение")}
          value={filter} onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && results[0]) { e.preventDefault(); choose(results[0]); } }}/></label>
        <div className="od-segments">{(["all","cli","chorux"] as const).map(s =>
          <button key={s} aria-pressed={source === s} onClick={() => setSource(s)}>{s === "all" ? t("All","Все") : s === "cli" ? "CLI" : "Chorux"}</button>)}</div>
        <div className="od-list">
          {results.map((m,i) => <div key={[m.cli,m.connectionId,m.model].join(":")}>
            {(i === 0 || results[i-1].source !== m.source) && <small>{m.source}</small>}
            <button className="od-item" aria-pressed={matches(m,config)} onClick={() => choose(m)}>
              <Logo cli={m.cli} model={m.model}/><b>{m.label}</b>{matches(m,config) && <Check size={15}/>}
            </button></div>)}
          {loading && source !== "chorux" && <p>{t("Loading CLI models…","Загружаю модели CLI…")}</p>}
          {!results.length && !loading && <p>{t("No matching models","Подходящих моделей нет")}</p>}
        </div>
      </> : <>
        <div className="od-segments">{tabs.map(([key,label]) =>
          <button key={key} aria-pressed={key === page} disabled={!config && key !== "setup"} onClick={() => setPage(key)}>{label}</button>)}</div>
        {page === "setup" && <>
          <button className="od-item od-choice" onClick={() => {enableOnSelect.current = false; setSource("all"); setPicker(true);}}>
            {config ? <Logo cli={config.cli} model={config.model} size={21}/> : <Search size={18}/>}
            <b>{config && <small>{selected?.source || clients[config.cli]}</small>}{selected?.label || config?.model || t("Choose a model","Выбрать модель")}</b>
            <ChevronRight size={16}/>
          </button>
          {config && !selected && <p>{loading ? t("Loading…","Загрузка…") : t("Model unavailable. Choose another.","Модель недоступна. Выберите другую.")}</p>}
          {config && selected && <>
            <div className="od-label">{t("Reasoning","Глубина рассуждений")}</div>
            {levels.length > 1 ? <div className="od-segments">{levels.map(l =>
              <button key={l ?? "auto"} title={l ?? "Auto"} aria-pressed={l === level} onClick={() => save({ ...config, level: l, model: l && selected.variants?.[l] || selected.model })}>
                {l ? labels[l] : "Auto"}</button>)}</div> : <p>{t("Managed by the model","Уровень задаёт сама модель")}</p>}
            <button className="od-item od-rights" onClick={() => setPage("access")}><ShieldCheck size={16}/><b>{modes.find(m => m[0] === config.access)?.[2]}</b><ChevronRight size={14}/></button>
          </>}
          <div className="od-route"><ListChecks size={15}/>{t("Plan","План")}<ArrowRight size={13}/><b>{worker || t("Executor","Исполнитель")}</b><ArrowRight size={13}/>{t("Review","Ревью")}</div>
          <p>{t("Enabling shares tasks and excerpts from files and tools with this model. CLI usage is billed separately.","При включении модель получает задачу, фрагменты файлов и вывод инструментов. Расходы CLI учитываются отдельно.")}</p>
        </>}
        {page === "access" && config && limits && <>
          {modes.map(([key,Icon,title,hint]) => <button key={key} className="od-item" aria-pressed={key === config.access}
            onClick={() => save({ ...config, access: key, limits: config.limits ?? { edits: 5, files: 3, lines: 100, scope: "workspace" } })}>
            <Icon size={17}/><b>{title}<small>{hint}</small></b>{key === config.access && <Check size={16}/>}
          </button>)}
          {config.access === "custom" && <div className="od-custom">
            {([["edits",t("Edits","Замены"),10],["files",t("Files","Файлы"),limits.edits],["lines",t("Lines","Строки"),500]] as const).map(([field,name,max]) =>
              <label key={field}>{name}<input type="range" min={1} max={max} value={limits[field]} style={{ backgroundSize: (limits[field]-1)/Math.max(1,max-1)*100 + "% 100%" }}
                onChange={e => {
                  const next = { ...limits, [field]: Number(e.target.value) };
                  save({ ...config, limits: { ...next, files: Math.min(next.files,next.edits) } });
                }}/><input key={limits[field]} type="number" aria-label={name} min={1} max={max} defaultValue={limits[field]}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  onBlur={e => {
                    const amount = Math.max(1, Math.min(max, Math.round(Number(e.target.value) || limits[field])));
                    e.target.value = String(amount);
                    const next = { ...limits, [field]: amount };
                    save({ ...config, limits: { ...next, files: Math.min(next.files,next.edits) } });
                  }}/></label>)}
            <div className="od-segments">{(["workspace","tests","docs"] as const).map(scope =>
              <button key={scope} aria-pressed={limits.scope === scope} onClick={() => save({ ...config, limits: {...limits,scope} })}>
                {scope === "tests" ? t("Tests","Тесты") : scope === "docs" ? t("Docs","Документы") : t("Project","Проект")}</button>)}</div>
          </div>}
          <p>{readOnly ? t("Read-only is active. Edits are blocked.","Включено только чтение. Правки заблокированы.") :
            t("Per run, old and new lines combined. Existing files only. Chat and read-only modes block edits.","За запуск считаются старые и новые строки вместе. Только существующие файлы. В Chat и при доступе на чтение правки заблокированы.")}</p>
        </>}
        {page === "instructions" && config && <>
          <p>{t("The model plans, advises the executor and checks evidence. It requests corrections when checks are missing.","Модель составляет план, отвечает на вопросы исполнителя и проверяет результат по отчётам инструментов. Если проверок не хватает, возвращает задачу на доработку.")}</p>
          <label className="od-label">{t("Additional instructions","Дополнительные инструкции")}
            <textarea maxLength={2000} value={config.instructions ?? ""} placeholder={t("Example: check backward compatibility and migration tests.","Например, проверь обратную совместимость и тесты миграций.")}
              onChange={e => save({ ...config, instructions: e.target.value })}/></label>
          <small>{config.instructions?.length ?? 0} / 2000</small>
        </>}
      </>}
    </div>, document.body)}
  </>;
}

export function Participant({ meta }: { meta?: Record<string, unknown> }) {
  if (meta?.kind === "executor") return <div className="participant">
    <ProviderBrandIcon providerId={String(meta.provider)} model={String(meta.model)} size={16}/>
    {String(meta.model)} <span>{t("Executor", "Исполнитель")}</span>
  </div>;
  if (meta?.kind !== "orchestration" || !Object.hasOwn(clients, String(meta.cli))) return null;
  const cli = meta.cli as Orchestration["cli"];
  return <>
    {typeof meta.question === "string" && <blockquote>{String(meta.worker)} · {meta.question}</blockquote>}
    <div className="participant"><Logo cli={cli} model={String(meta.model)} size={16}/>{clients[cli]} · {String(meta.model)}
      {meta.level ? " · " + String(meta.level) : ""}
      {meta.verdict === "pass" && <strong>{t("Approved", "Принято")}</strong>}
      {meta.verdict === "revise" && <strong>{t("Changes requested", "Нужны правки")}</strong>}
      <span>{meta.phase === "plan" ? t("Plan for", "План для") : meta.phase === "advice" ? t("Advice for", "Совет для") : t("Review", "Проверка")} {String(meta.worker)}</span>
    </div>
  </>;
}
