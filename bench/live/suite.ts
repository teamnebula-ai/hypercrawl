/**
 * Live corpus suite (BENCH_LIVE=1). Runs the product's cheap acquisition rungs
 * over the captured real-page corpus (bench/corpus, raw snapshots gitignored) and
 * scores them against the blind gold labels in bench/corpus/manifest.json:
 *
 *   block detection   looksBlocked(html, status) vs gold.blocked, overall and per category
 *   data intent       acquireData -> normalizeWaterfall -> succeeded({kind:"data", needle})
 *   extraction        toolgen (only when an LLM is configured, else "not measured") -> runExtractTool
 *                     vs gold fields (bench/live/llm-extract.ts); plus an LLM-free check: gold field
 *                     values present in the cheap data rung's output
 *   vantages          per second-vantage block scores + cross-vantage disagreement (bench/live/vantage.ts)
 *   agreement         Cohen's kappa vs a second labeller, when a second label file exists (agreement.ts)
 *
 * The suite reads snapshots only (no network). It is reported separately from the
 * fixture suites and is never gated in CI: the corpus is not in git.
 */
import { configuredToolgenLlm, detectBlock, runDataIntent, type LlmClient } from "../adapters.js";
import type { SuiteResult } from "../lib/types.js";
import { errMsg, ratio } from "../lib/util.js";
import { CATEGORIES, loadManifest, loadRaw, manifestPath, type CorpusEntry, type RawSnapshot } from "./corpus.js";
import { dataContains } from "./match.js";
import { agreementMetrics, computeAgreement, loadSecondLabels, validateSecondLabels } from "./agreement.js";
import { llmExtractionMetrics, measureLlmExtraction, NOT_MEASURED, type LlmPage } from "./llm-extract.js";
import { scoreVantages } from "./vantage.js";

export interface LiveCorpusDeps {
  /** LLM client for toolgen extraction: a client, null for none, undefined = the configured provider. */
  llm?: LlmClient | null;
}

interface Confusion { tp: number; fp: number; fn: number; tn: number }
const zero = (): Confusion => ({ tp: 0, fp: 0, fn: 0, tn: 0 });
function add(c: Confusion, gold: boolean, pred: boolean): void {
  if (gold && pred) c.tp++;
  else if (!gold && pred) c.fp++;
  else if (gold && !pred) c.fn++;
  else c.tn++;
}
function confusionMetrics(prefix: string, c: Confusion, out: Record<string, number>): void {
  const n = c.tp + c.fp + c.fn + c.tn;
  out[`${prefix}n`] = n;
  out[`${prefix}blocked`] = c.tp + c.fn;
  out[`${prefix}accuracy`] = ratio(c.tp + c.tn, n);
  out[`${prefix}precision`] = ratio(c.tp, c.tp + c.fp);
  out[`${prefix}recall`] = ratio(c.tp, c.tp + c.fn);
  out[`${prefix}fpr`] = ratio(c.fp, c.fp + c.tn);
  out[`${prefix}fp`] = c.fp;
  out[`${prefix}fn`] = c.fn;
}

export function skippedLive(reason: string): SuiteResult {
  return { name: "live", skipped: true, skipReason: reason, metrics: {}, cases: [], durationMs: 0 };
}

export async function runLiveCorpus(env: NodeJS.ProcessEnv = process.env, deps: LiveCorpusDeps = {}): Promise<SuiteResult> {
  if (env.BENCH_LIVE !== "1") return skippedLive("set BENCH_LIVE=1 to run (needs the captured corpus)");
  const manifest = loadManifest(env);
  if (!manifest) return skippedLive(`no corpus manifest at ${manifestPath(env)}`);
  const labelled = manifest.entries.filter((e) => e.gold);
  const loaded: Array<{ e: CorpusEntry; raw: RawSnapshot }> = [];
  let missing = 0;
  for (const e of labelled) {
    const raw = loadRaw(e.id, env);
    if (raw) loaded.push({ e, raw });
    else missing++;
  }
  if (loaded.length === 0) {
    return skippedLive("corpus snapshots not present (bench/corpus/raw is gitignored; run npm run bench:capture with bench/corpus/lists/*.txt)");
  }

  const t0 = performance.now();
  const metrics: Record<string, number> = {};
  const cases: SuiteResult["cases"] = [];
  const all = zero();
  const byCat = new Map<string, Confusion>(CATEGORIES.map((c) => [c, zero()]));
  const rendered = zero();
  let stale = 0, errors = 0;
  // data intent
  let diN = 0, diCorrect = 0, diIrrelevant = 0, diMissed = 0, diGoldPos = 0, diPredPos = 0;
  // extraction
  const llm = deps.llm === null ? undefined : deps.llm ?? configuredToolgenLlm(env);
  let exPages = 0, exFields = 0, exCheapHit = 0;
  const llmPages: LlmPage[] = [];
  const extractionCase = new Map<string, Record<string, string>>();

  for (const { e, raw } of loaded) {
    const g = e.gold!;
    const c: Record<string, unknown> = { id: e.id, url: e.url, category: e.category, status: raw.status };
    if (g.labelledHash !== e.contentHash) { stale++; c.staleLabel = true; }
    try {
      const pred = detectBlock(raw.html, raw.status);
      add(all, g.blocked, pred);
      add(byCat.get(e.category)!, g.blocked, pred);
      c.goldBlocked = g.blocked;
      c.predBlocked = pred;
      if (g.blockKind) c.blockKind = g.blockKind;
      if (raw.rendered && g.renderedBlocked !== undefined) {
        const rp = detectBlock(raw.rendered.html, raw.rendered.status);
        add(rendered, g.renderedBlocked, rp);
        c.renderedGoldBlocked = g.renderedBlocked;
        c.renderedPredBlocked = rp;
      }

      let cheapData: unknown;
      if (g.dataIntent) {
        const di = await runDataIntent({ url: e.url, html: raw.html, needle: g.dataIntent.needle });
        cheapData = di.data;
        diN++;
        const relevant = di.success && dataContains(di.data, g.dataIntent.needle);
        const verdict = di.success && relevant;
        if (g.dataIntent.expectSuccess) diGoldPos++;
        if (di.success) diPredPos++;
        if (verdict === g.dataIntent.expectSuccess && !(di.success && !relevant)) diCorrect++;
        if (di.success && (!g.dataIntent.expectSuccess || !relevant)) diIrrelevant++;
        if (g.dataIntent.expectSuccess && !verdict) diMissed++;
        c.dataIntent = { expect: g.dataIntent.expectSuccess, success: di.success, via: di.via };
      }

      if (g.extraction) {
        exPages++;
        const fields = Object.entries(g.extraction.fields);
        if (cheapData === undefined) cheapData = (await runDataIntent({ url: e.url, html: raw.html, needle: "" })).data;
        const fieldOut: Record<string, string> = {};
        for (const [k, gold] of fields) {
          exFields++;
          const hit = dataContains(cheapData, gold);
          if (hit) exCheapHit++;
          fieldOut[k] = hit ? "cheap:hit" : "cheap:miss";
        }
        llmPages.push({ id: e.id, url: e.url, html: raw.html, fields: g.extraction.fields });
        extractionCase.set(e.id, fieldOut);
        c.extraction = fieldOut;
      }
    } catch (err) {
      errors++;
      c.error = errMsg(err).slice(0, 200);
    }
    cases.push(c);
  }

  metrics["corpus.pages"] = loaded.length;
  metrics["corpus.missingSnapshots"] = missing;
  metrics["corpus.unlabelled"] = manifest.entries.length - labelled.length;
  metrics["corpus.staleLabels"] = stale;
  metrics["corpus.skippedUrls"] = manifest.skipped.length;
  metrics.errors = errors;
  confusionMetrics("block.", all, metrics);
  for (const [cat, conf] of byCat) if (conf.tp + conf.fp + conf.fn + conf.tn > 0) confusionMetrics(`block.${cat}.`, conf, metrics);
  if (rendered.tp + rendered.fp + rendered.fn + rendered.tn > 0) confusionMetrics("block.rendered.", rendered, metrics);
  metrics["dataIntent.n"] = diN;
  metrics["dataIntent.goldSuccess"] = diGoldPos;
  metrics["dataIntent.predictedSuccess"] = diPredPos;
  metrics["dataIntent.verdictCorrectRate"] = ratio(diCorrect, diN);
  metrics["dataIntent.irrelevantSuccess"] = diIrrelevant;
  metrics["dataIntent.missedSuccess"] = diMissed;
  metrics["extraction.pages"] = exPages;
  metrics["extraction.fields"] = exFields;
  metrics["extraction.cheapRungFieldRecall"] = ratio(exCheapHit, exFields);
  const notMeasured: Record<string, string> = {};

  // LLM extraction (toolgen + runExtractTool): "not measured" without a provider
  const lx = await measureLlmExtraction(llmPages, llm);
  const lxm = llmExtractionMetrics(lx);
  Object.assign(metrics, lxm.metrics);
  Object.assign(notMeasured, lxm.notMeasured ?? {});
  if (lx.status !== NOT_MEASURED) {
    for (const p of lx.perPage) {
      const row = extractionCase.get(p.id);
      if (!row) continue;
      if (p.error) cases.find((c) => c.id === p.id)!.extractionError = p.error;
      for (const [k, o] of Object.entries(p.fields)) row[k] = `${row[k]} toolgen:${o}`;
    }
  }

  // second vantages: per-vantage block scores and cross-vantage disagreement
  const vs = scoreVantages(env, detectBlock);
  Object.assign(metrics, vs.metrics);
  if (vs.cases.length) cases.push(...vs.cases.map((c) => ({ ...c, id: `vantage:${c.vantage}:${c.id}` })));

  // inter-labeller agreement: only when a second label file exists
  const second = loadSecondLabels(env);
  if (!second) {
    notMeasured.agreement = `${NOT_MEASURED}: no second label file (labels-second.json in the corpus directory, or BENCH_SECOND_LABELS); export a sample with npm run bench:agreement -- --export-sample <file>`;
  } else {
    const errs = validateSecondLabels(second);
    if (errs.length) notMeasured.agreement = `${NOT_MEASURED}: invalid second label file (${errs.slice(0, 3).join("; ")})`;
    else Object.assign(metrics, agreementMetrics(computeAgreement(manifest, second)));
  }

  return {
    name: "live",
    metrics,
    ...(Object.keys(notMeasured).length ? { notMeasured } : {}),
    cases,
    durationMs: Math.round(performance.now() - t0),
  };
}
