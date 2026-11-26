import type { PerformanceMetric } from "@chorux/core";
import type { Storage } from "@chorux/storage";

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SAMPLES = 6000;
const MAX_DURATION_MS = 60 * 60 * 1000;

interface Sample { metric: PerformanceMetric; ms: number; at: number }
export interface PerformanceSeries { metric: PerformanceMetric; count: number; p50Ms: number; p95Ms: number }

export class PerformanceMetrics {
  private pendingPrune = 0;

  constructor(private readonly storage: Storage) {
    storage.db.exec(`CREATE TABLE IF NOT EXISTS performance_observations (
      id INTEGER PRIMARY KEY, metric TEXT NOT NULL, ms INTEGER NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_performance_observations_at ON performance_observations(at);`);
    this.prune();
  }

  record(metric: PerformanceMetric, elapsed: number | undefined): boolean {
    if (elapsed === undefined || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > MAX_DURATION_MS) return false;
    this.storage.db.query("INSERT INTO performance_observations(metric, ms, at) VALUES (?, ?, ?)").run(metric, Math.round(elapsed), Date.now());
    if (++this.pendingPrune >= 128) this.prune();
    return true;
  }

  export(): { version: 1; windowDays: number; summary: PerformanceSeries[]; samples: Sample[] } {
    const samples = this.storage.db.query<Sample, [number, number]>(
      "SELECT metric, ms, at FROM performance_observations WHERE at >= ? ORDER BY id DESC LIMIT ?",
    ).all(Date.now() - MAX_AGE_MS, MAX_SAMPLES);
    const byMetric = Map.groupBy(samples, (sample) => sample.metric);
    const summary = [...byMetric.entries()].map(([metric, entries]) => {
      const durations = entries.map((sample) => sample.ms).sort((a, b) => a - b);
      const percentile = (p: number) => durations[Math.ceil(durations.length * p) - 1];
      return { metric, count: durations.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
    }).sort((a, b) => a.metric.localeCompare(b.metric));
    return { version: 1, windowDays: 30, summary, samples };
  }

  private prune(): void {
    this.storage.db.query(`DELETE FROM performance_observations WHERE at < ? OR id <= (
      SELECT id FROM performance_observations ORDER BY id DESC LIMIT 1 OFFSET ?
    )`).run(Date.now() - MAX_AGE_MS, MAX_SAMPLES);
    this.pendingPrune = 0;
  }
}
