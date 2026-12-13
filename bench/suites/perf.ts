/**
 * Suite 5 — perf. Per-call latency over the whole fixture corpus, after one
 * warm-up pass. Reports p50/p95 in milliseconds and calls per second. Numbers are
 * machine-dependent, so the gate only trips on gross (order-of-magnitude) slowdowns.
 */
import { detectBlock, embeddedOf, markdownOf, runExtract } from "../adapters.js";
import {
  loadBlockFixtures,
  loadDataIntentFixtures,
  loadExtractionFixtures,
  loadToolgenFixtures,
} from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { percentile, round } from "../lib/util.js";

const ITERATIONS = Number(process.env.BENCH_PERF_ITERATIONS ?? 30);

function measure(inputs: Array<() => unknown>): { p50: number; p95: number; opsPerSec: number; calls: number } {
  for (const fn of inputs) fn(); // warm-up
  const samples: number[] = [];
  let total = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    for (const fn of inputs) {
      const s = process.hrtime.bigint();
      fn();
      const ms = Number(process.hrtime.bigint() - s) / 1e6;
      samples.push(ms);
      total += ms;
    }
  }
  samples.sort((a, b) => a - b);
  return {
    p50: round(percentile(samples, 50), 3),
    p95: round(percentile(samples, 95), 3),
    opsPerSec: total > 0 ? Math.round((samples.length / total) * 1000) : 0,
    calls: samples.length,
  };
}

export function runPerf(): SuiteResult {
  const t0 = performance.now();
  const blocks = loadBlockFixtures();
  const pages = [
    ...blocks.map((b) => b.html),
    ...loadDataIntentFixtures().map((d) => d.html),
    ...loadExtractionFixtures().flatMap((e) => [e.original, e.redesigned]),
    ...loadToolgenFixtures().map((t) => t.html),
  ];
  const extraction = loadExtractionFixtures();
  const targets: Record<string, Array<() => unknown>> = {
    htmlToMarkdown: pages.map((h) => () => markdownOf(h)),
    extractEmbeddedData: pages.map((h) => () => embeddedOf(h)),
    looksBlocked: blocks.map((b) => () => detectBlock(b.html, b.status)),
    runExtractTool: extraction.map((e) => () => runExtract(e.tool, e.redesigned)),
  };
  const metrics: Record<string, number> = { iterations: ITERATIONS, pages: pages.length };
  const cases: SuiteResult["cases"] = [];
  for (const [name, inputs] of Object.entries(targets)) {
    const m = measure(inputs);
    metrics[`${name}.p50Ms`] = m.p50;
    metrics[`${name}.p95Ms`] = m.p95;
    metrics[`${name}.opsPerSec`] = m.opsPerSec;
    cases.push({ id: name, ...m });
  }
  return { name: "perf", metrics, cases, durationMs: Math.round(performance.now() - t0) };
}
