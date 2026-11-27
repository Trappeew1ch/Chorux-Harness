import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InsightsReport } from "@chorux/core";
import type { Storage } from "@chorux/storage";

export function buildInsightsReport(storage: Storage, opts?: { days?: number; saveHtmlDir?: string }): InsightsReport {
  const days = opts?.days ?? 30;
  const stats = storage.analyticsSummary(days);
  const { tokensIn, tokensOut, cachedTokens, costUsd } = stats.totals;
  const cacheHitRate = tokensIn > 0 ? Math.round((cachedTokens / tokensIn) * 100) : 0;

  const frictionPoints: InsightsReport["frictionPoints"] = [];
  for (const t of stats.toolStats) {
    if (t.errors > 0 && t.calls >= 2) {
      const rate = Math.round((t.errors / t.calls) * 100);
      if (rate >= 15) {
        frictionPoints.push({
          kind: "tool-errors",
          detail: `${t.name} errored on ${t.errors}/${t.calls} calls (${rate}%)`,
          count: t.errors,
        });
      }
    }
  }
  if (cacheHitRate < 25 && tokensIn > 50_000) {
    frictionPoints.push({
      kind: "low-cache",
      detail: `Prompt cache hit rate is ${cacheHitRate}% (${cachedTokens.toLocaleString()} cached of ${tokensIn.toLocaleString()} input tokens)`,
      count: 1,
    });
  }

  const recommendations: string[] = [];
  if (frictionPoints.some((f) => f.kind === "low-cache")) {
    recommendations.push("Keep sessions pinned to one model route and avoid changing project memory mid-turn to improve KV prompt caching.");
  }
  const topBash = stats.toolStats.find((t) => t.name === "Bash");
  if (topBash && topBash.errors > 3) {
    recommendations.push("Add recurring allowed shell prefixes (e.g. Bash(bun test:*)) or Trusted Paths in Safety Settings to reduce sandbox/permission retries.");
  }
  const lspTool = stats.toolStats.find((t) => t.name === "Lsp");
  if (!lspTool && stats.sessionCount > 2) {
    recommendations.push("Try /lsp or deferred Lsp symbol/reference lookups to navigate large files with fewer Grep/Read turns.");
  }
  if (!recommendations.length) {
    recommendations.push("Harness efficiency looks strong. Use /rewind for clean rollbacks and /btw for zero-overhead side questions.");
  }

  const report: InsightsReport = {
    generatedAt: Date.now(),
    sessionCount: stats.sessionCount,
    messageCount: stats.messageCount,
    tokensIn,
    tokensOut,
    cachedTokens,
    costUsd: Number(costUsd.toFixed(4)),
    cacheHitRate,
    topTools: stats.toolStats.slice(0, 12),
    topModels: stats.modelStats.slice(0, 8),
    dailyActivity: stats.daily.slice(-30),
    frictionPoints: frictionPoints.slice(0, 8),
    recommendations,
  };

  if (opts?.saveHtmlDir) {
    mkdirSync(opts.saveHtmlDir, { recursive: true });
    const outPath = join(opts.saveHtmlDir, `insights-${new Date().toISOString().slice(0, 10)}.html`);
    writeFileSync(outPath, renderInsightsHtml(report), "utf8");
    report.htmlReportPath = outPath;
  }

  return report;
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderInsightsHtml(report: InsightsReport): string {
  const maxTurns = Math.max(1, ...report.dailyActivity.map((d) => d.turns));
  const maxToolCalls = Math.max(1, ...report.topTools.map((t) => t.calls));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Chorux Harness Insights</title>
<style>
  :root {
    --bg: #0d0e11; --panel: #16181d; --panel2: #1c1f26; --line: #23262e;
    --ink: #ebebee; --muted: #b0b3bd; --dim: #737784; --green: #6fbf8f;
    --red: #dd7c7c; --gold: #c9a96e;
    --mono: "SF Mono", ui-monospace, Menlo, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 28px; background: var(--bg); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
    font-size: 13px; line-height: 1.5;
  }
  .wrap { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--line); padding-bottom: 12px; }
  h1 { margin: 0; font-size: 16px; font-weight: 500; letter-spacing: -0.01em; }
  .stamp { font-family: var(--mono); font-size: 11px; color: var(--dim); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
  .kpi-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim); }
  .kpi-val { font-size: 20px; font-weight: 500; font-family: var(--mono); margin-top: 4px; color: var(--ink); }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } }
  h2 { margin: 0 0 12px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); font-weight: 500; }
  .bar-row { display: grid; grid-template-columns: 110px 1fr 70px; align-items: center; gap: 8px; margin-bottom: 7px; font-size: 11.5px; }
  .bar-name { font-family: var(--mono); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .track { height: 7px; background: var(--bg); border-radius: 4px; overflow: hidden; border: 1px solid var(--line); }
  .fill { height: 100%; background: linear-gradient(90deg, var(--gold), #e0c58d); }
  .fill.err { background: var(--red); }
  .bar-meta { text-align: right; font-family: var(--mono); font-size: 10.5px; color: var(--dim); }
  .daily { display: flex; align-items: flex-end; gap: 4px; height: 96px; padding-top: 10px; }
  .day-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 8px; }
  .day-bar { width: 100%; background: var(--gold); border-radius: 3px 3px 0 0; opacity: 0.85; min-height: 3px; }
  ul { margin: 0; padding-left: 16px; color: var(--muted); }
  li { margin-bottom: 6px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Chorux Harness Insights (Last 30 Days)</h1>
    <span class="stamp">${esc(new Date(report.generatedAt).toLocaleString())}</span>
  </header>

  <div class="kpis">
    <div class="card"><div class="kpi-label">Sessions / Msgs</div><div class="kpi-val">${report.sessionCount} / ${report.messageCount}</div></div>
    <div class="card"><div class="kpi-label">Input / Output Tokens</div><div class="kpi-val">${(report.tokensIn / 1000).toFixed(1)}k / ${(report.tokensOut / 1000).toFixed(1)}k</div></div>
    <div class="card"><div class="kpi-label">Prompt Cache Hit</div><div class="kpi-val">${report.cacheHitRate}%</div></div>
    <div class="card"><div class="kpi-label">Estimated Cost</div><div class="kpi-val">$${report.costUsd.toFixed(2)}</div></div>
  </div>

  <div class="card">
    <h2>Daily Turn Activity</h2>
    <div class="daily">
      ${report.dailyActivity.length
        ? report.dailyActivity.map((d) => `<div class="day-col" title="${esc(d.date)}: ${d.turns} turns, $${d.costUsd.toFixed(3)}"><div class="day-bar" style="height:${Math.max(4, Math.round((d.turns / maxTurns) * 82))}px"></div></div>`).join("")
        : '<span style="color:var(--dim)">No usage recorded yet.</span>'}
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Top Tools &amp; Latency</h2>
      ${report.topTools.map((t) => `
        <div class="bar-row">
          <span class="bar-name">${esc(t.name)}</span>
          <div class="track"><div class="fill ${t.errors > t.calls * 0.2 ? "err" : ""}" style="width:${Math.round((t.calls / maxToolCalls) * 100)}%"></div></div>
          <span class="bar-meta">${t.calls}× (${t.avgMs}ms)</span>
        </div>`).join("") || '<span style="color:var(--dim)">No tool calls yet.</span>'}
    </div>

    <div class="card">
      <h2>Friction &amp; Recommendations</h2>
      ${report.frictionPoints.length ? `<ul>${report.frictionPoints.map((f) => `<li>${esc(f.detail)}</li>`).join("")}</ul>` : '<p style="color:var(--green);margin:0 0 8px">No major friction hotspots detected.</p>'}
      <h2 style="margin-top:14px">Actionable Next Steps</h2>
      <ul>${report.recommendations.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    </div>
  </div>
</div>
</body>
</html>`;
}
