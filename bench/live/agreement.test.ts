import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agreementMetrics,
  cohensKappa,
  computeAgreement,
  exportSample,
  interpretKappa,
  secondLabelsPath,
  validateSecondLabels,
  type SecondLabelFile,
} from "./agreement.js";
import { CATEGORIES, emptyManifest, entryId, sha256, type CorpusEntry, type CorpusManifest } from "./corpus.js";
import { runLiveCorpus } from "./suite.js";

/** Expand a 2x2 table (rows = rater A yes/no, columns = rater B yes/no) into rating pairs. */
function pairs2x2(yy: number, yn: number, ny: number, nn: number): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < yy; i++) out.push(["yes", "yes"]);
  for (let i = 0; i < yn; i++) out.push(["yes", "no"]);
  for (let i = 0; i < ny; i++) out.push(["no", "yes"]);
  for (let i = 0; i < nn; i++) out.push(["no", "no"]);
  return out;
}

describe("cohensKappa (textbook values)", () => {
  it("50 items, 20/5/10/15: p_o = 0.70, p_e = 0.50, kappa = 0.40", () => {
    const k = cohensKappa(pairs2x2(20, 5, 10, 15));
    expect(k.n).toBe(50);
    expect(k.observed).toBeCloseTo(0.7, 10);
    expect(k.expected).toBeCloseTo(0.5, 10);
    expect(k.kappa).toBeCloseTo(0.4, 10);
  });

  it("same observed agreement, different marginals: 45/15/25/15 -> 0.1304, 25/35/5/35 -> 0.2593", () => {
    const a = cohensKappa(pairs2x2(45, 15, 25, 15));
    expect(a.observed).toBeCloseTo(0.6, 10);
    expect(a.expected).toBeCloseTo(0.54, 10);
    expect(a.kappa!).toBeCloseTo(0.1304, 4);
    const b = cohensKappa(pairs2x2(25, 35, 5, 35));
    expect(b.observed).toBeCloseTo(0.6, 10);
    expect(b.expected).toBeCloseTo(0.46, 10);
    expect(b.kappa!).toBeCloseTo(0.2593, 4);
  });

  it("perfect agreement is 1, systematic disagreement with balanced marginals is -1", () => {
    expect(cohensKappa(pairs2x2(7, 0, 0, 3)).kappa).toBeCloseTo(1, 10);
    expect(cohensKappa(pairs2x2(0, 5, 5, 0)).kappa).toBeCloseTo(-1, 10);
  });

  it("handles more than two categories", () => {
    // 3 categories, 10 items: agreement on 7; marginals A = (4,3,3), B = (3,4,3).
    const p: Array<[string, string]> = [
      ["a", "a"], ["a", "a"], ["a", "a"], ["a", "b"],
      ["b", "b"], ["b", "b"], ["b", "c"],
      ["c", "c"], ["c", "c"], ["c", "b"],
    ];
    const k = cohensKappa(p);
    // p_o = 0.7; p_e = (4*3 + 3*4 + 3*3) / 100 = 0.33; kappa = 0.37 / 0.67
    expect(k.observed).toBeCloseTo(0.7, 10);
    expect(k.expected).toBeCloseTo(0.33, 10);
    expect(k.kappa!).toBeCloseTo(0.37 / 0.67, 10);
    expect(k.categories).toEqual(["a", "b", "c"]);
  });

  it("is undefined (null) when chance agreement is 1 or there are no items", () => {
    expect(cohensKappa(pairs2x2(10, 0, 0, 0)).kappa).toBeNull();
    expect(cohensKappa([]).kappa).toBeNull();
  });

  it("accepts boolean ratings", () => {
    expect(cohensKappa([[true, true], [false, false], [true, false], [false, false]]).n).toBe(4);
  });

  it("interprets kappa on the Landis & Koch scale", () => {
    expect(interpretKappa(-0.1)).toBe("poor");
    expect(interpretKappa(0.1)).toBe("slight");
    expect(interpretKappa(0.4)).toBe("fair");
    expect(interpretKappa(0.5)).toBe("moderate");
    expect(interpretKappa(0.7)).toBe("substantial");
    expect(interpretKappa(0.9)).toBe("almost perfect");
  });
});

// ---------------------------------------------------------------------------

/** A synthetic 272-page manifest with the Phase 3 shape: 7 categories, some blocked pages. */
function syntheticManifest(): CorpusManifest {
  const m = emptyManifest();
  const sizes: Record<string, number> = { product: 57, article: 45, docs: 40, listing: 38, job: 36, spa: 24, challenge: 32 };
  for (const cat of CATEGORIES) {
    for (let i = 0; i < sizes[cat]!; i++) {
      const url = `https://${cat}${i % 9}.test/p/${i}`;
      const hash = sha256(url);
      const blocked = cat === "challenge" ? i % 2 === 0 : i % 15 === 0;
      const e: CorpusEntry = {
        id: entryId(url, cat), url, category: cat, capturedAt: "2026-12-01T00:00:00.000Z", status: blocked ? 403 : 200,
        finalUrl: url, contentHash: hash, bytes: 100,
        gold: {
          blocked, blockedDerivation: "rule", labelledHash: hash,
          ...(blocked ? {} : { dataIntent: { needle: `Needle text number ${i}`, expectSuccess: i % 3 === 0, derivation: "rule" } }),
        },
      };
      m.entries.push(e);
    }
  }
  return m;
}

describe("exportSample", () => {
  const manifest = syntheticManifest();

  it("draws a stratified random sample of ~60 unique labelled pages, every category represented", () => {
    const s = exportSample(manifest, { n: 60, seed: 7, now: "2026-12-12T00:00:00.000Z" });
    expect(s.schema).toBe(1);
    expect(s.kind).toBe("second-labels");
    expect(s.items).toHaveLength(60);
    expect(new Set(s.items.map((i) => i.id)).size).toBe(60);
    const total = manifest.entries.length;
    for (const cat of CATEGORIES) {
      const pop = manifest.entries.filter((e) => e.category === cat).length;
      const got = s.items.filter((i) => i.category === cat).length;
      expect(got).toBeGreaterThanOrEqual(1);
      // proportional allocation, within one page per stratum (category x gold block label)
      expect(Math.abs(got - (60 * pop) / total)).toBeLessThanOrEqual(2);
    }
    const blockedInSample = s.items.filter((i) => manifest.entries.find((e) => e.id === i.id)!.gold!.blocked).length;
    const blockedPop = manifest.entries.filter((e) => e.gold!.blocked).length;
    expect(Math.abs(blockedInSample - (60 * blockedPop) / total)).toBeLessThanOrEqual(3);
  });

  it("hides the first labeller's answers", () => {
    const s = exportSample(manifest, { n: 60, seed: 7 });
    for (const it of s.items) {
      expect(it.blocked).toBeNull();
      expect(it.dataIntentExpectSuccess).toBeNull();
    }
    const text = JSON.stringify(s);
    expect(text).not.toMatch(/expectSuccess"\s*:\s*(true|false)/);
    expect(text).not.toMatch(/"gold"|derivation|blockKind/);
    expect(s.instructions).toMatch(/blocked/i);
  });

  it("is deterministic for a seed and changes with the seed", () => {
    const a = exportSample(manifest, { n: 60, seed: 1 }).items.map((i) => i.id);
    const b = exportSample(manifest, { n: 60, seed: 1 }).items.map((i) => i.id);
    const c = exportSample(manifest, { n: 60, seed: 2 }).items.map((i) => i.id);
    expect(a).toEqual(b);
    expect(c).not.toEqual(a);
  });

  it("produces a file that validates as a second-label file", () => {
    expect(validateSecondLabels(exportSample(manifest, { n: 20, seed: 3 }))).toEqual([]);
  });
});

describe("validateSecondLabels", () => {
  it("rejects malformed files", () => {
    expect(validateSecondLabels(null).length).toBeGreaterThan(0);
    const errs = validateSecondLabels({
      schema: 1, kind: "second-labels", labeller: "", createdAt: "x",
      items: [{ id: "a", blocked: "yes", dataIntentExpectSuccess: null }, { id: "a", blocked: true, dataIntentExpectSuccess: 1 }],
    }).join("\n");
    expect(errs).toMatch(/labeller/);
    expect(errs).toMatch(/blocked must be true, false or null/);
    expect(errs).toMatch(/dataIntentExpectSuccess must be true, false or null/);
    expect(errs).toMatch(/duplicate id/);
  });
});

describe("computeAgreement", () => {
  it("scores block and data-intent labels on the overlapping, answered items only", () => {
    const manifest = syntheticManifest();
    const sample = exportSample(manifest, { n: 40, seed: 11 });
    const byId = new Map(manifest.entries.map((e) => [e.id, e]));
    // Second labeller agrees with gold everywhere except: flips the block label on the first item,
    // skips the second item entirely, and adds an id that is not in the manifest.
    sample.items.forEach((it, i) => {
      const g = byId.get(it.id)!.gold!;
      it.blocked = i === 0 ? !g.blocked : g.blocked;
      it.dataIntentExpectSuccess = g.dataIntent ? g.dataIntent.expectSuccess : null;
      if (i === 1) { it.blocked = null; it.dataIntentExpectSuccess = null; }
    });
    sample.items.push({ id: "product-nope-00000000", blocked: true, dataIntentExpectSuccess: null });
    const r = computeAgreement(manifest, sample);
    expect(r.unknownIds).toEqual(["product-nope-00000000"]);
    expect(r.unanswered).toBe(1);
    expect(r.block.n).toBe(39);
    expect(r.block.observed).toBeCloseTo(38 / 39, 10);
    expect(r.block.kappa!).toBeGreaterThan(0.8);
    expect(r.block.kappa!).toBeLessThan(1);
    expect(r.dataIntent.kappa).toBeCloseTo(1, 10);
    const m = agreementMetrics(r);
    expect(m["agreement.block.n"]).toBe(39);
    expect(m["agreement.block.kappa"]).toBeCloseTo(r.block.kappa!, 10);
    expect(m["agreement.dataIntent.kappa"]).toBeCloseTo(1, 10);
    expect(m["agreement.unanswered"]).toBe(1);
  });

  it("omits an undefined kappa from the metrics instead of reporting 0", () => {
    const manifest = syntheticManifest();
    const one = manifest.entries.find((e) => !e.gold!.blocked)!;
    const file: SecondLabelFile = { schema: 1, kind: "second-labels", labeller: "b", createdAt: "2026-12-12T00:00:00.000Z", items: [{ id: one.id, blocked: false, dataIntentExpectSuccess: null }] };
    const m = agreementMetrics(computeAgreement(manifest, file));
    expect(m["agreement.block.n"]).toBe(1);
    expect(m["agreement.block.kappa"]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// live suite integration: kappa is computed when (and only when) a second label file exists

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function tinyCorpus(): { dir: string; manifest: CorpusManifest } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-agree-"));
  tmpDirs.push(dir);
  const m = emptyManifest();
  fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
  const pages: Array<[string, number, string, boolean]> = [
    ["https://a.test/1", 200, "<html><head><title>Fine page</title></head><body><h1>Hello there world</h1></body></html>", false],
    ["https://b.test/2", 403, "<html><head><title>Access denied</title></head><body>no</body></html>", true],
    ["https://c.test/3", 200, "<html><head><title>Another page</title></head><body><p>text</p></body></html>", false],
  ];
  for (const [url, status, html, blocked] of pages) {
    const id = entryId(url, "article");
    const hash = sha256(html);
    m.entries.push({ id, url, category: "article", capturedAt: "2026-12-01T00:00:00.000Z", status, finalUrl: url, contentHash: hash, bytes: html.length, gold: { blocked, blockedDerivation: "rule", labelledHash: hash } });
    fs.writeFileSync(path.join(dir, "raw", `${id}.json`), JSON.stringify({ id, url, finalUrl: url, status, capturedAt: "2026-12-01T00:00:00.000Z", headers: {}, html }));
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m));
  return { dir, manifest: m };
}

describe("live suite: inter-labeller agreement", () => {
  it("reports agreement as not measured when no second label file exists", async () => {
    const { dir } = tinyCorpus();
    const r = await runLiveCorpus({ BENCH_LIVE: "1", BENCH_CORPUS_DIR: dir }, { llm: null });
    expect(r.metrics["agreement.block.kappa"]).toBeUndefined();
    expect(r.notMeasured?.agreement).toMatch(/not measured/);
  });

  it("computes kappa from the default second label file in the corpus directory", async () => {
    const { dir, manifest } = tinyCorpus();
    const env = { BENCH_LIVE: "1", BENCH_CORPUS_DIR: dir };
    expect(secondLabelsPath(env)).toBe(path.join(dir, "labels-second.json"));
    const file: SecondLabelFile = {
      schema: 1, kind: "second-labels", labeller: "b", createdAt: "2026-12-12T00:00:00.000Z",
      items: manifest.entries.map((e) => ({ id: e.id, blocked: e.gold!.blocked, dataIntentExpectSuccess: null })),
    };
    fs.writeFileSync(secondLabelsPath(env), JSON.stringify(file));
    const r = await runLiveCorpus(env, { llm: null });
    expect(r.metrics["agreement.block.n"]).toBe(3);
    expect(r.metrics["agreement.block.kappa"]).toBeCloseTo(1, 10);
    expect(r.notMeasured?.agreement).toBeUndefined();
  });

  it("honours BENCH_SECOND_LABELS", () => {
    expect(secondLabelsPath({ BENCH_SECOND_LABELS: "/x/y.json" })).toBe("/x/y.json");
  });
});
