/**
 * Suite 1 — block detection. Each fixture is a response body + HTTP status with a
 * gold label. "blocked" is the positive class: the response is not the content
 * that was asked for and the ladder should escalate.
 */
import { detectBlock } from "../adapters.js";
import { loadBlockFixtures } from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio } from "../lib/util.js";

export function runBlockDetection(): SuiteResult {
  const t0 = performance.now();
  const fixtures = loadBlockFixtures();
  let tp = 0, fp = 0, tn = 0, fn = 0, errors = 0;
  const cases: SuiteResult["cases"] = [];
  for (const f of fixtures) {
    let predicted: boolean;
    try {
      predicted = detectBlock(f.html, f.status);
    } catch (e) {
      errors++;
      cases.push({ id: f.id, status: f.status, gold: f.label, error: errMsg(e), correct: false });
      // An exception counts against the fixture's gold class.
      if (f.label === "blocked") fn++;
      else fp++;
      continue;
    }
    const gold = f.label === "blocked";
    if (predicted && gold) tp++;
    else if (predicted && !gold) fp++;
    else if (!predicted && gold) fn++;
    else tn++;
    cases.push({ id: f.id, status: f.status, gold: f.label, predicted: predicted ? "blocked" : "ok", correct: predicted === gold });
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
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
