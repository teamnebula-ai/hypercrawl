/**
 * Suite 1 — block detection. Each fixture is a response body + HTTP status with a
 * gold label. "blocked" is the positive class: the response is not the content
 * that was asked for and the ladder should escalate.
 */
import { detectBlock } from "../adapters.js";
import { loadBlockFixtures, type Split } from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio } from "../lib/util.js";

export function runBlockDetection(): SuiteResult {
  const t0 = performance.now();
  const fixtures = loadBlockFixtures();
  let tp = 0, fp = 0, tn = 0, fn = 0, errors = 0;
  // Confusion counts per split: dev fixtures may be tuned on, heldout only measured.
  const bySplit: Record<Split, { tp: number; fp: number; tn: number; fn: number }> = {
    dev: { tp: 0, fp: 0, tn: 0, fn: 0 },
    heldout: { tp: 0, fp: 0, tn: 0, fn: 0 },
  };
  const cases: SuiteResult["cases"] = [];
  for (const f of fixtures) {
    let predicted: boolean;
    try {
      predicted = detectBlock(f.html, f.status);
    } catch (e) {
      errors++;
      cases.push({ id: f.id, split: f.split, status: f.status, gold: f.label, error: errMsg(e), correct: false });
      // An exception counts against the fixture's gold class.
      if (f.label === "blocked") { fn++; bySplit[f.split].fn++; }
      else { fp++; bySplit[f.split].fp++; }
      continue;
    }
    const gold = f.label === "blocked";
    if (predicted && gold) tp++;
    else if (predicted && !gold) fp++;
    else if (!predicted && gold) fn++;
    else tn++;
    const s = bySplit[f.split];
    if (predicted && gold) s.tp++;
    else if (predicted && !gold) s.fp++;
    else if (!predicted && gold) s.fn++;
    else s.tn++;
    cases.push({ id: f.id, split: f.split, status: f.status, gold: f.label, predicted: predicted ? "blocked" : "ok", correct: predicted === gold });
  }
  const total = fixtures.length;
  return {
    name: "block-detection",
    metrics: {
      fixtures: total,
      accuracy: ratio(tp + tn, total),
      precision: ratio(tp, tp + fp),
      recall: ratio(tp, tp + fn),
      fpr: ratio(fp, fp + tn),
      tp, fp, tn, fn, errors,
      ...splitMetrics("dev", bySplit.dev),
      ...splitMetrics("heldout", bySplit.heldout),
      // Generalisation gap: how much worse the held-out FPR is than the dev FPR.
      fprGap: Math.round((ratio(bySplit.heldout.fp, bySplit.heldout.fp + bySplit.heldout.tn) -
        ratio(bySplit.dev.fp, bySplit.dev.fp + bySplit.dev.tn)) * 10000) / 10000,
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}

function splitMetrics(split: Split, c: { tp: number; fp: number; tn: number; fn: number }): Record<string, number> {
  return {
    [`${split}.fixtures`]: c.tp + c.fp + c.tn + c.fn,
    [`${split}.accuracy`]: ratio(c.tp + c.tn, c.tp + c.fp + c.tn + c.fn),
    [`${split}.recall`]: ratio(c.tp, c.tp + c.fn),
    [`${split}.fpr`]: ratio(c.fp, c.fp + c.tn),
    [`${split}.fp`]: c.fp,
    [`${split}.fn`]: c.fn,
  };
}
