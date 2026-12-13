/**
 * Suite 3 — extraction heal. A tool generated against the ORIGINAL page is run on
 * the REDESIGNED page via runExtractTool. Each field is scored:
 *
 *   correct   value(s) equal gold, or gold is null and the field was not returned
 *   wrong     a value was returned that is not gold (confident garbage)
 *   abstained gold exists but the field was not returned (honest miss)
 *
 * Single-value fields must return exactly one value. Multi-value fields must
 * return the gold list in order.
 */
import { runExtract } from "../adapters.js";
import { loadExtractionFixtures, type FieldGold, type Split } from "../lib/fixtures.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, norm, ratio } from "../lib/util.js";

export type FieldOutcome = "correct" | "wrong" | "abstained";

export function scoreField(gold: FieldGold, values: string[] | undefined): FieldOutcome {
  const got = (values ?? []).map(norm).filter((v) => v.length > 0);
  if (gold.gold === null) return got.length === 0 ? "correct" : "wrong";
  if (got.length === 0) return "abstained";
  const want = (Array.isArray(gold.gold) ? gold.gold : [gold.gold]).map(norm);
  if (gold.single) return got.length === 1 && got[0] === want[0] ? "correct" : "wrong";
  return got.length === want.length && got.every((v, i) => v === want[i]) ? "correct" : "wrong";
}

export function runExtractionHeal(): SuiteResult {
  const t0 = performance.now();
  const fixtures = loadExtractionFixtures();
  let correct = 0, wrong = 0, abstained = 0, errors = 0, fields = 0;
  let goldFields = 0, goldCorrect = 0, fpGold = 0, fpCorrect = 0, absentFields = 0, absentWrong = 0;
  const cases: SuiteResult["cases"] = [];
  const bySplit: Record<Split, { fields: number; correct: number; wrong: number; abstained: number }> = {
    dev: { fields: 0, correct: 0, wrong: 0, abstained: 0 },
    heldout: { fields: 0, correct: 0, wrong: 0, abstained: 0 },
  };
  for (const f of fixtures) {
    const meta = f.tool._ghost_meta;
    const selectors = "selectors" in meta ? meta.selectors : {};
    let result: ReturnType<typeof runExtract> | null = null;
    let error: string | undefined;
    try {
      result = runExtract(f.tool, f.redesigned);
    } catch (e) {
      errors++;
      error = errMsg(e);
    }
    const perField: Record<string, { outcome: FieldOutcome; got?: string[] }> = {};
    for (const [name, gold] of Object.entries(f.fields)) {
      fields++;
      const got = result?.fields[name];
      // An exception is scored as abstention for every field (nothing was returned).
      const outcome = scoreField(gold, got);
      perField[name] = { outcome, got };
      if (outcome === "correct") correct++;
      else if (outcome === "wrong") wrong++;
      else abstained++;
      const sp = bySplit[f.split];
      sp.fields++;
      sp[outcome]++;
      if (gold.gold === null) {
        absentFields++;
        if (outcome === "wrong") absentWrong++;
      } else {
        goldFields++;
        if (outcome === "correct") goldCorrect++;
        if (selectors[name]?.primary.fingerprint) {
          fpGold++;
          if (outcome === "correct") fpCorrect++;
        }
      }
    }
    cases.push({ id: f.id, split: f.split, fields: perField, ...(error ? { error } : {}) });
  }
  return {
    name: "extraction-heal",
    metrics: {
      fixtures: fixtures.length,
      fields,
      correct,
      wrong,
      abstained,
      netCorrect: correct - wrong,
      wrongRate: ratio(wrong, fields),
      recall: ratio(goldCorrect, goldFields),
      recallWithFingerprint: ratio(fpCorrect, fpGold),
      removedFieldsFilled: absentWrong,
      removedFields: absentFields,
      errors,
      ...Object.fromEntries((["dev", "heldout"] as const).flatMap((sp) => [
        [`${sp}.fields`, bySplit[sp].fields],
        [`${sp}.correct`, bySplit[sp].correct],
        [`${sp}.wrong`, bySplit[sp].wrong],
        [`${sp}.abstained`, bySplit[sp].abstained],
      ])),
    },
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
