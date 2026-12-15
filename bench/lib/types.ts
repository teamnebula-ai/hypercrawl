/** Shared result shapes for every suite. Results JSON is built from these. */

export type MetricValue = number;

export interface SuiteResult {
  name: string;
  /** True when the suite did not run (e.g. live without BENCH_LIVE=1). */
  skipped?: boolean;
  skipReason?: string;
  /** Flat numeric metrics; keys are stable and referenced by bench/metrics.ts. */
  metrics: Record<string, MetricValue>;
  /**
   * Metric groups that were NOT measured in this run, with the reason (e.g.
   * {"extraction.toolgen": "not measured: no LLM provider configured"}). Their numeric
   * metrics are absent, never 0; the results page shows "not measured".
   */
  notMeasured?: Record<string, string>;
  /** Per-fixture detail, for debugging regressions. */
  cases: Array<Record<string, unknown>>;
  durationMs: number;
}

export interface BenchResults {
  schema: 1;
  label: string;
  generatedAt: string;
  env: { node: string; platform: string };
  durationMs: number;
  fixtureCounts: Record<string, number>;
  suites: Record<string, SuiteResult>;
}
