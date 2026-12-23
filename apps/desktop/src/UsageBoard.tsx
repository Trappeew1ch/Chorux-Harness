import { useCallback, useEffect, useMemo, useState } from "react";
import { BarChart3, Download, PanelLeft, RefreshCw } from "lucide-react";
import type { AnalyticsReport } from "./types";
import { api } from "./api";
import { classNames } from "./util";

interface Props {
  onShowSidebar?: () => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

const PERIODS = [7, 14, 30, 90] as const;

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtUsd(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function UsageBoard({ onShowSidebar, onToast }: Props) {
  const [days, setDays] = useState<number>(30);
  const [metric, setMetric] = useState<"tokens" | "cost">("tokens");
  const [report, setReport] = useState<AnalyticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const load = useCallback(async (windowDays: number) => {
    setLoading(true);
    try {
      const data = await api.analytics(windowDays);
      setReport(data);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  const daily = report?.daily ?? [];
  const maxVal = useMemo(() => {
    if (!daily.length) return 1;
    if (metric === "cost") {
      return Math.max(0.001, ...daily.map((d) => d.costUsd));
    }
    return Math.max(100, ...daily.map((d) => Math.max(d.tokensIn, d.cachedTokens) + d.tokensOut));
  }, [daily, metric]);

  const hoveredDay = hoveredIdx !== null && daily[hoveredIdx]
    ? daily[hoveredIdx]
    : daily.at(-1) ?? null;

  const totalTokens = Math.max(report?.totals.tokensIn ?? 0, report?.totals.cachedTokens ?? 0) + (report?.totals.tokensOut ?? 0);
  const toolErrorRate = report && report.totals.toolCalls > 0
    ? Math.round((report.totals.toolErrors / report.totals.toolCalls) * 100)
    : 0;

  const maxBotTokens = Math.max(1, ...(report?.byBot.map((b) => Math.max(b.tokensIn, b.cachedTokens) + b.tokensOut) ?? [1]));

  return (
    <div className="bots-automations-view">
      <header className="bots-automations-head">
        <div>
          <div className="bots-automations-title-row">
            {onShowSidebar && (
              <button type="button" className="ghost-mini" title="Show sidebar" onClick={onShowSidebar}>
                <PanelLeft size={14} />
              </button>
            )}
            <BarChart3 size={18} />
            <h1>Usage</h1>
          </div>
          <p>Расход токенов, эффективность Prompt Cache, нагрузка по ботам, моделям и инструментам.</p>
        </div>
        <div className="bots-automations-head-actions">
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              className={classNames("ghost-mini", days === p && "is-active")}
              onClick={() => setDays(p)}
            >
              {p}d
            </button>
          ))}
          <a className="ghost-mini" href={api.analyticsCsvUrl(days)} download>
            <Download size={12} /> CSV
          </a>
          <button type="button" className="ghost-mini" title="Обновить" onClick={() => void load(days)}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
      </header>

      {loading && !report ? (
        <div className="hub-empty">Собираем аналитику…</div>
      ) : report ? (
        <>
          <section className="usage-kpi-grid">
            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Total Spend ({report.days}d)</span>
              <strong className="usage-kpi-value">{fmtUsd(report.totals.costUsd)}</strong>
              <span className="usage-kpi-sub">
                ≈ {fmtUsd(report.totals.costUsd / Math.max(1, report.days))} / day
              </span>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Tokens Processed</span>
              <strong className="usage-kpi-value">{fmtCompact(totalTokens)}</strong>
              <span className="usage-kpi-sub">
                In {fmtCompact(report.totals.tokensIn)} · Out {fmtCompact(report.totals.tokensOut)}
              </span>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Prompt Cache Efficiency</span>
              <strong className="usage-kpi-value">{Math.round(report.totals.cacheHitRate * 100)}%</strong>
              <span className="usage-kpi-sub">
                {fmtCompact(report.totals.cachedTokens)} cached tokens
              </span>
            </article>

            <article className="usage-kpi-card">
              <span className="usage-kpi-label">Sessions & Tools</span>
              <strong className="usage-kpi-value">
                {report.totals.sessions} / {fmtCompact(report.totals.toolCalls)}
              </strong>
              <span className="usage-kpi-sub">
                {report.totals.messages} messages · {toolErrorRate}% tool errors
              </span>
            </article>
          </section>

          <section className="usage-chart-card">
            <div className="usage-chart-head">
              <div>
                <h2>Daily Activity</h2>
                {hoveredDay && (
                  <p className="usage-chart-meta">
                    <strong>{hoveredDay.date}</strong> · {hoveredDay.sessions} sessions ·{" "}
                    In {fmtCompact(hoveredDay.tokensIn)} · Out {fmtCompact(hoveredDay.tokensOut)} ·{" "}
                    Cached {fmtCompact(hoveredDay.cachedTokens)} · {fmtUsd(hoveredDay.costUsd)}
                  </p>
                )}
              </div>
              <div className="usage-chart-controls">
                {metric === "tokens" && (
                  <div className="usage-legend">
                    <span><i className="dot-in" /> Input</span>
                    <span><i className="dot-out" /> Output</span>
                    <span><i className="dot-cache" /> Cached</span>
                  </div>
                )}
                <button
                  type="button"
                  className={classNames("ghost-mini", metric === "tokens" && "is-active")}
                  onClick={() => setMetric("tokens")}
                >
                  Tokens
                </button>
                <button
                  type="button"
                  className={classNames("ghost-mini", metric === "cost" && "is-active")}
                  onClick={() => setMetric("cost")}
                >
                  Spend
                </button>
              </div>
            </div>

            {totalTokens === 0 && report.totals.costUsd === 0 ? (
              <div className="hub-empty">За выбранный период {report.days} дней нет зафиксированных токенов.</div>
            ) : (
              <div className="usage-svg-wrap">
                <svg viewBox="0 0 760 210" className="usage-svg" preserveAspectRatio="none">
                  {[0.25, 0.5, 0.75].map((pct) => (
                    <line
                      key={pct}
                      x1="0"
                      x2="760"
                      y1={190 - 170 * pct}
                      y2={190 - 170 * pct}
                      stroke="var(--line)"
                      strokeDasharray="3 3"
                    />
                  ))}
                  {daily.map((d, i) => {
                    const slotW = 760 / Math.max(1, daily.length);
                    const barW = Math.max(3, Math.min(24, slotW * 0.72));
                    const x = i * slotW + (slotW - barW) / 2;
                    if (metric === "cost") {
                      const h = Math.max(d.costUsd > 0 ? 3 : 0, (d.costUsd / maxVal) * 170);
                      return (
                        <g key={d.date} onMouseEnter={() => setHoveredIdx(i)}>
                          <rect x={i * slotW} y={0} width={slotW} height={210} fill="transparent" />
                          <rect
                            x={x}
                            y={190 - h}
                            width={barW}
                            height={h}
                            rx={2}
                            fill="var(--ink)"
                            opacity={hoveredIdx === i ? 0.9 : 0.65}
                          />
                        </g>
                      );
                    }

                    const uncachedIn = Math.max(0, d.tokensIn - d.cachedTokens);
                    const hIn = (uncachedIn / maxVal) * 170;
                    const hOut = (d.tokensOut / maxVal) * 170;
                    const hCache = (d.cachedTokens / maxVal) * 170;
                    let yCursor = 190;
                    const yIn = (yCursor -= hIn);
                    const yOut = (yCursor -= hOut);
                    const yCache = (yCursor -= hCache);

                    return (
                      <g key={d.date} onMouseEnter={() => setHoveredIdx(i)}>
                        <rect x={i * slotW} y={0} width={slotW} height={210} fill="transparent" />
                        {hIn > 0 && <rect x={x} y={yIn} width={barW} height={hIn} fill="var(--muted)" opacity={hoveredIdx === i ? 0.95 : 0.75} />}
                        {hOut > 0 && <rect x={x} y={yOut} width={barW} height={hOut} fill="var(--ink)" opacity={hoveredIdx === i ? 1 : 0.85} />}
                        {hCache > 0 && <rect x={x} y={yCache} width={barW} height={hCache} fill="var(--green)" opacity={hoveredIdx === i ? 0.95 : 0.75} />}
                      </g>
                    );
                  })}
                </svg>
                <div className="usage-axis-dates">
                  <span>{daily[0]?.date ?? ""}</span>
                  <span>{daily[Math.floor(daily.length / 2)]?.date ?? ""}</span>
                  <span>{daily.at(-1)?.date ?? ""}</span>
                </div>
              </div>
            )}
          </section>

          <section className="usage-breakdown-grid">
            <article className="usage-panel">
              <h3>By Bot vs Direct Chat</h3>
              {report.byBot.length === 0 ? (
                <p className="usage-empty-row">Нет данных по сессиям.</p>
              ) : (
                <div className="usage-rows">
                  {report.byBot.map((b) => {
                    const totalIn = Math.max(b.tokensIn, b.cachedTokens);
                    const total = totalIn + b.tokensOut;
                    const pct = Math.max(4, Math.round((total / maxBotTokens) * 100));
                    const cachePct = totalIn > 0
                      ? Math.min(100, Math.round((b.cachedTokens / totalIn) * 100))
                      : 0;
                    return (
                      <div className="usage-row" key={b.botId}>
                        <div className="usage-row-head">
                          <strong>{b.botName}</strong>
                          <span>{fmtCompact(total)} · {cachePct}% cache · {fmtUsd(b.costUsd)}</span>
                        </div>
                        <div className="usage-bar-track">
                          <div className="usage-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <div className="usage-row-sub">{b.sessions} sessions</div>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>

            <article className="usage-panel">
              <h3>By Model</h3>
              {report.byModel.length === 0 ? (
                <p className="usage-empty-row">Нет данных по моделям.</p>
              ) : (
                <div className="usage-table">
                  {report.byModel.map((m) => (
                    <div className="usage-table-row" key={m.model}>
                      <span className="usage-table-name" title={m.model}>{m.model}</span>
                      <span className="usage-table-meta">{m.calls} turns · {fmtCompact(m.tokensIn + m.tokensOut)}</span>
                      <strong className="usage-table-cost">{fmtUsd(m.costUsd)}</strong>
                    </div>
                  ))}
                </div>
              )}
            </article>

            <article className="usage-panel">
              <h3>By Tool</h3>
              {report.byTool.length === 0 ? (
                <p className="usage-empty-row">Инструменты ещё не вызывались.</p>
              ) : (
                <div className="usage-table">
                  {report.byTool.map((t) => {
                    const errRate = t.calls > 0 ? Math.round((t.errors / t.calls) * 100) : 0;
                    return (
                      <div className="usage-table-row" key={t.name}>
                        <span className="usage-table-name">{t.name}</span>
                        <span className="usage-table-meta">{t.calls} calls · {t.avgMs}ms</span>
                        <span className={classNames("usage-err-label", errRate > 10 && "is-warn")}>
                          {errRate}% err
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          </section>
        </>
      ) : null}
    </div>
  );
}
