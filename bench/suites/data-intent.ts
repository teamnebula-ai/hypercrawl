/**
 * Suite 2 — data intent. acquireData (fake IO) → normalizeWaterfall → succeeded.
 *
 * verdictCorrect: the success verdict equals gold.success.
 * irrelevantSuccess: the rung claimed success but gold says it should not, or the
 *   returned data lacks a gold "relevant" marker (success with the wrong records).
 * missedSuccess: gold says the data rung should succeed with relevant data, but
 *   it did not (or returned data without the relevant marker).
 * noisyData (informational): success whose data still carries boilerplate records.
 */
import { runDataIntent } from "../adapters.js";
import { loadDataIntentFixtures } from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio, safeStringify } from "../lib/util.js";

export async function runDataIntentSuite(): Promise<SuiteResult> {
  const t0 = performance.now();
  const fixtures = loadDataIntentFixtures();
  let verdictCorrect = 0, irrelevantSuccess = 0, missedSuccess = 0, noisyData = 0, errors = 0;
  // Embedded-JSON slice (Phase 4 R1): real-page shapes copied from the live corpus.
  const isEmbedded = (id: string): boolean => id.startsWith("embedded-");
  let ejN = 0, ejCorrect = 0, ejIrrelevant = 0;
  const cases: SuiteResult["cases"] = [];
  for (const f of fixtures) {
    try {
      const r = await runDataIntent({ url: f.url, html: f.html, needle: f.needle, replay: f.replay });
      const blob = safeStringify(r.data);
      const relevantOk = f.gold.relevant.every((m) => blob.includes(m));
      const goodSuccess = r.success && relevantOk;
      const correct = f.gold.success ? goodSuccess : !r.success;
      if (correct) verdictCorrect++;
      const irrelevant = r.success && (!f.gold.success || !relevantOk);
      if (irrelevant) irrelevantSuccess++;
      if (isEmbedded(f.id)) {
        ejN++;
        if (correct) ejCorrect++;
        if (irrelevant) ejIrrelevant++;
      }
      if (f.gold.success && !goodSuccess) missedSuccess++;
      const noisy = r.success && (f.gold.boilerplate ?? []).some((m) => blob.includes(m));
      if (noisy) noisyData++;
      cases.push({
        id: f.id, needle: f.needle, goldSuccess: f.gold.success, success: r.success, via: r.via,
        relevantOk, correct, irrelevantSuccess: irrelevant, noisy,
      });
    } catch (e) {
      errors++;
      if (isEmbedded(f.id)) ejN++;
      cases.push({ id: f.id, error: errMsg(e), correct: false });
    }
  }
  return {
    name: "data-intent",
    metrics: {
      fixtures: fixtures.length,
      verdictCorrectRate: ratio(verdictCorrect, fixtures.length),
      verdictCorrect,
      irrelevantSuccess,
      missedSuccess,
      noisyData,
      errors,
      "embeddedJson.fixtures": ejN,
      "embeddedJson.verdictCorrectRate": ratio(ejCorrect, ejN),
      "embeddedJson.irrelevantSuccess": ejIrrelevant,
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
