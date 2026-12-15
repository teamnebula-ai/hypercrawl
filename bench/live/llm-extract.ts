/**
 * LLM-extraction measurement on the live corpus: toolgen (generateTemplate with the
 * configured model) builds extract tools from each labelled page, runExtractTool runs
 * them on the same page, and every gold field is scored correct / wrong / abstained.
 *
 *   npx tsx bench/live/llm-extract.ts [--max-pages n] [--out results.json]
 *
 * Needs an LLM provider (ANTHROPIC_API_KEY, or HYPERCRAWL_LLM_PROVIDER=hermes|auto|cursor
 * with its settings). Without one the result is "not measured", never 0, and the bench
 * gate ignores it. The live suite (BENCH_LIVE=1 --suite live) uses the same harness.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { configuredToolgenLlm, runExtract, runToolgen, type LlmClient } from "../adapters.js";
import { errMsg, ratio } from "../lib/util.js";
import { loadManifest, loadRaw } from "./corpus.js";
import { valuesMatch } from "./match.js";

export const NOT_MEASURED = "not measured" as const;
export const NO_LLM_REASON = "no LLM provider configured (set ANTHROPIC_API_KEY, or HYPERCRAWL_LLM_PROVIDER with its settings)";

export interface LlmPage {
  id: string;
  url: string;
  html: string;
  fields: Record<string, string>;
}

export type FieldOutcome = "correct" | "wrong" | "abstained";

export interface LlmMeasured {
  status: "measured";
  pages: number;
  fields: number;
  correct: number;
  wrong: number;
  abstained: number;
  /** Pages where toolgen or extraction threw (their fields count in the denominator, as not correct). */
  errors: number;
  /** correct / fields */
  accuracy: number;
  perPage: Array<{ id: string; fields: Record<string, FieldOutcome>; error?: string }>;
}

export interface LlmNotMeasured {
  status: typeof NOT_MEASURED;
  reason: string;
  pages: number;
  fields: number;
}

export type LlmExtractionResult = LlmMeasured | LlmNotMeasured;

export async function measureLlmExtraction(
  input: LlmPage[],
  llm: LlmClient | undefined,
  opts: { maxPages?: number } = {},
): Promise<LlmExtractionResult> {
  const pages = opts.maxPages !== undefined ? input.slice(0, Math.max(0, opts.maxPages)) : input;
  const fields = pages.reduce((n, p) => n + Object.keys(p.fields).length, 0);
  if (!llm) return { status: NOT_MEASURED, reason: NO_LLM_REASON, pages: pages.length, fields };
  let correct = 0, wrong = 0, abstained = 0, errors = 0;
  const perPage: LlmMeasured["perPage"] = [];
  for (const p of pages) {
    const names = Object.keys(p.fields);
    let got: Record<string, string[]>;
    try {
      const t = await runToolgen(p.url, p.html, llm, names);
      got = {};
      for (const tool of t.tools) {
        const r = runExtract(tool, p.html);
        for (const [k, v] of Object.entries(r.fields)) if (!got[k] && v.length > 0) got[k] = v;
      }
    } catch (e) {
      errors++;
      perPage.push({ id: p.id, fields: {}, error: errMsg(e).slice(0, 200) });
      continue;
    }
    const out: Record<string, FieldOutcome> = {};
    for (const [k, gold] of Object.entries(p.fields)) {
      const vals = got[k] ?? [];
      if (vals.length === 0) { abstained++; out[k] = "abstained"; }
      else if (vals.some((v) => valuesMatch(gold, v))) { correct++; out[k] = "correct"; }
      else { wrong++; out[k] = "wrong"; }
    }
    perPage.push({ id: p.id, fields: out });
  }
  return { status: "measured", pages: pages.length, fields, correct, wrong, abstained, errors, accuracy: ratio(correct, fields), perPage };
}

/**
 * Flat metrics for the live suite. `extraction.toolgenRan` is the measured flag the gate
 * keys on; when not measured the score metrics are absent (not 0) and `notMeasured`
 * carries the reason.
 */
export function llmExtractionMetrics(r: LlmExtractionResult): { metrics: Record<string, number>; notMeasured?: Record<string, string> } {
  if (r.status === NOT_MEASURED) {
    return { metrics: { "extraction.toolgenRan": 0 }, notMeasured: { "extraction.toolgen": `${NOT_MEASURED}: ${r.reason}` } };
  }
  return {
    metrics: {
      "extraction.toolgenRan": 1,
      "extraction.toolgen.pages": r.pages,
      "extraction.toolgen.correct": r.correct,
      "extraction.toolgen.wrong": r.wrong,
      "extraction.toolgen.abstained": r.abstained,
      "extraction.toolgen.accuracy": r.accuracy,
      "extraction.toolgen.errors": r.errors,
    },
  };
}

/** Labelled extraction pages from the corpus (gold fields + the captured HTML). */
export function llmPagesFromCorpus(env: NodeJS.ProcessEnv = process.env): LlmPage[] {
  const m = loadManifest(env);
  if (!m) return [];
  const out: LlmPage[] = [];
  for (const e of m.entries) {
    if (!e.gold?.extraction) continue;
    const raw = loadRaw(e.id, env);
    if (raw) out.push({ id: e.id, url: e.url, html: raw.html, fields: e.gold.extraction.fields });
  }
  return out;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const arg = (n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const pages = llmPagesFromCorpus();
  if (pages.length === 0) {
    process.stdout.write(JSON.stringify({ status: NOT_MEASURED, reason: "no labelled extraction pages with snapshots (corpus absent?)" }) + "\n");
    return 0;
  }
  const max = arg("--max-pages");
  const r = await measureLlmExtraction(pages, configuredToolgenLlm(), max ? { maxPages: Number(max) } : {});
  const summary = r.status === NOT_MEASURED
    ? { status: r.status, reason: r.reason, pages: r.pages, fields: r.fields, accuracy: NOT_MEASURED }
    : { status: r.status, pages: r.pages, fields: r.fields, correct: r.correct, wrong: r.wrong, abstained: r.abstained, errors: r.errors, accuracy: r.accuracy };
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  const out = arg("--out");
  if (out) fs.writeFileSync(path.resolve(out), JSON.stringify(r, null, 2) + "\n");
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main().then((c) => process.exit(c), (e) => { process.stderr.write(`llm-extract: ${errMsg(e)}\n`); process.exit(2); });
