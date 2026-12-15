import { describe, expect, it } from "vitest";
import type { BenchResults, SuiteResult } from "../lib/types.js";
import { buildSections, renderHtml, renderMarkdown } from "./generate.js";

function results(label: string, suites: Record<string, SuiteResult>): { file: string; r: BenchResults } {
  return {
    file: `bench/results/${label}.json`,
    r: { schema: 1, label, generatedAt: "2026-12-12T10:00:00.000Z", env: { node: "v22", platform: "linux-x64" }, durationMs: 1, fixtureCounts: {}, suites },
  };
}

const LIVE_BASE: Record<string, number> = {
  "corpus.pages": 272, "block.n": 272, "block.blocked": 35, "block.accuracy": 0.971, "block.recall": 0.943, "block.fpr": 0.023, "block.fp": 5, "block.fn": 2,
  "dataIntent.n": 200, "dataIntent.verdictCorrectRate": 0.888, "dataIntent.goldSuccess": 100, "dataIntent.predictedSuccess": 90, "dataIntent.irrelevantSuccess": 0, "dataIntent.missedSuccess": 20,
  "extraction.pages": 150, "extraction.fields": 320, "extraction.cheapRungFieldRecall": 0.6,
};

describe("results page: trust sections", () => {
  it('shows LLM extraction as "not measured", never as a 0 score', () => {
    const live: SuiteResult = {
      name: "live", metrics: { ...LIVE_BASE, "extraction.toolgenRan": 0 }, cases: [], durationMs: 1,
      notMeasured: { "extraction.toolgen": "not measured: no LLM provider key set" },
    };
    const md = renderMarkdown(buildSections([results("weekly-live", { live })], null));
    expect(md).toMatch(/toolgen.*not measured/i);
    expect(md).not.toMatch(/toolgen accuracy \| 0/);
  });

  it("shows inter-labeller agreement (Cohen's kappa) when measured, and says so when not", () => {
    const measured: SuiteResult = {
      name: "live", cases: [], durationMs: 1,
      metrics: { ...LIVE_BASE, "agreement.overlap": 60, "agreement.block.n": 60, "agreement.block.kappa": 0.4, "agreement.block.observed": 0.7, "agreement.dataIntent.n": 50, "agreement.dataIntent.kappa": 0.8123, "agreement.dataIntent.observed": 0.9 },
    };
    const md = renderMarkdown(buildSections([results("a", { live: measured })], null));
    expect(md).toMatch(/Inter-labeller agreement/);
    expect(md).toMatch(/0\.4\b/);
    expect(md).toMatch(/fair/);
    expect(md).toMatch(/0\.8123/);
    expect(md).toMatch(/almost perfect/);

    const none: SuiteResult = { name: "live", cases: [], durationMs: 1, metrics: { ...LIVE_BASE }, notMeasured: { agreement: "not measured: no second label file" } };
    const md2 = renderMarkdown(buildSections([results("b", { live: none })], null));
    expect(md2).toMatch(/Inter-labeller agreement/);
    expect(md2).toMatch(/not measured: no second label file/);
  });

  it("shows per-vantage block results and cross-vantage disagreement", () => {
    const live: SuiteResult = {
      name: "live", cases: [], durationMs: 1,
      metrics: {
        ...LIVE_BASE, vantages: 1,
        "vantage.browser-proxy.block.n": 250, "vantage.browser-proxy.block.accuracy": 0.95, "vantage.browser-proxy.block.recall": 0.9, "vantage.browser-proxy.block.fpr": 0.03,
        "vantage.browser-proxy.paired": 240, "vantage.browser-proxy.servedDisagreement": 12, "vantage.browser-proxy.servedDisagreementRate": 0.05, "vantage.browser-proxy.predDisagreement": 10,
      },
    };
    const md = renderMarkdown(buildSections([results("c", { live })], null));
    expect(md).toMatch(/Vantage/);
    expect(md).toMatch(/browser-proxy/);
    expect(md).toMatch(/\| 12 \|/);
    expect(md).toMatch(/5\.0%/);
  });

  it("shows the live smoke run when present and stays self-contained HTML", () => {
    const smoke: SuiteResult = { name: "live-smoke", cases: [], durationMs: 1, metrics: { urls: 5, okRate: 0.8, blocked: 1, dataSuccess: 3, usd: 0, meanWallMs: 420 } };
    const rep = buildSections([results("weekly-live", { "live-smoke": smoke })], null);
    const md = renderMarkdown(rep);
    expect(md).toMatch(/Live smoke/);
    expect(md).toMatch(/80\.0%/);
    const html = renderHtml(rep);
    expect(html).not.toMatch(/<script|https?:\/\/(?!www\.w3)/);
  });
});
