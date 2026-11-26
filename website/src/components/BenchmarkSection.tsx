import { ArrowUpRight } from "lucide-react";
import { useI18n } from "../i18n/I18n";
import { HTML_LANGUAGE } from "../i18n/locale";
import { REPOSITORY_URL } from "../data/github";
import chat from "../data/measurements/chat-switch.json";
import offline from "../data/measurements/offline-harness.json";
import invoice from "../data/measurements/invoice-comparison.json";

type Result = {
  runner: "chorux" | "opencode";
  outcome: string;
  elapsedMs: number | null;
  input: number | null;
  output: number | null;
};

const COPY = {
  en: {
    title: "Measured performance",
    description: "Switching chats, completing a coding task, and verifying a result are three different measurements.",
    chatTitle: "Time to display a chat",
    chatDescription: (chats: number, messages: number, cpu: string) => `${chats} chats, ${messages} messages each. First visible content in the browser on ${cpu}.`,
    cached: "Cached", cold: "First open", ms: "ms", samples: "samples", p50: "Median", p95: "95th percentile",
    quality: "Harness checks",
    qualityDescription: "Scripted offline scenarios check whether unfinished work continues, failed tests are rerun, and edits invalidate earlier verification.",
    checks: "scenarios passed", rawChat: "Raw timings", rawOffline: "Scenario results",
    compare: "One task, one shared model",
    comparisonDescription: "The invoice patch is graded by six independent cases. Runtime includes launch and model calls. Token counts come from the provider.",
    runner: "Harness", passed: "Passed", time: "Median time", tokens: "Median tokens", sec: "s",
    wait: "Awaiting a compatible route for the same model",
    noResults: "The public Zen endpoint returned HTTP 429 during the shared-model pilot. OpenCode answered a separate connectivity check through its native client. The coding fixture has no comparable result yet.",
    provider: "Provider and model",
    comparisonNote: "Single-task pilot on a free model. Timing and token medians use passing runs. See the raw results for every attempt and the separate input and output counts.",
    rawComparison: "All attempts", methods: "Reproduce these measurements",
  },
  ru: {
    title: "Производительность в цифрах",
    description: "Скорость открытия чата, время решения задачи и качество проверок измеряем отдельно.",
    chatTitle: "Время открытия чата",
    chatDescription: (chats: number, messages: number, cpu: string) => `${chats} чатов по ${messages} сообщений. Замеряли появление первого содержимого в браузере на ${cpu}.`,
    cached: "Из кеша", cold: "Первое открытие", ms: "мс", samples: "замеров", p50: "Медиана", p95: "95-й перцентиль",
    quality: "Проверки харнеса",
    qualityDescription: "Офлайн-сценарии проверяют, что агент продолжает незавершённую работу, повторяет упавшие тесты и помечает прежнюю проверку устаревшей после новой правки.",
    checks: "сценариев пройдено", rawChat: "Исходные замеры", rawOffline: "Результаты сценариев",
    compare: "Одна задача, одна модель",
    comparisonDescription: "Правку расчёта скидок проверяют шесть независимых тестов. Время включает запуск и вызовы модели. Токены считаем по данным провайдера.",
    runner: "Харнес", passed: "Пройдено", time: "Время, медиана", tokens: "Токены, медиана", sec: "с",
    wait: "Ждём совместимый маршрут к той же модели",
    noResults: "На общем прямом маршруте Zen ответил HTTP 429. OpenCode ответил на отдельный пробный запрос в своём клиенте. Сопоставимого результата решения задачи пока нет.",
    provider: "Провайдер и модель",
    comparisonNote: "Пилот на одной задаче и бесплатной модели. Медианы времени и токенов считаются по успешным прогонам. В исходных данных есть все попытки и разбивка токенов по входу и выходу.",
    rawComparison: "Все попытки", methods: "Как воспроизвести замеры",
  },
  zh: {
    title: "可复现的性能数据",
    description: "分别测量聊天加载速度、完成编程任务的时间和任务验证行为。",
    chatTitle: "聊天首次显示耗时",
    chatDescription: (chats: number, messages: number, cpu: string) => `${chats} 个会话，每个 ${messages} 条消息。在 ${cpu} 上测量浏览器首次显示内容所需的时间。`,
    cached: "已缓存", cold: "首次打开", ms: "毫秒", samples: "次测量", p50: "中位数", p95: "第 95 百分位",
    quality: "运行框架检查",
    qualityDescription: "离线脚本检查未完成任务能否继续、失败的测试会不会重跑，以及编辑后先前的验证是否失效。",
    checks: "个场景通过", rawChat: "原始计时", rawOffline: "场景结果",
    compare: "同一任务，同一模型",
    comparisonDescription: "用六项独立测试验证发票折扣修复。耗时包含启动与模型调用，令牌数来自模型服务。",
    runner: "运行框架", passed: "通过", time: "耗时中位数", tokens: "令牌数中位数", sec: "秒",
    wait: "等待支持同一模型的连接方式",
    noResults: "公共 Zen 接口在试跑时返回 HTTP 429。OpenCode 原生客户端通过了单独的连通性测试，编程任务仍缺少可比结果。",
    provider: "服务和模型",
    comparisonNote: "这是使用免费模型的单任务试验。中位数基于通过的运行，原始数据包含全部尝试以及输入、输出令牌数。",
    rawComparison: "所有运行", methods: "复现测试",
  },
};

const RESULT_NAMES = { chorux: "Chorux", opencode: "OpenCode" } as const;

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function BenchmarkSection() {
  const { lang } = useI18n();
  const c = COPY[lang];
  const base = import.meta.env.BASE_URL;
  const raw = (name: string) => `${base}benchmarks/${name}.json`;
  const number = new Intl.NumberFormat(HTML_LANGUAGE[lang], { maximumFractionDigits: 1 });
  const maximum = Math.ceil(Math.max(...chat.metrics.map((entry) => entry.p95Ms)) / 10) * 10;
  const comparison = invoice.results as Result[];
  const hasComparableRuns = Object.keys(RESULT_NAMES).every((runner) => comparison.some((run) => run.runner === runner && run.outcome === "pass"));
  const rows = Object.entries(RESULT_NAMES).map(([id, name]) => {
    const runs = comparison.filter((result) => result.runner === id);
    const passed = runs.filter(({ outcome }) => outcome === "pass");
    const elapsed = median(passed.flatMap(({ elapsedMs }) => elapsedMs === null ? [] : [elapsedMs / 1000]));
    const tokens = median(passed.flatMap(({ input, output }) => input === null || output === null ? [] : [input + output]));
    return { name, runs: runs.length, passed: passed.length, elapsed, tokens };
  });

  return (
    <section className="section launch-benchmarks" id="benchmarks" aria-labelledby="benchmark-heading">
      <div className="wrap">
        <header className="launch-section-heading">
          <h2 id="benchmark-heading" className="display">{c.title}</h2>
          <p className="lede">{c.description}</p>
        </header>
        <div className="bench-grid">
          <figure className="bench-panel">
            <figcaption>
              <h3>{c.chatTitle}</h3>
              <p>{c.chatDescription(chat.fixture.chats, chat.fixture.messagesPerChat, chat.environment.cpu)}</p>
            </figcaption>
            <div className="bench-series">
              {chat.metrics.map(({ metric, p50Ms, p95Ms, count }) => (
                <div className="bench-reading" key={metric}>
                  <div><strong>{metric === "chat_first_content_cached" ? c.cached : c.cold}</strong><small>{count} {c.samples}</small></div>
                  <div className="bench-track" aria-hidden="true">
                    <span className="bench-range" style={{ width: `${p95Ms / maximum * 100}%` }} />
                    <span className="bench-median" style={{ width: `${p50Ms / maximum * 100}%` }} />
                  </div>
                  <div className="bench-values"><span>{c.p50} <b>{p50Ms} {c.ms}</b></span><span>{c.p95} <b>{p95Ms} {c.ms}</b></span></div>
                </div>
              ))}
            </div>
            <a className="bench-link" href={raw("chat-switch")}>{c.rawChat}<ArrowUpRight size={13} aria-hidden="true" /></a>
          </figure>
          <article className="bench-panel bench-quality">
            <h3>{c.quality}</h3>
            <p className="bench-score">{offline.passed}<span>/{offline.total}</span></p>
            <p className="bench-score-label">{c.checks}</p>
            <p className="bench-muted">{c.qualityDescription}</p>
            <a className="bench-link" href={raw("offline-harness")}>{c.rawOffline}<ArrowUpRight size={13} aria-hidden="true" /></a>
          </article>
        </div>
        <article className="bench-panel bench-comparison">
          <h3>{c.compare}</h3>
          <p className="bench-muted">{c.comparisonDescription}</p>
          <p className="bench-model">{c.provider} <code>OpenCode Zen · {invoice.model}</code></p>
          {hasComparableRuns ? (
            <>
              <div className="bench-table-wrap">
                <table className="bench-table">
                  <thead><tr><th scope="col">{c.runner}</th><th scope="col">{c.passed}</th><th scope="col">{c.time}</th><th scope="col">{c.tokens}</th></tr></thead>
                  <tbody>
                    {rows.map(({ name, passed, runs, elapsed, tokens }) => (
                      <tr key={name}><th scope="row">{name}</th><td>{runs ? `${passed}/${runs}` : "—"}</td>
                        <td>{elapsed === null ? "—" : `${number.format(elapsed)} ${c.sec}`}</td>
                        <td>{tokens === null ? "—" : number.format(tokens)}</td></tr>
                    ))}
                    {["Codex", "Claude Code"].map((name) => <tr key={name}><th scope="row">{name}</th><td colSpan={3} className="bench-pending">{c.wait}</td></tr>)}
                  </tbody>
                </table>
              </div>
              <p className="bench-muted">{c.comparisonNote}</p>
            </>
          ) : (
            <>
              <p className="bench-muted">{c.noResults}</p>
              <p className="bench-pending">Codex · Claude Code — {c.wait}</p>
            </>
          )}
          <div className="bench-links">
            {comparison.length > 0 && <a className="bench-link" href={raw("invoice-comparison")}>{c.rawComparison}<ArrowUpRight size={13} aria-hidden="true" /></a>}
            <a className="bench-link" href={`${REPOSITORY_URL}/blob/main/bench/README.md`}>{c.methods}<ArrowUpRight size={13} aria-hidden="true" /></a>
          </div>
        </article>
      </div>
    </section>
  );
}
