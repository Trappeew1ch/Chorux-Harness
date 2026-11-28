import { useId, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n/I18n";
import { HTML_LANGUAGE } from "../i18n/locale";
import { REPOSITORY_URL } from "../data/github";
import chat from "../data/measurements/chat-switch.json";
import offline from "../data/measurements/offline-harness.json";
import invoice from "../data/measurements/chorux-go-invoice.json";
import memory from "../data/measurements/desktop-memory.json";

type Bar = { label: string; value: number; muted?: boolean };

const COPY = {
  en: {
    title: "Chorux in numbers", intro: "Measured on Apple M5. Download the samples or repeat the tests yourself.",
    load: "Time to first chat content", cached: "Cached", cold: "First open", ms: "ms",
    loadNote: "30 chats, 160 messages each. The charts show median and 95th percentile.",
    quality: "Harness scenarios passed",
    qualityNote: "Scripted tests cover recovery after a failure, continuing unfinished work, and invalidating evidence after an edit.",
    work: "Fix an invoice calculation", workNote: "DeepSeek V4.1 Flash · OpenCode Go. Three runs in Chorux. Six independent checks per run.",
    time: "Time", tokens: "Tokens", sec: "s", trial: "Run", medianTime: "Median time", medianTokens: "Median tokens", pass: "Runs passed",
    peer: "The published measurements cover Chorux. Matching runs in the other harnesses are pending.",
    memory: "Physical memory", ui: "Window", runtime: "Bun runtime", mib: "MiB",
    memoryNote: "Single macOS snapshot. WebKit helper processes are outside these two measurements.",
    samples: "Raw results", methods: "Reproduce the tests",
  },
  ru: {
    title: "Chorux в цифрах", intro: "Замеры на Apple M5. Можно скачать исходные данные и повторить тесты.",
    load: "До первого содержимого чата", cached: "Из кеша", cold: "Первое открытие", ms: "мс",
    loadNote: "30 чатов по 160 сообщений. Показаны медиана и 95-й перцентиль.",
    quality: "Сценариев харнеса пройдено",
    qualityNote: "Офлайн-сценарии проверяют восстановление после сбоя, продолжение незавершённой работы и актуальность проверок после правок.",
    work: "Исправление расчёта скидок", workNote: "DeepSeek V4.1 Flash · OpenCode Go. Три прогона в Chorux, по шесть независимых тестов на каждый.",
    time: "Время", tokens: "Токены", sec: "с", trial: "Прогон", medianTime: "Медиана времени", medianTokens: "Медиана токенов", pass: "Прогонов пройдено",
    peer: "Здесь результаты Chorux. Сопоставимые прогоны в других харнесах ещё предстоит провести.",
    memory: "Физическая память", ui: "Окно", runtime: "Рантайм Bun", mib: "MiB",
    memoryNote: "Один снимок macOS для процессов окна и рантайма. WebKit запускает собственные вспомогательные процессы.",
    samples: "Исходные данные", methods: "Повторить тесты",
  },
  zh: {
    title: "Chorux 实测数据", intro: "在 Apple M5 上测量。可下载原始数据并复现测试。",
    load: "聊天首屏内容耗时", cached: "已缓存", cold: "首次打开", ms: "毫秒",
    loadNote: "30 个会话，每个包含 160 条消息。图表展示中位数及第 95 百分位。",
    quality: "运行框架场景通过",
    qualityNote: "离线测试覆盖失败后恢复、继续未完成的任务，以及编辑后将先前的检查标记为过期。",
    work: "修复折扣计算", workNote: "DeepSeek V4.1 Flash · OpenCode Go。Chorux 运行三次，每次包含六项独立检查。",
    time: "耗时", tokens: "令牌", sec: "秒", trial: "运行", medianTime: "耗时中位数", medianTokens: "令牌中位数", pass: "运行通过",
    peer: "此处展示 Chorux 的测量结果，其他框架的可比数据有待测量。",
    memory: "物理内存", ui: "窗口", runtime: "Bun 运行时", mib: "MiB",
    memoryNote: "一次 macOS 快照。两项测量均未计入 WebKit 辅助进程。",
    samples: "原始数据", methods: "复现测试",
  },
};

function Chart({ bars, maximum, unit }: { bars: Bar[]; maximum: number; unit: string }) {
  const id = useId();
  const { lang } = useI18n();
  const number = new Intl.NumberFormat(HTML_LANGUAGE[lang], { maximumFractionDigits: 1 });
  return (
    <div className="column-chart" aria-labelledby={id}>
      <span className="chart-unit" id={id}>{unit}</span>
      <div className="chart-body">
        <div className="chart-grid" aria-hidden="true">{[1, 0.75, 0.5, 0.25, 0].map((fraction) =>
          <div key={fraction}><span>{number.format(maximum * fraction)}</span></div>)}</div>
        <ul className="chart-columns">{bars.map(({ label, value, muted }) => (
          <li key={label} className={muted ? "muted" : undefined}>
            <div className="chart-column-well">
              <div className="chart-column" style={{ height: `${value / maximum * 100}%` }}>
                <strong>{number.format(value)}</strong>
              </div>
            </div>
            <span>{label}</span>
          </li>
        ))}</ul>
      </div>
    </div>
  );
}

function DataLink({ file, label }: { file: string; label: string }) {
  return <a className="product-feature-link" href={`${import.meta.env.BASE_URL}benchmarks/${file}.json`}>{label}<ArrowUpRight size={14}/></a>;
}

export function MemoryChart() {
  const { lang } = useI18n();
  const t = COPY[lang];
  return (
    <section className="chart-panel">
      <h3>{t.memory}</h3>
      <Chart maximum={80} unit={t.mib} bars={memory.samples.map((sample) => ({
        value: sample.mib, label: sample.id === "desktop" ? t.ui : t.runtime,
        muted: sample.id === "runtime",
      }))}/>
      <p>{t.memoryNote}</p>
      <DataLink file="desktop-memory" label={t.samples}/>
    </section>
  );
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export function BenchmarkSection() {
  const { lang } = useI18n();
  const t = COPY[lang];
  const [metric, setMetric] = useState<"time" | "tokens">("time");
  const n = new Intl.NumberFormat(HTML_LANGUAGE[lang], { maximumFractionDigits: 1 });
  const taskBars: Bar[] = invoice.results.map((result) => ({
    label: `${t.trial} ${result.trial}`, value: metric === "time" ? result.elapsedMs / 1000 : result.total,
  }));
  const chatBars: Bar[] = chat.metrics.flatMap((entry) => {
    const label = entry.metric === "chat_first_content_cached" ? t.cached : t.cold;
    return [
      { label: `${label} · p50`, value: entry.p50Ms },
      { label: `${label} · p95`, value: entry.p95Ms, muted: true },
    ];
  });
  return (
    <section className="product-benchmarks" id="benchmarks">
      <div className="wrap benchmark-layout">
        <header className="benchmark-heading"><h2>{t.title}</h2><p>{t.intro}</p></header>
        <article className="chart-panel task-benchmark">
          <div className="task-benchmark-head">
            <div><h3>{t.work}</h3><p>{t.workNote}</p></div>
            <div className="metric-toggle" role="group" aria-label={t.work}>
              {(["time", "tokens"] as const).map((name) => <button type="button" key={name} aria-pressed={metric === name} onClick={() => setMetric(name)}>{t[name]}</button>)}
            </div>
          </div>
          <div className="task-summary">
            <div><strong>{n.format(median(invoice.results.map((r) => r.elapsedMs / 1000)))} {t.sec}</strong><span>{t.medianTime}</span></div>
            <div><strong>{n.format(median(invoice.results.map((r) => r.total)))}</strong><span>{t.medianTokens}</span></div>
            <div><strong>{invoice.results.filter((r) => r.outcome === "pass").length}/{invoice.results.length}</strong><span>{t.pass}</span></div>
          </div>
          <Chart bars={taskBars} maximum={metric === "time" ? 80 : 240000} unit={metric === "time" ? t.sec : t.tokens}/>
          <p>{t.peer}</p>
          <DataLink file="chorux-go-invoice" label={t.samples}/>
        </article>
        <div className="benchmark-grid">
          <article className="chart-panel"><h3>{t.load}</h3><p>{t.loadNote}</p>
            <Chart bars={chatBars} maximum={80} unit={t.ms}/>
            <DataLink file="chat-switch" label={t.samples}/>
          </article>
          <article className="chart-panel quality-panel">
            <strong>{offline.passed}<span>/{offline.total}</span></strong>
            <h3>{t.quality}</h3><p>{t.qualityNote}</p>
            <DataLink file="offline-harness" label={t.samples}/>
          </article>
        </div>
        <a className="product-feature-link benchmark-method" href={`${REPOSITORY_URL}/blob/main/bench/README.md`}>{t.methods}<ArrowUpRight size={15}/></a>
      </div>
    </section>
  );
}
