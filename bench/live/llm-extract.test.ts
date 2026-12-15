import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmClient } from "../adapters.js";
import { evaluateGate } from "../metrics.js";
import { emptyManifest, entryId, sha256 } from "./corpus.js";
import { llmExtractionMetrics, llmPagesFromCorpus, measureLlmExtraction, NOT_MEASURED, type LlmPage } from "./llm-extract.js";
import { runLiveCorpus } from "./suite.js";

const HTML = `<!DOCTYPE html><html><head><title>Blue Widget Deluxe | Shop</title></head><body>
<main><h1 class="title">Blue Widget Deluxe</h1><span class="price">$19.99</span><span class="brand">Acme</span>
<p class="desc">A very blue widget.</p></main></body></html>`;

const PAGE: LlmPage = {
  id: "product-shop-1",
  url: "https://shop.test/p/1",
  html: HTML,
  fields: { name: "Blue Widget Deluxe", price: "19.99", brand: "Acme Corp" },
};

/** Canned tool JSON in the shape the toolgen prompt asks for. */
function toolJson(selectors: Record<string, string>): string {
  return JSON.stringify({
    tools: [{
      name: "extract_product",
      description: "product fields for shop.test",
      inputSchema: { type: "object", properties: {} },
      _ghost_meta: {
        domain: "shop.test",
        url_pattern: "shop.test/p/1",
        type: "extract",
        version: 1,
        generated_at: "2026-01-01T00:00:00.000Z",
        selectors: Object.fromEntries(Object.entries(selectors).map(([f, s]) => [f, { primary: { method: "by_context", selector: s, confidence: 0.9 }, fallbacks: [] }])),
      },
    }],
  });
}

class FakeLlm implements LlmClient {
  calls = 0;
  constructor(private readonly answer: string | Error) {}
  async complete(): Promise<string> {
    this.calls++;
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
}

describe("measureLlmExtraction", () => {
  it('reports "not measured" (not 0) when no LLM client is configured', async () => {
    const r = await measureLlmExtraction([PAGE], undefined);
    expect(r.status).toBe(NOT_MEASURED);
    expect(NOT_MEASURED).toBe("not measured");
    if (r.status !== NOT_MEASURED) throw new Error("unreachable");
    expect(r.reason).toMatch(/no LLM/i);
    expect(r.pages).toBe(1);
    expect(r.fields).toBe(3);
    const { metrics, notMeasured } = llmExtractionMetrics(r);
    expect(metrics["extraction.toolgenRan"]).toBe(0);
    expect(metrics["extraction.toolgen.accuracy"]).toBeUndefined();
    expect(metrics["extraction.toolgen.correct"]).toBeUndefined();
    expect(notMeasured?.["extraction.toolgen"]).toMatch(/^not measured/);
  });

  it("runs toolgen + extraction with a (fake) client and scores each gold field", async () => {
    const llm = new FakeLlm(toolJson({ name: "h1.title", price: "span.price", brand: "span.brand" }));
    const r = await measureLlmExtraction([PAGE], llm);
    if (r.status !== "measured") throw new Error(`expected measured, got ${JSON.stringify(r)}`);
    expect(llm.calls).toBeGreaterThanOrEqual(1);
    expect(r.correct).toBe(2); // name, price ("$19.99" == "19.99")
    expect(r.wrong).toBe(1); // brand "Acme" != "Acme Corp"
    expect(r.abstained).toBe(0);
    expect(r.errors).toBe(0);
    expect(r.accuracy).toBeCloseTo(2 / 3, 4);
    expect(r.perPage[0]!.fields).toEqual({ name: "correct", price: "correct", brand: "wrong" });
    const { metrics, notMeasured } = llmExtractionMetrics(r);
    expect(metrics["extraction.toolgenRan"]).toBe(1);
    expect(metrics["extraction.toolgen.correct"]).toBe(2);
    expect(metrics["extraction.toolgen.wrong"]).toBe(1);
    expect(metrics["extraction.toolgen.accuracy"]).toBeCloseTo(2 / 3, 4);
    expect(notMeasured).toBeUndefined();
  });

  it("counts a field the generated tool does not return as abstained", async () => {
    const r = await measureLlmExtraction([PAGE], new FakeLlm(toolJson({ name: "h1.title" })));
    if (r.status !== "measured") throw new Error("expected measured");
    expect(r.correct).toBe(1);
    expect(r.abstained).toBe(2);
  });

  it("records a provider error per page and keeps those fields in the denominator", async () => {
    const r = await measureLlmExtraction([PAGE], new FakeLlm(new Error("upstream 529")));
    if (r.status !== "measured") throw new Error("expected measured");
    expect(r.errors).toBe(1);
    expect(r.correct).toBe(0);
    expect(r.accuracy).toBe(0);
    expect(r.perPage[0]!.error).toMatch(/529/);
  });

  it("honours maxPages", async () => {
    const llm = new FakeLlm(toolJson({ name: "h1.title" }));
    const r = await measureLlmExtraction([PAGE, { ...PAGE, id: "p2" }, { ...PAGE, id: "p3" }], llm, { maxPages: 2 });
    expect(r.pages).toBe(2);
  });
});

// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function corpus(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-llm-"));
  tmpDirs.push(dir);
  const m = emptyManifest();
  const id = entryId(PAGE.url, "product");
  const hash = sha256(HTML);
  m.entries.push({
    id, url: PAGE.url, category: "product", capturedAt: "2026-12-01T00:00:00.000Z", status: 200, finalUrl: PAGE.url, contentHash: hash, bytes: HTML.length,
    gold: { blocked: false, blockedDerivation: "rule", labelledHash: hash, extraction: { fields: PAGE.fields, derivation: "test" } },
  });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m));
  fs.mkdirSync(path.join(dir, "raw"));
  fs.writeFileSync(path.join(dir, "raw", `${id}.json`), JSON.stringify({ id, url: PAGE.url, finalUrl: PAGE.url, status: 200, capturedAt: m.entries[0]!.capturedAt, headers: {}, html: HTML }));
  return dir;
}

describe("LLM extraction on the live corpus", () => {
  it("collects labelled extraction pages from the corpus", () => {
    const dir = corpus();
    const pages = llmPagesFromCorpus({ BENCH_CORPUS_DIR: dir });
    expect(pages).toHaveLength(1);
    expect(pages[0]!.fields).toEqual(PAGE.fields);
  });

  it("runs end-to-end in the live suite with an injected client", async () => {
    const dir = corpus();
    const r = await runLiveCorpus({ BENCH_LIVE: "1", BENCH_CORPUS_DIR: dir }, { llm: new FakeLlm(toolJson({ name: "h1.title", price: "span.price", brand: "span.brand" })) });
    expect(r.metrics["extraction.toolgenRan"]).toBe(1);
    expect(r.metrics["extraction.toolgen.correct"]).toBe(2);
    expect(r.metrics["extraction.toolgen.wrong"]).toBe(1);
    expect(r.notMeasured?.["extraction.toolgen"]).toBeUndefined();
  });

  it('reports "not measured" in the live suite when no provider key is set', async () => {
    const dir = corpus();
    // no ANTHROPIC_API_KEY / HYPERCRAWL_LLM_PROVIDER in this env
    const r = await runLiveCorpus({ BENCH_LIVE: "1", BENCH_CORPUS_DIR: dir });
    expect(r.skipped).toBeFalsy();
    expect(r.metrics["extraction.toolgenRan"]).toBe(0);
    expect(r.metrics["extraction.toolgen.accuracy"]).toBeUndefined();
    expect(r.notMeasured?.["extraction.toolgen"]).toMatch(/^not measured/);
  });
});

describe("gate: unmeasured LLM extraction is ignored", () => {
  const live = (m: Record<string, number>) => ({ live: { metrics: { "corpus.pages": 5, "block.accuracy": 1, "block.recall": 1, "block.fpr": 0, "dataIntent.irrelevantSuccess": 0, "dataIntent.verdictCorrectRate": 1, ...m } } });

  it("passes when the current run did not measure toolgen extraction but the baseline did", () => {
    const f = evaluateGate(live({ "extraction.toolgenRan": 1, "extraction.toolgen.accuracy": 0.8 }), live({ "extraction.toolgenRan": 0 }));
    const g = f.find((x) => x.key === "extraction.toolgen.accuracy");
    expect(g).toBeDefined();
    expect(g!.ok).toBe(true);
    expect(g!.why).toMatch(/not measured/);
    expect(f.every((x) => x.ok)).toBe(true);
  });

  it("passes when neither run measured it", () => {
    const f = evaluateGate(live({ "extraction.toolgenRan": 0 }), live({ "extraction.toolgenRan": 0 }));
    expect(f.find((x) => x.key === "extraction.toolgen.accuracy")!.ok).toBe(true);
  });

  it("fails a real regression when both runs measured it on the same corpus", () => {
    const f = evaluateGate(live({ "extraction.toolgenRan": 1, "extraction.toolgen.accuracy": 0.8 }), live({ "extraction.toolgenRan": 1, "extraction.toolgen.accuracy": 0.6 }));
    expect(f.find((x) => x.key === "extraction.toolgen.accuracy")!.ok).toBe(false);
  });

  it("tolerates small model noise when both runs measured it", () => {
    const f = evaluateGate(live({ "extraction.toolgenRan": 1, "extraction.toolgen.accuracy": 0.8 }), live({ "extraction.toolgenRan": 1, "extraction.toolgen.accuracy": 0.78 }));
    expect(f.find((x) => x.key === "extraction.toolgen.accuracy")!.ok).toBe(true);
  });
});
