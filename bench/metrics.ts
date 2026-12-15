/**
 * Which metrics the gate checks, which direction is better, and how much slack a
 * run gets before it counts as a regression vs bench/baseline.json.
 *
 * Accuracy suites are deterministic, so their tolerance is ~0: any move in the
 * wrong direction fails. Perf is machine-dependent: it only fails on gross
 * slowdowns (ratio AND an absolute floor), so CI hardware differences pass.
 */

export interface GateSpec {
  suite: string;
  key: string;
  better: "higher" | "lower";
  /** Absolute slack (accuracy metrics). */
  tol?: number;
  /** Perf only: fail when current > baseline * ratio AND current - baseline > floorMs. */
  ratio?: number;
  floorMs?: number;
  /**
   * Only gate when both runs actually ran this suite over the same corpus (live corpus
   * suite: the corpus is not in git, so CI never has it). Otherwise the check passes
   * with a note instead of failing on a missing metric.
   */
  whenPresent?: { sameKey: string };
  /**
   * Only gate when this flag metric is 1 in BOTH runs (e.g. `extraction.toolgenRan`:
   * LLM extraction is "not measured" without a provider key, and an unmeasured run
   * must neither fail nor be compared).
   */
  measuredFlag?: string;
}

const EPS = 1e-9;

export const GATED: GateSpec[] = [
  // block detection
  { suite: "block-detection", key: "accuracy", better: "higher", tol: EPS },
  // Recall may give up at most one or two of the blocked fixtures if accuracy and FPR
  // do not regress (a stricter detector trading one miss for many fewer FPs).
  { suite: "block-detection", key: "recall", better: "higher", tol: 0.05 },
  { suite: "block-detection", key: "fpr", better: "lower", tol: EPS },
  { suite: "block-detection", key: "errors", better: "lower", tol: 0 },
  // Per split (P6): dev fixtures may be tuned on, heldout ones only measured. The
  // held-out FPR and recall are gated on their own so a dev-only gain cannot hide
  // a held-out regression.
  { suite: "block-detection", key: "dev.fpr", better: "lower", tol: EPS },
  { suite: "block-detection", key: "heldout.fpr", better: "lower", tol: EPS },
  { suite: "block-detection", key: "heldout.recall", better: "higher", tol: EPS },
  // data intent
  { suite: "data-intent", key: "verdictCorrectRate", better: "higher", tol: EPS },
  { suite: "data-intent", key: "irrelevantSuccess", better: "lower", tol: 0 },
  { suite: "data-intent", key: "errors", better: "lower", tol: 0 },
  // embedded-JSON real-page slice (Phase 4 R1): never lose a shape, never accept irrelevant JSON
  { suite: "data-intent", key: "embeddedJson.verdictCorrectRate", better: "higher", tol: EPS },
  { suite: "data-intent", key: "embeddedJson.irrelevantSuccess", better: "lower", tol: 0 },
  // extraction heal: never more confident garbage, and correct - wrong may not drop.
  // (Abstaining instead of a lucky guess is allowed; losing real recall is not free.)
  { suite: "extraction-heal", key: "wrong", better: "lower", tol: 0 },
  { suite: "extraction-heal", key: "netCorrect", better: "higher", tol: 0 },
  { suite: "extraction-heal", key: "errors", better: "lower", tol: 0 },
  { suite: "extraction-heal", key: "heldout.wrong", better: "lower", tol: 0 },
  // toolgen
  { suite: "toolgen-validity", key: "badSelectors", better: "lower", tol: 0 },
  { suite: "toolgen-validity", key: "fieldRecall", better: "higher", tol: EPS },
  // tool surface: deterministic. Hard targets via targetsMet; the byte budget
  // tolerates small schema edits (~one short parameter) before failing.
  { suite: "tool-surface", key: "targetsMet", better: "higher", tol: 0 },
  { suite: "tool-surface", key: "defaultToolCount", better: "lower", tol: 0 },
  { suite: "tool-surface", key: "defaultListBytes", better: "lower", tol: 1000 },
  { suite: "tool-surface", key: "allToolCount", better: "higher", tol: 0 },
  { suite: "tool-surface", key: "phase1Missing", better: "lower", tol: 0 },
  // learning loop: run 2 on the same path template is cheap, and a stale artifact never answers
  { suite: "learning", key: "learnedRate", better: "higher", tol: EPS },
  { suite: "learning", key: "costRatio", better: "lower", tol: 0.01 },
  { suite: "learning", key: "staleWrong", better: "lower", tol: 0 },
  { suite: "learning", key: "staleWrongNoNeedle", better: "lower", tol: 0 },
  { suite: "learning", key: "staleRecovered", better: "higher", tol: 0 },
  { suite: "learning", key: "errors", better: "lower", tol: 0 },
  // learn settle (Phase 4 R3): late SPA endpoints are recorded, static pages are not held.
  // Deterministic (virtual clock): the rate may not drop, the static wait may grow ≤ 100 ms.
  { suite: "learn-settle", key: "spaLearnedRate", better: "higher", tol: EPS },
  { suite: "learn-settle", key: "staticAddedWait.p95Ms", better: "lower", tol: 100 },
  { suite: "learn-settle", key: "targetsMet", better: "higher", tol: 0 },
  { suite: "learn-settle", key: "errors", better: "lower", tol: 0 },
  // live real-page corpus: gated only when the corpus is present, BENCH_LIVE=1 and the
  // baseline was written over the same corpus (same page count). Never in CI.
  ...(["block.accuracy", "block.recall"] as const).map((key): GateSpec => ({ suite: "live", key, better: "higher", tol: EPS, whenPresent: { sameKey: "corpus.pages" } })),
  { suite: "live", key: "block.fpr", better: "lower", tol: EPS, whenPresent: { sameKey: "corpus.pages" } },
  { suite: "live", key: "dataIntent.irrelevantSuccess", better: "lower", tol: 0, whenPresent: { sameKey: "corpus.pages" } },
  { suite: "live", key: "dataIntent.verdictCorrectRate", better: "higher", tol: EPS, whenPresent: { sameKey: "corpus.pages" } },
  // LLM extraction on the live corpus: only when both runs measured it (a provider key was set);
  // model output is not deterministic, so a small drop is tolerated.
  { suite: "live", key: "extraction.toolgen.accuracy", better: "higher", tol: 0.05, whenPresent: { sameKey: "corpus.pages" }, measuredFlag: "extraction.toolgenRan" },
  // scale (Phase 3 Q1): quota limits hold under concurrency; a session continues on a
  // second instance; routing overhead only fails on gross regressions.
  { suite: "scale", key: "quotaCorrect", better: "higher", tol: 0 },
  { suite: "scale", key: "sessionContinues", better: "higher", tol: 0 },
  // R5: the context limit holds across two replicas for every browser kind; crashes free slots.
  { suite: "scale", key: "replicaContextsCorrect", better: "higher", tol: 0 },
  { suite: "scale", key: "routingAdded.p50Ms", better: "lower", ratio: 10, floorMs: 5 },
  { suite: "scale", key: "quotaAdmit.p50Ms", better: "lower", ratio: 10, floorMs: 1 },
  // documents (Q4): deterministic extraction; the aria ratio is a ceiling, not a trend
  ...["recallMin", "spanRecall", "tableCellAccuracy", "orderCorrect", "scannedCorrect", "metadataCorrect",
    "capsRespected", "crawlMarkdownOk", "needleFound", "targetsMet"].map(
    (key): GateSpec => ({ suite: "documents", key, better: "higher", tol: EPS }),
  ),
  { suite: "documents", key: "ariaTokenRatio", better: "lower", tol: 0.02 },
  // documents (Phase 4 R7): legacy formats join recallMin; OCR is gated only where
  // tesseract.js + language data are installed in both runs (ocr.available equal).
  ...["xlsxDatesCorrect", "zip64Ok", "officeWorker", "proxyFollowed", "ocr.offByDefault"].map(
    (key): GateSpec => ({ suite: "documents", key, better: "higher", tol: EPS }),
  ),
  ...["ocr.recall", "ocr.scannedKept"].map(
    (key): GateSpec => ({ suite: "documents", key, better: "higher", tol: EPS, whenPresent: { sameKey: "ocr.available" } }),
  ),
  { suite: "documents", key: "errors", better: "lower", tol: 0 },
  // perf (gross regressions only)
  ...["htmlToMarkdown", "extractEmbeddedData", "looksBlocked", "runExtractTool"].map(
    (fn): GateSpec => ({ suite: "perf", key: `${fn}.p50Ms`, better: "lower", ratio: 10, floorMs: 2 }),
  ),
];

/** Metrics that matter for the delta table even when not gated. */
export function directionOf(key: string): "higher" | "lower" | undefined {
  if (/(accuracy|precision|recall|Rate$|Correct$|correct$|correctFields|fieldRecall|opsPerSec|dataSuccess|okRate)/.test(key)) {
    if (/wrongRate|badRate/.test(key)) return "lower";
    return "higher";
  }
  if (/(fpr|errors|wrong|Wrong|irrelevant|missed|noisy|bad|zeroMatch|overBroad|Ms$|abstained|Filled|costRatio|^fp$|^fn$)/.test(key)) return "lower";
  return undefined;
}

export interface GateFinding {
  suite: string;
  key: string;
  baseline: number | undefined;
  current: number | undefined;
  ok: boolean;
  why: string;
}

export function evaluateGate(
  baseline: Record<string, { metrics: Record<string, number>; skipped?: boolean }>,
  current: Record<string, { metrics: Record<string, number>; skipped?: boolean }>,
): GateFinding[] {
  const out: GateFinding[] = [];
  for (const g of GATED) {
    const b = baseline[g.suite]?.metrics[g.key];
    const c = current[g.suite]?.metrics[g.key];
    if (g.whenPresent) {
      const bs = baseline[g.suite];
      const cs = current[g.suite];
      const ran = (s: typeof bs): boolean => Boolean(s && !s.skipped && Object.keys(s.metrics).length > 0);
      if (!ran(cs) || !ran(bs)) {
        out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: true, why: "not gated (suite not run in both: corpus absent or BENCH_LIVE unset)" });
        continue;
      }
      if (bs!.metrics[g.whenPresent.sameKey] !== cs!.metrics[g.whenPresent.sameKey]) {
        out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: true, why: `not gated (${g.whenPresent.sameKey} differs: different corpus)` });
        continue;
      }
    }
    if (g.measuredFlag) {
      const bm = baseline[g.suite]?.metrics[g.measuredFlag];
      const cm = current[g.suite]?.metrics[g.measuredFlag];
      if (bm !== 1 || cm !== 1) {
        out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: true, why: `not gated (not measured in ${cm !== 1 ? "the current run" : "the baseline"})` });
        continue;
      }
    }
    if (b === undefined) {
      out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: true, why: "no baseline value" });
      continue;
    }
    if (c === undefined) {
      out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: false, why: "metric missing from current run" });
      continue;
    }
    if (g.ratio !== undefined) {
      const regressed = c > b * g.ratio && c - b > (g.floorMs ?? 0);
      out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: !regressed, why: regressed ? `> ${g.ratio}x baseline` : "within perf tolerance" });
      continue;
    }
    const tol = g.tol ?? 0;
    const regressed = g.better === "higher" ? c < b - tol : c > b + tol;
    out.push({ suite: g.suite, key: g.key, baseline: b, current: c, ok: !regressed, why: regressed ? `regressed (${g.better} is better)` : "ok" });
  }
  return out;
}
